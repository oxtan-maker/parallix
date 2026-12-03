import { memoryExecutionActivity } from '../../fixtures/execution-activity.js';
import { missionId, missionLabels } from '../../../src/domain/mission.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { ExecuteMissionService } from '../../../src/application/execute-mission-service.js';
import { makeExecutePorts } from '../../fixtures/execute-mission-ports.js';
import { missionBrief } from '../../../src/domain/mission-brief.js';
import { failureReason } from '../../../src/domain/failure-reason.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowOperationService } from '../../../src/application/workflow-operation-service.js';
import type { WorkflowOperationStore, WorkflowProcessPort } from '../../../src/application/ports/workflow-operation.js';
import type { LaneTransitionEvent } from '../../../src/domain/board-event.js';
import type { WorkflowOperation } from '../../../src/domain/workflow-operation.js';
import { missionVersion, type MissionTransitionStore } from '../../../src/application/domain-ports.js';
import type { BoardCommandRequest } from '../../../src/application/controller/board-command.js';
import { completed, failure } from '../../../src/application/contracts.js';
import { fixtureMission, pendingReview, requestedChangesReview } from '../../fixtures/mission-builders.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { requestReviewIntervention, applyReviewerCommand, currentReviewRound, reviewFindingId } from '../../../src/domain/review.js';
import { bindReviewOperatorResume } from '../../../src/composition/review-operator-resume.js';

function fixture(draftInput = false, wait?: { now(): number; timeoutMs: number }, preparation: {
  select?: ConstructorParameters<typeof WorkflowOperationService>[5];
  draft?: ConstructorParameters<typeof WorkflowOperationService>[7];
  eligible?: (_agent: string) => Promise<boolean>;
  reviewExecution?: ConstructorParameters<typeof WorkflowOperationService>[12];
  revision?: () => string | null;
  landedSquash?: (_mission: string) => string | null;
} = {}) {
  const rows = new Map<string, WorkflowOperation>();
  let tail: Promise<unknown> = Promise.resolve();
  let writing = false;
  const activity = memoryExecutionActivity();
  const operations: WorkflowOperationStore = {
    activity,
    readOnly: work => tail.then(work),
    transaction<T>(work: () => Promise<T>): Promise<T> {
      const next = tail.then(async () => {
        writing = true;
        try { return await work(); } finally { writing = false; }
      });
      tail = next.catch(() => {}); return next;
    },
    async get(id) { return rows.get(id) ?? null; },
    async byRequest(mission, key) { return [...rows.values()].find(row => row.missionId === mission && row.requestKey === key) ?? null; },
    async current(mission) { return [...rows.values()].find(row => row.missionId === mission && ['accepted', 'executing', 'stopping'].includes(row.phase)) ?? null; },
    async open() { return [...rows.values()].filter(row => ['accepted', 'executing', 'stopping'].includes(row.phase)); },
    async latest(mission) { return [...rows.values()].filter(row => row.missionId === mission).at(-1) ?? null; },
    async latestByMission() { return [...rows.values()]; },
    async insert(row) { rows.set(row.id, row); },
    async replace(row, generation) { assert.equal(rows.get(row.id)?.generation, generation); rows.set(row.id, row); },
  };
  const missions = new Map(['task-one', 'task-two'].map(slug => [slug, fixtureMission(slug, { status: 'refined' })]));
  const events: string[] = [];
  const laneEvents: LaneTransitionEvent[] = [];
  const versions = new Map<string, number>();
  const store: MissionTransitionStore = {
    async load(id) { const mission = missions.get(id); return mission ? { kind: 'found', mission, version: missionVersion(versions.get(id) ?? 1) } : { kind: 'missing' }; },
    async save(mission) { missions.set(mission.id, mission); const version = (versions.get(mission.id) ?? 1) + 1; versions.set(mission.id, version); return missionVersion(version); },
    async saveWithTransition(mission, _version, event) { const version = await store.save(mission, _version); events.push(`${event.from}:${event.to}`); laneEvents.push(event); return version; },
  };
  let live: boolean | null = true;
  let stopped = true;
  let failLaunch = false;
  let effectsSettled = true;
  const launches: string[] = [];
  const processes: WorkflowProcessPort = {
    identity() { return { pid: 100, identity: 'owner-start' }; },
    async launch(id) { launches.push(id); if (failLaunch) { throw new Error('spawn failed'); } },
    async alive() { return live; }, async effectsSettled() { return effectsSettled; }, async stop() { return stopped; },
  };
  const publications: Array<Parameters<typeof activity.publish>[0] & { sourceId: string }> = [];
  const publish = activity.publish;
  activity.publish = async (event, sourceId) => { publications.push({ ...event, sourceId }); await publish(event, sourceId); };
  const openService = () => new WorkflowOperationService(operations, store, { canExecute: () => true, async dispatch<T>() { return completed({} as T); } }, processes,
    repositoryId('parallix'), preparation.select ?? (async () => 'codex'), async () => {}, preparation.draft ?? (draftInput ? async () => ({ title: 'Backlog source', labels: [], status: 'backlog' }) : undefined), undefined, wait, preparation.eligible ?? (async () => true), preparation.revision,
    preparation.reviewExecution ?? (async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } })), preparation.landedSquash);
  return { service: openService(), openService, store, operations, activity, missions, events, laneEvents, launches, publications, processes, isWriting: () => writing, setLaunchFailure: (value: boolean) => { failLaunch = value; }, setEffectsSettled: (value: boolean) => { effectsSettled = value; }, setLive: (value: boolean | null) => { live = value; }, setStopped: (value: boolean) => { stopped = value; } };
}
function request(id = 'request-one', mission = 'task-one'): BoardCommandRequest {
  return { operationId: id, requestKey: id, actor: 'board', kind: 'active:execute', missionId: mission, missionStatusAtRequest: 'refined', capabilities: new Set(['active:execute']) };
}

test('direct rebase admission owns a durable generation without changing the mission lane (TASK-2835)', async () => {
  const f = fixture();
  const admitted = await f.service.admit({ actor: 'operator', operationId: 'rebase-one', requestKey: 'rebase-one', kind: 'rebase:run',
    missionId: 'task-one', missionStatusAtRequest: 'refined', capabilities: new Set(['rebase:run']),
    invocation: { command: 'rebase', args: ['task-one'] } });
  assert.equal(admitted.status, 'accepted');
  assert.equal(admitted.status === 'accepted' && admitted.operation.command, 'rebase:run');
  assert.equal(admitted.status === 'accepted' && admitted.operation.generation, 0);
  assert.equal(f.missions.get('task-one')?.status, 'refined');
  assert.deepEqual(f.launches, ['rebase-one']);
});

