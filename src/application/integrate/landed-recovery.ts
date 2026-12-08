import type { MissionLoadResult } from '../domain-ports.js';
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import type { IntegrationRecoveryContext } from './recovery.js';
// TASK-2517 CP-3: close a mission whose squash already landed on the base branch
// but whose aggregate is stranded in `active`/`review`.
//
// The `px recover <slug>` command reconciles the Backlog task vs. the mission
// aggregate split; it never closes a stranded mission to `done`. This is the
// complementary closeout: the payload is already delivered, so there is no
// remote effect left to perform — recover the lane through the authoritative
// recovery that owns the timestamps, close it to `done`, and remove the
// worktree and local branch. Every effect is a tested integration port, so the
// closeout performs zero new remote side effects.
import * as fmt from '../presentation/cli-format.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { reviewStatus } from '../../domain/review.js';
import type { IntegrateLandingPort, IntegrateCheckoutPort } from '../ports/integrate-workflow.js';
import type { LiveMissionExecutionContextResolution } from '../ports/mission-execution-context.js';
import { completeLandedCloseout } from './landed-closeout.js';

/** Pre-integration lanes where an interrupted landing can strand a delivered payload short of done. */
const STRANDED_PRE_INTEGRATION_LANES: readonly Mission['status'][] = ['active', 'review'];

/**
 * px-0099: whether a plain `px integrate` retry completes through the landed closeout
 * owner instead of re-admission: the Mission is stranded short of `done` in a
 * pre-integration lane while the receiving base already carries its squash. The proof
 * is the same detector `--recover-landed` uses, so closeout never runs without a
 * proven landing and a second landing is never required for a delivered payload.
 * With a live review provider the strand keeps completing through the landing resume
 * that also finishes the remote publication (TASK-2520); a providerless repository
 * has no publication left, and there the proof is the only admitted forward action.
 */
export function provesStrandedInterruptedLanding(slug: string, mission: Mission,
  execution: { readonly baseWorktree: string; readonly baseBranch: string; readonly missionBranch: string },
  findSquashCommit: IntegrateCheckoutPort['findLandedSquashOnBaseBranch'], reviewProviderEnabled: () => boolean): boolean {
  if (!STRANDED_PRE_INTEGRATION_LANES.includes(mission.status)) { return false; }
  if (reviewProviderEnabled()) { return false; }
  return findSquashCommit(execution.baseWorktree, slug, { baseBranch: execution.baseBranch, missionBranch: execution.missionBranch }) !== null;
}

/** The integration decision already records its landed SHA in the lane-event key. */
export async function recordedLandedCommit(slug: string, store: IntegrationMissionServices['store']): Promise<string | null> {
  const events = await store.findTransitions?.(missionId(slug)) ?? [];
  const prefix = `integrate:${slug}:`;
  const key = events.findLast(event => event.trigger === 'integrate' && event.toStatus === 'done'
    && event.idempotencyKey?.startsWith(prefix))?.idempotencyKey;
  const revision = key?.slice(prefix.length);
  return revision && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision) ? revision : null;
}

/** @param {string[]} messages */
function fail(createAbort: () => Error, ...messages: string[]): never {
  messages.forEach((message) => fmt.log.fail(message));
  throw createAbort();
}

function closedRecoveryEvidence(slug: string, closedAt: string | null, rootDir: string,
  createAbort: () => Error, hasIntegrationMeasurement?: (slug: string, rootDir: string) => boolean,
  hasCleanupArtifacts?: (slug: string, rootDir: string) => boolean): 'finished' | { skipStats: boolean } | undefined {
  if (typeof closedAt !== 'string') { return undefined; }
  const measured = hasIntegrationMeasurement?.(slug, rootDir) ?? false;
  if (hasCleanupArtifacts?.(slug, rootDir)) { return { skipStats: measured }; }
  if (measured) { return 'finished'; }
  if (hasCleanupArtifacts) {
    fail(createAbort, `Mission ${slug} is closed with no cleanup artifacts but lacks integration statistics; recovery cannot prove whether its post-integrate hook ran.`);
  }
  return undefined;
}

function needsLandedReconciliation(mission: Extract<MissionLoadResult, { kind: 'found' }>['mission']): boolean {
  return (mission.status === 'active' || mission.status === 'review')
    && (!mission.review || reviewStatus(mission.review) !== 'approved');
}

