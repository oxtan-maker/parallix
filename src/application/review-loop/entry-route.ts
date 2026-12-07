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
import { isUnpaidPolicyTestsRepair, retainedGateRepairIsActionable } from '../../domain/repair-coverage.js';
import { approvalRecoveryRequirement, recordedApprovalCoverage } from '../approval-coverage.js';
import { durableHumanHandoff } from '../review-recovery.js';
import type { ApprovalCoverage } from '../../domain/approval-coverage.js';
import { isFreshOperatorRevocationRound } from './round.js';
import { pendingRetainedRepair, resumeRetainedRepair } from './retained-repair.js';
import type { LoopContext } from './round.js';
import type { ReviewLoopPorts, ReviewLoopRequest, ReviewLoopState } from '../ports/review-round.js';
import { revokeForHumanCorrection } from './human-correction.js';
import { causeText } from '../rebound-kernel.js';
import { completedApprovalRepair } from '../integrate/test-repair-checkpoints.js';
import { reviewWaitingForRebase } from '../review-preparation-failure.js';

export type Start = Required<Pick<ReviewLoopRequest, 'dryRun' | 'isContinue' | 'verbose'>> &
  Pick<ReviewLoopRequest, 'operatorInvocation'> & { slug: string };
export type ReviewEntryRoute = 'continue' | 'recovered' | 'stop';

type Output = Pick<LoopContext, 'emit' | 'exit'>;

