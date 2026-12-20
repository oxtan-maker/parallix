import { receivingStatus, type IntegrationContext } from './context.js';
/**
 * Preflight section for the integration checkout itself: its branch, any
 * in-progress rebase or unresolved index entries, dirty paths that would
 * collide with closeout, and where Backlog writes will resolve.
 */
import path from 'node:path';
import * as fmt from '../presentation/cli-format.js';
import { resolveIntegrationTaskPath } from './support.js';
import type { PreflightReport } from './preflight.js';
import { pausedRebaseGuidance, quoteShellWord, receivingCheckoutLine, unresolvedIndexGuidance } from './checkout-recovery-guidance.js';
import type {
  IntegrateCheckoutPort,
  IntegrateGitPort,
  IntegrateGitRunner,
  IntegrateMissionPathsPort,
  IntegrateWorkflowPorts,
} from '../ports/integrate-workflow.js';

interface CheckoutTarget {
  baseWorktree: string;
  baseBranch: string;
  detectRebaseStateFn: IntegrateGitPort['detectRebaseState'];
  getUnresolvedIndexConflictsFn: IntegrateCheckoutPort['getUnresolvedIndexConflicts'];
  regionMergeIsCleanFn: IntegrateCheckoutPort['regionMergeIsClean'];
  gitFn: IntegrateGitRunner;
  conventionalWorktreePathFn: IntegrateMissionPathsPort['conventionalWorktreePath'];
}

/** Prints blockers from Git state; returns true when unmerged index entries block the checkout. */
function checkRebaseAndIndex(report: PreflightReport, context: IntegrationContext, { baseWorktree, baseBranch, detectRebaseStateFn, getUnresolvedIndexConflictsFn }: CheckoutTarget): boolean {
  const { failures, log, detail } = report;
  const identity = { baseWorktree, baseBranch, observedBranch: context.mainBranch };
  const info = (text: string) => log(fmt.status('INFO', text));
  // The receiving checkout needs a fallible scan. Share its successful result
  // with the rebase probe and keep a failed scan as an explicit blocker.
  const indexConflicts = getUnresolvedIndexConflictsFn(baseWorktree);
  const rebaseState = detectRebaseStateFn(baseWorktree, indexConflicts.ok ? { unmergedFiles: indexConflicts.files } : undefined);
  // Only Git's rebase directory is rebase metadata: `inProgress` also covers
  // any unmerged entry, and REBASE_HEAD stays resolvable after a rebase ends.
  const rebaseMetadata = Boolean(rebaseState.rebaseDir);
  const indexBlocked = indexConflicts.ok && indexConflicts.files.length > 0;
  if (rebaseMetadata || indexBlocked || !indexConflicts.ok) { info(receivingCheckoutLine(identity)); }

  if (rebaseMetadata) {
    failures.push('rebase-in-progress');
    log(fmt.status('FAIL', `Integration checkout rebase: rebase in progress in ${baseWorktree}`));
    if (rebaseState.rebaseHead) {
      info(`Current rebase head: ${rebaseState.rebaseHead}`);
    }
    rebaseState.unmergedFiles.forEach(file => info(`  - ${file}`));
    pausedRebaseGuidance(baseWorktree).forEach(info);
    info(`Retry with: px integrate ${context.slug} --dry-run`);
  }

  if (!indexConflicts.ok) {
    failures.push('main-index-conflict-check');
    log(fmt.status('FAIL', `Integration checkout conflict scan: could not inspect ${baseWorktree} (${indexConflicts.error || 'unknown error'})`));
  } else if (indexBlocked) {
    failures.push('main-index-conflicts');
    log(fmt.status('FAIL', `Integration checkout conflicts: unresolved merge entries detected in ${baseWorktree}`));
    indexConflicts.files.forEach(file => info(`  - ${file}`));
    unresolvedIndexGuidance(baseWorktree, indexConflicts.files, { rebaseMetadata }).forEach(info);
    if (!rebaseMetadata) { info(`Retry with: px integrate ${context.slug} --dry-run`); }
  } else {
    detail('Integration checkout conflicts: no unresolved merge entries in the git index');
  }
  return indexBlocked;
}

/**
 * Paths integrate mutates during closeout. Unrelated backlog tasks are safe to
 * stash and restore; only this mission's task, mission artifacts, and the
 * squash payload can collide with writes.
 */