test('review disconnect preserves detached completion across service restart and explicit stop excludes replacement (wr-detached-review-client-fences-verdict, TASK-2826)', async () => {
  const f = fixture();
  f.missions.set('task-one', fixtureMission('task-one', { status: 'review' }));
  const cancellation = { requested: false, stopOwnedWorkflow: false };
  const review = { ...request(), kind: 'review:submit' as const, missionStatusAtRequest: 'review',
    capabilities: new Set(['review:submit' as const]), cancellation };
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  let running: Promise<void> | undefined;
  let verdict = false;
  f.processes.launch = async id => {
    f.launches.push(id);
    running = f.service.run(id, async () => {
      cancellation.requested = true;
      await held;
      await f.service.assertOwner(id, 1);
      verdict = true;
      return completed({});
    });
    await f.operations.transaction(async () => {});
  };
  try {
    assert.match((await f.service.dispatch(review)).error!.message, /continues independently/);
    const executing = await f.service.operation('request-one');
    assert.equal(executing?.phase, 'executing');
    assert.equal(executing.generation, 1);
    const restarted = f.openService();
    await restarted.recover();
    const replay = await restarted.admit({ ...review, operationId: 'duplicate', cancellation: undefined });
    assert.equal(replay.status, 'accepted');
    assert.deepEqual(replay.operation, executing);
    assert.equal((await restarted.admit({ ...review, operationId: 'competitor', requestKey: 'competitor', cancellation: undefined })).status, 'failed');
    assert.deepEqual(f.launches, ['request-one'], 'recovery and replay cannot relaunch the held owner');
  } finally { release(); await running; }
  assert.equal(verdict, true);
  assert.equal((await f.service.operation('request-one'))?.phase, 'completed');
  f.processes.launch = async () => {};
  const next = { ...review, operationId: 'next', requestKey: 'next', cancellation: undefined };
  assert.equal((await f.service.admit(next)).status, 'accepted');
  f.setEffectsSettled(false);
  assert.equal((await f.service.stop('task-one')).status, 'failed');
  assert.equal((await f.service.admit({ ...next, operationId: 'replacement', requestKey: 'replacement' })).status, 'failed');
  f.setEffectsSettled(true);
  assert.equal((await f.service.stop('task-one')).status, 'completed');
  await assert.rejects(() => f.service.assertOwner('next', 0), /fenced|stopped/);
});

test('review disconnect during admission cancels before insertion or leaves a valid detached launch (TASK-2826)', async () => {
  for (const boundary of ['load', 'insert'] as const) {
    const f = fixture();
    f.missions.set('task-one', fixtureMission('task-one', { status: 'review' }));
    const cancellation = { requested: false, stopOwnedWorkflow: false };
    if (boundary === 'load') {
      const load = f.store.load;
      f.store.load = async id => { cancellation.requested = true; return load(id); };
    } else {
      const insert = f.operations.insert;
      f.operations.insert = async row => { await insert(row); cancellation.requested = true; };
    }
    const result = await f.service.admit({ ...request(), kind: 'review:submit', missionStatusAtRequest: 'review',
      capabilities: new Set(['review:submit']), cancellation });
    assert.equal(result.status, boundary === 'load' ? 'cancelled' : 'accepted');
    assert.equal(f.launches.length, boundary === 'load' ? 0 : 1);
    if (boundary === 'insert') {
      await f.service.run('request-one', async () => completed({}));
      assert.equal((await f.service.operation('request-one'))?.phase, 'completed');
    }
  }
});

test('accepted continuation does not repeat activation before workspace preparation (TASK-2822)', async t => {
  t.after(() => configureMissionWriteAuthorization(null));
  const f = fixture();
  await f.service.admit(request());
  let saves = 0;
  const save = f.store.save.bind(f.store);
  f.store.save = async (...args) => { saves++; return save(...args); };
  const { ports } = makeExecutePorts({ missionTransitions: f.store, workspace: {
    preflight: async () => { assert.equal(saves, 0, 'continuation cannot activate again'); return false; },
  } });
  await f.service.run('request-one', async () => {
    configureMissionWriteAuthorization({ operationId: 'request-one', start: (await f.service.operation('request-one'))!, assert: async () => {} });
    try { return await new ExecuteMissionService(ports).execute({ operationId: 'worker', slug: 'task-one', agent: 'codex', capabilities: new Set(['active:execute']) }); }
    finally { configureMissionWriteAuthorization(null); }
  });
  assert.equal(f.missions.get('task-one')?.status, 'refined', 'only the original activation is compensated');
});

test('prelaunch compensation cannot undo a newer Mission write (TASK-2822)', async () => {
  const f = fixture();
  await f.service.admit(request());
  const loaded = await f.store.load(missionId('task-one'));
  assert.equal(loaded.kind, 'found');
  if (loaded.kind !== 'found') { throw new Error('fixture missing'); }
  await f.store.save({ ...loaded.mission, title: 'newer work' }, loaded.version);
  await f.service.startupFailed('request-one', 'launcher failed');
  assert.equal(f.missions.get('task-one')?.status, 'active');
  assert.equal(f.missions.get('task-one')?.title, 'newer work');
});

test('typed nested activity restores its parent and waiting never becomes provider execution (TASK-2822)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    const event = { missionId: missionId('task-one'), operationId: 'request-one', phase: 'review-response' as const,
      state: 'running' as const, summary: 'answering findings', agent: agentFamily('codex'), processId: 200,
      blockedReason: null, occurredAt: new Date().toISOString() };
    await f.service.activity('request-one', 1, event, 'child');
    assert.equal((await f.operations.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event.summary, 'answering findings');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'child');
    assert.equal((await f.operations.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event.summary, 'preparing workflow');
    await f.service.providerStarted('request-one', 1, 'codex');
    await f.service.activity('request-one', 1, { ...event, phase: 'waiting', summary: 'waiting for capacity', agent: null }, 'request-one');
    const current = (await f.service.operation('request-one'))!;
    assert.equal(current.phase, 'executing');
    assert.equal(current.providerStarted, true);
    assert.equal((await f.operations.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event.phase, 'waiting');
    return completed({});
  });
});

test('a same-parent child ending out of order cannot clear a later live child (TASK-2822)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    const event = { missionId: missionId('task-one'), operationId: 'request-one', phase: 'review' as const,
      state: 'running' as const, summary: 'first child', agent: agentFamily('claude'), processId: 200,
      blockedReason: null, occurredAt: new Date().toISOString() };
    await f.service.activity('request-one', 1, event, 'first');
    await f.service.activity('request-one', 1, { ...event, summary: 'later child', agent: agentFamily('codex') }, 'later');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'first');
    const current = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(current.frames.at(-1)?.event.summary, 'later child');
    assert.equal(current.frames.at(-1)?.event.agent, 'codex');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'later');
    const resumed = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(resumed.frames.length, 1);
    assert.equal(resumed.frames[0].event.summary, 'preparing workflow');
    return completed({});
  });
});

