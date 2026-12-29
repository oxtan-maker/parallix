import { findLatestBackup, writeBackup } from './database-backups.js';
export { MAX_RETAINED_BACKUPS } from './database-backups.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import { createHash } from 'node:crypto';
import { writerQueueKey } from './database-path-resolver.js';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/** Configuration for a SQLite database connection. */
export interface DatabaseConfig {
  /** Absolute path to the SQLite database file. */
  readonly path: string;
  /** Maximum busy timeout in milliseconds (default 5000). */
  readonly busyTimeoutMs?: number;
  /** Enable WAL mode when supported (default true). */
  readonly enableWal?: boolean;
  /** Open an existing database without directory setup, migrations or journal changes. */
  readonly readOnly?: boolean;
}

/**
 * A record of an applied migration in the ledger.
 */
export interface MigrationLedgerEntry {
  readonly id: string;
  readonly checksum: string;
  readonly appliedAt: string;
}

/**
 * A single migration definition.
 */
export interface Migration {
  /** Ordered, immutable identifier (e.g. "0001-initial-schema"). */
  readonly id: string;
  /** SHA-256 checksum of the migration SQL content. */
  readonly checksum: string;
  /** Forward SQL statements to apply. */
  readonly up: string;
  /** Optional backward SQL for reversible migrations. */
  readonly down?: string;
}

/**
 * Row type for query results.
 */
export type QueryRow = object;
export type SqlParameter = SQLInputValue;

/**
 * SQLite database adapter using `node:sqlite` (DatabaseSync).
 *
 * All application-facing methods return `Promise` values so the adapter
 * layer can route database work to a worker thread without changing callers.
 *
 * Every connection enables:
 * - Foreign keys (`PRAGMA foreign_keys = ON`)
 * - Bounded busy timeout (default 5000ms)
 * - WAL mode when supported (with safe fallback)
 * - Parameterized SQL (no string interpolation)
 * - Explicit transactions for multi-statement writes
 */
export class SqliteDatabaseAdapter {
  constructor(private readonly _configuration: ParallixConfiguration = DEFAULT_CONFIGURATION) { }
  /** Serialize immediate writers from this Node process; SQLite handles other processes. */
  private static readonly immediateWriterTurns = new Map<string, Promise<void>>();
  private db: DatabaseSync | null = null;
  // A mission load repeats the same parameterized SELECTs. Reuse only
  // their compiled statements on this connection. Every read still runs.
  private readonly reads = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private config: DatabaseConfig | null = null;
  private inTransaction = false;
  private transactionDepth = 0;
  private releaseImmediateWriter: (() => void) | null = null;
  private busyTimeoutMs = 5000;

