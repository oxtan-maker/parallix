// Shared fixtures for the PX-0122 dirty-region classification contract: the
// disposable repository, mission edit, preflight and three-way-retry setups
// the suite's cases build on. Real Git over disposable repositories only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { integrationContext } from '../fixtures/integration-context.js';
import { printIntegrationPreflight } from '../../src/adapters/cli/commands/integrate.js';
import { regionMergeIsClean } from '../../src/adapters/git/region-merge-probe.js';

export function runGit(cwd: string, args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

/**
 * A disposable repository on `main` with the mission branch at the shared tip.
 * Cleanup is registered the moment the root is allocated, so a setup failure or
 * a red assertion still removes the worktree and object store.
 */
export function createRepo(t: test.TestContext, files: Readonly<Record<string, string | Buffer>> = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-region-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  runGit(root, ['init', '-q', '-b', 'main']);
  runGit(root, ['config', 'user.email', 'px-0122@test.invalid']);
  runGit(root, ['config', 'user.name', 'PX-0122']);
  const seeded: Record<string, string | Buffer> = { 'README.md': '# fixture\n', ...files };
  for (const [name, content] of Object.entries(seeded)) {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-qm', 'initial']);
  runGit(root, ['branch', `mission/${'task-1410'}`]);
  return root;
}

/** Move the mission branch to the shared tip, apply `content` there, and commit it. */
export function missionEdit(root: string, name: string, content: string | Buffer, message: string) {
  runGit(root, ['checkout', '-q', 'mission/task-1410']);
  const target = path.join(root, name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  runGit(root, ['add', '--', name]);
  runGit(root, ['commit', '-qm', message]);
  runGit(root, ['checkout', '-q', 'main']);
}

export function longFile(lines: number) {
  return Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join('\n') + '\n';
}

export function preflight(root: string, dirtyEntries: string[], missionBranch = 'mission/task-1410') {
  const taskFile = path.join(root, 'backlog', 'tasks', 'task-1410 - prevent-integrate-from-corrupting-main.md');
  const context = integrationContext({
    slug: 'task-1410', branch: missionBranch, currentBranch: 'main',
    missionDir: path.join(root, 'missions', 'task-1410'), missionWorktree: root,
    task: { ok: true, taskFile }, taskStatus: 'ready-for-integration',
    taskAssignee: 'claude', forgejoUser: 'claude', taskAssigneeWarning: null,
    pr: { exists: false }, siblingPrs: [],
    approval: { ok: false, error: 'forgejo-off', reviewState: null },
    baseBranch: 'main', baseWorktree: root, mainBranch: 'main',
    mainDirty: true, mainDirtyEntries: dirtyEntries,
  });
  return printIntegrationPreflight(context, {
    readTokenFn: () => null,
    resolveTokenFileFn: () => null,
    isForgejoReviewEnabledFn: () => false,
    getUnresolvedIndexConflictsFn: () => ({ ok: true as const, files: [] }),
    regionMergeIsCleanFn: regionMergeIsClean,
    log: () => {},
  });
}

/** Seed the mission directory and task file the preflight closeout paths name. */
export function seedCloseout(root: string) {
  const tasksDir = path.join(root, 'backlog', 'tasks');
  const missionDir = path.join(root, 'missions', 'task-1410');
  fs.mkdirSync(tasksDir, { recursive: true });
  fs.mkdirSync(missionDir, { recursive: true });
  fs.writeFileSync(path.join(tasksDir, 'task-1410 - prevent-integrate-from-corrupting-main.md'), '# TASK-1410\n');
  fs.writeFileSync(path.join(missionDir, 'MISSION.md'), '# Mission: task-1410\n');
  runGit(root, ['add', '.']);
  runGit(root, ['commit', '-qm', 'closeout fixtures']);
}

/** Shared three-way-retry fixture: a staged near-context operator edit (optionally
 * with an untracked set, collision files or bulk sets), stashed under the marker,
 * then a landed edit shifting the staged patch context. Returns the repo, seed and
 * stash object id. */
export function retryRestoreFixture(t: test.TestContext, opts: {
  config?: ReadonlyArray<[string, string]>;
  untracked?: number;
  stagedLine?: string;
  /** Untracked files the landing commits byte-identically (an already-exists collision). */
  collision?: Readonly<Record<string, string>>;
  /** Untracked files stashed but not recreated by the landing. */
  untrackedExtra?: Readonly<Record<string, string>>;
  /** ~200-byte bulk paths: staged locally, and a disjoint set landed. */
  bulkStaged?: number;
  bulkLanded?: number;
} = {}) {
  const root = createRepo(t, { 'guide.md': longFile(20) });
  for (const [key, value] of opts.config ?? []) { runGit(root, ['config', key, value]); }
  const seed = longFile(20);
  // The bulk names carry ~200 bytes: the combined staged and landed name list
  // crosses the reader's 1 MiB capture bound (PX-0122 round 11 F36).
  const staged: string[] = [];
  const landed: string[] = [];
  for (let i = 0; i < (opts.bulkStaged ?? 0); i++) {
    const name = 'b'.repeat(190) + `-${String(i).padStart(4, '0')}.txt`;
    staged.push(name);
    fs.writeFileSync(path.join(root, name), 'bulk base\n');
  }
  for (let i = 0; i < (opts.bulkLanded ?? 0); i++) {
    const name = 'c'.repeat(190) + `-${String(i).padStart(4, '0')}.txt`;
    landed.push(name);
    fs.writeFileSync(path.join(root, name), 'bulk base\n');
  }
  if (staged.length + landed.length > 0) {
    runGit(root, ['add', '.']);
    runGit(root, ['commit', '-qm', 'bulk fixture']);
  }
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 5\n', opts.stagedLine ?? 'line 5 operator staged\n'));
  runGit(root, ['add', 'guide.md']);
  for (const name of staged) { fs.appendFileSync(path.join(root, name), 'bulk staged\n'); }
  if (staged.length > 0) { runGit(root, ['add', '-u']); }
  for (let i = 0; i < (opts.untracked ?? 0); i++) {
    fs.writeFileSync(path.join(root, 'é'.repeat(48) + String(i).padStart(4, '0') + '.txt'), '');
  }
  for (const [name, content] of [...Object.entries(opts.collision ?? {}), ...Object.entries(opts.untrackedExtra ?? {})]) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  const hasUntracked = (opts.untracked ?? 0) > 0 || Object.keys(opts.collision ?? {}).length > 0
    || Object.keys(opts.untrackedExtra ?? {}).length > 0;
  runGit(root, ['stash', 'push', ...(hasUntracked ? ['--include-untracked'] : []), '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 2\n', 'line 2 landed\n'));
  for (const name of landed) { fs.appendFileSync(path.join(root, name), 'bulk landed\n'); }
  for (const [name, content] of Object.entries(opts.collision ?? {})) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  return { root, seed, stashOid };
}

export const PX0122_STASH_MARKER = 'integrate:task-px-0122: temporary integration checkout stash';

/** A spawnSync-shaped GitReader over the case-owned repository. */
export function gitRunner(root: string) {
  return (args: string[]) => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
}

/**
 * The staged-recovery collision state (PX-0122 round 7 F22, round 12 F39): the
 * operator stages a guide edit and an untracked config, optionally one extra
 * staged addition or one tracked binary update the landing leaves unchanged
 * (round 13 F42); the landing edits a distant guide line and commits the
 * identical config; the recovery state re-applies the staged edit over the
 * landed state. Returns the repo and the retained stash object id.
 */
export function stagedRecoveryFixture(t: test.TestContext, extraStaged?: { name: string; content: string },
  binaryStaged?: { name: string; base: Buffer; updated: Buffer }) {
  const root = createRepo(t, { 'guide.md': longFile(40), ...(binaryStaged ? { [binaryStaged.name]: binaryStaged.base } : {}) });
  const seed = longFile(40);
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 35\n', 'line 35 operator staged\n'));
  if (extraStaged) { fs.writeFileSync(path.join(root, extraStaged.name), extraStaged.content); }
  if (binaryStaged) { fs.writeFileSync(path.join(root, binaryStaged.name), binaryStaged.updated); }
  runGit(root, ['add', 'guide.md', ...(extraStaged ? [extraStaged.name] : []), ...(binaryStaged ? [binaryStaged.name] : [])]);
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 2\n', 'line 2 landed\n'));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  fs.writeFileSync(path.join(root, 'guide.md'),
    seed.replace('line 2\n', 'line 2 landed\n').replace('line 35\n', 'line 35 operator staged\n'));
  runGit(root, ['add', 'guide.md']);
  if (extraStaged) { fs.writeFileSync(path.join(root, extraStaged.name), extraStaged.content); runGit(root, ['add', extraStaged.name]); }
  if (binaryStaged) { fs.writeFileSync(path.join(root, binaryStaged.name), binaryStaged.updated); runGit(root, ['add', binaryStaged.name]); }
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  return { root, stashOid };
}

/**
 * The CRLF-before-attribute state (PX-0122 round 12 F40): a CRLF guide blob is
 * committed before a text=auto attribute without renormalizing, the mission
 * branch splits there and edits the top, and the receiving worktree edits the
 * far end; both edits retain CRLF. With `renormalizeMission` the mission
 * instead writes LF bytes, deliberately renormalizing the blob (round 13 F41).
 * Returns the repo.
 */
export function crlfAttributeFixture(t: test.TestContext, opts: { renormalizeMission?: boolean } = {}) {
  const root = createRepo(t);
  runGit(root, ['config', 'core.autocrlf', 'false']);
  const lfSeed = longFile(40);
  const crlf = (text: string) => Buffer.from(text.split('\n').join('\r\n'), 'binary');
  fs.writeFileSync(path.join(root, 'guide.md'), crlf(lfSeed));
  runGit(root, ['add', 'guide.md']);
  runGit(root, ['commit', '-qm', 'seed CRLF']);
  fs.writeFileSync(path.join(root, '.gitattributes'), 'guide.md text=auto\n');
  runGit(root, ['add', '.gitattributes']);
  runGit(root, ['commit', '-qm', 'text attribute']);
  runGit(root, ['branch', '-f', 'mission/task-1410']);
  seedCloseout(root);
  const missionTop = lfSeed.replace('line 1\n', 'line 1 mission edit\n');
  missionEdit(root, 'guide.md', opts.renormalizeMission ? missionTop : crlf(missionTop), 'mission top edit');
  fs.writeFileSync(path.join(root, 'guide.md'), crlf(lfSeed.replace('line 40\n', 'line 40 operator note\n')));
  return root;
}

/**
 * The classification suite's landing cases drive the real public entries (px
 * integrate CLI and the board integration service) over the repair fixture: an
 * approved mission over a dirty same-file checkout. The fixture owns PARALLIX_HOME
 * and cwd and restores them on close.
 */
const { openRepairFixture } = await import('../lib/integration-repair-fixture.js');
const { createMissionApplicationServices } = await import('../../src/composition/mission-services.js');
const { createBoardIntegrateService } = await import('../../src/composition/application-services.js');
const { NO_EXECUTION_ACTIVITY } = await import('../../src/application/recording/execution-activity-recorder.js');
const { setLogger } = await import('../../src/application/presentation/cli-format.js');
const { setWorkflowLaunchPort } = await import('../../src/adapters/agents/agents.js');
export const { run } = await import('../../src/composition/create-cli.js');
export { createMissionApplicationServices, createBoardIntegrateService, NO_EXECUTION_ACTIVITY };

/** A dirty-same-file landing fixture: capture logger, no-agent guard, mission and operator edits. */
export async function openDirtyLandingFixture(t: test.TestContext, slug: string) {
  const guide = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const fixture = await openRepairFixture({ slug, state: 'approved-review',
    gateCommand: 'test -f feature.txt', baseFiles: { 'guide.md': guide },
    featureFiles: { 'guide.md': `mission guidance\n${guide}` } });
  t.after(() => fixture.close());
  const output: string[] = [];
  const capture = (message: unknown) => { output.push(String(message)); return String(message); };
  const previousLogger = setLogger({ log: capture, error: capture });
  t.after(() => setLogger(previousLogger));
  let launches = 0;
  setWorkflowLaunchPort(() => { launches++; return assert.fail('the approved shortcut must not start an agent'); });
  t.after(() => setWorkflowLaunchPort(null));
  // The approved mission adds guidance at the top of guide.md; the receiving
  // checkout alone carries an unrelated local edit of the same file (PX-0122).
  fs.writeFileSync(path.join(fixture.repo, 'guide.md'), `${guide}operator local note\n`);
  return { ...fixture, guide, output, capture, launches: () => launches };
}
