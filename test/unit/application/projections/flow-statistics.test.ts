import test from 'node:test';
import assert from 'node:assert/strict';

import { flowStatistics, type FlowMissionFacts } from '../../../../src/application/projections/flow-statistics.js';
import { observedFlowMissions } from '../../../../src/application/projections/flow-mission-facts.js';
import { weeklyDecisionWindows } from '../../../../src/application/services/decision-window.js';
import { reviewStatisticsObservation } from '../../../fixtures/review-statistics.js';
import type { VerificationMeasurement } from '../../../../src/application/ports/verification-observation.js';
import { reviewStatistics } from '../../../../src/application/services/review-statistics.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { missionId } from '../../../../src/domain/mission.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { verificationStatistics } from '../../../../src/application/projections/verification-statistics.js';
import { MAX_RUNS_PER_MISSION, type RunRecord } from '../../../../src/application/run-history-types.js';
import './flow-verification-rounds.cases.js';
import { approvalSubmission, approvalTransition, flowFact, FLOW_POLICY_PLAN, policyStart, policyOutcome, policyHistory, completed, retainedRound, measuredGate } from '../../../fixtures/flow-policy-rounds.js';

function runRecord(runId: string, captureKind: 'agent' | 'coordinator', family: 'codex' | 'parallix',
  model: string | null, attempt: number, mission = 'launch-identity'): RunRecord {
  const startedAt = new Date(Date.parse('2026-11-03T11:00:00Z') + attempt * 1_000).toISOString();
  return {
    version: 1, runId, repositoryId: 'repo', missionId: mission, captureKind,
    operationId: `operation-${attempt}`, operationGeneration: attempt, sourceId: runId, revision: `revision-${attempt}`,
    configuredModel: model, dependencies: [], execution: null, role: captureKind === 'agent' ? 'execute' : 'coordinate',
    family: agentFamily(family), attempt, terminalHost: 'pipe', hostFallbackReason: null, tmux: null, supervisorPid: 1,
    state: 'exited', startedAt, endedAt: new Date(Date.parse(startedAt) + 1_000).toISOString(),
    exitCode: 0, signal: null, providerSessionId: null, redacted: false,
    streams: { stdout: { bytes: 0, retainedBytes: 0, omitted: [] },
      stderr: { bytes: 0, retainedBytes: 0, omitted: [] } }, sources: [], omissions: [],
  };
}

test('rebase applicability starts at each stage-specific retained observation (PX-0055.03)', () => {
  const lifecycle = [
    { repositoryId: 'repo', missionId: 'in-transit', fromStatus: 'active', toStatus: 'review', trigger: 'begin-review-preparation', agent: 'codex', occurredAt: '2026-11-04T11:00:00Z', idempotencyKey: 'old-review' },
    { repositoryId: 'repo', missionId: 'in-transit', fromStatus: 'integration', toStatus: 'done', trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'old-done' },
    { repositoryId: 'repo', missionId: 'fresh-mission', fromStatus: 'active', toStatus: 'review', trigger: 'begin-review-preparation', agent: 'codex', occurredAt: '2026-11-04T11:40:00Z', idempotencyKey: 'fresh-review' },
    { repositoryId: 'repo', missionId: 'fresh-mission', fromStatus: 'integration', toStatus: 'done', trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:10:00Z', idempotencyKey: 'fresh-done' },
  ] as const;
  const rebases = [
    { id: 'earlier-skip', repositoryId: 'repo', missionId: 'observed', operationId: 'direct', generation: 1,
      sourceId: 'direct-source', stage: 'direct-rebase', attempt: 1, outcome: 'inapplicable', inapplicability: 'not-requested',
      revisionBefore: null, revisionAfter: null, conflicts: [], occurredAt: '2026-11-04T10:00:00Z' },
    { id: 'collector-proof', repositoryId: 'repo', missionId: 'observed', operationId: 'operation', generation: 1,
      sourceId: 'source', stage: 'pre-review-rebase', attempt: 1, outcome: 'no-op', revisionBefore: 'a', revisionAfter: 'a',
      conflicts: [], occurredAt: '2026-11-04T11:36:00Z' },
    { id: 'integration-collector-proof', repositoryId: 'repo', missionId: 'observed', operationId: 'integration-operation', generation: 1,
      sourceId: 'integration-source', stage: 'integration-rebase', attempt: 1, outcome: 'no-op', revisionBefore: 'a', revisionAfter: 'a',
      conflicts: [], occurredAt: '2026-11-04T12:05:00Z' },
  ] as const;
  const operation = (id: string, mission: string, command: 'review:submit' | 'integrate:merge', createdAt: string, updatedAt: string) => ({
    id, repositoryId: repositoryId('repo'), missionId: missionId(mission), requestKey: id, command, generation: 1, phase: 'completed' as const,
    providerStarted: command === 'review:submit', agent: 'codex', reviewer: 'claude',
    originalStatus: command === 'integrate:merge' ? 'integration' as const : 'active' as const,
    previousAssignee: 'codex', owner: null, createdAt, updatedAt, reason: null,
  });
  const operations = [
    operation('old-review', 'in-transit', 'review:submit', '2026-11-04T10:50:00Z', '2026-11-04T11:10:00Z'),
    operation('fresh-integrate', 'in-transit', 'integrate:merge', '2026-11-04T11:50:00Z', '2026-11-04T12:01:00Z'),
    operation('fresh-review', 'fresh-mission', 'review:submit', '2026-11-04T11:37:00Z', '2026-11-04T11:41:00Z'),
    operation('fresh-integrate-2', 'fresh-mission', 'integrate:merge', '2026-11-04T12:06:00Z', '2026-11-04T12:11:00Z'),
  ];
  const facts = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations }, null, [], rebases);
  assert.deepEqual(facts.map(fact => [fact.missionId, fact.rebaseStages.map(stage => [stage.stage, stage.state])]), [
    ['in-transit', [['direct-rebase', 'inapplicable'], ['pre-review-rebase', 'historical-unavailable'], ['integration-rebase', 'historical-unavailable']]],
    ['fresh-mission', [['direct-rebase', 'inapplicable'], ['pre-review-rebase', 'absent'], ['integration-rebase', 'absent']]],
  ]);
  assert.deepEqual(observedFlowMissions({ repositoryId: 'repo', lifecycle, operations }, null, [], [], {
    'direct-rebase': rebases[0].occurredAt,
    'pre-review-rebase': rebases[1].occurredAt,
    'integration-rebase': rebases[2].occurredAt,
  })
    .map(fact => [fact.missionId, fact.rebaseStages]), facts.map(fact => [fact.missionId, fact.rebaseStages]),
  'mission filtering cannot erase the repository stage cutovers');
});

test('settled non-completing rebase workflow is interrupted rather than absent (PX-0055.03)', () => {
  const operation = { id: 'blocked-rebase', repositoryId: repositoryId('repo'), missionId: missionId('task-blocked'),
    requestKey: 'blocked-rebase', command: 'rebase:run' as const, generation: 1, phase: 'blocked' as const,
    providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'active' as const, previousAssignee: 'codex',
    owner: null, createdAt: '2026-11-04T11:40:00Z', updatedAt: '2026-11-04T11:41:00Z', reason: 'rebase failed' };
  const laterActive = { ...operation, id: 'later-active', requestKey: 'later-active', command: 'active:execute' as const,
    phase: 'completed' as const, createdAt: '2026-11-04T11:50:00Z', updatedAt: '2026-11-04T11:55:00Z', reason: null };
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-blocked', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const stage = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [operation, laterActive] }, null, [], [],
    { 'direct-rebase': '2026-11-04T11:36:00Z' })[0]!.rebaseStages.find(value => value.stage === 'direct-rebase');
  assert.deepEqual(stage, { stage: 'direct-rebase', state: 'interrupted', operationId: 'blocked-rebase', sourceId: null,
    reason: 'owning workflow settled blocked without a retained terminal rebase outcome', outcomes: [] });
});

test('implementation work alone does not imply a missing direct rebase (PX-0055.03)', () => {
  const operation = { id: 'implementation', repositoryId: repositoryId('repo'), missionId: missionId('task-implemented'),
    requestKey: 'implementation', command: 'active:execute' as const, generation: 1, phase: 'completed' as const,
    providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'active' as const, previousAssignee: 'codex',
    owner: null, createdAt: '2026-11-04T11:40:00Z', updatedAt: '2026-11-04T11:50:00Z', reason: null };
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-implemented', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const stage = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [operation] }, null, [], [],
    { 'direct-rebase': '2026-11-04T11:36:00Z' })[0]!.rebaseStages.find(value => value.stage === 'direct-rebase');
  assert.deepEqual(stage, { stage: 'direct-rebase', state: 'inapplicable', operationId: null, sourceId: null,
    reason: 'no direct rebase workflow was requested', outcomes: [] });
});

