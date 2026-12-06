import type { OperationalHistoryEntry, BoardLaneEventEntry, ReboundRepairHistoryEntry } from '../ports/operation-history.js';
import { isDirectVerification, VERIFICATION_MEASUREMENT_EVENT, type VerificationMeasurement } from '../ports/verification-observation.js';
import type { RunLaunchHistory } from '../run-launch-history.js';
import type { ReportingWindow } from '../../domain/decision-window.js';
import type { WorkflowOperation } from '../../domain/workflow-operation.js';
import { flowElapsedOwnership, type FlowElapsedOwnership } from './flow-elapsed-ownership.js';
import { observedFlowMissions, type ObservedFlowMission } from './flow-mission-facts.js';
import type { ObservationDiagnostic } from './verification-diagnostic.js';
import type { ControlledVerificationComparison } from '../ports/verification-profile.js';
import { agentCpuReceipt, agentRunModel, agentRunRunner, waitedTreeCpuCoverage, type ProcessTreeCpuObservation, type ProviderResourceObservation,
  type RunRecord, type WaitedTreeCpuCoverage } from '../run-history-types.js';
import { observedAttempts, observedRebaseCutovers, observedRebases,
  type RebaseMeasurement } from './verification-observation-reader.js';
import { diagnoseAgentRuns } from './verification-agent-diagnostics.js';
import { completeDependencyNodes, longestDependencyPath, type DependencyNode } from './verification-dependency-path.js';
import { verificationModelStatistics, type PolicyModelValues, type VerificationModelStatistics } from './verification-model-statistics.js';
import { firstByKey, groupByKey } from './population-index.js';
import { ActivityCosts, interval, type ActivityEvent, type Interval } from './verification-activity-costs.js';
import { authorizeHistoricalActivity } from './execution-activity-history.js';
import { parseExecutionActivityData } from '../recording/execution-activity-recorder.js';
import { REVIEW_START_DECISION_EVENT } from '../verification-policy/review-start-decision.js';
import { HUMAN_REVIEW_WITHDRAWAL_EVENT } from '../verification-policy/review-start-decision.js';
import { REVIEW_START_OUTCOME_EVENT } from '../verification-policy/review-start-outcome.js';
import { REVIEW_ACTION_STARTED_EVENT } from '../ports/review-action-history.js';
import { observedFlowVerificationRounds, type FlowConfiguredPolicy } from './flow-verification-round.js';
export type { RebaseMeasurement } from './verification-observation-reader.js';

/**
 * The event families this projection reads from `input.history`; every consumer filters by type before it parses,
 * so a composition read scoped to these families observes the same population. A retained repair transcript is
 * megabytes of audit text and reaches the projection through `reboundRepairs`, never through this payload read.
 */
