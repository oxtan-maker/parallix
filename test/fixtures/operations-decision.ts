import assert from 'node:assert/strict';
import { consume } from './workflow-calls.js';

// Only the HTTP exchange is scripted. Production owns evidence, allowed
// actions, serialization, validation and the decision to launch recovery.
export const leadDecision: typeof fetch = async (endpoint, init) => consume('fetch ' + endpoint, call => {
  assert.ok('decision' in call, 'Expected lead judgment');
  assert.equal(endpoint, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(init?.method, 'POST');
  const { questions, state } = JSON.parse(String(init.body));
  assert.equal(state.missionId, call.slug);
  assert.equal(state.lane, 'active');
  assert.equal(state.working, false);
  assert.equal(state.operationId, null);
  assert.equal(state.evidence[0].ref, 'mission:' + call.slug + '@' + state.version);
  assert.ok(state.evidence[0].summary.includes(call.diagnostic));
  assert.match(questions.action.instructions, /Do not approve review/);
  assert.deepEqual(Object.keys(questions.action.criteria).sort(), ['continue', 'escalate', 'request-evidence', 'wait']);
  return Response.json({ model: 'fixture', answers: {
    action: { type: 'choice', choice: call.decision, confidence: 1,
      probabilities: { continue: 0, escalate: 1, 'request-evidence': 0, wait: 0 } },
    controls: { type: 'choice', choice: 'unknown', confidence: 1,
      probabilities: { standard: 0, 'mission-worktree': 0, unknown: 1 } },
  } });
});
