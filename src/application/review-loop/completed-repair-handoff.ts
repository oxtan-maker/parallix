import { missionId, type Mission } from '../../domain/mission.js';
import type { ReviewLoopPorts } from '../ports/review-round.js';
import { repairHandoffCandidateError, resolvedCandidateError, resolvedReviewSuccessor, testsRepairSuccessor } from '../review-repair-lifecycle.js';
import type { LoopContext } from './round.js';

async function readMission(slug: string, ports: ReviewLoopPorts): Promise<Mission | null> {
  const loaded = await ports.missionStore?.load(missionId(slug));
  return loaded?.kind === 'found' ? loaded.mission : null;
}

/** Capture the submitted subject before a pre-review repair can move the checkout. */
export async function preReviewRepairHandoff(context: LoopContext, head: string | null) {
  const { slug, ports, state } = context;
  const mission = await readMission(slug, ports);
  if (mission?.status !== 'review' || mission.reviewPreparationPending) { return null; }
  const resolved = resolvedReviewSuccessor(mission.review);
  const handoff = resolved ?? testsRepairSuccessor(mission);
  if (handoff?.number !== state.round) { return null; }
  const compare = ports.preReview.sameReviewedChange;
  const drift = resolved ? resolvedCandidateError(slug, resolved.subject, head, compare)
    : repairHandoffCandidateError(slug, handoff, head, compare);
  if (drift) { return null; }
  return { round: handoff.number, subjectRevision: handoff.subject.revision };
}

/** The submitted round bounds policy evaluation to the repaired patch after a restart. */
export async function stopOnSubmittedHandoffDrift(context: LoopContext, revision?: string, round = context.state.round): Promise<boolean> {
  if (context.dryRun) { return false; }
  const { slug, ports } = context;
  const check = submittedHandoffCheck(context, await readMission(slug, ports), round);
  if (!check) { return false; }
  const head = ports.preReview.head(), planned = revision ?? head;
  const error = check.candidateError(planned)
    ?? (head === planned ? null : check.candidateError(head))
    ?? check.pendingError;
  if (!error) { return false; }
  ports.output.error(error);
  context.exit(1);
  return true;
}

function submittedHandoffCheck(context: LoopContext, mission: Mission | null, round: number):
  { candidateError(_head: string | null): string | null; pendingError?: string } | null {
  const { slug, ports, state } = context;
  // An operator entry never stalls on a moved checkout: review preparation
  // records the human decision at submission and continues on the current
  // candidate (TASK-2888).
  if (context.operatorInvocation) { return null; }
  const compare = ports.preReview.sameReviewedChange;
  if (mission?.status === 'review' && !mission.reviewPreparationPending && state.phase === 'reviewing') {
    const resolved = resolvedReviewSuccessor(mission.review);
    if (resolved?.number === round) {
      return { candidateError: head => resolvedCandidateError(slug, resolved.subject, head, compare) };
    }
  }
  const testsRepair = testsRepairSuccessor(mission);
  if (testsRepair?.number !== state.round) { return null; }
  return {
    candidateError: head => repairHandoffCandidateError(slug, testsRepair, head, compare),
    pendingError: mission?.reviewPreparationPending
      ? `Review preparation has not submitted the repaired candidate ${testsRepair.subject.revision}. Retry px review ${slug}.` : undefined,
  };
}
