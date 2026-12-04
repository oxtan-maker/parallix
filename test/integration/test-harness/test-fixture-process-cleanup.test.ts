/**
 * TASK-2577 — regression checks for recurring project test-fixture leaks in
 * `os.tmpdir()`.
 *
 * On 2026-09-25 leaked test scratch directories filled the 16 GiB tmpfs and
 * the agent-smoke gate failed with ENOSPC. The confirmed leaking families and
 * their creators/cleanup owners, with one focused run's residual measured on
 * the parent commit (2026-09-26):
 *
 *   px-measure-*       test/unit/adapters/sqlite/measurement-store-cutover.test.ts (tempDbPath + the
 *                      px-measure-fail- scenario) — closed the store but never
 *                      removed the fixture root; 8 dirs, ~34 MB per run
 *   task-2521.04-*     test/unit/adapters/backlog/legacy-mission-import.test.ts
 *                      (workspace(), 27 dirs),
 *                      test/task-2521.04-imported-mission-board-path.test.ts
 *                      (workspace(), 3 dirs), and
 *                      test/integration/backlog/legacy-import-trace.integration.test.ts
 *                      (1 dir) — raw mkdtempSync, no cleanup owner;
 *                      ~31 dirs, ~4 KB per focused run
 *   qwen-*             test/unit/adapters/agents/qwen-telemetry.test.ts, test/unit/adapters/agents/qwen-launcher.test.ts
 *                      (qwen-tel-*, qwen-home-test-, qwen-user-,
 *                      qwen-approval-test-, qwen-session-test-,
 *                      qwen-launch-tel-, qwen-launch-notel-) — inline
 *                      mkdtempSync, no cleanup; 26 dirs, ~30 KB per run
 *   px-target-home-*   test/integration/cli/px-runner.test.ts (seedTargetReview) — the seeded
 *                      PARALLIX_HOME was never removed (only target.root);
 *                      4 dirs, ~5 MB per run
 *   task-2339-*        test/integration/sqlite/mission-aggregate-write-isolation.test.ts
 *                      (openStore) and the drain scenario in
 *                      test/integration/sqlite/mission-store-drain.test.ts — closed the
 *                      database but never removed the fixture root;
 *                      4 dirs, ~5 MB per run. The task-2339-stats- scenario
 *                      already self-cleans and is not a leak; no family
 *                      creates migration backups or other live artifacts.
 *
 * Every check here runs the implicated fixture scenario in a child process
 * under a private TMPDIR, so it observes what a focused run actually leaves
 * on disk and attributes leftovers by construction: every fixture the child
 * creates lands in that directory, so a concurrent worker's live fixture can
 * never be misclassified or removed. It reports the offending prefix when a
 * regression reintroduces the leak.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { mkdtemp } from '../../helpers/temp-dir.js';
import { cleanupRunnerTempRoots } from '../../lib/test-runner-temp-roots.js';
import { once } from 'node:events';
import { registerFixtureCleanup } from '../../helpers/fixture-cleanup.js';

const REPO_ROOT = path.join(import.meta.dirname, '..', '..', '..');

test('interrupted gate descendant fixture kills its writer before removing its PID file', { timeout: 30_000 }, async t => {
  const root = mkdtemp('gate-fixture-interruption-');
  let writer: number | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  registerFixtureCleanup(t, () => {
    child?.kill('SIGKILL');
    if (writer) { try { process.kill(writer, 'SIGKILL'); } catch { /* stopped */ } }
    fs.rmSync(root, { recursive: true, force: true });
  });
  // bootstrap restores TMPDIR from this variable after native coverage starts.
  // Override both so the nested fixture remains inside the root observed here.
  const env: NodeJS.ProcessEnv = { ...process.env, TMPDIR: root, PARALLIX_TEST_FIXTURE_TMPDIR: root };
  delete env.NODE_TEST_CONTEXT;
  child = spawn(process.execPath, ['--import', 'tsx', '--import', './test/bootstrap-parallix-home.ts',
    '--test-name-pattern=continuously writing descendant', 'test/integration/verification/repository-gates.integration.test.ts'],
  { cwd: REPO_ROOT, env, stdio: 'ignore' });
  const closed = once(child, 'close');
  await waitFor(() => {
    const directory = fs.readdirSync(root).find(name => name.startsWith('px-gate-descendant-'));
    if (!directory) { return false; }
    try { writer = Number(fs.readFileSync(path.join(root, directory, 'pids'), 'utf8').trim()); }
    catch { return false; }
    return Number.isSafeInteger(writer) && writer! > 1;
  }, 'gate writer PID');
  child.kill('SIGTERM');
  await closed;
  await waitFor(() => {
    try { return fs.readFileSync(`/proc/${writer}/stat`, 'utf8').split(') ')[1].startsWith('Z'); }
    catch { return true; }
  }, 'gate writer termination');
  assert.equal(fs.readdirSync(root).some(name => name.startsWith('px-gate-descendant-')), false);
});

