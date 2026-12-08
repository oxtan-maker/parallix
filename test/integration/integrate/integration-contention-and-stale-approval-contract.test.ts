// px-0099 regression: recovering integration after shared-base contention and a stale approval.
//
// Three linked failures of the integration landing path, locked here at the port seams
// the production workflow binds (same injection style as the integrate contract suites):
//   (a) shared-base contention: two approved missions race for one receiving base; the
//       second integration's base-mutation claim is refused while the peer lands. The
//       retry loop in runIntegration must wait and re-claim instead of exiting fatally,
//       then check the current candidate and land once. Case (a) is red on parent behavior:
//       the parent's withBaseMutation throw escapes the retry loop and fails the run.
//   (b) base advance + stale approval: while the second integration waits, the peer's
//       landing moves the base; after the rebase the recorded approval no longer covers
//       the candidate. Integration must stop without landing, name `px review`, and the
//       board must expose an admitted fresh-review action for the integration lane so the
//       operator is not stuck. Red on parent for both halves: fatal contention error, and
//       a disabled Review command.
//   (c) proven interrupted landing: the mission's squash is already on the receiving base
//       but the aggregate is stranded short of `done` (the TASK-2517 shape without the
//       --recover-landed flag). A plain retry must complete closeout through the landed
//       recovery owner without a second landing; an unproven lane keeps the review handoff.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createIntegrateWorkflow } from '../../../src/application/integrate-workflow.js';
import { availableBoardCommands } from '../../../src/application/projections/mission-board.js';
import { stubIntegrateWorkflowPorts } from '../../helpers/stub-integrate-workflow-ports.js';
import { integrationServices } from '../../helpers/stub-integration-services.js';
import { rebaseWorkflowFixture } from '../../helpers/rebase-workflow-fixture.js';
import { fixtureMission } from '../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionLabels } from '../../../src/domain/mission.js';
import {
  ConfiguredReviewerEligibility, applyReviewerCommand, changeRevision, currentReviewRound, startReview,
} from '../../../src/domain/review.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';

const BASE_WORKTREE = '/fixture/main';
const REVIEWED_REVISION = 'a1'.repeat(20);
const LANDED_SHA = 'le'.repeat(20);
const SQUASH_ON_BASE = 'sq'.repeat(20);
const BASE_TIP = 'ba'.repeat(20);
const SUPERSEDED_BY = 'f0'.repeat(20);

interface Effects {
  claimAttempts: number;
  claimsGranted: number;
  released: number;
  commits: string[][];
  probeMerges: number;
  persisted: Array<string | undefined>;
  closed: string[];
  stats: number;
  hooks: number;
  graphify: number;
  cleaned: number;
  transitions: string[];
  exits: number[];
}

function freshEffects(): Effects {
  return { claimAttempts: 0, claimsGranted: 0, released: 0, commits: [], probeMerges: 0,
    persisted: [], closed: [], stats: 0, hooks: 0, graphify: 0, cleaned: 0, transitions: [], exits: [] };
}