test('rejected stage evidence still establishes its collection cutover (PX-0055.03)', () => {
  const operation = { id: 'direct-owner', repositoryId: repositoryId('repo'), missionId: missionId('px-1'),
    requestKey: 'direct-owner', command: 'rebase:run' as const, generation: 1, phase: 'blocked' as const,
    providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'active' as const, previousAssignee: 'codex',
    owner: null, createdAt: '2026-11-04T11:10:00Z', updatedAt: '2026-11-04T11:20:00Z', reason: 'rebase interrupted' };
  const rejectedAt = '2026-11-04T11:05:00Z';
  const rejected = { eventType: 'flow.rebase', createdAt: rejectedAt, eventData: JSON.stringify({
    id: 'rejected-direct', repositoryId: 'repo', missionId: 'px-1', operationId: 'missing-operation', generation: 1,
    sourceId: 'rejected-source', stage: 'direct-rebase', attempt: 1, outcome: 'no-op', revisionBefore: 'a',
    revisionAfter: 'a', conflicts: [], occurredAt: rejectedAt,
  }) };
  const report = verificationStatistics({ repositoryId: 'repo', operations: [operation], history: [rejected], lifecycle: [
    { repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration', toStatus: 'done',
      occurredAt: '2026-11-04T11:30:00Z', trigger: 'land', agent: 'codex', idempotencyKey: 'done' },
  ] });
  assert.deepEqual(report.flowMissions[0]?.rebaseStages.find(stage => stage.stage === 'direct-rebase'), {
    stage: 'direct-rebase', state: 'interrupted', operationId: 'direct-owner', sourceId: null,
    reason: 'owning workflow settled blocked without a retained terminal rebase outcome', outcomes: [],
  });
  assert.ok(report.flowMissions[0]?.diagnostics.some(diagnostic => diagnostic.sourceId === 'rejected-source'));
});

test('rebase evidence survives a later workflow generation and reports the superseded activation (PX-0055.03 review F2)', () => {
  const operation = { id: 'advanced-operation', repositoryId: repositoryId('repo'), missionId: missionId('task-advanced'),
    requestKey: 'advanced-operation', command: 'active:execute' as const, generation: 2, phase: 'stopped' as const,
    providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'active' as const, previousAssignee: 'codex',
    owner: null, createdAt: '2026-11-03T15:20:00Z', updatedAt: '2026-11-03T15:30:00Z', reason: 'Stopped by operator' };
  const observation = (outcome: 'running' | 'conflict', at: string) => ({ eventType: 'flow.rebase', createdAt: at,
    eventData: JSON.stringify({ id: 'generation-one-rebase', repositoryId: 'repo', missionId: 'task-advanced',
      operationId: operation.id, generation: 1, sourceId: 'generation-one-source', stage: 'direct-rebase', attempt: 1,
      outcome, revisionBefore: 'before', revisionAfter: null, conflicts: outcome === 'conflict' ? ['shared.ts'] : [], occurredAt: at }) });
  const report = verificationStatistics({ repositoryId: 'repo', operations: [operation], history: [
    observation('running', '2026-11-03T15:24:43.901Z'), observation('conflict', '2026-11-03T15:24:44.070Z'),
  ], lifecycle: [{ repositoryId: 'repo', missionId: 'task-advanced', fromStatus: 'integration', toStatus: 'done',
    occurredAt: '2026-11-03T16:00:00Z', trigger: 'land', agent: 'codex', idempotencyKey: 'done' }] });
  assert.deepEqual(report.rebases.map(row => [row.generation, row.outcome]), [[1, 'running'], [1, 'conflict']]);
  assert.deepEqual(report.flowMissions[0]?.rebaseStages.find(stage => stage.stage === 'direct-rebase'), {
    stage: 'direct-rebase', state: 'interrupted', operationId: operation.id, sourceId: 'generation-one-source',
    reason: 'retained non-terminal rebase observation belongs to a superseded workflow generation', outcomes: ['conflict'],
  });
  assert.equal(report.flowMissions[0]?.diagnostics.some(diagnostic => diagnostic.message.includes('Rebase workflow join missing')), false);
});

test('rejected direct-rebase evidence cannot claim that no workflow was requested (PX-0055.03 review F1)', () => {
  const occurredAt = '2026-11-03T15:24:43.901Z';
  const report = verificationStatistics({ repositoryId: 'repo', operations: [], history: [{ eventType: 'flow.rebase', createdAt: occurredAt,
    eventData: JSON.stringify({ id: 'orphaned-rebase', repositoryId: 'repo', missionId: 'task-orphaned',
      operationId: 'missing-operation', generation: 1, sourceId: 'orphaned-source', stage: 'direct-rebase', attempt: 1,
      outcome: 'running', revisionBefore: 'before', revisionAfter: null, conflicts: [], occurredAt }) }], lifecycle: [
    { repositoryId: 'repo', missionId: 'task-orphaned', fromStatus: 'integration', toStatus: 'done', occurredAt,
      trigger: 'land', agent: 'codex', idempotencyKey: 'done' },
  ] });
  assert.deepEqual(report.flowMissions[0]?.rebaseStages.find(stage => stage.stage === 'direct-rebase'), {
    stage: 'direct-rebase', state: 'absent', operationId: 'missing-operation', sourceId: 'orphaned-source',
    reason: 'retained rebase evidence has no matching workflow identity', outcomes: [],
  });
  assert.ok(report.flowMissions[0]?.diagnostics.some(diagnostic => diagnostic.sourceId === 'orphaned-source'));
});

test('a conflict-only rebase is interrupted and retains the conflict sequence (PX-0055.03)', () => {
  const operation = { id: 'conflicted-rebase', repositoryId: repositoryId('repo'), missionId: missionId('task-conflicted'),
    requestKey: 'conflicted-rebase', command: 'rebase:run' as const, generation: 1, phase: 'interrupted' as const,
    providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'active' as const, previousAssignee: 'codex',
    owner: null, createdAt: '2026-11-04T11:40:00Z', updatedAt: '2026-11-04T11:41:00Z', reason: 'resolution interrupted' };
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-conflicted', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const conflicts = [{ id: 'conflict-run', repositoryId: 'repo', missionId: 'task-conflicted', operationId: 'conflicted-rebase',
    generation: 1, sourceId: 'conflict-source', stage: 'direct-rebase', attempt: 1, outcome: 'conflict',
    revisionBefore: 'a', revisionAfter: null, conflicts: ['shared.ts'], occurredAt: '2026-11-04T11:40:30Z' }] as const;
  const mission = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [operation] }, null, [], conflicts)[0]!;
  assert.deepEqual(mission.rebaseRuns, [{ id: 'conflict-run', operationId: 'conflicted-rebase',
    operationCommand: 'rebase:run', stage: 'direct-rebase', outcomes: ['conflict'] }]);
  assert.deepEqual(mission.rebaseStages.find(value => value.stage === 'direct-rebase'), {
    stage: 'direct-rebase', state: 'interrupted', operationId: 'conflicted-rebase', sourceId: 'conflict-source',
    reason: 'owning workflow settled interrupted without a retained terminal rebase outcome', outcomes: ['conflict'],
  });
});

test('a later measured rebase outcome supersedes an earlier inapplicable publication (PX-0055.03)', () => {
  const operation = { id: 'direct-rebase', repositoryId: repositoryId('repo'), missionId: missionId('task-rebased'),
    requestKey: 'direct-rebase', command: 'rebase:run' as const, generation: 1, phase: 'completed' as const,
    providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'active' as const, previousAssignee: 'codex',
    owner: null, createdAt: '2026-11-04T11:00:00Z', updatedAt: '2026-11-04T11:02:00Z', reason: null };
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-rebased', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const rebases = [
    { id: 'skip', repositoryId: 'repo', missionId: 'task-rebased', operationId: 'direct-rebase', generation: 1,
      sourceId: 'skip', stage: 'direct-rebase', attempt: 1, outcome: 'inapplicable', inapplicability: 'not-needed',
      revisionBefore: null, revisionAfter: null, conflicts: [], occurredAt: '2026-11-04T11:00:30Z' },
    { id: 'run', repositoryId: 'repo', missionId: 'task-rebased', operationId: 'direct-rebase', generation: 1,
      sourceId: 'run', stage: 'direct-rebase', attempt: 1, outcome: 'no-op', revisionBefore: 'a', revisionAfter: 'a',
      conflicts: [], occurredAt: '2026-11-04T11:01:00Z' },
  ] as const;
  const stage = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [operation] }, null, [], rebases)[0]!
    .rebaseStages.find(value => value.stage === 'direct-rebase');
  assert.deepEqual(stage, { stage: 'direct-rebase', state: 'measured', operationId: 'direct-rebase', sourceId: 'run',
    reason: 'retained terminal rebase outcome', outcomes: ['no-op'] });
});

test('missing applicable rebase observations are diagnostics rather than observed zeroes (TASK-2836)', () => {
  const fact = flowFact({ missionId: 'task-missing-integration-rebase',
    window: { startedAt: '2026-11-03T11:00:00Z', finishedAt: '2026-11-03T12:00:00Z' },
    gateRuns: [], rebaseRuns: [{ id: 'pre', operationId: 'pre', stage: 'pre-review-rebase', outcomes: ['no-op'] }],
    rebaseStages: [
      { stage: 'direct-rebase', state: 'inapplicable', operationId: null, sourceId: null, reason: 'not requested', outcomes: [] },
      { stage: 'pre-review-rebase', state: 'measured', operationId: 'pre', sourceId: 'pre', reason: 'terminal outcome', outcomes: ['no-op'] },
      { stage: 'integration-rebase', state: 'absent', operationId: 'integration', sourceId: null, reason: 'missing', outcomes: [] },
    ],
    lead: { queued: 0, recoveries: 0, escalations: 0 }, actualAgentLaunches: 1,
    agentLaunches: [{ runId: 'run', startedAt: '2026-11-03T11:00:00Z', family: 'codex', model: 'gpt-6.1-sol' }],
    observedDisqualifiers: [], reviewStatistics: reviewStatisticsObservation('codex', 0),
    diagnostics: [{ kind: 'identity', state: 'absent', repositoryId: 'repo', missionId: 'task-missing-integration-rebase',
      operationId: null, sourceId: null, stage: 'workflow-operation',
      message: '1 unreadable workflow operation row excluded from FLOW statistics', recovery: 'inspect retained workflow operation rows' }],
    ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 3_600_000 }] });
  const result = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.equal(result.graph.nodes.find(node => node.id === 'rebase')?.count, 1);
  assert.equal(result.graph.nodes.find(node => node.id === 'rebase')?.observedMissions, 1);
  assert.equal(result.observation.complete, 0);
  assert.ok(result.defects.includes('1 unreadable workflow operation row excluded from FLOW statistics; inspect retained workflow operation rows'));
  assert.deepEqual(result.rebaseStages.visible.filter(stage => stage.state === 'absent')
    .map(stage => stage.stage), ['integration-rebase']);
});

