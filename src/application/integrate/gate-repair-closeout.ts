import { reviewBeforeIntegration } from './review-before-integration.js';
import { missionId } from '../../domain/mission.js';
import { integrationRepairMustReactivate, integrationRepairRoute, repairedRevisionReviewEligible, repairCanResumeIntegration } from '../../domain/integration-gate-policy.js';
import { integrationRepairNeedsReview } from '../integration-repair-review.js';
import { currentReviewRound, decidedRevisionOf, reviewStatus, revokeApprovedDecision, type Review, type ReviewRound } from '../../domain/review.js';
import { recordApprovalSuperseded } from '../../domain/approval-coverage.js';
import { abortWith, projectBacklogTransition } from './support.js';
import * as fmt from '../presentation/cli-format.js';
import type { IntegrationGateDefinition } from '../ports/integration-records.js';
import type { IntegrateWorkflowPorts, IntegrationGateRoute } from '../ports/integrate-workflow.js';
import type { GateStepRequest, IntegrateSeams } from './gates.js';

interface GateRepairCompletion {
  request: GateStepRequest;
  ports: Pick<IntegrateWorkflowPorts, 'landing' | 'gates'>;
  configured: IntegrationGateDefinition[];
  checkout: string;
  route: IntegrationGateRoute;
  testedRevision?: string;
  reactivateMission: (slug: string) => Promise<unknown>;
}

function approvalMatchesRepair(loaded: GateStepRequest['missionLoad'], current: ReviewRound): boolean {
  if (loaded.kind !== 'found' || !loaded.mission.review) { return true; }
  const original = currentReviewRound(loaded.mission.review);
  return original.number === current.number && decidedRevisionOf(original) === decidedRevisionOf(current);
}

function recordSupersedingRepair(review: Review, repairedRevision: string, occurredAt: string,
  { checkout, testedRevision, ports }: GateRepairCompletion): Review {
  const reconciled = testedRevision !== undefined
    && ports.gates.approvalCoverage?.(checkout, review, testedRevision)?.kind === 'covers';
  return recordApprovalSuperseded(review, {
    supersededAt: occurredAt, supersedingRevision: repairedRevision, recordedBy: 'parallix integration repair',
  }, reconciled);
}

async function prepareRepairReview(completion: GateRepairCompletion): Promise<boolean> {
  const { request, ports, route } = completion;
  const { slug, missionServices } = request;
  const { landing } = ports;
  const current = await missionServices.store.load(missionId(slug));
  if (route.invalidation?.ok && route.repairedRevision && route.cause && current.kind === 'found'
    && current.mission.review && reviewStatus(current.mission.review) === 'approved') {
    const round = currentReviewRound(current.mission.review);
    if (!approvalMatchesRepair(request.missionLoad, round)) {
      throw abortWith(landing, `The approved round changed while repairing ${slug}. Run px review ${slug} to reconcile the current decision.`);
    }
    const occurredAt = new Date().toISOString();
    const superseded = recordSupersedingRepair(current.mission.review, route.repairedRevision, occurredAt, completion);
    const revoked = revokeApprovedDecision(superseded, round.number, {
      revokedAt: occurredAt, revokedBy: 'workflow', reason: 'Integration repair changed the approved mission patch.', cause: route.cause,
    });
    const recorded = await missionServices.lifecycle.transition({
      operationId: `integration-repair-review:${slug}:${current.version}`,
      missionId: current.mission.id, expectedVersion: current.version, capabilities: new Set(['mission:transition']),
      command: { type: 'revoke-approval', review: revoked }, actor: 'parallix', occurredAt,
      idempotencyKey: `integration-repair-review:${slug}:${current.version}`,
    });
    if (recorded.status !== 'completed') {
      throw abortWith(landing, recorded.error?.message ?? `The approval for ${slug}'s superseded revision could not be recorded as withdrawn.`);
    }
    const reloaded = await missionServices.store.load(missionId(slug));
    return reloaded.kind === 'found' && integrationRepairNeedsReview(reloaded.mission);
  }
  return current.kind === 'found' && integrationRepairNeedsReview(current.mission);
}

