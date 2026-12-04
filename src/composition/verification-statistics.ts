import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { DEFAULT_CONFIGURATION } from '../application/ports/configuration.js';
import type { VerificationStatisticsReadPort } from '../application/ports/verification-statistics.js';
import { verificationStatistics, VERIFICATION_HISTORY_EVENT_TYPES, type VerificationStatisticsInput } from '../application/projections/verification-statistics.js';
import type { PolicyModelValues } from '../application/projections/verification-model-statistics.js';
import { loadEffectiveConfig } from '../adapters/config/product-config.js';
import { createPolicyArtifactLoader } from '../adapters/config/verification-policy.js';
import { initOperatorState } from '../adapters/sqlite/adapter-factory.js';
import { SqliteOperationalHistoryRepository } from '../adapters/sqlite/operational-history-repository.js';
import { SqliteWorkflowOperationStore, workflowOperationCollectionDefects } from '../adapters/sqlite/workflow-operation-store.js';
import { SqliteBoardLaneEventRepository } from '../adapters/sqlite/board-lane-event-repository.js';
import { retainedRepositoryRunRecords } from '../adapters/filesystem/run-history-store.js';
import { repositoryIdentityFromWorktrees } from '../adapters/git/repository-identity.js';
import { canonicalMissionRepositoryKey } from '../adapters/filesystem/mission-repository-key.js';
import { snapshotWorktreeTopology } from '../adapters/git/worktree.js';
import { createMissionTerminalCapability } from './mission-terminal-capability.js';
import type { MissionTerminalCapability } from '../application/ports/mission-terminal.js';
import type { BoardLaneEventEntry, OperationalHistoryRepository, ReboundRepairHistoryEntry } from '../application/ports/operation-history.js';
import type { WorkflowOperation } from '../domain/workflow-operation.js';
import { FLOW_LAUNCH_BOUNDARY_TYPES, FLOW_LAUNCH_EVENT_TYPES, recordedLaunches, type RunLaunchHistory } from '../application/run-launch-history.js';
import { REVIEW_ACTION_STARTED_EVENT } from '../application/ports/review-action-history.js';
import { createMissionStore } from './mission-persistence.js';
import type { FlowConfiguredPolicy } from '../application/projections/flow-verification-round.js';

/** The earliest launch or gap establishes one recording boundary across all repositories. */
async function flowLaunchRecordingAt(history: OperationalHistoryRepository): Promise<number | null> {
  const first = await history.earliestCreatedAtForTypes?.(FLOW_LAUNCH_BOUNDARY_TYPES);
  if (first === null) { return Number.POSITIVE_INFINITY; }
  const timestamp = Date.parse(first ?? '');
  return Number.isFinite(timestamp) ? timestamp : null;
}

function launchHistoryForMission(terminal: MissionTerminalCapability, missionId: string, recordingAt: number | null,
  predatesRecording: boolean, recorded: RunLaunchHistory | undefined): RunLaunchHistory {
  const launches = recorded?.launches ?? [];
  if (recordingAt === null) { return { launches, incomplete: true }; }
  const legacy = terminal.legacyLaunchHistory(missionId, recordingAt, new Set(launches.map(run => run.runId)));
  return { launches: [...launches, ...(legacy.ok ? legacy.launches : [])],
    incomplete: predatesRecording || recorded?.incomplete === true || !legacy.ok || legacy.incomplete };
}

/** One scoped operational-history read and the legacy Mission terminal read serve CLI and board FLOW. */
export async function retainedFlowRunRecords(terminal: MissionTerminalCapability, missions: ReadonlySet<string>,
  history: OperationalHistoryRepository, repositoryId: string, operations: readonly WorkflowOperation[],
  lifecycle: readonly BoardLaneEventEntry[]): Promise<ReadonlyMap<string, RunLaunchHistory>> {
  const missionIds = new Set<string>();
  for (const mission of missions) {
    const scope = terminal.identify(mission);
    if (scope.ok) { missionIds.add(scope.identity.missionId); }
  }
  if (missionIds.size === 0) { return new Map(); }
  const events = await (history.findByTypesForMissions?.(FLOW_LAUNCH_EVENT_TYPES, [...missionIds], repositoryId)
    ?? Promise.all(FLOW_LAUNCH_EVENT_TYPES.map(type => history.findByType(type))).then(rows => rows.flat()));
  const recordingAt = await flowLaunchRecordingAt(history);
  const beforeRecording = recordingAt === null ? new Set<string>() : missionsBeforeLaunchRecording(operations, lifecycle, repositoryId, recordingAt);
  const recorded = recordedLaunches(events, repositoryId);
  return new Map([...missionIds].map(mission =>
    [mission, launchHistoryForMission(terminal, mission, recordingAt,
      recordingAt === Number.POSITIVE_INFINITY || beforeRecording.has(mission), recorded.get(mission))]));
}

