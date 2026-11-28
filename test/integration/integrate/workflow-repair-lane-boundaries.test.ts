import { SqliteWorkflowOperationStore } from '../../../src/adapters/sqlite/workflow-operation-store.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import { requireWorkflowOwner } from '../../../src/domain/workflow-operation.js';
import { phaseGateResult } from '../../helpers/phase-gate-result.js';
import { integrationServices } from '../../helpers/stub-integration-services.js';
import { integrationContext } from '../../fixtures/integration-context.js';
import { stubIntegrateWorkflowPorts } from '../../helpers/stub-integrate-workflow-ports.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pinChildCli } from '../../../src/adapters/storage/child-cli.js';

import { agentFamily } from '../../../src/domain/agents.js';
import { missionId, type Mission } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import {
  applyImplementerCommand,
  applyReviewerCommand,
  beginNextReviewRound,
  changeRevision,
  ConfiguredReviewerEligibility,
  currentReviewRound,
  reviewFindingId,
  startReview,
  type Review,
  type ReviewedChange,
} from '../../../src/domain/review.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { MissionCheckpointService } from '../../../src/application/mission-checkpoint-service.js';
import { missionVersion, type MissionStore, type MissionTransitionStore, type MissionVersion } from '../../../src/application/domain-ports.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import {
  recordApproval,
  recordImplementerResolution,
  recordRequestedChanges,
} from '../../../src/adapters/review/review-round.js';
import { persistReviewingRound } from '../../../src/adapters/review/review-round-open.js';
import { ReviewState, writeReviewState } from '../../../src/adapters/review/review-state.js';
import { bindReviewPersistence } from '../../../src/composition/review-persistence.js';
import { gateFailureReason } from '../../../src/adapters/review/review-gate-handling.js';
import { repairPreReviewFailure } from '../../../src/application/review-loop/pre-review.js';
import { fakeLoopContext, fakeReviewLoopPorts } from '../../../test/helpers/review-loop-ports.js';
import { transitionReviewRepair } from '../../../src/application/review-repair-lifecycle.js';
import { createIntegrationGateStep } from '../../../src/application/integrate/gates.js';
import { RevokeReviewDecisionUseCase } from '../../../src/application/revoke-review-decision-use-case.js';
import { createRebaseWorkflowPort } from '../../../src/adapters/rebase/rebase-workflow-adapter.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { runRebaseWorkflow } from '../../../src/application/rebase-workflow.js';
import type { RebaseObservationInput } from '../../../src/application/ports/rebase-workflow.js';
import { pxNodeArgs } from '../../lib/px-entry.js';
import { run } from '../../../src/composition/create-cli.js';
// CLI composition is shared immutable setup; focused lanes bundle the current
// entry once so case budgets cover the workflow rather than repeated transpilation.
import '../../../src/composition/cli-command-registry.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { installReviewRepairAgent } from '../../fixtures/review-repair-agent-preload.js';
import { reviewerResultAttribution } from '../../../src/adapters/review/reviewer-result-attribution.js';
import { setWorkflowLaunchPort, setCommandPathProbe, setLauncherHealthProbe } from '../../../src/adapters/agents/agents.js';
import { seedGit } from '../../fixtures/git-repository.js';
import { fixtureMission } from '../../fixtures/mission-builders.js';
import { resolveFixturePxEntry } from '../../fixtures/source-cli-bundle.js';
import { copyRepairSchema, fixturePolicyBinding, openRepairFixture } from '../../lib/integration-repair-fixture.js';

const SLUG = 'task-2582-repro';
const REVIEWER = agentFamily('configured-reviewer');
const IMPLEMENTER = agentFamily('configured-implementer');
const REVIEWER_ELIGIBILITY = ConfiguredReviewerEligibility.fromReviewStep({
  eligible: [REVIEWER],
  strategy: 'random',
});
const PULL_REQUEST: ReviewedChange = {
  kind: 'pull-request',
  provider: 'forgejo',
  id: '582',
  url: null,
  sourceBranch: `mission/${SLUG}`,
  targetBranch: 'main',
};

const ACTIVATE_AT = '2026-09-20T09:00:00.000Z';
const HANDOFF_AT = '2026-09-20T10:00:00.000Z';
const CHANGES_REQUESTED_AT = '2026-09-20T11:00:00.000Z';
const RESOLVED_AT = '2026-09-20T12:00:00.000Z';
const ROUND_2_AT = '2026-09-20T13:00:00.000Z';
const APPROVED_AT = '2026-09-20T14:00:00.000Z';

test('review gate repair commits active before launch and review before resuming, without a reviewer decision', async () => {
  const review = startReview({ change: PULL_REQUEST, revision: changeRevision('rev-1') }, REVIEWER, IMPLEMENTER, HANDOFF_AT, REVIEWER_ELIGIBILITY);
  const fixture = await openFixture(seedMission('review', review));
  try {
    // Drive the application-owned repair through a fake loop context wired to the
    // fixture's real mission store and lifecycle, so the review-repair transitions
    // and board lane events are the real ones.
    const fake = fakeReviewLoopPorts({
      slug: SLUG,
      missionStore: fixture.store,
      lifecycle: fixture.lifecycle,
      state: new ReviewState(SLUG, { reviewer: REVIEWER, implementer: IMPLEMENTER }),
      routing: { eligibleFamilies: () => [REVIEWER] },
      agents: {
        launch: async (launch) => {
          assert.equal(await missionStatus(fixture), 'active');
          assert.equal(currentReviewRound(await currentReviewOf(fixture)).decision, null);
          return { agent: launch.agent, result: { status: 0 } };
        },
      },
    });
    const context = fakeLoopContext(fake, { slug: SLUG, identities: { implementer: IMPLEMENTER, reviewer: REVIEWER } });
    const result = await repairPreReviewFailure(
      context,
      gateFailureReason({ ok: false, area: 'test', command: 'npm test', exitCode: 1, stdout: 'AssertionError: expected true', stderr: '' }),
      5,
    );
    assert.equal(result.bounced, true);
    assert.equal(await missionStatus(fixture), 'review');
    assert.deepEqual(fake.mirrors, ['active', 'review']);
    assert.deepEqual((await laneEvents(fixture)).map(event => ({ ...event })), [
      { from_status: 'review', to_status: 'active', trigger: 'rebound-to-active', return_stage: 'declared-gates' },
      { from_status: 'active', to_status: 'review', trigger: 'submit-for-review', return_stage: null },
    ], 'the gate repair places its return where it left the lane, not at agent review');
    assert.equal(currentReviewRound(await currentReviewOf(fixture)).number, 1);
    assert.equal(currentReviewRound(await currentReviewOf(fixture)).decision, null);
  } finally { await closeFixture(fixture); }
});

