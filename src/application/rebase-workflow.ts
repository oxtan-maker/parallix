import { failureReason } from '../domain/failure-reason.js';
import { recoverRebaseLock } from './rebase-lock-recovery.js';
import { resolveRecordedImplementer, recordImplementerLaunch } from './rebase-identity.js';
import { replacementImplementer } from '../domain/rebase-policy.js';
import { conflictResolverCapacityFailure } from './rebase-conflict-capacity.js';
/**
 * Rebase workflow policy (TASK-2332.12).
 *
 * Owns every decision the `px rebase` command used to make inline: selected
 * mission root, base-branch ancestry postcondition, conflict classification and
 * auto-resolution, git-hook failure rebounce, agent-assisted resolution, review
 * push, and the next-step hints. All external effects go through
 * `RebaseWorkflowPort`; this module imports no adapter.
 */
import * as fmt from './presentation/cli-format.js';
import type {
  GitCommandResult,
  GitRunner,
  MissionConflictClassification,
  RebaseWorkflowPort,
} from './ports/rebase-workflow.js';

// Hook detection lives in the shared application module (TASK-2369.17); the
// bounce itself is the rebound kernel's (TASK-2377.05).
import { classifyHookFailure } from './hook-failure-workflow.js';
export { classifyHookFailure };
import { autoResolveMissionConflicts, handleNonConflictRebaseFailure, rebaseBaseFreshness, startRebaseRound, type ContinueOutcome } from './rebase-continuation.js';
import { buildCurrentRebasePrompt } from './rebase-prompt.js';
export { buildRebasePrompt } from './rebase-prompt.js';
import { parseConflictFilesFromGitStatus } from './rebase-conflict-files.js';
export { parseConflictFilesFromGitStatus } from './rebase-conflict-files.js';
import { combineOutput, continueSucceeded, hasConflictMarkers, isCancellationSignal, markRebaseInterrupted, observeResolverLaunch, resolveRebaseLocation, runRebaseGit, type RebaseContext } from './rebase-context.js';
import { recoverAgentRebaseCompletion } from './rebase-agent-completion.js';
import { completedRebaseOutcome, currentRevision, observeRebase } from './rebase-observation.js';

function reportRebaseAlreadyInProgress(existingRebase: ReturnType<RebaseWorkflowPort['detectRebaseState']>, branch: string, port: RebaseWorkflowPort): void {
  fmt.log.fail(`Rebase already in progress for ${fmt.branch(branch)}.`);
  if (existingRebase.rebaseHead) { fmt.log.info(`Current rebase head: ${existingRebase.rebaseHead}`); }
  if (existingRebase.unmergedFiles.length > 0) {
    fmt.log.info('Unmerged files:');
    existingRebase.unmergedFiles.forEach((file: string) => fmt.log.info(`  - ${file}`));
  }
  fmt.log.info('Recovery commands:');
  for (const command of ['git rebase --continue', 'git rebase --abort', 'git rebase --skip']) {
    fmt.log.info(`  ${fmt.command(command)}`);
  }
  port.exit(1);
}

async function performPush(ctx: RebaseContext): Promise<boolean> {
  const { port, slug, branch, area, executionRoot, isPush, recordedImplementer } = ctx;
  if (!isPush) { return true; }
  if (!port.isForgejoReviewEnabled(executionRoot)) {
    fmt.log.info(`Skipping Forgejo push (review provider is not forgejo).`);
    return true;
  }
  fmt.log.info(`--push detected. Updating Forgejo PR for ${fmt.branch(branch)}...`);
  const actual = port.missionServices ? await resolveRecordedImplementer(slug, executionRoot, port) : recordedImplementer;
  const preferredUser = port.resolveForgejoUser(actual) || 'default';
  const { user: forgejoUser, token } = port.publicationCredentials?.(preferredUser, executionRoot)
    ?? { user: preferredUser, token: port.readToken(preferredUser) };
  if (!token) {
    fmt.log.fail(`No Forgejo token found for user "${fmt.agent(forgejoUser || 'default')}". Push failed.`);
    port.exit(1);
    return false;
  }
  // The push-time gate verifies the mission's area, the same one review preparation
  // verification ran and the gate evidence reports — never the configured
  // defaultArea createPr falls back to when no area is given.
  const result = port.createPr(branch, forgejoUser || 'default', token, { rootDir: executionRoot, forceWithLease: true, verificationArea: area });
  if (!result.ok) {
    fmt.log.fail(`Push to Forgejo failed: ${result.error}`);
    port.exit(1);
    return false;
  }
  fmt.log.pass(`Branch pushed and PR updated for ${fmt.branch(branch)}.`);
  return true;
}

