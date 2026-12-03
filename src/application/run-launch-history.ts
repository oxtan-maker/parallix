import { isAgentRunId } from '../domain/agent-run.js';
import { legacyMissionTokens } from './mission-terminal-compat.js';
import type { MissionHistoryStorePort, MissionTerminalScope } from './ports/mission-terminal.js';
import type { OperationalHistoryEntry } from './ports/operation-history.js';
import { readRunRecord } from './run-history.js';
import { agentRunModel, runCaptureKind, type RunRecord } from './run-history-types.js';

export const FLOW_LAUNCH_EVENT = 'flow.launch';
export const FLOW_LAUNCH_MODEL_EVENT = 'flow.launch-model';
export const FLOW_LAUNCH_GAP_EVENT = 'flow.launch-gap';
export const FLOW_LAUNCH_EVENT_TYPES = [FLOW_LAUNCH_EVENT, FLOW_LAUNCH_MODEL_EVENT, FLOW_LAUNCH_GAP_EVENT] as const;
export const FLOW_LAUNCH_BOUNDARY_TYPES = [FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT] as const;

/** Compact attribution for one launch, independent of transcript retention. */
export type RunLaunch = MissionTerminalScope
  & Pick<RunRecord, 'runId' | 'role' | 'startedAt'>
  & Required<Pick<RunRecord, 'operationId' | 'operationGeneration' | 'sourceId'>>
  & { readonly family: NonNullable<RunRecord['family']>; readonly attempt: number; readonly model: string | null };

export interface RunLaunchHistory {
  readonly launches: readonly RunLaunch[];
  readonly incomplete: boolean;
}

export function launchEvent<T extends MissionTerminalScope>(eventType: typeof FLOW_LAUNCH_EVENT_TYPES[number],
  payload: T, createdAt: string): OperationalHistoryEntry {
  return { eventType, eventData: JSON.stringify(payload), createdAt };
}

function validTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function validLaunch(launch: RunLaunch): boolean {
  return typeof launch.runId === 'string' && isAgentRunId(launch.runId) && launch.sourceId === launch.runId
    && typeof launch.family === 'string' && typeof launch.role === 'string'
    && Number.isInteger(launch.attempt) && launch.attempt > 0 && validTimestamp(launch.startedAt)
    && (launch.model === null || typeof launch.model === 'string');
}

type LaunchObservation = Pick<RunRecord, 'runId' | 'sourceId' | 'family' | 'role' | 'attempt' | 'startedAt'
  | 'operationId' | 'operationGeneration'> & { readonly model: string | null };

export function createRunLaunch(scope: MissionTerminalScope, observation: LaunchObservation): RunLaunch | null {
  const { runId, sourceId = runId, family, role, attempt, startedAt, model,
    operationId = null, operationGeneration = null } = observation;
  if (!family || attempt === null) { return null; }
  const launch = { ...scope, runId, sourceId, family, role, attempt, startedAt, model, operationId, operationGeneration };
  return validLaunch(launch) ? launch : null;
}

/** Fold append-only events once per Mission. A model observation only enriches an existing launch. */
export function recordedLaunches(rows: readonly OperationalHistoryEntry[], repositoryId: string): ReadonlyMap<string, RunLaunchHistory> {
  const histories = new Map<string, { launches: Map<string, RunLaunch>; incomplete: boolean }>();
  for (const row of rows) {
    const event = decodeLaunchEvent(row.eventData);
    if (!event || event.repositoryId !== repositoryId) { continue; }
    const mission = histories.get(event.missionId) ?? { launches: new Map<string, RunLaunch>(), incomplete: false };
    histories.set(event.missionId, mission);
    foldLaunchEvent(mission, row.eventType, event);
  }
  return new Map([...histories].map(([mission, history]) =>
    [mission, { launches: [...history.launches.values()], incomplete: history.incomplete }]));
}

function decodeLaunchEvent(data: string): RunLaunch | null {
  try {
    const event = JSON.parse(data) as RunLaunch | null;
    return event && typeof event.missionId === 'string' ? event : null;
  } catch { return null; }
}

function foldLaunchEvent(history: { launches: Map<string, RunLaunch>; incomplete: boolean },
  type: string, event: RunLaunch): void {
  if (type === FLOW_LAUNCH_GAP_EVENT) { history.incomplete = true; return; }
  const original = history.launches.get(event.runId);
  if (type === FLOW_LAUNCH_MODEL_EVENT) {
    if (original?.model === null && typeof event.model === 'string') {
      history.launches.set(event.runId, { ...original, model: event.model });
    }
    return;
  }
  if (!validLaunch(event)) { history.incomplete = true; return; }
  if (!original) { history.launches.set(event.runId, event); }
}

/** Read verified pre-recording facts through the normal attributed transcript locations. */
export function legacyLaunchHistory(store: MissionHistoryStorePort, scope: MissionTerminalScope,
  recordingAt: number, recordedIds: ReadonlySet<string>): RunLaunchHistory {
  const launches = new Map<string, RunLaunch>();
  let incomplete = false;
  for (const location of store.locations(scope)) {
    const { runsDir } = location;
    const listed = store.fs.inspectDirs?.(runsDir) ?? { ok: true as const, names: store.fs.listDirs(runsDir) };
    if (!listed.ok) { incomplete = true; continue; }
    for (const runId of listed.names) {
      if (recordedIds.has(runId) || launches.has(runId)) { continue; }
      const result = legacyCapture(store, scope, location, runId, recordingAt);
      if (result.launch) { launches.set(runId, result.launch); }
      incomplete ||= result.incomplete;
    }
  }
  return { launches: [...launches.values()], incomplete };
}

function legacyCapture(store: MissionHistoryStorePort, scope: MissionTerminalScope,
  location: ReturnType<MissionHistoryStorePort['locations']>[number], runId: string, recordingAt: number) {
  const read = readRunRecord({ fs: store.fs, runsDir: location.runsDir }, runId);
  if (!read.ok) { return { incomplete: isAgentRunId(runId) }; }
  const record = read.record;
  const agent = runCaptureKind(record) === 'agent';
  if (store.attribute(scope, record, location).kind === 'unattributed') {
    const claimedMission = String(record.missionId ?? '');
    const foreignMission = claimedMission.trim() !== '' && claimedMission !== scope.missionId
      && !legacyMissionTokens(scope.missionId).includes(claimedMission);
    return { incomplete: agent && !foreignMission };
  }
  const legacy = validTimestamp(record.startedAt) && Date.parse(record.startedAt) < recordingAt;
  const launch = legacy && agent ? createRunLaunch(scope, { ...record, model: agentRunModel(record) }) : null;
  // A pre-recording capture establishes a legacy period even when older workflow rows are absent.
  return { launch, incomplete: legacy || agent };
}
