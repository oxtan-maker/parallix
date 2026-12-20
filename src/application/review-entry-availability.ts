import { currentReviewIntervention, currentReviewRound, currentRevisionApprovals, type ChangeRevision, type ReviewRound } from '../domain/review.js';
import { missionId, type Mission } from '../domain/mission.js';
import { reviewPreparationNeeded } from '../domain/mission-workflow.js';
import { retainedGateRepairIsActionable } from '../domain/repair-coverage.js';
import { generalReviewers, reconcileReviewerPublications } from '../domain/reviewer-policy.js';
import type { ChangeIdentityPort } from './approval-coverage.js';
import type { RetainedRepairPort, ReviewerRoutingPort, ReviewLoopOutput, ReviewLoopPorts, ReviewLoopState } from './ports/review-round.js';
import type { ReviewActionFacts } from './ports/review-action-history.js';
import { reviewCandidateHandoffCheck } from './review-repair-lifecycle.js';
import { resolveReviewPreparationReviewAssignment } from './review-submission-service.js';
import { routingProbe } from './review-loop/reviewer-policy.js';
import { previewReviewerRoute, selectReviewer, type ReviewerSelectionRequest } from './review-loop/reviewer-selection.js';
import { pendingRetainedRepair, readRetainedRepairFailure } from './review-loop/retained-repair.js';
import { causeText } from './rebound-kernel.js';
import { activeFixingReview } from './review-recovery.js';
import type { ReviewEntryBlock } from './projections/mission-board.js';

export type { ReviewEntryBlock };

export type ReviewEntryBlockReader = (_mission: Mission, _options?: { readonly operatorInvocation?: boolean }) => Promise<ReviewEntryBlock | null>;

interface ReviewEntryCheckout {
  readonly worktree: string | null;
  head(): string | null;
  sameReviewedChange: ChangeIdentityPort['sameReviewedChange'];
  routing(): ReviewerRoutingPort;
  readonly readRetainedFailure?: RetainedRepairPort['read'];
  observeLaunchers?(_families: readonly string[]): Promise<void>;
  providerEnabled(): boolean;
}

/** Git and reviewer availability can change without a Mission write. */
export async function reviewEntryBlock(mission: Mission, checkout: ReviewEntryCheckout, operatorInvocation?: boolean): Promise<ReviewEntryBlock | null> {
  const handoff = reviewCandidateHandoffCheck(mission, checkout.worktree, checkout.sameReviewedChange, operatorInvocation);
  const resolvedHead = handoff ? checkout.head() : null;
  if (handoff) {
    const error = handoff.check(resolvedHead);
    if (error) {
      const drift = handoff.kind === 'candidate-drift';
      return { refusesOperator: drift,
        detail: drift ? `${error} Restore the recorded candidate in the Mission worktree before resuming review.` : error };
    }
  }
  const review = mission.review;
  const preparation = reviewPreparationNeeded(mission);
  if (!review || (!preparation && mission.status !== 'review')) { return null; }
  const round = currentReviewRound(review);
  if (!preparation && (round.phase !== 'reviewing' || round.decision)) { return null; }
  const retained = await retainedRepairEntry(mission, checkout);
  if (retained) { return retained.block; }
  const issue = await reviewerRouteIssue(mission, round, checkout, preparation, () => handoff ? resolvedHead : checkout.head());
  return issue ? { refusesOperator: false, detail: issue } : null;
}

export function reviewActionHistoryBlock(mission: Mission, facts: ReviewActionFacts | null | undefined): ReviewEntryBlock | null {
  if (facts !== null) { return null; }
  const unsettled = mission.status === 'review' && mission.review && !currentReviewRound(mission.review).decision;
  const fixing = activeFixingReview(mission.status, mission.review && currentReviewRound(mission.review).phase);
  return unsettled || fixing || reviewPreparationNeeded(mission) ? { refusesOperator: true,
    detail: `The review action budget for ${mission.id} is unavailable. Restore the recorded review action history before resuming review.` } : null;
}

