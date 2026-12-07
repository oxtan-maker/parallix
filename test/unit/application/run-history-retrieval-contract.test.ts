import { observeProviderExecution, observeRepositoryProviderExecution, projectExecutionMetrics } from '../../../src/application/projections/provider-execution.js';
/**
 * Agent-run history capture and bounded retrieval contract (TASK-2643).
 *
 * The writer (src/adapters/filesystem/run-history-store.ts) and the
 * application reader (src/application/run-history.ts) are exercised together
 * over an isolated temporary worktree, because the contract is what a later
 * agent can retrieve from what an earlier run wrote.
 */
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionId } from '../../../src/domain/mission.js';
import { makeCard, makeProjection } from '../../fixtures/board-projection.js';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { agentRunId, agentRunIdentity } from '../../../src/domain/agent-run.js';
import { createRunHistoryStore, correlateRunOperation, missionRunsDir, openRunCapture, preserveWorktreeRunHistory, runHistoryFileSystem, runHistoryRoot } from '../../../src/adapters/filesystem/run-history-store.js';
import { getRun, listRuns, searchRuns, showRun, stripTerminalControl } from '../../../src/application/run-history.js';
import { MAX_RUN_SEARCH_HITS, MAX_RUN_SHOW_BYTES, MAX_RUNS_PER_MISSION, parseRunHistoryRef } from '../../../src/application/run-history-types.js';
import { scrubCredentials } from '../../../src/application/recovery-evidence.js';
import { createMissionTerminalService } from '../../../src/application/mission-terminal.js';
import { deferredCaptureCases } from './run-history-deferred-capture.cases.js';
import { launchIdentityCases } from './run-history-launch-identity.cases.js';
import type { MissionHistoryError, MissionTerminalHostPort, MissionTerminalSessionsResult } from '../../../src/application/ports/mission-terminal.js';

let clock = 1_790_000_000_000;

function open(worktree: string, options: Partial<Parameters<typeof openRunCapture>[0]> = {}, missionId = 'task-9') {
  clock += 1000;
  const identity = agentRunIdentity({ repositoryId: 'abc123', missionId, role: 'execute', family: 'codex', attempt: 1, startedAtMs: clock });
  const at = clock;
  return openRunCapture({ worktree, identity, runId: agentRunId(identity), terminalHost: 'pipe', now: () => new Date(at), ...options });
}

function scope(worktree: string, missionId = 'task-9', isAlive = (_pid: number) => true) {
  return { runsDir: missionRunsDir(worktree, missionId), fs: runHistoryFileSystem, isAlive };
}

test('overflow keeps the start and the end of the run and reports the dropped middle (TASK-2643)', () => {
  const worktree = mkdtemp('px-runs-overflow-');
  const capture = open(worktree, { segmentBytes: 1024, maxStreamBytes: 4096 });
  capture.write('stdout', Buffer.from('BEGIN-MARKER\n'));
  for (let i = 0; i < 40; i += 1) { capture.write('stdout', Buffer.from(`${String(i).padStart(4, '0')}${'.'.repeat(251)}\n`)); }
  capture.write('stdout', Buffer.from('FINAL-FAILURE E401\n'));
  const record = capture.finish({ exitCode: 1, signal: null });
  const stdout = record.streams.stdout;
  assert.equal(stdout.bytes, 13 + 40 * 256 + 19);
  assert.ok(stdout.retainedBytes <= 4096 && stdout.omitted.length === 1, 'one merged omitted range');
  const s = scope(worktree);
  assert.equal(searchRuns(s, { pattern: 'BEGIN-MARKER' }).totalHits, 1, 'the first segment is kept');
  const tail = searchRuns(s, { pattern: 'FINAL-FAILURE' });
  assert.equal(tail.totalHits, 1);
  assert.equal(tail.hits[0].offset, stdout.bytes - 19, 'offsets index the whole stream, not the retained bytes');
  assert.ok(tail.coverage.some(line => /omitted byte ranges/.test(line)));
  const dropped = showRun(s, { runId: record.runId, stream: 'stdout', offset: stdout.omitted[0].from + 10, length: 20 });
  assert.equal(dropped.ok, false);
  assert.equal(dropped.error, 'truncated');
  const exact = showRun(s, parseRunHistoryRef(tail.hits[0].ref)!);
  assert.equal(exact.text, 'FINAL-FAILURE', 'the reference names exactly the matched bytes');
});

test('alternate-screen and redraw output is searchable and cited at its raw byte offset (TASK-2643)', () => {
  const worktree = mkdtemp('px-runs-ansi-');
  const capture = open(worktree);
  const raw = 'progress 10%\r\x1b[2Kprogress 99%\r\n\x1b[?1049h\x1b[1;1H\x1b[31mtool failed: ENOENT ./scripts/x.sh\x1b[0m\x1b[?1049l\n';
  capture.write('stdout', Buffer.from(raw));
  const record = capture.finish({ exitCode: 1, signal: null });
  const result = searchRuns(scope(worktree), { pattern: 'failed: ENOENT' });
  assert.equal(result.totalHits, 1);
  assert.equal(result.hits[0].offset, Buffer.byteLength(raw.slice(0, raw.indexOf('failed'))));
  assert.doesNotMatch(result.hits[0].preview, /\x1b/, 'previews never carry terminal control');
  assert.equal(stripTerminalControl('\x1b]0;title\x07a\x1b[1mb\x1b[0m\r\n'), 'ab\n');
  assert.ok(record.sources.length === 0 && result.coverage.some(line => /stdout: \d+ of \d+ bytes retained/.test(line)));
});

test('configured redaction scrubs a credential split across chunks and is disclosed (TASK-2643)', () => {
  const worktree = mkdtemp('px-runs-redact-');
  const capture = open(worktree, { redactor: scrubCredentials });
  capture.write('stdout', Buffer.from('token: sk-abcdefghij'));
  capture.write('stdout', Buffer.from('klmnopqrstuvwxyz0123\nnext line\n'));
  const record = capture.finish({ exitCode: 0, signal: null });
  assert.equal(record.redacted, true);
  const s = scope(worktree);
  assert.equal(searchRuns(s, { pattern: 'sk-abcdefghij' }).totalHits, 0);
  assert.equal(searchRuns(s, { pattern: '<redacted-key>' }).totalHits, 1);
  assert.ok(getRun(s, record.runId).run!.coverage.some(line => /redaction ran/.test(line)));
});

deferredCaptureCases(open, scope);

test('a run whose supervisor died reads as interrupted and keeps the bytes it wrote (TASK-2643)', () => {
  const worktree = mkdtemp('px-runs-interrupted-');
  const capture = open(worktree, { supervisorPid: 4242, segmentBytes: 64, maxStreamBytes: 4096 });
  capture.write('stdout', Buffer.from(`${'x'.repeat(100)}\npartial failure before crash\n`));
  // No finish(): the harness was killed mid-run.
  const [run] = listRuns(scope(worktree, 'task-9', pid => pid !== 4242));
  assert.equal(run.state, 'interrupted');
  assert.ok(run.coverage.some(line => /interrupted/.test(line)));
  assert.equal(searchRuns(scope(worktree, 'task-9', () => false), { pattern: 'partial failure' }).totalHits, 1);
  assert.equal(listRuns(scope(worktree))[0].state, 'running', 'a live supervisor means the run is still live');
});

test('retrieval is confined to one Mission and refuses traversal or malformed records (TASK-2643)', () => {
  const worktree = mkdtemp('px-runs-scope-');
  const mine = open(worktree);
  mine.write('stdout', Buffer.from('mine\n'));
  mine.finish({ exitCode: 0, signal: null });
  const theirs = open(worktree, {}, 'task-10');
  theirs.write('stdout', Buffer.from('SECRET-OF-OTHER-MISSION\n'));
  const theirRecord = theirs.finish({ exitCode: 0, signal: null });
  const s = scope(worktree);
  assert.equal(searchRuns(s, { pattern: 'SECRET-OF-OTHER-MISSION' }).totalHits, 0);
  assert.equal(getRun(s, theirRecord.runId).error, 'missing', 'another Mission run id does not resolve here');
  assert.equal(getRun(s, '../task-10').error, 'access-denied');
  const bad = path.join(missionRunsDir(worktree, 'task-9'), 'execute-codex-a1-zzz');
  fs.mkdirSync(bad, { recursive: true });
  fs.writeFileSync(path.join(bad, 'run.json'), '{not json');
  assert.equal(getRun(s, 'execute-codex-a1-zzz').error, 'malformed');
  assert.equal(fs.readFileSync(path.join(runHistoryRoot(worktree), '.gitignore'), 'utf8'), '*\n', 'history never dirties the tree');
});

test('search and show stay bounded (TASK-2643)', () => {
  const worktree = mkdtemp('px-runs-bounds-');
  const capture = open(worktree);
  capture.write('stdout', Buffer.from('hit\n'.repeat(100) + 'y'.repeat(MAX_RUN_SHOW_BYTES * 2)));
  const record = capture.finish({ exitCode: 0, signal: null });
  const s = scope(worktree);
  const result = searchRuns(s, { pattern: 'hit', maxHits: 1000 });
  assert.equal(result.totalHits, 100);
  assert.equal(result.hits.length, MAX_RUN_SEARCH_HITS);
  const shown = showRun(s, { runId: record.runId, stream: 'stdout', offset: 0, length: MAX_RUN_SHOW_BYTES * 3 });
  assert.equal(shown.clamped, true);
  assert.ok(Buffer.byteLength(shown.text!) <= MAX_RUN_SHOW_BYTES);
});