/** A reviewed Mission whose approval names `revision` exactly, in the requested lane. */
function reviewedMission(slug: string, status: 'integration' | 'review', revision: string) {
  const reviewer = agentFamily('configured-reviewer');
  const implementer = agentFamily('configured-implementer');
  const review = applyReviewerCommand(
    startReview(
      { change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' }, revision: changeRevision(revision) },
      reviewer, implementer, '2026-12-01T10:00:00Z',
      ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' }),
    ),
    { type: 'approve', revision: changeRevision(revision), decidedAt: '2026-12-01T10:30:00Z', comment: null, source: { kind: 'local' } },
  );
  return fixtureMission(slug, {
    status, rawStatus: status, labels: missionLabels(['user_value']), assignee: implementer, review, closedAt: null,
  });
}

interface HarnessOptions {
  /** Base-mutation claims refused before the peer releases (shared-base contention). */
  claimRefusals?: number;
  /** Runs at each refusal; stands in for the peer's landing settling during the wait. */
  onRefusal?: (effects: Effects) => void;
  /** Squash proof `findLandedSquashOnBaseBranch` reports for this mission. */
  squashOnBase?: string | null;
  mission?: ReturnType<typeof reviewedMission>;
  logs?: string[];
}

function staleCoverage() {
  return { kind: 'stale' as const, round: 1, approvedRevision: changeRevision(REVIEWED_REVISION),
    landedRevision: changeRevision(SUPERSEDED_BY), recorded: null };
}

/**
 * Drives the real `px integrate` workflow through injected ports: Git answers the
 * probes this path makes, every lifecycle/closeout boundary records into `effects`,
 * and nothing outside the process is touched.
 */
function contentionHarness(slug: string, options: HarnessOptions = {}) {
  const effects = freshEffects();
  const execution = missionExecutionContext({ missionId: slug, missionWorktree: `/fixture/${slug}`, baseWorktree: BASE_WORKTREE });
  const branch = `mission/${slug}`;
  let mission = options.mission ?? reviewedMission(slug, 'integration', REVIEWED_REVISION);
  const gitState = {
    landedSh: null as string | null,
    coverage: null as ReturnType<typeof staleCoverage> | null,
    baseAdvanced: false,
  };
  const claims = { remaining: options.claimRefusals ?? 0 };

  const ok = (stdout = '') => ({ signal: null, status: 0, stdout, stderr: '' });
  const git = (args: string[]) => {
    const joined = args.join(' ');
    if (joined.includes('commit --only')) { effects.commits.push(args); gitState.landedSh = LANDED_SHA; return ok(); }
    if (joined.includes('merge --no-commit')) { effects.probeMerges += 1; return ok(); }
    if (joined.includes('branch --show-current')) { return ok('main\n'); }
    if (joined.includes('status --porcelain')) { return ok(); }
    if (joined.includes('cat-file')) { return ok(); }
    if (joined.includes('--is-ancestor')) { return ok(); }
    if (joined.includes('merge-tree')) { return ok(); }
    if (joined.includes('merge-base')) { return ok(gitState.baseAdvanced ? `${SUPERSEDED_BY}\n` : `${BASE_TIP}\n`); }
    if (joined.includes('rev-parse')) {
      if (joined.endsWith('HEAD')) { return ok(`${gitState.landedSh ?? REVIEWED_REVISION}\n`); }
      if (joined.includes(branch)) { return ok(`${REVIEWED_REVISION}\n`); }
      return ok(`${BASE_TIP}\n`);
    }
    return ok();
  };

  const ports = stubIntegrateWorkflowPorts({
    process: {
      terminate: code => { effects.exits.push(code); },
      cwd: () => BASE_WORKTREE,
      chdir: () => {},
      claimIntegration: async () => async () => {},
      claimBaseMutation: async () => {
        effects.claimAttempts += 1;
        if (claims.remaining > 0) { claims.remaining -= 1; options.onRefusal?.(effects); return null; }
        effects.claimsGranted += 1;
        return async () => { effects.released += 1; };
      },
    },
    missionContext: { resolve: () => ({ ok: true as const, context: execution }) },
    missionPaths: {
      inferSlug: (explicit?: string) => explicit ?? null,
      findMissionDir: () => `/fixture/missions/${slug}`,
      findMissionArea: () => 'all',
      missionBranchName: () => branch,
      conventionalWorktreePath: () => `/fixture/${slug}`,
      getPrimaryBranch: () => 'main',
      softResetTrailingBacklogNoise: () => false,
    },
    productConfig: { isForgejoReviewEnabled: () => false },
    review: { readReviewState: () => null },
    stateMap: { toVirtual: () => undefined, toActual: () => null },
    backlog: { classificationFromLabels: () => 'user_value', classificationLabels: () => ['ai_sdlc', 'user_value', 'unknown'], checkBacklogIntegrity: () => [] },
    git: { git, getCurrentBranch: () => branch, detectRebaseState: () => ({ inProgress: false, unmergedFiles: [] }) },
    gates: {
      loadPhaseGates: () => [],
      loadRequirePreIntegration: () => false,
      captureFinalIntegrationTree: () => ({ ok: true as const, rootDir: `/fixture/${slug}`, commit: REVIEWED_REVISION }),
      resolveIntegrationVerificationWorktree: () => `/fixture/${slug}`,
      approvalCoverage: () => gitState.coverage,
    },
    checkout: {
      findLandedSquashOnBaseBranch: () => options.squashOnBase ?? null,
      stashMainCheckoutIfNeeded: () => null,
      getUnresolvedIndexConflicts: () => ({ ok: true as const, files: [] }),
    },
    fileSystem: { existsSync: () => false, isSymbolicLink: () => false },
    rebase: {
      createRebaseWorkflowPort: (portOptions: { exitFn: (code: number) => void }) => rebaseWorkflowFixture({
        git, detectRebaseState: () => ({ inProgress: false, unmergedFiles: [] }), getCurrentBranch: () => branch,
        cwd: () => BASE_WORKTREE, inferSlug: (explicit?: string) => explicit ?? null, findMissionDir: () => null,
        conventionalWorktreePath: () => `/fixture/${slug}`, missionBranchName: () => branch,
        missionConflictPathPrefix: () => `missions/${slug}/`,
        resolveExecutionContext: (id: string, root: string) => ({ ok: true as const, context: missionExecutionContext({ missionId: id, baseWorktree: root }) }),
        readReviewState: async () => null, resolveTaskFile: () => ({ ok: false as const, matches: [], reason: 'none' }),
        newRebaseObservationId: () => 'px-0099-rebase', observeRebase: async () => {},
        exit: portOptions.exitFn,
      }),
    },
    landing: {
      createAbort: (reason?: string) => Object.assign(new Error(reason ?? 'IntegrationAbort'), { name: 'IntegrationAbort' }),
      isAbort: (error: unknown) => error instanceof Error && error.name === 'IntegrationAbort',
      classifyHookFailure: () => ({ isHookFailure: false, hookType: null }),
      runPreCommitHookOrAbort: () => ({}),
      persistLandedIntegrationOrAbort: async (_id: string, commit?: string) => { effects.persisted.push(commit); },
      recordPostIntegrationStatsOrAbort: async () => { effects.stats += 1; },
      closeLandedIntegrationOrAbort: async (id: string, commit: string) => {
        effects.closed.push(`${id}:${commit}`);
        mission = { ...mission, status: 'done', closedAt: '2026-12-02T10:00:00Z' };
      },
      cleanupMissionWorktree: () => { effects.cleaned += 1; return true; },
      runPostIntegrateHookOrAbort: () => { effects.hooks += 1; },
      updateGraphifyRepository: () => { effects.graphify += 1; },
    },
  });

  const services = integrationServices({
    store: {
      load: async () => ({ kind: 'found' as const, mission, version: missionVersion(1) }),
      save: async () => missionVersion(2),
      findTransitions: async () => [],
    },
    lifecycle: {
      transition: async (request: { command: { type: string } }) => {
        effects.transitions.push(request.command.type);
        if (request.command.type === 'approve') { mission = { ...mission, status: 'integration', closedAt: null }; }
        return { durableEvidence: [], status: 'completed' as const };
      },
    },
    integration: { decideIntegration: async () => ({ durableEvidence: [], status: 'completed' as const }), close: async () => ({ durableEvidence: [], status: 'completed' as const }) },
    operationalHistory: {
      recordIntegrationValidation: async () => {},
      loadAllByTypeForMission: async () => [],
      append: async () => {},
    },
  });

  const previousLogger = setLogger({ log: message => { options.logs?.push(String(message)); }, error: message => { options.logs?.push(String(message)); } });
  const run = async () => {
    try {
      return await createIntegrateWorkflow(ports).integrate([slug], {
        missionServicesFn: async () => services,
        exitFn: code => { effects.exits.push(code); },
      });
    } finally { setLogger(previousLogger); }
  };
  return { effects, run, gitState };
}

test('shared-base contention retries after the peer releases instead of exiting fatally (px-0099)', async () => {
  const logs: string[] = [];
  const harness = contentionHarness('px-9001', {
    claimRefusals: 1,
    logs,
  });

  const result = await harness.run();
  const diagnostics = `logs:\n${logs.join('\n')}`;

  assert.deepEqual(result, { exitCode: 0 }, `a transient base-mutation contention error never ends the run fatally: ${diagnostics}`);
  assert.deepEqual(harness.effects.exits, [0], 'the run reports its terminal exit through the composition seam');
  assert.ok(harness.effects.claimAttempts >= 2, `the refused claim is retried after the peer releases (attempts: ${harness.effects.claimAttempts})`);
  assert.equal(harness.effects.claimsGranted, 1);
  assert.equal(harness.effects.released, 1, 'the granted claim is released back to the base');
  assert.equal(harness.effects.commits.length, 1, 'the candidate lands exactly once');
  assert.deepEqual(harness.effects.persisted, [LANDED_SHA], 'closeout persists the landed commit');
  assert.deepEqual(harness.effects.closed, ['px-9001:' + LANDED_SHA], 'closeout closes the mission once');
  assert.equal(harness.effects.probeMerges, 1, 'the probe merge runs for the single landing');
});

test('a base advance under a stale approval stops without landing and names px review (px-0099)', async () => {
  const logs: string[] = [];
  const harness = contentionHarness('px-9002', {
    claimRefusals: 1,
    onRefusal: () => {
      // During the wait the peer lands and moves the base; the rebase records that the
      // standing approval no longer covers the candidate.
      harness.gitState.baseAdvanced = true;
      harness.gitState.coverage = staleCoverage();
    },
    logs,
  });

  const result = await harness.run();
  const diagnostics = `logs:\n${logs.join('\n')}`;

  assert.equal(result?.exitCode, 1, `the run stops for the operator instead of landing a stale candidate: ${diagnostics}`);
  assert.match(logs.join('\n'), /px review px-9002/, 'the refusal names the admitted recovery action');
  assert.match(logs.join('\n'), /no longer what the branch would land/, 'the refusal reports the staleness fact');
  assert.doesNotMatch(logs.join('\n'), /Another integration/, 'contention is retried, not reported as the failure');
  assert.ok(harness.effects.claimAttempts >= 2, 'the refused claim was retried before the stale candidate stopped the run');
  assert.equal(harness.effects.commits.length, 0, 'nothing lands while the approval is stale');
  assert.deepEqual(harness.effects.persisted, [], 'no closeout effect without a landing');
});

test('the board exposes an admitted fresh review for a stale approval in the integration lane (px-0099)', () => {
  const mission = reviewedMission('px-9005', 'integration', REVIEWED_REVISION);
  const facts = {
    reviewApproval: { subject: currentReviewRound(mission.review!).subject, approvedAt: '2026-12-01T10:30:00Z' },
    latestGate: 'passed' as const,
    approvalCoverage: staleCoverage(),
  };
  const commands = availableBoardCommands(mission, facts);
  const review = commands.find(command => command.command === 'review');
  assert.ok(review, 'the board projects a review action for the integration lane');
  assert.equal(review.enabled, true, 'a rebase-induced stale approval admits the fresh-review recovery action');
  assert.equal(review.reason, null);

  const covering = availableBoardCommands(mission, { ...facts, approvalCoverage: { kind: 'covers', round: 1, approvedRevision: changeRevision(REVIEWED_REVISION) } });
  assert.equal(covering.find(command => command.command === 'review')?.enabled, false,
    'a current approval leaves the integration lane on its normal actions');
});

test('a proven interrupted landing completes closeout through a plain retry (px-0099)', async () => {
  const logs: string[] = [];
  const harness = contentionHarness('px-9003', {
    // The squash is already proven on the receiving base; the aggregate is stranded
    // short of done (the interrupted-landing shape TASK-2517 recovers only via --recover-landed).
    mission: reviewedMission('px-9003', 'review', REVIEWED_REVISION),
    squashOnBase: SQUASH_ON_BASE,
    logs,
  });

  const result = await harness.run();
  const diagnostics = `logs:\n${logs.join('\n')}`;

  assert.deepEqual(result, { exitCode: 0 }, `a plain retry completes the stranded closeout: ${diagnostics}`);
  assert.equal(harness.effects.claimAttempts, 0, 'closeout performs no landing, so it never claims the base checkout');
  assert.equal(harness.effects.commits.length, 0, 'the interrupted landing is not repeated');
  assert.equal(harness.effects.probeMerges, 0, 'no probe merge reruns for a delivered payload');
  assert.deepEqual(harness.effects.persisted, [SQUASH_ON_BASE], 'closeout persists the proven landed commit');
  assert.deepEqual(harness.effects.closed, ['px-9003:' + SQUASH_ON_BASE], 'the mission closes on the proven commit');
  assert.deepEqual(harness.effects.transitions, ['approve'], 'the stranded review lane is restored through the authoritative approval transition');
  assert.equal(harness.effects.stats, 1);
  assert.equal(harness.effects.hooks, 1);
  assert.equal(harness.effects.cleaned, 1);
});

test('an unproven stranded lane keeps the review handoff instead of closing (px-0099)', async () => {
  const logs: string[] = [];
  const harness = contentionHarness('px-9004', {
    mission: reviewedMission('px-9004', 'review', REVIEWED_REVISION),
    squashOnBase: null,
    logs,
  });

  const result = await harness.run();

  assert.notEqual(result?.exitCode, 0, 'without a proven landing there is nothing to close out');
  assert.deepEqual(harness.effects.persisted, [], 'no delivery is persisted for an unlanded mission');
  assert.deepEqual(harness.effects.closed, [], 'the mission is not closed without a proven landing');
  assert.equal(harness.effects.commits.length, 0, 'the run stops before landing a stranded candidate');
});

test('contention retry leaves unexercised bounce, forgejo and lifecycle boundaries untouched (px-0099)', async () => {
  // The stub ports throw on any boundary a case does not exercise, so a completed
  // run proves the retried landing stayed inside the admitted integration path.
  const logs: string[] = [];
  const harness = contentionHarness('px-9006', { claimRefusals: 1, logs });
  const result = await harness.run();
  assert.deepEqual(result, { exitCode: 0 }, `retry recovers the run:\n${logs.join('\n')}`);
  assert.equal(harness.effects.transitions.length, 0, 'an integration-lane landing runs no lifecycle transition');
});