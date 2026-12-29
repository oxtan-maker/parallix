import { reviewWorkflow } from './review-service.js';
import type { LifecycleInput } from '../application/ports/workflow-operation.js';
import { OperationalHistoryService } from '../application/services/operational-history-service.js';
import { SqliteOperationalHistoryRepository } from '../adapters/sqlite/operational-history-repository.js';
import { MissionIntegrationService } from '../application/mission-integration-service.js';
import { createBootstrapGitBindings } from './git-admission.js';
import type { DraftAdapterDependencies } from '../adapters/cli/commands/draft-adapter-types.js';
import type { GitReader } from '../adapters/git/worktree.js';
import { randomUUID } from 'node:crypto';
import { authorizedOperationId } from '../application/ports/mission-write-authorization.js';
import { MissionEditService } from '../application/mission-edit-service.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { ExecuteMissionPorts } from '../application/ports/execute-mission.js';
import type { TuiCapabilities } from '../application/tui-capabilities.js';
import type { BoardCommandDispatcher, BoardProgressSink } from '../application/controller/board-command.js';
import { BoardCommandController } from '../application/controller/board-controller.js';
import type { BoardProjectionBuilder } from '../application/projections/board-readers.js';
import type { MissionProjectionQuery } from '../application/projections/mission-query.js';
import type { RepositoryId } from '../domain/repository.js';
import { resolveKnownAgentFamilies } from '../adapters/agents/known-agent-families.js';
import type {
  AgentBlocklistRepository,
} from '../application/ports/agent-blocklist.js';
import type { BoardLaneEventRepository, OperationalHistoryRepository } from '../application/ports/operation-history.js';
import type { SessionMarkerRepository } from '../application/ports/mission-store.js';
import type { UsageRepository } from '../application/ports/mission-measurements.js';
import type { MissionStore, MissionTransitionStore } from '../application/domain-ports.js';
import { MissionCheckpointService } from '../application/mission-checkpoint-service.js';
import { checkpointEvidenceReferences } from './application-services.js';
import { MissionNelService } from "../application/mission-nel-service.js";
import { MissionIntakeService } from '../application/mission-intake-service.js';
import { MissionCreationService } from '../application/mission-creation-service.js';
import { reserveAdhocIdentity } from '../adapters/sqlite/adhoc-counter.js';
import { createRepositoryMissionCatalog } from './board-projection.js';
import { missionId } from '../domain/mission.js';
import { MissionLifecycleService } from '../application/mission-lifecycle-service.js';
import { DraftCommandUseCase } from '../application/draft-command-use-case.js';
import { MissionCancelService } from '../application/mission-cancel-service.js';
import { archiveTask } from '../adapters/backlog/task-transitions.js';
import { IntegrateCommandUseCase } from '../application/integrate-command-use-case.js';
import type { DraftWorkflowPort } from '../application/ports/cli-workflows.js';
import type { BoardMissionServices } from '../application/controller/board-controller.js';
import type { ExecutionActivityPort } from '../application/recording/execution-activity-recorder.js';
import { createDraftWorkflowAdapter, ensureWorktree } from '../adapters/cli/commands/draft.js';
import { readAgentConfig } from '../adapters/agents/agent-config.js';
import { missionBranchName } from '../adapters/filesystem/mission-paths.js';
import { conventionalWorktreePath, resolveWorktree } from '../adapters/git/worktree.js';
import { runReviewLoop } from '../application/review-loop/review-loop.js';
import type { SqliteDatabaseAdapter } from '../adapters/sqlite/database-adapter.js';
import { composeTuiCapabilities } from './board-projection.js';
import { createReviewLivenessReader } from './review-liveness.js';
import { resolveMissionExecutionContext } from '../adapters/git/mission-execution-context.js';

export interface ProductionBoardRepositories {
  readonly agentBlocklist: AgentBlocklistRepository;
  readonly operationalHistory: OperationalHistoryRepository;
  readonly boardLaneEvents: BoardLaneEventRepository;
  readonly usage: UsageRepository;
  /** Optional: attributes running missions to the family that launched them. */
  readonly sessionMarkers?: SessionMarkerRepository | null;
}

/** Shared presentation capabilities from one production composition graph. */
export interface ProductionCapabilities {
  readonly tui: TuiCapabilities;
  readonly boardProjection: Pick<BoardProjectionBuilder, 'build' | 'buildMissionCard' | 'rebuildHistoricalMetrics' | 'cancelPendingBuilds'>;
  readonly missionDetails: MissionProjectionQuery;
  readonly executePorts: ExecuteMissionPorts;
  /** Single dispatcher instance shared by CLI and TUI. */
  readonly commandController: BoardCommandDispatcher;
}

/**
 * Composition overrides. The draft workflow port is the only production
 * effect behind the draft capability, so it is the only overridable seam: a
 * test graph swaps in a mocked port and the real adapter never opens git or
 * launches an agent.
 */
