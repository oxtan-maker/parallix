import {
  changeRevision,
  currentReviewRound, replaceCurrentRound,
  reviewStatus,
  type ChangeRevision,
  type Review,
  type ReviewDecisionSupersession,
} from './review.js';
import { validReviewerApprovals } from './reviewer-result.js';
import { approvalRequirementMet } from './reviewer-policy.js';

/**
 * Git trailer that marks a commit Parallix made for its own bookkeeping on a
 * mission branch (TASK-2620).  Only these commits may follow an approved
 * revision without a new review: an approval of A covers A plus recognised
 * bookkeeping, and nothing else.
 */
export const BOOKKEEPING_TRAILER = 'Parallix-Bookkeeping';

/** The bookkeeping Parallix commits: the Backlog mirror and the integrate pre-commit hook. */
export type BookkeepingKind = 'backlog-mirror' | 'pre-commit-hook';

const BOOKKEEPING_KINDS: ReadonlySet<string> = new Set<BookkeepingKind>(['backlog-mirror', 'pre-commit-hook']);

/** A commit message that carries the bookkeeping trailer. */
export function bookkeepingCommitMessage(subject: string, kind: BookkeepingKind): string {
  return `${subject}\n\n${BOOKKEEPING_TRAILER}: ${kind}`;
}

/** Whether a commit's bookkeeping trailer value names a recognised kind. */
export function isBookkeepingKind(value: string): value is BookkeepingKind {
  return BOOKKEEPING_KINDS.has(value.trim());
}

/**
 * Whether the current effective approval still covers what the branch would
 * land (TASK-2555).
 *
 * An approval is given to a reviewed change.  When the branch later moves — a
 * substantive edit outside completed rebase lineage, a re-scope, a repair — the
 * approval remains in history as a decision about its judged code. This is a
 * mechanical fact about recorded revisions, so it is computed, never asked of
 * an operator, and it is never a request for changes: nothing is owed a
 * resolution, the new revision simply has to be reviewed.
 *
 * `unverifiable` is reported rather than guessed: an approval recorded against
 * a placeholder revision, or a branch that cannot be read, is neither proven
 * current nor proven stale.
 */
export type ApprovalCoverage =
  | { readonly kind: 'covers'; readonly round: number; readonly approvedRevision: ChangeRevision }
  | {
    readonly kind: 'stale';
    readonly round: number;
    readonly approvedRevision: ChangeRevision;
    readonly landedRevision: ChangeRevision;
    /** The branch move that recorded the staleness, or null when only computed. */
    readonly recorded: ReviewDecisionSupersession | null;
  }
  | { readonly kind: 'unverifiable'; readonly round: number; readonly approvedRevision: ChangeRevision | null; readonly reason: string };

/**
 * What the branch would land now, compared with the approved revision by an
 * adapter that can read the repository.  `sameChange` is `null` when either
 * side has no readable change identity.
 */
export interface LandedChangeObservation {
  readonly landedRevision: ChangeRevision | null;
  readonly sameChange: boolean | null;
  /** Completed worktree lineage covers the judged revision through to the live candidate. */
  readonly completedRebase?: true;
  /** Proof may cover the recorded supersession even when the live revision has moved beyond it. */
  readonly supersession?: 'carried' | 'historical';
}

/** The current round's approval while it is still the effective decision. */
function effectiveApproval(review: Review | null) {
  if (!review || reviewStatus(review) !== 'approved') { return null; }
  const round = currentReviewRound(review);
  return round.decision?.kind === 'approved' ? { round, decision: round.decision } : null;
}

function resultBackedApprovalCoverage(
  review: Review,
  observation: LandedChangeObservation & { readonly landedRevision: ChangeRevision },
  round: number,
  approvedRevision: ChangeRevision,
): ApprovalCoverage {
  if (approvalRequirementMet(review, observation.landedRevision)) {
    return { kind: 'covers', round, approvedRevision: observation.landedRevision };
  }
  const decidedApprovalMeetsPolicy = approvalRequirementMet(review, approvedRevision);
  const valid = validReviewerApprovals(review);
  if (!decidedApprovalMeetsPolicy && valid.length === 0) {
    return { kind: 'unverifiable', round, approvedRevision: null, reason: 'no valid reviewer result approves the current revision' };
  }
  if (observation.sameChange === null) {
    return { kind: 'unverifiable', round, approvedRevision, reason: `approved revision ${approvedRevision} is not a readable commit` };
  }
  if (observation.sameChange === true && decidedApprovalMeetsPolicy) {
    return { kind: 'covers', round, approvedRevision };
  }
  return { kind: 'stale', round, approvedRevision: decidedApprovalMeetsPolicy ? approvedRevision : valid[valid.length - 1].revision,
    landedRevision: observation.landedRevision, recorded: null };
}