export const VERIFICATION_HISTORY_EVENT_TYPES: readonly string[] = [
  'mission.current-work', 'flow.activity', VERIFICATION_MEASUREMENT_EVENT, 'flow.rebase', 'lead.operator-judgment',
  REVIEW_START_DECISION_EVENT, REVIEW_START_OUTCOME_EVENT, HUMAN_REVIEW_WITHDRAWAL_EVENT, REVIEW_ACTION_STARTED_EVENT,
];
export interface VerificationStatisticsInput {
  readonly repositoryId: string;
  readonly history: readonly OperationalHistoryEntry[];
  readonly operations: readonly WorkflowOperation[];
  readonly lifecycle: readonly BoardLaneEventEntry[];
  readonly runs?: readonly RunRecord[];
  readonly flowLaunchHistory?: ReadonlyMap<string, RunLaunchHistory>;
  /** Applied-at boundary of the durable workflow return-stage producer. */
  readonly returnProvenanceCutover?: string;
  readonly reboundRepairs?: readonly ReboundRepairHistoryEntry[]; // staged rows are return-stage producers
  /** Storage rows excluded from the readable measured subset, already named by the owning adapter. */
  readonly repositoryDiagnostics?: readonly string[];
  /** Values of the configured policy artifact; absent when none is configured or readable. */
  readonly policyValues?: PolicyModelValues | null;
  /** Validated current display shape. Retained starts, never this value, classify historical execution. */
  readonly flowPolicy?: FlowConfiguredPolicy | null;
  /** Reporting windows the model statistics are limited to; absent means every recorded decision. */
  readonly modelWindows?: readonly ReportingWindow[];
}
export interface VerificationCost {
  readonly wallMs: number | null;
  readonly cpuUs: number | null;
  readonly cpuObservations: number;
}
export interface VerificationStatistics {
  readonly attempts: readonly VerificationMeasurement[];
  readonly attemptCount: number;
  readonly failureCount: number;
  readonly infrastructureFailureCount: number;
  readonly reusedProofCount: number;
  readonly incompleteCount: number;
  readonly endToEndMs: number | null;
  readonly executionMs: number | null;
  readonly waitingMs: number | null;
  readonly overlapMs: number | null;
  readonly cpuUs: number | null;
  readonly cpuObservations: number;
  readonly rerunCount: number;
  readonly rerun: VerificationCost;
  /** Failure to next successful execution; includes repairs, waits and reruns. */
  readonly recovery: VerificationCost;
  readonly repairMs: number | null;
  readonly reReviewMs: number | null;
  readonly criticalPathMs: number | null;
  readonly dependencyPath: { readonly durationMs: number; readonly nodeIds: readonly string[] } | null;
  readonly elapsedOwnership: FlowElapsedOwnership | null;
  readonly agentResources: {
    readonly cpuUs: number | null;
    readonly cpuObservations: number;
    readonly runs: readonly { readonly runId: string; readonly missionId: string; readonly role: string;
      readonly family: string | null; readonly runner: string | null; readonly cpuCoverage: WaitedTreeCpuCoverage;
      readonly startedAt: string; readonly state: RunRecord['state']; readonly exitCode: number | null; readonly signal: string | null;
      readonly model: string | null; readonly cpu: ProcessTreeCpuObservation | null;
      readonly provider: ProviderResourceObservation | null }[];
  };
  /** Per-completion raw FLOW facts; review provenance is joined by the shared cohort projection. */
  readonly flowMissions: readonly ObservedFlowMission[];
  readonly rebases: readonly RebaseMeasurement[];
  readonly batches: readonly { batchId: string; criticalPathMs: number | null }[];
  readonly ranked: readonly { gate: string; attempts: number; wallMs: number | null; cpuUs: number | null }[];
  readonly completedMissions: number;
  readonly unknowns: readonly string[];
  readonly profileReferences: readonly string[];
  readonly comparisons: readonly { gate: string; before: string; after: string; beforeN: number; afterN: number;
    configurationEquivalent: boolean | null; workloadEquivalent: 'unobserved'; beforeWallMs: number | null; afterWallMs: number | null }[];
  readonly controlledComparisons: readonly ControlledVerificationComparison[];
  readonly model: VerificationModelStatistics;
}

function observedDagDependencyPath(input: VerificationStatisticsInput,
  attempts: readonly VerificationMeasurement[]): VerificationStatistics['dependencyPath'] {
  const nodes: DependencyNode[] = attempts.map(value => ({ id: value.id,
    dependencies: value.dependencies === undefined ? null : value.dependencies,
    durationMs: execution(value).reduce((sum, [start, end]) => sum + end - start, 0) }));
  nodes.push(...observedActivityNodes(input));
  if (!completeDependencyNodes(nodes)) { return null; }
  return longestDependencyPath(nodes);
}

function observedActivityNodes(input: VerificationStatisticsInput): DependencyNode[] {
  const activities = new Map<string, { dependencies: readonly string[] | null; startedAt: string | null; finishedAt: string | null }>();
  for (const entry of input.history) {
    if (entry.eventType !== 'mission.current-work' && entry.eventType !== 'flow.activity') { continue; }
    try {
      const value = JSON.parse(entry.eventData) as { repositoryId?: string; observationId?: string;
        sourceId?: string; dependencies?: readonly string[] | null; state?: string };
      const observationId = value.observationId ?? value.sourceId;
      if (value.repositoryId !== input.repositoryId || !observationId) { continue; }
      const prior = activities.get(observationId) ?? { dependencies: value.dependencies ?? null, startedAt: null, finishedAt: null };
      activities.set(observationId, { dependencies: value.dependencies ?? prior.dependencies,
        startedAt: value.state === 'running' ? prior.startedAt ?? entry.createdAt : prior.startedAt,
        finishedAt: value.state === 'ended' ? entry.createdAt : prior.finishedAt });
    } catch { /* malformed activity is diagnosed by its owning projection */ }
  }
  return [...activities].map(([id, value]) => {
    const measured = interval(value.startedAt, value.finishedAt);
    return { id, dependencies: value.dependencies, durationMs: measured.length ? measured[0][1] - measured[0][0] : Number.NaN };
  });
}

