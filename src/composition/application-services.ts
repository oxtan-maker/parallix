import { createWorkflowReturnReader } from '../adapters/review/review-statistics-evidence.js';
import { findLandedSquashOnBaseBranch } from '../adapters/cli/commands/landed-squash.js';
import { SqliteExecutionActivityStore } from '../adapters/sqlite/execution-activity-store.js';
import { bindInheritedWorkflowAuthorization } from './workflow-authorization.js';
import { resolveProcessConfiguration } from './config.js';
import { createMissionApplicationServices } from './mission-services.js';
import { bindRecoveryPorts, unavailableMissionTransitionStore } from './recovery-ports.js';
import { correlateMissionCapture } from './mission-terminal.js';
import type { PerformReviewPreparationOptions } from '../application/ports/review-preparation-workflow.js';
import type { SqliteMigrationRunner } from '../adapters/sqlite/migration-runner.js';
import { createReviewClassification } from './review-classification.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';

import { ExecuteMissionService } from '../application/execute-mission-service.js';
import { IntegrateCommandUseCase } from '../application/integrate-command-use-case.js';
import { StatsBackfillService } from '../application/stats-backfill-service.js';
import { MissionCheckpointService } from '../application/mission-checkpoint-service.js';
import { MissionBriefService } from '../application/mission-brief-service.js';
import { MissionAssignmentService } from '../application/mission-assignment-service.js';
import { MissionNelService } from "../application/mission-nel-service.js";
import { MissionIntakeService } from '../application/mission-intake-service.js';
import { MissionLifecycleService } from '../application/mission-lifecycle-service.js';
import { MissionIntegrationService } from '../application/mission-integration-service.js';
import { KnownRepositoryService } from '../application/services/known-repository-service.js';
import { UIPreferencesService } from '../application/services/ui-preferences-service.js';
import { OperationalHistoryService } from '../application/services/operational-history-service.js';
import { ExecutionActivityRecorder, NO_EXECUTION_ACTIVITY, type ExecutionActivityPort } from '../application/recording/execution-activity-recorder.js';
import { processStartIdentity } from '../adapters/process/process-liveness.js';
import { observeMissionCheckout } from '../adapters/git/mission-execution-context.js';
export { createMissionStore } from './mission-persistence.js';
import { SqliteSessionMarkerAdapter } from '../adapters/sqlite/session-marker-adapter.js';
import { SqliteSessionMarkerRepository } from '../adapters/sqlite/session-marker-repository.js';
import type { SessionMarkerRepository } from '../application/ports/mission-store.js';
import { type RepositoryId } from '../domain/repository.js';
import { missionId } from '../domain/mission.js';
import { missingCheckpointEvidence } from '../domain/checkpoint.js';
import { resolveCanonicalRepositoryId } from '../adapters/git/repository-identity.js';
import { git } from '../adapters/git/git.js';
import { createDefaultExecuteMissionRuntime, createExecuteMissionPorts } from '../adapters/mission/execute-mission-adapters.js';
import { performReviewPreparation } from "../adapters/cli/commands/review-preparation.js";
import integrate from '../adapters/cli/commands/integrate.js';
import type { ReviewLoopBindings, ReviewLoopTarget } from '../adapters/review/review-loop.js';
import { createPersistentReviewLoopPorts } from './review-persistence.js';
import { createTestsActionPolicyFactory } from './review-start-observation.js';
import type { VerificationActionPolicyFactory } from '../application/ports/verification-policy.js';
import { StatsRecoveryAdapter } from '../adapters/mission/stats-backfill-adapter.js';
import { collectForgejoStatsRecovery } from '../adapters/forgejo/forgejo-stats-recovery.js';
import { readToken, resolveForgejoUser } from '../adapters/forgejo/forgejo-auth.js';
import type { ProgressPort } from '../application/ports.js';
import type { MissionStore, MissionTransitionStore } from '../application/domain-ports.js';
import type { ExecuteMissionPorts } from '../application/ports/execute-mission.js';
import type { OperatorBlocklistOverlay } from '../adapters/sqlite/blocklist-snapshot.js';
import type {
  AgentBlocklistRepository,
} from '../application/ports/agent-blocklist.js';
import type { KnownRepositoriesRepository } from '../application/ports/repository-catalog.js';
import type { UIPreferencesRepository } from '../application/ports/operator-preferences.js';
import type { IdempotentOperationalHistoryRepository, BoardLaneEventRepository } from '../application/ports/operation-history.js';
import type { UsageRepository } from '../application/ports/mission-measurements.js';
import type { SqliteDatabaseAdapter } from '../adapters/sqlite/database-adapter.js';
import type { ProductionCapabilities } from './production-capabilities.js';
import { createMissionTerminalCapability, resolveMissionRepository, type ResolvedMissionRepository } from './mission-terminal-capability.js';
import type { MissionTerminalCapability } from '../application/ports/mission-terminal.js';

