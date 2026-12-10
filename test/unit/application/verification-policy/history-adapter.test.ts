import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveBelief } from '../../../../src/application/verification-policy/belief.js';
import { recommend } from '../../../../src/application/verification-policy/recommend.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { syntheticPolicyArtifactV2 } from './policy-artifact.fixture.js';
import type { PolicyHistory, VerificationHistoryFacts } from '../../../../src/application/verification-policy/history-adapter.js';
import { readVerificationHistory } from '../../../../src/application/verification-policy/history-reader.js';
import { observedRebases } from '../../../../src/application/projections/verification-observation-reader.js';
import type { ObservationDiagnostic } from '../../../../src/application/projections/verification-diagnostic.js';
import { applyImplementerCommand, recordReviewerResult,
  reviewFindingId, invalidateBlocker, revokeApprovedDecision, type Review,
  type ReviewRound } from '../../../../src/domain/review.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { applyOperatorCorrection } from '../../../../src/domain/operator-review-correction.js';
import { missionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import type { WorkflowOperation } from '../../../../src/domain/workflow-operation.js';
import { fixtureMission } from '../../../fixtures/mission-builders.js';
import type { IntegrationGateEvidence } from '../../../../src/application/ports/gate-evidence.js';
import { HUMAN_REVIEW_PASS_EVENT } from '../../../../src/application/ports/verification-policy.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';
import { createPolicyArtifactLoader } from '../../../../src/adapters/config/verification-policy.js';
import { REVIEW_START_DECISION_EVENT, selectPolicyAction } from '../../../../src/application/verification-policy/review-start-decision.js';
import { REVIEW_START_OUTCOME_EVENT } from '../../../../src/application/verification-policy/review-start-outcome.js';
import { OperationalHistoryService } from '../../../../src/application/services/operational-history-service.js';
import { inMemoryOperationalHistory } from '../../../fixtures/operational-history.js';
import { passingIntegrationReceiptApplies } from '../../../../src/domain/integration-validation-policy.js';
import { at, cp, decide, entries, failedReview, gate, mapped, rev, row, start, testVerdict } from './history-adapter.fixture.js';
import './history-adapter-repair-replay.cases.js';

const failure = (value: PolicyHistory) => {
  assert.equal(value.ok, false, JSON.stringify(value));
  return value.ok ? null : value.failure.kind;
};

function repair(review: Review, resultingRevision = rev('b')): Review {
  return applyImplementerCommand(review, { type: 'submit-resolution', respondedAt: at(11), resultingRevision,
    resolutions: [{ findingId: reviewFindingId('f'), kind: 'fixed', evidence: 'done' }] });
}

const runScope = { repositoryId: repositoryId('repo'), missionId: missionId('task-x') };

function retryHistory(policy?: string) {
  const { repo, appended } = inMemoryOperationalHistory();
  const keys = new Set<string>();
  const history = new OperationalHistoryService({ ...repo,
    async findByTypeForMission(type) { return await repo.findByType(type); },
    async appendIdempotent(entry, key) {
      if (keys.has(key)) { return false; }
      keys.add(key);
      await repo.append(entry);
      return true;
    } });
  const revision = rev('b');
  const review = renewed(repair(decide(start(), 'request-changes')), 'approved', revision);
  const mission = fixtureMission(runScope.missionId, { repositoryId: runScope.repositoryId, review });
  const identity = { branchHead: () => null, changeIdentity: (head: string) => head };
  const configuration = { artifact: 'config/verification-policy/time-policy.json' };
  const loadPolicy = createPolicyArtifactLoader(process.cwd(), configuration, policy === undefined ? undefined : () => policy);
  let snapshot = gate('fail', revision, revision);
  const readHistory = () => readVerificationHistory({
    store: { load: async () => ({ kind: 'found', mission, version: 1 as never }) },
    gates: { readIntegrationGates: async () => snapshot }, history,
    lifecycle: { findByMissionId: async () => [] }, operations: { all: async () => [] }, identity,
  }, runScope);
  const select = () => selectPolicyAction({ missionId: runScope.missionId, revision }, {
    configuration, repositoryId: runScope.repositoryId, targetBranch: 'main', operationId: null,
    loadPolicy, identity, readHistory, writer: history,
    readOutcomeFacts: async () => ({ review: null, runs: [] }), diagnostic: () => {},
  });
  const addRun = (sequence: number, passed: boolean | null | undefined, options: {
    id?: string; scope?: typeof runScope; change?: string; outcomeScope?: typeof runScope;
    outcomeChange?: string; settledHour?: number; legacyOutcome?: boolean;
  } = {}) => {
    const { id = `run-${sequence}`, scope = runScope, change = revision, outcomeScope = scope, outcomeChange = change,
      settledHour = 14 + sequence, legacyOutcome } = options;
    const startKey = `start-${sequence}`;
    const startedAt = at(13 + sequence);
    const settledAt = at(settledHour);
    appended.push({ eventType: REVIEW_START_DECISION_EVENT, createdAt: startedAt, eventData: JSON.stringify({
      ...scope, schemaVersion: 1, idempotencyKey: startKey, actualAction: 'tests', changeIdentity: change,
      gateRunId: id, actionSequence: sequence, recordedAt: startedAt,
    }) });
    if (passed === undefined) { return; }
    appended.push({ eventType: REVIEW_START_OUTCOME_EVENT, createdAt: settledAt, eventData: JSON.stringify({
      ...outcomeScope, ...(legacyOutcome ? { repositoryId: undefined } : {}), schemaVersion: 1, startKey,
      actualAction: 'tests', passed, changeIdentity: outcomeChange,
      idempotencyKey: `review-outcome:${startKey}`, recordedAt: settledAt,
    }) });
  };
  const setSnapshot = (value: IntegrationGateEvidence) => { snapshot = value; };
  const observeSnapshot = (sequence: number, state: 'pass' | 'fail') => setSnapshot(gate(state, revision, revision, at(14 + sequence), `run-${sequence}`));
  return { appended, readHistory, select, addRun, revision, setSnapshot, observeSnapshot, loadPolicy };
}

const testsVerdicts = (value: Awaited<ReturnType<typeof readVerificationHistory>>) =>
  entries(value).filter(entry => entry.kind === 'verdict' && entry.check === 'tests');

test('selects the same policy action after a retained ownerless direct rebase (TASK-2898)', async () => {
  const control = await retryHistory().select();
  assert.ok(control.action, JSON.stringify(control));
  const fixture = retryHistory();
  for (const outcome of ['running', 'no-op']) {
    fixture.appended.push({ eventType: 'flow.rebase', createdAt: at(11), eventData: JSON.stringify({
      ...runScope, id: 'legacy-rebase', sourceId: 'legacy-rebase-source', stage: 'direct-rebase',
      operationId: null, generation: null, attempt: 1, outcome, baseBranch: 'main',
      revisionBefore: fixture.revision, revisionAfter: fixture.revision, conflicts: [], occurredAt: at(11),
    }) });
  }
  const selected = await fixture.select();
  assert.equal(selected.action, control.action, JSON.stringify(selected));
  assert.equal(selected.failure, null);
  const retained = fixture.appended.filter(entry => entry.eventType === 'flow.rebase');
  assert.equal(retained.length, 2);
  const unknowns = new Set<string>(), diagnostics: ObservationDiagnostic[] = [];
  assert.deepEqual(observedRebases({ ...runScope, history: retained, operations: [] }, unknowns, diagnostics), []);
  assert.equal(unknowns.size, 0);
  assert.deepEqual(diagnostics.map(({ code, missionId, stage, sourceId }) => ({ code, missionId, stage, sourceId })),
    Array.from({ length: 2 }, () => ({ code: 'rebase-operation-id-missing', missionId: runScope.missionId,
      stage: 'direct-rebase', sourceId: 'legacy-rebase-source' })));
  for (const defect of [{ outcome: 'invalid' }, { sourceId: 7 }]) {
    fixture.appended.push({ ...retained[0], eventData: JSON.stringify({ ...JSON.parse(retained[0].eventData), ...defect }) });
    assert.equal((await fixture.select()).failure?.kind, 'history-unmodelled-history');
    fixture.appended.pop();
  }
});

test('two distinct settled tests failures move the pinned time policy from tests to repair-tests (TASK-2877.02)', async () => {
  const fixture = retryHistory();
  const policy = fixture.loadPolicy('1609517f1330bf2b7cb727f73faf7adc52d4316bde079df03b1899fdaece866d');
  assert.equal(policy.kind, 'artifact');
  fixture.addRun(1, false);
  fixture.observeSnapshot(1, 'fail');
  assert.equal((await fixture.select()).action, 'tests');
  fixture.addRun(2, false);
  fixture.observeSnapshot(2, 'fail');
  const selected = await fixture.select();
  assert.deepEqual({ entries: testsVerdicts(await fixture.readHistory()), action: selected.action }, {
    entries: [testVerdict(false), testVerdict(false)], action: 'repair-tests',
  });
});

test('tests replay joins only distinct settled runs on the requested change and keeps run order (TASK-2877.02)', async () => {
  const fixture = retryHistory();
  const foreignRepo = { ...runScope, repositoryId: repositoryId('other') };
  const foreignMission = { ...runScope, missionId: missionId('task-other') };
  fixture.addRun(2, true, { legacyOutcome: true });
  fixture.addRun(1, false, { settledHour: 18 });
  fixture.addRun(3, true, { id: 'run-2' });
  fixture.addRun(4, undefined);
  fixture.addRun(5, null);
  fixture.addRun(6, false, { scope: foreignRepo });
  fixture.addRun(7, false, { scope: foreignMission });
  fixture.addRun(8, false, { change: rev('f') });
  fixture.addRun(9, false, { outcomeScope: foreignRepo });
  fixture.addRun(10, false, { outcomeChange: rev('f') });
  fixture.appended.push(...fixture.appended);
  fixture.observeSnapshot(2, 'pass');
  const retained = [...fixture.appended];
  const first = await fixture.readHistory();
  assert.deepEqual(testsVerdicts(first), [testVerdict(false), testVerdict(true)]);
  assert.deepEqual(await fixture.readHistory(), first);
  assert.deepEqual(fixture.appended, retained);

  fixture.setSnapshot(gate('absent', fixture.revision, fixture.revision));
  assert.deepEqual(testsVerdicts(await fixture.readHistory()), testsVerdicts(first), 'a cancelled snapshot adds no verdict');
  fixture.setSnapshot({ ...gate('absent', fixture.revision, fixture.revision), running: { attempt: null, startedAt: at(17) } });
  assert.deepEqual(testsVerdicts(await fixture.readHistory()), testsVerdicts(first), 'a running snapshot adds no verdict');
});

test('a selected green rerun adds a third verdict while current status and landing require gate evidence (TASK-2877.02)', async () => {
  const fixture = retryHistory(JSON.stringify(syntheticPolicyArtifactV2(undefined, undefined, 0.05)));
  fixture.addRun(1, false);
  fixture.observeSnapshot(1, 'fail');
  assert.equal((await fixture.select()).action, 'tests');
  fixture.addRun(2, false);
  fixture.observeSnapshot(2, 'fail');
  assert.equal((await fixture.select()).action, 'tests');
  fixture.addRun(3, true);
  const { revision } = fixture;
  const green = gate('pass', revision, revision, at(17), 'run-3');
  fixture.setSnapshot({ ...green, configured: ['e2e', 'types'], receipt: null });
  const partial = await fixture.readHistory();
  assert.ok(partial.ok);
  assert.equal(partial.tests, 'not-current');
  assert.equal(partial.record.passed.includes('tests'), false);

  fixture.setSnapshot(green);
  const complete = await fixture.readHistory();
  assert.ok(complete.ok);
  assert.equal(complete.tests, 'passed');
  assert.deepEqual(testsVerdicts(complete), [testVerdict(false), testVerdict(false), testVerdict(true)]);
  const configured = [{ key: 'e2e', command: 'test -f feature' }];
  const receipt = { gateRunId: green.receipt!.id, revision, status: 'passed' as const, current: true, carried: null, gates: configured };
  assert.equal(passingIntegrationReceiptApplies({ ...receipt, outcomes: [] }, revision, configured, 'equivalent'), false);
  assert.equal(passingIntegrationReceiptApplies({ ...receipt, outcomes: [{ ...configured[0], exitCode: 0 }] }, revision, configured, 'equivalent'), true);
});

test('a newer durable gate snapshot is visible before its outcome write catches up (TASK-2877.02)', async () => {
  const fixture = retryHistory();
  fixture.addRun(1, false);
  fixture.addRun(2, undefined);
  fixture.observeSnapshot(2, 'fail');
  assert.equal((await fixture.select()).action, 'repair-tests');
  assert.deepEqual(testsVerdicts(await fixture.readHistory()), [testVerdict(false), testVerdict(false)]);
});

test('a stale gate failure on the same change requires a fresh tests run before repair', async () => {
  const fixture = retryHistory();
  fixture.addRun(1, false);
  fixture.addRun(2, false);
  fixture.observeSnapshot(2, 'fail');
  assert.equal((await fixture.select()).action, 'repair-tests');

  const failed = gate('fail', fixture.revision, fixture.revision, at(16), 'run-2');
  fixture.setSnapshot({ ...failed, receipt: null });
  assert.deepEqual(testsVerdicts(await fixture.readHistory()), [testVerdict(false), testVerdict(false)]);
  assert.equal((await fixture.select()).action, 'tests');

  fixture.addRun(3, false);
  fixture.observeSnapshot(3, 'fail');
  assert.equal((await fixture.select()).action, 'repair-tests');
  fixture.addRun(4, true);
  fixture.observeSnapshot(4, 'pass');
  assert.equal((await fixture.select()).action, 'human');
});

test('a recorded tests failure shares the revocation evidence and keeps repair before the green result (TASK-2877.02)', () => {
  const revision = rev('a');
  const time = (hour: number) => Date.parse(at(hour));
  const history = mapped(failedReview(), gate('pass', revision, revision, at(12), 'green'),
    [row('repair', 'pass', 13)], [cp('repair', 'e2e')], {
      identity: { branchHead: () => null, changeIdentity: head => head },
      testsRuns: [
        { id: 'red', changeIdentity: revision, startedAt: time(10), settledAt: time(11), passed: false },
        { id: 'green', changeIdentity: revision, startedAt: time(12), settledAt: time(12), passed: true },
      ],
    });
  assert.deepEqual(entries(history), [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true),
  ]);
});

