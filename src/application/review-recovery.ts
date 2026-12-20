import { missionId, type Mission, type MissionId } from '../domain/mission.js';
import { currentReviewIntervention, currentReviewRound } from '../domain/review.js';
import type { MissionLoadResult } from './domain-ports.js';
import type { MissionVersion } from './domain-ports.js';
import type { ReviewLivenessFacts, ReviewWorkflowFact } from './projections/review-liveness.js';
import type { ReviewLivenessReader } from './projections/review-liveness.js';
import type { WorkflowCommand } from '../domain/workflow-operation.js';
import type { ReviewRecoveryAction } from '../domain/workflow-command-policy.js';
import type { ApprovalRecoveryRequirement } from './approval-coverage.js';
import { isActionLimitDetail } from './review-loop/action-limit.js';
import { approvedReviewRepairPending, verificationHardStopFacts } from './verification-policy/hard-stop.js';
import type { ReviewOperation } from '../domain/review-command-policy.js';
import { retainedGateRepairIsActionable } from '../domain/repair-coverage.js';
import { repairContractFailure } from './repair-checkpoint-service.js';
import { reviewPreparationNeeded } from '../domain/mission-workflow.js';

/**
 * Recovery for an orphaned or human-stopped Review: one decision that CLI
 * status, `px review --status`, the board and the web transport render.
 *
 * Stopping workflow execution and acknowledging a Review contract stop are
 * different steps. A settled stop needs no second stop; only the human
 * acknowledgment remains, and it is never granted while owned work may live.
 */
export type ReviewRecoveryReason = ApprovalRecoveryRequirement
  | { readonly kind: 'contract-stop'; readonly detail: string }
  | { readonly kind: 'workflow-stopped'; readonly command: WorkflowCommand; readonly restart?: WorkflowCommand }
  | { readonly kind: 'autonomous-budget'; readonly used: number; readonly limit: number }
  | { readonly kind: 'review-preparation' | 'implementation-repair' };

export interface ReviewRecoveryFacts {
  readonly phase: string | null | undefined;
  /** The Review's recorded human-only stop reason, e.g. MAX_ATTEMPTS. */
  readonly humanStop: string | null | undefined;
  /** The open workflow operation; null when none is open. */
  readonly workflow?: ReviewWorkflowFact | null;
  /** Owner and execution probes; absent when they were not observed. */
  readonly liveness?: ReviewLivenessFacts;
  readonly reason?: ReviewRecoveryReason | null;
}

export interface ReviewRecovery {
  readonly action: ReviewRecoveryAction;
  readonly humanStop: string | null;
  readonly evidence: readonly string[];
  readonly guidance: string;
  readonly restartCommand?: WorkflowCommand;
  readonly operatorOnly?: true;
}

/** A settled admission observation, bound to the exact Mission revision it authorized. */
export interface ReviewOperatorResumePermit {
  readonly missionId: MissionId;
  readonly missionVersion: MissionVersion;
  readonly recovery: ReviewRecovery;
  /** Original admission authority. Older permits did not record it. */
  readonly actor?: 'board' | 'operator';
}

export type ReviewOperatorResumeAssessment =
  | { readonly outcome: 'not-required' }
  | { readonly outcome: 'permitted'; readonly recovery: ReviewRecovery }
  | { readonly outcome: 'refused'; readonly recovery: ReviewRecovery | null; readonly reason: string }
  | { readonly outcome: 'missing' }
  | { readonly outcome: 'unavailable'; readonly reason: string };

type FoundMission = Extract<MissionLoadResult, { readonly kind: 'found' }>;

const PROBES = ['workflow', 'coordinator', 'execution', 'reviewer'] as const;

/** Durable facts that admit no automatic work on this review. */
export function durableHumanHandoff(mission: Mission): string | null {
  const blocker = mission.checkpoints?.find(checkpoint => checkpoint.repair?.blocker)?.repair?.blocker;
  if (blocker) { return blocker.authorityReason ?? 'a recorded repair blocker'; }
  return currentReviewIntervention(mission.review)?.reason ?? null;
}

/** A preparation request cannot withdraw approval to resume a retained gate. */
export function retainedVerificationApprovalStop(mission: Mission): string | null {
  return approvedReviewRepairPending(verificationHardStopFacts({ mission }))
    ? directOperatorGuidance(mission.id, { kind: 'retained-verification' }) : null;
}

