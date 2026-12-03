import type { LifecycleHistoryEntry, ReboundRepairHistoryEntry } from '../ports/operation-history.js';
import { reviewStatistics, type ReviewStatistics } from '../services/review-statistics.js';
import type { FlowMissionFacts } from './flow-statistics.js';
import type { VerificationMeasurement } from '../ports/verification-observation.js';
import type { RunRecord } from '../run-history-types.js';
import type { RunLaunchHistory } from '../run-launch-history.js';
import { agentRunModel, MAX_RUNS_PER_MISSION, runCaptureKind } from '../run-history-types.js';
import { isOpenWorkflow, type WorkflowOperation } from '../../domain/workflow-operation.js';
import { compareCodeUnits } from '../../domain/comparators.js';
import { isRetainedRebaseOutcome, isTerminalRebaseOutcome, REBASE_OBSERVATION_STAGES,
  type RebaseObservationStage, type RetainedRebaseOutcome } from '../ports/rebase-workflow.js';
import type { FlowElapsedOwnership, FlowOwnershipRow, FlowOwnershipSegment } from './flow-elapsed-ownership.js';
import { firstByKey, groupByKey } from './population-index.js';
import type { RebaseMeasurement, RebaseObservationCutovers } from './verification-observation-reader.js';
import type { ObservationDiagnostic } from './verification-diagnostic.js';
import type { FlowConfiguredPolicy, FlowVerificationRound } from './flow-verification-round.js';

export type FlowRebaseStage = RebaseObservationStage;
export const FLOW_REBASE_STAGE_STATES = ['measured', 'absent', 'running', 'interrupted',
  'inapplicable', 'historical-unavailable'] as const;
export type FlowRebaseStageState = typeof FLOW_REBASE_STAGE_STATES[number];

/** One gate batch with at least one execution, settled by its worst executed result. */
export interface FlowGateRun {
  readonly id: string;
  /** Workflow authority shared by the integration run and its policy start; null when unavailable or contradictory. */
  readonly operationId: string | null;
  readonly phase: string;
  readonly requestedAt: string;
  readonly finishedAt: string | null;
  readonly result: 'passed' | 'failed' | 'running';
}
/** One rebase identity with its settled outcomes in attempt order; `running` publications are not outcomes. */
export interface FlowRebaseRun {
  readonly id: string;
  readonly operationId: string;
  readonly operationCommand?: WorkflowOperation['command'];
  readonly stage: RebaseMeasurement['stage'];
  readonly outcomes: readonly RetainedRebaseOutcome[];
}
/** One configured stage's observation state, with the retained identity that proves it. */
export interface FlowRebaseStageFact {
  readonly stage: FlowRebaseStage;
  readonly state: FlowRebaseStageState;
  readonly operationId: string | null;
  readonly sourceId: string | null;
  readonly reason: string;
  readonly outcomes: readonly RetainedRebaseOutcome[];
}

export interface ScopedFlowRebaseStageFact extends FlowRebaseStageFact {
  readonly repositoryId: string;
  readonly missionId: string;
}

export function scopeFlowRebaseStages(facts: readonly {
  readonly repositoryId: string;
  readonly missionId: string;
  readonly rebaseStages?: readonly FlowRebaseStageFact[];
}[]): ScopedFlowRebaseStageFact[] {
  return facts.flatMap(fact => (fact.rebaseStages ?? []).map(stage => ({
    repositoryId: fact.repositoryId, missionId: fact.missionId, ...stage,
  })));
}

export const DIRECT_REBASE_NOT_REQUESTED = 'no direct rebase workflow was requested';
/** Distinct px lead ownership observations: queued actionable work, active recovery, and escalations to a human. */
export interface FlowLeadEpisodes {
  readonly queued: number;
  readonly recoveries: number;
  readonly escalations: number;
}

