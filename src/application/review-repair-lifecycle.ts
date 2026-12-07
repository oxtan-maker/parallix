import type { MissionStore, MissionVersion } from './domain-ports.js';
import type { MissionLifecycleService } from './mission-lifecycle-service.js';
import type { ReviewLoopState, ReviewStatePort } from './ports/review-round.js';
import { reviewPreparationNeeded, reviewRepairTransitionDecision, type MissionCommand, type ReboundCause, type ReviewRepairTransitionDecision } from '../domain/mission-workflow.js';
import { agentFamily } from '../domain/agents.js';
import type { WorkflowReturnStage } from '../domain/board-event.js';
import { missionId, type Mission } from '../domain/mission.js';
import { bindPreparedReviewRevision, changeRevision, currentReviewRound, pendingApprovalSuccessor, reviewStatus, type Review, type ReviewRound, type ReviewedRevision, type ConfiguredReviewerEligibility } from '../domain/review.js';
import { planReviewRepairPhases, type ReviewPhase } from '../domain/review-phase-policy.js';

import { reviewedChangeCovers, type ChangeIdentityPort } from './approval-coverage.js';
import { completedTestsRepair } from './integrate/test-repair-checkpoints.js';

/** Save each legal phase on the same Mission version chain before dispatch. */
export async function persistReviewRepairPhases(state: ReviewLoopState, persistence: ReviewStatePort,
  phase: ReviewPhase, version: MissionVersion | undefined, approvedTestsRepair: boolean): Promise<string | null> {
  const plan = planReviewRepairPhases(phase);
  if (!plan.ok && !(phase === 'approved' && approvedTestsRepair)) { return plan.failure.message; }
  const phases = plan.ok ? plan.phases : [];
  state.phase = phase;
  if (!phases.length) {
    await persistence.persist(state, version);
    return null;
  }
  for (const next of phases) {
    state.transitionTo(next);
    const savedVersion = await persistence.persist(state, version);
    if (version !== undefined && savedVersion === undefined && next !== phases.at(-1)) {
      throw new Error('Review repair phase persistence did not return its committed Mission version');
    }
    version = savedVersion ?? version;
  }
  return null;
}

export function testsRepairSuccessor(mission: Mission | null): ReviewRound | null {
  const successor = pendingApprovalSuccessor(mission?.review);
  return successor?.revocation.cause?.kind === 'completed-tests-repair' ? successor.round : null;
}

/** An undecided round opened by submitting the previous implementer response. */
export function resolvedReviewSuccessor(review: Review | null | undefined): ReviewRound | null {
  const round = review?.rounds?.at(-1);
  return round && !round.decision && review?.rounds.at(-2)?.response ? round : null;
}

/** A submitted response binds review entry to the resolved candidate. */
export function resolutionCandidate(mission: Mission): ReviewedRevision | null {
  // Active repair handoff can still commit remaining repair edits. Its early
  // transition to review retains the pending marker until submission succeeds.
  if (mission.status !== 'review' || mission.reviewPreparationPending) { return null; }
  const { review } = mission;
  if (!review?.rounds?.length) { return null; }
  const round = currentReviewRound(review);
  if (reviewStatus(review) === 'ready-for-next-round' && round.response) {
    return { ...round.subject, revision: round.response.resultingRevision };
  }
  return !reviewPreparationNeeded(mission) ? resolvedReviewSuccessor(review)?.subject ?? null : null;
}

export function resolvedCandidateError(slug: string, subject: ReviewedRevision, candidate: string | null,
  compare: ChangeIdentityPort['sameReviewedChange']): string | null {
  if (candidate && reviewedChangeCovers(compare, subject, candidate)) { return null; }
  return `Review preparation for ${slug} expected resolved candidate ${subject.revision}, but the checkout is now ${candidate ?? 'unreadable'}.`;
}