test('rejected rebase evidence remains a named FLOW diagnostic instead of reading as missing evidence (PX-0055.03)', () => {
  const fact = flowFact({ missionId: 'rejected-integration-rebase', reviewStatistics: reviewStatisticsObservation('codex', 0),
    rebaseStages: [
      { stage: 'direct-rebase', state: 'inapplicable', operationId: null, sourceId: null, reason: 'not requested', outcomes: [] },
      { stage: 'pre-review-rebase', state: 'inapplicable', operationId: null, sourceId: null, reason: 'not configured', outcomes: [] },
      { stage: 'integration-rebase', state: 'absent', operationId: 'integrate', sourceId: null,
        reason: 'no accepted terminal observation', outcomes: [] },
    ], diagnostics: [{ kind: 'identity', state: 'absent', repositoryId: 'repo', missionId: 'rejected-integration-rebase',
      operationId: 'integrate', sourceId: 'src-rejected', stage: 'integration-rebase',
      message: 'Rebase workflow join missing for rejected-integration-rebase source src-rejected',
      recovery: 'inspect retained workflow operation identity' }] });

  const result = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.deepEqual(result.defects.filter(defect => defect.includes('Rebase workflow join missing')), [
    'Rebase workflow join missing for rejected-integration-rebase source src-rejected (operation=integrate, source=src-rejected); inspect retained workflow operation identity',
  ]);
  assert.equal(result.defects.some(defect => defect.includes('Integration rebase observations missing')), false,
    'the stage list owns missing-state presentation; retained rejected evidence keeps its identity diagnostic');
  assert.deepEqual(result.observation, { complete: 0, partial: 1, unobserved: 0 });
});

test('FLOW completeness includes applicable rebases and unplaced return provenance (PX-0055.03)', () => {
  const unplacedReturn = reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [{
    identity: 'judgment:unplaced', author: 'codex', at: '2026-11-03T11:30:00Z', source: 'judgment',
  }] });
  const fact = flowFact({ missionId: 'elapsed-only-complete',
    window: { startedAt: '2026-11-03T11:00:00Z', finishedAt: '2026-11-03T12:00:00Z' },
    ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 3_600_000 }],
    rebaseStages: [
      { stage: 'direct-rebase', state: 'inapplicable', operationId: null, sourceId: null, reason: 'not requested', outcomes: [] },
      { stage: 'pre-review-rebase', state: 'absent', operationId: 'review', sourceId: null, reason: 'missing', outcomes: [] },
      { stage: 'integration-rebase', state: 'absent', operationId: 'integrate', sourceId: null, reason: 'missing', outcomes: [] },
    ], reviewStatistics: unplacedReturn });

  const result = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.deepEqual(result.observation, { complete: 0, partial: 1, unobserved: 0 },
    'the existing observation summary includes every applicable FLOW fact');
  assert.deepEqual(result.rebaseStages.visible.filter(stage => stage.state === 'absent')
    .map(stage => stage.stage), ['integration-rebase', 'pre-review-rebase']);
  assert.ok(result.defects.includes('Return judgment:unplaced has unplaced provenance for repo/elapsed-only-complete; inspect retained return producer context'));
  assert.equal(result.defects.filter(defect => defect.includes('unplaced provenance')).length, 1,
    'one unplaced return has one diagnostic');
});

test('workflow returns without a retained sending stage remain incomplete (PX-0055.04)', () => {
  const missingReturn = (identity: string, at: string) => reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [{
    identity, author: 'codex', at, source: 'rebound',
    origin: { actor: 'workflow', stage: 'workflow', decisionIdentity: identity, revision: null,
      sender: 'parallix', cause: 'rebound' },
  }] });
  const result = flowStatistics([
    flowFact({ missionId: 'pre-instrumentation', reviewStatistics: missingReturn('lane:pre', '2026-11-03T10:30:00Z'),
      returnProvenanceCutover: '2026-11-03T11:00:00Z', returnProvenanceStartedAt: '2026-11-03T10:00:00Z',
      ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 1 }] }),
    flowFact({ missionId: 'straddling', reviewStatistics: missingReturn('lane:straddling', '2026-11-03T11:30:00Z'),
      returnProvenanceCutover: '2026-11-03T11:00:00Z', returnProvenanceStartedAt: '2026-11-03T10:00:00Z',
      ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 1 }] }),
    flowFact({ missionId: 'fully-fresh', reviewStatistics: missingReturn('lane:fresh', '2026-11-03T11:30:00Z'),
      returnProvenanceCutover: '2026-11-03T11:00:00Z', returnProvenanceStartedAt: '2026-11-03T11:10:00Z',
      ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 1 }] }),
  ],
  weeklyDecisionWindows('2026-11-03', 'UTC')).current;

  assert.deepEqual(result.observation, { complete: 0, partial: 3, unobserved: 0 },
    'a known workflow actor does not make its missing sending stage complete');
  assert.deepEqual(result.returns.map(item => [item.identity, item.coverage]), [
    ['lane:pre', 'pre-instrumentation'], ['lane:straddling', 'straddling'], ['lane:fresh', 'fully-fresh'],
  ]);
  assert.ok(result.defects.some(defect => defect.includes('lane:pre') && defect.includes('pre-instrumentation workflow')));
  assert.ok(result.defects.some(defect => defect.includes('lane:straddling') && defect.includes('straddling workflow')));
  assert.ok(result.defects.some(defect => defect.includes('lane:fresh') && defect.includes('fully fresh workflow')));
});

test('the first retained staged return establishes the return-provenance cutover (PX-0055.04)', () => {
  const lifecycle = [
    { repositoryId: 'foreign', missionId: 'foreign-cutover', fromStatus: 'review', toStatus: 'active',
      trigger: 'rebound-to-active', agent: 'codex', occurredAt: '2026-11-03T10:00:00Z', idempotencyKey: 'foreign-return',
      returnIdentity: { stage: 'agent-review', operationId: null, operationGeneration: null } },
    { repositoryId: 'repo', missionId: 'cutover-proof', fromStatus: 'review', toStatus: 'active',
      trigger: 'rebound-to-active', agent: 'codex', occurredAt: '2026-11-03T11:00:00Z', idempotencyKey: 'return',
      returnIdentity: { stage: 'agent-review', operationId: null, operationGeneration: null } },
    { repositoryId: 'repo', missionId: 'classified', fromStatus: 'integration', toStatus: 'done',
      trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-03T12:00:00Z', idempotencyKey: 'done' },
  ] as const;

  const observed = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [] }, null, [], []);

  assert.equal(observed.find(mission => mission.missionId === 'classified')?.returnProvenanceCutover,
    '2026-11-03T11:00:00Z');
});

test('a staged rebound repair alone establishes the return-provenance cutover (PX-0055.04)', () => {
  const lifecycle = [
    { repositoryId: 'repo', missionId: 'fresh', fromStatus: 'active', toStatus: 'review',
      trigger: 'review-submit', agent: 'codex', occurredAt: '2026-11-03T10:30:00Z', idempotencyKey: 'begin' },
    { repositoryId: 'repo', missionId: 'fresh', fromStatus: 'integration', toStatus: 'done',
      trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-03T12:00:00Z', idempotencyKey: 'done' },
  ] as const;
  const repair = (repositoryId: string | undefined, occurredAt: string) => ({ missionId: 'fresh', occurrenceId: 'r',
    reasonKind: 'gate', area: null, agent: 'codex', headBefore: null, occurredAt,
    returnIdentity: { stage: 'pre-review-rebase' as const, operationId: null, operationGeneration: null },
    ...(repositoryId ? { repositoryId } : {}) });
  const cutover = (reboundRepairs: ReturnType<typeof repair>[]) => observedFlowMissions(
    { repositoryId: 'repo', lifecycle, operations: [], reboundRepairs }, null, [], [])[0]?.returnProvenanceCutover;

  assert.equal(cutover([repair('repo', '2026-11-03T10:00:00Z')]), '2026-11-03T10:00:00Z');
  assert.equal(cutover([repair('foreign', '2026-11-03T10:00:00Z'), repair(undefined, '2026-11-03T09:00:00Z')]), null);
});

test('placed workflow returns do not manufacture FLOW diagnostics (PX-0055.03)', () => {
  const placedReturn = reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [{
    identity: 'repair:placed', author: 'codex', at: '2026-11-03T11:30:00Z', source: 'repair',
  }] });
  const fact = flowFact({ missionId: 'placed-return', reviewStatistics: placedReturn,
    ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 1 }] });
  const result = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.deepEqual(result.observation, { complete: 1, partial: 0, unobserved: 0 });
  assert.equal(result.defects.some(defect => defect.includes('unplaced provenance')), false);
});