function startWithReviewerPin(revision: ReturnType<typeof rev>): Review {
  const base = start();
  return { ...base, rounds: [{ ...base.rounds[0],
    reviewerPolicy: { revision, mode: 'two-independent', selected: [agentFamily('claude'), agentFamily('custom')],
      requiredApprovals: 2, independentAvailable: 2, unavailable: [], fallbackReason: null } }] };
}

test('a pinned review uses its settled gate failure to replay the repair after an equivalent checkout move', () => {
  const reviewed = rev('b'), checkout = rev('c');
  const revoked = revokeApprovedDecision(decide(startWithReviewerPin(reviewed), 'approve', undefined, reviewed), 1, {
    revokedAt: at(15), revokedBy: 'workflow', reason: 'gate', cause: { kind: 'integration-gate-failure', gate: 'e2e' },
  });
  const result = mapped(revoked, gate('pass', checkout, checkout, at(13)), [row('repair', 'pass', 14)], [cp('repair', 'e2e')], {
    identity: { branchHead: () => checkout, changeIdentity: head => head,
      sameReviewedChange: (from, to, target) => from === reviewed && to === checkout && target === 'main' },
    testsRuns: [{ id: 'red', changeIdentity: reviewed, startedAt: Date.parse(at(10)), settledAt: Date.parse(at(11)), passed: false }],
  });
  assert.deepEqual(entries(result), [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true),
  ]);
});

