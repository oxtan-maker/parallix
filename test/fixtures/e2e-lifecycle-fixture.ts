import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import childProcess from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { reviewJoinPolicyArtifact } from '../unit/application/verification-policy/policy-artifact.fixture.js';
import { seedGit } from './git-repository.js';
import { bundleWorkflowChild } from './workflow-bundle.js';
import { mkdtemp } from '../helpers/temp-dir.js';

// Share the canonical CLI bundle so cold tsx compilation stays out of the lifecycle worker.
const { lifecycleCli } = await bundleWorkflowChild();
const {
  run, configureMissionWriteAuthorization, resolveCanonicalRepositoryId,
  readIntegrationGateResult, clearOperatorStateCache, readFixtureReview,
}: typeof import('./e2e-lifecycle-fake-agent-preload.js') = await import(pathToFileURL(lifecycleCli).href);

export { readIntegrationGateResult };

export function runGit(cwd: string, args: readonly string[]) {
  const result = childProcess.spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.error) { throw result.error; }
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function commandDir(command: string) {
  const resolved = maybeCommandPath(command);
  if (!resolved) {
    throw new Error(`Could not resolve command on PATH: ${command}`);
  }
  return resolved;
}

function maybeCommandPath(command: string) {
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) {continue;}
    const candidate = path.join(directory, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }
  return null;
}

function writeExecutable(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  fs.chmodSync(filePath, 0o755);
}

function postIntegrateHookMarkerPath(repoRoot: string) {
  return path.join(path.dirname(repoRoot), 'post-integrate-hook.log');
}

function createTask(repoRoot: string, slug: string, title: string) {
  const taskPath = path.join(repoRoot, 'backlog', 'tasks', `${slug} - ${title.replace(/\s+/g, '-').toLowerCase()}.md`);
  const taskId = slug.toUpperCase();
  const body = [
    '---',
    `id: ${taskId}`,
    `title: ${title}`,
    'status: backlog',
    'assignee: []',
    "created_date: '2026-07-01 00:00'",
    'labels: [ai_sdlc]',
    'dependencies: []',
    '---',
    '',
    '## Description',
    '',
    'End-to-end lifecycle probe.',
    ''
  ].join('\n');
  fs.writeFileSync(taskPath, body, 'utf8');
  return taskPath;
}

interface LifecycleRepository {
  slug: string;
  title: string;
  reusableVerification?: boolean;
}

