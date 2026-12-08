import type { IntegrateProcessPort } from '../ports/integrate-workflow.js';

/**
 * A refused base-mutation claim is transient shared-base contention: a peer
 * still owns the receiving checkout. Callers that own a retry budget wait and
 * re-claim; the refusal is never a fatal landing failure by itself, so it stays
 * typed instead of collapsing into the generic error channel.
 */
export class BaseMutationContendedError extends Error {
  constructor(message = 'Another integration is mutating this base checkout; retry after it settles') {
    super(message);
    this.name = 'BaseMutationContendedError';
  }
}

/** Only landing owns the base checkout; agent preparation and gates do not. */
export async function withBaseMutation<T>(process: IntegrateProcessPort, base: string, branch: string, work: () => Promise<T>): Promise<T> {
  if (!process.claimBaseMutation) { return work(); }
  const release = await process.claimBaseMutation(base, branch);
  if (!release) { throw new BaseMutationContendedError(); }
  try { return await work(); } finally { await release(); }
}
