import test from 'node:test';
import assert from 'node:assert/strict';

import { verificationStatistics } from '../../../../src/application/projections/verification-statistics.js';
import { flowStatistics, type FlowMissionFacts } from '../../../../src/application/projections/flow-statistics.js';
import { VERIFICATION_MEASUREMENT_EVENT, type VerificationMeasurement } from '../../../../src/application/ports/verification-observation.js';
import { weeklyDecisionWindows } from '../../../../src/application/services/decision-window.js';
import { reviewStatisticsObservation } from '../../../fixtures/review-statistics.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { missionId } from '../../../../src/domain/mission.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { WorkflowOperation } from '../../../../src/domain/workflow-operation.js';
import type { BoardLaneEventEntry } from '../../../../src/application/ports/operation-history.js';
import type { OperationalHistoryEntry } from '../../../../src/application/ports/operation-history.js';
import { collectLocalStatsRecovery } from '../../../../src/adapters/review/stats-recovery-collector.js';
import { REVIEW_START_DECISION_EVENT } from '../../../../src/application/verification-policy/review-start-decision.js';

import { renderVerificationStatistics } from '../../../../src/application/presentation/verification-statistics.js';
import type { ProcessTreeCpuObservation, RunRecord } from '../../../../src/application/run-history-types.js';

const instant = (ms: number) => new Date(Date.UTC(2026, 10, 2) + ms).toISOString();
const operation = (): WorkflowOperation => ({ id: 'op', repositoryId: repositoryId('repo'), missionId: missionId('px-1'),
  requestKey: 'request', command: 'active:execute', generation: 1, phase: 'completed', providerStarted: true,
  agent: agentFamily('codex'), reviewer: agentFamily('codex'), originalStatus: 'active', previousAssignee: agentFamily('codex'),
  owner: null, createdAt: instant(0), updatedAt: instant(40), reason: null });
function attempt(id: string, extra: Partial<VerificationMeasurement> = {}): VerificationMeasurement {
  return { id, repositoryId: 'repo', missionId: 'px-1', operationId: 'op', operationGeneration: 1,
    sourceId: 'op:1', revision: 'rev', batchId: 'batch', gate: id, command: 'check', phase: 'integration',
    after: [], plan: ['a'], requestedAt: instant(0), startedAt: instant(1), finishedAt: instant(2), result: 'passed',
    failureReason: null, exitCode: 0, wallMs: 1, cpu: null, profile: null, ...extra };
}
function verificationReport(attempts: readonly VerificationMeasurement[], lifecycle: readonly BoardLaneEventEntry[] = []) {
  return verificationStatistics({ repositoryId: 'repo', operations: [], lifecycle,
    history: attempts.map(value => ({ eventType: VERIFICATION_MEASUREMENT_EVENT, eventData: JSON.stringify(value),
      createdAt: value.finishedAt ?? value.requestedAt })) });
}

test('verification action decisions leave existing statistics and projections unchanged (TASK-2859.09, TASK-2859.10)', () => {
  const decision = (actualAction: 'agent' | 'tests'): OperationalHistoryEntry => ({
    id: 1, eventType: REVIEW_START_DECISION_EVENT, createdAt: '2026-11-18T10:00:00.000Z',
    eventData: JSON.stringify({ idempotencyKey: `start-${actualAction}`, repositoryId: 'repo', missionId: 'task-2859.10', actualAction,
      actionSequence: 1, predictedPassProbability: { agent: 0.8, human: 0.7, tests: 0.9 } }),
  });
  const statistics = (history: readonly OperationalHistoryEntry[]) => verificationStatistics({
    repositoryId: 'repo', history, operations: [], lifecycle: [],
  });
  const { model, ...measured } = statistics([decision('agent'), decision('tests')]);
  const { model: _empty, ...baseline } = statistics([]);
  assert.deepEqual(measured, baseline, 'decisions change no existing measurement; only the model statistics see them (TASK-2867.07)');
  assert.deepEqual(model.calibration.map(entry => [entry.check, entry.starts, entry.matched]), [['tests', 1, 0], ['agent', 1, 0], ['human', 0, 0]]);
  const recovery = (operationalHistory: readonly OperationalHistoryEntry[]) => collectLocalStatsRecovery({
    missions: [], laneMoves: [], operationalHistory,
  }, 'repo');
  assert.deepEqual(recovery([decision('agent'), decision('tests')]), recovery([]));
});

