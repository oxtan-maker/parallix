import { verdictBlockForReview } from '../../application/review-verdict-readiness.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { currentReviewRound, type Review } from '../../domain/review.js';
import { attachReviewerResult } from './reviewer-result-attribution.js';
import type { MissionStore, MissionVersion } from '../../application/domain-ports.js';
import { approvalLaneDiagnostic } from './review-approval-legality.js';
import type { ApprovalInput, ReviewRoundPorts, ReviewRoundResult } from './review-round.js';

/** A round whose verdict cannot be recorded because the workflow blocks the decision. */
export function blockedApproval(slug: string, review: Review): ReviewRoundResult {
  const workflowBlock = verdictBlockForReview(slug, review)!;
  return { outcome: 'failed', diagnostic: workflowBlock.diagnostic, workflowBlock };
}

/**
 * Re-attests an already-recorded approval. A `command` promotion also finishes the
 * `review → integration` boundary a crashed command may have left unfinished (TASK-2579);
 * a `verdict` promotion owns no boundary, so replaying the verdict adds nothing.
 */
export async function replayRecordedApproval(
  slug: string,
  input: ApprovalInput,
  mission: Mission & { review: Review },
  version: MissionVersion,
  store: MissionStore,
  ports: ReviewRoundPorts,
): Promise<ReviewRoundResult> {
  // Pre-cutover approvals remain legacy records; attributed rounds accept another publication.
  const review = currentReviewRound(mission.review).reviewerResults === undefined
    ? mission.review : attachReviewerResult(mission.review, 'approved', input, []);
  const savedVersion = review === mission.review ? version : await store.save({ ...mission, review }, version);
  const replayed = input.promotion === 'verdict' ? null
    : await replayApprovalTransition(slug, input.decidedAt, { ...mission, review }, savedVersion, ports);
  return replayed ?? (review === mission.review
    ? { outcome: 'unchanged', reason: 'review is already approved' } : { outcome: 'recorded' });
}

/** The phase and lane an approve verdict may be recorded against. */
export function approvalRejection(slug: string, mission: Mission & { review: Review }, status: string): ReviewRoundResult | null {
  if (status !== 'awaiting-review') { return blockedApproval(slug, mission.review); }
  if (['review', 'integration', 'active'].includes(mission.status)) { return null; }
  return {
    outcome: 'failed',
    diagnostic: `Approve cannot be recorded for ${slug}: ${approvalLaneDiagnostic(slug, mission.status)}`,
  };
}

/**
 * TASK-2514: approve the awaiting-review round of a Mission whose lane a manual
 * repair left active. The decision and the `active → integration` move commit
 * in one lifecycle transition, so a refused transition never leaves an approval
 * attached to an active Mission (the TASK-2579 shape).
 */
export async function approveRepairedActiveLane(
  slug: string,
  decidedAt: string,
  version: MissionVersion,
  review: Review,
  ports: ReviewRoundPorts,
): Promise<ReviewRoundResult> {
  if (!ports.lifecycleService) {
    return { outcome: 'failed', diagnostic: `Approve cannot be recorded for ${slug}: the Mission is active and no lifecycle service is bound to move it to integration` };
  }
  const round = currentReviewRound(review);
  const transition = await ports.lifecycleService.transition({
    operationId: `review-approve:${slug}`,
    missionId: missionId(slug), expectedVersion: version, capabilities: new Set(['mission:transition']),
    command: { type: 'approve', review }, actor: round.reviewer, occurredAt: decidedAt,
    idempotencyKey: `approve:${slug}:round-${round.number}`,
  });
  if (transition.status === 'completed') { return { outcome: 'recorded' }; }
  return { outcome: 'failed', diagnostic: `active → integration transition failed for ${slug}: ${transition.error?.message ?? 'unknown failure'}` };
}

/**
 * TASK-2582: a `command` approval may not report success from a lane the
 * `review → integration` boundary cannot leave. `integration` is already the
 * destination, so the recorded decision stands with no lane move.
 */
export async function transitionApprovedReview(
  slug: string,
  decidedAt: string,
  mission: Mission,
  version: MissionVersion,
  review: Review,
  ports: ReviewRoundPorts,
): Promise<ReviewRoundResult | null> {
  if (mission.status !== 'review' && mission.status !== 'integration') {
    return {
      outcome: 'failed',
      diagnostic: `review → integration transition failed for ${slug}: ${approvalLaneDiagnostic(slug, mission.status)}`,
    };
  }
  if (!ports.lifecycleService || mission.status !== 'review') { return null; }
  const round = currentReviewRound(review);
  const transition = await ports.lifecycleService.transition({
    operationId: `review-approve:${slug}`,
    missionId: missionId(slug), expectedVersion: version, capabilities: new Set(['mission:transition']),
    command: { type: 'approve', review }, actor: round.reviewer, occurredAt: decidedAt,
    idempotencyKey: `approve:${slug}:round-${round.number}`,
  });
  if (transition.status === 'completed') { return null; }
  return { outcome: 'failed', diagnostic: `review → integration transition failed for ${slug}: ${transition.error?.message ?? 'unknown failure'}` };
}

async function replayApprovalTransition(
  slug: string,
  decidedAt: string,
  mission: Mission,
  version: MissionVersion,
  ports: ReviewRoundPorts,
): Promise<ReviewRoundResult | null> {
  if (!('review' in mission) || !mission.review) { return null; }
  // TASK-2582: a replay over a Mission that never reached the review lane is
  // the TASK-2579 stranded shape. It fails loudly instead of reporting the
  // approval as already handled.
  if (mission.status === 'integration') {
    return { outcome: 'unchanged', reason: 'mission is already in integration' };
  }
  if (mission.status !== 'review') {
    return {
      outcome: 'failed',
      diagnostic: `review → integration replay failed for ${slug}: ${approvalLaneDiagnostic(slug, mission.status)}`,
    };
  }
  if (!ports.lifecycleService) { return null; }
  const round = currentReviewRound(mission.review);
  const transition = await ports.lifecycleService.transition({
    operationId: `review-approve:${slug}`,
    missionId: missionId(slug),
    expectedVersion: version,
    capabilities: new Set(['mission:transition']),
    command: { type: 'approve', review: mission.review },
    actor: round.reviewer,
    occurredAt: round.decision?.decidedAt ?? decidedAt,
    idempotencyKey: `approve:${slug}:round-${round.number}`,
  });
  if (transition.status === 'completed') { return { outcome: 'recorded' }; }
  return {
    outcome: 'failed',
    diagnostic: `review → integration transition failed for ${slug}: ${transition.error?.message ?? 'unknown failure'}`,
  };
}
