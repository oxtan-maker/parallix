/**
 * Round advancement for the autonomous review loop.
 *
 * The approval half of the loop was already authoritative: an approved review
 * persists a `ReviewerDecision(kind=approved)` and fires `review → integration`
 * at the boundary. The request-changes half was not. Reviewer findings reached
 * the review-event trail only, so the aggregate kept `decision: null`, the
 * Mission never moved `review → active` through `request-changes`, no
 * implementer resolution was ever recorded, and `beginNextReviewRound` had
 * nothing to advance. A second review preparation then re-submitted round 1 and the
 * workflow rejected it with "A new review round must advance the same pull
 * request or local branch".
 *
 * This module closes that half through the existing domain commands; it adds
 * no domain type and no second state machine.
 */
import { reviewedChangeCovers, type ChangeIdentityPort } from '../../application/approval-coverage.js';
import type { ImplementerAnswer } from '../../application/ports/review-round.js';
import { WorkflowOwnershipError } from '../../domain/workflow-operation.js';
import { recordOperatorRequestedChanges, settleRequestedChanges } from './review-request-changes-transition.js';
import { approveRepairedActiveLane, approvalRejection, replayRecordedApproval, transitionApprovedReview } from './review-approval-transition.js';
import { approvalLaneDiagnostic } from './review-approval-legality.js';
import { diagnosticFrom } from './review-state-store.js';
import { verdictBlockForReview, type VerdictBlock } from '../../application/review-verdict-readiness.js';
import { readReviewForDecision, type ReviewRoundObservation } from './review-round-read.js';
import { isStaleWrite, type MissionStore, type MissionVersion } from '../../application/domain-ports.js';
import type { MissionLifecycleService } from '../../application/mission-lifecycle-service.js';
import { type Mission } from '../../domain/mission.js';
import { requireReviewIdentity } from '../../domain/mission-workflow.js';
import { attachReviewerResult } from './reviewer-result-attribution.js';
import { recordLateReviewerPublication, recordReviewerPublication, type ReviewerPublicationOutcome } from './review-approval-count.js';
import { appendReviewPublicationEvents, type ReviewEventDraft } from './review-publication.js';
export { parseReviewFindings, reviewFindingsFromMessage } from './review-findings.js';
import {
  applyImplementerCommand,
  applyReviewerCommand,
  changeRevision,
  currentReviewIntervention,
  currentReviewRound,
  replaceCurrentRound,
  reviewStatus,
  type FindingResolution,
  type ReviewApprovalSource,
  type OperatorReviewSource,
  type ReviewDisposition,
  type ReviewFinding,
  type Review,
  type ReviewerResultAttribution,
} from '../../domain/review.js';

export type ReviewRoundResult =
  | { outcome: 'recorded' }
  | { outcome: 'held'; awaitingApprovals: number }
  /** Already recorded, or nothing to record. Replaying a round is not an error. */
  | { outcome: 'unchanged'; reason: string; noRevisionChange?: boolean; requestAlreadyAnswered?: true }
  | { outcome: 'failed'; diagnostic: string; kind?: 'stale-write'; workflowBlock?: VerdictBlock };

const CHANGES_REQUESTED_DISPOSITIONS: readonly ReviewDisposition[] = ['REQUEST_CHANGES', 'COMMENT', 'PUSHBACK_ALL', 'BLOCKED', 'PARKED'];

export interface ReviewRoundPorts {
  sameVerificationInputs?: ChangeIdentityPort['sameVerificationInputs'];
  sameReviewedChange?: ChangeIdentityPort['sameReviewedChange'];
  missionStore?: MissionStore | null;
  lifecycleService?: Pick<MissionLifecycleService, 'transition'> | null;
}