test('a pinned rejection and its response replay before the successor round opens (PX-0082.09)', () => {
  const reviewed = rev('b'), checkout = rev('c');
  const rejected = decide(startWithReviewerPin(reviewed), 'request-changes', undefined, reviewed);
  const responded = repair(rejected, checkout);
  const evidence = { ...gate('absent', checkout, checkout), configured: [], gates: [] };
  const facts = { identity: { branchHead: () => checkout, changeIdentity: (head: string) => head, sameReviewedChange: () => false } };
  const expected = [{ kind: 'verdict', check: 'agent', passed: false }, { kind: 'repair', check: 'agent' }];
  const beforeSuccessor = mapped(responded, evidence, [], [], facts);
  assert.deepEqual(entries(beforeSuccessor), expected);
  assert.deepEqual(beforeSuccessor.ok && beforeSuccessor.record, { passed: [], failed: [] });
  assert.deepEqual(entries(mapped(renewed(responded, null, checkout), evidence, [], [], facts)), expected);
  const staleResponse = repair(decide(startWithReviewerPin(reviewed), 'request-changes'), checkout);
  assert.deepEqual(entries(mapped(staleResponse, evidence, [], [], facts)), [{ kind: 'unmodelled-change' }]);
});

test('a pinned approval and its completed gate repair replay on the changed checkout (PX-0082.09)', () => {
  const reviewed = rev('b'), checkout = rev('c');
  const withSuccessor = revokeApprovedDecision(decide(startWithReviewerPin(reviewed), 'approve', undefined, reviewed), 1, {
    revokedAt: at(15), revokedBy: 'workflow', reason: 'gate', cause: { kind: 'integration-gate-failure', gate: 'e2e' },
  });
  const revoked: Review = { ...withSuccessor, rounds: [withSuccessor.rounds[0]] };
  const evidence = gate('pass', checkout, checkout, at(13));
  const facts: VerificationHistoryFacts = {
    identity: { branchHead: () => checkout, changeIdentity: head => head, sameReviewedChange: () => false },
    testsRuns: [{ id: 'red', changeIdentity: reviewed, startedAt: Date.parse(at(10)), settledAt: Date.parse(at(11)), passed: false }],
  };
  const repairs = [row('repair', 'pass', 14)], checkpoints = [cp('repair', 'e2e')];
  const beforeSuccessor = mapped(revoked, evidence, repairs, checkpoints, facts);
  const expected = [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true),
  ];
  assert.deepEqual(entries(beforeSuccessor), expected);
  assert.deepEqual(beforeSuccessor.ok && beforeSuccessor.record, { passed: ['tests'], failed: [] });
  assert.deepEqual(entries(mapped(withSuccessor, evidence, repairs, checkpoints, facts)), expected);
  const unrelated = mapped(revoked, evidence, repairs, [cp('repair', 'other-gate')], facts);
  assert.equal(entries(unrelated).some(entry => entry.kind === 'repair' || entry.kind === 'verdict' && entry.check === 'agent'), false);
});

test('a settled green run during a rejected review leaves the repair and later round visible (TASK-2877.02 F1)', () => {
  const time = (hour: number) => Date.parse(at(hour));
  const reviewed = rev('a'), repaired = rev('b');
  const review = renewed(repair(decide(start(), 'request-changes')), 'approved', repaired);
  const history = mapped(review, gate('pass', repaired, repaired, at(14), 'after-repair'), [], [], {
    identity: { branchHead: () => null, changeIdentity: head => head },
    testsRuns: [
      { id: 'before-repair', changeIdentity: reviewed, startedAt: time(9), settledAt: time(10) + 1, passed: true },
      { id: 'after-repair', changeIdentity: repaired, startedAt: time(13), settledAt: time(14), passed: true },
    ],
  });
  assert.deepEqual(entries(history), [
    { kind: 'verdict', check: 'agent', passed: false }, { kind: 'repair', check: 'agent' },
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(true),
  ]);
});

test('concurrent agent and human approvals reappear when a green rerun clears the tests failure (TASK-2877.02 F2)', () => {
  const revision = rev('a');
  const time = (hour: number) => Date.parse(at(hour));
  const review = decide(start(), 'approve');
  const facts: VerificationHistoryFacts = {
    identity: { branchHead: () => null, changeIdentity: head => head },
    humanPasses: [{ eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: at(11), eventData: JSON.stringify({ round: 1, revision }) }],
    testsRuns: [
      { id: 'red', changeIdentity: revision, startedAt: time(8), settledAt: time(9), passed: false },
      { id: 'retry', changeIdentity: revision, startedAt: time(11), settledAt: time(12), passed: false },
    ],
  };
  const failed = mapped(review, gate('fail', revision, revision, at(12), 'retry'), [], [], facts);
  assert.deepEqual(entries(failed), [testVerdict(false), testVerdict(false)]);

  const green = mapped(review, gate('pass', revision, revision, at(14), 'green'), [], [], {
    ...facts, testsRuns: [...facts.testsRuns!,
      { id: 'green', changeIdentity: revision, startedAt: time(13), settledAt: time(14), passed: true }],
  });
  assert.deepEqual(entries(green), [testVerdict(false), testVerdict(false), testVerdict(true),
    { kind: 'verdict', check: 'agent', passed: true }, { kind: 'verdict', check: 'human', passed: true }]);
  assert.ok(green.ok);
  assert.deepEqual(green.record, { passed: ['tests', 'agent', 'human'], failed: [] });
  const policy = createPolicyArtifactLoader(process.cwd(), { artifact: 'config/verification-policy/time-policy.json' })();
  assert.ok(policy.kind === 'artifact');
  const belief = deriveBelief(policy.artifact, green.entries);
  assert.ok(belief.ok);
  const recommendation = recommend(policy.artifact, belief.belief, green.record);
  assert.ok(recommendation.kind === 'recommendation');
  assert.equal(recommendation.action, 'merge');
});

test('only a human pass covering the current review round and revision can complete the POMDP record (PX-0079)', () => {
  const review = decide(start(), 'approve');
  const evidence = gate('pass', rev('a'), rev('a'));
  const pass = { eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: at(12),
    eventData: JSON.stringify({ round: 1, revision: rev('a') }) };
  const identity = { branchHead: () => null, changeIdentity: (revision: string) => revision };
  const current = mapped(review, evidence, [], [], { humanPasses: [pass], identity });
  assert.ok(current.ok);
  assert.deepEqual(current.record, { passed: ['tests', 'agent', 'human'], failed: [] });
  const stale = mapped(review, gate('pass', rev('b'), rev('b')), [], [], { humanPasses: [pass] });
  assert.ok(stale.ok);
  assert.equal(stale.record.passed.includes('human'), false);
  const red = mapped(review, gate('fail', rev('a'), rev('a')), [], [], { humanPasses: [pass] });
  assert.ok(red.ok);
  assert.deepEqual(red.record.failed, ['tests']);
});

