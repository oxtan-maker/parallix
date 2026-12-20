import type { AgentFamily } from '../domain/agents.js';
import type { AgentSelectionSnapshot } from '../domain/agents.js';
import type { LaneTransitionEvent } from '../domain/board-event.js';
import type { Mission, MissionId } from '../domain/mission.js';
import type { RepositoryId } from '../domain/repository.js';
import type { SessionMarker, SessionRole, SessionRouteKey } from '../domain/session.js';

export type MissionVersion = number & { readonly __brand: 'MissionVersion' };

export function missionVersion(value: number): MissionVersion {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`Invalid Mission version: ${value}`);
  }
  return value as MissionVersion;
}

export type MissionLoadResult =
  | { readonly kind: 'found'; readonly mission: Mission; readonly version: MissionVersion }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable'; readonly reason: string };

export interface MissionTransitionHistoryEntry {
  readonly trigger: string;
  /** Recorded lifecycle time, available from durable lane events. */
  readonly occurredAt?: string;
  /**
   * The identity of the recorded transition, when the store keeps it. Only the
   * lane the mission left, the lane it entered, and the key the writer supplied
   * are needed to tell a replayed transition from a genuine collision under the
   * same idempotency key; a store that records no history omits them.
   */
  readonly fromStatus?: string | null;
  readonly toStatus?: string;
  readonly idempotencyKey?: string;
}

/** Persistence ports belong to the application layer; the domain stays store-agnostic. */
export interface MissionStore {
  load(_id: MissionId): Promise<MissionLoadResult>;
  /** Append-only checkpoint evidence, in recording order. */
  checkpointHistory?(_id: MissionId): Promise<readonly import('../domain/checkpoint.js').CheckpointVersion[]>;
  /** Null is a known legacy round whose start state was never captured; undefined is no such round. */
  reviewCheckpointState?(_id: MissionId, _round: number): Promise<import('../domain/checkpoint.js').ReviewCheckpointState | null | undefined>;
  /** Read the mission aggregates owned by one repository. */
  loadByRepository?(_repositoryId: import('../domain/repository.js').RepositoryId): Promise<readonly Mission[]>;
  /** Version of the exact aggregate returned by a store read. */
  versionOf?(_mission: Mission): MissionVersion | undefined;
  /**
   * Insert when expectedVersion is null, otherwise compare-and-swap the exact
   * aggregate revision returned by load().
   */
  save(_mission: Mission, _expectedVersion: MissionVersion | null): Promise<MissionVersion>;
  /**
   * Resolve once no store operation is in flight.
   *
   * Composition awaits this before closing the database so a write that a
   * command left running cannot fail against a closed handle. Stores that
   * cannot have work in flight may omit it.
   */
  drain?(): Promise<void>;
  /**
   * Retire one mission's lifecycle rows. Irreversible, scoped to the repository and id,
   * and never applied to recorded usage: a cancelled mission still cost what it
   * cost. Stores with no cancellation authority omit it.
   */
  cancel?(_id: MissionId, _repository: RepositoryId): Promise<void>;
  /**
   * Rewrite every legacy `parallix-adhoc-<…>` mission id to a unique,
   * repository-scoped `px-<NNNN>` id owned by the per-repository counter.
   *
   * Runs as a single atomic, collision-safe unit: each reassignment renames
   * the mission and reassigns every child reference together, so a failure
   * anywhere rolls back the whole run and leaves no orphan reference. A rerun
   * over an already-migrated store is a no-op. Stores that cannot perform this
   * rewrite omit it.
   */
  migrateLegacyAdhocIds?(): Promise<MigrateLegacyAdhocIdsResult>;
  /** Read-only deterministic planning for the newest completed bug cohort. */
  previewDefectProvenanceBackfill?(_request: import('./ports/defect-provenance-backfill.js').DefectProvenanceBackfillRequest): Promise<import('./ports/defect-provenance-backfill.js').DefectProvenanceBackfillReport>;
  /** Apply the planned cohort atomically; a validation failure writes nothing. */
  applyDefectProvenanceBackfill?(_request: import('./ports/defect-provenance-backfill.js').DefectProvenanceBackfillRequest): Promise<import('./ports/defect-provenance-backfill.js').DefectProvenanceBackfillReport>;
  /** Atomically replace one backlog parent and insert every deterministic wave child. */
  saveWave?(
    _parent: Mission,
    _expectedVersion: MissionVersion,
    _children: readonly Mission[],
  ): Promise<{ readonly parentVersion: MissionVersion; readonly childVersions: readonly MissionVersion[] }>;
}