async function restoreApprovedLaneIfRequired(
  reconcileLanded: boolean,
  slug: string,
  missionServices: IntegrationMissionServices,
  missionLoad: Extract<MissionLoadResult, { kind: 'found' }>,
  recoverMissionForIntegration: (_context: IntegrationRecoveryContext, _opts: { missionServices: IntegrationMissionServices; missionLoad: MissionLoadResult }) => Promise<{ status: string }>,
  createAbort: () => Error,
  liveExecutionContext: LiveMissionExecutionContextResolution,
): Promise<void> {
  if (reconcileLanded) { return; }
  // A landed Mission reaches here only with a decided Review (or an already
  // promoted lane), so this recovery replays no mission-checkout mutation and a
  // closeout that already removed the checkout stays recoverable. The one branch
  // that would replay review preparation stops on its own typed failure inside
  // the recovery owner (TASK-2850 F2).
  const context = {
    slug,
    approval: { ok: true, providerDisabled: true },
    missionStatus: undefined,
    ...(liveExecutionContext.ok ? { executionContext: liveExecutionContext.context } : {}),
  };
  const restored = await recoverMissionForIntegration(context, { missionServices, missionLoad });
  if (restored.status !== 'integration' && restored.status !== 'done') {
    fail(
      createAbort,
      `Mission ${slug} is ${restored.status}; integration requires an authoritative approved Review before closeout.`,
    );
  }
}

export async function recoverLandedIntegration(
  slug: string,
  missionServices: IntegrationMissionServices,
  rootDir: string,
  {
    findSquashCommit,
    recoverMissionForIntegration,
    persistLandedIntegrationOrAbort,
    recordPostIntegrationStatsOrAbort,
    closeLandedIntegrationOrAbort,
    cleanupMissionWorktree,
    runPostIntegrateHookOrAbort,
    updateGraphifyRepository,
    createAbort,
    baseBranch,
    requireRecordedDelivery,
    hasIntegrationMeasurement,
    hasCleanupArtifacts,
    liveExecutionContext,
  }: {
    findSquashCommit: IntegrateCheckoutPort['findLandedSquashOnBaseBranch'];
    recoverMissionForIntegration: (_context: IntegrationRecoveryContext, _opts: { missionServices: IntegrationMissionServices; missionLoad: MissionLoadResult }) => Promise<{ status: string }>;
    persistLandedIntegrationOrAbort: IntegrateLandingPort['persistLandedIntegrationOrAbort'];
    recordPostIntegrationStatsOrAbort: IntegrateLandingPort['recordPostIntegrationStatsOrAbort'];
    closeLandedIntegrationOrAbort: IntegrateLandingPort['closeLandedIntegrationOrAbort'];
    cleanupMissionWorktree: IntegrateLandingPort['cleanupMissionWorktree'];
    runPostIntegrateHookOrAbort: IntegrateLandingPort['runPostIntegrateHookOrAbort'];
    updateGraphifyRepository: IntegrateLandingPort['updateGraphifyRepository'];
    createAbort: () => Error;
    baseBranch: string;
    /** Plain retries require SQLite's delivery identity before skipping landing admission. */
    requireRecordedDelivery?: boolean;
    hasIntegrationMeasurement?: (_slug: string, _rootDir: string) => boolean;
    hasCleanupArtifacts?: (_slug: string, _rootDir: string) => boolean;
    /** Resolved live checkout for the Mission; the lane restore is a mutation. */
    liveExecutionContext: LiveMissionExecutionContextResolution;
  },
): Promise<void> {
  const missionLoad = await missionServices.store.load(missionId(slug));
  if (missionLoad.kind !== 'found') {
    fail(createAbort, `Mission ${missionId(slug)} is unavailable for closeout.`);
  }
  const recorded = missionLoad.mission.status === 'done' ? await recordedLandedCommit(slug, missionServices.store) : null;
  if (requireRecordedDelivery && !recorded) {
    fail(createAbort, `Mission ${slug} has no recorded delivery commit. Inspect its landing, then use px integrate ${slug} --recover-landed for legacy closeout.`);
  }
  const landedCommit = findSquashCommit(rootDir, slug, recorded ? { baseBranch, recordedCommit: recorded } : undefined);
  if (!landedCommit) {
    fail(createAbort, `No landed squash commit found for ${slug}; nothing to recover.`);
  }
  const legacyClosedRecovery = closedRecoveryEvidence(slug, missionLoad.mission.closedAt, rootDir, createAbort, hasIntegrationMeasurement, hasCleanupArtifacts);
  if (legacyClosedRecovery === 'finished') { return; }
  const strandedWithoutCurrentApproval = needsLandedReconciliation(missionLoad.mission);
  // A current approval still recovers through the normal lifecycle owner. A
  // later orphaned round cannot undo an already-landed Git fact, so the typed
  // integration decision below reconciles that stranded lane instead.
  await restoreApprovedLaneIfRequired(strandedWithoutCurrentApproval, slug, missionServices, missionLoad, recoverMissionForIntegration, createAbort, liveExecutionContext);
  await completeLandedCloseout({
    slug, landedCommit, missionServices, baseWorktree: rootDir, baseBranch, variant: 'variant-b-resumed',
    ...(strandedWithoutCurrentApproval ? { landedRecovery: true } : {}),
    legacyClosedRecovery,
    landing: {
      createAbort, persistLandedIntegrationOrAbort, recordPostIntegrationStatsOrAbort,
      cleanupMissionWorktree, runPostIntegrateHookOrAbort, updateGraphifyRepository, closeLandedIntegrationOrAbort,
    },
  });
}