test('model identity has one run-diagnostic owner and is not re-derived from launches (PX-0055.03)', () => {
  const modelDefect = { kind: 'model', state: 'absent', repositoryId: 'repo', missionId: 'one-model-defect',
    operationId: null, sourceId: 'run-missing-model', stage: 'agent-run',
    message: 'Concrete model identity missing for repo/one-model-defect run run-missing-model',
    recovery: 'inspect retained run history' } as const;
  const fact = flowFact({ missionId: 'one-model-defect', reviewStatistics: reviewStatisticsObservation('codex', 0),
    ownership: [{ step: 'implement', actor: 'codex', model: null, state: 'working', durationMs: 1 }],
    agentLaunches: [{ runId: 'run-missing-model', startedAt: '2026-11-03T11:00:00Z', family: 'codex', model: null }],
    diagnostics: [modelDefect] });
  const defects = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current.defects;
  assert.deepEqual(defects.filter(defect => defect.includes('Concrete model identity missing')), [
    'Concrete model identity missing for repo/one-model-defect run run-missing-model (source=run-missing-model); inspect retained run history',
  ]);
});

test('retained run cap makes otherwise complete FLOW attribution a lower bound (PX-0055.04)', () => {
  const startedAt = '2026-11-03T11:00:00Z';
  const mission = 'retained-run-cap';
  const lifecycle = [{ repositoryId: 'repo', missionId: mission, fromStatus: 'integration', toStatus: 'done',
    occurredAt: '2026-11-03T12:00:00Z', trigger: 'land', agent: 'codex', idempotencyKey: 'done' }] as const;
  const runs = [
    ...Array.from({ length: 30 }, (_, index) => runRecord(
      `retained-agent-${index + 1}`, 'agent', 'codex', 'gpt-6.1-sol', index, mission)),
    ...Array.from({ length: MAX_RUNS_PER_MISSION - 30 }, (_, index) => runRecord(
      `retained-coordinator-${index + 1}`, 'coordinator', 'parallix', null, index + 30, mission)),
  ];
  const observed = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [], runs }, null, [], [])[0]!;
  assert.equal(observed.actualAgentLaunches, 30);
  assert.equal(observed.agentLaunchesLowerBound, true,
    'the union of retained agent and coordinator captures owns the retention bound');

  const baseline = flowFact({ missionId: mission,
    window: { startedAt, finishedAt: '2026-11-03T12:00:00Z' },
    ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 3_600_000 }],
    reviewStatistics: reviewStatisticsObservation('codex', 0) });
  const fact = { ...baseline, ...observed, window: baseline.window, ownership: baseline.ownership,
    rebaseStages: baseline.rebaseStages };

  const result = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.deepEqual(result.observation, { complete: 0, partial: 1, unobserved: 0 },
    'reaching the retained-run cap means retired launch identities and models cannot be certified complete');
  assert.equal(result.extraAgentLaunches.lowerBound, true,
    'the observed launch count remains an explicit lower bound instead of inventing retired runs');
  assert.ok(result.defects.includes(
    'Agent launch attribution is retention-bounded for repo/retained-run-cap; inspect retained run history; launch and model totals are lower bounds'));
});

test('supplied launch-history coverage owns the lower bound and compact launches count with retained runs (px-0068.05)', () => {
  const mission = 'task-launch-coverage';
  const lifecycle = [{ repositoryId: 'repo', missionId: mission, fromStatus: 'integration', toStatus: 'done',
    occurredAt: '2026-11-03T12:00:00Z', trigger: 'land', agent: 'codex', idempotencyKey: 'done' }] as const;
  const runs = Array.from({ length: MAX_RUNS_PER_MISSION }, (_, index) => runRecord(
    `retained-coordinator-${index + 1}`, 'coordinator', 'parallix', null, index, mission));
  const launch = { runId: 'retired-agent', sourceId: 'retired-agent', repositoryId: repositoryId('repo'), missionId: missionId(mission),
    family: agentFamily('codex'), role: 'execute', attempt: 1, startedAt: '2026-11-03T11:00:00Z', endedAt: null,
    operationId: null, operationGeneration: null, model: 'gpt-6.1-sol' };
  const observe = (bounded: readonly string[]) => observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [], runs,
    flowLaunchHistory: new Map([[mission, { launches: [launch], incomplete: bounded.includes(mission) }]]) }, null, [], [])[0]!;
  assert.deepEqual([observe([]).actualAgentLaunches, observe([]).agentLaunchesLowerBound], [1, false],
    'retained captures at the cap no longer bound a history whose launch identities were all kept');
  assert.deepEqual([observe([mission]).actualAgentLaunches, observe([mission]).agentLaunchesLowerBound], [1, true]);
  assert.deepEqual(observe([]).agentLaunches.map(launch => launch.model), ['gpt-6.1-sol']);
});

test('capped coordinator-only history keeps agent launch and model facts unavailable (PX-0055.04)', () => {
  const mission = 'coordinator-only-cap';
  const lifecycle = [{ repositoryId: 'repo', missionId: mission, fromStatus: 'integration', toStatus: 'done',
    occurredAt: '2026-11-03T12:00:00Z', trigger: 'land', agent: 'codex', idempotencyKey: 'done' }] as const;
  const runs = Array.from({ length: MAX_RUNS_PER_MISSION }, (_, index) => runRecord(
    `retained-coordinator-${index + 1}`, 'coordinator', 'parallix', null, index, mission));
  const observed = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [], runs }, null, [], [])[0]!;

  assert.equal(observed.actualAgentLaunches, null,
    'a capped population without an agent identity is unavailable, not a measured zero');
  assert.equal(observed.agentLaunchesLowerBound, true);
  assert.deepEqual(observed.agentLaunches, []);

  const baseline = flowFact({ missionId: mission,
    window: { startedAt: '2026-11-03T11:00:00Z', finishedAt: '2026-11-03T12:00:00Z' },
    ownership: [{ step: 'implement', actor: 'codex', model: 'gpt-6.1-sol', state: 'working', durationMs: 3_600_000 }],
    reviewStatistics: reviewStatisticsObservation('codex', 0) });
  const result = flowStatistics([{ ...baseline, ...observed, window: baseline.window, ownership: baseline.ownership,
    rebaseStages: baseline.rebaseStages }], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.deepEqual({ total: result.extraAgentLaunches.total, n: result.extraAgentLaunches.n,
    lowerBound: result.extraAgentLaunches.lowerBound }, { total: null, n: 0, lowerBound: true });
  assert.ok(result.defects.includes(
    'Agent launch identities are unavailable within retention-bounded history for repo/coordinator-only-cap; inspect retained run history; no retained agent identity remains, so launch and model totals are unavailable rather than zero'));
});

test('FLOW launch attribution excludes coordinator captures and preserves retry models (PX-0055.04)', () => {
  const lifecycle = [{ repositoryId: 'repo', missionId: 'launch-identity', fromStatus: 'integration', toStatus: 'done',
    occurredAt: '2026-11-03T12:00:00Z', trigger: 'land', agent: 'codex', idempotencyKey: 'done' }] as const;
  const observed = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [], runs: [
    runRecord('workflow-coordinator', 'coordinator', 'parallix', null, 1),
    runRecord('agent-codex-first', 'agent', 'codex', 'gpt-6.1-sol', 1),
    runRecord('agent-codex-replacement', 'agent', 'codex', 'gpt-6.1-terra', 2),
  ] }, null, [], [])[0]!;

  assert.equal(observed.actualAgentLaunches, 2, 'coordinator history is not an agent launch');
  assert.equal(observed.agentLaunchesLowerBound, false);
  assert.deepEqual(observed.agentLaunches.map(({ runId, family, model }) => ({ runId, family, model })), [
    { runId: 'agent-codex-first', family: 'codex', model: 'gpt-6.1-sol' },
    { runId: 'agent-codex-replacement', family: 'codex', model: 'gpt-6.1-terra' },
  ], 'retries and replacements retain the actor and model recorded by the run-history owner');
});

test('rebase completeness distinguishes observed zero, running, interrupted and inapplicable stages (PX-0055.03)', () => {
  const fact = flowFact({ missionId: 'typed-rebase-states', reviewStatistics: reviewStatisticsObservation('codex', 0),
    rebaseStages: [
      { stage: 'direct-rebase', state: 'measured', operationId: 'direct', sourceId: 'direct-source',
        reason: 'retained terminal rebase outcome', outcomes: ['no-op'] },
      { stage: 'pre-review-rebase', state: 'running', operationId: 'review', sourceId: 'review-source',
        reason: 'owning workflow is still running', outcomes: [] },
      { stage: 'integration-rebase', state: 'interrupted', operationId: 'integrate', sourceId: 'integrate-source',
        reason: 'running observation has no retained terminal outcome', outcomes: [] },
    ] });
  const result = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.deepEqual(result.rebaseStages.visible.map(({ stage, state, outcomes }) => ({ stage, state, outcomes })), [
    { stage: 'integration-rebase', state: 'interrupted', outcomes: [] },
    { stage: 'pre-review-rebase', state: 'running', outcomes: [] },
    { stage: 'direct-rebase', state: 'measured', outcomes: ['no-op'] },
  ]);
  assert.deepEqual(result.observation, { complete: 0, partial: 1, unobserved: 0 });
});

