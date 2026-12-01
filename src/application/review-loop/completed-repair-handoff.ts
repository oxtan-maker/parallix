import { missionId, type Mission } from '../../domain/mission.js';
import type { ReviewLoopPorts } from '../ports/review-round.js';
import { repairHandoffCandidateError, testsRepairSuccessor } from '../review-repair-lifecycle.js';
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
  const handoff = testsRepairSuccessor(mission);
  if (handoff?.number !== state.round || repairHandoffCandidateError(slug, handoff, head, ports.preReview.sameReviewedChange)) {
    return null;
  }
  return { round: handoff.number, subjectRevision: handoff.subject.revision };
}

/** The submitted round bounds policy evaluation to the repaired patch after a restart. */
export async function stopOnSubmittedHandoffDrift(context: LoopContext, revision: string): Promise<boolean> {
  if (context.operatorInvocation || context.dryRun) { return false; }
  const { slug, ports, state } = context;
  const mission = await readMission(slug, ports);
  const handoff = testsRepairSuccessor(mission);
  if (handoff?.number !== state.round) { return false; }
  const head = ports.preReview.head();
  const compare = ports.preReview.sameReviewedChange;
  const error = repairHandoffCandidateError(slug, handoff, revision, compare)
    ?? (head === revision ? null : repairHandoffCandidateError(slug, handoff, head, compare))
    ?? (mission?.reviewPreparationPending
      ? `Review preparation has not submitted the repaired candidate ${handoff.subject.revision}. Retry px review ${slug}.` : null);
  if (!error) { return false; }
  ports.output.error(error);
  context.exit(1);
  return true;
}