test('failed nested work survives bracket cleanup until supported parent continuation (TASK-2822)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    const event = { missionId: missionId('task-one'), operationId: 'request-one', phase: 'review' as const,
      state: 'running' as const, summary: 'reviewer running', agent: agentFamily('claude'), processId: 200,
      blockedReason: null, occurredAt: new Date().toISOString() };
    await f.service.activity('request-one', 1, event, 'reviewer');
    await f.service.activity('request-one', 1, { ...event, state: 'blocked', blockedReason: 'Review needs a reserved decision' }, 'reviewer');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'reviewer');
    const failed = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(failed.frames.at(-1)?.event.blockedReason, 'Review needs a reserved decision');
    await f.service.activity('request-one', 1, { ...event, summary: 'supported continuation', agent: null }, 'request-one');
    await f.service.activity('request-one', 1, { ...event, state: 'blocked', blockedReason: 'late child failure' }, 'reviewer');
    const continued = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(continued.frames.length, 1);
    assert.equal(continued.frames[0].event.summary, 'supported continuation');
    return completed({});
  });
});

test('workflow settlement retains an actionable child blocker over a generic exit status (PX-0063)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    await f.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'execute', state: 'blocked',
      summary: 'repair certification blocked', agent: null, processId: 100,
      blockedReason: 'Outstanding repair requires its original authorized verifier before integration',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Child workflow returned a nonzero status', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  const operation = await f.service.operation('request-one');
  assert.equal(operation?.phase, 'blocked');
  assert.equal(operation?.reason, 'Outstanding repair requires its original authorized verifier before integration');

  const unavailable = fixture();
  await unavailable.service.admit(request());
  unavailable.activity.loadMissionCurrentWork = async () => { throw new Error('activity unavailable'); };
  await unavailable.service.run('request-one', async () => failure('execution', 'Workflow exited with status 1', [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 })));
  assert.equal((await unavailable.service.operation('request-one'))?.reason, 'Workflow exited with status 1');

  const stale = fixture();
  await stale.service.admit(request());
  const older = {
    missionId: missionId('task-one'), operationId: 'older-operation', phase: 'recovery' as const,
    state: 'blocked' as const, summary: 'older blocker', agent: null, processId: 99,
    blockedReason: 'An older operation was blocked', occurredAt: new Date().toISOString(),
  };
  stale.activity.loadMissionCurrentWork = async () => [{
    missionId: missionId('task-one'), operationId: 'request-one', frames: [], closedSources: [],
    supersededOperations: [], retainedBlocker: older, terminal: null,
  }];
  await stale.service.run('request-one', async () => failure('execution', 'Workflow exited with status 1', [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 })));
  assert.equal((await stale.service.operation('request-one'))?.reason, 'Workflow exited with status 1',
    'an older recovery blocker cannot replace this operation response');

  const unmarked = fixture();
  await unmarked.service.admit(request());
  await unmarked.service.run('request-one', async () => {
    await unmarked.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'current blocker', agent: null, processId: 100,
      blockedReason: 'A current operation blocker', occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Workflow exited with status 1');
  });
  assert.equal((await unmarked.service.operation('request-one'))?.reason, 'Workflow exited with status 1',
    'diagnostic wording without the structured wrapper marker cannot substitute a blocker');
});

test('agent selection occurs outside admission writes and settled retries do not repeat it (TASK-2750)', async () => {
  let f: ReturnType<typeof fixture>;
  let selections = 0;
  f = fixture(false, undefined, { select: async () => {
    assert.equal(f.isWriting(), false, 'configuration and availability must not hold the writer');
    selections++;
    return 'codex';
  } });
  assert.equal((await f.service.admit(request())).status, 'accepted');
  await f.service.run('request-one', async () => completed({}));
  assert.equal((await f.service.admit(request())).status, 'accepted');
  assert.equal(selections, 1);
  assert.equal(f.launches.length, 1);
});

test('admission rechecks mission eligibility after external preparation (TASK-2750)', async () => {
  let f: ReturnType<typeof fixture>;
  f = fixture(false, undefined, { select: async () => {
    f.missions.set('task-one', fixtureMission('task-one', { status: 'done' }));
    return 'codex';
  } });
  assert.equal((await f.service.admit(request())).status, 'failed');
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.launches, []);
  assert.equal((await f.operations.open()).length, 0);
});

test('cancellation during external preparation prevents activation (TASK-2750)', async () => {
  const cancellation = { requested: false };
  const f = fixture(false, undefined, { select: async () => { cancellation.requested = true; return 'codex'; } });
  const result = await f.service.admit({ ...request(), cancellation });
  assert.equal(result.status, 'cancelled');
  assert.equal(result.error?.kind, 'cancelled');
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.launches, []);
});

test('missing mission rejects before consulting agent configuration (TASK-2750)', async () => {
  let selected = false;
  const f = fixture(false, undefined, { select: async () => { selected = true; throw new Error('configuration unavailable'); } });
  f.missions.delete('task-one');
  const result = await f.service.admit(request());
  assert.equal(result.status, 'failed');
  assert.equal(result.error?.kind, 'unavailable');
  assert.equal(selected, false);
});

test('draft source reads occur before the admission write transaction (TASK-2750)', async () => {
  let f: ReturnType<typeof fixture>;
  f = fixture(true, undefined, { draft: async () => {
    assert.equal(f.isWriting(), false, 'reading task files must not hold the writer');
    return { title: 'Backlog source', labels: [], status: 'backlog' };
  } });
  const result = await f.service.admit({ ...request('draft', 'task-new'), kind: 'draft:create',
    missionStatusAtRequest: 'backlog', capabilities: new Set(['draft:create']) });
  assert.equal(result.status, 'accepted');
  assert.equal(f.missions.get('task-new')?.status, 'backlog');
});

test('review continuation is admitted from integration without moving the mission (TASK-2750)', async () => {
  const f = fixture();
  f.missions.set('task-one', fixtureMission('task-one', { status: 'integration' }));
  const reviewRequest: BoardCommandRequest = { ...request(), kind: 'review:submit',
    missionStatusAtRequest: 'integration', capabilities: new Set(['review:submit']),
    invocation: { command: 'review', args: [] } };
  const admitted = await f.service.admit(reviewRequest);
  assert.equal(admitted.status, 'accepted');
  assert.deepEqual((await f.service.operation('request-one'))?.invocation, reviewRequest.invocation);
  let executed = false;
  await f.service.run('request-one', async () => {
    executed = true;
    return completed({});
  });
  assert.equal(executed, true);
  assert.equal(f.missions.get('task-one')?.status, 'review');
  assert.deepEqual(f.events, ['integration:review']);
});

test('active admission resumes review findings without ambient workflow authorization (PX-0055.01)', async t => {
  configureMissionWriteAuthorization(null);
  t.after(() => configureMissionWriteAuthorization(null));
  const f = fixture();
  f.missions.set('task-one', fixtureMission('task-one', {
    status: 'review',
    review: requestedChangesReview('task-one', {
      startedAt: '2026-11-10T10:00:00.000Z', decidedAt: '2026-11-10T10:30:00.000Z',
    }),
  }));

  const admitted = await f.service.admit({ ...request(), missionStatusAtRequest: 'review' });

  assert.equal(admitted.status, 'accepted', JSON.stringify(admitted));
  assert.equal(f.missions.get('task-one')?.status, 'active');
  assert.deepEqual(f.events, ['review:active']);
  assert.deepEqual(f.laneEvents[0]?.returnIdentity,
    { stage: 'agent-review', operationId: null, operationGeneration: null },
    'admission retains placement without inventing authority before a durable generation exists');
});

