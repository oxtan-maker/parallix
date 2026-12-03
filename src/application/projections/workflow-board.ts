import { projectExecutionMetrics } from './provider-execution.js';
import { workflowRecoveryRefusal } from '../../domain/workflow-command-policy.js';
import { isOpenWorkflow, type WorkflowOperation } from '../../domain/workflow-operation.js';
import { projectMissionClosure, type MissionCard } from './mission-board.js';
import { buildBoardProjection, type BoardProjection } from './board.js';
import { reviewRoundLiveness, type ReviewLivenessReader } from './review-liveness.js';
import { decideReviewRecovery, reviewRecoveryApplies, type ReviewRecoveryFacts, type ReviewRecoveryReason } from '../review-recovery.js';
import { approvalRecoveryRequirement } from '../approval-coverage.js';
import { approvedReviewRepairPending, fixedVerificationNextAction } from '../verification-policy/fixed-next-action.js';
import { reviewActionLimitReached } from '../review-loop/action-limit.js';

/** Ownership fences actions. Activity and observed liveness describe actual work. */
export function projectWorkflowBoard(board: BoardProjection, operations: readonly WorkflowOperation[]): BoardProjection {
  const owners = new Map(operations.filter(operation => operation.repositoryId === board.repositoryId).map(operation => [operation.missionId, operation]));
  const cards = board.stages.flatMap(stage => stage.cards.map(card => projectWorkflowCard(card, owners.get(card.id) ?? null)));
  const projected = { ...board, ...buildBoardProjection(board.repositoryId, cards, board.availableActions, board.operationLog, board.metrics, board.sourceFacts),
    stages: board.stages.map(stage => ({ ...stage, cards: cards.filter(card => card.lane === stage.lane) })) };
  return board.stages.some(stage => stage.cards.some(card => card.execution)) ? projectExecutionMetrics(projected) : projected;
}

export function projectWorkflowCard(card: MissionCard, owner: WorkflowOperation | null): MissionCard {
  if (card.closed) { return projectMissionClosure(card); }
  if (!owner || owner.repositoryId !== card.repositoryId || owner.missionId !== card.id) { return card; }
  if (!isOpenWorkflow(owner)) { return settledCard(card, owner); }

  return { ...card, execution: executionEvidence(card, owner), workflowOperation: owner,
    currentWork: owner.phase === 'stopping' ? null : card.currentWork,
    blockingReason: card.blocker?.diagnostic ?? ownershipBlocker(owner) ?? card.blockingReason,
    commands: card.commands.map(command => ({ ...command, enabled: false, reason: 'An admitted workflow owns this mission' })),
  };
}

function settledCard(card: MissionCard, owner: WorkflowOperation): MissionCard {
  const activityId = card.activityOperationId ?? card.currentWork?.operationId;
  const differentActivity = activityId !== undefined && activityId !== null && activityId !== owner.id;
  if (owner.phase === 'stopped') {
    // Unrelated activity (such as a dry run) cannot replace a durable stop.
    return { ...card, currentWork: differentActivity ? card.currentWork : null, stoppedWorkflow: owner.command,
      blockingReason: card.blocker?.diagnostic ?? card.blockingReason ?? owner.reason };
  }
  if (differentActivity) { return card; }
  return { ...card, currentWork: null, blockingReason: card.blocker?.diagnostic ?? card.blockingReason ?? (['blocked', 'interrupted'].includes(owner.phase) ? owner.reason : null) };
}

function ownershipBlocker(owner: WorkflowOperation): string | null {
  return owner.phase === 'stopping' ? owner.reason ?? 'Waiting for confirmed execution termination' : null;
}

function executionEvidence(card: MissionCard, owner: WorkflowOperation): MissionCard['execution'] {
  if (!card.execution || !owner.providerStarted || card.execution.recordedOperationIds?.includes(owner.id)) { return card.execution; }
  return { ...card.execution, limitations: [...card.execution.limitations, 'Provider started but its run metadata is unavailable'] };
}

