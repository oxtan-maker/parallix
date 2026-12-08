import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { missionId } from '../../../src/domain/mission.js';
import { agentFamily, agentRouteKey } from '../../../src/domain/agents.js';
import { makeExecutePorts } from '../../fixtures/execute-mission-ports.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore, pendingReview } from '../../fixtures/mission-builders.js';
import { applyImplementerCommand, applyReviewerCommand, changeRevision, requestReviewIntervention, reviewFindingId } from '../../../src/domain/review.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import { recordTestsRepair } from '../../helpers/completed-repair-review.js';
// Mission execute service contract: ExecuteMission use case ordering and rollback against in-memory
// mechanism ports.
//
// Behavior-owned suite (TASK-2622.07). Legacy case names are unchanged (was test/execute-mission-service.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';

import { ExecuteMissionService } from '../../../src/application/execute-mission-service.js';
// Unit coverage for the ExecuteMission use case against in-memory mechanism
// ports. This is the port-level counterpart of
// test/unit/adapters/mission/mission-execute-adapter-contract.test.ts (Execute Mission characterization section), which drives the same workflow
// through the real adapters.

function strictPorts(overrides: Parameters<typeof makeExecutePorts>[0] = {}) {
  const calls: string[] = [];
  let version = missionVersion(3);
  let mission = fixtureMission('task-1', { title: 'Fixture', status: 'refined', brief: { goal: 'Fixture goal', why: 'Fixture why', scope: 'Fixture scope', outOfScope: [] }, declaredGates: ['npm test'], successCriteria: ['The mission is done'], predictedNelBucket: 'Small' });
  const parts = makeExecutePorts({
    workspace: {
      async preflight(slug: string) { calls.push(`preflight:${slug}`); return true; },
      async resolveWorktree(slug: string) { calls.push(`worktree:${slug}`); return '/worktree'; },
      async resolveTaskFile(slug: string) { calls.push(`task:${slug}`); return { ok: true as const, taskFile: '/worktree/task.md' }; },
      async readTaskStatus() { calls.push('status'); return 'active'; },
      async enforceCommitSafety() { calls.push('safety'); },
    },
    agentExecution: {
      async prepare() { calls.push('prepare'); return { prompt: 'execute prompt', agent: 'codex', agentConfig: {} }; },
      async launch(request: { preselectedAgent: string | null }) {
        calls.push(`launch:${request.preselectedAgent ?? 'default'}`);
        return { agent: 'codex', rebaseDeferred: true, errored: false, errorMessage: null, exitStatus: 0, detail: { startedAt: 'now' } };
      },
    },
    missionTransitions: {
      async load() {
        calls.push('load');
        return { kind: 'found' as const, version, mission };
      },
      async save(next, expectedVersion) { assert.ok(expectedVersion); mission = next; calls.push('synchronize'); version = missionVersion(expectedVersion + 1); return version; },
      async saveWithTransition(next, expectedVersion) { assert.ok(expectedVersion); mission = next; calls.push('synchronize'); version = missionVersion(expectedVersion + 1); return version; },
    },
    telemetry: {
      async recordLaunchTelemetry(record: { agent: string }) { calls.push(`telemetry:${record.agent}`); },
    },
    checkpointValidation: {
      async validateBeforeReviewPreparation() { calls.push('checkpoints'); return { ok: true as const }; },
    },
    reviewPreparationExecution: {
      async run(request: { agent: string }) { calls.push(`review-preparation:${request.agent}`); return { ok: true as const }; },
      async repairHygiene() { return { repaired: false }; },
    },
    autonomousReview: { async start() {} },
    repairLaunch: {
      async launch() { return undefined; }, available() { return { supported: false }; }, readHead() { return null; },
    },
    output: {
      log() {}, error() {}, command(command: string) { return command; }, formatSlug(slug: string) { return slug; }, formatAgent(agent: string) { return agent; },
    },
  }).ports;
  const ports = makeExecutePorts({ ...parts, ...overrides }).ports;
  return { ports, calls };
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    operationId: 'active:task-1',
    slug: 'task-1',
    agent: 'codex',
    capabilities: new Set(['active:execute'] as const),
    ...overrides,
  };
}

test('activation and preparing work precede held preflight (TASK-2750)', async () => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const boundary = new Promise<void>(resolve => { entered = resolve; });
  const { ports, calls } = strictPorts();
  ports.workspace.preflight = async () => { calls.push('held-preflight'); entered(); await held; return true; };
  const work: string[] = [];
  const run = new ExecuteMissionService(ports, undefined, {
    async running(publication) { work.push(publication.summary); },
    async ended() {}, async blocked() {},
  }).execute(request());
  try {
    await boundary;
    assert.ok(calls.includes('synchronize'), 'authoritative activation must commit before preflight');
    assert.ok(work.some(summary => summary.includes('preparing')), 'preparing work must be published before preflight');
    assert.equal(calls.includes('prepare'), false, 'complete prompt preparation must remain behind the barrier');
  } finally {
    release();
    await run;
  }
});

test("execute mission use case activates before launch, then records telemetry and review preparation", async () => {
  const { ports, calls } = strictPorts();
  const events: Array<{ sequence: number; phase: string }> = [];
  const work: Array<{ phase: string; agent: string | null }> = [];
  const currentWork = {
    async running(publication: { phase: string; agent?: string | null }) { work.push({ phase: publication.phase, agent: publication.agent ?? null }); },
    async ended() {},
    async blocked() {},
  } satisfies NonNullable<ConstructorParameters<typeof ExecuteMissionService>[2]>;
  const outcome = await new ExecuteMissionService(ports, (event) => events.push(event), currentWork)
    .execute(request());
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(calls, [
    'load', 'load', 'load', 'synchronize', 'preflight:task-1', 'worktree:task-1', 'task:task-1', 'prepare',
    'launch:codex', 'load', 'safety', 'telemetry:codex', 'load', 'load', 'synchronize', 'checkpoints', "review-preparation:codex",
  ]);
  assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3]);
  assert.deepEqual(work.filter((entry) => entry.phase === 'review'), [
    { phase: 'review', agent: null },
  ]);
  assert.equal(outcome.durableEvidence.length, 2);
});