test('active admission places an operator-sent fixing round at human-review (PX-0055.01)', async t => {
  configureMissionWriteAuthorization(null);
  t.after(() => configureMissionWriteAuthorization(null));
  const f = fixture();
  // The same fixing round the agent case above holds, sent back by a human operator.
  const review = applyReviewerCommand(pendingReview('task-one', '2026-11-10T10:00:00.000Z'), {
    type: 'request-changes', source: { kind: 'operator', author: 'magnus' },
    decidedAt: '2026-11-10T10:30:00.000Z', comment: null,
    findings: [{ id: reviewFindingId('operator-finding'), summary: 'Human correction on the round', location: null }],
  });
  f.missions.set('task-one', fixtureMission('task-one', { status: 'review', review }));

  const admitted = await f.service.admit({ ...request(), missionStatusAtRequest: 'review' });

  assert.equal(admitted.status, 'accepted', JSON.stringify(admitted));
  assert.equal(f.missions.get('task-one')?.status, 'active');
  assert.equal(currentReviewRound(review).phase, 'fixing');
  assert.deepEqual(f.laneEvents[0]?.returnIdentity,
    { stage: 'human-review', operationId: null, operationGeneration: null },
    'the human who sent the round back owns the stage of its return');
});

test('browser review resumes a retained intervention through the same operator continuation as px review (wr-orphaned-browser-resume, TASK-2839)', async () => {
  const executed: BoardCommandRequest[] = [];
  const admitted: unknown[] = [];
  for (const shape of ['cli', 'browser'] as const) {
    const f = fixture();
    const pending = pendingReview('task-one');
    f.missions.set('task-one', fixtureMission('task-one', { status: 'review', review: pending }));
    const first = { ...request(), actor: 'board' as const, kind: 'review:submit' as const, missionStatusAtRequest: 'review',
      capabilities: new Set(['review:submit' as const]) };
    assert.equal((await f.service.admit(first)).status, 'accepted');
    const review = requestReviewIntervention(pending, {
      requestedAt: '2026-11-04T10:00:00.000Z', requestedBy: 'workflow', reason: 'MAX_ATTEMPTS',
    });
    await f.service.run(first.operationId, async () => {
      await f.store.save(fixtureMission('task-one', { status: 'review', review }), missionVersion(1));
      assert.equal((await f.service.stop('task-one')).status, 'completed');
      return completed({});
    });
    const cli: BoardCommandRequest = { operationId: shape, requestKey: shape, missionId: 'task-one', kind: 'review:submit',
      capabilities: new Set(['review:submit']), actor: 'operator', invocation: { command: 'review', args: ['task-one'] } };
    const browser: BoardCommandRequest = { operationId: shape, requestKey: shape, missionId: 'task-one', kind: 'review:submit', actor: 'board',
      missionStatusAtRequest: 'review', capabilities: new Set(['review:submit']) };
    const restarted = f.openService();
    const stopped = await restarted.operation(first.operationId);
    assert.deepEqual([stopped?.phase, stopped?.generation], ['stopped', 2]);
    const automatic = await restarted.admit({ ...browser, actor: 'automation' });
    assert.deepEqual(automatic, failure('conflict', 'Review stopped for the operator (MAX_ATTEMPTS). Inspect px status task-one for recovery.'));
    assert.equal(await restarted.operation(shape), null);
    const result = await restarted.admit(shape === 'cli' ? cli : browser);
    assert.equal(result.status, 'accepted', `${shape}: ${JSON.stringify(result)}`);
    const operation = await restarted.operation(shape);
    admitted.push({ command: operation?.command, actor: operation?.actor,
      permit: operation?.reviewOperatorResume?.recovery.action,
      invocation: { ...operation?.invocation } });
    await restarted.run(shape, async run => {
      executed.push(run);
      const ownedResume = bindReviewOperatorResume(f.store, true, {}, async () => ({
        workflow: { id: shape, phase: 'executing', reason: null },
        liveness: { workflow: true, coordinator: true, execution: false, reviewer: false },
      }), operation?.reviewOperatorResume);
      assert.equal((await ownedResume!.assess('task-one')).outcome, 'permitted', `${shape} recovery survives its own claimed workflow`);
      return completed({});
    });
    assert.deepEqual(await restarted.operation(first.operationId), stopped);
  }
  const expected = { command: 'review:submit', actor: 'operator', permit: 'acknowledge-and-resume', invocation: { command: 'review', args: ['task-one'] } };
  assert.deepEqual(admitted, [expected, expected]);
  assert.deepEqual(executed.map(run => [run.kind, run.actor]), [['review:submit', 'operator'], ['review:submit', 'operator']]);
});

for (const shape of ['cli', 'browser'] as const) {
  test(`${shape} recovery retains admission through its active-to-review transition (PX-0041.03)`, async () => {
    const f = fixture();
    const review = requestReviewIntervention(pendingReview('task-one'), {
      requestedAt: '2026-11-04T10:00:00.000Z', requestedBy: 'workflow', reason: 'MAX_ATTEMPTS',
    });
    f.missions.set('task-one', fixtureMission('task-one', { status: 'active', review }));
    const invocation = { command: 'review' as const, args: ['task-one', '--reviewer', 'configured-reviewer', '--actor', 'operator'] };
    const result = await f.service.admit({ operationId: shape, missionId: 'task-one', kind: 'review:submit',
      capabilities: new Set(['review:submit']), ...(shape === 'cli' ? {
        actor: 'operator', invocation,
      } : { actor: 'board', missionStatusAtRequest: 'active' }) });
    if (shape === 'cli') { assert.deepEqual((await f.service.operation(shape))?.invocation, invocation); }
    assert.equal(result.status, 'accepted', JSON.stringify(result));
    assert.equal(f.missions.get('task-one')?.status, 'review');
    let outcome: string | null = null;
    await f.service.run(shape, async () => {
      const operation = await f.service.operation(shape);
      const resume = bindReviewOperatorResume(f.store, true, {}, async () => assert.fail('the claimed operation must use its admission'), operation?.reviewOperatorResume);
      outcome = (await resume!.assess('task-one')).outcome;
      return completed({});
    });
    assert.equal(outcome, 'permitted');
    assert.equal((await f.service.operation(shape))?.phase, 'completed');
    assert.deepEqual(f.events, ['active:review']);
  });
}

