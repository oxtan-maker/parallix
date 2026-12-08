// Asynchronous HTTP admission envelope; no socket or full board projection.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyReply } from 'fastify';
import { admitWebWorkflow } from '../../../../src/interfaces/web/workflow-route.js';
import type { BoardCommandDispatcher, BoardCommandRequest, BoardCommandResult } from '../../../../src/application/controller/board-command.js';
import type { WebCommandRequest } from '../../../../src/interfaces/web/transport.js';
import { completed, failure, rejected } from '../../../../src/application/contracts.js';
import type { WorkflowOperation } from '../../../../src/domain/workflow-operation.js';
import { WorkflowOperationService } from '../../../../src/application/workflow-operation-service.js';
import type { WorkflowOperationStore } from '../../../../src/application/ports/workflow-operation.js';
import { projectReviewRecoveryCard } from '../../../../src/application/projections/workflow-board.js';
import { BoardProjectionBuilder } from '../../../../src/application/projections/board-readers.js';
import { reviewEntryBlock } from '../../../../src/application/review-entry-availability.js';
import { makeCard } from '../../../fixtures/board-projection.js';
import { memoryExecutionActivity } from '../../../fixtures/execution-activity.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview, requestedChangesReview } from '../../../fixtures/mission-builders.js';
import { missionId } from '../../../../src/domain/mission.js';
import { applyImplementerCommand, changeRevision } from '../../../../src/domain/review.js';

test('production-decorated admission stays durable, idempotent and queryable without foreground dispatch (PX-0058.01)', async () => {
  const { workflowFailureController } = await import('../../../../src/composition/workflow-cli.js');
  const { registerWorkflowReads } = await import('../../../../src/interfaces/web/workflow-route.js');
  const operation = { id: 'durable-operation', repositoryId: 'repo', missionId: 'task-test', requestKey: 'delivery',
    command: 'active:execute', generation: 0, phase: 'accepted', providerStarted: false, agent: 'codex', reviewer: null,
    originalStatus: 'refined', previousAssignee: null, owner: null, createdAt: 'start', updatedAt: 'start', reason: null } as WorkflowOperation;
  let dispatches = 0;
  let admissions = 0;
  const durable: BoardCommandDispatcher = {
    canExecute: () => true,
    async admit(request) { admissions++; assert.equal(request.requestKey, operation.requestKey); return { status: 'accepted', operation }; },
    async operation(id) { return id === operation.id ? operation : null; },
    async current(mission) { return mission === operation.missionId ? operation : null; },
    async dispatch<T>() { dispatches++; return failure<T>('execution', 'foreground wait path must not run'); },
  };
  const controller = workflowFailureController(durable, id => durable.operation!(id), undefined, mission => durable.current!(mission));
  const replies: Array<{ status: number; body: unknown }> = [];
  const reply = () => {
    const captured = { status: 0, body: undefined as unknown };
    replies.push(captured);
    return { code(value: number) { captured.status = value; return this; }, type() { return this; },
      send(value: unknown) { captured.body = value; } } as unknown as FastifyReply;
  };
  const command = { kind: 'active:execute', missionId: 'task-test', missionStatusAtRequest: 'refined', requestKey: 'delivery' } as const;

  await admitWebWorkflow(reply(), controller, command, () => {});
  await admitWebWorkflow(reply(), controller, command, () => {});
  assert.equal(admissions, 2);
  assert.equal(dispatches, 0, 'normal web admission never enters the synchronous CLI waiter');
  for (const accepted of replies) {
    assert.equal(accepted.status, 202);
    assert.deepEqual((accepted.body as { value: unknown }).value,
      { operationId: operation.id, phase: 'accepted', statusUrl: `/api/operations/${operation.id}` });
  }

  let statusHandler: (request: unknown, reply: unknown) => Promise<unknown> = async () => {};
  registerWorkflowReads({ get: (_path: string, handler: typeof statusHandler) => { statusHandler = handler; } } as never, () => controller);
  let statusBody: unknown;
  await statusHandler({ params: { id: operation.id } }, { code() { return this; }, send(value: unknown) { statusBody = value; } });
  assert.equal((statusBody as { operation: { id: string; phase: string } }).operation.id, operation.id);
  assert.equal((statusBody as { operation: { id: string; phase: string } }).operation.phase, 'accepted');
});

