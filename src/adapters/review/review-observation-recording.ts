import { readReviewForDecision } from './review-round-read.js';
import { applyReviewerCommand, changeRevision, currentReviewRound, currentRevisionApprovals } from '../../domain/review.js';
import { approvalRequirementMet, currentClassifierApproval, generalReviewers, isRoundReviewer, reviewerRequirementRevision, settledReviewerRejection } from '../../domain/reviewer-policy.js';
import { applyClassifierReview, successCriteriaFindings } from '../../domain/classifier-review.js';
import type { ProviderApproval, ReviewStatePort, ReviewLoopState } from '../../application/ports/review-round.js';
import type { ReviewRoundPorts, ReviewRoundResult } from './review-round.js';
import type { Review, ReviewerResult, ReviewerResultAttribution } from '../../domain/review.js';
import { isStaleWrite, type MissionVersion } from '../../application/domain-ports.js';
import { reviewerResultAttribution } from './reviewer-result-attribution.js';
import { recordApproval, recordRequestedChanges, recordImplementerResolution } from './review-round.js';
import { settleRequestedChanges } from './review-request-changes-transition.js';
import { missionId, type Mission } from '../../domain/mission.js';
import type { ProviderReviewObservation } from '../../application/ports/review-round.js';

/** Bind observed provider facts to the existing decision/resolution owners. */
export function createReviewObservationRecorder(slug: string, head: () => string | null, providerEnabled: boolean,
  ports: ReviewRoundPorts): Pick<ReviewStatePort, 'recordApproval' | 'recordRequestedChanges' | 'recordResolution' | 'settleReviewerRejection'> {
  const observedRound = (state: ReviewLoopState) => ({ number: state.round, startedAt: state.startedAt });
  const currentPublication = async (state: ReviewLoopState, observation: ProviderReviewObservation) => {
    if (!observation.provenance) { return true; }
    const loaded = await ports.missionStore!.load(missionId(slug));
    if (loaded.kind !== 'found' || !loaded.mission.review) { throw new Error('Provider observation requires a recorded review'); }
    const round = currentReviewRound(loaded.mission.review);
    const revision = reviewerRequirementRevision(round);
    return round.number === state.round && round.startedAt === state.startedAt
      && observation.provenance.slug === slug
      && observation.provenance.round === round.number
      && isRoundReviewer(round, observation.provenance.actor)
      && observation.actor === observation.provenance.actor
      && observation.provenance.revision === revision
      && observation.revision === revision;
  };
  const requireLifecycle = () => {
    if (!ports.missionStore || !ports.lifecycleService) { throw new Error('Review observation requires the Mission store and lifecycle service'); }
  };
  return {
    async recordApproval(state, observation) {
      requireLifecycle();
      let result = reviewerResultAttribution(state.reviewer ?? 'reviewer', null);
      const recovering = !observation;
      if (!observation) {
        const recover = () => recoverApprovalEvidence(slug, state, providerEnabled, ports);
        const recovered = await recover().catch(error => {
          if (!isStaleWrite(error)) { throw error; }
          return recover();
        });
        // The classifier decision owner settled the retained evidence durably; there is no
        // general reviewer verdict left to record and none may be invented (PX-0078.01 F12).
        if (recovered.kind === 'settled') { return 'recorded'; }
        if (recovered.kind === 'replan') { return 'replan'; }
        ({ observation, result } = recovered);
      }
      if (observation && !await currentPublication(state, observation)) { return 'ignored'; }
      const judgment = observation ?? { comment: null, decidedAt: new Date().toISOString(), revision: head() };
      // A polled approval is the running reviewer's own verdict: it is attributed, so a policy that still owes
      // another approval holds it instead of deciding the round.
      const outcome = await requireRecorded(() => recordApproval(slug, {
        ...judgment, observedRound: observedRound(state),
        result,
        // The loop's reviewer verdict feeds the policy scheduler; the scheduler asks the
        // lifecycle owner for the lane move once the same revision's checks join.
        promotion: 'verdict',
        source: providerEnabled ? { kind: 'provider', provider: 'forgejo' } : { kind: 'local' },
      }, ports));
      return recovering && outcome.outcome === 'held' ? 'replan' : 'recorded';
    },
    async recordRequestedChanges(state, observation) {
      requireLifecycle();
      if (!await currentPublication(state, observation)) { return 'ignored'; }
      await requireRecorded(() => recordRequestedChanges(slug, {
        ...observation,
        observedRound: observedRound(state),
      }, ports));
      return 'recorded';
    },
    async settleReviewerRejection(state, revision) {
      requireLifecycle();
      const store = ports.missionStore!;
      const loaded = await readReviewForDecision(slug, store, undefined, 'decide', observedRound(state));
      if (loaded.kind !== 'ready' || head() !== revision) { return null; }
      const candidate = changeRevision(revision);
      const rejection = settledReviewerRejection(loaded.mission.review, candidate);
      if (!rejection) { return null; }
      const review = applyReviewerCommand(loaded.mission.review, {
        type: 'request-changes', revision: candidate, comment: null, decidedAt: rejection.decidedAt, findings: rejection.findings,
      });
      const mission = { ...loaded.mission, review };
      if (mission.status === 'active') {
        await store.save(mission, loaded.version);
      } else {
        // The lifecycle transition commits the verdict and moves the lane together.
        const result = await settleRequestedChanges(slug, mission, loaded.version, ports);
        if (result.outcome === 'failed') { throw new Error(result.diagnostic); }
      }
      return rejection.findings;
    },
    async recordResolution(state, observation) {
      const resultingRevision = head();
      if (!resultingRevision) { throw new Error('Cannot record a provider resolution without the resulting revision'); }
      await requireRecorded(() => recordImplementerResolution(slug, {
        ...observation, resultingRevision, observedRound: observedRound(state),
      }, ports));
    },
  };
}