test('browser review resumes only for an acknowledge-and-resume decision (TASK-2839)', async () => {
  const review = requestReviewIntervention(pendingReview('task-one'), {
    requestedAt: '2026-11-04T10:00:00.000Z', requestedBy: 'workflow', reason: 'MAX_ATTEMPTS',
  });
  const request: BoardCommandRequest = { operationId: 'resume', requestKey: 'resume', missionId: 'task-one', kind: 'review:submit', actor: 'board',
    missionStatusAtRequest: 'review', capabilities: new Set(['review:submit']) };

  const missingCapability = fixture();
  missingCapability.missions.set('task-one', fixtureMission('task-one', { status: 'review', review }));
  const capabilityRefusal = await missingCapability.service.admit({ ...request, capabilities: new Set() });
  assert.equal(capabilityRefusal.status, 'rejected');
  assert.equal(capabilityRefusal.error?.kind, 'capability');

  const unconfirmed = fixture(false, undefined, { reviewExecution: async () => ({ workflow: null,
    liveness: { workflow: false, coordinator: null, execution: false, reviewer: false } }) });
  unconfirmed.missions.set('task-one', fixtureMission('task-one', { status: 'review', review }));
  const recoveryRefusal = await unconfirmed.service.admit(request);
  assert.equal(recoveryRefusal.status, 'failed');
  assert.equal(recoveryRefusal.error?.kind, 'conflict');
  assert.match(recoveryRefusal.error?.message ?? '', /unconfirmed|unknown/i);
  assert.deepEqual(unconfirmed.launches, []);

  const healthy = fixture(false, undefined, { reviewExecution: async () => ({ workflow: null,
    liveness: { workflow: false, coordinator: true, execution: false, reviewer: false } }) });
  healthy.missions.set('task-one', fixtureMission('task-one', { status: 'review', review: pendingReview('task-one') }));
  const healthyRefusal = await healthy.service.admit(request);
  assert.equal(healthyRefusal.status, 'failed');
  assert.deepEqual(healthy.launches, []);

  const directLive = fixture(false, undefined, { reviewExecution: async () => ({ workflow: { id: 'other-review', phase: 'executing', reason: null },
    liveness: { workflow: true, coordinator: false, execution: false, reviewer: false } }) });
  directLive.missions.set('task-one', fixtureMission('task-one', { status: 'review', review }));
  const directRefusal = await directLive.service.admit({ ...request, missionStatusAtRequest: undefined,
    actor: 'operator', invocation: { command: 'review', args: ['task-one'] } });
  assert.equal(directRefusal.status, 'failed');
  assert.deepEqual(directLive.launches, [], 'pre-existing owned work is refused before direct CLI admission');
});

test('CLI review retains eligibility outside integration continuation (TASK-2750)', async () => {
  const cases = [
    { status: 'backlog', args: ['--submit'] },
    { status: 'done', args: ['--submit'] },
    { status: 'backlog', args: [] },
    { status: 'done', args: [] },
    { status: 'integration', args: ['--submit'] },
    { status: 'integration', args: ['--submit'] },
    { status: 'integration', args: ['--status'] },
  ] as const;
  for (const { status, args } of cases) {
    const f = fixture();
    f.missions.set('task-one', fixtureMission('task-one', { status }));
    const result = await f.service.admit({ ...request(), kind: 'review:submit',
      missionStatusAtRequest: status, capabilities: new Set(['review:submit']),
      invocation: { command: 'review', args } });
    assert.equal(result.status, 'rejected', `${status}: ${args.join(' ')}`);
    assert.equal(result.error?.kind, 'validation');
    assert.deepEqual(f.launches, []);
    assert.deepEqual(f.events, []);
    assert.equal((await f.operations.open()).length, 0);
  }
});

test('review invocation cannot make another workflow eligible (TASK-2750)', async () => {
  const f = fixture();
  f.missions.set('task-one', fixtureMission('task-one', { status: 'integration' }));
  const result = await f.service.admit({ ...request(), missionStatusAtRequest: 'integration',
    invocation: { command: 'review', args: [] } });
  assert.equal(result.status, 'rejected');
  assert.deepEqual(f.launches, []);
});