function ownershipDependencyPath(ownership: FlowElapsedOwnership | null, runs: readonly RunRecord[]): VerificationStatistics['dependencyPath'] {
  if (!ownership || ownership.unexplainedMs !== 0 || ownership.segments.length === 0) { return null; }
  const byMission = new Map<string, typeof ownership.segments>();
  for (const segment of ownership.segments) {
    byMission.set(segment.missionId, [...(byMission.get(segment.missionId) ?? []), segment]);
  }
  const runsByMission = groupByKey(runs, run => run.missionId);
  const paths = [...byMission.entries()].map(([missionId, segments]) => {
    const inserted = new Set<string>();
    const nodeIds: string[] = [];
    for (const segment of segments) {
      nodeIds.push(segment.id);
      const start = Date.parse(segment.startedAt), end = Date.parse(segment.finishedAt);
      for (const run of (runsByMission.get(missionId) ?? []).filter(value => value.endedAt
        && Date.parse(value.startedAt) < end && Date.parse(value.endedAt!) > start
        && (segment.actor === value.family || ['implement', 'agent-review', 'repair', 'recovery'].includes(segment.step)))) {
        if (!inserted.has(run.runId)) { nodeIds.push(`run:${run.runId}`); inserted.add(run.runId); }
      }
    }
    return { durationMs: segments.reduce((total, segment) => total + segment.durationMs, 0), nodeIds };
  });
  return paths.sort((left, right) => right.durationMs - left.durationMs
    || left.nodeIds.join('\0').localeCompare(right.nodeIds.join('\0')))[0] ?? null;
}

/** Union measure, including measured zero; null belongs to the caller's coverage. */
export function intervalUnionMs(intervals: readonly Interval[]): number {
  let total = 0, start = 0, end = 0, seen = false;
  for (const [a, b] of [...intervals].sort((left, right) => left[0] - right[0])) {
    if (!seen || a > end) { if (seen) {total += end - start;} start = a; end = b; seen = true; }
    else {end = Math.max(end, b);}
  }
  return total + (seen ? end - start : 0);
}

function execution(attempt: VerificationMeasurement): Interval[] {
  return attempt.result === 'reused' ? [] : interval(attempt.startedAt, attempt.finishedAt);
}

function observedCpuCost(observations: readonly ProcessTreeCpuObservation[], unknowns?: Set<string>): { cpuUs: number | null; cpuObservations: number } {
  const boundaries = new Map(observations.filter(cpu => Number.isFinite(cpu.userUs) && cpu.userUs >= 0
    && Number.isFinite(cpu.systemUs) && cpu.systemUs >= 0).map(cpu => [cpu.boundary, cpu]));
  let total = 0;
  let valid = 0;
  for (const cpu of boundaries.values()) {
    const ancestors = new Set([cpu.boundary]);
    let parent = cpu.parent;
    let cycle = false;
    while (parent && boundaries.has(parent)) {
      if (ancestors.has(parent)) { cycle = true; break; }
      ancestors.add(parent); parent = boundaries.get(parent)!.parent;
    }
    if (cycle) { unknowns?.add('Cyclic CPU boundary excluded'); continue; }
    valid++;
    // A counted parent already includes its waited descendants. Never add a nested observation twice.
    if (cpu.parent && boundaries.has(cpu.parent)) {continue;}
    total += cpu.userUs + cpu.systemUs;
  }
  return { cpuUs: valid ? total : null, cpuObservations: valid };
}