/** A runnable retained check can settle its checkpoint before reviewer selection. */
async function retainedRepairEntry(mission: Mission, { worktree, readRetainedFailure }: ReviewEntryCheckout): Promise<{ block: ReviewEntryBlock | null } | null> {
  if (!worktree || !retainedGateRepairIsActionable(mission)) { return null; }
  const checkpoint = pendingRetainedRepair(mission, worktree);
  if (!checkpoint) { return null; }
  try { await readRetainedRepairFailure(checkpoint, mission, worktree, readRetainedFailure); }
  catch (error) {
    return { block: { refusesOperator: true, detail: `Retained verification for ${checkpoint.name} is unavailable (${causeText(error)}). Restore the original failure capture for ${checkpoint.name} before resuming review.` } };
  }
  return { block: null };
}

export interface RecordedReviewEntry {
  readonly kind: 'approved' | 'changes-requested';
  readonly revision: ChangeRevision;
  readonly reviewer: string;
  readonly round: Pick<ReviewRound, 'number' | 'startedAt'>;
}

function recordedReviewEntry(mission: Mission, readHead: () => string | null): RecordedReviewEntry | null {
  const { review } = mission;
  if (mission.status !== 'review' || !review || reviewPreparationNeeded(mission) || currentReviewIntervention(review)) { return null; }
  const round = currentReviewRound(review);
  if (round.phase !== 'reviewing' || round.decision || !round.reviewerPolicy) { return null; }
  // Only a complete publication on the stored policy revision could
  // avoid a launch. Confirm that exact revision is still checked out.
  const { revision } = round.reviewerPolicy;
  const recorded = reconcileReviewerPublications(review, revision);
  if (!recorded || recorded.kind === 'pending' || readHead() !== revision) { return null; }
  const selected = generalReviewers(round.reviewerPolicy);
  const approver = currentRevisionApprovals(review, revision).find(result => selected.includes(result.agentFamily));
  return { kind: recorded.kind, revision, reviewer: approver?.agentFamily ?? round.reviewer, round };
}

/** The coordinator re-reads the exact result and round before using the launcher-free entry. */
export async function readRecordedReviewEntry(ports: Pick<ReviewLoopPorts, 'missionStore' | 'preReview'>,
  state: ReviewLoopState | null): Promise<RecordedReviewEntry | null> {
  if (state?.phase !== 'reviewing') { return null; }
  const loaded = await ports.missionStore?.load(missionId(state.slug));
  if (loaded?.kind !== 'found') { return null; }
  const recorded = recordedReviewEntry(loaded.mission, () => ports.preReview.head());
  return recorded && recorded.round.number === state.round && recorded.round.startedAt === state.startedAt ? recorded : null;
}

export async function selectReviewEntry(request: ReviewerSelectionRequest & { persisted: ReviewLoopState | null },
  ports: Pick<ReviewLoopPorts, 'missionStore' | 'preReview' | 'routing'>, output: Pick<ReviewLoopOutput, 'emit'>) {
  const recordedEntry = request.dryRun ? null : await readRecordedReviewEntry(ports, request.persisted);
  if (recordedEntry) { return { reviewer: recordedEntry.reviewer, recordedEntry }; }
  const selected = selectReviewer(request, ports.routing, output);
  return selected ? { reviewer: selected.reviewer, recordedEntry: null } : null;
}

async function reviewerRouteIssue(mission: Mission, round: ReturnType<typeof currentReviewRound>,
  checkout: ReviewEntryCheckout, preparation: boolean, head: () => string | null): Promise<string | null> {
  if (!preparation && recordedReviewEntry(mission, head)) { return null; }
  let detail: string;
  try {
    const routing = checkout.routing();
    const probe = await routingProbe(routing, [round.reviewer], checkout.observeLaunchers);
    const implementer = mission.assignee ?? round.implementer;
    const assignment = preparation ? resolveReviewPreparationReviewAssignment(implementer, {
      eligibleAgentsForStep: () => [...probe.eligible()],
      selectAgent: (_step, options) => routing.nominate(options?.exclude ?? new Set()),
    }, { log: () => {} }) : null;
    // Preparation replaces a decided round and preserves an undecided one.
    const reviewer = round.decision && assignment ? assignment.reviewer : round.reviewer;
    const preview = previewReviewerRoute({
      slug: mission.id, implementer,
      persisted: { round: round.number, reviewer, phase: 'reviewing' },
      providerEnabled: checkout.providerEnabled(),
    }, probe);
    if (preview.kind === 'runnable') { return null; }
    detail = preview.detail;
  } catch (error) {
    detail = error instanceof Error ? error.message : String(error);
  }
  return `No runnable reviewer route for ${mission.id} (${detail}). Restore an eligible reviewer or change the review agent configuration before resuming.`;
}