function reportFailedBaseAncestry(ctx: RebaseContext): void {
  const { gitFn, executionRoot, baseBranch, port } = ctx;
  const headSha = (gitFn(['-C', executionRoot, 'rev-parse', 'HEAD']).stdout || '').trim() || '(unknown)';
  const output = [
    'Rebase postcondition failed: the local base branch is not an ancestor of the mission HEAD.',
    `Resolved local base branch: ${baseBranch}`,
    `Mission HEAD: ${headSha}`,
    'This is local-base ancestry, not origin/mission/* tracking divergence.',
    'Recovery: git rebase --abort',
  ].join('\n');
  port.onFailure?.({ kind: 'other', operation: 'rebase', output, failureReason: failureReason('git-behind', 'git', { operation: 'rebase-postcondition' }) });
  fmt.log.fail(output);
  port.exit(1);
}

/** The one success tail: verify ancestry, announce, push, then name what is next. */
async function finishRebase(ctx: RebaseContext, message: string): Promise<void> {
  const state = ctx.port.detectRebaseState(ctx.executionRoot);
  if (state.inProgress || state.otherOperation || state.unmergedFiles.length > 0) {
    fmt.log.fail('Rebase is unfinished. Skipping automatic push.');
    await observeRebase(ctx, 'failed', currentRevision(ctx));
    ctx.port.exit(1);
    return;
  }
  if (ctx.port.getCurrentBranch(ctx.executionRoot) !== ctx.branch) {
    fmt.log.fail(`Rebase postcondition failed: expected branch ${ctx.branch}; inspect git status and refs before publication.`);
    await observeRebase(ctx, 'failed', currentRevision(ctx));
    ctx.port.exit(1);
    return;
  }
  const freshness = rebaseBaseFreshness(ctx);
  if (freshness.kind !== 'current') {
    if (freshness.kind === 'advanced') {
      fmt.log.warn(`Local ${fmt.branch(ctx.baseBranch)} advanced during the rebase (${freshness.from.slice(0, 12)} -> ${freshness.to.slice(0, 12)}). Rebasing again in the same review round.`);
      ctx.rebaseAttempt = (ctx.rebaseAttempt ?? 1) + 1;
      ctx.rebaseConflicts = undefined;
      await observeRebase(ctx, 'running', currentRevision(ctx));
      await runRebaseWorkflow(ctx.args, ctx.port, { context: ctx });
      return;
    }
    reportFailedBaseAncestry(ctx);
    await observeRebase(ctx, 'failed', currentRevision(ctx));
    return;
  }
  const after = (ctx.gitFn(['-C', ctx.executionRoot, 'rev-parse', 'HEAD']).stdout || '').trim() || null;
  await observeRebase(ctx, completedRebaseOutcome(ctx, after), after);
  // The branch just moved: record, at this moment, an approval it no longer
  // covers (TASK-2555). Recording is an audit fact; standing the approval down
  // stays an operator decision.
  if (ctx.port.recordBranchMove) {
    const moved = await ctx.port.recordBranchMove(ctx.slug, ctx.executionRoot, ctx.movedFrom);
    if (moved) { fmt.log.warn(moved); }
  }
  if (ctx.repairImplementer) { await ctx.port.resumeReviewAfterRepair?.(ctx.slug, ctx.executionRoot, ctx.repairImplementer); }
  fmt.log.pass(message);
  if (!await performPush(ctx)) { return; }
  fmt.log.info('Verification: the workflow handles integration checks.');
  fmt.log.info('Integration eligibility requires the lifecycle-authorized lane and current policy-authorized approval.');
  ctx.port.exit(0);
}

