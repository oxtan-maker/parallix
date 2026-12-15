import type { Mission, MissionStatus } from '../../domain/mission.js';
import { effectiveRepairObligations, isRetainedGateRepair, retainedGateRepairIsActionable } from '../../domain/repair-coverage.js';
import { currentReviewIntervention, currentReviewRound } from '../../domain/review.js';
import type { ReviewPhase } from '../../domain/review-phase-policy.js';
import type { ReviewRecovery } from '../review-recovery.js';

/** Recorded facts the hard-stop check reads; the policy, not this module, chooses every other action. */
export interface VerificationHardStopFacts {
  readonly status: MissionStatus;
  readonly reviewPhase: ReviewPhase | null;
  /** Recorded checkpoint recovery owned by the existing repair path; never a verification pass. */
  readonly checkpointRepairPending: boolean;
  readonly humanIntervention: boolean;
  readonly ownedAction: boolean;
  readonly humanOnlyReason: string | null;
  readonly reviewRecovery?: Pick<ReviewRecovery, 'action' | 'restartCommand'>;
  /** Exact-current evidence supplied by integrate; absent readers preserve unknown. */
  readonly agentReviewCurrent?: boolean | null;
  /** Exact-current complete integration-test evidence supplied by integrate. */
  readonly testsCurrent?: boolean | null;
  /** Whether the repository configures integration tests; absent readers preserve unknown. */
  readonly testsConfigured?: boolean | null;
}

export type VerificationHardStop =
  | { readonly kind: 'wait'; readonly reason: 'action-owned' | 'not-verifying' | 'complete' }
  | { readonly kind: 'human-handoff'; readonly reason: 'recorded-blocker' | 'human-intervention' };

export type HumanReviewDueReason = 'agent-review-approved' | 'integrate-shortcut-eligible' | 'policy-selected';

/** The one projection fact every human-facing surface carries unchanged. */
export interface HumanReviewDue {
  readonly reason: HumanReviewDueReason;
  readonly detail: string;
}

export type VerificationHardStopInput = VerificationHardStopFacts | {
  readonly mission: Mission;
  readonly ownedAction?: boolean;
  readonly humanOnlyReason?: string | null;
  readonly agentReviewCurrent?: boolean | null;
  readonly testsCurrent?: boolean | null;
  readonly testsConfigured?: boolean | null;
};

function humanOnlyRepairReason(mission: Mission): string | null {
  const blocker = mission.checkpoints?.find(checkpoint => checkpoint.repair?.blocker)?.repair?.blocker;
  return blocker?.authorityReason ?? null;
}

function checkpointRepairPending(mission: Mission): boolean {
  if (!retainedGateRepairIsActionable(mission)) { return false; }
  return effectiveRepairObligations(mission.checkpoints ?? [], mission.declaredGates, mission.successCriteria)
    .some(checkpoint => !checkpoint.repair!.testsAction && isRetainedGateRepair(checkpoint.repair!.command));
}

export function verificationHardStopFacts(input: VerificationHardStopInput): VerificationHardStopFacts {
  if (!('mission' in input)) { return input; }
  const review = input.mission.review;
  return {
    status: input.mission.status,
    reviewPhase: review ? currentReviewRound(review).phase : null,
    checkpointRepairPending: checkpointRepairPending(input.mission),
    humanIntervention: Boolean(currentReviewIntervention(review)),
    ownedAction: input.ownedAction ?? false,
    humanOnlyReason: input.humanOnlyReason ?? humanOnlyRepairReason(input.mission),
    agentReviewCurrent: input.agentReviewCurrent ?? null,
    testsCurrent: input.testsCurrent ?? null,
    testsConfigured: input.testsConfigured ?? null,
  };
}

function reviewRecoveryHardStop(recovery: VerificationHardStopFacts['reviewRecovery']): VerificationHardStop | null {
  switch (recovery?.action) {
    case 'stop-and-confirm':
    case 'refuse-unconfirmed': return { kind: 'wait', reason: 'action-owned' };
    case 'operator-decision': return { kind: 'human-handoff', reason: 'recorded-blocker' };
    default: return null;
  }
}

/**
 * The one hard-stop check. Owned running work, recorded blockers, human intervention, review recovery
 * that needs the operator and non-verifying lanes are not choices, so the policy never overrides them.
 * Every other next action after the first review handoff is the policy's selection.
 */
export function verificationHardStop(input: VerificationHardStopInput): VerificationHardStop | null {
  const facts = verificationHardStopFacts(input);
  if (facts.ownedAction) { return { kind: 'wait', reason: 'action-owned' }; }
  const recovery = reviewRecoveryHardStop(facts.reviewRecovery);
  if (recovery) { return recovery; }
  // A settled review recovery that resumes through review is the recovery owner's answer, not a stop.
  if (facts.reviewRecovery?.action === 'acknowledge-and-resume' && facts.reviewRecovery.restartCommand !== 'active:execute') { return null; }
  if (facts.humanOnlyReason) { return { kind: 'human-handoff', reason: 'recorded-blocker' }; }
  if (facts.humanIntervention) { return { kind: 'human-handoff', reason: 'human-intervention' }; }
  if (facts.status === 'done') { return { kind: 'wait', reason: 'complete' }; }
  if (facts.status === 'backlog' || facts.status === 'refined') { return { kind: 'wait', reason: 'not-verifying' }; }
  return null;
}

/** A retained repair in the approved round requires the operator's authority. */
export function approvedReviewRepairPending(facts: VerificationHardStopFacts): boolean {
  return facts.reviewPhase === 'approved' && facts.checkpointRepairPending;
}

/** Project a human turn from the policy's `human` selection; agent approval is claimed only when the recorded facts show it. */
export function humanReviewDue(facts: Pick<VerificationHardStopFacts, 'agentReviewCurrent' | 'testsCurrent'>): HumanReviewDue {
  if (facts.agentReviewCurrent !== true) {
    return { reason: 'policy-selected', detail: 'Human review is due because the verification policy selected it.' };
  }
  return facts.testsCurrent === true
    ? { reason: 'integrate-shortcut-eligible', detail: 'Human review is due; px integrate may record it because agent review and tests passed on the current change.' }
    : { reason: 'agent-review-approved', detail: 'Human review is due because agent review approved the current change.' };
}
