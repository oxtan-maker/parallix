import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDatabasePath } from './database-path-resolver.js';
import { SqliteDatabaseAdapter } from './database-adapter.js';

/**
 * Shared, database-owned identity for free-text adhoc intakes (task-2468,
 * px-0117).
 *
 * Backlog-backed missions keep their identity in a Backlog task file. An adhoc
 * mission has no such file in an adhoc-only repository, so its identity is
 * minted here: a monotonic number allocated atomically, producing `px-<NNNN>`.
 * No content hash: slug, mission id, branch, and worktree suffix all derive
 * from this number, exactly like the original pre-Parallix derivation rule for
 * Backlog missions.
 *
 * The counter row is sparse on purpose — only repository identity and the last
 * number that repository reserved — because the identity is fully derivable
 * from it. Repository identity records who owns a reservation (including one
 * still awaiting intake), but the numbering itself is shared across every
 * repository in the database: `missions.id` is one global primary key, so two
 * repositories must never mint the same number.
 *
 * The synchronous SQLite handle is opened through `SqliteDatabaseAdapter` so
 * the `node:sqlite` driver import stays confined to that one module (SC2).
 */

const ADHOC_PREFIX = 'px-';

export interface AdhocIdentity {
  readonly slug: string;
  readonly missionId: string;
  /** Derivable task identity: slug upper-cased, no content hash. */
  readonly taskId: string;
}

function adhocIdentity(reserved: number): AdhocIdentity {
  const slug = `${ADHOC_PREFIX}${String(reserved).padStart(4, '0')}`;
  return { slug, missionId: slug, taskId: slug.toUpperCase() };
}

/** Ensure the counter table exists before the `0018` migration has applied. */
function ensureAdhocCounterTable(db: SqliteDatabaseAdapter): void {
  db.executeSync(
    'CREATE TABLE IF NOT EXISTS adhoc_mission_counters (' +
      'repository_id TEXT PRIMARY KEY, counter INTEGER NOT NULL DEFAULT 0 CHECK (counter >= 0));',
  );
}

/**
 * The highest number the allocator mints. Past it, `+1` no longer produces a
 * distinct representable number, so exhaustion rejects instead of looping.
 */
const MAX_RESERVED_NUMBER = BigInt(Number.MAX_SAFE_INTEGER);

/** Numbers named by numeric `px-<NNNN>` ids; other ids, including wave children, own none. */
function pxNumbers(ids: Iterable<string>): Set<bigint> {
  const numbers = new Set<bigint>();
  for (const id of ids) {
    const match = /^px-(\d+)$/i.exec(id.trim());
    if (match) { numbers.add(BigInt(match[1])); }
  }
  return numbers;
}

/** Every `px-` id a live mission owns, in any repository. */
function livePxIds(db: SqliteDatabaseAdapter): string[] {
  const missionsTable = db.querySync("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'missions'");
  if (missionsTable.length === 0) { return []; }
  return db.querySync<{ id: string }>("SELECT id FROM missions WHERE id LIKE 'px-%'").map(({ id }) => id);
}

/**
 * Reserve the next number for `repositoryId`.
 *
 * The number is above every durable reservation in any repository (including
 * reservations still awaiting intake) and skips every number a live mission
 * already uses. The reservation is written on the owning repository's own row,
 * keeping ownership while sharing the sequence.
 *
 * The caller must hold SQLite's writer lock (`BEGIN IMMEDIATE`): reading the
 * highest reservation and writing the next one must be serialized against
 * every other connection.
 */
function reserveAdhocNumber(db: SqliteDatabaseAdapter, repositoryId: string): number {
  // Bootstrap the table under the writer lock for pre-0018 databases.
  ensureAdhocCounterTable(db);
  const used = pxNumbers(livePxIds(db));
  const [{ highest }] = db.querySync<{ highest: number }>(
    'SELECT COALESCE(MAX(counter), 0) AS highest FROM adhoc_mission_counters',
  );
  let candidate = BigInt(highest);
  do { candidate += 1n; } while (used.has(candidate));
  if (candidate > MAX_RESERVED_NUMBER) {
    throw new Error('adhoc mission counter exhausted: the next number exceeds the safely representable integer range');
  }
  const reserved = Number(candidate);
  db.executeSync(
    'INSERT INTO adhoc_mission_counters (repository_id, counter) VALUES (?, ?) ' +
      'ON CONFLICT(repository_id) DO UPDATE SET counter = excluded.counter',
    [repositoryId, reserved],
  );
  return reserved;
}

/**
 * Atomically allocate the next adhoc identity for the repository at `rootDir`.
 *
 * Opens a short-lived synchronous SQLite handle via `SqliteDatabaseAdapter`,
 * reserves the next number under an immediate write transaction, and closes
 * the handle. Idempotent table creation lets this run before or after the
 * `0018` migration has applied; the migration remains the source of truth for
 * the schema.
 *
 * Prefer {@link reserveAdhocIdentity} wherever the caller runs on an event
 * loop that may itself hold the database writer lock: a synchronous
 * `BEGIN IMMEDIATE` busy-waits the whole thread instead of yielding to it.
 *
 * @param {string} repositoryId repository-scoped identity key
 * @param {{ dbPath?: string }} [opts]
 */
export function allocateAdhocIdentity(
  repositoryId: string,
  opts: { configuration?: ParallixConfiguration; dbPath?: string } = {},
): AdhocIdentity {
  const dbPath = opts.dbPath ?? resolveDatabasePath({ configuration: opts.configuration });

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteDatabaseAdapter();
  try {
    db.openSync({ path: dbPath });
    // BEGIN IMMEDIATE claims SQLite's writer lock before the read, so an
    // independent connection cannot reserve or persist the same number
    // between the highest-reservation read and its write.
    db.executeSync('BEGIN IMMEDIATE');
    try {
      const reserved = reserveAdhocNumber(db, repositoryId);
      db.executeSync('COMMIT');
      return adhocIdentity(reserved);
    } catch (error) {
      if (db.transactionOpen) { db.executeSync('ROLLBACK'); }
      throw error;
    }
  } finally {
    // Close on success as well: a long-lived host (the web board) allocates
    // repeatedly and must not accumulate open handles.
    db.closeSync();
  }
}

/**
 * Allocate the next adhoc identity without blocking the event loop.
 *
 * This is the web-host allocation path. A synchronous `BEGIN IMMEDIATE`
 * busy-waits the whole thread, so a lock holder on the same event loop could
 * never resume to commit. The reservation rules are those of
 * {@link allocateAdhocIdentity}.
 *
 * @param {string} repositoryId repository-scoped identity key
 * @param {{ configuration?: ParallixConfiguration; dbPath?: string }} [opts]
 */
export async function reserveAdhocIdentity(
  repositoryId: string,
  opts: { configuration?: ParallixConfiguration; dbPath?: string } = {},
): Promise<AdhocIdentity> {
  const dbPath = opts.dbPath ?? resolveDatabasePath({ configuration: opts.configuration });

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new SqliteDatabaseAdapter();
  try {
    // Opening must not busy-wait the thread either.
    await db.open({ path: dbPath, busyTimeoutMs: 0 });
    const reserved = await db.writeWithoutBlocking(() => reserveAdhocNumber(db, repositoryId));
    return adhocIdentity(reserved);
  } finally {
    await db.close();
  }
}
