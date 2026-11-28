import type { MissionLoadResult } from '../domain-ports.js';
import type { IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import type { VerificationActionPolicyFactory } from '../ports/verification-policy.js';
import { recordHumanReviewPass } from '../verification-policy/human-review-pass.js';
import { selectPolicyAction } from '../verification-policy/review-start-decision.js';
import * as fmt from '../presentation/cli-format.js';
import type { IntegrationContext } from './context.js';
import { abortWith } from './support.js';

/** Observe the operator's approval, then ask the same policy that schedules review. */
export async function policyAllowsIntegration(context: IntegrationContext, loaded: MissionLoadResult,
  ports: IntegrateWorkflowPorts, factory: VerificationActionPolicyFactory | undefined,
  { record, dryRun, continueReview }: { record?: boolean; dryRun: boolean; continueReview?: (_slug: string) => Promise<void> }): Promise<boolean> {
  if (!factory || (loaded.kind === 'found' && loaded.mission.status === 'done')) { return true; }
  const tree = ports.gates.captureFinalIntegrationTree(context.missionWorktree);
  if (loaded.kind !== 'found' || !tree.ok || !tree.commit) {
    throw abortWith(ports.landing, `POMDP cannot read the integration candidate for ${context.slug}.`);
  }
  const policy = factory({ rootDir: context.missionWorktree, targetBranch: context.baseBranch, slug: context.slug });
  if (record && !dryRun) {
    const write = policy.writer.recordHumanReviewPass;
    if (!write) { throw abortWith(ports.landing, `Human review evidence is unavailable for ${context.slug}.`); }
    await recordHumanReviewPass(loaded.mission, tree.commit, 'Approved by the operator through px integrate.',
      pass => write.call(policy.writer, pass));
  }
  const selected = await selectPolicyAction({ missionId: loaded.mission.id, revision: tree.commit }, {
    ...policy, diagnostic: failure => fmt.log.warn(`POMDP for ${context.slug}: ${failure.message}`),
  });
  if (selected.action === 'merge') { return true; }
  if (!dryRun && selected.action) {
    if (!continueReview) {
      throw abortWith(ports.landing, `POMDP selected ${selected.action} for ${context.slug}. Run px review ${context.slug} to continue.`);
    }
    fmt.log.info(`POMDP selected ${selected.action} for ${context.slug}; continuing through review.`);
    await continueReview(context.slug);
    return false;
  }
  throw abortWith(ports.landing, `POMDP has not authorized integration of ${context.slug}${selected.action ? `; next action is ${selected.action}` : ''}.`);
}