function supersessionCoverage(round: number, approvedRevision: ChangeRevision, recorded: ReviewDecisionSupersession | null,
  observation: LandedChangeObservation | null): ApprovalCoverage | null {
  if (!recorded || observation?.supersession === 'carried') { return null; }
  if (observation?.supersession === 'historical' && observation.landedRevision) {
    return { kind: 'stale', round, approvedRevision, landedRevision: observation.landedRevision, recorded: null };
  }
  return { kind: 'stale', round, approvedRevision, landedRevision: recorded.supersedingRevision, recorded };
}

/**
 * Assess the current effective approval against the observed branch.  Returns
 * `null` when there is no effective approval to cover anything.  A recorded
 * supersession stands unless completed lineage proves it was mechanical and
 * still connects the judged revision to the candidate.
 */
export function assessApprovalCoverage(
  review: Review | null,
  observe: LandedChangeObservation | null | (() => LandedChangeObservation | null),
): ApprovalCoverage | null {
  const effective = effectiveApproval(review);
  if (!effective) { return null; }
  const round = effective.round.number;
  const approvedRevision = effective.decision.revision ?? null;
  if (!approvedRevision) { return { kind: 'unverifiable', round, approvedRevision: null, reason: 'the decided revision was not recorded' }; }
  const recorded = effective.decision.supersession ?? null;
  const observation = typeof observe === 'function' ? observe() : observe;
  const supersession = supersessionCoverage(round, approvedRevision, recorded, observation);
  if (supersession) { return supersession; }
  if (!observation?.landedRevision) {
    return { kind: 'unverifiable', round, approvedRevision, reason: 'the branch revision cannot be read' };
  }
  if (effective.round.reviewerResults !== undefined) {
    return resultBackedApprovalCoverage(review!, { ...observation, landedRevision: observation.landedRevision }, round, approvedRevision);
  }
  if (observation.sameChange === true || (!recorded && observation.landedRevision === approvedRevision)) {
    return { kind: 'covers', round, approvedRevision };
  }
  if (observation.sameChange === null) {
    return { kind: 'unverifiable', round, approvedRevision, reason: `approved revision ${approvedRevision} is not a readable commit` };
  }
  return { kind: 'stale', round, approvedRevision, landedRevision: observation.landedRevision, recorded: null };
}

/**
 * Record that a branch move superseded the current effective approval.  The
 * approval stays effective and in history; only a direct operator `px review`
 * stands it down and opens the new round. A recorded move stays effective
 * until proven reconciled, then a later move can supersede it in the audit.
 */
export function recordApprovalSuperseded(
  review: Review,
  supersession: { readonly supersededAt: string; readonly supersedingRevision: string; readonly recordedBy: string },
  supersedesReconciled = false,
): Review {
  const effective = effectiveApproval(review);
  if (!effective) { throw new Error('Only a current effective approval can be superseded'); }
  const previous = effective.decision.supersession;
  if (previous && (!supersedesReconciled || previous.recordedBy !== 'px rebase')) { return review; }
  if (!supersession.supersededAt.trim() || !supersession.recordedBy.trim()) {
    throw new Error('A supersession requires a time and the operation that moved the branch');
  }
  const round = {
    ...effective.round,
    decision: {
      ...effective.decision,
      ...(previous ? { priorSupersessions: [...(effective.decision.priorSupersessions ?? []), previous] } : {}),
      supersession: {
        supersededAt: supersession.supersededAt,
        supersedingRevision: changeRevision(supersession.supersedingRevision),
        recordedBy: supersession.recordedBy,
      },
    },
  };
  return { ...review, rounds: replaceCurrentRound(review, round) };
}

/** Operator-facing sentence for a stale approval; never phrased as requested changes. */
export function staleApprovalSentence(coverage: Extract<ApprovalCoverage, { kind: 'stale' }>): string {
  const how = coverage.recorded ? ` (recorded by ${coverage.recorded.recordedBy} at ${coverage.recorded.supersededAt})` : '';
  return `Approval from round ${coverage.round} covers revision ${coverage.approvedRevision}, `
    + `no longer what the branch would land (${coverage.landedRevision})${how}. `
    + 'No changes were requested; the new revision needs a fresh review.';
}