export type RequestedChangesInput = { findings: readonly ReviewFinding[]; source?: OperatorReviewSource; comment: string | null; revision?: string | null; decidedAt: string; disposition?: ReviewDisposition; expectedVersion?: number; observedRound?: ReviewRoundObservation; result?: ReviewerResultAttribution; publicationEvents?: readonly ReviewEventDraft[] };
export type ApprovalInput = { comment: string | null; revision?: string | null; decidedAt: string; source?: ReviewApprovalSource; expectedVersion?: number; observedRound?: ReviewRoundObservation; result?: ReviewerResultAttribution; promotion?: ApprovalPromotion };

/**
 * Who asks the lifecycle owner for the `review → integration` move of a recorded approval
 * (PX-0077 round 9). `command`: the caller's verdict is the operator's promotion command
 * (`px review --approve`, the `px integrate` human shortcut), so the decision and the lane
 * move commit in one lifecycle transition. `verdict`: an automated reviewer verdict records
 * the decision only; the policy scheduler consumes it with the same revision's tests result
 * and requests the move, so a candidate never reaches integration on a red join.
 */
export type ApprovalPromotion = 'command' | 'verdict';

type ChangesRequestedDisposition = Exclude<ReviewDisposition, 'APPROVED' | 'CHANGES_MADE'>;

/**
 * Record the reviewer's request-changes decision and hand the mission back to
 * the implementer.
 *
 * Idempotent: a replayed artifact consumption finds the round already decided
 * and reports `unchanged` instead of rewriting the decision.
 */
export async function recordRequestedChanges(
  slug: string,
  input: RequestedChangesInput,
  ports: ReviewRoundPorts = {},
): Promise<ReviewRoundResult> {
  const store = ports.missionStore ?? null;
  if (!store) { return { outcome: 'failed', diagnostic: `Operator database unavailable for ${slug}` }; }
  const disposition = changesRequestedDisposition(input.disposition);
  try {
    const loaded = await readReviewForDecision(slug, store, input.expectedVersion, 'decide', input.observedRound);
    if (loaded.kind === 'failed') { return loaded.result; }
    const mission = loaded.mission;
    if (input.source) {
      return await recordOperatorRequestedChanges(slug, input, input.source, mission, loaded.version, store, ports);
    }
    const recorded = await settlePriorRequestedChanges(slug, input, mission, loaded.version, store, ports);
    if (recorded) { return recorded; }
    const rejected = requestedChangesRejection(slug, mission.review, input.findings);
    if (rejected) { return rejected; }
    return await publishRequestedChanges(slug, input, disposition, mission, loaded.version, store, ports);
  } catch (error) {
    return roundWriteFailure(error, 'Reviewer decision write failed');
  }
}

async function settlePriorRequestedChanges(slug: string, input: RequestedChangesInput, mission: Mission & { review: Review },
  version: MissionVersion, store: MissionStore, ports: ReviewRoundPorts): Promise<ReviewRoundResult | null> {
  const round = currentReviewRound(mission.review);
  if (mission.status === 'review' && round.decision?.kind === 'changes-requested' && round.response) {
    // Retain a pinned reviewer's late result without reopening answered findings.
    const review = recordLateReviewerPublication(mission.review, 'changes-requested', input, input.findings) ?? mission.review;
    return await settleRecordedChangesRequest(slug, mission, review, version, store, ports);
  }
  const late = await recordLateRequestedChanges(slug, input, mission, version, store, ports);
  if (late) { return late; }
  if (!currentReviewIntervention(mission.review) && round.decision?.kind === 'changes-requested') {
    const review = appendReviewPublicationEvents(mission.review, input.publicationEvents);
    return await settleRecordedChangesRequest(slug, mission, review, version, store, ports);
  }
  return null;
}

async function settleRecordedChangesRequest(slug: string, mission: Mission & { review: Review }, review: Review,
  version: MissionVersion, store: MissionStore, ports: ReviewRoundPorts): Promise<ReviewRoundResult> {
  const savedVersion = review === mission.review ? version : await store.save({ ...mission, review }, version);
  return await settleRequestedChanges(slug, { ...mission, review }, savedVersion, ports);
}