test('active execution preserves approval and leaves retained recovery to direct review (PX-0095.11)', async () => {
  const mission = fixtureMission('task-1', { status: 'active', assignee: agentFamily('codex'),
    review: approvedReview('task-1'), declaredGates: ['npm test'], successCriteria: ['repair works'],
    checkpoints: [{ missionId: missionId('task-1'), name: 'CP-2', goalCheck: [], nextActionText: 'repair',
      repair: { incidentId: 'incident-2', command: 'npm test', attempt: 1, authorizedGates: ['npm test'],
        authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false } }],
  });
  const store = inMemoryTransitionStore(mission);
  const { ports, calls } = strictPorts({ missionTransitions: store });
  const outcome = await new ExecuteMissionService(ports).execute(request({ operatorInvocation: true }));
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error?.message ?? '', /Run px review task-1 directly as the operator/);
  assert.deepEqual(calls, []);
  assert.deepEqual(store.mission(), mission);
});

for (const head of ['repaired-head', 'newer-head', null] as const) {
  test(`Active resumes a completed tests repair only at its finalized revision (${head ?? 'dirty'}, TASK-2873)`, async () => {
    const slug = 'task-1';
    const original = approvedReview(slug);
    const round = original.rounds[0];
    assert.equal(round.decision?.kind, 'approved');
    const previous = changeRevision('approved-head');
    const review = { ...original, rounds: [{ ...round, decision: { ...round.decision, revision: previous } }] } as const;
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', assignee: round.implementer, review,
      brief: { goal: 'Review the repair', why: 'Tests failed', scope: 'Fix the tests', outOfScope: [] },
      declaredGates: ['npm test'], successCriteria: ['repair works'], completedSuccessCriteria: [0], predictedNelBucket: 'Small' }));
    await recordTestsRepair(store, slug, '/worktree', previous, 'repaired-head');
    const { ports, calls } = strictPorts({ missionTransitions: store });
    Object.assign(ports.workspace, { finalizedRevision: () => head });
    const starts: { status: string; isContinue?: boolean }[] = [];
    ports.autonomousReview.start = async input => { starts.push({ status: store.mission().status, isContinue: input.isContinue }); };

    const outcome = await new ExecuteMissionService(ports).execute(request());

    assert.equal(outcome.status, 'completed', outcome.error?.message ?? 'Execute did not complete');
    if (head === 'repaired-head') {
      assert.deepEqual(starts, [{ status: 'active', isContinue: true }]);
      assert.ok(outcome.durableEvidence.some(evidence => evidence.id === 'failed-tests'));
      assert.deepEqual(calls, ['worktree:task-1']);
    } else {
      assert.ok(calls.includes('launch:codex'), 'unverified workspace state stays with the ordinary execute path');
      assert.deepEqual(starts, [{ status: 'review', isContinue: undefined }]);
    }
  });
}