export interface ObservedFlowMission {
  readonly missionId: string;
  readonly diagramNodeIds: readonly string[];
  readonly diagramEdgeIds: readonly string[];
  readonly ownership: readonly FlowOwnershipRow[];
  /** Refined-to-first-delivery interval from lifecycle; null when either boundary is missing. */
  readonly window: { readonly startedAt: string; readonly finishedAt: string } | null;
  readonly gateRuns: readonly FlowGateRun[];
  readonly rebaseRuns: readonly FlowRebaseRun[];
  readonly rebaseStages: readonly FlowRebaseStageFact[];
  readonly lead: FlowLeadEpisodes;
  readonly actualAgentLaunches: number | null;
  /** Retention reached its cap, so a retained launch count is bounded and an empty agent slice is unavailable. */
  readonly agentLaunchesLowerBound: boolean;
  readonly agentLaunches: readonly { readonly runId: string; readonly startedAt: string;
    readonly family: string | null; readonly model: string | null }[];
  readonly observedDisqualifiers: readonly string[] | null;
  readonly verificationPolicy: FlowConfiguredPolicy | null;
  readonly verificationRounds: readonly FlowVerificationRound[];
  readonly returnProvenanceCutover: string | null;
  readonly diagnostics: readonly ObservationDiagnostic[];
}

export const EMPTY_FLOW_MISSION_OBSERVATION: Omit<ObservedFlowMission, 'missionId'> = {
  diagramNodeIds: [], diagramEdgeIds: [], ownership: [], window: null, gateRuns: [], rebaseRuns: [],
  rebaseStages: [], diagnostics: [],
  lead: { queued: 0, recoveries: 0, escalations: 0 }, actualAgentLaunches: null, agentLaunches: [],
  observedDisqualifiers: null, agentLaunchesLowerBound: false,
  verificationPolicy: null, verificationRounds: [],
  returnProvenanceCutover: null,
};

/** Every measured FLOW fact except the outcome identity and the explicit per-path arguments. */
export type FlowMissionObservation = Omit<FlowMissionFacts, 'repositoryId' | 'missionId' | 'closedAt'
  | 'implementer' | 'laneDwellMs' | 'reviewStatistics' | 'returnProvenanceStartedAt'>;

/**
 * The only producer of FlowMissionFacts. Each FLOW path supplies its own outcome identity, its
 * optional observation, and the arguments its read path can or cannot provide, so the CLI stats
 * report and the board metrics adapter cannot drift field by field.
 */
export function flowMissionFact(input: {
  readonly repositoryId: string;
  readonly missionId: string;
  readonly closedAt: string;
  readonly implementer: string | null;
  readonly observation?: FlowMissionObservation | null;
  /** Required with no default: a path that read no lifecycle transitions declares null. */
  readonly laneDwellMs: FlowMissionFacts['laneDwellMs'];
  readonly returnProvenanceStartedAt: string | null;
  readonly reviewStatistics?: ReviewStatistics | null;
}): FlowMissionFacts {
  const observation = input.observation ?? EMPTY_FLOW_MISSION_OBSERVATION;
  return {
    repositoryId: input.repositoryId, missionId: input.missionId, closedAt: input.closedAt,
    implementer: input.implementer, laneDwellMs: input.laneDwellMs,
    diagramNodeIds: observation.diagramNodeIds, diagramEdgeIds: observation.diagramEdgeIds,
    ownership: observation.ownership, window: observation.window,
    gateRuns: observation.gateRuns, rebaseRuns: observation.rebaseRuns, rebaseStages: observation.rebaseStages,
    lead: observation.lead, diagnostics: observation.diagnostics,
    actualAgentLaunches: observation.actualAgentLaunches, agentLaunchesLowerBound: observation.agentLaunchesLowerBound,
    agentLaunches: observation.agentLaunches, observedDisqualifiers: observation.observedDisqualifiers,
    verificationPolicy: observation.verificationPolicy, verificationRounds: observation.verificationRounds,
    returnProvenanceCutover: observation.returnProvenanceCutover,
    returnProvenanceStartedAt: input.returnProvenanceStartedAt,
    reviewStatistics: input.reviewStatistics ?? reviewStatistics(null),
  };
}

