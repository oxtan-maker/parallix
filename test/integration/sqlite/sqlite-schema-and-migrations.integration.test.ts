import { SqliteExecutionActivityStore } from '../../../src/adapters/sqlite/execution-activity-store.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { missionId } from '../../../src/domain/mission.js';
import { projectExecutionActivity } from '../../../src/domain/execution-activity.js';
// Historical regression provenance: TASK-2521.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

import { SqliteDatabaseAdapter, type Migration } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMeasurementStore } from '../../../src/adapters/sqlite/measurement-store.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../../src/adapters/sqlite/migration-runner.js';
import { resolveDatabasePath, verifyDatabasePathIsolation } from '../../../src/adapters/sqlite/database-path-resolver.js';
import { initOperatorState, clearOperatorStateCache, clearOperatorStateCacheSync } from '../../../src/adapters/sqlite/adapter-factory.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTempDir(name: string): string {
  return registeredMkdtemp(`parallix-sqlite-test-${name}-`);
}

function cleanupTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort cleanup
  }
}

function createTempDb(): { db: SqliteDatabaseAdapter; dir: string; dbPath: string } {
  const dir = createTempDir('db');
  const dbPath = path.join(dir, 'test.db');
  const db = new SqliteDatabaseAdapter();
  db.openSync({ path: dbPath });
  return { db, dir, dbPath };
}

function openMemoryDb(): SqliteDatabaseAdapter {
  const db = new SqliteDatabaseAdapter();
  db.openSync({ path: ':memory:' });
  return db;
}

