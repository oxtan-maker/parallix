export type MachineWrittenPathClass =
  | 'durable-state'
  | 'user-authored-content'
  | 'generated-output'
  | 'cache-scratch-data'
  | 'secrets-configuration';

/** ADR 0053 classification for a durable-state boundary. */
export type ADR0053Classification =
  | 'database-owned-domain-state'
  | 'explicit-one-way-legacy-input'
  | 'external-fact-or-intake'
  | 'configuration-or-secret'
  | 'generated-artifact'
  | 'forbidden-persistence';

export interface MachineWrittenPathInventoryEntry {
  id: string;
  pathPattern: string;
  writer: string;
  classification: MachineWrittenPathClass;
  persistencePolicy: string;
}

/**
 * One production reader or writer entry for an ADR 0053 durable-state concept.
 *
 * Every entry names:
 * - the ADR 0053 concept it belongs to
 * - whether it is the default or compatibility (legacy) path
 * - the file location of the reader or writer
 * - the operation it performs
 * - its ADR 0053 classification
 * - the later cutover task for temporary exceptions
 */
export interface ADR0053BoundaryEntry {
  /** Stable identifier for this boundary. */
  readonly id: string;
  /** ADR 0053 concept this boundary belongs to. */
  readonly concept: ADR0053ConceptName;
  /** Default path or compatibility (legacy) path. */
  readonly pathType: 'default' | 'compatibility';
  /** File location of the reader or writer (relative to repo root). */
  readonly fileLocation: string;
  /** 'read' or 'write'. */
  readonly operation: 'read' | 'write';
  /** ADR 0053 classification. */
  readonly classification: ADR0053Classification;
  /** Later cutover task that removes this temporary exception, or null if permanent. */
  readonly cutoverTask: string | null;
}

/** The 15 ADR 0053 durable-state concepts listed in the persistence ADR. */
export type ADR0053ConceptName =
  | 'WorkflowOperation'
  | 'Mission'
  | 'CheckpointData'
  | 'Review'
  | 'MissionOutcome'
  | 'AgentRunMeasurement'
  | 'KnownRepository'
  | 'SessionMarker'
  | 'LaneTransitionEvent'
  | 'AgentBlock'
  | 'UIPreferences'
  | 'TaskIntake'
  | 'GitObservations'
  | 'Configuration'
  | 'Secrets'
  | 'LargeArtifacts';

/**
 * Exhaustive executable inventory of production readers and writers for all
 * 15 ADR 0053 durable-state concepts.
 *
 * Every current default and compatibility reader/writer is listed. Each
 * boundary is classified as exactly one of the ADR 0053 categories. Temporary
 * exceptions (compatibility paths that will be removed by a later cutover)
 * name the specific task that owns their removal.
 *
 * This inventory is the contract that the architecture test in CP 3 enforces:
 * any new durable file read or write must be registered here or the build fails.
 */
