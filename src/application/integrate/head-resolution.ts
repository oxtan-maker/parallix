import type { IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import type { IntegrationContext } from './context.js';

/**
 * The candidate-head seam of `px integrate`: the resolved verification checkout's
 * HEAD, and whether the receiving base still needs a rebase before landing.
 */
export function createHeadResolution(ports: IntegrateWorkflowPorts,
  predictIntegrationRebase: (slug: string, options: { baseWorktree: string; baseBranch: string; git: IntegrateWorkflowPorts['git']['git'] }) => { needed: boolean }) {
  function resolveMissionHead(slug: string, context: IntegrationContext): void {
    const integrationCheckout = ports.gates.resolveIntegrationVerificationWorktree(slug, { baseWorktree: context.baseWorktree });
    const headResolution = ports.git.git(['-C', integrationCheckout, 'rev-parse', 'HEAD']);
    context.missionHeadSha = headResolution.status === 0 ? String(headResolution.stdout || '').trim() : null;
  }

  function landingNeedsRebase(slug: string, context: IntegrationContext): boolean {
    // A squash does not preserve mission ancestry. An already-landed payload
    // must reach the existing closeout path instead of retrying its landing.
    if (ports.checkout.findLandedSquashOnBaseBranch(context.baseWorktree, slug,
      { baseBranch: context.baseBranch, missionBranch: context.branch })) { return false; }
    return predictIntegrationRebase(slug, {
      baseWorktree: context.baseWorktree, baseBranch: context.baseBranch, git: ports.git.git,
    }).needed;
  }

  return { resolveMissionHead, landingNeedsRebase };
}
