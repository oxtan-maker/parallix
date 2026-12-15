import { recordRebaseLaunch, type RebaseContext } from './rebase-context.js';
import { recordImplementerLaunch } from './rebase-identity.js';
import { rebound } from './rebound-kernel.js';
import * as fmt from './presentation/cli-format.js';

/** Certify agent output using the existing Git snapshot and branch ports. */
export async function recoverAgentRebaseCompletion(
  ctx: RebaseContext, implementer: string,
  taskPrompt: (_diagnostic: string) => Promise<string>,
): Promise<{ implementer: string; repaired: boolean } | null> {
  const { port, slug, executionRoot: worktree, branch: expectedBranch } = ctx;
  const adopt = async (actual: string) => {
    if (port.missionServices) {
      const services = await port.missionServices(worktree);
      await recordImplementerLaunch(slug, actual, services.store, services.lifecycle, 'rebase');
    }
    return actual;
  };
  await adopt(implementer);
  const verify = () => {
    const state = port.detectRebaseState(worktree);
    const branch = port.getCurrentBranch(worktree);
    const diagnostic = [
      ...(state.inProgress ? ['Rebase is still in progress.'] : []),
      ...state.unmergedFiles.map(file => `Unmerged: ${file}`),
      ...(branch !== expectedBranch ? [`Expected checkout ${expectedBranch}, found ${branch || '(detached HEAD)'}.`] : []),
    ].join('\n');
    return { ok: !diagnostic, diagnostic };
  };
  const remaining = verify();
  if (remaining.ok) { return { implementer, repaired: false }; }
  const outcome = await rebound(
    { kind: 'artifact-incomplete', role: 'implementer', diagnostic: remaining.diagnostic },
    {
      slug, worktree, implementer, verify, log: fmt.log.plain, error: fmt.log.plain,
      inspectFailedRepair: true,
      repairPrompt: async () => `${await taskPrompt(verify().diagnostic)}\n\ncomplete the rebase, ensuring the checkout ends at ${expectedBranch}`,
      step: 'conflict-resolution',
      startAgent: port.startAgent,
      onLaunchSettled: settlement => recordRebaseLaunch(ctx, settlement),
      transitionToImplementer: typeof port.missionServices === 'function'
        ? bounceSlug => port.transitionTask(bounceSlug, 'active', { rootDir: worktree, log: fmt.log.plain })
        : undefined,
      applyAgentFallback: async ({ launchResult, original }) =>
        await adopt(launchResult?.agent || original),
    },
  );
  if (outcome.outcome === 'fixed') { return { implementer: outcome.implementer, repaired: true }; }
  // The exhausted recovery diagnostic reaches the invocation's error channel
  // so settlement retains it after capture rotation (PX-0109).
  (port.error ?? fmt.log.fail)(`Rebase completion recovery ${outcome.outcome}. Skipping automatic push.`);
  (port.error ?? fmt.log.fail)(verify().diagnostic || outcome.diagnostic);
  fmt.log.info(`Recovery: Resolve and stage remaining conflicts, then git rebase --continue; checkout ${expectedBranch} and inspect git status. To abandon the rebase, run git rebase --abort.`);
  port.exit(1);
  return null;
}
