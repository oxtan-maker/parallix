/**
 * The adapter binding for standing an effective approval down (TASK-2878).
 *
 * The review entry route decides *whether* an approval may stand down from the evidence it read.
 * The review decision authority checks the same checkpoint before it commits an automatic stand-down.
 */
import type { ChangeIdentityPort } from '../../application/approval-coverage.js';
import type { MissionStore } from '../../application/domain-ports.js';
import type { MissionLifecycleService } from '../../application/mission-lifecycle-service.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { ReviewLoopPorts } from '../../application/ports/review-round.js';
import { RevokeReviewDecisionUseCase } from '../../application/revoke-review-decision-use-case.js';
import { dismissProviderApproval } from './review-adapter.js';

export interface ApprovalRevocationBinding {
  readonly slug: string;
  readonly branch: string;
  readonly worktree: string;
  readonly missionStore: MissionStore | null;
  readonly lifecycleService: MissionLifecycleService | null;
  readonly configuration: ParallixConfiguration;
  readonly providerEnabled: boolean;
  /** The same change identity the review loop measures coverage with. */
  readonly changeIdentity: ChangeIdentityPort;
}

export function approvalRevocationPort(binding: ApprovalRevocationBinding): ReviewLoopPorts['approvalRevocation'] {
  const { slug, branch, worktree, missionStore, lifecycleService, configuration, providerEnabled, changeIdentity } = binding;
  if (!missionStore || !lifecycleService) { return null; }
  return {
    async revoke({ round, operator, reason, staleApproval, repairCompletion }) {
      // Automatic stale-approval withdrawal is recovered from the committed decision by state.read.
      const useCase = new RevokeReviewDecisionUseCase(missionStore, lifecycleService, providerEnabled && !staleApproval ? {
        async dismissApproval(mission, approvedRound, why) {
          const decision = mission.review?.rounds.find(entry => entry.number === approvedRound)?.decision;
          if (decision?.kind !== 'approved') { throw new Error('matching approval is not recorded'); }
          await dismissProviderApproval(branch, decision.decidedAt, why,
            { rootDir: worktree, configuration, expectedRevision: decision.revision ?? undefined });
        },
      } : null, changeIdentity);
      const outcome = await useCase.execute({
        slug, round, reason, operator, staleApproval, repairCompletion, occurredAt: new Date().toISOString(), recordedBy: 'px review',
      });
      return outcome.status === 'completed' ? { ok: true } : { ok: false, diagnostic: outcome.error?.message ?? 'revocation was not recorded' };
    },
  };
}