test('Active worker preserves a stopped, answered review before launching (PX-0055.02)', async () => {
  const slug = 'task-1';
  const findingId = reviewFindingId('F11');
  const requested = applyReviewerCommand(pendingReview(slug), { type: 'request-changes', decidedAt: '2026-11-11T11:08:57Z',
    comment: null, findings: [{ id: findingId, summary: 'Repair the recorded finding', location: null }] });
  const resolved = applyImplementerCommand(requested, { type: 'submit-resolution', respondedAt: '2026-11-11T15:23:28Z',
    resultingRevision: changeRevision('repaired-candidate'), resolutions: [{ findingId, kind: 'fixed', evidence: 'Recorded repair' }] });
  const review = requestReviewIntervention(resolved, { requestedBy: 'workflow', requestedAt: '2026-11-11T10:39:34Z',
    reason: 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED' });
  const mission = fixtureMission(slug, { status: 'active', assignee: agentFamily('codex'), review });
  const store = inMemoryTransitionStore(mission);
  const { ports, calls } = strictPorts({ missionTransitions: store });

  const outcome = await new ExecuteMissionService(ports).execute(request({ operatorInvocation: true }));

  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error?.message ?? '', /REVIEWER_ARTIFACT_RETRY_EXHAUSTED.*Run px review task-1/);
  assert.deepEqual(calls, [], 'refuse before preparing or launching another implementer');
  assert.deepEqual(store.events, []);
  assert.deepEqual(store.mission(), mission);
});

test("execute mission use case sequences typed checkpoint, review preparation, and review ports instead of the legacy delegation", async () => {
  const { ports, calls } = strictPorts({
    checkpointValidation: {
      async validateBeforeReviewPreparation() { calls.push('checkpoints'); return { ok: true as const }; },
    },
    reviewPreparationExecution: {
      async run() { calls.push("typed-review preparation"); return { ok: true as const }; },
      async repairHygiene() { throw new Error('unexpected hygiene repair'); },
    },
    autonomousReview: {
      async start() { calls.push('review'); },
    },
    repairLaunch: {
      async launch() { throw new Error('unexpected repair launch'); },
      available() { return { supported: false }; },
      readHead() { return null; },
    },
    output: {
      log(message: string) { calls.push(`output:${message.startsWith('\nStarting autonomous') ? 'review' : 'other'}`); },
      error() {}, command(command: string) { return command; }, formatSlug(slug: string) { return slug; }, formatAgent(agent: string) { return agent; },
    },
  });
  const outcome = await new ExecuteMissionService(ports).execute(request());
  assert.equal(outcome.status, 'completed');
  assert.ok(calls.indexOf('checkpoints') < calls.indexOf("typed-review preparation"));
  assert.ok(calls.indexOf("typed-review preparation") < calls.indexOf('review'));
});

test('execution hands unanswered findings to the existing review round (PX-0087)', async () => {
  const slug = 'task-1';
  const review = applyReviewerCommand(pendingReview(slug), { type: 'request-changes',
    decidedAt: '2026-12-03T10:52:00Z', comment: null,
    findings: [{ id: reviewFindingId('F1'), summary: 'Repair the recorded finding', location: null }] });
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', assignee: agentFamily('codex'), review }));
  const continued: Array<boolean | undefined> = [];
  const { ports, calls } = strictPorts({
    missionTransitions: store,
    reviewPreparationExecution: { async run() {
      calls.push('prepared a replacement round');
      return { ok: false, error: 'Review findings for task-1 are awaiting an implementer resolution' };
    } },
    autonomousReview: { async start(input) {
      assert.equal(store.mission().status, 'active');
      assert.deepEqual(store.mission().review, review);
      continued.push(input.isContinue);
    } },
  });

  const outcome = await new ExecuteMissionService(ports).execute(request());

  assert.equal(outcome.status, 'completed', outcome.error?.message ?? '');
  assert.deepEqual(continued, [true]);
  assert.equal(calls.includes('prepared a replacement round'), false);
  assert.equal(calls.includes('checkpoints'), false);
});

test('execution prepares the successor when its agent recorded the finding response (PX-0036.01, PX-0059.01)', async () => {
  const slug = 'task-1';
  const findingId = reviewFindingId('F1');
  const requested = applyReviewerCommand(pendingReview(slug), { type: 'request-changes',
    decidedAt: '2026-11-08T22:36:59Z', comment: null,
    findings: [{ id: findingId, summary: 'Repair the recorded finding', location: null }] });
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', assignee: agentFamily('codex'), review: requested }));
  const candidate = changeRevision('repaired-candidate');
  const { ports, calls } = strictPorts({ missionTransitions: store });
  const launch = ports.agentExecution.launch;
  ports.agentExecution.launch = async input => {
    const outcome = await launch(input);
    const loaded = await store.load();
    assert.ok(loaded.mission.review);
    const review = applyImplementerCommand(loaded.mission.review, { type: 'submit-resolution',
      respondedAt: '2026-11-08T22:49:04Z', resultingRevision: candidate,
      resolutions: [{ findingId, kind: 'fixed', evidence: 'Repair proof' }] });
    await store.save({ ...loaded.mission, review }, loaded.version);
    return outcome;
  };
  ports.reviewPreparationExecution.run = async () => {
    calls.push('prepare-next-round');
    const mission = store.mission();
    assert.equal(mission.status, 'review');
    assert.equal(mission.review?.rounds[0].response?.resultingRevision, candidate);
    return { ok: true };
  };
  ports.autonomousReview.start = async input => {
    assert.equal(input.isContinue, undefined, 'use the new-review path after preparation');
    calls.push('start-next-round');
  };

  const outcome = await new ExecuteMissionService(ports).execute(request());

  assert.equal(outcome.status, 'completed', outcome.error?.message ?? 'Execute did not complete');
  assert.deepEqual(calls.filter(call => call === 'checkpoints' || call.endsWith('-next-round')),
    ['checkpoints', 'prepare-next-round', 'start-next-round']);
  assert.deepEqual(calls.filter(call => call.startsWith('launch:')), ['launch:codex']);
});

test("execute mission use case hands the explicit reviewer to review and to every review preparation attempt (TASK-2723)", async () => {
  const reviewPreparations: Array<{ reviewer?: string; force?: boolean }> = [];
  const reviews: Array<{ implementer: string; reviewer?: string }> = [];
  const { ports } = strictPorts({
    reviewPreparationExecution: {
      async run(reviewPreparation: { reviewer?: string; force?: boolean }) {
        reviewPreparations.push({ reviewer: reviewPreparation.reviewer, force: reviewPreparation.force });
        return reviewPreparations.length === 1 ? { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, error: 'dirty worktree' } : { ok: true };
      },
      async repairHygiene() { return { repaired: true }; },
    },
    autonomousReview: { async start(review: { implementer: string; reviewer?: string }) { reviews.push(review); } },
  });
  const outcome = await new ExecuteMissionService(ports).execute(request({ reviewer: 'claude' }));
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(reviewPreparations, [{ reviewer: 'claude', force: undefined }, { reviewer: 'claude', force: true }]);
  assert.deepEqual(reviews.map(({ implementer, reviewer }) => ({ implementer, reviewer })), [{ implementer: 'codex', reviewer: 'claude' }]);
});

test('execute mission use case leaves the reviewer unset when none was requested (TASK-2723)', async () => {
  const reviews: Array<{ reviewer?: string }> = [];
  const { ports } = strictPorts({ autonomousReview: { async start(review: { reviewer?: string }) { reviews.push(review); } } });
  const outcome = await new ExecuteMissionService(ports).execute(request());
  assert.equal(outcome.status, 'completed');
  assert.deepEqual(reviews.map(review => review.reviewer), [undefined]);
});

test('execute mission use case rejects invalid or incapable requests before any mechanism port', async () => {
  const incapable = strictPorts();
  const capabilityOutcome = await new ExecuteMissionService(incapable.ports)
    .execute(request({ capabilities: new Set() }));
  assert.equal(capabilityOutcome.status, 'rejected');
  assert.equal(capabilityOutcome.error?.kind, 'capability');
  assert.deepEqual(incapable.calls, []);

  const invalid = strictPorts();
  const validationOutcome = await new ExecuteMissionService(invalid.ports)
    .execute(request({ operationId: '' }));
  assert.equal(validationOutcome.error?.kind, 'validation');
  assert.deepEqual(invalid.calls, []);
});

test('execute mission use case cancels after the durable record without a rollback claim', async () => {
  const cancellation = { requested: false };
  const { ports, calls } = strictPorts({
    telemetry: {
      async recordLaunchTelemetry(record: { agent: string }) {
        calls.push(`telemetry:${record.agent}`);
        cancellation.requested = true;
      },
    },
  });
  const outcome = await new ExecuteMissionService(ports).execute(request({ cancellation }));
  assert.equal(outcome.status, 'cancelled');
  assert.equal(outcome.error?.message, 'cancelled after durable launch; re-query task state');
  assert.equal(outcome.durableEvidence.length, 2);
  assert.equal(calls.some((call) => call.startsWith("review-preparation:")), false);
});

test("execute mission use case reports a refused review preparation as an execution failure", async () => {
  const { ports } = strictPorts({
    reviewPreparationExecution: {
      async run() { return { ok: false as const }; },
      async repairHygiene() { return { repaired: false }; },
    },
  });
  const outcome = await new ExecuteMissionService(ports).execute(request());
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error?.kind, 'execution');
  assert.equal(outcome.error?.message, "Review preparation failed");
});

