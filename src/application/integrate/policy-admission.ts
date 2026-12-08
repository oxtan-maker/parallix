import type { MissionLoadResult } from '../domain-ports.js';
import type { IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { currentReviewIntervention, currentReviewRound } from '../../domain/review.js';
import { HUMAN_REVIEW_PASS_EVENT, type VerificationActionPolicyFactory } from '../ports/verification-policy.js';
import { agentReviewCoversRevision } from '../approval-coverage.js';
import { isActionLimitDetail } from '../review-loop/action-limit.js';
import { fixedVerificationFacts } from '../verification-policy/fixed-next-action.js';
import { currentHumanReviewPass, recordHumanReviewPass } from '../verification-policy/human-review-pass.js';
import { previewPolicyAction, selectPolicyAction } from '../verification-policy/review-start-decision.js';
import * as fmt from '../presentation/cli-format.js';
import type { IntegrationContext } from './context.js';
import { recordedHumanProviderApproval } from './approval.js';
import { repairContractFailure } from '../repair-checkpoint-service.js';
import { abortWith } from './support.js';
import { readIntegrationTestsForCandidate, type TestsActionOutcome } from './tests-action.js';

type IntegrationHistory = IntegrationMissionServices['operationalHistory'];
type ObservedApproval = ReturnType<NonNullable<IntegrateWorkflowPorts['gates']['approvalCoverage']>>;
export interface VerifiedIntegrationCandidate {
  readonly tests?: string;
  readonly revision?: string;
  readonly approval?: { readonly revision: string; readonly reviewedRevision: string; readonly round: number };
}
interface IntegrationVerificationOptions {
  readonly record?: boolean;
  readonly operatorInvocation?: boolean;
  readonly dryRun: boolean;
  readonly continueReview?: (_slug: string) => Promise<void>;
  /**
   * Records a current passing run for the candidate through the tests-action owner,
   * under the claim the enclosing `px integrate` already holds (task-2894).
   */
  readonly runTests?: () => Promise<TestsActionOutcome>;
}

/** Admit current evidence through the same owners as landing. Policy schedules outstanding verification. */
export async function checkIntegrationVerification(context: IntegrationContext, loaded: MissionLoadResult,
  ports: IntegrateWorkflowPorts, history: IntegrationHistory, factory: VerificationActionPolicyFactory | undefined,
  options: IntegrationVerificationOptions)
  : Promise<VerifiedIntegrationCandidate | null> {
  if (loaded.kind === 'unavailable') {
    throw abortWith(ports.landing, `Cannot read the integration candidate for ${context.slug}. Mission store unavailable: ${loaded.reason}`);
  }
  if (loaded.kind === 'missing') {
    throw abortWith(ports.landing, `Cannot read the integration candidate for ${context.slug}. Mission ${context.slug} not found in SQLite.`);
  }
  const { mission } = loaded;
  if (mission.status === 'done') { return {}; }
  const contractFailure = repairContractFailure(mission.checkpoints ?? [], mission.declaredGates, mission.successCriteria);
  if (contractFailure) { throw abortWith(ports.landing, contractFailure); }
  if (!history?.loadAllByTypeForMission && !factory && mission.status !== 'review' && mission.status !== 'active') { return {}; }
  const tree = ports.gates.captureFinalIntegrationTree(context.missionWorktree);
  if (!tree.ok || !tree.commit) {
    const detail = tree.error ?? 'the checkout has no readable HEAD commit';
    throw abortWith(ports.landing, `Cannot read the integration candidate for ${context.slug}: ${detail}`);
  }
  // The re-admission never runs tests again: a run that does not cover the candidate falls to ordinary scheduling.
  return await admitCandidate(context, mission, tree.commit, ports, history, factory, options);
}

async function admitCandidate(context: IntegrationContext, mission: Mission, revision: string,
  ports: IntegrateWorkflowPorts, history: IntegrationHistory, factory: VerificationActionPolicyFactory | undefined,
  { record, dryRun, operatorInvocation = record, continueReview, runTests }: IntegrationVerificationOptions): Promise<VerifiedIntegrationCandidate | null> {
  const tests = readIntegrationTestsForCandidate(ports, context.slug, context.missionWorktree, revision);
  const approval = readCandidateApproval(context, mission, revision, ports);
  if (tests.kind === 'not-required' && admitsWithoutTests(context, mission, revision, ports, approval, factory)) {
    return { tests: tests.summary, revision };
  }
  const stopReason = currentReviewIntervention(mission.review)?.reason;
  if (approval.needsShortcut) {
    requireShortcutVerification(context, mission, ports, stopReason);
  }
  const canRecordPass = record && approval.agentCurrent && tests.kind !== 'missing';
  const humanApprovalReady = await integrationHumanApprovalReady(context, mission, revision, history, ports,
    approval.needsShortcut, { record: canRecordPass, dryRun, operatorInvocation });
  const missing = missingEvidence(tests, approval, humanApprovalReady);
  if (missing.length === 0 && tests.kind !== 'missing') {
    if (!approval.needsShortcut) { return { tests: tests.summary, revision }; }
    return { tests: tests.summary, revision,
      approval: verifiedShortcutApproval(context, mission, revision, ports, approval.observed, operatorInvocation, stopReason) };
  }
  const reason = `Integration of ${context.slug} needs current ${missing.join(', ')} for revision ${revision}.`;
  if (stopReason !== undefined) {
    throw abortWith(ports.landing, `${reason} Review stopped: ${stopReason}. Run px review ${context.slug} to resume verification.`);
  }
  return await scheduleMissingVerification(context, mission, revision, reason, ports, factory, {
    dryRun, continueReview, testsMissing: tests.kind === 'missing',
    operatorTests: operatorTestsRunner(context, mission, reason, ports, history, factory, approval, tests,
      { record, dryRun, operatorInvocation, continueReview, runTests }) });
}

/** The evidence rows still missing for admission; an empty list leaves only the shortcut approval outstanding. */
function missingEvidence(tests: ReturnType<typeof readIntegrationTestsForCandidate>,
  approval: ReturnType<typeof readCandidateApproval>, humanApprovalReady: boolean): (string | false)[] {
  return [!approval.agentCurrent && 'agent review', tests.kind === 'missing' && 'passing tests', !humanApprovalReady && 'human approval']
    .filter(Boolean);
}

/**
 * The operator's integrate is the human answer; only current tests stand between an
 * approved candidate and landing. The closure the policy may select runs the missing
 * tests first. The re-admission it performs receives the options without runTests, so
 * the operator path can never trigger a second time from one invocation.
 */
function operatorTestsRunner(context: IntegrationContext, mission: Mission, reason: string,
  ports: IntegrateWorkflowPorts, history: IntegrationHistory, factory: VerificationActionPolicyFactory | undefined,
  approval: ReturnType<typeof readCandidateApproval>, tests: ReturnType<typeof readIntegrationTestsForCandidate>,
  { record, dryRun, operatorInvocation, continueReview, runTests }: IntegrationVerificationOptions)
  : (() => Promise<VerifiedIntegrationCandidate | null>) | undefined {
  if (operatorInvocation !== true || runTests === undefined || !approval.agentCurrent || tests.kind !== 'missing') {
    return undefined;
  }
  return async () => await runOperatorTests(context, mission, reason, ports, history, factory, runTests,
    { record, dryRun, operatorInvocation, continueReview });
}

function readCandidateApproval(context: IntegrationContext, mission: Mission, revision: string, ports: IntegrateWorkflowPorts) {
  const providerApproval = recordedHumanProviderApproval(context.approval);
  const observed = ports.gates.approvalCoverage?.(context.missionWorktree, mission.review, revision) ?? null;
  return { providerApproval, observed, needsShortcut: mission.status === 'review' && !providerApproval,
    agentCurrent: agentReviewCoversRevision(mission.review, revision, observed) };
}

function admitsWithoutTests(context: IntegrationContext, mission: Mission, revision: string, ports: IntegrateWorkflowPorts,
  approval: ReturnType<typeof readCandidateApproval>, factory: VerificationActionPolicyFactory | undefined): boolean {
  if (approval.needsShortcut) {
    throw abortWith(ports.landing, `px integrate cannot count as the human approval for ${context.slug}: no preIntegration gates are configured. Run px review ${context.slug} after configuring integration tests.`);
  }
  if (factory && mission.review?.rounds.length) { return false; }
  if (approval.providerApproval && !approval.agentCurrent && ['review', 'active'].includes(mission.status)) {
    throw abortWith(ports.landing, `Integration of ${context.slug} needs the agent review to approve the current revision ${revision}; the human approval alone does not admit it. Run px review ${context.slug} for the current change, then retry.`);
  }
  return true;
}

function requireShortcutVerification(context: IntegrationContext, mission: Mission, ports: IntegrateWorkflowPorts,
  stopReason: string | undefined): void {
  if (stopReason !== undefined && !isActionLimitDetail(stopReason)) {
    throw abortWith(ports.landing, `Review stopped for ${context.slug}: ${stopReason}. Run px review ${context.slug} to resume verification.`);
  }
  const facts = fixedVerificationFacts({ mission });
  if (facts.humanOnlyReason || facts.checkpointRepairPending) {
    throw abortWith(ports.landing, `Integration of ${context.slug} has an outstanding repair: ${facts.humanOnlyReason ?? 'checkpoint repair pending'}. Run px review ${context.slug} to continue.`);
  }
}

function verifiedShortcutApproval(context: IntegrationContext, mission: Mission, revision: string, ports: IntegrateWorkflowPorts,
  observed: ObservedApproval, operatorInvocation: boolean | undefined, stopReason: string | undefined): NonNullable<VerifiedIntegrationCandidate['approval']> {
  if (stopReason !== undefined && !operatorInvocation) {
    throw abortWith(ports.landing, `Review stopped for ${context.slug}: ${stopReason}. Run px integrate ${context.slug} as the operator to land the approved change.`);
  }
  const round = currentReviewRound(mission.review!);
  const reviewedRevision = observed?.kind === 'covers' ? observed.approvedRevision
    : round.decision?.kind === 'approved' ? round.decision.revision : null;
  if (!reviewedRevision) {
    throw abortWith(ports.landing, `Integration of ${context.slug} needs a readable approved revision. Run px review ${context.slug} for the current change.`);
  }
  return { revision, reviewedRevision, round: round.number };
}

async function recordOperatorPass(context: IntegrationContext, mission: Mission, revision: string,
  history: IntegrationHistory, ports: IntegrateWorkflowPorts): Promise<void> {
  if (!history?.recordHumanReviewPass || !mission.review?.rounds.length) {
    throw abortWith(ports.landing, `Human review evidence is unavailable for ${context.slug}.`);
  }
  await recordHumanReviewPass(mission, revision, 'Approved by the operator through px integrate.', history.recordHumanReviewPass.bind(history));
}

async function integrationHumanApprovalReady(context: IntegrationContext, mission: Mission, revision: string,
  history: IntegrationHistory, ports: IntegrateWorkflowPorts, needsShortcut: boolean,
  { record, dryRun, operatorInvocation }: IntegrationVerificationOptions): Promise<boolean> {
  // The shortcut publishes first. Eligibility to publish is sufficient for admission,
  // while the publication callback alone records the durable pass.
  if (needsShortcut && operatorInvocation) { return true; }
  if (await readCurrentHumanPass(context, mission, revision, history, ports)) { return true; }
  if (needsShortcut || !record || dryRun || !mission.review?.rounds.length) { return false; }
  await recordOperatorPass(context, mission, revision, history, ports);
  return await readCurrentHumanPass(context, mission, revision, history, ports);
}

async function readCurrentHumanPass(context: IntegrationContext, mission: Mission, revision: string,
  history: IntegrationHistory, ports: IntegrateWorkflowPorts): Promise<boolean> {
  try {
    const rows = await history?.loadAllByTypeForMission?.(HUMAN_REVIEW_PASS_EVENT, mission.id) ?? [];
    return currentHumanReviewPass(mission.review, revision, rows,
      (from, to, target, source) => ports.git.sameReviewedChange?.(context.missionWorktree, from, to, target, source) === true,
      { missionId: mission.id, repositoryId: mission.repositoryId }) !== undefined;
  } catch { throw abortWith(ports.landing, `Human review evidence is unreadable for ${context.slug}.`); }
}

async function scheduleMissingVerification(context: IntegrationContext, mission: Mission, revision: string, reason: string,
  ports: IntegrateWorkflowPorts, factory: VerificationActionPolicyFactory | undefined,
  { dryRun, continueReview, testsMissing, operatorTests }: { readonly dryRun: boolean; readonly testsMissing: boolean;
    readonly continueReview?: (_slug: string) => Promise<void>; readonly operatorTests?: () => Promise<VerifiedIntegrationCandidate | null> },
): Promise<VerifiedIntegrationCandidate | null> {
  const review = `Run px review ${context.slug} to continue.`;
  if (!factory) { throw abortWith(ports.landing, `${reason} ${review}`); }
  const policy = factory({ rootDir: context.missionWorktree, targetBranch: context.baseBranch, slug: context.slug });
  const select = dryRun ? previewPolicyAction : selectPolicyAction;
  const selected = await select({ missionId: mission.id, revision, integrationTestsMissing: testsMissing }, {
    ...policy, diagnostic: failure => fmt.log.warn(`POMDP for ${context.slug}: ${failure.message}`),
  });
  const { action } = selected;
  if (!action || action === 'merge') { throw abortWith(ports.landing, `${reason} ${review}`); }
  if (operatorTests && action === 'tests') {
    if (dryRun) {
      throw abortWith(ports.landing, `${reason} px integrate will run the integration tests, record the operator approval and land when they pass.`);
    }
    return await operatorTests();
  }
  if (dryRun) { throw abortWith(ports.landing, `${reason} Next action is ${action}.`); }
  if (!continueReview) {
    throw abortWith(ports.landing, `${reason} POMDP selected ${action}. ${review}`);
  }
  fmt.log.info(`POMDP selected ${action} for ${context.slug}; continuing through review.`);
  await continueReview(context.slug);
  return null;
}

/**
 * The operator fast path: record a current passing run through the tests-action
 * owner, then admit the candidate again. The operator approval is recorded by that
 * admission, so it never precedes the evidence; a refused or failed run aborts first.
 */
async function runOperatorTests(context: IntegrationContext, mission: Mission, reason: string, ports: IntegrateWorkflowPorts,
  history: IntegrationHistory, factory: VerificationActionPolicyFactory | undefined,
  runTests: NonNullable<IntegrationVerificationOptions['runTests']>, options: IntegrationVerificationOptions)
  : Promise<VerifiedIntegrationCandidate | null> {
  const outcome = await runTests();
  if (outcome.kind !== 'completed' || outcome.verdict !== 'passed') {
    const detail = outcome.kind === 'completed' ? `The integration tests ${outcome.verdict}.`
      : outcome.kind === 'human-handoff' ? outcome.detail : 'The lifecycle no longer admits a tests action.';
    throw abortWith(ports.landing, `${reason} ${detail}`);
  }
  fmt.log.info(`Integration tests passed for ${context.slug}; recording the operator approval.`);
  const tree = ports.gates.captureFinalIntegrationTree(context.missionWorktree);
  if (!tree.ok || !tree.commit) {
    throw abortWith(ports.landing, `Cannot read the integration candidate for ${context.slug}: ${tree.error ?? 'the checkout has no readable HEAD commit'}`);
  }
  // The re-admission never runs tests again: a run that does not cover the candidate falls to ordinary scheduling.
  return await admitCandidate(context, mission, tree.commit, ports, history, factory, options);
}

/** The approval owner can commit Backlog bookkeeping. Recheck currency before pinning that head for landing. */
export async function recheckIntegrationAfterApproval(context: IntegrationContext, verified: VerifiedIntegrationCandidate,
  ports: IntegrateWorkflowPorts, services: IntegrationMissionServices): Promise<VerifiedIntegrationCandidate> {
  if (!verified.revision) { return verified; }
  const head = ports.git.git(['-C', context.baseWorktree, 'rev-parse', context.branch]);
  const revision = head.stdout.trim();
  const moved = () => abortWith(ports.landing,
    `The verified revision for ${context.slug} moved before landing. Retry px integrate ${context.slug}.`);
  if (head.status !== 0) { throw moved(); }
  if (revision === verified.revision) { return verified; }
  if (!ports.git.sameReviewedChange?.(context.missionWorktree, verified.revision, revision, context.baseBranch, context.branch)) { throw moved(); }
  const admitted = await checkIntegrationVerification(context, await services.store.load(missionId(context.slug)),
    ports, services.operationalHistory, undefined, { dryRun: false });
  if (admitted?.revision !== revision) { throw moved(); }
  return admitted;
}