async function recordLateRequestedChanges(slug: string, input: RequestedChangesInput, mission: Mission & { review: Review },
  version: MissionVersion, store: MissionStore, ports: ReviewRoundPorts,
): Promise<ReviewRoundResult | null> {
  const recorded = recordLateReviewerPublication(mission.review, 'changes-requested', input, input.findings);
  const review = recorded && appendReviewPublicationEvents(recorded, input.publicationEvents);
  if (!review) { return null; }
  const savedVersion = review === mission.review ? version : await store.save({ ...mission, review }, version);
  if (currentReviewRound(mission.review).decision?.kind === 'changes-requested') {
    return await settleRequestedChanges(slug, { ...mission, review }, savedVersion, ports);
  }
  return { outcome: 'unchanged', reason: 'the round decision already stands; late reviewer evidence was retained' };
}
async function publishRequestedChanges(slug: string, input: RequestedChangesInput, disposition: ChangesRequestedDisposition,
  mission: Mission & { review: Review }, version: MissionVersion, store: MissionStore, ports: ReviewRoundPorts,
): Promise<ReviewRoundResult> {
  const publication = recordReviewerPublication(mission.review, 'changes-requested', input, input.findings);
  if (publication?.outcome === 'held') {
    await store.save({ ...mission, review: appendReviewPublicationEvents(publication.review, input.publicationEvents) }, version);
    return { outcome: 'held', awaitingApprovals: publication.awaitingApprovals };
  }
  if (publication?.outcome === 'approved') {
    await store.save({ ...mission, review: appendReviewPublicationEvents(publication.review, input.publicationEvents) }, version);
    return { outcome: 'unchanged', reason: 'the reviewer identity already published an approval' };
  }
  const decidedAt = publication?.decidedAt ?? input.decidedAt, findings = publication?.findings ?? input.findings;
  let review = applyReviewerCommand(publication?.review ?? mission.review, {
    type: 'request-changes', decidedAt,
    revision: typeof input.revision === 'string' ? changeRevision(input.revision) : null,
    comment: input.comment, findings,
    ...(disposition === 'REQUEST_CHANGES' ? {} : { disposition }),
  });
  if (!publication) { review = attachReviewerResult(review, 'changes-requested', input, input.findings); }
  review = appendReviewPublicationEvents(review, input.publicationEvents);
  const savedVersion = await store.save({ ...mission, review }, version);
  return await settleRequestedChanges(slug, { ...mission, review }, savedVersion, ports);
}
function requestedChangesRejection(slug: string, review: Review, findings: readonly ReviewFinding[]): ReviewRoundResult | null {
  if (currentReviewIntervention(review)) {
    const workflowBlock = verdictBlockForReview(slug, review)!;
    return { outcome: 'failed', diagnostic: workflowBlock.diagnostic, workflowBlock };
  }
  if (reviewStatus(review) !== 'awaiting-review') {
    return { outcome: 'unchanged', reason: `review is ${reviewStatus(review)}` };
  }
  if (findings.length === 0) {
    return { outcome: 'failed', diagnostic: `Reviewer requested changes for ${slug} without a parsable finding (expected a "## F1: ..." heading)` };
  }

  return null;
}

/**
 * Record an authoritative approval verdict.
 * Provider callers invoke this after a successful POST. A `command` promotion commits the
 * decision and its `review → integration` boundary together; a `verdict` promotion records
 * the decision and leaves the lane to the policy scheduler. Illegal phases and stale
 * observations fail before mutation.
 */