test('reviewer startup failure retains accepted implementation evidence and a resumable review stop (PX-0065.03)', async () => {
  const publications: Array<{ phase: string; state: 'running' | 'blocked' | 'ended'; reason?: string }> = [];
  const { ports } = strictPorts({
    autonomousReview: {
      async start(review) {
        await review.onAutonomousStop?.('Reviewer startup failed; retry with px review task-1.');
      },
    },
  });
  const outcome = await new ExecuteMissionService(ports, undefined, {
    async running(publication) { publications.push({ phase: publication.phase, state: 'running' }); },
    async blocked(publication, reason) { publications.push({ phase: publication.phase, state: 'blocked', reason }); },
    async ended(publication) { publications.push({ phase: publication.phase, state: 'ended' }); },
  }).execute(request());

  assert.equal(outcome.status, 'failed', 'review startup remains a workflow failure for the caller to recover');
  assert.equal(outcome.durableEvidence.length, 2, 'the completed implementation stays accepted');
  assert.deepEqual(outcome.durableEvidence.map(item => item.id), ['task-1:agent', 'task-1:active']);
  const stored = await ports.missionTransitions.load(missionId('task-1'));
  assert.equal(stored.kind === 'found' && stored.mission.status, 'review');
  assert.ok(publications.some(item => item.phase === 'review' && item.state === 'blocked'
    && item.reason?.includes('px review task-1')));
  assert.equal(publications.some(item => item.phase === 'execute' && item.state === 'blocked'), false,
    'a reviewer startup failure must not become an implementation blocker');
  assert.equal(publications.some(item => item.state === 'ended'), true,
    'the accepted execute assignment closes while the review stop remains visible for recovery');
});

test('execute mission use case keeps telemetry failures non-fatal', async () => {
  const { ports, calls } = strictPorts({
    telemetry: {
      async recordLaunchTelemetry() { calls.push('telemetry'); throw new Error('stats writer unavailable'); },
    },
  });
  const outcome = await new ExecuteMissionService(ports).execute(request());
  assert.equal(outcome.status, 'completed');
  assert.ok(calls.includes('telemetry'));
  assert.ok(calls.includes("review-preparation:codex"));
});

test('execute mission use case owns the launcher-error and exit-status operator messages', async () => {
  const failed = strictPorts({
    agentExecution: {
      async prepare() { return { prompt: 'p', agentConfig: {} }; },
      async launch() { return { agent: 'codex', rebaseDeferred: false, errored: true, errorMessage: 'launcher exploded', exitStatus: null, detail: null }; },
    },
  });
  const errorOutcome = await new ExecuteMissionService(failed.ports).execute(request());
  assert.equal(errorOutcome.error?.message, 'Could not start execute agent (codex): launcher exploded');
  assert.equal(failed.calls.includes('safety'), false);

  const nonZero = strictPorts({
    agentExecution: {
      async prepare() { return { prompt: 'p', agentConfig: {} }; },
      async launch() { return { agent: 'codex', rebaseDeferred: false, errored: false, errorMessage: null, exitStatus: 23, detail: null }; },
    },
  });
  const statusOutcome = await new ExecuteMissionService(nonZero.ports).execute(request());
  assert.equal(statusOutcome.error?.message, 'Execute agent (codex) exited with status 23.');
});

test('execute mission use case records the launcher-captured telemetry when the launch fails (TASK-2893.01)', async () => {
  const detail = { runId: 'run-1' };
  const launches = {
    errored: { agent: 'codex', rebaseDeferred: false, errored: true, errorMessage: 'boom', exitStatus: null, detail },
    nonZero: { agent: 'codex', rebaseDeferred: false, errored: false, errorMessage: null, exitStatus: 23, detail },
  };
  for (const [name, launched] of Object.entries(launches)) {
    const recorded: unknown[] = [];
    const { ports } = strictPorts({
      agentExecution: { async prepare() { return { prompt: 'p', agentConfig: {} }; }, async launch() { return launched; } },
      telemetry: { async recordLaunchTelemetry(record: { launch: unknown }) { recorded.push(record.launch); throw new Error('stats writer unavailable'); } },
    });
    const outcome = await new ExecuteMissionService(ports).execute(request());
    assert.equal(outcome.status, 'failed', name);
    assert.deepEqual(recorded, [launched], `${name}: telemetry reaches the port and its failure stays non-fatal`);
  }
});

