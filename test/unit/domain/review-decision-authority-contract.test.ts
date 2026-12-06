import { ReviewState } from '../../../src/adapters/review/review-state.js';
import { createReviewObservationRecorder } from '../../../src/adapters/review/review-observation-recording.js';
import { reviewStateWriterFixture } from '../../helpers/review-state-writer.js';

// review decision authority contract.
// Related scenarios share imports; each contract keeps its own hooks and mutable fixtures.
import { fixtureMission, inMemoryTransitionStore } from '../../fixtures/mission-builders.js';
import { describe, afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { recordApproval, parseReviewFindings, recordImplementerResolution, recordRequestedChanges } from '../../../src/adapters/review/review-round.js';
import { postWorkflowReview } from '../../../src/adapters/review/review-artifacts.js';
import { installModuleMocks, mockModule } from '../../lib/module-mock.js';
import { hasNegativeResult } from '../../../src/domain/reviewer-policy.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionId } from '../../../src/domain/mission.js';
import {
  ConfiguredReviewerEligibility,
  currentReviewRound,
  currentRevisionApprovals,
  changeRevision,
  recordReviewerResult,
  reviewStatus,
  startReview,
} from '../../../src/domain/review.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';

const gateRunner = mockModule<typeof import('../../../src/adapters/config/gate-command-runner.js')>(
  '../../../src/adapters/config/gate-command-runner.js', import.meta.url);
mockModule('../../../src/adapters/config/repository-gates.js', import.meta.url);
const reviewSubmit = mockModule<typeof import('../../../src/adapters/review/review-submit-round.js')>(
  '../../../src/adapters/review/review-submit-round.js', import.meta.url);
await installModuleMocks();
const { submitReviewRound } = reviewSubmit;

// Regression provenance: TASK-2398.
// TASK-2398 — approve on a fixing round.
//
// Regression: an `approve` verdict reported `[PASS]` while writing no
// authoritative `ReviewerDecision` whenever the current round was not
// `reviewing`. From `fixing` the phase transition throws inside a swallowed
// `catch`, so the aggregate kept `decision.kind === 'changes-requested'` even
// though `disposition === 'APPROVED'`. `recoveryEstablishesApproval`
// (`integrate.ts`) requires `lastRound.decision.kind === 'approved'`, so the
// mission stays permanently unintegratable.
//
// This test locks both halves of the invariant:
//   * SC1 — approve on a legitimately `awaiting-review` round records an
//     authoritative `approved` decision and moves the mission to integration.
//   * SC2 — approve on a `fixing` round (request-changes then approve) fails
//     loudly and leaves the `changes-requested` decision untouched, so the
//     integration gate still refuses.
//
// It fails red at the mission's parent commit: `recordApproval` does not exist
// yet, so the import fails and the whole file errors.

const MISSION = missionId('task-2398');
const CAPABILITIES = new Set(['mission:intake', 'mission:transition', 'checkpoint:record'] as const);
const reviewer = agentFamily('codex');
const implementer = agentFamily('custom');
const eligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' });

const change = {
  kind: 'pull-request' as const,
  provider: 'forgejo',
  id: '2398',
  url: 'http://localhost:3300/example/parallix/pulls/2398',
  sourceBranch: 'mission/task-2398',
  targetBranch: 'main',
} satisfies import("../../../src/domain/review.js").ReviewedChange;

const temporaryDirectories: string[] = [];

function tempWorktree(): string {
  const dir = registeredMkdtemp('parallix-review-cmds-');
  temporaryDirectories.push(dir);
  return dir;
}

function executionContext() {
  return missionExecutionContext({ missionId: 'task-2398', missionWorktree: tempWorktree() });
}

/**
 * A mission submitted for review: round 1 in `reviewing`, `awaiting-review`,
 * mission status `review`. Mirrors what `px handoff` + `submit-for-review`
 * leave behind before the reviewer acts.
 */
async function awaitingReview() {
  const store = inMemoryTransitionStore(fixtureMission('task-2398', {
    status: 'review', assignee: implementer,
    review: startReview(
      { change, revision: changeRevision('rev-1') }, reviewer, implementer,
      '2026-08-21T07:00:00.000Z', eligibility,
    ),
  }));
  return { store, lifecycle: new MissionLifecycleService(store) };
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe("SC1: approve on an awaiting-review round is authoritative", () => {
  it('records decision.kind === approved and moves the mission to integration', async () => {
    const { store, lifecycle } = await awaitingReview();
    const result = await recordApproval(
      'task-2398',
      { comment: 'Looks good to me', decidedAt: '2026-08-21T08:00:00.000Z', source: { kind: 'local' } },
      { missionStore: store, lifecycleService: lifecycle },
    );
    assert.deepEqual(result, { outcome: 'recorded' });

    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    const round = currentReviewRound(loaded.mission.review!);
    // This is exactly what `recoveryEstablishesApproval` (integrate.ts) reads:
    // the round must carry an authoritative approved decision to integrate.
    assert.equal(round.decision?.kind, 'approved', 'the approve verdict writes an authoritative decision');
    assert.equal(round.disposition, 'APPROVED');
    // The approval boundary returns the mission to integration at the
    // reviewer's decision time, mirroring how request-changes returns it to
    // active.
    assert.equal(loaded.mission.status, 'integration');
    assert.equal(reviewStatus(loaded.mission.review!), 'approved');
    const events = store.events;
    assert.ok(
      events.some((event) => event.idempotencyKey === 'approve:task-2398:round-1'),
      'approval idempotency is stable for its review round',
    );
  });

  it('reports unchanged when an approve is replayed on an already-approved round', async () => {
    const { store, lifecycle } = await awaitingReview();
    await recordApproval(
      'task-2398',
      { comment: 'LGTM', decidedAt: '2026-08-21T08:00:00.000Z', source: { kind: 'local' } },
      { missionStore: store, lifecycleService: lifecycle },
    );
    const replay = await recordApproval(
      'task-2398',
      { comment: 'LGTM again', decidedAt: '2026-08-21T09:00:00.000Z', source: { kind: 'local' } },
      { missionStore: store, lifecycleService: lifecycle },
    );
    assert.equal(replay.outcome, 'unchanged');

    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    const round = currentReviewRound(loaded.mission.review!);
    // A replay must not rewrite the authoritative decision time.
    assert.equal(round.decision?.kind, 'approved');
    assert.equal(round.decision?.decidedAt, '2026-08-21T08:00:00.000Z');
  });

  it('rejects an approved replay for another revision without minting an alias approval (PX-0046.01 review F2)', async () => {
    const { store, lifecycle } = await awaitingReview();
    await recordApproval(
      'task-2398',
      {
        comment: 'LGTM', revision: 'rev-1', decidedAt: '2026-08-21T08:00:00.000Z', source: { kind: 'local' },
        result: { publicationId: 'native-review-a', reviewerId: 'codex-reviewer', agentFamily: reviewer, outcome: 'completed', status: 0 },
      },
      { missionStore: store, lifecycleService: lifecycle },
    );

    const aliasReplay = await recordApproval(
      'task-2398',
      {
        comment: 'same reviewed head', revision: 'rev-1', decidedAt: '2026-08-21T08:30:00.000Z', source: { kind: 'local' },
        result: { publicationId: 'native-review-alias', reviewerId: 'codex-alias', agentFamily: agentFamily('claude-alt'), outcome: 'completed', status: 0 },
      },
      { missionStore: store, lifecycleService: lifecycle },
    );
    assert.equal(aliasReplay.outcome, 'unchanged');

    const replay = await recordApproval(
      'task-2398',
      {
        comment: 'approve moved head', revision: 'rev-2', decidedAt: '2026-08-21T09:00:00.000Z', source: { kind: 'local' },
        result: { publicationId: 'native-review-b', reviewerId: 'codex-alias', agentFamily: agentFamily('claude-alt'), outcome: 'completed', status: 0 },
      },
      { missionStore: store, lifecycleService: lifecycle },
    );

    assert.equal(replay.outcome, 'failed');
    assert.match(replay.outcome === 'failed' ? replay.diagnostic : '', /decided revision rev-1.*replay revision rev-2/i);
    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    const review = loaded.mission.review!;
    assert.deepEqual(currentReviewRound(review).reviewerResults?.map(result => result.publicationId),
      ['native-review-a', 'native-review-alias']);
    assert.deepEqual(currentReviewRound(review).reviewerResults?.map(result => result.agentFamily), [reviewer, reviewer]);
    assert.equal(currentRevisionApprovals(review, changeRevision('rev-1')).length, 1,
      'an actor alias cannot contribute another family approval');
    assert.equal(currentRevisionApprovals(review, changeRevision('rev-2')).length, 0);
  });

  it('keeps out-of-order reviewer publications exactly once without counting aliases or retries twice (PX-0046.01)', () => {
    const base = startReview(
      { change, revision: changeRevision('rev-1') }, reviewer, implementer,
      '2026-08-21T07:00:00.000Z', eligibility,
    );
    const approved = {
      publicationId: 'native-run-2', reviewerId: 'codex-reviewer', agentFamily: reviewer,
      revision: changeRevision('rev-1'), decision: 'approved' as const, findings: [],
      outcome: 'completed' as const, status: 0, publishedAt: '2026-08-21T09:00:00.000Z',
    };
    const earlier = {
      publicationId: 'native-run-1', reviewerId: 'codex-alias', agentFamily: reviewer,
      revision: changeRevision('rev-1'), decision: 'approved' as const, findings: [],
      outcome: 'completed' as const, status: 0, publishedAt: '2026-08-21T08:00:00.000Z',
    };
    const retry = { ...approved, reviewerId: 'codex-retry-alias', status: 1,
      publishedAt: '2026-08-21T10:00:00.000Z' };
    const recorded = recordReviewerResult(recordReviewerResult(recordReviewerResult(base, approved), earlier), retry);

    assert.deepEqual(currentReviewRound(recorded).reviewerResults?.map(result => result.publicationId),
      ['native-run-1', 'native-run-2'], 'publication order is canonical rather than arrival-dependent');
    assert.equal(currentRevisionApprovals(recorded, changeRevision('rev-1')).length, 1,
      'aliases and retries from one agent family contribute one approval');
    assert.equal(currentReviewRound(recorded).reviewerResults?.[1].reviewerId, 'codex-reviewer',
      'the first immutable publication wins over changed retry metadata');
  });

  it('a repaired revision counts its approval independently of an older held negative verdict (PX-0046.03)', () => {
    const base = startReview({ change, revision: changeRevision('rev-1') }, reviewer, implementer,
      '2026-08-21T07:00:00.000Z', eligibility);
    const negative = { publicationId: 'old-negative', reviewerId: reviewer, agentFamily: reviewer,
      revision: changeRevision('rev-1'), decision: 'changes-requested' as const, findings: parseReviewFindings('## F1 (blocking): held negative'),
      outcome: 'completed' as const, status: 0, publishedAt: '2026-08-21T08:00:00.000Z' };
    const positive = { ...negative, publicationId: 'repaired-approval', revision: changeRevision('rev-2'),
      decision: 'approved' as const, publishedAt: '2026-08-21T09:00:00.000Z' };
    const recorded = recordReviewerResult(recordReviewerResult(base, negative), positive);
    assert.deepEqual(currentRevisionApprovals(recorded, changeRevision('rev-2')).map(result => result.publicationId), ['repaired-approval']);
    assert.equal(hasNegativeResult(recorded, changeRevision('rev-2')), false);
    assert.equal(hasNegativeResult(recorded, changeRevision('rev-1')), true);
    assert.deepEqual(currentRevisionApprovals(recorded, changeRevision('rev-1')), []);
  });
  it('counts one family once per revision while retaining its obsolete publication (PX-0046.05)', () => {
    const base = startReview(
      { change, revision: changeRevision('rev-2') }, reviewer, implementer,
      '2026-08-21T07:00:00.000Z', eligibility,
    );
    const publication = (id: string, revision: string, publishedAt: string) => ({
      publicationId: id, reviewerId: 'codex-reviewer', agentFamily: reviewer,
      revision: changeRevision(revision), decision: 'approved' as const, findings: [],
      outcome: 'completed' as const, status: 0, publishedAt,
    });
    const recorded = recordReviewerResult(
      recordReviewerResult(base, publication('old-run', 'rev-1', '2026-08-21T08:00:00.000Z')),
      publication('fresh-run', 'rev-2', '2026-08-21T09:00:00.000Z'),
    );

    assert.deepEqual(currentRevisionApprovals(recorded, changeRevision('rev-1')).map(result => result.publicationId), ['old-run']);
    assert.deepEqual(currentRevisionApprovals(recorded, changeRevision('rev-2')).map(result => result.publicationId), ['fresh-run']);
    assert.deepEqual(currentReviewRound(recorded).reviewerResults?.map(result => result.publicationId), ['old-run', 'fresh-run']);
  });

});

describe("an approved round stranded in review finishes its transition", () => {
  it('moves the mission to integration when the approve is replayed', async () => {
    const { store, lifecycle } = await awaitingReview();
    // The decision was saved but the review → integration boundary never ran.
    await recordApproval(
      'task-2398',
      { comment: 'LGTM', decidedAt: '2026-08-21T08:00:00.000Z', source: { kind: 'local' } },
      { missionStore: store },
    );
    const stranded = await store.load(MISSION);
    assert.equal(stranded.kind, 'found');
    assert.equal(stranded.mission.status, 'review');

    const replay = await recordApproval(
      'task-2398',
      { comment: null, decidedAt: '2026-08-21T09:00:00.000Z' },
      { missionStore: store, lifecycleService: lifecycle },
    );
    assert.deepEqual(replay, { outcome: 'recorded' });

    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    assert.equal(loaded.mission.status, 'integration');
    assert.equal(currentReviewRound(loaded.mission.review!).decision?.decidedAt, '2026-08-21T08:00:00.000Z');
  });
});

describe("SC2: approve on a fixing round fails loudly", () => {
  it('replays an answered request without sending the Mission back to implementation (PX-0041.02)', async () => {
    const { store, lifecycle } = await awaitingReview();
    const ports = { missionStore: store, lifecycleService: lifecycle };
    const request = { findings: parseReviewFindings('## F1 (blocking): fix the import'), comment: null,
      revision: 'rev-1', decidedAt: '2026-08-21T07:01:00.000Z' };
    assert.equal((await recordRequestedChanges('task-2398', request, ports)).outcome, 'recorded');
    assert.equal((await recordImplementerResolution('task-2398', {
      itemDispositions: [], evidence: 'Import fixed', resultingRevision: 'rev-2',
      respondedAt: '2026-08-21T07:02:00.000Z',
    }, ports)).outcome, 'recorded');
    const active = await store.load(MISSION);
    assert.equal(active.kind, 'found');
    assert.equal(active.mission.status, 'active');
    await store.save({ ...active.mission, status: 'review', rawStatus: 'review' }, active.version);
    const before = await store.load(MISSION);
    const eventCount = store.events.length;

    assert.deepEqual(await recordRequestedChanges('task-2398', request, ports),
      { outcome: 'unchanged', reason: 'the implementer has already answered this request', requestAlreadyAnswered: true });
    assert.deepEqual(await store.load(MISSION), before);
    assert.equal(store.events.length, eventCount);
  });

  it('rejects approve after request-changes and leaves the changes-requested decision', async () => {
    const { store } = await awaitingReview();
    // The reviewer requested changes: round -> fixing, awaiting-implementation.
    const requested = await recordRequestedChanges(
      'task-2398',
      { findings: parseReviewFindings('## F1 (blocking): the import gate mutates the operator db'), comment: 'Changes', decidedAt: '2026-08-21T07:02:51.021Z' },
      { missionStore: store, lifecycleService: new MissionLifecycleService(store) },
    );
    assert.deepEqual(requested, { outcome: 'recorded' });
    const afterChanges = await store.load(MISSION);
    assert.equal(afterChanges.kind, 'found');
    assert.equal(reviewStatus(afterChanges.mission.review!), 'awaiting-implementation');

    // The regression: a later approve recorded against the still-fixing round.
    const approve = await recordApproval(
      'task-2398',
      { comment: 'APPROVED', decidedAt: '2026-08-21T09:00:00.000Z', source: { kind: 'local' } },
      { missionStore: store, lifecycleService: new MissionLifecycleService(store) },
    );

    // Loud failure, not a swallowed `[PASS]`. The diagnostic names the round's
    // status so the operator sees why approve cannot move it to `approved`.
    assert.equal(approve.outcome, 'failed');
    assert.match(approve.diagnostic, /awaiting-implementation/i, 'the diagnostic names the illegal transition away from fixing');

    // No path may leave the round with disposition APPROVED and a
    // changes-requested decision. The aggregate is untouched.
    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    const round = currentReviewRound(loaded.mission.review!);
    assert.equal(round.decision?.kind, 'changes-requested', 'the authoritative decision stays changes-requested');
    assert.equal(round.disposition, 'REQUEST_CHANGES', 'the round is not promoted to APPROVED');
    assert.notEqual(round.phase, 'approved');
    // The mission must still be integrable-refusing: it never left review
    // through an authoritative approval.
    assert.notEqual(loaded.mission.status, 'integration');
    assert.equal(reviewStatus(loaded.mission.review!), 'awaiting-implementation');
  });

  it('locks the task-2380 stuck state: an approving fixing round never satisfies the integration gate', async () => {
    // Reproduces the exact stuck aggregate from the task: decision_kind
    // changes-requested, disposition APPROVED, phase fixing. The gate reads
    // `lastRound.decision.kind`, so it must still report no authoritative
    // approval.
    const { store } = await awaitingReview();
    await recordRequestedChanges(
      'task-2398',
      { findings: parseReviewFindings('## F1 (blocking): the import gate mutates the operator db'), comment: 'Changes', decidedAt: '2026-08-21T07:02:51.021Z' },
      { missionStore: store, lifecycleService: new MissionLifecycleService(store) },
    );
    // The buggy approve path would have written disposition APPROVED here;
    // the fix refuses it, so the decision kind stays changes-requested.
    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    const round = currentReviewRound(loaded.mission.review!);
    assert.notEqual(round.decision?.kind, 'approved', 'the integration gate (lastRound.decision.kind === approved) still refuses');
  });
});

describe("provider comment publication has no decision authority", () => {
  function selfAuthorOpts(store: Awaited<ReturnType<typeof awaitingReview>>['store']) {
    // The provider comment is doubled; the Mission store is isolated.
    const worktree = registeredMkdtemp('parallix-selfauthor-');
    temporaryDirectories.push(worktree);
    return {
      reviewIdentity: 'codex',
      readTokenFn: () => 'mock-token',
      getPrAuthorFn: () => 'codex',
      postCommentFn: () => ({ ok: true as const, status: 0, statusCode: 200, stderr: null, data: null, error: null }),
      buildMetadataFooterFn: () => '',
      missionStore: store,
      executionContext: missionExecutionContext({ missionId: 'task-2398', missionWorktree: worktree }),
      revision: 'reviewed-head',
      createEventFn: (() => ({ ok: true as const, path: null })),
      log: () => {},
      error: () => {},
    } as Parameters<typeof postWorkflowReview>[3];
  }

  it('publishes the author comment without independently approving (TASK-2778 F2)', async () => {
    const { store } = await awaitingReview();
    const result = await postWorkflowReview('task-2398', 'approve', 'LGTM', selfAuthorOpts(store));
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    assert.equal(currentReviewRound(loaded.mission.review!).decision, null);
  });

  it('publishing an author comment preserves a fixing round and its changes-requested decision', async () => {
    const { store } = await awaitingReview();
    await recordRequestedChanges(
      'task-2398',
      { findings: parseReviewFindings('## F1 (blocking): the import gate mutates the operator db'), comment: 'Changes', decidedAt: '2026-08-21T07:02:51.021Z' },
      { missionStore: store },
    );
    const result = await postWorkflowReview('task-2398', 'approve', 'APPROVED', selfAuthorOpts(store));
    assert.equal(result.ok, true, 'publication has no authority to change a fixing round');
    const loaded = await store.load(MISSION);
    assert.equal(loaded.kind, 'found');
    assert.equal(currentReviewRound(loaded.mission.review!).decision?.kind, 'changes-requested');
  });
});

describe("SC3: review-commands.ts submitReviewRound approve path", () => {
  // Exercises the primary CLI approve path in `submitReviewRound` — the block
  // the task names as SC3's second site. Ports are stubbed so nothing touches a
  // live worktree (F4): the store-side decision is faked via `recordApprovalFn`,
  // the provider POST via `postReviewFn`, and the operator DB is a throwaway
  // in-memory store. `resolveReviewIdentity` reads the faked review state, so no
  // real mission dir is required.
  const reviewingState: NonNullable<NonNullable<Parameters<typeof submitReviewRound>[3]>["readReviewStateFn"]> = () =>
    new ReviewState('task-2398', { round: 1, phase: 'reviewing', reviewer: 'rev', implementer: 'impl' });

  it('CLI human approval records the human pass without granting an agent pass or moving lanes (PX-0079)', async () => {
    const { store, lifecycle } = await awaitingReview();
    const human: string[][] = [];
    await submitReviewRound('task-2398', 'approve', 'Human approved', {
      executionContext: executionContext(), missionStore: store, lifecycleService: lifecycle,
      revision: 'rev-1', readReviewStateFn: reviewingState, isReviewProviderEnabledFn: () => false,
      recordHumanPass: async (revision, comment) => { human.push([revision, comment]); },
      log: () => {}, error: assert.fail,
    });
    assert.deepEqual(human, [['rev-1', 'Human approved']]);
    assert.equal(store.mission().review?.rounds[0].decision, null);
    assert.equal(store.mission().status, 'review');
    assert.deepEqual(store.events, []);
  });

  it('review approval gates launch with workflow cleanup attribution and isolated write authority (TASK-2875)', async t => {
    const worktree = registeredMkdtemp('review-approval-gate-');
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({
      adapters: { gates: { preReview: [{ key: 'approval-check', command: 'npm test' }] } },
    }));
    const configuration = resolveConfiguration({
      PATH: '/toolchain', PARALLIX_WORKFLOW_OPERATION: 'integration-workflow',
      PARALLIX_WORKFLOW_GENERATION: '3', PARALLIX_AGENT_LAUNCH: '1',
    });
    const launch = t.mock.method(gateRunner, 'runGateCommand', async () => ({ status: 0, stdout: '', stderr: '', signal: null }));
    const { store, lifecycle } = await awaitingReview();
    await submitReviewRound('task-2398', 'approve', 'LGTM', {
      configuration, executionContext: missionExecutionContext({ missionId: 'task-2398', missionWorktree: worktree }),
      missionStore: store, lifecycleService: lifecycle, revision: 'rev-1', readReviewStateFn: reviewingState,
      isReviewProviderEnabledFn: () => false, recordHumanPass: async () => {}, log: () => {}, error: assert.fail,
    });
    assert.equal(launch.mock.callCount(), 1);
    const [command, , options] = launch.mock.calls[0].arguments;
    assert.equal(command, 'npm test');
    assert.ok(options);
    assert.equal(options.cwd, worktree);
    assert.equal(options.env.PARALLIX_VERIFICATION_WORKFLOW, '3:integration-workflow');
    assert.equal(options.env.PARALLIX_WORKFLOW_OPERATION, undefined);
    assert.equal(options.env.PARALLIX_WORKFLOW_GENERATION, undefined);
    assert.equal(options.env.PARALLIX_AGENT_LAUNCH, undefined);
  });

  it('provider=none: an illegal approve fails loudly with exit(1) and "could not be recorded"', async () => {
    let exited: { value: number | null } = { value: null };
    let recordCalled = false;
    await submitReviewRound('task-2398', 'approve', 'LGTM', {
      executionContext: executionContext(), revision: 'reviewed-head',
      isForgejoReviewEnabledFn: () => false,
      missionStore: inMemoryTransitionStore(fixtureMission('task-2398')),
      recordApprovalFn: (async () => {
        recordCalled = true;
        return { outcome: 'failed', diagnostic: 'Approve cannot move the round to approved while review is fixing' };
      }),
      readReviewStateFn: () => null,
      writeReviewStateFn: reviewStateWriterFixture(() => {}),
      exit: ((code: number) => { exited.value = code; }),
      log: () => {},
      error: () => {},
    });
    assert.equal(recordCalled, true, 'the review-commands.ts approve block ran recordApproval');
    assert.equal(exited.value, 1, 'an illegal approve exits non-zero');
  });

  it('provider=none: unbound Mission authority rejects approval without mutation (TASK-2821)', async () => {
    const logs: string[] = [];
    const errors: string[] = [];
    let exited: { value: number | null } = { value: null };
    await submitReviewRound('task-2398', 'approve', 'LGTM', {
      executionContext: executionContext(), revision: 'reviewed-head',
      isForgejoReviewEnabledFn: () => false,
      // deliberately no missionStore
      readReviewStateFn: () => null,
      writeReviewStateFn: reviewStateWriterFixture(() => assert.fail('unbound approval must not write state')),
      recordApprovalFn: async () => assert.fail('unbound approval must not record a decision'),
      transitionTaskFn: async () => assert.fail('unbound approval must not move the task'),
      log: (m) => logs.push(m),
      exit: ((code: number) => { exited.value = code; }),
      error: (m) => errors.push(m),
    });
    assert.match(errors.join('\n'), /No Mission authority bound.*decision cannot be recorded/);
    assert.equal(exited.value, 1, 'an unrecordable approval exits non-zero');
    assert.ok(logs.every((line) => !line.includes('[PASS]')), 'an unrecordable approval must not report success');
  });

  it('provider-backed: a failed POST leaves NO approve recorded on the aggregate (F1)', async () => {
    let postCalled = false;
    let recordCalled = false;
    let exited: { value: number | null } = { value: null };
    await submitReviewRound('task-2398', 'approve', 'LGTM', {
      executionContext: executionContext(), revision: 'reviewed-head',
      isForgejoReviewEnabledFn: () => true,
      // bound like the three sibling tests so the recording blocks below are
      // reachable — without it recordCalled === false would be true by
      // construction (F7) and the regression it closes would be invisible.
      missionStore: inMemoryTransitionStore(fixtureMission('task-2398')),
      readReviewStateFn: reviewingState,
      writeReviewStateFn: reviewStateWriterFixture(() => {}),
      readTokenFn: () => 'token',
      getPrAuthorFn: () => 'someone-else',
      postReviewFn: () => {
        postCalled = true;
        return { statusCode: null, stderr: null, error: null,  ok: false, status: 500, data: { message: 'boom' } };
      },
      recordApprovalFn: (async () => {
        recordCalled = true;
        return { outcome: 'recorded' };
      }),
      transitionTaskFn: (async () => true),
      resolveTaskFileFn: () => ({ matches: [], reason: 'missing',  ok: false }),
      log: () => {},
      error: () => {},
      exit: ((code: number) => { exited.value = code; }),
    });
    assert.equal(postCalled, true, 'the provider POST was attempted');
    assert.equal(exited.value, 1, 'a failed POST exits 1');
    assert.equal(recordCalled, false, 'the approve was NOT recorded after a failed POST — the mission stays in review');
  });

  for (const author of ['someone-else', reviewer]) {
    it(`provider-backed: a successful publication with PR author ${author} records the authoritative approve`, async () => {
      const { store } = await awaitingReview();
      let postCalled = false;
      let recordCalled = false;
      let order: string[] = []; const configuration = resolveConfiguration({ FORGEJO_HOME: '/isolated/forgejo' });
      await submitReviewRound('task-2398', 'approve', 'LGTM', {
        configuration,
        executionContext: executionContext(), revision: 'reviewed-head',
        isForgejoReviewEnabledFn: () => true,
        readReviewStateFn: () => new ReviewState('task-2398', { round: 1, startedAt: '2026-08-21T07:00:00.000Z', reviewer, implementer }),
        reviewerRouting: { eligibleFamilies: () => [reviewer, implementer], nominate: () => reviewer,
          launcherStatus: () => ({ supported: true, detail: 'installed' }), runtimeMatrix: () => [] },
        writeReviewStateFn: reviewStateWriterFixture(() => {}),
        resolveReviewUserFn: (user, received) => { assert.strictEqual(received, configuration); return user; }, readTokenFn: (_user, options) => { assert.strictEqual(options?.configuration, configuration); return 'token'; },
        getPrAuthorFn: () => author,
        postCommentFn: (_branch, _token, _summary, options) => {
          assert.strictEqual(options?.configuration, configuration);
          assert.equal(author, reviewer);
          postCalled = true;
          order.push('post');
          return { data: null, status: 201, statusCode: 201, stderr: null, error: null, ok: true };
        },
        postReviewFn: (_branch, _token, _outcome, _summary, options) => {
          assert.strictEqual(options?.configuration, configuration);
          assert.notEqual(author, reviewer, 'the PR author uses a comment');
          postCalled = true;
          order.push('post');
          return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true };
        },
        missionStore: store,
        recordApprovalFn: (async () => {
          recordCalled = true;
          order.push('record');
          return { outcome: 'recorded' };
        }),
        transitionTaskFn: (async () => true),
        resolveTaskFileFn: () => ({ matches: [], reason: 'missing',  ok: false }),
        getTaskStatusFn: () => null,
        log: () => {},
        error: () => {},
      });
      assert.equal(postCalled, true, 'the provider POST was attempted');
      assert.equal(recordCalled, true, 'the approve is recorded after a successful POST');
      assert.deepEqual(order, ['post', 'record'], 'recordApproval runs only after the POST succeeded');
    });
  }
});