test('all eligible stage owners retain per-operation rebase coverage (PX-0055.03 review F10)', () => {
  const operation = (id: string, createdAt: string, updatedAt: string) => ({
    id, repositoryId: repositoryId('repo'), missionId: missionId('task-returned'), requestKey: id,
    command: 'review:submit' as const, generation: 1, phase: 'completed' as const, providerStarted: true,
    agent: 'codex', reviewer: 'claude', originalStatus: 'active' as const, previousAssignee: 'codex', owner: null,
    createdAt, updatedAt, reason: null,
  });
  const operations = [
    operation('first-review', '2026-11-04T11:00:00Z', '2026-11-04T11:10:00Z'),
    operation('second-review', '2026-11-04T11:20:00Z', '2026-11-04T11:30:00Z'),
    operation('third-review', '2026-11-04T11:40:00Z', '2026-11-04T11:50:00Z'),
  ];
  const lifecycle = [
    { repositoryId: 'repo', missionId: 'task-returned', fromStatus: 'active', toStatus: 'review',
      trigger: 'begin-review-preparation', agent: 'codex', occurredAt: '2026-11-04T11:05:00Z', idempotencyKey: 'first' },
    { repositoryId: 'repo', missionId: 'task-returned', fromStatus: 'active', toStatus: 'review',
      trigger: 'begin-review-preparation', agent: 'codex', occurredAt: '2026-11-04T11:25:00Z', idempotencyKey: 'second' },
    { repositoryId: 'repo', missionId: 'task-returned', fromStatus: 'integration', toStatus: 'done',
      trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' },
  ] as const;
  const rebases = [{ id: 'third-rebase', repositoryId: 'repo', missionId: 'task-returned',
    operationId: 'third-review', generation: 1, sourceId: 'third-source', stage: 'pre-review-rebase', attempt: 1,
    outcome: 'no-op', revisionBefore: 'a', revisionAfter: 'a', conflicts: [], occurredAt: '2026-11-04T11:44:00Z' }] as const;
  const mission = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations }, null, [], rebases,
    { 'pre-review-rebase': '2026-11-04T10:00:00Z' })[0]!;
  assert.deepEqual(mission.rebaseStages.filter(stage => stage.stage === 'pre-review-rebase')
    .map(({ operationId, state }) => ({ operationId, state })), [
    { operationId: 'first-review', state: 'absent' },
    { operationId: 'second-review', state: 'absent' },
    { operationId: 'third-review', state: 'measured' },
  ]);
  assert.deepEqual(flowStatistics([flowFact({ missionId: mission.missionId,
    reviewStatistics: reviewStatisticsObservation('codex', 0), rebaseStages: mission.rebaseStages })],
  weeklyDecisionWindows('2026-11-03', 'UTC')).current.observation, { complete: 0, partial: 1, unobserved: 0 });
});

test('short-circuited stage owners do not manufacture missing rebase evidence (PX-0055.03 review F9)', () => {
  const operations = ['active', 'review'].map((originalStatus, index) => ({
    id: `short-circuit-${originalStatus}`, repositoryId: repositoryId('repo'), missionId: missionId('task-short-circuit'),
    requestKey: `short-circuit-${originalStatus}`, command: 'review:submit' as const, generation: 1,
    phase: 'completed' as const, providerStarted: false, agent: null, reviewer: null,
    originalStatus: originalStatus as 'active' | 'review', previousAssignee: 'codex', owner: null,
    createdAt: `2026-11-04T11:${index}0:00Z`, updatedAt: `2026-11-04T11:${index}1:00Z`, reason: null,
  }));
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-short-circuit', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const mission = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations }, null, [], [],
    { 'pre-review-rebase': '2026-11-04T10:00:00Z' })[0]!;
  assert.deepEqual(mission.rebaseStages.filter(stage => stage.stage === 'pre-review-rebase'), [{
    stage: 'pre-review-rebase', state: 'historical-unavailable', operationId: null, sourceId: null,
    reason: 'owning workflow identity is not retained', outcomes: [],
  }]);
});

test('completed active and review integrations retain missing rebase provenance (PX-0055.03 review F11)', () => {
  const operations = ['active', 'review'].map((originalStatus, index) => ({
    id: `integrate-from-${originalStatus}`, repositoryId: repositoryId('repo'), missionId: missionId('task-integrate'),
    requestKey: `integrate-from-${originalStatus}`, command: 'integrate:merge' as const, generation: 1,
    phase: 'completed' as const, providerStarted: false, agent: 'codex', reviewer: null,
    originalStatus: originalStatus as 'active' | 'review', previousAssignee: 'codex', owner: null,
    createdAt: `2026-11-04T11:${index}0:00Z`, updatedAt: `2026-11-04T11:${index}5:00Z`, reason: null,
  }));
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-integrate', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const mission = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations }, null, [], [],
    { 'integration-rebase': '2026-11-04T10:00:00Z' })[0]!;
  assert.deepEqual(mission.rebaseStages.filter(stage => stage.stage === 'integration-rebase')
    .map(({ operationId, state }) => ({ operationId, state })), [
    { operationId: 'integrate-from-active', state: 'absent' },
    { operationId: 'integrate-from-review', state: 'absent' },
  ]);
});

test('a later stage-owning workflow retains its missing rebase evidence (PX-0055.03 review F7)', () => {
  const operation = (id: string, createdAt: string, updatedAt: string) => ({
    id, repositoryId: repositoryId('repo'), missionId: missionId('task-returned-again'), requestKey: id,
    command: 'review:submit' as const, generation: 1, phase: 'completed' as const, providerStarted: true,
    agent: 'codex', reviewer: 'claude', originalStatus: 'active' as const, previousAssignee: 'codex', owner: null,
    createdAt, updatedAt, reason: null,
  });
  const operations = [
    operation('first-review', '2026-11-04T11:00:00Z', '2026-11-04T11:10:00Z'),
    operation('second-review', '2026-11-04T11:20:00Z', '2026-11-04T11:30:00Z'),
  ];
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-returned-again', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const rebases = [{ id: 'first-rebase', repositoryId: 'repo', missionId: 'task-returned-again',
    operationId: 'first-review', generation: 1, sourceId: 'first-source', stage: 'pre-review-rebase', attempt: 1,
    outcome: 'no-op', revisionBefore: 'a', revisionAfter: 'a', conflicts: [], occurredAt: '2026-11-04T11:04:00Z' }] as const;
  const mission = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations }, null, [], rebases,
    { 'pre-review-rebase': '2026-11-04T10:00:00Z' })[0]!;
  assert.deepEqual(mission.rebaseStages.filter(stage => stage.stage === 'pre-review-rebase')
    .map(({ operationId, state }) => ({ operationId, state })), [
    { operationId: 'first-review', state: 'measured' },
    { operationId: 'second-review', state: 'absent' },
  ]);
});

test('an observed rebase stage retains its authoritative workflow operation identity (PX-0055.03)', () => {
  const operation = { id: 'integration-repair-review', repositoryId: repositoryId('repo'), missionId: missionId('task-repair'),
    requestKey: 'integration-repair-review', command: 'review:submit' as const, generation: 1, phase: 'blocked' as const,
    providerStarted: true, agent: 'codex', reviewer: 'claude', originalStatus: 'review' as const,
    previousAssignee: 'codex', owner: null, createdAt: '2026-11-04T11:00:00Z', updatedAt: '2026-11-04T11:10:00Z', reason: null };
  const lifecycle = [{ repositoryId: 'repo', missionId: 'task-repair', fromStatus: 'integration', toStatus: 'done',
    trigger: 'integrate', agent: 'codex', occurredAt: '2026-11-04T12:00:00Z', idempotencyKey: 'done' }] as const;
  const rebases = [{ id: 'failed-integration', repositoryId: 'repo', missionId: 'task-repair',
    operationId: operation.id, generation: 1, sourceId: 'failed-source', stage: 'integration-rebase', attempt: 1,
    outcome: 'failed', revisionBefore: 'a', revisionAfter: null, conflicts: [], occurredAt: '2026-11-04T11:05:00Z' }] as const;
  const stage = observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [operation] }, null, [], rebases)[0]!
    .rebaseStages.find(value => value.stage === 'integration-rebase');
  assert.deepEqual(stage, { stage: 'integration-rebase', state: 'measured', operationId: operation.id,
    sourceId: 'failed-source', reason: 'retained terminal rebase outcome', outcomes: ['failed'] });
});

test('FLOW keeps measured subset values and excludes reused-only gate batches (TASK-2836)', () => {
  const lifecycle = [{ repositoryId: 'repo', missionId: 'px-1', fromStatus: 'backlog', toStatus: 'refined', occurredAt: '2026-11-03T10:00:00Z', trigger: 'refine', agent: 'human', idempotencyKey: 'r' },
    { repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration', toStatus: 'done', occurredAt: '2026-11-03T12:00:00Z', trigger: 'land', agent: 'codex', idempotencyKey: 'd' }];
  const reused = { id: 'reused', repositoryId: 'repo', missionId: 'px-1', operationId: null, revision: 'r', batchId: 'reuse', gate: 'unit', command: 'unit', phase: 'handoff', after: [], requestedAt: '2026-11-03T11:00:00Z', startedAt: null, finishedAt: '2026-11-03T11:00:01Z', result: 'reused', failureReason: null, exitCode: 0, wallMs: null, cpu: null, profile: null } satisfies VerificationMeasurement;
  assert.deepEqual(observedFlowMissions({ repositoryId: 'repo', lifecycle, operations: [] }, null, [reused], [])[0]?.gateRuns, []);
  const observedReview = reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [{ identity: 'repair:1', author: 'codex', at: '2026-11-03T11:00:00Z', source: 'repair' }] });
  const measured = flowFact({ missionId: 'measured', actualAgentLaunches: 2, agentLaunchesLowerBound: true, reviewStatistics: { ...observedReview,
    sendBacks: { ...observedReview.sendBacks, human: { numerator: 1, eligibleEpisodes: 2, coverage: 1,
      rate: { state: 'measured', value: 0.5 } } } } });
  const projected = flowStatistics([measured, { ...measured, missionId: 'missing', actualAgentLaunches: null, observedDisqualifiers: null, reviewStatistics: reviewStatistics(null) }], weeklyDecisionWindows('2026-11-03', 'UTC')).current;
  assert.deepEqual(projected.extraAgentLaunches, { total: 1, meanPerMission: 1, n: 1, lowerBound: true, reworkJobs: 1, reworkMeanPerMission: 1, reworkN: 1 });
  assert.deepEqual(projected.sendBacks.human, { numerator: 1, denominator: 2, observed: 1, population: 2,
    coverage: 0.5, state: 'measured', value: 0.5 });
});