test('history keeps the pinned post-rebase rejection and drops a rejection of the opening revision (PX-0078.01)', () => {
  const pinned = rev('b');
  const review = startWithReviewerPin(pinned);
  const evidence = gate('pass', pinned, pinned);
  const current = mapped(decide(review, 'request-changes', undefined, pinned), evidence);
  assert.ok(current.ok);
  assert.equal(current.tests, 'passed');
  assert.deepEqual(current.record.failed, ['agent']);

  const stale = mapped(decide(review, 'request-changes'), evidence);
  assert.ok(stale.ok);
  assert.deepEqual(stale.record.failed, []);
  assert.deepEqual(stale.record.passed, ['tests']);

  const later = rev('c');
  const verdict = decide(review, 'request-changes', undefined, pinned);
  const laterTests = gate('pass', later, later);
  const identity = { branchHead: () => later, changeIdentity: (revision: string) => revision,
    sameVerificationInputs: () => true, sameReviewedChange: () => false };
  const changed = mapped(verdict, laterTests, [], [], { identity });
  assert.ok(changed.ok);
  assert.deepEqual(changed.record, { passed: ['tests'], failed: [] });

  const equivalent = mapped(verdict, laterTests, [], [], { identity: {
    ...identity, sameReviewedChange: (before, after, target) => before === pinned && after === later && target === 'main',
  } });
  assert.ok(equivalent.ok);
  assert.deepEqual(equivalent.record.failed, ['agent']);
});

test('maps authoritative verdicts and exact repairs while wrong-revision checks reset history (TASK-2859.07, TASK-2859.08)', () => {
  let multi = start();
  multi = recordReviewerResult(multi, { publicationId: 'p1', reviewerId: 'claude', agentFamily: agentFamily('claude'),
    revision: rev('a'), decision: 'changes-requested', findings: [], outcome: 'completed', status: 0, publishedAt: at(9) });
  assert.deepEqual(entries(mapped(decide(multi, 'approve'))), [{ kind: 'verdict', check: 'agent', passed: true }]);

  const human = decide(start(), 'request-changes', { kind: 'operator', author: 'magnus' });
  assert.deepEqual(entries(mapped(repair(human))), [
    { kind: 'verdict', check: 'human', passed: false }, { kind: 'repair', check: 'human' },
  ]);
  assert.deepEqual(entries(mapped(human)), [{ kind: 'verdict', check: 'human', passed: false }]);

  const blocked = decide(start(), 'request-changes');
  const continued = invalidateBlocker({ ...blocked, rounds: [{ ...blocked.rounds[0], disposition: 'BLOCKED' }] }, at(12));
  assert.deepEqual(entries(mapped(continued)), [{ kind: 'verdict', check: 'agent', passed: false }]);
  assert.deepEqual(entries(mapped(decide(start(), 'approve', undefined, rev('b')))), [{ kind: 'unmodelled-change' }]);

  const withdrawn = revokeApprovedDecision(decide(start(), 'approve'), 1,
    { revokedAt: at(14), revokedBy: 'magnus', reason: 'correction', cause: { kind: 'operator' } });
  assert.deepEqual(entries(mapped(withdrawn)), [
    { kind: 'verdict', check: 'agent', passed: true }, { kind: 'unmodelled-change' },
  ]);
});

test('replays a human correction against its recorded round revision after revocation (PX-0077)', () => {
  const revoked = revokeApprovedDecision(decide(start(), 'approve'), 1,
    { revokedAt: at(11), revokedBy: 'magnus', reason: 'correction', cause: { kind: 'operator' } });
  const corrected = applyOperatorCorrection(revoked, { source: { kind: 'operator', author: 'magnus' },
    findings: [{ id: reviewFindingId('f'), summary: 'fix', location: null }], comment: null, decidedAt: at(12) });
  const round = corrected.rounds[1];
  const decision = round?.decision;
  assert.equal(decision?.kind, 'changes-requested');
  assert.equal(decision.revision, round.subject.revision, 'new corrections record the revision');

  const legacy: Review = { ...corrected, rounds: [corrected.rounds[0], { ...round,
    decision: { ...decision, revision: null } }] };
  const repaired = applyImplementerCommand(legacy, { type: 'submit-resolution', respondedAt: at(13),
    resultingRevision: rev('b'), resolutions: [{ findingId: reviewFindingId('f'), kind: 'fixed', evidence: 'done' }] });
  assert.deepEqual(entries(mapped(repaired)), [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'unmodelled-change' },
    { kind: 'verdict', check: 'human', passed: false },
    { kind: 'repair', check: 'human' },
  ]);
  const agentWithoutRevision: Review = { ...legacy, rounds: [legacy.rounds[0], { ...round,
    decision: { ...decision, revision: null, source: undefined } }] };
  assert.equal(failure(mapped(agentWithoutRevision)), 'unmodelled-history');
});

test('history replays a stale approval before its authority ends and leaves its prior test evidence stale (PX-0081)', () => {
  const approved = decide(start(), 'approve');
  const moved = recordApprovalSuperseded(approved, { supersedingRevision: rev('b'), supersededAt: at(14), recordedBy: 'px rebase' });
  const revoked = revokeApprovedDecision(moved, 1, { revokedAt: at(15), revokedBy: 'operator', reason: 'patch changed',
    cause: { kind: 'stale-approval' } });
  const oldEvidence = gate('stale', rev('a'), rev('b'));
  const history = mapped(revoked, oldEvidence);
  assert.deepEqual(entries(history), [{ kind: 'verdict', check: 'agent', passed: true }, { kind: 'unmodelled-change' }]);
  assert.equal(history.ok && history.tests, 'not-current');
  assert.deepEqual(history.ok && history.record, { passed: [], failed: [] });
  assert.equal(revoked.rounds[0].subject, approved.rounds[0].subject);
  assert.equal(revoked.rounds[0].decision?.revision, rev('a'));
  assert.deepEqual(oldEvidence.gates[0].proof, { state: 'stale', revision: rev('a'), observedAt: at(13) });
});

test('policy verdicts require a current executor receipt even when gate rows were observed (PX-0072)', () => {
  const testsState = (gates: IntegrationGateEvidence) => {
    const history = mapped(null, gates);
    assert.ok(history.ok);
    return history.tests;
  };
  const pass = gate('pass');
  const fail = gate('fail');
  assert.deepEqual(entries(mapped(null, pass)), [testVerdict(true)]);
  assert.deepEqual(entries(mapped(null, fail)), [testVerdict(false)]);
  assert.deepEqual(mapped(null, fail), { ok: true, entries: [testVerdict(false)], record: { passed: [], failed: ['tests'] }, tests: 'failed' });
  for (const withoutReceipt of [
    gate('stale', 'other'),
    { ...gate('stale'), checkout: { kind: 'present' as const, revision: 'r', clean: false } },
    { ...pass, configured: ['e2e', 'docs'], receipt: null },
    { ...fail, receipt: null },
  ]) {
    assert.deepEqual(mapped(null, withoutReceipt), { ok: true, entries: [], record: { passed: [], failed: [] }, tests: 'not-current' });
  }
  assert.equal(testsState(gate('absent')), 'unobserved');
  assert.equal(testsState({ ...gate('absent'), gates: [] }), 'unobserved');
  assert.equal(testsState({ ...gate('absent'), configured: [] }), 'unobserved');
  // TASK-2889: an empty plan with a recorded passing run is a tests pass; without a receipt it stays unobserved.
  assert.equal(testsState({ ...gate('pass'), configured: [], gates: [] }), 'passed');
  assert.deepEqual(entries(mapped(null, { ...gate('pass'), configured: [], gates: [] })), [testVerdict(true)]);
  assert.equal(testsState({ ...gate('absent'), checkout: { kind: 'absent' } }), 'unobserved');
});