test('a refused repair boundary stops before launch or mirror changes and preserves the review', async () => {
  const review = startReview({ change: PULL_REQUEST, revision: changeRevision('rev-1') }, REVIEWER, IMPLEMENTER, HANDOFF_AT, REVIEWER_ELIGIBILITY);
  const fixture = await openFixture(seedMission('review', review));
  try {
    // No lifecycle service: the review-repair transition refuses before any launch,
    // mirror change, or downstream work, and preserves the outstanding review.
    const fake = fakeReviewLoopPorts({
      slug: SLUG,
      missionStore: fixture.store,
      lifecycle: null,
      state: new ReviewState(SLUG, { reviewer: REVIEWER, implementer: IMPLEMENTER }),
      routing: { eligibleFamilies: () => [REVIEWER] },
    });
    const context = fakeLoopContext(fake, { slug: SLUG, identities: { implementer: IMPLEMENTER, reviewer: REVIEWER } });
    await assert.rejects(
      repairPreReviewFailure(
        context,
        gateFailureReason({ ok: false, area: 'test', command: 'npm test', exitCode: 1, stdout: 'AssertionError: expected true', stderr: '' }),
        5,
      ),
      /no lifecycle service/,
    );
    assert.equal(await missionStatus(fixture), 'review');
    assert.deepEqual(fake.mirrors, [], 'a refused transition changes no backlog mirror');
    assert.deepEqual(await laneEvents(fixture), []);
    assert.deepEqual(await currentReviewOf(fixture), review);
  } finally { await closeFixture(fixture); }
});

test('repair rebound refuses an approved review rather than fabricating a return to implementation', async () => {
  for (const status of ['review', 'active'] as const) {
    const fixture = await openFixture(seedMission(status, strandedApprovedReview()));
    try {
      await assert.rejects(transitionReviewRepair(SLUG,
        { destination: 'active', sourceStage: 'declared-gates' }, IMPLEMENTER, fixture.store, fixture.lifecycle), /undecided review round/);
      assert.equal(await missionStatus(fixture), status);
      assert.deepEqual(await laneEvents(fixture), []);
    } finally { await closeFixture(fixture); }
  }
});

test('integration gates stop in the integration lane on a successful re-review and abort on a refused one', async () => {
  for (const refuseReview of [false, true]) {
    const fixture = await openFixture(seedMission('active', null));
    try {
      const step = createIntegrationGateStep(stubIntegrateWorkflowPorts({
        gates: {
          resolveIntegrationVerificationWorktree: () => fixture.root,
          captureFinalIntegrationTree: () => ({ ok: true as const, rootDir: fixture.root, commit: 'rev-2', tree: 'tree' }),
          loadPhaseGates: () => [{ key: 'unit', command: 'npm test', order: 0 }],
          loadRequirePreIntegration: () => true,
          runPhaseGates: async () => (phaseGateResult({ ok: false as const, failedGate: { key: 'unit', command: 'npm test', exitCode: 1 }, error: 'AssertionError' })),
        },
        verification: { formatVerificationCommand: () => 'npm test' },
        landing: { createAbort: () => new Error('integration aborted') },
      }));
      const run = step.runRequiredLocalGates({
        slug: SLUG, context: integrationContext({ baseWorktree: fixture.root, taskAssignee: IMPLEMENTER }),
        missionLoad: await fixture.store.load(missionId(SLUG)),
        missionServices: integrationServices({ store: fixture.store, lifecycle: fixture.lifecycle }),
        realAgent: null, realAgentModel: null,
        seams: {
          startAgentFn: async () => assert.fail('launch belongs to the injected repair boundary'),
          applyAgentFallbackFn: async () => IMPLEMENTER,
          transitionTaskFn: async () => true,
          routeIntegrationGateFailureFn: async () => ({
            route: 'revision-changed', rebounds: 1, approvedRevision: 'rev-1', repairedRevision: 'rev-2', invalidation: { ok: true, dismissed: [], errors: [] },
          }),
          // The injected live re-review route: approve (refuse) the repaired
          // revision. The gate step owns the lane decision from the result.
          reReviewFn: async () => !refuseReview,
        },
      });
      if (refuseReview) {
        // Re-review refused: the repair is not approved, so integration aborts
        // before any merge.
        await assert.rejects(run, /integration aborted/);
      } else {
        // Re-review approved: the repaired revision is re-reviewed through the
        // single live route and integration stops in the integration lane for
        // the human (no auto-restart, no merge).
        await assert.rejects(run, error => (error as Error).name === 'IntegrationStopsForHuman');
      }
    } finally { await closeFixture(fixture); }
  }
});

