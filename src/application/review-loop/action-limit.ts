import type { ReviewStepAction } from '../ports/review-action-history.js';
import type { LoopContext } from './round.js';

/** A direct operator entry always retains this many runnable mechanisms. */
export const OPERATOR_RUNNABLE_ACTIONS = 5;

/** Internal control-flow signal: the escalation was already persisted and emitted. */
export class ReviewActionLimitReached extends Error {
  readonly reviewActionLimitReached = true;

  constructor(limit: number) {
    super(actionLimitDetail(limit));
    this.name = 'ReviewActionLimitReached';
  }
}

export function isReviewActionLimitReached(error: unknown): error is ReviewActionLimitReached {
  return (error as { reviewActionLimitReached?: unknown } | null)?.reviewActionLimitReached === true;
}

export function actionLimitDetail(limit: number): string {
  return `action limit ${limit} reached`;
}

/** Recognize the persisted intervention reason produced by actionLimitDetail. */
export function isActionLimitDetail(reason: string): boolean {
  return /^action limit [1-9]\d* reached$/.test(reason);
}

/** Whether the lifetime count has reached the supplied invocation ceiling. */
export function reviewActionLimitReached(count: number, limit: number | null): boolean {
  return limit !== null && count >= limit;
}

/** The configured ceiling, or the larger ceiling fixed for this operator invocation. */
export function effectiveReviewActionLimit(context: LoopContext): number {
  return context.effectiveActionLimit ?? context.actionLimit;
}

/** Fix the recovered continuation's allowance immediately before its first fresh-round leg. */
export function reserveOperatorFreshRound(context: LoopContext, round: number): void {
  if (!context.operatorInvocation || context.operatorAllowanceReserved
    || context.operatorAllowanceRecoveryRound === undefined
    || round <= context.operatorAllowanceRecoveryRound) { return; }
  context.effectiveActionLimit = Math.max(effectiveReviewActionLimit(context),
    context.actionCount + OPERATOR_RUNNABLE_ACTIONS + 1);
  context.operatorAllowanceReserved = true;
}

/** Reload the lifetime count at entry; an unavailable history is never treated as zero. */
export async function loadReviewActionCount(context: LoopContext): Promise<boolean> {
  if (context.dryRun) { return true; }
  try {
    context.actionCount = await context.ports.actionHistory.count();
  } catch (error) {
    await context.escalateToHumanReview(`ACTION_HISTORY_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  if (context.effectiveActionLimit === undefined) {
    // The ceiling record does not run its mechanism. Recovery cost is unknown at
    // entry, so a stopped continuation fixes its fresh-round reserve at that boundary.
    context.effectiveActionLimit = context.operatorInvocation
      ? Math.max(context.actionLimit, context.actionCount + OPERATOR_RUNNABLE_ACTIONS + 1)
      : context.actionLimit;
  }
  if (!reviewActionLimitReached(context.actionCount, effectiveReviewActionLimit(context))) { return true; }
  await stopAtLimit(context, context.actionCount);
  return false;
}

/**
 * Commit one action start before its mechanism runs. The limit action is retained
 * as action N and hands off without launching the mechanism, so action N+1 can
 * never begin after restart.
 */
export async function startReviewAction(context: LoopContext, action: ReviewStepAction,
  correlation: string, changeIdentity = context.ports.preReview.head() ?? 'unknown'): Promise<boolean> {
  if (context.dryRun) { return true; }
  const limit = effectiveReviewActionLimit(context);
  if (reviewActionLimitReached(context.actionCount, limit)) {
    await stopAtLimit(context, context.actionCount);
    return false;
  }
  try {
    const record = await context.ports.actionHistory.record({
      action, correlation, changeIdentity, configuredLimit: limit,
    });
    context.actionCount = Math.max(context.actionCount, record.actionSequence);
  } catch (error) {
    await context.escalateToHumanReview(`ACTION_HISTORY_UNAVAILABLE: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
  if (!reviewActionLimitReached(context.actionCount, limit)) { return true; }
  await stopAtLimit(context, context.actionCount);
  return false;
}

async function stopAtLimit(context: LoopContext, count: number): Promise<void> {
  const limit = effectiveReviewActionLimit(context);
  const detail = actionLimitDetail(limit);
  await context.escalateToHumanReview(detail);
  context.emit({ kind: 'action-limit-reached', count, limit });
}