test('activity identity without a mission remains a repository diagnostic (PX-0055.03)', () => {
  const createdAt = '2026-11-02T00:00:00.001Z';
  const report = verificationStatistics({ repositoryId: 'repo', operations: [], lifecycle: [], history: [
    { eventType: 'mission.current-work', createdAt, eventData: JSON.stringify({ repositoryId: 'repo',
      missionId: '', operationId: null, operationGeneration: null, sourceId: null, revision: null,
      dependencies: [], phase: 'execute', state: 'running', actor: 'codex', model: null, timeState: 'working' }) },
  ] });
  assert.ok(report.unknowns.some(value => value.includes(
    'Activity identity incomplete for unknown mission operation unknown source unknown')));
  assert.deepEqual(report.flowMissions, []);
});

test('one running operation has one terminal defect and no legacy unknown echo (PX-0055.03)', () => {
  const running = attempt('unit', { result: 'running', finishedAt: null, wallMs: null,
    sourceId: 'source-op', requestedAt: instant(1), startedAt: instant(1) });
  const report = verificationStatistics({ repositoryId: 'repo', operations: [operation()], history: [
    { eventType: 'mission.current-work', createdAt: instant(1), eventData: JSON.stringify({ repositoryId: 'repo',
      missionId: 'px-1', operationId: 'op', operationGeneration: 1, sourceId: 'source-op', revision: 'rev',
      dependencies: [], phase: 'execute', state: 'running', actor: 'codex', model: 'gpt-6.1-sol', timeState: 'working' }) },
    { eventType: VERIFICATION_MEASUREMENT_EVENT, createdAt: instant(1), eventData: JSON.stringify(running) },
  ], lifecycle: [{ repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration', toStatus: 'done',
    occurredAt: instant(3), trigger: 'land', agent: 'codex', idempotencyKey: 'done' }] });
  const terminal = report.flowMissions[0]!.diagnostics.filter(diagnostic => diagnostic.kind === 'terminal');
  assert.deepEqual(terminal.map(({ state, stage, operationId, sourceId }) => ({ state, stage, operationId, sourceId })), [
    { state: 'running', stage: 'gate', operationId: 'op', sourceId: 'source-op' },
  ]);
  assert.equal(report.unknowns.some(value => value.includes('Gate unit running')
    || value.includes('Activity remains running')), false);
  const activityOnly = verificationStatistics({ repositoryId: 'repo', operations: [operation()], history: [
    { eventType: 'mission.current-work', createdAt: instant(1), eventData: JSON.stringify({ repositoryId: 'repo',
      missionId: 'px-1', operationId: 'op', operationGeneration: 1, sourceId: 'activity-only', revision: 'rev',
      dependencies: [], phase: 'execute', state: 'running', actor: 'codex', model: 'gpt-6.1-sol', timeState: 'working' }) },
  ], lifecycle: [{ repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration', toStatus: 'done',
    occurredAt: instant(3), trigger: 'land', agent: 'codex', idempotencyKey: 'activity-only-done' }] });
  assert.deepEqual(activityOnly.flowMissions[0]!.diagnostics.filter(diagnostic => diagnostic.kind === 'terminal')
    .map(({ stage, sourceId }) => ({ stage, sourceId })), [{ stage: 'execute', sourceId: 'activity-only' }],
  'an open non-gate activity remains a typed observation diagnostic');
});