test('integration repair refuses bookkeeping approval and settles through a fresh reviewer (wr-integ-bookkeeping-tries-approve, TASK-2872.03)', async () => {
  const original = strandedApprovedReview();
  const fixture = await openFixture(seedMission('integration', original));
  try {
    const gate = { key: 'unit', command: 'npm test', order: 0 };
    const cause = { kind: 'integration-gate-failure' as const, gate: gate.key, command: gate.command, log: 'AssertionError' };
    const approve = () => recordApproval(SLUG, { comment: null, decidedAt: new Date().toISOString(), source: { kind: 'local' }, revision: 'rev-3' }, {
      missionStore: fixture.store, lifecycleService: fixture.lifecycle,
    });
    const step = createIntegrationGateStep(stubIntegrateWorkflowPorts({
      gates: {
        resolveIntegrationVerificationWorktree: () => fixture.root,
        captureFinalIntegrationTree: () => ({ ok: true, rootDir: fixture.root, commit: 'rev-2', tree: 'tree' }),
        loadPhaseGates: () => [gate],
        loadRequirePreIntegration: () => true,
        runPhaseGates: async () => phaseGateResult({ ok: false, failedGate: { ...gate, exitCode: 1 }, error: cause.log }),
      },
      verification: { formatVerificationCommand: () => gate.command },
    }));
    let freshReviewRuns = 0;
    await assert.rejects(step.runRequiredLocalGates({
      slug: SLUG, context: integrationContext({ baseWorktree: fixture.root, taskAssignee: IMPLEMENTER }),
      missionLoad: await fixture.store.load(missionId(SLUG)),
      missionServices: integrationServices({ store: fixture.store, lifecycle: fixture.lifecycle }),
      realAgent: null, realAgentModel: null,
      seams: {
        startAgentFn: async () => assert.fail('launch belongs to the injected repair boundary'),
        applyAgentFallbackFn: async () => IMPLEMENTER,
        transitionTaskFn: async () => true,
        routeIntegrationGateFailureFn: async ({ reactivateMissionFn }) => {
          await reactivateMissionFn!(SLUG);
          const before = await fixture.store.load(missionId(SLUG));
          const events = await laneEvents(fixture);
          // TASK-2582 and TASK-2821 exercised this flat bookkeeping write.
          const bound = bindReviewPersistence(fixture.store, fixture.lifecycle);
          const bookkeeping = new ReviewState(SLUG, { reviewer: REVIEWER, implementer: IMPLEMENTER,
            round: 2, startedAt: ROUND_2_AT, phase: 'approved', disposition: 'APPROVED' }, fixture.store);
          assert.equal((await bound.writeReviewState(SLUG, bookkeeping, fixture.root)).outcome, 'validation-failed');
          assert.equal(await missionStatus(fixture), 'active');
          assert.deepEqual(await currentReviewOf(fixture), original);
          assert.deepEqual(await fixture.store.load(missionId(SLUG)), before, 'refused bookkeeping changes no persisted data');
          assert.deepEqual(await laneEvents(fixture), events);
          assert.equal(freshReviewRuns, 0);
          return { route: 'revision-changed', rebounds: 1, approvedRevision: 'rev-2', repairedRevision: 'rev-3',
            cause, invalidation: { ok: true, dismissed: [], errors: [] } };
        },
        reReviewFn: async () => {
          freshReviewRuns++;
          const review = await currentReviewOf(fixture);
          const formerApproval = review.rounds.at(-2)?.decision;
          assert.ok(formerApproval?.kind === 'approved');
          assert.equal(formerApproval.supersession?.supersedingRevision, 'rev-3');
          assert.deepEqual(formerApproval.revocation?.cause, cause);
          assert.equal(await missionStatus(fixture), 'active');
          assert.equal(currentReviewRound(review).decision, null);
          assert.equal(currentReviewRound(review).subject.revision, 'rev-3');
          await transitionReviewRepair(SLUG,
            { destination: 'review', reviewerEligibility: REVIEWER_ELIGIBILITY }, IMPLEMENTER, fixture.store, fixture.lifecycle);
          assert.equal(await missionStatus(fixture), 'review');
          assert.equal(currentReviewRound(await currentReviewOf(fixture)).decision, null);
          assert.equal((await approve()).outcome, 'recorded');
          return true;
        },
      },
    }), { name: 'IntegrationStopsForHuman' });
    assert.equal(freshReviewRuns, 1);
    const events = await laneEvents(fixture);
    await approve();
    assert.equal(await missionStatus(fixture), 'integration');
    const settled = currentReviewRound(await currentReviewOf(fixture));
    assert.equal(settled.number, 3);
    assert.equal(settled.decision?.kind, 'approved');
    assert.equal(settled.decision?.revision, 'rev-3');
    assert.deepEqual(await laneEvents(fixture), events);
    assert.deepEqual(events.map(event => [event.from_status, event.to_status, event.trigger]), [
      ['integration', 'active', 'rebound-to-active'], ['active', 'review', 'submit-for-review'], ['review', 'integration', 'approve'],
    ]);
  } finally { await closeFixture(fixture); }
});

test('composed rebase conflict repair commits active before its agent and review after verified completion', () => conflictRepair('review'));
test('approved integration rebase conflict stays in integration on failure until operator revocation (wr-rebase-conflict-with-stale-approval)', () => conflictRepair('integration'));