type BoardDraftAdapterDependencies = DraftAdapterDependencies & { gitFn?: NonNullable<Parameters<typeof ensureWorktree>[3]>['gitFn'] };

export interface LifecycleHost extends LifecycleInput {
  readonly operatorReview: boolean;
  readonly exit: (_code: number, _reason?: string | null) => never;
  readonly errorFn: (_message: string) => void;
}

export interface ProductionCompositionOverrides {
  readonly lifecycleHost?: LifecycleHost;
  readonly mission?: import('./application-services.js').MissionApplicationServices;
  readonly configuration: ParallixConfiguration;
  /** Owned executors supply a bounded exit and the admitted launch context. */
  readonly draftHost?: { readonly fromCaller: boolean; readonly exit: (_code?: number) => never };
  readonly draftWorkflow?: DraftWorkflowPort;
  readonly resolveMissionContext?: typeof resolveMissionExecutionContext;
  /** Test-only adapter seams; production always supplies the safe exit boundary. */
  readonly draftAdapterDeps?: BoardDraftAdapterDependencies;
  /**
   * Test-only seam for the review loop the board's review preparation resume launches.
   * Production always uses the real loop; a test supplies a recorder so the
   * resume branch can be driven without spawning agents.
   */
  readonly reviewPreparationReviewLoop?: typeof runReviewLoop;
}

/**
 * The board's trusted draft service: the application-owned use case over the
 * adapter's workflow port, with a throwing exit function (the board path must
 * never `process.exit`), progress-sink logging instead of console output, and
 * the composition's own intake service and canonical repository id. The board
 * reaches the workflow through `executeForSlug` only — never argv, options,
 * paths, environment values, or agent-launch options.
 */
function createBoardDraftService(deps: {
  readonly intake: MissionIntakeService;
  readonly repositoryId: RepositoryId;
  // A full transition-capable store so the draft service can advance the
  // aggregate to `ready` (record refinement) the way the CLI draft does.
  readonly store: MissionStore & MissionTransitionStore;
  readonly currentWork: ExecutionActivityPort;
  readonly progress?: BoardProgressSink;
  readonly workflow?: DraftWorkflowPort;
  readonly host?: ProductionCompositionOverrides['draftHost'];
  readonly workflowDeps?: BoardDraftAdapterDependencies;
  readonly configuration?: ParallixConfiguration;
}): DraftCommandUseCase {
  let sequence = 0;
  const fallbackOperationId = `board-draft:${randomUUID()}`;
  const emit = (phase: 'draft-log' | 'draft-error', message: string): void => {
    deps.progress?.({
      operationId: authorizedOperationId() ?? fallbackOperationId,
      sequence: sequence++,
      phase,
      message,
      timestamp: new Date().toISOString(),
    });
    if (!deps.progress) { console.log(message); }
  };
  const exitFn = deps.host?.exit ?? ((code?: number): never => { throw new Error(`draft workflow aborted (exit ${code ?? 0})`); });
  const gitFn = deps.workflowDeps?.gitFn;
  const workflow: DraftWorkflowPort = deps.workflow ?? createDraftWorkflowAdapter({
    ensureStandaloneMissionBaselineFn: createBootstrapGitBindings(deps.configuration).ensureStandaloneMissionBaseline,
    ...deps.workflowDeps,
    // The board backend is a server: the directory it was started in carries no
    // mission intent. Anchor draft's launch context to the primary checkout so
    // a board served from a mission worktree resolves the same repository root,
    // base branch, and backlog task as one served from the main checkout.
    anchorLaunchDirToMainRepo: !deps.host?.fromCaller,
    exitFn,
    logFn: (message: string): void => { emit('draft-log', message); },
    errorFn: (message: string): void => { emit('draft-error', message); },
    // These legacy helpers default to process.exit. Keep that CLI behavior,
    // but route the board adapter through its throwing boundary instead.
    ensureWorktreeFn: (mainRepo: string, targetWorktree: string, branchName: string, options: Record<string, unknown> = {}) =>
      ensureWorktree(mainRepo, targetWorktree, branchName, { ...options, ...(gitFn ? { gitFn } : {}), exitFn }),
    readAgentConfigOrExitFn: readAgentConfig,
    // The board draft reaches the lifecycle the same way the CLI does: via the
    // mission services. Advancing the aggregate to `ready` (recording the
    // refinement) requires a transition-capable lifecycle, so build one from the
    // same store the CLI uses rather than leaving the board draft stuck at
    // `backlog`.
    missionServicesFn: async (_root: string) => ({
      intake: deps.intake,
      repositoryId: deps.repositoryId,
      // Expose the store so draft's preflight can probe for an already-recorded
      // DB-owned mission (a web-created px-XXXX with no Backlog file) and draft
      // under its existing identity instead of bailing "no Backlog task file".
      store: deps.store,
      lifecycle: new MissionLifecycleService(deps.store),
    }),
  });
  return new DraftCommandUseCase(workflow, deps.currentWork);
}

