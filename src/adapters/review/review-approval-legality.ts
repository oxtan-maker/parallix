/**
 * The legality half of an authoritative `approve` verdict: what may be approved,
 * and the diagnostic that names the repair when it may not. It performs no write,
 * so a provider-backed approve can fail before its external POST instead of
 * leaving an approval the lane cannot complete. This is the only owner of that
 * question; the review round executor asks it instead of keeping a copy.
 */
import { verdictBlockForReview } from '../../application/review-verdict-readiness.js';
import type { MissionStore } from '../../application/domain-ports.js';
import { missionId } from '../../domain/mission.js';
import { requireReviewIdentity } from '../../domain/mission-workflow.js';
import { reviewStatus } from '../../domain/review.js';
import { diagnosticFrom } from './review-state-store.js';

/**
 * The TASK-2582 mismatch: an approval whose Mission is not in the review lane
 * cannot complete the `review → integration` boundary. The diagnostic names
 * the recorded lane state and the two supported repairs: open the round so
 * the Mission returns to review, or recover an already-approved round through
 * `px integrate` (TASK-2397).
 */
export function approvalLaneDiagnostic(slug: string, status: string): string {
  return `The Mission is ${status}, not review; the review → integration boundary cannot complete from ${status}. Open the round with \`px review ${slug}\` so the Mission returns to review, or recover an already-approved round with \`px integrate ${slug}\`.`;
}

/**
 * Non-mutating legality guard for an `approve` verdict, backing
 * {@link recordApproval} and the provider-backed pre-check in
 * `submitReviewRound`.
 *
 * Returns `null` when the approve can legally proceed (the round is
 * `awaiting-review`) or is already settled (`approved`); otherwise a diagnostic
 * naming the illegal transition. It deliberately performs no write: the caller
 * uses it to fail a provider-backed approve *before* the external POST, so a
 * failed POST never leaves an authoritative approval behind that `px integrate`
 * would merge with no approval on the pull request. The authoritative
 * {@link recordApproval} still performs the same check at the point of recording.
 */
export async function approvalLegalDiagnostic(
  slug: string,
  ports: { missionStore?: MissionStore | null },
): Promise<string | null> {
  const store = ports.missionStore ?? null;
  if (!store) { return null; } // no authority: recordApproval rejects at write time
  try {
    const loaded = await store.load(missionId(slug));
    if (loaded.kind !== 'found') { return null; }
    const mission = loaded.mission;
    if (!('review' in mission) || !mission.review) { return null; }
    requireReviewIdentity(mission, mission.review);
    const status = reviewStatus(mission.review);
    if (status !== 'awaiting-review' && status !== 'approved') {
      return verdictBlockForReview(slug, mission.review)!.diagnostic;
    }
    return null;
  } catch (error) {
    return diagnosticFrom(error, 'Cannot verify independent approval');
  }
}
