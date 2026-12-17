// Manual e2e for compact launch identity (px-0068.05): the built binary drives public draft, active,
// review, integrate and stats in disposable state, with stub codex/claude executables as providers.
// A near-cap history is seeded before `px review` so that launch retires the execute transcript.
// Run: npm run build && node --import tsx --import ./test/bootstrap-e2e-parallix-home.ts test/fixtures/run-history-rotation-manual.ts
import fs from 'node:fs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { resolveDatabasePath } from '../../src/adapters/sqlite/database-path-resolver.js';
import { withLifecycleFixture } from './e2e-lifecycle-fixture.js';

const PX = path.resolve('build/px.mjs');
const slug = 'task-2001';

const agent = (family: string) => `#!/usr/bin/node
const fs = require('node:fs'); const { execFileSync } = require('node:child_process');
if (process.argv.includes('--version')) { console.log('${family} 9.9.9'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
const root = process.env.STUB_LOG;
fs.appendFileSync(root + '/launches.log', '${family} ' + process.cwd() + ' ' + (prompt.match(/^Mode:[^\\n]*/m)?.[0] ?? prompt.slice(0, 60)) + '\\n');
const px = (...a) => { try { execFileSync('/usr/bin/node', [${JSON.stringify(PX)}, ...a], { stdio: 'pipe' }); } catch (e) { fs.appendFileSync(root + '/launches.log', 'px ' + a.join(' ') + ' FAILED ' + e.stdout + e.stderr + '\\n'); process.exit(1); } };
const git = (...a) => execFileSync('git', a, { stdio: 'pipe' });
const slug = '${slug}';
if (/^Mode: draft/m.test(prompt) || /Mission Slug:/.test(prompt)) {
  px('mission', 'author', '--slug', slug, '--goal', 'Probe rotation', '--why', 'e2e', '--scope', 'one file', '--criterion', 'deliverable exists', '--checkpoint', 'CP-1', '--checkpoint-text', 'write it', '--gate', 'true', '--predicted', 'Small', '--classification', 'ai_sdlc');
} else if (/^Mode: execute/m.test(prompt)) {
  fs.writeFileSync('deliverable.txt', 'done\\n'); git('add', 'deliverable.txt'); git('commit', '--no-verify', '-qm', 'deliverable');
  px('checkpoint', 'record', '--slug', slug, '--name', 'CP-1', '--next', 'review', '--criterion', 'deliverable exists', '--evidence', 'deliverable.txt:1');
  px('mission', 'mark-complete', '--slug', slug, '--all');
} else if (/^Mode: review/m.test(prompt)) {
  if (!fs.existsSync(root + '/allow-approval')) { process.exit(1); }
  px('review', '--submit-review', 'approve', '--slug', slug, '--actor', '${family}', '--message', 'ok');
}
const model = 'stub-${family}-model';
${family === 'claude'
  ? `console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-claude', model }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 's-claude', is_error: false, result: 'ok' }));`
  : `console.log('model: ' + model); console.log('session id: 019a0000-0000-7000-8000-000000000001');`}
