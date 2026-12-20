import { projectExecutionMetrics } from './provider-execution.js';
import { workflowRecoveryRefusal } from '../../domain/workflow-command-policy.js';
import { isOpenWorkflow, type WorkflowOperation } from '../../domain/workflow-operation.js';
import { agentIsWorking, projectMissionClosure, type MissionCard } from './mission-board.js';
import { attentionAction, attentionReason, buildBoardProjection, type BoardProjection } from './board.js';
import { reviewRoundLiveness, type ReviewLivenessFacts, type ReviewLivenessReader } from './review-liveness.js';
import { activeFixingReview, decideReviewRecovery, reviewRecoveryApplies, type ReviewRecoveryFacts, type ReviewRecoveryReason } from '../review-recovery.js';
import { approvalRecoveryRequirement } from '../approval-coverage.js';
import { approvedReviewRepairPending } from '../verification-policy/hard-stop.js';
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
  if (card.closed) { return card; }
  const facts = recoveryFacts(card);
  // Without a reader, a checkpoint blocker outside Review keeps its manual attention path.
  const hasReviewWork = card.reviewPhase || card.reviewPreparationPending || card.workflowOperation;
  if (!facts || (!read && !hasReviewWork)) { return withReviewNextAction(card); }
  const observation = await read?.(card.id).catch(() => undefined);
  const recovery = decideReviewRecovery(card.id, {
    ...facts, workflow: card.workflowOperation ?? observation?.workflow, liveness: observation?.liveness,
  });
  return withReviewNextAction({ ...card, reviewRecovery: recovery,
    humanReviewDue: recovery ? null : card.humanReviewDue,
    reviewLiveness: observedReviewLiveness(card.reviewPhase, observation?.liveness) });
}

function observedReviewLiveness(phase: MissionCard['reviewPhase'], liveness: ReviewLivenessFacts | undefined) {
  return reviewRoundLiveness(phase, liveness) ?? (liveness && Object.values(liveness).includes(true) ? 'live' : null);
}

/** Use the same finalized command and recovery facts as Board attention and Resume. */
export function reviewNextAction(card: MissionCard, detail: 'mission' | 'operation' = 'operation'): string | null {
  if (card.closed || (!card.reviewPhase && !card.reviewRecovery)) { return null; }
  if (card.reviewRecovery) { return card.reviewRecovery.guidance; }
  return reviewOwnerGuidance(card, detail) ?? reviewAttentionGuidance(card);
}

function reviewOwnerGuidance(card: MissionCard, detail: 'mission' | 'operation'): string | null {
  if (card.workflowOperation) {
    return `Wait for workflow ${card.workflowOperation.id} (${card.workflowOperation.command}) to finish or confirm its stop.`;
  }
  const liveReviewers = card.reviewProgress?.reviewers.filter(reviewer => reviewer.state === 'running');
  if (liveReviewers?.length) {
    if (detail === 'mission') { return 'Wait for reviewer outcomes before resuming review.'; }
    const runs = liveReviewers.map(reviewer => reviewer.runLabel).join(', ');
    return `Wait for reviewer outcomes from ${runs}. If the coordinator has exited, let the reviewer finish or end the run from its terminal, then confirm absence with px status ${card.id}.`;
  }
  if (agentIsWorking(card)) {
    if (detail === 'mission') { return 'Wait for the current work to settle before resuming review.'; }
    const owner = card.currentWork?.operationId ?? card.liveSession?.family ?? 'the live review coordinator';
    return `Wait for ${owner} to finish or confirm that its work has settled.`;
  }
  return null;
}

function reviewAttentionGuidance(card: MissionCard): string {
  const reason = attentionReason(card);
  if (card.policySelection && reason.kind !== 'none') { return reason.detail; }
  const action = attentionAction(card, reason);
  if (action && action.kind !== 'manual') { return `${action.operatorOnly ? 'Operator: run' : 'Run'} ${action.display}.`; }
  if (reason.kind !== 'none' && (reason.kind === 'human-review' || reason.kind === 'blocking')) { return reason.detail; }
  return `Inspect px status ${card.id} and resolve what is blocking review before restarting.`;
}

function withReviewNextAction(card: MissionCard): MissionCard {
  const recovery = card.reviewRecovery;
  const waiting = !recovery && card.reviewPhase && agentIsWorking(card);
  const settled = recovery || waiting ? { ...card, commands: card.commands.map(command => {
    const reason = recovery ? workflowRecoveryRefusal(command.command, recovery)
      : command.command === 'review' ? reviewNextAction(card) : null;
    return reason ? { ...command, enabled: false, reason } : command;
  }) } : card;
  const nextAction = reviewNextAction(settled);
  return settled.reviewProgress && nextAction ? { ...settled, reviewProgress: { ...settled.reviewProgress, nextAction } } : settled;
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
  if (card.reviewEntryBlock) { return { kind: 'contract-stop', detail: card.reviewEntryBlock.detail }; }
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
    && !card.humanReviewDue && (activeFixingReview(card.lane, card.reviewPhase) || card.lane === 'review' || card.reviewPreparationPending)) {
    return { kind: 'autonomous-budget', used: budget.used, limit: budget.limit };
  }
  if (card.reviewPhase && card.policySelection?.action?.startsWith('repair-')
    && card.commands.some(command => command.command === 'active' && command.enabled)) {
    return { kind: 'implementation-repair' };
  }
  return card.reviewPreparationPending || card.approvalRepairReady ? { kind: 'review-preparation' } : null;
}

/** An unavailable reader cannot establish absence. */
export async function projectReviewRecoveryBoard(board: BoardProjection, read?: ReviewLivenessReader): Promise<BoardProjection> {
  const refresh = {};
  const readForRefresh: ReviewLivenessReader | undefined = read && (slug => read(slug, refresh));
  const cards = await Promise.all(board.stages.flatMap(stage => stage.cards).map(card => projectReviewRecoveryCard(card, readForRefresh)));
  return { ...board, ...buildBoardProjection(board.repositoryId, cards, board.availableActions, board.operationLog, board.metrics, board.sourceFacts),
    stages: board.stages.map(stage => ({ ...stage, cards: cards.filter(card => card.lane === stage.lane) })) };
}