/**
 * Split the paused rebase's conflicts into mission-owned and shared. Returns
 * null once a diagnostic has been emitted and the process exit set. A null
 * output requests a refreshed index classification without predictive merge.
 */
function classifyRebaseConflicts(ctx: RebaseContext, rebaseOutput: string | null, knownMissionFiles: readonly string[] = []): MissionConflictClassification | null {
  const { port, gitFn, slug, area, branch, executionRoot } = ctx;
  const current = port.detectRebaseState(executionRoot);
  const currentFiles = current.unmergedFiles;
  const prefix = port.missionConflictPathPrefix(slug, executionRoot);
  // A paused index owns membership; retain known ownership only for paths still
  // present. Predictive merge is unsafe here.
  const owned = currentFiles.filter(file => knownMissionFiles.includes(file) || (!port.missionServices && file.startsWith(prefix)));
  const conflictResult: MissionConflictClassification = rebaseOutput === null || current.inProgress || currentFiles.length > 0
    ? { ok: true, conflictFiles: currentFiles, missionSpecificFiles: owned,
      sharedFiles: currentFiles.filter(file => !owned.includes(file)) }
    : port.resolveConflictsForMission(slug, area, { worktreePathOverride: executionRoot });

  // When rebase is in progress in the worktree, dry merge may fail. Fall back to
  // reading the current index conflicts.
  if (conflictResult.ok === false && conflictResult.error === 'merge-failed') {
    fmt.log.info('Dry merge failed (rebase in progress). Reading index conflicts...');
    // Prefer git status --porcelain (authoritative index entries) over localized
    // rebase text, which can contain advice prefixes that parse as false paths.
    const statusFiles = parseConflictFilesFromGitStatus(executionRoot, gitFn);
    const conflictFiles = statusFiles;
    const missionDocPrefix = port.missionConflictPathPrefix(slug, executionRoot);
    const taskPattern = new RegExp(`backlog/(?:tasks|completed)/[^/]*${slug}`);
    const missionSpecificFiles = conflictFiles.filter((f: string) => f.startsWith(missionDocPrefix) || taskPattern.test(f));
    Object.assign(conflictResult, {
      ok: true,
      conflictFiles,
      missionSpecificFiles,
      sharedFiles: conflictFiles.filter((f: string) => !missionSpecificFiles.includes(f)),
    });
  } else if (!conflictResult.ok) {
    if (conflictResult.error === 'worktree-missing') {
      fmt.log.fail(`Mission worktree not found: ${fmt.path(executionRoot)}`);
      fmt.log.info(`Ensure the worktree is registered: ${fmt.command(`git worktree add ${port.conventionalWorktreePath(slug, executionRoot)} ${branch}`)}`);
    } else {
      fmt.log.fail('Conflict detection failed.');
      fmt.log.info(`Check rebase state: ${fmt.command('git status')}`);
    }
    port.exit(1);
    return null;
  }

  // No conflicts detected by classification but rebase reported CONFLICT — fall
  // through to shared-file handling with whatever git reports.
  const conflictFiles = conflictResult.conflictFiles.length > 0
    ? conflictResult.conflictFiles
    : [];
  // Only treat unclassified conflict files as shared-file conflicts.
  if (conflictResult.sharedFiles.length === 0 && conflictFiles.length > 0) {
    const classified = new Set([...conflictResult.missionSpecificFiles]);
    const unclassified = conflictFiles.filter((f: string) => !classified.has(f));
    if (unclassified.length > 0) { conflictResult.sharedFiles = unclassified; }
  }
  return conflictResult;
}