test('retention keeps at most the TASK-2642 record budget per Mission, oldest retired first (TASK-2643)', () => {
  const worktree = mkdtemp('px-runs-retention-');
  const runsDir = missionRunsDir(worktree, 'task-9');
  for (let i = 0; i < MAX_RUNS_PER_MISSION; i += 1) {
    const dir = path.join(runsDir, `execute-codex-a1-old${i}`);
    fs.mkdirSync(dir, { recursive: true });
    const when = new Date(clock - (MAX_RUNS_PER_MISSION - i) * 1000);
    fs.utimesSync(dir, when, when);
  }
  open(worktree).finish({ exitCode: 0, signal: null });
  const remaining = runHistoryFileSystem.listDirs(runsDir);
  assert.equal(remaining.length, MAX_RUNS_PER_MISSION);
  assert.equal(remaining.includes('execute-codex-a1-old0'), false, 'the oldest run is retired');
});

test('deferred opens reclaim abandoned captures and preserve live stages and confirmed runs (px-0097.07 F40)', t => {
  const worktree = mkdtemp('px-pending-run-retention-');
  const root = runHistoryRoot(worktree);
  const deadPid = 2_000_000_001;
  const supervisorLiveness = {
    identity: (pid: number) => ({ pid, startId: String(pid) }),
    alive: ({ pid, startId }) => pid !== deadPid && startId === String(pid),
  } satisfies NonNullable<Parameters<typeof openRunCapture>[0]['supervisorLiveness']>;
  const confirmed = open(worktree).finish({ exitCode: 0, signal: null });
  const settings = { deferUntilExecution: true, supervisorLiveness };
  const live = open(worktree, settings);
  t.after(() => live.discard());
  live.write('stdout', Buffer.from('live output'));
  const abandonedSettings = { ...settings, supervisorPid: deadPid };
  for (let attempt = 0; attempt < 3; attempt++) {
    open(worktree, abandonedSettings).write('stdout', Buffer.from('abandoned output'));
    assert.equal(fs.readdirSync(root).filter(name => name.startsWith(`.pending-${deadPid}.`)).length, 1);
    assert.equal(fs.readdirSync(root).filter(name => name.startsWith(`.pending-${process.pid}.`)).length, 1);
    assert.deepEqual(listRuns(scope(worktree)).map(run => run.record.runId), [confirmed.runId]);
  }
  open(worktree, settings).discard();
  assert.equal(fs.readdirSync(root).some(name => name.startsWith(`.pending-${deadPid}.`)), false);
});

function hostDouble(sessions: MissionTerminalSessionsResult = { ok: true, sessions: null }) {
  const calls: string[] = [];
  const host: MissionTerminalHostPort & { result: MissionTerminalSessionsResult } = {
    result: sessions,
    sessions() { return this.result; },
    capture(_identity, session, window) { calls.push(`capture ${session}:${window ?? 'console'}`); return { ok: true, output: 'live pane text\n' }; },
    attach(_identity, session, readOnly) { calls.push(`attach ${session} ${readOnly}`); return 0; },
    close(_identity, session) { calls.push(`close ${session}`); },
    retire(_identity, session) { calls.push(`retire ${session}`); },
  };
  return { host, calls };
}

function service(repositoryRoot: string, options: { host?: MissionTerminalHostPort; worktree?: string | null; repositoryKey?: string; isAlive?: (_pid: number) => boolean; renderer?: { render: (_family: string, _text: string) => string }; fs?: typeof runHistoryFileSystem; executionAlive?: (_execution: { pid: number; processIdentity: string | null }) => boolean | null } = {}) {
  const store = createRunHistoryStore({ repositoryRoot, repositoryKey: options.repositoryKey ?? 'abc123', resolveWorktree: () => options.worktree ?? null });
  return createMissionTerminalService({
    repositoryId: options.repositoryKey ?? 'abc123', host: options.host ?? hostDouble().host,
    store: { ...store, ...(options.fs ? { fs: options.fs } : {}), isAlive: options.isAlive ?? (() => true), executionAlive: options.executionAlive },
    ...(options.renderer ? { renderer: options.renderer } : {}),
  });
}

function ok<T>(value: T): Exclude<T, MissionHistoryError> {
  assert.notEqual((value as { ok?: unknown }).ok, false, (value as { detail?: string }).detail ?? 'history operation failed');
  return value as Exclude<T, MissionHistoryError>;
}

launchIdentityCases({ open, service });

/** A run exactly as a pre-TASK-2749 release wrote it: token-named directory and record. */
function legacyRun(checkout: string, token: string, text: string, repositoryKey = 'abc123'): string {
  const capture = open(checkout, {}, 'task-legacy');
  capture.write('stdout', Buffer.from(text));
  const record = capture.finish({ exitCode: 3, signal: null });
  const from = path.join(missionRunsDir(checkout, 'task-legacy'), record.runId);
  const to = path.join(runHistoryRoot(checkout), token, record.runId);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  fs.writeFileSync(path.join(to, 'run.json'), JSON.stringify({ ...record, repositoryId: undefined, missionId: token, repositoryKey }));
  return record.runId;
}

