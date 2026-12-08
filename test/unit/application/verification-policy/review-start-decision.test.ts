import test from 'node:test';
import assert from 'node:assert/strict';
import type { IdempotentOperationalHistoryRepository, OperationalHistoryEntry } from '../../../../src/application/ports/operation-history.js';
import { OperationalHistoryService } from '../../../../src/application/services/operational-history-service.js';
import {
  REVIEW_ENTRY_PIN_EVENT,
  HUMAN_REVIEW_WITHDRAWAL_EVENT,
  REVIEW_START_DECISION_EVENT,
  observePolicyReviewStart,
  observePolicyTestsStart,
  observeReviewStartDecision,
  previewPolicyAction,
  reviewEntryPin,
  reviewStartDecision,
  reviewStartDecisionKey,
  selectPolicyAction,
  selectPolicyRound,
} from '../../../../src/application/verification-policy/review-start-decision.js';
import type { HumanReviewWithdrawalInput, ReviewStartDecision, ReviewStartDecisionInput, ReviewStartFailure,
  ReviewEntryPinInput, ReviewStartPolicyPorts } from '../../../../src/application/ports/verification-policy.js';
import { missionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { syntheticPolicyArtifactV2 } from './policy-artifact.fixture.js';
import { createPolicyArtifactLoader } from '../../../../src/adapters/config/verification-policy.js';
import { verificationHistoryRecord, type VerificationHistoryEntry } from '../../../../src/application/verification-policy/belief.js';
import type { IntegrationTestsState } from '../../../../src/application/verification-policy/history-adapter.js';

function decision(overrides: Partial<ReviewStartDecisionInput> = {}): ReviewStartDecisionInput {
  return {
    missionId: missionId('task-2859.09'),
    repositoryId: repositoryId('repository-1'),
    changeIdentity: 'patch-123',
    artifactSha256: 'artifact-hash',
    recommendedAction: 'tests',
    predictedPassProbability: { agent: 0.7, human: 0.6, tests: 0.5 },
    actualAction: 'agent',
    operatorOverride: true,
    verdictCorrelation: 'review:round-2',
    agentRunId: 'run-reviewer',
    gateRunId: null,
    operationId: 'operation-9',
    failureReason: null,
    ...overrides,
  };
}

function historyRepository() {
  const entries: OperationalHistoryEntry[] = [];
  const keys = new Set<string>();
  const repository = {
    findAll: async () => entries,
    findByType: async type => entries.filter(entry => entry.eventType === type),
    findByTypeForMission: async (type, mission) => entries.filter(entry => entry.eventType === type
      && (JSON.parse(entry.eventData) as { missionId?: string }).missionId === mission),
    append: async entry => { entries.push(entry); },
    appendIdempotent: async (entry, key) => {
      if (keys.has(key)) { return false; }
      keys.add(key); entries.push(entry); return true;
    },
    clear: async () => { entries.length = 0; keys.clear(); },
  } satisfies IdempotentOperationalHistoryRepository;
  return { entries, repository };
}

function assignment(mission: string, overrides: Partial<ReviewEntryPinInput> = {}): ReviewEntryPinInput {
  return {
    missionId: missionId(mission), repositoryId: repositoryId('repository-1'), changeIdentity: `patch-${mission}`,
    artifactSha256: 'pinned-hash', failureReason: null,
    ...overrides,
  };
}

test('OperationalHistoryService pins each mission once under concurrent entry, with no arms (TASK-2859.19)', async () => {
  const { entries, repository } = historyRepository();
  const services = Array.from({ length: 5 }, () => new OperationalHistoryService(repository));
  const pinned = await Promise.all(services.map((service, index) =>
    service.resolveReviewEntryPin(assignment(`task-entry-${index + 1}`))));
  assert.deepEqual(pinned.map(row => row?.missionId), [1, 2, 3, 4, 5].map(index => `task-entry-${index}`));
  for (const row of pinned) {
    assert.equal(row?.artifactSha256, 'pinned-hash', 'every mission records the pinned artifact hash');
    assert.equal('arm' in (row ?? {}), false, 'no arm or sentinel assignment exists');
  }
  const racing = await Promise.all(services.map(service =>
    service.resolveReviewEntryPin(assignment('task-racing', { changeIdentity: 'patch-racing' }))));
  assert.equal(new Set(racing.map(row => row?.idempotencyKey)).size, 1, 'competing entries adopt one pin');
  const replayed = await new OperationalHistoryService(repository)
    .resolveReviewEntryPin(assignment('task-entry-1', { changeIdentity: 'replacement-patch' }));
  assert.equal(replayed?.changeIdentity, 'patch-task-entry-1');
  assert.equal(entries.filter(entry => entry.eventType === REVIEW_ENTRY_PIN_EVENT
    && (JSON.parse(entry.eventData) as { missionId: string }).missionId === 'task-entry-1').length, 1);
});

test('policy pin identity is repository-scoped (TASK-2859.19)', async () => {
  const { entries, repository } = historyRepository();
  const service = new OperationalHistoryService(repository);
  const first = await service.resolveReviewEntryPin(assignment('task-shared'));
  const second = await service.resolveReviewEntryPin(assignment('task-shared', {
    repositoryId: repositoryId('repository-2'),
  }));
  assert.equal(entries.filter(entry => entry.eventType === REVIEW_ENTRY_PIN_EVENT).length, 2);
  assert.notEqual(first?.idempotencyKey, second?.idempotencyKey);
});

test('review-start decision keeps every identity and unknown explicit (TASK-2859.09)', () => {
  const record = reviewStartDecision(decision({
    artifactSha256: null,
    recommendedAction: null,
    predictedPassProbability: { agent: null, human: null, tests: null },
    agentRunId: null,
    operationId: null,
    failureReason: { kind: 'artifact-missing', message: 'configured artifact is absent' },
  }), 3, true);
  assert.deepEqual(record, {
    schemaVersion: 1,
    idempotencyKey: 'review-start:task-2859.09:patch-123:3',
    missionId: 'task-2859.09', repositoryId: 'repository-1', changeIdentity: 'patch-123',
    artifactSha256: null,
    recommendedAction: null, predictedPassProbability: { agent: null, human: null, tests: null },
    actualAction: 'agent', operatorOverride: true, verdictCorrelation: 'review:round-2',
    agentRunId: null, gateRunId: null, operationId: null, actionSequence: 3, sameRevisionRerun: true,
    failureReason: { kind: 'artifact-missing', message: 'configured artifact is absent' },
    recordedAt: record.recordedAt,
  });
  assert.equal(Number.isNaN(Date.parse(record.recordedAt)), false);
});
test('review-start key is derived only from mission, change and sequence (TASK-2859.09)', () => {
  const input = decision();
  assert.equal(reviewStartDecisionKey({ ...input, actionSequence: 3 }), reviewStartDecisionKey({
    missionId: input.missionId, changeIdentity: input.changeIdentity, actionSequence: 3,
  }));
  assert.throws(() => reviewStartDecisionKey({ ...input, actionSequence: 0 }),
    /positive safe integer/);
});

test('OperationalHistoryService appends one review-start row across restart replay (TASK-2859.09)', async () => {
  const { entries, repository } = historyRepository();
  const firstProcess = new OperationalHistoryService(repository);
  const restartedProcess = new OperationalHistoryService(repository);
  const input = decision();
  assert.equal(await firstProcess.recordReviewStartDecision(input), true);
  assert.equal(await restartedProcess.recordReviewStartDecision(input), false);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.eventType, REVIEW_START_DECISION_EVENT);
  const stored = JSON.parse(entries[0]!.eventData) as ReviewStartDecision;
  const expected = reviewStartDecision(input, 1, false);
  assert.deepEqual({ ...stored, recordedAt: undefined }, { ...expected, recordedAt: undefined });
  assert.equal(Number.isNaN(Date.parse(stored.recordedAt)), false);
});

