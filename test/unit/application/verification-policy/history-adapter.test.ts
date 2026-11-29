import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveBelief } from '../../../../src/application/verification-policy/belief.js';
import { recommend } from '../../../../src/application/verification-policy/recommend.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { syntheticPolicyArtifactV2 } from './policy-artifact.fixture.js';
import { adaptVerificationHistory, readVerificationHistory,
  type VerificationHistoryFacts } from '../../../../src/application/verification-policy/history-adapter.js';
import { applyImplementerCommand, applyReviewerCommand, changeRevision, recordReviewerResult,
  reviewFindingId, invalidateBlocker, revokeApprovedDecision, type Review,
  type ReviewRound } from '../../../../src/domain/review.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { applyOperatorCorrection } from '../../../../src/domain/operator-review-correction.js';
import { missionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import type { WorkflowOperation } from '../../../../src/domain/workflow-operation.js';
import { fixtureMission, pendingReview } from '../../../fixtures/mission-builders.js';
import type { IntegrationGateEvidence } from '../../../../src/application/ports/gate-evidence.js';
import type { CheckpointData } from '../../../../src/domain/checkpoint.js';
import { HUMAN_REVIEW_PASS_EVENT } from '../../../../src/application/ports/verification-policy.js';
import type { RebaseMeasurement } from '../../../../src/application/projections/verification-observation-reader.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';
import { createPolicyArtifactLoader } from '../../../../src/adapters/config/verification-policy.js';
import { REVIEW_START_DECISION_EVENT, selectPolicyAction } from '../../../../src/application/verification-policy/review-start-decision.js';
import { REVIEW_START_OUTCOME_EVENT } from '../../../../src/application/verification-policy/review-start-outcome.js';
import { OperationalHistoryService } from '../../../../src/application/services/operational-history-service.js';
import { inMemoryOperationalHistory } from '../../../fixtures/operational-history.js';
import { passingIntegrationReceiptApplies } from '../../../../src/domain/integration-validation-policy.js';

const at = (hour: number) => `2026-08-04T${String(hour).padStart(2, '0')}:00:00Z`;
const rev = (value: string) => changeRevision(value.padEnd(40, '0'));
const entries = (value: ReturnType<typeof adaptVerificationHistory>) => {
  assert.equal(value.ok, true, JSON.stringify(value));
  return value.ok ? value.entries : [];
};
const failure = (value: ReturnType<typeof adaptVerificationHistory>) => {
  assert.equal(value.ok, false, JSON.stringify(value));
  return value.ok ? null : value.failure.kind;
};

function start(): Review {
  const review = pendingReview('task-x', at(9));
  return { ...review, rounds: [{ ...review.rounds[0], subject: {
    ...review.rounds[0].subject, revision: rev('a'), baseline: rev('0'),
  } }] } as Review;
}

function decide(review: Review, kind: 'approve' | 'request-changes',
  source?: { kind: 'operator'; author: string }, revision = rev('a')): Review {
  return applyReviewerCommand(review, kind === 'approve'
    ? { type: kind, decidedAt: at(10), revision, comment: null, source: { kind: 'local' } }
    : { type: kind, decidedAt: at(10), revision, comment: null,
      findings: [{ id: reviewFindingId('f'), summary: 'fix', location: null }], ...source && { source } });
}

function repair(review: Review): Review {
  return applyImplementerCommand(review, { type: 'submit-resolution', respondedAt: at(11), resultingRevision: rev('b'),
    resolutions: [{ findingId: reviewFindingId('f'), kind: 'fixed', evidence: 'done' }] });
}

const row = (id: string, outcome: string, hour = 12) => ({ eventType: 'rebound.repair', createdAt: at(hour),
  eventData: JSON.stringify({ occurrenceId: id, reasonKind: 'gate-failure', area: 'integration gates', outcome }) });
const cp = (id: string, gateKey: string): CheckpointData => ({ missionId: missionId('task-x'), name: 'CP-9', goalCheck: [],
  nextActionText: 'repair', repair: { incidentId: id, gateKey, command: 'npm test', authorizedGates: [],
    authorizedCriteria: [], attempt: 1, evidenceRecorded: true, verified: true } });

function failedReview(): Review {
  const cause = { kind: 'integration-gate-failure' as const, gate: 'e2e' };
  return revokeApprovedDecision(decide(start(), 'approve'), 1,
    { revokedAt: at(11), revokedBy: 'workflow', reason: 'gate', cause });
}

function gate(state: 'pass' | 'fail' | 'stale', revision = 'r', checkoutRevision = 'r', observedAt = at(13)): IntegrationGateEvidence {
  return { checkout: { kind: 'present', revision: checkoutRevision, clean: true }, configured: ['e2e'], running: null,
    gates: [{ key: 'e2e', proof: state === 'pass' ? { state: 'current', revision, observedAt }
      : { state: state === 'stale' ? 'stale' : 'absent', ...(state === 'stale' ? { revision: 'old', observedAt: at(8) } : {}) } as never,
    failure: state === 'fail' ? { state: 'current', revision, observedAt, exitCode: 1 } : null }] };
}

const mapped = (review: Review | null, gates: IntegrationGateEvidence | null = null,
  rows = [] as ReturnType<typeof row>[], checkpoints = [] as CheckpointData[], facts: VerificationHistoryFacts = {}) =>
  adaptVerificationHistory(review, gates, rows, checkpoints, facts);

const runScope = { repositoryId: repositoryId('repo'), missionId: missionId('task-x') };
const testVerdict = (passed: boolean) => ({ kind: 'verdict', check: 'tests', passed } as const);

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
  const mission = fixtureMission(runScope.missionId, { review });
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
  const observeSnapshot = (sequence: number, state: 'pass' | 'fail') => setSnapshot({ ...gate(state, revision, revision, at(14 + sequence)),
    run: { id: `run-${sequence}`, status: state === 'pass' ? 'passed' : 'failed' } });
  return { appended, readHistory, select, addRun, revision, setSnapshot, observeSnapshot, loadPolicy };
}

