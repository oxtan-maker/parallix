// Historical regression provenance: TASK-2225, TASK-2279.
// Behavior-owned suite (TASK-2622.17, unit): packageRoot() resolution and the runtime AssetStore routing of
// shipped prompts, templates and configuration. Legacy case names unchanged.
//
// Sections keep their historical provenance:
//   task-2225 packageRoot() asset-resolution hardening (was test/task-2225-package-root.test.ts)
//   task-2279 AssetStore routing (was test/task-2279-assets-and-rollback-shim.test.ts)
import test, { describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRepairPromptReader } from '../../../../src/adapters/assets/repair-prompts.js';
import os from 'node:os';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../../lib/module-mock.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
const packageRootModule = mockModule<typeof import('../../../../src/adapters/filesystem/package-root.js')>('../../../../src/adapters/filesystem/package-root.js', import.meta.url);
const reviewPrompts = mockModule<typeof import('../../../../src/adapters/review/review-prompts.js')>('../../../../src/adapters/review/review-prompts.js', import.meta.url);
const draft = mockModule<typeof import('../../../../src/adapters/cli/commands/draft.js')>('../../../../src/adapters/cli/commands/draft.js', import.meta.url);
const active = mockModule<typeof import('../../../../src/adapters/cli/commands/active.js')>('../../../../src/adapters/cli/commands/active.js', import.meta.url);
const stateMap = mockModule<typeof import('../../../../src/adapters/config/state-map.js')>('../../../../src/adapters/config/state-map.js', import.meta.url);
const agentConfig = mockModule<typeof import('../../../../src/adapters/agents/agent-config.js')>('../../../../src/adapters/agents/agent-config.js', import.meta.url);
const runtimeMatrix = mockModule<typeof import('../../../../src/adapters/agents/runtime-matrix.js')>('../../../../src/adapters/agents/runtime-matrix.js', import.meta.url);
const stats = mockModule<typeof import('../../../../src/adapters/cli/commands/stats.js')>('../../../../src/adapters/cli/commands/stats.js', import.meta.url);
const reviewLoop = mockModule<typeof import('../../../../src/adapters/review/review-loop.js')>('../../../../src/adapters/review/review-loop.js', import.meta.url);
// The provider port lives in its own module since the file-size-cap extraction
// (TASK-2892.02 repair): declaring it re-links it past the pass-1 cache so the
// review-adapter and git facades below reach its ensureReachable bootstrap path.
const reviewProviderPort = mockModule<typeof import('../../../../src/adapters/review/review-provider-port.js')>('../../../../src/adapters/review/review-provider-port.js', import.meta.url);
const reviewAdapter = mockModule<typeof import('../../../../src/adapters/review/review-adapter.js')>('../../../../src/adapters/review/review-adapter.js', import.meta.url);
const gitModule = mockModule<typeof import('../../../../src/adapters/git/git.js')>('../../../../src/adapters/git/git.js', import.meta.url);
await installModuleMocks();