test("workflow admission carries review identity and its stale-status guard without a measurement payload (TASK-2822)", async () => {
  let received: BoardCommandRequest | undefined;
  let status = 0;
  let refreshed = false;
  const reply = { code(value: number) { status = value; return this; }, type() { return this; }, send() {} } as unknown as FastifyReply;
  const dispatcher: BoardCommandDispatcher = { canExecute: () => true, dispatch: async () => failure('execution', 'unused'),
    admit: async request => { received = request; return failure('conflict', 'stale Mission version'); } };
  await admitWebWorkflow(reply, dispatcher, { kind: 'review:submit', missionId: 'task-test', missionStatusAtRequest: 'active',
    requestKey: 'delivery' } as WebCommandRequest, () => { refreshed = true; });
  assert.equal(status, 409);
  assert.equal(refreshed, true, 'the refusal refreshes the projection before it is returned (PX-0095.10)');
  assert.equal(received?.payload, undefined);
  assert.equal(received?.missionStatusAtRequest, 'active');
  assert.equal(received?.requestKey, 'delivery');
  assert.equal(received?.actor, 'board', 'plain browser review reaches admission with Board authority');
});

test('web Stop run answers only after settlement and preserves pending-stop guidance (TASK-2839)', async () => {
  let settle!: (value: BoardCommandResult<{ stopped: boolean }>) => void;
  const pending = new Promise<BoardCommandResult<{ stopped: boolean }>>(resolve => { settle = resolve; });
  let status = 0;
  const bodies: unknown[] = [];
  const reply = { code(value: number) { status = value; return this; }, type() { return this; }, send(value: unknown) { bodies.push(value); } } as unknown as FastifyReply;
  const dispatcher: BoardCommandDispatcher = { canExecute: () => true, dispatch: <T>() => pending as Promise<BoardCommandResult<T>> };
  const request = admitWebWorkflow(reply, dispatcher, { kind: 'workflow:stop', missionId: 'task-test', missionStatusAtRequest: 'review' }, () => {});
  await Promise.resolve();
  assert.equal(bodies.length, 0, 'the route has not reported completion before settlement confirmation');
  settle(completed({ stopped: true }));
  await request;
  assert.equal(status, 200);
  assert.equal((bodies[0] as { status: string }).status, 'completed');

  const guidance = 'Inspect px history task-test list; verify the current process start identity, then rerun px stop task-test.';
  const conflict: BoardCommandDispatcher = { canExecute: () => true, dispatch: async () => failure('conflict', guidance) };
  await admitWebWorkflow(reply, conflict, { kind: 'workflow:stop', missionId: 'task-test', missionStatusAtRequest: 'review' }, () => {});
  assert.equal(status, 409);
  assert.match(JSON.stringify(bodies.at(-1)), /px history task-test list/);
  assert.match(JSON.stringify(bodies.at(-1)), /process start identity/);
});

test('authenticated web review carries ordinary review capability and no minted operator authority (TASK-2839)', async () => {
  let received: BoardCommandRequest | undefined;
  let refreshed = false;
  let body: unknown;
  const guidance = 'Wait for workflow review-owner to settle before resuming the Review.';
  const reply = { code(value: number) { assert.equal(value, 409); return this; }, type() { return this; },
    send(value: unknown) { assert.equal(refreshed, true); body = value; } } as unknown as FastifyReply;
  const dispatcher: BoardCommandDispatcher = { canExecute: () => true, dispatch: async () => failure('execution', 'unused'),
    admit: async request => { received = request; return failure('conflict', guidance); } };
  await admitWebWorkflow(reply, dispatcher, { kind: 'review:submit', missionId: 'task-test', missionStatusAtRequest: 'review',
    requestKey: 'resume-once' }, () => { refreshed = true; });
  assert.match(JSON.stringify(body), /review-owner to settle/);
  assert.equal(received?.kind, 'review:submit');
  assert.deepEqual([...received!.capabilities], ['review:submit']);
  assert.equal(received?.actor, 'board', 'the transport cannot mint generic operator authority');
  assert.equal(received?.invocation, undefined, 'the transport cannot supply CLI argv');
});

