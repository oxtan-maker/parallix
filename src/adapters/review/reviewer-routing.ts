import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { ReviewerRoutingPort } from '../../application/ports/review-round.js';
import { defaultIsAgentBlockedNow, eligibleAgentsForStep, selectAgent, workflowLauncherStatus } from '../agents/agents.js';
import { resolveConfiguredAgentRoute } from '../agents/launcher-selection.js';
import { buildAutonomousReviewMatrix, formatMatrixSummary } from '../agents/runtime-matrix.js';

/** One source of review launcher, runtime-block and selection facts for loops and explicit verdicts. */
export function reviewerRoutingPort(worktree: string, configuration?: ParallixConfiguration,
  launcherStatus?: ReviewerRoutingPort['launcherStatus']): ReviewerRoutingPort {
  return {
    eligibleFamilies: () => eligibleAgentsForStep('review', { worktree, configuration }),
    isBlocked: agent => {
      const { blockRoute } = resolveConfiguredAgentRoute(agent, worktree, configuration);
      return defaultIsAgentBlockedNow(agent, configuration, blockRoute, worktree);
    },
    launcherStatus: launcherStatus ?? (agent => {
      const status = workflowLauncherStatus(agent, worktree, configuration);
      return status.supported ? status : { ...status, detail: [status.detail, status.health, status.reason].filter(Boolean).join(' - ') };
    }),
    nominate: excluded => selectAgent('review', { exclude: new Set(excluded), worktree, configuration, launcherStatus }),
    runtimeMatrix: () => formatMatrixSummary(buildAutonomousReviewMatrix()),
  };
}
