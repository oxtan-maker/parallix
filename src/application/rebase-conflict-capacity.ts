import { recognizedFailureReason, type ProducedFailureReason } from '../domain/failure-reason.js';
import * as fmt from './presentation/cli-format.js';

interface ConflictResolverCapacityFailure {
  substitution: string;
  unavailable: string;
  reason: ProducedFailureReason;
}

/** Classify the pinned-family refusals that permit conflict-resolution substitution. */
export function conflictResolverCapacityFailure(error: unknown, implementer: string): ConflictResolverCapacityFailure | null {
  const reason = recognizedFailureReason((error as { failureReason?: unknown } | null)?.failureReason);
  const subject = `Implementer ${fmt.agent(implementer)}`;
  if (reason?.code === 'agent-blocked') {
    const blocked = `${subject} is blocked by the block authority`;
    return { substitution: blocked, unavailable: `${blocked}.`, reason };
  }
  if (reason?.code === 'provider-unavailable') {
    return {
      substitution: `${subject} is temporarily unavailable from its provider`,
      unavailable: `${subject} is temporarily unavailable from its provider.`,
      reason,
    };
  }
  if (reason?.code !== 'agent-quota') { return null; }
  const reset = reason.context?.resetAt ? ` (resets ${reason.context.resetAt})` : '';
  return {
    substitution: `${subject} hit an agent usage limit`,
    unavailable: `${subject} hit an agent usage limit${reset}.`,
    reason,
  };
}