for (const change of ['reviewer block', 'active reviewer block', 'action limit', 'unavailable facts', 'unreadable action history'] as const) {
  test(`stale Board Resume refuses a same-version ${change} before claiming work (TASK-2882.01)`, async t => {
    const slug = missionId('task-test');
    const active = change === 'active reviewer block' || change === 'unreadable action history';
    const prior = requestedChangesReview(slug, { startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T11:00:00Z' });
    const decision = prior.rounds[0].decision;
    assert.equal(decision?.kind, 'changes-requested');
    const review = active ? applyImplementerCommand(prior, { type: 'submit-resolution', respondedAt: '2026-08-04T12:00:00Z',
      resultingRevision: changeRevision('repaired-candidate'),
      resolutions: decision.findings.map(finding => ({ findingId: finding.id, kind: 'fixed', evidence: 'candidate' })),
    }) : pendingReview(slug);
    const lane = active ? 'active' : 'review';
    const mission = fixtureMission(slug, { status: lane, review });
    const missions = inMemoryTransitionStore(mission);
    const { version } = await missions.load();
    const absent = async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } });
    let insertions = 0;
    const operations: WorkflowOperationStore = {
      activity: memoryExecutionActivity(), readOnly: work => work(), transaction: work => work(),
      get: async () => null, byRequest: async () => null, current: async () => null,
      open: async () => [], latest: async () => null, latestByMission: async () => [],
      insert: async () => { insertions++; }, replace: async () => assert.fail('refusal has no operation to replace'),
    };
    let changed = false;
    const builder = new BoardProjectionBuilder(
      { loadAllMissions: async () => [mission], loadMission: async () => mission, getSourceFacts: () => [] },
      { loadReviews: async () => new Map([[slug, { review, approval: null }]]) },
      { observeGate: async () => ({ state: 'passed', note: null }) },
      { loadAgentAvailability: async () => [], loadAssignedAgent: async () => null, loadRunningSessions: async () => [] },
      { loadRepositoryId: async () => mission.repositoryId, loadHeadCommit: async () => 'repaired-candidate' },
      { loadOperationLog: async () => [] },
      { reviewExecution: absent, reviewActions: { limitForMission: () => 40, loadActions: async () => {
        if (changed) { throw new Error('Review action history contains an invalid record'); }
        return [];
      } } },
    );
    const readCard = async () => {
      if (changed && change === 'unavailable facts') { throw new Error('Review card read failed'); }
      if (change === 'unreadable action history') { return (await builder.buildMissionCard(slug))!; }
      const block = await reviewEntryBlock(mission, {
        worktree: null, head: () => review.rounds[0].subject.revision, sameReviewedChange: undefined,
        providerEnabled: () => true,
        routing: () => ({ eligibleFamilies: () => ['claude'], launcherStatus: () => ({ supported: true, detail: 'fixture' }),
          isBlocked: async () => changed && (change === 'reviewer block' || active), nominate: () => 'claude', runtimeMatrix: () => [] }),
      });
      return projectReviewRecoveryCard(makeCard({
        id: slug, status: lane, lane, reviewPhase: active ? 'fixing' : 'reviewing', reviewPreparationPending: active,
        reviewEntryBlock: block, reviewActions: { used: changed && change === 'action limit' ? 1 : 0, limit: 1, limitHit: null },
      }), absent);
    };
    const dispatch = t.mock.fn(async () => failure('execution', 'unexpected dispatch'));
    const launch = t.mock.fn(async () => {});
    const reviewCard = t.mock.fn(readCard);
    const service = new WorkflowOperationService(operations, missions,
      { canExecute: () => true, dispatch: <T>() => dispatch() as Promise<BoardCommandResult<T>> },
      { identity: () => ({ pid: 1, identity: 'fixture' }), launch, alive: async () => false, stop: async () => false },
      mission.repositoryId, async () => 'codex', async () => {}, undefined, undefined, undefined, undefined, undefined, absent, undefined, reviewCard);
    assert.equal((await readCard()).reviewRecovery?.action, 'acknowledge-and-resume');
    changed = true;
    if (change === 'unreadable action history') {
      const card = await readCard();
      assert.equal(card.reviewActions, null);
      assert.equal(card.commands.find(command => command.command === 'review')?.enabled, false);
      assert.equal((await builder.build()).attentionQueue.find(item => item.missionId === slug)?.action, null);
    }
    const guidance = { 'reviewer block': /claude is currently blocked/, 'active reviewer block': /claude is currently blocked/,
      'action limit': /directly as the operator/,
      'unreadable action history': /Restore the recorded review action history/,
      'unavailable facts': /Current Review recovery facts are unavailable/ }[change];
    const unavailable = change === 'unavailable facts';
    const reply = { code(value: number) { assert.equal(value, unavailable ? 503 : 409); return this; }, type() { return this; },
      send(value: unknown) { assert.match(JSON.stringify(value), guidance); } } as unknown as FastifyReply;
    const refresh = t.mock.fn(async () => { assert.match((await readCard()).reviewRecovery!.guidance, guidance); });
    await admitWebWorkflow(reply, service, { kind: 'review:submit', missionId: slug,
      missionStatusAtRequest: lane, requestKey: 'stale-resume' }, refresh);
    assert.equal(refresh.mock.callCount(), unavailable ? 0 : 1);
    if (change === 'unreadable action history') {
      await admitWebWorkflow(reply, service, { kind: 'review:submit', missionId: slug,
        missionStatusAtRequest: lane, requestKey: 'new-resume-key' }, refresh);
    }
    if (unavailable) {
      reviewCard.mock.mockImplementationOnce(() => { throw new Error('Review card reader did not start'); });
      const direct = await service.admit({ actor: 'operator', kind: 'review:submit', missionId: slug,
        operationId: 'direct-review', capabilities: new Set(['review:submit']), invocation: { command: 'review', args: [slug] } });
      assert.equal(direct.status, 'failed');
      if (direct.status === 'failed') { assert.equal(direct.error?.kind, 'unavailable'); }
    }
    assert.equal(insertions, 0);
    assert.equal(launch.mock.callCount(), 0);
    assert.equal(dispatch.mock.callCount(), 0);
    assert.deepEqual(await missions.load(), { kind: 'found', mission, version });
  });
}

