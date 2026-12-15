// Related scenarios share imports; each contract keeps its own hooks and mutable fixtures.
import { recordApproval, recordImplementerResolution, recordRequestedChanges } from '../../../src/adapters/review/review-round.js';
import { readReviewState, ReviewState } from '../../../src/adapters/review/review-state.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { createReviewLoopPorts } from '../../../src/adapters/review/review-loop.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { describe, afterEach, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { clearOperatorStateCache } from '../../../src/adapters/sqlite/adapter-factory.js';
import { missionId, missionLabels, type Mission } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { agentFamily } from '../../../src/domain/agents.js';
import {
  applyImplementerCommand,
  applyReviewerCommand,
  beginNextReviewRound,
  changeRevision,
  ConfiguredReviewerEligibility,
  currentReviewRound,
  requestReviewIntervention,
  reviewFindingId,
  reviewStatus,
  resumeReview,
  startReview,
  type Review,
} from '../../../src/domain/review.js';
import { ReviewCommandUseCase } from '../../../src/application/review-command-use-case.js';
import { withReviewMutationContext } from '../../helpers/mission-mutation-context.js';
import {
  continueReviewClearsIntervention,
  createReviewWorkflowAdapter,
} from '../../../src/adapters/review/review-commands.js';
import { bindReviewOperatorResume } from '../../../src/composition/review-operator-resume.js';
import { fakeReviewLoopPorts } from '../../helpers/review-loop-ports.js';
import { unknownReviewFlags } from '../../../src/adapters/review/review-cli-flags.js';
import { applyReviewStateToReview, reviewStateDataFrom } from '../../../src/adapters/review/review-state-mapping.js';
import { readAllEvents } from '../../../src/adapters/review/review-events.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';
import { humanReviewDue, verificationHardStop, verificationHardStopFacts } from '../../../src/application/verification-policy/hard-stop.js';
import { REVIEW_START_DECISION_EVENT } from '../../../src/application/verification-policy/review-start-decision.js';
import { reviewStatistics } from '../../../src/application/services/review-statistics.js';
import { createVerdictCommand } from '../../../src/interfaces/cli/review-verbs.js';
import { reviewVerbPorts } from '../../../src/composition/cli-review-verbs.js';
import { continueVerdictThroughActionOwner } from '../../../src/composition/cli-authoring-commands.js';
import type { CliCommandContext } from '../../../src/composition/cli-service-scope.js';
import type { Command } from '../../../src/interfaces/cli/runtime.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { initCommittedRepository } from '../../fixtures/git-repository.js';
import { reviewActionStarted } from '../../../src/application/review-action-history.js';
import { submitFixtureReview } from '../../helpers/review-preparation-ports.js';

// Regression provenance: TASK-2473, TASK-2810. Direct entry clears the
// intervention without supplying a verdict; automatic entry retains it.
const SLUG = 'task-2473-resume';
const REVIEWER = agentFamily('configured-reviewer');
const IMPLEMENTER = agentFamily('configured-implementer');

const tempDirs: string[] = [];
const databases: SqliteDatabaseAdapter[] = [];

afterEach(async () => {
  for (const db of databases.splice(0)) { await db.close(); }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createTempRoot(): string {
  const dir = registeredMkdtemp(`parallix-task-2473-resume-`);
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, 'missions', SLUG), { recursive: true });
  fs.writeFileSync(path.join(dir, 'missions', SLUG, 'MISSION.md'), `# Mission: ${SLUG}\n`);
  fs.mkdirSync(path.join(dir, 'parallix-home'), { recursive: true });
  return dir;
}

function databasePathOf(root: string): string {
  return path.join(root, 'parallix-home', 'parallix.db');
}

async function withHome<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.PARALLIX_HOME;
  process.env.PARALLIX_HOME = path.join(root, 'parallix-home');
  await clearOperatorStateCache();
  try {
    return await fn();
  } finally {
    if (previous === undefined) { delete process.env.PARALLIX_HOME; }
    else { process.env.PARALLIX_HOME = previous; }
    await clearOperatorStateCache();
  }
}

const reviewerEligibility = ConfiguredReviewerEligibility.fromReviewStep({
  eligible: [REVIEWER],
  strategy: 'random',
});

/**
 * Build the task-2465 round-4 shape: a `changes-requested` round whose
 * implementer stopped on budget exhaustion, escalating to `human-intervention`
 * with `workflow`-requested metadata exactly the way `escalateToHumanReview`
 * persists it.
 */
function stoppedReview(): Review {
  const review = startReview(
    {
      change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' },
      revision: changeRevision('rev-1'),
    },
    REVIEWER,
    IMPLEMENTER,
    '2026-09-01T09:00:00.000Z',
    reviewerEligibility,
  );
  const withChanges = applyReviewerCommand(review, {
    type: 'request-changes',
    decidedAt: '2026-09-01T10:00:00.000Z',
    comment: 'Fix the security findings',
    findings: [{ id: reviewFindingId('F1'), summary: 'Security findings', location: null }],
  });
  return requestReviewIntervention(withChanges, {
    requestedAt: '2026-09-01T11:00:00.000Z',
    requestedBy: 'workflow',
    reason: 'IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED',
  });
}

/**
 * A stopped review in round 2: round 1 resolved, round 2 decided
 * `changes-requested`, then escalated. Exercises the audit-event round
 * derivation (task-2473 round 2 F1).
 */
function stoppedReviewRound2(): Review {
  const review = startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('rev-1') },
    REVIEWER, IMPLEMENTER, '2026-09-01T09:00:00.000Z', reviewerEligibility,
  );
  const r1 = applyReviewerCommand(review, {
    type: 'request-changes', decidedAt: '2026-09-01T10:00:00.000Z', comment: 'Fix findings', findings: [{ id: reviewFindingId('F1'), summary: 'Security', location: null }],
  });
  const r1responded = applyImplementerCommand(r1, {
    type: 'submit-resolution', respondedAt: '2026-09-01T11:00:00.000Z', resolutions: [{ findingId: reviewFindingId('F1'), kind: 'fixed', evidence: 'patched' }], resultingRevision: changeRevision('rev-2'),
  });
  const r2 = beginNextReviewRound(r1responded, REVIEWER, IMPLEMENTER, '2026-09-02T09:00:00.000Z', reviewerEligibility);
  const r2decided = applyReviewerCommand(r2, {
    type: 'request-changes', decidedAt: '2026-09-02T10:00:00.000Z', comment: 'Fix the security findings', findings: [{ id: reviewFindingId('F2'), summary: 'Security findings', location: null }],
  });
  return requestReviewIntervention(r2decided, {
    requestedAt: '2026-09-02T11:00:00.000Z', requestedBy: 'workflow', reason: 'IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED',
  });
}