/**
 * Outcome of a legacy adhoc id migration: which ids were rewritten, which
 * targets they took, and which were already on a `px-<NNNN>` id.
 */
export interface MigrateLegacyAdhocIdsResult {
  /** Each rewrite carries the repository that owns both ids. */
  readonly migrated: readonly { readonly from: string; readonly to: string; readonly repositoryId: string }[];
}

/**
 * A Mission store that can commit a lifecycle transition and the event that
 * describes it as one unit (ADR 0053 transaction rule 1).
 *
 * Both the SQLite adapter and the compatibility adapter satisfy this port; the
 * use cases never learn which one they hold.
 */
export interface MissionTransitionStore extends MissionStore {
  /**
   * `expectedVersion` follows the `save()` contract: `null` inserts, a value
   * compare-and-swaps. Mission intake is a lifecycle step like any other — the
   * insert and the lane event that records entry into `backlog` commit as one
   * unit rather than through a plain `save()` that leaves no history.
   */
  saveWithTransition(
    _mission: Mission,
    _expectedVersion: MissionVersion | null,
    _event: LaneTransitionEvent,
  ): Promise<MissionVersion>;
  /** Durable lane history, used only to refuse recovery after integration. */
  findTransitions?(_missionId: MissionId): Promise<readonly MissionTransitionHistoryEntry[]>;
  /** The mission of this repository whose recorded lane event carries the idempotency key, or null. */
  findMissionByIdempotencyKey?(_repositoryId: import('../domain/repository.js').RepositoryId, _key: string): Promise<MissionId | null>;
}

/** A write refused because the caller's expected revision is no longer current. */
export class MissionStaleVersion extends Error {
  readonly disposition = 'stale-write' as const;

  constructor(
    readonly missionId: MissionId,
    readonly expectedVersion: MissionVersion | null,
    readonly actualVersion: MissionVersion | null,
  ) {
    super(
      `Stale write: mission ${missionId} expected version ` +
      `${expectedVersion ?? 'missing'}, found ${actualVersion ?? 'missing'}`,
    );
    this.name = 'MissionStaleVersion';
  }
}

/** True for any adapter-reported stale-write refusal, whichever store raised it. */
export function isStaleWrite(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { disposition?: string }).disposition === 'stale-write';
}

export interface AgentSelectionSnapshotPort {
  load(): Promise<AgentSelectionSnapshot>;
}

// ---------------------------------------------------------------------------
// Session marker port
// ---------------------------------------------------------------------------

/**
 * Application port for session marker operations.
 *
 * Exposes checked session marker behavior to callers (agent launchers, commands)
 * without exposing the SQLite adapter or file-based sessions module directly.
 * Domain `SessionMarker` types flow through this port; the adapter layer handles
 * the storage conversion.
 */
export interface SessionMarkerPort {
  /**
   * Find the session marker for a (mission, role) pair.
   * Returns `null` when no marker exists.
   */
  find(_missionId: MissionId, _role: SessionRole): Promise<SessionMarker | null>;

  /**
   * Save (upsert) a session marker. Idempotent for the same (mission, role).
   */
  save(_marker: SessionMarker): Promise<void>;

  /**
   * Remove the session marker for a (mission, role) pair.
   */
  delete(_missionId: MissionId, _role: SessionRole): Promise<void>;

  /**
   * Return the marker that authorizes resume. Explicit routes require both matching
   * route identity and a session ID on that same marker.
   */
  findResumable(_missionId: MissionId, _role: SessionRole, _agent: AgentFamily, _routeKey?: SessionRouteKey): Promise<SessionMarker | null>;
}