/** A held approval needs the operator Review entry before automated work can continue. */
export function workflowApprovalRecoveryRefusal(command: WorkflowCommand, mission: Mission, reviewMode: ReviewOperation,
  operatorInvocation: boolean): string | null {
  const startingExecution = command === 'active:execute' && retainedGateRepairIsActionable(mission);
  const acknowledgingContract = startingExecution && operatorInvocation
    && repairContractFailure(mission.checkpoints, mission.declaredGates, mission.successCriteria);
  const reviewWithoutOperatorAuthority = command === 'review:submit' && (!operatorInvocation || reviewMode !== 'enter');
  if (!reviewWithoutOperatorAuthority && (!startingExecution || acknowledgingContract)) { return null; }
  // Older approvals can carry pending preparation back from integration.
  const enteringReview = mission.status === 'integration' && mission.reviewPreparationPending
    ? { ...mission, status: 'review' as const } : mission;
  return retainedVerificationApprovalStop(enteringReview);
}

/** Active implementation repair can resume Review after settlement. */
export function activeFixingReview(status: Mission['status'], phase: string | null | undefined): boolean {
  return status === 'active' && phase === 'fixing';
}

/** Recovery concerns a human-stopped Review or an unsettled reviewing/fixing round. */
export function reviewRecoveryApplies(phase: string | null | undefined, humanStop: string | null | undefined): boolean {
  return Boolean(phase && (humanStop?.trim() || phase === 'reviewing' || phase === 'fixing'));
}

function pendingStopRecovery(
  humanStop: string | null,
  workflow: ReviewWorkflowFact | null,
  stopFact: readonly string[],
): ReviewRecovery | null {
  if (workflow?.phase !== 'stopping' || !workflow.reason) { return null; }
  const detail = workflow.reason;
  return refuse(humanStop, [...stopFact, `workflow operation ${workflow.id} stop is pending: ${detail}`],
    `Stop is pending for workflow operation ${workflow.id}. Wait for confirmation that owned work has settled before resuming. ${detail}`);
}

function ownedWorkRecovery(
  slug: string,
  humanStop: string | null,
  workflow: ReviewWorkflowFact | null,
  live: readonly string[],
  stopFact: readonly string[],
): ReviewRecovery | null {
  if (!workflow && live.length === 0) { return null; }
  const evidence = [...stopFact, ...(workflow ? [`workflow operation ${workflow.id} is ${workflow.phase}`] : []), ...live.map(probe => `${probe} is live`)];
  return { action: 'stop-and-confirm', humanStop, evidence, guidance: workflow
    ? `Owned work remains (${evidence.slice(stopFact.length).join('; ')}). Stop it with px stop ${slug} or the board's Stop run and confirm settlement before resuming the Review.`
    : `Owned work remains (${evidence.slice(stopFact.length).join('; ')}) but no workflow operation owns it, so px stop cannot settle it. Let the live command finish or end it from its terminal (px history ${slug} list names it), then confirm absence with px status ${slug}.` };
}

function isVisiblyLiveRound(live: readonly string[], humanStop: string | null, workflow: ReviewWorkflowFact | null): boolean {
  return live.length > 0 && !humanStop && workflow?.phase !== 'stopping';
}

/**
 * Map authoritative facts to exactly one recovery action, or null when the
 * Review needs none (no stop recorded and its round is visibly live).
 */
export function decideReviewRecovery(slug: string, facts: ReviewRecoveryFacts): ReviewRecovery | null {
  const humanStop = facts.humanStop?.trim() || null;
  if (!reviewRecoveryApplies(facts.phase, humanStop) && !facts.reason && facts.workflow?.phase !== 'stopping') { return null; }
  return assessReviewOwnership(slug, facts, humanStop);
}

function assessReviewOwnership(slug: string, facts: ReviewRecoveryFacts, humanStop: string | null): ReviewRecovery | null {
  const workflow = facts.workflow ?? null;
  const probes = facts.liveness;
  const live = probes ? PROBES.filter(probe => probes[probe] === true) : [];
  const unknown = probes ? PROBES.filter(probe => probes[probe] === null) : [...PROBES];
  const stopFact = humanStop ? [`Review stopped for human review: ${humanStop}`] : [];
  const pendingStop = pendingStopRecovery(humanStop, workflow, stopFact);
  if (pendingStop) { return pendingStop; }
  if (isVisiblyLiveRound(live, humanStop, workflow)) { return null; }
  const ownedWork = ownedWorkRecovery(slug, humanStop, workflow, live, stopFact);
  if (ownedWork) { return ownedWork; }
  if (unknown.length > 0) {
    const evidence = [...stopFact, 'no open workflow operation', ...unknown.map(probe => `${probe} liveness unknown`)];
    return refuse(humanStop, evidence, `Absence of owned work is unconfirmed (${unknown.join(', ')} liveness unknown); do not acknowledge or resume the Review yet. Inspect px history ${slug} list and rerun px status ${slug} once every probe confirms absence.`);
  }
  const evidence = [...stopFact, 'no open workflow operation', 'no live workflow, coordinator, execution or reviewer'];
  return settledReviewRecovery(slug, facts, humanStop, evidence);
}

