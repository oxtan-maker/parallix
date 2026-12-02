import type { MissionLoadResult } from '../domain-ports.js';
import type { IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { HUMAN_REVIEW_PASS_EVENT, type VerificationActionPolicyFactory } from '../ports/verification-policy.js';
import { currentHumanReviewPass, recordHumanReviewPass } from '../verification-policy/human-review-pass.js';
import { selectPolicyAction } from '../verification-policy/review-start-decision.js';
import * as fmt from '../presentation/cli-format.js';
import type { IntegrationContext } from './context.js';
import { abortWith } from './support.js';
import { readIntegrationTestsForCandidate } from './tests-action.js';

type IntegrationHistory = IntegrationMissionServices['operationalHistory'];
interface VerifiedIntegrationCandidate {
  readonly tests?: string;
  readonly revision?: string;
}
interface IntegrationVerificationOptions {
  readonly record?: boolean;
  readonly dryRun: boolean;
  readonly continueReview?: (_slug: string) => Promise<void>;
}

/** Admit current evidence through the same owners as landing. Policy schedules outstanding verification. */
export async function checkIntegrationVerification(context: IntegrationContext, loaded: MissionLoadResult,
  ports: IntegrateWorkflowPorts, history: IntegrationHistory, factory: VerificationActionPolicyFactory | undefined,
  options: IntegrationVerificationOptions)
  : Promise<VerifiedIntegrationCandidate | null> {
  if ((!history?.loadAllByTypeForMission && !factory) || (loaded.kind === 'found' && loaded.mission.status === 'done')) { return {}; }
  const checkout = context.missionWorktree;
  const tree = ports.gates.captureFinalIntegrationTree(checkout);
  if (loaded.kind !== 'found' || !tree.ok || !tree.commit) {
    throw abortWith(ports.landing, `Cannot read the integration candidate for ${context.slug}.`);
  }
  return await admitCandidate(context, loaded.mission, tree.commit, ports, history, factory, options);
}

async function admitCandidate(context: IntegrationContext, mission: Mission, revision: string,
  ports: IntegrateWorkflowPorts, history: IntegrationHistory, factory: VerificationActionPolicyFactory | undefined,
  { record, dryRun, continueReview }: IntegrationVerificationOptions): Promise<VerifiedIntegrationCandidate | null> {
  const tests = readIntegrationTestsForCandidate(ports, context.slug, context.missionWorktree, revision);
  if (tests.kind === 'not-required' && (!factory || !mission.review?.rounds.length)) {
    // Legacy entry keeps the approval and lifecycle checks in the landing workflow.
    return { tests: tests.summary, revision };
  }
  const humanPass = await hasCurrentHumanPass(context, mission, revision, history, ports, record && !dryRun);
  const approval = ports.gates.approvalCoverage?.(context.missionWorktree, mission.review, revision);
  const missing = [approval?.kind !== 'covers' && 'agent review', tests.kind === 'missing' && 'passing tests', !humanPass && 'human approval']
    .filter(Boolean);
  if (missing.length === 0 && tests.kind !== 'missing') { return { tests: tests.summary, revision }; }
  const reason = `Integration of ${context.slug} needs current ${missing.join(', ')} for revision ${revision}.`;
  return await scheduleMissingVerification(context, mission, revision, reason, ports, factory, continueReview, dryRun);
}

async function recordOperatorPass(context: IntegrationContext, mission: Mission, revision: string,
  history: IntegrationHistory, ports: IntegrateWorkflowPorts): Promise<void> {
  if (!history?.recordHumanReviewPass || !mission.review?.rounds.length) {
    throw abortWith(ports.landing, `Human review evidence is unavailable for ${context.slug}.`);
  }
  await recordHumanReviewPass(mission, revision, 'Approved by the operator through px integrate.', history.recordHumanReviewPass.bind(history));
}

async function hasCurrentHumanPass(context: IntegrationContext, mission: Mission, revision: string,
  history: IntegrationHistory, ports: IntegrateWorkflowPorts, record?: boolean): Promise<boolean> {
  if (await readCurrentHumanPass(context, mission, revision, history, ports)) { return true; }
  if (!record) { return false; }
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
  continueReview: ((_slug: string) => Promise<void>) | undefined, dryRun: boolean): Promise<null> {
  const review = `Run px review ${context.slug} to continue.`;
  if (!factory) { throw abortWith(ports.landing, `${reason} ${review}`); }
  const policy = factory({ rootDir: context.missionWorktree, targetBranch: context.baseBranch, slug: context.slug });
  const selected = await selectPolicyAction({ missionId: mission.id, revision }, {
    ...policy, diagnostic: failure => fmt.log.warn(`POMDP for ${context.slug}: ${failure.message}`),
  });
  const { action } = selected;
  if (!action || action === 'merge') { throw abortWith(ports.landing, `${reason} ${review}`); }
  if (dryRun) { throw abortWith(ports.landing, `${reason} Next action is ${action}.`); }
  if (!continueReview) {
    throw abortWith(ports.landing, `${reason} POMDP selected ${action}. ${review}`);
  }
  fmt.log.info(`POMDP selected ${action} for ${context.slug}; continuing through review.`);
  await continueReview(context.slug);
  return null;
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