function plainReadyForNextRound(): Review {
  const review = startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('rev-1') },
    REVIEWER, IMPLEMENTER, '2026-09-02T09:00:00.000Z', reviewerEligibility,
  );
  const withChanges = applyReviewerCommand(review, {
    type: 'request-changes', decidedAt: '2026-09-02T10:00:00.000Z', comment: null, findings: [{ id: reviewFindingId('F1'), summary: 'Security findings', location: null }],
  });
  return applyImplementerCommand(withChanges, {
    type: 'submit-resolution',
    respondedAt: '2026-09-02T11:00:00.000Z',
    resolutions: [{ findingId: reviewFindingId('F1'), kind: 'fixed', evidence: 'patched' }],
    resultingRevision: changeRevision('rev-3'),
  });
}

function missionWith(review: Review): Mission {
  return {
    id: missionId(SLUG),
    repositoryId: repositoryId('parallix'),
    title: `Mission ${SLUG}`,
    labels: missionLabels([]),
    status: 'review',
    rawStatus: 'review',
    checkpoints: [],
    netEngineeringLines: null,
    closedAt: null,
    assignee: null,
    externalTaskRef: null,
    intakeTrace: null,
    review,
  } as Mission;
}

async function openMigrated(root: string): Promise<SqliteDatabaseAdapter> {
  const db = new SqliteDatabaseAdapter();
  databases.push(db);
  copyRepairSchema(databasePathOf(root));
  await db.open({ path: databasePathOf(root) });
  return db;
}

interface Harness { root: string; store: SqliteMissionStore; database: SqliteDatabaseAdapter; }

async function seedRoot(review: Review): Promise<Harness> {
  const root = createTempRoot();
  const db = await openMigrated(root);
  const store = new SqliteMissionStore(db);
  await store.save(missionWith(review), null);
  return { root, store, database: db };
}

/** Invoke the inferred review entry with real SQLite and a held loop fence. */
async function invokeResume(store: SqliteMissionStore, root: string, actor: string | null, direct = true): Promise<{ cleared: boolean; outcome: string | null }> {
  const adapter = createReviewWorkflowAdapter(withReviewMutationContext({
    rootDir: root,
    missionStore: store,
    operatorResume: bindReviewOperatorResume(store, direct, {}, async () => ({ workflow: null,
      liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } })),
    readReviewStateFn: async () => {
      const loaded = await store.load(missionId(SLUG));
      if (loaded.kind !== 'found' || !loaded.mission.review) { return null; }
      const { ReviewState } = await import('../../../src/adapters/review/review-state.js');
      return new ReviewState(SLUG, reviewStateDataFrom(loaded.mission.review));
    },
    reviewLoopMechanisms: () => fakeReviewLoopPorts({ lock: { tryAcquire: () => false, release: () => {} } }).ports,
    run: () => ({ status: 1, signal: null, stdout: '', stderr: '' }),
    resolveWorktreeFn: () => root,
    log: () => undefined,
    error: () => undefined,
    exit: (code: number) => { throw new Error(`exit:${code}`); },
    inferSlugFn: () => SLUG,
  }));
  const useCase = new ReviewCommandUseCase(adapter);
  const args = actor === null ? [SLUG] : [SLUG, `--actor=${actor}`];
  try {
    await useCase.execute(args, {});
  } catch {
    // Injected failure remains visible in persisted state below.
  }
  const loaded = await store.load(missionId(SLUG));
  const review = loaded.kind === 'found' && loaded.mission.review ? loaded.mission.review : null;
  return { cleared: review?.intervention === null, outcome: review ? reviewStatus(review) : null };
}