test('OperationalHistoryService deduplicates agent replay without a run id (TASK-2859.10 F1)', async () => {
  const { entries, repository } = historyRepository();
  const input = decision({ agentRunId: null });
  assert.equal(await new OperationalHistoryService(repository).recordReviewStartDecision(input), true);
  assert.equal(await new OperationalHistoryService(repository).recordReviewStartDecision(input), false);
  assert.equal(entries.length, 1);
});

test('human withdrawal is round-scoped and idempotent across restart (TASK-2867.08)', async () => {
  const { entries, repository } = historyRepository();
  const input: HumanReviewWithdrawalInput = {
    missionId: missionId('task-withdraw'), repositoryId: repositoryId('repo'),
    changeIdentity: 'patch-1', round: 2, reason: 'automated-failure',
  };
  const first = new OperationalHistoryService(repository);
  assert.equal(await first.recordHumanReviewWithdrawal(input), true);
  const restarted = new OperationalHistoryService(repository);
  assert.equal(await restarted.recordHumanReviewWithdrawal(input), false);
  assert.equal(await restarted.isHumanReviewWithdrawn(input), true);
  assert.equal(await restarted.isHumanReviewWithdrawn({ ...input, repositoryId: repositoryId('other') }), false);
  assert.equal(await restarted.isHumanReviewWithdrawn({ ...input, round: 3 }), false);
  assert.equal(await restarted.isHumanReviewWithdrawn({ ...input, changeIdentity: 'patch-2' }), false);
  const withdrawals = entries.filter(entry => entry.eventType === HUMAN_REVIEW_WITHDRAWAL_EVENT);
  assert.equal(withdrawals.length, 1);
  assert.equal((JSON.parse(withdrawals[0]!.eventData) as HumanReviewWithdrawalInput).reason, 'automated-failure');
});

test('legacy repository-unscoped withdrawal still fences its exact human verdict (PX-0066 F8)', async () => {
  const { entries, repository } = historyRepository();
  const input: HumanReviewWithdrawalInput = {
    missionId: missionId('task-legacy-withdraw'), repositoryId: repositoryId('repo'),
    changeIdentity: 'patch-legacy', round: 2, reason: 'automated-failure',
  };
  const recordedAt = '2026-11-23T10:00:00.000Z';
  entries.push({ eventType: HUMAN_REVIEW_WITHDRAWAL_EVENT, createdAt: recordedAt, eventData: JSON.stringify({
    schemaVersion: 1, idempotencyKey: 'human-withdrawal:task-legacy-withdraw:patch-legacy:2',
    missionId: input.missionId, changeIdentity: input.changeIdentity, round: input.round,
    reason: input.reason, recordedAt,
  }) });
  const service = new OperationalHistoryService(repository);
  assert.equal(await service.isHumanReviewWithdrawn(input), true);
  assert.equal(await service.isHumanReviewWithdrawn({ ...input, round: 3 }), false);
  assert.equal(await service.isHumanReviewWithdrawn({ ...input, changeIdentity: 'patch-other' }), false);
});

test('OperationalHistoryService sequences distinct same-round run identities (TASK-2859.09 F10)', async () => {
  const { entries, repository } = historyRepository();
  const service = new OperationalHistoryService(repository);
  const first = decision({ agentRunId: 'claude-run-1', verdictCorrelation: 'review:1:agent:claude-verdict' });
  const replacement = decision({ agentRunId: 'qwen-run-1', verdictCorrelation: 'review:1:agent:qwen-verdict' });
  assert.equal(await service.recordReviewStartDecision(first), true);
  assert.equal(await service.recordReviewStartDecision(replacement), true);
  assert.equal(await new OperationalHistoryService(repository).recordReviewStartDecision(replacement), false);
  assert.deepEqual(entries.map(entry => {
    const row = JSON.parse(entry.eventData) as ReviewStartDecision;
    return [row.actionSequence, row.agentRunId, row.idempotencyKey];
  }), [
    [1, 'claude-run-1', 'review-start:task-2859.09:patch-123:1'],
    [2, 'qwen-run-1', 'review-start:task-2859.09:patch-123:2'],
  ]);
});

