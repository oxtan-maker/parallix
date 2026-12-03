import { currentReviewRound, reviewStatus, type Review } from '../../domain/review.js';
import type { Mission } from '../../domain/mission.js';
import type { IntegrationApproval } from '../ports/integration-records.js';
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import type { IntegrationContext } from './context.js';
/**
 * Integration approval policy: which authority lets a Mission integrate, and
 * what recovery would establish for a run that has not recovered yet. Pure
 * apart from the injected lifecycle state-name mapping.
 */
import type { IntegrateStateMapPort, IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import { abortWith } from './support.js';
import { missionId } from '../../domain/mission.js';
import type { VerifiedIntegrationCandidate } from './policy-admission.js';
import { recordHumanReviewPass } from '../verification-policy/human-review-pass.js';

export interface RecoveryDecision {
  established: boolean;
  via: 'lifecycle' | 'mission-review' | 'human-override' | null;
  decidedAt?: string;
  reason: string;
}

export interface TaskStatusCheck {
  ok: boolean;
  level: 'pass' | 'warn' | 'fail';
  message: string;
}

/**
 * Resolve the authoritative provider-approval timestamp recovery may turn into a
 * ReviewerDecision. TASK-2420: an APPROVED by the assigned/configured reviewer
 * (reviewerApproved/reviewerApprovedAt) qualifies on the same footing as the repo
 * default user's approval (defaultUserApproved/defaultUserApprovedAt). The
 * default-user approval wins only when both are present; the qualifier is the
 * approval's own provider timestamp, never the recovery wall clock (SC5).
 */
export function resolveAuthoritativeApprovalAt(approval: IntegrationApproval | null | undefined): string | undefined {
  if (!approval || approval.ok !== true) {return undefined;}
  if (approval.defaultUserApproved) {return approval.defaultUserApprovedAt;}
  if (approval.operatorApproved) {return approval.operatorApprovedAt;}
  if (approval.reviewerApproved) {return approval.reviewerApprovedAt;}
  return undefined;
}

function rejectedRecovery(reason: string): RecoveryDecision {
  return { established: false, via: null, reason };
}

function activeRecovery(review: Review | null | undefined, overrideAt: string | undefined): RecoveryDecision {
  if (!review && overrideAt === undefined) {
    return rejectedRecovery('active with no authoritative Review and no default-user override; run px review <slug> before integration');
  }
  if (!review) { return { established: true, via: 'human-override', decidedAt: overrideAt, reason: '' }; }
  const roundStatus = reviewStatus(review);
  if (overrideAt !== undefined && (roundStatus === 'awaiting-review' || roundStatus === 'ready-for-next-round')) {
    return { established: true, via: 'human-override', decidedAt: overrideAt, reason: '' };
  }
  return rejectedRecovery(`existing Review is ${roundStatus}; resolve the round before overriding`);
}

function reviewRecovery(review: Review | null | undefined, overrideAt: string | undefined): RecoveryDecision {
  if (review && overrideAt !== undefined && reviewStatus(review) === 'awaiting-review') {
    return { established: true, via: 'human-override', decidedAt: overrideAt, reason: '' };
  }
  return rejectedRecovery('review without an authoritative approval; record a ReviewerDecision through px review');
}

/**
 * Review round 1 (F3): pure prediction of the authority the real
 * `px integrate` run would establish through recovery. The real run persists
 * it; a dry run skips recovery, so it reports the same decision without
 * persisting. Both consume this one function, so `--dry-run` can never fail
 * for the case the real run accepts.
 */
function activeApprovalNeedsProvider(context: IntegrationContext, lastRound: NonNullable<IntegrationContext['missionReview']>['rounds'][number] | null | undefined, overrideAt: string | undefined) {
  const status = context.missionStatus;
  return ( status === 'active'
    && lastRound?.decision?.kind === 'approved'
    && overrideAt === undefined
    && context.approval?.providerDisabled !== true);
}

export function recoveryEstablishesApproval(context: IntegrationContext): RecoveryDecision {
  const status = context.missionStatus;
  if (status === 'integration' || status === 'done') {
    return { established: true, via: 'lifecycle', reason: '' };
  }
  const review = context.missionReview;
  const rounds = review?.rounds;
  const lastRound = rounds && rounds.length > 0 ? rounds[rounds.length - 1] : null;
  const overrideAt = resolveAuthoritativeApprovalAt(context.approval);

  // An active Mission's persisted decision still needs current provider
  // corroboration (unless the provider is disabled), matching recovery's
  // active→review guard. Without this, dry-run reports READY while the real
  // run refuses the same stale approval.
  const activeStoredApprovalWithoutProvider = activeApprovalNeedsProvider(context, lastRound, overrideAt);
  if (lastRound?.decision?.kind === 'approved' && !activeStoredApprovalWithoutProvider) {
    return { established: true, via: 'mission-review', decidedAt: lastRound.decision.decidedAt, reason: '' };
  }

  if (status === 'active') { return activeRecovery(review, overrideAt); }
  if (status === 'review') { return reviewRecovery(review, overrideAt); }
  return rejectedRecovery(`status ${status} is not recoverable to integration`);
}

/** Whether the Mission (or a pre-store task) status lets integration proceed. */
function storedApprovalWithoutProvider(context: IntegrationContext) {
  const missionStatus = context.missionStatus ?? context.taskStatus;
  const latestRound = context.missionReview?.rounds?.at(-1);
  return missionStatus === 'active' && latestRound?.decision?.kind === 'approved' && resolveAuthoritativeApprovalAt(context.approval) === undefined;
}

function providerApprovedStatus(context: IntegrationContext, missionStatus: string | undefined): TaskStatusCheck | null {
  const reviewApproved = context.approval?.ok && context.approval.reviewState === 'APPROVED';
  const localApproved = context.approval?.source === 'local-review-state';
  if (missionStatus === 'review' && (reviewApproved || localApproved)) {
    const reason = localApproved
      ? 'local review-state: approved'
      : `latest formal review state is ${context.approval.reviewState}`;
    return { ok: true, level: 'warn', message: `Mission status: review accepted for integration because ${reason}` };
  }

  return null;
}

function approvedReviewRequiresShortcut(context: IntegrationContext): boolean {
  const missionStatus = context.missionStatus ?? context.taskStatus;
  const latestDecision = context.missionReview ? currentReviewRound(context.missionReview).decision : null;
  return missionStatus === 'review' && latestDecision?.kind === 'approved'
    && !recordedHumanProviderApproval(context.approval);
}

export function evaluateTaskStatusForIntegration(context: IntegrationContext, stateMap: IntegrateStateMapPort): TaskStatusCheck {
  const missionStatus = context.missionStatus ?? context.taskStatus;
  // The state map treats this argument as its map; the shape is preserved from
  // the pre-extraction command so lifecycle names resolve exactly as before.
  const stateMapOptions = { rootDir: context.baseWorktree };
  if (stateMap.toVirtual(missionStatus, stateMapOptions) === 'approved') {
    return { ok: true, level: 'pass', message: `Backlog status: approved` };
  }

  // The Mission lifecycle is the approval authority (TASK-2379). Backlog
  // status is only a closeout representation and never an integration gate.
  if (missionStatus === 'integration' || missionStatus === 'done') {
    return {
      ok: true,
      level: 'pass',
      message: `Backlog status follows the Mission lifecycle (${context.missionStatus}); promotion happens at closeout`,
    };
  }

  if (approvedReviewRequiresShortcut(context)) {
    return {
      ok: true,
      level: 'warn',
      message: `Mission status: ${stateMap.toVirtual(missionStatus, stateMapOptions)} has an approved Review; px integrate checks the current agent approval and passing integration tests before landing`,
    };
  }

  // Review round 1 (F3): a dry run has not run recovery yet, so
  // missionStatus still reflects the stale store state. Predict the same
  // authority the real run would establish and report it; the real run
  // persists it instead.
  const recovery = recoveryEstablishesApproval(context);
  if (recovery.established && recovery.via !== 'lifecycle') {
    const how = recovery.via === 'human-override'
      ? `the provider approval (${recovery.decidedAt}) would be recorded as an authoritative ReviewerDecision`
      : `the Mission Review already records an authoritative approval (${recovery.decidedAt})`;
    return {
      ok: true,
      level: 'warn',
      message: `Mission status: ${stateMap.toVirtual(missionStatus, stateMapOptions)} accepted for integration because ${how} and recovery would move the Mission to integration`,
    };
  }

  if (storedApprovalWithoutProvider(context)) {
    return {
      ok: false,
      level: 'fail',
      message: 'Mission status: active has a stored approval without the required qualifying provider approval; refresh provider review state before integration.',
    };
  }

  const providerStatus = providerApprovedStatus(context, missionStatus);
  if (providerStatus !== null) { return providerStatus; }

  return {
    ok: false,
    level: 'fail',
    message: `Mission status: expected approved, or review with an approved Forgejo PR; found ${stateMap.toVirtual(missionStatus, stateMapOptions)}`,
  };
}

export function recordedHumanProviderApproval(approval: IntegrationApproval): boolean {
  return approval.defaultUserApproved === true || approval.operatorApproved === true
    || approval.reviewerApproved === true;
}

async function handOffIntegrationShortcut(context: IntegrationContext, missionServices: IntegrationMissionServices,
  ports: IntegrateWorkflowPorts, reason: string, revision: string, reviewedRevision: string): Promise<never> {
  let handoff: Awaited<ReturnType<IntegrateWorkflowPorts['review']['requestHumanIntervention']>>;
  try {
    handoff = await ports.review.requestHumanIntervention(context.slug, reason, {
      executionContext: context.executionContext,
      missionServices,
      revision,
      reviewedRevision,
    });
  } catch (error) {
    throw abortWith(ports.landing,
      `Human approval was not submitted for ${context.slug}: ${reason}.`,
      `Human attention could not be persisted: ${error instanceof Error ? error.message : String(error)}.`);
  }
  if (!handoff.ok) {
    throw abortWith(ports.landing,
      `Human approval was not submitted for ${context.slug}: ${reason}.`,
      `Human attention could not be persisted: ${handoff.diagnostic ?? 'review-state writer refused the handoff'}.`);
  }
  throw abortWith(ports.landing,
    `Human approval was not submitted for ${context.slug}: ${reason}. Human attention was recorded. Run px review ${context.slug} to resume verification.`);
}

async function startIntegrationShortcutHumanAction(context: IntegrationContext,
  missionServices: IntegrationMissionServices, ports: IntegrateWorkflowPorts,
  revision: string, reviewedRevision: string, approvalRound: number, repositoryId: string): Promise<void> {
  const history = missionServices.reviewActions;
  const unavailable = (detail: string) => handOffIntegrationShortcut(context, missionServices, ports,
    `ACTION_HISTORY_UNAVAILABLE: ${detail}`, revision, reviewedRevision);
  if (!history) { return await unavailable('operational review action history unavailable'); }

  try {
    await history.recordReviewAction({
      repositoryId,
      missionId: missionId(context.slug),
      changeIdentity: revision,
      action: 'human',
      // The correlation names the human approval this attempt stands for, not the attempt: the
      // durable start owner replays on (action, correlation, changeIdentity), so a retry after a
      // provider refusal or a lost lifecycle transition reuses the one action instead of consuming
      // a second one (TASK-2872.02 SC3). An attempt counter would make each retry distinct. The
      // review round is the decision cycle's identity: revoking an approval opens a later round, so
      // a fresh agent approval on an unchanged revision earns its own human action (TASK-2872.02 F4).
      correlation: `integrate-shortcut:${approvalRound}:${reviewedRevision}:${revision}`,
      configuredLimit: ports.productConfig.resolveReviewActionLimit(context.missionWorktree),
      operatorApproval: true,
    });
  } catch (error) {
    return await unavailable(error instanceof Error ? error.message : String(error));
  }
}

async function submitIntegrationShortcutApproval(context: IntegrationContext, mission: Mission, missionServices: IntegrationMissionServices,
  ports: IntegrateWorkflowPorts, revision: string, reviewedRevision: string): Promise<Awaited<ReturnType<IntegrateWorkflowPorts['review']['submitApproval']>>> {
  try {
    return await ports.review.submitApproval(context.slug,
      'Approved by the operator through px integrate after current agent review and integration tests passed.',
      {
        executionContext: context.executionContext, missionServices, revision, reviewedRevision,
        recordHumanPass: async (publishedRevision, comment) => {
          const history = missionServices.operationalHistory;
          if (publishedRevision !== revision || !history?.recordHumanReviewPass) {
            throw new Error(`Cannot record the published operator approval for ${context.slug} at revision ${publishedRevision}.`);
          }
          await recordHumanReviewPass(mission, revision, comment, history.recordHumanReviewPass.bind(history));
        },
      });
  } catch (error) {
    throw abortWith(ports.landing, `Human approval submission failed for ${context.slug}: ${error instanceof Error ? error.message : String(error)}. Integration was not authorized.`);
  }
}

/** Publish the operator approval admitted by verification before its lifecycle transition. */
export async function publishIntegrationApproval(context: IntegrationContext, mission: Mission,
  missionServices: IntegrationMissionServices, ports: IntegrateWorkflowPorts,
  approval: NonNullable<VerifiedIntegrationCandidate['approval']>): Promise<string> {
  const { revision, reviewedRevision, round } = approval;
  await startIntegrationShortcutHumanAction(context, missionServices, ports, revision, reviewedRevision, round, mission.repositoryId);
  const submitted = await submitIntegrationShortcutApproval(context, mission, missionServices, ports, revision, reviewedRevision);
  if (!submitted.ok) {
    throw abortWith(ports.landing, `Human approval submission failed for ${context.slug}: ${submitted.diagnostic ?? 'review provider refused the approval'}. Inspect the provider error, then run px review ${context.slug} to confirm the current change before retrying integration.`);
  }
  return new Date().toISOString();
}