test('admission commits activation, lane event and preparing before execution (TASK-2750)', async () => {
  const f = fixture();
  const admitted = await f.service.admit(request());
  assert.equal(admitted.status, 'accepted');
  assert.equal(f.missions.get('task-one')?.status, 'active');
  assert.deepEqual(f.events, ['refined:active']);
  assert.deepEqual(f.publications.map(event => event.summary), ['preparing workflow']);
  const queued = (await f.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event;
  assert.deepEqual([queued?.state, queued?.actor, queued?.timeState, queued?.operationGeneration],
    ['running', 'parallix', 'waiting', 0], 'accepted intent is the explicit queue/admission boundary');
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const running = f.service.run('request-one', async () => {
    const started = (await f.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event;
    assert.deepEqual([started?.state, started?.actor, started?.timeState, started?.operationGeneration],
      ['running', 'parallix', 'working', 1], 'claimed intent is the explicit execution-start boundary');
    await barrier; return completed({});
  });
  try {
    const second = await f.service.admit(request('request-two', 'task-two'));
    assert.equal(second.status, 'accepted');
    assert.equal(f.missions.get('task-two')?.status, 'active');
  } finally { release(); await running; }
  assert.equal((await f.service.operation('request-one'))?.phase, 'completed');
});

test('duplicate requests join one identity, CLI/web races conflict, and duplicate workers execute once (TASK-2750)', async () => {
  const f = fixture();
  const results = await Promise.all([f.service.admit(request()), f.service.admit(request()), f.service.admit(request('competitor'))]);
  assert.deepEqual(results.map(result => result.status), ['accepted', 'accepted', 'failed']);
  assert.equal(f.launches.length, 1, 'duplicate requests do not spawn another supervisor (F3)');
  assert.deepEqual(f.events, ['refined:active']);
  let executions = 0;
  await Promise.all([f.service.run('request-one', async () => { executions++; return completed({}); }),
    f.service.run('request-one', async () => { executions++; return completed({}); })]);
  assert.equal(executions, 1);
});
test('invalid and stale admission preserves mission state (TASK-2750)', async () => {
  const f = fixture();
  for (const stale of [{ missionStatusAtRequest: 'active' }, { missionVersionAtRequest: missionVersion(2) }]) {
    const refused = await f.service.admit({ ...request(), actor: 'automation', ...stale });
    assert.equal(refused.status === 'accepted' ? null : refused.error?.kind, 'conflict');
  }
  assert.equal((await f.service.admit({ ...request(), capabilities: new Set() })).status, 'rejected');
  f.missions.set('task-one', fixtureMission('task-one', { status: 'done' }));
  assert.equal((await f.service.admit({ ...request(), missionStatusAtRequest: 'done' })).status, 'rejected');
  assert.deepEqual([f.events, await f.operations.open()], [[], []]);
});
test('landed payload requires operator action regardless of activity attribution (PX-0095.10)', async () => {
  const f = fixture(false, undefined, { landedSquash: () => 'landed-revision' });
  const { actor: _actor, ...actorless } = request();
  assert.equal((await f.service.admit(actorless as BoardCommandRequest)).status, 'rejected');
  for (const actor of ['board', 'automation'] as const) {
    const refused = await f.service.admit({ ...request(), actor });
    assert.deepEqual(refused, failure('conflict', 'The payload already landed. Run px integrate task-one --recover-landed to finish closeout'));
  }
  assert.deepEqual([f.events, f.launches, await f.operations.open()], [[], [], []]);
  const operator = await f.service.admit({ ...request(), actor: 'operator', activityActor: 'lead' });
  assert.equal(operator.status, 'accepted');
});
test('recovery dispatches accepted intent and never replays a crashed external workflow (TASK-2750)', async () => {
  const f = fixture(); await f.service.admit(request());
  await f.service.recover(); assert.equal(f.launches.length, 2);
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const run = f.service.run('request-one', async () => { await barrier; return completed({}); });
  try {
    await f.operations.transaction(async () => {});
    await publishNestedReview(f);
    f.setLive(false); await f.service.recover();
    assert.equal((await f.service.operation('request-one'))?.phase, 'interrupted');
    assert.equal((await f.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.terminal?.state, 'interrupted');
    assert.deepEqual(f.activity.snapshots()[0]?.frames, []);
    await f.service.recover();
  } finally { release(); await run; }
  assert.equal(f.launches.length, 2);
  assert.equal((await f.service.operation('request-one'))?.phase, 'interrupted');
});

test('stop refuses unconfirmed replacement and fences delayed writes after a settled stop (TASK-2750)', async () => {
  const f = fixture(); await f.service.admit(request());
  let release!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const run = f.service.run('request-one', async () => { await barrier; return completed({}); });
  try {
    await f.operations.transaction(async () => {});
    await publishNestedReview(f);
    f.setStopped(false);
    const pending = await f.service.stop('task-one');
    assert.equal(pending.status, 'failed');
    assert.match(pending.error!.message, /Inspect px history task-one/);
    assert.match(pending.error!.message, /verifying its current start identity matches/);
    assert.match(pending.error!.message, /rerun px stop task-one/);
    assert.equal(f.activity.snapshots()[0]?.frames.at(-1)?.sourceId, 'review-child');
    assert.equal(f.activity.snapshots()[0]?.pendingTermination?.workflowBoundary, 'stop-request');
    assert.equal((await f.service.admit({ ...request('replacement'), missionStatusAtRequest: 'active' })).status, 'failed');
    f.setStopped(true); assert.equal((await f.service.stop('task-one')).status, 'completed');
    const stoppedOperation = await f.service.operation('request-one');
    assert.equal(stoppedOperation?.generation, 2);
    assert.equal(stoppedOperation?.phase, 'stopped');
    assert.deepEqual(f.activity.snapshots()[0]?.frames, []);
    const retainedMission = f.missions.get('task-one');
    const retainedOperation = await f.service.operation('request-one');
    assert.deepEqual(await f.service.stop('task-one'), completed({ stopped: true }), 'a repeated stop is a completed no-op');
    assert.strictEqual(f.missions.get('task-one'), retainedMission, 'the retained Review and its history are untouched');
    assert.deepEqual(await f.service.operation('request-one'), retainedOperation, 'settled workflow history is unchanged');
    const replacement = await f.service.admit({ ...request('replacement'), missionStatusAtRequest: 'active' });
    assert.equal(replacement.status, 'accepted');
    await assert.rejects(() => f.service.assertOwner('request-one', 1), /fenced|stopped/);
    assert.equal(f.missions.size, 2);
    assert.deepEqual(f.events, ['refined:active']);
  } finally { release(); await run; }
  assert.equal((await f.service.operation('request-one'))?.phase, 'stopped');
});

test('startup and prelaunch failure safely compensate; later failures retain active evidence (TASK-2750)', async () => {
  const early = fixture(); await early.service.admit(request());
  await early.service.startupFailed('request-one', 'Cannot host worker');
  assert.equal(early.missions.get('task-one')?.status, 'refined');
  assert.equal((await early.service.operation('request-one'))?.phase, 'blocked');
  const late = fixture(); await late.service.admit(request());
  await late.service.run('request-one', async () => {
    await late.service.providerStarted('request-one', 1, 'codex');
    return failure('execution', 'Gate failed after launch');
  });
  assert.equal(late.missions.get('task-one')?.status, 'active');
  assert.equal((await late.service.operation('request-one'))?.reason, 'Gate failed after launch');
});

test('a supervisor startup reason is the board command outcome, naming the mission and unresolved fact (TASK-2777)', async () => {
  const f = fixture();
  const reason = 'Mission task-one: mission worktree /work/repo-task-one is on main, expected mission/task-one.';
  f.processes.launch = async id => { void Promise.resolve().then(() => f.service.startupFailed(id, reason)); };
  const outcome = await f.service.dispatch(request());
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error?.message, reason);
  assert.equal((await f.service.operation('request-one'))?.reason, reason);
  assert.equal(f.missions.get('task-one')?.status, 'refined');
});

test('backlog draft intake and ownership are admitted together before preparation (TASK-2750)', async () => {
  const f = fixture(true);
  const outcome = await f.service.admit({ actor: 'board', operationId: 'draft-key', missionId: 'task-new', kind: 'draft:create', missionStatusAtRequest: 'backlog', capabilities: new Set(['draft:create' as never]) });
  assert.equal(outcome.status, 'accepted');
  assert.equal(f.missions.get('task-new')?.status, 'backlog');
  assert.equal((await f.service.current('task-new'))?.command, 'draft:create');
});

test('failed spawn retains accepted intent and recovery uses the same command identity (TASK-2750)', async () => {
  const f = fixture(); f.setLaunchFailure(true);
  assert.equal((await f.service.admit(request())).status, 'accepted');
  assert.equal((await f.service.operation('request-one'))?.phase, 'accepted');
  f.setLaunchFailure(false); await f.service.recover();
  assert.deepEqual(f.launches, ['request-one', 'request-one']);
  await f.service.run('request-one');
  assert.equal((await f.service.operation('request-one'))?.phase, 'completed');
  assert.deepEqual(f.events, ['refined:active']);
});

test('uncertain external execution keeps ownership until reconciliation confirms stop (TASK-2750, TASK-2875)', async t => {
  const f = fixture(); await f.service.admit(request());
  t.mock.method(f.processes, 'identity', () => ({ pid: 101, identity: 'launcher-start' }), { times: 1 });
  assert.equal(await f.service.reserveLaunch('request-one'), true);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  const running = f.service.run('request-one', async () => { await gate; return completed({}); });
  try {
    await f.operations.transaction(async () => {});
    f.setLive(false); f.setEffectsSettled(false); await f.service.recover();
    assert.equal(f.activity.snapshots()[0]?.pendingTermination?.workflowBoundary, 'ownership-uncertain');
    assert.equal((await f.service.admit({ ...request('replacement'), missionStatusAtRequest: 'active' })).status, 'failed');
    f.processes.stopEffects = async () => false;
    assert.match((await f.service.stop('task-one')).error!.message, /attributed execution termination is unconfirmed/);
    f.processes.stopEffects = async () => true;
    assert.match((await f.service.stop('task-one')).error!.message, /external execution is not yet reconciled/);
    f.setEffectsSettled(true); f.setStopped(false);
    f.processes.alive = async ({ identity }) => identity === 'launcher-start' ? null : false;
    assert.match((await f.service.stop('task-one')).error!.message, /launcher termination is unconfirmed.*rerun px stop task-one/);
    assert.equal((await f.service.current('task-one'))?.generation, 1);
    f.processes.alive = async () => false;
    assert.equal((await f.service.stop('task-one')).status, 'completed', 'the final probe confirmed both recorded identities exited');
  } finally { release(); await running; }
});

test('provider-capacity waiting remains admitted, visible and exclusively owned (TASK-2750)', async () => {
  const f = fixture(); await f.service.admit(request());
  await f.service.run('request-one', async () => {
    await f.service.providerStarted('request-one', 1, 'codex');
    assert.equal((await f.service.current('task-one'))?.phase, 'executing');
    assert.equal((await f.service.admit({ ...request('competitor'), missionStatusAtRequest: 'active' })).status, 'failed');
    return completed({});
  });
});

test('only one supervisor reserves capture and dispatch for repeated accepted delivery (TASK-2750)', async () => {
  const f = fixture(); await f.service.admit(request());
  const reserved = await Promise.all([f.service.reserveLaunch('request-one'), f.service.reserveLaunch('request-one')]);
  assert.deepEqual(reserved, [true, false]);
  f.setLive(false);
  assert.equal(await f.service.reserveLaunch('request-one'), true, 'an unclaimed intent recovers a dead launcher');
});

test('fallback progress changes the attributed family without changing command ownership (TASK-2750)', async () => {
  const f = fixture(); await f.service.admit(request());
  await f.service.run('request-one', async () => {
    await f.service.providerStarted('request-one', 1, 'claude');
    const current = await f.service.current('task-one');
    assert.equal(current?.id, 'request-one'); assert.equal(current?.agent, 'claude'); assert.equal(current?.providerStarted, true);
    return completed({});
  });
  assert.deepEqual(f.events, ['refined:active']);
});

test('recovery cannot steal a stop while process termination is held (TASK-2750 F2)', async () => {
  const f = fixture(); await f.service.admit(request());
  const accepted = (await f.service.operation('request-one'))!;
  await f.operations.replace({ ...accepted, phase: 'executing', owner: f.processes.identity(), generation: 1 }, 0);
  f.processes.stop = async () => {
    f.setLive(false);
    await f.service.recover();
    assert.equal((await f.service.operation('request-one'))?.phase, 'stopping');
    return true;
  };
  assert.equal((await f.service.stop('task-one')).status, 'completed');
  assert.equal((await f.service.operation('request-one'))?.reason, 'Stopped by operator');
  assert.equal((await f.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.terminal?.state, 'cancelled');
});
test('CLI waiting ends on stopping or deadline without cancelling independent work (TASK-2750 F4)', async () => {
  let time = 0;
  const timed = fixture(false, { now: () => time++, timeoutMs: 2 });
  const outcome = await timed.service.dispatch(request());
  assert.equal(outcome.status, 'cancelled');
  assert.match(outcome.error!.message, /continues independently/);
  assert.equal((await timed.service.current('task-one'))?.phase, 'accepted');
  const stopping = fixture();
  stopping.processes.launch = async () => {
    const operation = (await stopping.service.operation('request-one'))!;
    await stopping.operations.replace({ ...operation, phase: 'stopping' }, 0);
  };
  assert.match((await stopping.service.dispatch(request())).error!.message, /Stop is pending/);
});

test('one-shot evidence writes are not admitted as long-running execution (TASK-2750 F8)', async () => {
  const f = fixture();
  f.missions.set('task-one', fixtureMission('task-one', { status: 'active', checkpoints: [] }));
  const result = await f.service.admit({ ...request(), missionStatusAtRequest: 'active', kind: 'checkpoint:record', capabilities: new Set(['checkpoint:record']) });
  assert.ok(result.status !== 'accepted' && result.error?.kind === 'validation');
  assert.equal(f.launches.length, 0);
});

test('activation refusal preserves its validation error and admits no owner (TASK-2750 F8)', async () => {
  const f = fixture();
  f.missions.set('task-one', fixtureMission('task-one', { status: 'refined', labels: missionLabels(['ai_sdlc']), brief: missionBrief({ goal: 'goal', why: 'why', scope: null, outOfScope: [] }) }));
  const outcome = await f.service.admit(request());
  assert.ok(outcome.status !== 'accepted' && outcome.error?.kind === 'validation');
  assert.equal(await f.service.current('task-one'), null);
  assert.equal(f.events.length, 0);
});

for (const phase of ['execute', 'review', 'waiting'] as const) {
  test(`foreground cancellation settles ${phase} before retry and fences late completion (TASK-2771)`, async () => {
    const f = fixture();
    const cancellation = { requested: false, stopOwnedWorkflow: true };
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    let running: Promise<void> | undefined;
    f.processes.launch = async id => {
      running = f.service.run(id, async () => {
        await f.service.activity(id, 1, { missionId: missionId('task-one'), operationId: id, phase, state: 'running', summary: phase, agent: null, processId: 100, blockedReason: null, occurredAt: new Date().toISOString() }, id);
        cancellation.requested = true;
        await held;
        return completed({});
      });
      await f.operations.transaction(async () => {});
    };
    const stopped: number[] = [];
    f.processes.stop = async owner => { stopped.push(owner.pid); return true; };
    const evidence = f.missions.get('task-one')!.checkpoints;
    try {
      const result = await f.service.dispatch({ ...request(), cancellation });
      assert.equal(result.status, 'cancelled');
      assert.equal((await f.service.operation('request-one'))?.phase, 'stopped');
      assert.equal(stopped.length, 1);
      assert.deepEqual(f.missions.get('task-one')!.checkpoints, evidence);
      f.processes.launch = async () => {};
      assert.equal((await f.service.admit({ ...request('replacement'), missionStatusAtRequest: 'active' })).status, 'accepted');
      await assert.rejects(() => f.service.providerStarted('request-one', 1, 'codex'), /fenced|stopped/);
    } finally { release(); await running; }
    assert.equal((await f.service.operation('request-one'))?.phase, 'stopped');
    assert.equal((await f.service.current('task-one'))?.id, 'replacement');
  });
}

test('foreground cancellation cannot stop a replacement or an independent workflow (TASK-2771)', async () => {
  const f = fixture();
  await f.service.admit(request()); await f.service.admit(request('independent', 'task-two'));
  await f.service.stop('task-one');
  await f.service.admit({ ...request('replacement'), missionStatusAtRequest: 'active' });
  let stops = 0; f.processes.stop = async () => { stops++; return true; };
  assert.equal((await f.service.stop('task-one', 'request-one')).status, 'completed');
  assert.equal((await f.service.current('task-one'))?.id, 'replacement');
  assert.equal((await f.service.current('task-two'))?.id, 'independent');
  assert.equal(stops, 0);
});

test('normal active continuation retains the authoritative implementer (TASK-2793)', async () => {
  let selections = 0;
  const f = fixture(false, undefined, { select: async () => { selections++; return 'custom'; } });
  f.missions.set('task-one', { ...fixtureMission('task-one', { status: 'active' }), assignee: agentFamily('codex') });
  const admitted = await f.service.admit({ ...request(), missionStatusAtRequest: 'active' });
  assert.equal(admitted.status, 'accepted');
  assert.equal((await f.service.operation('request-one'))?.agent, 'codex');
  assert.equal(f.missions.get('task-one')?.assignee, 'codex');
  assert.equal(selections, 0);
});

test('first activation selects once and execution uses the admitted family (TASK-2793)', async () => {
  let selections = 0;
  const f = fixture(false, undefined, { select: async () => { selections++; return 'custom'; } });
  f.missions.set('task-one', { ...f.missions.get('task-one')!, assignee: agentFamily('claude') });
  assert.equal((await f.service.admit(request())).status, 'accepted');
  assert.equal(f.missions.get('task-one')?.assignee, 'custom');
  const launched: string[] = [];
  const { ports } = makeExecutePorts({ missionTransitions: f.store, agentExecution: {
    async select() { selections++; return 'codex'; },
    async launch(r) { launched.push(r.preselectedAgent!); return { agent: r.preselectedAgent!, rebaseDeferred: true, errored: false, errorMessage: null, exitStatus: 0, detail: null }; },
  } });
  await f.service.run('request-one', r => new ExecuteMissionService(ports).execute({ ...r, slug: r.missionId, reviewer: r.reviewer ?? undefined }));
  assert.deepEqual(launched, ['custom']);
  assert.equal(selections, 1);
  assert.equal((await f.service.operation('request-one'))?.phase, 'completed');
});

test('stop and new invocation retain ownership but override and ineligible owner select replacements (TASK-2793)', async () => {
  let selections = 0;
  let eligible = true;
  const f = fixture(false, undefined, { select: async () => { selections++; return 'custom'; }, eligible: async () => eligible });
  await f.service.admit({ ...request(), agent: 'codex' });
  await f.service.stop('task-one');
  await f.service.admit({ ...request('restart'), missionStatusAtRequest: 'active' });
  assert.equal((await f.service.operation('restart'))?.agent, 'codex');
  assert.equal(selections, 0);
  await f.service.run('restart', async () => completed({}));
  await f.service.admit({ ...request('override'), missionStatusAtRequest: 'active', agent: 'claude' });
  assert.equal(f.missions.get('task-one')?.assignee, 'claude');
  await f.service.run('override', async () => completed({}));
  eligible = false;
  await f.service.admit({ ...request('fallback'), missionStatusAtRequest: 'active' });
  assert.equal(f.missions.get('task-one')?.assignee, 'custom');
  assert.equal(selections, 1);
});

test('explicit web family and pin survive durable admission for the executor', async () => {
  const f = fixture();
  const outcome = await f.service.admit({ ...request(), agent: 'custom-family', pinnedAgent: true });
  assert.equal(outcome.status, 'accepted');
  const operation = await f.service.operation('request-one');
  assert.equal(operation?.requestedAgent, 'custom-family');
  assert.equal(operation?.pinnedAgent, true);
  assert.equal(operation?.agent, 'custom-family');
});

test('prelaunch compensation restores the recorded assignee through the execution owner (TASK-2822)', async () => {
  for (const prior of [null, agentFamily('codex')]) {
    const f = fixture(false, undefined, { select: async () => 'claude' });
    f.missions.set('task-one', fixtureMission('task-one', { status: 'refined', assignee: prior }));
    assert.equal((await f.service.admit(request())).status, 'accepted');
    assert.equal(f.missions.get('task-one')?.assignee, 'claude');
    await f.service.run('request-one', async () => failure('execution', 'provider did not start'));
    assert.equal(f.missions.get('task-one')?.status, 'refined');
    assert.equal(f.missions.get('task-one')?.assignee, prior);
    assert.equal((await f.service.operation('request-one'))?.phase, 'blocked');
    assert.deepEqual(f.events, ['refined:active', 'active:refined']);
  }
});

async function publishNestedReview(f: ReturnType<typeof fixture>) {
  const event = { missionId: missionId('task-one'), operationId: 'request-one', operationGeneration: 1,
    phase: 'review', state: 'running', summary: 'nested review', agent: null, processId: 100,
    blockedReason: null, occurredAt: new Date().toISOString() } as const;
  await assert.rejects(f.service.activity('request-one', 1, { ...event, operationGeneration: 2 }, 'review-child'), /claimed workflow generation/);
  await f.service.activity('request-one', 1, event, 'review-child');
}

test('every retained workflow activity joins its operation, including admission, stop and a completion after the checkout is gone (TASK-2867.07)', async () => {
  const { workflowObservationAuthorization } = await import('../../../src/domain/workflow-operation.js');
  let checkout: string | null = 'abc123';
  const f = fixture(false, undefined, { revision: () => checkout });
  await f.service.admit(request());
  const admitted = (await f.service.operation('request-one'))!;
  assert.equal(workflowObservationAuthorization(admitted, { ...admitted, operationId: admitted.id, generation: 0 }, f.publications[0]), 'authorized');
  assert.equal(f.publications[0]?.workflowBoundary, 'admission');
  await f.service.run('request-one', async () => { checkout = null; return completed({}); });
  const finished = await f.service.operation('request-one');
  const join = (event: typeof f.publications[number]) => workflowObservationAuthorization(finished, {
    repositoryId: finished!.repositoryId, missionId: finished!.missionId, operationId: finished!.id, generation: event.operationGeneration }, event);
  const completion = f.publications.at(-1)!;
  assert.equal(completion.summary, 'workflow completed');
  assert.equal(completion.revision, 'abc123', 'a completion published after the checkout is gone keeps the last revision the workflow observed');
  assert.equal(join(completion), 'authorized');
  assert.equal(join(f.publications[0]!), 'authorized', 'the admission activity precedes the claim and stays joinable');

  const g = fixture();
  await g.service.admit(request());
  const release = Promise.withResolvers<void>();
  const run = g.service.run('request-one', async () => { await release.promise; return completed({}); });
  try {
    await g.operations.transaction(async () => {});
    assert.equal((await g.service.stop('task-one')).status, 'completed');
    const stoppedOperation = await g.service.operation('request-one');
    const stop = g.publications.at(-1)!;
    assert.equal(stop.summary, 'workflow stopped; mission retained');
    assert.equal(workflowObservationAuthorization(stoppedOperation, { repositoryId: stoppedOperation!.repositoryId, missionId: stoppedOperation!.missionId,
      operationId: stoppedOperation!.id, generation: stop.operationGeneration }, stop), 'authorized', 'the stop retains the fence it revoked');
  } finally {
    release.resolve(); await run;
  }
});
