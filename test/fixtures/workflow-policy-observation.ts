import fs from 'node:fs';
import path from 'node:path';
import type { ReviewStartPolicyPorts } from '../../src/application/ports/verification-policy.js';
import {
  selectPolicyAction as selectAction, selectPolicyRound as selectRound,
} from '../../src/application/verification-policy/review-start-decision.js';

type Facts = Parameters<typeof selectAction>[0];

async function observe<T>(kind: 'action' | 'round', select: (_facts: Facts, _ports: ReviewStartPolicyPorts) => Promise<T>,
  facts: Facts, ports: ReviewStartPolicyPorts): Promise<T> {
  if (process.env.PARALLIX_TEST_OBSERVE_REVIEW_POLICY !== '1') { return select(facts, ports); }
  const inputs: Awaited<ReturnType<ReviewStartPolicyPorts['readHistory']>>[] = [];
  const result = await select(facts, { ...ports, readHistory: async signal => {
    const history = await ports.readHistory(signal);
    inputs.push(history);
    return history;
  } });
  fs.appendFileSync(path.join(process.env.PARALLIX_TEST_DATABASE_HOME!, 'review-policy.jsonl'),
    JSON.stringify({ kind, facts, inputs, result }) + '\n');
  return result;
}

export function selectPolicyAction(facts: Facts, ports: ReviewStartPolicyPorts) {
  return observe('action', selectAction, facts, ports);
}

export function selectPolicyRound(facts: Facts, ports: ReviewStartPolicyPorts) {
  return observe('round', selectRound, facts, ports);
}
