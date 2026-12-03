import {
  assessApprovalCoverage,
  recordApprovalSuperseded,
  type ApprovalCoverage,
  staleApprovalSentence,
  type LandedChangeObservation,
} from '../domain/approval-coverage.js';
import { changeRevision, currentReviewRound, decidedRevisionOf, type ChangeRevision, type ReviewedRevision, type Review, type ReviewDecisionSupersession } from '../domain/review.js';
import { missionId } from '../domain/mission.js';
import type { MissionStore } from './domain-ports.js';

/**
 * Repository reads the staleness rule needs.  A change identity names what a
 * revision would land relative to its target branch, so a clean rebase that
 * replays the identical change keeps its identity. Completed-rebase proof can
 * cover a candidate even when this identity changes.
 */
export interface ChangeIdentityPort {
  /** The commit the branch points at, or null when it cannot be read. */
  branchHead(_branch: string): string | null;
  /** Identity of the change `revision` would land onto `target`, or null when unavailable. */
  changeIdentity(_revision: string, _target: string, _options?: { readonly ignoreTrailingBookkeeping: boolean }): string | null;
  /**
   * Whether `to` is `from` plus only recognised Parallix bookkeeping commits
   * (TASK-2620); null when either side is not a readable commit.
   */
  onlyBookkeepingSince?(_from: string, _to: string): boolean | null;
  /** Whether a revision differs only by verified, verification-neutral bookkeeping. */
  sameVerificationInputs?(_from: string, _to: string): boolean;
  /** Compare a reviewed change across rebases and verified bookkeeping. */
  sameReviewedChange?(_from: string, _to: string, _targetBranch: string, _sourceBranch?: string): boolean;
  /** Prove a completed rebase on the source worktree, optionally through the recorded superseding revision. */
  completedRebaseCovers?(_from: string, _to: string, _sourceBranch: string, _through?: string): boolean;
}

export function reviewedChangeCovers(sameReviewedChange: ChangeIdentityPort['sameReviewedChange'], subject: ReviewedRevision, revision: string): boolean {
  const { targetBranch, sourceBranch } = subject.change;
  return subject.revision === revision || sameReviewedChange?.(subject.revision, revision, targetBranch, sourceBranch) === true;
}

/**
 * Observe what the approved branch would land now.  `movedFrom` is the branch
 * revision an operation started from; it stands in for an approval recorded
 * against a placeholder revision, which names no commit to compare with.
 */
export function observeLandedChange(
  review: Review | null,
  identity: ChangeIdentityPort,
  move: { readonly landedRevision?: string | null; readonly movedFrom?: string | null; readonly preferCompletedRebase?: boolean } = {},
): LandedChangeObservation | null {
  if (!review) { return null; }
  const round = currentReviewRound(review);
  const revision = decidedRevisionOf(round);
  if (!revision) { return null; }
  const { change: { sourceBranch, targetBranch } } = round.subject;
  const landed = move.landedRevision ?? identity.branchHead(sourceBranch);
  if (!landed) { return { landedRevision: null, sameChange: null }; }
  const landedRevision = changeRevision(landed);
  if (round.decision?.kind === 'approved' && round.decision.supersession) {
    return observeSupersession(sourceBranch, round.decision.supersession, identity, revision, landedRevision);
  }
  if (landed === revision) { return { landedRevision, sameChange: true }; }
  const equivalentChange = () => identity.onlyBookkeepingSince?.(revision, landed) === true
    || compareApprovedPatch(identity, revision, landed, targetBranch, move.movedFrom);
  // Board reads can reuse the patch memo. Operator withdrawal needs lineage
  // provenance even when the rebased patch is identical.
  const sameChange = move.preferCompletedRebase ? null : equivalentChange();
  if (sameChange !== true && identity.completedRebaseCovers?.(revision, landed, sourceBranch) === true) {
    return { landedRevision, sameChange: true, completedRebase: true };
  }
  return { landedRevision, sameChange: move.preferCompletedRebase ? equivalentChange() : sameChange };
}

function observeSupersession(source: string, supersession: ReviewDecisionSupersession, identity: ChangeIdentityPort,
  judged: string, landedRevision: ChangeRevision): LandedChangeObservation {
  if (supersession.recordedBy === 'px rebase') {
    const waypoint = supersession.supersedingRevision;
    if (identity.completedRebaseCovers?.(judged, landedRevision, source, waypoint)) {
      return { landedRevision, sameChange: true, completedRebase: true, supersession: 'carried' };
    }
    if (landedRevision !== waypoint && identity.completedRebaseCovers?.(judged, waypoint, source, waypoint)) {
      return { landedRevision, sameChange: false, supersession: 'historical' };
    }
  }
  return { landedRevision, sameChange: false };
}

function compareApprovedPatch(identity: ChangeIdentityPort, revision: string, landed: string, targetBranch: string, movedFrom?: string | null) {
  const compare = (options?: Parameters<ChangeIdentityPort['changeIdentity']>[2]) => {
    const approvedId = identity.changeIdentity(revision, targetBranch, options)
      ?? (movedFrom ? identity.changeIdentity(movedFrom, targetBranch, options) : null);
    const landedId = approvedId === null ? null : identity.changeIdentity(landed, targetBranch, options);
    return approvedId === null || landedId === null ? null : approvedId === landedId;
  };
  const sameChange = compare();
  return sameChange === false ? compare({ ignoreTrailingBookkeeping: true }) ?? false : sameChange;
}

