import { missionId, type Mission } from '../domain/mission.js';
import { reviewOperation } from '../domain/review-command-policy.js';
import { workflowRecoveryRefusal } from '../domain/workflow-command-policy.js';
import { failure, rejected, type ApplicationOutcome } from './contracts.js';
import type { BoardCommandRequest } from './controller/board-command.js';
import { agentIsWorking, type MissionCard } from './projections/mission-board.js';
import { reviewNextAction } from './projections/workflow-board.js';

type ReadReviewCard = (_id: Mission['id']) => Promise<MissionCard | null>;

/** Older admitted operations retained only the original command. */
export function reviewAdmissionMode(request: BoardCommandRequest) {
  return request.reviewInput?.mode ?? (request.invocation?.command === 'review' ? reviewOperation(request.invocation.args) : 'enter');
}

/** Automatic entry also respects the projected stop and live-work guidance. */
export async function projectedReviewRefusal(request: BoardCommandRequest, readCard?: ReadReviewCard): Promise<ApplicationOutcome<unknown> | null> {
  if (!readCard || request.kind !== 'review:submit'
    || reviewAdmissionMode(request) !== 'enter') { return null; }
  let card: MissionCard | null = null;
  try { card = await readCard(missionId(request.missionId)); } catch { /* No recovery facts could be read. */ }
  if (!card) { return failure('unavailable', 'Current Review recovery facts are unavailable'); }
  if (request.actor === 'operator') {
    const block = card.reviewEntryBlock;
    return block?.refusesOperator ? failure('conflict', block.detail) : null;
  }
  const refusal = card.reviewRecovery && workflowRecoveryRefusal('review', card.reviewRecovery);
  const guidance = refusal ?? (agentIsWorking(card) ? reviewNextAction(card) : null);
  return guidance ? failure('conflict', guidance) : null;
}

export async function admissionRefusalWithReviewGuidance(request: BoardCommandRequest, mission: Mission,
  refusal: ApplicationOutcome<unknown>, readCard?: ReadReviewCard): Promise<ApplicationOutcome<unknown>> {
  const error = refusal.error;
  if (error?.kind !== 'validation' || request.kind !== 'active:execute' || mission.status !== 'review') { return refusal; }
  const card = await readCard?.(mission.id).catch(() => null);
  const guidance = card && reviewNextAction(card);
  return guidance ? rejected('validation', `${error.message}. ${guidance}`) : refusal;
}