// ---- task-2225 packageRoot asset resolution is independent of the working directory ----
describe("packageRoot asset resolution is independent of the working directory", () => {
  test.afterEach(() => mock.restoreAll());
  // task-2225 — TS migration phase T2: packageRoot() asset-resolution hardening.
  //
  // Proves the packageRoot() helper resolves the Parallix package root from a
  // module import.meta.dirname without consulting process.cwd(), and that every migrated
  // package-owned asset lookup still resolves to its intended asset even when the
  // process CWD is a temporary directory outside the checkout.
  //
  // See MISSION docs/adr/0044-workflow-distribution-model.md §6, §9 and
  // src/adapters/filesystem/package-root.ts.
  const { packageRoot } = packageRootModule;

  // The real checkout root, resolved from this test's own directory.
  const ROOT = packageRoot(import.meta.dirname);

  function readPkgName(root: string) {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name;
  }

  // Run `fn` with process.cwd() set to a fresh temp dir outside the checkout,
  // restoring the original CWD (and cleaning up) afterwards.
  function withTempCwd(fn: (_arg0: string) => void) {
    const original = process.cwd();
    const tmp = registeredMkdtemp('px-t2225-');
    try {
      process.chdir(tmp);
      return fn(tmp);
    } finally {
      process.chdir(original);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  async function withTempCwdAsync(fn: (_arg0: string) => void | Promise<void>) {
    const original = process.cwd();
    const tmp = registeredMkdtemp('px-t2225-');
    try {
      process.chdir(tmp);
      return await fn(tmp);
    } finally {
      process.chdir(original);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }

  test('packageRoot resolves the checkout root by package name', () => {
    assert.equal(readPkgName(ROOT), '@magnusekdahl/parallix');
  });

  test('packageRoot walks up from any nested module dir to the same root', () => {
    for (const dir of [
      'src/adapters',
      'src/adapters/filesystem',
      'src/adapters/cli/commands',
      'src/adapters/review',
      'src/adapters/agents',
    ]) {
      assert.equal(
        packageRoot(path.join(ROOT, dir)),
        ROOT,
        `packageRoot(${dir}) should resolve to the checkout root`,
      );
    }
  });

  test('packageRoot does not consult process.cwd()', () => {
    const fromOutsideCheckout = withTempCwd(() => packageRoot(path.join(ROOT, 'src', 'adapters', 'filesystem')));
    assert.equal(fromOutsideCheckout, ROOT);
    // Also confirm passing the temp CWD itself (no matching ancestor) throws
    // rather than silently succeeding via a CWD fallback.
    withTempCwd((tmp: string) => {
      assert.throws(() => packageRoot(tmp), /could not find a package\.json named @magnusekdahl\/parallix/);
    });
  });

  test('packageRoot throws when no matching ancestor package.json exists', () => {
    assert.throws(() => packageRoot(os.tmpdir()), /@magnusekdahl\/parallix/);
  });

  test('packageRoot rejects an empty starting directory', () => {
    assert.throws(() => packageRoot(''), /non-empty string/);
  });

  // Every migrated package-owned asset, keyed by the relative path each call
  // site now derives via `path.join(packageRoot(import.meta.dirname), ...)`. `mustExist`
  // assets are shipped files; the remaining entries ship only their directory
  // (the leaf file is created/downloaded at runtime), so we assert the parent
  // directory resolves under the root instead.
  const MIGRATED_ASSETS = [
    { rel: 'prompts/review.md', mustExist: true },                 // review-prompts.ts
    { rel: 'prompts/act-on-review.md', mustExist: true },          // review-prompts.ts
    { rel: 'prompts/draft.md', mustExist: true },                  // draft.ts
    { rel: 'templates/mission-scaffold.md', mustExist: true },     // draft.ts
    { rel: 'prompts/execute.md', mustExist: true },                // active.ts
    { rel: 'config/agents.json', mustExist: true },                // agent-config.ts, runtime-matrix.ts
    { rel: 'config/state-map.json', mustExist: true },             // state-map.ts
    { rel: 'scripts/bootstrap.sh', mustExist: false },             // review-loop.ts
  ];

  test('every migrated asset resolves under the package root from a temp CWD', () => {
    withTempCwd(() => {
      for (const { rel, mustExist } of MIGRATED_ASSETS) {
        const resolved = path.join(packageRoot(path.join(ROOT, 'src', 'adapters', 'filesystem')), ...rel.split('/'));
        assert.equal(resolved, path.join(ROOT, ...rel.split('/')), `${rel} must resolve under the root`);
        if (mustExist) {
          assert.ok(fs.existsSync(resolved), `${rel} must exist as a shipped asset`);
        } else {
          // The shipped directory must exist even when the leaf file does not.
          assert.ok(fs.existsSync(path.dirname(resolved)), `${path.dirname(rel)}/ must exist`);
        }
      }
    });
  });

  test('every migrated call site resolves its package asset from a temp CWD', async () => {
    await withTempCwdAsync(async () => {
      // Load every migrated module after changing CWD, then invoke the paths that
      // consume a shipped asset. This verifies the call-site resolver, rather
      // than only exercising packageRoot() with a synthetic module directory.

      assert.match(reviewPrompts.buildReviewPrompt({
        reviewer: 'codex', branch: 'mission/task-2225', implementer: 'codex', attempt: 1, repoRoot: ROOT,
      }), /Mode: review/);
      assert.match(draft.buildDraftPrompt('task-2225', { rootDir: ROOT }), /Mode: draft/);
      assert.match(active.buildExecutePrompt('task-2225', '', { rootDir: ROOT }), /Mode: execute/);
      assert.deepEqual(stateMap.loadStateMap(), JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'state-map.json'), 'utf8')));
      assert.deepEqual(agentConfig.readAgentConfig().steps, JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'agents.json'), 'utf8')).steps);
      assert.equal(runtimeMatrix.buildAutonomousReviewMatrix().configPath, path.join(ROOT, 'config', 'agents.json'));

      // TASK-2322.08: stats.ts no longer resolves any shipped package asset —
      // `data/stats.seed.csv` and the whole stats-path resolver chain are gone.
      assert.equal('resolveStatsPath' in stats, false);

      // The bootstrap path is used only when the provider is unavailable. Drive
      // that branch of the review provider mechanism and assert the command.
      mock.method(reviewAdapter, 'isProviderEnabled', () => true);
      mock.method(reviewAdapter, 'providerAvailable', async () => false);
      mock.method(gitModule, 'run', (command: Parameters<(typeof gitModule)["run"]>[0], args: Parameters<(typeof gitModule)["run"]>[1]) => {
        assert.equal(command, 'bash');
        assert.deepEqual(args, [path.join(ROOT, 'scripts', 'bootstrap.sh')]);
        return { status: 1, signal: null, stdout: '', stderr: '' };
      });
      const ports = reviewLoop.createReviewLoopPorts('task-2225', { executionContext: missionExecutionContext({ missionId: 'task-2225', missionWorktree: ROOT }) }, { log: () => {}, error: () => {} });
      assert.equal(await ports.provider!.ensureReachable(), false, 'a failed bootstrap leaves the provider unreachable');
    });
  });
});