test('exact and multi-gate incident repairs clear the recorded failure (TASK-2859.08, TASK-2867.02, TASK-2867.04)', () => {
  const failed = failedReview();
  const exact = mapped(failed, null, [row('same', 'advance'), row('same', 'pass', 13)], [cp('same', 'e2e')]);
  assert.deepEqual(entries(exact), [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'tests', passed: false },
    { kind: 'repair', check: 'tests' },
  ]);
  assert.deepEqual(exact.ok && exact.record, { passed: [], failed: [] });
  assert.equal(JSON.stringify(exact), JSON.stringify(mapped(JSON.parse(JSON.stringify(failed)), null,
    [row('same', 'advance'), row('same', 'pass', 13)], [cp('same', 'e2e')])));

  const multi = [cp('wide', 'e2e'), { ...cp('wide', 'unit'), name: 'CP-10' }];
  assert.deepEqual(entries(mapped(failed, null, [row('wide', 'pass')], multi)), [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'tests', passed: false },
    { kind: 'repair', check: 'tests' },
  ]);
  const stale = mapped(failed, gate('stale', 'other'));
  assert.deepEqual(entries(stale), [{ kind: 'verdict', check: 'agent', passed: true }, testVerdict(false)]);
  assert.equal(stale.ok && stale.tests, 'not-current');
});

test('a joint agent and human repair records both repaired checks but applies the last verdict transition once (TASK-2867.04)', async () => {
  const agentFailed = recordReviewerResult(start(), { publicationId: 'agent-failure', reviewerId: 'claude',
    agentFamily: agentFamily('claude'), revision: rev('a'), decision: 'changes-requested',
    findings: [{ id: reviewFindingId('agent-finding'), summary: 'agent finding', location: null }],
    outcome: 'completed', status: 0, publishedAt: at(9) });
  const jointlyFailed = decide(agentFailed, 'request-changes', { kind: 'operator', author: 'magnus' });
  const jointlyRepaired = repair(jointlyFailed);
  const mission = fixtureMission('task-x', { repositoryId: repositoryId('repo'), review: jointlyRepaired });
  const history = await readVerificationHistory({
    store: { load: async () => ({ kind: 'found' as const, mission, version: 1 as never }) },
    gates: { readIntegrationGates: async () => gate('stale') },
    history: { loadAllByTypeForMission: async () => [] }, lifecycle: { findByMissionId: async () => [] },
    operations: { all: async () => [] },
    identity: { branchHead: () => null, changeIdentity: (revision: string) => revision },
  }, { repositoryId: repositoryId('repo'), missionId: missionId('task-x') });
  assert.deepEqual(entries(history), [
    { kind: 'verdict', check: 'agent', passed: false },
    { kind: 'verdict', check: 'human', passed: false },
    { kind: 'repair', check: 'agent' },
    { kind: 'repair', check: 'human' },
  ]);
  assert.deepEqual(history.ok && history.record, { passed: [], failed: [] });

  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.equal(parsed.ok, true);
  if (!parsed.ok) { return; }
  const repairTransitions: string[] = [];
  const transition = new Proxy(parsed.artifact.transition, { get(target, key: string) {
    if (key.startsWith('repair-')) { repairTransitions.push(key); }
    return target[key];
  } });
  const belief = deriveBelief({ ...parsed.artifact, transition }, history.ok ? history.entries : []);
  assert.equal(belief.ok, true, JSON.stringify(belief));
  assert.deepEqual(repairTransitions, ['repair-human']);
});

test('replays an integration repair before its current green proof and marks a different checkout (TASK-2874)', () => {
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const review = failedReview();
  const repairs = [row('repair', 'pass', 14)];
  const checkpoints = [cp('repair', 'e2e')];
  const facts = { identity: { branchHead: () => null, changeIdentity: (revision: string) => revision } };
  const repaired = [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'tests', passed: false },
    { kind: 'repair', check: 'tests' },
  ];
  const current = mapped(review, gate('pass', rev('c'), rev('c')), repairs, checkpoints, facts);
  assert.deepEqual(entries(current), [...repaired, { kind: 'verdict', check: 'tests', passed: true }]);
  assert.equal(current.ok && current.tests, 'passed');
  assert.equal(deriveBelief(parsed.artifact, entries(current)).ok, true);
  const different = mapped(review, gate('stale', rev('c'), rev('d')), repairs, checkpoints, facts);
  assert.deepEqual(entries(different), repaired, 'different-checkout evidence observed before repair cannot interrupt replay');
  assert.equal(different.ok && different.tests, 'not-current');
  assert.equal(deriveBelief(parsed.artifact, entries(different)).ok, true);

  const earlierRepair = [row('repair', 'pass', 12)];
  assert.deepEqual(entries(mapped(review, gate('pass', rev('c'), rev('c')), earlierRepair, checkpoints, facts)), entries(current));
  const laterMismatch = mapped(review, gate('stale', rev('c'), rev('d')), earlierRepair, checkpoints, facts);
  assert.deepEqual(entries(laterMismatch), repaired, 'a stale gate row cannot insert a history reset after repair');
  assert.equal(laterMismatch.ok && laterMismatch.tests, 'not-current');
  assert.equal(deriveBelief(parsed.artifact, entries(laterMismatch)).ok, true);
});

test('the green repair run remains current after the repaired revision gets a fresh approval (PX-0079)', () => {
  const failed = failedReview();
  const candidate = rev('d');
  const first = failed.rounds[0];
  const next: ReviewRound = { ...start().rounds[0], number: 2, startedAt: at(15),
    subject: { ...first.subject, revision: candidate }, phase: 'approved', disposition: 'APPROVED',
    decision: { kind: 'approved', revision: candidate, decidedAt: at(16), comment: null, source: { kind: 'local' } } };
  const review: Review = { ...failed, rounds: [first, next] };
  const pass = { eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: at(17),
    eventData: JSON.stringify({ round: 2, revision: candidate }) };
  const facts = { humanPasses: [pass], identity: { branchHead: () => null, changeIdentity: (revision: string) => revision } };
  const repairs = [row('repair', 'pass', 14)];
  const checkpoints = [cp('repair', 'e2e')];
  const current = mapped(review, gate('pass', candidate, candidate), repairs, checkpoints, facts);
  assert.deepEqual(current.ok && current.record, { passed: ['tests', 'agent', 'human'], failed: [] });
  const stale = mapped(review, gate('stale', rev('e'), candidate), repairs, checkpoints, facts);
  assert.ok(stale.ok);
  assert.equal(stale.record.passed.includes('tests'), false);
});

