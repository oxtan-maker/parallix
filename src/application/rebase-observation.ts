import type { RebaseContext } from './rebase-context.js';
import { rebaseWasInterrupted } from './rebase-context.js';
import * as fmt from './presentation/cli-format.js';
import { isTerminalRebaseOutcome, type RebaseObservationFields, type RebaseObservationInput,
  type RebaseObservationStage } from './ports/rebase-workflow.js';

type ApplicableRebaseOutcome = Exclude<RebaseObservationInput['outcome'], 'inapplicable'>;

export function completedRebaseOutcome(ctx: RebaseContext, revisionAfter: string | null): ApplicableRebaseOutcome {
  if (ctx.rebaseConflicts?.length) { return 'resolved'; }
  return revisionAfter === ctx.movedFrom ? 'no-op' : 'clean';
}

export async function observeRebase(ctx: RebaseContext, outcome: ApplicableRebaseOutcome, revisionAfter: string | null): Promise<void> {
  if (!ctx.port.observeRebase || !ctx.rebaseObservationId) { return; }
  const attempt = ctx.rebaseAttempt ?? 1;
  const snapshot = `rebase:${ctx.rebaseObservationId}:${attempt}:${outcome}`;
  await ctx.port.observeRebase({ id: ctx.rebaseObservationId, missionId: ctx.slug, root: ctx.executionRoot,
    stage: ctx.port.rebaseObservationStage ?? 'direct-rebase', attempt, outcome,
    baseBranch: ctx.baseBranch, revisionBefore: ctx.movedFrom, revisionAfter,
    ...(outcome === 'failed' && ctx.rebaseFailureReason ? { failureReason: ctx.rebaseFailureReason } : {}),
    conflicts: ctx.rebaseConflicts ?? [], dependencies: ctx.rebaseObservationPredecessor ? [ctx.rebaseObservationPredecessor] : [], occurredAt: new Date().toISOString() });
  ctx.rebaseObservationPredecessor = snapshot;
  if (isTerminalRebaseOutcome(outcome)) { ctx.rebaseTerminalObserved = true; }
}

/** Retain diagnostic skip telemetry without making its storage a workflow dependency. */
export async function observeInapplicableRebaseBestEffort(port: RebaseObservationFields | null, stage: RebaseObservationStage, input: {
  readonly missionId: string; readonly root: string; readonly baseBranch: string | null; readonly reason: string;
}, onError: (cause: unknown) => void): Promise<void> {
  if (!port) { return; }
  try {
    const id = port.newRebaseObservationId();
    await port.observeRebase({ id, missionId: input.missionId, root: input.root,
      stage, attempt: 1, outcome: 'inapplicable',
      inapplicability: input.reason, baseBranch: input.baseBranch, revisionBefore: null, revisionAfter: null,
      conflicts: [], dependencies: [], occurredAt: new Date().toISOString() });
  } catch (cause) { onError(cause); }
}

export function formatInapplicableRebaseWarning(stage: 'pre-review' | 'integration', missionId: string,
  cause: unknown): string {
  const continuation = stage === 'pre-review' ? 'review submission' : 'integration';
  return `Could not retain ${stage} rebase inapplicability for ${missionId}: ${cause instanceof Error ? cause.message : String(cause)}. Continuing ${continuation}.`;
}

/**
 * Give a started attempt that is ending without a terminal its failed one. The
 * attempt a cancellation ended keeps its cancellation evidence instead.
 * A storage failure is reported but must not replace the command's own exit status.
 */
export async function settleUnfinishedRebase(ctx: RebaseContext): Promise<void> {
  if (ctx.rebaseTerminalObserved || rebaseWasInterrupted(ctx)) { return; }
  let revisionAfter: string | null = null;
  try { revisionAfter = currentRevision(ctx); } catch { /* The terminal does not depend on this lookup. */ }
  try { await observeRebase(ctx, 'failed', revisionAfter); }
  catch (cause) {
    fmt.log.warn(`Could not retain the failed rebase observation for ${ctx.slug}: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
}

export function currentRevision(ctx: RebaseContext): string | null {
  return (ctx.gitFn(['-C', ctx.executionRoot, 'rev-parse', 'HEAD']).stdout || '').trim() || null;
}
