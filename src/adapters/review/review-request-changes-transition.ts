import type { MissionVersion } from '../../application/domain-ports.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { currentReviewRound, reviewReturnStage, type OperatorReviewSource, type Review } from '../../domain/review.js';
import { applyOperatorCorrection } from '../../domain/operator-review-correction.js';
import { appendReviewPublicationEvents } from './review-publication.js';
import type { RequestedChangesInput, ReviewRoundPorts, ReviewRoundResult } from './review-round.js';

/** Record or replay a human correction after the operator-only owner admits it. */
export async function recordOperatorRequestedChanges(slug: string, input: RequestedChangesInput, source: OperatorReviewSource,
  mission: Mission & { review: Review }, version: MissionVersion, store: import('../../application/domain-ports.js').MissionStore,
  ports: ReviewRoundPorts): Promise<ReviewRoundResult> {
  const review = appendReviewPublicationEvents(applyOperatorCorrection(mission.review, { ...input, source }), input.publicationEvents);
  const savedVersion = review === mission.review ? version : await store.save({ ...mission, review }, version);
  return await settleRequestedChanges(slug, { ...mission, review }, savedVersion, ports, source.author);
}

/** Finish the lane boundary using the stored decision, including after an interrupted write. */
export async function settleRequestedChanges(slug: string, mission: Mission & { review: Review }, version: MissionVersion,
  ports: ReviewRoundPorts, operator?: string): Promise<ReviewRoundResult> {
  if (mission.status === 'active') { return { outcome: 'unchanged', reason: 'requested changes and active lane are already recorded' }; }
  if (mission.status !== 'review') { return { outcome: 'failed', diagnostic: `Cannot settle requested changes for ${slug} from ${mission.status}` }; }
  const round = currentReviewRound(mission.review);
  if (round.decision?.kind !== 'changes-requested') { return { outcome: 'failed', diagnostic: 'Requested changes require a recorded decision' }; }
  if (round.response) {
    return { outcome: 'unchanged', reason: 'the implementer has already answered this request', requestAlreadyAnswered: true };
  }
  if (!ports.lifecycleService) { return { outcome: 'failed', diagnostic: `Requested changes for ${slug} require the lifecycle service to move review → active` }; }
  const transition = await ports.lifecycleService.transition({
    operationId: `review-request-changes:${slug}`, missionId: missionId(slug), expectedVersion: version,
    capabilities: new Set(['mission:transition']), command: { type: 'request-changes', review: mission.review },
    actor: operator ?? (round.decision.source?.author || round.reviewer), occurredAt: round.decision.decidedAt,
    idempotencyKey: `request-changes:${slug}:${round.decision.decidedAt}`,
    workflowReturn: reviewReturnStage(round),
  });
  if (transition.status === 'completed') { return { outcome: 'recorded' }; }
  return { outcome: 'failed', diagnostic: `review → active transition failed for ${slug}: ${transition.error?.message ?? 'unknown failure'}`,
    ...(transition.error?.kind === 'conflict' ? { kind: 'stale-write' as const } : {}) };
}
