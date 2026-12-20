import { createGitContentionPort } from '../git/git-contention.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { recordImplementerLaunch } from '../../application/rebase-identity.js';
/**
 * Concrete `RebaseWorkflowPort` implementation (TASK-2332.12).
 *
 * This module is the single place where the rebase workflow is bound to real
 * adapters (git, agents, forgejo, backlog, review, config, mission filesystem,
 * verification) and to the integrate conflict-resolution contract. The CLI
 * command adapter imports only this module plus the application use case, and
 * the composition root reaches the same port through the CLI interface.
 *
 * Adapter seams remain injectable where the application workflow consumes
 * them; superseded checkout/base resolvers are intentionally absent.
 */
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { detectRebaseState, git, getCurrentBranch } from '../git/git.js';
import { resolveConflictsForMission } from '../cli/commands/integrate-conflict.js';
import {
  findMissionDir, findMissionArea, inferSlug, conventionalWorktreePath,
  getPrimaryBranch, resolveMissionBaseBranch, missionBranchName, missionDirForSlug,
} from '../filesystem/mission-utils.js';
import { startAgent, selectAgent, workflowLauncherStatus, eligibleAgentsForStep } from '../agents/agents.js';
import { applyAgentFallback } from '../review/review-agent-fallback.js';
import { createPr, readToken, resolveForgejoUser, fetchReviewBranch, resolveForgejoSettings } from '../forgejo/forgejo.js';
import { resolveTaskFile, getTaskImplementer, transitionTask } from '../backlog/backlog.js';
import { resolveReviewIdentity, readReviewState, writeReviewState, persistReviewStateOrThrow } from '../review/review-state.js';
import { isForgejoReviewEnabled } from '../config/product-config.js';
import { formatVerificationCommand } from '../verification/verification.js';
import { buildRebasePrompt as buildRebasePromptPolicy } from '../../application/rebase-workflow.js';
import type { GitRunner, RebaseWorkflowPort } from '../../application/ports/rebase-workflow.js';
import { transitionRebaseRepair, resumeRebaseReview } from '../../application/rebase-repair-lifecycle.js';
import { describeBranchMove, recordBranchMove } from '../../application/approval-coverage.js';
import { recordCompletedFastForward } from '../git/rebase-completion-recorder.js';
import { createGitChangeIdentity } from '../git/change-identity.js';
import { agentFamily, type AgentRoute } from '../../domain/agents.js';
import { ConfiguredReviewerEligibility } from '../../domain/review.js';
import { CONFIG_PATH } from '../agents/agent-config.js';
import { rebaseObservation } from '../../application/ports/rebase-workflow.js';
import type { LiveMissionExecutionContext } from '../../application/ports/mission-execution-context.js';

/** Legacy `*Fn` seam accepted by `px rebase` and by its tests. */
export interface RebaseCommandOptions {
  /** Launch checkout retained only for initial-entry diagnostics and recursion. */
  cwd: string;
  /** Required mutation identity resolved by the direct or enclosing workflow entry. */
  executionContext: LiveMissionExecutionContext;
  configuration?: ParallixConfiguration;
  /** Last launched route, reusable when the workflow chooses its family as resolver. */
  resolverRoute?: AgentRoute;
  inferSlugFn?: typeof inferSlug;
  findMissionDirFn?: typeof findMissionDir;
  findMissionAreaFn?: typeof findMissionArea;
  getCurrentBranchFn?: typeof getCurrentBranch;
  resolveConflictsFn?: (...args: Parameters<typeof resolveConflictsForMission>) => ReturnType<RebaseWorkflowPort['resolveConflictsForMission']>;
  startAgentFn?: (step: string, options: NonNullable<Parameters<typeof startAgent>[1]>) => ReturnType<RebaseWorkflowPort['startAgent']>;
  createPrFn?: typeof createPr;
  readTokenFn?: typeof readToken;
  resolveForgejoUserFn?: typeof resolveForgejoUser;
  resolveTaskFileFn?: typeof resolveTaskFile;
  getTaskImplementerFn?: typeof getTaskImplementer;
  resolveReviewIdentityFn?: typeof resolveReviewIdentity;
  detectRebaseStateFn?: (...args: Parameters<typeof detectRebaseState>) => ReturnType<RebaseWorkflowPort['detectRebaseState']>;
  gitFn?: GitRunner;
  exitFn?: (_code: number) => void;
  /** The invocation's error channel; entry refusals must reach its capture (PX-0109). */
  errorFn?: (_msg: string) => void;
  isForgejoReviewEnabledFn?: typeof isForgejoReviewEnabled;
  fetchReviewBranchFn?: typeof fetchReviewBranch;
  missionServicesFn?: (_root: string) => Promise<import('../../application/ports/rebase-workflow.js').RebaseMissionServices>;
  missionIdentityServices?: NonNullable<RebaseWorkflowPort['missionServices']>;
  observeRebaseFn?: RebaseWorkflowPort['observeRebase'];
  rebaseObservationStage?: NonNullable<RebaseWorkflowPort['rebaseObservationStage']>;
}