export type OperatorStateServices = {
  readonly db: SqliteDatabaseAdapter;
  readonly migrations: SqliteMigrationRunner;
  /**
   * Operator-local agent blocklist materialized once from SQLite at startup,
   * or `null` when the adapter is disabled/unavailable (rollback shim,
   * unsupported Node, or open/migration failure). SQLite is the sole authority
   * for this field; `null` means consumers use the untouched file readers.
   */
  readonly blocklist: OperatorBlocklistOverlay | null;
  /**
   * SQLite repositories for operator-local state. Provided so presentation
   * consumers (TUI, CLI status, web-board projection) can build their read
   * adapters from the single composition root rather than opening the database
   * independently. `null` when the adapter is unavailable.
   */
  readonly repositories: OperatorStateRepositories;
  /** Finish this service scope by draining its accepted Mission operations. */
  readonly close: () => Promise<void>;
} | {
  readonly db: null; readonly migrations: null; readonly blocklist: null; readonly repositories: null;
  readonly close: () => Promise<void>;
};

/**
 * The concrete SQLite repositories materialized at composition time.
 * All presentation consumers receive these ports from the composition root.
 */
export interface OperatorStateRepositories {
  readonly agentBlocklist: AgentBlocklistRepository;
  readonly knownRepositories: KnownRepositoriesRepository;
  readonly uiPreferences: UIPreferencesRepository;
  readonly operationalHistory: IdempotentOperationalHistoryRepository;
  readonly boardLaneEvents: BoardLaneEventRepository;
  readonly usage: UsageRepository;
}

/** Resolve retained native run history only when a stats recovery inventory needs it. */
function lazyMissionTerminalHistory(rootDir: string,
  configuration: ParallixConfiguration): Pick<MissionTerminalCapability, 'history'> {
  let terminal: MissionTerminalCapability | undefined;
  return { history: mission => (terminal ??= createMissionTerminalCapability(rootDir, configuration)).history(mission) };
}

/**
 * The checked Mission use cases, bound to the canonical repository.
 *
 * `SqliteMissionStore` is the sole production authority per ADR 0053.
 */
export interface MissionApplicationServices {
  readonly store: MissionStore & MissionTransitionStore;
  /**
   * The append-only operational-history store (TASK-2625): the integration gate
   * step records and reads the sha-keyed integration-validation marker here.
   * Bound to the same SQLite authority as `store`.
   */
  readonly operationalHistory: import('../application/services/operational-history-service.js').OperationalHistoryService;
  /** Review-action view of the same append-only operational-history authority. */
  readonly reviewActions: import('../application/services/operational-history-service.js').OperationalHistoryService;
  /**
   * The repository identity these use cases are bound to, canonicalized to the
   * primary checkout. Callers that build an intake request must read it from
   * here rather than deriving their own: a mission worktree and the checkout it
   * was branched from are the same repository, and a caller that keys off its
   * own `<repo>-<slug>` worktree path would persist a Mission under an identity
   * no other command resolves to.
   */
  readonly repositoryId: RepositoryId;
  /** Bound lifecycle population used by the post-integration statistics report. */
  readonly readStatsMissionFlow?: () => Promise<readonly import('../application/ports/cli-workflows.js').StatsMissionFlow[] | null>;
  readonly intake: MissionIntakeService;
  readonly lifecycle: MissionLifecycleService;
  readonly integration: MissionIntegrationService;
  readonly checkpoints: MissionCheckpointService;
  readonly brief: MissionBriefService;
  readonly defectProvenanceBackfill: import('../application/defect-provenance-backfill-service.js').DefectProvenanceBackfillService;
  readonly assignment: MissionAssignmentService;
  readonly nel: MissionNelService;
  readonly wave: import('../application/mission-wave-service.js').MissionWaveService;
}