test('OperationalHistoryService deduplicates tests actions by gate run and shares the action sequence (TASK-2859.10)', async () => {
  const { entries, repository } = historyRepository();
  const service = new OperationalHistoryService(repository);
  const review = decision({ agentRunId: 'review-run', verdictCorrelation: 'review:1' });
  const tests = decision({ actualAction: 'tests', agentRunId: null, gateRunId: 'gate-run-1',
    verdictCorrelation: 'gate-run-1', operatorOverride: false });
  const rerun = { ...tests, gateRunId: 'gate-run-2', verdictCorrelation: 'gate-run-2' };
  assert.equal(await service.recordReviewStartDecision(review), true);
  assert.equal(await service.recordReviewStartDecision(tests), true);
  assert.equal(await new OperationalHistoryService(repository).recordReviewStartDecision(tests), false);
  assert.equal(await service.recordReviewStartDecision(rerun), true);
  assert.deepEqual(entries.map(entry => {
    const row = JSON.parse(entry.eventData) as ReviewStartDecision;
    return [row.actionSequence, row.actualAction, row.gateRunId];
  }), [[1, 'agent', null], [2, 'tests', 'gate-run-1'], [3, 'tests', 'gate-run-2']]);
});

test('review-start observation isolates policy, writer and timeout failures (TASK-2859.09)', async () => {
  const failures: ReviewStartFailure[] = [];
  const reports = (failure: ReviewStartFailure) => { failures.push(failure); };
  const writer = { recordReviewStartDecision: async () => { throw new Error('database unavailable'); } };
  assert.equal(await observeReviewStartDecision(async () => { throw new Error('policy exploded'); }, writer, reports), 'failed');
  assert.equal(failures.shift()?.kind, 'policy-exception');
  assert.equal(await observeReviewStartDecision(async () => decision(), writer, reports), 'failed');
  assert.equal(failures.shift()?.kind, 'writer-failure');
  assert.equal(await observeReviewStartDecision(async () => await new Promise<never>(() => {}), writer, reports,
    { deadlineMs: 5 }), 'timed-out');
  assert.equal(failures.shift()?.kind, 'observation-timeout');
  assert.equal(await observeReviewStartDecision(async () => { throw new Error('policy exploded'); }, writer,
    () => { throw new Error('diagnostic output failed'); }), 'failed');
});

const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
if (!parsed.ok) { throw new Error(parsed.rejection.message); }
const parsedArtifact = parsed.artifact;
const humanOnlySource = syntheticPolicyArtifactV2();
humanOnlySource.vectors = humanOnlySource.vectors.filter((vector: Record<string, unknown>) => vector.action === 'human');
const parsedHumanOnly = parsePolicyArtifact(humanOnlySource);
if (!parsedHumanOnly.ok) { throw new Error(parsedHumanOnly.rejection.message); }
const humanOnlyArtifact = parsedHumanOnly.artifact;

const policyHistory = (entries: readonly VerificationHistoryEntry[] = [], tests: IntegrationTestsState = 'unobserved') =>
  ({ ok: true as const, entries, record: verificationHistoryRecord(entries), tests });

function policyPorts(overrides: Partial<ReviewStartPolicyPorts> = {}) {
  const records: ReviewStartDecisionInput[] = [];
  const failures: ReviewStartFailure[] = [];
  const ports: ReviewStartPolicyPorts = {
    configuration: { artifact: 'policy.json' },
    repositoryId: repositoryId('repository-1'), targetBranch: 'main', operationId: 'operation-9',
    loadPolicy: () => ({ kind: 'artifact', hash: 'pinned-hash', artifact: parsedArtifact }),
    readHistory: async () => policyHistory(),
    identity: { branchHead: () => 'abc1234', changeIdentity: () => 'patch-123', onlyBookkeepingSince: () => false },
    writer: {
      recordReviewStartDecision: async input => { records.push(input); return true; },
      readReviewEntryPin: async () => null, resolveReviewEntryPin: async input => reviewEntryPin(input),
      settleReviewStartOutcomes: async () => 0,
    },
    readOutcomeFacts: async () => ({ review: null, runs: [] }),
    diagnostic: failure => { failures.push(failure); },
    ...overrides,
  };
  return { ports, records, failures };
}

function startFacts(overrides: Partial<Parameters<typeof observePolicyReviewStart>[0]> = {}) {
  return {
    missionId: missionId('task-2859.09'), actualAction: 'agent' as const, revision: 'abc1234',
    verdictCorrelation: 'review:1:agent-verdict', agentRunId: 'run-1',
    operatorInvocation: true, ...overrides,
  };
}

test('unconditional evaluation records a concrete fixed fallback without mode fields (TASK-2872.04)', async () => {
  const fixture = policyPorts({
    configuration: {},
    loadPolicy: () => ({ kind: 'fixed', reason: 'missing' }),
  });
  assert.equal(await observePolicyReviewStart(startFacts(), fixture.ports), 'recorded');
  assert.equal(fixture.records[0]?.failureReason?.kind, 'artifact-missing');
  assert.equal(fixture.records[0]?.recommendedAction, null);
  assert.equal('configuredMode' in fixture.records[0]!, false);
  assert.equal('effectiveMode' in fixture.records[0]!, false);
});