test('a legacy repair return stays placed at the declared gates it left (PX-0055.01)', async () => {
  const { workflowReturnsFromHistory } = await import('../../../../src/adapters/review/review-statistics-evidence.js');
  // A repair row recorded before return provenance existed: no stored stage, no operation identity.
  const returns = workflowReturnsFromHistory([], [{ occurrenceId: 'legacy', reasonKind: 'gate-failure',
    area: 'declared gate', agent: 'codex', headBefore: null, occurredAt: '2026-11-03T11:00:00Z' }]);
  const fact = flowFact({ missionId: 'legacy-repair',
    window: { startedAt: '2026-11-03T11:00:00Z', finishedAt: '2026-11-03T12:00:00Z' }, gateRuns: [], rebaseRuns: [],
    observedDisqualifiers: [], reviewStatistics: reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: returns }) });
  const edges = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph.edges;
  const count = (id: string) => edges.find(edge => edge.id === id)?.count;
  assert.deepEqual([count('declared-gates->implement:gate-failed'), count('unrecorded->implement:workflow-return')], [1, 0],
    'the retained coarse cause still names the gate lane, so the return is not an unplaced workflow return');
});

test('a pre-review rebase repair return is drawn exactly once (PX-0055.01)', () => {
  const observedReview = reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [{
    identity: 'repair:rebase', author: 'codex', at: '2026-11-03T11:00:00Z', source: 'repair',
    origin: { actor: 'workflow', stage: 'pre-review-rebase', decisionIdentity: 'repair:rebase', revision: 'before-rebase',
      sender: 'codex', cause: 'rebase-repair' },
  }] });
  const fact = flowFact({ missionId: 'rebase-repair',
    window: { startedAt: '2026-11-03T11:00:00Z', finishedAt: '2026-11-03T12:00:00Z' }, gateRuns: [], rebaseRuns: [],
    observedDisqualifiers: [], reviewStatistics: observedReview });
  const graph = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  const returnsToImplement = graph.edges.filter(edge => edge.to === 'implement' && edge.kind !== 'flow');
  assert.equal(graph.edges.find(edge => edge.id === 'rebase->implement:workflow-return')?.count, 1);
  assert.equal(returnsToImplement.reduce((sum, edge) => sum + edge.count, 0), 1,
    'the typed return must leave its retained source once, without also becoming an unrecorded return');
});

test('elapsed classifications survive both windows and every family while absent DB-only backlog dwell stays inapplicable (PX-0055.02 F16)', () => {
  const windows = weeklyDecisionWindows('2026-11-03', 'UTC');
  const fact = (missionId: string, closedAt: string, implementer: string, ownedMs: number): FlowMissionFacts => ({
    repositoryId: 'repo', missionId, closedAt, implementer, diagramNodeIds: [], diagramEdgeIds: [],
    ownership: ownedMs ? [{ step: 'implement', actor: implementer, model: null, state: 'working', durationMs: ownedMs }] : [],
    window: { startedAt: new Date(Date.parse(closedAt) - 10).toISOString(), finishedAt: closedAt },
    gateRuns: [], rebaseRuns: [], rebaseStages: [
      { stage: 'direct-rebase', state: 'inapplicable', operationId: null, sourceId: null, reason: 'not requested', outcomes: [] },
      { stage: 'pre-review-rebase', state: 'inapplicable', operationId: null, sourceId: null, reason: 'not configured', outcomes: [] },
      { stage: 'integration-rebase', state: 'inapplicable', operationId: null, sourceId: null, reason: 'not configured', outcomes: [] },
    ], diagnostics: [], lead: { queued: 0, recoveries: 0, escalations: 0 }, laneDwellMs: {},
    actualAgentLaunches: 1, agentLaunches: [], observedDisqualifiers: [], reviewStatistics: reviewStatisticsObservation(implementer, 0),
  });
  const result = flowStatistics([
    fact('px-0055.03', '2026-11-03T12:00:00Z', 'codex', 10),
    fact('px-0055.04', '2026-11-02T12:00:00Z', 'custom', 4),
    fact('px-0055.05', '2026-10-25T12:00:00Z', 'codex', 0),
  ], windows);

  assert.deepEqual(result.current.observation, { complete: 1, partial: 1, unobserved: 0 });
  assert.deepEqual(result.previous.observation, { complete: 0, partial: 1, unobserved: 0 });
  assert.deepEqual(result.families.map(({ family, current, previous }) =>
    [family, current.observation, previous.observation]), [
    ['codex', { complete: 1, partial: 0, unobserved: 0 }, { complete: 0, partial: 1, unobserved: 0 }],
    ['custom', { complete: 0, partial: 1, unobserved: 0 }, { complete: 0, partial: 0, unobserved: 0 }],
  ]);
  assert.equal(result.families[0]?.current.stateDwell.find(row => row.state === 'backlog')?.n, 0,
    'a DB-owned wave child with no backlog entry has no applicable dwell observation, not a measured zero');
});