test('mission-scoped gate identity gaps make FLOW observation incomplete (PX-0055.03)', () => {
  const incomplete = attempt('missing-gate-identity', { operationId: null, operationGeneration: null, sourceId: null });
  const lifecycle: BoardLaneEventEntry[] = [{ repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration',
    toStatus: 'done', occurredAt: instant(2), trigger: 'done', agent: 'codex', idempotencyKey: 'done' }];
  const diagnostics = verificationReport([incomplete], lifecycle).flowMissions[0]?.diagnostics ?? [];
  assert.equal(diagnostics.filter(diagnostic => diagnostic.kind === 'identity' && diagnostic.stage === 'gate').length, 1);
  const fact: FlowMissionFacts = { repositoryId: 'repo', missionId: 'px-1', closedAt: instant(2), implementer: 'codex',
    diagramNodeIds: [], diagramEdgeIds: [], ownership: [], window: null, gateRuns: [], rebaseRuns: [], rebaseStages: [],
    diagnostics, lead: { queued: 0, recoveries: 0, escalations: 0 }, laneDwellMs: null, actualAgentLaunches: 1,
    agentLaunches: [], observedDisqualifiers: [], reviewStatistics: reviewStatisticsObservation('codex', 0) };
  const flow = flowStatistics([fact], weeklyDecisionWindows('2026-11-02', 'UTC')).current;
  assert.deepEqual(flow.observation, { complete: 0, partial: 1, unobserved: 0 });
  assert.equal(flow.defects.filter(diagnostic => diagnostic.includes('Gate identity incomplete')).length, 1);
});

test('direct verification in a mission worktree does not become a FLOW gate run (PX-0068.02)', () => {
  const workflow = attempt('workflow', { batchId: 'workflow', gate: 'verification', phase: 'verification' });
  const direct = attempt('direct', { batchId: 'direct', gate: workflow.gate, phase: workflow.phase,
    operationId: null, operationGeneration: null, sourceId: null });
  const identityless = attempt('integration-unit', { batchId: 'identityless', operationId: null, operationGeneration: null, sourceId: null });
  const report = (...attempts: VerificationMeasurement[]) => verificationStatistics({
    repositoryId: 'repo',
    operations: [{ ...operation(), command: 'integrate:merge' }],
    lifecycle: [{ repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration', toStatus: 'done',
      occurredAt: instant(3), trigger: 'land', agent: 'codex', idempotencyKey: 'done' }],
    history: attempts.map(value => ({ eventType: VERIFICATION_MEASUREMENT_EVENT,
      eventData: JSON.stringify(value), createdAt: value.finishedAt! })),
  });
  const scoped = report(workflow, direct);
  assert.deepEqual(scoped.flowMissions[0]?.gateRuns.map(run => run.id), ['workflow']);
  assert.deepEqual(scoped.flowMissions[0]?.diagnostics.filter(value => value.kind === 'identity'), [],
    'direct verification requires no workflow operation');
  assert.equal(scoped.attemptCount, 2, 'direct verification remains in retained executions');
  const open = report(workflow, { ...direct, result: 'running', finishedAt: null, wallMs: null });
  assert.deepEqual(open.flowMissions[0]?.diagnostics.filter(value => value.kind === 'terminal'), [],
    'an unsettled direct run adds no workflow terminal diagnostic');
  assert.equal(open.incompleteCount, 1, 'retained statistics still report the missing terminal');
  const delivered = (...attempts: VerificationMeasurement[]) => verificationStatistics({ repositoryId: 'repo',
    operations: [{ ...operation(), command: 'integrate:merge' }],
    lifecycle: [{ repositoryId: 'repo', missionId: 'px-1', fromStatus: 'backlog', toStatus: 'refined', occurredAt: instant(0),
      trigger: 'refine', agent: 'codex', idempotencyKey: 'refined' },
    { repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration', toStatus: 'done', occurredAt: instant(10),
      trigger: 'land', agent: 'codex', idempotencyKey: 'done' }],
    history: attempts.map(value => ({ eventType: VERIFICATION_MEASUREMENT_EVENT, eventData: JSON.stringify(value), createdAt: value.finishedAt! })) });
  const overlapping = { ...direct, requestedAt: instant(4), startedAt: instant(4), finishedAt: instant(8) };
  const ownedGateMs = (value: ReturnType<typeof verificationStatistics>) =>
    value.elapsedOwnership?.rows.filter(row => row.step === 'declared-gates').reduce((sum, row) => sum + row.durationMs, 0) ?? 0;
  assert.equal(ownedGateMs(delivered(workflow)), 1);
  assert.equal(ownedGateMs(delivered(workflow, overlapping)), 1, 'overlapping direct verification owns no elapsed delivery time');
  const failedDirect = { ...overlapping, result: 'failed' as const, exitCode: 1 };
  const recovered = delivered({ ...workflow, requestedAt: instant(8), startedAt: instant(8), finishedAt: instant(9) }, failedDirect);
  assert.equal(recovered.rerunCount, 0, 'direct and workflow runs do not form a rerun');
  assert.equal(recovered.recovery.wallMs, null, 'a workflow pass does not close a direct failure');
  const missing = report(workflow, identityless);
  assert.deepEqual(missing.flowMissions[0]?.gateRuns.map(run => run.id).sort(), ['identityless', 'workflow'],
    'an integration run keeps its mission attribution');
  assert.equal(missing.flowMissions[0]?.diagnostics.filter(value => value.kind === 'identity').length, 1,
    'an integration run missing workflow identity stays actionable');
});