function setupRepository(tmpRoot: string, repoRoot: string, { slug, title, reusableVerification = true }: LifecycleRepository) {
  const binDir = path.join(repoRoot, 'bin');
  const reviewTmpDir = path.join(tmpRoot, 'review-artifacts');

  fs.mkdirSync(path.join(repoRoot, 'backlog', 'tasks'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'backlog', 'completed'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'backlog', 'archive'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(reviewTmpDir, { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, 'home'), { recursive: true });
  // Commit a single independent reviewer's launcher policy with the fixture.
  const agents = JSON.parse(fs.readFileSync(new URL('../../config/agents.json', import.meta.url), 'utf8'));
  agents.steps.review.eligible = ['codex', 'custom'];
  fs.writeFileSync(path.join(repoRoot, 'config', 'agents.json'), JSON.stringify(agents));

  fs.symlinkSync('/usr/bin/node', path.join(binDir, 'node'));
  fs.symlinkSync(commandDir('git'), path.join(binDir, 'git'));
  fs.symlinkSync(commandDir('bash'), path.join(binDir, 'bash'));
  fs.symlinkSync(commandDir('id'), path.join(binDir, 'id'));
  fs.symlinkSync(commandDir('ps'), path.join(binDir, 'ps'));
  // Git mutation admission uses the real kernel lease and its execution shell.
  fs.symlinkSync(commandDir('flock'), path.join(binDir, 'flock'));
  fs.symlinkSync(commandDir('sh'), path.join(binDir, 'sh'));
  const postIntegrateScript = path.join(repoRoot, 'scripts', 'e2e-post-integrate-hook.sh');
  writeExecutable(postIntegrateScript, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    `printf 'slug=%s base_worktree=%s base_branch=%s variant=%s\\n' "$INTEGRATE_HOOK_SLUG" "$INTEGRATE_HOOK_BASE_WORKTREE" "$INTEGRATE_HOOK_BASE_BRANCH" "$INTEGRATE_HOOK_VARIANT" >> ${JSON.stringify(postIntegrateHookMarkerPath(repoRoot))}`,
    ''
  ].join('\n'));
  const preCommitScript = path.join(repoRoot, 'scripts', 'e2e-pre-commit-hook.sh');
  // The hook change has to stay verification-neutral: integrate admits the tests run recorded by the
  // review step, and the gate adapter only carries a run across a tagged patch-version bump of a
  // release manifest (TASK-2872.02). A bump of an arbitrary file would strand the mission.
  fs.writeFileSync(path.join(repoRoot, 'package.json'), `${JSON.stringify({ name: 'e2e-probe', version: '1.0.0' }, null, 2)}\n`, 'utf8');
  const bumpedManifest = JSON.stringify({ name: 'e2e-probe', version: '1.0.1' }, null, 2);
  writeExecutable(preCommitScript, ['#!/usr/bin/env bash', 'set -euo pipefail', `printf '%s\\n' '${bumpedManifest}' > package.json`, ''].join('\n'));

  const adapters = {
    tasks: { provider: 'backlog-md', storage: 'backlog', stateMap: 'config/state-map.json' },
    agents: { models: { custom: 'stub/custom' } },
    missions: { baseDir: 'missions', branchPrefix: 'mission/', worktreePattern: '../<repo>-<slug>' },
    ...(reusableVerification ? { verification: { command: ':', defaultArea: 'all', integrationCoverage: {
      command: ':', checks: { lifecycle: ['lifecycle-gate'] },
    } } } : {}),
    gates: { preIntegration: [{ key: 'lifecycle-gate', command: ':', order: 1 }] },
    review: { provider: 'none', tmpDir: reviewTmpDir },
    integrate: {
      postIntegrateCommand: `./${path.relative(repoRoot, postIntegrateScript)}`,
      preCommitCommand: `./${path.relative(repoRoot, preCommitScript)}`,
    },
  };

  // POMDP owns verification scheduling and an unusable artifact starts no work, so the repository pins a usable one.
  const policy = reviewJoinPolicyArtifact();
  policy.vectors.push({ action: 'merge', values: policy.states.map(() => 9) });
  fs.writeFileSync(path.join(repoRoot, 'config', 'time-policy.json'), JSON.stringify(policy));
  fs.writeFileSync(path.join(repoRoot, 'workflow.config.json'), JSON.stringify({
    product: {
      name: 'e2e-probe',
      targetUser: 'tests'
    },
    verificationPolicy: { artifact: 'config/time-policy.json' },
    adapters
  }, null, 2));

  fs.writeFileSync(path.join(repoRoot, 'config', 'state-map.json'), JSON.stringify({
    ready: 'refined',
    approved: 'ready-for-integration'
  }, null, 2));

  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# E2E Probe\n', 'utf8');
  createTask(repoRoot, slug, title);
  fs.writeFileSync(path.join(repoRoot, '.gitignore'), '.workflow/\n', 'utf8');

  // `git init -b` was added in Git 2.28. Keep this real-Git E2E compatible
  // with older installations by creating the initial branch separately.
  seedGit(repoRoot, [
    ['init'],
    ['checkout', '-b', 'main'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'Parallix E2E'],
    ['config', 'maintenance.auto', 'false'],
    ['add', '.'],
    ['commit', '-m', 'initial test repo'],
  ]);
}

function workflowEnv(tmpRoot: string, repoRoot: string, stateHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '0',
    FORGEJO_USER: 'custom',
    // Both integration hooks use a login shell. Give that shell a fixture home
    // so the real hook dispatch never runs the operator's startup files.
    HOME: path.join(tmpRoot, 'home'),
    PRIMARY_WORKTREE: repoRoot,
    PARALLIX_HOME: stateHome,
    PARALLIX_CUSTOM_ADMISSION_HOME: stateHome,
    PARALLIX_TERMINAL_TRANSCRIPT_DIR: path.join(tmpRoot, 'transcripts'),
    PARALLIX_TERMINAL_STATE_DIR: path.join(tmpRoot, 'terminal'),
    PARALLIX_TEST_NO_FORGEJO: '1',
    PARALLIX_NO_BUBBLEWRAP: '1',
    PATH: path.join(repoRoot, 'bin'),
  };
  // A lifecycle check may be launched from an owned operation. Its fence,
  // lease and classifier credentials belong to the caller's environment.
  for (const key of [
    'PARALLIX_GATE_OWNER', 'PARALLIX_GIT_ADMISSION', 'PARALLIX_CUSTOM_ADMISSION_REPOSITORY',
    'PARALLIX_WORKFLOW_OPERATION', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_AGENT_LAUNCH',
    'PARALLIX_MISSION_TERMINAL', 'PARALLIX_MISSION_SOCKET', 'PARALLIX_OPERATION_CAPTURE',
    'BASH_ENV', 'ENV', 'XDG_CONFIG_HOME',
    'JEV_CODE_PROVIDER', 'TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'AI_GATEWAY_API_KEY',
  ]) {
    delete env[key];
  }
  return env;
}

/**
 * The fixture worker stands in for a workflow-owned operation. Measurements recorded under it must join to a
 * retained operation row, as they do in production, or the policy cannot model the Mission's history.
 */