test('history is resolved by repository and lossless Mission id, survives worktree loss and attributes legacy records (TASK-2749)', () => {
  const repository = mkdtemp('px-history-repo-');
  const otherRepository = mkdtemp('px-history-other-repo-');
  const worktree = mkdtemp('px-history-worktree-');
  try {
    const current = open(worktree, {}, 'task-2622.18');
    current.write('stdout', Buffer.from('CURRENT-RUN\n'));
    current.finish({ exitCode: 0, signal: null });
    assert.equal(fs.existsSync(path.join(missionRunsDir(worktree, 'task-2622.18'))), true, 'the canonical id names the store directory');
    // Simulate a worktree-local store from an earlier release, then a repository-wide one.
    const legacyId = legacyRun(worktree, 'task-2622_18', 'LEGACY-WORKTREE-RUN\n');
    const foreignId = legacyRun(worktree, 'task-2622_18', 'FOREIGN-REPOSITORY-RUN\n', 'zzz999');
    const otherMission = open(repository, {}, 'task-2622-18');
    otherMission.write('stdout', Buffer.from('HYPHENATED-MISSION\n'));
    otherMission.finish({ exitCode: 0, signal: null });
    const elsewhere = open(otherRepository, {}, 'task-2622.18');
    elsewhere.write('stdout', Buffer.from('OTHER-REPOSITORY\n'));
    elsewhere.finish({ exitCode: 0, signal: null });

    const withWorktree = service(repository, { worktree });
    const before = ok(withWorktree.overview('TASK-2622.18'));
    assert.equal(before.missionId, 'task-2622.18', 'an accepted uppercase alias normalizes at the boundary');
    const runIds = before.operations.map(entry => entry.runId);
    assert.ok(runIds.includes(legacyId) && !runIds.includes(foreignId), 'legacy token records attribute; another repository record does not');
    assert.ok(before.unattributed.some(line => line.startsWith(foreignId) && /repository/.test(line)), 'unattributable records are reported');
    assert.equal(ok(withWorktree.search('task-2622.18', { pattern: 'HYPHENATED-MISSION' })).totalHits, 0, 'task-2622-18 is another Mission');
    assert.equal(ok(withWorktree.search('task-2622.18', { pattern: 'OTHER-REPOSITORY' })).totalHits, 0, 'another repository never resolves');
    assert.equal(ok(withWorktree.search('task-2622-18', { pattern: 'HYPHENATED-MISSION' })).totalHits, 1);

    // Cleanup preserves the worktree store into the repository before removal.
    const moved = preserveWorktreeRunHistory(worktree, repository, { repositoryKey: 'abc123', missionId: 'task-2622.18' });
    assert.ok(moved.includes(legacyId) && !moved.includes(foreignId));
    fs.rmSync(worktree, { recursive: true, force: true });
    const after = ok(service(repository, { worktree: null }).overview('task-2622.18'));
    assert.ok(after.operations.some(entry => entry.runId === legacyId), 'the legacy transcript survives worktree removal');
    assert.equal(ok(service(repository).search('task-2622.18', { pattern: 'LEGACY-WORKTREE-RUN' })).totalHits, 1);
    for (const invalid of ['task-2622_18', '../task-1', 'task-1:2', '']) {
      assert.equal((service(repository).overview(invalid) as { error?: string }).error, 'invalid');
    }
  } finally {
    for (const dir of [repository, otherRepository, worktree]) { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('history pages are bounded, line-aligned, incremental and report retention gaps (TASK-2749)', () => {
  const repository = mkdtemp('px-history-pages-');
  try {
    const capture = open(repository, { segmentBytes: 1024, maxStreamBytes: 4096, supervisorPid: 7 }, 'task-9');
    capture.write('stdout', Buffer.from('FIRST-LINE\n'));
    for (let i = 0; i < 40; i += 1) { capture.write('stdout', Buffer.from(`${String(i).padStart(4, '0')}${'.'.repeat(59)}\n`)); }
    let reads = 0;
    const counted = { ...runHistoryFileSystem, readBytes: (target: string, offset: number, length: number) => { reads += 1; return runHistoryFileSystem.readBytes(target, offset, length); } };
    const history = service(repository, { fs: counted, isAlive: pid => pid === 7 });
    const runId = ok(history.overview('task-9')).operations[0].runId;
    const tail = ok(history.page('task-9', { runId, stream: 'stdout', limit: 200 }));
    assert.equal(tail.running, true);
    assert.equal(tail.atEnd, true);
    assert.match(tail.text, /^0\d{3}\.+\n/, 'an earlier-history page starts on a whole line');
    assert.ok(tail.to - tail.from <= 200 && reads <= 2, 'a page reads only the segments it touches');
    capture.write('stdout', Buffer.from('ARRIVING-OUTPUT\npartial'));
    const next = ok(history.page('task-9', { runId, stream: 'stdout', after: tail.to }));
    assert.equal(next.text, 'ARRIVING-OUTPUT\n', 'incremental pages end on a line break; the partial line follows later');
    capture.write('stdout', Buffer.from(' line done\nLAST-LINE\n'));
    const record = capture.finish({ exitCode: 2, signal: null });
    const rest = ok(history.page('task-9', { runId, stream: 'stdout', after: next.to }));
    assert.equal(rest.text, 'partial line done\nLAST-LINE\n');
    assert.equal(rest.atEnd, true);
    assert.equal(rest.running, false);
    // Walk back to the start: the dropped middle is a reported gap, never silently joined.
    let page = tail;
    const seen: Array<{ from: number; to: number }> = [];
    while (page.hasEarlier) { page = ok(history.page('task-9', { runId, stream: 'stdout', before: page.from, limit: 900 })); seen.push(...page.gaps); }
    assert.match(page.text, /^FIRST-LINE\n/);
    assert.deepEqual(seen.find(gap => gap.from === record.streams.stdout.omitted[0].from), record.streams.stdout.omitted[0]);
    assert.equal((history.page('task-9', { runId: '../../etc', stream: 'stdout' }) as { error?: string }).error, 'invalid');
    assert.equal((history.page('task-9', { runId: 'execute-codex-a1-none', stream: 'stdout' }) as { error?: string }).error, 'missing');
  } finally { fs.rmSync(repository, { recursive: true, force: true }); }
});

test('paging a discovered attributed run does not enumerate retained locations or sibling runs again (PX-0058.02)', () => {
  const repository = mkdtemp('px-history-direct-page-');
  try {
    const sibling = open(repository, {}, 'task-9');
    sibling.write('stdout', Buffer.from('SIBLING-RUN\n'));
    const siblingRecord = sibling.finish({ exitCode: 0, signal: null });
    const target = open(repository, {}, 'task-9');
    target.write('stdout', Buffer.from('TARGET-RUN\n'));
    const targetRecord = target.finish({ exitCode: 0, signal: null });
    const base = createRunHistoryStore({ repositoryRoot: repository, repositoryKey: 'abc123' });
    let locationReads = 0;
    let directoryReads = 0;
    let siblingMetadataReads = 0;
    const countedFs = {
      ...base.fs,
      listDirs(targetPath: string) { directoryReads += 1; return base.fs.listDirs(targetPath); },
      readText(targetPath: string) {
        if (targetPath.includes(`/${siblingRecord.runId}/`)) { siblingMetadataReads += 1; }
        return base.fs.readText(targetPath);
      },
    };
    const terminal = createMissionTerminalService({ repositoryId: 'abc123', host: hostDouble().host, store: {
      ...base,
      fs: countedFs,
      locations(identity) { locationReads += 1; return base.locations(identity); },
    } });

    assert.ok(ok(terminal.overview('task-9')).operations.some(operation => operation.runId === targetRecord.runId));
    locationReads = 0;
    directoryReads = 0;
    siblingMetadataReads = 0;

    const page = ok(terminal.page('task-9', { runId: targetRecord.runId, stream: 'stdout', after: 0 }));
    assert.equal(page.text, 'TARGET-RUN\n');
    assert.deepEqual(
      { locationReads, directoryReads, siblingMetadataReads },
      { locationReads: 0, directoryReads: 0, siblingMetadataReads: 0 },
      'a known attributed run is validated and paged directly',
    );

    const recordFile = path.join(target.dir, 'run.json');
    fs.writeFileSync(recordFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(recordFile, 'utf8')), missionId: 'task-foreign' }));
    const replaced = terminal.page('task-9', { runId: targetRecord.runId, stream: 'stdout', after: 0 });
    assert.equal(replaced.ok, false);
    if (replaced.ok === false) { assert.equal(replaced.error, 'missing'); }
    assert.ok(locationReads > 0 && directoryReads > 0, 'a replaced record invalidates its cached attribution and permits one bounded rediscovery');
  } finally { fs.rmSync(repository, { recursive: true, force: true }); }
});

test('typed view states keep retained history through probe failures, pipe execution and restart (TASK-2749)', () => {
  const repository = mkdtemp('px-history-states-');
  try {
    const { host, calls } = hostDouble();
    const history = service(repository, { host });
    assert.equal(ok(history.overview('task-9')).state, 'missing');
    const pipe = open(repository, { supervisorPid: 99 }, 'task-9');
    pipe.write('stdout', Buffer.from('PIPE-OUTPUT\n'));
    assert.equal(ok(history.overview('task-9')).state, 'current-capture');
    pipe.finish({ exitCode: 0, signal: null });
    host.result = { ok: true, sessions: { owned: 'native', others: [], operations: [] } };
    assert.equal(ok(history.overview('task-9')).state, 'idle-console');
    assert.deepEqual(history.live('task-9'), { kind: 'idle-console', output: 'live pane text\n' });
    host.result = { ok: true, sessions: null };
    const hosted = open(repository, { terminalHost: 'tmux', tmuxSocketPath: '/private/socket' }, 'task-9');
    hosted.write('stdout', Buffer.from('HOSTED-OUTPUT\n'));
    assert.equal(ok(history.overview('task-9')).state, 'starting', 'an open hosted record before its window exists');
    host.result = { ok: true, sessions: { owned: 'native', others: [], operations: [{ name: 'execute-codex-a1-x-s0-1', started: false }] } };
    assert.equal(ok(history.overview('task-9')).state, 'starting');
    const hostedRunId = path.basename(hosted.dir);
    host.result = { ok: true, sessions: { owned: 'native', others: [], operations: [{ name: 'execute-codex-a1-x-s0-1', started: true, runId: hostedRunId }] } };
    const live = ok(history.overview('task-9'));
    assert.deepEqual([live.state, live.probe], ['live-operation', { kind: 'live', operation: 'execute-codex-a1-x-s0-1', runId: hostedRunId, execution: null }]);
    assert.equal(JSON.stringify(live).includes('native') || JSON.stringify(live).includes('/private/socket'), false, 'no native handle reaches the view');
    assert.deepEqual(history.live('task-9'), { kind: 'live-operation', operation: 'execute-codex-a1-x-s0-1', runId: hostedRunId, output: 'live pane text\n' });
    host.result = { ok: false, reason: 'timeout', detail: 'tmux did not answer within 1000 ms' };
    const timedOut = ok(history.overview('task-9'));
    assert.equal(timedOut.state, 'probe-timeout');
    assert.equal(timedOut.operations.length, 2, 'a timed-out probe never wipes retained history');
    host.result = { ok: false, reason: 'failed', detail: 'tmux probe failed' };
    const failed = ok(history.overview('task-9'));
    assert.equal(failed.state, 'probe-failed');
    assert.equal(failed.operations.length, 2, 'a failed probe never wipes retained history');
    host.result = { ok: false, reason: 'host-missing', detail: 'tmux is not installed' };
    assert.equal(ok(history.overview('task-9')).state, 'probe-failed', 'missing tmux is not reported as absence');
    assert.throws(() => history.attach('task-9', { readOnly: true }), /Cannot attach/);
    host.result = { ok: true, sessions: { owned: null, others: ['stranger'], operations: [] } };
    assert.equal(ok(history.overview('task-9')).state, 'ambiguous');
    assert.throws(() => history.attach('task-9', { readOnly: false }), /Ambiguous mission terminal/);
    assert.throws(() => history.close('task-9'), /Ambiguous mission terminal/);
    assert.throws(() => history.retire('task-9'), /Ambiguous mission terminal/);
    assert.deepEqual(calls.filter(call => !call.startsWith('capture')), [], 'ambiguous sessions are never attached, closed or retired');
    host.result = { ok: true, sessions: null };
    // Host restart: a new service over the same repository, the hosted supervisor gone.
    const restarted = service(repository, { host, isAlive: pid => pid !== process.pid });
    const afterRestart = ok(restarted.overview('task-9'));
    assert.equal(afterRestart.state, 'ended');
    assert.equal(afterRestart.operations[0].state, 'interrupted', 'an unfinished capture is reported interrupted, with its bytes');
    assert.equal(ok(restarted.search('task-9', { pattern: 'HOSTED-OUTPUT' })).totalHits, 1);
    assert.throws(() => restarted.attach('task-9', { readOnly: true }), /Nothing to attach.*px history task-9 list/);
    assert.ok(afterRestart.notices.some(line => /at most \d+ operations/.test(line)), 'retention limits are explicit');
  } finally { fs.rmSync(repository, { recursive: true, force: true }); }
});

test('mission search is literal by default, bounded by a scan budget, and renders provider streams (TASK-2661, TASK-2749)', () => {
  const repository = mkdtemp('px-history-search-');
  try {
    for (let i = 0; i < 3; i += 1) {
      const capture = open(repository, {}, 'task-9');
      capture.write('stdout', Buffer.from(`needle ${i}\n${'x'.repeat(4000)}\n`));
      capture.finish({ exitCode: 0, signal: null });
    }
    const history = service(repository);
    assert.equal(ok(history.search('task-9', { pattern: 'needle' })).totalHits, 3);
    assert.equal(ok(history.search('task-9', { pattern: 'n.edle' })).totalHits, 0, 'patterns are literal unless the CLI asks for a regex');
    const limited = searchRuns(scope(repository), { pattern: 'needle', maxScanBytes: 5000 });
    assert.equal(limited.scanLimited, true);
    assert.equal(limited.totalHits, 1, 'the newest run is scanned first and the budget stops the rest');
    assert.ok(limited.coverage.some(line => /scan budget/.test(line)));
    const rendered: string[] = [];
    const claude = open(repository, { identity: agentRunIdentity({ repositoryId: 'abc123', missionId: 'task-9', role: 'review', family: 'claude', attempt: 1, startedAtMs: clock + 5000 }) });
    claude.write('stdout', Buffer.from('{"message":"final progress"}\n'));
    claude.finish({ exitCode: 0, signal: null });
    const renderedHistory = service(repository, { renderer: { render: (_family, text) => { rendered.push(text); return 'readable Claude progress'; } } });
    const runId = ok(renderedHistory.overview('task-9')).operations[0].runId;
    assert.equal(ok(renderedHistory.page('task-9', { runId, stream: 'stdout' })).text, 'readable Claude progress');
    assert.deepEqual(rendered, ['{"message":"final progress"}\n']);
    // Opencode JSON output is rendered like Claude's; codex and pi output stays plain (px-0104).
    for (const [offset, family] of [[6000, 'opencode'], [7000, 'codex'], [8000, 'pi']] as const) {
      const run = open(repository, { identity: agentRunIdentity({ repositoryId: 'abc123', missionId: 'task-9', role: 'review', family, attempt: 1, startedAtMs: clock + offset }) });
      run.write('stdout', Buffer.from(`{"type":"text","part":{"text":"${family}"}}\n`));
      run.finish({ exitCode: 0, signal: null });
    }
    const families = service(repository, { renderer: { render: (family, _text) => `readable ${family}` } });
    const texts = ok(families.overview('task-9')).operations.slice(0, 3)
      .map(operation => ok(families.page('task-9', { runId: operation.runId, stream: 'stdout' })).text).sort();
    assert.deepEqual(texts, ['readable opencode', '{"type":"text","part":{"text":"codex"}}\n', '{"type":"text","part":{"text":"pi"}}\n'].sort());
  } finally { fs.rmSync(repository, { recursive: true, force: true }); }
});


test('agent execution observation correlates to its run, independently of coordinator and capture liveness (TASK-2749)', () => {
  const repository = mkdtemp('px-run-observation-');
  const capture = open(repository, { supervisorPid: 7 });
  const terminal = hostDouble({ ok: true, sessions: { owned: 'task-9', others: [], operations: [
    { name: 'native-window', started: true, runId: capture.runId, execution: true },
  ] } });
  const view = () => ok(service(repository, { host: terminal.host }).overview('task-9'));
  assert.equal(view().operations[0].execution, 'live', 'a confirmed terminal command identifies this exact invocation');
  terminal.host.result = { ok: true, sessions: { owned: 'task-9', others: [], operations: [
    { name: 'first-other-window', started: true, runId: 'execute-codex-a1-other', execution: true },
    { name: 'native-window', started: true, runId: capture.runId, execution: false },
  ] } };
  assert.equal(view().operations[0].execution, 'stopped', 'all terminal windows correlate independently, including a stopped command behind a live one');
  terminal.host.result = { ok: true, sessions: { owned: 'task-9', others: [], operations: [
    { name: 'other-window', started: true, runId: 'execute-codex-a1-other', execution: true },
  ] } };
  assert.equal(view().operations[0].execution, 'stopped', 'another run of the same family cannot establish execution');
  assert.equal(view().operations[0].state, 'running', 'an open capture alone is not execution proof');
  capture.observeExecution(process.pid, 'captured-process-start');
  let probedPid: number | null = null;
  const observed = (alive: boolean | null) => ok(service(repository, { executionAlive: execution => { probedPid = execution.pid; assert.equal(execution.processIdentity, 'captured-process-start'); return alive; } }).overview('task-9')).operations[0];
  assert.equal(observed(true).execution, 'live');
  assert.equal(probedPid, process.pid);
  assert.equal(observed(false).execution, 'stopped', 'dead or reused child pid does not inherit its live supervisor');
  assert.equal(observed(null).execution, 'stopped', 'an inconclusive process probe confirms no provider (the failure is reported as a scoped limitation)');
  const interrupted = (alive: boolean) => ok(service(repository, { isAlive: () => false, executionAlive: () => alive }).overview('task-9')).operations[0];
  assert.equal(interrupted(true).state, 'interrupted');
  assert.equal(interrupted(true).execution, 'live', 'an orphan capture cannot conceal its live execution (TASK-2750 F9)');
  assert.equal(interrupted(false).execution, 'stopped', 'confirmed dead interrupted execution permits stop settlement');
  capture.finish({ exitCode: 0, signal: null });
  assert.equal(observed(true).execution, 'stopped', 'recorded completion wins over process liveness');
});

test('legacy coordinator captures remain readable without becoming agent families or attempts (TASK-2749)', () => {
  const repository = mkdtemp('px-legacy-coordinator-');
  const capture = open(repository);
  const record = capture.finish({ exitCode: 0, signal: null });
  fs.writeFileSync(path.join(capture.dir, 'run.json'), JSON.stringify({ ...record, captureKind: undefined, family: 'parallix', attempt: 1 }));
  const projected = ok(service(repository).overview('task-9')).operations[0];
  assert.equal(projected.captureKind, 'coordinator');
  assert.equal(projected.family, null);
  assert.equal(projected.attempt, null);
  assert.equal(projected.runId, capture.runId, 'retained references remain stable');
});


test('hosted coordinator correlation survives supervisor refresh and completion (TASK-2749)', () => {
  const repository = mkdtemp('px-hosted-correlation-');
  const runId = 'workflow-11111111-1111-4111-8111-111111111111';
  const capture = openRunCapture({ worktree: repository, identity: { missionId: 'task-9', repositoryId: 'abc123', role: 'review', family: null, attempt: null }, runId, captureKind: 'coordinator', terminalHost: 'tmux', segmentBytes: 32 });
  correlateRunOperation(repository, 'task-other', runId, 'foreign-mission');
  correlateRunOperation(repository, 'task-9', runId, 'existing-current-work');
  capture.write('stdout', Buffer.from('x'.repeat(100)));
  correlateRunOperation(repository, 'task-9', runId, 'nested-operation');
  const finished = capture.finish({ exitCode: 0, signal: null });
  assert.equal(finished.operationId, 'existing-current-work', 'refresh and nested publication retain the outer operation correlation');
  capture.observeExecution(123, 'late');
  capture.correlateOperation('late');
  assert.equal(getRun(scope(repository), runId).run!.state, 'exited', 'late observation cannot reopen completed capture');
});


test('hyphenated families retain canonical attribution and old encoded history remains readable (TASK-2749)', () => {
  const repository = mkdtemp('px-family-compat-');
  const identity = agentRunIdentity({ repositoryId: 'abc123', missionId: 'task-9', role: 'execute', family: 'custom-pi', attempt: 1, startedAtMs: clock + 1000 });
  const capture = openRunCapture({ worktree: repository, identity, runId: agentRunId(identity), terminalHost: 'pipe' });
  const record = capture.finish({ exitCode: 0, signal: null });
  assert.equal(record.family, 'custom-pi', 'new records persist the existing family identity');
  const file = path.join(capture.dir, 'run.json');
  fs.writeFileSync(file, JSON.stringify({ ...record, captureKind: undefined, family: 'custom_pi' }));
  const history = ok(service(repository).overview('task-9'));
  assert.equal(history.operations[0].family, 'custom-pi', 'old encoded families resolve through the compatibility reader');
  assert.equal(history.operations[0].runId, record.runId, 'retained references do not change');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).family, 'custom_pi', 'reading never rewrites legacy evidence');
  fs.writeFileSync(file, JSON.stringify({ ...record, family: '../other' }));
  assert.equal(getRun(scope(repository), record.runId).error, 'malformed');
});