type ApprovalRecovery =
  | { kind: 'settled' }
  | { kind: 'replan' }
  | { kind: 'approval'; observation?: ProviderApproval; result: ReviewerResultAttribution };

async function recoverApprovalEvidence(slug: string, state: ReviewLoopState, providerEnabled: boolean,
  ports: ReviewRoundPorts): Promise<ApprovalRecovery> {
  const loaded = await readReviewForDecision(slug, ports.missionStore!, undefined, 'approve', { number: state.round, startedAt: state.startedAt });
  if (loaded.kind === 'failed') { throw new Error(loaded.result.outcome === 'failed' ? loaded.result.diagnostic : 'Cannot read the approval'); }
  if (await settleRetainedContribution(loaded.mission, loaded.version, ports)) { return { kind: 'settled' }; }
  const { observation, recorded, governed, needsReplan } = recoveredApproval(loaded.mission.review);
  if (needsReplan) { return { kind: 'replan' }; }
  const result = recorded && observation?.revision === recorded.revision && observation.decidedAt === recorded.publishedAt
    ? recorded : reviewerResultAttribution(state.reviewer ?? 'reviewer', null);
  if ((providerEnabled || governed) && !observation) { throw new Error('Provider approval requires the observed revision and submission time'); }
  return { kind: 'approval', observation, result };
}

/**
 * Availability degradation can leave a retained exact-revision Jev contribution as the only
 * evidence a round needs, with no general approval to replay. The classifier decision owner
 * settles that contribution against the governed policy; the loop never mints a general
 * reviewer verdict for a family that did not review (PX-0078.01 F12).
 */
async function settleRetainedContribution(mission: Mission & { review: Review }, version: MissionVersion,
  ports: ReviewRoundPorts): Promise<boolean> {
  const review = mission.review;
  const round = currentReviewRound(review);
  const policy = round.reviewerPolicy;
  if (round.decision || policy?.requiredApprovals !== 1 || round.phase !== 'reviewing') { return false; }
  const revision = reviewerRequirementRevision(round);
  const contribution = currentClassifierApproval(policy);
  if (!contribution || !approvalRequirementMet(review, revision)) { return false; }
  const criteria = contribution.source.successCriteria ? successCriteriaFindings(mission.successCriteria ?? []) : [];
  const settled = applyClassifierReview(review, contribution.source, 'clear', contribution.decidedAt, criteria, revision);
  await ports.missionStore!.save({ ...mission, review: settled }, version);
  return true;
}

function recoveredApproval(review: Review): { observation?: ProviderApproval; recorded?: ReviewerResult; governed: boolean; needsReplan: boolean } {
  const round = currentReviewRound(review);
  const decision = round.decision;
  const revision = reviewerRequirementRevision(round);
  const policy = round.reviewerPolicy;
  const eligible = policy ? generalReviewers(policy) : [round.reviewer];
  const approvals = currentRevisionApprovals(review, revision).filter(approval => eligible.includes(approval.agentFamily));
  const recorded = approvals.find(approval => approval.agentFamily === round.reviewer)
    ?? (policy && currentClassifierApproval(policy) ? approvals[0] : undefined);
  let observation: ProviderApproval | undefined;
  if (decision?.kind === 'approved') {
    observation = { disposition: 'APPROVED', revision: decision.revision ?? null, decidedAt: decision.decidedAt, comment: decision.comment };
  } else if (recorded && policy && approvalRequirementMet(review, revision)) {
    // A lowered requirement can make a held publication decisive.
    // Reuse its exact revision, time and identity; no new verdict ran.
    observation = { disposition: 'APPROVED', revision: recorded.revision, decidedAt: recorded.publishedAt, comment: null };
  }
  const needsReplan = !observation && Boolean(policy?.classifierApproval?.invalidated);
  return { observation, recorded, governed: Boolean(policy), needsReplan };
}

async function requireRecorded(write: () => Promise<ReviewRoundResult>): Promise<ReviewRoundResult> {
  let result = await write();
  if (result.outcome === 'failed' && result.kind === 'stale-write') { result = await write(); }
  if (result.outcome === 'failed') { throw new Error(result.diagnostic); }
  if (result.outcome === 'unchanged' && result.noRevisionChange) { throw new Error(result.reason); }
  return result;
}