it('classifier decision preserves review authority and rejects stale/partial scope (TASK-2658)', async () => {
  const { applyClassifierReview, assertClassifierReviewSource, LEGACY_CLASSIFIER_POLICY_VERSION } = await import('../../../src/domain/classifier-review.js');
  const { repeatReview } = await import('../../fixtures/repeat-review.js');
  const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'd', provider: 'typesafe', model: 'jev',
    packetHash: 'c'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40), findingIds: ['F1'], policyVersion: 'jev-three-question-51-80-89-omissions-v2', label: 'addresses', score: 0.52 } satisfies NonNullable<Parameters<typeof applyClassifierReview>[1]>;
  const review = repeatReview();
  const legacy = { ...source, policyVersion: LEGACY_CLASSIFIER_POLICY_VERSION, score: 0.51 };
  assert.doesNotThrow(() => assertClassifierReviewSource(legacy), 'historical decisions retain their original threshold');
  assert.throws(() => applyClassifierReview(review, legacy, 'clear', '2026-10-06T00:00:00Z'), /current policy/);
  assert.throws(() => applyClassifierReview(review, { ...source, score: 0.509 }, 'clear', '2026-10-06T00:00:00Z'), /provenance/);
  const approved = applyClassifierReview(review, source, 'clear', '2026-10-06T00:00:00Z');
  assert.equal(currentReviewRound(approved).decision?.classifier?.identity, 'jev');
  assert.equal(currentReviewRound(approved).reviewer, 'claude', 'classifier never impersonates or replaces the general reviewer');
  assert.equal(currentReviewRound(approved).phase, 'approved');
  assert.throws(() => applyClassifierReview(review, { ...source, findingIds: [] }, 'clear', '2026-10-06T00:00:00Z'), /provenance/);
  assert.throws(() => applyClassifierReview(review, { ...source, priorRevision: 'c'.repeat(40) }, 'clear', '2026-10-06T00:00:00Z'), /stale/);
  assert.throws(() => applyClassifierReview(review, { ...source, score: 0.50 }, 'clear', '2026-10-06T00:00:00Z'), /provenance/);
});

