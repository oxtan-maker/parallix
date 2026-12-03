import { isClosedMission, type Mission } from './mission.js';
import { currentReviewIntervention, reviewStatus, currentReviewRound, sameReviewedRevision, type ReviewedRevision } from './review.js';
import type { WorkflowCommand } from './workflow-operation.js';
import type { ReviewOperation } from './review-command-policy.js';

export type WorkflowRecoveryControl = 'active' | 'review' | 'integrate' | 'draft' | 'cancel';
export type ReviewRecoveryAction = 'stop-and-confirm' | 'acknowledge-and-resume' | 'refuse-unconfirmed' | 'operator-decision';

/** Business eligibility shared by command acceptance, continuation and action projection. */
export function workflowEligible(command: WorkflowCommand, mission: Mission, reviewMode: ReviewOperation = 'status', operatorInvocation = false, approval?: ReviewedRevision | null): boolean {
  // An explicit retry can reconcile a delivered squash or report its existing closure.
  if (command === 'integrate:merge' && operatorInvocation && mission.status === 'done') { return true; }
  if (isClosedMission(mission)) { return false; }
  if (blockedByRepair(command, mission, operatorInvocation)) { return false; }
  switch (command) {
    case 'draft:create': return mission.status === 'backlog';
    case 'active:execute': return executionEligible(mission);
    case 'review:submit': return reviewEligible(mission, reviewMode);
    case 'rebase:run': return ['refined', 'active', 'review', 'integration'].includes(mission.status);
    case 'integrate:merge': return integrationEligible(mission, approval);
  }
}

/** Whether the already-resolved recovery permits a lifecycle control for the operator. */
export function workflowRecoveryRefusal(control: WorkflowRecoveryControl, recovery: {
  readonly action: ReviewRecoveryAction;
  readonly restartCommand?: WorkflowCommand;
  readonly guidance: string;
}): string | null {
  if (!['active', 'review', 'integrate'].includes(control)) { return null; }
  if (recovery.restartCommand) { return recovery.restartCommand.startsWith(`${control}:`) ? null : recovery.guidance; }
  if (recovery.action === 'acknowledge-and-resume' && control === 'review') { return null; }
  return recovery.guidance;
}

/** Automated recovery has no authority to proceed past an explicit stop. */
export function automaticWorkflowRefusal(command: WorkflowCommand, mission: Mission, stopped: boolean):
  { kind: 'review-intervention' | 'workflow-stopped'; message: string } | null {
  if (command !== 'active:execute' && command !== 'review:submit') { return null; }
  const intervention = currentReviewIntervention(mission.review);
  if (intervention) {
    return { kind: 'review-intervention', message: `Review stopped for the operator (${intervention.reason}). Inspect px status ${mission.id} for recovery.` };
  }
  return stopped ? { kind: 'workflow-stopped', message: 'Workflow was stopped by the operator and requires an explicit restart' } : null;
}

function blockedByRepair(command: WorkflowCommand, mission: Mission, operatorInvocation: boolean): boolean {
  return !operatorInvocation && mission.checkpoints.some(cp => cp.repair?.blocker)
    && ['active:execute', 'review:submit'].includes(command);
}

function reviewEligible(mission: Mission, reviewMode: ReviewOperation): boolean {
  const statusAllowed = ['active', 'review'].includes(mission.status) || mission.status === 'integration' && reviewMode === 'enter';
  return statusAllowed;
}

function executionEligible(mission: Mission): boolean {
  return ['refined', 'active'].includes(mission.status)
    || mission.status === 'review' && mission.review?.rounds.at(-1)?.phase === 'fixing';
}

function integrationEligible(mission: Mission, approval?: ReviewedRevision | null): boolean {
  if (mission.status === 'integration') { return true; }
  if (!['active', 'review'].includes(mission.status) || !mission.review || reviewStatus(mission.review) !== 'approved') { return false; }
  return approval === undefined || approval !== null && sameReviewedRevision(currentReviewRound(mission.review).subject, approval);
}
