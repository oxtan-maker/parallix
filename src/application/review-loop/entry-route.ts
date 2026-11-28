/**
 * The route a review entry takes before any round runs.
 *
 * Durable history can already decide the entry: a retained gate repair that was
 * interrupted resumes its own check, and a recorded human-only blocker admits no
 * automatic work. Anything else is handed to the policy scheduler in
 * `policy-action.ts`; this module never selects a verification action itself.
 */
import type { Mission } from '../../domain/mission.js';
import { missionId } from '../../domain/mission.js';
import { currentReviewRound, reviewStatus } from '../../domain/review.js';
import { retainedGateRepairIsActionable } from '../../domain/repair-coverage.js';
import { recordedApprovalCoverage } from '../approval-coverage.js';
import { durableHumanHandoff } from '../review-recovery.js';
import type { ApprovalCoverage } from '../../domain/approval-coverage.js';
import { isFreshOperatorRevocationRound } from './round.js';
import { pendingRetainedRepair, resumeRetainedRepair } from './retained-repair.js';
import type { LoopContext } from './round.js';
import type { ReviewLoopPorts, ReviewLoopRequest, ReviewLoopState } from '../ports/review-round.js';
import { revokeForHumanCorrection } from './human-correction.js';

export type Start = Required<Pick<ReviewLoopRequest, 'dryRun' | 'isContinue' | 'verbose'>> & { slug: string };
export type ReviewEntryRoute = 'continue' | 'recovered' | 'stop';

type Output = Pick<LoopContext, 'emit' | 'exit'>;

export function entryHasHumanEscalation(persisted: ReviewLoopState | null): persisted is ReviewLoopState {
  return Boolean(persisted?.phase !== 'approved' && persisted?.metadata.humanEscalationReason);
}

function isOperatorRevocationRecovery(request: ReviewLoopRequest,
  review: Parameters<typeof isFreshOperatorRevocationRound>[0]): boolean {
  return Boolean(request.operatorInvocation && !request.reviewer && !request.reset && isFreshOperatorRevocationRound(review));
}

export async function routeVerificationAction(request: ReviewLoopRequest, start: Start, persisted: ReviewLoopState | null,
  implementer: string, ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  const loaded = await ports.missionStore?.load(missionId(start.slug));
  const mission = loaded?.kind === 'found' ? loaded.mission : null;
  const blocked = mission && durableHumanHandoff(mission);
  if (blocked) { return stopEntry(start.slug, `requires human intervention: ${blocked}. Inspect px status ${start.slug} for the recorded blocker`, ports, out); }
  let approval: ReviewEntryRoute = 'continue';
  if (mission) {
    approval = await reconcileApprovedEntry(request, start, mission, persisted, ports, out);
    if (approval === 'stop') { return 'stop'; }
  }
  if (mission && retainedGateRepairIsActionable(mission)) {
    const recovered = await resumePendingRepair(request, start, persisted, implementer, ports);
    if (recovered !== 'continue') { return recovered; }
  }
  return approval === 'recovered' || isOperatorRevocationRecovery(request, mission?.review) ? 'recovered' : 'continue';
}

/** Resolve approval blockers before handing an ordinary approved entry to policy. */
async function reconcileApprovedEntry(request: ReviewLoopRequest, start: Start, mission: Mission, persisted: ReviewLoopState | null,
  ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  if (start.dryRun || mission.status === 'done' || !mission.review || reviewStatus(mission.review) !== 'approved') { return 'continue'; }
  if (ports.policyActions?.rebaseInProgress()) {
    return stopEntry(start.slug, `is waiting for a completed rebase. Resolve the rebase before running px review ${start.slug}`, ports, out);
  }
  const round = currentReviewRound(mission.review);
  const retainedRepair = retainedGateRepairIsActionable(mission) && Boolean(pendingRetainedRepair(mission, ports.worktree));
  const coverage = ports.preReview.approvalCoverage?.(mission.review) ?? recordedApprovalCoverage(mission.review);
  if (!request.operatorInvocation) {
    return backgroundApprovalEntry(start.slug, round.number, coverage, retainedRepair, ports, out);
  }
  try {
    const recovery = await recoverApprovedEntry(request, round, persisted, coverage, retainedRepair, ports, out);
    if (recovery === 'recovered') { await synchronizeRevokedRound(round.number, ports); }
    return recovery;
  } catch (error) {
    return stopEntry(start.slug, `could not finish approval recovery: ${error instanceof Error ? error.message : String(error)}. Retry px review ${start.slug}`, ports, out);
  }
}

function backgroundApprovalEntry(slug: string, round: number, coverage: ApprovalCoverage | null,
  retainedRepair: boolean, ports: ReviewLoopPorts, out: Output): ReviewEntryRoute {
  if (coverage?.kind === 'unverifiable') { return stopUnknownCoverage(slug, coverage, ports, out); }
  if (!retainedRepair && coverage?.kind !== 'stale') { return 'continue'; }
  const blocker = retainedRepair ? 'Retained verification' : 'Stale approval recovery';
  ports.output.error(`${blocker} for ${slug} is waiting for a direct operator review of approved round ${round}. Run px review ${slug}.`);
  out.exit(1);
  return 'stop';
}

