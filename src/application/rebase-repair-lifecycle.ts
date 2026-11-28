import type { RebaseMissionServices, RebaseWorkflowPort } from './ports/rebase-workflow.js';
import { transitionReviewRepair } from './review-repair-lifecycle.js';
import { backlogMirrorOwnership, missionId, type Mission } from '../domain/mission.js';
import { reviewStatus, type ConfiguredReviewerEligibility } from '../domain/review.js';

/** Effects used by application-owned rebase repair lifecycle decisions. */
export interface RepairBindings {
  missionServices?: (_root: string) => Promise<RebaseMissionServices>;
  cwd(): string;
  transitionTask: RebaseWorkflowPort['transitionTask'];
  reviewerEligibility(_root: string): ConfiguredReviewerEligibility;
}

/** Only a round waiting for review uses the review-to-implementation repair transition. */
function keepsRebaseLane(mission: Mission): boolean {
  return Boolean(mission.review && reviewStatus(mission.review) !== 'awaiting-review');
}

export async function transitionRebaseRepair(slug: string, status: string, transitionOptions: { rootDir?: string; log?: (message: string) => void }, bindings: RepairBindings) {

  if (bindings.missionServices && status === 'active') {
    const root = transitionOptions?.rootDir || bindings.cwd();
    const services = await bindings.missionServices(root);
    const loaded = await services.store.load(missionId(slug));
    if (loaded.kind !== 'found') { throw new Error(`Mission ${slug} is unavailable for rebase repair`); }
    const project = (projectedStatus: string) => backlogMirrorOwnership(loaded.mission).kind === 'none'
      ? true
      : bindings.transitionTask(slug, projectedStatus, transitionOptions);
    // Integration rebase repair is part of integration completion.
    if (loaded.mission.status === 'integration') {
      return project('ready-for-integration');
    }
    if (keepsRebaseLane(loaded.mission)) { return; }
    const implementer = loaded.mission.assignee ?? loaded.mission.review?.rounds.at(-1)?.implementer;
    if (!implementer) { throw new Error(`Mission ${slug} has no implementer for rebase repair`); }
    await transitionReviewRepair(slug,
      { destination: 'active', sourceStage: 'pre-review-rebase', cause: { kind: 'rebase-repair' } }, implementer, services.store, services.lifecycle);
    await project('active');
    return; // Project the committed lane through the existing optional Backlog adapter.
  }
  return bindings.transitionTask(slug, status, transitionOptions);

}

export async function resumeRebaseReview(slug: string, root: string, implementer: string, bindings: RepairBindings) {

  if (!bindings.missionServices) { return; }
  const services = await bindings.missionServices(root);
  const loaded = await services.store.load(missionId(slug));
  if (loaded.kind !== 'found') { throw new Error(`Mission ${slug} is unavailable after rebase repair`); }
  if (loaded.mission.status === 'active' && loaded.mission.review && !keepsRebaseLane(loaded.mission)) {
    // AC12: reviewer eligibility always comes from the configured review step
    // of THIS mission's worktree, never from the prior round's reviewer.
    const reviewerEligibility = bindings.reviewerEligibility(root);
    await transitionReviewRepair(slug,
      { destination: 'review', reviewerEligibility }, implementer, services.store, services.lifecycle);
    if (backlogMirrorOwnership(loaded.mission).kind === 'required') {
      await bindings.transitionTask(slug, 'review', { rootDir: root });
    }
  }

}

