import type { ReviewLoopPorts, ReviewLoopState } from '../ports/review-round.js';
import { rebaseImplementer, recordImplementerLaunch } from '../rebase-identity.js';
import { recordedImplementerHasAnswer } from './pending-response.js';
import type { LoopContext } from './round.js';

/** Explicit operator selection updates the lifecycle authority; otherwise resume its assignment. */
export async function resolveImplementer(slug: string, requested: string | undefined, persisted: ReviewLoopState | null, ports: ReviewLoopPorts, out: Pick<LoopContext, 'emit'>, dryRun: boolean): Promise<string> {
  if (ports.missionStore) {
    const actual = await rebaseImplementer(ports.missionStore, slug);
    if (!actual) { throw new Error(`Mission ${slug} has no database-assigned implementer`); }
    if (requested && requested !== actual) {
      // A durable answer belongs to the recorded implementer. Do not clear it
      // by recording an override before that answer can be reconciled.
      if (await recordedImplementerHasAnswer(ports, slug, actual)) {
        out.emit({ kind: 'implementer-derived', implementer: actual });
        return actual;
      }
      if (!dryRun) { await recordImplementerLaunch(slug, requested, ports.missionStore, ports.lifecycle); }
      return requested;
    }
    out.emit({ kind: 'implementer-derived', implementer: actual });
    return actual;
  }
  let implementer = requested;
  if (!implementer && persisted?.implementer) {
    implementer = persisted.implementer;
    out.emit({ kind: 'implementer-resumed', implementer: implementer });
  }
  if (!implementer && ports.task.task.ok) {
    implementer = ports.task.implementer() || undefined;
    if (implementer) { out.emit({ kind: 'implementer-derived', implementer: implementer }); }
  }
  if (!implementer) {
    implementer = 'autonomous';
    out.emit({ kind: 'implementer-unresolved', slug: slug });
  }
  return implementer;
}