it('classifier provenance binds a decided head without rewriting the start (TASK-2675, TASK-2752)', async () => {
  const { applyClassifierReview } = await import('../../../src/domain/classifier-review.js');
  const { repeatReview } = await import('../../fixtures/repeat-review.js');
  const review = repeatReview();
  const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'd', provider: 'typesafe', model: 'jev',
    packetHash: 'c'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40), findingIds: ['F1'],
    policyVersion: 'jev-three-question-51-80-89-omissions-v2', label: 'addresses', score: 0.52 };
  // Malformed provenance is rejected by the single assertion before any scope check.
  for (const broken of [{ ...source, identity: 'other' }, { ...source, packetHash: 'short' }, { ...source, score: 1.2 }, { ...source, label: 'insufficient_evidence' }]) {
    // @ts-expect-error Deliberately invalid classifier identity must fail provenance validation.
    assert.throws(() => applyClassifierReview(review, broken, 'clear', '2026-10-06T00:00:00Z'), /provenance/);
  }
  assert.throws(() => applyClassifierReview(review, source, 'clear', 'not a date'), /provenance/);
  const advanced = applyClassifierReview(review, { ...source, candidateRevision: 'c'.repeat(40), responseRevision: 'b'.repeat(40) }, 'clear', '2026-10-06T00:00:00Z', [], 'c'.repeat(40));
  assert.equal(currentReviewRound(advanced).decision?.revision, 'c'.repeat(40));
  assert.equal(advanced.rounds.length, review.rounds.length);
  assert.equal(currentReviewRound(advanced).subject.revision, 'b'.repeat(40));
  assert.equal(currentReviewRound(review).decision, null, 'the stored review is not mutated');
});