/** Replay a recorded judgment before bookkeeping checks its completed lane. */
export async function settleResumedApproval(state: ReviewLoopState, ports: ReviewLoopPorts): Promise<void> {
  if (state.phase !== 'approved' || !ports.missionStore) { return; }
  // The replay also asks the lifecycle owner for the review → integration boundary. While a policy
  // scheduler owns this entry, that boundary is its request to make, so the replay only re-attests the
  // verdict here; moving the lane on entry would schedule a candidate the policy never selected.
  if (ports.policyActions) { return; }
  const loaded = await ports.missionStore.load(missionId(state.slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) { return; }
  const round = currentReviewRound(loaded.mission.review);
  if (round.number !== state.round || round.startedAt !== state.startedAt || round.decision?.kind !== 'approved') { return; }
  const decision = round.decision;
  await ports.state.recordApproval(state, { disposition: 'APPROVED', revision: decision.revision ?? null,
    decidedAt: decision.decidedAt, comment: decision.comment });
}

export async function stopIfReviewEscalated(start: Start, persisted: ReviewLoopState | null, ports: ReviewLoopPorts, out: Output): Promise<boolean> {
  const reason = persisted?.metadata.humanEscalationReason;
  if (!reason) { return false; }
  const blocker = `Review entry blocked for ${start.slug}: ${reason}. Operator recovery: px review ${start.slug}.`;
  ports.output.error(blocker);
  if (!start.dryRun) { await ports.output.onAutonomousStop?.(blocker); }
  out.exit(1);
  return true;
}

export async function stopIfReviewRebasePaused(start: Start, ports: ReviewLoopPorts, out: Output): Promise<boolean> {
  if (!ports.preReview.isRebasePaused?.()) { return false; }
  await stopEntry(start.slug, reviewWaitingForRebase(start.slug), ports, out, start.dryRun);
  return true;
}

/** Keep an operator's request on the round they entered when preparation opens a successor. */
export function reviewRequestAfterPreparation(request: ReviewLoopRequest, route: Exclude<ReviewEntryRoute, 'stop'>,
  enteredRound: number | undefined, prepared: ReviewLoopState | null): ReviewLoopRequest {
  if (route === 'recovered') { return { ...request, operatorOverrideRound: null }; }
  if (request.operatorInvocation && request.operatorOverrideRound === undefined
    && enteredRound !== undefined && prepared && prepared.round > enteredRound) {
    return { ...request, operatorOverrideRound: enteredRound };
  }
  return request;
}

function isOperatorRevocationRecovery(request: ReviewLoopRequest,
  review: Parameters<typeof isFreshOperatorRevocationRound>[0]): boolean {
  return Boolean(request.operatorInvocation && !request.reviewer && !request.reset && isFreshOperatorRevocationRound(review));
}

export async function routeVerificationAction(request: ReviewLoopRequest, start: Start, persisted: ReviewLoopState | null,
  implementer: string, ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  const loaded = await ports.missionStore?.load(missionId(start.slug));
  let mission = loaded?.kind === 'found' ? loaded.mission : null;
  const blocked = mission && durableHumanHandoff(mission);
  if (blocked) { return stopEntry(start.slug, `requires human intervention: ${blocked}. Inspect px status ${start.slug} for the recorded blocker`, ports, out, start.dryRun); }
  try {
    mission = await reconcileTestCheckpoints(start, mission, ports);
  } catch (error) {
    return stopEntry(start.slug, `could not reconcile test checkpoint evidence: ${causeText(error)}`, ports, out);
  }
  let approval: ReviewEntryRoute = 'continue';
  if (mission) {
    approval = await reconcileApprovedEntry(request, start, mission, persisted, ports, out);
    if (approval === 'stop') { return 'stop'; }
  }
  if (mission && retainedGateRepairIsActionable(mission)) {
    const recovered = await resumePendingRepair(request, start, persisted, implementer, ports, out);
    if (recovered !== 'continue') { return recovered; }
  }
  return approval === 'recovered' || isOperatorRevocationRecovery(request, mission?.review) ? 'recovered' : 'continue';
}

async function reconcileTestCheckpoints(start: Start, mission: Mission | null, ports: ReviewLoopPorts): Promise<Mission | null> {
  const reconcile = ports.policyActions?.reconcileTestsCheckpoints;
  if (!reconcile || start.dryRun || !mission) { return mission; }
  const scope = { missionId: mission.id, worktree: ports.worktree };
  if (!mission.checkpoints.some(cp => isUnpaidPolicyTestsRepair(cp, scope))) { return mission; }
  await reconcile();
  const current = await ports.missionStore?.load(missionId(start.slug));
  if (current?.kind !== 'found') { throw new Error('Mission disappeared during reconciliation'); }
  return current.mission;
}

/** Resolve approval blockers before handing an ordinary approved entry to policy. */
async function reconcileApprovedEntry(request: ReviewLoopRequest, start: Start, mission: Mission, persisted: ReviewLoopState | null,
  ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  if (start.dryRun || mission.status === 'done' || !mission.review || reviewStatus(mission.review) !== 'approved') { return 'continue'; }
  if (ports.policyActions?.rebaseInProgress()) {
    return stopEntry(start.slug, reviewWaitingForRebase(start.slug), ports, out);
  }
  const round = currentReviewRound(mission.review);
  const retainedRepair = retainedGateRepairIsActionable(mission) && Boolean(pendingRetainedRepair(mission, ports.worktree));
  const coverage = ports.preReview.approvalCoverage?.(mission.review) ?? recordedApprovalCoverage(mission.review);
  try {
    const recovery = await recoverApprovedEntry(request, mission, round, persisted, coverage, retainedRepair, ports, out);
    if (recovery === 'recovered') { await synchronizeRevokedRound(round.number, ports); }
    return recovery;
  } catch (error) {
    // The composition root's injected exit throws its frozen command-exit control token
    // (src/composition/command-invocation.ts). That token is a refusal's own stop control,
    // never a recovery failure: rethrow it so the caller's exit boundary settles the one
    // refusal already reported, instead of publishing a second generic blocker over it.
    if (typeof error === 'object' && error !== null
      && (error as { readonly kind?: unknown }).kind === 'command-exit') { throw error; }
    return stopEntry(start.slug, `could not finish approval recovery: ${causeText(error)}. Retry px review ${start.slug}`, ports, out);
  }
}

async function backgroundApprovalEntry(slug: string, round: number, coverage: ApprovalCoverage | null,
  retainedRepair: boolean, ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  const requirement = approvalRecoveryRequirement(coverage, retainedRepair);
  if (!requirement) { return 'continue'; }
  if (requirement.kind === 'approval-evidence') { return stopUnknownCoverage(slug, requirement, ports, out); }
  const blocker = requirement.kind === 'retained-verification' ? 'Retained verification' : 'Stale approval recovery';
  const reason = `${blocker} for ${slug} is waiting for a direct operator review of approved round ${round}. Run px review ${slug}.`;
  ports.output.error(reason);
  await ports.output.onAutonomousStop?.(reason);
  out.exit(1);
  return 'stop';
}

async function stopEntry(slug: string, diagnostic: string, ports: ReviewLoopPorts, out: Output, dryRun = false): Promise<'stop'> {
  const reason = `Review entry for ${slug} ${diagnostic}.`;
  ports.output.error(reason);
  if (!dryRun) { await ports.output.onAutonomousStop?.(reason); }
  out.exit(1);
  return 'stop';
}

function stopUnknownCoverage(slug: string, coverage: { readonly round: number; readonly reason: string }, ports: ReviewLoopPorts, out: Output): Promise<'stop'> {
  return stopEntry(slug, `cannot verify approval coverage for round ${coverage.round}: ${coverage.reason}. Restore the revision evidence and retry px review ${slug}`, ports, out);
}

async function recoverApprovedEntry(request: ReviewLoopRequest,
  mission: Mission, round: ReturnType<typeof currentReviewRound>, persisted: ReviewLoopState | null,
  coverage: ApprovalCoverage | null, retainedRepair: boolean, ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  const { slug } = request;
  const completion = request.operatorInvocation || retainedRepair || coverage?.kind !== 'stale' ? null
    : completedApprovalRepair(mission, ports.worktree, ports.preReview.head(), ports.preReview.sameReviewedChange);
  if (!request.operatorInvocation && !completion) {
    return backgroundApprovalEntry(slug, round.number, coverage, retainedRepair, ports, out);
  }
  const feedback = await readApprovedRoundCorrection(round, persisted, ports.humanFeedback);
  if (feedback) {
    const revoked = await revokeForHumanCorrection(ports, round.number, feedback);
    assertRevoked(revoked);
    out.emit({ kind: 'approved-round-revoked', slug, round: round.number, operator: feedback.author });
    return 'recovered';
  }
  if (coverage?.kind === 'unverifiable') { return stopUnknownCoverage(slug, coverage, ports, out); }
  const revocation = approvalRecoveryRequest(request, round.number, coverage, retainedRepair, ports, completion);
  if (!revocation) { return 'continue'; }
  const revoked = await ports.approvalRevocation?.revoke(revocation);
  assertRevoked(revoked);
  out.emit({ kind: 'approved-round-revoked', slug, round: round.number, operator: revocation.operator });
  return 'recovered';
}

function approvalRecoveryRequest(request: ReviewLoopRequest, round: number, coverage: ApprovalCoverage | null,
  retainedRepair: boolean, ports: ReviewLoopPorts, completion: ReturnType<typeof completedApprovalRepair>) {
  const operator = completion ? 'workflow' : request.operatorActor?.trim() || 'operator';
  if (coverage?.kind !== 'stale') {
    return retainedRepair ? { round, operator, reason: 'Retained verification requires the review round to reopen.' } : null;
  }
  // An automatic entry can only stand down on its recorded completion. The decision owner
  // re-reads that evidence under its write guard.
  const reason = 'The approved change no longer covers the review candidate.';
  const candidateRevision = completion ? completion.revision : ports.preReview.head();
  if (!candidateRevision) { throw new Error('the candidate revision is unavailable'); }
  const staleApproval = { approvedRevision: coverage.approvedRevision, candidateRevision };
  return { round, operator, reason, staleApproval,
    ...(completion ? { repairCompletion: { incidentId: completion.incidentId, worktree: ports.worktree } } : {}) };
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
  implementer: string, ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  const store = ports.missionStore;
  if (!store) { return 'continue'; }
  const resumed = new Set<string>();
  for (;;) {
    const loaded = await store.load(missionId(start.slug));
    if (loaded.kind !== 'found') {
      return stopEntry(start.slug, 'cannot reload the Mission to verify retained repair settlement', ports, out);
    }
    const checkpoint = retainedGateRepairIsActionable(loaded.mission)
      ? pendingRetainedRepair(loaded.mission, ports.worktree) : undefined;
    if (!checkpoint) { return resumed.size ? 'recovered' : 'continue'; }
    if (resumed.has(checkpoint.name)) {
      return stopEntry(start.slug, `could not settle retained repair ${checkpoint.name}; inspect its exact check evidence`, ports, out);
    }
    if (!await resumeRetainedRepair(request, loaded.mission, implementer, ports, persisted?.reviewer)) { return 'stop'; }
    resumed.add(checkpoint.name);
  }
}