test('active evaluation records recommendations, probabilities and overrides (TASK-2859.09)', async () => {
  const active = policyPorts();
  assert.equal(await observePolicyReviewStart(startFacts(), active.ports), 'recorded');
  assert.equal(active.records[0]?.recommendedAction, 'tests');
  assert.deepEqual(active.records[0]?.predictedPassProbability, { tests: 0.7222222222222222, agent: 0.611111111111111, human: 0.5555555555555556 });
  assert.equal(active.records[0]?.operatorOverride, true);
  assert.equal(active.records[0]?.artifactSha256, 'pinned-hash');

  const human = policyPorts({ loadPolicy: () => ({ kind: 'artifact', hash: 'human-only', artifact: humanOnlyArtifact }) });
  assert.equal(await observePolicyReviewStart(startFacts({ actualAction: 'human', agentRunId: null }), human.ports), 'recorded');
  assert.equal(human.records[0]?.failureReason, null);
  assert.equal(human.records[0]?.recommendedAction, 'human');

  const approved = policyPorts({
    loadPolicy: () => ({ kind: 'artifact', hash: 'human-only', artifact: humanOnlyArtifact }),
    readHistory: async () => policyHistory([{ kind: 'verdict', check: 'agent', passed: true }]) });
  assert.equal(await observePolicyReviewStart(startFacts({ actualAction: 'human', agentRunId: null }), approved.ports), 'recorded');
  assert.equal(approved.records[0]?.operatorOverride, false);
  assert.notEqual(approved.records[0]?.recommendedAction, 'agent', 'a passed check is never recommended on the same change');

  const automated = policyPorts();
  assert.equal(await observePolicyReviewStart(startFacts({ operatorInvocation: false }), automated.ports), 'recorded');
  assert.equal(automated.records[0]?.operatorOverride, false, 'workflow automation is not an operator override');
});

test('tests action records the full linked row and preserves unknown policy values (TASK-2859.10)', async () => {
  const linked = policyPorts();
  assert.equal(await observePolicyTestsStart({ missionId: missionId('task-2859.10'), actualAction: 'tests',
    revision: 'abc1234', verdictCorrelation: 'gate-run-42', agentRunId: null, gateRunId: 'gate-run-42',
    operatorInvocation: true }, linked.ports), 'recorded');
  assert.deepEqual(linked.records[0], {
    missionId: 'task-2859.10', repositoryId: 'repository-1', changeIdentity: 'patch-123',
    artifactSha256: 'pinned-hash',
    recommendedAction: 'tests', predictedPassProbability: { tests: 0.7222222222222222, agent: 0.611111111111111, human: 0.5555555555555556 },
    actualAction: 'tests', operatorOverride: false, verdictCorrelation: 'gate-run-42',
    agentRunId: null, gateRunId: 'gate-run-42', operationId: 'operation-9', failureReason: null,
  });

  const missing = policyPorts({ loadPolicy: () => ({ kind: 'fixed', reason: 'missing' }),
    identity: { branchHead: () => null, changeIdentity: () => null, onlyBookkeepingSince: () => false } });
  assert.equal(await observePolicyTestsStart({ missionId: missionId('task-2859.10'), actualAction: 'tests',
    revision: '', verdictCorrelation: 'gate-run-unknown', agentRunId: null, gateRunId: 'gate-run-unknown',
    operatorInvocation: false }, missing.ports), 'recorded');
  assert.equal(missing.records[0]?.changeIdentity, null);
  assert.equal(missing.records[0]?.artifactSha256, null);
  assert.deepEqual(missing.records[0]?.predictedPassProbability, { agent: null, human: null, tests: null });
  assert.equal(missing.records[0]?.failureReason?.kind, 'artifact-missing');
});

test('artifact and history failures record typed fixed-policy decisions (TASK-2859.09)', async () => {
  const artifactReasons = ['missing', 'invalid', 'hash-mismatch', 'unreadable'] as const;
  for (const reason of artifactReasons) {
    const fixture = policyPorts({ loadPolicy: () => ({ kind: 'fixed', reason }) });
    assert.equal(await observePolicyReviewStart(startFacts(), fixture.ports), 'recorded');
    assert.equal(fixture.records[0]?.failureReason?.kind, `artifact-${reason}`);
    assert.equal(fixture.failures[0]?.kind, `artifact-${reason}`);
  }
  for (const kind of ['unavailable', 'invalid', 'contradiction', 'unmodelled-history'] as const) {
    const fixture = policyPorts({ readHistory: async () => ({ ok: false, failure: { kind, message: kind } }) });
    assert.equal(await observePolicyReviewStart(startFacts(), fixture.ports), 'recorded');
    assert.equal(fixture.records[0]?.failureReason?.kind,
      `history-${kind}`);
  }
});

test('a synthetic v2 artifact is evaluated and typed rejections retain their fallback (TASK-2867.01)', async () => {
  const input = JSON.stringify(syntheticPolicyArtifactV2());
  const valid = policyPorts({ loadPolicy: createPolicyArtifactLoader('/repo', policyConfiguration, () => input) });
  assert.equal(await observePolicyReviewStart(startFacts(), valid.ports), 'recorded');
  assert.equal(valid.records[0]?.recommendedAction, 'tests');
  assert.equal(valid.records[0]?.failureReason, null);
  assert.match(valid.records[0]?.artifactSha256 ?? '', /^[0-9a-f]{64}$/);
  assert.equal((await selectPolicyAction(SELECTION_FACTS, valid.ports)).action, 'tests');

  const invalid = {
    'dimension mismatch': (a: Record<string, any>) => { a.transition.tests.pop(); },
    'bad action names': (a: Record<string, any>) => { a.actions[6] = 'deploy'; },
    'bad hash': (a: Record<string, any>) => { a.parameterHash = 'not-a-digest'; },
    'bad rule check': (a: Record<string, any>) => { a.ruleCheck.violatingMissions = 4; },
  };
  const rejections = new Set<string>();
  for (const [name, change] of Object.entries(invalid)) {
    const artifact = syntheticPolicyArtifactV2(); change(artifact);
    const result = parsePolicyArtifact(artifact);
    assert.ok(!result.ok, name);
    rejections.add(result.rejection.code);
    const fixture = policyPorts({ loadPolicy: () => ({ kind: 'fixed', reason: 'invalid' }) });
    assert.equal(await observePolicyReviewStart(startFacts(), fixture.ports), 'recorded', name);
    assert.deepEqual([fixture.records[0]?.failureReason?.kind, fixture.records[0]?.recommendedAction,
      fixture.records[0]?.artifactSha256], ['artifact-invalid', null, null], name);
    const selection = await selectPolicyAction(SELECTION_FACTS, fixture.ports);
    assert.equal(selection.action, null, name);
  }
  assert.equal(rejections.size, Object.keys(invalid).length, 'each invalid class carries its own typed rejection');
});

