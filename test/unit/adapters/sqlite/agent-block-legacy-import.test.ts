import type { QueryRow } from '../../../../src/adapters/sqlite/database-adapter.js';
import type { SQLInputValue } from 'node:sqlite';
// Regression provenance: TASK-2322.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteImporter } from '../../../../src/adapters/sqlite/importer.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

type BlockRow = { agent: string; blocked: number; until?: string; reason?: string };

class MockDatabase {
  readonly executed: Array<{ sql: string; params?: readonly SQLInputValue[] }> = [];
  beginCount = 0;
  commitCount = 0;
  rollbackCount = 0;

  constructor(private readonly rows: readonly QueryRow[] = [], private readonly failInsert = false) {}

  // SQL callers select the row shape; the fixture supplies raw boundary records.
  async query<T extends QueryRow>(): Promise<readonly T[]> { return this.rows as readonly T[]; }
  async execute(sql: string, params?: readonly SQLInputValue[]) {
    this.executed.push({ sql, params });
    if (this.failInsert && sql.includes('INSERT INTO agent_blocklist')) {
      throw new Error('database unavailable');
    }
    return 0;
  }
  async beginTransaction() { this.beginCount += 1; }
  async commitTransaction() { this.commitCount += 1; }
  async rollbackTransaction() { this.rollbackCount += 1; }
}

function legacyFile(contents: unknown): { dir: string; file: string; original: string } {
  const dir = registeredMkdtemp('parallix-agent-block-import-');
  const file = path.join(dir, 'agents.local.json');
  const original = JSON.stringify(contents, null, 2);
  fs.writeFileSync(file, original);
  return { dir, file, original };
}

function remove(dir: string) { fs.rmSync(dir, { recursive: true, force: true }); }

test('legacy AgentBlock import dry run reports rows without persistence or source mutation', async () => {
  const { dir, file, original } = legacyFile({ blocklist: { codex: { blocked: true, until: '2030-01-01 00', reason: 'limit' } } });
  try {
    const db = new MockDatabase();
    const report = await new SqliteImporter(db).importLegacyBlocklist(file, { dryRun: true });

    assert.deepEqual(report.imported, ['codex']);
    assert.deepEqual(report.conflicts, []);
    assert.equal(db.beginCount, 0);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  } finally { remove(dir); }
});

test('legacy AgentBlock import is atomic and idempotent for a valid unchanged replay', async () => {
  const { dir, file } = legacyFile({ blocklist: { codex: { blocked: true, until: '2030-01-01 00', reason: 'limit' }, claude: true } });
  try {
    const firstDb = new MockDatabase();
    const first = await new SqliteImporter(firstDb).importLegacyBlocklist(file);
    assert.deepEqual(first.imported, ['codex', 'claude']);
    assert.equal(firstDb.beginCount, 1);
    assert.equal(firstDb.commitCount, 1);

    const replayDb = new MockDatabase([
      { agent: 'codex', blocked: 1, until: '2030-01-01 00', reason: 'limit' },
      { agent: 'claude', blocked: 1, until: '', reason: '' },
    ]);
    const replay = await new SqliteImporter(replayDb).importLegacyBlocklist(file);
    assert.deepEqual(replay.unchanged, ['codex', 'claude']);
    assert.equal(replayDb.executed.some(({ sql }) => sql.includes('agent_blocklist')), false);
  } finally { remove(dir); }
});

test('legacy AgentBlock import reports canonical conflicts and leaves the database untouched', async () => {
  const { dir, file } = legacyFile({ blocklist: { codex: { blocked: true, until: '2030-01-01 00', reason: 'limit' } } });
  try {
    const db = new MockDatabase([{ agent: 'codex', blocked: 1, until: '2030-01-02 00', reason: 'newer' }]);
    const report = await new SqliteImporter(db).importLegacyBlocklist(file);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0]?.canonical.reason, 'newer');
    assert.equal(db.beginCount, 0);
  } finally { remove(dir); }
});

test('legacy AgentBlock import rolls back a repository failure without a partial commit', async () => {
  const { dir, file } = legacyFile({ blocklist: { codex: true } });
  try {
    const db = new MockDatabase([], true);
    await assert.rejects(new SqliteImporter(db).importLegacyBlocklist(file), /rolled back/);
    assert.equal(db.beginCount, 1);
    assert.equal(db.commitCount, 0);
    assert.equal(db.rollbackCount, 1);
  } finally { remove(dir); }
});

test('legacy AgentBlock import fails clearly when configuration is missing', async () => {
  const db = new MockDatabase();
  await assert.rejects(
    new SqliteImporter(db).importLegacyBlocklist('/definitely-not-present/agents.local.json'),
    /Blocklist source not found/,
  );
});

test('legacy AgentBlock import keeps a sub-hour ISO expiry verbatim across replay (TASK-2871)', async () => {
  const until = '2099-11-23T09:48:00.000Z';
  const { dir, file } = legacyFile({ blocklist: { claude: { blocked: true, until, reason: 'typed: provider-unavailable' } } });
  try {
    const firstDb = new MockDatabase();
    const first = await new SqliteImporter(firstDb).importLegacyBlocklist(file);
    assert.deepEqual(first.imported, ['claude']);
    const insert = firstDb.executed.find(({ sql }) => sql.includes('INSERT INTO agent_blocklist'));
    assert.ok(insert?.params?.includes(until), 'the ISO instant is written without hourly rounding');

    const replayDb = new MockDatabase([{ agent: 'claude', blocked: 1, until, reason: 'typed: provider-unavailable' }]);
    assert.deepEqual((await new SqliteImporter(replayDb).importLegacyBlocklist(file)).unchanged, ['claude']);
  } finally { remove(dir); }
});