describe("stopped review recovery through inferred px review", () => {
  it('clears a human-intervention stop and derives the surviving-round status', async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      const { cleared, outcome } = await invokeResume(store, root, 'human');
      assert.equal(cleared, true, 'review.intervention is null after recovery');
      assert.notEqual(outcome, 'human-intervention', 'recovery derives the surviving-round status');
    });
  });

  it('rejects a review that is not in human-intervention', async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(plainReadyForNextRound());
      const { outcome } = await invokeResume(store, root, 'human');
      assert.equal(outcome, 'ready-for-next-round', 'a non-intervened review is left untouched');
    });
  });

  it('automatic invocation cannot clear the intervention without operator authority', async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      const { cleared } = await invokeResume(store, root, null, false);
      assert.equal(cleared, false, 'an operator identity is required to clear an intervention');
    });
  });

  it('does not resurrect the intervention on reload', async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      await invokeResume(store, root, 'human');
      const reloaded = await store.load(missionId(SLUG));
      const review = reloaded.kind === 'found' ? reloaded.mission.review! : stoppedReview();
      assert.equal(review.intervention, null, 'persisted intervention is null');
      const metadata = reviewStateDataFrom(review).metadata || {};
      assert.equal(metadata.humanEscalationReason, undefined);
      assert.equal(metadata.humanEscalatedAt, undefined);
      const reapplied = applyReviewStateToReview(review, reviewStateDataFrom(review));
      assert.equal(reapplied.intervention, null, 'applyReviewStateToReview yields no intervention');
    });
  });

  it("lets the derived-status review preparation proceed without a MissionRuleViolation", async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      await invokeResume(store, root, 'human');
      const reloaded = await store.load(missionId(SLUG));
      const review = reloaded.kind === 'found' ? reloaded.mission.review! : stoppedReview();
      // The task-2465 shape derives `awaiting-implementation`: the implementer
      // resolution is the handoff that status permits.
      const status = reviewStatus(review);
      assert.equal(status, 'awaiting-implementation', `expected awaiting-implementation, got ${status}`);
      assert.doesNotThrow(() =>
        applyImplementerCommand(review, {
          type: 'submit-resolution',
          respondedAt: '2026-09-03T09:00:00.000Z',
          resolutions: [{ findingId: reviewFindingId('F1'), kind: 'fixed', evidence: 'patched' }],
          resultingRevision: changeRevision('rev-2'),
        }),
      );
    });
  });

  it('leaves an approved review that carries a stale intervention untouched', async () => {
    await withHome(createTempRoot(), async () => {
      const review = applyReviewerCommand(
        startReview(
          { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('rev-1') },
          REVIEWER, IMPLEMENTER, '2026-09-05T09:00:00.000Z', reviewerEligibility,
        ),
        { type: 'approve', decidedAt: '2026-09-05T10:00:00.000Z', comment: null, source: { kind: 'local' } },
      );
      // A stale intervention from a superseded round: reviewStatus reports
      // 'approved' ahead of it, so this review is never a recovery candidate.
      const stale = { ...review, intervention: { requestedAt: '2026-09-05T08:00:00.000Z', requestedBy: 'reviewer' as const, reason: 'stale' } };
      assert.equal(reviewStatus(stale), 'approved');
      const { root, store } = await seedRoot(stale);
      const { outcome } = await invokeResume(store, root, 'human');
      assert.equal(outcome, 'approved', 'an approved review is not a recovery candidate');
    });
  });

  it('attributes the clearing actor to a review event', async () => {
    // F1/F2: the --actor override must be attributable. Drive a real recovery
    // with a named operator and assert that identity lands on a review event,
    // so an operator inspecting review-events/ can see who cleared the stop.
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      const { cleared } = await invokeResume(store, root, 'operator-alice');
      assert.equal(cleared, true, 'review.intervention is null after recovery');
      const events = await readAllEvents(SLUG, { rootDir: root, missionStore: store });
      const resumeNote = (events as Array<Record<string, unknown>>).find(
        (e) => e.event_type === 'human_note' && String(e.actor) === 'operator-alice',
      );
      assert.ok(resumeNote, 'the clearing operator is attributed to a review event');
      assert.match(String(resumeNote!.content), /operator-alice/, 'the event names who cleared the stop');
    });
  });

  it('records the audit event at the recovered round', async () => {
    // task-2473 round 2 F1: the audit event round must follow the recovered
    // review's current round, not be hard-coded to 1. A round-2 stop must
    // export a round-2 human_note.
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReviewRound2());
      const { cleared } = await invokeResume(store, root, 'operator-alice');
      assert.equal(cleared, true, 'review.intervention is null after recovery');
      const events = await readAllEvents(SLUG, { rootDir: root, missionStore: store });
      const resumeNote = (events as Array<Record<string, unknown>>).find(
        (e) => e.event_type === 'human_note' && String(e.actor) === 'operator-alice',
      );
      assert.ok(resumeNote, 'the clearing operator is attributed to a review event');
      assert.equal((resumeNote as Record<string, unknown>).round, 2, 'the audit event records the recovered round 2');
    });
  });

  it('rejects removed modes while keeping operator attribution', () => {
    assert.deepEqual(unknownReviewFlags([SLUG, '--actor', 'human']), []);
    assert.deepEqual(unknownReviewFlags(['--start', '--continue', '--resume']), ['--start', '--continue', '--resume']);
  });

  it('continue clears a human-intervention stop attributed to the git user', async () => {
    // `px review` relaunches the loop after clearing the stop. It
    // takes no --actor: attribution is to the operator (the current git user),
    // with zero ceremony. A stubbed `run` stands in for `git config user.name`.
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      const gitUser = { signal: null, status: 0, stdout: 'alice-dev\n', stderr: '', error: null };
      const cleared = await continueReviewClearsIntervention(SLUG, [], {
        executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: root, baseWorktree: root }),
        missionStore: store,
        log: () => undefined,
        error: () => undefined,
        runFn: (() => gitUser),
      });
      assert.equal(cleared, true, 'review entry clears the intervention');
      const loaded = await store.load(missionId(SLUG));
      const review = loaded.kind === 'found' ? loaded.mission.review! : null;
      assert.equal(review?.intervention, null, 'intervention cleared on the persisted aggregate');
      const events = await readAllEvents(SLUG, { rootDir: root, missionStore: store });
      const note = (events as Array<Record<string, unknown>>).find((e) => e.event_type === 'human_note' && String(e.actor) === 'alice-dev');
      assert.ok(note, 'the clearing is attributed to the current git user');
    });
  });

  it('continue falls back to a generic operator when no git user is set', async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      const gitUser = { signal: null, status: 1, stdout: '', stderr: 'fatal: not a git repository', error: null };
      const cleared = await continueReviewClearsIntervention(SLUG, [], {
        executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: root, baseWorktree: root }),
        missionStore: store,
        log: () => undefined,
        error: () => undefined,
        runFn: (() => gitUser),
      });
      assert.equal(cleared, true, 'still clears without a git user');
      const events = await readAllEvents(SLUG, { rootDir: root, missionStore: store });
      const note = (events as Array<Record<string, unknown>>).find((e) => e.event_type === 'human_note' && String(e.actor) === 'operator');
      assert.ok(note, 'a generic operator attribution is recorded when no git user is resolvable');
    });
  });

  it('continue leaves a non-intervened review untouched', async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(plainReadyForNextRound());
      const gitUser = { signal: null, status: 0, stdout: 'alice-dev\n', stderr: '', error: null };
      const cleared = await continueReviewClearsIntervention(SLUG, [], {
        executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: root, baseWorktree: root }),
        missionStore: store,
        log: () => undefined,
        error: () => undefined,
        runFn: (() => gitUser),
      });
      assert.equal(cleared, false, 'no intervention to clear');
      const loaded = await store.load(missionId(SLUG));
      const review = loaded.kind === 'found' ? loaded.mission.review! : null;
      assert.equal(review?.intervention, null, 'aggregate unchanged');
      const events = await readAllEvents(SLUG, { rootDir: root, missionStore: store });
      assert.equal((events as Array<Record<string, unknown>>).filter((e) => e.event_type === 'human_note').length, 0, 'no audit event for a no-op');
    });
  });

  it('automatic invocation retains the persisted stop (TASK-2810)', async () => {
    await withHome(createTempRoot(), async () => {
      const { root, store } = await seedRoot(stoppedReview());
      const { cleared, outcome } = await invokeResume(store, root, null, false);
      assert.equal(cleared, false, 'no supported invocation clears the intervention without an actor');
      assert.equal(outcome, 'human-intervention');
    });
  });
});
it('operator resume reaches the concurrent fresh-round join through the public review command (PX-0077)', async () => {
  const { root, store } = await seedRoot(stoppedReview());
  const seeded = await store.load(missionId(SLUG));
  assert.equal(seeded.kind, 'found');
  if (seeded.kind !== 'found') { throw new Error('Missing stopped review fixture'); }
  await store.save({ ...seeded.mission, status: 'active', rawStatus: 'active', assignee: IMPLEMENTER, closedAt: null,
    checkpoints: [{ missionId: missionId(SLUG), name: 'CP-1', nextActionText: 'Review',
      goalCheck: [{ criterion: 'patched', evidence: 'fixture fix' }] }],
  }, seeded.version);
  const lifecycle = new MissionLifecycleService(store);
  const order: string[] = [], records: ReturnType<typeof reviewActionStarted>[] = [];
  let head = 'stopped-head', agentStarted = () => {};
  const agentStart = new Promise<void>(resolve => { agentStarted = resolve; });
  let loop: ReturnType<typeof fakeReviewLoopPorts> | null = null;
  await withHome(root, async () => {
    const workflow = createReviewWorkflowAdapter(withReviewMutationContext({
      rootDir: root, missionStore: store, operatorInvocation: true,
      operatorResume: bindReviewOperatorResume(store, true, {}, async () => ({ workflow: null,
        liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } })),
      readReviewStateFn: readState,
      reviewLoopMechanisms: async () => {
        const loaded = await store.load(missionId(SLUG));
        if (loaded.kind !== 'found' || !loaded.mission.review) { throw new Error('Missing resumed review'); }
        loop = fakeReviewLoopPorts({
          slug: SLUG, state: new ReviewState(SLUG, reviewStateDataFrom(loaded.mission.review)), missionStore: store, lifecycle,
          stateport: { read: readState },
          reviewPreparation: { reviewPreparation: implementer => submitFixtureReview({ slug: SLUG, store, lifecycle,
            worktree: root, revision: head, reviewer: REVIEWER, implementer, occurredAt: '2026-11-24T10:01:00Z' }) },
          preReview: { head: () => head },
          actionHistory: {
            count: async () => 40 + records.length,
            record: async input => {
              const replay = records.find(record => record.action === input.action
                && record.correlation === input.correlation && record.changeIdentity === input.changeIdentity);
              if (replay) { return replay; }
              const record = reviewActionStarted(
                { repositoryId: 'isolated-e2e', missionId: missionId(SLUG), ...input }, 40 + records.length + 1);
              records.push(record); return record;
            },
          },
          policyActions: {
            select: async () => ({ action: 'agent', failure: null }),
            selectRound: async () => ({ plan: { rule: 'all-then-last', repairMode: 'joint', stages: [{
              request: ['human', 'tests', 'agent'], waitFor: ['tests', 'agent'], repair: ['tests', 'agent'],
              withdrawOnFailure: ['human'] }] }, failure: null }),
            runTests: async () => ({ kind: 'completed', verdict: 'passed' }),
            runConcurrentTests: async () => {
              order.push('tests-start'); await agentStart; order.push('tests-verdict');
              return { kind: 'completed', verdict: 'passed' };
            },
            withdrawHuman: async () => { assert.fail('the passing join retains its one human request'); },
            rebaseInProgress: () => false,
          },
          reviewStarts: { observe: async facts => { order.push(`${facts.actualAction}-start`); } },
          agents: { launch: async launch => {
            if (launch.role === 'implementer') {
              order.push('recovery-start'); head = 'prepared-head';
              return { agent: launch.agent, result: { status: 0 } };
            }
            order.push('agent-launch'); await launch.onStarted?.({ agent: launch.agent, runId: 'isolated-reviewer-run' });
            agentStarted();
            return { agent: launch.agent, result: { status: 0 } };
          } },
          artifacts: {
            consumeImplementer: async () => {
              const result = await recordImplementerResolution(SLUG, {
                itemDispositions: [], evidence: 'patched in isolated public-interface run',
                resultingRevision: 'prepared-head', respondedAt: '2026-11-24T10:00:00Z',
              }, { missionStore: store, lifecycleService: lifecycle });
              assert.equal(result.outcome, 'recorded');
              return { consumed: true, ok: true as const, disposition: 'CHANGES_MADE', changedRevision: true };
            },
            consumeReviewer: async () => { order.push('agent-verdict'); return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; },
          },
        });
        return loop.ports;
      },
      resolveWorktreeFn: () => root, log: () => undefined, error: () => undefined, inferSlugFn: () => SLUG,
      exit: (code: number) => { throw new Error(`exit:${code}`); },
    }));
    await new ReviewCommandUseCase(workflow).execute([SLUG, '--actor', 'operator']);
  });
  assert.ok(loop); const completedLoop = loop as ReturnType<typeof fakeReviewLoopPorts>;
  assert.deepEqual(order.slice(0, 5), ['recovery-start', 'human-start', 'tests-start', 'agent-launch', 'agent-start']);
  assert.ok(order.indexOf('tests-verdict') > order.indexOf('agent-start'));
  assert.ok(order.indexOf('agent-verdict') > order.indexOf('agent-start'));
  assert.deepEqual(records.map(record => [record.actionSequence, record.action, record.configuredLimit]), [
    [41, 'repair', 46], [42, 'human', 47], [43, 'tests', 47], [44, 'agent', 47],
  ]);
  assert.deepEqual(completedLoop.stops, []);
  const recovered = await store.load(missionId(SLUG));
  assert.equal(recovered.kind, 'found');
  if (recovered.kind !== 'found' || !recovered.mission.review) { throw new Error('Missing recovered review'); }
  const [decided, following] = recovered.mission.review.rounds;
  assert.equal(following?.subject.revision, 'prepared-head');
  assert.equal(recovered.mission.review.intervention, null);
  assert.equal(decided.decision?.kind, 'changes-requested');
  assert.deepEqual(decided.decision?.kind === 'changes-requested' ? decided.decision.findings.map(finding => finding.id) : [],
    [reviewFindingId('F1')]);
  assert.equal(decided.response?.resultingRevision, changeRevision('prepared-head'));

  async function readState() {
    const loaded = await store.load(missionId(SLUG));
    return loaded.kind === 'found' && loaded.mission.review ? new ReviewState(SLUG, reviewStateDataFrom(loaded.mission.review)) : null;
  }
});