/** Extract per-mission diagram, launch, disqualifier and ownership facts before review evidence is joined. */
export function observedFlowMissions(input: { readonly repositoryId: string;
  readonly lifecycle: readonly LifecycleHistoryEntry[]; readonly operations: readonly WorkflowOperation[];
  readonly runs?: readonly RunRecord[]; readonly flowLaunchHistory?: ReadonlyMap<string, RunLaunchHistory>; readonly returnProvenanceCutover?: string;
  readonly reboundRepairs?: readonly ReboundRepairHistoryEntry[] },
ownership: FlowElapsedOwnership | null, attempts: readonly VerificationMeasurement[],
rebases: readonly RebaseMeasurement[], firstRebaseObservedAt = firstRebaseObservations(rebases),
diagnostics: readonly ObservationDiagnostic[] = [], missions?: ReadonlySet<string>,
verificationRounds: ReadonlyMap<string, readonly FlowVerificationRound[]> = new Map(),
verificationPolicy: FlowConfiguredPolicy | null = null): ObservedFlowMission[] {
  const returnProvenanceCutover = input.returnProvenanceCutover
    ?? firstReturnProvenanceObservation(input.lifecycle, input.repositoryId, input.reboundRepairs);
  const completed = input.lifecycle.filter(event => event.repositoryId === input.repositoryId && event.toStatus === 'done'
    && (!missions || missions.has(event.missionId)));
  const scope = flowMissionScope(input, ownership, attempts, rebases, diagnostics);
  return [...new Set(completed.map(event => event.missionId))]
    .map(missionId => ({ ...observedFlowMission({ ...input, returnProvenanceCutover }, scope, firstRebaseObservedAt, missionId),
      verificationPolicy, verificationRounds: verificationRounds.get(missionId) ?? [] }));
}

/**
 * One grouping per read for every population the per-Mission observation slices. Each Mission-scoped lookup returns
 * the same rows in the same order as the population-wide filter it replaces, and turns a report that rescanned every
 * retained run, attempt, rebase, diagnostic, lane transition and ownership segment per Mission into one pass.
 */
function flowMissionScope(input: { readonly lifecycle: readonly LifecycleHistoryEntry[];
  readonly operations: readonly WorkflowOperation[]; readonly runs?: readonly RunRecord[]; readonly flowLaunchHistory?: ReadonlyMap<string, RunLaunchHistory> },
ownership: FlowElapsedOwnership | null, attempts: readonly VerificationMeasurement[], rebases: readonly RebaseMeasurement[],
diagnostics: readonly ObservationDiagnostic[]) {
  const runs = input.flowLaunchHistory ? undefined : input.runs;
  return {
    runs: runs === undefined ? null : groupByKey(runs, run => run.missionId),
    attempts: groupByKey(attempts, attempt => attempt.missionId),
    rebases: groupByKey(rebases, rebase => rebase.missionId),
    diagnostics: groupByKey(diagnostics, diagnostic => diagnostic.missionId),
    lifecycle: groupByKey(input.lifecycle, event => event.missionId),
    operations: groupByKey(input.operations, operation => operation.missionId),
    segments: groupByKey(ownership?.segments ?? [], segment => segment.missionId),
    windows: firstByKey(ownership?.windows ?? [], window => window.missionId),
  };
}

/**
 * First retained event proving that the durable return-stage producer was active:
 * a lane return or a staged rebound repair, which persists the same validated
 * identity even when its Mission transition emits no lane event.
 */
export function firstReturnProvenanceObservation(lifecycle: readonly LifecycleHistoryEntry[],
  repositoryId?: string, repairs: readonly ReboundRepairHistoryEntry[] = []): string | undefined {
  return [
    ...lifecycle.filter(event => (!repositoryId || event.repositoryId === repositoryId) && event.returnIdentity?.stage)
      .map(event => event.occurredAt),
    ...repairs.filter(repair => (!repositoryId || repair.repositoryId === repositoryId) && repair.returnIdentity?.stage)
      .map(repair => repair.occurredAt),
  ].sort(compareCodeUnits)[0];
}

