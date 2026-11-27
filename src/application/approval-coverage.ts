import { pendingIntegrationApproval } from '../domain/integration-repair-policy.js';
import { retentionEvidenceMatches } from '../domain/integration-approval-retention.js';
import {
  assessApprovalCoverage,
  recordApprovalSuperseded,
  type ApprovalCoverage,
  staleApprovalSentence,
  type LandedChangeObservation,
} from '../domain/approval-coverage.js';
import { changeRevision, currentReviewRound, decidedRevisionOf, type Review } from '../domain/review.js';
import { missionId } from '../domain/mission.js';
import type { MissionStore } from './domain-ports.js';

/**
 * Repository reads the staleness rule needs.  A change identity names what a
 * revision would land relative to its target branch, so a clean rebase that
 * replays the identical change keeps its identity while a rebase that resolves
 * conflicts differently, a re-scope, or a repair does not.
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
}

/**
 * Observe what the approved branch would land now.  `movedFrom` is the branch
 * revision an operation started from; it stands in for an approval recorded
 * against a placeholder revision, which names no commit to compare with.
 */
export function observeLandedChange(
  review: Review | null,
  identity: ChangeIdentityPort,
  move: { readonly landedRevision?: string | null; readonly movedFrom?: string | null } = {},
): LandedChangeObservation | null {
  const round = review ? currentReviewRound(review) : null;
  const revision = coverageRevision(round);
  if (!round || !revision) { return null; }
  const { change } = round.subject;
  const landed = move.landedRevision ?? identity.branchHead(change.sourceBranch);
  if (!landed) { return { landedRevision: null, sameChange: null }; }
  if (landed === revision || identity.onlyBookkeepingSince?.(revision, landed) === true) {
    return { landedRevision: changeRevision(landed), sameChange: true };
  }
  const compare = (options?: Parameters<ChangeIdentityPort['changeIdentity']>[2]) => {
    const approvedId = identity.changeIdentity(revision, change.targetBranch, options)
      ?? (move.movedFrom ? identity.changeIdentity(move.movedFrom, change.targetBranch, options) : null);
    const landedId = approvedId === null ? null : identity.changeIdentity(landed, change.targetBranch, options);
    return approvedId === null || landedId === null ? null : approvedId === landedId;
  };
  const sameChange = compare();
  return { landedRevision: changeRevision(landed), sameChange: sameChange === false
    ? compare({ ignoreTrailingBookkeeping: true }) ?? false : sameChange };
}

/** Retention extends coverage without rewriting the judged revision. */
function coverageRevision(round: import('../domain/review.js').ReviewRound | null) {
  const decided = decidedRevisionOf(round), retained = round?.integrationRepairAssessment;
  return retained?.outcome === 'retained' && retained.approvedRevision === decided && retentionEvidenceMatches(retained)
    ? changeRevision(retained.candidateRevision) : decided;
}

/** Coverage of a mission's current effective approval, computed with no operator input. */
export function missionApprovalCoverage(review: Review | null, identity: ChangeIdentityPort): ApprovalCoverage | null {
  return assessApprovalCoverage(review, observeLandedChange(review, identity));
}

/** Coverage known without reading the repository: only a recorded branch move. */
export function recordedApprovalCoverage(review: Review | null): ApprovalCoverage | null {
  const coverage = assessApprovalCoverage(review, null);
  return coverage?.kind === 'stale' ? coverage : null;
}

/** Whether the current approved agent review covers this exact candidate revision. */
export function agentReviewCoversRevision(review: Review | null, revision: string | null,
  observed: ApprovalCoverage | null): boolean {
  if (revision === null || !review?.rounds.length) { return false; }
  const decision = currentReviewRound(review).decision;
  return decision?.kind === 'approved'
    && (String(decision.revision) === revision || observed?.kind === 'covers');
}

/** The staleness already reported for the effective approval, as an operator sentence, or null. */
export function reportedApprovalStaleness(review: Review | null): string | null {
  const coverage = recordedApprovalCoverage(review);
  return coverage?.kind === 'stale' ? staleApprovalSentence(coverage) : null;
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
 * moves and nothing is approved.  A direct operator `px review`, never this
 * observation path, stands the approval down, so an automated pre-review
 * rebase cannot clear its own way to integration.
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
  if (pendingIntegrationApproval(loaded.mission)) {
    return { outcome: 'unverifiable', reason: 'integration repair coverage is assessed after rebase and verification' };
  }
  const review = loaded.mission.review;
  const coverage = assessApprovalCoverage(review, observeLandedChange(review, request.identity, { landedRevision: request.landedRevision, movedFrom: request.movedFrom }));
  if (!coverage || !review) { return { outcome: 'no-approval' }; }
  if (coverage.kind === 'covers') { return { outcome: 'covers' }; }
  if (coverage.kind === 'unverifiable') { return { outcome: 'unverifiable', reason: coverage.reason }; }
  if (coverage.recorded) { return { outcome: 'recorded', coverage }; }
  const superseded = recordApprovalSuperseded(review, {
    supersededAt: request.occurredAt,
    supersedingRevision: coverage.landedRevision,
    recordedBy: request.recordedBy,
  });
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
