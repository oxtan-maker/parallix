import { SqliteWorkflowOperationStore } from '../adapters/sqlite/workflow-operation-store.js';
import type { SqliteDatabaseAdapter } from '../adapters/sqlite/database-adapter.js';
import type { RepositoryId } from '../domain/repository.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { configureMissionWriteAuthorization, hasMissionWriteAuthorization, SUBMITTED_BLOCKER_HANDOFF, SUBMITTED_RESOLUTION_HANDOFF,
  type MissionWriteAuthorization } from '../application/ports/mission-write-authorization.js';
import type { MissionStore } from '../application/domain-ports.js';
import { requireWorkflowOwner } from '../domain/workflow-operation.js';
import type { WorkflowOperationStore } from '../application/ports/workflow-operation.js';
import { currentMissionCheckout } from '../adapters/filesystem/mission-paths.js';
import { agentFamily } from '../domain/agents.js';
import { missionId, type Mission } from '../domain/mission.js';
import { currentImplementerDisposition, currentReviewIntervention, currentReviewRound, isPausedImplementerDisposition, type Review } from '../domain/review.js';
import { currentRevisionReviewerResults } from '../domain/reviewer-result.js';
import { isRoundReviewer, reviewerRequirementRevision } from '../domain/reviewer-policy.js';
import { inspectSelectedResolution } from '../adapters/review/selected-review-response.js';

function reviewHandoff(configuration: ParallixConfiguration, mission: Mission, actor: string, worktree: string): string | undefined {
  const { PARALLIX_AGENT_STEP: step, PARALLIX_REVIEW_RESPONSE_ID: id, PARALLIX_REVIEW_RESPONSE_ROUND: responseRound,
    PARALLIX_REVIEW_SOURCE_ROUND: sourceRound } = configuration.forwardedEnvironment;
  if (!mission.review || currentReviewIntervention(mission.review)) { return; }
  const round = currentReviewRound(mission.review);
  if (step === 'review' && String(round.number) === sourceRound) {
    if (currentRevisionReviewerResults(mission.review, reviewerRequirementRevision(round)).some(result => result.agentFamily === actor)) {
      return 'Your verdict was accepted. Return to the parent workflow for reconciliation.';
    }
    if (round.phase === 'reviewing' && !round.decision && isRoundReviewer(round, actor)) {
      return 'Submit your assigned verdict with px review --submit-review, then return to the parent workflow.';
    }
    return;
  }
  if (step !== 'act-on-review' || String(round.number) !== responseRound || round.implementer !== actor) { return; }
  const submitted = id ? inspectSelectedResolution(mission.id, worktree, id) : null;
  return implementerHandoff(mission.review, mission.id, actor, submitted);
}

function implementerHandoff(review: Review, slug: string, actor: string,
  submitted: ReturnType<typeof inspectSelectedResolution>): string | undefined {
  const round = currentReviewRound(review);
  const disposition = currentImplementerDisposition(review, round.implementer);
  if (isPausedImplementerDisposition(disposition)) {
    return `Your blocker was recorded. ${SUBMITTED_BLOCKER_HANDOFF}`;
  }
  if (submitted) {
    if ('output' in submitted && submitted.actor === actor && typeof submitted.revision === 'string') {
      const { disposition: submittedDisposition } = submitted.output;
      if (isPausedImplementerDisposition(submittedDisposition)) {
        return `Your ${submittedDisposition} response was submitted. ${SUBMITTED_BLOCKER_HANDOFF}`;
      }
      return `Your resolution was submitted. ${SUBMITTED_RESOLUTION_HANDOFF}`;
    }
    return;
  }
  if (round.response && round.phase === 'pending-approval') {
    return 'Your resolution was recorded. Return to the parent workflow for reconciliation. Avoid a second response, including BLOCKED.';
  }
  if (round.phase !== 'fixing') { return; }
  if (disposition === 'PUSHBACK_ALL') {
    return `Your resolution was recorded. ${SUBMITTED_RESOLUTION_HANDOFF}`;
  }
  if (!round.response && round.decision?.kind === 'changes-requested' && round.decision.findings.length) {
    return `Check the repair evidence and commit any fixes. Then answer all outstanding findings in one px resolve --slug ${slug} --actor ${actor} and return once PX accepts the response.`;
  }
}