test('a timed-out evaluation still lands a typed observation-timeout row with unknowns left unknown (TASK-2859.19)', async () => {
  const slow = policyPorts({ readHistory: () => new Promise<never>(() => {}) });
  assert.equal(await observePolicyReviewStart(startFacts(), slow.ports), 'recorded');
  assert.equal(slow.records[0]?.failureReason?.kind, 'observation-timeout');
  assert.equal(slow.records[0]?.changeIdentity, null);
  assert.deepEqual(slow.records[0]?.predictedPassProbability, { agent: null, human: null, tests: null });
});

test('a tests start retains the scheduling fallback when its observation cannot evaluate (TASK-2874)', async () => {
  const fixture = policyPorts({ identity: { branchHead: () => null, changeIdentity: () => { throw new Error('unreadable'); } } });
  const selectionFailure = { kind: 'history-invalid' as const, message: 'a repair record is incomplete' };
  assert.equal(await observePolicyTestsStart({ ...startFacts(), actualAction: 'tests', agentRunId: null,
    gateRunId: 'fallback-run', selectionFailure }, fixture.ports), 'recorded');
  assert.deepEqual(fixture.records[0]?.failureReason, selectionFailure);
  assert.equal(fixture.records[0]?.recommendedAction, null);
  assert.equal(fixture.records[0]?.gateRunId, 'fallback-run');
});

test('artifact action presence permits a failed test re-run independently of the flake parameter (TASK-2867.05)', async () => {
  const flakyLoader = createPolicyArtifactLoader('/repo', { artifact: 'policy.json' },
    () => JSON.stringify(syntheticPolicyArtifactV2(undefined, undefined, 0.25)));
  const pending = policyPorts({ loadPolicy: flakyLoader, readHistory: async () =>
    policyHistory([{ kind: 'verdict', check: 'tests', passed: false }], 'passed') });
  assert.equal(await observePolicyReviewStart(startFacts(), pending.ports), 'recorded');
  assert.equal(pending.records[0]?.failureReason, null);
  assert.equal(pending.records[0]?.recommendedAction, 'tests');

  const rerunPassed = policyPorts({ loadPolicy: flakyLoader, readHistory: async () => policyHistory([
    { kind: 'verdict', check: 'tests', passed: false },
    { kind: 'verdict', check: 'tests', passed: true },
  ], 'passed') });
  assert.equal(await observePolicyReviewStart(startFacts(), rerunPassed.ports), 'recorded');
  assert.equal(rerunPassed.records[0]?.failureReason, null);
  assert.notEqual(rerunPassed.records[0]?.recommendedAction, 'tests');

  const zeroFlake = policyPorts({ loadPolicy: createPolicyArtifactLoader('/repo',
    { artifact: 'policy.json' }, () => JSON.stringify(syntheticPolicyArtifactV2())),
  readHistory: async () => policyHistory([{ kind: 'verdict', check: 'tests', passed: false }], 'passed') });
  assert.equal(await observePolicyReviewStart(startFacts(), zeroFlake.ports), 'recorded');
  assert.equal(zeroFlake.records[0]?.failureReason, null);
  assert.equal(zeroFlake.records[0]?.recommendedAction, 'tests');
  assert.equal(zeroFlake.records[0]?.predictedPassProbability.tests, 0);

  const missingAction = syntheticPolicyArtifactV2(undefined, undefined, 0.25);
  missingAction.vectors = missingAction.vectors.filter((vector: Record<string, unknown>) => vector.action !== 'tests');
  const absent = policyPorts({ loadPolicy: createPolicyArtifactLoader('/repo',
    { artifact: 'policy.json' }, () => JSON.stringify(missingAction)),
  readHistory: async () => policyHistory([{ kind: 'verdict', check: 'tests', passed: false }], 'failed') });
  assert.equal(await observePolicyReviewStart(startFacts(), absent.ports), 'recorded');
  assert.equal(absent.records[0]?.failureReason?.kind, 'no-recommendation');
  assert.equal(absent.records[0]?.recommendedAction, null, 'an artifact without the re-run vector keeps repair in charge');

  const complete = policyPorts({ readHistory: async () => policyHistory([
    { kind: 'verdict', check: 'tests', passed: true },
    { kind: 'verdict', check: 'agent', passed: true },
    { kind: 'verdict', check: 'human', passed: true },
  ], 'passed') });
  assert.equal(await observePolicyReviewStart(startFacts(), complete.ports), 'recorded');
  assert.equal(complete.records[0]?.failureReason?.kind, 'no-recommendation');
});

const SELECTION_FACTS = { missionId: missionId('task-select'), revision: 'abc1234' };
const policyConfiguration = { artifact: 'policy.json' } as const;

test('unset policy artifact still recommends an eligible action (TASK-2887.01)', async () => {
  const { ports } = policyPorts({ configuration: {}, loadPolicy: createPolicyArtifactLoader('/repo', {}),
    readHistory: async () => policyHistory([
      { kind: 'verdict', check: 'agent', passed: true },
      { kind: 'verdict', check: 'tests', passed: true },
    ], 'passed') });
  assert.deepEqual(await selectPolicyAction(SELECTION_FACTS, ports), { action: 'human', failure: null });
});