test('activation contract refusals are validation responses rather than unavailable (TASK-2750 F8)', async () => {
  let status = 0;
  const reply = { code(value: number) { status = value; return this; }, type() { return this; }, send() {} } as unknown as FastifyReply;
  const dispatcher: BoardCommandDispatcher = { canExecute: () => true, dispatch: async () => failure('execution', 'unused'),
    admit: async () => failure('validation', 'Mission brief is incomplete') };
  await admitWebWorkflow(reply, dispatcher, { kind: 'active:execute', missionId: 'task-test', missionStatusAtRequest: 'refined' }, () => {});
  assert.equal(status, 400);
});

test('workflow capability rejection returns forbidden without invalidating the board (TASK-2750)', async () => {
  let status = 0;
  let body: unknown;
  let invalidated = false;
  const reply = { code(value: number) { status = value; return this; }, type() { return this; },
    send(value: unknown) { body = value; } } as unknown as FastifyReply;
  const dispatcher: BoardCommandDispatcher = { canExecute: () => true, dispatch: async () => failure('execution', 'unused'),
    admit: async () => rejected('capability', 'Workflow command is not available') };
  await admitWebWorkflow(reply, dispatcher, { kind: 'active:execute', missionId: 'task-test', missionStatusAtRequest: 'refined' },
    () => { invalidated = true; });
  assert.equal(status, 403);
  assert.equal(invalidated, false);
  assert.deepEqual((body as { error: unknown }).error, { kind: 'capability', message: 'Workflow command is not available' });
});