it('human-first request changes records once and returns to repair (TASK-2859.15)', async () => {
  const review = startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('human-first-head') },
    REVIEWER, IMPLEMENTER, '2026-11-19T08:00:00Z', reviewerEligibility,
  );
  const { store } = await seedRoot(review);
  const lifecycle = new MissionLifecycleService(store);
  const input = {
    findings: [{ id: reviewFindingId('H1'), summary: 'Human-first correction', location: null }],
    source: { kind: 'operator' as const, author: 'operator-alice' },
    comment: 'Correct this before agent review', revision: 'human-first-head', decidedAt: '2026-11-19T08:01:00Z',
  };

  assert.equal((await recordRequestedChanges(SLUG, input, { missionStore: store, lifecycleService: lifecycle })).outcome, 'recorded');
  const recorded = await store.load(missionId(SLUG));
  assert.equal(recorded.kind, 'found');
  if (recorded.kind !== 'found') { throw new Error('Missing human-first fixture'); }
  assert.equal(recorded.mission.status, 'active');
  assert.deepEqual(currentReviewRound(recorded.mission.review!).decision?.source,
    { kind: 'operator', author: 'operator-alice' });
  assert.deepEqual([verificationHardStop({ mission: recorded.mission }), currentReviewRound(recorded.mission.review!).phase], [null, 'fixing']);

  const beforeReplay = reviewStatistics(recorded.mission.review!);
  assert.equal((await recordRequestedChanges(SLUG, input, { missionStore: store, lifecycleService: lifecycle })).outcome, 'unchanged');
  const replayed = await store.load(missionId(SLUG));
  assert.equal(replayed.kind, 'found');
  if (replayed.kind !== 'found') { throw new Error('Missing replayed human-first fixture'); }
  assert.equal(replayed.mission.review!.rounds.length, 1);
  assert.deepEqual(reviewStatistics(replayed.mission.review!), beforeReplay, 'replay cannot change existing statistics');
});