it('classifier integration repairs bind the withdrawn gate and retain its complete obligation', async () => {
  const { applyClassifierReview } = await import('../../../src/domain/classifier-review.js');
  const { repeatReview } = await import('../../fixtures/repeat-review.js');
  const initial = repeatReview();
  const revokedAt = '2026-10-01T00:02:00Z';
  const revocation = { revokedAt, revokedBy: 'workflow', reason: 'Gate failed',
    cause: { kind: 'integration-gate-failure' as const, gate: 'output', command: 'node answer.mjs',
      log: 'at file:///repo/answer.mjs:25:14 required output missing' } };
  const review = { ...initial, rounds: [{ ...initial.rounds[0], response: null,
    decision: { kind: 'approved' as const, revision: changeRevision('a'.repeat(40)), decidedAt: '2026-10-01T00:01:00Z', comment: 'Prior approval', source: { kind: 'local' as const }, revocation } }, initial.rounds[1]] } as typeof initial;
  const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'd', provider: 'typesafe', model: 'jev',
    packetHash: 'c'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40), responseRevision: 'b'.repeat(40),
    findingIds: ['integration-gate-repair'], integrationRepair: { revokedAt, gate: 'output' },
    policyVersion: 'jev-three-question-51-80-89-omissions-v2', label: 'addresses', score: 0.52 } satisfies NonNullable<Parameters<typeof applyClassifierReview>[1]>;
  const at = '2026-10-06T00:00:00Z';
  const approved = applyClassifierReview(review, source, 'clear', at);
  assert.equal(currentReviewRound(approved).phase, 'approved');
  assert.deepEqual(approved.rounds[0], review.rounds[0], 'withdrawn approval stays auditable');
  for (const integrationRepair of [{ revokedAt: at, gate: 'output' }, { revokedAt, gate: 'other' }]) {
    assert.throws(() => applyClassifierReview(review, { ...source, integrationRepair }, 'clear', at), /scope is stale/);
  }
  assert.throws(() => applyClassifierReview(review, { ...source, integrationRepair: undefined }, 'clear', at), /stale/);
  assert.throws(() => applyClassifierReview(review, { ...source, responseRevision: undefined }, 'clear', at), /stale/);
  assert.throws(() => applyClassifierReview(review, { ...source, candidateRevision: 'd'.repeat(40) }, 'clear', at), /stale/);
  assert.throws(() => applyClassifierReview(review, { ...source, findingIds: ['F1'] }, 'clear', at), /complete original/);
  const operatorRevoked = { ...review, rounds: [{ ...review.rounds[0], decision: {
    ...review.rounds[0].decision!, revocation: { ...revocation, cause: { kind: 'operator' as const } },
  } }, review.rounds[1]] } as typeof review;
  assert.throws(() => applyClassifierReview(operatorRevoked, source, 'clear', at), /scope is stale/);
  assert.throws(() => applyClassifierReview(review, { ...source, policyVersion: 'integration-repair-52-81-v1' }, 'clear', at), /current policy/);
  assert.throws(() => applyClassifierReview(review, { ...source, label: 'does_not_address', score: 0.889 }, 'implementer', at), /provenance/);
  const unresolved = applyClassifierReview(review, { ...source, label: 'does_not_address', score: 0.89 }, 'implementer', at);
  const decision = currentReviewRound(unresolved).decision;
  assert.equal(decision?.kind, 'changes-requested');
  if (decision?.kind === 'changes-requested') {
    assert.equal(decision.findings[0].id, 'integration-gate-repair');
    assert.equal(decision.findings[0].location, '/repo/answer.mjs:25');
    assert.match(decision.findings[0].summary, /required output missing/);
  }
});