function observedFlowMission(input: { readonly repositoryId: string;
  readonly lifecycle: readonly LifecycleHistoryEntry[]; readonly operations: readonly WorkflowOperation[];
  readonly runs?: readonly RunRecord[]; readonly flowLaunchHistory?: ReadonlyMap<string, RunLaunchHistory>; readonly returnProvenanceCutover?: string },
scope: ReturnType<typeof flowMissionScope>,
firstRebaseObservedAt: RebaseObservationCutovers, missionId: string): ObservedFlowMission {
  const missionOwnership = ownershipFacts(scope.segments.get(missionId) ?? [], scope.windows.get(missionId) ?? null);
  // A read that supplied no run population keeps declaring it unobserved; a read that supplied one but no row for
  // this Mission still measured zero launches.
  const retainedRuns = scope.runs === null ? undefined
    : (scope.runs.get(missionId) ?? []).filter(run => run.repositoryId === input.repositoryId);
  const scopedAttempts = scope.attempts.get(missionId) ?? [];
  const scopedRebases = scope.rebases.get(missionId) ?? [];
  const operations = scope.operations.get(missionId) ?? [];
  const retainedRebaseRuns = rebaseRuns(scopedRebases, operations);
  const launches = launchFacts(input.flowLaunchHistory?.get(missionId), retainedRuns);
  const scopedDiagnostics = [
    ...(scope.diagnostics.get(missionId) ?? []).filter(diagnostic => diagnostic.repositoryId === input.repositoryId),
    ...laneReturnDiagnostics(input.repositoryId, scope.lifecycle.get(missionId) ?? [], missionId),
  ];
  return { missionId, diagramNodeIds: missionOwnership.nodeIds, diagramEdgeIds: missionOwnership.edgeIds,
    ownership: missionOwnership.rows, diagnostics: scopedDiagnostics,
    verificationPolicy: null, verificationRounds: [],
    window: missionOwnership.window, gateRuns: gateRuns(scopedAttempts), rebaseRuns: retainedRebaseRuns,
    rebaseStages: rebaseStageFacts(operations, missionId, scopedRebases,
      retainedRebaseRuns, firstRebaseObservedAt, scopedDiagnostics),
    lead: leadEpisodes(missionOwnership.segments), actualAgentLaunches: launches.count,
    agentLaunchesLowerBound: launches.lowerBound,
    agentLaunches: launches.observations,
    returnProvenanceCutover: input.returnProvenanceCutover ?? null,
    observedDisqualifiers: missionOwnership.segments.length > 0 && input.runs !== undefined ? [
      ...scopedAttempts.filter(attempt => attempt.result === 'failed').map(attempt => `gate:${attempt.id}`),
      ...scopedRebases.filter(rebase => ['conflict', 'failed'].includes(rebase.outcome)).map(rebase => `rebase:${rebase.id}:${rebase.outcome}`),
    ] : null };
}

function laneReturnDiagnostics(repositoryId: string, lifecycle: readonly LifecycleHistoryEntry[],
  missionId: string): ObservationDiagnostic[] {
  return lifecycle.filter(event => event.repositoryId === repositoryId && event.returnIdentityDefect)
    .map(event => ({ kind: 'provenance', state: 'absent', repositoryId, missionId,
    operationId: null, sourceId: event.idempotencyKey, stage: 'return', message: event.returnIdentityDefect!,
    recovery: 'inspect the retained lane return identity' }));
}

function ownershipFacts(segments: readonly FlowOwnershipSegment[],
  window: FlowElapsedOwnership['windows'][number] | null) {
  const grouped = new Map<string, FlowOwnershipRow>();
  for (const segment of segments) {
    const key = `${segment.step}\0${segment.actor}\0${segment.model ?? ''}\0${segment.state}`;
    const prior = grouped.get(key);
    const offset = window ? Date.parse(segment.startedAt) - Date.parse(window.startedAt) : undefined;
    grouped.set(key, prior ? { ...prior, durationMs: prior.durationMs + segment.durationMs }
      : { step: segment.step, actor: segment.actor, model: segment.model, state: segment.state, durationMs: segment.durationMs,
        ...(offset === undefined ? {} : { firstOffsetMs: offset }) });
  }
  return { segments, window, rows: [...grouped.values()], nodeIds: [...new Set(segments.map(segment => segment.id))],
    edgeIds: [...new Set(segments.slice(1).map((segment, index) => `${segments[index]!.id}->${segment.id}`))] };
}