function assignedHandoff(configuration: ParallixConfiguration, mission: Mission, actor: string, worktree: string): string | undefined {
  const { PARALLIX_AGENT_STEP: step, PARALLIX_AGENT_REPAIR: repair, PARALLIX_REVIEW_RESPONSE_ID: responseId } = configuration.forwardedEnvironment;
  if (repair === '1' && step !== 'review' && !responseId) {
    return 'Follow the dedicated repair prompt for required evidence, commits or an operator stop. Return to the parent workflow for the assigned rerun.';
  }
  switch (step) {
    case 'draft': return 'Record and read back the draft contract, then return to the parent workflow.';
    case 'active':
    case 'execute': return 'Complete the assigned checkpoints, record evidence, commit the work and return to the parent workflow.';
    case 'conflict-resolution': return 'Complete the assigned Git rebase and verification, then return to the parent workflow.';
    default: return reviewHandoff(configuration, mission, actor, worktree);
  }
}

async function inheritedHandoff(configuration: ParallixConfiguration, store: Pick<MissionStore, 'load'> | undefined,
  assertOwner: (_slug: string) => Promise<void>, explicitSlug?: string): Promise<string> {
  const checkout = currentMissionCheckout(process.cwd(), true);
  const status = checkout ? ` Inspect px status ${checkout.slug} for recorded state.` : '';
  const fallback = `Follow your assigned prompt and return to the parent workflow.${status}`;
  const assignedSlug = configuration.forwardedEnvironment.PARALLIX_AGENT_MISSION;
  if (!checkout || checkout.slug !== assignedSlug || explicitSlug !== undefined && explicitSlug.toLowerCase() !== assignedSlug
    || !configuration.forgejo.user || !store) { return fallback; }
  try {
    const actor = agentFamily(configuration.forgejo.user);
    await assertOwner(checkout.slug);
    const loaded = await store.load(missionId(checkout.slug));
    if (loaded.kind !== 'found') { return fallback; }
    return assignedHandoff(configuration, loaded.mission, actor, checkout.root) ?? fallback;
  } catch { return fallback; }
}

/** Child CLI writers retain their parent's fence without a live IPC channel. */
export function inheritWorkflowAuthorization(configuration: ParallixConfiguration, store: Pick<WorkflowOperationStore, 'get'> | null,
  missions?: Pick<MissionStore, 'load'>): void {
  const id = configuration.runtime.workflowOperation;
  const generation = configuration.runtime.workflowGeneration;
  if (hasMissionWriteAuthorization()) { return; }
  if (!id) {
    // An agent launched outside any workflow operation has no owner to fence
    // against, but it still may not run lifecycle control.
    if (configuration.runtime.agentLaunch) {
      const assert = async () => {};
      configureMissionWriteAuthorization({ operationId: null, inherited: true, assert,
        workflowRefusalGuidance: slug => inheritedHandoff(configuration, missions, assert, slug) });
    }
    return;
  }
  if (!store || !generation) { throw new Error('Inherited workflow authority is unavailable'); }
  const assert: MissionWriteAuthorization['assert'] = async (mission, read) => {
    const operation = await (read ?? store.get.bind(store))(id);
    if (!operation || operation.missionId !== mission) { throw new Error('Inherited workflow does not own this mission'); }
    requireWorkflowOwner(operation, generation);
  };
  configureMissionWriteAuthorization({ operationId: id, generation, inherited: true, assert,
    workflowRefusalGuidance: slug => inheritedHandoff(configuration, missions, assert, slug) });
}

/** Bind a child graph only when it participates in inherited ownership. */
export function bindInheritedWorkflowAuthorization(configuration: ParallixConfiguration, inherit: boolean | undefined,
  mission: { repositoryId: RepositoryId; store: Pick<MissionStore, 'load'> } | null, db: SqliteDatabaseAdapter | null): void {
  if (inherit === false) { return; }
  inheritWorkflowAuthorization(configuration, mission && db ? new SqliteWorkflowOperationStore(db, mission.repositoryId) : null, mission?.store);
}
