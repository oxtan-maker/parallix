import * as fmt from './presentation/cli-format.js';
import { failureReason } from '../domain/failure-reason.js';
import type { GitCommandResult } from './ports/rebase-workflow.js';
import { isCancellation, markRebaseInterrupted, runRebaseGit, type RebaseContext } from './rebase-context.js';
import type { GitLockEvidence, GitLockWaitOutcome } from './ports/git-contention.js';

function stopLockRecovery(ctx: RebaseContext, evidence: GitLockEvidence, reason: string, output: string): null {
  if (reason === 'cancelled') { markRebaseInterrupted(ctx); }
  ctx.rebaseFailureReason = failureReason(reason === 'cancelled' ? 'process-terminated' : 'git-failed', 'git',
    { operation: 'rebase', lockPath: evidence.lockPath, family: evidence.family, reason });
  ctx.port.onFailure?.({ kind: 'other', operation: 'rebase', output, failureReason: ctx.rebaseFailureReason });
  fmt.log.fail(output);
  ctx.port.exit(1);
  return null;
}

/** Lock waiting is admission, never a resolver attempt. Git state owns the next
 * command; only a confirmed paused rebase may continue. No generic replay. */
export async function recoverRebaseLock(ctx: RebaseContext, first: GitCommandResult, args: string[]): Promise<GitCommandResult | null> {
  const contention = ctx.port.gitContention;
  if (!contention) { return first; }
  let result = first;
  let invocation = { cwd: ctx.executionRoot, args };
  for (;;) {
    const evidence = contention.inspect(result, invocation);
    if (!evidence || evidence.kind !== 'lock-contention') { return result; }
    fmt.log.info(`Waiting for Git ${evidence.scope} resource ${evidence.lockPath}; owner ${evidence.owner}.`);
    let waited: GitLockWaitOutcome;
    try {
      waited = await contention.waitForRelease(evidence, {
        onWaiting: state => fmt.log.info(`Waiting for Git ${state.scope} resource ${state.lockPath}; owner ${state.owner}; ${state.waitedMs}ms.`),
      });
    } catch (error) {
      return stopLockRecovery(ctx, evidence, isCancellation(error) ? 'cancelled' : 'wait-failed',
        `Git wait cancelled or failed: ${String(error)}; ${evidence.diagnostics}. Lock and sequencer preserved.`);
    }
    if (!waited.released) {
      return stopLockRecovery(ctx, evidence, waited.stopReason,
        `Git wait stopped (${waited.stopReason}): ${evidence.diagnostics}; owner ${evidence.owner}. Lock and sequencer preserved. Inspect git status before continuing.`);
    }
    // HEAD/ref/config failures can follow hooks or ref updates. Their effects
    // are not proven by a paused sequencer, so leave reconciliation to its owner.
    if (evidence.family !== 'index') {
      return stopLockRecovery(ctx, evidence, 'uncertain-effects',
        `Git lock released (${evidence.family}), but prior hook/ref effects are uncertain. Inspect git status and refs before continuing; original command was not replayed.`);
    }
    const state = ctx.port.detectRebaseState(ctx.executionRoot);
    if (state.unmergedFiles.length) {
      return { ...result, failureReason: failureReason('git-conflict', 'git', { operation: 'rebase' }), status: 1,
        stderr: state.unmergedFiles.map(file => `CONFLICT (content): Merge conflict in ${file}`).join('\n') };
    }
    if (!state.inProgress || state.otherOperation || ('branch' in state && state.branch !== ctx.branch)) {
      return stopLockRecovery(ctx, evidence, 'unsafe-continuation',
        `Git lock released but rebase progress cannot be safely continued (${evidence.diagnostics}). Inspect git status and refs; original command was not replayed.`);
    }
    invocation = { cwd: ctx.executionRoot, args: ['-C', ctx.executionRoot, '-c', 'core.editor=true', '-c', 'merge.autoedit=no', 'rebase', '--continue'] };
    result = runRebaseGit(ctx, invocation.args);
  }
}
