import { missionId } from '../../domain/mission.js';
import { currentReviewRound, decidedRevisionOf, reviewStatus, revokeApprovedDecision, type ReviewRound } from '../../domain/review.js';
import { recordApprovalSuperseded } from '../../domain/approval-coverage.js';
import { abortWith } from './support.js';
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import type { IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import type { LiveMissionExecutionContext } from '../ports/mission-execution-context.js';
import type { ApprovedTestsRepair } from '../ports/verification-policy.js';

async function effectiveApproval(slug: string, { store }: IntegrationMissionServices) {
  const current = await store.load(missionId(slug));
  if (current.kind !== 'found' || !current.mission.review || reviewStatus(current.mission.review) !== 'approved') { return null; }
  return { current, review: current.mission.review, round: currentReviewRound(current.mission.review) };
}

/** Withdraw the exact approval and open a round on the committed repair. */
async function recordChangedRepairReview(slug: string, missionServices: IntegrationMissionServices,
  ports: Pick<IntegrateWorkflowPorts, 'gates' | 'landing'>, original: ReviewRound, checkout: string,
  testedRevision: string, repairedRevision: string): Promise<boolean> {
  const approval = await effectiveApproval(slug, missionServices);
  if (!approval) { return false; }
  const { current, review, round } = approval;
  if (original.number !== round.number || decidedRevisionOf(original) !== decidedRevisionOf(round)) {
    throw abortWith(ports.landing, `The approved round changed while repairing ${slug}. Run px review ${slug} to reconcile the current decision.`);
  }
  const occurredAt = new Date().toISOString();
  const reconciled = ports.gates.approvalCoverage?.(checkout, review, testedRevision)?.kind === 'covers';
  const superseded = recordApprovalSuperseded(review, {
    supersededAt: occurredAt, supersedingRevision: repairedRevision, recordedBy: 'parallix integration repair',
  }, reconciled);
  const revoked = revokeApprovedDecision(superseded, round.number, {
    revokedAt: occurredAt, revokedBy: 'workflow', reason: 'Integration repair changed the approved mission patch.', cause: { kind: 'stale-approval' },
  });
  const recorded = await missionServices.lifecycle.transition({
    operationId: `integration-repair-review:${slug}:${current.version}`,
    missionId: current.mission.id, expectedVersion: current.version, capabilities: new Set(['mission:transition']),
    command: { type: 'revoke-approval', review: revoked }, actor: 'parallix', occurredAt,
    idempotencyKey: `integration-repair-review:${slug}:${current.version}`,
  });
  if (recorded.status !== 'completed') {
    throw abortWith(ports.landing, recorded.error?.message ?? `The approval for ${slug}'s superseded revision could not be recorded as withdrawn.`);
  }
  return true;
}

export async function closeApprovedTestsRepair(ports: Pick<IntegrateWorkflowPorts, 'gates' | 'landing'>,
  missionServices: IntegrationMissionServices, executionContext: LiveMissionExecutionContext, providerEnabled: boolean,
  repair: ApprovedTestsRepair, revision: string): Promise<void> {
  const { missionId: slug, missionBranch: branch } = executionContext;
  const round = (await effectiveApproval(slug, missionServices))?.round;
  if (round?.number !== repair.round || round.decision?.kind !== 'approved' || !round.decision.revision) {
    throw new Error(`The approved round changed while repairing ${slug}.`);
  }
  const approvedRevision = round.decision.revision;
  const invalidation = await ports.gates.invalidateApproval?.({ slug, branch,
    approval: { ok: true, providerDisabled: !providerEnabled }, approvedRevision,
    summary: `Integration gate ${repair.failedGate.key} failed. Repair changed ${slug} from ${approvedRevision} to ${revision}, which requires a fresh review.`,
    executionContext, missionStore: missionServices.store });
  if (!invalidation?.ok) { throw new Error(invalidation?.errors.join('; ') || 'Approval withdrawal failed.'); }
  const checkout = ports.gates.resolveIntegrationVerificationWorktree(slug, { baseWorktree: executionContext.baseWorktree });
  // The repair changed the approved candidate. Its integration verdict remains a later policy action.
  if (!await recordChangedRepairReview(slug, missionServices, ports, round, checkout, repair.testedRevision, revision)) {
    throw new Error(`Could not open review for the repaired revision of ${slug}.`);
  }
}