/**
 * Cleanup advice for a cancelled mission. Cancellation never runs Git.
 * Use the conventional path when `git worktree list` no longer knows the slug.
 */
export function missionCleanupCommand(slug: string, rootDir: string, gitFn?: GitReader): string {
  const worktree = resolveWorktree(slug, { cwd: rootDir, gitFn: gitFn ?? null }) ?? conventionalWorktreePath(slug, rootDir);
  return `git worktree remove ${worktree} && git branch -D ${missionBranchName(slug, rootDir)}`;
}

/**
 * Compose board reads and active dispatch once, then hand the exact TUI
 * capability object to every presentation consumer in this CLI process.
 */
export function composeProductionCapabilities(
  rootDir: string,
  owningRepositoryId: RepositoryId,
  repositories: ProductionBoardRepositories,
  executePorts: ExecuteMissionPorts,
  missionStore: (MissionStore & MissionTransitionStore) | null,
  currentWork: ExecutionActivityPort,
  progress: BoardProgressSink | undefined,
  database: SqliteDatabaseAdapter | null | undefined,
  overrides: ProductionCompositionOverrides,
  integrate?: Pick<IntegrateCommandUseCase, 'executeForSlug'>,
): ProductionCapabilities {
  let missionServices: BoardMissionServices = {};
  if (missionStore) {
    const intake = new MissionIntakeService(missionStore);
    missionServices = {
      intake,
      editing: new MissionEditService(missionStore),
      creation: new MissionCreationService(
        intake,
        createRepositoryMissionCatalog({ rootDir, missionStore, repositoryId: owningRepositoryId }),
        { allocate: async (repository) => missionId((await reserveAdhocIdentity(repository, { dbPath: database?.getPath() })).slug) },
        owningRepositoryId,
        missionStore,
      ),
      checkpoints: new MissionCheckpointService(missionStore, checkpointEvidenceReferences()),
      reviewPreparationWorkflow: reviewWorkflow({
        rootDir, configuration: overrides.configuration,
        resolveMissionContext: overrides.resolveMissionContext, reviewPreparationReviewLoop: overrides.reviewPreparationReviewLoop,
        operatorInvocation: overrides.lifecycleHost?.operatorReview, operatorReview: overrides.lifecycleHost?.operatorReview,
        exit: overrides.lifecycleHost?.exit, errorFn: overrides.lifecycleHost?.errorFn,
      }, {
        currentWork, operatorState: { db: database ?? null, repositories },
        mission: overrides.mission ?? {
          repositoryId: owningRepositoryId, store: missionStore, lifecycle: new MissionLifecycleService(missionStore),
          operationalHistory: database ? new OperationalHistoryService(new SqliteOperationalHistoryRepository(database)) : null,
          integration: new MissionIntegrationService(missionStore), nel: new MissionNelService(missionStore),
          checkpoints: new MissionCheckpointService(missionStore, checkpointEvidenceReferences()),
        },
      }, overrides.lifecycleHost?.reviewInput),
      // Only with Mission authority: a null store means no draft service, so
      // draft:create reports a typed unavailable result and the read-only
      // graph opens no database or git handle.
      draft: createBoardDraftService({
        configuration: overrides.configuration,
        intake,
        store: missionStore,
        repositoryId: owningRepositoryId,
        currentWork,
        progress,
        host: overrides.draftHost,
        workflow: overrides.draftWorkflow,
        workflowDeps: { ...overrides.draftAdapterDeps, configuration: overrides.configuration },
      }),
      integrate,
      // Only with Mission authority, and only when the store can actually
      // perform the scoped delete.
      ...(missionStore.cancel
        ? {
          cancel: new MissionCancelService(
            missionStore as Required<Pick<MissionStore, 'cancel'>>,
            owningRepositoryId,
            (slug) => missionCleanupCommand(slug, rootDir),
            (slug) => archiveTask(slug, rootDir),
          ),
        }
        : {}),
    };
  }
  // Single dispatcher instance shared by CLI and TUI (TASK-2332.05)
  const controller = new BoardCommandController(executePorts, progress, missionServices, currentWork, missionStore);
  const reviewExecution = createReviewLivenessReader({ operatorState: { db: database },
    mission: missionStore ? { repositoryId: owningRepositoryId } : null }, rootDir, overrides.configuration);
  const tui = composeTuiCapabilities({
    configuration: overrides.configuration,
    rootDir,
    missionStore,
    database,
    repositoryId: owningRepositoryId,
    blocklistRepo: repositories.agentBlocklist,
    historyRepo: repositories.operationalHistory,
    laneEventRepo: repositories.boardLaneEvents,
    usageRepo: repositories.usage,
    knownAgentFamilies: resolveKnownAgentFamilies(rootDir),
    sessionMarkers: repositories.sessionMarkers ?? null,
    reviewExecution,
  }, executePorts, currentWork, controller, missionServices);
  return {
    tui,
    boardProjection: tui.boardProjection,
    missionDetails: tui.missionDetails,
    executePorts,
    commandController: controller,
  };
}
