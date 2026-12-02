import type { IntegrationMissionServices } from '../ports/integration-records.js';
import * as fmt from '../presentation/cli-format.js';
import { missionId } from '../../domain/mission.js';
import type { IntegrateLandingPort } from '../ports/integrate-workflow.js';

type CloseoutPort = Pick<IntegrateLandingPort,
  'createAbort' | 'persistLandedIntegrationOrAbort' | 'recordPostIntegrationStatsOrAbort'
  | 'updateGraphifyRepository' | 'cleanupMissionWorktree' | 'runPostIntegrateHookOrAbort' | 'closeLandedIntegrationOrAbort'>;

const CLOSEOUT_STEP = 'integration.closeout-step-completed';
type CloseoutStep = 'stats' | 'post-integrate-hook' | 'graphify';

async function closeoutSteps(services: IntegrationMissionServices, id: ReturnType<typeof missionId>,
  repositoryId: string | undefined, baseBranch: string, landedCommit: string) {
  const history = services.operationalHistory;
  const rows = await history?.loadAllByTypeForMission?.(CLOSEOUT_STEP, id) ?? [];
  return async (step: CloseoutStep, effect: () => unknown) => {
    const data = JSON.stringify({ missionId: id, repositoryId, baseBranch, landedCommit, step });
    if (rows.some(row => row.eventData === data)) { return; }
    await effect();
    await history?.append?.(CLOSEOUT_STEP, data);
  };
}

/** Finish a commit already landed on the base branch, for both normal and resumed runs. */
export async function completeLandedCloseout(options: {
  slug: string;
  landedCommit: string;
  missionServices: IntegrationMissionServices;
  baseWorktree: string;
  baseBranch: string;
  variant: string;
  landing: CloseoutPort;
  afterCleanup?: () => void;
  legacyClosedRecovery?: { skipStats: boolean };
  landedRecovery?: boolean;
}): Promise<void> {
  const { slug, landedCommit, missionServices, baseWorktree, baseBranch, variant, landing, afterCleanup, legacyClosedRecovery, landedRecovery } = options;
  // `done` with no `closedAt` is the durable marker that the payload already
  // landed and its delivery transition committed.  Retrying closeout must not
  // try to decide that transition a second time: the remaining effects are
  // statistics, cleanup, the hook, and administrative closure.  A fully
  // closed Mission is an idempotent no-op, including when callers explicitly
  // request recovery after a successful cleanup.
  const beforeCloseout = await missionServices.store.load(missionId(slug));
  if (beforeCloseout.kind === 'found' && typeof beforeCloseout.mission.closedAt === 'string' && !legacyClosedRecovery) { return; }
  if (beforeCloseout.kind !== 'found' || beforeCloseout.mission.status !== 'done') {
    await landing.persistLandedIntegrationOrAbort(slug, landedCommit, missionServices, { rootDir: baseWorktree, ...(landedRecovery ? { landedRecovery: true } : {}) });
  }
  // Keep the hook before cleanup, which can fail on user changes. The same
  // landed SHA can resume cleanup using receipts for the completed effects.
  const step = await closeoutSteps(missionServices, missionId(slug),
    beforeCloseout.kind === 'found' ? beforeCloseout.mission.repositoryId : undefined, baseBranch, landedCommit);
  if (!legacyClosedRecovery?.skipStats) {
    await step('stats', () => landing.recordPostIntegrationStatsOrAbort(slug, {
      rootDir: baseWorktree, missionStore: missionServices.store,
      ...(missionServices.readStatsMissionFlow ? { readMissionFlow: missionServices.readStatsMissionFlow } : {}),
    }));
  }
  // The landed payload is now durable, and this hook rebuilds and installs the
  // repository's local px. It must not be contingent on cleanup: cleanup only
  // removes delivery artifacts, while an integration that has already landed
  // must still refresh the CLI even if those artifacts cannot be removed.
  await step('post-integrate-hook', async () => {
    await landing.runPostIntegrateHookOrAbort(slug, { baseWorktree, baseBranch, variant });
  });
  // Installed Graphify hooks are detached and skip linked worktrees; neither
  // establishes completion against this final landed tree. No hook-presence
  // heuristic can safely suppress the documented post-merge operation.
  await step('graphify', async () => {
    try { await landing.updateGraphifyRepository(baseWorktree); }
    catch (error: unknown) {
      fmt.log.warn(`Graphify update could not complete: ${error instanceof Error ? error.message : String(error)}. Continuing closeout.`);
    }
  });
  if (!landing.cleanupMissionWorktree(slug)) {
    const reason = `Mission worktree cleanup failed for ${slug}.`;
    fmt.log.fail(reason);
    throw landing.createAbort(reason);
  }
  fmt.log.pass('Mission worktree cleaned up.');
  afterCleanup?.();
  await landing.closeLandedIntegrationOrAbort(slug, landedCommit, missionServices);
}
