import { createHash, randomUUID } from 'node:crypto';
import type { ReviewRound as StoredReviewRound } from '../../domain/review.js';
import { isArtifactInfraFailure, type ReviewLoopPorts } from '../ports/review-round.js';
import { hasCompletedResponseAtHead } from '../rebase-identity.js';
import { readSelectedResponse, selectedResponseAuthority, type Disposition } from './implementer-response.js';
import type { LoopContext, ReviewRound } from './round.js';

/** The rejection a repair answers. A new round, revision or decision is a different turn. */
export function repairTurn({ number, startedAt, subject, decision }: StoredReviewRound): string {
  return JSON.stringify({ number, startedAt, subject, decision });
}

/**
 * A response ID in UUID form. The leading groups identify the repair turn, so a
 * resume can find an answer an interrupted attempt left behind. The last group
 * is unique per launch, so a late agent cannot answer for a newer one.
 */
export function responseIdentity(turn: string | undefined): string {
  return turn === undefined ? randomUUID() : `${turnPrefix(turn)}${randomUUID().slice(-12)}`;
}

function turnPrefix(turn: string): string {
  const digest = createHash('sha256').update(turn).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-`;
}

function pendingResponse(context: LoopContext, turn: string | undefined): string | null {
  if (turn === undefined) { return null; }
  return context.ports.artifacts.pendingImplementerResponse?.(context.identities.implementer, turnPrefix(turn)) ?? null;
}

export function hasPendingResponse(context: LoopContext, turn: string | undefined): boolean {
  return pendingResponse(context, turn) !== null;
}

/** Whether the recorded implementer answered this repair, durably or in a submission still to be recorded. */
export async function recordedImplementerHasAnswer(ports: ReviewLoopPorts, slug: string, actual: string): Promise<boolean> {
  return hasCompletedResponseAtHead(ports.missionStore!, slug, ports.preReview.head(), ports.preReview.sameReviewedChange,
    round => Boolean(ports.artifacts.pendingImplementerResponse?.(actual, turnPrefix(repairTurn(round)))));
}

export function stopOnResponseStorageFailure(context: LoopContext, id: string, error: unknown): 'stop' {
  const reason = error instanceof Error ? error.message : String(error);
  context.ports.output.error(`Could not reconcile implementer response ${id}: ${reason}. A submitted answer is kept. Check storage, then run px review ${context.slug}.`);
  context.exit(1);
  return 'stop';
}

/**
 * Settle an answer that an earlier attempt at this same turn submitted but could
 * not record. It passes the checks of a fresh answer, including implementer and
 * HEAD. A rejected answer is reported and leaves the repair to a new launch.
 */
export async function reconcilePendingResponse(context: LoopContext, round: ReviewRound, disposition: Disposition,
  turn: string | undefined): Promise<'stop' | null> {
  const { response } = disposition;
  // A test repair is bound to its own policy run, so only a new launch can answer it.
  if (!response || response.tests || disposition.value || context.dryRun) { return null; }
  let id = response.id;
  try {
    const pending = pendingResponse(context, turn);
    if (!pending) { return null; }
    id = pending;
    const saved: Disposition = { ...disposition, response: { ...response, id }, responseAuthority: await selectedResponseAuthority(context) };
    context.ports.output.log(`Checking the repair answer already submitted for round ${round.attempt} of ${context.slug}.`);
    const answer = await readSelectedResponse(context, round, saved, saved.response!, false);
    if (answer === 'stop') { context.exit(1); return 'stop'; }
    if (answer.ok) {
      disposition.value = answer.disposition;
      disposition.validatedRevision = saved.validatedRevision;
      return null;
    }
    if (isArtifactInfraFailure(answer.failureReason)) {
      return stopOnResponseStorageFailure(context, id, answer.diagnostic ?? 'the answer could not be recorded');
    }
    if (answer.diagnostic) { context.ports.output.error(`The submitted repair answer cannot be used: ${answer.diagnostic}`); }
    return null;
  } catch (error) {
    return stopOnResponseStorageFailure(context, id, error);
  }
}