test('workflow recovery CPU excludes direct verification and other missions (PX-0068.02)', () => {
  const run = (id: string, start: number, end: number, userUs: number, extra: Partial<VerificationMeasurement> = {}) =>
    attempt(id, { gate: 'verification', phase: 'verification', requestedAt: instant(start), startedAt: instant(start),
      finishedAt: instant(end), wallMs: end - start,
      cpu: { userUs, systemUs: 0, provenance: 'bash-time-waited-tree', boundary: id, parent: null }, ...extra });
  const report = verificationReport([
    run('failed', 0, 10, 100, { result: 'failed', exitCode: 1 }),
    run('direct', 15, 20, 200, { operationId: null, operationGeneration: null, sourceId: null }),
    run('other-mission', 20, 24, 300, { missionId: 'px-2', operationId: 'other-op', sourceId: 'other-op:1' }),
    run('passed', 25, 35, 400),
  ]);
  assert.deepEqual(report.recovery, { wallMs: 25, cpuUs: 400, cpuObservations: 1 });
  assert.equal(report.cpuUs, 1000, 'all execution receipts remain in retained CPU');
  assert.equal(report.cpuObservations, 4);
});

test('repository diagnostics remain visible without becoming mission defects (PX-0055.03)', () => {
  const diagnostic = '1 unreadable workflow operation row excluded from FLOW statistics';
  const report = verificationStatistics({ repositoryId: 'repo', history: [], operations: [], lifecycle: [],
    repositoryDiagnostics: [diagnostic] });
  assert.ok(report.unknowns.includes(diagnostic));
  assert.deepEqual(report.flowMissions.flatMap(mission => mission.diagnostics), []);
});

test('a running event for a lower activity frame ends the frames above it, so they are not reported as still running (TASK-2867.07)', () => {
  const event = (sourceId: string, state: string, at: number, phase = 'draft') => ({ eventType: 'mission.current-work', createdAt: instant(at),
    eventData: JSON.stringify({ repositoryId: 'repo', missionId: 'px-1', operationId: 'op', operationGeneration: 1, sourceId, revision: 'rev',
      dependencies: [], phase, state, actor: 'parallix', model: null, timeState: 'working' }) });
  const stopped = verificationStatistics({ repositoryId: 'repo', operations: [operation()], lifecycle: [], history: [
    event('op', 'running', 1, 'waiting'), event('draft:px-1:a', 'running', 2), event('op', 'running', 3, 'waiting'), event('op', 'ended', 4, 'waiting'),
  ] });
  assert.equal(stopped.unknowns.some(value => value.includes('Open activity intervals excluded')), false, 'nothing is left open');
  const lingering = verificationStatistics({ repositoryId: 'repo', operations: [operation()], lifecycle: [], history: [
    event('op', 'running', 1, 'waiting'), event('draft:px-1:a', 'running', 2), event('op', 'ended', 4, 'waiting'),
  ] });
  assert.equal(lingering.unknowns.some(value => value.includes('Open activity intervals excluded')), true, 'a frame above a closed frame stays open until something lower runs');
});