it('a weakening decision restores the withdrawn approval only with its own provenance and threshold (TASK-2736)', async () => {
  const { applyClassifierReview, assertClassifierReviewSource, classifierPolicyThresholds, WEAKENING_POLICY_VERSION } = await import('../../../src/domain/classifier-review.js');
  const { repeatReview } = await import('../../fixtures/repeat-review.js');
  const initial = repeatReview();
  const revokedAt = '2026-10-01T00:02:00Z';
  const revocation = { revokedAt, revokedBy: 'workflow', reason: 'Gate failed',
    cause: { kind: 'integration-gate-failure' as const, gate: 'unit', command: 'npm test', log: 'x.java:1 failed' } };
  const review = { ...initial, rounds: [{ ...initial.rounds[0], response: null,
    decision: { kind: 'approved' as const, revision: changeRevision('a'.repeat(40)), decidedAt: '2026-10-01T00:01:00Z', comment: 'Prior approval', source: { kind: 'local' as const }, revocation } }, initial.rounds[1]] } as typeof initial;
  const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'd', provider: 'typesafe', model: 'jev',
    packetHash: 'c'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40), responseRevision: 'b'.repeat(40),
    findingIds: ['integration-gate-repair'], integrationRepair: { revokedAt, gate: 'unit' }, policyVersion: WEAKENING_POLICY_VERSION, label: 'preserves', score: 0.6,
    weakening: { decisionSource: 'integration-repair-weakening' as const, approvedRevision: 'a'.repeat(40), gate: 'unit', validationSha: 'b'.repeat(40),
      validationRecordedAt: '2026-10-01T00:02:30Z', relation: 'same' as const } } satisfies NonNullable<Parameters<typeof applyClassifierReview>[1]>;
  const at = '2026-10-06T00:00:00Z';
  const approved = applyClassifierReview(review, source, 'clear', at);
  assert.equal(currentReviewRound(approved).decision?.kind, 'approved');
  assert.doesNotThrow(() => assertClassifierReviewSource({ ...source, policyVersion: 'integration-repair-weakening-v4-preserves-0.60' }));
  assert.deepEqual(classifierPolicyThresholds('jev-three-question-51-80-89-v1'), { clear: 0.51, unresolved: 0.89 });
  assert.deepEqual(currentReviewRound(approved).decision?.classifier?.weakening, source.weakening);
  for (const clearedBy of ['weakening-v4', 'weakening-v5'] as const) {
    const question = { clearedBy, preserves: 0.6, versions: ['weakening-v4', 'weakening-v5'] as const } satisfies { readonly clearedBy: "weakening-v4" | "weakening-v5"; readonly preserves: number; readonly versions: readonly ["weakening-v4", "weakening-v5"]; };
    const updated = applyClassifierReview(review, { ...source, weakening: { ...source.weakening, question } }, 'clear', at);
    assert.deepEqual(currentReviewRound(updated).decision?.classifier?.weakening?.question, question);
    assert.match(currentReviewRound(updated).decision!.comment!, new RegExp(`cleared by ${clearedBy}, preserves 0.6, questions weakening-v4, weakening-v5`));
    assert.throws(() => applyClassifierReview(review, { ...source, weakening: { ...source.weakening, question: { ...question, preserves: 0.9 } } }, 'clear', at), /provenance/);
  }
  const noFact = { ...source, weakening: { decisionSource: source.weakening.decisionSource,
    approvedRevision: source.priorRevision, gate: 'unit', factAdmitted: false,
    question: { clearedBy: 'weakening-v4-optional-fact-v1' as const, preserves: 0.6,
      versions: ['weakening-v4-optional-fact-v1', 'weakening-v5-optional-fact-v1'] as const } } };
  const noFactApproval = currentReviewRound(applyClassifierReview(review, noFact, 'clear', at)).decision!;
  assert.match(noFactApproval.comment!, /no admitted re-run fact; mandatory integration gates still apply/);
  assert.doesNotMatch(noFactApproval.comment!, /green/);
  for (const fabricated of [{ validationSha: source.weakening.validationSha }, { validationRecordedAt: at }, { relation: 'same' as const }]) {
    assert.throws(() => assertClassifierReviewSource({ ...noFact, weakening: { ...noFact.weakening, ...fabricated } }), /provenance/);
  }
  assert.throws(() => applyClassifierReview(review, { ...source, score: 0.599 }, 'clear', at), /provenance/);
  assert.throws(() => applyClassifierReview(review, { ...source, weakening: undefined }, 'clear', at), /provenance/);
  assert.throws(() => applyClassifierReview(review, { ...source, label: 'addresses' }, 'clear', at), /provenance/);
  assert.throws(() => applyClassifierReview(review, { ...source, weakening: { ...source.weakening, gate: 'other' } }, 'clear', at), /provenance/);
  assert.throws(() => applyClassifierReview(review, { ...source, weakening: { ...source.weakening, approvedRevision: 'd'.repeat(40) } }, 'clear', at), /provenance/);
  assert.throws(() => applyClassifierReview(review, { ...source, label: 'does_not_address', score: 1 }, 'implementer', at), /provenance/);
  assert.throws(() => applyClassifierReview(review, source, 'implementer', at), /provenance/);
});