test('settled retry returns the recorded terminal outcome with HTTP 200 (TASK-2750)', async () => {
  for (const phase of ['completed', 'blocked', 'interrupted', 'stopped'] as const) {
    let status = 0;
    let body: { status: string; value?: unknown; error: { message: string } } | undefined;
    const reply = { code(value: number) { status = value; return this; }, type() { return this; }, send(value: unknown) { body = value as typeof body; } } as unknown as FastifyReply;
    const dispatcher: BoardCommandDispatcher = { canExecute: () => true, dispatch: async () => failure('execution', 'unused'),
      admit: async () => ({ status: 'accepted', operation: { id: 'retained', phase, reason: 'retained outcome' } as import('../../../../src/application/ports/workflow-operation.js').WorkflowOperationRecord }) };
    await admitWebWorkflow(reply, dispatcher, { kind: 'active:execute', missionId: 'task-test', missionStatusAtRequest: 'refined', requestKey: 'retry' }, () => {});
    assert.equal(status, 200);
    assert.ok(body);
    assert.equal(body.status, phase === 'completed' ? 'completed' : phase === 'stopped' ? 'cancelled' : 'failed');
    assert.deepEqual(body.value, { operationId: 'retained', phase });
    if (phase !== 'completed') { assert.equal(body.error.message, 'retained outcome'); }
  }
});

test('workflow status reads bound identities and expose the retained operation (TASK-2750)', async () => {
  const { registerWorkflowReads } = await import('../../../../src/interfaces/web/workflow-route.js');
  let handler: (request: unknown, reply: unknown) => Promise<unknown> = async () => {};
  const operation = { id: 'operation', missionId: 'task-test', command: 'active:execute', phase: 'executing', generation: 2, owner: null, agent: 'custom', reviewer: null, createdAt: 'start', updatedAt: 'now', reason: null };
  const reads: string[] = [];
  registerWorkflowReads({ get: (path: string, callback: typeof handler) => { assert.equal(path, '/api/operations/:id'); handler = callback; } } as never,
    () => ({ operation: async (id: string) => { reads.push(id); return id === operation.id ? operation : null; } }) as never);
  let status = 200;
  let body: unknown;
  const reply = { code(value: number) { status = value; return this; }, send(value: unknown) { body = value; } };
  await handler({ params: { id: 'x'.repeat(129) } }, reply);
  assert.equal(status, 400);
  assert.deepEqual(reads, []);
  await handler({ params: { id: 'missing' } }, reply);
  assert.equal(status, 404);
  await handler({ params: { id: operation.id } }, reply);
  assert.deepEqual(body, { operation });
  assert.deepEqual(reads, ['missing', 'operation']);
});

for (const error of [new Error('offline'), 'offline']) {
  test(`admission boundary reports ${typeof error} failures as unavailable (TASK-2750)`, async () => {
    let status = 0;
    let body: { error?: { message: string } } = {};
    const reply = { code(value: number) { status = value; return this; }, type() { return this; }, send(value: typeof body) { body = value; } } as unknown as FastifyReply;
    const dispatcher: BoardCommandDispatcher = { canExecute: () => true, dispatch: async () => failure('execution', 'unused'), admit: async () => { throw error; } };
    assert.equal(await admitWebWorkflow(reply, dispatcher, { kind: 'active:execute', missionId: 'task-test', missionStatusAtRequest: 'refined' }, () => { assert.fail('failed admission must not invalidate'); }), true);
    assert.equal(status, 503);
    assert.equal(body.error?.message, 'offline');
  });
}