export function pendingTestsRepairHandoff(mission: Mission, worktree: string,
  sameReviewedChange: ChangeIdentityPort['sameReviewedChange']): ReviewRound | null {
  if (!mission.reviewPreparationPending) { return null; }
  const round = testsRepairSuccessor(mission);
  if (!round) { return null; }
  // Preparation for a later repair belongs to that repair, after the initial handoff has submitted.
  const laterRepair = completedTestsRepair(mission, round, worktree, revision =>
    reviewedChangeCovers(sameReviewedChange, round.subject, revision));
  return laterRepair ? null : round;
}

export function repairHandoffCandidateError(slug: string, round: ReviewRound, candidate: string | null,
  sameReviewedChange: ChangeIdentityPort['sameReviewedChange']): string | null {
  if (candidate && reviewedChangeCovers(sameReviewedChange, round.subject, candidate)) { return null; }
  return `Review entry for ${slug} handed off the repaired candidate ${round.subject.revision}, but the checkout is now ${candidate ?? 'unreadable'}. Restore the repaired candidate or run px review ${slug} directly as the operator to review the current candidate.`;
}

/** True when a moved checkout has drifted past the round's resolved candidate. */
export function movedCheckoutUnderOpenRound(mission: Mission, head: string | null,
  compare: ChangeIdentityPort['sameReviewedChange']): boolean {
  if (mission.status !== 'review' || mission.reviewPreparationPending || !head) { return false; }
  const subject = resolutionCandidate(mission);
  return Boolean(subject) && !reviewedChangeCovers(compare, subject!, head);
}

/** Automatic entry must preserve the handoff. Only a direct operator may elect a new tests-repair candidate. */
export function reviewCandidateHandoffCheck(mission: Mission, worktree: string | null,
  compare: ChangeIdentityPort['sameReviewedChange'], operatorInvocation?: boolean) {
  // An operator entry does not stall on a moved checkout: review preparation
  // records the human request-changes at submission and continues on the
  // current candidate (TASK-2888). Automatic entry keeps the pin.
  const subject = operatorInvocation ? null : resolutionCandidate(mission);
  if (subject) {
    return { kind: 'candidate-drift' as const, check: (revision: string | null) =>
      resolvedCandidateError(mission.id, subject, revision, compare) };
  }
  const pending = !operatorInvocation && worktree ? pendingTestsRepairHandoff(mission, worktree, compare) : null;
  return pending ? { kind: 'pending-repair-handoff' as const, check: (revision: string | null) =>
    repairHandoffCandidateError(mission.id, pending, revision, compare) } : null;
}

interface VerifiedRepairCandidate {
  readonly round: number;
  readonly subjectRevision: string;
  readonly revision: string;
}

type RepairReviewerAssignment = { reviewer: ReviewRound['reviewer']; eligibility: ConfiguredReviewerEligibility };

export type ReviewRepairTransition =
  | { readonly destination: 'active'; readonly sourceStage: WorkflowReturnStage;
      readonly expectedVersion?: MissionVersion;
      readonly cause?: Exclude<ReboundCause, { kind: 'integration-gate-failure' }> }
  | { readonly destination: 'review'; readonly reviewerEligibility?: ConfiguredReviewerEligibility;
      readonly verifiedCandidate?: VerifiedRepairCandidate;
      readonly rerouteReviewer?: (_round: ReviewRound) => RepairReviewerAssignment };