  private async acquireImmediateWriter(waitMs = this.busyTimeoutMs): Promise<() => void> {
    const key = writerQueueKey(this.config!.path);
    const predecessor = SqliteDatabaseAdapter.immediateWriterTurns.get(key) ?? Promise.resolve();
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    const queued = predecessor.then(() => turn);
    SqliteDatabaseAdapter.immediateWriterTurns.set(key, queued);
    const releaseTurn = () => {
      release();
      void queued.then(() => {
        // A successor may have joined the queue since this turn was released.
        if (SqliteDatabaseAdapter.immediateWriterTurns.get(key) === queued) {
          SqliteDatabaseAdapter.immediateWriterTurns.delete(key);
        }
      });
    };
    let timer: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        predecessor,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('SQLITE_BUSY: immediate writer queue timed out'), { errcode: 5 })), waitMs);
        }),
      ]);
    } catch (error) {
      releaseTurn();
      throw error;
    } finally {
      if (timer) { clearTimeout(timer); }
    }
    return releaseTurn;
  }

  /**
   * Open (or create) the database.
   */
  async open(config: DatabaseConfig): Promise<void> {
    this.openSync(config);
    if (this._configuration.storage.debugSql) {
      process.stderr.write(`[sql-open] ${config.path} (busyTimeout=${this.busyTimeoutMs}ms, wal=${config.enableWal !== false}, pid=${process.pid})\n`);
    }
  }

  /**
   * Open (or create) the database synchronously.
   *
   * `node:sqlite` is a synchronous driver; the `Promise` surface above exists
   * so adapter work can later move to a worker thread. Callers that must stay
   * synchronous — the measurement producers cut over by architecture migration run
   * inside synchronous command code — use this entry point instead of
   * importing `node:sqlite` themselves, keeping the driver import confined to
   * this module.
   */
  openSync(config: DatabaseConfig): void {
    this.config = config;
    // Clamp the timeout so local command failure remains bounded (ADR 0053).
    const rawTimeout = typeof config.busyTimeoutMs === 'number' ? config.busyTimeoutMs : 5000;
    const busyTimeout = Math.min(5000, Math.max(0, Math.floor(rawTimeout)));
    this.busyTimeoutMs = busyTimeout;
    const enableWal = config.enableWal !== false;

    const parentDir = path.dirname(config.path);
    if (!config.readOnly && !fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
    this.db = new DatabaseSync(config.path, { readOnly: config.readOnly });
    this.reads.clear();
    this.db.exec(`PRAGMA busy_timeout = ${busyTimeout};`);
    if (config.readOnly) { return; }
    // Let migrations replace persisted inputs with their digest in one transaction.
    this.db.function('sha256', { deterministic: true, directOnly: true },
      value => typeof value === 'string' ? createHash('sha256').update(value).digest('hex') : null);
    this.db.exec('PRAGMA foreign_keys = ON;');
    if (enableWal) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
      } catch {
        // WAL not supported on this filesystem; continue with default journal mode.
      }
    }

    this.inTransaction = false;
    this.transactionDepth = 0;
  }

  /** Synchronous counterpart of `execute`. */
  executeSync(sql: string, params?: readonly SQLInputValue[]): number {
    this.assertOpen();
    this.traceSql('exec', sql);
    try {
      if (params && params.length > 0) {
        const result = this.db!.prepare(sql).run(...params);
        return (result as { changes?: number }).changes ?? 0;
      }
      this.db!.exec(sql);
      return 0;
    } catch (error) {
      this.writeFailureDiagnostic(this._configuration.storage.debugSql);
      throw error;
    }
  }

  /** Synchronous counterpart of `query`. */
  querySync<T extends QueryRow>(sql: string, params?: readonly SQLInputValue[]): readonly T[] {
    this.assertOpen();
    this.traceSql('query', sql);
    const reusable = params?.length && /^\s*SELECT\b/i.test(sql);
    const cached = reusable ? this.reads.get(sql) : undefined;
    const stmt = cached ?? this.db!.prepare(sql);
    const rows = (params && params.length > 0
      ? stmt.all(...params) as T[]
      : stmt.all() as T[]);
    if (reusable && !cached) {
      // Bound dynamic query shapes in long-lived board processes.
      if (this.reads.size >= 64) { this.reads.delete(this.reads.keys().next().value!); }
      this.reads.set(sql, stmt);
    }
    return Object.freeze(rows);
  }

  /** Synchronous counterpart of `close`. */
  closeSync(): void {
    this.reads.clear();
    this.releaseImmediateWriter?.();
    this.releaseImmediateWriter = null;
    if (this.db) {
      this.db.close();
      this.db = null;
    }
    this.config = null;
    this.inTransaction = false;
    this.transactionDepth = 0;
  }

  /**
   * Close the database connection.
   */
  async close(): Promise<void> {
    if (this.inTransaction) {
      try {
        await this.rollbackTransaction();
      } catch {
        // Transaction rollback on close is best-effort.
      }
    }
    // Release the writer turn even if rollback failed.
    this.closeSync();
  }

  /**
   * Check whether the database connection is open.
   */
  isOpen(): boolean {
    return this.db !== null;
  }

  /**
   * Return the path of the database file, or undefined if not open.
   */
  getPath(): string | undefined {
    return this.config?.path;
  }

  get transactionOpen(): boolean { return this.db?.isTransaction ?? this.inTransaction; }

  /**
   * Execute a parameterized SQL statement.
   * Returns the number of rows changed/affected by the statement.
   */
  async execute(sql: string, params?: readonly SQLInputValue[]): Promise<number> {
    return this.executeSync(sql, params);
  }

  /** Run an independent autocommit write after this process's immediate writers. */
  async executeWithWriterTurn(sql: string, params: readonly SQLInputValue[]): Promise<void> {
    this.assertOpen();
    const release = await this.acquireImmediateWriter();
    try { await this.execute(sql, params); }
    finally { release(); }
  }

  /** One debug line per statement under PARALLIX_DEBUG_SQL, so a run's statement counts are observable. */
  private traceSql(kind: 'exec' | 'query', sql: string): void {
    if (!this._configuration.storage.debugSql) { return; }
    process.stderr.write(`[sql-${kind}] ${this.config?.path ?? 'unknown'} | ${sql.trim().replace(/\s+/g, ' ').slice(0, 120)}\n`);
  }

  private writeFailureDiagnostic(debug: ParallixConfiguration['storage']['debugSql']): void {
    if (debug && this.db) {
      try {
        const bt = this.db.prepare('PRAGMA busy_timeout;').all();
        const jm = this.db.prepare('PRAGMA journal_mode;').all();
        const btVal = bt?.[0] ?? bt;
        const jmVal = jm?.[0] ?? jm;
        process.stderr.write(`[sql-diag] error on ${this.config?.path}: busy_timeout=${JSON.stringify(btVal)}, journal_mode=${JSON.stringify(jmVal)}, pid=${process.pid}\n`);
      } catch (_) { /* diag failed, ignore */ }
    }
  }

  /**
   * Query and return rows as plain objects.
   */
  async query<T extends QueryRow>(
    sql: string,
    params?: readonly SQLInputValue[],
  ): Promise<readonly T[]> {
    return this.querySync<T>(sql, params);
  }

  /**
   * Begin an explicit transaction.
   * Supports nested calls: only the outermost call executes BEGIN.
   * Inner callers (e.g. SqliteMissionStore.save()) participate in the
   * outer transaction without starting a new one.
   */
  async beginTransaction(): Promise<void> {
    this.assertOpen();
    if (this.inTransaction) {
      this.transactionDepth++;
      return;
    }
    this.db!.exec('BEGIN TRANSACTION;');
    this.inTransaction = true;
    this.transactionDepth = 1;
  }

  /** Join an existing write unit, otherwise reserve the writer before guard reads. */
  async beginWriteTransaction(): Promise<void> {
    if (this.inTransaction) { await this.beginTransaction(); }
    else { await this.beginImmediateTransaction(); }
  }

  /** Acquire SQLite's writer lock before a read/count/write admission decision. */
  async beginImmediateTransaction({ independent = false } = {}): Promise<void> {
    this.assertOpen();
    if (!independent && this.inTransaction) { throw new Error('BEGIN IMMEDIATE cannot nest'); }
    const release = await this.acquireImmediateWriter();
    try {
      if (this.inTransaction) { throw new Error('BEGIN IMMEDIATE cannot nest'); }
      this.db!.exec('BEGIN IMMEDIATE;');
      this.inTransaction = true;
      this.transactionDepth = 1;
      this.releaseImmediateWriter = release;
    } catch (error) {
      release();
      throw error;
    }
  }

  /**
   * Run synchronous `work` in its own immediate transaction. On contention, roll
   * back, yield so a holder on this thread can finish, and retry.
   */
  async writeWithoutBlocking<T>(work: () => T): Promise<T> {
    this.assertOpen();
    const deadline = Date.now() + 5000;
    for (;;) {
      // Waiting for a turn would deadlock on a transaction the caller owns.
      if (this.transactionOpen) { throw new Error('This write needs its own transaction; finish the open one first'); }
      try {
        const release = await this.acquireImmediateWriter(Math.max(0, deadline - Date.now()));
        try { return this.attemptWrite(work); } finally { release(); }
      } catch (error) {
        if ((Number((error as { errcode?: number }).errcode) & 0xff) !== 5 || Date.now() >= deadline) { throw error; }
        await new Promise((resolve) => { setTimeout(resolve, 25); });
      }
    }
  }

  private attemptWrite<T>(work: () => T): T {
    if (!this.db || this.transactionOpen) { throw new Error('The connection closed or began a transaction while this write waited'); }
    this.db!.exec('PRAGMA busy_timeout = 0;');
    try {
      this.db!.exec('BEGIN IMMEDIATE;');
      const result = work();
      this.db!.exec('COMMIT;');
      return result;
    } catch (error) {
      if (this.transactionOpen) { this.db!.exec('ROLLBACK;'); }
      throw error;
    } finally { this.db!.exec(`PRAGMA busy_timeout = ${this.busyTimeoutMs};`); }
  }

  /**
   * Commit the current transaction.
   * Only the outermost call executes COMMIT; inner callers are no-ops.
   */
  async commitTransaction(): Promise<void> {
    this.assertOpen();
    if (!this.inTransaction) {
      throw new Error('Cannot commit: no active transaction');
    }
    if (this.transactionDepth > 1) {
      this.transactionDepth--;
      return;
    }
    let committed = false;
    try {
      this.db!.exec('COMMIT;');
      committed = true;
    } finally {
      // On a failed COMMIT SQLite leaves the transaction open for rollback.
      if (committed) {
        this.inTransaction = false;
        this.transactionDepth = 0;
        this.releaseImmediateWriter?.();
        this.releaseImmediateWriter = null;
      }
    }
  }

  /**
   * Roll back the current transaction.
   * Only the outermost call executes ROLLBACK; inner callers are no-ops.
   */
  async rollbackTransaction(): Promise<void> {
    this.assertOpen();
    if (!this.inTransaction) {
      throw new Error('Cannot rollback: no active transaction');
    }
    if (this.transactionDepth > 1) {
      this.transactionDepth--;
      return;
    }
    try {
      this.db!.exec('ROLLBACK;');
    } finally {
      this.inTransaction = false;
      this.transactionDepth = 0;
      this.releaseImmediateWriter?.();
      this.releaseImmediateWriter = null;
    }
  }

  /**
   * Run `PRAGMA integrity_check` and report whether the database is healthy.
   *
   * A malformed image causes the check to throw (`SQLITE_CORRUPT`); that is
   * treated as an integrity failure rather than propagated, so callers can
   * branch into recovery without a try/catch of their own.
   */
  async checkIntegrity(): Promise<boolean> {
    this.assertOpen();
    try {
      const rows = this.db!.prepare('PRAGMA integrity_check;').all() as Array<{
        integrity_check?: unknown;
      }>;
      return rows.length === 1 && String(rows[0]?.integrity_check) === 'ok';
    } catch {
      // A corrupted database image throws here; report it as unhealthy.
      return false;
    }
  }

  /**
   * Checkpoint WAL and copy the database file to `<path>.bak.<timestamp>`,
   * producing a self-contained snapshot of the current committed state.
   * Returns the backup file path.
   */
  async backup(): Promise<string> {
    return this.backupSync();
  }

  /** Synchronous counterpart of `backup`. */
  backupSync(): string {
    const dbPath = this.getPath();
    if (!dbPath) {
      throw new Error('Cannot back up: database is not open.');
    }
    // Flush any WAL pages into the main file so the copy is self-contained.
    try {
      this.db?.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Not in WAL mode or checkpoint unsupported; the plain copy still works.
    }
    return writeBackup(dbPath);
  }

  /**
   * Recover a corrupted database by restoring the most recent
   * `<path>.bak.*` backup. Closes the (possibly corrupt) connection, removes
   * stale WAL/SHM sidecars, replaces the main file with the backup, reopens,
   * and re-runs the integrity check.
   *
   * Returns `true` when a backup was found and the restored database passes
   * the integrity check; `false` when no backup is available to restore.
   */
  async recoverFromBackup(): Promise<boolean> {
    const config = this.config;
    if (!config) {
      throw new Error('Cannot recover: database path is unknown (never opened).');
    }
    const dbPath = config.path;
    const latest = findLatestBackup(dbPath);
    if (!latest) { return false; }

    // Drop the corrupt connection before touching files on disk.
    this.reads.clear();
    try {
      this.db?.close();
    } catch {
      // Closing a connection over a malformed image is best-effort.
    }
    this.db = null;
    this.inTransaction = false;
    for (const sidecar of ['-wal', '-shm']) {
      const sidecarPath = `${dbPath}${sidecar}`;
      if (fs.existsSync(sidecarPath)) {
        fs.rmSync(sidecarPath);
      }
    }
    fs.copyFileSync(latest, dbPath);
    await this.open(config);
    return this.checkIntegrity();
  }

  private assertOpen(): void {
    if (!this.db) {
      throw new Error('Database is not open. Call open() before using the adapter.');
    }
  }
}