test('only an activity may carry the admission generation; a gate attempt needs the claimed generation (TASK-2867.07 F11)', () => {
  const measurement = (extra: Partial<VerificationMeasurement>) => ({ eventType: VERIFICATION_MEASUREMENT_EVENT, createdAt: instant(2),
    eventData: JSON.stringify(attempt('unit', extra)) });
  const gate = (generation: number) => verificationStatistics({ repositoryId: 'repo', operations: [operation()], lifecycle: [],
    history: [measurement({ operationGeneration: generation })] });
  assert.equal(gate(1).attemptCount, 1, 'the claimed generation is measured');
  assert.equal(gate(0).attemptCount, 0, 'generation 0 is not a gate generation');
  assert.ok(gate(0).unknowns.some(value => value.includes('Gate')), 'the rejected attempt is reported, not dropped');
  const activity = (generation: number) => verificationStatistics({ repositoryId: 'repo', operations: [operation()], lifecycle: [], history: [
    { eventType: 'mission.current-work', createdAt: instant(1), eventData: JSON.stringify({ repositoryId: 'repo', missionId: 'px-1',
      operationId: 'op', operationGeneration: generation, sourceId: 'op', revision: 'rev', dependencies: [], phase: 'waiting', state: 'running',
      actor: 'parallix', model: null, timeState: 'waiting' }) }] });
  assert.equal(activity(0).unknowns.some(value => value.includes('Activity workflow identity rejected')), false, 'the admission activity joins its operation');
  assert.equal(activity(5).unknowns.some(value => value.includes('Activity workflow identity rejected')), true, 'other generations still need the exact one');
});

test('FLOW joins admission and exact settlement and leaves pending or foreign sources open (PX-0068.01)', () => {
  const reason = 'Workflow owner exited; reconcile external effects before explicitly resuming';
  const activity = (id: number, sourceId: string, operationGeneration: number, state: string, summary: string,
    identity: object = {}) => ({ id, eventType: 'mission.current-work', createdAt: instant(id),
    eventData: JSON.stringify({ repositoryId: 'repo', missionId: 'px-1', operationId: 'op', sourceId, operationGeneration,
      revision: 'rev', phase: 'execute', state, summary, actor: 'parallix', timeState: 'working', ...identity }) });
  const history = [
    activity(1, 'op', 0, 'running', 'preparing workflow'),
    activity(2, 'op', 1, 'running', 'preparing workflow'),
    activity(3, 'sibling', 1, 'running', 'nested work'),
    activity(4, 'child', 1, 'running', 'nested work'),
    activity(5, 'child', 1, 'ended', 'nested completion'),
    activity(6, 'op', 1, 'running', 'waiting for owned workflow to stop'),
  ];
  const flow = (phase: WorkflowOperation['phase'], generation: number, tail: OperationalHistoryEntry[] = [], base = history) =>
    verificationStatistics({ repositoryId: 'repo', operations: [{ ...operation(), phase, generation,
      updatedAt: instant(10), reason: phase === 'interrupted' ? reason : null }], history: [...base, ...tail], lifecycle: [] });
  const cancel = (generation: number, identity: object = {}) =>
    activity(10, 'op', generation, 'cancelled', 'workflow stopped; mission retained', identity);
  for (const terminal of [cancel(2), cancel(1)]) {
    const report = flow('stopped', 2, [terminal]);
    assert.ok(!report.unknowns.some(value => /identity rejected|Open activity intervals/.test(value)));
  }
  const rootEnded = activity(7, 'op', 1, 'ended', 'root bracket ended');
  const other = activity(8, 'other', 1, 'running', 'other operation', { operationId: 'other' });
  const after = flow('stopped', 2, [rootEnded, other, cancel(2, { ownerAccepted: false })], history.slice(0, -1));
  assert.deepEqual(after.unknowns.filter(value => value.includes('Activity remains running')),
    ['Activity remains running for px-1 operation other source other']);
  const interruption = activity(10, 'op', 1, 'interrupted', reason);
  assert.ok(!flow('interrupted', 1, [interruption]).unknowns.includes('Open activity intervals excluded'));
  for (const report of [flow('stopping', 1, [cancel(1)]), flow('stopped', 2, [cancel(2, { sourceId: 'foreign' })]),
    flow('stopped', 2, [cancel(2, { missionId: 'foreign' })]), flow('stopped', 2, [cancel(2, { repositoryId: 'foreign' })]),
    flow('interrupted', 1, [activity(9, 'op', 1, 'interrupted', reason)])]) {
    assert.ok(report.unknowns.includes('Open activity intervals excluded'));
  }
  const stale = activity(11, 'sibling', 2, 'running', 'stale work');
  assert.ok(flow('stopped', 2, [cancel(2), stale]).unknowns.some(value => /identity rejected.*source sibling/.test(value)));
});