test('execute mission use case records launcher telemetry when commit safety refuses the run (TASK-2893.01)', async () => {
  const { ports, calls } = strictPorts({
    workspace: { async enforceCommitSafety() { throw new Error('unsafe commits'); } },
  });
  const outcome = await new ExecuteMissionService(ports).execute(request());
  assert.equal(outcome.status, 'failed');
  assert.equal(outcome.error?.message, 'unsafe commits');
  assert.ok(calls.includes('telemetry:codex'));
});

test('execute mission use case stops the run on a launcher error whose message is empty', async () => {
  const failed = strictPorts({
    agentExecution: {
      async prepare() { return { prompt: 'p', agentConfig: {} }; },
      async launch() { return { agent: 'codex', rebaseDeferred: false, errored: true, errorMessage: '', exitStatus: null, detail: null }; },
    },
  });
  const outcome = await new ExecuteMissionService(failed.ports).execute(request());
  assert.equal(outcome.error?.message, 'Could not start execute agent (codex): ');
  assert.equal(failed.calls.includes('safety'), false);
});

test('execute mission use case blocks work and preserves the launch error when activation compensation fails', async () => {
  const { ports } = strictPorts({
    agentExecution: {
      async prepare() { return { prompt: 'p', agent: 'codex', agentConfig: {} }; },
      async launch() { throw new Error('launcher exploded'); },
    },
  });
  const transitions = ports.missionTransitions as { saveWithTransition: (...args: unknown[]) => Promise<number> };
  const save = transitions.saveWithTransition.bind(transitions);
  let writes = 0;
  transitions.saveWithTransition = async (...args) => {
    writes += 1;
    if (writes === 2) { throw new Error('compensation store unavailable'); }
    return save(...args);
  };
  const blocked: string[] = [];
  const outcome = await new ExecuteMissionService(ports, undefined, {
    async running() {}, async ended() {}, async blocked(_publication, reason) { blocked.push(reason); },
  }).execute(request());
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error?.message ?? '', /launcher exploded/);
  assert.match(outcome.error?.message ?? '', /Could not undo failed activation/);
  assert.equal(blocked.length, 1);
});

test('execute mission use case fails closed when the checked Mission authority refuses activation', async () => {
  const { ports, calls } = strictPorts({
    missionTransitions: {
      async load() { calls.push('load'); return { kind: 'missing' as const }; },
      async save() { calls.push('synchronize'); return missionVersion(1); },
      async saveWithTransition() { calls.push('synchronize'); return missionVersion(1); },
    },
  });
  const outcome = await new ExecuteMissionService(ports).execute(request());
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error?.message ?? '', /Mission task-1 is unavailable/);
  assert.equal(calls.includes('synchronize'), false);
  assert.equal(calls.some((call) => call.startsWith("review-preparation:")), false);
});

test('execute mission use case carries run state per call instead of holding it per slug', async () => {
  const { ports, calls } = strictPorts({
    workspace: {
      async preflight() { return true; },
      async resolveWorktree(slug: string) { calls.push(`worktree:${slug}`); return `/worktrees/${slug}`; },
      async resolveTaskFile() { return { ok: true as const, taskFile: '/task.md' }; },
      async readTaskStatus() { return 'active'; },
      async enforceCommitSafety(input: { slug: string; worktree: string }) { calls.push(`safety:${input.slug}:${input.worktree}`); },
    },
  });
  const service = new ExecuteMissionService(ports);
  const [first, second] = await Promise.all([
    service.execute(request()),
    service.execute(request({ slug: 'task-2', operationId: 'active:task-2' })),
  ]);
  assert.equal(first.status, 'completed');
  assert.equal(second.status, 'completed');
  assert.ok(calls.includes('safety:task-1:/worktrees/task-1'));
  assert.ok(calls.includes('safety:task-2:/worktrees/task-2'));
});

import { ExecuteReviewPreparationService } from '../../../src/application/execute-review-preparation-service.js';
import { validateCheckpointsBeforeReviewPreparation } from '../../../src/adapters/mission/checkpoint-validation.js';

for (const selection of ['structured pin', 'named pin', 'policy selection'] as const) {
  test(`execute carries a ${selection} through checkpoint repair and keeps review family-based (px-0097.06)`, async () => {
    const { ports } = strictPorts();
    const route = { agent: 'opencode', provider: 'provider', model: 'vendor/model' };
    const automatic = selection === 'policy selection';
    const actualRoute = automatic ? { ...route, model: 'sibling' } : route;
    ports.agentExecution.select = async () => agentRouteKey(route);
    const choice = selection === 'structured pin' ? { agent: route.agent, agentRoute: route }
      : { agent: automatic ? null : agentRouteKey(route) };
    let repaired = false;
    const baseLaunch = ports.agentExecution.launch;
    ports.agentExecution.launch = async input => {
      assert.deepEqual(input.agentRoute, route);
      assert.equal(input.preselectedAgent, route.agent);
      assert.equal(input.pinnedAgent, selection === 'structured pin' ? undefined : !automatic);
      return { ...await baseLaunch(input), agent: route.agent, agentRoute: actualRoute };
    };
    ports.checkpointValidation.validateBeforeReviewPreparation = async () => repaired
      ? { ok: true }
      : { ok: false, nextCheckpoint: 'CP-2', source: 'recorded', error: 'missing checkpoint' };
    ports.repairLaunch.launch = async input => {
      assert.deepEqual(input.agentRoute, actualRoute);
      assert.equal(input.pinnedAgent, automatic ? false : undefined);
      assert.equal(input.agent, route.agent);
      repaired = true;
      return { agent: route.agent, agentRoute: actualRoute, result: { status: 0 } };
    };
    ports.reviewPreparationExecution.run = async input => {
      assert.deepEqual(input.agentRoute, actualRoute);
      assert.equal(input.pinnedAgent, !automatic);
      return { ok: true };
    };
    ports.autonomousReview.start = async input => {
      assert.equal(input.implementer, route.agent);
      assert.equal(input.reviewer, 'claude');
    };
    const outcome = await new ExecuteMissionService(ports).execute(request({ ...choice, reviewer: 'claude' }));
    assert.equal(outcome.status, 'completed', outcome.error?.message ?? 'Exact route execution did not complete');
    assert.equal(repaired, true);
  });
}