function cpuCost(attempts: readonly VerificationMeasurement[], unknowns?: Set<string>): { cpuUs: number | null; cpuObservations: number } {
  return observedCpuCost(attempts.flatMap(attempt => attempt.cpu ? [attempt.cpu] : []), unknowns);
}

function agentResources(input: VerificationStatisticsInput, missions: ReadonlySet<string> | undefined, unknowns: Set<string>,
  diagnostics: ObservationDiagnostic[]): VerificationStatistics['agentResources'] {
  const retained = uniqueAgentRuns(input, missions, unknowns);
  const runs = retained.map(run => {
    const provider: ProviderResourceObservation | null = run.resources?.provider ?? null;
    return { runId: run.runId, missionId: run.missionId, role: run.role, family: run.family,
      runner: agentRunRunner(run), cpuCoverage: waitedTreeCpuCoverage(run),
      startedAt: run.startedAt, state: run.state, exitCode: run.exitCode, signal: run.signal,
      model: agentRunModel(run),
      cpu: agentCpuReceipt(run), provider };
  });
  if (input.runs !== undefined) { diagnoseAgentRuns(retained, diagnostics, input.repositoryId); }
  const cpu = observedCpuCost(runs.flatMap(run => run.cpu ? [run.cpu] : []), unknowns);
  return { ...cpu, runs };
}

function uniqueAgentRuns(input: VerificationStatisticsInput, missions: ReadonlySet<string> | undefined,
  unknowns: Set<string>): RunRecord[] {
  const unique = new Map<string, RunRecord>();
  for (const run of (input.runs ?? []).filter(value => value.captureKind !== 'coordinator'
    && value.repositoryId === input.repositoryId && (!missions || missions.has(value.missionId)))) {
    const prior = unique.get(run.runId);
    if (prior && JSON.stringify(prior) !== JSON.stringify(run)) {
      unknowns.add(`Conflicting agent run copies for ${run.missionId} run ${run.runId}`);
    } else { unique.set(run.runId, run); }
  }
  return [...unique.values()];
}

function cost(attempts: readonly VerificationMeasurement[]): VerificationCost {
  const intervals = attempts.flatMap(execution);
  return { wallMs: intervals.length ? intervalUnionMs(intervals) : null, ...cpuCost(attempts) };
}

/** Observed gate DAG cost only; admission/agent/wait dependencies are not invented. */
function criticalPath(attempts: readonly VerificationMeasurement[]): number | null {
  const nodes = new Map(attempts.map(a => [a.gate, a]));
  if (nodes.size !== attempts.length) {return null;}
  if (attempts.some(a => !a.plan || a.plan.some(key => !nodes.has(key)))) {return null;}
  const values = new Map<string, number>(), visiting = new Set<string>();
  function visit(key: string): number | null {
    if (values.has(key)) {return values.get(key)!;}
    const node = nodes.get(key);
    if (!node || node.after === null || !Array.isArray(node.after) || visiting.has(key)) {return null;}
    const times = execution(node);
    if (node.result !== 'reused' && times.length === 0) {return null;}
    visiting.add(key);
    const predecessors = node.after.map(visit);
    visiting.delete(key);
    if (predecessors.some(value => value === null)) {return null;}
    const duration = times.length ? times[0][1] - times[0][0] : 0;
    const value = duration + Math.max(0, ...predecessors as number[]);
    values.set(key, value);
    return value;
  }
  const paths = attempts.map(a => visit(a.gate));
  return paths.length && paths.every(value => value !== null) ? Math.max(...paths as number[]) : null;
}