const testsVerdicts = (value: Awaited<ReturnType<typeof readVerificationHistory>>) =>
  entries(value).filter(entry => entry.kind === 'verdict' && entry.check === 'tests');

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

  fixture.setSnapshot({ ...gate('fail', fixture.revision, fixture.revision), run: { id: 'run-5', status: 'cancelled' } });
  assert.deepEqual(testsVerdicts(await fixture.readHistory()), testsVerdicts(first), 'a cancelled snapshot adds no verdict');
  fixture.setSnapshot({ ...gate('fail', fixture.revision, fixture.revision), run: { id: 'run-4', status: 'running' } });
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
  const green = { ...gate('pass', revision, revision), run: { id: 'run-3', status: 'passed' as const } };
  fixture.setSnapshot({ ...green, configured: ['e2e', 'types'] });
  const partial = await fixture.readHistory();
  assert.ok(partial.ok);
  assert.equal(partial.tests, 'unobserved');

  fixture.setSnapshot(green);
  const complete = await fixture.readHistory();
  assert.ok(complete.ok);
  assert.equal(complete.tests, 'passed');
  assert.deepEqual(testsVerdicts(complete), [testVerdict(false), testVerdict(false), testVerdict(true)]);
  const configured = [{ key: 'e2e', command: 'test -f feature' }];
  const receipt = { gateRunId: green.run.id, revision, status: green.run.status, current: true, carried: null, gates: configured };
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