export const ADR0053_PERSISTENCE_INVENTORY: readonly ADR0053BoundaryEntry[] = [
  // Disposable immutable Git patch proofs; Review remains statistics authority.
  {
    id: 'review-patch-proof-cache-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/review/review-statistics-evidence.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'review-patch-proof-cache-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/review/review-statistics-evidence.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  // The typed write port exposes generated metadata snapshots, never Mission
  // authority. The concrete snapshot writers retain their own entries below.
  {
    id: 'repository-metadata-write-port',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/application/ports/repository-metadata.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  // Evidence resolution observes files in the Mission checkout; it does not
  // persist checkpoints outside the authoritative SQLite store.
  {
    id: 'checkpoint-checkout-evidence-read',
    concept: 'GitObservations',
    pathType: 'default',
    fileLocation: 'src/composition/mission-services.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'prompt-artifacts-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/prompt-artifacts.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'prompt-artifacts-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/prompt-artifacts.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  { id: 'git-interruption-scratch-write', concept: 'LargeArtifacts', pathType: 'default', fileLocation: 'src/adapters/git/git-interruption.ts', operation: 'write', classification: 'generated-artifact', cutoverTask: null },
  { id: 'git-admission-scratch-write', concept: 'LargeArtifacts', pathType: 'default', fileLocation: 'src/adapters/git/git-mutation-admission.ts', operation: 'write', classification: 'generated-artifact', cutoverTask: null },
  { id: 'workflow-owner-os-read', concept: 'GitObservations', pathType: 'default', fileLocation: 'src/adapters/process/workflow-process.ts', operation: 'read', classification: 'external-fact-or-intake', cutoverTask: null },
  { id: 'execution-activity-read', concept: 'WorkflowOperation', pathType: 'default', fileLocation: 'src/adapters/sqlite/execution-activity-store.ts', operation: 'read', classification: 'database-owned-domain-state', cutoverTask: null },
  { id: 'execution-activity-write', concept: 'WorkflowOperation', pathType: 'default', fileLocation: 'src/adapters/sqlite/execution-activity-store.ts', operation: 'write', classification: 'database-owned-domain-state', cutoverTask: null },
  { id: 'workflow-operation-read', concept: 'WorkflowOperation', pathType: 'default', fileLocation: 'src/adapters/sqlite/workflow-operation-store.ts', operation: 'read', classification: 'database-owned-domain-state', cutoverTask: null },
  { id: 'workflow-operation-write', concept: 'WorkflowOperation', pathType: 'default', fileLocation: 'src/adapters/sqlite/workflow-operation-store.ts', operation: 'write', classification: 'database-owned-domain-state', cutoverTask: null },
  // Release-normalized manifest snapshots are generated comparison inputs in
  // an isolated temporary directory, removed in finally; never review authority.
  {
    id: 'mission-patch-comparison-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/review/mission-patch-comparison.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  // Integration gate evidence is a disposable verification observation, never
  // Mission, approval, or publication authority (TASK-2740).
  {
    id: 'integration-verification-proof-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/verification/integration-verification-proof.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'integration-verification-proof-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/verification/integration-verification-proof.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'active-verification-proof-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/verification/active-verification-proof.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'active-verification-proof-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/verification/active-verification-proof.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'rebase-completion-recorder-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/git/rebase-completion-recorder.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'rebase-completion-recorder-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/git/rebase-completion-recorder.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // Mission — authoritative domain state, plus explicit legacy readers
  // -----------------------------------------------------------------------
  {
    id: 'mission-read-backlog',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/composition/board-projection.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: "mission-write-review preparation",
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/review-preparation.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'mission-write-draft',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/draft-setup.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'mission-read-draft-stats',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/draft-stats.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'mission-read-integrate',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/integrate.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    // TASK-2369.06: extracted from integrate.ts — persistLandedIntegrationOrAbort
    // reads Mission via store.load and writes via decideIntegration/close
    id: 'mission-read-integrate-post',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/integrate-post.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'mission-write-integrate-post',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/integrate-post.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    // TASK-2369.06: extracted from integrate.ts — reads mission task files
    // (rewriteWorktreePaths) and noise patches (prepareNoisePatchForSquash)
    id: 'mission-read-integrate-conflict',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/integrate-conflict.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    // TASK-2369.06: extracted from integrate.ts — writes mission task files
    // (rewriteWorktreePaths, line 191) and noise patches (prepareNoisePatchForSquash,
    // line 44) and removes temp patch dir (fs.rmSync, line 43)
    id: 'mission-write-integrate-conflict',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/integrate-conflict.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    // TASK-2322.07 cutover complete: SqliteMissionStore is the sole production
    // authority. Reads the checked Mission aggregate (including CheckpointData,
    // Review, NEL, external task ref) from normalized relational rows.
    id: 'mission-read-sqlite-store',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/mission-store.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'mission-write-sqlite-store',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/mission-store.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'mission-state-map-read',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/config/state-map.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // persistent-data-migration: still used for data migration (not subsumed by SQLite).
  {
    id: 'mission-migration-read',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/storage/persistent-data-migration.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'mission-migration-write',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/storage/persistent-data-migration.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // CheckpointData — nested Mission data (SQLite after TASK-2322.07 cutover)
  // -----------------------------------------------------------------------
  {
    id: 'checkpoint-read-sqlite-store',
    concept: 'CheckpointData',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/mission-store.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'checkpoint-write-sqlite-store',
    concept: 'CheckpointData',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/mission-store.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'checkpoint-write-gate-result',
    concept: 'CheckpointData',
    pathType: 'default',
    fileLocation: 'src/adapters/verification/gate-result-record.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'checkpoint-read-gate-result-prompt',
    concept: 'CheckpointData',
    pathType: 'default',
    fileLocation: 'src/adapters/review/review-prompts.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // Review — nested Mission data (SQLite after TASK-2322.07 cutover)
  // -----------------------------------------------------------------------
  {
    id: 'review-read-sqlite-store',
    concept: 'Review',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/mission-store.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'review-write-sqlite-store',
    concept: 'Review',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/mission-store.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // MissionOutcome — derived from Mission + AgentRunMeasurement
  // -----------------------------------------------------------------------
  {
    id: 'outcome-derive-completed',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/domain/usage.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: 'TASK-2322.03',
  },
  {
    // TASK-2322.08: the completed-mission row is written to the measurement
    // database through `MeasurementStorePort`. The former `stats.csv` writer
    // is deleted.
    id: 'outcome-measurement-store-write',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/measurement-store.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // AgentRunMeasurement — operator-local measurement data
  // -----------------------------------------------------------------------
  {
    // TASK-2322.08: `px stats` and every stage recorder read the measurement
    // database. No default path resolves or reads `stats.csv`.
    id: 'measurement-store-read',
    concept: 'AgentRunMeasurement',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/measurement-store.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'measurement-store-write',
    concept: 'AgentRunMeasurement',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/measurement-store.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'measurement-sqlite-usage-repo',
    concept: 'AgentRunMeasurement',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/sqlite/usage-repository.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'measurement-sqlite-usage-write',
    concept: 'AgentRunMeasurement',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/sqlite/usage-repository.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'measurement-stats-backfill-read',
    concept: 'AgentRunMeasurement',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/stats-backfill.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'measurement-codex-telemetry-read',
    concept: 'AgentRunMeasurement',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/codex-telemetry.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: 'TASK-2322.03',
  },
  {
    id: 'measurement-vibe-telemetry-read',
    concept: 'AgentRunMeasurement',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/vibe-telemetry.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: 'TASK-2322.03',
  },
  // -----------------------------------------------------------------------
  // KnownRepository — operator-local cache
  // -----------------------------------------------------------------------
  {
    id: 'known-repo-sqlite-read',
    concept: 'KnownRepository',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/repository-repository.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'known-repo-sqlite-write',
    concept: 'KnownRepository',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/repository-repository.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // SessionMarker — SQLite-backed resume marker (TASK-2322.09 cutover complete)
  // -----------------------------------------------------------------------
  {
    id: 'session-read-sessions',
    concept: 'SessionMarker',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/session-marker-repository.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'session-write-sessions',
    concept: 'SessionMarker',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/session-marker-repository.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'session-import-legacy-files',
    concept: 'SessionMarker',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/sqlite/session-marker-import.ts',
    operation: 'read',
    classification: 'explicit-one-way-legacy-input',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // LaneTransitionEvent — operator-local telemetry
  // -----------------------------------------------------------------------
  {
    id: 'lane-event-sqlite-write',
    concept: 'LaneTransitionEvent',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/board-lane-event-repository.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'lane-event-sqlite-read',
    concept: 'LaneTransitionEvent',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/board-lane-event-repository.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'lane-event-recorder',
    concept: 'LaneTransitionEvent',
    pathType: 'default',
    fileLocation: 'src/application/recording/board-event-recorder.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // AgentBlock — operator-local durable choice
  // -----------------------------------------------------------------------
  {
    id: 'agent-block-file-read',
    concept: 'AgentBlock',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/agent-config.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: 'TASK-2322.03',
  },
  {
    id: 'agent-block-file-write',
    concept: 'AgentBlock',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/agent-config.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: 'TASK-2322.03',
  },
  {
    id: 'agent-block-sqlite-read',
    concept: 'AgentBlock',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/sqlite/blocklist-repository.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'agent-block-sqlite-write',
    concept: 'AgentBlock',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/sqlite/blocklist-repository.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // UI Preferences — operator-local settings
  // -----------------------------------------------------------------------
  {
    id: 'ui-prefs-sqlite-read',
    concept: 'UIPreferences',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/ui-preferences-repository.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'ui-prefs-sqlite-write',
    concept: 'UIPreferences',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/ui-preferences-repository.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // Task Intake — external fact / one-way legacy input
  // -----------------------------------------------------------------------
  {
    // TASK-2521.04: the explicit one-way legacy Backlog importer. It reads the
    // configured backlog/tasks, backlog/completed, and backlog/archive
    // locations (and reports backlog.md) once, on operator request
    // (`px import-legacy`), and writes only Mission aggregates through the
    // existing MissionIntakeService and MissionLifecycleService. Nothing in the
    // normal task, board, or lifecycle path calls it, and it never writes back
    // to the legacy files.
    id: 'task-intake-import-legacy-missions',
    concept: 'TaskIntake',
    // `default`, not `compatibility`: ADR 0053 keeps operator-invoked,
    // read-only legacy import as a standing capability, so this boundary has
    // no cutover task to name.
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-mission-import.ts',
    operation: 'read',
    // The Backlog Markdown catalog is another system's material and this
    // importer only reads it. What it writes is the existing Mission
    // aggregate through the Mission store port, never a repository file and
    // never a second task catalog.
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-import-legacy-record',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-import-record.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    // Responsibility module of the same explicit, read-only legacy import
    // (task-intake-import-legacy-missions); it reads legacy material and
    // writes only through the Mission store port.
    id: 'task-intake-import-legacy-record-source',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-record-source.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    // Responsibility module of the same explicit, read-only legacy import
    // (task-intake-import-legacy-missions); it reads legacy material and
    // writes only through the Mission store port.
    id: 'task-intake-import-legacy-companions',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-import-companions.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    // Responsibility module of the same explicit, read-only legacy import
    // (task-intake-import-legacy-missions); it reads legacy material and
    // writes only through the Mission store port.
    id: 'task-intake-import-legacy-checkpoints',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-import-checkpoints.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-audit-legacy-missions',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-mission-audit.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-read-retained-body',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-task-content.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'mission-read-retained-history',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/legacy-mission-content.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'task-intake-read-file-io',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/task-file-io.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-write-file-io',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/task-file-io.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-read-metadata',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/task-metadata.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-write-metadata',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/task-metadata.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-read-uningested-inputs',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/backlog-input-reader.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-read-transitions',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/task-transitions.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-write-transitions',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/backlog/task-transitions.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'task-intake-write-draft',
    concept: 'TaskIntake',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/cli/commands/draft-setup.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: 'TASK-2322.02',
  },
  {
    id: 'task-intake-read-draft-prompts',
    concept: 'TaskIntake',
    pathType: 'default',
    fileLocation: 'src/adapters/cli/commands/draft-prompts.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: "task-intake-write-review preparation",
    concept: 'TaskIntake',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/cli/commands/review-preparation.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: 'TASK-2322.02',
  },
  // -----------------------------------------------------------------------
  // Git Observations — external fact (Git/OS authority)
  // -----------------------------------------------------------------------
  {
    id: 'git-obs-read-git-core',
    concept: 'GitObservations',
    pathType: 'default',
    fileLocation: 'src/adapters/git/git.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  {
    id: 'git-obs-read-git-adapter',
    concept: 'GitObservations',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/backlog/concrete-git-read-adapter.ts',
    operation: 'read',
    classification: 'external-fact-or-intake',
    cutoverTask: 'TASK-2322.02',
  },
  {
    id: "git-obs-write-review preparation",
    concept: 'GitObservations',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/cli/commands/review-preparation.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: 'TASK-2322.02',
  },
  // PX-0122: the integration preflight region probe writes the three-way
  // `git merge-file` inputs (working-tree copy, base blob, payload blob) into
  // a private temporary directory and removes it in a finally block. The
  // probe never reads or writes the operator's checkout; the scratch is a
  // disposable observation of Git state, not a durable concept.
  {
    id: 'integrate-region-probe-scratch-write',
    concept: 'GitObservations',
    pathType: 'default',
    fileLocation: 'src/adapters/git/region-merge-probe.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  // PX-0122: the post-failure stash restore writes the stash's index patch
  // (`^1..^2`) into a private temporary directory, applies it to the landing
  // checkout with `git apply --cached --3way`, and removes the scratch in a
  // finally block. The scratch is a disposable carrier for a Git patch, not a
  // durable concept.
  {
    id: 'integrate-stash-restore-scratch-write',
    concept: 'GitObservations',
    pathType: 'default',
    fileLocation: 'src/adapters/git/stash-restore.ts',
    operation: 'write',
    classification: 'external-fact-or-intake',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // Configuration — operator-authored policy
  // -----------------------------------------------------------------------
  {
    id: 'config-read-product-config',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/config/product-config.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-read-verification-policy-artifact',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/config/verification-policy.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-read-agents-json',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/agent-config.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-read-first-run-bundled',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/first-run-config.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-write-first-run',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/first-run-config.ts',
    operation: 'write',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-write-setup-review',
    concept: 'Configuration',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/review/setup-review.ts',
    operation: 'write',
    classification: 'configuration-or-secret',
    cutoverTask: 'TASK-2322.02',
  },
  {
    id: 'config-write-setup-review-config',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/review/setup-review-config.ts',
    operation: 'write',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-read-setup-review-config',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/review/setup-review-config.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-read-ui-command',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/interfaces/tui/ui-command.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-read-agent-config-resolver',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/known-agent-families.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-gitignore-read',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/filesystem/gitignore.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'config-gitignore-write',
    concept: 'Configuration',
    pathType: 'default',
    fileLocation: 'src/adapters/filesystem/gitignore.ts',
    operation: 'write',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // Secrets — credentials / tokens
  // -----------------------------------------------------------------------
  {
    id: 'secrets-forgejo-token',
    concept: 'Secrets',
    pathType: 'default',
    fileLocation: 'src/adapters/review/setup-review.ts',
    operation: 'write',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'secrets-write-setup-review-auth',
    concept: 'Secrets',
    pathType: 'default',
    fileLocation: 'src/adapters/review/setup-review-auth.ts',
    operation: 'write',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  {
    id: 'secrets-forgejo-home',
    concept: 'Secrets',
    pathType: 'default',
    fileLocation: 'src/adapters/forgejo/forgejo-auth.ts',
    operation: 'read',
    classification: 'configuration-or-secret',
    cutoverTask: null,
  },
  // -----------------------------------------------------------------------
  // Large Artifacts — reference-only in database
  // -----------------------------------------------------------------------
  {
    id: 'artifacts-review-verdicts',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/review/review-events.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'artifacts-review-reading',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/review/review-artifact-files.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'artifacts-review-response-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/review/review-artifact-files.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'artifacts-selected-review-response-inspect',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/review/selected-review-response.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // `px stats --output <file>` writes a rendered REPORT, not persistence.
    id: 'artifacts-stats-output',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/composition/stats.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // Historical recovery reads an operator-selected source snapshot and
    // retains a separate database copy as analysis output, never authority.
    id: 'artifacts-stats-recovery-copy-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/isolated-operator-copy.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'artifacts-stats-recovery-copy-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/isolated-operator-copy.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: "artifacts-review-preparation-nel",
    concept: 'LargeArtifacts',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/cli/commands/review-preparation.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: 'TASK-2322.02',
  },
  {
    id: 'artifacts-asset-store-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/assets/asset-store.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'artifacts-sqlite-migration-read',
    concept: 'LargeArtifacts',
    pathType: 'compatibility',
    fileLocation: 'src/adapters/sqlite/migration-runner.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: null,
  },
  {
    id: 'adhoc-counter-read',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/adhoc-counter.ts',
    operation: 'read',
    classification: 'database-owned-domain-state',
    cutoverTask: 'task-2468',
  },
  {
    id: 'adhoc-counter-write',
    concept: 'Mission',
    pathType: 'default',
    fileLocation: 'src/adapters/sqlite/adhoc-counter.ts',
    operation: 'write',
    classification: 'database-owned-domain-state',
    cutoverTask: 'task-2468',
  },
  // -----------------------------------------------------------------------
  // MissionOutcome — attributable, retrievable evidence of a failed command
  // -----------------------------------------------------------------------
  {
    // TASK-2642: recovery evidence is derived operational data, written to the
    // mission worktree under the gitignored .workflow/ tree so it survives a
    // process restart and is reachable by a fresh-context agent, never as
    // committed Mission persistence. It is operator-local observation of a
    // gate outcome, so an agent can read it back after a restart.
    id: 'mission-outcome-recovery-evidence-write',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/application/recovery-evidence.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'mission-outcome-retained-repair-read',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/review/retained-repair.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'mission-outcome-recovery-evidence-read',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/application/recovery-evidence.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // TASK-2642: the application layer cannot import `node:fs` (ADR 0051), so the
    // physical disk I/O for the recovery-store concept lives in one filesystem
    // adapter. This adapter writes and reads the same gitignored .workflow/
    // evidence files the application-layer free functions author; it owns no
    // Mission persistence, only operator-local gate-failure observation.
    id: 'mission-outcome-recovery-evidence-adapter-write',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/filesystem/recovery-evidence-fs.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'mission-outcome-recovery-evidence-adapter-read',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/filesystem/recovery-evidence-fs.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // TASK-2642: the application-layer port types name the node:fs methods the
    // recovery store reads and writes through, but this file performs no disk I/O
    // itself. It is the declared contract the filesystem adapter implements, so
    // SC7 (no unclassified durable file ops in src/application/) lists it here.
    id: 'mission-outcome-recovery-evidence-port-types-write',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/application/recovery-evidence-types.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'mission-outcome-recovery-evidence-port-types-read',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/application/recovery-evidence-types.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // TASK-2643: durable agent-run history. Reuses the TASK-2642 recovery store
    // contract (gitignored worktree .workflow/ tree, Mission directory naming,
    // byte cap, retention, redaction) for each run's output segments and record;
    // it owns no Mission persistence.
    id: 'mission-outcome-run-history-write',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/filesystem/run-history-store.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'mission-outcome-run-history-read',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/filesystem/run-history-store.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'mission-outcome-run-history-segments-write',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/filesystem/run-history-stream.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'mission-outcome-unstarted-run-capture-cleanup',
    concept: 'MissionOutcome',
    pathType: 'default',
    fileLocation: 'src/adapters/agents/run-session.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // TASK-2643: owner-only tmux terminal state (per-Mission sockets, per-run
    // host/pane scripts and the pane's one-shot launch environment). Scratch
    // removed when the run ends; never Mission persistence.
    id: 'large-artifacts-tmux-terminal-state-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/process/tmux-host.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'large-artifacts-tmux-launch-scripts-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/process/tmux-launch-scripts.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // TASK-2816: bounded private terminal transcript segments on disk-backed
    // storage, their retention and reclamation of earlier releases' socket
    // logs. They only feed the console's display of a finished command.
    id: 'large-artifacts-terminal-transcript-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/process/terminal-transcript.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    id: 'large-artifacts-tmux-terminal-state-root-write',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/process/terminal-state-root.ts',
    operation: 'write',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
  {
    // TASK-2764: immutable startup evidence in the host's temporary run directory;
    // read before transport cleanup, then recorded through the history port.
    id: 'large-artifacts-tmux-launch-execution-read',
    concept: 'LargeArtifacts',
    pathType: 'default',
    fileLocation: 'src/adapters/process/tmux-launch-execution.ts',
    operation: 'read',
    classification: 'generated-artifact',
    cutoverTask: null,
  },
] as const;

// ---------------------------------------------------------------------------
// ADR 0053 cutover guardrails (task-2521.01)
//
// Two allowlists back the executable anti-regression guards in
// test/unit/retired-workflow-path-write-guard.test.ts (guard 1) and
// test/unit/mission-persistence-authority-guard.test.ts (guard 2). Each entry names
// a call site that legitimately touches a retired workflow path so the guards
// consult this inventory instead of a hand-maintained pattern list. Any new
// normal-runtime write to a retired workflow path, or any new application/
// interface code that resolves or persists through missions/** or repo Backlog
// task files as Mission persistence, must be registered here or the guard fails.
// ---------------------------------------------------------------------------

/** Classification for a legitimate writer of a retired workflow path. */
export type RetiredWorkflowPathWriterClass =
  | 'external-task-provider'
  | 'mission-directory'
  | 'explicit-one-way-export'
  | 'product-configuration-file'
  | 'mission-document-evidence'
  | 'closeout-representation'
  | 'operator-local-observation';

/** One legitimate production writer of a retired workflow-metadata path. */
export interface RetiredWorkflowPathWriterEntry {
  /** Stable identifier for this writer. */
  readonly id: string;
  /** File location of the writer (relative to repo root). */
  readonly fileLocation: string;
  /** Retired workflow-path pattern(s) this writer targets. */
  readonly pathPatterns: readonly string[];
  /** Why this write is permitted under the landed ADRs. */
  readonly classification: RetiredWorkflowPathWriterClass;
  /** The ADR authority that permits this write. */
  readonly authority: string;
}

/**
 * Every production writer that still targets a retired workflow path after the
 * ADR 0053 cutover. ADR 0053 permits operator-invoked legacy input, one-way
 * generated exports, rebuildable projections, and mission-contract scaffolding;
 * it forbids a normal-runtime writer of Mission lifecycle state to any of these
 * paths. Each entry below is one of those permitted categories, so guard 1
 * (retired-workflow-path-write-guard) never false-positives on them.
 */
export const RETIRED_WORKFLOW_PATH_WRITERS: readonly RetiredWorkflowPathWriterEntry[] = [
  {
    id: 'legacy-import-task-body-preservation',
    fileLocation: 'src/adapters/backlog/legacy-mission-import.ts',
    pathPatterns: ['writeFileSync\\(archiveFile,'],
    classification: 'explicit-one-way-export',
    authority: 'ADR 0053 — explicit migration preserves commit-pinned legacy input outside retired workflow paths; no normal command invokes this writer.',
  },
  {
    id: 'retired-writer-backlog-transitions',
    fileLocation: 'src/adapters/backlog/task-transitions.ts',
    pathPatterns: ['taskFilePath'],
    classification: 'external-task-provider',
    authority: 'ADR 0037 — Backlog material is an external task source; task-file writes are catalog maintenance, not Mission persistence.',
  },
  {
    id: 'retired-writer-backlog-task-file-io',
    fileLocation: 'src/adapters/backlog/task-file-io.ts',
    pathPatterns: ['backlog/(?:tasks|completed|archive)/'],
    classification: 'external-task-provider',
    authority: 'ADR 0037 — removal of duplicate Backlog catalog entries maintains the external task source, not Mission persistence.',
  },
  {
    id: 'retired-writer-backlog-task-metadata',
    fileLocation: 'src/adapters/backlog/task-metadata.ts',
    pathPatterns: ['taskFilePath'],
    classification: 'external-task-provider',
    authority: 'ADR 0037 — task assignment and labels are Backlog catalog metadata, not Mission persistence.',
  },
  {
    id: 'retired-writer-integrate-conflict',
    fileLocation: 'src/adapters/cli/commands/integrate-conflict.ts',
    pathPatterns: ['taskFilePath'],
    classification: 'external-task-provider',
    authority: 'ADR 0037 — integrate rewrites the external Backlog catalog under backlog/{tasks,completed}; intake/closeout, not Mission state.',
  },
  {
    id: 'retired-writer-setup-review-config',
    fileLocation: 'src/adapters/review/setup-review-config.ts',
    pathPatterns: ['workflow.config.json'],
    classification: 'product-configuration-file',
    authority: 'ADR 0051/configuration — workflow.config.json is operator configuration; the backlog/ layout string is documentation, not persistence.',
  },
  {
    id: "retained-writer-review-preparation-backlog-summary",
    fileLocation: 'src/application/review-preparation-command-use-case.ts',
    pathPatterns: ['writeText\\(taskFile,'],
    classification: 'closeout-representation',
    authority: "ADR 0037 — fallback summaries update the retained external Backlog view; review preparation never generates checkpoint evidence.",
  },
  {
    id: "retired-writer-review-preparation-command-adapter",
    fileLocation: 'src/adapters/cli/commands/review-preparation.ts',
    pathPatterns: ['findMissionDir', 'writeText\\('],
    classification: 'closeout-representation',
    authority: "ADR 0053 transaction rule 4 — this adapter binds the review preparation closeout writer; it does not own Mission state.",
  },
  {
    id: 'retired-writer-verification-proof-observation',
    fileLocation: 'src/adapters/verification/verification.ts',
    // The entry keeps the file out of the file-scoped fallback; the file's
    // remaining retired-path references are its read-side missionDir parameter
    // declarations. The bare variable cannot exempt a guarded write line that
    // merely mentions it, and the operator-local proof writer stays outside this
    // retired-path exemption: it writes to the operator-local Parallix home.
    pathPatterns: ['missionDir: string \\| null'],
    classification: 'operator-local-observation',
    authority: 'ADR 0048 — verification.ts resolves the verification area from an optional missionDir parameter and writes reusable proofs to the operator-local Parallix home; no write targets a retired workflow path.',
  },
] as const;

/** Classification for a legitimate application/interface mission-document call site. */
export type MissionDocumentCallSiteClass =
  | 'port-declaration'
  | 'external-task-intake'
  | 'mission-document-evidence'
  | 'git-topology-observation';

/** One legitimate application/interface call site that resolves mission documents. */
export interface MissionDocumentCallSiteEntry {
  /** Stable identifier for this call site. */
  readonly id: string;
  /** File location of the call site (relative to repo root). */
  readonly fileLocation: string;
  /** What this call site does with the mission document / task file. */
  readonly purpose: string;
  /**
   * Mission-document / Backlog-task path patterns that legitimately appear in
   * this call site's own source. Guard 2 exempts a flagged line only when it
   * matches one of this entry's patterns, so a new reference outside them is a
   * regression. Enumerated from the call site's real lines; broad resolver
   * helpers (findMissionDir, missionDirForSlug, missionPathForSlug) are included
   * because they are used for legitimate reads here — a rogue write through one
   * of them is a guard-1 concern and is caught by guard 1's call-site patterns.
   */
  readonly pathPatterns: readonly string[];
  /** Why this reference is permitted and is not Mission persistence. */
  readonly classification: MissionDocumentCallSiteClass;
}

/**
 * Every application/interface call site that resolves or references missions/**,
 * MISSION.md, or repo Backlog task files in real (non-comment) code. Each is one
 * of: a port declaration, an external task intake, a mission-document evidence
 * read, or a Git-topology observation. None treats these files as Mission
 * persistence authority (that authority is the operator database, ADR 0053), so
 * guard 2 (mission-persistence-authority-guard) never false-positives on them.
 * A new application/interface file that resolves or persists through these paths
 * as Mission persistence must be registered here or guard 2 fails.
 */
export const MISSION_DOCUMENT_CALL_SITES: readonly MissionDocumentCallSiteEntry[] = [
  {
    id: "mission-doc-call-review preparation",
    fileLocation: 'src/application/review-preparation-executor.ts',
    purpose: "resolve the mission document path for review preparation orchestration; delegate contract and checkpoint validation to ReviewPreparationContractVerifier",
    pathPatterns: ['MISSION.md', 'findMissionDir', 'backlog/tasks'],
    classification: 'mission-document-evidence',
  },
  {
    id: "mission-doc-call-review-preparation-contract",
    fileLocation: 'src/application/review-preparation-contract.ts',
    purpose: "require MISSION.md for historical contracts, refuse uncommitted mission documents and verify legacy checkpoint evidence before review preparation",
    pathPatterns: ['MISSION.md'],
    classification: 'mission-document-evidence',
  },
  {
    id: "mission-doc-call-review-preparation-declared-gates",
    fileLocation: 'src/application/review-preparation-declared-gates.ts',
    purpose: 'read the MISSION.md `## Gates` section for a Mission with no recorded gates',
    pathPatterns: ['MISSION.md'],
    classification: 'mission-document-evidence',
  },
  {
    id: "mission-doc-call-review-preparation-gatekeeper",
    fileLocation: 'src/application/review-preparation-gatekeeper-remediation.ts',
    purpose: 'name the missing MISSION.md and backlog task artifacts in the gatekeeper relaunch prompt',
    pathPatterns: ['MISSION.md', 'backlog/tasks'],
    classification: 'mission-document-evidence',
  },
  {
    id: "mission-doc-call-review-preparation-nel",
    fileLocation: 'src/application/review-preparation-nel-capture.ts',
    purpose: 'read the predicted NEL bucket from a legacy MISSION.md',
    pathPatterns: ['MISSION.md'],
    classification: 'mission-document-evidence',
  },
  {
    id: 'mission-doc-call-integrate-preflight',
    fileLocation: 'src/application/integrate/preflight.ts',
    purpose: 'report the resolved mission document path during integrate preflight',
    pathPatterns: ['MISSION.md', 'missionDirForSlug'],
    classification: 'mission-document-evidence',
  },
  {
    id: 'mission-doc-call-integrate-preflight-checkout',
    fileLocation: 'src/application/integrate/preflight-checkout.ts',
    purpose: 'compute Git overlap paths (missions/<slug>, backlog/completed) for worktree checkout',
    pathPatterns: ['backlog/completed', 'missions/'],
    classification: 'git-topology-observation',
  },
  {
    id: 'mission-doc-call-integrate-context',
    fileLocation: 'src/application/integrate/context.ts',
    purpose: 'locate the mission document for area selection and read Backlog task metadata as external intake',
    pathPatterns: ['findMissionDir'],
    classification: 'external-task-intake',
  },
  {
    id: "mission-doc-call-review-preparation-port",
    fileLocation: 'src/application/ports/review-preparation-workflow.ts',
    purpose: 'declare the injected mission-directory resolver port',
    pathPatterns: ['findMissionDir'],
    classification: 'port-declaration',
  },
  {
    id: 'mission-doc-call-integrate-port',
    fileLocation: 'src/application/ports/integrate-workflow.ts',
    purpose: 'declare injected mission path resolver ports',
    pathPatterns: ['findMissionDir', 'missionDirForSlug'],
    classification: 'port-declaration',
  },
  {
    id: 'mission-doc-call-rebase-port',
    fileLocation: 'src/application/ports/rebase-workflow.ts',
    purpose: 'declare the injected mission-directory resolver port',
    pathPatterns: ['findMissionDir'],
    classification: 'port-declaration',
  },
  {
    id: 'mission-doc-call-rebase-workflow',
    fileLocation: 'src/application/rebase-workflow.ts',
    purpose: 'locate the mission directory to derive the verification area and Git conflict scope',
    pathPatterns: ['findMissionDir'],
    classification: 'git-topology-observation',
  },
  {
    id: 'mission-doc-call-recovery-contract',
    fileLocation: 'src/application/recovery-contract.ts',
    purpose: 'state the operator-constraint that the recovery agent may not change the scope of MISSION.md during autonomous repair',
    pathPatterns: ['MISSION.md'],
    classification: 'mission-document-evidence',
  },
  {
    id: 'mission-doc-call-velocity-svg-copy',
    fileLocation: 'src/application/docs/velocity.ts',
    purpose: 'render the completed-Mission rate unit in the generated velocity SVG without resolving or persisting a Mission document',
    pathPatterns: ['missions/week'],
    classification: 'mission-document-evidence',
  },
] as const;

/**
 * Bounded persistence inventory for TASK-2222; every row has exactly one class.
 *
 * This inventory uses a different taxonomy (MachineWrittenPathClass) than the
 * ADR 0053 inventory above. Both describe overlapping boundaries. The ADR 0053
 * inventory (ADR0053_PERSISTENCE_INVENTORY) is the authoritative source for the
 * six-class ADR 0053 classification; this MACHINE_WRITTEN_PATH_INVENTORY remains
 * the TASK-2222 migration plan. Cross-references for shared boundaries:
 * - `session-metadata` ↔ `session-read-sessions` / `session-write-sessions`
 * - `nel-record` ↔ `artifacts-handoff-nel`
 * - `review-state` ↔ retired by the TASK-2322.12 cutover (Review aggregate)
 * - `agent-blocklist` ↔ `agent-block-file-read` / `agent-block-file-write`
 * - `forgejo-token` ↔ `secrets-forgejo-token`
 * - `workflow-config` ↔ `config-write-setup-review`
 * - `backlog-task` ↔ `task-intake-read-backlog`
 */
export const MACHINE_WRITTEN_PATH_INVENTORY: readonly MachineWrittenPathInventoryEntry[] = [
  {
    id: 'review-patch-proof-cache',
    pathPattern: '.workflow/cache/review-patch-proofs-v1.json',
    writer: 'src/adapters/review/review-statistics-evidence.ts#PatchProofCache.flush',
    classification: 'cache-scratch-data',
    persistencePolicy: 'Disposable immutable Git patch proofs, never review counts; atomic temporary-file direct-write exception. Missing or corrupt cache is a miss.',
  },
  {
    id: 'session-metadata',
    pathPattern: '<PARALLIX_HOME>/parallix.db:session_markers',
    writer: 'src/adapters/sqlite/session-marker-repository.ts#save',
    classification: 'durable-state',
    persistencePolicy: 'SQLite-backed application port is authoritative; legacy worktree files are explicit one-way import input only.',
  },
  {
    id: 'nel-record',
    pathPattern: 'missions/<slug>/nel-record.json',
    writer: "lib/commands/review-preparation.ts#captureNelAtReviewPreparation",
    classification: 'durable-state',
    persistencePolicy: "Migrate to writeJson; review preparation must report persistence failure.",
  },
  {
    id: 'review-state',
    pathPattern: 'missions/<slug>/review-state.json',
    writer: 'lib/review/review-state.ts#ReviewState.save',
    classification: 'durable-state',
    persistencePolicy: 'TASK-2220 exception: writeFileAtomic plus Git checkpoint outcome; do not migrate here.',
  },
  {
    id: 'agent-blocklist',
    pathPattern: '<PARALLIX_HOME>/agents.local.json',
    writer: 'lib/agents/agent-config.ts#updateAgentBlock',
    classification: 'durable-state',
    persistencePolicy: 'Already uses writeJson; outside the bounded caller tranche.',
  },
  {
    id: 'backlog-task',
    pathPattern: 'backlog/tasks/<task>.md',
    writer: 'lib/tools/backlog.ts',
    classification: 'user-authored-content',
    persistencePolicy: 'Document workflow; direct text edits remain outside the JSON API.',
  },
  {
    id: 'rebase-hook-overlay',
    pathPattern: '<git-worktree-state>/hook-overlay.json',
    writer: 'src/adapters/git/rebase-completion-recorder.ts#ensureRebaseCompletionRecorder',
    classification: 'secrets-configuration',
    persistencePolicy: 'Worktree-local original Git hook path retained across recorder installation through the composed RepositoryMetadataWriter with mode 0o600.',
  },
  {
    id: 'rebase-completion-log',
    pathPattern: '<git-worktree-state>/parallix/rebase-completions.jsonl',
    writer: 'src/adapters/git/rebase-completion-recorder.ts#appendCompletion',
    classification: 'cache-scratch-data',
    persistencePolicy: 'Append-only direct-write exception for worktree-local Git observations shared with the post-rewrite hook. Missing or invalid lineage cannot carry verification evidence.',
  },
  {
    id: 'coverage-manifest',
    pathPattern: '<tmp>/parallix-temp-root-manifests/{<pid>.json,test-run-<pid>/{owner,runner,<worker-pid>}.json}',
    writer: 'src/adapters/verification/temp-root-registry.ts',
    classification: 'cache-scratch-data',
    persistencePolicy: 'PID-scoped scratch manifests, runner start identity and registered roots for SIGKILL orphan recovery; documented direct-write exception. These files grant conservative temporary-data cleanup authority, never durable workflow authority.',
  },
  {
    id: 'checkout-cache-owner',
    pathPattern: '<tmp>/px-tmp-<checkout-hash>/.parallix-checkout-cache.json',
    writer: 'src/adapters/verification/checkout-cache.ts#writeOwner',
    classification: 'cache-scratch-data',
    persistencePolicy: 'Atomic ownership metadata for fail-closed checkout-cache retirement and orphan recovery; documented direct-write exception. Missing or invalid identity preserves the cache for unresolved-root reporting.',
  },
  {
    id: 'forgejo-token',
    pathPattern: '<FORGEJO_HOME>/tokens/<user>',
    writer: 'lib/tools/setup-review.ts#writeToken',
    classification: 'secrets-configuration',
    persistencePolicy: 'Remain on the dedicated 0o600 writer; mode guarantees must not weaken.',
  },
  {
    id: 'workflow-config',
    pathPattern: 'workflow.config.json',
    writer: 'lib/tools/setup-review.ts#writeWorkflowConfig',
    classification: 'secrets-configuration',
    persistencePolicy: 'Operator-local configuration; documented direct-write exception outside this tranche.',
  },
  {
    id: 'qwen-settings',
    pathPattern: '<QWEN_HOME>/settings.json',
    writer: 'src/adapters/agents/qwen.ts#qwenSettingsPath',
    classification: 'cache-scratch-data',
    persistencePolicy: 'Agent-local settings file; documented direct-write exception.',
  },
  {
    id: 'legacy-task-body-archive',
    pathPattern: 'missions/task-2521.06/artifacts/task-bodies.json',
    writer: 'src/adapters/backlog/legacy-mission-import.ts#importLegacyMissions',
    classification: 'durable-state',
    persistencePolicy: 'Commit-pinned legacy task-body archive; documented direct-write exception.',
  },
] as const;