function closeoutPaths(report: PreflightReport, context: IntegrationContext, { baseWorktree, baseBranch, gitFn }: CheckoutTarget): string[] {
  const payloadResult = gitFn(['-C', baseWorktree, 'diff', '--name-only', '-z', '--no-renames', `${baseBranch}...${context.branch}`]);
  const overlapPaths = payloadResult.status === 0 ? payloadResult.stdout.split('\0').filter(Boolean) : [];
  if (payloadResult.status !== 0) {
    report.failures.push('main-dirty-payload');
    const payloadError = String(payloadResult.stderr || 'git diff failed').split('\n')[0];
    fmt.log.fail(`[STASH] Could not determine the integration payload; refusing to stash a dirty checkout (${payloadError}).`);
  }
  const taskPath = context.task?.taskFile
    ? resolveIntegrationTaskPath(context.task.taskFile, context.missionWorktree, baseWorktree)
    : '';
  if (taskPath) {
    const taskRelativePath = path.relative(baseWorktree, taskPath);
    overlapPaths.push(taskRelativePath.split(path.sep).join('/'));
    overlapPaths.push(path.join('backlog/completed', path.basename(taskRelativePath)).split(path.sep).join('/'));
  }
  if (context.missionDir) {
    overlapPaths.push(path.relative(baseWorktree, context.missionDir).split(path.sep).join('/'));
  }
  overlapPaths.push(`missions/${context.slug}`);
  return overlapPaths;
}

/** Whether a path is a mission-owned closeout target the stash cannot preserve around. */
function isCloseoutPath(overlapPaths: string[], filePath: string): boolean {
  return overlapPaths.some(missionPath =>
    missionPath && (filePath === missionPath || filePath.startsWith(missionPath + '/') || missionPath.startsWith(filePath + '/')));
}

function checkDirtyEntries(report: PreflightReport, context: IntegrationContext, target: CheckoutTarget) {
  if (!context.mainDirty) {
    report.detail('Integration checkout dirty state: clean');
    return;
  }
  const { baseWorktree } = target;
  const overlapPaths = closeoutPaths(report, context, target);
  const collidingEntries: string[] = [];
  const stashedEntries: string[] = [];

  // Mission-owned closeout targets (this mission's task file, its completed
  // copy and the mission directory) block on path identity: closeout rewrites
  // them regardless of region. Everything else the mission touches goes
  // through the region probe: independent edits in different regions of one
  // file are stashable.
  const resolvedTask = context.task?.taskFile
    ? resolveIntegrationTaskPath(context.task.taskFile, context.missionWorktree, baseWorktree)
    : '';
  const taskRelative = typeof resolvedTask === 'string' && resolvedTask
    ? path.relative(baseWorktree, resolvedTask).split(path.sep).join('/')
    : '';
  const missionOwned = [
    taskRelative,
    taskRelative ? path.join('backlog/completed', path.basename(taskRelative)).split(path.sep).join('/') : '',
    context.missionDir ? path.relative(baseWorktree, context.missionDir).split(path.sep).join('/') : '',
  ].filter(Boolean);

  context.mainDirtyEntries.forEach((entry: string) => {
    // Extract the file path from git status --porcelain format (columns 3+)
    const filePath = entry.slice(3);
    if (!filePath) { return; }
    // A first-run config is untracked by design. If the squash lands it,
    // restore drops the stash after confirming the landed file is preserved.
    const isRecoverableFirstRunConfig = entry.startsWith('?? ') && filePath === 'config/agents.json';
    const isCloseoutCollision = !isRecoverableFirstRunConfig && isCloseoutPath(missionOwned, filePath);
    // A dirty path that is an ancestor of a payload path (or vice versa) is a
    // file-versus-directory collision the region probe cannot repair.
    const containmentCollision = overlapPaths.some(missionPath => missionPath && missionPath !== filePath
      && (missionPath.startsWith(filePath + '/') || filePath.startsWith(missionPath + '/')));
    const payloadPath = overlapPaths.find(missionPath => missionPath === filePath);
    // A staged-then-modified entry (index letter is not a space or `?`) has
    // two edited copies; the probe checks both because the stash restores both.
    const staged = entry[0] !== ' ' && entry[0] !== '?';
    // A missing or failing probe boundary is unverifiable preservation: the
    // entry stays a collision rather than a silent pass.
    const mergesCleanly = !isCloseoutCollision && !containmentCollision && Boolean(payloadPath)
      && (() => { try { return payloadMergesCleanly(target, context, filePath, staged); } catch { return false; } })();
    // An overlapping dirty path only collides when its edit is not a cleanly
    // mergeable independent region (PX-0122): those are stashable like any
    // unrelated local work.
    (isCloseoutCollision || containmentCollision || (payloadPath && !mergesCleanly) ? collidingEntries : stashedEntries).push(entry);
  });

  if (collidingEntries.length > 0) {
    // Upgrade to FAIL — colliding dirty paths will be lost or corrupted by closeout
    report.failures.push('main-dirty-overlap');
    fmt.log.fail(`[STASH] Integration checkout dirty: overlapping paths detected that collide with integrate closeout.`);
    collidingEntries.forEach(entry => report.log(fmt.status('WARN', `  - ${entry}`)));
    fmt.log.fail('Recovery steps:');
    fmt.log.fail(`  1. Commit or discard the overlapping changes in ${baseWorktree}`);
    const paths = collidingEntries.map(entry => quoteShellWord(entry.slice(3))).join(' ');
    fmt.log.fail(`     git -C ${quoteShellWord(baseWorktree)} --literal-pathspecs add -- ${paths}`);
    fmt.log.fail(`  2. Retry: px integrate ${context.slug} --dry-run`);
  } else if (stashedEntries.length > 0) {
    // Non-colliding dirty paths are safe to stash and restore around the landing
    report.warnings.push('main-dirty');
    fmt.log.warn(`[STASH] Integration checkout dirty: ${baseWorktree} has uncommitted changes that will be stashed temporarily`);
    stashedEntries.forEach(entry => report.log(fmt.status('INFO', `  - ${entry}`)));
  } else {
    report.detail('Integration checkout dirty state: clean');
  }
}