async function conflictRepair(entry: 'review' | 'integration') {
  const slug = 'task-2582';
  const id = missionId(slug);
  const pending = startReview({ change: { ...PULL_REQUEST, sourceBranch: `mission/${slug}` }, revision: changeRevision('rev-1') }, REVIEWER, IMPLEMENTER, HANDOFF_AT, REVIEWER_ELIGIBILITY);
  const review = entry === 'review' ? pending : applyReviewerCommand(pending, {
    type: 'approve', decidedAt: APPROVED_AT, comment: null, source: { kind: 'local' },
  });
  const fixture = await openFixture(fixtureMission(slug, { status: entry, assignee: IMPLEMENTER, review }));
  const readEvents = () => laneEvents(fixture, slug);
  const readMission = async () => {
    const loaded = await fixture.store.load(id);
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found') { return assert.fail('recorded mission is required'); }
    return loaded.mission;
  };
  const taskFile = path.join(fixture.root, 'backlog', 'tasks', 'task-2582 - Conflict repair.md');
  try {
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, `---\nid: TASK-2582\ntitle: Conflict repair\nstatus: ${entry === 'integration' ? 'ready-for-integration' : 'review'}\nassignee: [configured-implementer]\n---\n`);
    // AC12: the rebase repair derives reviewer eligibility from this worktree's
    // configured review step, so register the custom reviewer as eligible here.
    fs.mkdirSync(path.join(fixture.root, 'config'), { recursive: true });
    fs.writeFileSync(path.join(fixture.root, 'config', 'agents.json'), JSON.stringify({
      steps: { review: { eligible: ['configured-reviewer'], selection: 'random' } },
    }));
    for (const args of [
      ['init', '-b', `mission/${slug}`], ['config', 'user.email', 'test@example.com'],
      ['config', 'user.name', 'test'], ['config', 'commit.gpgsign', 'false'], ['add', '.'], ['commit', '-m', 'fixture'],
    ]) { assert.equal(spawnSync('git', args, { cwd: fixture.root }).status, 0); }
    const exits: number[] = [];
    const launches: Mission[] = [];
    const rebaseCommands: string[][] = [];
    const observations: RebaseObservationInput[] = [];
    let rebaseStarted = false;
    const port = createRebaseWorkflowPort({
      cwd: fixture.root,
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: fixture.root, baseWorktree: fixture.root }),
      missionServicesFn: async () => ({ store: fixture.store, lifecycle: fixture.lifecycle }),
      inferSlugFn: () => slug,
      findMissionDirFn: () => fixture.root, findMissionAreaFn: () => 'docs',
      getCurrentBranchFn: () => `mission/${slug}`,
      resolveTaskFileFn: () => ({ matches: [],  ok: true as const, taskFile }), getTaskImplementerFn: () => IMPLEMENTER,
      detectRebaseStateFn: () => {
        const conflicted = rebaseStarted && (launches.length === 0 || entry === 'integration');
        return { inProgress: conflicted, unmergedFiles: conflicted ? ['src/shared.ts'] : [] };
      },
      isForgejoReviewEnabledFn: () => false,
      resolveConflictsFn: () => ({ ok: false as const, error: 'merge-failed', conflictFiles: ['src/shared.ts'], missionSpecificFiles: [], sharedFiles: ['src/shared.ts'] }),
      observeRebaseFn: async observation => { observations.push(observation); },
      gitFn: (args: string[]) => {
        const rebaseIndex = args.indexOf('rebase');
        if (rebaseIndex >= 0) { rebaseCommands.push(args.slice(rebaseIndex + 1)); }
        if (args.includes('rebase') && args.includes('main')) {
          rebaseStarted = true;
          return { failureReason: { version: 1, code: 'git-conflict', source: 'git' }, signal: null,  status: 1, stdout: '', stderr: 'CONFLICT (content): Merge conflict in src/shared.ts' };
        }
        if (args.includes('status') && args.includes('--porcelain')) {
          return { signal: null,  status: 0, stdout: 'UU src/shared.ts\n', stderr: '' };
        }
        return { signal: null,  status: 0, stdout: '', stderr: '' };
      },
      startAgentFn: async () => {
        launches.push(await readMission());
        if (entry === 'integration') {
          throw new Error('fixture conflict resolver stopped before resolving the index');
        }
        assert.match(fs.readFileSync(taskFile, 'utf8'), /status: active/);
        return { agent: IMPLEMENTER, result: { status: 0 } };
      },
      exitFn: code => { exits.push(code); },
    });
    port.readReviewState = async () => ({ implementer: IMPLEMENTER });
    await runRebaseWorkflow([slug], port);
    assert.deepEqual(launches.map(mission => mission.status), [entry === 'integration' ? 'integration' : 'active']);
    if (entry === 'integration') {
      assert.deepEqual(exits, [1]);
      assert.deepEqual(launches[0].review, review);
      assert.deepEqual(rebaseCommands, [['main']],
        'only the initial rebase runs; the workflow leaves recovery to the operator');
      assert.deepEqual(observations.map(({ outcome, conflicts }) => ({ outcome, conflicts })), [
        { outcome: 'running', conflicts: [] },
        { outcome: 'conflict', conflicts: ['src/shared.ts'] },
        { outcome: 'failed', conflicts: ['src/shared.ts'] },
      ]);
      assert.match(fs.readFileSync(taskFile, 'utf8'), /status: ready-for-integration/);
      assert.equal((await readMission()).status, 'integration');
      assert.deepEqual((await readMission()).review, review);
      assert.deepEqual(await readEvents(), []);
      const revoke = new RevokeReviewDecisionUseCase(fixture.store, fixture.lifecycle);
      assert.equal((await revoke.execute({ slug, round: 1, reason: 'Conflict resolution requires a fresh review',
        operator: 'human-operator', occurredAt: '2026-09-20T15:00:00.000Z' })).status, 'completed');
      const reopened = (await readMission()).review!;
      assert.equal((await readMission()).status, 'review');
      assert.equal(currentReviewRound(reopened).number, 2);
      assert.equal(currentReviewRound(reopened).decision, null);
      const former = reopened.rounds[0].decision;
      assert.ok(former?.kind === 'approved' && former.revocation?.revokedBy === 'human-operator');
      assert.deepEqual((await readEvents()).map(event => [event.from_status, event.to_status, event.trigger]), [
        ['integration', 'review', 'revoke-approval'],
      ]);
      return;
    }
    assert.deepEqual(exits, [0]);
    assert.equal((await readMission()).status, 'review');
    assert.match(fs.readFileSync(taskFile, 'utf8'), /status: review/);
    assert.deepEqual((await readEvents()).map(event => [event.from_status, event.to_status, event.trigger, event.return_stage]), [
      ['review', 'active', 'rebound-to-active', 'pre-review-rebase'], ['active', 'review', 'submit-for-review', null],
    ]);
    assert.deepEqual((await readMission()).review, review);
  } finally { await closeFixture(fixture); }
}

test('operator correction of a stranded active approval preserves history and opens review atomically', async () => {
  const original = strandedApprovedReview();
  const fixture = await openFixture(seedMission('active', original));
  try {
    const loaded = await fixture.store.load(missionId(SLUG));
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found') { return assert.fail('recorded mission is required'); }
    const useCase = new RevokeReviewDecisionUseCase(fixture.store, fixture.lifecycle);
    const request = {
      slug: SLUG, round: 2, reason: 'The operator rejected incomplete lifecycle verification',
      operator: 'human-operator', occurredAt: APPROVED_AT, expectedVersion: Number(loaded.version),
    } satisfies Partial<NonNullable<Parameters<typeof useCase.execute>[0]>>;
    assert.equal((await useCase.execute({ ...request, expectedVersion: request.expectedVersion - 1 })).status, 'failed');
    assert.equal(await missionStatus(fixture), 'active');
    assert.deepEqual(await currentReviewOf(fixture), original);
    assert.deepEqual(await laneEvents(fixture), []);
    assert.equal((await useCase.execute(request)).status, 'completed');
    assert.equal(await missionStatus(fixture), 'review');
    const corrected = await currentReviewOf(fixture);
    const originalDecision = corrected.rounds.at(-2)?.decision;
    assert.ok(originalDecision?.kind === 'approved');
    assert.equal(originalDecision.revocation?.revokedBy, 'human-operator');
    assert.equal(originalDecision.revocation?.reason, request.reason);
    assert.equal(currentReviewRound(corrected).number, 3);
    assert.equal(currentReviewRound(corrected).decision, null);
    assert.deepEqual((await laneEvents(fixture)).map(event => ({ ...event })), [
      { from_status: 'active', to_status: 'review', trigger: 'revoke-approval', return_stage: null },
    ]);
    assert.equal((await useCase.execute(request)).status, 'failed', 'replay cannot revoke an undecided round');
    assert.equal((await laneEvents(fixture)).length, 1);
  } finally { await closeFixture(fixture); }
});