test('pending termination leaves diagnostics open and stops measuring nested work (PX-0068.01 F1)', () => {
  const event = (id: number, sourceId: string, details: object) => ({ id, eventType: 'mission.current-work', createdAt: instant(id),
    eventData: JSON.stringify({ repositoryId: 'repo', missionId: 'px-1', operationId: 'op', sourceId, operationGeneration: 1,
      revision: 'rev', phase: 'review', state: 'running', ...details }) });
  const request = { workflowBoundary: 'stop-request' };
  const uncertain = { workflowBoundary: 'ownership-uncertain', state: 'blocked' };
  for (const pending of [request, uncertain]) {
    const history = [event(1, 'op', {}), event(2, 'review-child', {}), event(3, 'repair-child', { purpose: 'repair' }),
      event(5, 'op', pending), event(20, 'op', request), event(21, 'repair-child', { state: 'ended' })];
    const open = verificationStatistics({ repositoryId: 'repo', operations: [{ ...operation(), phase: 'stopping' }],
      history, lifecycle: [] });
    assert.ok(open.unknowns.some(value => value.endsWith('source repair-child')));
    const settled = verificationStatistics({ repositoryId: 'repo', operations: [{ ...operation(), phase: 'stopped', generation: 2 }],
      history: [...history, event(40, 'op', { state: 'cancelled', workflowBoundary: 'settlement' })], lifecycle: [] });
    assert.equal(settled.repairMs, 2);
    assert.equal(settled.reReviewMs, 3);
    assert.ok(!settled.unknowns.includes('Open activity intervals excluded'));
  }
});

test('a malformed retained activity reports an unknown measurement', () => {
  const report = verificationStatistics({ repositoryId: 'repo', operations: [operation()], lifecycle: [],
    history: [{ eventType: 'mission.current-work', createdAt: instant(1), eventData: JSON.stringify({
      repositoryId: 'repo', missionId: 'px-1', operationId: 'op', operationGeneration: 1,
      sourceId: 'op', phase: 'review', state: 'invalid', revision: 'rev',
    }) }] });
  assert.ok(report.unknowns.includes('Malformed activity observation for px-1'));
});