test('terminal sequences preserve text around CSI, OSC and incomplete escapes (TASK-2746)', () => {
  const fixtures = [
    ['a\x1b[31mb\x1b[0mc', 'abc'],
    ['a\x1b]title\x07b', 'ab'],
    ['a\x1b]title\x1b\\b', 'ab'],
    ['a\x1bMb', 'ab'],
    ['a\x1b[12', 'a[12'],
    ['a\x1b]title', 'atitle'],
    ['a\x1b[  mb', 'ab'],
    ['a\x1b[0;? mb', 'ab'],
    ['a\x1bxb', 'axb'],
    ['\x00a\t\nb\r\n\x7f', 'a\t\nb\n'],
  ];
  for (const [input, expected] of fixtures) { assert.equal(stripTerminalControl(input), expected); }
});


test('coordinator terminal pages preserve controls and incremental offsets while history stays plain (TASK-2771)', () => {
  const root = mkdtemp('px-coordinator-pages-');
  const capture = open(root, { runId: 'workflow-22222222-2222-4222-8222-222222222222', captureKind: 'coordinator' });
  const terminal = service(root);
  try {
    const first = '\r⠋ checking\r⠙ checking';
    capture.write('stdout', Buffer.from(first));
    const page = ok(terminal.page('task-9', { runId: capture.runId, stream: 'stdout', after: 0, presentation: 'terminal' }));
    assert.equal(page.text, first);
    const last = '\r\x1b[2KPASS gate\n';
    capture.write('stdout', Buffer.from(last));
    capture.finish({ exitCode: 0, signal: null });
    const next = ok(terminal.page('task-9', { runId: capture.runId, stream: 'stdout', after: page.to, presentation: 'terminal' }));
    assert.equal(next.text, last);
    assert.equal(next.running, false);
    assert.equal(ok(terminal.page('task-9', { runId: capture.runId, stream: 'stdout', after: next.to, presentation: 'terminal' })).text, '');
    assert.doesNotMatch(ok(terminal.page('task-9', { runId: capture.runId, stream: 'stdout', after: 0 })).text, /[\r\x1b]/);
  } finally { capture.finish({ exitCode: 1, signal: null }); fs.rmSync(root, { recursive: true, force: true }); }
});