export interface ProductionApplicationServices {
  /** Repository observation shared with read capabilities for this checkout. */
  readonly missionRepository?: ResolvedMissionRepository;
  readonly executeMission: ExecuteMissionService;
  /** Shared execute mechanism set; presentation composition uses these exact instances. */
  readonly executePorts: ExecuteMissionPorts;
  /** Shared CLI/TUI board-read and active-dispatch capabilities from this graph. */
  readonly presentationCapabilities: ProductionCapabilities | null;
  readonly statsBackfill: StatsBackfillService;
  /** Operator-local SQLite state (blocklist authority + adapter handles). */
  readonly operatorState: OperatorStateServices;
  /**
   * Mission lifecycle, checkpoint, and review preparation use cases. `null` when the
   * caller opted out of operator-local state: the Mission authority is that
   * same SQLite database, so building it would open (and create) it anyway.
   */
  readonly mission: MissionApplicationServices | null;
  /**
   * Application services for operator-local state. `null` when the caller
   * opted out of operator-local state. Supplies ports for KnownRepository
   * observations, UI preferences, and operational history.
   */
  readonly operatorServices: OperatorApplicationServices | null;
  /**
   * Publishes the mission-scoped current-work fact the board reads. Falls back
   * to the no-op port when operator-local state is unavailable, so a command
   * still runs — the board simply reports that mission's work as unrecorded.
   */
  readonly currentWork: ExecutionActivityPort;
}

/**
 * Board integration refuses early from a read-only observation of the mission
 * identity, then lets the integrate entry resolve the checkouts once it holds the
 * integration claim; every non-zero exit is a typed failure.
 */
export function createBoardIntegrateService(mission: import('../application/ports/integration-records.js').IntegrationMissionServices, currentWork: ExecutionActivityPort, configuration?: ParallixConfiguration, rootDir = process.cwd(),
  observeCheckout: typeof observeMissionCheckout = (slug, root, config) => observeMissionCheckout(slug, root, config,
    args => git(args), (baseWorktree, landedSlug) => findLandedSquashOnBaseBranch(baseWorktree, landedSlug)),
  verificationActionPolicy?: VerificationActionPolicyFactory): IntegrateCommandUseCase {
  return new IntegrateCommandUseCase({
    async execute(args, options) {
      const resolved = configuration ?? resolveProcessConfiguration();
      const observed = observeCheckout(args[0], rootDir, resolved);
      if (!observed.ok) { throw new Error(observed.reason); }
      await integrate(args, {
        configuration: resolved, executionRoot: rootDir, operatorInvocation: options?.operatorInvocation === true, verificationActionPolicy,
        missionServicesFn: async () => mission,
        continueVerification: async slug => {
          const { createRuntimeOptions } = await import('./cli-command-registry.js');
          const { continueIntegrationVerification } = await import('./cli-lifecycle-commands.js');
          const review = createRuntimeOptions(rootDir, resolved).commandFns?.review;
          if (!review) { throw new Error('Review continuation is unavailable'); }
          await continueIntegrationVerification(slug, review);
        },
        exitFn: (code, reason) => { if (code !== 0) { throw new Error(reason ?? `integration workflow exited with code ${code}`); } },
      });
    },
  }, currentWork);
}

/**
 * Application-layer services that operate over the operator-local SQLite
 * repositories. Provided by the composition root so presentation consumers
 * receive ports rather than adapter handles.
 */
export interface OperatorApplicationServices {
  readonly knownRepositories: KnownRepositoryService;
  readonly uiPreferences: UIPreferencesService;
  readonly operationalHistory: OperationalHistoryService;
}

export interface ProductionApplicationServiceOptions {
  readonly inheritWorkflowAuthorization?: boolean;
  readonly includeOperatorState?: boolean;
  /** Headless workflows retain execute and Mission ports without composing the board. */
  readonly includePresentationCapabilities?: boolean;
  /** Typed operator configuration resolved once at the composition root. */
  readonly configuration: ParallixConfiguration;
}

function performReviewPreparationWithMissionServices(mission: MissionApplicationServices, configuration: ParallixConfiguration) {
  return (slug: string, options: PerformReviewPreparationOptions) => performReviewPreparation(slug, {
    ...options, configuration,
    missionServicesFn: async () => mission,
  });
}