test('FLOW CPU coverage follows the actual runner and measured boundary, not the configured family (PX-0068.04)', () => {
  const lifecycle = [{ repositoryId: 'repo', missionId: 'px-1', fromStatus: 'integration', toStatus: 'done',
    occurredAt: instant(40), trigger: 'land', agent: 'codex', idempotencyKey: 'px-1:coverage' }];
  const receipt = (runId: string) => ({ userUs: 0, systemUs: 0, provenance: 'bash-time-waited-tree' as const, boundary: runId, parent: null });
  const observed = (runId: string, family: string, coverage?: RunRecord['cpuMeasurement'], localProcessTreeCpu: ProcessTreeCpuObservation | null = null): RunRecord => ({
    version: 1, runId, repositoryId: 'repo', missionId: 'px-1', captureKind: 'agent', operationId: 'op', operationGeneration: 1,
    sourceId: runId, revision: 'rev', configuredModel: 'gpt-6.1-sol', dependencies: [], execution: { pid: 1, processIdentity: '11' },
    role: 'review', family: agentFamily(family), runner: family, attempt: 1, terminalHost: 'pipe', hostFallbackReason: null, tmux: null,
    supervisorPid: 1, state: 'exited', startedAt: instant(0), endedAt: instant(10), exitCode: 0, signal: null, providerSessionId: null,
    redacted: false, streams: { stdout: { bytes: 0, retainedBytes: 0, omitted: [] }, stderr: { bytes: 0, retainedBytes: 0, omitted: [] } },
    sources: [], omissions: [], ...(coverage === undefined ? {} : { cpuMeasurement: coverage }),
    resources: { localProcessTreeCpu, provider: null } });
  const died = (runId: string) => ({ boundary: runId, parent: null, measured: false, reason: 'the supervised pi process tree died on SIGTERM' });
  const claimed = (boundary: string, parent: string | null = null) => ({ boundary, parent, measured: true, reason: null });
  const runs: RunRecord[] = [{ ...observed('gap-pi', 'custom', died('gap-pi')), runner: 'pi' },
    observed('claimed', 'pi', claimed('claimed')),
    observed('wrong-boundary', 'pi', claimed('wrong-boundary'), receipt('unrelated')),
    observed('wrong-parent', 'pi', claimed('wrong-parent', 'outer'), receipt('wrong-parent')),
    { ...observed('abandoned', 'pi', { ...claimed('abandoned'), measured: false }), state: 'interrupted' as const, endedAt: null, exitCode: null },
    observed('measured-zero', 'pi', { boundary: 'measured-zero', parent: null, measured: true, reason: null }, receipt('measured-zero')),
    { ...observed('older-pi', 'pi'), runner: undefined },
    { ...observed('older-codex', 'codex'), runner: undefined, signal: 'SIGTERM', exitCode: null },
    { ...observed('older-custom', 'custom'), runner: undefined,
      resources: { localProcessTreeCpu: null, provider: { provenance: 'provider-reported', provider: 'pi', model: null, values: [] } } },
    observed('unsupported', 'pi', { boundary: null, parent: null, measured: false, reason: 'waited-tree CPU measurement is unavailable on win32' })];
  const report = verificationStatistics({ repositoryId: 'repo', operations: [], history: [], lifecycle, runs });
  const messages = (report.flowMissions[0]?.diagnostics ?? []).map(diagnostic => diagnostic.message);
  assert.ok(messages.some(value => value.includes('run gap-pi') && value.includes('SIGTERM')), 'a named Pi boundary without a receipt stays a gap');
  assert.ok(messages.some(value => value.includes('run older-codex') && value.includes('SIGTERM')), 'legacy instrumented runs still show a gap');
  for (const id of ['claimed', 'wrong-boundary', 'wrong-parent']) {
    assert.ok(messages.some(value => value.includes(`run ${id}`)), 'the named boundary requires a matching receipt');
  }
  assert.ok(report.flowMissions[0]?.diagnostics.some(value => value.sourceId === 'abandoned' && value.state === 'interrupted'
    && value.message.includes('supervisor exited')));
  assert.equal(messages.some(value => value.includes('measured-zero')), false, 'a measured zero is an observation, not a gap');
  assert.ok(messages.some(value => /uninstrumented/.test(value) && value.includes('1 retained')));
  assert.ok(messages.some(value => /coverage unknown/.test(value) && value.includes('1 retained')));
  assert.ok(messages.some(value => /unsupported/.test(value) && value.includes('win32')), 'an unmeasurable platform is identified as unsupported');
  assert.equal(report.agentResources.cpuObservations, 1, 'only the measured zero counts as an OS CPU observation');
  assert.deepEqual(report.agentResources.runs.filter(run => run.missionId === 'px-1').map(run => [run.runId, run.runner, run.cpuCoverage]),
    [['gap-pi', 'pi', 'gap'], ['claimed', 'pi', 'gap'], ['wrong-boundary', 'pi', 'gap'], ['wrong-parent', 'pi', 'gap'],
      ['abandoned', 'pi', 'gap'], ['measured-zero', 'pi', 'measured'], ['older-pi', 'pi', 'uninstrumented'],
      ['older-codex', 'codex', 'gap'], ['older-custom', 'pi', 'unknown'], ['unsupported', 'pi', 'unsupported']]);
  const rendered = renderVerificationStatistics(report, 'verbose').join('\n');
  assert.match(rendered, /Agent CPU px-1\/measured-zero · runner pi · exited, exit 0, signal null · userUs 0, systemUs 0, bash-time-waited-tree, boundary measured-zero, parent null/);
  assert.doesNotMatch(rendered, /Agent CPU px-1\/wrong-parent/);
});