/** Persist review repair boundaries before any repair or resumed review work. */
export async function transitionReviewRepair(
  slug: string,
  transition: ReviewRepairTransition,
  implementer: string,
  store: Pick<MissionStore, 'load'>,
  lifecycle: Pick<MissionLifecycleService, 'transition'> | null | undefined,
): Promise<ReviewRound['reviewer'] | undefined> {
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found') { throw new Error(`Mission ${slug} is unavailable for review repair`); }
  assertReviewRepairVersion(slug, transition, loaded.version);
  const { mission } = loaded;
  const occurredAt = new Date().toISOString();
  const decision = reviewRepairTransitionDecision(mission, transition.destination, agentFamily(implementer), occurredAt,
    transition.destination === 'review' ? transition.reviewerEligibility : undefined,
    transition.destination === 'active' ? transition.cause : undefined);
  const verified = transition.destination === 'review' ? transition.verifiedCandidate : undefined;
  if (decision.kind === 'rejected') { throw new Error(decision.message); }
  if (decision.kind === 'unchanged') {
    if (verified) { throw new Error('The Mission already left the active repair lane before the verified candidate could be submitted'); }
    return;
  }
  if (!lifecycle) { throw new Error(`Mission ${slug} has no lifecycle service for review repair`); }
  const { command, actor, reviewer } = prepareRepairTransition(transition, decision);
  const result = await lifecycle.transition({
    operationId: `review-repair:${slug}:${transition.destination}`,
    missionId: mission.id,
    expectedVersion: loaded.version,
    capabilities: new Set(['mission:transition']),
    command,
    actor,
    occurredAt,
    idempotencyKey: `review-repair:${slug}:${transition.destination}:${loaded.version}`,
    ...(transition.destination === 'active' ? { workflowReturn: transition.sourceStage } : {}),
  });
  if (result.status !== 'completed') { throw new Error(result.error?.message ?? `Mission ${slug} review repair transition failed`); }
  return reviewer;
}

function prepareRepairTransition(transition: ReviewRepairTransition,
  decision: Extract<ReviewRepairTransitionDecision, { kind: 'transition' }>) {
  if (transition.destination !== 'review') { return { ...decision, reviewer: undefined }; }
  const { verifiedCandidate, rerouteReviewer } = transition;
  const command = verifiedCandidate ? bindVerifiedCandidate(decision.command, verifiedCandidate) : decision.command;
  const rerouted = rerouteReviewer && command.type === 'submit-for-review'
    ? rerouteRepairSubmission(command, rerouteReviewer) : null;
  if (rerouted) { return { command: rerouted.command, actor: rerouted.reviewer, reviewer: rerouted.reviewer }; }
  return { command, actor: decision.actor, reviewer: undefined };
}

/** A repair can change who authored the candidate before its reviewer has acted. */
function rerouteRepairSubmission(command: Extract<MissionCommand, { type: 'submit-for-review' }>,
  reroute: NonNullable<Extract<ReviewRepairTransition, { destination: 'review' }>['rerouteReviewer']>) {
  const round = currentReviewRound(command.review);
  if (round.decision || round.reviewer !== round.implementer) { return null; }
  const { reviewer, eligibility } = reroute(round);
  const review = bindPreparedReviewRevision(command.review, round.subject.revision, {
    reviewer, implementer: round.implementer, startedAt: round.startedAt,
  });
  return { reviewer, command: { ...command, review, reviewerEligibility: eligibility } };
}

function assertReviewRepairVersion(slug: string, transition: ReviewRepairTransition, actualVersion: MissionVersion): void {
  if (transition.destination === 'active' && transition.expectedVersion !== undefined && actualVersion !== transition.expectedVersion) {
    throw new Error(`Mission ${slug} changed before review repair. Retry px review ${slug}.`);
  }
}

/** Rebind only the undecided subject the pre-review repair started from. */
function bindVerifiedCandidate(command: MissionCommand, verified: VerifiedRepairCandidate): MissionCommand {
  if (command.type !== 'submit-for-review') { throw new Error('The review repair no longer has a round to submit'); }
  const { review } = command;
  const round = currentReviewRound(review);
  if (round.decision || round.number !== verified.round || round.subject.revision !== verified.subjectRevision) {
    throw new Error('The submitted review subject changed during pre-review repair');
  }
  const revision = changeRevision(verified.revision);
  return { ...command, preparedRevision: revision, review: bindPreparedReviewRevision(review, revision) };
}