it('first-review classifier decisions are rejected while historical provenance remains readable (TASK-2703)', async () => {
  const { applyClassifierReview, assertClassifierReviewSource, successCriteriaFindings } = await import('../../../src/domain/classifier-review.js');
  const { repeatReview } = await import('../../fixtures/repeat-review.js');
  const review = repeatReview();
  const first = { ...review, rounds: [{ ...review.rounds[1], number: 1 }] as const };
  const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'd', provider: 'typesafe', model: 'jev',
    packetHash: 'c'.repeat(64), priorRevision: 'b'.repeat(40), candidateRevision: 'b'.repeat(40),
    successCriteria: { baseRef: 'main' }, findingIds: ['success-criterion-1'],
    policyVersion: 'jev-three-question-51-80-89-omissions-v2', label: 'addresses', score: 0.99 };
  assert.doesNotThrow(() => assertClassifierReviewSource(source));
  assert.throws(() => applyClassifierReview(first, source, 'clear', '2026-10-06T00:00:00Z', successCriteriaFindings(['Output preserved'])), /First review requires/);
  assert.equal(currentReviewRound(first).decision, null);
});

it('obligation authority checks the general ancestor and complete obligation set (TASK-2753)', async () => {
  const { applyClassifierReview, OBLIGATION_POLICY_VERSION } = await import('../../../src/domain/classifier-review.js');
  const { repeatReview } = await import('../../fixtures/repeat-review.js');
  const review = repeatReview();
  const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'd', provider: 'stub', model: 'jev',
    packetHash: 'c'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40), findingIds: ['F1'],
    policyVersion: OBLIGATION_POLICY_VERSION, label: 'addresses', score: 0.97, obligations: { generalRound: 1, failingIds: [] as string[] } };
  assert.equal(applyClassifierReview(review, source, 'clear', '2026-10-06T00:00:00Z').rounds.at(-1)!.decision?.kind, 'approved');
  for (const patch of [{ score: 0.969999 }, { obligations: undefined }, { obligations: { generalRound: 2, failingIds: [] } },
    { findingIds: ['H1'] }, { priorRevision: 'd'.repeat(40) }]) {
    assert.throws(() => applyClassifierReview(review, { ...source, ...patch }, 'clear', '2026-10-06T00:00:00Z'));
  }
  assert.throws(() => applyClassifierReview(review, { ...source, label: 'does_not_address' }, 'implementer', '2026-10-06T00:00:00Z'));
});