// ---- task-2279 shipped prompts and configuration route through the runtime AssetStore ----
describe("shipped prompts and configuration route through the runtime AssetStore", () => {
  const ROOT = path.resolve(import.meta.dirname, '..', '..', '..', '..');
  const assetStoreSource = fs.readFileSync(path.join(ROOT, 'src/adapters/assets/runtime-assets.ts'), 'utf8');

  test('task-2279 routes shipped prompts and configuration through the runtime AssetStore', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'build', 'asset-manifest.json'), 'utf8'));
    for (const asset of [
      'config/agents.json', 'config/state-map.json',
      'prompts/act-on-review-core.md', 'prompts/act-on-review.md',
      'prompts/draft-core.md', 'prompts/draft.md',
      'prompts/execute-core.md', 'prompts/execute.md',
      'prompts/review-core.md', 'prompts/review.md',
      'prompts/repair.md',
      'templates/mission-scaffold.md',
    ]) {
      assert.match(assetStoreSource, new RegExp(`'${asset.replace('.', '\\.')}'`));
      assert.ok(manifest.assets.some((entry: { key: string; sha256?: string }) => entry.key === asset && entry.sha256), `${asset} must be in the canonical asset manifest`);
    }

    for (const file of [
      'src/adapters/cli/commands/draft-prompts.ts',
      'src/adapters/cli/commands/active.ts',
      'src/adapters/review/review-prompts.ts',
      'src/adapters/agents/agent-config.ts',
      'src/adapters/config/state-map.ts',
    ]) {
      const source = fs.readFileSync(path.join(ROOT, file), 'utf8');
      // Launch points and the config loader read shipped assets through the
      // runtime AssetStore: review/config/state-map directly, the three prompt
      // launch points through the assembleStagePrompt two-file loading path.
      assert.match(source, /runtimeAssetStore\.readText|assembleStagePrompt/);
      assert.doesNotMatch(source, /packageRoot\(import.meta.dirname\).*'(prompts|templates|config)'/);
    }
  });

  test('repair prompt sections come from the runtime asset without adjacent sections (TASK-2821)', () => {
    const reader = createRepairPromptReader({ readText: key => {
      assert.equal(key, 'prompts/repair.md');
      return '# Repair\n\n## authority\n\nInvestigate the test intent.\n\n## gate\n\nRun the exact check.\n';
    } });
    assert.equal(reader('authority'), 'Investigate the test intent.');
    assert.equal(reader('gate'), 'Run the exact check.');
    assert.throws(() => reader('checkpoint'), /Missing repair prompt section: checkpoint/);
  });
});