// TASK-2769: execution shares attributed retained metadata, not capture liveness.
test('provider observation deduplicates owned invocation metadata and keeps partial uncertainty (TASK-2769)', () => {
  const root = mkdtemp('px-execution-observation-');
  const first = open(root); first.correlateOperation('owned-operation'); first.observeExecution(123, 'start-1');
  const second = open(root); second.observeExecution(456, 'start-2');
  const coordinator = open(root, { captureKind: 'coordinator' }); coordinator.observeExecution(789, 'wrapper');
  const pending = open(root);
  let alive: boolean | null = true;
  const store = createRunHistoryStore({ repositoryRoot: root, repositoryKey: 'abc123', executionAlive: execution => execution.pid === 456 ? alive : true });
  const identity = agentRunIdentity({ repositoryId: 'abc123', missionId: 'task-9', role: 'execute', family: 'codex', attempt: 1, startedAtMs: clock });
  const duplicateStore = { ...store, fs: { ...store.fs, readBytes: () => { throw new Error('Execution must not read transcript bytes'); } }, locations: () => [...store.locations(identity), ...store.locations(identity)] };
  let observed = observeProviderExecution(duplicateStore, identity);
  assert.deepEqual(observed.limitations, []);
  assert.deepEqual(observed.invocations.map(run => run.runId).sort(), [first.runId, second.runId].sort());
  assert.equal(observed.invocations.find(run => run.runId === first.runId)?.operationId, 'owned-operation');
  assert.equal(observed.invocations.find(run => run.runId === first.runId)?.role, 'execute');
  alive = null;
  observed = observeProviderExecution(duplicateStore, identity);
  assert.equal(observed.limitations.length, 1, 'the inconclusive probe is a scoped diagnostic on its own invocation');
  assert.match(observed.limitations[0], new RegExp(second.runId));
  assert.equal(observed.invocations.length, 1, 'the other confirmed provider keeps its count');
  alive = false;
  observed = observeProviderExecution(duplicateStore, identity);
  assert.deepEqual(observed.limitations, []);
  assert.equal(observed.invocations.length, 1, 'confirmed exit independent of coordinator');
  first.finish({ exitCode: 0, signal: null });
  assert.equal(observeProviderExecution(store, identity).invocations.length, 0);
  let foreignProbes = 0;
  const foreign = observeProviderExecution({ ...store, executionAlive: () => { foreignProbes++; return true; } }, { ...identity, repositoryId: 'other' as typeof identity.repositoryId });
  assert.equal(foreign.invocations.length, 0);
  assert.equal(foreignProbes, 0, 'foreign metadata is rejected before process probes');
  pending.finish({ exitCode: 0, signal: null }); coordinator.finish({ exitCode: 0, signal: null }); second.finish({ exitCode: 0, signal: null });
});

test('interrupted capture, unreadable metadata and failed probes never establish zero execution (TASK-2769)', () => {
  const root = mkdtemp('px-execution-unknown-');
  const capture = open(root, { supervisorPid: 999999 }); capture.observeExecution(123, null);
  capture.correlateOperation('current');
  const store = createRunHistoryStore({ repositoryRoot: root, repositoryKey: 'abc123', executionAlive: () => null });
  const identity = agentRunIdentity({ repositoryId: 'abc123', missionId: 'task-9', role: 'execute', family: 'codex', attempt: 1, startedAtMs: clock });
  assert.match(observeProviderExecution(store, identity, 'current').limitations.join(), /probe unavailable/, 'an inconclusive probe on the current owner is a scoped diagnostic, not a count');
  const unreadable = { ...store, fs: { ...store.fs, inspectDirs: () => ({ ok: false as const }) } };
  assert.deepEqual(observeProviderExecution(unreadable, identity).limitations, ['Run metadata directory unavailable'], 'unreadable history reports its own diagnostic');
  const failed = { ...store, executionAlive: () => { throw new Error('timeout'); } };
  assert.equal(observeProviderExecution(failed, identity).invocations.length, 0);
  // Supervisor loss alone does not invalidate a still-confirmed provider process.
  const live = { ...store, executionAlive: () => true };
  assert.equal(observeProviderExecution(live, identity).invocations.length, 1);
  capture.finish({ exitCode: 0, signal: null });
});

test('same mission id in two repositories has isolated provider observations without terminal probes (TASK-2769)', () => {
  const first = mkdtemp('px-execution-repo-one-'); const second = mkdtemp('px-execution-repo-two-');
  const one = open(first); one.observeExecution(123, 'one');
  const two = open(second, { identity: { repositoryId: 'other', missionId: 'task-9', role: 'execute', family: agentRunIdentity({ repositoryId: 'other', missionId: 'task-9', role: 'execute', family: 'claude', attempt: 1, startedAtMs: clock }).family, attempt: 1 } }); two.observeExecution(456, 'two');
  const host = { sessions() { throw new Error('tmux missing must not affect process observation'); } } as unknown as MissionTerminalHostPort;
  const terminal = (root: string, repositoryId: string) => createMissionTerminalService({ repositoryId: repositoryId as never,
    store: createRunHistoryStore({ repositoryRoot: root, executionAlive: () => true }), host });
  const a = terminal(first, 'abc123').execution!('task-9'); const b = terminal(second, 'other').execution!('task-9');
  assert.ok('invocations' in a && 'invocations' in b);
  assert.deepEqual(a.invocations.map(run => run.family), ['codex']); assert.deepEqual(b.invocations.map(run => run.family), ['claude']);
  one.finish({ exitCode: 0, signal: null }); two.finish({ exitCode: 0, signal: null });
});

test('capture finalization without an exit result does not establish provider death (TASK-2769)', () => {
  const root = mkdtemp('px-capture-without-exit-');
  const capture = open(root); capture.observeExecution(123, 'captured-start');
  capture.finish({ exitCode: null, signal: null });
  const identity = agentRunIdentity({ repositoryId: 'abc123', missionId: 'task-9', role: 'execute', family: 'codex', attempt: 1, startedAtMs: clock });
  const store = createRunHistoryStore({ repositoryRoot: root, executionAlive: () => true });
  assert.equal(observeProviderExecution(store, identity).invocations.length, 1);
  assert.equal(observeProviderExecution({ ...store, executionAlive: () => null }, identity).invocations.length, 0, 'an unavailable probe confirms nothing');
});

function retainedObservationFixture() {
  const root = mkdtemp('px-retained-observation-');
  const capture = open(root);
  const template = capture.finish({ exitCode: 0, signal: null });
  const records = new Map<string, typeof template>();
  const store = createRunHistoryStore({ repositoryRoot: root, repositoryKey: 'abc123' });
  return {
    identity: agentRunIdentity({ repositoryId: 'abc123', missionId: 'task-9', role: 'execute', family: 'codex', attempt: 1, startedAtMs: clock }),
    records,
    store: { ...store, locations: () => [{ runsDir: '/retained', legacy: false }], isAlive: (pid: number) => pid === 123,
      executionAlive: () => true,
      fs: { ...store.fs, inspectDirs: () => ({ ok: true as const, names: [...records.keys()] }),
        readText: (file: string) => { const record = records.get(file.split('/').at(-2)!); return record ? JSON.stringify(record) : null; },
        readBytes: () => { throw new Error('Execution observation must not read transcript bytes'); } },
    },
    add(runId: string, fields: Partial<typeof template> = {}) {
      records.set(runId, { ...template, runId, ...(fields.state === 'running' ? { exitCode: null, endedAt: null } : {}), ...fields });
    },
  };
}