test('replays a new current test failure after an earlier test repair (PX-0077)', () => {
  const review = failedReview();
  const repairs = [row('repair', 'pass', 14)];
  const checkpoints = [cp('repair', 'e2e')];
  const candidate = rev('c');
  const evidence = gate('fail', candidate, candidate);
  const earlier = mapped(review, evidence, repairs, checkpoints);
  assert.deepEqual(earlier.ok && earlier.record, { passed: [], failed: [] },
    'a failure observed before its repair completed does not reopen that repair');

  const later = mapped(review, gate('fail', candidate, candidate, at(15)), repairs, checkpoints);
  assert.deepEqual(later.ok && later.record, { passed: [], failed: ['tests'] });
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  assert.equal(deriveBelief(parsed.artifact, entries(later)).ok, true);
});

test('uses stable change identity and marks re-scope or unmodelled revision movement (TASK-2859.08)', () => {
  const ids: Record<string, string> = { [rev('b')]: 'round-change', [rev('c')]: 'round-change' };
  const identity = { branchHead: () => null, changeIdentity: (revision: string) => ids[revision] ?? null };
  const approved = decide(start(), 'approve');
  const currentGateHistory = entries(mapped(approved, gate('pass', rev('c'), rev('c')), [], [], { identity }));
  assert.deepEqual(currentGateHistory, [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'tests', passed: true },
  ]);
  assert.deepEqual(entries(mapped(approved, gate('pass', rev('b'), rev('c')), [], [],
    { identity })), currentGateHistory);

  const first = repair(decide(start(), 'request-changes')).rounds[0];
  const stableRound = (subjectRevision: ReturnType<typeof rev>): ReviewRound => ({ ...first,
    number: 2, startedAt: at(12), subject: { ...first.subject, revision: subjectRevision }, decision: {
      kind: 'approved', revision: rev('c'), decidedAt: at(13), comment: null, source: { kind: 'local' },
    }, response: null, phase: 'approved', disposition: 'APPROVED' });
  const stableEntries = [
    { kind: 'verdict', check: 'agent', passed: false }, { kind: 'repair', check: 'agent' },
    { kind: 'verdict', check: 'agent', passed: true },
  ];
  assert.deepEqual(entries(mapped({ ...start(), rounds: [first, stableRound(rev('c'))] }, null, [], [],
    { identity })), stableEntries);
  assert.deepEqual(entries(mapped({ ...start(), rounds: [first, stableRound(rev('b'))] }, null, [], [],
    { identity })), stableEntries);

  const second: ReviewRound = { ...first, number: 2, startedAt: at(12), subject: { ...first.subject, revision: rev('b'),
    change: { ...first.subject.change, targetBranch: 'release' } }, decision: {
    kind: 'approved', revision: rev('b'), decidedAt: at(13), comment: null, source: { kind: 'local' },
  }, response: null, phase: 'approved', disposition: 'APPROVED' };
  assert.deepEqual(entries(mapped({ ...start(), rounds: [first, second] })), [
    { kind: 'verdict', check: 'agent', passed: false }, { kind: 'repair', check: 'agent' },
    { kind: 'unmodelled-change' }, { kind: 'verdict', check: 'agent', passed: true },
  ]);
});

test('current approval survives a clean rebase and drops on an identity-changing rebase (TASK-2867.04)', () => {
  const ids: Record<string, string> = { [rev('b')]: 'same-change', [rev('c')]: 'same-change', [rev('d')]: 'changed' };
  const identity = { branchHead: () => null, changeIdentity: (revision: string) => ids[revision] ?? null };
  const approved = decide(start(), 'approve');
  const standing = [{ kind: 'verdict', check: 'agent', passed: true }, { kind: 'verdict', check: 'tests', passed: true }];
  assert.deepEqual(entries(mapped(approved, gate('pass', rev('b'), rev('c')), [], [],
    { identity })), standing, 'the clean rebase carried the judged revision');
  const changed = mapped(approved, gate('stale', rev('b'), rev('d')), [], [],
    { identity });
  assert.deepEqual(entries(changed), [{ kind: 'verdict', check: 'agent', passed: true }],
    'the approval remains in history after the checkout loses coverage');
  assert.deepEqual(changed.ok && changed.record, { passed: [], failed: [] });
  const [round] = approved.rounds;
  const switched: typeof approved = { ...approved, rounds: [{ ...round, implementer: agentFamily('codex'), reviewer: agentFamily('custom') }] };
  assert.deepEqual(entries(mapped(switched, null, [], [], { identity })), entries(mapped(approved, null, [], [], { identity })));
});

test('policy replays each original pass once after equivalent movement (TASK-2883.02)', () => {
  const reviewed = rev('a');
  const rebased = rev('b');
  const bumped = rev('c');
  const edited = rev('d');
  const review = decide(start(), 'approve');
  const identity = {
    branchHead: () => null,
    changeIdentity: (revision: string, _target: string, options?: { ignoreTrailingBookkeeping?: boolean }) =>
      revision === rebased || (revision === bumped && options?.ignoreTrailingBookkeeping) ? reviewed : revision,
    sameReviewedChange: (from: string, to: string) => from === reviewed && to === bumped,
  };
  const tests = gate('pass', reviewed, bumped, at(13), 'original-run');
  const facts = {
    scope: runScope, identity,
    humanPasses: [{ eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: at(11),
      eventData: JSON.stringify({ ...runScope, round: 1, revision: reviewed }) }],
    testsRuns: [{ id: 'original-run', changeIdentity: reviewed, startedAt: Date.parse(at(12)),
      settledAt: Date.parse(at(13)), passed: true }],
  };
  const originalSources = structuredClone({ review, tests, humanPasses: facts.humanPasses, testsRuns: facts.testsRuns });
  const replay = () => mapped(review, tests, [], [], facts);
  const current = replay();
  assert.ok(current.ok);
  assert.equal(current.tests, 'passed');
  assert.deepEqual(current.record, { passed: ['tests', 'agent', 'human'], failed: [] });
  assert.deepEqual(current.entries, [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'human', passed: true },
    testVerdict(true),
  ]);
  assert.deepEqual(replay(), current);
  assert.deepEqual({ review, tests, humanPasses: facts.humanPasses, testsRuns: facts.testsRuns }, originalSources);

  const retry = mapped(review, gate('fail', bumped, bumped, at(15), 'newer-run'), [], [], facts);
  assert.ok(retry.ok);
  assert.equal(retry.tests, 'failed');
  assert.deepEqual(retry.record, { passed: ['agent', 'human'], failed: ['tests'] });

  const changed = mapped(review, gate('stale', reviewed, edited), [], [], facts);
  assert.ok(changed.ok);
  assert.equal(changed.tests, 'not-current');
  assert.deepEqual(changed.record, { passed: [], failed: [] });
});