function launchFacts(history: RunLaunchHistory | undefined, retained: readonly RunRecord[] | undefined) {
  const agentRuns = retained?.filter(run => runCaptureKind(run) === 'agent');
  const observations: ObservedFlowMission['agentLaunches'] = history
    ? history.launches.map(({ runId, startedAt, family, model }) => ({ runId, startedAt, family, model }))
    : (agentRuns ?? []).map(run => ({ runId: run.runId, startedAt: run.startedAt, family: run.family, model: agentRunModel(run) }));
  const lowerBound = history?.incomplete ?? ((retained?.length ?? 0) >= MAX_RUNS_PER_MISSION);
  const known = new Set(observations.map(run => run.runId)).size;
  return { observations, lowerBound, count: (!history && !retained) || (lowerBound && known === 0) ? null : known };
}

export function firstRebaseObservations(rebases: readonly RebaseMeasurement[]): RebaseObservationCutovers {
  return Object.fromEntries(REBASE_OBSERVATION_STAGES.flatMap(stage => {
    const occurredAt = rebases.filter(rebase => rebase.stage === stage).map(rebase => rebase.occurredAt)
      .sort(compareCodeUnits)[0];
    return occurredAt ? [[stage, occurredAt]] : [];
  }));
}

const REBASE_STAGE_CONFIG: Readonly<Record<FlowRebaseStage, {
  readonly missingOwnerCommands: readonly WorkflowOperation['command'][];
  readonly canInferMissing: (operation: WorkflowOperation) => boolean;
}>> = {
  'direct-rebase': { missingOwnerCommands: ['rebase:run'], canInferMissing: () => true },
  'pre-review-rebase': { missingOwnerCommands: ['review:submit'],
    canInferMissing: operation => operation.providerStarted },
  'integration-rebase': { missingOwnerCommands: ['integrate:merge'], canInferMissing: () => true },
};

function rebaseStageFacts(operations: readonly WorkflowOperation[], missionId: string,
  rebases: readonly RebaseMeasurement[], retainedRuns: readonly FlowRebaseRun[],
  firstRebaseObservedAt: RebaseObservationCutovers,
  diagnostics: readonly ObservationDiagnostic[]): FlowRebaseStageFact[] {
  return REBASE_OBSERVATION_STAGES.flatMap(stage => rebaseFactsForStage(
    operations, missionId, rebases, retainedRuns, firstRebaseObservedAt, diagnostics, stage));
}

function rebaseFactsForStage(operations: readonly WorkflowOperation[], missionId: string,
  rebases: readonly RebaseMeasurement[], retainedRuns: readonly FlowRebaseRun[],
  firstRebaseObservedAt: RebaseObservationCutovers, diagnostics: readonly ObservationDiagnostic[],
  stage: FlowRebaseStage): FlowRebaseStageFact[] {
  const config = REBASE_STAGE_CONFIG[stage];
  const rows = rebases.filter(row => row.stage === stage);
  const observedOperationIds = new Set(rows.flatMap(row => row.operationId ? [row.operationId] : []));
  const candidates = operations.filter(operation => operation.missionId === missionId
    && (observedOperationIds.has(operation.id) || config.missingOwnerCommands.includes(operation.command)
      && (stage === 'direct-rebase' || operation.phase === 'completed')))
    .sort((left, right) => compareCodeUnits(left.createdAt, right.createdAt) || compareCodeUnits(left.id, right.id));
  const selectedOperationIds = new Set(observedOperationIds);
  for (const operation of candidates) {
    if (config.missingOwnerCommands.includes(operation.command) && config.canInferMissing(operation)) {
      selectedOperationIds.add(operation.id);
    }
  }
  const matchingOperations = candidates.filter(operation => selectedOperationIds.has(operation.id));
  if (matchingOperations.length === 0) {
    const rejectedEvidence = diagnostics.find(diagnostic => diagnostic.stage === stage
      && diagnostic.kind === 'identity' && (diagnostic.operationId !== null || diagnostic.sourceId !== null));
    return [unownedRebaseStageFact(stage, firstRebaseObservedAt[stage] ?? null, rejectedEvidence)];
  }
  return matchingOperations.map(operation => rebaseFactForOperation(
    stage, operation, rows, retainedRuns, firstRebaseObservedAt));
}