test('retained pilot evidence projects the configured fork, automated join, and human answer order (PX-0066)', () => {
  const history = [...retainedRound('answer-ready', 3), ...retainedRound('answer-later', 10),
    ...retainedRound('operator-approved', null), approvalSubmission('operator-approved', '2026-11-03T10:20:00Z')];
  const observed = verificationStatistics({ repositoryId: 'repo', history, operations: [],
    lifecycle: [...['answer-ready', 'answer-later', 'operator-approved'].map(completed),
      approvalTransition('operator-approved', '2026-11-03T10:20:30Z')], flowPolicy: {
      kind: 'artifact', artifactSha256: 'artifact-new', roundPlan: FLOW_POLICY_PLAN, fallbackReason: null,
    } });
  const facts = observed.flowMissions.map(item => flowFact({ ...item, missionId: item.missionId,
    reviewStatistics: reviewStatistics(null),
    window: { startedAt: '2026-11-03T09:00:00Z', finishedAt: '2026-11-03T12:00:00Z' } }));
  const graph = flowStatistics(facts, weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;

  assert.equal(graph.verification.configured?.artifactSha256, 'artifact-new');
  assert.deepEqual(graph.verification.executions, { pilot: 3, fallback: 0, shadow: 0, unobserved: 0, historical: 0 });
  assert.equal(graph.verification.concurrentRounds, 3);
  assert.equal(graph.edges.find(edge => edge.id === 'declared-gates->integration-tests:concurrent-request')?.count, 3);
  assert.equal(graph.edges.find(edge => edge.id === 'declared-gates->agent-review:concurrent-request')?.share, null,
    'concurrent request counts are not exclusive fork shares');
  assert.equal(graph.edges.find(edge => edge.id === 'declared-gates->human-review:concurrent-request')?.count, 3);
  assert.equal(graph.edges.find(edge => edge.kind === 'human-ready')?.count, 1);
  assert.equal(graph.edges.find(edge => edge.kind === 'human-wait')?.count, 2, 'a later rejection and a later operator approval');
  assert.equal(graph.verification.pilotApprovedMissions, 1, 'only the retained approval submission counts; operator rejections and landing alone do not');
  assert.equal(graph.edges.find(edge => edge.kind === 'operator-land')?.count, 3);
});

test('pilot concurrency ignores racing start write order and diagnoses a missing tests start (PX-0066 F1)', () => {
  const racing = retainedRound('write-race', null).map(row => {
    if (row.eventType !== 'verification.review-start-decision') { return row; }
    const value = JSON.parse(row.eventData) as ReturnType<typeof policyStart>;
    const actionSequence = value.actualAction === 'agent' ? 2 : value.actualAction === 'tests' ? 3 : value.actionSequence;
    return policyHistory(row.eventType, { ...value, actionSequence });
  });
  const missing = retainedRound('missing-tests-start', null).filter(row => {
    const value = JSON.parse(row.eventData) as { actualAction?: string };
    return value.actualAction !== 'tests';
  });
  const observed = verificationStatistics({ repositoryId: 'repo', history: [...racing, ...missing], operations: [],
    lifecycle: [completed('write-race'), completed('missing-tests-start')] });
  const race = observed.flowMissions.find(item => item.missionId === 'write-race')!;
  const absent = observed.flowMissions.find(item => item.missionId === 'missing-tests-start')!;
  assert.equal(race.verificationRounds[0]?.concurrent, true, 'write order does not decide concurrency');
  assert.equal(absent.verificationRounds[0]?.concurrent, false);
  assert.equal(absent.verificationRounds[0]?.execution, 'unobserved', 'a lost tests start is not a fixed-policy fallback');
  assert.ok(absent.diagnostics.some(item => item.message.includes('no retained tests start')), 'lost tests start is diagnosed');
});

test('legacy shadow fallback remains an observed mutually-exclusive execution cohort (PX-0066 round 15 F1-F2)', () => {
  const legacyShadow = (start: ReturnType<typeof policyStart>) => ({ ...start,
    configuredMode: 'shadow', effectiveMode: 'fixed' });
  const agent = legacyShadow(policyStart('shadow-round', 'agent', 1, '2026-11-03T10:00:00Z'));
  const human = legacyShadow(policyStart('shadow-round', 'human', 2, '2026-11-03T10:01:00Z'));
  const observed = verificationStatistics({ repositoryId: 'repo', history: [
    policyHistory('verification.review-start-decision', agent),
    policyHistory('verification.review-start-decision', human),
    policyHistory('verification.review-start-outcome', policyOutcome(agent, '2026-11-03T10:05:00Z', true)),
  ], operations: [], lifecycle: [completed('shadow-round'), completed('historical')] });
  const facts = observed.flowMissions.map(item => flowFact({ ...item, missionId: item.missionId,
    reviewStatistics: reviewStatistics(null) }));
  const graph = flowStatistics(facts, weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  assert.deepEqual(graph.verification.executions, { pilot: 0, fallback: 0, shadow: 1, unobserved: 0, historical: 1 });
  assert.equal(Object.values(graph.verification.executions).reduce((sum, count) => sum + count, 0), 2,
    'each delivered mission belongs to one execution cohort');
  assert.equal(graph.verification.observedRounds, 1);
  assert.deepEqual(graph.verification.human,
    { ready: 0, later: 0, pending: 0, withdrawn: 0, 'timing-unavailable': 0 },
    'unjoined shadow handoffs do not enter the human-at-join denominator');
});

test('production gate batches join concurrent rounds by operation and time, not unrelated run ids (PX-0066 F3)', () => {
  const observed = verificationStatistics({ repositoryId: 'repo', history: retainedRound('pilot-passed', null),
    operations: [], lifecycle: [completed('pilot-passed')] });
  const episode = (identity: string) => ({ identity, actor: 'agent' as const, stage: 'agent-review' as const,
    startedAt: '2026-11-03T10:00:00Z', endedAt: '2026-11-03T10:05:00Z', revision: 'head', sender: 'codex' });
  const pilotReview = reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [],
    reviewEpisodes: [episode('review:1')] });
  const legacyReview = reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [],
    reviewEpisodes: [{ ...episode('legacy-agent'), decision: 'approved' }] });
  const pilot = flowFact({ ...observed.flowMissions[0]!, missionId: 'pilot-passed', reviewStatistics: pilotReview,
    gateRuns: [
      measuredGate('pilot-declared-batch', 'review', 'passed', 'pilot-passed-operation',
        '2026-11-03T09:58:00Z', '2026-11-03T09:59:00Z'),
      measuredGate('pilot-measurement-batch', 'integration', 'passed', 'pilot-passed-operation',
        '2026-11-03T10:03:00Z', '2026-11-03T10:04:00Z'),
      measuredGate('pilot-landing-batch', 'integration', 'passed', 'pilot-land', '2026-11-03T11:00:00Z', '2026-11-03T11:02:00Z'),
    ], rebaseRuns: [
      { id: 'landing-check', operationId: 'pilot-land', operationCommand: 'integrate:merge', stage: 'integration-rebase', outcomes: ['no-op'] },
    ] });
  const legacy = flowFact({ missionId: 'legacy-passed', reviewStatistics: legacyReview,
    gateRuns: [measuredGate('legacy-declared', 'review', 'passed', null, '2026-11-03T09:58:00Z', '2026-11-03T09:59:00Z'),
      measuredGate('legacy-integration', 'integration', 'passed', null, '2026-11-03T10:03:00Z', '2026-11-03T10:04:00Z')] });
  const graph = flowStatistics([pilot, legacy], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  assert.equal(graph.edges.find(edge => edge.id === 'declared-gates->agent-review:flow')?.count, 1);
  assert.equal(graph.edges.find(edge => edge.id === 'agent-review->human-review:flow')?.count, 1);
  assert.equal(graph.edges.find(edge => edge.kind === 'tests-passed')?.count, 1,
    'only the legacy pass appears on the sequential tests path');
  assert.equal(graph.edges.find(edge => edge.kind === 'operator-land')?.count, 2,
    'landing counts use delivered missions even when a prior human approval was unobserved');
  assert.equal(graph.edges.some(edge => edge.from === 'integration-tests' && edge.to === 'landed'), false);
  assert.notEqual(pilot.gateRuns[1]!.id, pilot.verificationRounds?.[0]!.requests.tests!.gateRunId);
  const comparison = flowStatistics([pilot, { ...legacy, closedAt: '2026-10-25T12:00:00Z' }],
    weeklyDecisionWindows('2026-11-03', 'UTC'));
  const current = comparison.current.graph;
  assert.equal(current.edges.find(edge => edge.kind === 'tests-passed')?.count, 0);
  assert.equal(current.edges.find(edge => edge.id === 'declared-gates->agent-review:flow')?.count, 0);
  assert.equal(current.edges.find(edge => edge.id === 'agent-review->human-review:flow')?.count, 0);
  assert.equal(current.edges.some(edge => edge.stage === 'integration-rebase' && edge.to === 'integration-tests'), false);
  assert.equal(current.nodes.find(node => node.id === 'integration-tests')?.count, 2, 'the landing batch is still counted');
  assert.equal(comparison.previous.graph.edges.find(edge => edge.kind === 'tests-passed')?.count, 1);
  const rebased = flowStatistics([{ ...pilot, rebaseRuns: [{ ...pilot.rebaseRuns[0]!, outcomes: ['clean'] }] }],
    weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  assert.equal(rebased.edges.find(edge => edge.kind === 'landing-rebase')?.count, 1);
});

