import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveBelief } from '../../../../src/application/verification-policy/belief.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { passingIntegrationReceiptApplies } from '../../../../src/domain/integration-validation-policy.js';
import { revokeApprovedDecision } from '../../../../src/domain/review.js';
import { repositoryId } from '../../../../src/domain/repository.js';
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

test('a policy tests repair joins its failed run before replaying the eligible verdict (px-0095.04)', () => {
  const failed = rev('a'), repaired = rev('b');
  const checkpoint = cp('owed-red', 'e2e');
  const occurrence = { worktree: '/mission', failureEvidenceId: 'owed-red', failureRevision: failed, openedMissionRevision: 3 };
  const completed = { ...checkpoint, goalCheck: [{ criterion: 'fixed', evidence: 'src/application/integrate/tests-action.ts' }],
    recording: { recordedAt: at(12), missionRevision: 4, recordedRound: 1 },
    repair: { ...checkpoint.repair!, occurrence,
      testsAction: { repairedRevision: repaired, completedAt: at(14) },
      exactSuccessCoverage: {
        producer: 'harness-exact-check', missionId: checkpoint.missionId, command: 'npm test', worktree: occurrence.worktree,
        authorizedGates: [], authorizedCriteria: [], executionRevision: repaired, executionMissionRevision: 5,
        checkpointEvidenceRevision: 4, verifiedMissionRevision: 6,
        verifiedOccurrence: { ...occurrence, checkpoint: checkpoint.name, incidentId: 'owed-red', attempt: 1 },
        coveredOccurrences: [],
        execution: { id: 'green', producer: 'policy-tests-gate-run', gateKey: 'e2e', exitCode: 0, startedAt: at(14), completedAt: at(15) },
      },
    } } satisfies typeof checkpoint;
  const facts = {
    identity: { branchHead: () => null, changeIdentity: (head: string) => head },
    testsRuns: [{ id: 'owed-red', changeIdentity: failed, startedAt: Date.parse(at(10)), settledAt: Date.parse(at(11)), passed: false }],
  };
  const evidence = gate('pass', repaired, repaired, at(15), 'green');
  const review = decide(start(), 'approve');
  const mixed = { ...row('owed-red', 'pass', 12), eventData: JSON.stringify({
    occurrenceId: 'owed-red', reasonKind: 'gate-failure', outcome: 'pass', returnIdentity: { stage: 'declared-gates' },
  }) };
  assert.deepEqual(entries(mapped(review, evidence, [mixed], [completed], facts)), [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true),
  ]);
  // TASK-2904: a repair followed by a clean rebase can retain review while losing the tests receipt.
  const covered = { ...facts, identity: { ...facts.identity, completedRebaseCovers: () => true } };
  const stale = { ...evidence, receipt: null };
  const rerun = mapped(review, stale, [], [completed], covered);
  assert.ok(rerun.ok);
  assert.deepEqual(rerun.record, { passed: ['agent'], failed: [] });
  assert.deepEqual(rerun.entries, entries(mapped(review, stale, [], [completed], facts)));
  const verified = mapped(review, evidence, [], [completed], covered);
  assert.ok(verified.ok);
  assert.deepEqual(verified.record, { passed: ['tests', 'agent'], failed: [] });
  for (const uncovered of [
    mapped(review, stale, [], [completed], facts),
    mapped(review, { ...stale, checkout: { kind: 'present', revision: repaired, clean: false } }, [], [completed], covered),
  ]) {
    assert.ok(uncovered.ok);
    assert.deepEqual(uncovered.record.passed, []);
  }
  const interrupted = { ...completed, repair: { ...completed.repair, verified: false, testsAction: {}, exactSuccessCoverage: undefined } };
  const pending = mapped(review, evidence, [mixed], [interrupted], facts);
  assert.ok(pending.ok);
  assert.deepEqual(pending.record.failed, ['tests']);
  assert.equal(pending.tests, 'not-current');
  const foreignCheckout = mapped(review, evidence, [mixed], [interrupted], { ...facts, worktree: '/another-checkout' });
  assert.ok(foreignCheckout.ok);
  assert.equal(foreignCheckout.tests, 'passed');
  assert.deepEqual(foreignCheckout.record.failed, []);
  const early = mapped(review, gate('pass', repaired, repaired, at(13), 'early-green'), [mixed], [completed], facts);
  assert.ok(early.ok);
  assert.deepEqual(early.entries, entries(mapped(review, null, [mixed], [completed], facts)));
  assert.equal(early.tests, 'not-current');
  const replayed = mapped(review, evidence, [mixed, mixed], [completed], {
    ...facts, testsRuns: [...facts.testsRuns, { id: 'green', changeIdentity: repaired, startedAt: Date.parse(at(14)), settledAt: Date.parse(at(15)), passed: true }],
  });
  assert.deepEqual(entries(replayed), entries(mapped(review, evidence, [mixed], [completed], facts)));
});