function activityCosts(input: VerificationStatisticsInput, missions: ReadonlySet<string> | undefined,
  attempts: readonly VerificationMeasurement[],
  unknowns: Set<string>, diagnostics: ObservationDiagnostic[]): { repairMs: number | null; reReviewMs: number | null; waiting: Interval[] } {
  const costs = new ActivityCosts();
  const operations = new Map(input.operations.map(operation => [operation.id, operation]));
  const publications = new Set<string>();
  for (const entry of input.history) {
    if (entry.eventType !== 'mission.current-work') { continue; }
    const event = readActivityEvent(entry, input.repositoryId, missions, operations, unknowns, diagnostics);
    if (!event?.sourceId) { continue; }
    const publication = JSON.stringify([event.missionId, event.operationId, event.operationGeneration, event.sourceId,
      event.workflowBoundary, event.phase, event.state, entry.createdAt]);
    if (publications.has(publication)) { continue; }
    publications.add(publication);
    costs.accept(event);
  }
  if (costs.sources.size) { unknowns.add('Open activity intervals excluded'); }
  for (const { phase, event } of costs.sources.values()) {
    const ownedByGate = attempts.some(attempt => !attempt.finishedAt && attempt.missionId === event.missionId
      && attempt.operationId === event.operationId && (attempt.sourceId ?? attempt.id) === event.sourceId);
    if (ownedByGate) { continue; }
    diagnostics.push({ kind: 'terminal', state: 'running', repositoryId: input.repositoryId,
      missionId: event.missionId, operationId: event.operationId, sourceId: event.sourceId ?? null,
      stage: phase, message: `Activity remains running for ${event.missionId} operation ${event.operationId} source ${event.sourceId}`,
      recovery: 'retain a terminal activity observation' });
  }
  return { repairMs: costs.repair.length ? intervalUnionMs(costs.repair) : null,
    reReviewMs: costs.review.length ? intervalUnionMs(costs.review) : null, waiting: costs.waiting };
}

function readActivityEvent(entry: OperationalHistoryEntry, repositoryId: string, missions: ReadonlySet<string> | undefined,
  operations: ReadonlyMap<string, WorkflowOperation>,
  unknowns: Set<string>, diagnostics: ObservationDiagnostic[]): ActivityEvent | null {
  const event = decodeActivityRow(entry, repositoryId, missions, unknowns, diagnostics);
  if (!event?.sourceId) { return null; }
  const parsed = parseExecutionActivityData(event, entry.createdAt, entry.id);
  if (!parsed) {
    unknowns.add(`Malformed activity observation for ${event.missionId}`);
    return null;
  }
  const operation = operations.get(parsed.operationId);
  const observed = authorizeHistoricalActivity(operation, { repositoryId, missionId: parsed.missionId,
    operationId: parsed.operationId, generation: parsed.operationGeneration }, { ...parsed, sourceId: event.sourceId }, event.ownerAccepted);
  if (operation && observed.authorization !== 'authorized') {
    unknowns.add(`Activity workflow identity rejected for ${parsed.missionId} operation ${parsed.operationId} source ${event.sourceId}`);
  }
  if (observed.authorization === 'unavailable') {
    unknowns.add(`Activity workflow join unavailable for ${parsed.missionId} operation ${parsed.operationId} source ${event.sourceId}`);
  }
  return observed.accepted ? { ...parsed, sourceId: event.sourceId, workflowBoundary: observed.boundary } : null;
}

function decodeActivityRow(entry: OperationalHistoryEntry, repositoryId: string, missions: ReadonlySet<string> | undefined,
  unknowns: Set<string>, diagnostics: ObservationDiagnostic[]): ActivityIdentity | null {
  let event: ActivityIdentity;
  try { event = JSON.parse(entry.eventData) as ActivityIdentity; }
  catch { unknowns.add('Unreadable activity boundaries'); return null; }
  if (!event || event.repositoryId !== repositoryId) { return null; }
  if (missions && !missions.has(event.missionId)) { return null; }
  if (incompleteActivityIdentity(event)
    && !recordActivityIdentityDiagnostic(event, repositoryId, unknowns, diagnostics)) { return null; }
  return typeof event.sourceId === 'string' && event.sourceId.trim() ? event : null;
}

type ActivityIdentity = Record<string, unknown> & { repositoryId?: string; missionId: string; operationId: string;
  operationGeneration?: number | null; sourceId?: string; revision?: string | null; phase: string; state: string; ownerAccepted?: boolean };
/** A boundary without a source, operation and generation cannot be joined to one workflow run. */
const incompleteActivityIdentity = (event: ActivityIdentity): boolean => typeof event.sourceId !== 'string' || !event.sourceId.trim() || !event.operationId
  || event.operationGeneration === null || event.operationGeneration === undefined
  || event.state === 'running' && !event.revision;
