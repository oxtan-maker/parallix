/**
 * Recording a consumed reviewer verdict through the review round owner.
 *
 * A reviewer artifact is a verdict, not just prose: it must persist the round decision, retry
 * only an unpinned compare-and-swap conflict, and leave the lane move to whoever owns the
 * promotion (PX-0077 round 9). This module owns that recording half; the artifact reader owns
 * reading and mirroring, and `review-round.ts` owns the decision itself.
 */
import * as fmt from '../../application/presentation/cli-format.js';
import { failureReason } from '../../domain/failure-reason.js';
import { recordApproval, recordRequestedChanges, type ReviewRoundResult } from './review-round.js';
import { reviewerResultAttribution } from './reviewer-result-attribution.js';
import type { ReviewFinding } from '../../domain/review.js';
import { REVIEW_PUBLICATION_WRITE_ATTEMPTS, type ReviewEventDraft } from './review-publication.js';
import type { ReviewerArtifactOptions } from './review-reviewer-artifacts.js';

/**
 * Record the decision itself, not just its prose. Without it the round keeps
 * `decision: null`, the Mission never leaves `review` through `request-changes`,
 * and the next review preparation cannot open round N+1.
 */
async function recordReviewerChangeRequest(slug: string, reviewer: string, findings: readonly ReviewFinding[], outcomeMessage: string, publicationEvents: readonly ReviewEventDraft[] | undefined, options: ReviewerArtifactOptions, log: (_msg: string) => void, error: (_msg: string) => void) {
  const recordRequestedChangesFn = options.recordRequestedChangesFn || recordRequestedChanges;
  const write = () => recordRequestedChangesFn(slug, {
    findings,
    comment: outcomeMessage,
    decidedAt: new Date().toISOString(),
    revision: options.revision,
    ...(options.observedRound ? { observedRound: options.observedRound } : {}),
    ...(options.output?.authority === 'operator' ? { source: { kind: 'operator' as const, author: reviewer } } : {}),
    ...(options.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }),
    ...(options.output?.authority === 'operator' ? {} : { result: reviewerResultAttribution(reviewer, options.processResult) }),
    publicationEvents,
  }, { missionStore: options.missionStore, lifecycleService: options.lifecycleService });
  const decision = await recordConcurrentReviewerDecision(write, options);
  if (decision.outcome === 'failed') {
    error(fmt.status('FAIL', `Could not record the reviewer decision for ${slug}: ${decision.diagnostic}`));
    return { failureReason: failureReason('infrastructure', 'review-preparation'), consumed: true as const, ok: false as const, diagnostic: `Reviewer decision persist failed: ${decision.diagnostic}` };
  }
  if (decision.outcome === 'unchanged') {
    log(fmt.status('INFO', `Reviewer decision for ${slug} already recorded (${decision.reason}).`));
    if (decision.requestAlreadyAnswered) {
      return { consumed: true as const, ok: true as const, reviewState: 'REQUEST_CHANGES' as const };
    }
  }
  return null;
}

export async function recordReviewerApproval(slug: string, reviewer: string, outcomeMessage: string, options: ReviewerArtifactOptions, log: (_msg: string) => void, error: (_msg: string) => void) {
  const recordApprovalFn = options.recordApprovalFn || recordApproval;
  const write = () => recordApprovalFn(slug, {
    comment: outcomeMessage,
    decidedAt: new Date().toISOString(),
    revision: options.revision,
    ...(options.observedRound ? { observedRound: options.observedRound } : {}),
    source: options.providerEnabled ? { kind: 'provider', provider: 'forgejo' } : { kind: 'local' },
    promotion: 'verdict',
    ...(options.expectedVersion === undefined ? {} : { expectedVersion: options.expectedVersion }),
    ...(options.output?.authority === 'operator' ? {} : {
      result: reviewerResultAttribution(reviewer, options.processResult),
    }),
  }, { missionStore: options.missionStore, lifecycleService: options.lifecycleService });
  const decision = await recordConcurrentReviewerDecision(write, options);
  if (decision.outcome === 'failed') {
    error(fmt.status('FAIL', `Could not record the approve decision for ${slug}: ${decision.diagnostic}`));
    return { failureReason: failureReason('infrastructure', 'review-preparation'), consumed: true as const, ok: false as const, diagnostic: `Reviewer decision persist failed: ${decision.diagnostic}` };
  }
  if (decision.outcome === 'unchanged') {
    log(fmt.status('INFO', `Reviewer decision for ${slug} already recorded (${decision.reason}).`));
  }
  return null;
}

/** Concurrent child verdicts retry only an unpinned compare-and-swap conflict. */
async function recordConcurrentReviewerDecision(write: () => Promise<ReviewRoundResult>, options: ReviewerArtifactOptions): Promise<ReviewRoundResult> {
  if (options.expectedVersion !== undefined) { return write(); }
  // A peer can publish, record its verdict and settle while this child writes.
  // Use the publication budget only when each read checks the original round.
  const maxAttempts = options.observedRound ? REVIEW_PUBLICATION_WRITE_ATTEMPTS : 3;
  let result: ReviewRoundResult = { outcome: 'failed', diagnostic: 'Reviewer decision was not attempted' };
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    result = await write();
    if (result.outcome !== 'failed' || result.kind !== 'stale-write') { return result; }
  }
  return result;
}

export async function recordReviewerArtifactDecision(slug: string, reviewer: string, reviewVerdict: string, typedFindings: readonly ReviewFinding[], reviewOutcome: string, publicationEvents: readonly ReviewEventDraft[] | undefined, options: ReviewerArtifactOptions, log: (message: string) => void, error: (message: string) => void) {
  if (reviewVerdict === 'request-changes') {
    const recorded = await recordReviewerChangeRequest(slug, reviewer, typedFindings, reviewOutcome, publicationEvents, options, log, error);
    if (recorded) { return recorded; }
  } else if (reviewVerdict === 'approve' && options.missionStore) {
    const recorded = await recordReviewerApproval(slug, reviewer, reviewOutcome, options, log, error);
    if (recorded) { return recorded; }
  }

  return null;
}