test('historical interrupted and legacy captures do not poison a current provider observation (TASK-2769 F1)', () => {
  const f = retainedObservationFixture();
  for (const [index, fields] of [
    { state: 'running' as const, captureKind: undefined, execution: undefined, repositoryId: undefined, repositoryKey: 'abc123' },
    { state: 'running' as const, execution: null },
    { state: 'exited' as const, exitCode: null, signal: null, execution: null },
  ].entries()) {
    f.add(`execute-codex-a1-${index + 1}`, { ...fields, supervisorPid: 999, operationId: 'historical', startedAt: '2026-10-12T00:00:00Z' });
  }
  f.add('execute-codex-a1-zzzz', { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: 456, processIdentity: 'live' }, operationId: 'current' });
  const observation = observeProviderExecution(f.store, f.identity);
  assert.deepEqual(observation.limitations, []);
  assert.deepEqual(observation.invocations.map(run => run.family), ['codex']);
  f.records.delete('execute-codex-a1-zzzz');
  const idle = observeProviderExecution(f.store, f.identity);
  assert.deepEqual(idle.limitations, [], 'retained completed missions report a plain zero');
  assert.equal(idle.invocations.length, 0);
});

test('coordinator-heavy unordered retained history cannot hide the newest provider (TASK-2769 F2)', () => {
  const f = retainedObservationFixture();
  for (let index = 0; index < 58; index++) {
    const id = `workflow-00000000-0000-0000-0000-${String(index).padStart(12, '0')}`;
    f.add(id, { captureKind: 'coordinator', family: null, supervisorPid: 999 });
    f.add(`draft-codex-a1-${(index + 100).toString(36)}`, { captureKind: 'coordinator', state: 'running', exitCode: null, supervisorPid: 999, execution: { pid: 789, processIdentity: 'wrapper' } });
  }
  for (let index = 0; index < 58; index++) {
    f.add(`execute-codex-a1-${(index + 1).toString(36)}`, { supervisorPid: 999 });
  }
  f.add('execute-codex-a1-zzzz', { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: 456, processIdentity: 'live' }, operationId: 'current' });
  const probes: number[] = [];
  const observed = observeProviderExecution({ ...f.store, executionAlive: execution => { probes.push(execution.pid); return true; } }, f.identity);
  assert.deepEqual(observed.limitations, []);
  assert.deepEqual(observed.invocations.map(run => run.runId), ['execute-codex-a1-zzzz']);
  assert.deepEqual(probes, [456], 'only current provider process evidence consumes probes');
});

test('current-operation and live-supervisor uncertainty survive historical filtering (TASK-2769 F1)', () => {
  const f = retainedObservationFixture();
  const id = 'execute-codex-a1-zzzz';
  f.add(id, { state: 'running', exitCode: null, supervisorPid: 999, execution: undefined, operationId: 'open-operation' });
  const current = observeProviderExecution(f.store, f.identity, 'open-operation');
  assert.deepEqual(current.limitations, [], 'an interrupted legacy capture with no recorded child is stopped, not a ghost provider');
  assert.equal(current.invocations.length, 0);
  assert.deepEqual(observeProviderExecution(f.store, f.identity, 'replacement').limitations, [], 'superseded legacy capture cannot poison replacement');
  f.add(id, { state: 'running', exitCode: null, supervisorPid: 123, execution: undefined });
  assert.equal(observeProviderExecution(f.store, f.identity).invocations.length, 0, 'a live supervisor without a recorded child is not a provider');
  f.add(id, { state: 'running', exitCode: null, supervisorPid: 999, execution: { pid: 456, processIdentity: 'orphan-live' } });
  assert.equal(observeProviderExecution(f.store, f.identity).invocations.length, 1, 'confirmed orphan provider survives lost capture supervisor');
});

test('provider probe limit is finite and admits newest candidates across locations first (TASK-2769 F2)', () => {
  const f = retainedObservationFixture();
  for (let index = 1; index <= MAX_RUNS_PER_MISSION + 1; index++) {
    f.add(`execute-codex-a1-${index.toString(36)}`, { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: index, processIdentity: `start-${index}` } });
  }
  let probes = 0;
  const result = observeProviderExecution({ ...f.store, locations: () => [{ runsDir: '/legacy', legacy: true }, { runsDir: '/canonical', legacy: false }],
    executionAlive: () => { probes++; return true; } }, f.identity);
  assert.equal(probes, MAX_RUNS_PER_MISSION);
  assert.equal(result.invocations[0].runId, `execute-codex-a1-${(MAX_RUNS_PER_MISSION + 1).toString(36)}`);
  assert.equal(result.invocations.length, MAX_RUNS_PER_MISSION, 'locations deduplicate invocation identities before probing');
  assert.ok(result.limitations.length > 0, 'a genuine excess of candidates reports scoped diagnostics');
  assert.ok(result.limitations.some(note => note.includes('probe budget reached')));
  assert.ok(result.invocations.every(run => run.family === 'codex'));
});

test('historical undecidable identities cannot exhaust the current operation probe (TASK-2769 F1 F2)', () => {
  const f = retainedObservationFixture();
  for (let index = 100; index < 160; index++) {
    f.add(`execute-codex-a1-${index.toString(36)}`, { state: 'running', exitCode: null, supervisorPid: 999, execution: { pid: 789, processIdentity: 'historical' }, operationId: 'old' });
  }
  f.add('execute-codex-a1-1', { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: 456, processIdentity: 'current' }, operationId: 'current' });
  const probes: number[] = [];
  const result = observeProviderExecution({ ...f.store, executionAlive: execution => { probes.push(execution.pid); return execution.pid === 456 ? true : null; } }, f.identity, 'current');
  assert.equal(probes[0], 456, 'an existing long-lived owner takes priority over newer historical crashes');
  assert.equal(result.invocations.length, 1);
  assert.deepEqual(result.limitations, [], 'unprobeable historical identities stay outside current diagnostics');
});

test('px-0024 stop-before-spawn capture settles as stopped and cannot null unrelated provider counts (px-0027)', () => {
  const f = retainedObservationFixture();
  // Capture opened before launch authorization; authorization refused, no child spawned,
  // finalized exited with null exitCode/signal and no execution, supervisor gone.
  f.add('review-claude-a1-mvz43546', { state: 'exited', exitCode: null, signal: null, execution: null, supervisorPid: 999, operationId: 'op-latest', family: 'claude' as never });
  const refused = observeProviderExecution(f.store, f.identity, 'op-latest');
  assert.deepEqual(refused.limitations, [], 'a settled never-started capture is not a limitation even as the latest operation');
  assert.equal(refused.invocations.length, 0);
  assert.equal(refused.recordedOperationIds?.includes('op-latest'), true, 'retained history stays retrievable');

  // Production board aggregation: another mission runs a healthy codex provider.
  const healthy = { observedAt: refused.observedAt, limitations: [], invocations: [{ runId: 'execute-codex-a1-live', operationId: 'op-2', family: 'codex' as never }] };
  const base = makeProjection({ active: [
    makeCard({ id: missionId('px-0024') as never, execution: refused }),
    makeCard({ id: missionId('px-0025') as never, execution: healthy }),
  ] });
  const board = projectExecutionMetrics({ ...base, metrics: { ...base.metrics,
    agentAvailability: ['claude', 'codex', 'custom'].map(family => ({ family: agentFamily(family), available: true, blockedForMs: 0, reason: '' })) } });
  const count = (family: string) => board.metrics.agentAvailability.find(agent => agent.family === family)?.runningSessions;
  assert.equal(count('claude'), 0, 'zero observed claude is a real zero');
  assert.equal(count('custom'), 0, 'zero observed custom is a real zero');
  assert.equal(count('codex'), 1, 'healthy concurrent codex is counted');
});

test('one broken, refused, reused-pid or malformed invocation cannot change healthy concurrent providers (px-0027)', () => {
  const f = retainedObservationFixture();
  f.add('execute-codex-a1-live1', { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: 11, processIdentity: 'a' }, operationId: 'op-live' });
  f.add('execute-claude-a1-live2', { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: 22, processIdentity: 'b' }, operationId: 'op-live', family: 'claude' as never });
  f.add('review-claude-a1-refused', { state: 'exited', exitCode: null, signal: null, execution: null, supervisorPid: 999, operationId: 'op-latest', family: 'claude' as never });
  f.add('review-custom-a1-failspawn', { state: 'exited', exitCode: 1, signal: null, execution: null, supervisorPid: 999, family: 'custom' as never });
  f.add('execute-custom-a1-reused', { state: 'running', exitCode: null, supervisorPid: 999, execution: { pid: 33, processIdentity: 'old' }, family: 'custom' as never });
  f.add('execute-claude-a1-throws', { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: 44, processIdentity: 'c' }, family: 'claude' as never, operationId: 'op-latest' });
  f.records.set('execute-codex-a1-malformed', 'not a record' as never);
  const probe = (pid: number): boolean | null => { if (pid === 33) { return false; } if (pid === 44) { throw new Error('probe timeout'); } return true; };
  const observed = observeProviderExecution({ ...f.store, executionAlive: execution => probe(execution.pid) }, f.identity, 'op-latest');
  assert.deepEqual(observed.invocations.map(run => run.family).sort(), ['claude', 'codex'], 'only confirmed live providers count');
  assert.ok(observed.limitations.some(note => /execute-claude-a1-throws: provider process probe unavailable/.test(note)), 'the throwing probe is diagnosed on its own invocation');
  assert.ok(observed.limitations.some(note => /execute-codex-a1-malformed: unreadable run metadata/.test(note)), 'malformed history is diagnosed on its own record');
  assert.equal(observed.limitations.length, 2, 'refused, failed-spawn and reused-pid captures settle without diagnostics');
  const board = projectExecutionMetrics(makeProjection({ active: [makeCard({ id: missionId('px-0027') as never, execution: observed })] }));
  assert.equal(board.metrics.agentAvailability.find(agent => agent.family === 'custom')?.runningSessions ?? 0, 0);
});