/**
 * The three-way region probe for one payload path (PX-0122). The ancestor is
 * the merge base the payload diff itself uses, so commits main received after
 * the split are never mistaken for mission reverts. A path the payload
 * deletes, a missing merge base, or any probe failure stays a collision; a
 * path with no ancestor only merges cleanly when the dirty copy is
 * byte-identical to the payload, which the stash restores exactly.
 */
function payloadMergesCleanly(target: CheckoutTarget, context: IntegrationContext, filePath: string, staged: boolean): boolean {
  const { baseWorktree, baseBranch, gitFn, regionMergeIsCleanFn } = target;
  const missionSpec = `${context.branch}:${filePath}`;
  if (gitFn(['-C', baseWorktree, 'rev-parse', '-q', '--verify', missionSpec]).status !== 0) { return false; }
  const mergeBase = gitFn(['-C', baseWorktree, 'merge-base', baseBranch, context.branch]);
  if (mergeBase.status !== 0 || !mergeBase.stdout.trim()) { return false; }
  const ancestor = `${mergeBase.stdout.trim()}:${filePath}`;
  if (gitFn(['-C', baseWorktree, 'rev-parse', '-q', '--verify', ancestor]).status !== 0) {
    // No ancestor blob: untracked first-run work only survives when it is
    // byte-identical to what lands; a tracked deletion is unverifiable.
    return regionMergeIsCleanFn(baseWorktree, null, missionSpec, filePath, staged);
  }
  return regionMergeIsCleanFn(baseWorktree, ancestor, missionSpec, filePath, staged);
}

/**
 * Revalidates that no dirty path collides with the landing payload after a
 * rebase or base refresh moved the landing candidate (PX-0122). The dirty
 * state is re-read live, not from the context: an edit that landed after the
 * context was built must still be classified against the final candidate.
 * Returns the colliding entries, or an empty list when the dirty checkout is
 * still safely preservable; `payloadUnreadable` marks a payload inspection
 * failure the caller must treat as unverifiable preservation, never as a pass.
 * `liveEntries` is the lossless live dirty scan in the context builder's own
 * status contract, so a successful scan can be carried into the stash decision
 * instead of the entries captured when the context was built.
 */