test('exclusive legacy siblings share one denominator beside non-exclusive concurrent requests (PX-0066 F6)', () => {
  const observed = verificationStatistics({ repositoryId: 'repo', history: retainedRound('parallel-branches', null),
    operations: [], lifecycle: [completed('parallel-branches')] });
  const pilot = flowFact({ ...observed.flowMissions[0]!, missionId: 'parallel-branches',
    reviewStatistics: reviewStatistics(null), gateRuns: [] });
  const episode = (identity: string) => ({ identity, actor: 'agent' as const, stage: 'agent-review' as const,
    startedAt: '2026-11-03T10:00:00Z', endedAt: '2026-11-03T10:05:00Z', revision: 'head', sender: 'codex' });
  const legacyReview = reviewStatistics(null, { equivalentSubmissions: {}, reviewEpisodes: [
    { ...episode('legacy-pass'), decision: 'approved' }, { ...episode('legacy-return'), decision: 'changes-requested' }],
    workflowReturns: [
      { identity: 'declared-return', author: 'codex', at: '2026-11-03T10:10:00Z', source: 'rebound',
        origin: { actor: 'workflow', stage: 'workflow', decisionIdentity: 'declared-return', revision: 'head', sender: 'codex', cause: 'repair' } },
      { identity: 'integration-return', author: 'codex', at: '2026-11-03T10:11:00Z', source: 'rebound',
        origin: { actor: 'workflow', stage: 'integration-gates', decisionIdentity: 'integration-return', revision: 'head', sender: 'codex' } },
      { identity: 'agent-return', author: 'codex', at: '2026-11-03T10:12:00Z', source: 'judgment',
        origin: { actor: 'agent', stage: 'agent-review', decisionIdentity: 'agent-return', revision: 'head', sender: 'custom' } },
    ] });
  const legacy = flowFact({ missionId: 'legacy-branches', reviewStatistics: legacyReview, gateRuns: [
    measuredGate('declared-pass', 'review', 'passed', null, '2026-11-03T09:00:00Z', '2026-11-03T09:01:00Z'),
    measuredGate('declared-fail', 'review', 'failed', null, '2026-11-03T09:02:00Z', '2026-11-03T09:03:00Z'),
    measuredGate('integration-pass', 'integration', 'passed', null, '2026-11-03T11:00:00Z', '2026-11-03T11:01:00Z'),
    measuredGate('integration-fail', 'integration', 'failed', null, '2026-11-03T11:02:00Z', '2026-11-03T11:03:00Z'),
  ] });
  const graph = flowStatistics([pilot, legacy], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  const percentage = (id: string) => graph.edges.find(edge => edge.id === id)?.percentage;
  assert.deepEqual([percentage('declared-gates->agent-review:flow'), percentage('declared-gates->implement:gate-failed')], [50, 50]);
  assert.deepEqual([percentage('integration-tests->human-verdict:tests-passed'), percentage('integration-tests->implement:gate-failed')], [50, 50]);
  assert.deepEqual([percentage('agent-review->human-review:flow'), percentage('agent-review->implement:agent-findings')], [50, 50]);
  assert.deepEqual(['declared-gates->implement:gate-failed', 'agent-review->implement:agent-findings',
    'integration-tests->implement:gate-failed'].map(id => graph.edges.find(edge => edge.id === id)?.observedMissions),
  [1, 1, 1], 'each exclusive gate and review family carries its observed mission population');
  assert.equal(graph.nodes.find(node => node.id === 'agent-review')?.count, 3,
    'one concurrent request plus two exclusive legacy episodes are distinct node observations');
});

test('legacy human lifecycle stays on the human request without retained pilot rounds (PX-0066 F9)', () => {
  const episode = (identity: string, minute: string) => ({ identity, actor: 'human' as const,
    stage: 'human-review' as const, startedAt: `2026-11-03T10:${minute}:00Z`,
    endedAt: `2026-11-03T10:${minute}:30Z`, revision: 'head', sender: 'operator' });
  const review = reviewStatistics(null, { equivalentSubmissions: {},
    reviewEpisodes: [episode('human-pass', '00'), episode('human-return', '05')], workflowReturns: [{
      identity: 'human-return', author: 'codex', at: '2026-11-03T10:05:30Z', source: 'judgment',
      origin: { actor: 'human', stage: 'human-review', decisionIdentity: 'human-return', revision: 'head',
        sender: 'operator' },
    }] });
  const graph = flowStatistics([flowFact({ missionId: 'legacy-human', reviewStatistics: review,
    rebaseRuns: [{ id: 'integration-rebase', operationId: 'integrate', stage: 'integration-rebase',
      outcomes: ['no-op'] }] })], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  assert.equal(graph.nodes.find(node => node.id === 'human-review')?.count, 2);
  assert.equal(graph.nodes.find(node => node.id === 'human-verdict')?.count, 0,
    'the pilot-only verdict node does not claim legacy human episodes');
  assert.equal(graph.edges.find(edge => edge.id === 'human-review->implement:human-changes')?.count, 1);
  assert.equal(graph.edges.find(edge => edge.id === 'human-verdict->rebase:flow:integration-rebase')?.count, 1);
  assert.equal(graph.edges.some(edge => edge.from === 'human-review' && edge.to === 'rebase'), false);
  assert.equal(graph.edges.some(edge => edge.from === 'human-verdict' && edge.kind === 'human-changes'), false);
});

test('mixed-round missions place each non-repair typed return exactly once (PX-0066 F7)', () => {
  const mission = 'mixed-round-return';
  const laterAgent = policyStart(mission, 'agent', 4, '2026-11-03T11:00:00Z', { execution: 'fallback', round: 2 });
  const laterHuman = policyStart(mission, 'human', 5, '2026-11-03T11:01:00Z', { execution: 'fallback', round: 2 });
  const history = [...retainedRound(mission, null), policyHistory('verification.review-start-decision', laterAgent),
    policyHistory('verification.review-start-decision', laterHuman),
    policyHistory('verification.review-start-outcome', policyOutcome(laterAgent, '2026-11-03T11:05:00Z', false))];
  const observed = verificationStatistics({ repositoryId: 'repo', history, operations: [], lifecycle: [completed(mission)] });
  const episode = (round: number) => ({ identity: `review:${round}`, actor: 'agent' as const, stage: 'agent-review' as const,
    startedAt: `2026-11-03T${round === 1 ? '10' : '11'}:00:00Z`, endedAt: `2026-11-03T${round === 1 ? '10' : '11'}:05:00Z`,
    revision: 'head', sender: 'custom' });
  const review = reviewStatistics(null, { equivalentSubmissions: {}, reviewEpisodes: [episode(1), episode(2)], workflowReturns: [{
    identity: 'later-agent-return', author: 'codex', at: '2026-11-03T11:05:00Z', source: 'judgment',
    origin: { actor: 'agent', stage: 'agent-review', decisionIdentity: 'review:2', revision: 'head', sender: 'custom' },
  }] });
  const graph = flowStatistics([flowFact({ ...observed.flowMissions[0]!, missionId: mission, reviewStatistics: review })],
    weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  assert.equal(graph.edges.find(edge => edge.kind === 'agent-findings')?.count, 1);
  assert.equal(graph.edges.filter(edge => edge.to === 'implement' && edge.kind !== 'flow')
    .reduce((sum, edge) => sum + edge.count, 0), 1);
  assert.equal(graph.nodes.find(node => node.id === 'implement')?.rework, 1);
});

test('dual automated failure needs recorded withdrawal and counts one observed joint return (PX-0066)', () => {
  const history = retainedRound('joint-failure', null, [false, false], { withdraw: true });
  const observed = verificationStatistics({ repositoryId: 'repo', history, operations: [], lifecycle: [completed('joint-failure')] });
  const joinedReview = reviewStatistics(null, { equivalentSubmissions: {}, workflowReturns: [{
    identity: 'joint-return', author: 'codex', at: '2026-11-03T10:08:00Z', source: 'repair',
    origin: { actor: 'workflow', stage: 'integration-gates', decisionIdentity: 'joint-return', revision: 'head',
      sender: 'codex', cause: 'integration-gate-failure' },
  }] });
  const fact = flowFact({ ...observed.flowMissions[0]!, missionId: 'joint-failure', reviewStatistics: joinedReview,
    window: { startedAt: '2026-11-03T09:00:00Z', finishedAt: '2026-11-03T12:00:00Z' } });
  const graph = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;

  assert.deepEqual(graph.verification.repairs, { gate: 0, agent: 0, joint: 1 });
  assert.equal(graph.edges.find(edge => edge.kind === 'joint-repair')?.count, 1);
  assert.equal(graph.edges.find(edge => edge.kind === 'human-withdrawn')?.count, 1);
  assert.equal(graph.verification.pilotApprovedMissions, 0,
    'withdrawn or automated-failure rounds never receive approval credit');
  const implementationReturns = graph.edges.filter(edge => edge.to === 'implement' && edge.kind !== 'flow');
  assert.equal(implementationReturns.reduce((sum, edge) => sum + edge.count, 0), 1,
    'the dual failure owns one joined return rather than a return per failed check');
});

test('a withdrawal from another repository cannot cancel this repository human request (PX-0066 F5)', () => {
  const history = retainedRound('repository-withdrawal', null, [false, false], { withdraw: true }).map(row => {
    if (row.eventType !== 'verification.human-review-withdrawal') { return row; }
    return policyHistory(row.eventType, { ...JSON.parse(row.eventData), repositoryId: 'other-repository' });
  });
  const observed = verificationStatistics({ repositoryId: 'repo', history, operations: [],
    lifecycle: [completed('repository-withdrawal')] });
  const graph = flowStatistics([flowFact({ ...observed.flowMissions[0]!, missionId: 'repository-withdrawal',
    reviewStatistics: reviewStatistics(null) })], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  assert.equal(graph.edges.find(edge => edge.kind === 'human-withdrawn')?.count, 0);
  assert.equal(graph.edges.find(edge => edge.kind === 'human-pending')?.count, 1);
});

test('round evidence separates pinned transient failures from fixed fallback (PX-0066 round 16 F1)', () => {
  const contradictory = retainedRound('contradictory-pins', null).map(row => row.eventType === 'verification.review-start-decision'
    ? policyHistory(row.eventType, { ...JSON.parse(row.eventData), artifactSha256: row.eventData.includes('"actualAction":"human"') ? 'artifact-a' : 'artifact-b' }) : row);
  const history = [...retainedRound('old-pilot', null),
    ...retainedRound('missing-timing', null, [true, true], { humanOutcomeWithoutTiming: true }),
    ...retainedRound('fallback', null, [true, true], { execution: 'fallback' }),
    ...retainedRound('pinned-transient', 3, [true, true], { execution: 'fallback', artifact: 'retained-pin' }),
    ...retainedRound('pinned-fallback', null, [true, true], { execution: 'fallback', artifact: 'retained-pin', concurrent: false }), ...contradictory,
    ...retainedRound('no-tests-start', null).filter(row => !row.eventData.includes('"actualAction":"tests"')),
    ...retainedRound('no-outcome', null).filter(row => row.eventType !== 'verification.review-start-outcome')];
  const observed = verificationStatistics({ repositoryId: 'repo', history, operations: [],
    lifecycle: ['old-pilot', 'missing-timing', 'fallback', 'pinned-transient', 'pinned-fallback',
      'contradictory-pins', 'no-tests-start', 'no-outcome'].map(completed), flowPolicy: {
      kind: 'artifact', artifactSha256: 'different-current-artifact', roundPlan: FLOW_POLICY_PLAN, fallbackReason: null } });
  assert.ok(observed.flowMissions.find(item => item.missionId === 'pinned-transient')?.diagnostics
    .some(item => item.message.includes('history-unavailable')), 'action-level policy failures remain diagnostic');
  const facts = observed.flowMissions.map(item => flowFact({ ...item, reviewStatistics: reviewStatistics(null),
    window: { startedAt: '2026-11-03T09:00:00Z', finishedAt: '2026-11-03T12:00:00Z' } }));
  const graph = flowStatistics(facts, weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;

  assert.deepEqual(graph.verification.executions, { pilot: 3, fallback: 2, shadow: 0, unobserved: 3, historical: 0 },
    'missing tests start or automated outcome is unobserved, never a fixed fallback');
  assert.deepEqual(graph.verification.human,
    { ready: 1, later: 0, pending: 1, withdrawn: 0, 'timing-unavailable': 1 },
    'stats and FLOW use only joined pilot rounds for human-at-join counts');
  assert.equal(graph.verification.concurrentRounds, 3, 'a transient start failure does not erase observed pilot concurrency');
  assert.equal(graph.edges.find(edge => edge.kind === 'human-pending')?.count, 1,
    'a retained start without a human outcome remains the same pending request');
  assert.equal(graph.edges.find(edge => edge.kind === 'timing-unavailable')?.count, 1,
    'a retained human outcome without timing cannot place the answer at the join');
});

test('one rebase node retains both stage continuations and all conflict semantics (PX-0066)', () => {
  const fact = flowFact({ missionId: 'two-stage-rebase', reviewStatistics: reviewStatisticsObservation('codex', 0),
    rebaseRuns: [
      { id: 'pre', operationId: 'review', stage: 'pre-review-rebase', outcomes: ['conflict', 'resolved'] },
      { id: 'integration', operationId: 'integrate', stage: 'integration-rebase', outcomes: ['no-op'] },
    ] });
  const graph = flowStatistics([fact], weeklyDecisionWindows('2026-11-03', 'UTC')).current.graph;
  assert.equal(graph.nodes.filter(node => node.id === 'rebase').length, 1);
  assert.equal(graph.nodes.find(node => node.id === 'rebase')?.count, 2);
  assert.ok(graph.edges.some(edge => edge.stage === 'pre-review-rebase' && edge.kind === 'rebase-conflict'));
  assert.ok(graph.edges.some(edge => edge.stage === 'integration-rebase' && edge.kind === 'clean'));
  assert.ok(graph.edges.some(edge => edge.stage === 'pre-review-rebase' && edge.from === 'rebase-resolve'
    && edge.to === 'declared-gates'));
});