function settledReviewRecovery(slug: string, facts: ReviewRecoveryFacts, humanStop: string | null, evidence: readonly string[]): ReviewRecovery {
  const reason = facts.reason;
  if (!humanStop && reason?.kind === 'autonomous-budget' && reviewRecoveryApplies(facts.phase, humanStop)) {
    return { action: 'acknowledge-and-resume', humanStop, evidence, operatorOnly: true,
      guidance: `The autonomous Review budget is exhausted (${reason.used} used, configured limit ${reason.limit}). Resume with px review ${slug} or the Board's Resume review action. The continuation has bounded headroom and retains the lifetime action count.` };
  }
  const guidance = reason && operatorGuidance(slug, reason, humanStop);
  if (guidance) {
    return { action: 'operator-decision', humanStop, evidence, guidance,
      ...(reason?.kind === 'workflow-stopped' && reason.restart ? { restartCommand: reason.restart } : {}) };
  }
  if (!humanStop && reason?.kind === 'implementation-repair') {
    return { action: 'acknowledge-and-resume', humanStop, evidence, restartCommand: 'active:execute',
      guidance: `Implementation repair can continue now that owned work has settled. Run px active ${slug}.` };
  }
  return { action: 'acknowledge-and-resume', humanStop, evidence,
    guidance: settledResumeGuidance(slug, humanStop, reason) };
}

function settledResumeGuidance(slug: string, humanStop: string | null, reason: ReviewRecoveryReason | null | undefined): string {
  if (humanStop && isActionLimitDetail(humanStop)) {
    return `The autonomous Review stopped at its budget (${humanStop}). The operator can resume with px review ${slug} or the Board's Resume review action. The continuation has bounded headroom and retains prior approval and the lifetime action count.`;
  }
  if (humanStop) {
    return `${settledStopDescription(humanStop)} No further stop is required. Acknowledge and resume with px review ${slug} or the board's Resume review action.`;
  }
  if (reason?.kind === 'review-preparation') {
    return `Review preparation can continue now that owned work has settled. Run px review ${slug} or use the Board's Resume review action.`;
  }
  return `Review round is orphaned and owned work has settled, so no further stop is required. Resume with px review ${slug} or the board's Resume review action.`;
}

// Keep the recorded code in humanStop and evidence. The board and CLI
// display the same explanation only after the liveness checks above.
function settledStopDescription(stop: string): string {
  switch (stop) {
    case 'IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED': return 'The implementer did not record a valid response after all retries.';
    case 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED': return 'The reviewer did not record a valid verdict after all retries.';
    default: return `Review stopped for human review (${stop}) and owned work has settled.`;
  }
}

function operatorGuidance(slug: string, reason: ReviewRecoveryReason, humanStop: string | null): string | null {
  switch (reason.kind) {
    case 'contract-stop': return reason.detail;
    case 'workflow-stopped': return `The operator stopped ${reason.command} for ${slug}. ${reason.restart
      ? `When ready, explicitly restart with px ${reason.restart.split(':')[0]} ${slug}.` : 'The operator must choose when to restart work.'}`;
    case 'approval-evidence': return `Restore the revision evidence for approved round ${reason.round}: ${reason.reason}. Then rerun px review ${slug}.`;
    default: return humanStop ? null : directOperatorGuidance(slug, reason);
  }
}

function directOperatorGuidance(slug: string, reason: Exclude<ReviewRecoveryReason, { kind: 'contract-stop' | 'workflow-stopped' | 'approval-evidence' }>): string | null {
  const suffix = `Run px review ${slug} directly as the operator.`;
  switch (reason.kind) {
    case 'stale-approval': return `The approval for round ${reason.round} no longer covers the current candidate. ${suffix}`;
    case 'retained-verification': return `Retained verification requires an operator decision on the approval. ${suffix}`;
    case 'autonomous-budget': return reviewBudgetGuidance(slug, reason.used, reason.limit);
    case 'review-preparation':
    case 'implementation-repair': return null;
  }
}

export function reviewBudgetGuidance(slug: string, used: number, limit: number): string {
  return `The autonomous Review budget is exhausted (${used} used, configured limit ${limit}). Run px review ${slug} directly as the operator.`;
}

/**
 * Read authoritative Mission and liveness facts before an operator resume can
 * acknowledge or clear a Review stop. Both CLI and browser admission use this
 * assessment; presentation activity is never an authorization fact.
 */