`;

await withLifecycleFixture({ slug, title: 'Rotation Probe' }, async fixture => {
  const { repoRoot, stateHome, tmpRoot } = fixture;
  const logs = path.join(tmpRoot, 'stub'); fs.mkdirSync(logs);
  const git = (cwd: string, ...a: string[]) => spawnSync('git', a, { cwd, encoding: 'utf8' });
  const agents = JSON.parse(fs.readFileSync(path.join(repoRoot, 'config/agents.json'), 'utf8'));
  agents.steps.review.eligible = ['codex', 'claude'];
  fs.writeFileSync(path.join(repoRoot, 'config/agents.json'), JSON.stringify(agents));
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'workflow.config.json'), 'utf8'));
  config.adapters.agents = { models: { codex: 'stub-codex-model', claude: 'stub-claude-model' } };
  fs.writeFileSync(path.join(repoRoot, 'workflow.config.json'), JSON.stringify(config, null, 2));
  for (const family of ['codex', 'claude']) { fs.writeFileSync(path.join(repoRoot, 'bin', family), agent(family), { mode: 0o755 }); }
  git(repoRoot, 'add', '-A'); git(repoRoot, 'commit', '-qm', 'stub agents');
  const env = { HOME: path.join(tmpRoot, 'home'), PATH: path.join(repoRoot, 'bin'), FORCE_COLOR: '0', FORGEJO_USER: 'custom',
    PRIMARY_WORKTREE: repoRoot, PARALLIX_HOME: stateHome, PARALLIX_CUSTOM_ADMISSION_HOME: stateHome, STUB_LOG: logs,
    PARALLIX_TERMINAL_TRANSCRIPT_DIR: path.join(tmpRoot, 'transcripts'), PARALLIX_TERMINAL_STATE_DIR: path.join(tmpRoot, 'terminal'),
    PARALLIX_TEST_NO_FORGEJO: '1', PARALLIX_NO_BUBBLEWRAP: '1' };
  const worktree = fixture.worktreePath(slug);
  const pxAt = (home: string, cwd: string, ...args: string[]) => {
    const r = spawnSync('/usr/bin/node', [PX, ...args], { cwd, env: { ...env, PARALLIX_HOME: home }, encoding: 'utf8', timeout: 120000 });
    if (r.error) { throw r.error; }
    console.log(`\n$ px ${args.join(' ')}  -> exit ${r.status}`);
    return `${r.stdout}${r.stderr}`;
  };
  const px = (cwd: string, ...args: string[]) => pxAt(stateHome, cwd, ...args);
  const tail = (text: string, n = 12) => console.log(text.trim().split('\n').slice(-n).join('\n'));
  tail(px(repoRoot, 'draft', slug, '--agent', 'codex'));
  tail(px(worktree, 'active', slug, '--implementer', 'codex', '--reviewer', 'claude'), 20);

  const runsDir = path.join(repoRoot, '.workflow/run-history', slug);
  const record = (id: string) => JSON.parse(fs.readFileSync(path.join(runsDir, id, 'run.json'), 'utf8'));
  const dirs = () => fs.readdirSync(runsDir);
  const real = dirs();
  const target = real.find(id => id.startsWith('execute-codex'))!;
  console.log('\nREAL captures before seeding:', real.length, real.map(id => `${id}[${record(id).captureKind}]`).join(' '));
  const template = record(real.find(id => id.startsWith('workflow-')) ?? target);
  const hour = new Date(Date.now() - 3_600_000), day = new Date(Date.now() - 86_400_000);
  for (let i = real.length; i < 50; i += 1) {
    const runId = `workflow-${randomUUID()}`;
    fs.mkdirSync(path.join(runsDir, runId));
    fs.writeFileSync(path.join(runsDir, runId, 'run.json'), JSON.stringify({ ...template, runId, sourceId: runId, captureKind: 'coordinator' }));
    fs.utimesSync(path.join(runsDir, runId), hour, hour);
  }
  fs.utimesSync(path.join(runsDir, target), day, day);
  const population = () => {
    const out = px(repoRoot, 'history', slug, 'list', '--json');
    const runs: Array<{ record: { runId: string; captureKind: string } }> = JSON.parse(out.slice(out.indexOf('['), out.lastIndexOf(']') + 1));
    const agent = runs.filter(run => run.record.captureKind === 'agent').length;
    console.log(`attributed captures ${runs.length} (agent ${agent}, coordinator ${runs.length - agent})`);
    return runs;
  };
  const readState = <T>(home: string, read: (_db: SqliteDatabaseAdapter) => T): T => {
    const db = new SqliteDatabaseAdapter();
    db.openSync({ path: resolveDatabasePath({ home }) });
    try { return read(db); } finally { db.closeSync(); }
  };
  const launch = (id: string) => readState(stateHome, db => {
    const rows = db.querySync<{ event_data: string }>(`SELECT event_data FROM operational_history
      WHERE event_type = 'flow.launch' AND json_extract(event_data, '$.missionId') = ?
      AND json_extract(event_data, '$.runId') = ?`, [slug, id]);
    assert.ok(rows.length <= 1, `duplicate event for ${id}`);
    return rows[0] ? JSON.parse(rows[0].event_data) : undefined;
  });

  const before = population();
  assert.equal(before.length, 50);
  assert.ok(before.some(run => run.record.runId === target));
  const original = record(target);
  fs.writeFileSync(path.join(logs, 'allow-approval'), '');
  tail(px(worktree, 'review', '--reviewer', 'claude'), 15);
  const after = population();
  assert.equal(after.length, 50);
  assert.ok(!after.some(run => run.record.runId === target));
  assert.equal(fs.existsSync(path.join(runsDir, target)), false);
  assert.equal(dirs().length, 50);
  const retired = launch(target);
  assert.ok(retired);
  assert.deepEqual([retired.repositoryId, retired.missionId, retired.operationId, retired.operationGeneration, retired.sourceId, retired.startedAt, retired.model],
    ['repo', slug, original.operationId, original.operationGeneration, target, original.startedAt, 'stub-codex-model']);
  console.log('retired launch:', retired);

  const localRunId = 'draft-codex-a1-worktreeonly';
  const worktreeRun = path.join(worktree, '.workflow/run-history', slug, localRunId);
  fs.mkdirSync(worktreeRun, { recursive: true });
  const cutover = readState(stateHome, db => db.querySync<{ created_at: string }>(
    "SELECT MIN(created_at) AS created_at FROM operational_history WHERE event_type IN ('flow.launch', 'flow.launch-gap')")[0]!.created_at);
  const legacyAt = new Date(Date.parse(cutover) - 1000).toISOString();
  fs.writeFileSync(path.join(worktreeRun, 'run.json'), JSON.stringify({
    ...original, startedAt: legacyAt, runId: localRunId, sourceId: localRunId,
  }));
  assert.equal(launch(localRunId), undefined);
  tail(px(worktree, 'integrate', slug), 15);
  assert.equal(fs.existsSync(worktree), false);
  assert.equal(launch(localRunId), undefined, 'cleanup must not replay legacy facts');
  assert.equal(record(localRunId).configuredModel, 'stub-codex-model');
  assert.equal(dirs().length, 50);
  console.log('cleanup kept the verified legacy transcript without a launch event:', localRunId);

  const extraLaunches = (output: string) => {
    const observed = output.split('\n').find(line => /\d+ \(mean [\d.]+, n=1\)/.test(line));
    assert.ok(observed, output);
    return Number(observed.match(/(\d+) \(mean [\d.]+, n=1\)/)![1]);
  };
  const actual = extraLaunches(px(repoRoot, 'stats', '--verbose'));
  const control = path.join(tmpRoot, 'control-state');
  fs.cpSync(stateHome, control, { recursive: true });
  assert.equal(readState(control, db => db.executeSync(`DELETE FROM operational_history WHERE event_type = 'flow.launch'
    AND json_extract(event_data, '$.missionId') = ? AND json_extract(event_data, '$.runId') = ?`, [slug, target])), 1);
  const withoutRetired = extraLaunches(pxAt(control, repoRoot, 'stats', '--verbose'));
  assert.equal(actual, withoutRetired + 1);
  console.log(`FLOW extra launches ${actual}; isolated control without ${target} reports ${withoutRetired}`);
  const failures = fs.readFileSync(path.join(logs, 'launches.log'), 'utf8').split('\n').filter(l => l.includes('FAILED'));
  assert.deepEqual(failures, []);
});