function recordActivityIdentityDiagnostic(event: ActivityIdentity, repositoryId: string, unknowns: Set<string>,
  diagnostics: ObservationDiagnostic[]): boolean {
  const message = `Activity identity incomplete for ${event.missionId || 'unknown mission'} operation ${event.operationId || 'unknown'} source ${event.sourceId ?? 'unknown'}`;
  const recovery = 'inspect the retained activity and workflow identities';
  if (!event.missionId) { unknowns.add(`${message}; ${recovery}`); return false; }
  diagnostics.push({ kind: 'identity', state: 'absent', repositoryId,
    missionId: event.missionId, operationId: event.operationId || null, sourceId: event.sourceId ?? null,
    stage: event.phase, message, recovery });
  return true;
}
function attemptRecovery(executed: readonly VerificationMeasurement[], unknowns: Set<string>) {
  const seen = new Set<string>(), reruns: VerificationMeasurement[] = [];
  const recoveries: { span: Interval; missionId: string; direct: boolean }[] = [];
  const failed = new Map<string, string>();
  for (const attempt of executed) {
    if (!attempt.missionId) { continue; }
    const direct = isDirectVerification(attempt);
    const key = JSON.stringify([attempt.missionId, direct, attempt.phase, attempt.gate, attempt.command]);
    if (seen.has(key)) { reruns.push(attempt); }
    seen.add(key);
    if (attempt.result === 'failed' && attempt.finishedAt && !failed.has(key)) { failed.set(key, attempt.finishedAt); }
    if (attempt.result === 'passed' && failed.has(key)) {
      for (const span of interval(failed.get(key)!, attempt.finishedAt)) {
        recoveries.push({ span, missionId: attempt.missionId, direct });
      }
      failed.delete(key);
    }
  }
  if (failed.size) { unknowns.add('Recovery remains open after failure'); }
  return { reruns, recoveries };
}

function lifetimeCosts(input: VerificationStatisticsInput, missions: ReadonlySet<string> | undefined, unknowns: Set<string>) {
  const scoped = input.lifecycle.filter(e => !missions || missions.has(e.missionId));
  const missionIds = new Set(scoped.filter(e => e.repositoryId === input.repositoryId).map(e => e.missionId));
  const byMission = groupByKey(scoped, e => e.missionId);
  let endToEndMs = 0;
  let measuredMissions = 0;
  let completedMissions = 0;
  for (const mission of missionIds) {
    const events = (byMission.get(mission) ?? []).filter(e => e.repositoryId === input.repositoryId)
      .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt));
    const refined = events.find(e => e.toStatus === 'refined');
    const completed = events.find(e => e.toStatus === 'done'
      && (!refined || Date.parse(e.occurredAt) >= Date.parse(refined.occurredAt)));
    if (completed) { completedMissions++; }
    const measured = interval(refined?.occurredAt ?? null, completed?.occurredAt ?? null);
    if (measured.length) { measuredMissions++; endToEndMs += measured[0]![1] - measured[0]![0]; }
    else { unknowns.add(`Refined-to-first-delivery boundary incomplete for ${mission}; inspect retained lifecycle history`); }
  }
  return { endToEndMs: measuredMissions ? endToEndMs : null, completedMissions };
}

function measurementUnknowns(attempts: readonly VerificationMeasurement[], unknowns: Set<string>,
  diagnostics: ObservationDiagnostic[], repositoryId: string): void {
  if (!attempts.length) { unknowns.add('No retained attempts; historical work is unavailable, not zero'); }
  if (attempts.some(a => !a.revision)) { unknowns.add('Some attempts have no observed revision'); }
  if (attempts.some(a => !a.missionId)) { unknowns.add('Some attempts have no mission identity'); }
  const executed = attempts.filter(a => a.result !== 'reused');
  if (executed.some(a => !a.finishedAt)) { unknowns.add('Unsettled or interrupted attempts have partial timing only'); }
  for (const attempt of executed.filter(value => !value.finishedAt && value.missionId && !isDirectVerification(value))) {
    const state = attempt.result === 'running' ? 'running' : 'interrupted';
    diagnostics.push({ kind: 'terminal', state, repositoryId, missionId: attempt.missionId!,
      operationId: attempt.operationId ?? null, sourceId: attempt.sourceId ?? attempt.id, stage: 'gate',
      message: `Gate ${attempt.gate} ${state} for ${attempt.missionId}`,
      recovery: 'retain a terminal gate observation' });
  }
  if (executed.some(a => !a.cpu)) { unknowns.add('OS CPU missing for some attempts; observed CPU is partial'); }
}