export async function recordApproval(
  slug: string,
  input: ApprovalInput,
  ports: ReviewRoundPorts = {},
): Promise<ReviewRoundResult> {
  const store = ports.missionStore ?? null;
  if (!store) { return { outcome: 'failed', diagnostic: `Operator database unavailable for ${slug}` }; }
  const source: ReviewApprovalSource = input.source ?? { kind: 'local' };
  try {
    const loaded = await readReviewForDecision(slug, store, input.expectedVersion, 'approve', input.observedRound);
    if (loaded.kind === 'failed') { return loaded.result; }
    const mission = loaded.mission;
    const status = reviewStatus(mission.review);
    requireReviewIdentity(mission, mission.review);
    if (status === 'approved') {
      // The decision is already recorded, but the review → integration boundary
      // may have failed after it was saved. Replaying the approve finishes that
      // transition instead of leaving the mission parked in review forever. A
      // verdict-owned approval has no boundary for this command to finish.
      return await replayRecordedApproval(slug, input, mission, loaded.version, store, ports);
    }
    const late = await recordLateApproval(input, mission, loaded.version, store);
    if (late) { return late; }
    const rejected = approvalRejection(slug, mission, status);
    if (rejected) { return rejected; }
    return await publishApproval(slug, input, source, mission, loaded.version, store, ports);
  } catch (error) {
    return roundWriteFailure(error, 'Approval write failed');
  }
}

async function recordLateApproval(input: ApprovalInput, mission: Mission & { review: Review }, version: MissionVersion,
  store: MissionStore,
): Promise<ReviewRoundResult | null> {
  const review = recordLateReviewerPublication(mission.review, 'approved', input, []);
  if (!review) { return null; }
  if (review !== mission.review) { await store.save({ ...mission, review }, version); }
  return { outcome: 'unchanged', reason: 'the round decision already stands; late reviewer evidence was retained' };
}

async function publishApproval(slug: string, input: ApprovalInput, source: ReviewApprovalSource,
  mission: Mission & { review: Review }, version: MissionVersion, store: MissionStore, ports: ReviewRoundPorts,
): Promise<ReviewRoundResult> {
  const publication = recordReviewerPublication(mission.review, 'approved', input, []);
  const publicationResult = await settleApprovalPublication(slug, input, publication, mission, version, store, ports);
  if (publicationResult) { return publicationResult; }
  const approvedPublication = publication?.outcome === 'approved' ? publication : null;
  const decidedAt = approvedPublication?.decidedAt ?? input.decidedAt;
  let review = applyReviewerCommand(approvedPublication?.review ?? mission.review, {
    type: 'approve', decidedAt,
    revision: typeof input.revision === 'string' ? changeRevision(input.revision) : null,
    comment: input.comment, source,
  });
  if (!publication) { review = attachReviewerResult(review, 'approved', input, []); }
  return await persistApprovedReview(slug, input, mission, version, store, ports, decidedAt, review);
}

async function settleApprovalPublication(slug: string, input: ApprovalInput,
  publication: ReviewerPublicationOutcome | null, mission: Mission & { review: Review },
  version: MissionVersion, store: MissionStore, ports: ReviewRoundPorts,
): Promise<ReviewRoundResult | null> {
  if (publication?.outcome === 'held') {
    await store.save({ ...mission, review: publication.review }, version);
    return { outcome: 'held', awaitingApprovals: publication.awaitingApprovals };
  }
  if (publication?.outcome === 'changes-requested') {
    const review = applyReviewerCommand(publication.review, {
      type: 'request-changes', decidedAt: publication.decidedAt,
      revision: typeof input.revision === 'string' ? changeRevision(input.revision) : null,
      comment: null, findings: publication.findings,
    });
    const savedVersion = await store.save({ ...mission, review }, version);
    return await settleRequestedChanges(slug, { ...mission, review }, savedVersion, ports);
  }
  return null;
}