function unownedRebaseStageFact(stage: FlowRebaseStage, stageCutover: string | null,
  rejectedEvidence: ObservationDiagnostic | undefined): FlowRebaseStageFact {
  if (rejectedEvidence && stageCutover) {
    return { stage, state: 'absent', operationId: rejectedEvidence.operationId, sourceId: rejectedEvidence.sourceId,
      reason: 'retained rebase evidence has no matching workflow identity', outcomes: [] };
  }
  return { stage, state: stage === 'direct-rebase' ? 'inapplicable' : 'historical-unavailable',
    operationId: null, sourceId: null,
    reason: stage === 'direct-rebase' ? DIRECT_REBASE_NOT_REQUESTED : 'owning workflow identity is not retained', outcomes: [] };
}

function rebaseFactForOperation(stage: FlowRebaseStage, operation: WorkflowOperation,
  rows: readonly RebaseMeasurement[], retainedRuns: readonly FlowRebaseRun[],
  firstRebaseObservedAt: RebaseObservationCutovers): FlowRebaseStageFact {
  const operationRows = rows.filter(row => row.operationId === operation.id);
  const evidence = operationRows.at(-1);
  const outcomes = retainedRuns.filter(run => run.stage === stage && run.operationId === operation.id)
    .flatMap(run => run.outcomes);
  const fact = (state: FlowRebaseStageState, reason: string): FlowRebaseStageFact => ({ stage, state,
    operationId: operation.id, sourceId: evidence?.sourceId ?? null, reason, outcomes });
  const observed = observedRebaseState(operationRows, operation);
  if (observed) { return fact(observed.state, observed.reason); }
  const missing = missingRebaseState(stage, operation, operationRows, firstRebaseObservedAt[stage] ?? null);
  return fact(missing.state, missing.reason);
}

interface RebaseStageStatus { readonly state: FlowRebaseStageState; readonly reason: string }

function observedRebaseState(operationRows: readonly RebaseMeasurement[],
  operation: WorkflowOperation): RebaseStageStatus | null {
  if (operationRows.some(row => isTerminalRebaseOutcome(row.outcome))) {
    return { state: 'measured', reason: 'retained terminal rebase outcome' };
  }
  const inapplicable = operationRows.find(row => row.outcome === 'inapplicable');
  if (inapplicable) { return { state: 'inapplicable', reason: inapplicable.inapplicability! }; }
  const observedGenerations = operationRows.flatMap(row => row.generation === null ? [] : [row.generation]);
  const currentGenerationObserved = operationRows.some(row => row.generation === null || row.generation === operation.generation);
  if (observedGenerations.length > 0 && !currentGenerationObserved) {
    const superseded = observedGenerations.every(generation => generation < operation.generation);
    return { state: 'interrupted', reason: superseded
      ? 'retained non-terminal rebase observation belongs to a superseded workflow generation'
      : 'retained non-terminal rebase observation belongs to a different workflow generation' };
  }
  const runningObservation = operationRows.some(row => row.outcome === 'running');
  if (runningObservation || isOpenWorkflow(operation)) {
    const running = isOpenWorkflow(operation);
    return { state: running ? 'running' : 'interrupted', reason: running
      ? `owning workflow is still running${runningObservation ? '' : ' without a retained rebase observation'}`
      : 'running observation has no retained terminal outcome' };
  }
  return null;
}