/** Coverage of a mission's current effective approval, computed with no operator input. */
export function missionApprovalCoverage(review: Review | null, identity: ChangeIdentityPort, landedRevision?: string): ApprovalCoverage | null {
  return assessApprovalCoverage(review, () => observeLandedChange(review, identity, { landedRevision }));
}

/** Coverage known without reading the repository: only a recorded branch move. */
export function recordedApprovalCoverage(review: Review | null): ApprovalCoverage | null {
  const coverage = assessApprovalCoverage(review, null);
  return coverage?.kind === 'stale' ? coverage : null;
}

export type ApprovalRecoveryRequirement =
  | { readonly kind: 'approval-evidence'; readonly round: number; readonly reason: string }
  | { readonly kind: 'stale-approval'; readonly round: number }
  | { readonly kind: 'retained-verification' };

/** Automatic entry may stand down stale approval only with completed repair evidence. */
export function approvalRecoveryRequirement(coverage: ApprovalCoverage | null | undefined,
  retainedRepair: boolean, completedRepair = false): ApprovalRecoveryRequirement | null {
  if (coverage?.kind === 'unverifiable') {
    return { kind: 'approval-evidence', round: coverage.round, reason: coverage.reason };
  }
  if (retainedRepair) { return { kind: 'retained-verification' }; }
  if (coverage?.kind === 'stale' && !completedRepair) { return { kind: 'stale-approval', round: coverage.round }; }
  return null;
}

/** Whether the current approved agent review covers this exact candidate revision. */
export function agentReviewCoversRevision(review: Review | null, revision: string | null,
  observed: ApprovalCoverage | null): boolean {
  if (revision === null || !review?.rounds.length) { return false; }
  const decision = currentReviewRound(review).decision;
  return decision?.kind === 'approved' && !decision.revocation
    && (observed ? observed.kind === 'covers' : !decision.supersession && String(decision.revision) === revision
      && currentReviewRound(review).reviewerResults === undefined);
}

/** The staleness already reported for the effective approval, as an operator sentence, or null. */
export function reportedApprovalStaleness(coverage: ApprovalCoverage | null): string | null {
  return coverage?.kind === 'stale' && coverage.recorded ? staleApprovalSentence(coverage) : null;
}

export type BranchMoveRecording =
  | { readonly outcome: 'no-approval' }
  | { readonly outcome: 'covers' }
  | { readonly outcome: 'unverifiable'; readonly reason: string }
  | { readonly outcome: 'recorded'; readonly coverage: Extract<ApprovalCoverage, { kind: 'stale' }> };

/**
 * Record, at the moment an operation moved the branch, that the current
 * effective approval no longer covers it.  This writes an audit fact only: the
 * approval stays in history and stays effective, no round is opened, no lane
 * moves and nothing is approved.  A `px review` entry, never this observation
 * path, stands the approval down: a direct operator one, or an automatic one on a
 * reported repair of an `active` Mission, so an automated pre-review rebase
 * cannot clear its own way to integration.
 */
export async function recordBranchMove(request: {
  readonly store: MissionStore;
  readonly slug: string;
  readonly identity: ChangeIdentityPort;
  readonly landedRevision: string;
  readonly movedFrom: string | null;
  readonly recordedBy: string;
  readonly occurredAt: string;
}): Promise<BranchMoveRecording> {
  const loaded = await request.store.load(missionId(request.slug));
  if (loaded.kind !== 'found' || loaded.mission.status === 'done') { return { outcome: 'no-approval' }; }
  const review = loaded.mission.review;
  const coverage = assessApprovalCoverage(review, () => observeLandedChange(review, request.identity,
    { landedRevision: request.landedRevision, movedFrom: request.movedFrom }));
  if (!coverage || !review) { return { outcome: 'no-approval' }; }
  if (coverage.kind === 'covers') { return { outcome: 'covers' }; }
  if (coverage.kind === 'unverifiable') { return { outcome: 'unverifiable', reason: coverage.reason }; }
  if (coverage.recorded) { return { outcome: 'recorded', coverage }; }
  const superseded = recordApprovalSuperseded(review, {
    supersededAt: request.occurredAt,
    supersedingRevision: coverage.landedRevision,
    recordedBy: request.recordedBy,
  }, true);
  await request.store.save({ ...loaded.mission, review: superseded }, loaded.version);
  const recorded = assessApprovalCoverage(superseded, null);
  return { outcome: 'recorded', coverage: recorded as Extract<ApprovalCoverage, { kind: 'stale' }> };
}

/** Operator-facing line for a recorded branch move, or null when nothing changed for the approval. */
export function describeBranchMove(slug: string, recording: BranchMoveRecording): string | null {
  if (recording.outcome === 'recorded') {
    return staleApprovalRecovery(slug, recording.coverage);
  }
  if (recording.outcome === 'unverifiable') {
    return `The rebase moved ${slug} under an approval whose coverage cannot be checked: ${recording.reason}.`;
  }
  return null;
}

export function staleApprovalRecovery(slug: string, coverage: Extract<ApprovalCoverage, { kind: 'stale' }>): string {
  return `${staleApprovalSentence(coverage)} Run px review ${slug}; it stands down the stale approval and starts the fresh round automatically.`;
}