async function writeMigrationFixture(dbPath: string, migrations: readonly Migration[]): Promise<void> {
  // Build historical schema state in memory so only the upgrade under test incurs disk backups.
  const db = openMemoryDb();
  try {
    await new SqliteMigrationRunner(db).applyPending(migrations);
    await db.execute('VACUUM INTO ?;', [dbPath]);
  } finally {
    await db.close();
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SQLite schema and migration runner", () => {
  // --- Connection rules ---

  it('enables foreign keys on connection', async () => {
    const { db, dir } = createTempDb();
    try {
      const result = await db.query<Record<string, unknown>>('PRAGMA foreign_keys;');
      // foreign_keys pragma returns a single column with the key name
      const fkValue = result[0]?.foreign_keys ?? result[0]?.value;
      assert.equal(fkValue, 1, 'foreign_keys should be ON (1)');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('sets bounded busy timeout on connection', async () => {
    const { db, dir } = createTempDb();
    try {
      const result = await db.query<Record<string, unknown>>('PRAGMA busy_timeout;');
      const btValue = result[0]?.timeout ?? result[0]?.busy_timeout ?? result[0]?.value;
      assert.equal(btValue, 5000, 'busy_timeout should default to 5000');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('enables WAL mode on connection', async () => {
    const { db, dir } = createTempDb();
    try {
      const result = await db.query<{ journal_mode: string }>('PRAGMA journal_mode;');
      assert.equal(result[0].journal_mode, 'wal', 'journal_mode should be WAL');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('uses parameterized SQL for dynamic values', async () => {
    const { db, dir } = createTempDb();
    try {
      // Create a test table
      await db.execute('CREATE TABLE test_param (id TEXT PRIMARY KEY, name TEXT NOT NULL);');

      // Insert with parameterized values
      await db.execute('INSERT INTO test_param (id, name) VALUES (?, ?);', ['a', 'alpha']);
      await db.execute('INSERT INTO test_param (id, name) VALUES (?, ?);', ['b', 'beta']);

      // Query with parameterized filter
      const rows = await db.query<{ id: string; name: string }>(
        'SELECT id, name FROM test_param WHERE id = ?;',
        ['b'],
      );
      assert.equal(rows.length, 1);
      assert.equal(rows[0].name, 'beta');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('wraps multi-statement changes in explicit transactions', async () => {
    const { db, dir } = createTempDb();
    try {
      await db.execute('CREATE TABLE tx_test (id INTEGER PRIMARY KEY, val TEXT);');

      await db.beginTransaction();
      await db.execute('INSERT INTO tx_test (id, val) VALUES (?, ?);', [1, 'first']);
      await db.execute('INSERT INTO tx_test (id, val) VALUES (?, ?);', [2, 'second']);
      await db.commitTransaction();

      const rows = await db.query<{ id: number; val: string }>('SELECT id, val FROM tx_test ORDER BY id;');
      assert.equal(rows.length, 2);
      assert.equal(rows[0].val, 'first');
      assert.equal(rows[1].val, 'second');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('queues concurrent in-process immediate writers without blocking the owner', async () => {
    const dir = createTempDir('immediate-writers');
    const dbPath = path.join(dir, 'state.db');
    const first = new SqliteDatabaseAdapter();
    const second = new SqliteDatabaseAdapter();
    await first.open({ path: dbPath });
    await second.open({ path: dbPath });
    try {
      await first.beginImmediateTransaction();
      let secondEntered = false;
      const waiting = second.beginImmediateTransaction().then(() => { secondEntered = true; });
      await Promise.resolve();
      assert.equal(secondEntered, false);
      await first.commitTransaction();
      await waiting;
      assert.equal(secondEntered, true);
      await second.commitTransaction();
    } finally {
      await first.close();
      await second.close();
      cleanupTempDir(dir);
    }
  });

  it('times out queued immediate writers and releases turns when the owner closes', async () => {
    const dir = createTempDir('immediate-timeout');
    const dbPath = path.join(dir, 'state.db');
    const first = new SqliteDatabaseAdapter();
    const second = new SqliteDatabaseAdapter();
    const third = new SqliteDatabaseAdapter();
    await first.open({ path: dbPath });
    await second.open({ path: dbPath, busyTimeoutMs: 0 });
    await third.open({ path: dbPath });
    try {
      await first.beginImmediateTransaction();
      await assert.rejects(second.beginImmediateTransaction(), /SQLITE_BUSY/);
      await first.close();
      await third.beginImmediateTransaction();
      await third.commitTransaction();
    } finally {
      await first.close();
      await second.close();
      await third.close();
      cleanupTempDir(dir);
    }
  });

  it('rolls back transaction on failure', async () => {
    const { db, dir } = createTempDb();
    try {
      await db.execute('CREATE TABLE rollback_test (id INTEGER PRIMARY KEY, val TEXT NOT NULL);');
      await db.execute('INSERT INTO rollback_test (id, val) VALUES (?, ?);', [1, 'keep']);

      await db.beginTransaction();
      await db.execute('INSERT INTO rollback_test (id, val) VALUES (?, ?);', [2, 'will rollback']);

      // Trigger a constraint violation (val is NOT NULL, inserting NULL)
      try {
        await db.execute('INSERT INTO rollback_test (id, val) VALUES (3, null);');
      } catch {
        // Expected constraint violation
      }

      await db.rollbackTransaction();

      const rows = await db.query<{ id: number; val: string }>('SELECT id, val FROM rollback_test ORDER BY id;');
      assert.equal(rows.length, 1, 'Only the pre-transaction row should remain after rollback');
      assert.equal(rows[0].val, 'keep');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Migration runner ---

  it('rolls back failed irreversible migrations on the same connection (px-0088.02)', async () => {
    const dir = registeredMkdtemp('parallix-migration-rollback-');
    const db = new SqliteDatabaseAdapter();
    const runner = new SqliteMigrationRunner(db);
    const [initial] = loadDefaultMigrations();
    const migration = {
      id: 'test-rollback',
      checksum: 'rollback-probe',
      up: 'CREATE TABLE migration_probe (id INTEGER PRIMARY KEY ON CONFLICT ROLLBACK);',
    };
    try {
      await db.open({ path: path.join(dir, 'parallix.db') });
      await runner.applyPending([initial]);

      // The first failure leaves the transaction open. The second makes SQLite unwind it.
      for (const [sql, message] of [
        ['INSERT INTO absent_table VALUES (1);', /no such table: absent_table/],
        ['INSERT INTO migration_probe VALUES (1), (1);', /UNIQUE constraint failed/],
      ] as const) {
        await assert.rejects(runner.applyPending([{ ...migration, up: `${migration.up} ${sql}` }]), error => {
          assert.match(String(error), /failed and was rolled back/);
          assert.match(String(error), message);
          return true;
        });
        await assert.rejects(db.query('SELECT id FROM migration_probe;'), /no such table/);
        assert.deepEqual(await db.query('SELECT id FROM schema_migrations WHERE id = ?', [migration.id]), []);
      }

      await runner.applyPending([migration]);
      await db.execute('INSERT INTO migration_probe VALUES (1);');
      assert.equal((await db.query<{ id: number }>('SELECT id FROM migration_probe;'))[0]?.id, 1);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('applies clean-install migrations from scratch', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      const migrations = loadDefaultMigrations();
      const applied = await runner.applyPending(migrations);

      assert.ok(applied.length > 0, 'Should have applied migrations');
      assert.equal(applied[0].id, '0001-initial-schema', 'First migration should be 0001');
      assert.ok(applied[0].checksum, 'Migration should have a checksum');
      assert.ok(applied[0].appliedAt, 'Migration should have an appliedAt timestamp');

      // Verify all expected tables exist
      const tables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name;",
      );
      const tableNames = tables.map((t) => t.name);

      assert.ok(tableNames.includes('agent_blocklist'), 'agent_blocklist table should exist');
      assert.ok(tableNames.includes('usage_statistics'), 'usage_statistics table should exist');
      assert.ok(tableNames.includes('known_repositories'), 'known_repositories table should exist');
      assert.ok(tableNames.includes('ui_preferences'), 'ui_preferences table should exist');
      assert.ok(tableNames.includes('operational_history'), 'operational_history table should exist');
      assert.ok(tableNames.includes('schema_migrations'), 'schema_migrations table should exist');

      // Replica affinity uses the existing admission table and Pi transcript (px-0103.02).
      const columns = async (table: string) => (await db.query<{ name: string }>(`PRAGMA table_info(${table})`)).map(column => column.name);
      assert.deepEqual(await columns('usage_statistics'), [
        'id', 'date', 'repo', 'mission', 'classification', 'implementer', 'pr_fix_rounds', 'provider', 'model',
        'implementer_agent', 'reviewer_agent', 'stage', 'input_tokens', 'output_tokens', 'cached_tokens', 'context_tokens',
        'tool_calls', 'openai_usage_before', 'openai_usage_after', 'openai_usage_delta', 'duration_minutes', 'cost_usd',
        'actor_key', 'thoughts_tokens', 'run_id',
      ]);
      assert.deepEqual(await columns('session_markers'), [
        'repository_id', 'mission_id', 'role', 'agent', 'last_launched', 'session_id', 'updated_at', 'route_key',
      ]);
      assert.deepEqual(await columns('operational_history'), ['id', 'event_type', 'event_data', 'created_at']);
    } finally {
      await db.close();
    }
  });

  it('idempotent re-run of already-applied migrations', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      const migrations = loadDefaultMigrations();

      // First run
      const applied1 = await runner.applyPending(migrations);
      assert.ok(applied1.length > 0, 'First run should apply migrations');

      // Second run (idempotent — no new migrations)
      const applied2 = await runner.applyPending(migrations);
      assert.equal(applied2.length, applied1.length, 'Second run should apply no new migrations');
    } finally {
      await db.close();
    }
  });

  it('detects checksum mismatch for modified migration', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      const migrations = loadDefaultMigrations();

      // Apply migrations
      await runner.applyPending(migrations);

      // Re-run with a modified migration (different checksum)
      const modifiedMigrations = migrations.map((m) => {
        if (m.id === '0001-initial-schema') {
          return { ...m, checksum: 'modified-checksum-that-does-not-match' };
        }
        return m;
      });

      let errorThrown = false;
      try {
        await runner.applyPending(modifiedMigrations);
      } catch (err) {
        errorThrown = true;
        assert.ok(
          String(err).includes('Checksum mismatch'),
          'Error should mention checksum mismatch',
        );
      }
      assert.ok(errorThrown, 'Should throw on checksum mismatch');
    } finally {
      await db.close();
    }
  });

  for (const [label, id, legacyChecksum] of [
    ['the recorded pre-Sonar checksum for migration 0007', '0007-usage-statistics-identity', '0bba52d7101501a2a2bc95d20abed97f52bae10670bdf15e55c5d09c391315b3'],
    // TASK-2701: the 0018 comment renamed the adhoc identity prefix to `px-`.
    ['the pre-rename checksum for migration 0018', '0018-adhoc-mission-counter', '3560376d8e31e0b8fc527509211378a839ba24ef5e5e5fac9ee6dadc06c172c2'],
    // TASK-2742: selective backfill predicates preserve the original results.
    ['the pre-Sonar checksum for migration 0038 (TASK-2742)', '0038-success-criterion-identity', '674db493a344c3d3ffd5c0d9e4eca5f51672d442e9c591380a0ba0888ca9ed3c'],
  ] as const) {
    it(`accepts ${label} without rewriting it`, async () => {
      const db = openMemoryDb();
      try {
        const runner = new SqliteMigrationRunner(db);
        const migrations = loadDefaultMigrations();
        const migration = migrations.find((entry) => entry.id === id);
        assert.ok(migration, `${id} migration must be present`);
        await runner.applyPending(migrations);
        await db.execute('UPDATE schema_migrations SET checksum = ? WHERE id = ?', [legacyChecksum, migration.id]);

        await runner.applyPending(migrations);
        const [entry] = await db.query<{ checksum: string }>(
          'SELECT checksum FROM schema_migrations WHERE id = ?', [migration.id],
        );
        assert.equal(entry.checksum, legacyChecksum, 'the legacy ledger entry remains compatible with older px builds');
        if (id === '0038-success-criterion-identity') {
          await assert.rejects(runner.applyPending(migrations.map(item => item.id === id
            ? { ...item, checksum: 'unapproved-sql-drift' } : item)), /checksum mismatch/i);
        }
      } finally {
        await db.close();
      }
    });
  }

  it('previous-schema upgrade applies pending migrations only', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      const migrations = loadDefaultMigrations();

      // Apply only first migration
      const firstMigration = migrations[0];
      const applied1 = await runner.applyPending([firstMigration]);
      assert.equal(applied1.length, 1, 'First run should apply only one migration');
      assert.equal(applied1[0].id, '0001-initial-schema');

      // Apply all migrations (second should be pending)
      const applied2 = await runner.applyPending(migrations);
      assert.equal(applied2.length, migrations.length, 'Second run should apply remaining migrations');
      assert.equal(applied2[1].id, '0002-import-history');
    } finally {
      await db.close();
    }
  });

  it('pre-retirement operator database drops retired provenance and preserves historical import records', async () => {
    const dir = createTempDir('pre-retirement');
    const dbPath = path.join(dir, 'test.db');
    const fixture = openMemoryDb();
    const db = new SqliteDatabaseAdapter();
    try {
      const migrations = loadDefaultMigrations();
      const preRetirement = migrations.filter((migration) => migration.id !== '0017-retire-mission-import-provenance');
      assert.equal(preRetirement.length, migrations.length - 1, 'fixture withholds only the retirement migration');
      await new SqliteMigrationRunner(fixture).applyPending(preRetirement);
      const historicalRecord = {
        id: 1,
        source_path: path.join(dir, 'agents.local.json'),
        digest: 'a'.repeat(64),
        imported_count: 2,
        skipped_count: 1,
        imported_at: '2026-07-20T12:00:00Z',
        backup_path: path.join(dir, 'agents.local.json.bak'),
      };
      await fixture.execute(
        `INSERT INTO import_history (id, source_path, digest, imported_count, skipped_count, imported_at, backup_path)
         VALUES (?, ?, ?, ?, ?, ?, ?);`,
        Object.values(historicalRecord),
      );
      await fixture.execute(
        `CREATE TABLE import_mission_versions (
           import_id INTEGER NOT NULL REFERENCES import_history(id) ON DELETE CASCADE,
           mission_id TEXT NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
           version INTEGER NOT NULL CHECK (version >= 1),
           PRIMARY KEY (import_id, mission_id)
         );`,
      );
      await fixture.execute('VACUUM INTO ?;', [dbPath]);
      await db.open({ path: dbPath });
      assert.equal(
        (await db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='import_mission_versions';")).length,
        1,
        'fixture represents an existing database with retired provenance',
      );

      await new SqliteMigrationRunner(db).applyPending(migrations);
      assert.equal(
        (await db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='import_mission_versions';")).length,
        0,
        'retired provenance is removed on upgrade',
      );

      const history = await db.query('SELECT * FROM import_history;');
      assert.deepEqual(history.map(row => ({ ...row })), [historicalRecord]);
    } finally {
      await fixture.close();
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('migration ledger records version, checksum, and timestamp', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      const migrations = loadDefaultMigrations();
      await runner.applyPending(migrations);

      const ledger = await db.query<{ id: string; checksum: string; applied_at: string }>(
        'SELECT id, checksum, applied_at FROM schema_migrations ORDER BY id;',
      );
      assert.equal(ledger.length, migrations.length, 'Ledger should have entries for all migrations');

      for (const entry of ledger) {
        assert.ok(entry.id, 'Ledger entry should have id');
        assert.ok(entry.checksum, 'Ledger entry should have checksum');
        assert.ok(entry.applied_at, 'Ledger entry should have applied_at timestamp');
        // Verify checksum is SHA-256 hex (64 chars)
        assert.equal(entry.checksum.length, 64, 'Checksum should be SHA-256 hex');
      }
    } finally {
      await db.close();
    }
  });

  it('getCurrentVersion returns highest applied migration ID', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      const migrations = loadDefaultMigrations();

      // Before any migrations
      assert.equal(await runner.getCurrentVersion(), null, 'Version should be null before migrations');

      // After first migration
      await runner.applyPending([migrations[0]]);
      assert.equal(await runner.getCurrentVersion(), '0001-initial-schema');

      // After all migrations — the highest applied id, whichever migration is
      // currently last on disk.
      await runner.applyPending(migrations);
      // Highest id, not last-applied: loadDefaultMigrations may hoist a
      // migration out of lexical order to satisfy a prerequisite.
      const highestId = [...migrations].map((m) => m.id).sort().at(-1);
      assert.equal(await runner.getCurrentVersion(), highestId);
    } finally {
      await db.close();
    }
  });

  // --- Schema correctness ---

  it('schema maps all six operator-local domains', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      await runner.applyPending(loadDefaultMigrations());

      const tables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;",
      );
      const tableNames = tables.map((t) => t.name);

      // Operator-local domains + schema_migrations
      assert.ok(tableNames.includes('agent_blocklist'), 'Domain: agent_blocklist');
      assert.ok(tableNames.includes('usage_statistics'), 'Domain: usage_statistics');
      assert.ok(tableNames.includes('known_repositories'), 'Domain: known_repositories');
      assert.ok(tableNames.includes('ui_preferences'), 'Domain: ui_preferences');
      assert.ok(tableNames.includes('operational_history'), 'Domain: operational_history');
      assert.ok(tableNames.includes('schema_migrations'), 'Domain: migration metadata (ledger)');
      assert.ok(tableNames.includes('import_history'), 'Domain: import history (from migration 0002)');
      assert.ok(tableNames.includes('board_lane_events'), 'Domain: board lane events (from migration 0003)');
      assert.ok(tableNames.includes('missions'), 'Domain: Mission aggregate (from migration 0004)');
    } finally {
      await db.close();
    }
  });

  it('schema contains no secret/credential/password/token/api_key columns', async () => {
    const db = openMemoryDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      await runner.applyPending(loadDefaultMigrations());

      // Get all column info from all tables
      const tables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%';",
      );

      // Check for columns that would store secrets or raw agent credentials.
      // "token" in column names like input_tokens/output_tokens is about token counts,
      // not API credentials. We check for credential-specific column names.
      const forbiddenColumnNames = ['secret', 'credential', 'password', 'api_key'];
      for (const table of tables) {
        const columns = await db.query<{ name: string }>(
          `PRAGMA table_info(${table.name});`,
        );
        for (const col of columns) {
          const colName = String(col.name).toLowerCase();
          for (const forbidden of forbiddenColumnNames) {
            assert.ok(
              colName !== forbidden,
              `Column "${col.name}" in table "${table.name}" matches forbidden secret/credential name "${forbidden}"`,
            );
          }
        }
      }
    } finally {
      await db.close();
    }
  });

  // --- Database path resolution ---

  it('resolves database path under PARALLIX_HOME', () => {
    const home = createTempDir('home');
    try {
      const dbPath = resolveDatabasePath({ home });
      assert.equal(dbPath, path.join(home, 'parallix.db'));
    } finally {
      cleanupTempDir(home);
    }
  });

  it('database path is never under a target repository directory', () => {
    const home = createTempDir('home');
    const repo = createTempDir('repo');
    try {
      const dbPath = resolveDatabasePath({ home });
      const isolated = verifyDatabasePathIsolation(dbPath, [repo]);
      assert.equal(isolated, true, 'Database should be isolated from repository');
    } finally {
      cleanupTempDir(home);
      cleanupTempDir(repo);
    }
  });

  it('detects database path inside excluded directory', () => {
    const repo = createTempDir('repo');
    try {
      const dbPath = path.join(repo, 'parallix.db');
      const isolated = verifyDatabasePathIsolation(dbPath, [repo]);
      assert.equal(isolated, false, 'Database inside repo should not be isolated');
    } finally {
      cleanupTempDir(repo);
    }
  });

  // --- Checksum computation ---

  it('computeChecksum produces deterministic SHA-256 hex', () => {
    const sql = 'CREATE TABLE test (id INTEGER PRIMARY KEY);';
    const expected = crypto.createHash('sha256').update(sql).digest('hex');
    const actual = SqliteMigrationRunner.computeChecksum(sql);
    assert.equal(actual, expected);
    assert.equal(actual.length, 64, 'SHA-256 hex should be 64 characters');

    // Same input always produces same output
    assert.equal(SqliteMigrationRunner.computeChecksum(sql), actual);
  });

  it('computeChecksum differs for different SQL content', () => {
    const sql1 = 'CREATE TABLE a (id INTEGER);';
    const sql2 = 'CREATE TABLE b (id INTEGER);';
    const hash1 = SqliteMigrationRunner.computeChecksum(sql1);
    const hash2 = SqliteMigrationRunner.computeChecksum(sql2);
    assert.notEqual(hash1, hash2, 'Different SQL should produce different checksums');
  });

  // --- Adapter factory ---

  it('initOperatorState opens database and applies migrations', async () => {
    const home = createTempDir('home');
    const dbPath = resolveDatabasePath({ home });
    const migrations = loadDefaultMigrations();
    try {
      const pending = migrations.at(-1);
      assert.ok(pending);
      await writeMigrationFixture(dbPath, migrations.slice(0, -1));
      const { db, migrations: runner } = await initOperatorState({ homeDir: home });
      assert.ok(db.isOpen(), 'Database should be open');
      assert.equal(db.getPath(), dbPath);
      const applied = await runner.getAppliedMigrations();
      assert.equal(applied.length, migrations.length);
      assert.equal(applied.find(entry => entry.id === pending.id)?.checksum, pending.checksum);
      const tables = await db.query<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table';");
      assert.ok(tables.some(table => table.name === 'agent_blocklist'), 'Schema should be applied');
    } finally {
      await clearOperatorStateCache();
      cleanupTempDir(home);
    }
  });

  it('initOperatorState creates backup before irreversible migration', async () => {
    const home = createTempDir('home');
    const dbPath = resolveDatabasePath({ home });
    const migrations = loadDefaultMigrations().slice(0, 2);
    const backup = new SqliteDatabaseAdapter();
    try {
      await writeMigrationFixture(dbPath, migrations.slice(0, 1));
      const { migrations: runner } = await initOperatorState({ homeDir: home, migrations });
      assert.equal((await runner.getAppliedMigrations()).length, 2);
      const backups = fs.readdirSync(home).filter(file => file.startsWith(`${path.basename(dbPath)}.bak.`));
      assert.equal(backups.length, 1);
      await backup.open({ path: path.join(home, backups[0]), readOnly: true });
      const ledger = await new SqliteMigrationRunner(backup).getAppliedMigrations();
      assert.deepEqual(ledger.map(entry => entry.id), [migrations[0].id]);
    } finally {
      await backup.close();
      await clearOperatorStateCache();
      cleanupTempDir(home);
    }
  });

  for (const caller of ['measurement store', 'operator state'] as const) {
    it(`${caller} preserves ledger checks, migration order and rollback across reopens`, async () => {
      const home = registeredMkdtemp('parallix-migration-policy-');
      const dbPath = path.join(home, 'parallix.db');
      const db = new SqliteDatabaseAdapter();
      const migrations = loadDefaultMigrations();
      const legacyId = '0038-success-criterion-identity';
      const legacyChecksum = '674db493a344c3d3ffd5c0d9e4eca5f51672d442e9c591380a0ba0888ca9ed3c';
      const createProbe = {
        id: 'test-2-create', checksum: 'create',
        up: 'CREATE TABLE migration_probe (value TEXT);', down: 'DROP TABLE migration_probe;',
      };
      const insertProbe = {
        id: 'test-1-insert', checksum: 'insert',
        up: "INSERT INTO migration_probe VALUES ('ordered');", down: 'DELETE FROM migration_probe;',
      };
      const initialize = async (migrationList: readonly Migration[]) => {
        if (caller === 'measurement store') {
          new SqliteMeasurementStore(dbPath, { migrations: migrationList }).close();
        } else {
          try {
            await initOperatorState({ homeDir: home, migrations: migrationList });
          } finally {
            await clearOperatorStateCache();
          }
        }
      };
      try {
        await writeMigrationFixture(dbPath, migrations.slice(0, -1));
        await initialize(migrations);
        await db.open({ path: dbPath });
        assert.equal((await new SqliteMigrationRunner(db).getAppliedMigrations()).length, migrations.length);
        await db.execute('UPDATE schema_migrations SET checksum = ? WHERE id = ?', [legacyChecksum, legacyId]);

        const drifted = migrations.map(migration => migration.id === legacyId
          ? { ...migration, checksum: 'unapproved-drift' } : migration);
        await assert.rejects(initialize([createProbe, ...drifted]), /Checksum mismatch for migration 0038/);
        await assert.rejects(db.query('SELECT value FROM migration_probe;'), /no such table/);

        const failing = { ...createProbe, up: `${createProbe.up} INSERT INTO absent_table VALUES (1);` };
        await assert.rejects(initialize([...migrations, failing]), /failed and was rolled back.*absent_table/);
        await assert.rejects(db.query('SELECT value FROM migration_probe;'), /no such table/);
        assert.deepEqual(await db.query('SELECT id FROM schema_migrations WHERE id = ?', [failing.id]), []);

        // The INSERT depends on CREATE even though its ID sorts earlier.
        await initialize([...migrations, createProbe, insertProbe]);
        const rows = await db.query<{ value: string }>('SELECT value FROM migration_probe;');
        assert.deepEqual(rows.map(({ value }) => value), ['ordered']);
        const [entry] = await db.query<{ checksum: string }>('SELECT checksum FROM schema_migrations WHERE id = ?', [legacyId]);
        assert.equal(entry.checksum, legacyChecksum);
      } finally {
        await db.close();
        cleanupTempDir(home);
      }
    });
  }

  // --- Singleton cache: shared connection per database path ---

  it('initOperatorState returns the same cached adapter for repeated calls on the same path', async () => {
    const home = createTempDir('home');
    try {
      const first = await initOperatorState({ homeDir: home, migrations: [] });
      const second = await initOperatorState({ homeDir: home, migrations: [] });
      assert.strictEqual(first, second, 'Repeated calls must return the same cached instance');
      assert.strictEqual(first.db.getPath(), second.db.getPath(), 'Cached adapter must share database path');
    } finally {
      await clearOperatorStateCache();
      cleanupTempDir(home);
    }
  });

  it('clearOperatorStateCacheSync closes initialized cached adapters for process exit', async () => {
    const home = createTempDir('sync-close');
    try {
      const adapter = await initOperatorState({ homeDir: home, migrations: [] });
      assert.ok(adapter.db.isOpen(), 'Database should be open before process-exit close');

      clearOperatorStateCacheSync();

      assert.equal(adapter.db.isOpen(), false, 'Synchronous cache close must close the initialized database');
    } finally {
      await clearOperatorStateCache();
      cleanupTempDir(home);
    }
  });

  it('initOperatorState creates separate cached adapters for different home directories', async () => {
    const homeA = createTempDir('home-a');
    const homeB = createTempDir('home-b');
    try {
      const adapterA = await initOperatorState({ homeDir: homeA, migrations: [] });
      const adapterB = await initOperatorState({ homeDir: homeB, migrations: [] });
      assert.notStrictEqual(adapterA, adapterB, 'Different home dirs must yield different adapters');
      assert.notStrictEqual(adapterA.db.getPath(), adapterB.db.getPath(), 'Different home dirs must have different database paths');
    } finally {
      await clearOperatorStateCache();
      cleanupTempDir(homeA);
      cleanupTempDir(homeB);
    }
  });

  it('initOperatorState evicts cache entry on initialization failure', async () => {
    const dir = createTempDir('cache-failure');
    const home = path.join(dir, 'home');
    try {
      // A file at the home path prevents SQLite from creating the database inside it.
      fs.writeFileSync(home, 'not a directory');
      await assert.rejects(initOperatorState({ homeDir: home, migrations: [] }), /database|open|path/i);
      fs.rmSync(home);

      const adapter = await initOperatorState({ homeDir: home, migrations: [] });
      assert.ok(adapter.db.isOpen(), 'Retry of the same path should succeed after cache eviction');
    } finally {
      await clearOperatorStateCache();
      cleanupTempDir(dir);
    }
  });

  it('upgrades the original 0021 brief-boundary schema without changing its ledger checksum', async () => {
    const { db, dir } = createTempDb();
    try {
      const runner = new SqliteMigrationRunner(db);
      const migrations = loadDefaultMigrations();
      const rename = migrations.find((migration) => migration.id === '0023-rename-mission-brief-constraints');
      assert.ok(rename, 'the forward rename migration must be loaded');

      await db.execute('CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TEXT NOT NULL);');
      await db.execute('CREATE TABLE mission_brief_constraints (mission_id TEXT, position INTEGER, constraint_text TEXT, PRIMARY KEY (mission_id, position));');
      await db.execute("INSERT INTO mission_brief_constraints VALUES ('task-2521', 0, 'No scope creep');");
      const original = migrations.find((migration) => migration.id === '0021-mission-brief-and-declared-gates');
      assert.ok(original, 'the original 0021 migration must be loaded');
      assert.equal(original.checksum, '6e8112f6674086f47403172e3a5f3506d1e1ed6defb0e05b2bd00dea66f84858');
      await db.execute('INSERT INTO schema_migrations VALUES (?, ?, ?);', [original.id, original.checksum, new Date().toISOString()]);

      await runner.applyPending([rename]);
      const rows = await db.query<{ entry: string }>('SELECT entry FROM mission_brief_out_of_scope WHERE mission_id = ?', ['task-2521']);
      assert.equal(rows[0]?.entry, 'No scope creep');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Only node:sqlite in adapter layer ---

  it('node:sqlite import is confined to src/adapters/sqlite/', () => {
    // Verify by checking that database-adapter.ts is the only file importing node:sqlite
    // This test reads the source files and checks for the import
    const adapterDir = path.resolve('src/adapters/sqlite');
    const files = fs.readdirSync(adapterDir, { recursive: true })
      .filter((f): f is string => typeof f === 'string' && f.endsWith('.ts'))
      .map((f) => path.join(adapterDir, f));

    const sqliteImporters = files.filter((f) => {
      const content = fs.readFileSync(f, 'utf8');
      return content.includes("'node:sqlite'") || content.includes('"node:sqlite"');
    });

    assert.ok(sqliteImporters.length >= 1, 'At least one file should import node:sqlite');
    // database-adapter.ts is the expected importer
    assert.ok(
      sqliteImporters.some((f) => f.endsWith('database-adapter.ts')),
      'database-adapter.ts should import node:sqlite',
    );
    // SC2 is exactly one importer, and it is the database adapter.
    assert.equal(
      sqliteImporters.length,
      1,
      `exactly one adapter module may import node:sqlite; found: ${sqliteImporters.join(', ')}`,
    );
  });

  it('no production module outside the SQLite adapter imports node:sqlite', () => {
    // Canonical layers reach operator state only through application ports.
    // The boundary-guards.ts file references 'node:sqlite' as a forbidden token
    // (not an import), so we check for actual import statements.
    const libDir = path.resolve('src');
    const files = fs.readdirSync(libDir, { recursive: true })
      .filter((f): f is string => typeof f === 'string' && f.endsWith('.ts'))
      .map((f) => path.join(libDir, f))
      .filter((f) => !f.includes(`${path.sep}adapters${path.sep}sqlite${path.sep}`));

    const offenders = files.filter((f) => {
      const content = fs.readFileSync(f, 'utf8');
      // Check for import statements referencing node:sqlite (not string constants)
      return /(?:from\s+|import\s*(?:\(\s*)?)['"]node:sqlite['"]/.test(content);
    });

    assert.deepEqual(offenders, [], `no lib module may import node:sqlite; found: ${offenders.join(', ')}`);
  });
});

it('migrates checkpoint evidence losslessly with unknown legacy metadata (TASK-2742)', async () => {
  const db = openMemoryDb();
  try {
    const migrations = loadDefaultMigrations();
    const runner = new SqliteMigrationRunner(db);
    await runner.applyPending(migrations.filter(m => m.id < '0037'));
    await db.execute("INSERT INTO missions (id, repository_id, title, status, version) VALUES ('legacy', 'repo', 'Legacy evidence', 'active', 7)");
    await db.execute("INSERT INTO mission_checkpoints (mission_id, position, checkpoint_mission_id, name, next_action_text) VALUES ('legacy', 0, 'legacy', 'CP-1', 'continue')");
    await db.execute("INSERT INTO mission_checkpoint_goal_checks (mission_id, checkpoint_position, position, criterion, evidence, recorded_round) VALUES ('legacy', 0, 0, 'old criterion', 'old proof', 3), ('legacy', 0, 1, '', 'partial legacy proof', NULL)");
    await db.execute("INSERT INTO mission_reviews (mission_id) VALUES ('legacy')");
    await db.execute("INSERT INTO mission_review_rounds (mission_id, position, round_number, change_kind, source_branch, target_branch, revision, reviewer, implementer, started_at) VALUES ('legacy', 0, 3, 'local-branch', 'mission/legacy', 'main', 'old-revision', 'claude', 'codex', '2026-09-01T00:00:00Z')");
    await runner.applyPending(migrations);
    const boundaries = await db.query<{ state_json: string | null }>("SELECT state_json FROM mission_review_checkpoint_states WHERE mission_id = 'legacy' AND round_number = 3");
    assert.deepEqual(boundaries.map(row => row.state_json), [null]);
    const rows = await db.query<{ checkpoint_json: string; recorded_at: null; recorded_round: null; mission_revision: null }>("SELECT * FROM mission_checkpoint_versions WHERE mission_id = 'legacy'");
    assert.equal(rows.length, 1);
    const checkpoint = JSON.parse(rows[0]!.checkpoint_json);
    assert.deepEqual(checkpoint.goalCheck.map((row: { criterion: string; evidence: string; recordedRound: number | null }) => [row.criterion, row.evidence, row.recordedRound]), [['old criterion', 'old proof', 3], ['', 'partial legacy proof', null]]);
    assert.equal(rows[0]!.recorded_at, null);
    assert.equal(rows[0]!.recorded_round, null);
    assert.equal(rows[0]!.mission_revision, null);
    await runner.applyPending(migrations);
    assert.equal((await db.query("SELECT * FROM mission_checkpoint_versions WHERE mission_id = 'legacy'")).length, 1);
  } finally { await db.close(); }
});

it('assigns legacy criterion IDs only on exact text matches (TASK-2742)', async () => {
  const db = openMemoryDb();
  try {
    const migrations = loadDefaultMigrations();
    const runner = new SqliteMigrationRunner(db);
    await runner.applyPending(migrations.filter(m => m.id < '0038'));
    await db.execute("INSERT INTO missions (id, repository_id, title, status, version) VALUES ('identity', 'repo', 'Legacy identity', 'active', 1)");
    await db.execute("INSERT INTO missions (id, repository_id, title, status, version) VALUES ('no-criteria', 'repo', 'Empty contract', 'active', 1)");
    await db.execute("INSERT INTO mission_success_criteria (mission_id, position, criterion) VALUES ('identity', 0, 'Exact criterion')");
    await db.execute("INSERT INTO mission_checkpoints (mission_id, position, checkpoint_mission_id, name, next_action_text) VALUES ('identity', 0, 'identity', 'CP-1', 'review')");
    await db.execute("INSERT INTO mission_checkpoint_goal_checks (mission_id, checkpoint_position, position, criterion, evidence) VALUES ('identity', 0, 0, 'Exact criterion', 'npm test'), ('identity', 0, 1, 'exact criterion', 'npm test'), ('identity', 0, 2, 'Exact criterion ', 'npm test')");
    const checkpoint = { missionId: 'identity', name: 'CP-1', nextActionText: 'review', goalCheck: ['Exact criterion', 'exact criterion', 'Exact criterion '].map(criterion => ({ criterion, evidence: 'npm test' })) };
    await db.execute('INSERT INTO mission_checkpoint_versions (mission_id, version, name, checkpoint_json) VALUES (?, 1, ?, ?)', ['identity', 'CP-1', JSON.stringify(checkpoint)]);
    await db.execute('INSERT INTO mission_review_checkpoint_states (mission_id, round_number, state_json) VALUES (?, 1, ?)', ['identity', JSON.stringify({ round: 1, checkpoints: [checkpoint], versions: [1] })]);
    await runner.applyPending(migrations);
    const criteria = await db.query<{ criterion_id: string }>("SELECT criterion_id FROM mission_success_criteria WHERE mission_id = 'identity'");
    const id = criteria[0]!.criterion_id;
    assert.ok(id);
    const counters = await db.query("SELECT id, next_success_criterion_id FROM missions WHERE id IN ('identity', 'no-criteria') ORDER BY id");
    assert.deepEqual(counters.map(row => ({ ...row })), [
      { id: 'identity', next_success_criterion_id: 2 }, { id: 'no-criteria', next_success_criterion_id: 1 },
    ]);
    const rows = await db.query<{ criterion_id: string | null }>("SELECT criterion_id FROM mission_checkpoint_goal_checks WHERE mission_id = 'identity' ORDER BY position");
    assert.deepEqual(rows.map(row => row.criterion_id), [id, null, null]);
    const history = await db.query<{ checkpoint_json: string }>("SELECT checkpoint_json FROM mission_checkpoint_versions WHERE mission_id = 'identity'");
    assert.deepEqual(JSON.parse(history[0]!.checkpoint_json).goalCheck.map((row: { criterionId: string | null }) => row.criterionId), [id, null, null]);
    const state = await db.query<{ state_json: string }>("SELECT state_json FROM mission_review_checkpoint_states WHERE mission_id = 'identity'");
    assert.equal(JSON.parse(state[0]!.state_json).successCriteria, null, 'round-time criteria cannot be reconstructed from current text');
    await runner.applyPending(migrations);
    assert.deepEqual(await db.query("SELECT criterion_id FROM mission_success_criteria WHERE mission_id = 'identity'"), criteria);
  } finally { await db.close(); }
});

it('cuts execution activity over once while preserving correlated history (TASK-2822)', async () => {
  const db = openMemoryDb();
  try {
    const migrations = loadDefaultMigrations().filter(m => m.id <= '0042-execution-activity');
    const runner = new SqliteMigrationRunner(db);
    await runner.applyPending(migrations.filter(m => m.id < '0042'));
    const operation = { id: 'old-review', repositoryId: 'repo', missionId: 'task-history', requestKey: 'replay', generation: 3,
      command: 'handoff:record', phase: 'completed', owner: null, providerStarted: true,
      createdAt: '2026-10-25T10:00:00Z', updatedAt: '2026-10-25T11:00:00Z', reason: null };
    await db.execute('INSERT INTO workflow_operations VALUES (?, ?, ?, ?, ?, ?, ?)',
      [operation.id, 'repo', operation.missionId, operation.requestKey, 3, 'completed', JSON.stringify(operation)]);
    const oldEvent = { missionId: operation.missionId, phase: 'handoff', state: 'ended', summary: 'actual historic completion', agent: 'codex' };
    await db.execute('INSERT INTO operational_history (event_type, event_data, created_at) VALUES (?, ?, ?)',
      ['mission.current-work', JSON.stringify(oldEvent), operation.updatedAt]);
    for (const id of ['task-history', 'task-blocker', 'task-resolved', 'task-newer']) {
      await db.execute('INSERT INTO missions (id, repository_id, title, status) VALUES (?, ?, ?, ?)', [id, 'repo', id, 'active']);
    }
    const repair = JSON.stringify({ command: 'px handoff', incidentId: 'historical-repair', attempt: 0, authorizedGates: [], authorizedCriteria: [], evidenceRecorded: false, verified: false });
    await db.execute('INSERT INTO mission_checkpoints (mission_id, position, checkpoint_mission_id, name, next_action_text, repair_json) VALUES (?, ?, ?, ?, ?, ?)',
      ['task-history', 0, 'task-history', 'CP-1', 'historical next action', repair]);
    const originalCheckpoint = JSON.stringify({ missionId: 'task-history', name: 'CP-1', repair: JSON.parse(repair), goalCheck: [], nextActionText: 'historical next action' });
    await db.execute('INSERT INTO mission_checkpoint_versions (mission_id, version, name, checkpoint_json) VALUES (?, 1, ?, ?)', ['task-history', 'CP-1', originalCheckpoint]);
    const publications = [
      { missionId: 'task-blocker', phase: 'handoff', state: 'blocked', blockedReason: 'Reserved operator decision' },
      { missionId: 'task-blocker', phase: 'handoff', state: 'ended' },
      { missionId: 'task-blocker', operationId: 'investigation', phase: 'recovery', state: 'running' },
      { missionId: 'task-blocker', operationId: 'investigation', phase: 'recovery', state: 'ended' },
      { missionId: 'task-resolved', operationId: 'old', phase: 'review', state: 'blocked', blockedReason: 'repaired' },
      { missionId: 'task-resolved', operationId: 'new', phase: 'review', state: 'running' },
      { missionId: 'task-resolved', operationId: 'new', phase: 'review', state: 'ended' },
      { missionId: 'task-newer', operationId: 'old', phase: 'review', state: 'running' },
      { missionId: 'task-newer', operationId: 'new', phase: 'review', state: 'running' },
      { missionId: 'task-newer', operationId: 'old', phase: 'review', state: 'blocked', blockedReason: 'superseded failure' },
      { missionId: 'task-newer', operationId: 'new', phase: 'review', state: 'ended' },
    ];
    for (const publication of publications) {
      await db.execute('INSERT INTO operational_history (event_type, event_data, created_at) VALUES (?, ?, ?)',
        ['mission.current-work', JSON.stringify(publication), operation.updatedAt]);
    }
    const originalHistory = await db.query('SELECT * FROM operational_history ORDER BY id');
    const applied = await runner.applyPending(migrations);
    assert.deepEqual(applied.filter(m => m.id >= '0042').map(m => m.id), ['0042-execution-activity'], 'one migration owns the complete cutover');
    const pending = await db.query<{ review_preparation_pending: number }>('SELECT review_preparation_pending FROM missions');
    assert.deepEqual(pending.map(row => row.review_preparation_pending), [0, 0, 0, 0]);
    await db.execute('UPDATE missions SET review_preparation_pending = 1 WHERE id = ?', ['task-history']);
    assert.equal((await db.query<{ review_preparation_pending: number }>('SELECT review_preparation_pending FROM missions WHERE id = ?', ['task-history']))[0].review_preparation_pending, 1);
    assert.deepEqual(await db.query('SELECT * FROM operational_history ORDER BY id'), originalHistory, 'all audit bytes, identities and times survive cutover');
    assert.equal(JSON.parse((await db.query<{ repair_json: string }>('SELECT repair_json FROM mission_checkpoints'))[0].repair_json).command, 'review-preparation', 'only the live non-gate marker is converted');
    assert.equal((await db.query<{ checkpoint_json: string }>('SELECT checkpoint_json FROM mission_checkpoint_versions'))[0].checkpoint_json, originalCheckpoint, 'immutable checkpoint history remains byte-for-byte original');
    const activity = new SqliteExecutionActivityStore(db, repositoryId('repo'));
    const facts = projectExecutionActivity(await activity.loadCurrentWork(), { nowMs: Date.now(), ttlMs: 300_000 });
    assert.equal(facts.get(missionId('task-blocker'))?.blockingReason, 'Reserved operator decision');
    assert.equal(facts.has(missionId('task-resolved')), false, 'a real continuation cleared the older blocker');
    assert.equal(facts.has(missionId('task-newer')), false, 'a late failure cannot restore a superseded execution');
    const rows = await db.query<{ record_json: string }>('SELECT record_json FROM workflow_operations');
    assert.deepEqual(JSON.parse(rows[0]!.record_json), { ...operation, command: 'review:submit' });
    const history = await db.query<{ id: number; event_data: string; created_at: string }>('SELECT id, event_data, created_at FROM operational_history');
    assert.deepEqual(JSON.parse(history[0]!.event_data), oldEvent);
    assert.equal(history[0]!.created_at, operation.updatedAt);
    const firstSequence = history[0]!.id;
    await runner.applyPending(migrations);
    assert.equal((await db.query<{ id: number }>('SELECT id FROM operational_history'))[0]!.id, firstSequence);
    await db.execute('INSERT INTO workflow_operations VALUES (?, ?, ?, ?, ?, ?, ?)', ['new', 'repo', operation.missionId, 'new', 0, 'executing', '{}']);
    await assert.rejects(() => db.execute('INSERT INTO workflow_operations VALUES (?, ?, ?, ?, ?, ?, ?)',
      ['competing', 'repo', operation.missionId, 'other', 0, 'accepted', '{}']), /UNIQUE/);
  } finally { await db.close(); }
});