it('mid-sequence human request revokes approval, survives restart and remains idempotent (TASK-2859.15)', async () => {
  const approved = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('approved-head') },
    REVIEWER, IMPLEMENTER, '2026-11-19T09:00:00Z', reviewerEligibility,
  ), { type: 'approve', decidedAt: '2026-11-19T09:01:00Z', revision: changeRevision('approved-head'),
    comment: 'Agent approved', source: { kind: 'local' } });
  const { root, store, database } = await seedRoot(approved);
  initCommittedRepository(root);
  const seeded = await store.load(missionId(SLUG));
  assert.equal(seeded.kind, 'found');
  if (seeded.kind !== 'found') { throw new Error('Missing approved fixture'); }
  await store.save({ ...seeded.mission, status: 'integration', closedAt: null }, seeded.version);
  const input = {
    findings: [{ id: reviewFindingId('H2'), summary: 'Human mid-sequence correction', location: null }],
    source: { kind: 'operator' as const, author: 'operator-alice' },
    comment: 'The human found a regression', revision: 'approved-head', decidedAt: '2026-11-19T09:02:00Z',
  };
  const beforeCorrection = await store.load(missionId(SLUG));
  assert.equal(beforeCorrection.kind, 'found');
  if (beforeCorrection.kind !== 'found') { throw new Error('Missing approved correction fixture'); }
  const lifecycle = new MissionLifecycleService(store);
  const dispatched: Array<{ command: 'active' | 'review'; args: string[] }> = [];
  let approvedTaskMirror = false;
  const registry: Record<string, Command> = {
    active: async args => { dispatched.push({ command: 'active', args }); },
    review: async args => {
      dispatched.push({ command: 'review', args });
      approvedTaskMirror = true;
    },
  };
  const continuationContext = {
    rootDir: root,
    packageDir: root,
    configuration: resolveConfiguration({ PARALLIX_HOME: path.join(root, 'parallix-home') }),
    scope: {} as CliCommandContext['scope'],
    active: registry.active!,
    commands: () => registry,
  } satisfies CliCommandContext;
  const composed = reviewVerbPorts({
    rootDir: root,
    configuration: continuationContext.configuration,
    mission: { store, lifecycle },
    operatorInvocation: true,
    continueVerificationAction: slug => continueVerdictThroughActionOwner(continuationContext, slug),
  });
  await createVerdictCommand({
    ...composed,
    resolveSlug: () => missionId(SLUG),
    resolveExecutionContext: () => ({ ok: true, context: missionExecutionContext({ missionId: SLUG, missionWorktree: root }) }),
  })([
    'request-changes', '--actor', input.source.author, '--comment', input.comment,
    '--finding', input.findings[0].id, '--summary', input.findings[0].summary,
  ]);
  assert.deepEqual(dispatched, [{ command: 'review', args: [SLUG] }],
    'the verdict resumes the shared policy scheduler, which alone chooses the repair');
  assert.equal(approvedTaskMirror, true, 'the scheduler entry is the review owner');
  const reviewStarts = await database.query<{ event_data: string }>(
    'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [REVIEW_START_DECISION_EVENT]);
  assert.equal(reviewStarts.some(row => (JSON.parse(row.event_data) as { actualAction?: string }).actualAction === 'human'), false,
    'findings repair does not write a stale human review-start observation');
  assert.equal((await recordRequestedChanges(SLUG, input, { missionStore: store, lifecycleService: lifecycle })).outcome, 'unchanged');
  const recorded = await store.load(missionId(SLUG));
  assert.equal(recorded.kind, 'found');
  if (recorded.kind !== 'found') { throw new Error('Missing corrected fixture'); }
  assert.equal(recorded.mission.status, 'active');
  assert.equal(recorded.mission.review!.rounds.length, 2);
  assert.equal(recorded.mission.review!.rounds[0].decision?.kind === 'approved'
    && recorded.mission.review!.rounds[0].decision.revocation?.revokedBy, 'operator-alice');
  assert.deepEqual(currentReviewRound(recorded.mission.review!).decision?.source,
    { kind: 'operator', author: 'operator-alice' });
  assert.deepEqual([verificationHardStop({ mission: recorded.mission }), currentReviewRound(recorded.mission.review!).phase], [null, 'fixing']);
  const beforeRestart = reviewStatistics(recorded.mission.review!);

  for (const database of databases.splice(0)) { await database.close(); }
  const restartedDb = new SqliteDatabaseAdapter();
  databases.push(restartedDb);
  await restartedDb.open({ path: databasePathOf(root) });
  const restartedStore = new SqliteMissionStore(restartedDb);
  const replay = await recordRequestedChanges(SLUG, input, {
    missionStore: restartedStore, lifecycleService: new MissionLifecycleService(restartedStore),
  });
  assert.equal(replay.outcome, 'unchanged');
  const reloaded = await restartedStore.load(missionId(SLUG));
  assert.equal(reloaded.kind, 'found');
  if (reloaded.kind !== 'found') { throw new Error('Missing restarted correction'); }
  assert.equal(reloaded.mission.review!.rounds.length, 2);
  assert.deepEqual(reviewStatistics(reloaded.mission.review!), beforeRestart, 'restart replay cannot change existing statistics');
});