function revisionComparisons(executed: readonly VerificationMeasurement[]): VerificationStatistics['comparisons'] {
  const comparisons: VerificationStatistics['comparisons'][number][] = [];
  for (const [gate, gateRows] of groupByKey(executed, a => a.gate)) {
    const rows = gateRows.filter(a => a.revision);
    const revisions = [...new Set(rows.map(a => a.revision!))];
    if (revisions.length < 2) { continue; }
    const before = revisions.at(-2)!, after = revisions.at(-1)!;
    const left = rows.filter(a => a.revision === before), right = rows.filter(a => a.revision === after);
    const configurations = [...left, ...right].map(a => a.configuration);
    comparisons.push({ gate, before, after, beforeN: left.length, afterN: right.length,
      configurationEquivalent: configurations.some(c => !c) ? null : new Set(configurations).size === 1,
      workloadEquivalent: 'unobserved', beforeWallMs: cost(left).wallMs, afterWallMs: cost(right).wallMs });
  }
  return comparisons;
}

function controlledComparisons(attempts: readonly VerificationMeasurement[], unknowns: Set<string>): ControlledVerificationComparison[] {
  const controlled = new Map<string, ControlledVerificationComparison>();
  for (const comparison of attempts.flatMap(attempt => attempt.profile?.controlledComparisons ?? [])) {
    const key = `${comparison.experimentId}:${comparison.coverage}`, prior = controlled.get(key);
    if (prior && JSON.stringify(prior) !== JSON.stringify(comparison)) {
      unknowns.add(`Conflicting controlled profile comparison ${comparison.experimentId} coverage=${comparison.coverage}`);
      controlled.delete(key);
    } else if (!prior) { controlled.set(key, comparison); }
  }
  return [...controlled.values()];
}

/** The retained run population carries duplicate copies of one run id; the first copy is the one the linear find returned. */
function scopedRunRecords(input: VerificationStatisticsInput, rows: readonly { runId: string }[]): RunRecord[] {
  const runsById = firstByKey(input.runs ?? [], run => run.runId);
  return rows.map(row => runsById.get(row.runId)!).filter(Boolean);
}

function modelStatistics(input: VerificationStatisticsInput, missions: ReadonlySet<string> | undefined): VerificationModelStatistics {
  return verificationModelStatistics(input.history, input.repositoryId, input.policyValues, input.modelWindows ? undefined : missions, input.modelWindows);
}
const flowPolicy = (input: VerificationStatisticsInput): FlowConfiguredPolicy | null => input.flowPolicy ?? null;