function retainFixtureOperation(repositoryId: ReturnType<typeof resolveCanonicalRepositoryId>, env: NodeJS.ProcessEnv, slug: string | null) {
  const databasePath = path.join(env.PARALLIX_HOME ?? '', 'parallix.db');
  if (slug === null || !env.PARALLIX_HOME || !fs.existsSync(databasePath)) { return; }
  const id = `lifecycle-fixture:${slug}`, at = new Date().toISOString();
  const database = new DatabaseSync(databasePath);
  try {
    database.prepare('INSERT OR IGNORE INTO workflow_operations (id, repository_id, mission_id, request_key, generation, phase, record_json) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run(id, repositoryId, slug, id, 'completed', JSON.stringify({ id, repositoryId, missionId: slug, requestKey: id,
        command: 'review:submit', phase: 'completed', generation: 1, providerStarted: false, agent: null, reviewer: null, owner: null,
        originalStatus: 'review', previousAssignee: null, createdAt: at, updatedAt: at, reason: null }));
  } finally { database.close(); }
}

interface CliOptions {
  cwd?: string;
  allowFailure?: boolean;
  invokeFromTarget?: boolean;
}

async function runWorkflow(target: string, env: NodeJS.ProcessEnv, args: string[], { allowFailure = false, invokeFromTarget = false }: CliOptions,
  retainOperation: (_slug: string | null) => void) {
  const previousCwd = process.cwd();
  const previous = new Map(Object.entries(process.env));
  const previousStdoutWrite = process.stdout.write;
  const previousStderrWrite = process.stderr.write;
  let stdout = '';
  let stderr = '';
  // This fixture executes the worker body with an in-process fake agent.
  // Keep writes scoped to its explicit mission, without spawning an owner
  // process that cannot inherit the fake launcher port.
  // Free-text drafts allocate their px identity during intake. Bind that
  // identity on the first write, then keep the same single-mission fence.
  let authorizedSlug = args[0] === 'draft' && !/^(?:task-[a-z0-9-]+|px-\d+)$/.test(args[1]) ? null : args[1];
  // The retained fixture operation carries generation 1, so the fence must name it:
  // POMDP reads the rebase join through that identity and starts no work without it.
  configureMissionWriteAuthorization({ operationId: `lifecycle-fixture:${args[1]}`, generation: 1, async assert(id) {
    if (authorizedSlug === null) {
      assert.match(id, /^px-\d+$/, 'free-text intake must allocate a DB-owned mission identity');
      authorizedSlug = id;
    }
    assert.equal(id, authorizedSlug, 'the fixture worker may write only its invoked mission');
  } });
  try {
    if (invokeFromTarget) { process.chdir(target); }
    for (const key of Object.keys(process.env)) {
      if (!(key in env)) { delete process.env[key]; }
    }
    Object.assign(process.env, env);
    retainOperation(authorizedSlug);
    process.stdout.write = ((chunk, ...args) => {
      // node --test serializes its worker events as binary writes. Preserve
      // those events while capturing the CLI's text output.
      if (typeof chunk !== 'string') { return Reflect.apply(previousStdoutWrite, process.stdout, [chunk, ...args]) as boolean; }
      stdout += chunk; return true;
    }) as typeof process.stdout.write;
    process.stderr.write = ((chunk, ...args) => {
      if (typeof chunk !== 'string') { return Reflect.apply(previousStderrWrite, process.stderr, [chunk, ...args]) as boolean; }
      stderr += chunk; return true;
    }) as typeof process.stderr.write;
    const status = await run(args, {
      baseCwd: target,
      log: line => { stdout += `${line}\n`; return ''; },
      error: line => { stderr += `${line}\n`; return ''; },
    });
    if (!allowFailure && status !== 0) {
      throw new Error(`px ${args.join(' ')} failed (status=${status})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    }
    return { status, stdout, stderr };
  } finally {
    configureMissionWriteAuthorization(null);
    if (invokeFromTarget) { process.chdir(previousCwd); }
    process.stdout.write = previousStdoutWrite;
    process.stderr.write = previousStderrWrite;
    for (const key of Object.keys(process.env)) {
      if (!previous.has(key)) { delete process.env[key]; }
    }
    Object.assign(process.env, Object.fromEntries(previous));
  }
}

function worktreePathFor(repoRoot: string, slug: string) {
  return path.resolve(repoRoot, '..', `${path.basename(repoRoot)}-${slug}`);
}

function pauseAfterWorktreeFixture(tmpRoot: string, repoRoot: string, worktree: string) {
  const readyMarker = process.env.PARALLIX_E2E_WORKTREE_READY_MARKER || '';
  if (!readyMarker) { return; }
  fs.writeFileSync(readyMarker, JSON.stringify({
    tmpRoot,
    repoRoot,
    worktree,
    pid: process.pid,
  }), 'utf8');
  // TASK-2212 kills the fixture process group after observing the marker.
  // SIGSTOP gives the parent a deterministic interruption point without a
  // timed sleep or polling delay in the lifecycle suite.
  if (process.platform !== 'win32') {
    process.kill(process.pid, 'SIGSTOP');
  }
}

// The detached watcher has a private pipe from the fixture worker. EOF is
// delivered on normal teardown and when a signal kills the worker, so the
// watcher can reclaim the entire case without polling a process ID.
function watchInterruptedFixture(root: string, cleanupMarker: string) {
  const source = `
    const fs = require('node:fs');
    const [root, marker] = process.argv.slice(1);
    process.stdin.once('end', () => {
      fs.rmSync(root, { recursive: true, force: true });
      if (marker) fs.writeFileSync(marker, 'cleaned\\n', 'utf8');
    });
    process.stdin.resume();
  `;
  // Do not leave raw coverage from the detached watcher in the runner's area.
  const env = { ...process.env };
  delete env.NODE_V8_COVERAGE;
  const watcher = childProcess.spawn(process.execPath, ['--input-type=commonjs', '-e', source, root, cleanupMarker], {
    detached: true, stdio: ['pipe', 'ignore', 'ignore'], env,
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null } | Error>(resolve => {
    watcher.once('error', resolve);
    watcher.once('close', (code, signal) => resolve({ code, signal }));
  });
  return async () => {
    watcher.stdin.end();
    const result = await exited;
    if (result instanceof Error) { throw result; }
    assert.equal(result.code, 0, `fixture cleanup watcher exited with ${result.signal ?? result.code}`);
  };
}

function discoverAdhocSlug(repoRoot: string) {
  const parent = path.dirname(repoRoot);
  const prefix = `${path.basename(repoRoot)}-px-`;
  const worktree = fs.readdirSync(parent).find(name => name.startsWith(prefix));
  return worktree ? worktree.slice(path.basename(repoRoot).length + 1) : null;
}

function postIntegrateHookLines(repoRoot: string) {
  const marker = postIntegrateHookMarkerPath(repoRoot);
  return fs.existsSync(marker)
    ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean)
    : [];
}

interface LifecycleFixture {
  tmpRoot: string;
  repoRoot: string;
  stateHome: string;
  cli(args: string[], options?: CliOptions): Promise<{ status: number; stdout: string; stderr: string }>;
  worktreePath(slug: string): string;
  discoverAdhocSlug(): string | null;
  pauseAfterWorktree(worktree: string): void;
  postIntegrateHookLines(): string[];
  readReview(slug: string, worktree: string): ReturnType<typeof readFixtureReview>;
}

// Callbacks run serially because the in-process CLI temporarily owns cwd,
// environment and output streams.
export async function withLifecycleFixture<T>(
  task: LifecycleRepository,
  exercise: (fixture: LifecycleFixture) => Promise<T>,
): Promise<T> {
  const keepTmp = process.env.PARALLIX_E2E_KEEP_TMP === '1';
  const cleanupMarker = process.env.PARALLIX_E2E_CLEANUP_MARKER || '';
  const tmpRoot = keepTmp ? fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-e2e-')) : mkdtemp('parallix-e2e-');
  const repoRoot = path.join(tmpRoot, 'repo');
  const stateHome = path.join(tmpRoot, 'parallix-home');
  let finishWatching: (() => Promise<void>) | undefined;
  try {
    if (!keepTmp || cleanupMarker) { finishWatching = watchInterruptedFixture(tmpRoot, cleanupMarker); }
    setupRepository(tmpRoot, repoRoot, task);
    fs.mkdirSync(stateHome);
    fs.writeFileSync(path.join(stateHome, 'agents.local.json'), '{"blocklist":{}}\n', 'utf8');
    const env = workflowEnv(tmpRoot, repoRoot, stateHome);
    const repositoryId = resolveCanonicalRepositoryId(repoRoot);
    return await exercise({
      tmpRoot, repoRoot, stateHome,
      cli: (args, options = {}) => runWorkflow(options.cwd ?? repoRoot, env, args, options,
        slug => retainFixtureOperation(repositoryId, env, slug)),
      worktreePath: slug => worktreePathFor(repoRoot, slug),
      discoverAdhocSlug: () => discoverAdhocSlug(repoRoot),
      pauseAfterWorktree: worktree => pauseAfterWorktreeFixture(tmpRoot, repoRoot, worktree),
      postIntegrateHookLines: () => postIntegrateHookLines(repoRoot),
      readReview: (slug, worktree) => readFixtureReview(slug, worktree, env),
    });
  } finally {
    try {
      await clearOperatorStateCache();
    } finally {
      try {
        await finishWatching?.();
      } finally {
        if (!keepTmp) { fs.rmSync(tmpRoot, { recursive: true, force: true }); }
      }
    }
  }
}
