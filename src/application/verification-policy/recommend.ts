import {
  POLICY_ACTIONS,
  POLICY_ACTION_NAMES,
  type PerAction,
  type PolicyActionName,
  type PolicyArtifact,
} from './policy-artifact.js';
import type { BeliefRecord } from './belief.js';

export type InvalidBeliefReason = 'dimensions' | 'non-finite' | 'negative' | 'not-normalized';
export type PolicyRecommendation =
  | { readonly kind: 'recommendation'; readonly action: PolicyActionName; readonly passProbabilities: PerAction<number> }
  | { readonly kind: 'no-recommendation'; readonly passProbabilities: PerAction<number> }
  | { readonly kind: 'invalid-belief'; readonly reason: InvalidBeliefReason };

function invalidBelief(belief: readonly number[], stateCount: number): InvalidBeliefReason | null {
  if (!Array.isArray(belief) || belief.length !== stateCount) { return 'dimensions'; }
  let mass = 0;
  for (const probability of belief) {
    if (typeof probability !== 'number' || !Number.isFinite(probability)) { return 'non-finite'; }
    if (probability < 0) { return 'negative'; }
    mass += probability;
  }
  return Math.abs(mass - 1) > 1e-10 ? 'not-normalized' : null;
}

function passProbabilities(artifact: PolicyArtifact, belief: readonly number[]): PerAction<number> {
  return Object.fromEntries(POLICY_ACTIONS.map(check => [check, belief.reduce((probability, mass, state) =>
    probability + (artifact.states[state].acceptable[check] ? mass : 0), 0)])) as PerAction<number>;
}

/** Actions the pinned artifact can actually select. */
function availableActions(artifact: PolicyArtifact): ReadonlySet<PolicyActionName> {
  return new Set(artifact.vectors.flatMap(vector => POLICY_ACTION_NAMES.includes(vector.action as PolicyActionName)
    ? [vector.action as PolicyActionName] : []));
}

/** Constrain the POMDP to actions legal for the durable verdict record. */
function permittedActions(artifact: PolicyArtifact, record: BeliefRecord, testsFailureCurrent: boolean): ReadonlySet<PolicyActionName> {
  const available = availableActions(artifact);
  if (record.failed.length > 0) {
    return new Set(record.failed.flatMap(check => {
      const repair = `repair-${check}` as PolicyActionName;
      return [
        ...(available.has(check) ? [check] : []),
        ...(available.has(repair) && (check !== 'tests' || testsFailureCurrent) ? [repair] : []),
      ];
    }));
  }
  if (record.passed.length === POLICY_ACTIONS.length) {
    return new Set(available.has('merge') ? ['merge'] : []);
  }
  return new Set(POLICY_ACTIONS.filter(check => available.has(check) && !record.passed.includes(check)));
}

/** Select the first maximizing artifact vector permitted by the verdict record. */
export function recommend(
  artifact: PolicyArtifact,
  belief: readonly number[],
  record: BeliefRecord,
  testsFailureCurrent = true,
): PolicyRecommendation {
  const invalid = invalidBelief(belief, artifact.states.length);
  if (invalid) { return { kind: 'invalid-belief', reason: invalid }; }
  const probabilities = passProbabilities(artifact, belief);
  const permitted = permittedActions(artifact, record, testsFailureCurrent);
  let best: { readonly action: PolicyActionName; readonly value: number } | undefined;
  for (const vector of artifact.vectors) {
    const action = POLICY_ACTION_NAMES.find(candidate => candidate === vector.action);
    if (!action || !permitted.has(action)) { continue; }
    const value = vector.values.reduce((sum, coefficient, state) => sum + coefficient * belief[state], 0);
    if (!best || value > best.value) { best = { action, value }; }
  }
  return best
    ? { kind: 'recommendation', action: best.action, passProbabilities: probabilities }
    : { kind: 'no-recommendation', passProbabilities: probabilities };
}