function missingRebaseState(stage: FlowRebaseStage, operation: WorkflowOperation,
  operationRows: readonly RebaseMeasurement[], stageCutover: string | null): RebaseStageStatus {
  if (operationRows.length === 0 && (stageCutover === null || operation.createdAt < stageCutover)) {
    return { state: 'historical-unavailable', reason: 'owning workflow predates retained rebase observations' };
  }
  if (['blocked', 'interrupted', 'stopped'].includes(operation.phase)) {
    return { state: 'interrupted', reason: `owning workflow settled ${operation.phase} without a retained terminal rebase outcome` };
  }
  const reached = stage === 'direct-rebase' ? !isOpenWorkflow(operation) : operation.phase === 'completed';
  if (reached && stageCutover !== null && operation.createdAt >= stageCutover) {
    return { state: 'absent', reason: 'owning workflow completed after rebase observations were retained' };
  }
  return { state: 'historical-unavailable', reason: 'owning workflow completion is not retained' };
}

function gateRuns(attempts: readonly VerificationMeasurement[]): FlowGateRun[] {
  const batches = new Map<string, VerificationMeasurement[]>();
  for (const attempt of attempts) { batches.set(attempt.batchId, [...(batches.get(attempt.batchId) ?? []), attempt]); }
  return [...batches].flatMap(([id, rows]) => {
    const executed = rows.filter(row => row.result !== 'reused');
    const operationIds = new Set(executed.map(row => row.operationId));
    const requestedAt = executed.map(row => row.requestedAt).sort(compareCodeUnits)[0];
    const finished = executed.flatMap(row => row.finishedAt ? [row.finishedAt] : []).sort(compareCodeUnits);
    return executed.length === 0 ? [] : [{ id,
      operationId: operationIds.size === 1 ? executed[0]!.operationId : null,
      phase: executed[0]!.phase, requestedAt: requestedAt!,
      finishedAt: finished.length === executed.length ? finished.at(-1)! : null,
      result: executed.some(row => row.result === 'running') ? 'running' as const
        : executed.some(row => row.result === 'failed' || row.result === 'interrupted') ? 'failed' as const : 'passed' as const }];
  })
    .sort((a, b) => compareCodeUnits(a.id, b.id));
}

function rebaseRuns(rebases: readonly RebaseMeasurement[], operations: readonly WorkflowOperation[]): FlowRebaseRun[] {
  const runs = new Map<string, RebaseMeasurement[]>();
  const commands = new Map(operations.map(operation => [operation.id, operation.command]));
  for (const rebase of rebases) { runs.set(rebase.id, [...(runs.get(rebase.id) ?? []), rebase]); }
  return [...runs].map(([id, rows]) => ({ id, operationId: rows[0]!.operationId!, stage: rows[0]!.stage,
    operationCommand: commands.get(rows[0]!.operationId!),
    outcomes: [...rows].sort((a, b) => a.attempt - b.attempt || compareCodeUnits(a.occurredAt, b.occurredAt))
      .flatMap(row => isRetainedRebaseOutcome(row.outcome) ? [row.outcome] : []),
    firstObservedAt: rows.map(row => row.occurredAt).sort(compareCodeUnits)[0]! }))
    .sort((a, b) => compareCodeUnits(a.firstObservedAt, b.firstObservedAt) || compareCodeUnits(a.id, b.id))
    .map(({ firstObservedAt: _firstObservedAt, ...run }) => run);
}

function leadEpisodes(segments: FlowElapsedOwnership['segments']): FlowLeadEpisodes {
  const distinct = (predicate: (segment: FlowElapsedOwnership['segments'][number]) => boolean) =>
    new Set(segments.filter(predicate).map(segment => segment.id)).size;
  return { queued: distinct(segment => segment.actor === 'lead' && segment.state === 'waiting'),
    recoveries: distinct(segment => segment.actor === 'lead' && segment.state === 'working'),
    escalations: distinct(segment => segment.step === 'lead-escalation') };
}