test('an unprobeable recorded provider is not counted live but history keeps termination unconfirmed for stop (px-0027 F1)', () => {
  const root = mkdtemp('px-probe-unavailable-');
  const capture = open(root, { supervisorPid: 999999 }); capture.observeExecution(123, null);
  const history = (alive: boolean | null) => {
    const result = createMissionTerminalService({ repositoryId: 'abc123' as never, store: createRunHistoryStore({ repositoryRoot: root, repositoryKey: 'abc123', executionAlive: () => alive }),
      host: { sessions() { return { ok: true, sessions: { owned: 'task-9', others: [], operations: [] } }; } } as unknown as MissionTerminalHostPort }).history('task-9');
    assert.ok(result.ok);
    return result.runs[0];
  };
  assert.equal(history(null).execution, 'stopped', 'not counted as a live provider');
  assert.equal(history(null).executionProbeUnavailable, true, 'stop must not treat an unprobeable provider as terminated');
  assert.ok(history(null).coverage.some(line => /could not be probed/.test(line)));
  assert.equal(history(false).executionProbeUnavailable, undefined, 'a definitive negative probe proves termination');
  assert.equal(history(true).execution, 'live');
});

test('a running Pi capture without a recorded provider process is stopped, not live (px-0027 F3)', () => {
  const f = retainedObservationFixture();
  f.add('execute-pi-a1-held', { state: 'running', exitCode: null, supervisorPid: 123, execution: null, family: 'pi' as never, operationId: 'op' });
  const observed = observeProviderExecution(f.store, f.identity, 'op');
  assert.equal(observed.invocations.length, 0, 'pending authorization or a never-entered launcher is not a provider');
  assert.deepEqual(observed.limitations, []);
  f.add('execute-pi-a1-held', { state: 'running', exitCode: null, supervisorPid: 123, execution: { pid: 5, processIdentity: 'worker' }, family: 'pi' as never, operationId: 'op' });
  assert.equal(observeProviderExecution(f.store, f.identity, 'op').invocations.length, 1, 'the spawned Pi worker is counted from its recorded process');
});

/** Several Missions over the retained-observation fixtures: one repository store, one Mission directory each. */
function repositoryObservationFixture(missions: Record<string, ReturnType<typeof retainedObservationFixture>>) {
  const first = Object.values(missions)[0];
  const live = { state: 'running' as const, exitCode: null, supervisorPid: 123, execution: { pid: 456, processIdentity: 'live' } };
  return {
    live,
    store: { ...first.store,
      missionIds: () => ({ ok: true as const, names: Object.keys(missions) }),
      locations: (identity: { missionId: string }) => [{ runsDir: `/retained/${identity.missionId}`, legacy: false }],
      fs: { ...first.store.fs,
        inspectDirs: (dir: string) => ({ ok: true as const, names: [...(missions[dir.split('/').at(-1)!]?.records.keys() ?? [])] }),
        readText: (file: string) => { const record = missions[file.split('/').at(-3)!]?.records.get(file.split('/').at(-2)!); return record ? JSON.stringify(record) : null; } },
    },
  };
}
const repository = 'abc123' as Parameters<typeof observeRepositoryProviderExecution>[1];
const families = ['claude', 'codex', 'custom'].map(agentFamily);
const countOf = (snapshot: ReturnType<typeof observeRepositoryProviderExecution>, family: string) => snapshot.families.find(entry => entry.family === family)?.running;

test('repository provider snapshot matches board family counts and excludes coordinator work (TASK-2856)', () => {
  const first = retainedObservationFixture(); const second = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-1': first, 'task-2': second });
  first.add('execute-codex-a1-live', { ...f.live, missionId: 'task-1', operationId: 'op-1' });
  first.add('draft-codex-a1-wrap', { ...f.live, captureKind: 'coordinator', missionId: 'task-1', execution: { pid: 789, processIdentity: 'wrapper' } });
  second.add('review-claude-a1-live', { ...f.live, missionId: 'task-2', family: 'claude' as never, role: 'review' });
  second.add('execute-codex-a1-done', { state: 'exited', missionId: 'task-2' });
  const snapshot = observeRepositoryProviderExecution(f.store, repository, families);
  assert.deepEqual([snapshot.kind, snapshot.version, snapshot.health, snapshot.limitations], ['provider-execution-snapshot', 1, 'complete', []]);
  assert.ok(!Number.isNaN(Date.parse(snapshot.observedAt)));
  assert.deepEqual(snapshot.invocations.map(run => [run.missionId, run.runId, run.family, run.role, run.operationId]).sort(),
    [['task-1', 'execute-codex-a1-live', 'codex', 'execute', 'op-1'], ['task-2', 'review-claude-a1-live', 'claude', 'review', null]]);
  const board = projectExecutionMetrics(makeProjection({ active: ['task-1', 'task-2'].map(id => makeCard({ id: missionId(id) as never,
    execution: observeProviderExecution(f.store, { repositoryId: repository, missionId: missionId(id) }) })) }));
  const boardCount = (family: string) => board.metrics.agentAvailability.find(agent => agent.family === family)?.runningSessions ?? 0;
  assert.deepEqual(snapshot.families.map(entry => [entry.family, entry.running]), [['claude', 1], ['codex', 1], ['custom', 0]], 'a clean observation reports integer zero');
  for (const entry of snapshot.families) { assert.equal(entry.running, boardCount(entry.family), `${entry.family} parity with the board`); }
});

test('repository provider snapshot turns missing evidence into unknown counts and keeps confirmed siblings (TASK-2856)', () => {
  const first = retainedObservationFixture(); const second = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-1': first, 'task-2': second });
  second.add('review-claude-a1-live', { ...f.live, missionId: 'task-2', family: 'claude' as never, role: 'review' });
  first.add('execute-codex-a1-live', { ...f.live, missionId: 'task-1' });
  const base = () => observeRepositoryProviderExecution(f.store, repository, families);
  assert.equal(countOf(base(), 'codex'), 1);

  // Unreadable run metadata: the run id still names the family whose count it could change.
  const unreadable = { ...f.store, fs: { ...f.store.fs, readText: (file: string) => file.endsWith('execute-codex-a1-live/run.json') ? null : f.store.fs.readText(file) } };
  let snapshot = observeRepositoryProviderExecution(unreadable, repository, families);
  assert.equal(snapshot.health, 'limited');
  assert.deepEqual([countOf(snapshot, 'codex'), countOf(snapshot, 'claude'), countOf(snapshot, 'custom')], [null, 1, 0], 'only the affected family is unknown');
  assert.deepEqual(snapshot.limitations, [{ missionId: 'task-1', message: 'execute-codex-a1-live: unreadable run metadata' }]);
  assert.equal(snapshot.invocations.length, 1, 'the confirmed sibling stays visible');

  // An unavailable process probe on a potentially current run.
  snapshot = observeRepositoryProviderExecution({ ...f.store, executionAlive: execution => execution.processIdentity === 'live' && execution.pid === 456 ? null : true }, repository, families);
  assert.deepEqual([snapshot.health, countOf(snapshot, 'codex'), countOf(snapshot, 'claude')], ['limited', null, null]);

  // A legacy live run without a recorded family is a limitation, never a guessed family.
  first.add('execute-legacy-a1-legacy', { ...f.live, missionId: 'task-1', family: undefined as never });
  snapshot = base();
  assert.equal(snapshot.health, 'limited');
  assert.ok(snapshot.limitations.some(note => /execute-legacy-a1-legacy/.test(note.message)));
  assert.ok(!snapshot.invocations.some(run => run.runId === 'execute-legacy-a1-legacy'), 'the run is not counted under a guessed family');
  assert.equal(countOf(snapshot, 'legacy'), null);
  assert.equal(snapshot.invocations.length, 2, 'confirmed invocations are still listed');
  first.records.delete('execute-legacy-a1-legacy');

  // Exhausted per-Mission probe budget.
  for (let index = 1; index <= MAX_RUNS_PER_MISSION + 1; index++) {
    first.add(`execute-codex-a1-n${index.toString(36)}`, { ...f.live, missionId: 'task-1', execution: { pid: 1000 + index, processIdentity: `start-${index}` } });
  }
  snapshot = base();
  assert.ok(snapshot.limitations.some(note => note.missionId === 'task-1' && /probe budget reached/.test(note.message)));
  assert.equal(countOf(snapshot, 'codex'), null);
  assert.equal(countOf(snapshot, 'claude'), 1, 'another family on another Mission stays known');
});