test('execute hands first review the actual same-family model and retains the requested primary (px-0097.07 F5)', async () => {
  const { ports } = strictPorts();
  const primary = { agent: 'opencode', provider: 'local', model: 'primary' };
  const target = { ...primary, model: 'fallback' };
  const baseLaunch = ports.agentExecution.launch;
  ports.agentExecution.launch = async input => {
    assert.deepEqual(input.agentRoute, primary);
    return { ...await baseLaunch(input), agent: target.agent, agentRoute: target, mappedPrimary: primary };
  };
  ports.autonomousReview.start = async review => {
    assert.equal(review.implementer, target.agent);
    assert.deepEqual(review.lastImplementerRoute, target);
    assert.deepEqual(review.mappedPrimary, primary);
  };
  const outcome = await new ExecuteMissionService(ports).execute(request({ agent: agentRouteKey(primary) }));
  assert.equal(outcome.status, 'completed', outcome.error?.message ?? 'Mapped execute did not complete');
});

test('execute preserves explicit pin intent independently of the fallback family in preparation (px-0097.07 F16)', async () => {
  const { ports } = strictPorts();
  const primary = { agent: 'codex', provider: 'openai', model: 'primary' };
  const target = { agent: 'opencode', provider: 'local', model: 'fallback' };
  const baseLaunch = ports.agentExecution.launch;
  ports.agentExecution.launch = async input => ({
    ...await baseLaunch(input), agent: target.agent, agentRoute: target, mappedPrimary: primary,
  });
  let prepared = false;
  ports.reviewPreparationExecution.run = async input => {
    assert.equal(input.agent, target.agent);
    assert.equal(input.pinnedAgent, true);
    assert.deepEqual(input.mappedPrimary, primary);
    prepared = true;
    return { ok: true };
  };
  const outcome = await new ExecuteMissionService(ports).execute(request({ agent: agentRouteKey(primary) }));
  assert.equal(outcome.status, 'completed', outcome.error?.message ?? 'Mapped execute did not complete');
  assert.ok(prepared);
});

test('execute starts review with the implementer launched by an inline preparation repair (px-0097.07 F6)', async () => {
  const { ports } = strictPorts();
  const primary = { agent: 'codex', provider: 'openai', model: 'primary' };
  const target = { agent: 'opencode', provider: 'local', model: 'fallback' };
  ports.reviewPreparationExecution.run = async input => {
    assert.equal(input.agent, primary.agent);
    return { ok: true, implementerLaunch: { agent: target.agent, agentRoute: target, mappedPrimary: primary } };
  };
  ports.autonomousReview.start = async review => {
    assert.equal(review.implementer, target.agent);
    assert.deepEqual(review.lastImplementerRoute, target);
    assert.deepEqual(review.mappedPrimary, primary);
  };
  const outcome = await new ExecuteMissionService(ports).execute(request());
  assert.equal(outcome.status, 'completed', outcome.error?.message ?? 'Review preparation repair did not complete');
});

for (const callback of [true, false]) {
  test(`checkpoint repair fallback retains actual identity through review preparation/review, callback=${callback} (TASK-2778 F1)`, async () => {
    const { ports } = strictPorts();
    let checks = 0;
    let actual = 'codex';
    const service = new ExecuteReviewPreparationService({
      checkpoints: { validateBeforeReviewPreparation: async () => ++checks === 1
        ? { failureReason: { version: 1, code: 'incomplete-evidence', source: 'review-preparation' }, ok: false, error: "Planned checkpoint evidence is missing before review preparation: CP-2.", nextCheckpoint: 'CP-2' }
        : { ok: actual === 'custom', error: 'actual repair identity was not recorded' } },
      repairLaunch: { ...ports.repairLaunch, launch: async request => {
        if (callback) { await request.onAgentChanged?.('custom'); assert.equal(actual, 'custom'); }
        return { agent: 'custom', result: { status: 0 } };
      } },
      reviewPreparation: { ...ports.reviewPreparationExecution, run: async request => { assert.equal(request.agent, 'custom'); return { ok: true }; } },
      review: { start: async request => { assert.equal(request.implementer, 'custom'); } },
      output: ports.output,
    });
    assert.equal(await service.run({ slug: 'task-1', worktree: '/worktree', agent: 'codex', taskFile: null,
      onImplementerLaunched: async agent => { actual = agent; },
    }), true);
    assert.equal(actual, 'custom');
  });
}

test('recorded contract blocker stops checkpoint repair despite missing CP-5 and CP-6 (TASK-2713)', async () => {
  const blocker = { command: 'npm test', diagnostic: 'requires operator decision', authorityReason: 'locked contract', proposedCorrection: 'operator choice' };
  const verdict = await validateCheckpointsBeforeReviewPreparation('task-1', '/worktree', { loadRecordedCheckpointsFn: async () => ({
    planned: ['CP-1', 'CP-5', 'CP-6'], recorded: ['CP-1'], humanOnlyContractBlocker: blocker,
  }) });
  assert.deepEqual(verdict.humanOnlyContractBlocker, blocker);
  assert.match(verdict.error ?? '', /Invalid locked contract requires human review/);
  let launches = 0;
  let reviewPreparations = 0;
  let hygiene = 0;
  const stops: string[] = [];
  const { ports } = strictPorts();
  const service = new ExecuteReviewPreparationService({ checkpoints: { validateBeforeReviewPreparation: async () => verdict },
    reviewPreparation: { ...ports.reviewPreparationExecution, run: async () => { reviewPreparations++; return { ok: true }; }, repairHygiene: async () => { hygiene++; return { repaired: false }; } },
    review: ports.autonomousReview, repairLaunch: { ...ports.repairLaunch, launch: async () => { launches++; return undefined; } }, output: ports.output });
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(await service.run({ slug: 'task-1', worktree: '/worktree', agent: 'codex', taskFile: null,
      onAutonomousStop: async reason => { stops.push(reason); } }), false);
  }
  assert.equal(launches, 0);
  assert.equal(reviewPreparations, 0);
  assert.equal(hygiene, 0);
  assert.equal(stops.length, 2);
});