export function integrationDirtyPreservationCollisions(
  context: IntegrationContext,
  ports: IntegrateWorkflowPorts,
  target: { baseWorktree: string; baseBranch: string; gitFn: IntegrateGitRunner; regionMergeIsCleanFn: IntegrateCheckoutPort['regionMergeIsClean'] },
): { collisions: string[]; payloadUnreadable: boolean; liveEntries: string[] } {
  const report: PreflightReport = { failures: [], warnings: [], log: () => {}, detail: () => {} };
  const full: CheckoutTarget = {
    ...target,
    detectRebaseStateFn: ports.git.detectRebaseState,
    getUnresolvedIndexConflictsFn: ports.checkout.getUnresolvedIndexConflicts,
    conventionalWorktreePathFn: ports.missionPaths.conventionalWorktreePath,
  };
  // The context builder's exact status contract: rename detection off (a staged
  // rename reports the destination, which the payload also adds) and every
  // untracked file listed, so this scan and the captured entries agree.
  const statusResult = receivingStatus(target.baseWorktree, target.gitFn);
  if (statusResult.status !== 0) {
    return { collisions: context.mainDirtyEntries.slice(), payloadUnreadable: true, liveEntries: [] };
  }
  // Keep the porcelain codes so a staged-then-modified entry still probes both copies.
  const liveEntries = statusResult.stdout.split('\0').filter(Boolean);
  if (liveEntries.length === 0) { return { collisions: [], payloadUnreadable: false, liveEntries: [] }; }
  const overlapPaths = closeoutPaths(report, context, full);
  const payloadUnreadable = report.failures.includes('main-dirty-payload');
  const resolvedTask = context.task?.taskFile
    ? resolveIntegrationTaskPath(context.task.taskFile, context.missionWorktree, target.baseWorktree)
    : '';
  const taskRelative = typeof resolvedTask === 'string' && resolvedTask
    ? path.relative(target.baseWorktree, resolvedTask).split(path.sep).join('/')
    : '';
  const missionOwned = [
    taskRelative,
    taskRelative ? path.join('backlog/completed', path.basename(taskRelative)).split(path.sep).join('/') : '',
    context.missionDir ? path.relative(target.baseWorktree, context.missionDir).split(path.sep).join('/') : '',
  ].filter(Boolean);
  const collisions: string[] = [];
  liveEntries.forEach((entry: string) => {
    const filePath = entry.slice(3);
    // A payload the inspection cannot read is unverifiable preservation: every
    // dirty path is a collision rather than a silent pass over an empty list.
    if (payloadUnreadable) { collisions.push(entry); return; }
    const isRecoverableFirstRunConfig = entry.startsWith('?? ') && filePath === 'config/agents.json';
    const containmentCollision = overlapPaths.some(missionPath => missionPath && missionPath !== filePath
      && (missionPath.startsWith(filePath + '/') || filePath.startsWith(missionPath + '/')));
    const payloadPath = overlapPaths.find(missionPath => missionPath === filePath);
    const closeoutCollision = !isRecoverableFirstRunConfig && isCloseoutPath(missionOwned, filePath);
    // The probe runs only for an exact payload path that carries no collision,
    // exactly as checkDirtyEntries guards it: an unconditional probe would
    // launch a rev-parse per unrelated untracked entry on every scan, and the
    // outcomes are discarded for every non-payload path (PX-0122 round 10 F33).
    const preservesCleanly = !closeoutCollision && !containmentCollision && Boolean(payloadPath)
      && (() => { try { return payloadMergesCleanly(full, context, filePath, entry[0] !== ' ' && entry[0] !== '?'); } catch { return false; } })();
    const collides = closeoutCollision || containmentCollision
      || (Boolean(payloadPath) && !preservesCleanly);
    if (collides) { collisions.push(entry); }
  });
  return { collisions, payloadUnreadable, liveEntries };
}

export function checkIntegrationCheckout(report: PreflightReport, context: IntegrationContext, ports: IntegrateWorkflowPorts, target: CheckoutTarget) {
  const { failures, warnings, log, detail } = report;
  const { baseWorktree, baseBranch } = target;

  if (context.mainBranch === baseBranch) {
    detail(`Integration checkout branch: ${baseWorktree} is on ${baseBranch}`);
  } else {
    failures.push('main-branch');
    log(fmt.status('FAIL', `Integration checkout branch: expected ${baseBranch}, found ${context.mainBranch || '(detached HEAD)'}`));
    log(fmt.status('INFO', `Retry with: git -C ${baseWorktree} checkout ${baseBranch}`));
  }

  // Dirty-path stash advice is moot while unmerged entries already block the checkout.
  if (checkRebaseAndIndex(report, context, target)) {
    detail('Integration checkout dirty state: not evaluated while unresolved index entries block the checkout');
  } else {
    checkDirtyEntries(report, context, target);
  }

  const cwd = context.executionCheckout;
  const gitDir = path.join(cwd, '.git');
  const isMainRepo = ports.fileSystem.existsSync(gitDir) && !ports.fileSystem.isSymbolicLink(gitDir);
  // Running `px integrate` from the mission's own worktree is the documented
  // flow, not an anomaly.
  const insideMissionWorktree = () => {
    const missionWorktree = target.conventionalWorktreePathFn(context.slug);
    return cwd === missionWorktree || cwd.startsWith(missionWorktree + path.sep);
  };
  if (isMainRepo && cwd === baseWorktree) {
    detail('Backlog context: resolves to main repository');
  } else if (insideMissionWorktree()) {
    // integrate chdir's to the integration checkout before any closeout write.
    // Warning about it trained operators to ignore the warning line; keep the
    // fact, drop the false alarm (TASK-2479).
    detail(`Backlog context: invoked from the mission worktree; closeout runs in ${baseWorktree}`);
  } else {
    warnings.push('backlog-context');
    log(fmt.status('WARN', `Backlog context: does not resolve to ${baseWorktree}. (Ignore if running from worktree to test dry-run; post-squash closeout still requires the local integration checkout).`));
  }
}