async function persistApprovedReview(slug: string, input: ApprovalInput, mission: Mission & { review: Review },
  version: MissionVersion, store: MissionStore, ports: ReviewRoundPorts, decidedAt: string, review: Review,
): Promise<ReviewRoundResult> {
  if (input.promotion === 'verdict') {
    // The policy scheduler owns the lane move for an automated verdict; only a lane that can
    // hold an approved round accepts the decision (TASK-2582 keeps the loud failure).
    if (mission.status !== 'review' && mission.status !== 'integration' && mission.status !== 'active') {
      return {
        outcome: 'failed',
        diagnostic: `review → integration transition failed for ${slug}: ${approvalLaneDiagnostic(slug, mission.status)}`,
      };
    }
    await store.save({ ...mission, review }, version);
    return { outcome: 'recorded' };
  }
  if (mission.status === 'active') {
    return await approveRepairedActiveLane(slug, decidedAt, version, review, ports);
  }
  const savedVersion = await store.save({ ...mission, review }, version);
  return await transitionApprovedReview(slug, decidedAt, mission, savedVersion, review, ports) ?? { outcome: 'recorded' };
}

/**
 * Every finding of the decided round, resolved.
 *
 * `pushed_back` and `parked` are the implementer disputing the finding, which
 * is what `disputed` means in the domain; anything the implementer's artifact
 * did not classify is recorded as fixed against the round summary, because the
 * implementer handed the round back rather than escalating. A global `PUSHBACK_ALL`
 * disposition disputes every finding, including prose-only answers with no per-finding list.
 */
function resolutionsFor(
  findings: readonly ReviewFinding[],
  itemDispositions: readonly ImplementerAnswer[],
  evidence: string,
  pushbackAll = false,
): FindingResolution[] {
  const classified = new Map(itemDispositions.map(item => [item.findingId.toUpperCase(), item]));
  return findings.map((finding) => {
    const item = classified.get(finding.id.toUpperCase());
    const kind = item?.kind;
    if (kind === 'pushed_back' || kind === 'parked' || (pushbackAll && !kind)) {
      return { findingId: finding.id, kind: 'disputed' as const, rationale: `${kind ?? 'pushed_back'}: ${item?.answer ?? evidence}` };
    }
    return { findingId: finding.id, kind: 'fixed' as const,
      evidence: item?.answer === undefined ? evidence : `CHANGES_MADE — ${item.answer}` };
  });
}

/**
 * Record the implementer's resolution of the decided round.
 *
 * After this the review is `ready-for-next-round`, which is what the next
 * review preparation needs in order to open round N+1 on the same pull request.
 */
export async function recordImplementerResolution(
  slug: string,
  input: {
    itemDispositions: readonly ImplementerAnswer[];
    /** The implementer's global answer; `PUSHBACK_ALL` disputes every finding without a per-finding list. */
    disposition?: string;
    evidence: string;
    resultingRevision: string;
    respondedAt: string;
    /** Evidence from the controller-validated retained TESTS handoff. */
    retainedTestsEvidence?: string;
    /** Mission version the caller read; a mismatch fails closed. */
    expectedVersion?: number;
    observedRound?: ReviewRoundObservation;
    publicationEvents?: readonly ReviewEventDraft[];
  },
  ports: ReviewRoundPorts = {},
): Promise<ReviewRoundResult> {
  const store = ports.missionStore ?? null;
  if (!store) { return { outcome: 'failed', diagnostic: `Operator database unavailable for ${slug}` }; }
  try {
    const loaded = await readReviewForDecision(slug, store, input.expectedVersion, 'resolve', input.observedRound);
    if (loaded.kind === 'failed') { return loaded.result; }
    const mission = loaded.mission;
    if (input.retainedTestsEvidence !== undefined) {
      const review = recordRetainedTestsResponse(mission.review, input);
      await store.save({ ...mission, review }, loaded.version);
      return { outcome: 'recorded' };
    }
    if (reviewStatus(mission.review) !== 'awaiting-implementation') {
      const review = appendReviewPublicationEvents(mission.review, input.publicationEvents);
      if (review !== mission.review) { await store.save({ ...mission, review }, loaded.version); }
      return { outcome: 'unchanged', reason: `review is ${reviewStatus(mission.review)}` };
    }
    const currentRound = currentReviewRound(mission.review);
    const resolutions = resolutionsForRound(currentRound, input, slug);
    // TASK-2478/criterion 8: a claimed fix on an unchanged revision was NOT addressed; recording it would let a
    // later resume open round 2 on the original revision and approve the finding. A rebuttal (every finding
    // disputed) claims no fix: the renewed review of the same revision is the reviewer's answer.
    const rebuttal = resolutions.length > 0 && resolutions.every(item => item.kind === 'disputed');
    if (!rebuttal && unchangedReviewContent(currentRound, input.resultingRevision, ports)) {
      return { outcome: 'unchanged', noRevisionChange: true,
        reason: 'The resulting revision did not change the reviewed content. Commit the fix before submitting it, or dispute the finding with a reason.' };
    }
    let review = applyImplementerCommand(mission.review, {
      type: 'submit-resolution',
      respondedAt: input.respondedAt,
      resolutions,
      resultingRevision: changeRevision(input.resultingRevision),
    });
    review = appendReviewPublicationEvents(review, input.publicationEvents);
    await store.save({ ...mission, review }, loaded.version);
    return { outcome: 'recorded' };
  } catch (error) {
    return roundWriteFailure(error, 'Implementer resolution write failed');
  }
}

