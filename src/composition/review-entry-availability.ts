import type { createLauncherProbe, LauncherProbeResult } from '../adapters/agents/launcher-availability.js';
import { git, type GitReader } from '../adapters/git/git.js';
import { createGitChangeIdentity } from '../adapters/git/change-identity.js';
import { isProviderEnabled } from '../adapters/review/review-adapter.js';
import { reviewerRoutingPort } from '../adapters/review/reviewer-routing.js';
import { retainedFailureReader } from '../adapters/review/retained-repair.js';
import { reviewEntryBlock, type ReviewEntryBlockReader } from '../application/review-entry-availability.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { ChangeIdentityPort } from '../application/approval-coverage.js';
import { agentFamily } from '../domain/agents.js';
import type { Mission, MissionId } from '../domain/mission.js';
import type { WorkflowOperation } from '../domain/workflow-operation.js';

interface ReviewEntryAvailabilityOptions {
  readonly configuration?: ParallixConfiguration;
  readonly gitFn?: GitReader;
  readonly headForWorktree?: (_worktree: string) => string | null;
  readonly changeIdentityForMission?: (_id: MissionId) => ChangeIdentityPort;
  readonly launcherProbe?: ReturnType<typeof createLauncherProbe>;
  readonly freshLauncher?: boolean;
}

export function bindBoardReviewEntryAvailability(worktreeFor: (_id: MissionId) => string | null,
  options: Omit<ReviewEntryAvailabilityOptions, 'freshLauncher'>) {
  const cached = bindReviewEntryAvailability(worktreeFor, options);
  const { configuration, gitFn, launcherProbe } = options;
  const fresh = bindReviewEntryAvailability(worktreeFor, { configuration, gitFn, launcherProbe, freshLauncher: true });
  return (mission: Mission, readFresh: boolean, operation?: WorkflowOperation | null) => {
    // A worker can refuse after admission has refreshed health in the Board process.
    const settledAt = operation?.command === 'review:submit' && operation.phase === 'blocked'
      && operation.owner && !operation.providerStarted ? Date.parse(operation.updatedAt) : undefined;
    return (readFresh ? fresh : cached)(mission, { observedNoEarlierThanMs: settledAt });
  };
}

export function bindReviewEntryAvailability(worktreeFor: (_id: MissionId) => string | null,
  options: ReviewEntryAvailabilityOptions = {}) {
  const { configuration, gitFn = git, headForWorktree, changeIdentityForMission, launcherProbe, freshLauncher } = options;
  return (mission: Mission, { operatorInvocation, observedNoEarlierThanMs }: {
    readonly operatorInvocation?: boolean;
    readonly observedNoEarlierThanMs?: number;
  } = {}): ReturnType<ReviewEntryBlockReader> => {
    const worktree = worktreeFor(mission.id);
    const observed = new Map<string, LauncherProbeResult>();
    const readAsync = launcherProbe?.readAsync;
    return reviewEntryBlock(mission, {
      worktree,
      readRetainedFailure: worktree ? retainedFailureReader(mission.id, worktree) : undefined,
      head: () => {
        if (!worktree) { return null; }
        try {
          const head = headForWorktree?.(worktree);
          if (head) { return head; }
          const result = gitFn(['-C', worktree, 'rev-parse', 'HEAD']);
          return result.status === 0 ? result.stdout.trim() || null : null;
        } catch { return null; }
      },
      sameReviewedChange: worktree ? (changeIdentityForMission?.(mission.id)
        ?? createGitChangeIdentity(worktree, gitFn)).sameReviewedChange : undefined,
      routing: () => {
        if (!worktree) { throw new Error('the Mission worktree is unavailable'); }
        return reviewerRoutingPort(worktree, configuration, launcherProbe && (agent => {
          const probe = observed.get(agent) ?? (readAsync
            ? { available: false, detail: 'reviewer routing changed during launcher observation' }
            : launcherProbe(agentFamily(agent), { worktree, fresh: freshLauncher, observedNoEarlierThanMs }));
          observed.set(agent, probe);
          return { supported: probe.available, detail: probe.detail ?? agent };
        }));
      },
      observeLaunchers: readAsync && worktree
        ? async families => {
          await Promise.all(families.map(async agent => {
            const probe = await readAsync(agentFamily(agent), { worktree, fresh: freshLauncher, observedNoEarlierThanMs });
            observed.set(agent, probe);
          }));
        } : undefined,
      providerEnabled: () => worktree !== null && isProviderEnabled(worktree),
    }, operatorInvocation);
  };
}