test('policy admits original round and receipt through completed lineage, with current verdict and scope checks (TASK-2879)', () => {
  const review = decide(start(), 'approve');
  const [round] = review.rounds;
  const { sourceBranch } = round.subject.change;
  const [judged, waypoint, candidate] = [rev('a'), rev('b'), rev('c')];
  const superseded = recordApprovalSuperseded(review, { supersedingRevision: waypoint, supersededAt: at(15), recordedBy: 'px rebase' });
  const identity = {
    branchHead: () => candidate,
    changeIdentity: (revision: string) => revision,
    sameReviewedChange: (from: string, to: string, _target: string, source?: string) =>
      from === judged && to === candidate && source === sourceBranch,
    completedRebaseCovers: (from: string, to: string, source: string, through?: string) =>
      from === judged && to === candidate && source === sourceBranch && through === waypoint,
  };
  const human = { eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: at(11),
    eventData: JSON.stringify({ ...runScope, round: 1, revision: judged }) };
  const tested = gate('pass', judged, candidate, at(13), 'original');
  const facts = { scope: runScope, identity, humanPasses: [human] };
  const replay = mapped(superseded, tested, [], [], facts);
  assert.ok(replay.ok);
  assert.deepEqual(replay.record, { passed: ['tests', 'agent', 'human'], failed: [] });
  assert.deepEqual(replay.entries.filter(entry => entry.kind === 'verdict' && entry.check === 'tests'), [testVerdict(true)]);

  const archivedRun = { id: 'original', changeIdentity: candidate, startedAt: Date.parse(at(12)), settledAt: Date.parse(at(13)), passed: true };
  const missing = mapped(superseded, { ...tested, receipt: null }, [], [], { ...facts, testsRuns: [archivedRun] });
  assert.ok(missing.ok);
  assert.deepEqual(missing.record.passed, ['agent', 'human']);
  assert.equal(missing.tests, 'not-current');
  const failed = mapped(superseded, gate('fail', candidate, candidate, at(16), 'retry'), [], [], { ...facts, testsRuns: [archivedRun] });
  assert.ok(failed.ok);
  assert.equal(failed.tests, 'failed');
  assert.deepEqual(failed.record, { passed: ['agent', 'human'], failed: ['tests'] });

  const foreign = mapped(superseded, tested, [], [], { ...facts, humanPasses: [{ ...human,
    eventData: JSON.stringify({ ...runScope, repositoryId: 'other', round: 1, revision: judged }) }, { ...human,
    eventData: JSON.stringify({ ...runScope, round: 2, revision: judged }) }] });
  assert.ok(foreign.ok);
  assert.deepEqual(foreign.record.passed, ['tests', 'agent']);
  const withdrawn = revokeApprovedDecision(superseded, 1, { revokedAt: at(16), revokedBy: 'operator', reason: 'withdrawn' });
  const afterWithdrawal = mapped(withdrawn, tested, [], [], facts);
  assert.ok(afterWithdrawal.ok);
  assert.deepEqual(afterWithdrawal.record.passed, ['tests']);
  const withoutWaypoint = mapped(superseded, tested, [], [], { ...facts, identity: { ...identity, completedRebaseCovers: () => false } });
  assert.ok(withoutWaypoint.ok);
  assert.deepEqual(withoutWaypoint.record.passed, ['tests', 'human']);
  const missingCheckout = mapped(superseded, { checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }, [], [], facts);
  assert.ok(missingCheckout.ok);
  assert.deepEqual(missingCheckout.record.passed, []);
});

test('declared-gates returns reset history and malformed facts fall back with typed reasons (TASK-2859.08)', () => {
  const lane = { repositoryId: 'repo', missionId: 'task-x', fromStatus: 'review', toStatus: 'active',
    trigger: 'request-changes', agent: 'codex', occurredAt: at(12), idempotencyKey: 'return',
    returnIdentity: { stage: 'declared-gates' as const, operationId: 'op', operationGeneration: 1 } };
  assert.deepEqual(entries(mapped(null, null, [], [], { lifecycle: [lane] })), [{ kind: 'unmodelled-change' }]);
  assert.equal(failure(mapped(null, null, [{ ...row('x', 'pass'), eventData: '{' }])), 'invalid');
});

test('a repaired declared check does not certify its original integration test run (PX-0077)', () => {
  const returnIdentity = { stage: 'declared-gates' as const, operationId: 'recovery', operationGeneration: 1 };
  const lane = { repositoryId: 'repo', missionId: 'task-x', fromStatus: 'review', toStatus: 'active',
    trigger: 'rebound-to-active', agent: 'codex', occurredAt: at(12), idempotencyKey: 'return', returnIdentity };
  const rescue = row('same', 'rescue', 13);
  const history = mapped(failedReview(), null,
    [{ ...rescue, eventData: JSON.stringify({ ...JSON.parse(rescue.eventData), returnIdentity }) }],
    [cp('same', 'e2e')], { lifecycle: [lane] });

  assert.deepEqual(entries(history), [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'tests', passed: false },
    { kind: 'unmodelled-change' },
  ]);
  assert.deepEqual(history.ok && history.record, { passed: [], failed: [] });
});

test('replays the next review when a declared-gate recovery interrupted a human repair (PX-0077)', () => {
  const human = decide(start(), 'request-changes', { kind: 'operator', author: 'magnus' });
  const repaired = repair(human);
  const review = renewed(repaired, 'changes-requested', rev('b'));
  const lane = { repositoryId: 'repo', missionId: 'task-x', fromStatus: 'review', toStatus: 'active',
    trigger: 'rebound-to-active', agent: 'codex', occurredAt: '2026-08-04T10:30:00Z', idempotencyKey: 'return',
    returnIdentity: { stage: 'declared-gates' as const, operationId: 'recovery', operationGeneration: 1 } };
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const history = entries(mapped(review, null, [], [], { lifecycle: [lane] }));
  const belief = deriveBelief(parsed.artifact, history);
  assert.equal(belief.ok, true, JSON.stringify(belief));
  assert.deepEqual(history, [
    { kind: 'verdict', check: 'human', passed: false },
    { kind: 'unmodelled-change' },
    { kind: 'verdict', check: 'agent', passed: false },
  ]);
});

test('keeps the human repair and next review when a stale gate row has no receipt (PX-0077)', () => {
  const human = decide(start(), 'request-changes', { kind: 'operator', author: 'magnus' });
  const review = renewed(repair(human), 'changes-requested', rev('b'));
  const gates = gate('stale', 'other', 'r', '2026-08-04T10:30:00Z');
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const history = entries(mapped(review, gates));
  const belief = deriveBelief(parsed.artifact, history);
  assert.equal(belief.ok, true, JSON.stringify(belief));
  assert.deepEqual(history, [
    { kind: 'verdict', check: 'human', passed: false },
    { kind: 'repair', check: 'human' },
    { kind: 'verdict', check: 'agent', passed: false },
  ]);
});

test('typed read uses every existing owner once and does not mutate existing statistics (TASK-2859.08)', async () => {
  const mission = fixtureMission('task-x', { repositoryId: repositoryId('repo'), review: failedReview(), checkpoints: [cp('read', 'e2e')] });
  const calls: string[] = [];
  const statistics = { rounds: 7, sendBacks: 2 };
  const ports = {
    store: { load: async () => { calls.push('review'); return { kind: 'found' as const, mission, version: 1 as never }; } },
    gates: { readIntegrationGates: async () => { calls.push('gates'); return gate('stale'); } },
    history: { loadAllByTypeForMission: async (type: string) => { calls.push(type); return type === 'rebound.repair' ? [row('read', 'pass')] : []; } },
    lifecycle: { findByMissionId: async () => { calls.push('lifecycle'); return []; } },
    operations: { all: async () => { calls.push('operations'); return []; } },
    identity: { beginRead: () => calls.push('identity'), branchHead: () => null, changeIdentity: () => null },
  };
  const scope = { repositoryId: repositoryId('repo'), missionId: missionId('task-x') };
  const before = JSON.stringify(statistics);
  const first = JSON.stringify(await readVerificationHistory(ports, scope));
  assert.equal(JSON.stringify(await readVerificationHistory(ports, scope)), first);
  assert.deepEqual(calls, [
    'review', 'identity', 'gates', 'rebound.repair', 'flow.rebase', 'lifecycle', 'operations', HUMAN_REVIEW_PASS_EVENT,
    REVIEW_START_DECISION_EVENT, REVIEW_START_OUTCOME_EVENT,
    'review', 'identity', 'gates', 'rebound.repair', 'flow.rebase', 'lifecycle', 'operations', HUMAN_REVIEW_PASS_EVENT,
    REVIEW_START_DECISION_EVENT, REVIEW_START_OUTCOME_EVENT,
  ]);
  assert.equal(JSON.stringify(statistics), before);
  const missing = await readVerificationHistory({ ...ports, store: { load: async () => ({ kind: 'missing' as const }) } }, scope);
  assert.equal(missing.ok ? null : missing.failure.kind, 'unavailable');
});