const defaultExit = (code: number) => process.exit(code);

/** Build the shared-file conflict-resolution prompt with the real mission resolvers. */
export function buildRebasePrompt({ slug, area, worktreePath, missionSpecificFiles, sharedFiles, gitFn = undefined as GitRunner | undefined }: {
  slug: string; area: string; worktreePath: string; missionSpecificFiles: string[]; sharedFiles: string[]; gitFn?: GitRunner;
}): string {
  let baseBranch = 'main';
  try { baseBranch = resolveMissionBaseBranch(slug, worktreePath, { gitFn }); }
  catch {
    try { baseBranch = getPrimaryBranch(worktreePath, gitFn); } catch { /* retain the helper fallback */ }
  }
  return buildRebasePromptPolicy({
    slug,
    area,
    worktreePath,
    missionSpecificFiles,
    sharedFiles,
    resolveBaseBranch: () => baseBranch,
    formatVerificationCommand,
  });
}

/**
 * Repository-relative prefix marking a conflicted path as mission-owned.
 * Resolved from the real mission layout (matching the pre-extraction command,
 * which did not route this lookup through the `findMissionDirFn` seam).
 */
function missionConflictPathPrefix(slug: string, worktreePath: string): string {
  const missionAbsDir = findMissionDir(slug, worktreePath);
  return missionAbsDir
    ? (path.relative(worktreePath, missionAbsDir) + '/')
    : path.relative(worktreePath, missionDirForSlug(worktreePath, slug)).split(path.sep).join('/') + '/';
}

/** Bind the rebase workflow to the concrete adapters, honoring the legacy seams. */
function launchIdentityOptions(options: RebaseCommandOptions, launch: NonNullable<Parameters<typeof startAgent>[1]>) {
  const { resolverRoute } = options;
  return { ...launch, configuration: options.configuration,
    agentRoute: launch.agentRoute ?? (resolverRoute?.agent === launch.agent ? resolverRoute : undefined),
    onLaunch: async (event: Parameters<NonNullable<typeof launch.onLaunch>>[0]) => {
    const services = options.missionIdentityServices ?? options.missionServicesFn;
    if (services) {
      const authority = await services(options.executionContext.missionWorktree);
      await recordImplementerLaunch(String(launch.slug), event.agent, authority.store, authority.lifecycle, 'rebase');
    }
    await launch.onLaunch?.(event);
    } };
}

function rebaseWorkspaceBindings(options: RebaseCommandOptions) {
  const {
    inferSlugFn = inferSlug,
    findMissionDirFn = findMissionDir,
    findMissionAreaFn = findMissionArea,
    getCurrentBranchFn = getCurrentBranch,
    resolveConflictsFn = resolveConflictsForMission,
    startAgentFn = (step: string, launch: NonNullable<Parameters<typeof startAgent>[1]>) => startAgent(step, launchIdentityOptions(options, launch)),
    createPrFn = (branch: string, user: string, token: string, opts: Record<string, unknown> = {}) => createPr(branch, user, token, { ...opts, configuration: options.configuration }),
    readTokenFn = (user: string) => readToken(user, undefined, options.configuration),
    resolveForgejoUserFn = (user?: string | null) => resolveForgejoUser(user, options.configuration),
    resolveTaskFileFn = resolveTaskFile,
  } = options;
  return { inferSlugFn, findMissionDirFn, findMissionAreaFn, getCurrentBranchFn, resolveConflictsFn, startAgentFn, createPrFn, readTokenFn, resolveForgejoUserFn, resolveTaskFileFn };
}

function rebaseRepairBindings(options: RebaseCommandOptions) {
  const {
    getTaskImplementerFn = getTaskImplementer,
    resolveReviewIdentityFn = resolveReviewIdentity,
    detectRebaseStateFn = detectRebaseState,
    gitFn = git,
    exitFn = defaultExit,
    isForgejoReviewEnabledFn = isForgejoReviewEnabled,
    fetchReviewBranchFn = fetchReviewBranch,
    missionServicesFn,
  } = options;
  return { getTaskImplementerFn, resolveReviewIdentityFn, detectRebaseStateFn, gitFn, exitFn, isForgejoReviewEnabledFn, fetchReviewBranchFn, missionServicesFn };
}