test("review preparation typed contract blocker stops hygiene and evidence repair after validation (TASK-2713)", async () => {
  const { ports } = strictPorts();
  let repairs = 0;
  const service = new ExecuteReviewPreparationService({ checkpoints: ports.checkpointValidation,
    reviewPreparation: { ...ports.reviewPreparationExecution, run: async () => ({ failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, reason: 'human-only-contract-blocker', error: 'Invalid locked contract requires human review' }),
      repairHygiene: async () => { repairs++; return { repaired: true }; } },
    review: ports.autonomousReview, repairLaunch: { ...ports.repairLaunch, launch: async () => { repairs++; return undefined; } }, output: ports.output });
  assert.equal(await service.run({ slug: 'task-1', worktree: '/worktree', agent: 'codex', taskFile: null }), false);
  assert.equal(repairs, 0);
});

test("a contract blocker discovered during review preparation retry stops further evidence launches (TASK-2713)", async () => {
  const { ports } = strictPorts();
  let launches = 0;
  let reviewPreparations = 0;
  const stops: string[] = [];
  const service = new ExecuteReviewPreparationService({ checkpoints: ports.checkpointValidation,
    reviewPreparation: { ...ports.reviewPreparationExecution, run: async () => ++reviewPreparations === 1
      ? { failureReason: { version: 1, code: 'incomplete-evidence', source: 'review-preparation' }, ok: false, error: 'Missing evidence; run `px checkpoint record`' }
      : { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, reason: 'human-only-contract-blocker', error: 'Recorded contract requires operator decision' },
       },
    review: ports.autonomousReview, repairLaunch: { ...ports.repairLaunch, launch: async () => { launches++; return { result: { status: 0 } } as never; } }, output: ports.output });
  assert.equal(await service.run({ slug: 'task-1', worktree: '/worktree', agent: 'codex', taskFile: null, onAutonomousStop: async reason => { stops.push(reason); } }), false);
  assert.deepEqual(stops, ['Recorded contract requires operator decision']);
  assert.equal(launches, 1);
  assert.equal(reviewPreparations, 2);
});

test("execute review preparation preserves gate-to-conflict cause and actual early stop count (TASK-2778)", async () => {
  const { ports } = strictPorts();
  const errors: string[] = [];
  const prompts: string[] = [];
  let calls = 0;
  const service = new ExecuteReviewPreparationService({ checkpoints: ports.checkpointValidation,
    reviewPreparation: { ...ports.reviewPreparationExecution,
      run: async () => {
        calls++;
        if (calls === 1) { return { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, error: 'gate failed', gateFailure: {
          kind: 'gate-failure', area: 'unit', command: 'npm test', exitCode: 1, stdout: 'original assertion', stderr: '' } }; }
        if (calls === 2) { return { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, error: 'shared conflict', recoveryFailure: {
          kind: 'rebase-conflict', files: ['shared.ts'], diagnostic: 'shared conflict after repaired gate' } }; }
        return { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, recoveryFailure: { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, kind: "review-preparation-verification", error: 'connection refused' }, error: 'connection refused' };
      },
      repairHygiene: async () => assert.fail('structured conflicts use semantic resolver') },
    review: ports.autonomousReview,
    repairLaunch: { ...ports.repairLaunch, launch: async request => {
      prompts.push(request.prompt); return { agent: 'codex', result: { status: 0 } };
    } }, output: { ...ports.output, error: text => { errors.push(text); } },
  });
  assert.equal(await service.run({ slug: 'task-1', worktree: '', agent: 'codex', taskFile: null }), false);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /REBASE CONFLICT/);
  assert.match(errors.join('\n'), /Recovery stopped after 2 relaunch attempt/);
  assert.match(errors.join('\n'), /Last diagnostic: connection refused/);
  assert.doesNotMatch(errors.join('\n'), /Gate failure persisting/);
});

test('execute continuation launches the authoritative implementer without reroll (TASK-2793)', async () => {
  let selections = 0;
  const { ports, calls } = strictPorts();
  ports.agentExecution.select = async () => { selections++; return 'custom'; };
  const originalLoad = ports.missionTransitions.load;
  ports.missionTransitions.load = async id => {
    const loaded = await originalLoad(id);
    return loaded.kind === 'found' ? { ...loaded, mission: { ...loaded.mission, status: 'active', closedAt: null, assignee: agentFamily('codex') } } : loaded;
  };
  const result = await new ExecuteMissionService(ports).execute(request({ agent: undefined }));
  assert.equal(result.status, 'completed');
  assert.ok(calls.includes('launch:codex'));
  assert.equal(selections, 0);
});