test('a human selection becomes the tests action while integration tests are missing for the revision (task-2894)', async () => {
  const eligible = policyPorts({ configuration: {}, loadPolicy: createPolicyArtifactLoader('/repo', {}),
    readHistory: async () => policyHistory([
      { kind: 'verdict', check: 'agent', passed: true },
      { kind: 'verdict', check: 'tests', passed: true },
    ], 'passed') });
  assert.deepEqual(await selectPolicyAction({ ...SELECTION_FACTS, integrationTestsMissing: true }, eligible.ports),
    { action: 'tests', failure: null }, 'the human turn waits on the missing run');
  assert.equal((await selectPolicyAction({ ...SELECTION_FACTS, integrationTestsMissing: false }, eligible.ports)).action, 'human');
});

test('active selection evaluates the policy (TASK-2859.19)', async () => {
  let work = 0;
  const counting = { readHistory: async () => { work++; return policyHistory(); },
    loadPolicy: () => { work++; return { kind: 'artifact' as const, hash: 'pinned-hash', artifact: parsedArtifact }; } };
  const active = policyPorts({ ...counting });
  assert.equal((await selectPolicyAction(SELECTION_FACTS, active.ports)).action, 'tests');
  assert.ok(work > 0, 'selection reads the active artifact and history');
});

test('the policy recommends only an unfinished check, never one that passed on the same change (TASK-2859.19)', async () => {
  const checks = ['agent', 'human', 'tests'] as const;
  const selections: string[] = [];
  for (let mask = 0; mask < 8; mask++) {
    const passed = checks.filter((_check, index) => mask & (1 << index));
    const fixture = policyPorts({ configuration: policyConfiguration, readHistory: async () =>
      policyHistory(passed.map(check => ({ kind: 'verdict' as const, check, passed: true })), 'passed') });
    const selected = (await selectPolicyAction(SELECTION_FACTS, { ...fixture.ports, writer: { ...fixture.ports.writer,
      resolveReviewEntryPin: async input => reviewEntryPin({ ...input, artifactSha256: 'pinned-hash' }) } })).action;
    if (passed.length === checks.length) {
      assert.equal(selected, null, 'nothing is left to recommend once all three passed');
      assert.equal(fixture.failures[0]?.kind, 'no-recommendation');
    } else if (selected !== null) {
      assert.equal((passed as readonly string[]).includes(selected), false, `${selected} already passed`);
      selections.push(selected);
    }
  }
  assert.ok(selections.length > 0, 'the fixture policy selected at least one check');
});

test('every unusable policy conclusion starts no work and carries a typed reason (TASK-2859.19, PX-0077)', async () => {
  const cases: Array<[string, Partial<ReviewStartPolicyPorts>]> = [
    ['artifact-missing', { loadPolicy: () => ({ kind: 'fixed', reason: 'missing' }) }],
    ['artifact-invalid', { loadPolicy: () => ({ kind: 'fixed', reason: 'invalid' }) }],
    ['artifact-hash-mismatch', { loadPolicy: () => ({ kind: 'fixed', reason: 'hash-mismatch' }) }],
    ['history-unavailable', { readHistory: async () => ({ ok: false, failure: { kind: 'unavailable', message: 'gone' } }) }],
    ['history-contradiction', { readHistory: async () => ({ ok: false, failure: { kind: 'contradiction', message: 'x' } }) }],
    ['history-unmodelled-history', { readHistory: async () => ({ ok: false, failure: { kind: 'unmodelled-history', message: 'x' } }) }],
    ['policy-exception', { readHistory: async () => { throw new Error('boom'); } }],
  ];
  for (const [kind, overrides] of cases) {
    const fixture = policyPorts({ configuration: policyConfiguration, ...overrides });
    assert.equal((await selectPolicyAction(SELECTION_FACTS, fixture.ports)).action, null, kind);
    assert.equal(fixture.failures[0]?.kind, kind, kind);
  }
  const failedAgent = policyPorts({ configuration: policyConfiguration, readHistory: async () =>
    policyHistory([{ kind: 'verdict', check: 'agent', passed: false }], 'passed') });
  const failedSelection = await selectPolicyAction(SELECTION_FACTS, failedAgent.ports);
  assert.ok(failedSelection.action, 'a failed agent verdict is modelled history: the policy chooses the follow-up');
  assert.equal(failedSelection.failure, null);
  const contradiction = policyPorts({ configuration: policyConfiguration, readHistory: async () => policyHistory([
    { kind: 'verdict', check: 'agent', passed: true }, { kind: 'verdict', check: 'agent', passed: false }], 'passed') });
  assert.equal((await selectPolicyAction(SELECTION_FACTS, contradiction.ports)).action, null, 'a contradictory verdict is a bug detector, not a recommendation');
  assert.ok(contradiction.failures.length > 0);
  const slow = policyPorts({ configuration: policyConfiguration, readHistory: () => new Promise<never>(() => {}) });
  assert.equal((await selectPolicyAction(SELECTION_FACTS, slow.ports)).action, null);
  assert.equal(slow.failures.at(-1)?.kind, 'observation-timeout');
});

test('preview and selection conclude the same action and failure, and preview writes nothing (TASK-2887.02)', async () => {
  const cases: Array<[string, Partial<ReviewStartPolicyPorts>]> = [
    ['active artifact', {}],
    ['artifact-missing', { loadPolicy: () => ({ kind: 'fixed', reason: 'missing' }) }],
    ['artifact load throws', { loadPolicy: () => { throw new Error('unreadable'); } }],
    ['history-unavailable', { readHistory: async () => ({ ok: false, failure: { kind: 'unavailable', message: 'gone' } }) }],
    ['no-recommendation', { readHistory: async () => policyHistory((['agent', 'human', 'tests'] as const)
      .map(check => ({ kind: 'verdict' as const, check, passed: true })), 'passed') }],
    ['history timeout', { readHistory: () => new Promise<never>(() => {}) }],
    ['hash lookup unreadable', { loadPolicy: expected => expected === undefined
      ? { kind: 'artifact', hash: 'pinned-hash', artifact: parsedArtifact } : { kind: 'fixed', reason: 'unreadable' } }],
  ];
  for (const [name, overrides] of cases) {
    for (const pinned of [false, true]) {
      const { entries, repository } = historyRepository();
      const writer = new OperationalHistoryService(repository);
      if (pinned) { await writer.resolveReviewEntryPin(assignment(SELECTION_FACTS.missionId)); }
      const before = structuredClone(entries);
      const previewed = await previewPolicyAction(SELECTION_FACTS, policyPorts({ writer, ...overrides }).ports);
      const label = `${name}, ${pinned ? 'pinned' : 'unpinned'}`;
      assert.deepEqual(entries, before, `${label}: preview writes no pin, decision or outcome row`);
      assert.deepEqual(previewed, await selectPolicyAction(SELECTION_FACTS, policyPorts({ writer, ...overrides }).ports), label);
    }
  }
});