export async function projectReviewRecoveryCard(card: MissionCard, read?: ReviewLivenessReader): Promise<MissionCard> {
  if (!read || card.closed) { return card; }
  const facts = recoveryFacts(card);
  if (!facts) { return card; }
  const observation = await read(card.id).catch(() => undefined);
  const recovery = decideReviewRecovery(card.id, {
    ...facts, workflow: card.workflowOperation ?? observation?.workflow, liveness: observation?.liveness,
  });
  return { ...card, commands: recovery ? card.commands.map(command => {
    const reason = workflowRecoveryRefusal(command.command, recovery);
    return reason ? { ...command, enabled: false, reason } : command;
  }) : card.commands,
    humanReviewDue: recovery ? null : card.humanReviewDue,
    reviewLiveness: reviewRoundLiveness(card.reviewPhase, observation?.liveness), reviewRecovery: recovery };
}

function recoveryFacts(card: MissionCard): ReviewRecoveryFacts | null {
  const reason = recoveryReason(card);
  const humanStop = card.reviewHumanStop;
  const stopping = card.workflowOperation?.phase === 'stopping';
  if (!reason && !reviewRecoveryApplies(card.reviewPhase, humanStop) && !stopping) { return null; }
  // Existing work already fences replacement. Probe durable stops and unsettled work only.
  const currentWork = card.currentWork && card.currentWork.freshness !== 'stale';
  if (!humanStop && !stopping && (currentWork || card.workflowOperation)
    && reason?.kind !== 'contract-stop' && reason?.kind !== 'approval-evidence') { return null; }
  return { phase: card.reviewPhase, humanStop, reason };
}

function recoveryReason(card: MissionCard): ReviewRecoveryReason | null {
  if (card.blocker) { return { kind: 'contract-stop', detail: card.nextActionText ?? card.blocker.authorityReason }; }
  if (card.blockerRequiresOperator && card.blockingReason) { return { kind: 'contract-stop', detail: card.blockingReason }; }
  if (card.stoppedWorkflow && !card.reviewHumanStop) {
    const available = (['active:execute', 'review:submit', 'integrate:merge', 'draft:create'] as const)
      .filter(kind => card.commands.some(command => command.enabled && kind.startsWith(`${command.command}:`)));
    const restart = available.find(kind => kind === card.stoppedWorkflow) ?? available[0];
    return { kind: 'workflow-stopped', command: card.stoppedWorkflow, restart };
  }
  return approvalRecoveryRequirement(card.approvalCoverage, approvedReviewRepairPending(card.verificationFacts), card.approvalRepairReady)
    ?? reviewAvailabilityReason(card);
}

function reviewAvailabilityReason(card: MissionCard): ReviewRecoveryReason | null {
  const budget = card.reviewActions;
  if (budget && budget.limit !== null && reviewActionLimitReached(budget.used, budget.limit)
    && !card.humanReviewDue && (card.lane === 'review' || card.reviewPreparationPending)) {
    return { kind: 'autonomous-budget', used: budget.used, limit: budget.limit };
  }
  if (card.reviewPhase && fixedVerificationNextAction(card.verificationFacts).kind === 'repair'
    && card.commands.some(command => command.command === 'active' && command.enabled)) {
    return { kind: 'implementation-repair' };
  }
  return card.reviewPreparationPending || card.approvalRepairReady ? { kind: 'review-preparation' } : null;
}

/** An unavailable reader cannot establish absence. */
export async function projectReviewRecoveryBoard(board: BoardProjection, read?: ReviewLivenessReader): Promise<BoardProjection> {
  if (!read) { return board; }
  const refresh = {};
  const readForRefresh: ReviewLivenessReader = slug => read(slug, refresh);
  const cards = await Promise.all(board.stages.flatMap(stage => stage.cards).map(card => projectReviewRecoveryCard(card, readForRefresh)));
  return { ...board, ...buildBoardProjection(board.repositoryId, cards, board.availableActions, board.operationLog, board.metrics, board.sourceFacts),
    stages: board.stages.map(stage => ({ ...stage, cards: cards.filter(card => card.lane === stage.lane) })) };
}