async function openPinnedReviewLane(t: TestContext) {
  const fixture = await openRepairFixture({ slug: 'px-2582', state: 'undecided-review', gateCommand: ':',
    configuredVerification: false, verificationPolicy: fixturePolicyBinding() });
  t.after(() => fixture.close());
  const { database, slug, repo, root, stateHome, worktree } = fixture;
  const store = new SqliteMissionStore(database);
  const { entry, loader } = fixturePxEntry;
  const trace = path.join(root, 'trace.jsonl');
  // This in-process executor holds a real persisted workflow generation; child
  // writers inherit the same fence, as they do under the production supervisor.
  const operations = new SqliteWorkflowOperationStore(database, repositoryId('repo'));
  await operations.insert({ id: 'fixture-review', repositoryId: repositoryId('repo'), missionId: missionId(slug),
    requestKey: 'fixture-review', command: 'review:submit', generation: 1, phase: 'executing', providerStarted: false,
    agent: null, reviewer: 'codex', originalStatus: 'review', previousAssignee: 'custom',
    operatorInvocation: true, invocation: { command: 'review', args: [slug] },
    owner: { pid: process.pid, identity: 'fixture-executor' }, createdAt: HANDOFF_AT, updatedAt: HANDOFF_AT, reason: null });
  const environment: NodeJS.ProcessEnv = { ...process.env, PARALLIX_WORKFLOW_OPERATION: 'fixture-review', PARALLIX_WORKFLOW_GENERATION: '1', PARALLIX_HOME: stateHome, PRIMARY_WORKTREE: repo, PARALLIX_NO_BUBBLEWRAP: '1', TASK_2582_SLUG: slug, TASK_2582_TRACE: trace };
  // Bundled child commands cannot attribute coverage to src/; keep only the covered parent payload.
  delete environment.NODE_V8_COVERAGE;
  const wrapper = pinChildCli(entry, { nodeArgs: pxNodeArgs({ entry, loader }, []).slice(0, -1),
    stateHome, env: environment, configuration: resolveConfiguration(environment) });
  return { fixture, store, operations, environment, entry, wrapper, trace, worktree, slug };
}

test('pinned reviewer verdict records request-changes under the inherited workflow generation (TASK-2582)', async t => {
  const { fixture, wrapper, environment, worktree, slug } = await openPinnedReviewLane(t);
  assert.equal((await fixture.load()).status, 'review');
  const result = spawnSync(wrapper, ['verdict', 'request-changes', '--slug', slug, '--actor', 'codex',
    '--expected-version', String(await fixture.version()), '--finding', 'F1', '--summary', 'Repair the fixture deliverable',
    '--comment', 'Request one fixture fix'], { cwd: worktree, env: environment, encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const mission = await fixture.load();
  assert.equal(mission.status, 'active');
  const decision = currentReviewRound(mission.review!).decision;
  assert.ok(decision?.kind === 'changes-requested');
  assert.deepEqual(decision.findings.map(finding => finding.id), ['F1']);
  assert.deepEqual((await fixture.laneEvents()).map(e => [e.from_status, e.to_status]), [['review', 'active']]);
});

test('production CLI continues a durable request for changes through repair and independent re-review (TASK-2582)', async t => {
  const { fixture, store, operations, environment, entry, wrapper, trace, worktree, slug } = await openPinnedReviewLane(t);
  const output: string[] = [];
  const capture = (line: unknown) => { output.push(String(line)); return null; };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => {
    setLogger(previousLogger);
    setWorkflowLaunchPort(null); setCommandPathProbe(null); setLauncherHealthProbe(null);
  });
  // Fence parent writes to the fixture's Mission and current workflow generation.
  configureMissionWriteAuthorization({ operationId: 'fixture-review', assert: async (mission, read) => {
    const operation = await (read ?? operations.get.bind(operations))('fixture-review');
    assert.ok(operation && operation.missionId === mission, 'workflow owns the requested mission');
    requireWorkflowOwner(operation, 1);
  } });
  // The pinned verdict case above proves CLI admission and the first lane move.
  // Seed that same durable boundary through its decision owner in this case's repository.
  const round = currentReviewRound((await fixture.load()).review!);
  const requested = await recordRequestedChanges(slug, {
    findings: [{ id: reviewFindingId('F1'), summary: 'Repair the fixture deliverable', location: null }],
    comment: 'Request one fixture fix', decidedAt: new Date().toISOString(), expectedVersion: missionVersion(await fixture.version()),
    revision: String(round.subject.revision),
    result: reviewerResultAttribution(round.reviewer, { status: 0 }),
  }, { missionStore: store, lifecycleService: new MissionLifecycleService(store) });
  assert.deepEqual(requested, { outcome: 'recorded' });
  assert.equal((await fixture.load()).status, 'active');
  await installReviewRepairAgent({ resolve: async ({ slug: resolvedSlug, version, worktree }) => {
    // A native Mission has no backlog bookkeeping commit to stand in for a fix.
    fs.appendFileSync(path.join(worktree, 'feature.txt'), 'fixture fix\n');
    const revision = seedGit(worktree, [['commit', '-qam', 'fix F1'], ['rev-parse', 'HEAD']]);
    const id = missionId(resolvedSlug);
    const checkpoint = await new MissionCheckpointService(store).record({ operationId: 'fixture-repair-proof', missionId: id,
      capabilities: new Set(['checkpoint:record']), expectedVersion: version as MissionVersion,
      checkpoint: { missionId: id, name: 'CP-1', nextActionText: 'Independent review',
        goalCheck: [{ criterion: 'feature ships', evidence: 'feature.txt:1' }] } });
    assert.equal(checkpoint.status, 'completed', checkpoint.error?.message ?? 'fixture checkpoint recorded');
    const resolved = await recordImplementerResolution(resolvedSlug, {
      itemDispositions: [{ kind: 'fixed', findingId: reviewFindingId('F1') }],
      evidence: 'Fixture repair recorded', resultingRevision: revision,
      respondedAt: new Date().toISOString(), expectedVersion: checkpoint.value!.version,
    }, { missionStore: store });
    assert.deepEqual(resolved, { outcome: 'recorded' });
    fs.writeFileSync(path.join(worktree, 'repair-notes.txt'), 'left uncommitted by the repair agent\n');
  }, approve: async ({ slug: approvedSlug, version }) => {
    const loaded = await store.load(missionId(approvedSlug));
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found' || !loaded.mission.review) { return assert.fail('review is required for approval'); }
    const round = currentReviewRound(loaded.mission.review);
    const approved = await recordApproval(approvedSlug, {
      comment: 'Fixture repair verified', decidedAt: new Date().toISOString(),
      expectedVersion: version, revision: String(round.reviewerPolicy?.revision ?? round.subject.revision), promotion: 'verdict',
      result: reviewerResultAttribution(round.reviewerPolicy?.selected[0] ?? round.reviewer, { status: 0 }),
    }, { missionStore: store });
    assert.deepEqual(approved, { outcome: 'recorded' });
  } });
  const code = await run(['review', slug, '--reviewer', 'codex', '--implementer', 'custom'], {
    baseCwd: worktree, environment, log: capture, error: capture,
  });
  assert.equal(code, 0, output.join('\n'));
  assert.equal(fixture.git(worktree, ['show', 'HEAD:feature.txt']), 'approved feature\nfixture fix');
  assert.equal(fixture.git(worktree, ['show', 'HEAD:repair-notes.txt']), 'left uncommitted by the repair agent');
  const loaded = await store.load(missionId(slug));
  assert.equal(loaded.kind === 'found' && loaded.mission.status, 'review', output.join('\n'));
  const events = await fixture.laneEvents();
  assert.deepEqual(events.map(e => [e.from_status, e.to_status]), [['review', 'active'], ['active', 'review']]);
  const observations = fs.readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(observations.map(o => [o.phase, o.status]), [['repair', 'active'], ['repair-complete', 'active'], ['review', 'review'], ['review-complete', 'review']]);
  const launches = observations.filter(observation => observation.entry);
  assert.equal(launches.length, 2);
  assert.ok(launches.every(observation => observation.entry === entry && observation.cli === wrapper));
  console.log('[task-2582-cli-proof]', JSON.stringify({ entry, observations, events: events.map(event => ({ ...event })) }));

});

const tempDirs: string[] = [];
let fixturePxEntry: Awaited<ReturnType<typeof resolveFixturePxEntry>>;

function makeTempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `parallix-task-2582-repro-`));
  tempDirs.push(root);
  return root;
}