it('reviewer verdict at a projected human turn retains evidence without withdrawing approval (TASK-2859.15)', async () => {
  const approved = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('approved-head') },
    REVIEWER, IMPLEMENTER, '2026-11-19T09:10:00Z', reviewerEligibility,
  ), { type: 'approve', decidedAt: '2026-11-19T09:11:00Z', revision: changeRevision('approved-head'),
    comment: 'Agent approved', source: { kind: 'local' } });
  const { root, store } = await seedRoot(approved);
  initCommittedRepository(root);
  const before = await store.load(missionId(SLUG));
  assert.equal(before.kind, 'found');
  if (before.kind !== 'found') { throw new Error('Missing approved reviewer fixture'); }
  const beforeStatistics = reviewStatistics(before.mission.review!);
  const continued: unknown[] = [];
  const composed = reviewVerbPorts({
    rootDir: root,
    configuration: resolveConfiguration({
      PARALLIX_HOME: path.join(root, 'parallix-home'),
      PARALLIX_WORKFLOW_OPERATION: 'review-owner',
      PARALLIX_WORKFLOW_GENERATION: '1',
    }),
    mission: { store, lifecycle: new MissionLifecycleService(store) },
    operatorInvocation: true,
    continueVerificationAction: async slug => { continued.push(slug); },
  });
  await assert.rejects(() => createVerdictCommand({
    ...composed,
    resolveSlug: () => missionId(SLUG),
    resolveExecutionContext: () => ({ ok: true, context: missionExecutionContext({ missionId: SLUG, missionWorktree: root }) }),
  })([
    'request-changes', '--actor', 'codex', '--comment', 'Late agent objection',
    '--finding', 'F-agent', '--summary', 'Agent cannot withdraw the approval',
  ]), /standing approval remains authoritative.*late reviewer evidence was retained/);
  assert.deepEqual(continued, []);

  const after = await store.load(missionId(SLUG));
  assert.equal(after.kind, 'found');
  if (after.kind !== 'found') { throw new Error('Missing retained reviewer fixture'); }
  assert.equal(after.mission.status, 'review');
  assert.equal(reviewStatus(after.mission.review!), 'approved');
  assert.equal(after.mission.review!.rounds.length, 1);
  assert.equal(after.mission.review!.rounds[0].decision?.kind === 'approved'
    && after.mission.review!.rounds[0].decision.revocation, undefined);
  const afterStatistics = reviewStatistics(after.mission.review!);
  assert.deepEqual(afterStatistics.returns.map(item => ({
    actor: item.origin.actor, stage: item.origin.stage, sender: item.origin.sender,
  })), [{ actor: 'agent', stage: 'agent-review', sender: 'codex' }]);
  assert.deepEqual(afterStatistics.sendBacks.human, beforeStatistics.sendBacks.human,
    'late reviewer evidence cannot become a human send-back statistic');
});

it('mid-sequence human approval replays the recorded approval into integration once (TASK-2859.15)', async () => {
  const approved = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('approval-head') },
    REVIEWER, IMPLEMENTER, '2026-11-19T10:00:00Z', reviewerEligibility,
  ), { type: 'approve', decidedAt: '2026-11-19T10:01:00Z', revision: changeRevision('approval-head'),
    comment: 'Agent approved', source: { kind: 'local' } });
  const { store } = await seedRoot(approved);
  const lifecycle = new MissionLifecycleService(store);
  const input = { comment: 'Human approved', revision: 'approval-head', decidedAt: '2026-11-19T10:02:00Z',
    source: { kind: 'local' as const } };
  assert.equal((await recordApproval(SLUG, input, { missionStore: store, lifecycleService: lifecycle })).outcome, 'recorded');
  const recorded = await store.load(missionId(SLUG));
  assert.equal(recorded.kind, 'found');
  if (recorded.kind !== 'found') { throw new Error('Missing human approval fixture'); }
  assert.equal(recorded.mission.status, 'integration', 'an explicit human approval is the human pass');
  const beforeReplay = reviewStatistics(recorded.mission.review!);
  assert.equal((await recordApproval(SLUG, input, { missionStore: store, lifecycleService: lifecycle })).outcome, 'unchanged');
  const replayed = await store.load(missionId(SLUG));
  assert.equal(replayed.kind, 'found');
  if (replayed.kind !== 'found') { throw new Error('Missing replayed human approval fixture'); }
  assert.equal(replayed.mission.review!.rounds.length, 1);
  assert.deepEqual(reviewStatistics(replayed.mission.review!), beforeReplay, 'approval replay cannot change existing statistics');
});

it('a human wait dispatches nothing, and the operator verdict command resumes the policy scheduler once (PX-0074.02, PX-0077)', async () => {
  const approved = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('wait-head') },
    REVIEWER, IMPLEMENTER, '2026-11-19T11:00:00Z', reviewerEligibility,
  ), { type: 'approve', decidedAt: '2026-11-19T11:01:00Z', revision: changeRevision('wait-head'),
    comment: 'Agent approved', source: { kind: 'local' } });
  const { root, store } = await seedRoot(approved);
  initCommittedRepository(root);   // the verdict command records the branch tip it hands back
  const dispatched: string[] = [];
  const testsStarted: string[] = [];
  const registry: Record<string, Command> = {
    active: async args => { dispatched.push(`active:${args[0]}`); },
    review: async args => { dispatched.push(`review:${args[0]}`); },
  };
  const context = {
    rootDir: root, packageDir: root, configuration: resolveConfiguration({ PARALLIX_HOME: path.join(root, 'parallix-home') }),
    scope: { withMissionAndGraph: async () => { testsStarted.push(SLUG); } } as unknown as CliCommandContext['scope'],
    active: registry.active!, commands: () => registry,
  } satisfies CliCommandContext;
  const waiting = await store.load(missionId(SLUG));
  if (waiting.kind !== 'found') { throw new Error('Missing waiting mission'); }
  assert.equal(verificationHardStop({ mission: waiting.mission }), null);
  assert.equal(currentReviewRound(waiting.mission.review!).decision?.kind, 'approved');
  assert.deepEqual(humanReviewDue(verificationHardStopFacts({ mission: waiting.mission })),
    { reason: 'policy-selected', detail: 'Human review is due because the verification policy selected it.' });
  assert.deepEqual([dispatched, testsStarted], [[], []], 'the wait for the human dispatches no automatic work');

  // The supported human-verdict path is the operator verdict command: it records the verdict and
  // continues the eligible work itself. A verdict that stops continuing eligible work fails here.
  const lifecycle = new MissionLifecycleService(store);
  const composed = reviewVerbPorts({
    rootDir: root, configuration: context.configuration, mission: { store, lifecycle }, operatorInvocation: true,
    continueVerificationAction: slug => continueVerdictThroughActionOwner(context, slug),
  });
  await createVerdictCommand({
    ...composed,
    resolveSlug: () => missionId(SLUG),
    resolveExecutionContext: () => ({ ok: true, context: missionExecutionContext({ missionId: SLUG, missionWorktree: root }) }),
  })(['approve', '--actor', 'operator-alice', '--comment', 'Human approved']);

  const recorded = await store.load(missionId(SLUG));
  if (recorded.kind !== 'found') { throw new Error('Missing approved mission'); }
  assert.equal(recorded.mission.status, 'review', 'recording the verdict leaves promotion to the policy scheduler');
  assert.equal(currentReviewRound(recorded.mission.review!).decision?.kind, 'approved');
  assert.deepEqual([dispatched, testsStarted], [[`review:${SLUG}`], []],
    'the verdict command resumes only the shared policy scheduler, once; it starts no tests itself');
});

