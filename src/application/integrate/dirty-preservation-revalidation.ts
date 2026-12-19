import type { IntegrationContext } from './context.js';
import { integrationDirtyPreservationCollisions } from './preflight-checkout.js';
import type { IntegrateGitRunner, IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';

/**
 * After a rebase or base refresh moved the landing candidate, revalidate that
 * the dirty receiving checkout is still safely preservable (PX-0122). The live
 * dirty state is re-read, not the entries the context captured at build time:
 * an edit made while verification or claim acquisition was pending must still
 * be classified against the final candidate. An unverifiable preservation probe
 * counts as a collision: the landing stops before any stash or squash writes,
 * naming the colliding paths. On success the lossless live scan is returned so
 * the caller can carry it into the stash decision instead of the stale captured
 * entries (PX-0122 F2).
 */
export function revalidateDirtyPreservationOrThrow(
  slug: string,
  context: IntegrationContext,
  ports: IntegrateWorkflowPorts,
  abort: (reason: string) => Error,
): string[] {
  const { baseWorktree, baseBranch } = context;
  const gitFn: IntegrateGitRunner = ports.git.git;
  const { collisions, payloadUnreadable, liveEntries }: { collisions: string[]; payloadUnreadable: boolean; liveEntries: string[] } = (() => {
    try {
      return integrationDirtyPreservationCollisions(context, ports,
        { baseWorktree, baseBranch, gitFn, regionMergeIsCleanFn: ports.checkout.regionMergeIsClean });
    } catch {
      return { collisions: context.mainDirtyEntries.slice(), payloadUnreadable: true, liveEntries: [] };
    }
  })();
  // A failed or unreadable scan is unverifiable preservation: fail closed rather
  // than pass an empty collision list over a checkout whose state is unknown.
  if (payloadUnreadable) {
    throw abort(`The uncommitted changes in ${baseWorktree} could not be inspected against the landing candidate for ${slug}, so preservation is unverifiable. Resolve the Git error, then retry px integrate ${slug}.`);
  }
  if (collisions.length > 0) {
    throw abort(`The rebased landing candidate for ${slug} collides with uncommitted changes in ${baseWorktree}: ${collisions.map(entry => entry.slice(3)).join(', ')}. Commit or discard them, then retry px integrate ${slug}.`);
  }
  return liveEntries;
}