test('a recorded tests failure shares the revocation evidence and keeps repair before the green result (TASK-2877.02)', () => {
  const revision = rev('a');
  const time = (hour: number) => Date.parse(at(hour));
  const history = mapped(failedReview(), { ...gate('pass', revision, revision), run: { id: 'green', status: 'passed' } },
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

test('a settled green run during a rejected review leaves the repair and later round visible (TASK-2877.02 F1)', () => {
  const time = (hour: number) => Date.parse(at(hour));
  const reviewed = rev('a'), repaired = rev('b');
  const review = renewed(repair(decide(start(), 'request-changes')), 'approved', repaired);
  const history = mapped(review, { ...gate('pass', repaired, repaired), run: { id: 'after-repair', status: 'passed' } }, [], [], {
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
  const failed = mapped(review, { ...gate('fail', revision, revision), run: { id: 'retry', status: 'failed' } }, [], [], facts);
  assert.deepEqual(entries(failed), [testVerdict(false), testVerdict(false)]);

  const green = mapped(review, { ...gate('pass', revision, revision), run: { id: 'green', status: 'passed' } }, [], [], {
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

test('a settled failure anchors a repair completed before approval revocation (PX-0082.04)', () => {
  const time = (hour: number) => Date.parse(at(hour));
  const reviewed = rev('a'), repaired = rev('b');
  const revoked = revokeApprovedDecision(decide(start(), 'approve'), 1, {
    revokedAt: at(15), revokedBy: 'workflow', reason: 'gate', cause: { kind: 'integration-gate-failure', gate: 'e2e' },
  });
  const history = mapped(revoked, gate('pass', repaired, repaired, at(13)), [row('repair', 'pass', 14)], [cp('repair', 'e2e')], {
    identity: { branchHead: () => null, changeIdentity: head => head },
    testsRuns: [{ id: 'red', changeIdentity: reviewed, startedAt: time(10), settledAt: time(11), passed: false }],
  });
  assert.deepEqual(entries(history), [
    { kind: 'verdict', check: 'agent', passed: true }, testVerdict(false), { kind: 'repair', check: 'tests' }, testVerdict(true),
  ]);
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  assert.equal(deriveBelief(parsed.artifact, entries(history)).ok, true);
});

test('only a human pass covering the current review round and revision can complete the POMDP record (PX-0079)', () => {
  const review = decide(start(), 'approve');
  const evidence = gate('pass', rev('a'), rev('a'));
  const pass = { eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: at(12),
    eventData: JSON.stringify({ round: 1, revision: rev('a') }) };
  const current = mapped(review, evidence, [], [], { humanPasses: [pass] });
  assert.ok(current.ok);
  assert.deepEqual(current.record, { passed: ['tests', 'agent', 'human'], failed: [] });
  const stale = mapped(review, gate('pass', rev('b'), rev('b')), [], [], { humanPasses: [pass] });
  assert.ok(stale.ok);
  assert.equal(stale.record.passed.includes('human'), false);
  const red = mapped(review, gate('fail', rev('a'), rev('a')), [], [], { humanPasses: [pass] });
  assert.ok(red.ok);
  assert.deepEqual(red.record.failed, ['tests']);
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
  const receipt = gate('pass', rev('a'));
  const oldEvidence: IntegrationGateEvidence = { ...receipt, checkout: { kind: 'present', revision: rev('b'), clean: true },
    gates: receipt.gates.map(item => ({ ...item, proof: { state: 'stale', revision: rev('a'), observedAt: at(13) } })) };
  const history = mapped(revoked, oldEvidence);
  assert.deepEqual(entries(history), [{ kind: 'verdict', check: 'agent', passed: true }, { kind: 'unmodelled-change' }]);
  assert.equal(history.ok && history.tests, 'not-current');
  assert.deepEqual(history.ok && history.record, { passed: [], failed: [] });
  assert.equal(revoked.rounds[0].subject, approved.rounds[0].subject);
  assert.equal(revoked.rounds[0].decision?.revision, rev('a'));
  assert.deepEqual(oldEvidence.gates[0].proof, { state: 'stale', revision: rev('a'), observedAt: at(13) });
});

test('maps landing failure and its verdict record, while exact and multi-gate repairs clear that record (TASK-2859.08, TASK-2867.02, TASK-2867.04)', () => {
  assert.deepEqual(entries(mapped(null, gate('pass'))), [{ kind: 'verdict', check: 'tests', passed: true }]);
  assert.deepEqual(mapped(null, gate('stale')), { ok: true, entries: [], record: { passed: [], failed: [] }, tests: 'not-current' });
  assert.deepEqual(entries(mapped(null, gate('pass', 'other'))), [{ kind: 'unmodelled-change' }]);
  const testsState = (gates: IntegrationGateEvidence | null) => { const value = mapped(null, gates); return value.ok ? value.tests : value.failure.kind; };
  assert.equal(testsState(gate('pass')), 'passed');
  assert.equal(testsState(gate('fail')), 'failed');
  assert.equal(testsState(gate('pass', 'other')), 'not-current', 'a changed-identity pass is not current');
  assert.equal(testsState({ ...gate('pass'), checkout: { kind: 'present', revision: 'r', clean: false },
    gates: [{ ...gate('stale').gates[0], proof: { state: 'stale', revision: 'r', observedAt: at(8) } }] }), 'not-current', 'same-revision stale inputs are not current');
  assert.equal(testsState(gate('none' as never)), 'unobserved', 'a configured gate with no run or receipt is no pass (PX-0072)');
  assert.equal(testsState({ ...gate('pass'), gates: [] }), 'unobserved', 'a configured gate with no recorded outcome is no pass');
  const gateRow = (key: string, proof: IntegrationGateEvidence['gates'][number]['proof'], failed?: { revision: string; observedAt: string }) =>
    ({ key, proof, failure: failed ? { state: 'current' as const, exitCode: 1, ...failed } : null });
  const two = (...gates: IntegrationGateEvidence['gates'][number][]): IntegrationGateEvidence => ({ ...gate('pass'), configured: ['e2e', 'docs'], gates });
  const current = (revision: string, observedAt = at(10)) => ({ state: 'current' as const, revision, observedAt });
  assert.equal(testsState(two(gateRow('e2e', { state: 'absent' }, { revision: 'r', observedAt: at(10) }), gateRow('docs', current('other')))), 'failed',
    'a matching durable failure outranks another gate whose evidence covers a different identity');
  assert.equal(testsState({ ...gate('pass'), gates: [gateRow('e2e', current('r', at(10)), { revision: 'other', observedAt: at(11) })] }), 'passed',
    'a newer failure from another identity cannot discard a current pass');
  assert.equal(testsState({ ...gate('pass'), gates: [gateRow('e2e', current('other', at(10)), { revision: 'r', observedAt: at(11) })] }), 'failed',
    'a matching failure still reports when the pass belongs to another identity');
  const partial = (state: 'pass' | 'fail' | 'stale') => ({ ...gate(state), configured: ['e2e', 'docs'] });
  assert.equal(testsState(partial('fail')), 'failed', 'a durable failure still counts when another configured gate has no row');
  assert.equal(testsState(partial('stale')), 'not-current', 'stale evidence still counts when another configured gate has no row');
  assert.equal(testsState(partial('pass')), 'unobserved', 'a pass for one of two configured gates is no pass');
  assert.equal(testsState({ ...gate('pass'), configured: [] }), 'unobserved');
  assert.equal(testsState({ ...gate('pass'), checkout: { kind: 'absent' } }), 'unobserved');

  const pending = mapped(null, gate('fail'));
  assert.deepEqual(pending.ok && pending.record, { passed: [], failed: ['tests'] });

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
  assert.deepEqual(entries(mapped(failed, gate('pass', 'other'), [], [],
    { identity: { branchHead: () => null, changeIdentity: revision => revision } })), [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'tests', passed: false },
    { kind: 'unmodelled-change' },
  ]);
});

test('a joint agent and human repair records both repaired checks but applies the last verdict transition once (TASK-2867.04)', async () => {
  const agentFailed = recordReviewerResult(start(), { publicationId: 'agent-failure', reviewerId: 'claude',
    agentFamily: agentFamily('claude'), revision: rev('a'), decision: 'changes-requested',
    findings: [{ id: reviewFindingId('agent-finding'), summary: 'agent finding', location: null }],
    outcome: 'completed', status: 0, publishedAt: at(9) });
  const jointlyFailed = decide(agentFailed, 'request-changes', { kind: 'operator', author: 'magnus' });
  const jointlyRepaired = repair(jointlyFailed);
  const mission = fixtureMission('task-x', { review: jointlyRepaired });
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
  const different = mapped(review, gate('pass', rev('c'), rev('d')), repairs, checkpoints, facts);
  assert.deepEqual(entries(different), repaired, 'different-checkout evidence observed before repair cannot interrupt replay');
  assert.equal(different.ok && different.tests, 'not-current');
  assert.equal(deriveBelief(parsed.artifact, entries(different)).ok, true);

  const earlierRepair = [row('repair', 'pass', 12)];
  assert.deepEqual(entries(mapped(review, gate('pass', rev('c'), rev('c')), earlierRepair, checkpoints, facts)), entries(current));
  const laterMismatch = mapped(review, gate('pass', rev('c'), rev('d')), earlierRepair, checkpoints, facts);
  assert.deepEqual(entries(laterMismatch), [...repaired, { kind: 'unmodelled-change' }]);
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
  const stale = mapped(review, gate('pass', rev('e'), candidate), repairs, checkpoints, facts);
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

  const failure = { ...evidence.gates[0].failure!, observedAt: at(15) };
  const later = mapped(review, { ...evidence, gates: [{ ...evidence.gates[0], failure }] }, repairs, checkpoints);
  assert.deepEqual(later.ok && later.record, { passed: [], failed: ['tests'] });
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  assert.equal(deriveBelief(parsed.artifact, entries(later)).ok, true);
});

function rebase(outcome: RebaseMeasurement['outcome'], before: string | null, after: string | null, id = 'rb'): RebaseMeasurement {
  return { id, repositoryId: 'repo', missionId: 'task-x', operationId: 'op', generation: 1, sourceId: id,
    stage: 'direct-rebase', attempt: 1, outcome, baseBranch: 'main', revisionBefore: before, revisionAfter: after,
    conflicts: [], occurredAt: at(12) };
}

test('uses stable change identity for rebases and marks re-scope or unmodelled revision movement (TASK-2859.08)', () => {
  const ids: Record<string, string> = { before: 'same', clean: 'same', changed: 'different',
    [rev('b')]: 'round-change', [rev('c')]: 'round-change' };
  const identity = { branchHead: () => null, changeIdentity: (revision: string) => ids[revision] ?? null };
  assert.deepEqual(entries(mapped(null, null, [], [],
    { identity, rebases: [rebase('clean', 'before', 'clean')] })), []);
  // Rebases are outside the model (PX-0074.01): even one that changed the patch leaves the judged state as it was.
  assert.deepEqual(entries(mapped(null, null, [], [],
    { identity, rebases: [rebase('resolved', 'before', 'changed')] })), []);
  assert.deepEqual(entries(mapped(null, null, [], [],
    { identity, rebases: [rebase('clean', 'missing', 'clean')] })), []);
  const approved = decide(start(), 'approve');
  const currentGateHistory = entries(mapped(approved, gate('pass', rev('c'), rev('c')), [], [], { identity }));
  assert.deepEqual(currentGateHistory, [
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'tests', passed: true },
  ]);
  assert.deepEqual(entries(mapped(approved, gate('pass', rev('b'), rev('c')), [], [],
    { identity, rebases: [rebase('clean', rev('b'), rev('c'))] })), currentGateHistory);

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
    { identity, rebases: [rebase('clean', rev('b'), rev('c'))] })), standing, 'the clean rebase carried the judged revision');
  const changed = mapped(approved, gate('pass', rev('b'), rev('d')), [], [],
    { identity, rebases: [rebase('resolved', rev('b'), rev('d'))] });
  assert.deepEqual(entries(changed),
    [{ kind: 'verdict', check: 'agent', passed: true }, { kind: 'unmodelled-change' }],
    'an identity-changing rebase invalidates the approval and gate result');
  assert.deepEqual(changed.ok && changed.record, { passed: [], failed: [] });
  // An agent that left the rebase unfinished and completed it by hand: the next rebase observation starts from the head it left.
  const unfinished = [{ ...rebase('failed', rev('b'), rev('b'), 'run-1'), occurredAt: at(11) },
    { ...rebase('no-op', rev('c'), rev('c'), 'run-2'), occurredAt: at(12) }];
  assert.deepEqual(entries(mapped(approved, gate('pass', rev('b'), rev('c')), [], [], { identity, rebases: unfinished })), standing,
    'a failed rebase that was later completed restores the judged state');
  assert.deepEqual(entries(mapped(approved, gate('pass', rev('b'), rev('d')), [], [], { identity, rebases: unfinished.slice(0, 1) })),
    [{ kind: 'verdict', check: 'agent', passed: true }, { kind: 'unmodelled-change' }], 'an unfinished rebase explains no movement by itself');
  const [round] = approved.rounds;
  const switched: typeof approved = { ...approved, rounds: [{ ...round, implementer: agentFamily('codex'), reviewer: agentFamily('custom') }] };
  assert.deepEqual(entries(mapped(switched, null, [], [], { identity })), entries(mapped(approved, null, [], [], { identity })));
});

test('policy keeps all three passes after a clean integration rebase followed by a version hook', () => {
  const reviewed = rev('a');
  const rebased = rev('b');
  const bumped = rev('c');
  const edited = rev('d');
  const review = decide(start(), 'approve');
  const identity = {
    branchHead: () => null,
    changeIdentity: (revision: string) => revision === rebased ? reviewed : revision,
    sameReviewedChange: (from: string, to: string) => from === reviewed && to === bumped,
  };
  const facts = {
    identity,
    rebases: [rebase('clean', reviewed, rebased)],
    humanPasses: [{ eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: at(11),
      eventData: JSON.stringify({ round: 1, revision: reviewed }) }],
  };
  const current = mapped(review, gate('pass', reviewed, bumped), [], [], facts);
  assert.ok(current.ok);
  assert.equal(current.tests, 'passed');
  assert.deepEqual(current.record, { passed: ['tests', 'agent', 'human'], failed: [] });

  const changed = mapped(review, gate('pass', reviewed, edited), [], [], facts);
  assert.ok(changed.ok);
  assert.equal(changed.tests, 'not-current');
  assert.deepEqual(changed.record, { passed: [], failed: [] });
});

test('declared-gates returns reset history and malformed facts fall back with typed reasons (TASK-2859.08)', () => {
  const lane = { repositoryId: 'repo', missionId: 'task-x', fromStatus: 'review', toStatus: 'active',
    trigger: 'request-changes', agent: 'codex', occurredAt: at(12), idempotencyKey: 'return',
    returnIdentity: { stage: 'declared-gates' as const, operationId: 'op', operationGeneration: 1 } };
  assert.deepEqual(entries(mapped(null, null, [], [], { lifecycle: [lane] })), [{ kind: 'unmodelled-change' }]);
  assert.equal(failure(mapped(null, null, [{ ...row('x', 'pass'), eventData: '{' }])), 'invalid');
  const both = gate('pass');
  const withFailure = (observedAt: string) => mapped(null, { ...both, gates: [{ ...both.gates[0],
    failure: { state: 'current', revision: 'r', observedAt, exitCode: 1 } }] });
  const outcome = (value: ReturnType<typeof withFailure>) => ({ tests: value.ok ? value.tests : value.failure.kind, entries: entries(value) });
  assert.deepEqual(outcome(withFailure(at(12))), { tests: 'passed', entries: [{ kind: 'verdict', check: 'tests', passed: true }] }, 'a rerun pass after a failure is the newest result');
  assert.deepEqual(outcome(withFailure(at(14))), { tests: 'failed', entries: [{ kind: 'verdict', check: 'tests', passed: false }] }, 'a failure after the pass is the newest result');
  assert.equal(outcome(withFailure(at(13))).tests, 'passed', 'a tie keeps the pass, as the board gate does');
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

test('replays the next review when not-current gate evidence interrupted a human repair (PX-0077)', () => {
  const human = decide(start(), 'request-changes', { kind: 'operator', author: 'magnus' });
  const review = renewed(repair(human), 'changes-requested', rev('b'));
  const stale = gate('pass', 'other');
  const gates: IntegrationGateEvidence = { ...stale, gates: [{ ...stale.gates[0],
    proof: { state: 'current', revision: 'other', observedAt: '2026-08-04T10:30:00Z' } }] };
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const history = entries(mapped(review, gates));
  const belief = deriveBelief(parsed.artifact, history);
  assert.equal(belief.ok, true, JSON.stringify(belief));
  assert.deepEqual(history, [
    { kind: 'verdict', check: 'human', passed: false },
    { kind: 'unmodelled-change' },
    { kind: 'verdict', check: 'agent', passed: false },
  ]);
});

test('typed read uses every existing owner once and does not mutate existing statistics (TASK-2859.08)', async () => {
  const mission = fixtureMission('task-x', { review: failedReview(), checkpoints: [cp('read', 'e2e')] });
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
      mission: fixtureMission('task-x', { review: failedReview(), checkpoints: [cp('read', 'e2e')] }), version: 1 as never }) },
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
  const broken = await readVerificationHistory(ports(null), scope);
  assert.equal(broken.ok ? null : broken.failure.kind, 'unmodelled-history',
    'a measurement that names no generation cannot join its operation');
  assert.match(broken.ok ? '' : broken.failure.message, /Rebase workflow join missing for task-x/);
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
      store: { load: async () => ({ kind: 'found' as const, mission: fixtureMission('task-x', { review }), version: 1 as never }) },
      gates: { readIntegrationGates: async () => gate('stale') }, history: { loadAllByTypeForMission: async () => [] },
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