test('execute persists override and launched fallback for the next invocation (TASK-2793)', async () => {
  const { ports } = strictPorts();
  const launched: string[] = [];
  let blocked = false;
  ports.agentExecution.eligible = async agent => !(blocked && agent === 'claude');
  ports.agentExecution.select = async () => 'custom';
  ports.agentExecution.launch = async r => {
    launched.push(r.preselectedAgent!);
    const actual = r.preselectedAgent === 'custom' ? 'codex' : r.preselectedAgent!;
    await r.onAgentChanged?.(actual);
    return { agent: actual, rebaseDeferred: true, errored: false, errorMessage: null, exitStatus: 0, detail: null };
  };
  const service = new ExecuteMissionService(ports);
  const execute = async (input: ReturnType<typeof request>) => {
    const loaded = await ports.missionTransitions.load(missionId('task-1'));
    if (loaded.kind === 'found' && loaded.mission.status === 'review') {
      await new MissionLifecycleService(ports.missionTransitions).transition({ operationId: 'request-changes', missionId: loaded.mission.id, capabilities: new Set(['mission:transition']), actor: 'fixture', occurredAt: new Date().toISOString(), command: { type: 'rebound-to-active', agent: loaded.mission.assignee!, cause: { kind: 'review-repair' } } });
    }
    return service.execute(input);
  };
  assert.equal((await execute(request({ agent: 'claude' }))).status, 'completed');
  assert.equal((await ports.missionTransitions.load(missionId('task-1'))).kind, 'found');
  assert.equal((await execute(request({ agent: undefined }))).status, 'completed');
  blocked = true;
  assert.equal((await execute(request({ agent: undefined }))).status, 'completed');
  const stored = await ports.missionTransitions.load(missionId('task-1'));
  assert.equal(stored.kind === 'found' && stored.mission.assignee, 'codex');
  assert.equal((await execute(request({ agent: undefined }))).status, 'completed');
  assert.deepEqual(launched, ['claude', 'claude', 'custom', 'codex']);
});


import { BoardCommandController } from '../../../src/application/controller/board-controller.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';

test('Board execution reports the operator blocker discovered during checkpoint repair (TASK-2887.04)', async () => {
  const { ports } = strictPorts();
  const missingEvidence = 'Planned checkpoint evidence is missing before review preparation: CP-1, CP-2, CP-3.';
  const authorityReason = 'The locked scope requires the prerequisite to land or be dropped before execution.';
  let launches = 0;
  ports.checkpointValidation.validateBeforeReviewPreparation = async () => ({
    ok: false, source: 'recorded', nextCheckpoint: 'CP-1', error: missingEvidence,
    failureReason: { version: 1, code: 'incomplete-evidence', source: 'review-preparation' },
  });
  ports.repairLaunch.launch = async () => {
    launches++;
    return { agent: 'codex', result: { status: 1, invalidContract: {
      command: 'review-preparation', diagnostic: missingEvidence, authorityReason,
      proposedCorrection: 'Have the operator resolve the prerequisite.',
    } } };
  };
  ports.reviewPreparationExecution.run = async () => assert.fail('review preparation needs operator resolution');
  const reasons: string[] = [];
  const activity = { running: async () => {}, ended: async () => {},
    blocked: async (_publication: unknown, reason: string) => { reasons.push(reason); } };

  const outcome = await new BoardCommandController(ports, undefined, {}, activity).dispatch({
    operationId: 'checkpoint-blocker', missionId: 'task-1', kind: 'active:execute',
    agent: 'codex', capabilities: new Set(['active:execute']), actor: 'board',
  });

  assert.equal(outcome.status, 'failed');
  assert.ok(outcome.error);
  assert.ok(outcome.error.message.includes(authorityReason), outcome.error.message);
  assert.ok(reasons.length > 0);
  assert.ok(reasons.every(reason => reason.includes(authorityReason)), JSON.stringify(reasons));
  assert.equal(launches, 1);
});

for (const surface of ['service', 'controller'] as const) {
  for (const operatorInvocation of [false, true]) {
    test(`inherited child cannot execute through ${surface}${operatorInvocation ? ' or acknowledge an operator resume' : ''} (TASK-2822)`, async () => {
      const blocker = { command: 'npm test', diagnostic: 'locked contract', authorityReason: 'operator decision', proposedCorrection: 'record decision' };
      const mission = fixtureMission('task-1', { status: 'active', assignee: agentFamily('codex'),
        ...(operatorInvocation ? { checkpoints: [{ missionId: missionId('task-1'), name: 'CP-1', goalCheck: [], nextActionText: 'operator decision',
          repair: { incidentId: 'locked', command: 'npm test', attempt: 1, authorizedGates: ['npm test'],
            authorizedCriteria: [], evidenceRecorded: false, verified: false, blocker } }] } : {}),
      });
      const store = inMemoryTransitionStore(mission);
      const { ports, calls } = strictPorts({ missionTransitions: store });
      const publications: string[] = [];
      const activity = { running: async () => { publications.push('running'); }, blocked: async () => { publications.push('blocked'); },
        ended: async () => { publications.push('ended'); } };
      configureMissionWriteAuthorization({ operationId: 'parent-execution', inherited: true, assert: async () => {} });
      try {
        const execute = () => surface === 'controller'
          ? new BoardCommandController(ports, undefined, {}, activity).dispatch({ operationId: 'child', missionId: 'task-1',
            kind: 'active:execute', agent: 'codex', capabilities: new Set(['active:execute']), actor: operatorInvocation ? 'operator' : 'automation' })
          : new ExecuteMissionService(ports, undefined, activity).execute(request({ operatorInvocation }));
        await assert.rejects(execute, /parent workflow|inherited agent/i);
        assert.deepEqual(store.mission(), mission, 'neither activation nor operator acknowledgment may precede the authority guard');
        assert.deepEqual(store.events, []);
        assert.deepEqual(calls, [], 'no preparation, provider or review work may run');
        assert.deepEqual(publications, [], 'refusing child control cannot block or settle parent activity');
      } finally { configureMissionWriteAuthorization(null); }
    });
  }
}
