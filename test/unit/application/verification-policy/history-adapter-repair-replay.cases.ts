import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveBelief } from '../../../../src/application/verification-policy/belief.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { passingIntegrationReceiptApplies } from '../../../../src/domain/integration-validation-policy.js';
import { revokeApprovedDecision } from '../../../../src/domain/review.js';
import { at, cp, decide, entries, failedReview, gate, mapped, rev, row, start, testVerdict } from './history-adapter.fixture.js';
import { syntheticPolicyArtifactV2 } from './policy-artifact.fixture.js';

test('a settled failure anchors a repair completed before approval revocation (PX-0082.04)', () => {
  const time = (hour: number) => Date.parse(at(hour));
  const reviewed = rev('a'), repaired = rev('b');
  const revoked = revokeApprovedDecision(decide(start(), 'approve'), 1, {
    revokedAt: at(15), revokedBy: 'workflow', reason: 'gate', cause: { kind: 'integration-gate-failure', gate: 'e2e' },
  });
  const repairs = [row('repair', 'pass', 14)];
  const checkpoints = [cp('repair', 'e2e')];
  const facts = {
    identity: { branchHead: () => null, changeIdentity: (head: string) => head },
    testsRuns: [{ id: 'red', changeIdentity: reviewed, startedAt: time(10), settledAt: time(11), passed: false }],
  };
  const history = mapped(revoked, gate('pass', repaired, repaired, at(13)), repairs, checkpoints, facts);
  const expected = [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true),
  ];
  assert.deepEqual(entries(history), expected);
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  assert.equal(deriveBelief(parsed.artifact, entries(history)).ok, true);
  const sameChange = mapped(revoked, gate('absent', reviewed, reviewed), repairs, checkpoints, {
    ...facts, testsRuns: [...facts.testsRuns, { id: 'green', changeIdentity: reviewed, startedAt: time(12), settledAt: time(13), passed: true }],
  });
  assert.deepEqual(entries(sameChange), expected, 'a green run on the original identity still follows the repair');
  assert.equal(deriveBelief(parsed.artifact, entries(sameChange)).ok, true);
});

test('replays the settled green run after integration repair without a matching receipt (TASK-2874)', () => {
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const candidate = rev('c');
  const proof = gate('pass', candidate, candidate, at(13), 'green');
  const review = failedReview();
  const repairs = [row('repair', 'pass', 14)];
  const checkpoints = [cp('repair', 'e2e')];
  const facts = {
    identity: { branchHead: () => null, changeIdentity: (revision: string) => revision },
    testsRuns: [{ id: 'green', changeIdentity: candidate, startedAt: Date.parse(at(12)), settledAt: Date.parse(at(13)), passed: true }],
  };
  const history = mapped(review, { ...proof, receipt: null }, repairs, checkpoints, facts);

  const replay = entries(history);
  const belief = deriveBelief(parsed.artifact, replay);
  assert.equal(belief.ok, true, JSON.stringify(belief));
  assert.deepEqual(replay, [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true),
  ]);
  assert.ok(history.ok);
  assert.equal(history.tests, 'not-current');
  assert.equal(history.record.passed.includes('tests'), false);

  const matched = mapped(review, proof, repairs, checkpoints, facts);
  assert.deepEqual(entries(matched), replay, 'the receipt and settled outcome describe the same run');
  assert.ok(matched.ok);
  assert.equal(matched.tests, 'passed');
});

test('an input-equivalent historical marker preserves repair replay without certifying a new change (TASK-2874)', () => {
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const repaired = rev('c'), newer = rev('d');
  const proof = gate('stale', repaired, newer);
  const identity = { branchHead: () => newer, changeIdentity: (revision: string) => revision,
    sameVerificationInputs: (from: string, to: string) => from === repaired && to === newer };
  assert.notEqual(identity.changeIdentity(repaired), identity.changeIdentity(newer));
  assert.equal(identity.sameVerificationInputs(repaired, newer), true);
  const history = mapped(failedReview(), proof, [row('repair', 'pass', 14)], [cp('repair', 'e2e')], {
    identity,
    testsRuns: [{ id: 'green', changeIdentity: repaired, startedAt: Date.parse(at(12)), settledAt: Date.parse(at(13)), passed: true }],
  });
  assert.deepEqual(entries(history), [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' },
  ]);
  assert.equal(deriveBelief(parsed.artifact, entries(history)).ok, true);
  assert.ok(history.ok);
  assert.equal(history.tests, 'not-current');
  assert.equal(history.record.passed.includes('tests'), false);
  const configured = [{ key: 'e2e', command: 'npm test' }];
  const historicalRun = { gateRunId: 'green', revision: repaired, status: 'passed' as const,
    current: false, carried: null, gates: configured, outcomes: [{ ...configured[0], exitCode: 0 }] };
  assert.equal(passingIntegrationReceiptApplies(historicalRun, newer, configured, 'equivalent'), false);
});