function stopEntry(slug: string, diagnostic: string, ports: ReviewLoopPorts, out: Output): 'stop' {
  ports.output.error(`Review entry for ${slug} ${diagnostic}.`);
  out.exit(1);
  return 'stop';
}

function stopUnknownCoverage(slug: string, coverage: Extract<ApprovalCoverage, { kind: 'unverifiable' }>, ports: ReviewLoopPorts, out: Output): 'stop' {
  return stopEntry(slug, `cannot verify approval coverage for round ${coverage.round}: ${coverage.reason}. Restore the revision evidence and retry px review ${slug}`, ports, out);
}

async function recoverApprovedEntry(request: ReviewLoopRequest,
  round: ReturnType<typeof currentReviewRound>, persisted: ReviewLoopState | null,
  coverage: ApprovalCoverage | null, retainedRepair: boolean, ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  const { slug } = request;
  const feedback = await readApprovedRoundCorrection(round, persisted, ports.humanFeedback);
  if (feedback) {
    const revoked = await revokeForHumanCorrection(ports, round.number, feedback);
    assertRevoked(revoked);
    out.emit({ kind: 'approved-round-revoked', slug, round: round.number, operator: feedback.author });
    return 'recovered';
  }
  if (coverage?.kind === 'unverifiable') { return stopUnknownCoverage(slug, coverage, ports, out); }
  const staleApproval = coverage?.kind === 'stale' ? staleApprovalTarget(coverage, ports) : undefined;
  if (!staleApproval && !retainedRepair) { return 'continue'; }
  const operator = request.operatorActor?.trim() || 'operator';
  const revoked = await ports.approvalRevocation?.revoke({
    round: round.number, operator,
    reason: staleApproval ? 'The approved change no longer covers the review candidate.' : 'Retained verification requires the review round to reopen.',
    staleApproval,
  });
  assertRevoked(revoked);
  out.emit({ kind: 'approved-round-revoked', slug, round: round.number, operator });
  return 'recovered';
}

function staleApprovalTarget(coverage: Extract<ApprovalCoverage, { kind: 'stale' }>, ports: ReviewLoopPorts) {
  const candidateRevision = ports.preReview.head();
  if (!candidateRevision) { throw new Error('the candidate revision is unavailable'); }
  return { approvedRevision: coverage.approvedRevision, candidateRevision };
}

/** The tests executor can discover staleness after rebasing under its own claim. */
export async function recoverApprovalAfterPreparation(request: ReviewLoopRequest, start: Start, state: ReviewLoopState,
  ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  const loaded = await ports.missionStore?.load(missionId(start.slug));
  if (loaded?.kind !== 'found' || loaded.mission.review?.rounds.at(-1)?.number !== state.round) { return 'continue'; }
  const blocked = durableHumanHandoff(loaded.mission);
  if (blocked) { return stopEntry(start.slug, `requires human intervention: ${blocked}. Inspect px status ${start.slug}`, ports, out); }
  return await reconcileApprovedEntry(request, start, loaded.mission, state, ports, out);
}

/** Keep the flat loop projection aligned with the round the revocation authority already opened. */
async function synchronizeRevokedRound(approvedRound: number, ports: ReviewLoopPorts): Promise<void> {
  const state = await ports.state.read();
  if (!state) { throw new Error('review round state is unavailable after approval stand-down'); }
  if (state.round === approvedRound) {
    state.advanceRound();
    await ports.state.persist(state);
  }
  if (state.round !== approvedRound + 1 || state.phase !== 'reviewing') {
    throw new Error(`approval stand-down did not open expected review round ${approvedRound + 1}`);
  }
}

function assertRevoked(revoked: Awaited<ReturnType<NonNullable<ReviewLoopPorts['approvalRevocation']>['revoke']>> | undefined): void {
  if (!revoked?.ok) { throw new Error(revoked?.diagnostic ?? 'review decision authority is unavailable'); }
}

async function readApprovedRoundCorrection(round: ReturnType<typeof currentReviewRound>, persisted: ReviewLoopState | null,
  feedback: ReviewLoopPorts['humanFeedback']) {
  const revision = round.decision?.revision;
  if (persisted?.round !== round.number || !revision) { return null; }
  try {
    const observed = await feedback.reconcile(persisted, revision);
    return observed?.state === 'current' && observed.disposition === 'REQUEST_CHANGES' ? observed : null;
  } catch {
    // An unavailable provider observation supplies no evidence of a correction.
    return null;
  }
}

async function resumePendingRepair(request: ReviewLoopRequest, start: Start, persisted: ReviewLoopState | null,
  implementer: string, ports: ReviewLoopPorts): Promise<ReviewEntryRoute> {
  if (!ports.missionStore) { return 'continue'; }
  const loaded = await ports.missionStore.load(missionId(start.slug));
  if (loaded.kind !== 'found' || !retainedGateRepairIsActionable(loaded.mission)
    || !pendingRetainedRepair(loaded.mission, ports.worktree)) { return 'continue'; }
  // Successful exact-check recovery rejoins the historical start/review preparation path.
  return await resumeRetainedRepair(request, loaded.mission, implementer, ports, persisted?.reviewer) ? 'recovered' : 'stop';
}