// The completed repair operation, plus the rebase measurement written under
// the generation its write fence declared, is the persisted repair history that broke px-0077: the
// measurement joins only through that generation, and a half-identity leaves the history unmodelled.
test('persisted repair history joins its operation so the policy can still select (PX-0077)', async () => {
  const operation: WorkflowOperation = {
    id: 'repair-owner', repositoryId: repositoryId('repo'), missionId: missionId('task-x'),
    requestKey: 'repair-one', command: 'active:execute', generation: 1, phase: 'completed', providerStarted: true,
    agent: 'codex', reviewer: null, originalStatus: 'active', previousAssignee: null, owner: null,
    createdAt: at(10), updatedAt: at(13), reason: null };
  const rebaseRow = (generation: number | null) => ({ eventType: 'flow.rebase', createdAt: at(11),
    eventData: JSON.stringify({ id: 'rb-1', repositoryId: 'repo', missionId: 'task-x', operationId: 'repair-owner',
      generation, sourceId: `repair-owner:${generation}`, stage: 'direct-rebase', attempt: 1, outcome: 'clean',
      baseBranch: 'main', revisionBefore: 'a', revisionAfter: 'b', conflicts: [], occurredAt: at(11) }) });
  const ports = (generation: number | null) => ({
    store: { load: async () => ({ kind: 'found' as const,
      mission: fixtureMission('task-x', { repositoryId: repositoryId('repo'), review: failedReview(), checkpoints: [cp('read', 'e2e')] }), version: 1 as never }) },
    gates: { readIntegrationGates: async () => gate('stale') },
    history: { loadAllByTypeForMission: async (type: string) => type === 'rebound.repair' ? [row('read', 'pass')]
      : type === 'flow.rebase' ? [rebaseRow(generation)] : [] },
    lifecycle: { findByMissionId: async () => [] }, operations: { all: async () => [operation] },
    identity: { branchHead: () => null, changeIdentity: (revision: string) => revision },
  });
  const scope = { repositoryId: repositoryId('repo'), missionId: missionId('task-x') };
  const joined = await readVerificationHistory(ports(1), scope);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.equal(parsed.ok, true);
  const belief = joined.ok && parsed.ok ? deriveBelief(parsed.artifact, joined.entries) : null;
  assert.equal(belief?.ok, true, 'the repair history replays into a belief the policy can act on');
  assert.equal(observedRebases({ ...scope, history: [rebaseRow(1)], operations: [operation] },
    new Set())[0]?.operationId, operation.id);
  for (const generation of [null, 2]) {
    const broken = await readVerificationHistory(ports(generation), scope);
    assert.equal(broken.ok ? null : broken.failure.kind, 'unmodelled-history');
    assert.match(broken.ok ? '' : broken.failure.message, /Rebase workflow join missing for task-x/);
  }
});

function rebuttal(review: Review, resultingRevision = rev('a')): Review {
  return applyImplementerCommand(review, { type: 'submit-resolution', respondedAt: at(11), resultingRevision,
    resolutions: [{ findingId: reviewFindingId('f'), kind: 'disputed', rationale: 'the code is correct' }] });
}

function renewed(review: Review, verdict: 'approved' | 'changes-requested' | null, revision = rev('a')): Review {
  const [first] = review.rounds;
  const decision = verdict === 'approved'
    ? { kind: 'approved' as const, revision, decidedAt: at(13), comment: null, source: { kind: 'local' as const } }
    : verdict === 'changes-requested'
      ? { kind: 'changes-requested' as const, revision, decidedAt: at(13), comment: null,
        findings: [{ id: reviewFindingId('g'), summary: 'still wrong', location: null }] }
      : null;
  return { ...review, rounds: [first, { ...first, number: 2, startedAt: at(12), subject: { ...first.subject, revision },
    decision, response: null, phase: decision ? 'pending-approval' : 'reviewing', disposition: null }] } as Review;
}

test('maps a rebuttal with no new commit and the renewed verdict on the same revision (TASK-2867.03)', () => {
  const rebutted = rebuttal(decide(start(), 'request-changes'));
  const sent = { kind: 'verdict', check: 'agent', passed: false }, repaired = { kind: 'repair', check: 'agent' };
  assert.deepEqual(entries(mapped(renewed(rebutted, 'approved'))), [sent, repaired, { kind: 'verdict', check: 'agent', passed: true }]);
  assert.deepEqual(entries(mapped(renewed(rebutted, 'changes-requested'))), [sent, repaired, sent]);
  assert.deepEqual(entries(mapped(renewed(rebutted, null))), [sent, repaired],
    'a renewed review that has no verdict yet is left unknown, not fabricated');
  assert.deepEqual(entries(mapped(rebutted)), [sent, repaired]);
});

test('a rebuttal followed by a review of another revision stays an unmodelled change (TASK-2867.03)', () => {
  const rebutted = rebuttal(decide(start(), 'request-changes'));
  assert.deepEqual(entries(mapped(renewed(rebutted, 'approved', rev('b')))), [
    { kind: 'verdict', check: 'agent', passed: false }, { kind: 'repair', check: 'agent' },
    { kind: 'unmodelled-change' }, { kind: 'verdict', check: 'agent', passed: true },
  ]);
});

test('a synthetic rebuttal sequence read through the typed history owner reaches the belief without fabricating a verdict (TASK-2867.03)', async () => {
  const rebutted = rebuttal(decide(start(), 'request-changes'));
  const readBelief = async (review: Review) => {
    const ports = {
      store: { load: async () => ({ kind: 'found' as const, mission: fixtureMission('task-x', { repositoryId: repositoryId('repo'), review }), version: 1 as never }) },
      gates: { readIntegrationGates: async () => gate('stale', rev('0'), rev('a')) }, history: { loadAllByTypeForMission: async () => [] },
      lifecycle: { findByMissionId: async () => [] }, operations: { all: async () => [] },
      identity: { branchHead: () => null, changeIdentity: (revision: string) => revision },
    };
    const history = await readVerificationHistory(ports, { repositoryId: repositoryId('repo'), missionId: missionId('task-x') });
    assert.equal(history.ok, true, JSON.stringify(history));
    const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
    assert.equal(parsed.ok, true);
    const belief = history.ok && parsed.ok ? deriveBelief(parsed.artifact, history.entries) : null;
    assert.equal(belief?.ok, true, 'the rebuttal sequence replays into a belief');
    return history.ok ? history.record : null;
  };
  assert.deepEqual(await readBelief(renewed(rebutted, 'approved')), { passed: ['agent'], failed: [] });
  assert.deepEqual(await readBelief(renewed(rebutted, null)), { passed: [], failed: [] }, 'the unrenewed verdict stays unknown');
  assert.deepEqual(await readBelief(renewed(rebutted, 'changes-requested')), { passed: [], failed: ['agent'] });
});
