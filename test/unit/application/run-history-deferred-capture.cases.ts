import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { runHistoryRoot, type openRunCapture } from '../../../src/adapters/filesystem/run-history-store.js';
import { getRun, listRuns, searchRuns, showRun } from '../../../src/application/run-history.js';
import { scrubCredentials } from '../../../src/application/recovery-evidence.js';

export function deferredCaptureCases(
  open: (_checkout: string, _options?: Partial<Parameters<typeof openRunCapture>[0]>) => ReturnType<typeof openRunCapture>,
  scope: (_checkout: string) => Parameters<typeof listRuns>[0],
): void {
  test('deferred capture keeps bounded early output when published and discards refused output (px-0097.10)', () => {
    const worktree = mkdtemp('px-runs-deferred-');
    const settings = { deferUntilExecution: true, segmentBytes: 64, maxStreamBytes: 256, redactor: scrubCredentials };
    const refused = open(worktree, settings);
    refused.write('stdout', Buffer.from('refused output\n'));
    refused.finish({ exitCode: 70, signal: null });
    assert.equal(fs.existsSync(refused.dir), false);

    const admitted = open(worktree, settings);
    const s = scope(worktree);
    admitted.write('stdout', Buffer.from(`OPENING MARKER\n${'x'.repeat(500)}\n`));
    admitted.write('stderr', Buffer.from('token: sk-abcdefghij'));
    assert.deepEqual(listRuns(s), []);
    admitted.observeExecution(42, null);
    admitted.write('stderr', Buffer.from('klmnopqrstuvwxyz0123\n'));
    const record = admitted.finish({ exitCode: 0, signal: null });
    assert.equal(showRun(s, { runId: admitted.runId, stream: 'stdout', offset: 0, length: 14 }).text, 'OPENING MARKER');
    assert.equal(searchRuns(s, { pattern: '<redacted-key>' }).totalHits, 1);
    assert.equal(searchRuns(s, { pattern: 'refused output' }).totalHits, 0);
    assert.ok(record.streams.stdout.retainedBytes <= 256);
    assert.ok(record.streams.stdout.omitted.length > 0);
    assert.deepEqual(fs.readdirSync(runHistoryRoot(worktree)).sort(), ['.gitignore', 'task-9']);
  });

  test('deferred capture reports history setup and write failures without losing the terminal outcome (px-0097.10 F19)', () => {
    const worktree = mkdtemp('px-runs-deferred-io-');
    const root = runHistoryRoot(worktree);
    fs.mkdirSync(path.dirname(root), { recursive: true });
    fs.writeFileSync(root, 'history root is occupied');
    assert.throws(() => open(worktree, { deferUntilExecution: true }), { code: 'EEXIST' });
    fs.unlinkSync(root);
    const failures: unknown[] = [];
    const capture = open(worktree, { deferUntilExecution: true, onStorageError: error => failures.push(error) });
    capture.observeExecution(42, null);
    fs.writeFileSync(path.join(capture.dir, 'stdout'), 'stream directory is occupied');
    capture.write('stdout', Buffer.from('real output\n'));
    capture.write('stderr', Buffer.from('storage already failed\n'));
    const result = capture.finish({ exitCode: 23, signal: null,
      sources: [{ kind: 'terminal-bytes', path: 'stdout', covers: 'fixture output', complete: true }] });
    assert.equal(failures.length, 1);
    assert.equal(result.exitCode, 23);
    assert.equal(result.sources[0].complete, false);
    assert.match(result.omissions[0], /storage failed/);
    assert.equal(getRun(scope(worktree), capture.runId).run?.state, 'exited');
  });

  test('ordinary capture reclaims dead stages and keeps live, unknown and published runs (px-0097.10 F20)', t => {
    const worktree = mkdtemp('px-runs-stage-owner-');
    const retained = open(worktree);
    retained.finish({ exitCode: 0, signal: null });
    const root = runHistoryRoot(worktree);
    const supervisorLiveness = {
      identity: (pid: number) => ({ pid, startId: 'live-supervisor' }),
      alive: ({ startId }: { startId: string | null }) => startId === 'dead-supervisor' ? false : startId ? true : null,
    };
    const live = open(worktree, { deferUntilExecution: true, supervisorLiveness });
    t.after(() => live.finish({ exitCode: 0, signal: null }));
    live.write('stdout', Buffer.from('live output\n'));
    const liveStage = fs.readdirSync(root).find(name => name.startsWith(`.pending-${process.pid}.`));
    assert.ok(liveStage);
    const dead = path.join(root, `.pending-${process.pid}.${Buffer.from('dead-supervisor').toString('base64url')}.fixture`);
    const unknown = path.join(root, '.pending-12345..fixture');
    fs.mkdirSync(dead);
    fs.mkdirSync(unknown);
    open(worktree, { supervisorLiveness }).finish({ exitCode: 0, signal: null });
    assert.equal(fs.existsSync(dead), false);
    assert.equal(fs.existsSync(path.join(root, liveStage)), true);
    assert.equal(fs.existsSync(unknown), true);
    assert.equal(fs.existsSync(retained.dir), true);
    live.observeExecution(42, null);
    assert.equal(showRun(scope(worktree), { runId: live.runId, stream: 'stdout', offset: 0, length: 12 }).text, 'live output\n');
  });
}