async function finishMissionConflictPhase(ctx: RebaseContext, outcome: ContinueOutcome): Promise<void> {
  if (outcome === 'completed') {
    await finishRebase(ctx, 'Mission-specific conflicts resolved. Rebase completed.');
  } else if (outcome === 'recursed') {
    ctx.rebaseAttempt = (ctx.rebaseAttempt ?? 1) + 1;
    await runRebaseWorkflow(ctx.args, ctx.port, { resumeInPlace: true, context: ctx });
  }
}

/**
 * Select an eligible replacement implementer family when mission policy permits
 * substitution. Uses policy key `active` (the config/agents.json key that owns
 * implementation work) so configured eligibility is consulted rather than every
 * workflow family (F1), excluding the pinned/blocked implementer.
 * `selectAgent` throws on pool exhaustion/unavailability; that is treated as no
 * replacement so the caller reaches the reset-time diagnostic (F2).
 */
function selectReplacementFamily(ctx: RebaseContext, implementer: string): string | null {
  let selected: string | null;
  try {
    selected = ctx.port.selectAgent?.('active', { exclude: new Set([implementer]) }) ?? null;
  } catch {
    selected = null;
  }
  const candidate = replacementImplementer(selected, implementer, true);
  if (!candidate) { return null; }
  const status = ctx.port.workflowLauncherStatus?.(candidate) ?? { supported: false, agent: candidate };
  return replacementImplementer(candidate, implementer, status.supported, status.agent);
}

/**
 * Conflict resolution is implementation work owned by the mission's recorded
 * implementer (TASK-2294.01), so the family is pinned. A usage block on that
 * family may substitute an eligible replacement; it is never reported as an
 * infrastructure or Forgejo failure.
 */