function missionsBeforeLaunchRecording(operations: readonly WorkflowOperation[], lifecycle: readonly BoardLaneEventEntry[],
  repositoryId: string, recordingAt: number): ReadonlySet<string> {
  return new Set([
    ...operations.filter(row => row.repositoryId === repositoryId && Date.parse(row.createdAt) < recordingAt),
    ...lifecycle.filter(row => row.repositoryId === repositoryId && Date.parse(row.occurredAt) < recordingAt),
  ].map(row => row.missionId));
}

/** The selected policy artifact's saving inputs; unknown (null) when it cannot be loaded. */
export function configuredVerificationProjectionPolicy(root: string): {
  readonly values: PolicyModelValues | null;
  readonly flow: FlowConfiguredPolicy;
} {
  try {
    const configuration = loadEffectiveConfig(root).verificationPolicy;
    const loaded = createPolicyArtifactLoader(root, configuration)();
    return { values: loaded.artifact.predicted,
      flow: { kind: 'artifact', artifactSha256: loaded.hash, roundPlan: loaded.artifact.roundPlan, fallbackReason: null } };
  } catch {
    return { values: null,
      flow: { kind: 'fixed', artifactSha256: null, roundPlan: null, fallbackReason: 'unavailable' } };
  }
}

/** All consumers read the same repository-scoped facts and pure calculation. */
export function createVerificationStatisticsReader(root: string, configuration?: ParallixConfiguration,
  sharedRepairs?: () => Promise<readonly ReboundRepairHistoryEntry[]>): VerificationStatisticsReadPort {
  return verificationStatisticsReader(async (requestedMissions, flowRunMissions) => {
    const { db } = await initOperatorState({ configuration });
    const topology = snapshotWorktreeTopology({ cwd: root });
    const { id: repositoryId, historyRoot } = repositoryIdentityFromWorktrees(root, topology.repositoryWorktrees());
    const historyRepo = new SqliteOperationalHistoryRepository(db);
    const missionStore = createMissionStore(db);
    const actionMissions = requestedMissions ?? new Set(
      (await missionStore.loadByRepository?.(repositoryId) ?? []).map(mission => String(mission.id)),
    );
    const nonActionTypes = VERIFICATION_HISTORY_EVENT_TYPES.filter(type => type !== REVIEW_ACTION_STARTED_EVENT);
    // The projection reads only these event families; a retained repair transcript is megabytes of audit text per
    // row and reaches the projection through `reboundRepairs`, so the payload read stays scoped to what it observes.
    const [history, operationHistory, lifecycle, reboundRepairs] = await Promise.all([
      Promise.all([
        historyRepo.findByTypes(nonActionTypes),
        historyRepo.findByTypesForMissions([REVIEW_ACTION_STARTED_EVENT], [...actionMissions], repositoryId),
      ]).then(rows => rows.flat()),
      new SqliteWorkflowOperationStore(db, repositoryId).readHistorical(),
      new SqliteBoardLaneEventRepository(db).findByRepositoryId(repositoryId),
      sharedRepairs ? sharedRepairs() : historyRepo.findReboundRepairs(),
    ]);
    const operations = operationHistory.operations;
    const flowMissions = flowRunMissions ?? new Set([...operations.map(value => value.missionId), ...lifecycle.map(value => value.missionId)]);
    const policy = configuredVerificationProjectionPolicy(root);
    return { repositoryId, history, operations, lifecycle, reboundRepairs,
      runs: retainedRepositoryRunRecords(root, historyRoot), policyValues: policy.values, flowPolicy: policy.flow,
      flowLaunchHistory: await retainedFlowRunRecords(createMissionTerminalCapability(root, configuration ?? DEFAULT_CONFIGURATION,
        mission => topology.resolveWorktree(mission), { root: historyRoot, id: repositoryId, key: canonicalMissionRepositoryKey(historyRoot) }),
      flowMissions, historyRepo, repositoryId, operations, lifecycle),
      repositoryDiagnostics: workflowOperationCollectionDefects(operationHistory.unreadableRowCount) };
  });
}

/** Compose with the consumer's authoritative repositories when already available. */
export function verificationStatisticsReader(
  readInput: (_missions?: ReadonlySet<string>, _flowRunMissions?: ReadonlySet<string>) => Promise<VerificationStatisticsInput>,
): VerificationStatisticsReadPort {
  return {
    async read(missions, windows) { return verificationStatistics({ ...await readInput(missions, missions), modelWindows: windows }, missions); },
    async readRepository(flowMissions) { return verificationStatistics(await readInput(undefined, flowMissions), undefined, flowMissions); },
  };
}