async function completeRepairReview(completion: GateRepairCompletion, reReviewFn: NonNullable<IntegrateSeams['reReviewFn']>): Promise<never> {
  const { request: { slug }, ports: { landing }, configured, checkout, route } = completion;
  const reviewNeeded = await prepareRepairReview(completion);
  if (repairedRevisionReviewEligible(Boolean(route.invalidation?.ok), reviewNeeded)) {
    return reviewBeforeIntegration(slug, checkout, landing, reReviewFn,
      `${configured.length} integration gate(s) passed after ${route.rebounds} integration-gate rebound(s). Read the fresh PR and run px integrate ${slug} to record human approval and request integration.`, route.repairedRevision);
  }
  throw abortWith(landing, `The approval for ${slug}'s superseded revision could not be retracted. Aborting before merge.`);
}

async function stopNonContinuingRepair({ request, ports, route }: GateRepairCompletion): Promise<void> {
  const { slug } = request;
  if (route.route === 'human-only') {
    throw abortWith(ports.landing, `Integration gate repair for ${slug} requires human action: ${route.diagnostic ?? 'the failure is classified as human-only'}. The failed gate evidence was retained and no repair agent was launched.`);
  }
}

export async function completeGateRepairRoute(completion: GateRepairCompletion): Promise<string> {
  const { request, ports, route, reactivateMission } = completion;
  const { slug, missionServices, seams } = request;
  // A route that cannot continue landing must leave the authoritative lane
  // in active repair state. The live rebound reaches this through
  // `transitionToImplementer`; retain the same fail-closed outcome for
  // exhausted transient retries and injected routing boundaries that did
  // not launch a repair.
  await stopNonContinuingRepair(completion);
  const repairRoute = integrationRepairRoute(route.route, Boolean(seams.reReviewFn));
  if (repairRoute !== 'resume' && missionServices?.store) {
    const failedMission = await missionServices.store.load(missionId(slug));
    if (failedMission.kind === 'found' && integrationRepairMustReactivate(route.route, failedMission.mission.status)) {
      await reactivateMission(slug);
    }
  }
  if (repairRoute === 're-review' && seams.reReviewFn) { return completeRepairReview(completion, seams.reReviewFn); }
  // The running review can only re-enter on a durable successor round.
  if (request.reviewOwnsContinuation && route.route === 'revision-changed' && await prepareRepairReview(completion)) {
    fmt.log.info(`Resuming review of repaired revision ${route.repairedRevision} for ${slug}.`);
    return 'Integration repair verified; fresh review required';
  }
  if (repairRoute === 'stop') {
    throw abortWith(ports.landing, `Aborting before merge. Run px review ${slug} for a fresh review before integration.`);
  }
  return resumeIntegrationAfterUnchangedRepair(completion);
}

async function resumeIntegrationAfterUnchangedRepair({ request, ports, configured, route }: GateRepairCompletion): Promise<string> {
  const { slug, missionServices, seams } = request;
  const { landing } = ports;
  // A route may report `fixed` only if the repair left the approved diff
  // unchanged and its approval was never retracted. Restore the mission to
  // the integration lane through the authoritative lifecycle guard so a
  // legacy or injected route cannot claim a green gate while the mission is
  // still in its active repair lane.
  let repaired = await missionServices.store.load(missionId(slug));
  if (repaired.kind !== 'found') { throw abortWith(landing, `Mission ${slug} is unavailable after integration repair.`); }
  if (repaired.mission.status !== 'integration' && repaired.mission.review
    && reviewStatus(repaired.mission.review) === 'approved') {
    const occurredAt = new Date().toISOString();
    const promoted = await missionServices.lifecycle.transition({
      operationId: `integration-repair-current-approval:${slug}:${repaired.version}`,
      missionId: repaired.mission.id,
      expectedVersion: repaired.version,
      capabilities: new Set(['mission:transition']),
      command: { type: 'approve', review: repaired.mission.review },
      actor: 'parallix',
      occurredAt,
      idempotencyKey: `integration-repair-current-approval:${slug}:${repaired.version}`,
    });
    if (promoted.status !== 'completed') {
      throw abortWith(landing, promoted.error?.message ?? `Mission ${slug} could not resume integration from its current approval.`);
    }
    repaired = await missionServices.store.load(missionId(slug));
    if (repaired.kind !== 'found') { throw abortWith(landing, `Mission ${slug} is unavailable after approval recovery.`); }
  }
  if (!repairCanResumeIntegration(repaired.mission.status)) {
    throw abortWith(landing, `Mission ${slug} cannot resume integration from ${repaired.mission.status}.`);
  }
  await projectBacklogTransition(request.context.mirrorOwnership, seams.transitionTaskFn, slug, 'ready-for-integration');
  return `${configured.length} integration gate(s) passed after ${route.rebounds} integration-gate rebound(s)`;
}