describe('availability-aware required approvals (PX-0046.03)', () => {
  const REV = 'rev-1';
  const claude = agentFamily('claude');
  const vibe = agentFamily('vibe');
  const when = (minute: number) => `2026-08-21T08:0${minute}:00.000Z`;
  const policy = (mode: 'two-independent' | 'one-independent' | 'same-agent') => ({
    revision: changeRevision(REV), mode, requiredApprovals: mode === 'two-independent' ? 2 as const : 1 as const,
    selected: mode === 'two-independent' ? [claude, vibe] : mode === 'one-independent' ? [claude] : [implementer],
    independentAvailable: mode === 'two-independent' ? 2 : mode === 'one-independent' ? 1 : 0, unavailable: [], fallbackReason: null,
  });

  async function governed(mode: 'two-independent' | 'one-independent' | 'same-agent') {
    const { store, lifecycle } = await awaitingReview();
    const { createReviewerPolicyStatePort } = await import('../../../src/adapters/review/review-state.js');
    const round = currentReviewRound(store.mission().review!);
    await createReviewerPolicyStatePort('task-2398', store).recordReviewerPolicy({ round: round.number, startedAt: round.startedAt } as never, {
      ...policy(mode), selected: mode === 'one-independent' ? [reviewer] : mode === 'two-independent' ? [reviewer, claude] : [implementer],
    });
    return { store, lifecycle, ports: { missionStore: store, lifecycleService: lifecycle } };
  }
  async function actAs(store: Awaited<ReturnType<typeof awaitingReview>>['store'], family: ReturnType<typeof agentFamily>) {
    const mission = store.mission();
    const round = currentReviewRound(mission.review!);
    await store.save({ ...mission, review: { ...mission.review!, rounds: [{ ...round, reviewer: family }] } }, (await store.load()).version);
  }
  const approve = (name: string, minute: number) => ({ comment: null, decidedAt: when(minute), revision: REV, source: { kind: 'local' as const },
    // An attributed reviewer verdict: the policy scheduler owns the lane move (PX-0077 round 9).
    promotion: 'verdict' as const,
    result: { publicationId: `${name}-run`, reviewerId: name, outcome: 'completed' as const, status: 0 } });
  const classifierApproval = (replacedReviewer: ReturnType<typeof agentFamily>) => ({
    source: { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'joint-decision', provider: 'typesafe', model: 'jev',
      packetHash: 'c'.repeat(64), priorRevision: 'prior-revision', candidateRevision: REV, findingIds: ['F1'],
      policyVersion: 'jev-three-question-51-80-89-omissions-v2' as const, label: 'addresses' as const, score: 0.52 },
    decidedAt: when(0), replacedReviewer,
  });
  async function withClassifierContribution(store: Awaited<ReturnType<typeof awaitingReview>>['store'], replacedReviewer: ReturnType<typeof agentFamily>) {
    const loaded = await store.load();
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found') { return; }
    const round = currentReviewRound(loaded.mission.review!);
    assert.ok(round.reviewerPolicy);
    await store.save({ ...loaded.mission, review: { ...loaded.mission.review!, rounds: [{ ...round,
      reviewerPolicy: { ...round.reviewerPolicy, classifierApproval: classifierApproval(replacedReviewer) },
    }] } }, loaded.version);
  }

  it('two available independent reviewers need two distinct approvals; one approval holds the round', async () => {
    const { store, ports } = await governed('two-independent');
    assert.deepEqual(await recordApproval('task-2398', approve('codex', 1), ports), { outcome: 'held', awaitingApprovals: 1 });
    assert.equal(reviewStatus(store.mission().review!), 'awaiting-review', 'a single approval cannot stand in for the missing second one');
    assert.equal(store.mission().status, 'review');
    assert.equal(currentRevisionApprovals(store.mission().review!, changeRevision(REV)).length, 1);

    await recordApproval('task-2398', approve('codex', 2), ports);
    assert.equal(reviewStatus(store.mission().review!), 'awaiting-review', 'a retry by the same identity is not a second independent approval');

    await actAs(store, claude);
    await recordApproval('task-2398', approve('claude', 3), ports);
    assert.equal(reviewStatus(store.mission().review!), 'approved');
    assert.equal(store.mission().status, 'review', 'an aggregate reviewer verdict moves no lane; the policy scheduler promotes it');
    assert.equal(currentRevisionApprovals(store.mission().review!, changeRevision(REV)).length, 2);
  });

  it('one genuinely available independent reviewer needs exactly one approval and never a second', async () => {
    const { store, ports } = await governed('one-independent');
    await recordApproval('task-2398', approve('codex', 1), ports);
    assert.equal(reviewStatus(store.mission().review!), 'approved');
    assert.equal(store.mission().status, 'review', 'an aggregate reviewer verdict moves no lane; the policy scheduler promotes it');
    assert.equal(currentReviewRound(store.mission().review!).reviewerPolicy?.requiredApprovals, 1);
  });

  for (const revision of [REV, 'rev-2']) it(`explicit review submission refreshes a saved policy for ${revision} against a runtime quota block (PX-0046.03)`, async () => {
    const { store, lifecycle } = await governed('two-independent');
    const round = currentReviewRound(store.mission().review!);
    const errors: string[] = [];
    await submitReviewRound('task-2398', 'approve', 'Reviewed the repaired change', {
      missionStore: store, lifecycleService: lifecycle, executionContext: executionContext(), revision,
      readReviewStateFn: () => new ReviewState('task-2398', { round: round.number, startedAt: round.startedAt, reviewer, implementer }),
      isReviewProviderEnabledFn: () => false,
      reviewerRouting: { eligibleFamilies: () => [reviewer, claude, implementer],
        isBlocked: async family => family === claude, launcherStatus: () => ({ supported: true, detail: 'installed' }),
        nominate: excluded => [reviewer, claude, implementer].find(family => !excluded.has(family)) ?? '', runtimeMatrix: () => [] },
      log: () => {}, error: message => errors.push(message), exit: code => assert.fail(`exit ${code}: ${errors.join('\n')}`),
    });
    assert.equal(store.mission().status, 'review', errors.join('\n'));
    assert.deepEqual(currentReviewRound(store.mission().review!).reviewerPolicy?.selected, [reviewer]);
    assert.equal(currentReviewRound(store.mission().review!).reviewerPolicy?.requiredApprovals, 1);
    assert.equal(currentReviewRound(store.mission().review!).reviewerPolicy?.revision, revision);
  });

  it('settling a held publication cannot invent an approval while another selected reviewer is still owed (PX-0046.03)', async () => {
    for (const providerEnabled of [true, false]) {
      const { store, ports } = await governed('two-independent');
      await recordApproval('task-2398', approve('codex', 1), ports);
      const before = store.mission();
      const round = currentReviewRound(before.review!);
      const state = new ReviewState('task-2398', { round: round.number, startedAt: round.startedAt, reviewer: round.reviewer });
      const recorder = createReviewObservationRecorder('task-2398', () => REV, providerEnabled, ports);
      await assert.rejects(recorder.recordApproval(state), /requires the observed revision and submission time/);
      assert.deepEqual(store.mission(), before);
      assert.equal(store.mission().status, 'review');
    }
  });

  it('settlement rejects stale, revoked, unsuccessful and negative saved results without writing (PX-0046.03)', async () => {
    for (const providerEnabled of [true, false]) {
      for (const invalid of [
        { revision: changeRevision('older-head') }, { revokedAt: when(2) }, { status: 1 },
        { decision: 'changes-requested' as const }, { outcome: 'missing-output' as const },
      ]) {
        const { store, ports } = await governed('one-independent');
        const mission = store.mission();
        const round = currentReviewRound(mission.review!);
        const publication = { ...result(reviewer, 'approved'), ...invalid };
        await store.save({ ...mission, review: { ...mission.review!, rounds: [{ ...round, reviewerResults: [publication] }] } }, (await store.load()).version);
        const before = store.mission();
        const state = new ReviewState('task-2398', { round: round.number, startedAt: round.startedAt, reviewer: round.reviewer });
        await assert.rejects(createReviewObservationRecorder('task-2398', () => REV, providerEnabled, ports).recordApproval(state), /requires the observed revision and submission time/);
        assert.deepEqual(store.mission(), before);
      }
    }
  });

  it('the same-agent fallback is satisfied by its own single fresh review, with no human verdict required', async () => {
    const { store, ports } = await governed('same-agent');
    await actAs(store, implementer);
    await recordApproval('task-2398', approve('custom', 1), ports);
    assert.equal(reviewStatus(store.mission().review!), 'approved');
    assert.equal(store.mission().status, 'review', 'an aggregate reviewer verdict moves no lane; the policy scheduler promotes it');
  });

  it('an operator-directed approval carries no agent attribution and is never counted against the policy', async () => {
    const { store, ports } = await governed('two-independent');
    await recordApproval('task-2398', { comment: 'operator inspected', decidedAt: when(1), source: { kind: 'local' } }, ports);
    assert.equal(reviewStatus(store.mission().review!), 'approved');
  });

  it('a negative verdict stays decisive and cannot be outvoted by approvals (replacement keeps findings)', async () => {
    const { store, ports } = await governed('two-independent');
    await recordApproval('task-2398', approve('codex', 1), ports);
    await actAs(store, claude);
    const result = await recordRequestedChanges('task-2398', { findings: [{ id: 'F1' as never, summary: 'broken', location: null }],
      comment: 'broken', decidedAt: when(2), revision: REV, result: { publicationId: 'claude-run', reviewerId: 'claude', outcome: 'completed', status: 0 } }, ports);
    assert.deepEqual(result, { outcome: 'recorded' });
    assert.equal(reviewStatus(store.mission().review!), 'awaiting-implementation');
    const { approvalRequirementMet, hasNegativeResult } = await import('../../../src/domain/reviewer-policy.js');
    assert.equal(hasNegativeResult(store.mission().review!, changeRevision(REV)), true);
    assert.equal(approvalRequirementMet(store.mission().review!, changeRevision(REV)), false);
  });

  it('a replaced reviewer keeps its publication identity without satisfying the remaining slot (PX-0078.01)', async () => {
    const approval = await governed('two-independent');
    await withClassifierContribution(approval.store, claude);
    const lateApproval = approve('claude', 1);
    assert.deepEqual(await recordApproval('task-2398', { ...lateApproval,
      result: { ...lateApproval.result, agentFamily: claude } }, approval.ports), { outcome: 'held', awaitingApprovals: 1 });
    let round = currentReviewRound(approval.store.mission().review!);
    assert.deepEqual(round.reviewerResults?.map(entry => entry.agentFamily), [claude]);
    assert.equal(reviewStatus(approval.store.mission().review!), 'awaiting-review', 'the replaced family cannot fill the remaining reviewer slot');
    await recordApproval('task-2398', approve('codex', 2), approval.ports);
    assert.equal(reviewStatus(approval.store.mission().review!), 'approved');

    const rejection = await governed('two-independent');
    await withClassifierContribution(rejection.store, claude);
    assert.deepEqual(await recordRequestedChanges('task-2398', {
      findings: [{ id: 'F-late' as never, summary: 'late reviewer found a defect', location: null }],
      comment: 'defect', decidedAt: when(1), revision: REV,
      result: { publicationId: 'claude-negative', reviewerId: 'claude', agentFamily: claude, outcome: 'completed', status: 0 },
    }, rejection.ports), { outcome: 'recorded' });
    round = currentReviewRound(rejection.store.mission().review!);
    assert.deepEqual(round.reviewerResults?.map(entry => entry.agentFamily), [claude]);
    assert.equal(round.decision?.kind, 'changes-requested', 'a replaced family remains authorized and its negative stays decisive');
  });

  const result = (family: ReturnType<typeof agentFamily>, decision: 'approved' | 'changes-requested') => ({
    publicationId: `${family}-${decision}`, reviewerId: family, agentFamily: family, revision: changeRevision(REV), decision,
    findings: decision === 'approved' ? [] : [{ id: 'F1' as never, summary: 'broken', location: null }],
    outcome: 'completed' as const, status: 0, publishedAt: when(1),
  });

  it('only the identities the policy selected can satisfy it; a rerouted-away family never counts (PX-0046.03 F4)', async () => {
    const { approvalRequirementMet, outstandingReviewers } = await import('../../../src/domain/reviewer-policy.js');
    const qwen = agentFamily('qwen');
    const base = startReview({ change, revision: changeRevision(REV) }, reviewer, implementer, when(0), eligibility);
    const round = { ...currentReviewRound(base), reviewerPolicy: { ...policy('two-independent'), selected: [qwen, vibe] },
      reviewerResults: [result(claude, 'approved'), result(qwen, 'approved')] };
    const review = { ...base, rounds: [round] as const };
    assert.equal(approvalRequirementMet(review, changeRevision(REV)), false, 'claude was replaced, so only qwen approved');
    assert.deepEqual(outstandingReviewers(review, changeRevision(REV)), [vibe]);
  });

  it('a same-agent round whose launch the launcher rerouted becomes an evidenced independent review (PX-0046.03 F4)', async () => {
    const { replaceUnavailableReviewer } = await import('../../../src/domain/reviewer-policy.js');
    const base = startReview({ change, revision: changeRevision(REV) }, implementer, implementer, when(0), ConfiguredReviewerEligibility.fromReviewStep({ eligible: [implementer], strategy: 'random' }));
    const review = { ...base, rounds: [{ ...currentReviewRound(base), reviewerPolicy: policy('same-agent') }] as const };
    const next = replaceUnavailableReviewer(review, changeRevision(REV), implementer, 'rerouted', { eligible: () => [], nominate: () => null, runnable: () => ({ supported: true, detail: '' }) }, claude);
    assert.deepEqual([next?.mode, next?.requiredApprovals, next?.selected], ['one-independent', 1, [claude]]);
  });

  it('same-agent degradation and upgrade discard an inapplicable Jev contribution (PX-0078.01)', async () => {
    const { replaceUnavailableReviewer, reconcileReviewerPublications } = await import('../../../src/domain/reviewer-policy.js');
    const probe = { eligible: () => [], nominate: () => null, runnable: () => ({ supported: false, detail: 'missing' }) };
    const one = await governed('one-independent');
    await withClassifierContribution(one.store, reviewer);
    const review = one.store.mission().review!;
    const degraded = replaceUnavailableReviewer(review, changeRevision(REV), reviewer, 'reviewer unavailable', probe);
    assert.deepEqual([degraded?.mode, degraded?.selected, degraded?.classifierApproval], ['same-agent', [implementer], undefined]);
    const degradedReview = { ...review, rounds: [{ ...currentReviewRound(review), reviewerPolicy: degraded! }] as const };
    assert.deepEqual(reconcileReviewerPublications(degradedReview, changeRevision(REV)), { kind: 'pending', awaiting: 1 });

    const base = startReview({ change, revision: changeRevision(REV) }, implementer, implementer, when(0), ConfiguredReviewerEligibility.fromReviewStep({ eligible: [implementer], strategy: 'random' }));
    const invalidPrior = { ...policy('same-agent'), classifierApproval: classifierApproval(implementer) };
    const invalidReview = { ...base, rounds: [{ ...currentReviewRound(base), reviewerPolicy: invalidPrior }] as const };
    const upgraded = replaceUnavailableReviewer(invalidReview, changeRevision(REV), implementer, 'rerouted', probe, claude);
    assert.deepEqual([upgraded?.mode, upgraded?.selected, upgraded?.classifierApproval], ['one-independent', [claude], undefined]);
  });

  it('a capacity reroute preserves two approvals until a later launch failure establishes unavailability (PX-0046.03 H65)', async () => {
    const { replaceUnavailableReviewer } = await import('../../../src/domain/reviewer-policy.js');
    const probe = { eligible: () => [], nominate: () => null, runnable: () => ({ supported: true, detail: '' }) };
    const base = startReview({ change, revision: changeRevision(REV) }, reviewer, implementer, when(0), eligibility);
    const governed = { ...base, rounds: [{ ...currentReviewRound(base), reviewerPolicy: policy('two-independent') }] as const };
    const busy = replaceUnavailableReviewer(governed, changeRevision(REV), claude, 'launcher rerouted claude to vibe', probe, vibe);
    assert.deepEqual([busy?.mode, busy?.requiredApprovals, busy?.selected], ['two-independent', 2, [claude, vibe]]);
    const retried = { ...governed, rounds: [{ ...currentReviewRound(governed), reviewerPolicy: busy! }] as const };
    const unavailable = replaceUnavailableReviewer(retried, changeRevision(REV), claude, 'claude cannot start', probe);
    assert.deepEqual([unavailable?.mode, unavailable?.requiredApprovals, unavailable?.selected], ['one-independent', 1, [vibe]]);
    assert.match(unavailable?.fallbackReason ?? '', /claude: claude cannot start/);
  });

  it('blocker invalidation opens a round that owes its own reviews and requirement (PX-0046.03 F5)', async () => {
    const { invalidateBlocker } = await import('../../../src/domain/review.js');
    const { approvalRequirementMet, hasNegativeResult } = await import('../../../src/domain/reviewer-policy.js');
    const base = startReview({ change, revision: changeRevision(REV) }, reviewer, implementer, when(0), eligibility);
    const blocked = { ...currentReviewRound(base), phase: 'fixing' as const, disposition: 'BLOCKED' as const, reviewerPolicy: policy('two-independent'),
      reviewerResults: [result(reviewer, 'changes-requested')] };
    const reopened = invalidateBlocker({ ...base, rounds: [blocked] }, when(5));
    const round = currentReviewRound(reopened);
    assert.deepEqual([round.number, round.reviewerPolicy, round.reviewerResults], [2, undefined, []]);
    assert.equal(hasNegativeResult(reopened, changeRevision(REV)), false, 'the earlier negative stays on its own round');
    assert.equal(approvalRequirementMet({ ...reopened, rounds: [reopened.rounds[0], { ...round, reviewerPolicy: policy('two-independent'),
      reviewerResults: [result(claude, 'approved'), result(vibe, 'approved')] }] }, changeRevision(REV)), true);
  });
});