/**
 * Sole production construction point for the complete concrete graph.
 *
 * The one and only async boundary lives here: operator-local SQLite state is
 * opened, migrated, and materialized into a plain in-memory snapshot before the
 * synchronous consumer graph is built (per ADR 0044 / architecture migration). No hot-path
 * consumer (agent eligibility/selection) becomes async as a result. If SQLite
 * is unavailable — the CJS rollback shim, a Node build without the built-in
 * SQLite module, or any open/migration error — the snapshot is `null` and
 * consumers fall back to the untouched file-based readers.
 */
function bindOperatorServices(repositories: OperatorStateRepositories | null) {
  if (!repositories) { return null; }
  return {
    knownRepositories: new KnownRepositoryService(repositories.knownRepositories),
    uiPreferences: new UIPreferencesService(repositories.uiPreferences),
    operationalHistory: new OperationalHistoryService(repositories.operationalHistory),
  };
}

function createMissionTestsActionPolicy(configuration: ParallixConfiguration,
  mission: MissionApplicationServices | null,
  operatorState: OperatorStateServices): VerificationActionPolicyFactory | undefined {
  if (!mission || !operatorState.db || !operatorState.repositories) { return undefined; }
  return createTestsActionPolicyFactory(configuration, {
    db: operatorState.db,
    store: mission.store,
    history: mission.operationalHistory,
    lifecycle: operatorState.repositories.boardLaneEvents,
    repositoryId: mission.repositoryId,
  });
}

async function bindPresentationCapabilities(
  rootDir: string, options: ProductionApplicationServiceOptions, operatorState: OperatorStateServices,
  mission: MissionApplicationServices | null, sessionMarkers: SessionMarkerRepository | null,
  executePorts: ExecuteMissionPorts, currentWork: ExecutionActivityPort, activeProgress: ProgressPort | undefined,
) {
  return operatorState.repositories && options.includePresentationCapabilities !== false
    ? (await import('./production-capabilities.js')).composeProductionCapabilities(
      rootDir,
      mission?.repositoryId ?? resolveCanonicalRepositoryId(rootDir),
      { ...operatorState.repositories, sessionMarkers },
      executePorts,
      mission?.store ?? null,
      currentWork,
      activeProgress,
      operatorState.db,
      { configuration: options.configuration },
      mission ? createBoardIntegrateService(mission, currentWork, options.configuration, rootDir,
        undefined, createMissionTestsActionPolicy(options.configuration, mission, operatorState)) : undefined,
    )
    : null;
}

