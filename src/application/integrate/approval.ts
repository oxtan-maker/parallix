import { currentReviewIntervention, currentReviewRound, reviewStatus, type Review } from '../../domain/review.js';
import type { MissionLoadResult } from '../domain-ports.js';
import type { IntegrationApproval } from '../ports/integration-records.js';
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import type { IntegrationContext } from './context.js';
/**
 * Integration approval policy: which authority lets a Mission integrate, and
 * what recovery would establish for a run that has not recovered yet. Pure
 * apart from the injected lifecycle state-name mapping.
 */
import type { IntegrateStateMapPort, IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import { fixedVerificationNextAction } from '../verification-policy/fixed-next-action.js';
import { completeCurrentTestsPass } from './tests-action.js';
import { abortWith } from './support.js';
import { missionId } from '../../domain/mission.js';
import { actionLimitDetail, isActionLimitDetail } from '../review-loop/action-limit.js';
import { agentReviewCoversRevision } from '../approval-coverage.js';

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

function recordedHumanProviderApproval(approval: IntegrationApproval): boolean {
  return approval.defaultUserApproved === true || approval.operatorApproved === true
    || approval.reviewerApproved === true;
}

interface CapturedIntegrationShortcutEvidence {
  readonly ok: true;
  readonly head: string | null;
  readonly reviewedRevision: string | null;
  /** Round carrying the effective agent approval; it names the decision cycle this human approval answers. */
  readonly approvalRound: number | null;
  readonly agentReviewCurrent: boolean;
  readonly testsConfigured: boolean;
  readonly testsCurrent: boolean;
  readonly action: ReturnType<typeof fixedVerificationNextAction>;
}

interface FailedIntegrationShortcutEvidence {
  readonly ok: false;
  readonly error: string;
}

type IntegrationShortcutEvidence = CapturedIntegrationShortcutEvidence | FailedIntegrationShortcutEvidence;

type AgentReviewCurrency = { readonly ok: true; readonly checkout: string; readonly head: string | null; readonly agentReviewCurrent: boolean }
  | FailedIntegrationShortcutEvidence;

/** Whether the agent approval covers the finalized integration tree; one reader for both admission entries. */
function agentReviewCurrency(context: IntegrationContext,
  mission: Extract<MissionLoadResult, { kind: 'found' }>['mission'], ports: IntegrateWorkflowPorts): AgentReviewCurrency {
  const checkout = ports.gates.resolveIntegrationVerificationWorktree(context.slug, { baseWorktree: context.baseWorktree });
  const tree = ports.gates.captureFinalIntegrationTree(checkout);
  if (!tree.ok) {
    return { ok: false, error: tree.error ?? `Unable to capture the finalized integration tree at ${checkout}` };
  }
  const head = tree.commit ?? null;
  return { ok: true, checkout, head, agentReviewCurrent: agentReviewCoversRevision(mission.review, head,
    ports.gates.approvalCoverage?.(checkout, mission.review, head ?? undefined) ?? null) };
}

function integrationShortcutEvidence(context: IntegrationContext,
  mission: Extract<MissionLoadResult, { kind: 'found' }>['mission'], ports: IntegrateWorkflowPorts): IntegrationShortcutEvidence {
  const currency = agentReviewCurrency(context, mission, ports);
  if (!currency.ok) { return currency; }
  const { checkout, head, agentReviewCurrent } = currency;
  const round = mission.review?.rounds.length ? currentReviewRound(mission.review) : null;
  const reviewedRevision = round?.decision?.kind === 'approved' ? round.decision.revision ?? null : null;
  const approvalRound = round && round.decision?.kind === 'approved' ? round.number : null;
  const configuredTests = ports.gates.loadPhaseGates(checkout, 'preIntegration');
  // Landing-side admission reads the same receipt with the same input-identity policy as
  // requireCurrentIntegrationTests, so a run recorded by the review step's tests action and carried
  // across the Backlog transition still certifies it (TASK-2872.02).
  const testsCurrent = completeCurrentTestsPass(ports.gates.readGateRun?.(checkout) ?? null, head,
    configuredTests, 'equivalent');
  return { ok: true, head, reviewedRevision, approvalRound, agentReviewCurrent, testsConfigured: configuredTests.length > 0, testsCurrent,
    action: fixedVerificationNextAction({ mission, agentReviewCurrent, testsCurrent }) };
}

function eligibleIntegrationShortcut(evidence: CapturedIntegrationShortcutEvidence): evidence is CapturedIntegrationShortcutEvidence & {
  head: string;
  reviewedRevision: string;
  approvalRound: number;
} {
  return evidence.action.kind === 'human-review' && evidence.action.reason === 'integrate-shortcut-eligible'
    && evidence.head !== null && evidence.reviewedRevision !== null && evidence.approvalRound !== null;
}

function integrationShortcutRecovery(slug: string, reason: string): string {
  const resume = `Run px review ${slug} to resume verification`;
  return isActionLimitDetail(reason)
    ? `${resume}. Once the current revision has passing tests, run px review ${slug} --submit-review approve before retrying integration.`
    : `${resume}, then retry integration.`;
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
  const recovery = integrationShortcutRecovery(context.slug, reason);
  throw abortWith(ports.landing,
    `Human approval was not submitted for ${context.slug}: ${reason}. Human attention was recorded. ${recovery}`);
}

async function startIntegrationShortcutHumanAction(context: IntegrationContext,
  missionServices: IntegrationMissionServices, ports: IntegrateWorkflowPorts,
  revision: string, reviewedRevision: string, approvalRound: number, repositoryId: string): Promise<void> {
  const history = missionServices.reviewActions;
  const unavailable = (detail: string) => handOffIntegrationShortcut(context, missionServices, ports,
    `ACTION_HISTORY_UNAVAILABLE: ${detail}`, revision, reviewedRevision);
  if (!history) { return await unavailable('operational review action history unavailable'); }

  const limit = ports.productConfig.resolveReviewActionLimit(context.missionWorktree);
  let count: number;
  try {
    count = await history.countReviewActions(context.slug, repositoryId);
  } catch (error) {
    return await unavailable(error instanceof Error ? error.message : String(error));
  }
  if (count >= limit) {
    return await handOffIntegrationShortcut(context, missionServices, ports, actionLimitDetail(limit), revision, reviewedRevision);
  }

  let started: Awaited<ReturnType<NonNullable<IntegrationMissionServices['reviewActions']>['recordReviewAction']>>;
  try {
    started = await history.recordReviewAction({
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
      configuredLimit: limit,
    });
  } catch (error) {
    return await unavailable(error instanceof Error ? error.message : String(error));
  }
  if (started.actionSequence >= limit) {
    return await handOffIntegrationShortcut(context, missionServices, ports, actionLimitDetail(limit), revision, reviewedRevision);
  }
}

async function submitIntegrationShortcutApproval(context: IntegrationContext, missionServices: IntegrationMissionServices,
  ports: IntegrateWorkflowPorts, revision: string, reviewedRevision: string): Promise<Awaited<ReturnType<IntegrateWorkflowPorts['review']['submitApproval']>>> {
  try {
    return await ports.review.submitApproval(context.slug,
      'Approved by the operator through px integrate after current agent review and integration tests passed.',
      { executionContext: context.executionContext, missionServices, revision, reviewedRevision });
  } catch (error) {
    throw abortWith(ports.landing, `Human approval submission failed for ${context.slug}: ${error instanceof Error ? error.message : String(error)}. Integration was not authorized.`);
  }
}

function shortcutRefusal(slug: string, head: string | null, agentReviewCurrent: boolean,
  testsConfigured: boolean, testsCurrent: boolean, action: ReturnType<typeof fixedVerificationNextAction>): string {
  const revision = head ?? 'unknown';
  if (!agentReviewCurrent) {
    return `px integrate cannot count as the human approval for ${slug}: agent review does not approve the current revision ${revision}. Run px review ${slug} for the current change, then retry.`;
  }
  if (!testsCurrent) {
    if (!testsConfigured) {
      return `px integrate cannot count as the human approval for ${slug}: no preIntegration gates are configured, so no passing integration-test action can be recorded. Configure at least one preIntegration gate, run px review ${slug} so the tests action records a passing run, then retry.`;
    }
    // Dry-run only reports readiness from recorded facts; it records no evidence, so it can never be the recovery.
    return `px integrate cannot count as the human approval for ${slug}: current revision ${revision} has no complete current passing integration-test action. Run px review ${slug} so the tests action records a current run, then retry; px integrate --dry-run only reports readiness and records no evidence.`;
  }
  return `px integrate cannot count as the human approval for ${slug}: fixed verification requires ${action.kind} (${action.reason}). Resolve that action, then retry.`;
}

/**
 * The read-only half of the operator shortcut: null when it does not apply (not a review-lane Mission, or a
 * standing human provider approval already exists), the eligible evidence, or an abort naming the missing fact.
 * The real run and the dry-run preview share it, so a preview refuses for exactly the reason the run would.
 */
function requireEligibleShortcutEvidence(context: IntegrationContext,
  mission: Extract<MissionLoadResult, { kind: 'found' }>['mission'], ports: IntegrateWorkflowPorts) {
  if (mission.status !== 'review' || recordedHumanProviderApproval(context.approval)) { return null; }
  const intervention = currentReviewIntervention(mission.review);
  if (intervention) {
    const recovery = integrationShortcutRecovery(context.slug, intervention.reason);
    throw abortWith(ports.landing,
      `px integrate cannot count as the human approval for ${context.slug}: ${intervention.reason}. ${recovery}`);
  }
  const evidence = integrationShortcutEvidence(context, mission, ports);
  if (!evidence.ok) { throw abortWith(ports.landing, evidence.error); }
  if (!eligibleIntegrationShortcut(evidence)) {
    throw abortWith(ports.landing, shortcutRefusal(context.slug, evidence.head,
      evidence.agentReviewCurrent, evidence.testsConfigured, evidence.testsCurrent, evidence.action));
  }
  return evidence;
}

/**
 * Admit exactly the operator-approved shortcut. Ordinary integration and a
 * standing human provider approval keep using lifecycle recovery. Otherwise
 * the current agent decision and the gate owner's complete current run must
 * make the sole next-action owner return the shortcut reason before the
 * existing review-submission owner may write anything.
 */
export async function approveEligibleIntegrationShortcut(context: IntegrationContext,
  missionLoad: Extract<MissionLoadResult, { kind: 'found' }>, missionServices: IntegrationMissionServices,
  ports: IntegrateWorkflowPorts): Promise<void> {
  const mission = missionLoad.mission;
  const evidence = requireEligibleShortcutEvidence(context, mission, ports);
  if (!evidence) { return; }
  await startIntegrationShortcutHumanAction(context, missionServices, ports,
    evidence.head, evidence.reviewedRevision, evidence.approvalRound, mission.repositoryId);
  const submitted = await submitIntegrationShortcutApproval(context, missionServices, ports,
    evidence.head, evidence.reviewedRevision);
  if (!submitted.ok) {
    throw abortWith(ports.landing, `Human approval submission failed for ${context.slug}: ${submitted.diagnostic ?? 'review provider refused the approval'}. Integration was not authorized.`);
  }
  const reloaded = await missionServices.store.load(missionLoad.mission.id);
  if (reloaded.kind !== 'found' || reloaded.mission.status !== 'integration') {
    throw abortWith(ports.landing, `Human approval for ${context.slug} did not commit the integration lifecycle transition. Retry px integrate ${context.slug}; the approval owner will replay without duplicating the verdict.`);
  }
  context.promoteBacklogOnCloseout ||= mission.status === 'review';
  context.missionStatus = 'integration';
  context.missionReview = reloaded.mission.review;
  context.missionVersion = reloaded.version;
}

/**
 * A standing human provider approval moves a review or active Mission to the
 * integration lane through lifecycle recovery, but it is only one of the three
 * passes. The agent review must still approve the current change, so a missing
 * or stale agent pass is refused before recovery writes any lane change. The
 * integration tests are not read here: the recorded-tests owner admits the run
 * later in this flow, and integration never starts a gate.
 */
export async function requireCurrentAgentReviewForHumanApproval(context: IntegrationContext,
  missionLoad: Extract<MissionLoadResult, { kind: 'found' }>, _missionServices: IntegrationMissionServices,
  ports: IntegrateWorkflowPorts): Promise<void> {
  const mission = missionLoad.mission;
  if ((mission.status !== 'review' && mission.status !== 'active') || !recordedHumanProviderApproval(context.approval)) { return; }
  const currency = agentReviewCurrency(context, mission, ports);
  if (!currency.ok) { throw abortWith(ports.landing, currency.error); }
  if (!currency.agentReviewCurrent) {
    throw abortWith(ports.landing, `Integration of ${context.slug} needs the agent review to approve the current revision ${currency.head ?? 'unknown'}; the human approval alone does not admit it. Run px review ${context.slug} for the current change, then retry.`);
  }
}

/**
 * Both admission entries in order: a standing human approval needs the current agent review, otherwise the operator shortcut may record one.
 * The integrate dry run keeps its prediction honest by running the read-only human-approval leg here, and the shortcut's eligibility through
 * `previewIntegrationShortcut` once preflight has reported its blockers. It stops before the shortcut records the human approval, so it writes nothing.
 */
export async function admitIntegrationApproval(context: IntegrationContext,
  missionLoad: Extract<MissionLoadResult, { kind: 'found' }>, missionServices: IntegrationMissionServices,
  ports: IntegrateWorkflowPorts, { dryRun = false }: { dryRun?: boolean } = {}): Promise<void> {
  await requireCurrentAgentReviewForHumanApproval(context, missionLoad, missionServices, ports);
  if (dryRun) { return; }
  await approveEligibleIntegrationShortcut(context, missionLoad, missionServices, ports);
}

/** Dry-run preview of the operator shortcut: refuses for the missing fact the real run would, and records nothing. A real run is unaffected. */
export function previewIntegrationShortcut({ dryRun, context, missionLoad, ports }: { dryRun: boolean; context: IntegrationContext;
  missionLoad: MissionLoadResult; ports: IntegrateWorkflowPorts }): void {
  if (dryRun && missionLoad.kind === 'found') { requireEligibleShortcutEvidence(context, missionLoad.mission, ports); }
}
