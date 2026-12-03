// Historical regression provenance: TASK-2294.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { SqliteDatabaseAdapter, type SqlParameter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../../src/adapters/sqlite/migration-runner.js';
import { SqliteBlocklistRepository } from '../../../src/adapters/sqlite/blocklist-repository.js';
import { SqliteImporter } from '../../../src/adapters/sqlite/importer.js';
import { SqliteUsageRepository } from '../../../src/adapters/sqlite/usage-repository.js';
import { SqliteKnownRepositoriesRepository } from '../../../src/adapters/sqlite/repository-repository.js';
import { SqliteUIPreferencesRepository } from '../../../src/adapters/sqlite/ui-preferences-repository.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';
import { SqliteBoardLaneEventRepository } from '../../../src/adapters/sqlite/board-lane-event-repository.js';
import { SqliteMigrationLedgerRepository } from '../../../src/adapters/sqlite/migration-ledger-repository.js';
import { SqliteSessionMarkerRepository } from '../../../src/adapters/sqlite/session-marker-repository.js';
import { FLOW_LAUNCH_BOUNDARY_TYPES, FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT, launchEvent, recordedLaunches } from '../../../src/application/run-launch-history.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionId } from '../../../src/domain/mission.js';
import { BOARD_ANALYTICS_HISTORY_TYPES } from '../../../src/composition/board-projection.js';
import { SQLITE_ENTITY_AUTHORITY } from '../../../src/adapters/sqlite/authority-map.js';
import { repositoryId } from '../../../src/domain/repository.js';
import type { AgentBlocklistRepository } from '../../../src/application/ports/agent-blocklist.js';
import type { UsageRepository } from '../../../src/application/ports/mission-measurements.js';
import type { UsageRecord } from '../../../src/application/ports/mission-measurements.js';
import type { UIPreferencesRepository } from '../../../src/application/ports/operator-preferences.js';
import type { KnownRepositoriesRepository } from '../../../src/application/ports/repository-catalog.js';
import type { BoardLaneEventRepository, OperationalHistoryRepository } from '../../../src/application/ports/operation-history.js';
import type { SessionMarkerRepository } from '../../../src/application/ports/mission-store.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function createTempDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `parallix-sqlite-test-${name}-`));
  return dir;
}

function cleanupTempDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best effort cleanup
  }
}

async function createDbWithSchema(options?: { migrations?: ReturnType<typeof loadDefaultMigrations>; fileBacked?: true }): Promise<{
  db: SqliteDatabaseAdapter;
  dir: string;
  dbPath: string;
}> {
  const dir = createTempDir('db');
  // Repository contracts use real SQLite. Use a file when the case needs
  // to reopen it, attach a second connection, or exercise the upgrade path.
  const dbPath = options?.fileBacked ? path.join(dir, 'test.db') : ':memory:';
  const db = new SqliteDatabaseAdapter();
  await db.open({ path: dbPath });
  const runner = new SqliteMigrationRunner(db);
  await runner.applyPending(options?.migrations ?? loadDefaultMigrations());
  return { db, dir, dbPath };
}