import { copyRepairSchema } from '../../lib/integration-repair-fixture.js';
import { registerRetainedRepairCases, retainedRepairCase } from '../../fixtures/review-repair-recovery.js';
registerRetainedRepairCases(['acknowledgment']);

it('first review recovers acknowledged criteria correction without a persisted Review (TASK-2810)', { timeout: 10000 }, async t => {
  await retainedRepairCase('acknowledgment', true, t, true);
});

it('inferred recovery stops for a newly reported blocker (TASK-2810)', { timeout: 10000 }, async t => {
  await retainedRepairCase('new-blocker', false, t);
});

// Exercise the real state, revocation and observation adapters across closed
// database connections; provider evidence is persisted separately from Mission.

it('retries a persisted operator correction after failed revocation and a database restart (px-0001)', async () => {
  const review = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('approved-head') },
    REVIEWER, IMPLEMENTER, '2026-10-01T09:00:00Z', reviewerEligibility,
  ), { type: 'approve', decidedAt: '2026-10-01T10:00:00Z', comment: 'Approved', source: { kind: 'local' } });
  const { root, store: seedStore } = await seedRoot(review);
  const seeded = await seedStore.load(missionId(SLUG));
  assert.equal(seeded.kind, 'found');
  if (seeded.kind !== 'found') { throw new Error('Missing fixture'); }
  fs.writeFileSync(path.join(root, 'feature.txt'), 'approved feature\n');
  await seedStore.save({ ...seeded.mission, status: 'integration', closedAt: null, assignee: IMPLEMENTER,
    checkpoints: [{ missionId: missionId(SLUG), name: 'CP-1',
      goalCheck: [{ criterion: 'Retain the approved feature', evidence: 'feature.txt' }],
      nextActionText: 'Exercise correction retry and independent review' }],
  }, seeded.version);
  const providerFile = path.join(root, 'provider-review.json');
  fs.writeFileSync(providerFile, JSON.stringify([{
    kind: 'review', id: '7', user: 'operator', state: 'REQUEST_CHANGES',
    created: '2026-10-01T11:00:00Z', body: 'Preserve the requested retry correction.',
  }, {
    kind: 'inline-comment', id: '7', reviewId: '7', user: 'operator', state: 'REQUEST_CHANGES',
    created: '2026-10-01T11:00:01Z', body: 'Preserve its inline obligation too.',
  }]));
  const findingIds = ['human-review-7', 'human-inline-comment-7'];
  const summaries = ['Preserve the requested retry correction.', 'Preserve its inline obligation too.'];
  const applied: string[] = [];
  let launches = 0;
  let approvalRevoked = false;
  let expectedSource: string | undefined;

  async function restart(failRevocation: boolean, failDecision = false) {
    // No Mission, ReviewState, feedback object or connection survives a restart.
    for (const database of databases.splice(0)) { await database.close(); }
    const database = new SqliteDatabaseAdapter();
    databases.push(database);
    await database.open({ path: databasePathOf(root) });
    const store = new SqliteMissionStore(database);
    const lifecycle = new MissionLifecycleService(store);
    const errors: string[] = [], entryExits: number[] = [];
    let preparations = 0;
    const real = createReviewLoopPorts(SLUG, { executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: root }) }, {
      missionStore: store, lifecycleService: lifecycle,
      isProviderEnabled: () => true, readToken: () => 'fixture-token',
      getComments: async () => JSON.parse(fs.readFileSync(providerFile, 'utf8')),
      log: () => {}, error: message => { errors.push(message); },
    });
    const fake: ReturnType<typeof fakeReviewLoopPorts> = fakeReviewLoopPorts({
      slug: SLUG, worktree: root, missionStore: store, lifecycle,
      stateport: { ...real.state,
        recordRequestedChanges: async (state, observation) => {
          if (failDecision) { throw new Error('injected decision write failure'); }
          const result = await real.state.recordRequestedChanges(state, observation);
          applied.push(...observation.findings.map(finding => finding.id));
          return result;
        },
      },
      routing: { eligibleFamilies: () => [REVIEWER, IMPLEMENTER] },
      reviewPreparation: { reviewPreparation: async () => {
        preparations++;
        const state = await real.state.read();
        assert.ok(state);
        assert.equal(state.phase, 'reviewing', 'operator continuation opened the next round');
        const gate = await fake.ports.preReview.runGate();
        assert.equal(gate.ok, true);
        return await submitFixtureReview({ slug: SLUG, store, lifecycle, worktree: root, revision: 'approved-head',
          reviewer: REVIEWER, implementer: IMPLEMENTER, occurredAt: state.startedAt });
      } },
      preReview: { head: () => 'approved-head' },
      agents: { launch: async launch => {
        const loaded = await store.load(missionId(SLUG));
        assert.equal(loaded.kind, 'found');
        if (loaded.kind !== 'found') { throw new Error('Missing mission'); }
        if (launch.role === 'reviewer') {
          assert.equal(launches, 1, 'review follows the single correction application');
          assert.equal(preparations, 1, 'review preparation must finish before the reviewer starts');
          assert.equal(loaded.mission.status, 'review');
          assert.equal(reviewStatus(loaded.mission.review!), 'awaiting-review');
          const result = await recordApproval(SLUG, {
            revision: 'approved-head', decidedAt: new Date().toISOString(),
            comment: 'Operator-resolved correction independently reviewed', source: { kind: 'local' },
          }, { missionStore: store, lifecycleService: lifecycle });
          assert.equal(result.outcome, 'recorded');
          return { agent: REVIEWER };
        }
        assert.equal(launch.role, 'implementer');
        assert.equal(approvalRevoked, true);
        assert.equal(loaded.mission.status, 'active');
        const decision = currentReviewRound(loaded.mission.review!).decision;
        assert.equal(decision?.kind, 'changes-requested', 'the correction must be durable before launching implementation');
        if (decision?.kind !== 'changes-requested') { throw new Error('Missing correction decision'); }
        assert.deepEqual(decision.findings.map(f => f.summary), summaries);
        assert.deepEqual(decision.findings.map(f => f.id), findingIds);
        assert.deepEqual(decision.source, { kind: 'operator', author: 'operator' });
        launches++;
        return { agent: IMPLEMENTER };
      } },
      artifacts: { consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'BLOCKED', changedRevision: true }) },
    });
    const reconcile = real.humanFeedback.reconcile;
    const humanFeedback = { ...real.humanFeedback, reconcile: async (state: Parameters<typeof reconcile>[0]) => {
      const feedback = await reconcile(state);
      if (feedback) {
        expectedSource ??= feedback.source;
        assert.equal(feedback.source, expectedSource, 'restart must recover the original provider identity');
        assert.equal(feedback.reason, summaries.join('\n'));
      }
      return feedback;
    } };
    const ports = {
      ...fake.ports, humanFeedback,
      approvalRevocation: { revoke: async (request: Parameters<NonNullable<typeof real.approvalRevocation>['revoke']>[0]) => {
        if (failRevocation) { return { ok: false, diagnostic: 'injected version conflict' }; }
        const result = await real.approvalRevocation!.revoke(request);
        approvalRevoked = result.ok;
        return result;
      } },
    };
    await new ReviewCommandUseCase(createReviewWorkflowAdapter(withReviewMutationContext({
      rootDir: root,
      missionStore: store, operatorResume: bindReviewOperatorResume(store, true, {}, async () => ({ workflow: null,
        liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } })),
      inferSlugFn: () => SLUG, resolveWorktreeFn: () => root, operatorInvocation: true,
      readReviewStateFn: async () => readReviewState(SLUG, root, store), reviewLoopMechanisms: () => ports,
      log: () => {}, error: message => { errors.push(message); }, exit: code => { entryExits.push(code); },
    }))).execute([SLUG, '--actor', 'operator']);
    return { store, ports, preparations, roles: fake.launches.map(launch => launch.role),
      exits: [...entryExits, ...fake.exits], errors: [...errors, ...fake.errors], stops: fake.stops };
  }

  const first = await restart(true);
  const failed = await first.store.load(missionId(SLUG));
  assert.equal(failed.kind, 'found');
  if (failed.kind !== 'found') { throw new Error('Missing failed mission'); }
  assert.equal(reviewStatus(failed.mission.review!), 'approved');
  assert.equal(failed.mission.review!.rounds[0].decision?.kind === 'approved'
    && failed.mission.review!.rounds[0].decision.revocation, undefined);
  assert.equal(launches, 0);
  assert.deepEqual(applied, []);
  assert.equal(failed.mission.review!.reviewEvents.filter(e => e.followUpReference?.startsWith('forgejo:')).length, 0);
  assert.match(fs.readFileSync(providerFile, 'utf8'), /Preserve the requested retry correction/);

  const decisionFailure = await restart(false, true);
  assert.deepEqual(decisionFailure.exits, [1]);
  assert.match(decisionFailure.errors.join('\n'), /injected decision write failure.*px review/);
  assert.equal(launches, 0);
  const retried = await restart(false);
  assert.equal(launches, 1);
  assert.deepEqual(applied, findingIds);
  assert.deepEqual(retried.exits, []);
  assert.deepEqual(retried.errors, []);
  assert.deepEqual(retried.roles, ['implementer']);
  const recovered = await retried.store.load(missionId(SLUG));
  assert.equal(recovered.kind, 'found');
  if (recovered.kind !== 'found') { throw new Error('Missing recovered mission'); }
  assert.equal(recovered.mission.review!.rounds.length, 2);
  const correctionDecision = recovered.mission.review!.rounds[1].decision;
  assert.ok(correctionDecision?.kind === 'changes-requested');
  assert.deepEqual(correctionDecision.source, { kind: 'operator', author: 'operator' }, 'operator provenance survives reopening SQLite');
  assert.equal(recovered.mission.review!.rounds[0].decision?.kind === 'approved'
    && recovered.mission.review!.rounds[0].decision.revocation?.revokedBy, 'operator');
  assert.equal(recovered.mission.review!.reviewEvents.filter(e => e.followUpReference?.startsWith(expectedSource!)).length, 1);
  assert.equal(recovered.mission.review!.reviewEvents.filter(e => e.followUpReference?.startsWith('forgejo:')).length, 2);
  const state = await retried.ports.state.read();
  assert.ok(state);
  assert.equal(await retried.ports.humanFeedback.reconcile(state!), null);
  // A later process reads the consumed source from SQLite, not an old state object.
  const last = await restart(false);
  const lastState = await last.ports.state.read();
  assert.ok(lastState);
  assert.equal(await last.ports.humanFeedback.reconcile(lastState!), null);
  assert.equal(launches, 1, 'replaying the review command cannot launch the consumed correction twice');
  assert.deepEqual(applied, findingIds, 'continuation cannot apply the consumed correction again');
  assert.deepEqual(last.exits, [], 'the final command must complete without an unsuccessful loop exit');
  assert.deepEqual(last.errors, [], 'the final command must not hide a preparation failure');
  assert.deepEqual(last.stops, []);
  assert.equal(last.preparations, 1);
  assert.deepEqual(last.roles, ['reviewer']);
  const completed = await last.store.load(missionId(SLUG));
  assert.equal(completed.kind, 'found');
  if (completed.kind !== 'found') { throw new Error('Missing completed mission'); }
  assert.equal(completed.mission.status, 'integration');
  assert.equal(reviewStatus(completed.mission.review!), 'approved');
  assert.equal(completed.mission.review!.rounds.length, 3);
  assert.equal(completed.mission.review!.reviewEvents.filter(e => e.followUpReference?.startsWith('forgejo:')).length, 2);
});

it('every operator verdict continues through the one policy scheduler without starting tests itself (PX-0077)', async () => {
  const dispatched: Array<{ command: string; args: string[]; options: unknown }> = [];
  const testsStarted: string[] = [];
  const registry: Record<string, Command> = {
    active: async (args, options) => { dispatched.push({ command: 'active', args, options }); },
    review: async (args, options) => { dispatched.push({ command: 'review', args, options }); },
  };
  const context = {
    rootDir: '/fixture', packageDir: '/fixture', configuration: resolveConfiguration({}),
    scope: { withMissionAndGraph: async () => { testsStarted.push(SLUG); } } as unknown as CliCommandContext['scope'],
    active: registry.active!, commands: () => registry,
  } satisfies CliCommandContext;
  await continueVerdictThroughActionOwner(context, SLUG);
  assert.deepEqual(dispatched, [{ command: 'review', args: [SLUG], options: { operatorInvocation: false } }],
    'the continuation re-enters review without the operator scheduling override');
  assert.deepEqual(testsStarted, [], 'only the policy scheduler may start tests');
});