test.after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test.before(async () => {
  const templateRoot = makeTempRoot();
  fixturePxEntry = await resolveFixturePxEntry(templateRoot);
});

interface Fixture {
  readonly root: string;
  readonly database: SqliteDatabaseAdapter;
  readonly store: SqliteMissionStore;
  readonly lifecycle: MissionLifecycleService;
}

/** A refined mission with checkpoint evidence: activatable and submittable. */
function seedMission(status: 'refined' | 'active' | 'review' | 'integration', review: Review | null): Mission {
  return fixtureMission(SLUG, { status, review, assignee: IMPLEMENTER });
}

async function openFixture(mission: Mission): Promise<Fixture> {
  const root = makeTempRoot();
  const database = new SqliteDatabaseAdapter();
  const databasePath = path.join(root, 'parallix.db');
  copyRepairSchema(databasePath);
  await database.open({ path: databasePath });
  const store = new SqliteMissionStore(database);
  await store.save(mission, null);
  return { root, database, store, lifecycle: new MissionLifecycleService(store) };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  try { await fixture.database.close(); }
  finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
}

async function missionStatus(fixture: Fixture): Promise<string | null> {
  const loaded = await fixture.store.load(missionId(SLUG));
  return loaded.kind === 'found' ? loaded.mission.status : null;
}

interface LaneEventRow {
  readonly from_status: string | null;
  readonly to_status: string;
  readonly trigger: string;
  readonly return_stage: string | null;
}

async function laneEvents(fixture: Fixture, slug = SLUG): Promise<readonly LaneEventRow[]> {
  return fixture.database.query<LaneEventRow>(
    'SELECT from_status, to_status, trigger, return_stage FROM board_lane_events WHERE mission_id = ? ORDER BY id',
    [slug],
  );
}

async function currentReviewOf(fixture: Fixture): Promise<Review> {
  const loaded = await fixture.store.load(missionId(SLUG));
  assert.equal(loaded.kind, 'found', 'the mission is recorded');
  const review = loaded.kind === 'found' ? loaded.mission.review : null;
  assert.ok(review, 'the mission carries a review');
  return review!;
}

/** A review whose current round was approved while the Mission is elsewhere — the TASK-2579 shape. */
function strandedApprovedReview(): Review {
  const round1 = startReview(
    { change: PULL_REQUEST, revision: changeRevision('rev-1') },
    REVIEWER,
    IMPLEMENTER,
    HANDOFF_AT,
    REVIEWER_ELIGIBILITY,
  );
  const withChanges = applyReviewerCommand(round1, {
    type: 'request-changes',
    decidedAt: CHANGES_REQUESTED_AT,
    comment: null,
    findings: [{ id: reviewFindingId('F1'), summary: 'Finding one', location: null }],
  });
  // The implementer resolution, the round-2 advance the loop opens, and the
  // round-2 approval that TASK-2579 recorded over an active Mission.
  const responded = applyImplementerCommand(withChanges, {
    type: 'submit-resolution',
    respondedAt: RESOLVED_AT,
    resolutions: [{ findingId: reviewFindingId('F1'), kind: 'fixed', evidence: 'fixed' }],
    resultingRevision: changeRevision('rev-2'),
  });
  const round2 = beginNextReviewRound(responded, REVIEWER, IMPLEMENTER, ROUND_2_AT, REVIEWER_ELIGIBILITY);
  return applyReviewerCommand(round2, {
    type: 'approve',
    decidedAt: APPROVED_AT,
    comment: null,
    source: { kind: 'local' },
  });
}

