// The lifecycle bundle routes node:sqlite through this file. Keep the real
// driver, migrations, locking and transactions. Constrain the file at open,
// before a wrong home could create or write an operator database.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync as Sqlite } from 'node:sqlite';

export function checkWorkflowDatabasePath(home: string, file: string) {
  assert.equal(file, path.join(home, path.basename(file)), 'SQLite path outside workflow fixture');
  assert.equal(fs.realpathSync(home), home, 'Workflow database directory redirected');
  assert.ok(file.endsWith('.db'), 'Expected a workflow database file');
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const stat = fs.lstatSync(file + suffix, { throwIfNoEntry: false });
    if (stat) { assert.ok(stat.isFile() && stat.nlink === 1, 'Linked workflow database or journal'); }
  }
}

export const DatabaseSync = new Proxy(Sqlite, {
  construct(target, args) {
    const [file] = args;
    if (file !== ':memory:') {
      const home = process.env.PARALLIX_TEST_DATABASE_HOME;
      assert.ok(home && home === process.env.PARALLIX_HOME, 'Missing or changed workflow database home');
      assert.equal(typeof file, 'string');
      checkWorkflowDatabasePath(home, file);
    }
    return Reflect.construct(target, args);
  },
});

// After all actors stop, also inspect stores created by secondary adapters.
// Some refused commands legitimately finish before creating any database.
export function checkWorkflowDatabases(home: string) {
  for (const name of fs.readdirSync(home).filter(entry => entry.endsWith('.db'))) {
    const file = path.join(home, name);
    checkWorkflowDatabasePath(home, file);
    const db = new Sqlite(file, { readOnly: true });
    try {
      const integrity = db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check);
      assert.deepEqual(integrity, ['ok'], name + ' failed SQLite integrity_check');
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [], name + ' has broken references');
    } finally { db.close(); }
  }
}