export function createRebaseWorkflowPort(options: RebaseCommandOptions): RebaseWorkflowPort {
  const { inferSlugFn, findMissionDirFn, findMissionAreaFn, getCurrentBranchFn, resolveConflictsFn, startAgentFn, createPrFn, readTokenFn, resolveForgejoUserFn, resolveTaskFileFn, getTaskImplementerFn, resolveReviewIdentityFn, detectRebaseStateFn, gitFn, exitFn, isForgejoReviewEnabledFn, fetchReviewBranchFn, missionServicesFn } = { ...rebaseWorkspaceBindings(options), ...rebaseRepairBindings(options) };

  const repairBindings = {
    missionServices: missionServicesFn,
    cwd: () => options.executionContext.missionWorktree,
    transitionTask,
    reviewerEligibility: (root: string) => ConfiguredReviewerEligibility.fromReviewStep({
      eligible: eligibleAgentsForStep('review', { configPath: path.join(root, CONFIG_PATH), configuration: options.configuration }).map(agentFamily),
      strategy: 'random',
    }),
  };

  const observation = rebaseObservation();
  return {
    observeRebase: options.observeRebaseFn ?? observation?.observeRebase,
    newRebaseObservationId: observation?.newRebaseObservationId ?? randomUUID,
    rebaseObservationStage: options.rebaseObservationStage ?? 'direct-rebase',
    git: gitFn,
    gitContention: createGitContentionPort(),
    detectRebaseState: detectRebaseStateFn,
    recordFastForward: (root, branch, action) => { recordCompletedFastForward(root, branch, action, gitFn); },
    getCurrentBranch: getCurrentBranchFn,

    cwd: () => options.cwd,
    resolveExecutionContext: () => ({ ok: true, context: options.executionContext }),
    inferSlug: inferSlugFn,
    findMissionDir: findMissionDirFn,
    findMissionArea: findMissionAreaFn,
    conventionalWorktreePath,
    missionBranchName,
    missionConflictPathPrefix,

    startAgent: startAgentFn,
    selectAgent: (step, opts) => selectAgent(step, { ...opts, configuration: options.configuration }),
    workflowLauncherStatus: (agent, worktree) => workflowLauncherStatus(agent, worktree, options.configuration),
    applyAgentFallback: applyAgentFallback,

    createPr: createPrFn,
    readToken: readTokenFn,
    publicationCredentials: (user, root) => {
      const preferred = readTokenFn(user, root, options.configuration);
      if (preferred) { return { user, token: preferred }; }
      const owner = resolveForgejoSettings(root, options.configuration).repo.split('/')[0];
      return { user: owner || user, token: owner ? readTokenFn(owner, root, options.configuration) : null };
    },
    resolveForgejoUser: resolveForgejoUserFn,
    fetchReviewBranch: fetchReviewBranchFn,

    resolveTaskFile: resolveTaskFileFn,
    getTaskImplementer: getTaskImplementerFn,
    transitionTask: (slug, status, transitionOptions) => transitionRebaseRepair(slug, status, transitionOptions, repairBindings),
    resumeReviewAfterRepair: (slug, root, implementer) => resumeRebaseReview(slug, root, implementer, repairBindings),

    recordBranchMove: missionServicesFn ? (slug, root, movedFrom) => recordRebaseBranchMove(slug, root, movedFrom, gitFn, missionServicesFn) : undefined,

    resolveReviewIdentity: resolveReviewIdentityFn,
    readReviewState,
    writeReviewState,
    persistReviewState: (slug, state, worktree, missionStore) =>
      persistReviewStateOrThrow(writeReviewState, slug, state, worktree, missionStore),

    isForgejoReviewEnabled: isForgejoReviewEnabledFn,

    formatVerificationCommand,

    resolveConflictsForMission: resolveConflictsFn,

    missionServices: typeof missionServicesFn === 'function'
      ? missionServicesFn
      : null,
    // No hook-bounce seam: `runRebaseWorkflow` bounces hook failures through the
    // rebound kernel (TASK-2377.05), using the `startAgent` port above.
    exit: exitFn,
    error: options.errorFn,
  };
}

async function recordRebaseBranchMove(slug: string, root: string, movedFrom: string | null, gitFn: GitRunner, missionServicesFn: NonNullable<RebaseCommandOptions['missionServicesFn']>) {

  const head = (gitFn)(['-C', root, 'rev-parse', 'HEAD']);
  const landedRevision = head.status === 0 ? head.stdout.trim() : '';
  if (!landedRevision || landedRevision === movedFrom) { return null; }
  try {
    const services = await missionServicesFn(root);
    return describeBranchMove(slug, await recordBranchMove({
      store: services.store, slug, identity: createGitChangeIdentity(root, gitFn),
      landedRevision, movedFrom, recordedBy: 'px rebase', occurredAt: new Date().toISOString(),
    }));
  } catch (error) {
    // The rebase itself succeeded; px status still computes the staleness.
    return `The rebase moved ${slug}, but whether its approval still covers the branch was not recorded: ${error instanceof Error ? error.message : String(error)}`;
  }

}