test('request-changes -> fixes -> re-review -> approve moves the Mission active -> review -> integration', async () => {
  const fixture = await openFixture(seedMission('refined', null));
  try {
    // 1. activate — the real lifecycle service.
    const activated = await fixture.lifecycle.activate({
      operationId: `activate-${SLUG}`,
      missionId: missionId(SLUG),
      capabilities: new Set(['mission:transition']),
      agent: IMPLEMENTER,
      occurredAt: ACTIVATE_AT,
    });
    assert.equal(activated.status, 'completed', `activate completes: ${activated.error?.message ?? ''}`);

    // 2. submit-for-review (round 1) — the handoff boundary.
    const round1 = startReview(
      { change: PULL_REQUEST, revision: changeRevision('rev-1') },
      REVIEWER,
      IMPLEMENTER,
      HANDOFF_AT,
      REVIEWER_ELIGIBILITY,
    );
    const submitted = await fixture.lifecycle.transition({
      operationId: `review-preparation-${SLUG}`,
      missionId: missionId(SLUG),
      capabilities: new Set(['mission:transition']),
      command: { type: 'submit-for-review', gatesPassed: true, review: round1, reviewerEligibility: REVIEWER_ELIGIBILITY },
      actor: REVIEWER,
      occurredAt: HANDOFF_AT,
      idempotencyKey: `review-preparation-${SLUG}`,
    });
    assert.equal(submitted.status, 'completed', `submit-for-review completes: ${submitted.error?.message ?? ''}`);
    assert.equal(await missionStatus(fixture), 'review', "the Mission is in review after review preparation");

    // 3. the reviewer requests changes — the review → active mirror boundary.
    const changes = await recordRequestedChanges(SLUG, {
      findings: [{ id: reviewFindingId('F1'), summary: 'Finding one', location: null }],
      comment: null,
      decidedAt: CHANGES_REQUESTED_AT,
    }, { missionStore: fixture.store, lifecycleService: fixture.lifecycle });
    assert.equal(changes.outcome, 'recorded', `request-changes records: ${changes.outcome === 'failed' ? changes.diagnostic : ''}`);
    assert.equal(await missionStatus(fixture), 'active', 'the request-changes boundary returns the Mission to active');

    // 4. the implementer resolves the finding — the round is ready for round 2.
    const resolved = await recordImplementerResolution(SLUG, {
      itemDispositions: [],
      evidence: 'Finding one fixed',
      resultingRevision: 'rev-2',
      respondedAt: RESOLVED_AT,
    }, { missionStore: fixture.store, lifecycleService: fixture.lifecycle });
    assert.equal(resolved.outcome, 'recorded', `implementer resolution records: ${resolved.outcome === 'failed' ? resolved.diagnostic : ''}`);

    // 5. Verified review preparation submits round 2 through the lifecycle boundary.
    const round2Open = await submitVerifiedRound2(fixture.lifecycle, await currentReviewOf(fixture));
    assert.equal(round2Open.status, 'completed', round2Open.error?.message ?? 'fixture review round submitted');

    // 6. the reviewer approves round 2 — the approval boundary.
    const approved = await recordApproval(SLUG, {
      comment: null,
      decidedAt: APPROVED_AT,
      source: { kind: 'local' },
    }, { missionStore: fixture.store, lifecycleService: fixture.lifecycle });
    assert.equal(approved.outcome, 'recorded', `approval records: ${approved.outcome === 'failed' ? approved.diagnostic : ''}`);

    // The authoritative Mission followed the whole conversation:
    // active -> review -> active -> review -> integration.
    assert.equal(
      await missionStatus(fixture),
      'integration',
      'the approved re-review lands the Mission in integration, not active',
    );
    const events = await laneEvents(fixture);
    const approveEvent = events.find((event) => event.from_status === 'review' && event.to_status === 'integration');
    assert.ok(approveEvent, `a review → integration lane event exists: ${JSON.stringify(events)}`);
    assert.equal(approveEvent!.trigger, 'approve', 'the integration lane event is the approval boundary');
  } finally {
    await closeFixture(fixture);
  }
});

test('approval cannot report success while the Mission is active (the TASK-2579 shape)', async () => {
  const fixture = await openFixture(seedMission('active', strandedApprovedReview()));
  try {
    const eventsBefore = await laneEvents(fixture);
    const result = await recordApproval(SLUG, {
      comment: null,
      decidedAt: APPROVED_AT,
      source: { kind: 'local' },
    }, { missionStore: fixture.store, lifecycleService: fixture.lifecycle });
    assert.equal(result.outcome, 'failed', 'the approval fails loudly from an active Mission');
    if (result.outcome === 'failed') {
      assert.match(result.diagnostic, /active/i, 'the diagnostic names the active Mission state');
    }
    assert.equal(await missionStatus(fixture), 'active', 'no partial transition: the Mission stays active');
    const eventsAfter = await laneEvents(fixture);
    assert.equal(eventsAfter.length, eventsBefore.length, 'no lane event is recorded for the rejected approval');
  } finally {
    await closeFixture(fixture);
  }
});

function submitVerifiedRound2(lifecycle: MissionLifecycleService, prior: Review) {
  const review = beginNextReviewRound(prior, REVIEWER, IMPLEMENTER, ROUND_2_AT, REVIEWER_ELIGIBILITY);
  return lifecycle.transition({
    operationId: `review-preparation-${SLUG}`, missionId: missionId(SLUG), capabilities: new Set(['mission:transition']),
    command: { type: 'submit-for-review', gatesPassed: true, review, reviewerEligibility: REVIEWER_ELIGIBILITY,
      preparedRevision: currentReviewRound(review).subject.revision },
    actor: REVIEWER, occurredAt: ROUND_2_AT,
  });
}

test('a review submission whose authoritative transition cannot commit stops the round', async () => {
  const readyForNextRound = (() => {
    const round1 = startReview(
      { change: PULL_REQUEST, revision: changeRevision('rev-1') },
      REVIEWER,
      IMPLEMENTER,
      HANDOFF_AT,
      REVIEWER_ELIGIBILITY,
    );
    const withChanges = applyReviewerCommand(round1, {
      type: 'request-changes',
      decidedAt: CHANGES_REQUESTED_AT,
      comment: null,
      findings: [{ id: reviewFindingId('F1'), summary: 'Finding one', location: null }],
    });
    return applyImplementerCommand(withChanges, {
      type: 'submit-resolution',
      respondedAt: RESOLVED_AT,
      resolutions: [{ findingId: reviewFindingId('F1'), kind: 'fixed', evidence: 'fixed' }],
      resultingRevision: changeRevision('rev-2'),
    });
  })();
  const fixture = await openFixture(seedMission('active', readyForNextRound));
  try {
    // The store accepts the round advance but refuses the lane transition:
    // the boundary must fail rather than open the round over an uncommitted
    // transition.
    const base = fixture.store;
    const refusingStore = ({
      load: (id: Parameters<typeof base.load>[0]) => base.load(id),
      save: (mission: Parameters<typeof base.save>[0], version: Parameters<typeof base.save>[1]) => base.save(mission, version),
      saveWithTransition: async (..._args: unknown[]): Promise<MissionVersion> => {
        throw new Error('lane event storage unavailable');
      },
    });
    const result = await submitVerifiedRound2(new MissionLifecycleService(refusingStore), readyForNextRound);
    assert.equal(result.status, 'failed', 'the boundary reports the failed authoritative transition');
    assert.match(result.error?.message ?? '', /lane event storage unavailable/i);
    // F8: a refused transition must not leave the advanced round persisted
    // over a still-active Mission — the round advance and the lane event
    // commit as one unit, so nothing landed before the failure.
    const readback = await refusingStore.load(missionId(SLUG));
    assert.equal(readback.kind, 'found');
    if (readback.kind === 'found') {
      assert.equal(readback.mission.status, 'active', 'the lane stays active when the transition cannot commit');
      assert.equal(readback.mission.review ? currentReviewRound(readback.mission.review).number : null, 1,
        'the round advance is not persisted without the lane event');
    }
  } finally {
    await closeFixture(fixture);
  }
});