// Returning to Active commits the Backlog mirror after the verdict. Compare
// the judged content even when that commit moved HEAD (TASK-2478).
function unchangedReviewContent(round: ReturnType<typeof currentReviewRound>, revision: string, ports: ReviewRoundPorts): boolean {
  const judged = round.decision?.revision ?? round.subject.revision;
  return revision === round.subject.revision
    || reviewedChangeCovers(ports.sameReviewedChange, { ...round.subject, revision: judged }, revision)
    || ports.sameVerificationInputs?.(judged, revision) === true;
}

function resolutionsForRound(round: ReturnType<typeof currentReviewRound>,
  input: { itemDispositions: readonly ImplementerAnswer[]; evidence: string; disposition?: string }, slug: string) {
  const findings = round.decision?.kind === 'changes-requested' ? round.decision.findings : [];
  return resolutionsFor(findings, input.itemDispositions, input.evidence.trim() || `Round resolution for ${slug}`, input.disposition === 'PUSHBACK_ALL');
}

function recordRetainedTestsResponse(review: Review, input: {
  retainedTestsEvidence?: string; resultingRevision: string; respondedAt: string;
  publicationEvents?: readonly ReviewEventDraft[];
}): Review {
  if (reviewStatus(review) !== 'approved' || currentReviewIntervention(review)) {
    throw new Error('The review no longer authorizes a retained TESTS response');
  }
  const evidence = input.retainedTestsEvidence?.trim();
  if (!evidence) { throw new Error('A retained TESTS response requires evidence'); }
  const round = currentReviewRound(review);
  // TESTS is a policy finding on an approved round. Its answer belongs to
  // the audit event. Round resolution items reference actual reviewer findings.
  const rounds = replaceCurrentRound(review, { ...round, response: {
    kind: 'resolved', respondedAt: input.respondedAt,
    resultingRevision: changeRevision(input.resultingRevision), resolutions: [],
  } });
  return appendReviewPublicationEvents({ ...review, rounds }, input.publicationEvents);
}

function isChangesRequestedDisposition(value: ReviewDisposition): value is Exclude<ReviewDisposition, 'APPROVED' | 'CHANGES_MADE'> {
  return CHANGES_REQUESTED_DISPOSITIONS.includes(value);
}
function changesRequestedDisposition(value: ReviewDisposition | undefined): ChangesRequestedDisposition {
  return value && isChangesRequestedDisposition(value) ? value : 'REQUEST_CHANGES';
}

function roundWriteFailure(error: unknown, fallback: string): ReviewRoundResult {
  if (error instanceof WorkflowOwnershipError) { throw error; }
  return { outcome: 'failed', diagnostic: diagnosticFrom(error, fallback), ...(isStaleWrite(error) ? { kind: 'stale-write' as const } : {}) };
}