export async function assessReviewOperatorResume(
  slug: string,
  load: () => Promise<MissionLoadResult>,
  read?: ReviewLivenessReader,
  permit?: ReviewOperatorResumePermit | null,
): Promise<ReviewOperatorResumeAssessment> {
  const authority = await loadReviewAuthority(slug, load);
  if ('outcome' in authority) { return authority; }
  const { mission } = authority;
  const phase = mission.review && currentReviewRound(mission.review).phase;
  const humanStop = currentReviewIntervention(mission.review)?.reason ?? null;
  if (permit && !matchesReviewRecoveryPermit(authority, permit)) {
    return { outcome: 'refused', recovery: null, reason: `Review recovery authority changed; rerun px review ${slug}` };
  }
  if (!reviewRecoveryApplies(phase, humanStop)) {
    return assessReviewPreparationOwnership(mission, read);
  }
  const observation = await observeReviewLiveness(slug, read);
  const recovery = decideReviewRecovery(slug, {
    phase,
    humanStop,
    workflow: observation?.workflow,
    liveness: observation?.liveness,
  });
  if (recovery?.action === 'acknowledge-and-resume') { return { outcome: 'permitted', recovery }; }
  return {
    outcome: 'refused',
    recovery,
    reason: recovery?.guidance ?? reviewLiveWorkGuidance(observation?.liveness),
  };
}

async function assessReviewPreparationOwnership(mission: Mission, read?: ReviewLivenessReader): Promise<ReviewOperatorResumeAssessment> {
  const reason = reviewPreparationNeeded(mission) ? await reviewEntryOwnershipRefusal(mission, read, true) : null;
  return reason ? { outcome: 'refused', recovery: null, reason } : { outcome: 'not-required' };
}

/** A coordinator must recheck external ownership after acquiring its own workflow. */
export async function reviewEntryOwnershipRefusal(mission: Mission, read?: ReviewLivenessReader, operator = false): Promise<string | null> {
  const phase = mission.review && currentReviewRound(mission.review).phase;
  const humanStop = operator ? null : durableHumanHandoff(mission);
  const needsPreparation = reviewPreparationNeeded(mission);
  if (!needsPreparation && !reviewRecoveryApplies(phase, humanStop) && !humanStop) { return null; }
  const observation = await observeReviewLiveness(mission.id, read);
  const recovery = decideReviewRecovery(mission.id, { phase, humanStop, ...observation,
    reason: humanStop ? { kind: 'contract-stop', detail: `The operator must resolve the recorded Review stop (${humanStop}). Inspect px status ${mission.id}.` }
      : needsPreparation ? { kind: 'review-preparation' } : null });
  if (!recovery) { return reviewLiveWorkGuidance(observation?.liveness); }
  return recovery.action === 'acknowledge-and-resume' ? null : recovery.guidance;
}

function reviewLiveWorkGuidance(facts: ReviewLivenessFacts | undefined): string {
  const owners = PROBES.filter(probe => facts?.[probe] === true);
  return `Wait for ${owners.join(', ')} to finish and confirm that owned work has settled.`;
}

async function loadReviewAuthority(
  slug: string,
  load: () => Promise<MissionLoadResult>,
): Promise<FoundMission | ReviewOperatorResumeAssessment> {
  let loaded: MissionLoadResult;
  try {
    loaded = await load();
  } catch (error) {
    return { outcome: 'unavailable', reason: error instanceof Error ? error.message : 'Mission authority is unavailable' };
  }
  if (loaded.kind === 'unavailable') { return { outcome: 'unavailable', reason: loaded.reason }; }
  if (loaded.kind === 'missing' || loaded.mission.id !== missionId(slug)) { return { outcome: 'missing' }; }
  return loaded;
}

/** Match admission evidence to the Mission loaded inside the preparation transaction. */
export function matchesReviewRecoveryPermit(
  loaded: FoundMission,
  permit: ReviewOperatorResumePermit,
): boolean {
  return permit.missionId === loaded.mission.id && permit.missionVersion === loaded.version
    && permit.recovery.action === 'acknowledge-and-resume';
}

async function observeReviewLiveness(
  slug: string,
  read?: ReviewLivenessReader,
): Promise<Awaited<ReturnType<ReviewLivenessReader>> | undefined> {
  try { return await read?.(slug); }
  catch { return undefined; } // Missing observation remains unknown and fails closed.
}

function refuse(humanStop: string | null, evidence: readonly string[], guidance: string): ReviewRecovery {
  return { action: 'refuse-unconfirmed', humanStop, evidence, guidance };
}

/** The one operator-facing line every CLI surface prints for a recovery decision. */
export function describeReviewRecovery(recovery: ReviewRecovery): string {
  return `Review recovery (${recovery.action}): ${recovery.guidance} Evidence: ${recovery.evidence.join('; ')}.`;
}