export async function createProductionApplicationServices(
  rootDir: string,
  activeProgress: ProgressPort | undefined,
  options: ProductionApplicationServiceOptions,
): Promise<ProductionApplicationServices> {
  const operatorState = options.includeOperatorState === false
    ? { db: null, migrations: null, blocklist: null, repositories: null, close: async () => {} }
    : await materializeOperatorState(options.configuration);

  const operatorServices = bindOperatorServices(operatorState.repositories);
  const missionRepository = options.includeOperatorState === false ? undefined : resolveMissionRepository(rootDir);

  const mission = options.includeOperatorState === false
    ? null
    : await createMissionApplicationServices(rootDir, {
      configuration: options.configuration, inheritWorkflowAuthorization: options.inheritWorkflowAuthorization,
      repositoryId: missionRepository?.id,
    });
  // Build a SessionMarkerPort from the shared database connection so that
  // startAgent reuses the composition root's SQLite handle instead of opening
  // a second independent connection (avoids "database is locked" contention
  // between DatabaseSync handles on the same file).
  const { sessionMarkerPort, sessionMarkers } = bindSessionMarkers(operatorState, rootDir, mission?.repositoryId);

  bindInheritedWorkflowAuthorization(options.configuration, options.inheritWorkflowAuthorization, mission, operatorState.db);
  // Shared Mission-authority injection used by both the review preparation and the review
  const defaultExecuteRuntime = createDefaultExecuteMissionRuntime(options.configuration);
  const reviewPreparationWithMissionServices = mission && performReviewPreparationWithMissionServices(mission, options.configuration);
  const executeRuntime = mission ? {
    ...defaultExecuteRuntime,
    performReviewPreparation: (slug: string, reviewPreparationOptions: PerformReviewPreparationOptions) =>
      reviewPreparationWithMissionServices!(slug, reviewPreparationOptions),
    validateCheckpointsBeforeReviewPreparation: (slug: string, worktree: string, runtimeOptions: Record<string, unknown> = {}) =>
      defaultExecuteRuntime.validateCheckpointsBeforeReviewPreparation!(slug, worktree, {
        ...runtimeOptions,
        loadRecordedCheckpointsFn: async (checkpointSlug: string) => {
          const loaded = await mission.store.load(missionId(checkpointSlug));
          if (loaded.kind !== 'found' || !loaded.mission.brief) { return null; }
          const { checkpoints, declaredGates, successCriteria } = loaded.mission;
          const planned = checkpoints.filter(cp => !cp.repair?.testsAction);
          const missing = new Set(missingCheckpointEvidence(checkpoints, declaredGates, successCriteria));
          return {
            humanOnlyContractBlocker: checkpoints.find(cp => cp.repair?.blocker)?.repair?.blocker,
            planned: planned.map(({ name }) => name),
            recorded: planned.filter(cp => !missing.has(cp)).map(({ name }) => name),
          };
        },
      }),
    reviewLoopMechanisms: (reviewSlug: string, target: ReviewLoopTarget, bindings: ReviewLoopBindings = {}) => createPersistentReviewLoopPorts(reviewSlug, target, {
      ...bindings,
      configuration: options.configuration,
      classification: createReviewClassification(reviewSlug, target.executionContext.missionWorktree, options.configuration.decision, options.configuration),
      performReviewPreparationFn: reviewPreparationWithMissionServices!,
    }, { mission, operatorState, sessionMarker: sessionMarkerPort }),
  } : defaultExecuteRuntime;
  const mechanisms = createExecuteMissionPorts(rootDir, {
    configuration: options.configuration,
    missionTransitionStore: mission?.store ?? unavailableMissionTransitionStore(),
    operatorBlocklist: operatorState.blocklist,
    sessionMarkerPort,
  }, executeRuntime);
  const executePorts: ExecuteMissionPorts = mechanisms;
  // One publisher per process. The recorder appends to the same operational
  // history the board reads, so there is no second execution activity projection.
  const currentWork = bindCurrentWork(operatorState, rootDir, options.configuration, mission?.repositoryId);
  // Bind the one production filesystem for the recovery store. The application
  // layer cannot import `node:fs`, so composition binds the `filesystem`
  // adapter here for every process (TASK-2642 boundary decision).
  bindRecoveryPorts(operatorState.repositories, mission, rootDir);
  const presentationCapabilities = await bindPresentationCapabilities(rootDir, options, operatorState, mission, sessionMarkers, executePorts, currentWork, activeProgress);
  return {
    missionRepository,
    currentWork,
    executeMission: new ExecuteMissionService(executePorts, activeProgress, currentWork),
    executePorts,
    presentationCapabilities,
    statsBackfill: new StatsBackfillService(new StatsRecoveryAdapter(rootDir, { configuration: options.configuration }, mission?.store ?? null,
      operatorState.repositories ? createWorkflowReturnReader(operatorState.repositories.boardLaneEvents, operatorState.repositories.operationalHistory) : undefined,
      operatorState.repositories ? { laneMoves: operatorState.repositories.boardLaneEvents,
        operationalHistory: operatorState.repositories.operationalHistory,
        runs: lazyMissionTerminalHistory(rootDir, options.configuration),
        provider: repository => collectForgejoStatsRecovery(repository,
          readToken(resolveForgejoUser(undefined, options.configuration), rootDir, options.configuration) ?? undefined,
          { rootDir, configuration: options.configuration }) } : {})),
    // A nested review command can finish while integration still uses another
    // service graph backed by the same process-lifetime handle. Drain this
    // scope's accepted operations without invoking the process shutdown closer;
    // registerOperatorStateShutdown owns closing the shared connection.
    operatorState: {
      ...operatorState,
      close: async () => {
        await mission?.store.drain?.();
      },
    },
    mission,
    operatorServices,
  };
}

/**
 * Build the Mission use cases over the single selected SQLite authority.
 *
 * Opens the operator-local database, applies pending migrations, and constructs
 * the checked use cases. SQLite is the sole authority per ADR 0053.
 *
 * Callers that need only the Mission boundary (the review preparation command, a future
 * board host) use this instead of materializing operator-local SQLite state.
 *
 * Fail-closed: if the database cannot be opened or migrations fail, the
 * returned store will fail on operations rather than falling back to files.
 */
export { createMissionApplicationServices, checkpointEvidenceReferences, type MissionApplicationServiceOverrides } from './mission-services.js';

