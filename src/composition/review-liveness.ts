import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { RunSummary } from '../application/run-history.js';
import type { MissionTerminalCapability } from '../application/ports/mission-terminal.js';
import type { ReviewLivenessReader } from '../application/projections/review-liveness.js';
import { SqliteWorkflowOperationStore } from '../adapters/sqlite/workflow-operation-store.js';
import { WorkflowProcessAdapter } from '../adapters/process/workflow-process.js';
import { cliInvocation } from '../adapters/process/cli-invocation.js';
import { currentInvocationProcessIds, detectRunningMissionSessions, startProcessTableRead } from '../adapters/agents/running-sessions.js';
import { createMissionTerminalCapability, type ResolvedMissionRepository } from './mission-terminal-capability.js';
import { missionId } from '../domain/mission.js';
import { ADMISSION_GENERATION } from '../domain/workflow-operation.js';

export type ReviewExecutionReader = (_slug: string, _refresh?: object,
  _history?: MissionTerminalCapability['history']) => ReturnType<ReviewLivenessReader>;

export const reviewLivenessSystem = { currentInvocationProcessIds, startProcessTableRead, detectRunningMissionSessions, createMissionTerminalCapability };

interface ReviewLivenessServices {
  readonly missionRepository?: ResolvedMissionRepository;
  readonly operatorState: { readonly db?: import('../adapters/sqlite/database-adapter.js').SqliteDatabaseAdapter | null };
  readonly mission?: { readonly repositoryId: import('../domain/repository.js').RepositoryId } | null;
}

const anyLive = (values: readonly (boolean | null)[]): boolean | null =>
  values.includes(true) ? true : values.includes(null) ? null : false;

function ownsCurrentReviewOperation(
  operation: Awaited<ReturnType<SqliteWorkflowOperationStore['current']>>,
  operationId: string | undefined,
  operationGeneration: number | null | undefined,
): boolean {
  return operation !== null && operation.id === operationId && operation.generation === operationGeneration
    && operation.phase === 'executing' && operation.owner?.pid === process.pid && operation.command === 'review:submit';
}

function isOwnedCoordinator(run: RunSummary, operation: Awaited<ReturnType<SqliteWorkflowOperationStore['current']>>): boolean {
  return operation !== null && run.record.operationId === operation.id && run.record.supervisorPid === operation.launcher?.pid;
}

function foregroundWaiters(runs: readonly RunSummary[], operationId: string | null): ReadonlySet<number> {
  return new Set(runs.flatMap(({ record, state }) => operationId && record.operationId === operationId
    && record.captureKind === 'coordinator' && record.operationGeneration === ADMISSION_GENERATION
    && record.supervisorPid !== undefined && state === 'running'
    ? [...reviewLivenessSystem.currentInvocationProcessIds(record.supervisorPid)] : []));
}

/** Read existing intent, process and retained-run owners without recovery writes. */
export function createReviewLivenessReader(
  services: ReviewLivenessServices,
  root: string,
  configuration: ParallixConfiguration,
): ReviewExecutionReader {
  const db = services.operatorState.db;
  const mission = services.mission;
  const operations = db && mission ? new SqliteWorkflowOperationStore(db, mission.repositoryId) : null;
  const processes = new WorkflowProcessAdapter(cliInvocation(process.argv[1]), root, configuration);
  let terminal: MissionTerminalCapability | undefined;
  // Standalone recovery discovers the current worktree on every history
  // read. A board build supplies its own topology-bound history reader.
  const standaloneHistory = (slug: string) => {
    terminal ??= reviewLivenessSystem.createMissionTerminalCapability(root, configuration, undefined, services.missionRepository);
    return terminal.history(slug);
  };
  const processTable = async () => {
    const table = await reviewLivenessSystem.startProcessTableRead();
    const invokingPids = reviewLivenessSystem.currentInvocationProcessIds();
    return table?.filter(entry => !invokingPids.has(entry.pid)) ?? null;
  };
  const snapshots = new WeakMap<object, ReturnType<typeof processTable>>();
  function readTable(refresh?: object) {
    if (!refresh) { return processTable(); }
    const table = snapshots.get(refresh) ?? processTable();
    snapshots.set(refresh, table);
    return table;
  }
  return async (slug, refresh, readHistory = standaloneHistory) => {
    try {
      const current = operations ? await operations.readOnly(() => operations.current(slug)) : null;
      const owned = ownsCurrentReviewOperation(current, configuration.runtime.workflowOperation, configuration.runtime.workflowGeneration);
      const operation = owned ? null : current;
      const owners = [operation?.owner, operation?.launcher].filter(owner => owner !== null && owner !== undefined);
      const workflowLive = operations ? anyLive(await Promise.all(owners.map(owner => processes.alive(owner)))) : null;
      const table = await readTable(refresh);
      const history = readHistory(slug);
      const runs = history.ok ? history.runs : [];
      const foreground = foregroundWaiters(runs, owned && current ? current.id : null);
      const sessions = reviewLivenessSystem.detectRunningMissionSessions({ rootDir: root, missionId: missionId(slug),
        listProcesses: () => foreground.size ? table?.filter(entry => !foreground.has(entry.pid)) ?? null : table });
      const execution = history.ok && !history.unattributed.length
        ? anyLive(runs.filter(run => run.record.captureKind === 'agent').map(run => run.executionProbeUnavailable ? null : run.execution === 'live' ? true : run.execution === 'stopped' ? false : null)) : null;
      const coordinator = anyLive([sessions === null ? null : sessions.some(session => session.missionId === slug),
        runs.some(run => run.record.captureKind === 'coordinator' && run.record.supervisorPid !== process.pid
          && !foreground.has(run.record.supervisorPid ?? 0) && !(owned && isOwnedCoordinator(run, current)) && run.state === 'running')]);
      return {
        workflow: operation ? { id: operation.id, phase: operation.phase, reason: operation.reason } : null,
        liveness: { workflow: workflowLive, coordinator, execution, reviewer: execution },
      };
    } catch {
      return { workflow: null, liveness: { workflow: null, coordinator: null, execution: null, reviewer: null } };
    }
  };
}