export function verificationStatistics(input: VerificationStatisticsInput, missions?: ReadonlySet<string>, flowMissions = missions): VerificationStatistics {
  const unknowns = new Set<string>(input.repositoryDiagnostics ?? []);
  const diagnostics: ObservationDiagnostic[] = [];
  const attempts = observedAttempts(input, unknowns, diagnostics).filter(a => !missions || a.missionId !== null && missions.has(a.missionId));
  const allRebases = observedRebases(input, unknowns, diagnostics);
  const rebases = allRebases.filter(value => !missions || missions.has(value.missionId));
  const executed = attempts.filter(a => a.result !== 'reused');
  const intervals = executed.flatMap(execution);
  const { reruns, recoveries } = attemptRecovery(executed, unknowns);
  const activity = activityCosts(input, missions, attempts, unknowns, diagnostics);
  const waiting = [...executed.flatMap(a => interval(a.requestedAt, a.startedAt)), ...activity.waiting];
  // Waiting can overlap a nested command. Count only the portion outside execution.
  const executionMs = intervals.length ? intervalUnionMs(intervals) : null;
  const waitingMs = waiting.length ? intervalUnionMs([...waiting, ...intervals]) - intervalUnionMs(intervals) : null;
  const batchesByBatch = groupByKey(attempts, a => a.batchId);
  const batches = [...new Set(attempts.map(a => a.batchId))].map(batchId => ({ batchId,
    criticalPathMs: criticalPath(batchesByBatch.get(batchId) ?? []) }));
  const lifecycle = lifetimeCosts(input, missions, unknowns);
  const ownership = flowElapsedOwnership(input, unknowns, missions);
  const resources = agentResources(input, missions, unknowns, diagnostics);
  const scopedRuns = scopedRunRecords(input, resources.runs);
  const dependencyPath = ownershipDependencyPath(ownership, scopedRuns) ?? observedDagDependencyPath(input, attempts);
  const cpu = cpuCost(executed, unknowns);
  const workflowAttempts = attempts.filter(attempt => !isDirectVerification(attempt));
  measurementUnknowns(attempts, unknowns, diagnostics, input.repositoryId);
  if (!dependencyPath && (batches.length !== 1 || batches.some(b => b.criticalPathMs === null))) {
    unknowns.add('End-to-end critical path unknown; only complete observed gate DAGs are measured');
  }
  const recoveryAttempts = executed.filter(attempt => execution(attempt).some(([start, end]) => recoveries.some(recovery =>
    attempt.missionId === recovery.missionId && isDirectVerification(attempt) === recovery.direct
    && start >= recovery.span[0] && end <= recovery.span[1])));
  const comparisons = revisionComparisons(executed), controlled = controlledComparisons(attempts, unknowns);
  const gatesByGate = groupByKey(executed, a => a.gate);
  const verificationRounds = observedFlowVerificationRounds(input.history, input.repositoryId, input.lifecycle);
  diagnostics.push(...verificationRounds.diagnostics);
  const observedFlow = observedFlowMissions(input, ownership, workflowAttempts, rebases, observedRebaseCutovers(input), diagnostics,
    flowMissions, verificationRounds.byMission, flowPolicy(input));
  const visibleMissionIds = new Set(observedFlow.map(mission => mission.missionId));
  for (const diagnostic of diagnostics.filter(value => !visibleMissionIds.has(value.missionId))) {
    unknowns.add(diagnostic.message);
  }
  return { attempts, attemptCount: executed.length, failureCount: executed.filter(a => a.result === 'failed').length,
    infrastructureFailureCount: executed.filter(a => a.failureReason?.code === 'infrastructure').length,
    reusedProofCount: attempts.length - executed.length, incompleteCount: executed.filter(a => !a.finishedAt).length,
    ...lifecycle, executionMs, waitingMs,
    overlapMs: intervals.length ? intervals.reduce((sum, [a, b]) => sum + b - a, 0) - intervalUnionMs(intervals) : null,
    ...cpu, rerunCount: reruns.length, rerun: cost(reruns),
    recovery: { ...cpuCost(recoveryAttempts), wallMs: recoveries.length ? intervalUnionMs(recoveries.map(recovery => recovery.span)) : null },
    repairMs: activity.repairMs, reReviewMs: activity.reReviewMs,
    criticalPathMs: dependencyPath?.durationMs ?? (batches.length === 1 ? batches[0].criticalPathMs : null),
    dependencyPath, elapsedOwnership: ownership, agentResources: resources, flowMissions: observedFlow, rebases, batches,
    ranked: [...new Set(executed.map(a => a.gate))].map(gate => { const rows = gatesByGate.get(gate) ?? [];
      const c = cost(rows); return { gate, attempts: rows.length, wallMs: c.wallMs, cpuUs: c.cpuUs };
    }).sort((a, b) => (b.wallMs ?? -1) - (a.wallMs ?? -1)),
    unknowns: [...unknowns], comparisons, controlledComparisons: controlled,
    // A windowed report counts every decision its windows recorded, including those of Missions not completed in them.
    model: modelStatistics(input, missions),
    profileReferences: [...new Set(attempts.flatMap(a => a.profile ? [a.profile.reference] : []))] };
}