for (const termination of ['exit', 'SIGTERM'] as const) {
  test(`fixture process cleanup stops detached children on ${termination}`, { timeout: 30_000 }, async () => {
    const root = mkdtemp('fixture-process-cleanup-');
    const owned = path.join(root, 'owned');
    const other = path.join(root, 'other');
    fs.mkdirSync(owned); fs.mkdirSync(other);
    const marker = path.join(root, 'pids.json');
    let child: ReturnType<typeof spawn> | undefined;
    let pids: number[] = [];
    const alive = (pid: number) => {
      try { return !fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].startsWith('Z'); }
      catch { return false; }
    };
    try {
      const script = `
        import test from 'node:test';
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        import fs from 'node:fs';
        import { cleanupFixtureProcesses, registerFixtureCleanup } from './test/helpers/fixture-cleanup.ts';
        test('interrupted fixture', async t => {
          registerFixtureCleanup(t, () => cleanupFixtureProcesses(${JSON.stringify(owned)}));
          const children = [];
          for (const cwd of ${JSON.stringify([owned, other])}) {
            const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd, detached: true, stdio: 'ignore' });
            await once(child, 'spawn'); child.unref(); children.push(child.pid);
          }
          fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify(children));
          ${termination === 'exit' ? 'process.exit(0);' : "process.kill(process.pid, 'SIGTERM'); await new Promise(() => {});"}
        });`;
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      child = spawn(process.execPath, ['--import', 'tsx', '--import', './test/bootstrap-parallix-home.ts', '--input-type=module', '-e', script],
        { cwd: REPO_ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
      let diagnostic = '';
      child.stderr?.on('data', chunk => { diagnostic += String(chunk); });
      await once(child, 'close');
      assert.ok(fs.existsSync(marker), diagnostic);
      pids = JSON.parse(fs.readFileSync(marker, 'utf8'));
      await waitFor(() => !alive(pids[0]), 'owned detached child to stop');
      assert.equal(alive(pids[1]), true, 'another fixture must survive');
    } finally {
      child?.kill('SIGKILL');
      if (fs.existsSync(marker)) { pids = JSON.parse(fs.readFileSync(marker, 'utf8')); }
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* already stopped */ } }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

const CUTOVER_FILE = path.join('test', 'unit', 'adapters', 'sqlite', 'measurement-store-cutover.test.ts');
const DRAIN_FILE = path.join('test', 'integration', 'sqlite', 'mission-store-drain.test.ts');
const TASK_2521_04_FILES = [
  path.join('test', 'unit', 'adapters', 'backlog', 'legacy-mission-import.test.ts'),
  path.join('test', 'unit', 'application', 'projections', 'board-imported-mission-lifecycle.cases.ts'),
  path.join('test', 'integration', 'backlog', 'legacy-import-trace.integration.test.ts'),
] as const;

/** Confirmed leaking family prefixes (see the file header inventory). */
const FIXTURE_PREFIXES = [
  'px-measure-',
  'task-2521.04-',
  'qwen-',
  'px-target-home-',
  'task-2339-',
] as const;

function runChild(args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; stderr: string }> {
  // node --test refuses to run files inside an inherited test context
  // ("run() is being called recursively ... skipping running files"), so the
  // child gets a clean context: a real focused run, not a skipped one.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('NODE_TEST_')) { delete childEnv[key]; }
  }
  // Nested file workers already provide concurrency, just like the main runner.
  // Avoid multiplying V8 compiler pools for each focused fixture process.
  const child = spawn(process.execPath, ['--v8-pool-size=1', ...args], {
    cwd: REPO_ROOT,
    env: childEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      reject(new Error(`child did not exit within 60s: ${stderr.slice(-500)}`));
    }, 60_000);
    timer.unref();
    child.on('error', (error) => { clearTimeout(timer); reject(new Error(`spawn failed: ${error.message}`)); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

/**
 * Fixture directories under `base` matching any of the given prefixes.
 * Each check runs its child under a private TMPDIR (`base`), so every fixture
 * the child creates lands there: leftovers are attributed by construction,
 * and no other worker's live fixture can be misclassified or removed under
 * concurrent test activity.
 */
function fixtureDirsIn(base: string, prefixes: readonly string[]): string[] {
  let entries: string[];
  try { entries = fs.readdirSync(base); } catch (_) { return []; }
  return entries
    .filter(name => prefixes.some(prefix => name.startsWith(prefix)))
    .filter(name => {
      try { return fs.statSync(path.join(base, name)).isDirectory(); } catch (_) { return false; }
    })
    .map(name => path.join(base, name));
}

/** Roots recorded in the per-worker manifest files under `manifestDir`. */
function manifestRoots(manifestDir: string): string[] {
  const roots = new Set<string>();
  let entries: string[];
  try { entries = fs.readdirSync(manifestDir); } catch (_) { return []; }
  for (const entry of entries) {
    if (!entry.endsWith('.json')) { continue; }
    try {
      const recorded = JSON.parse(fs.readFileSync(path.join(manifestDir, entry), 'utf8'));
      if (Array.isArray(recorded)) { recorded.forEach(root => roots.add(root)); }
    } catch (_) {}
  }
  return [...roots];
}

async function waitFor(condition: () => boolean, what: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) { return; }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return assert.fail(`timed out waiting for ${what}`);
}

test('measurement store fixture leaves no px-measure-* root after teardown', async () => {
  const privateTmp = mkdtemp('task-2577-private-');
  try {
    const { code, stderr } = await runChild([
      '--import', 'tsx',
      '--test',
      '--test-name-pattern=persists an AgentRunMeasurement',
      CUTOVER_FILE,
    ], { TMPDIR: privateTmp });
    assert.equal(code, 0, `focused measurement store scenario must pass: ${stderr.slice(-500)}`);

    const leaked = fixtureDirsIn(privateTmp, ['px-measure-']);
    assert.equal(
      leaked.length,
      0,
      `px-measure-* fixture directories left behind after teardown: ${leaked.join(', ')}`,
    );
  } finally {
    // The repro must not contribute to the leak it detects.
    fs.rmSync(privateTmp, { recursive: true, force: true });
  }
});

test('repeat focused runs of the measurement store family leave zero new px-measure-* dirs', async () => {
  for (let run = 1; run <= 2; run++) {
    const privateTmp = mkdtemp('task-2577-private-');
    try {
      // Each invocation already has a fresh process and TMPDIR for this one file.
      const { code, stderr } = await runChild(['--import', 'tsx', '--test', '--test-isolation=none', CUTOVER_FILE],
        { TMPDIR: privateTmp });
      assert.equal(code, 0, `focused run ${run} of ${CUTOVER_FILE} must pass: ${stderr.slice(-500)}`);
      const leaked = fixtureDirsIn(privateTmp, ['px-measure-']);
      assert.equal(
        leaked.length,
        0,
        `run ${run}: px-measure-* fixture directories left behind: ${leaked.join(', ')}`,
      );
    } finally {
      fs.rmSync(privateTmp, { recursive: true, force: true });
    }
  }
});

// Each creator owns a private run, so cleanup is attributed to that creator
// and real child CPU stays within the existing per-case budget.
for (const file of TASK_2521_04_FILES) {
  test(`a focused run of ${file} leaves no task-2521.04-* dirs`, async () => {
    const privateTmp = mkdtemp('task-2577-private-');
    try {
      const { code, stderr } = await runChild(['--import', 'tsx', '--test', file], { TMPDIR: privateTmp });
      assert.equal(code, 0, `focused ${file} run must pass: ${stderr.slice(-500)}`);

      const leaked = fixtureDirsIn(privateTmp, ['task-2521.04-']);
      assert.equal(
        leaked.length,
        0,
        `task-2521.04-* fixture directories left behind after the focused run: ${leaked.join(', ')}`,
      );
    } finally {
      fs.rmSync(privateTmp, { recursive: true, force: true });
    }
  });
}

test('an interrupted child running the task-2339 drain scenario leaves no orphaned fixture dirs', async () => {
  const manifestDir = mkdtemp('task-2577-manifest-');
  const privateTmp = mkdtemp('task-2577-private-');
  // The owning suite already covers the drain scenario. A child killed during
  // teardown can leave an incomplete V8 file in the outer runner's collector.
  const childEnv: NodeJS.ProcessEnv = { ...process.env, NODE_V8_COVERAGE: undefined,
    PARALLIX_TEST_MANIFEST_DIR: manifestDir, TMPDIR: privateTmp };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('NODE_TEST_')) { delete childEnv[key]; }
  }
  // Detached so the whole process group (node --test parent + per-file worker)
  // can be SIGKILL'd in one call, exactly like the runner's hang watchdog does.
  const child = spawn(process.execPath, [
    '--import', 'tsx',
    '--test',
    '--test-name-pattern=drain resolves only',
    DRAIN_FILE,
  ], { cwd: REPO_ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });

  try {
    // The shared creator boundary registers the fixture root with the worker
    // manifest synchronously; waiting for it proves the registration the
    // runner-boundary cleanup relies on (absent at the parent commit, which
    // used a raw mkdtempSync and never registered).
    await waitFor(
      () => manifestRoots(manifestDir).some(root => path.basename(root).startsWith('task-2339-drain-')),
      'task-2339-drain- fixture root in the worker manifest',
    );
    assert.ok(child.pid);
    process.kill(-child.pid, 'SIGKILL');
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => resolve(), 10_000);
      timer.unref();
      child.on('close', () => { clearTimeout(timer); resolve(); });
    });

    // The same runner-boundary cleanup the suite runner performs on exit.
    cleanupRunnerTempRoots(manifestDir);

    const leaked = fixtureDirsIn(privateTmp, FIXTURE_PREFIXES);
    assert.equal(
      leaked.length,
      0,
      `orphaned fixture directories after interrupted child (runner cleanup ran): ${leaked.join(', ')}`,
    );
  } finally {
    try { if (child.pid !== undefined && child.exitCode === null) { process.kill(-child.pid, 'SIGKILL'); } } catch (_) {}
    fs.rmSync(manifestDir, { recursive: true, force: true });
    fs.rmSync(privateTmp, { recursive: true, force: true });
  }
});