async function launchConflictResolver(ctx: RebaseContext, implementer: string, prompt: () => Promise<string>): Promise<import('./ports/rebase-workflow.js').AgentLaunchResult | null> {
  const { port, executionRoot, slug } = ctx;
  const launchOptions = { worktree: executionRoot, slug, role: 'implementer', sessionPolicy: 'fresh-ephemeral' as const,
    onLaunch: async ({ agent }: { agent: string }) => {
      if (port.missionServices) {
        const services = await port.missionServices(executionRoot);
        await recordImplementerLaunch(slug, agent, services.store, services.lifecycle, 'rebase');
      }
    },
  };
  let task: string;
  try {
    task = await prompt();
  } catch (err) {
    fmt.log.fail(`Cannot construct conflict-resolution task: ${String(err)}`);
    port.exit(1);
    return null;
  }
  if (typeof port.missionServices === 'function') {
    try {
      await port.transitionTask(slug, 'active', { rootDir: executionRoot, log: fmt.log.plain });
      ctx.repairImplementer = implementer;
    } catch (err) {
      fmt.log.fail(`Cannot activate mission for conflict resolution: ${String(err)}`);
      port.exit(1);
      return null;
    }
  }
  try {
    return await observeResolverLaunch(ctx, () => port.startAgent('conflict-resolution', { ...launchOptions, prompt: task, agent: implementer, pinnedAgent: true }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const capacityFailure = conflictResolverCapacityFailure(err, implementer);
    if (!capacityFailure) {
      fmt.log.fail(`Implementer ${fmt.agent(implementer)} cannot run conflict resolution: ${message}`);
      fmt.log.info(`You may need to abort the rebase: ${fmt.command('git rebase --abort')}`);
      port.exit(1);
      return null;
    }
    // `startAgent` recorded the block via updateAgentBlock and refused a family
    // fallback, because pinned work has no fallback.
    const replacement = selectReplacementFamily(ctx, implementer);
    if (replacement) {
      fmt.log.info(`${capacityFailure.substitution}; substituting ${fmt.agent(replacement)} for conflict resolution.`);
      try { task = await prompt(); }
      catch (error) {
        fmt.log.fail(`Cannot construct conflict-resolution task: ${String(error)}`);
        port.exit(1);
        return null;
      }
      try { return await observeResolverLaunch(ctx, () => port.startAgent('conflict-resolution', { ...launchOptions, prompt: task, agent: replacement })); }
      catch (error) {
        fmt.log.fail(`Implementer ${fmt.agent(replacement)} cannot run conflict resolution: ${String(error)}`);
        port.exit(1);
        return null;
      }
    }
    fmt.log.fail(capacityFailure.unavailable);
    fmt.log.info('No eligible replacement family is available under the current mission policy, so the rebase cannot continue automatically.');
    fmt.log.info(`Recovery: ${fmt.command('git rebase --abort')}`);
    port.exit(1);
    return null;
  }
}

/** Hand the shared-file conflicts to the mission implementer. */
async function resolveSharedConflicts(ctx: RebaseContext, conflictResult: MissionConflictClassification): Promise<void> {
  const { port, slug, recordedImplementer } = ctx;
  fmt.log.info(`${conflictResult.sharedFiles.length} shared file(s) require agent-assisted resolution:`);
  conflictResult.sharedFiles.forEach((f: string) => fmt.log.info(`  - ${fmt.path(f)}`));

  let launchConflicts = conflictResult;
  let firstLaunch = true;
  const prompt = async (completionDiagnostic?: string) => {
    // Preserve the workflow's ownership split for the first task; refresh later
    // launches from the index. Completion recovery always uses current Git state.
    const current = firstLaunch && completionDiagnostic === undefined ? conflictResult : classifyRebaseConflicts(ctx, null, launchConflicts.missionSpecificFiles);
    firstLaunch = false;
    if (!current) { throw new Error('Cannot read current rebase conflicts'); }
    if (completionDiagnostic !== undefined) {
      return buildCurrentRebasePrompt(ctx, current, completionDiagnostic || 'Git completion checks now pass. Verify the current checkout before making changes.');
    }
    if (current.conflictFiles.length) { launchConflicts = current; }
    return buildCurrentRebasePrompt(ctx, launchConflicts);
  };

  if (!recordedImplementer) {
    fmt.log.fail(`No recorded implementer for ${fmt.slug(slug)}; cannot launch conflict resolution.`);
    fmt.log.info('Conflict resolution runs as the mission implementer. Assign the Mission to a configured agent, then re-run.');
    fmt.log.info(`Recovery: ${fmt.command('git rebase --abort')}`);
    port.exit(1);
    return;
  }

  fmt.log.info(`Launching implementer (${fmt.agent(recordedImplementer)}) for conflict resolution...`);
  const launch = await launchConflictResolver(ctx, recordedImplementer, prompt);
  if (!launch) { return; }
  const { agent, result: agentResult } = launch;
  const completion = await recoverAgentRebaseCompletion(ctx, agent, prompt);
  if (!completion) { return; }
  if (agentResult.status !== 0) {
    if (isCancellationSignal(agentResult.signal)) { markRebaseInterrupted(ctx); }
    fmt.log.fail(`Agent (${fmt.agent(agent)}) exited with status ${agentResult.status}.`);
    fmt.log.info(`You may need to abort the rebase: ${fmt.command('git rebase --abort')}`);
    port.exit(agentResult.status || 1);
    return;
  }
  if (completion.repaired || ctx.repairImplementer) { ctx.repairImplementer = completion.implementer; }
  await finishRebase(ctx, `Agent (${fmt.agent(agent)}) completed conflict resolution.`);
}

function validateRebaseEntry(port: RebaseWorkflowPort, existingRebase: ReturnType<RebaseWorkflowPort['detectRebaseState']>, branch: string, executionRoot: string, opts?: { resumeInPlace?: boolean }): boolean | null {
  if (existingRebase.otherOperation) {
    fmt.log.fail(`Cannot start rebase over active ${existingRebase.otherOperation}; inspect git status and continue with that operation owner.`);
    port.exit(1); return null;
  }
  const resumeRecorded = existingRebase.inProgress && existingRebase.branch === branch && existingRebase.unmergedFiles.length === 0;
  if (blocksRebaseStart(opts, existingRebase) && !resumeRecorded) {
    reportRebaseAlreadyInProgress(existingRebase, branch, port);
    return null;
  }

  // Verify we are on the correct branch.
  const currentBranch = port.getCurrentBranch(executionRoot);
  if (currentBranch !== branch && !resumeRecorded && !opts?.resumeInPlace) {
    fmt.log.fail(`Expected branch ${fmt.branch(branch)}, found ${fmt.branch(currentBranch)}`);
    fmt.log.info(`Switch to the mission branch first: ${fmt.command(`git checkout ${branch}`)}`);
    port.exit(1);
    return null;
  }

  return resumeRecorded;
}

function initialRebaseResult(ctx: RebaseContext, existingRebase: ReturnType<RebaseWorkflowPort['detectRebaseState']>, resumeRecorded: boolean, opts?: { resumeInPlace?: boolean }): GitCommandResult {
  const { executionRoot, branch } = ctx;
  if (resumeRecorded) {
    fmt.log.info(`Continuing recorded rebase for ${fmt.branch(branch)} from authoritative Git metadata...`);
    return runRebaseGit(ctx, ['-C', executionRoot, '-c', 'core.editor=true', 'rebase', '--continue']);
  }
  return startRebaseRound(ctx, Boolean(opts?.resumeInPlace), existingRebase);
}

type RebaseRunOptions = { resumeInPlace?: boolean; context?: RebaseContext; onStart?: (_ctx: RebaseContext) => void };

/** Retain the start of a new attempt, then hand its context to the entry that settles it. */
async function recordRebaseStart(ctx: RebaseContext, opts?: RebaseRunOptions): Promise<void> {
  await observeRebase(ctx, 'running', ctx.movedFrom);
  opts?.onStart?.(ctx);
}

export async function runRebaseWorkflow(
  args: string[],
  port: RebaseWorkflowPort,
  opts?: RebaseRunOptions,
): Promise<void> {
  const gitFn: GitRunner = port.git;
  const flags = args.filter(a => a.startsWith('--'));
  const params = args.filter(a => !a.startsWith('--'));
  const explicitSlug = params[0];
  const slug = port.inferSlug(explicitSlug);
  if (!slug) {
    fmt.log.fail('Usage: px rebase [<slug>] [--push]');
    port.exit(1);
    return;
  }
  // Select the mission root exactly once at the command boundary. All later
  // lifecycle, Git, proof, and publication calls use this value explicitly.
  const launchRoot = port.cwd();
  const location = resolveRebaseLocation(slug, launchRoot, port, opts?.context);
  if (!location.ok) { fmt.log.fail(location.reason); port.exit(1); return; }
  const { executionRoot, baseBranch } = location;
  const missionDir = port.findMissionDir(slug, executionRoot);
  const branch = opts?.context?.branch ?? port.missionBranchName(slug, executionRoot);
  const existingRebase = port.detectRebaseState(executionRoot);
  // A rebase already in progress is a blocker only on the initial entry: a
  // re-entrant `resumeInPlace` call is resuming the rebase this command started,
  // so it re-classifies the new conflicts instead of bailing (TASK-2668.02).
  const resumeRecorded = validateRebaseEntry(port, existingRebase, branch, executionRoot, opts);
  if (resumeRecorded === null) { return; }

  const ctx = opts?.context ?? await prepareRebaseContext(args, port, slug, branch, executionRoot, baseBranch, missionDir, flags, gitFn);
  if (!opts?.context) { await recordRebaseStart(ctx, opts); }

  let rebaseResult = initialRebaseResult(ctx, existingRebase, resumeRecorded, opts);

  const recovered = await recoverRebaseLock(ctx, rebaseResult, ['-C', executionRoot, 'rebase', resumeRecorded ? '--continue' : ctx.baseBranch]);
  if (!recovered) { await observeRebase(ctx, 'failed', currentRevision(ctx)); return; }
  rebaseResult = recovered;

  await handleRebaseRound(ctx, rebaseResult);
}

async function handleRebaseRound(ctx: RebaseContext, rebaseResult: GitCommandResult): Promise<void> {
  const { port, executionRoot, gitFn } = ctx;
  // Rebase succeeded (status 0) or was already up to date.
  if (continueSucceeded(rebaseResult)) {
    const postRoundState = port.detectRebaseState(executionRoot);
    if (postRoundState.inProgress && postRoundState.rebaseHead) {
      // The round reported success but the worktree still holds rebase state — incomplete.
      fmt.log.pass('Rebase round completed.');
      fmt.log.warn('Rebase is still in progress. Skipping automatic push.');
      fmt.log.info('Verification: the workflow handles integration checks.');
      fmt.log.info(`Next: ${fmt.command('git rebase --continue')}`);
      await observeRebase(ctx, 'failed', currentRevision(ctx));
      port.exit(0);
      return;
    }
    await finishRebase(ctx, 'Rebase completed cleanly.');
    return;
  }
  // Rebase paused on conflicts — classify and resolve.
  const rebaseOutput = combineOutput(rebaseResult);
  if (!hasConflictMarkers(rebaseResult)) {
    if (await handleNonConflictRebaseFailure(ctx, rebaseResult, rebaseOutput)) {
      await finishRebase(ctx, 'Rebase completed after hook fix.');
    } else {
      await observeRebase(ctx, 'failed', currentRevision(ctx));
    }
    return;
  }

  fmt.log.warn('Rebase paused on conflicts. Classifying...');
  const conflictResult = classifyRebaseConflicts(ctx, rebaseOutput);
  if (!conflictResult) { await observeRebase(ctx, 'failed', currentRevision(ctx)); return; }
  ctx.rebaseConflicts = [...conflictResult.conflictFiles];
  await observeRebase(ctx, 'conflict', (gitFn(['-C', executionRoot, 'rev-parse', 'HEAD']).stdout || '').trim() || null);

  // All conflicts are mission-specific — auto-resolve with --theirs.
  if (conflictResult.sharedFiles.length === 0) {
    const outcome = await autoResolveMissionConflicts(ctx, conflictResult);
    if (outcome !== 'unfinished') {
      await finishMissionConflictPhase(ctx, outcome);
      return;
    }
  }

  await resolveSharedConflicts(ctx, conflictResult);
  if (!ctx.rebaseTerminalObserved) { await observeRebase(ctx, 'failed', currentRevision(ctx)); }
}

async function prepareRebaseContext(args: string[], port: RebaseWorkflowPort, slug: string, branch: string, executionRoot: string, baseBranch: string, missionDir: ReturnType<RebaseWorkflowPort['findMissionDir']>, flags: string[], gitFn: GitRunner): Promise<RebaseContext> {
  return {
    args,
    port,
    gitFn,
    slug,
    branch,
    area: missionDir ? port.findMissionArea(missionDir) : 'docs',
    executionRoot,
    // Honor the mission's recorded base branch (a feature-branch mission rebases
    // onto its base, e.g. skunkworks — not the primary branch). Falls back to
    // the primary branch for every mission without a recorded Base-Branch.
    baseBranch,
    isPush: flags.includes('--push'),
    recordedImplementer: await resolveRecordedImplementer(slug, executionRoot, port),
    movedFrom: (gitFn(['-C', executionRoot, 'rev-parse', 'HEAD']).stdout || '').trim() || null,
    rebaseObservationId: port.newRebaseObservationId?.(),
    rebaseAttempt: 1,
  };
}

function blocksRebaseStart(opts: { resumeInPlace?: boolean } | undefined, state: ReturnType<RebaseWorkflowPort['detectRebaseState']>): boolean { return !opts?.resumeInPlace && state.inProgress; }