test('preview loads the artifact a stored pin names and carries a pin read failure (TASK-2887.02)', async () => {
  const { repository } = historyRepository();
  const writer = new OperationalHistoryService(repository);
  await writer.resolveReviewEntryPin(assignment(SELECTION_FACTS.missionId));
  const loadedHashes: Array<string | undefined> = [];
  await previewPolicyAction(SELECTION_FACTS, policyPorts({ writer, loadPolicy: expected => {
    loadedHashes.push(expected);
    return { kind: 'artifact', hash: 'pinned-hash', artifact: parsedArtifact };
  } }).ports);
  assert.deepEqual(loadedHashes, [undefined, 'pinned-hash']);
  const unreadable = policyPorts();
  const previewed = await previewPolicyAction(SELECTION_FACTS, { ...unreadable.ports, writer: { ...unreadable.ports.writer,
    readReviewEntryPin: async () => { throw new Error('pin unreadable'); } } });
  assert.deepEqual(previewed, { action: null, failure: { kind: 'writer-failure', message: 'pin unreadable' } });
});

test('round selection returns the pinned concurrent rule (TASK-2867.08)', async () => {
  const active = policyPorts({ configuration: policyConfiguration });
  const selected = await selectPolicyRound(SELECTION_FACTS, active.ports);
  assert.deepEqual(selected, { plan: parsedArtifact.roundPlan, failure: null });
});

test('a test repair recommendation leaves the concurrent tests leg unscheduled (TASK-2877.01)', async () => {
  const artifact = { ...parsedArtifact, vectors: [{ action: 'repair-tests' as const, values: parsedArtifact.states.map(() => 20) }] };
  const active = policyPorts({ configuration: policyConfiguration,
    loadPolicy: () => ({ kind: 'artifact', hash: 'pinned-hash', artifact }),
    readHistory: async () => policyHistory([{ kind: 'verdict', check: 'tests', passed: false }], 'failed') });
  assert.equal((await selectPolicyAction(SELECTION_FACTS, active.ports)).action, 'repair-tests');
  assert.deepEqual(await selectPolicyRound(SELECTION_FACTS, active.ports), { plan: null, failure: null });
});

test('a transient selection failure is carried to the action-start record instead of a re-derived reason (TASK-2859.19)', async () => {
  const slow = policyPorts({ configuration: policyConfiguration, readHistory: () => new Promise<never>(() => {}) });
  const selection = await selectPolicyAction(SELECTION_FACTS, slow.ports);
  assert.equal(selection.failure?.kind, 'observation-timeout');
  const healthy = policyPorts({ configuration: policyConfiguration });
  assert.equal(await observePolicyReviewStart(startFacts({ selectionFailure: selection.failure }), healthy.ports), 'recorded');
  assert.equal(healthy.records[0]?.failureReason?.kind, 'observation-timeout', 'the record names the failure the selection met');
  assert.equal(healthy.records[0]?.artifactSha256, 'pinned-hash', 'the pinned artifact hash is kept on a carried fallback');
  assert.equal(healthy.records[0]?.changeIdentity, 'patch-123', 'the change identity is kept too');
  assert.equal(healthy.records[0]?.recommendedAction, null);

  const brokenPin = policyPorts({ configuration: policyConfiguration, writer: {
    recordReviewStartDecision: async () => true, readReviewEntryPin: async () => null, resolveReviewEntryPin: async () => { throw new Error('pin writer down'); },
    settleReviewStartOutcomes: async () => 0 } });
  const pinSelection = await selectPolicyAction({ ...SELECTION_FACTS }, brokenPin.ports);
  assert.equal(pinSelection.failure?.kind, 'writer-failure');
  const deterministic = await selectPolicyAction(SELECTION_FACTS, policyPorts({ configuration: policyConfiguration }).ports);
  assert.equal(deterministic.failure, null, 'a failure the start record re-derives identically is not carried');
});

test('artifact pin survives restart and artifact replacement (TASK-2859.19)', async () => {
  const { entries, repository } = historyRepository();
  const first = policyPorts({ writer: new OperationalHistoryService(repository) });
  assert.equal(await observePolicyReviewStart(startFacts({ missionId: missionId('task-pinned') }), first.ports), 'recorded');
  const assignmentRow = entries.find(entry => entry.eventType === REVIEW_ENTRY_PIN_EVENT);
  assert.ok(assignmentRow);
  assert.deepEqual(JSON.parse(assignmentRow.eventData), {
    schemaVersion: 1, idempotencyKey: 'review-entry:repository-1:task-pinned:patch-123:1',
    missionId: 'task-pinned', repositoryId: 'repository-1',
    changeIdentity: 'patch-123', actionSequence: 1,
    artifactSha256: 'pinned-hash', failureReason: null,
    recordedAt: JSON.parse(assignmentRow.eventData).recordedAt,
  });

  const expectedHashes: Array<string | undefined> = [];
  const restarted = policyPorts({
    configuration: { artifact: 'replacement.json' },
    writer: new OperationalHistoryService(repository),
    loadPolicy: expected => {
      expectedHashes.push(expected);
      return expected === 'pinned-hash'
        ? { kind: 'fixed', reason: 'hash-mismatch' }
        : { kind: 'artifact', hash: 'replacement-hash', artifact: parsedArtifact };
    },
  });
  assert.equal(await observePolicyReviewStart(startFacts({ missionId: missionId('task-pinned'),
    actualAction: 'human', agentRunId: null, verdictCorrelation: 'review:1:human' }), restarted.ports), 'recorded');
  assert.deepEqual(expectedHashes, [undefined, 'pinned-hash'], 'the pin is resolved first, then the pinned hash is loaded');
  const decisions = entries.filter(entry => entry.eventType === REVIEW_START_DECISION_EVENT)
    .map(entry => JSON.parse(entry.eventData) as ReviewStartDecision);
  assert.equal(decisions.at(-1)?.artifactSha256, 'pinned-hash');
  assert.equal(decisions.at(-1)?.failureReason?.kind, 'artifact-hash-mismatch');
  assert.equal(entries.filter(entry => entry.eventType === REVIEW_ENTRY_PIN_EVENT).length, 1);
});

