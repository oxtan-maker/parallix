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
  let approvalRecovered = false;
  if (mission) {
    const approval = await reconcileApprovedEntry(request, start, mission, persisted, ports, out);
    if (approval === 'stop') { return 'stop'; }
    approvalRecovered = approval === 'recovered';
  }
  if (mission && retainedGateRepairIsActionable(mission)) {
    const recovered = await resumePendingRepair(request, start, persisted, implementer, ports);
    if (recovered !== 'continue') { return recovered; }
  }
  const blocked = mission ? durableHumanHandoff(mission) : null;
  if (blocked) {
    // Durable history already names a human as the only actor. Scheduling nothing is the decision;
    // the entry says so instead of launching a round that could not act on it.
    ports.output.error(`Review entry for ${start.slug} requires human intervention: ${blocked}.`);
    out.exit(1);
    return 'stop';
  }
  return approvalRecovered || isOperatorRevocationRecovery(request, mission?.review) ? 'recovered' : 'continue';
}

/** A direct `px review` stands down the effective approval before policy schedules its fresh round. */
async function reconcileApprovedEntry(request: ReviewLoopRequest, start: Start, mission: Mission, persisted: ReviewLoopState | null,
  ports: ReviewLoopPorts, out: Output): Promise<ReviewEntryRoute> {
  if (start.dryRun || !mission.review || reviewStatus(mission.review) !== 'approved') { return 'continue'; }
  const round = currentReviewRound(mission.review);
  if (!request.operatorInvocation) {
    if (!pendingRetainedRepair(mission, ports.worktree)) { return 'continue'; }
    ports.output.error(`Retained verification for ${start.slug} is waiting for a direct operator review of approved round ${round.number}. Run px review ${start.slug}.`);
    out.exit(1);
    return 'stop';
  }
  try {
    const recovery = await recoverApprovedEntry(request, start.slug, round, persisted, ports, out);
    if (recovery === 'recovered') {
      await synchronizeRevokedRound(round.number, ports);
      return recovery;
    }
  } catch (error) {
    ports.output.error(`Could not open the fresh review round for ${start.slug}: ${error instanceof Error ? error.message : String(error)}. Retry px review ${start.slug}.`);
  }
  out.exit(1);
  return 'stop';
}

async function recoverApprovedEntry(request: ReviewLoopRequest, slug: string,
  round: ReturnType<typeof currentReviewRound>, persisted: ReviewLoopState | null,
  ports: ReviewLoopPorts, out: Output): Promise<'continue' | 'recovered'> {
  let feedback: Awaited<ReturnType<typeof readApprovedRoundFeedback>> = null;
  try {
    feedback = await readApprovedRoundFeedback(round, persisted, ports.humanFeedback);
  } catch {
    // A direct operator review is itself sufficient authority to stand down the
    // approval. Provider availability must not block the requested fresh round.
  }
  if (feedback?.state === 'current' && feedback.disposition === 'REQUEST_CHANGES') {
    const revoked = await revokeForHumanCorrection(ports, round.number, feedback);
    assertRevoked(revoked);
    out.emit({ kind: 'approved-round-revoked', slug, round: round.number, operator: feedback.author });
    return 'recovered';
  }
  if (!request.operatorInvocation) { return 'continue'; }
  const operator = request.operatorActor?.trim() || 'operator';
  const revoked = await ports.approvalRevocation?.revoke({
    round: round.number, operator,
    reason: 'Operator requested a fresh review round with px review.',
  });
  assertRevoked(revoked);
  out.emit({ kind: 'approved-round-revoked', slug, round: round.number, operator });
  return 'recovered';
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

function readApprovedRoundFeedback(round: ReturnType<typeof currentReviewRound>, persisted: ReviewLoopState | null,
  feedback: ReviewLoopPorts['humanFeedback']) {
  const revision = round.decision?.revision;
  return persisted?.round === round.number && revision ? feedback.reconcile(persisted, revision) : null;
}

/** Durable facts that admit no automatic work: a recorded repair blocker, or a requested human intervention. */
export function durableHumanHandoff(mission: Mission): string | null {
  const blocker = mission.checkpoints?.find(checkpoint => checkpoint.repair?.blocker)?.repair?.blocker;
  if (blocker) { return blocker.authorityReason ?? 'a recorded repair blocker'; }
  return mission.review && reviewStatus(mission.review) === 'human-intervention'
    ? 'human intervention was requested on the current round' : null;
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