test('foreign and ambiguous legacy repair rows leave the failed integration verdict open (px-0095.04)', () => {
  const scope = { repositoryId: repositoryId('owner'), missionId: cp('same', 'e2e').missionId };
  const legacy = row('same', 'pass');
  const foreign = { ...legacy, eventData: JSON.stringify({ ...JSON.parse(legacy.eventData), repositoryId: 'another-owner' }) };
  const keyed = cp('same', 'e2e');
  const keyless = { ...keyed, name: 'CP-10', repair: { ...keyed.repair!, gateKey: undefined } };
  for (const [rows, checkpoints] of [[[foreign], [keyed]], [[legacy], [keyed, keyless]]] as const) {
    const history = mapped(failedReview(), null, [...rows], [...checkpoints], { scope });
    assert.ok(history.ok);
    assert.deepEqual(history.record.failed, ['tests']);
  }
});

test('a later green receipt survives a committed handoff awaiting checkpoint certification (human-review-5068)', () => {
  const failed = rev('a'), repaired = rev('b'), tested = rev('c');
  const checkpoint = cp('owed-red', 'e2e');
  const handedOff = { ...checkpoint, goalCheck: [{ criterion: 'fixed', evidence: 'npm test' }],
    recording: { recordedAt: at(12), missionRevision: 4, recordedRound: 1 },
    repair: { ...checkpoint.repair!, evidenceRecorded: true, verified: false,
      occurrence: { worktree: '/mission', failureEvidenceId: 'owed-red', failureRevision: failed, openedMissionRevision: 3 },
      testsAction: { repairedRevision: repaired, completedAt: at(14) } },
  };
  const facts = {
    scope: { repositoryId: repositoryId('owner'), missionId: checkpoint.missionId }, worktree: '/mission',
    identity: { branchHead: () => tested, changeIdentity: (revision: string) => revision,
      sameReviewedChange: (from: string, to: string) => from === repaired && to === tested },
    testsRuns: [{ id: 'owed-red', changeIdentity: failed, startedAt: Date.parse(at(10)), settledAt: Date.parse(at(11)), passed: false }],
  };
  const snapshot = gate('pass', tested, tested, at(16), 'green');
  const receipt = { ...snapshot.receipt!, startedAt: at(15), gates: [{ key: 'e2e', command: 'npm test' }] };
  const green = { id: 'green', changeIdentity: tested, startedAt: Date.parse(at(15)), settledAt: Date.parse(at(16)), passed: true };
  const review = decide(start(), 'approve');
  const expected = [testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true)];
  for (const testsRuns of [facts.testsRuns, [...facts.testsRuns, green]]) {
    const history = mapped(review, { ...snapshot, receipt }, [], [handedOff], { ...facts, testsRuns });
    assert.ok(history.ok);
    assert.equal(history.tests, 'passed');
    assert.deepEqual(history.entries.filter(entry => 'check' in entry && entry.check === 'tests'), expected);
    assert.equal(history.record.passed.includes('tests'), false, 'the checkpoint still needs certification before policy convergence');
    assert.equal(handedOff.repair.verified, false);

    const unreadable = mapped(review, { ...snapshot, receipt }, [], [handedOff], { ...facts, testsRuns,
      identity: { ...facts.identity, sameReviewedChange: () => false,
        changeIdentity: revision => revision === repaired ? null : revision },
    });
    assert.deepEqual(unreadable, { ok: false, failure: { kind: 'unavailable', message: 'change identity for main is unavailable' } });
  }

  for (const invalid of [{ ...receipt, startedAt: at(13) }, { ...receipt, startedAt: undefined },
    { ...receipt, gates: [{ key: 'e2e', command: 'npm run other' }] }, { ...receipt, revision: rev('d') }]) {
    const history = mapped(review, { ...snapshot, receipt: invalid }, [], [handedOff], { ...facts, testsRuns: [...facts.testsRuns, green] });
    assert.ok(history.ok);
    assert.equal(history.tests, 'not-current');
    assert.deepEqual(history.entries.filter(entry => 'check' in entry && entry.check === 'tests'), expected.slice(0, -1));
  }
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