test('approval replay emits no duplicate lane event', async () => {
  const fixture = await openFixture(seedMission('refined', null));
  try {
    const activated = await fixture.lifecycle.activate({
      operationId: `activate-${SLUG}`,
      missionId: missionId(SLUG),
      capabilities: new Set(['mission:transition']),
      agent: IMPLEMENTER,
      occurredAt: ACTIVATE_AT,
    });
    assert.equal(activated.status, 'completed');
    const round1 = startReview(
      { change: PULL_REQUEST, revision: changeRevision('rev-1') },
      REVIEWER,
      IMPLEMENTER,
      HANDOFF_AT,
      REVIEWER_ELIGIBILITY,
    );
    const submitted = await fixture.lifecycle.transition({
      operationId: `review-preparation-${SLUG}`,
      missionId: missionId(SLUG),
      capabilities: new Set(['mission:transition']),
      command: { type: 'submit-for-review', gatesPassed: true, review: round1, reviewerEligibility: REVIEWER_ELIGIBILITY },
      actor: REVIEWER,
      occurredAt: HANDOFF_AT,
      idempotencyKey: `review-preparation-${SLUG}`,
    });
    assert.equal(submitted.status, 'completed');

    const first = await recordApproval(SLUG, {
      comment: null,
      decidedAt: APPROVED_AT,
      source: { kind: 'local' },
    }, { missionStore: fixture.store, lifecycleService: fixture.lifecycle });
    assert.equal(first.outcome, 'recorded', `first approval records: ${first.outcome === 'failed' ? first.diagnostic : ''}`);
    assert.equal(await missionStatus(fixture), 'integration', 'the first approval integrates the Mission');

    const replay = await recordApproval(SLUG, {
      comment: null,
      decidedAt: APPROVED_AT,
      source: { kind: 'local' },
    }, { missionStore: fixture.store, lifecycleService: fixture.lifecycle });
    assert.notEqual(replay.outcome, 'failed', `a replayed approval is not a failure: ${replay.outcome === 'failed' ? replay.diagnostic : ''}`);

    const events = await laneEvents(fixture);
    const approveEvents = events.filter((event) => event.from_status === 'review' && event.to_status === 'integration');
    assert.equal(approveEvents.length, 1, `the replay records no second lane event: ${JSON.stringify(events)}`);
    assert.equal(await missionStatus(fixture), 'integration', 'the replay leaves the Mission in integration');
  } finally {
    await closeFixture(fixture);
  }
});

test('the unresolved-finding approve guard still rejects an approving round that has not finished fixing', async () => {
  const fixture = await openFixture(seedMission('review', applyReviewerCommand(
    startReview(
      { change: PULL_REQUEST, revision: changeRevision('rev-1') },
      REVIEWER,
      IMPLEMENTER,
      HANDOFF_AT,
      REVIEWER_ELIGIBILITY,
    ),
    {
      type: 'request-changes',
      decidedAt: CHANGES_REQUESTED_AT,
      comment: null,
      findings: [{ id: reviewFindingId('F1'), summary: 'Finding one', location: null }],
    },
  )));
  try {
    const result = await recordApproval(SLUG, {
      comment: null,
      decidedAt: APPROVED_AT,
      source: { kind: 'local' },
    }, { missionStore: fixture.store, lifecycleService: fixture.lifecycle });
    assert.equal(result.outcome, 'failed', 'an approving round still awaiting the implementer cannot be approved');
    if (result.outcome === 'failed') {
      assert.match(result.diagnostic, /awaiting-implementation/, 'the diagnostic names the blocked review status');
    }
    assert.equal(await missionStatus(fixture), 'review', 'the rejected approve leaves the Mission in review');
  } finally {
    await closeFixture(fixture);
  }
});

test('a failing review-state persist at the round-open boundary stops the round', async () => {
  const fixture = await openFixture(seedMission('refined', null));
  try {
    const activated = await fixture.lifecycle.activate({
      operationId: `activate-${SLUG}`,
      missionId: missionId(SLUG),
      capabilities: new Set(['mission:transition']),
      agent: IMPLEMENTER,
      occurredAt: ACTIVATE_AT,
    });
    assert.equal(activated.status, 'completed');
    const round1 = startReview(
      { change: PULL_REQUEST, revision: changeRevision('rev-1') },
      REVIEWER,
      IMPLEMENTER,
      HANDOFF_AT,
      REVIEWER_ELIGIBILITY,
    );
    const submitted = await fixture.lifecycle.transition({
      operationId: `review-preparation-${SLUG}`,
      missionId: missionId(SLUG),
      capabilities: new Set(['mission:transition']),
      command: { type: 'submit-for-review', gatesPassed: true, review: round1, reviewerEligibility: REVIEWER_ELIGIBILITY },
      actor: REVIEWER,
      occurredAt: HANDOFF_AT,
      idempotencyKey: `review-preparation-${SLUG}`,
    });
    assert.equal(submitted.status, 'completed');

    const state = new ReviewState(SLUG, {
      reviewer: REVIEWER,
      implementer: IMPLEMENTER,
      round: 1,
      startedAt: HANDOFF_AT,
    }, fixture.store);
    const failingWrite = async (..._args: Parameters<typeof writeReviewState>) => ({
      outcome: 'write-failed' as const,
      stage: 'write' as const,
      diagnostic: 'operator database write refused',
    });
    const result = await persistReviewingRound(SLUG, state, {
      worktree: fixture.root,
      log: () => undefined,
      error: () => undefined,
      writeReviewStateFn: failingWrite as typeof writeReviewState,
      missionStore: fixture.store,
    });
    assert.equal(result.ok, false, 'the boundary reports the persist failure instead of opening the round');
    if (!result.ok) {
      assert.match(result.diagnostic, /operator database write refused/, 'the diagnostic carries the persist failure');
    }
  } finally {
    await closeFixture(fixture);
  }
});