async function materializeOperatorState(configuration: ParallixConfiguration): Promise<OperatorStateServices> {
  try {
    // Dynamic imports keep the built-in SQLite module out of the statically
    // loaded runtime graph so the CJS rollback bundle (which lacks these
    // modules) degrades gracefully through the catch below rather than failing
    // to load. The adapter layer is the only place that binds the SQLite driver.
    const { initOperatorState, clearOperatorStateCache, clearOperatorStateCacheSync } = await import('../adapters/sqlite/adapter-factory.js');
    const { registerOperatorStateShutdown } = await import('./operator-state-lifecycle.js');
    const { SqliteBlocklistRepository } = await import('../adapters/sqlite/blocklist-repository.js');
    const { SqliteKnownRepositoriesRepository } = await import('../adapters/sqlite/repository-repository.js');
    const { SqliteUIPreferencesRepository } = await import('../adapters/sqlite/ui-preferences-repository.js');
    const { SqliteOperationalHistoryRepository } = await import('../adapters/sqlite/operational-history-repository.js');
    const { SqliteBoardLaneEventRepository } = await import('../adapters/sqlite/board-lane-event-repository.js');
    const { SqliteUsageRepository } = await import('../adapters/sqlite/usage-repository.js');
    const { materializeBlocklistSnapshot } = await import('../adapters/sqlite/blocklist-snapshot.js');

    // Use the shared singleton connection from initOperatorState so that the
    // composition root, session markers, and blocklist all converge on the
    // same DatabaseSync handle. This avoids "database is locked" contention
    // between independent connections on the same file.
    const { db, migrations } = await initOperatorState({ configuration });

    // Materialize the operator-local blocklist ONCE (single async read).
    const entries = await new SqliteBlocklistRepository(db).findAll();

    // Create all operator-state repositories from the shared database connection.
    const repositories = {
      agentBlocklist: new SqliteBlocklistRepository(db),
      knownRepositories: new SqliteKnownRepositoriesRepository(db),
      uiPreferences: new SqliteUIPreferencesRepository(db),
      operationalHistory: new SqliteOperationalHistoryRepository(db),
      boardLaneEvents: new SqliteBoardLaneEventRepository(db),
      usage: new SqliteUsageRepository(db),
    };

    return {
      db,
      migrations,
      blocklist: materializeBlocklistSnapshot(entries),
      repositories,
      close: registerOperatorStateShutdown(clearOperatorStateCache, clearOperatorStateCacheSync),
    };
  } catch {
    return { db: null, migrations: null, blocklist: null, repositories: null, close: async () => {} };
  }
}

/**
 * Process-wide recovery ports: the evidence filesystem, and one durable sink
 * for every rebound consumer so each completed repair attempt lands in the
 * operational history the board already reads (TASK-2653).
 */
function bindSessionMarkers(operatorState: OperatorStateServices, rootDir: string, repository?: RepositoryId) {
  let sessionMarkerPort: import('../application/domain-ports.js').SessionMarkerPort | null = null;
  // The board reads the same markers to attribute a running mission to the
  // family that launched it.
  let sessionMarkers: SessionMarkerRepository | null = null;
  if (operatorState.repositories) {
    const repoId = repository ?? resolveCanonicalRepositoryId(rootDir);
    sessionMarkerPort = new SqliteSessionMarkerAdapter(
      operatorState.db,
      repoId,
    );
    sessionMarkers = new SqliteSessionMarkerRepository(
      operatorState.db,
      repoId,
    );
  }

  return { sessionMarkerPort, sessionMarkers };
}

function bindCurrentWork(operatorState: OperatorStateServices, rootDir: string, configuration: ParallixConfiguration,
  repository?: RepositoryId): ExecutionActivityPort {
  const currentWork: ExecutionActivityPort = operatorState.repositories
    ? new ExecutionActivityRecorder(new SqliteExecutionActivityStore(operatorState.db, repository ?? resolveCanonicalRepositoryId(rootDir)), {
      processId: process.pid,
      revision: git(['-C', rootDir, 'rev-parse', 'HEAD']).stdout.trim() || null,
      onPublication: work => correlateMissionCapture(rootDir, configuration, work),
      // Pid plus start identity: a recycled pid must not keep a dead run's
      // work displayed as live (TASK-2373 SC13).
      processIdentity: processStartIdentity(process.pid),
    })
    : NO_EXECUTION_ACTIVITY;
  return currentWork;
}