/** Test-only seed: production writes go through MeasurementStorePort with actorKey. */
async function seedUsage(db: SqliteDatabaseAdapter, records: readonly UsageRecord[]): Promise<void> {
  for (const [index, record] of records.entries()) {
    await db.execute(
      `INSERT INTO usage_statistics (date, repo, mission, stage, actor_key, input_tokens, output_tokens, tool_calls, cost_usd, pr_fix_rounds)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [record.date ?? null, record.repo ?? '', record.mission ?? `seed-${index}`, record.stage ?? 'default', record.implementer_agent ?? 'seed', record.input_tokens ?? null, record.output_tokens ?? null, record.tool_calls ?? null, record.cost_usd ?? null, record.pr_fix_rounds ?? null],
    );
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("SQLite repository contract", () => {
  it('implements the six application-owned capability contracts', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const blocklist: AgentBlocklistRepository = new SqliteBlocklistRepository(db);
      const usage: UsageRepository = new SqliteUsageRepository(db);
      const preferences: UIPreferencesRepository = new SqliteUIPreferencesRepository(db);
      const catalog: KnownRepositoriesRepository = new SqliteKnownRepositoriesRepository(db);
      const history: OperationalHistoryRepository = new SqliteOperationalHistoryRepository(db);
      const laneEvents: BoardLaneEventRepository = new SqliteBoardLaneEventRepository(db);
      const sessionMarkers: SessionMarkerRepository = new SqliteSessionMarkerRepository(db, repositoryId('repository-id'));

      const results = await Promise.all([
        blocklist.findAll(), usage.findAll(), preferences.findAll(), catalog.findAll(),
        history.findAll(), laneEvents.findAll(), sessionMarkers.findAll(),
      ]);
      assert.ok(results.every(Array.isArray), 'every capability contract returns its empty collection from a fresh database');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('lane history reports a partial workflow return identity (PX-0055.01)', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      await db.execute(
        `INSERT INTO board_lane_events (repository_id, mission_id, to_status, trigger, agent, occurred_at,
          idempotency_key, return_stage, workflow_operation_id)
          VALUES ('repo', 'mission', 'active', 'request-changes', 'codex',
          '2026-11-10T10:00:00.000Z', 'partial-return', 'agent-review', 'operation-without-generation')`);
      const events = await new SqliteBoardLaneEventRepository(db).findByMissionId('mission');
      assert.equal(events.length, 1);
      assert.equal(events[0]?.returnIdentity, undefined,
        'the shared read parser rejects an atomic operation identity whose generation is unavailable');
      assert.equal(events[0]?.returnIdentityDefect,
        'Workflow return identity invalid for repo/mission lane event partial-return');
    } finally { await db.close(); cleanupTempDir(dir); }
  });

  // --- Agent blocklist repository ---

  it('blocklist: findAll returns empty array on fresh database', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteBlocklistRepository(db);
      const entries = await repo.findAll();
      assert.equal(entries.length, 0);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('blocklist: save and findByAgent round-trip', async () => {
    const migrations = loadDefaultMigrations();
    const initial = migrations.find(migration => migration.id === '0001-initial-schema');
    const routes = migrations.filter(migration => /^00(49|50|51)-agent-block-route/.test(migration.id));
    assert.ok(initial);
    assert.equal(routes.length, 3);
    const { db, dir, dbPath } = await createDbWithSchema({ migrations: [initial], fileBacked: true });
    try {
      const expiry = '2026-08-01T12:05:00.250Z';
      await db.execute('CREATE INDEX legacy_block_reason ON agent_blocklist (reason)');
      await db.execute('INSERT INTO agent_blocklist (agent, blocked, until, reason, updated_at) VALUES (?, 1, ?, ?, ?)',
        ['Codex', expiry, 'legacy', '2026-08-01T12:00:00Z']);
      const schemaPages = () => db.query("SELECT name, rootpage FROM sqlite_schema WHERE name IN ('agent_blocklist', 'legacy_block_reason') ORDER BY name");
      const originalPages = await schemaPages();
      await new SqliteMigrationRunner(db).applyPending([initial, ...routes]);
      assert.deepEqual(await schemaPages(), originalPages, 'the existing table and its index are extended in place');
      const repo = new SqliteBlocklistRepository(db);
      assert.deepEqual(await repo.findByAgent('codex'), { agent: 'Codex', blocked: true, until: expiry, reason: 'legacy' });
      const [legacy] = await db.query('SELECT model, provider, route_family, updated_at FROM agent_blocklist WHERE agent = ?', ['Codex']);
      assert.deepEqual({ ...legacy }, { model: '', provider: '', route_family: null, updated_at: '2026-08-01T12:00:00Z' });
      await assert.rejects(db.execute("INSERT INTO agent_blocklist (agent, model) VALUES ('codex', 'half-route')"), /CHECK constraint failed/);

      await repo.save({ agent: 'claude', blocked: true, reason: 'maintenance' });
      await repo.save({ agent: 'codex', blocked: false, until: '2026-08-01 12' });
      const route = { provider: 'openai', model: 'model-a' };
      await repo.save({ agent: 'codex', blocked: true, route, until: expiry, reason: 'quota' });
      await repo.save({ agent: 'Codex', blocked: true, route, until: expiry, reason: 'overload' });
      await db.close();
      await db.open({ path: dbPath });
      assert.deepEqual(await repo.findByAgent('CODEX', route), { agent: 'codex', blocked: true, route, until: expiry, reason: 'overload' });
      assert.equal((await repo.findAll()).filter(entry => entry.route).length, 1);

      const claude = await repo.findByAgent('claude');
      assert.ok(claude);
      assert.equal(claude.agent, 'claude');
      assert.equal(claude.blocked, true);
      assert.equal(claude.reason, 'maintenance');

      const codex = await repo.findByAgent('codex');
      assert.ok(codex);
      assert.equal(codex.blocked, false);
      assert.equal(codex.until, '2026-08-01 12');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('blocklist: retains rows and ledger from the previously applied route schema (px-0097.03)', async () => {
    const migrations = loadDefaultMigrations();
    const initial = migrations.find(migration => migration.id === '0001-initial-schema');
    const routeMigrations = migrations.filter(migration => migration.id === '0049-agent-block-routes' || migration.id === '0050-agent-block-route-families');
    const identityMigration = migrations.find(migration => migration.id === '0051-agent-block-route-family-identity');
    assert.ok(initial && identityMigration);
    assert.equal(routeMigrations.length, 2);
    const historicalChecksum = '20763e6b1fdb0f1db30bb1c8663f05827c1d29436ba8c663ebcc08fbca00e1a7';
    const { db, dir } = await createDbWithSchema({ migrations: [initial] });
    try {
      // Reconstruct the previously applied table and ledger on a disposable DB.
      await db.execute(`DROP TABLE agent_blocklist;
        CREATE TABLE agent_blocklist (
          agent TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '',
          blocked INTEGER NOT NULL DEFAULT 0, until TEXT, reason TEXT,
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          PRIMARY KEY (agent, model, provider)
        );`);
      await db.execute('INSERT INTO schema_migrations (id, checksum, applied_at) VALUES (?, ?, ?)',
        ['0049-agent-block-routes', historicalChecksum, '2026-08-01T12:00:00Z']);
      const expiry = '2026-08-01T12:05:00.250Z';
      const route = { provider: 'openai', model: 'model-a' };
      await db.execute(`INSERT INTO agent_blocklist (agent, model, provider, blocked, until, reason)
        VALUES ('codex', '', '', 1, ?, 'legacy family'), ('codex', ?, ?, 1, ?, 'exact quota');`,
        [expiry, route.model, route.provider, expiry]);
      const runner = new SqliteMigrationRunner(db);
      await runner.applyPending([initial, ...routeMigrations]);
      await db.execute(`INSERT INTO agent_blocklist (agent, route_family, model, provider, blocked, updated_at)
        VALUES ('route:duplicate', 'Codex', ?, ?, 0, '2026-07-01T00:00:00Z');`, [route.model, route.provider]);
      await runner.applyPending([initial, ...routeMigrations, identityMigration]);

      const repo = new SqliteBlocklistRepository(db);
      assert.deepEqual(await repo.findByAgent('codex', route), { agent: 'codex', blocked: true, reason: 'exact quota', until: expiry, route });
      await repo.save({ agent: 'codex', blocked: true, route, reason: 'overload', until: expiry });
      assert.equal((await repo.findByAgent('codex', route))?.reason, 'overload');
      assert.equal((await repo.findByAgent('codex'))?.reason, 'legacy family');
      assert.equal((await repo.findAll()).length, 2);
      await repo.save({ agent: 'codex', blocked: false });
      assert.equal((await repo.findByAgent('codex'))?.blocked, false);
      assert.equal((await runner.getAppliedMigrations()).find(migration => migration.id === '0049-agent-block-routes')?.checksum, historicalChecksum);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('blocklist: save upserts existing entry', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteBlocklistRepository(db);
      await repo.save({ agent: 'claude', blocked: true, reason: 'initial' });
      await repo.save({ agent: 'claude', blocked: false, reason: 'updated' });

      const entry = await repo.findByAgent('claude');
      assert.ok(entry);
      assert.equal(entry.blocked, false);
      assert.equal(entry.reason, 'updated');

      const all = await repo.findAll();
      assert.equal(all.length, 1, 'Upsert should not create duplicate');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('blocklist: deleteByAgent removes the requested family, including mixed-case legacy keys (px-0080)', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteBlocklistRepository(db);
      await repo.save({ agent: 'claude', blocked: true });
      const primary = { provider: 'openai', model: 'model-a' };
      const siblingModel = { ...primary, model: 'model-b' };
      const siblingProvider = { ...primary, provider: 'other' };
      for (const route of [primary, siblingModel, siblingProvider]) {
        await repo.save({ agent: 'codex', blocked: true, route });
      }

      const legacyFile = path.join(dir, 'agents.local.json');
      fs.writeFileSync(legacyFile, JSON.stringify({ blocklist: { codex: true } }));
      const importer = new SqliteImporter(db);
      assert.deepEqual((await importer.importLegacyBlocklist(legacyFile)).imported, ['codex']);
      assert.deepEqual((await importer.importLegacyBlocklist(legacyFile)).unchanged, ['codex']);
      await importer.importBlocklist(legacyFile);
      await repo.save({ agent: 'Codex', blocked: true });

      await repo.deleteByAgent('codex', primary);
      assert.equal(await repo.findByAgent('codex', primary), undefined);
      assert.equal((await repo.findByAgent('codex'))?.blocked, true);
      await repo.deleteByAgent('codex');

      assert.equal(await repo.findByAgent('codex'), undefined);
      assert.deepEqual((await repo.findAll()).map(entry => [entry.agent, entry.route]), [
        ['claude', undefined], ['codex', siblingProvider], ['codex', siblingModel],
      ]);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('blocklist: clear removes all entries', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteBlocklistRepository(db);
      await repo.save({ agent: 'claude', blocked: true });
      await repo.save({ agent: 'codex', blocked: false });
      await repo.clear();

      const all = await repo.findAll();
      assert.equal(all.length, 0);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Usage statistics repository ---

  it('usage: read repository maps authoritative persisted measurement rows', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteUsageRepository(db);
      await seedUsage(db, [{
        date: '2026-07-20',
        repo: 'parallix',
        mission: 'task-2294',
        stage: 'execute',
        implementer_agent: 'claude',
        input_tokens: 1000,
        output_tokens: 500,
      }]);

      const all = await repo.findAll();
      assert.equal(all.length, 1);
      assert.equal(all[0].repo, 'parallix');
      assert.equal(all[0].stage, 'execute');
      // Numeric columns round-trip as numbers, conforming to the domain model.
      assert.strictEqual(all[0].input_tokens, 1000);
      assert.strictEqual(all[0].output_tokens, 500);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('usage: numeric columns conform to the domain model (INTEGER/REAL, NULL = unavailable)', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteUsageRepository(db);
      // A fully-measured record: integer counts and a fractional cost.
      await seedUsage(db, [{
        date: '2026-07-20', repo: 'parallix', stage: 'execute',
        input_tokens: 1000, tool_calls: 12, cost_usd: 0.42, pr_fix_rounds: 3,
      }]);
      // A record with an unmeasured cost: it must stay unavailable, not become 0.
      await seedUsage(db, [{
        date: '2026-07-21', repo: 'parallix', stage: 'draft', input_tokens: 0,
      }]);

      const [measured, partial] = await repo.findAll();

      // INTEGER round-trips as a number, not a string.
      assert.strictEqual(measured.input_tokens, 1000);
      assert.strictEqual(measured.tool_calls, 12);
      assert.strictEqual(measured.pr_fix_rounds, 3);
      // REAL preserves the fractional value.
      assert.strictEqual(measured.cost_usd, 0.42);
      assert.equal(typeof measured.input_tokens, 'number');

      // Measured zero is preserved (distinct from unavailable).
      assert.strictEqual(partial.input_tokens, 0);
      // An unset numeric column is `undefined` (SQL NULL / unavailable), not 0.
      assert.strictEqual(partial.cost_usd, undefined);
      assert.strictEqual(partial.tool_calls, undefined);

      // Column affinity is genuinely numeric at the SQL layer.
      const affinities = await db.query<{ name: string; type: string }>(
        "SELECT name, type FROM pragma_table_info('usage_statistics') WHERE name IN ('input_tokens','cost_usd','tool_calls','pr_fix_rounds');",
      );
      const typeByName = Object.fromEntries(affinities.map((c) => [c.name, c.type]));
      assert.equal(typeByName.input_tokens, 'INTEGER');
      assert.equal(typeByName.tool_calls, 'INTEGER');
      assert.equal(typeByName.pr_fix_rounds, 'INTEGER');
      assert.equal(typeByName.cost_usd, 'REAL');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('usage: findAll reads multiple authoritative measurement rows', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteUsageRepository(db);
      await seedUsage(db, [
        { date: '2026-07-20', repo: 'parallix', stage: 'draft' },
        { date: '2026-07-21', repo: 'parallix', stage: 'execute' },
        { date: '2026-07-22', repo: 'parallix', stage: 'review' },
      ]);

      const all = await repo.findAll();
      assert.equal(all.length, 3);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('usage: findWhere filters records', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteUsageRepository(db);
      await seedUsage(db, [
        { date: '2026-07-20', repo: 'parallix', stage: 'draft' },
        { date: '2026-07-21', repo: 'other', stage: 'execute' },
        { date: '2026-07-22', repo: 'parallix', stage: 'review' },
      ]);

      const filtered = await repo.findWhere({ repo: 'parallix' });
      assert.deepEqual(filtered.map((r) => r.stage), ['draft', 'review']);

      const narrowed = await repo.findWhere({ repo: 'parallix', stage: 'review' });
      assert.deepEqual(narrowed.map((r) => r.date), ['2026-07-22']);

      assert.equal((await repo.findWhere({ repo: 'absent' })).length, 0);
      assert.equal((await repo.findWhere({})).length, 3);

      const issued: { sql: string; params: readonly unknown[] | undefined }[] = [];
      const originalQuery = db.query.bind(db);
      db.query = (async (sql: string, params?: readonly SqlParameter[]) => {
        issued.push({ sql, params });
        return originalQuery(sql, params);
      }) as typeof db.query;
      await repo.findWhere({ repo: 'parallix', stage: 'review' });
      assert.equal(issued.length, 1);
      assert.match(issued[0].sql, /WHERE repo = \? AND stage = \?/);
      assert.deepEqual(issued[0].params, ['parallix', 'review']);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // TASK-2846.04 regression: the schema defaults repo/mission to '' and recordFromRow
  // exposes that empty text as undefined, so SQL must not let an empty-string
  // constraint match a row whose exposed field is undefined.
  it('usage: findWhere leaves persisted empty text unmatched by an empty-string filter', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteUsageRepository(db);
      await seedUsage(db, [{ date: '2026-07-20', repo: '', mission: '', stage: 'draft' }]);
      await seedUsage(db, [{ date: '2026-07-21', repo: 'parallix', mission: 'task-2846', stage: 'review' }]);

      const persisted = await repo.findAll();
      assert.strictEqual(persisted[0].repo, undefined, 'stored empty text is exposed as unavailable');
      assert.strictEqual(persisted[0].mission, undefined);

      const issued: { sql: string; params: readonly unknown[] | undefined }[] = [];
      const originalQuery = db.query.bind(db);
      db.query = (async (sql: string, params?: readonly SqlParameter[]) => {
        issued.push({ sql, params });
        return originalQuery(sql, params);
      }) as typeof db.query;

      assert.equal((await repo.findWhere({ mission: '' })).length, 0);
      assert.equal((await repo.findWhere({ repo: '', stage: 'draft' })).length, 0);
      assert.equal(issued.length, 2, 'unsatisfiable constraints stay in SQL, not JavaScript');
      assert.match(issued[0].sql, /WHERE 1 = 0/);
      assert.deepEqual(issued[0].params, []);

      assert.deepEqual((await repo.findWhere({ mission: 'task-2846' })).map((r) => r.date), ['2026-07-21']);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Known repositories repository ---

  it('known-repos: save and findById round-trip', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteKnownRepositoriesRepository(db);
      await repo.save({
        id: 'parallix-repo',
        path: '/home/user/code/parallix',
        lastAccessed: '2026-07-23T10:00:00Z',
      });

      const entry = await repo.findById('parallix-repo');
      assert.ok(entry);
      assert.equal(entry.id, 'parallix-repo');
      assert.equal(entry.path, '/home/user/code/parallix');
      assert.equal(entry.lastAccessed, '2026-07-23T10:00:00Z');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('known-repos: findAll returns entries ordered by last_accessed', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteKnownRepositoriesRepository(db);
      await repo.save({ id: 'repo-a', path: '/a', lastAccessed: '2026-07-20T10:00:00Z' });
      await repo.save({ id: 'repo-b', path: '/b', lastAccessed: '2026-07-23T10:00:00Z' });

      const all = await repo.findAll();
      assert.equal(all.length, 2);
      assert.equal(all[0].id, 'repo-b', 'Most recently accessed should be first');
      assert.equal(all[1].id, 'repo-a');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- UI preferences repository ---

  it('ui-preferences: save and findByKey round-trip', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteUIPreferencesRepository(db);
      await repo.save({
        key: 'board-lane-order',
        value: JSON.stringify(['backlog', 'active', 'review', 'done']),
        updatedAt: '2026-07-23T10:00:00Z',
      });

      const entry = await repo.findByKey('board-lane-order');
      assert.ok(entry);
      assert.equal(entry.key, 'board-lane-order');
      const parsed = JSON.parse(entry.value);
      assert.equal(parsed.length, 4);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('ui-preferences: save upserts existing key', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteUIPreferencesRepository(db);
      await repo.save({ key: 'theme', value: 'light', updatedAt: '2026-07-20T10:00:00Z' });
      await repo.save({ key: 'theme', value: 'dark', updatedAt: '2026-07-23T10:00:00Z' });

      const entry = await repo.findByKey('theme');
      assert.ok(entry);
      assert.equal(entry.value, 'dark');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Operational history repository ---

  it('operational-history: append and findByType', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteOperationalHistoryRepository(db);
      await repo.append({
        eventType: 'migration-applied',
        eventData: JSON.stringify({ migration: '0001-initial-schema' }),
        createdAt: '2026-07-23T10:00:00Z',
      });
      await repo.append({
        eventType: 'import-completed',
        eventData: JSON.stringify({ source: 'stats.csv' }),
        createdAt: '2026-07-23T10:01:00Z',
      });

      const migrationEvents = await repo.findByType('migration-applied');
      assert.equal(migrationEvents.length, 1);
      assert.equal(migrationEvents[0].eventType, 'migration-applied');

      const all = await repo.findAll();
      assert.equal(all.length, 2);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('operational-history: rebound statistics omit transcripts and malformed identities (TASK-2836)', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteOperationalHistoryRepository(db);
      await repo.append({ eventType: 'rebound.repair', eventData: JSON.stringify({ missionId: 'task-a', occurrenceId: 'repair-1',
        reasonKind: 'gate-failure', area: 'unit', agent: 'codex', transcript: 'x'.repeat(100_000),
        returnIdentity: { stage: 'declared-gates', operationId: 'repair-operation', operationGeneration: 1 } }),
      createdAt: '2026-10-01T10:00:00Z' });
      await repo.append({ eventType: 'rebound.repair', eventData: JSON.stringify({ missionId: 'task-a', occurrenceId: 'repair-2',
        reasonKind: 'gate-failure', area: 'unit', agent: 'codex', durationMs: 120_000,
        returnIdentity: { stage: 'declared-gates', operationId: '', operationGeneration: 1 } }),
      createdAt: '2026-10-01T10:02:00Z' });
      await repo.append({ eventType: 'rebound.repair', eventData: JSON.stringify({ missionId: 'task-a' }), createdAt: '2026-10-01T10:01:00Z' });
      assert.deepEqual(await repo.findReboundRepairs(), [{ missionId: 'task-a', occurrenceId: 'repair-1',
        reasonKind: 'gate-failure', area: 'unit', agent: 'codex', headBefore: null,
        durationMs: null, occurredAt: '2026-10-01T10:00:00Z',
        returnIdentity: { stage: 'declared-gates', operationId: 'repair-operation', operationGeneration: 1 } },
      { missionId: 'task-a', occurrenceId: 'repair-2', reasonKind: 'gate-failure', area: 'unit', agent: 'codex',
        headBefore: null, durationMs: 120_000, occurredAt: '2026-10-01T10:02:00Z' }]);
    } finally { await db.close(); cleanupTempDir(dir); }
  });

  it('operational-history: the shared analytical read stays compact while repair audit evidence keeps its transcript (TASK-2854.02)', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteOperationalHistoryRepository(db);
      const transcript = 'gate output line\n'.repeat(20_000);
      await repo.append({ eventType: 'rebound.repair', eventData: JSON.stringify({ repositoryId: 'repository', missionId: 'task-a', occurrenceId: 'repair-1',
        reasonKind: 'gate-failure', area: 'unit', agent: 'codex', durationMs: 60_000,
        fingerprintBefore: transcript, fingerprintAfter: transcript }), createdAt: '2026-10-01T10:00:00Z' });
      await repo.append({ eventType: 'mission.current-work', eventData: JSON.stringify({ repositoryId: 'repository',
        missionId: 'task-a', observationId: 'obs-1', state: 'ended' }), createdAt: '2026-10-01T10:01:00Z' });

      const analytical = await repo.findByTypes(BOARD_ANALYTICS_HISTORY_TYPES);
      assert.ok(analytical.length > 0, 'the analytical families are readable');
      assert.equal(analytical.some(row => row.eventType === 'rebound.repair'), false,
        'the analytical families never select a retained repair transcript');
      assert.ok(analytical.reduce((sum, row) => sum + row.eventData.length, 0) < 4_096,
        'the shared analytical read stays below the seeded transcript');

      assert.deepEqual((await repo.findReboundRepairs()).map(row => [row.missionId, row.occurrenceId, row.reasonKind, row.durationMs]),
        [['task-a', 'repair-1', 'gate-failure', 60_000]], 'the compact read still carries the repair identity');
      await repo.append({ eventType: 'verification.attempt', eventData: JSON.stringify({ repositoryId: 'other',
        missionId: 'task-b' }), createdAt: '2026-09-01T09:00:00Z' });
      await db.execute(`WITH RECURSIVE page(row_number) AS (
          VALUES(1) UNION ALL SELECT row_number + 1 FROM page WHERE row_number < 1024
        )
        INSERT INTO operational_history(event_type, event_data, created_at)
        SELECT 'verification.attempt', json_object('repositoryId', 'repository', 'missionId', 'task-a'),
               '2026-10-01T10:30:00Z'
        FROM page`);
      await repo.append({ eventType: 'verification.attempt', eventData: JSON.stringify({ repositoryId: 'repository',
        missionId: 'task-b' }), createdAt: '2026-10-01T10:30:00Z' });
      const first = await repo.findEarliestForMissions(['task-a', 'task-b', 'task-missing'], 'repository');
      assert.deepEqual(first.map(row => [JSON.parse(row.eventData).missionId, row.createdAt]), [
        ['task-a', '2026-10-01T10:00:00Z'], ['task-b', '2026-10-01T10:30:00Z'],
      ], 'the paged compact read keeps repository scope, timestamp ties and earliest attribution');
      const audit = await repo.findByTypeForMission('rebound.repair', 'task-a');
      assert.equal(JSON.parse(audit[0].eventData).fingerprintBefore, transcript,
        'the persisted audit row is neither deleted nor truncated in place');
    } finally { await db.close(); cleanupTempDir(dir); }
  });

  it('operational-history: bounded summaries retain producer identity without carrying payloads (TASK-2719)', async () => {
    const { db, dir, dbPath } = await createDbWithSchema({ fileBacked: true });
    const writerDb = new SqliteDatabaseAdapter();
    try {
      const repo = new SqliteOperationalHistoryRepository(db);
      await repo.append({ eventType: 'progress', eventData: JSON.stringify({ operationId: 'producer', sequence: 7, message: 'same', transcript: 'x'.repeat(500_000) }), createdAt: '2026-10-06T10:00:00Z' });
      await repo.append({ eventType: 'legacy', eventData: JSON.stringify({ operationId: 'producer', sequence: '7', message: 'same' }), createdAt: '2026-10-06T10:00:00Z' });
      const rows = await repo.findRecentLogEntries(2);
      assert.equal(rows[0].operationId, 'producer');
      assert.equal(rows[0].sequence, 7);
      assert.equal(rows[0].rawData, null);
      assert.ok(JSON.stringify(rows).length < 1000);
      assert.equal(rows[1].sequence, undefined);

      // PX-0089: a clear and replacement can happen between two board reads.
      // Keep count and timestamp equal to exercise the migrated table's id guarantee.
      const before = await repo.revisionForTypes(['progress']);
      await writerDb.open({ path: dbPath });
      const writer = new SqliteOperationalHistoryRepository(writerDb);
      await writer.clear();
      await writer.append({ eventType: 'progress', eventData: '{"message":"replacement"}', createdAt: rows[0].createdAt });
      const after = await repo.findRecentLogEntries(2);
      assert.deepEqual(after.map(row => row.message), ['replacement']);
      assert.ok(after[0].id > rows[1].id);
      assert.notEqual(await repo.revisionForTypes(['progress']), before);
    } finally { await writerDb.close(); await db.close(); cleanupTempDir(dir); }
  });

  it('operational-history: findRecentLogEntries keeps the newest entries and never carries a large payload (TASK-2681)', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteOperationalHistoryRepository(db);
      const at = '2026-07-23T10:00:00Z';
      await repo.append({ eventType: 'old', eventData: JSON.stringify({ message: 'dropped' }), createdAt: at });
      await repo.append({ eventType: 'rebound.repair', eventData: JSON.stringify({ transcript: 'x'.repeat(500_000), agent: 'codex' }), createdAt: at });
      await repo.append({ eventType: 'said', eventData: JSON.stringify({ message: 'hello', agent: 'claude' }), createdAt: at });
      await repo.append({ eventType: 'array', eventData: '[1]', createdAt: at });
      await repo.append({ eventType: 'scalar', eventData: '7', createdAt: at });

      const recent = await repo.findRecentLogEntries(4);
      assert.deepEqual(recent.map((entry) => entry.eventType), ['rebound.repair', 'said', 'array', 'scalar']);
      assert.deepEqual(recent.map((entry) => entry.message), [null, 'hello', null, null]);
      assert.deepEqual(recent.map((entry) => entry.agent), ['codex', 'claude', null, null]);
      assert.deepEqual(recent.map((entry) => entry.rawData), [null, null, '[1]', '7']);
      assert.ok(recent.every((entry) => (entry.rawData ?? '').length < 100), 'the megabyte payload is not carried');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Migration ledger repository ---

  it('migration-ledger: findAll returns applied migrations', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteMigrationLedgerRepository(db);
      const entries = await repo.findAll();
      assert.ok(entries.length >= 2, 'Should have at least 2 applied migrations');
      assert.equal(entries[0].id, '0001-initial-schema');
      assert.ok(entries[0].checksum, 'Should have checksum');
      assert.ok(entries[0].appliedAt, 'Should have appliedAt');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('migration-ledger: findById returns specific migration', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteMigrationLedgerRepository(db);
      const entry = await repo.findById('0002-import-history');
      assert.ok(entry);
      assert.equal(entry.id, '0002-import-history');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('migration-ledger: findById returns undefined for missing ID', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteMigrationLedgerRepository(db);
      const entry = await repo.findById('9999-nonexistent');
      assert.equal(entry, undefined);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  it('FLOW launch events share operational history and its scoped Mission query (px-0068.05)', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const history = new SqliteOperationalHistoryRepository(db);
      assert.deepEqual(await history.findAll(), []);
      assert.equal(await history.earliestCreatedAtForTypes(FLOW_LAUNCH_BOUNDARY_TYPES), null);
      const runId = 'execute-codex-a1-same';
      const launch = { repositoryId: repositoryId('repo'), missionId: missionId('task-9'), runId, sourceId: runId,
        family: agentFamily('codex'), role: 'execute', attempt: 1, startedAt: '2026-11-30T12:00:00.000Z', operationId: 'original',
        operationGeneration: 2, model: 'observed' };
      await history.append(launchEvent(FLOW_LAUNCH_EVENT, launch, launch.startedAt));
      await history.append(launchEvent(FLOW_LAUNCH_EVENT, { ...launch, repositoryId: repositoryId('other') }, launch.startedAt));
      const rows = await history.findByTypesForMissions([FLOW_LAUNCH_EVENT], ['task-9'], 'repo');
      assert.equal(rows.length, 1);
      assert.deepEqual(recordedLaunches(rows, 'repo').get('task-9'), { launches: [launch], incomplete: false });
      const gapAt = '2026-11-29T12:00:00.000Z';
      await history.append(launchEvent(FLOW_LAUNCH_GAP_EVENT, { repositoryId: repositoryId('other'), missionId: launch.missionId }, gapAt));
      assert.equal(await history.earliestCreatedAtForTypes(FLOW_LAUNCH_BOUNDARY_TYPES), gapAt);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Authority map completeness ---

  it('authority map covers all operator-local domains', () => {
    const domains = Object.keys(SQLITE_ENTITY_AUTHORITY);
    assert.ok(domains.includes('agent_blocklist'), 'agent_blocklist authority');
    assert.ok(domains.includes('usage_statistics'), 'usage_statistics authority');
    assert.ok(domains.includes('known_repositories'), 'known_repositories authority');
    assert.ok(domains.includes('ui_preferences'), 'ui_preferences authority');
    assert.ok(domains.includes('operational_history'), 'operational_history authority');
    assert.ok(domains.includes('schema_migrations'), 'migration metadata authority');
    assert.ok(domains.includes('import_history'), 'import history authority');
    assert.ok(domains.includes('board_lane_events'), 'board lane events authority');
    assert.ok(domains.includes('missions'), 'missions authority');
  });

  it('authority map: every field maps to exactly one authority owner', () => {
    for (const [table, fields] of Object.entries(SQLITE_ENTITY_AUTHORITY)) {
      for (const [field, authority] of Object.entries(fields)) {
        assert.ok(
          authority.owner === 'operator-local' || authority.owner === 'operator-local-cache',
          `Field ${table}.${field} must map to a valid authority owner`,
        );
      }
    }
  });

  it('authority map: no field is shared across tables', () => {
    const allFields = new Map<string, string>();
    for (const [table, fields] of Object.entries(SQLITE_ENTITY_AUTHORITY)) {
      for (const field of Object.keys(fields)) {
        const key = `${table}.${field}`;
        assert.ok(
          !allFields.has(key),
          `Field ${key} is duplicated in authority map`,
        );
        allFields.set(key, table);
      }
    }
  });

  // --- Ports are asynchronous ---

  it('all repository ports return Promise values', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const blocklist = new SqliteBlocklistRepository(db);
      const usage = new SqliteUsageRepository(db);
      const repos = new SqliteKnownRepositoriesRepository(db);
      const prefs = new SqliteUIPreferencesRepository(db);
      const history = new SqliteOperationalHistoryRepository(db);
      const ledger = new SqliteMigrationLedgerRepository(db);

      // Verify all methods return promises
      assert.ok(blocklist.findAll() instanceof Promise);
      assert.ok(blocklist.findByAgent('x') instanceof Promise);
      assert.ok(blocklist.save({ agent: 'x', blocked: false }) instanceof Promise);
      assert.ok(blocklist.deleteByAgent('x') instanceof Promise);
      assert.ok(blocklist.clear() instanceof Promise);

      assert.ok(usage.findAll() instanceof Promise);
      assert.ok(usage.findWhere({}) instanceof Promise);

      assert.ok(repos.findAll() instanceof Promise);
      assert.ok(repos.findById('x') instanceof Promise);
      assert.ok(repos.save({ id: 'x', path: '/x', lastAccessed: 'now' }) instanceof Promise);
      assert.ok(repos.deleteById('x') instanceof Promise);
      assert.ok(repos.clear() instanceof Promise);

      assert.ok(prefs.findAll() instanceof Promise);
      assert.ok(prefs.findByKey('x') instanceof Promise);
      assert.ok(prefs.save({ key: 'x', value: 'v', updatedAt: 'now' }) instanceof Promise);
      assert.ok(prefs.deleteByKey('x') instanceof Promise);
      assert.ok(prefs.clear() instanceof Promise);

      assert.ok(history.findAll() instanceof Promise);
      assert.ok(history.findByType('x') instanceof Promise);
      assert.ok(history.append({ eventType: 'x', eventData: '{}', createdAt: 'now' }) instanceof Promise);
      assert.ok(history.clear() instanceof Promise);

      assert.ok(ledger.findAll() instanceof Promise);
      assert.ok(ledger.findById('x') instanceof Promise);
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });

  // --- Domain entity mapping ---

  it('blocklist maps to AgentBlock domain entity fields', async () => {
    const { db, dir } = await createDbWithSchema();
    try {
      const repo = new SqliteBlocklistRepository(db);

      // AgentBlock domain has: kind (none/indefinite/until), reason
      // SQL stores: blocked (bool), until (string), reason (string)
      // Mapping: blocked=false -> kind='none'; blocked=true, no until -> kind='indefinite';
      //          blocked=true, with until -> kind='until'
      await repo.save({
        agent: 'claude',
        blocked: true,
        until: '2026-08-01 12',
        reason: 'scheduled maintenance',
      });

      const entry = await repo.findByAgent('claude');
      assert.ok(entry);
      assert.equal(entry.agent, 'claude');
      assert.equal(entry.blocked, true);
      assert.equal(entry.until, '2026-08-01 12');
      assert.equal(entry.reason, 'scheduled maintenance');
    } finally {
      await db.close();
      cleanupTempDir(dir);
    }
  });
});