test('a mission whose first pin write failed is pinned at the next evaluation, not demoted (TASK-2859.19 F13)', async () => {
  const { entries, repository } = historyRepository();
  const real = new OperationalHistoryService(repository);
  let failures = 1;
  const flaky = { recordReviewStartDecision: (input: ReviewStartDecisionInput) => real.recordReviewStartDecision(input),
    readReviewEntryPin: (input: ReviewEntryPinInput) => real.readReviewEntryPin(input),
    resolveReviewEntryPin: async (input: ReviewEntryPinInput) => {
      if (failures-- > 0) { throw new Error('pin writer down'); }
      return await real.resolveReviewEntryPin(input);
    },
    settleReviewStartOutcomes: async () => 0 };
  const fixture = policyPorts({ configuration: policyConfiguration, writer: flaky });
  const facts = { missionId: missionId('task-flaky-pin'), revision: 'abc1234' };
  const first = await selectPolicyAction(facts, fixture.ports);
  assert.equal(first.failure?.kind, 'writer-failure');
  const second = await selectPolicyAction(facts, fixture.ports);
  assert.equal(second.failure, null, 'the retry pinned the mission and the policy evaluated normally');
  assert.equal(entries.filter(entry => entry.eventType === REVIEW_ENTRY_PIN_EVENT).length, 1);
});

test('pin writer failure records a fixed fallback instead of stalling (TASK-2859.19)', async () => {
  const records: ReviewStartDecisionInput[] = [];
  const fixture = policyPorts({ configuration: { artifact: 'policy.json' }, writer: {
    readReviewEntryPin: async () => null, resolveReviewEntryPin: async () => { throw new Error('pin writer unavailable'); },
    recordReviewStartDecision: async input => { records.push(input); return true; },
    settleReviewStartOutcomes: async () => 0,
  } });
  assert.equal(await observePolicyReviewStart(startFacts({ missionId: missionId('task-contended') }), fixture.ports),
    'recorded');
  assert.equal(records[0]?.failureReason?.kind, 'writer-failure');
  assert.equal(records[0]?.failureReason?.message, 'pin writer unavailable');
});

test('entry and evaluation failures persist fixed reasons without unknown coercion (TASK-2859.18)', async () => {
  for (const reason of ['missing', 'invalid'] as const) {
    const { entries, repository } = historyRepository();
    const fixture = policyPorts({
      configuration: { artifact: 'policy.json' }, writer: new OperationalHistoryService(repository),
      loadPolicy: () => ({ kind: 'fixed', reason }),
    });
    assert.equal(await observePolicyReviewStart(startFacts({ missionId: missionId(`task-${reason}`) }), fixture.ports), 'recorded');
    const assignmentRecord = entries.find(entry => entry.eventType === REVIEW_ENTRY_PIN_EVENT);
    assert.ok(assignmentRecord);
    assert.equal((JSON.parse(assignmentRecord.eventData) as { failureReason: ReviewStartFailure }).failureReason.kind,
      `artifact-${reason}`);
    const recorded = entries.find(entry => entry.eventType === REVIEW_START_DECISION_EVENT);
    assert.ok(recorded);
    const row = JSON.parse(recorded.eventData) as ReviewStartDecision;
    assert.equal(row.failureReason?.kind, `artifact-${reason}`);
    assert.deepEqual(row.predictedPassProbability, { agent: null, human: null, tests: null });
  }

  const { entries, repository } = historyRepository();
  const failed = policyPorts({
    configuration: { artifact: 'policy.json' }, writer: new OperationalHistoryService(repository),
    readHistory: async () => { throw new Error('evaluation failed'); },
  });
  assert.equal(await observePolicyReviewStart(startFacts({ missionId: missionId('task-evaluation-failed') }), failed.ports), 'recorded');
  const failedDecision = entries.filter(entry => entry.eventType === REVIEW_START_DECISION_EVENT)
    .map(entry => JSON.parse(entry.eventData) as ReviewStartDecision).at(-1);
  assert.equal(failedDecision?.failureReason?.kind, 'policy-exception');
  assert.equal(failedDecision?.artifactSha256, 'pinned-hash');
});

test('a writer that outlives the deadline gets no second, contradictory decision row (TASK-2859.19 F14)', async () => {
  assert.equal(await observeReviewStartDecision(async () => decision(), { recordReviewStartDecision: () => new Promise<boolean>(() => {}) },
    () => {}, { deadlineMs: 5 }), 'write-timed-out');
  const writes: ReviewStartDecisionInput[] = [];
  const slow = policyPorts({ writer: { readReviewEntryPin: async () => null, resolveReviewEntryPin: async () => null, settleReviewStartOutcomes: async () => 0,
    recordReviewStartDecision: async input => { writes.push(input); await new Promise(resolve => setTimeout(resolve, 280)); return true; } } });
  assert.equal(await observePolicyReviewStart(startFacts(), slow.ports), 'write-timed-out');
  assert.equal(writes.length, 1, 'the original write is the only one; it keeps its known change identity');
  assert.equal(writes[0]?.changeIdentity, 'patch-123');
});