test('repository provider snapshot reports reader failures without a fabricated zero (TASK-2856)', () => {
  const only = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-1': only, 'task-2': retainedObservationFixture() });
  only.add('execute-codex-a1-live', { ...f.live, missionId: 'task-1' });
  const failing = observeRepositoryProviderExecution({ ...f.store, locations: identity => { if (identity.missionId === 'task-2') { throw new Error('boom'); } return f.store.locations(identity); } }, repository, families);
  assert.equal(failing.health, 'limited');
  assert.deepEqual(failing.families.map(entry => entry.running), [null, null, null], 'a failed Mission could hide any family');
  assert.equal(failing.invocations.length, 1, 'the sibling Mission stays visible');
  assert.ok(failing.limitations.some(note => note.missionId === 'task-2'));

  const unavailable = observeRepositoryProviderExecution({ ...f.store, missionIds: () => ({ ok: false as const }) }, repository, families);
  assert.deepEqual([unavailable.health, unavailable.invocations.length, unavailable.families.map(entry => entry.running)], ['unavailable', 0, [null, null, null]]);
  assert.equal(observeRepositoryProviderExecution({ ...f.store, missionIds: undefined }, repository, families).health, 'unavailable', 'a store that cannot enumerate Missions is unavailable, not empty');
});

test('the mission terminal capability publishes the repository snapshot over the real run-history store (TASK-2856)', () => {
  const root = mkdtemp('px-repository-snapshot-');
  const live = open(root, {}, 'task-9'); live.observeExecution(123, 'start-1');
  const other = open(root, {}, 'task-10'); other.observeExecution(456, 'start-2');
  const service = createMissionTerminalService({ repositoryId: 'abc123' as never, host: {} as MissionTerminalHostPort,
    store: createRunHistoryStore({ repositoryRoot: root, repositoryKey: 'abc123', executionAlive: execution => execution.pid === 123 }) });
  const snapshot = service.providerSnapshot!([agentFamily('codex')]);
  assert.deepEqual(snapshot.invocations.map(run => [run.missionId, run.family]), [['task-9', 'codex']]);
  assert.deepEqual([snapshot.health, countOf(snapshot, 'codex')], ['complete', 1]);
  live.finish({ exitCode: 0, signal: null }); other.finish({ exitCode: 0, signal: null });
  assert.equal(countOf(service.providerSnapshot!([agentFamily('codex')]), 'codex'), 0);
  assert.equal(createMissionTerminalService({ repositoryId: 'abc123' as never, host: {} as MissionTerminalHostPort,
    store: createRunHistoryStore({ repositoryRoot: path.join(root, 'absent'), repositoryKey: 'abc123' }) }).providerSnapshot!([]).health, 'complete', 'a repository with no retained history is a clean zero');
});

test('repository provider snapshot keeps invocations that share a run id across Missions and counts a legacy directory once (TASK-2856)', () => {
  const first = retainedObservationFixture(); const second = retainedObservationFixture(); const legacy = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-1': first, 'task-2': second, 'task-3.1': legacy, 'task-3_1': legacy });
  first.add('execute-codex-a1-same', { ...f.live, missionId: 'task-1' });
  second.add('execute-codex-a1-same', { ...f.live, missionId: 'task-2' });
  legacy.add('execute-codex-a1-old', { ...f.live, missionId: 'task-3_1' });
  const snapshot = observeRepositoryProviderExecution({ ...f.store, locations: identity => [{ runsDir: `/retained/${identity.missionId}`, legacy: false },
    ...(identity.missionId === 'task-3.1' ? [{ runsDir: '/retained/task-3_1', legacy: true }] : [])] }, repository, families);
  assert.deepEqual(snapshot.invocations.map(run => `${run.missionId}:${run.runId}`).sort(), ['task-1:execute-codex-a1-same', 'task-2:execute-codex-a1-same', 'task-3.1:execute-codex-a1-old']);
  assert.equal(countOf(snapshot, 'codex'), 3, 'a shared run id is not one invocation, and a legacy directory is not a second Mission');
});

test('repository provider snapshot attributes a legacy-token directory to the canonical Mission its records name (TASK-2856)', () => {
  const legacy = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-3_1': legacy });
  legacy.add('execute-codex-a1-old', { ...f.live, missionId: 'task-3.1', operationId: 'op-legacy' });
  const snapshot = observeRepositoryProviderExecution(f.store, repository, families);
  assert.deepEqual(snapshot.invocations.map(run => [run.missionId, run.runId, run.operationId]), [['task-3.1', 'execute-codex-a1-old', 'op-legacy']]);
  assert.deepEqual([snapshot.health, countOf(snapshot, 'codex'), snapshot.limitations], ['complete', 1, []], 'an attributable legacy record is neither unreadable nor unknown');
});

test('repository provider snapshot never reads zero past an exhausted probe budget even for an older orphan candidate (TASK-2856)', () => {
  const only = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-1': only });
  for (let index = 1; index <= MAX_RUNS_PER_MISSION; index++) {
    only.add(`execute-claude-a1-n${index.toString(36)}`, { ...f.live, missionId: 'task-1', family: 'claude' as never, execution: { pid: 2000 + index, processIdentity: `start-${index}` } });
  }
  // Older run whose supervisor died: not current, so the board stays silent, but it may be a live orphan.
  only.add('execute-codex-a1-1', { ...f.live, missionId: 'task-1', supervisorPid: 999, execution: { pid: 5, processIdentity: 'orphan' } });
  const facts = observeProviderExecution({ ...f.store, locations: f.store.locations }, { repositoryId: repository, missionId: missionId('task-1') });
  assert.deepEqual(facts.limitations, [], 'the board path keeps its existing silence for historical candidates');
  const snapshot = observeRepositoryProviderExecution(f.store, repository, families);
  assert.equal(snapshot.health, 'limited');
  assert.equal(countOf(snapshot, 'codex'), null, 'the unprobed orphan candidate makes its family unknown, not zero');
  assert.equal(countOf(snapshot, 'claude'), MAX_RUNS_PER_MISSION);
  assert.ok(snapshot.limitations.some(note => note.missionId === 'task-1' && /execute-codex-a1-1: provider execution probe budget reached/.test(note.message)));
});

test('repository provider snapshot never reads zero for an orphan whose process probe is unavailable (TASK-2856)', () => {
  const only = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-1': only });
  // Supervisor gone, provider process recorded but not probeable: the board stays silent for history, a sampler must not read zero.
  only.add('execute-codex-a1-orphan', { ...f.live, missionId: 'task-1', supervisorPid: 999, execution: { pid: 5, processIdentity: null } });
  const unprobeable = { ...f.store, executionAlive: () => null };
  assert.deepEqual(observeProviderExecution(unprobeable, { repositoryId: repository, missionId: missionId('task-1') }).limitations, [], 'board semantics stay unchanged');
  const snapshot = observeRepositoryProviderExecution(unprobeable, repository, families);
  assert.equal(snapshot.health, 'limited');
  assert.deepEqual([countOf(snapshot, 'codex'), countOf(snapshot, 'claude')], [null, 0]);
  assert.deepEqual(snapshot.limitations, [{ missionId: 'task-1', message: 'execute-codex-a1-orphan: provider process probe unavailable' }]);
  assert.equal(countOf(observeRepositoryProviderExecution(f.store, repository, families), 'codex'), 1, 'the same record with a probeable process is counted live');
});

test('repository provider snapshot scopes a recovered legacy-directory diagnostic to the canonical Mission (TASK-2856)', () => {
  const legacy = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-3_1': legacy });
  legacy.add('execute-codex-a1-orphan', { ...f.live, missionId: 'task-3.1', supervisorPid: 999, execution: { pid: 5, processIdentity: null } });
  const snapshot = observeRepositoryProviderExecution({ ...f.store, executionAlive: () => null }, repository, families);
  assert.deepEqual(snapshot.limitations, [{ missionId: 'task-3.1', message: 'execute-codex-a1-orphan: provider process probe unavailable' }], 'the legacy token is not a Mission');
  assert.equal(countOf(snapshot, 'codex'), null);
});

test('repository provider snapshot leaves an unattributable legacy-directory diagnostic unscoped instead of naming a storage token (TASK-2856)', () => {
  const legacy = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-3_1': legacy });
  legacy.add('execute-codex-a1-broken', { ...f.live, missionId: 'task-3.1' });
  const broken = { ...f.store, fs: { ...f.store.fs, readText: () => '{not json' } };
  const snapshot = observeRepositoryProviderExecution(broken, repository, families);
  assert.deepEqual(snapshot.limitations, [{ missionId: null, message: 'execute-codex-a1-broken: unreadable run metadata' }], 'task-3_1 is a storage token, not a Mission');
  assert.equal(snapshot.health, 'limited');
  assert.equal(countOf(snapshot, 'codex'), null);
});

test('repository provider snapshot never publishes a legacy storage token as a Mission id (TASK-2856)', () => {
  const legacy = retainedObservationFixture();
  const f = repositoryObservationFixture({ 'task-3_1': legacy });
  legacy.add('execute-codex-a1-old', { ...f.live, missionId: 'task-3_1' });
  const snapshot = observeRepositoryProviderExecution(f.store, repository, families);
  assert.deepEqual(snapshot.invocations.map(run => [run.missionId, run.runId]), [[null, 'execute-codex-a1-old']]);
  assert.equal(countOf(snapshot, 'codex'), 1, 'the confirmed provider is still counted');
  assert.deepEqual([snapshot.health, snapshot.limitations.map(note => note.missionId)], ['limited', [null]]);
});
