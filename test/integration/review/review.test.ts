import { reviewVerdictFixture } from '../../helpers/review-verdict-fixture.js';
import type { ReviewStateInstanceReader } from '../../../src/adapters/review/review-state.js';
import { reviewStateWriterFixture } from '../../helpers/review-state-writer.js';
import { rebaseWorkflowFixture } from '../../helpers/rebase-workflow-fixture.js';
import type { RebaseWorkflowPort } from '../../../src/application/ports/rebase-workflow.js';
import { forgejoApiFixture, forgejoAsyncApiFixture } from '../../fixtures/forgejo-api.js';
import type { ReviewStateData } from "../../../src/application/ports/review-persistence.js";
import type { ParallixConfiguration } from "../../../src/application/ports/configuration.js";
type ForgejoOptions = NonNullable<Parameters<typeof import("../../../src/adapters/forgejo/forgejo-pr.js").createPr>[3]>;


// We test the pure validation logic that runs before any agent is launched.
// The actual loop body (agent launch, Forgejo polling) requires runtime-dependent
// launchers and a live Forgejo; those are covered by manual proof artifacts (PROOF.md).
//
// All tests derive a unique mission slug from the shared base 'task-test-review'
// appended with the process PID so parallel test runs (e.g. multiple agents
// running the suite simultaneously) do not collide on shared /tmp artifact files.
//
// IMPORTANT: AI agents (Codex, Claude, etc.) often leave artifact files behind in
// /tmp when they run the review loop. These cause consumeReviewerArtifacts and
// consumeImplementerArtifacts to detect "incomplete artifacts" (partial files exist
// so hasAny=true but required pairs are missing) and exit early with exit(1).
//
// The test.beforeEach hook cleans up these artifacts. If you ever need to manually
// inspect what an agent left behind, temporarily comment out the cleanup below.

import { resolveConfiguration } from '../../../src/composition/config.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { ReviewCommandUseCase } from '../../../src/application/review-command-use-case.js';
import { createReviewCommand } from '../../../src/interfaces/cli/review.js';
import { withReviewMutationContext } from '../../helpers/mission-mutation-context.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
const fmt = mockModule<typeof import('../../../src/application/presentation/cli-format.js')>('../../../src/application/presentation/cli-format.js', import.meta.url);
const verifyReviewModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);
const rebaseBeforeReviewRoundModule = mockModule<typeof import('../../../src/adapters/review/rebase.js')>('../../../src/adapters/review/rebase.js', import.meta.url);
const pollForReviewModule = mockModule<typeof import('../../../src/adapters/review/review-polling.js')>('../../../src/adapters/review/review-polling.js', import.meta.url);
const pollForDispositionModule = mockModule<typeof import('../../../src/adapters/review/review-polling.js')>('../../../src/adapters/review/review-polling.js', import.meta.url);
// (moved there during the review-loop migration); mock that module, not review-loop.js.
const getLatestReviewForPrModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const getLatestDispositionForPrModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const getLatestDispositionModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const getLatestReviewModule = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const applyAgentFallbackModule = mockModule<typeof import('../../../src/adapters/review/review-agent-fallback.js')>('../../../src/adapters/review/review-agent-fallback.js', import.meta.url);
const ReviewStateModule = mockModule<typeof import('../../../src/adapters/review/review-state.js')>('../../../src/adapters/review/review-state.js', import.meta.url);
const buildMetadataFooterModule = mockModule<typeof import('../../../src/adapters/review/review-artifacts.js')>('../../../src/adapters/review/review-artifacts.js', import.meta.url);
const commentRoundModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);
const submitReviewRoundModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);
const submitForReviewModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);
const showReviewStatusModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);
const consumeImplementerArtifactsModule = mockModule<typeof import('../../../src/adapters/review/review-artifacts.js')>('../../../src/adapters/review/review-artifacts.js', import.meta.url);
const consumeReviewerArtifactsModule = mockModule<typeof import('../../../src/adapters/review/review-artifacts.js')>('../../../src/adapters/review/review-artifacts.js', import.meta.url);
const createEventHandlerModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
const { verifyReview, readComments, pushRound } = verifyReviewModule;
const review = (args: string[], options: NonNullable<Parameters<typeof verifyReviewModule.createReviewWorkflowAdapter>[0]> = {}) =>
  createReviewCommand(new ReviewCommandUseCase(verifyReviewModule.createReviewWorkflowAdapter(withReviewMutationContext(options))))(args, options);
const { rebaseBeforeReviewRound } = rebaseBeforeReviewRoundModule;
const { pollForReview } = pollForReviewModule;
const { pollForDisposition } = pollForDispositionModule;
const { POLL_TIMEOUT, isPollTimeout } = pollForReviewModule;
const { getLatestReviewForPr } = getLatestReviewForPrModule;
const { getLatestDispositionForPr } = getLatestDispositionForPrModule;
const { getLatestDisposition } = getLatestDispositionModule;
const { getLatestReview } = getLatestReviewModule;
const { applyAgentFallback } = applyAgentFallbackModule;
const { ReviewState } = ReviewStateModule;
const { buildMetadataFooter } = buildMetadataFooterModule;
const { commentRound } = commentRoundModule;
const { submitReviewRound } = submitReviewRoundModule;
const { submitForReview, closeMissionPr } = submitForReviewModule;
const { showReviewStatus } = showReviewStatusModule;
const { consumeImplementerArtifacts } = consumeImplementerArtifactsModule;
const { consumeReviewerArtifacts } = consumeReviewerArtifactsModule;

// Base mission slug — append process.pid for isolation between parallel runs.
const TEST_SLUG = `task-test-review-${process.pid}`;
const hermeticLoopCollaborators = {
  gitFn: () => ({ signal: null,  status: 0, stdout: 'main\n', stderr: '' }),
  recordStageStatsSafeFn: async () => {},
  transitionTaskFn: async () => true,
};
const persistenceCommitted = async () => ({ outcome: 'committed' as const });
// Dry-run tests assert local loop setup, not provider behavior. Make that
// boundary explicit so they cannot probe the workstation's Forgejo service.
const isolatedDryRun = { isForgejoReviewEnabledFn: () => false };

// Isolate stats writes to a temp PARALLIX_HOME so test runs never pollute
// the real operator stats.csv (recordStageStatsSafe writes there via
// recordStageStats/recordReviewStats/recordActiveStats).
let _prevParallixHome: string | undefined;
let _tmpHome: string;
test.beforeEach(() => {
  _tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'review-test-home-'));
  _prevParallixHome = process.env.PARALLIX_HOME;
  process.env.PARALLIX_HOME = _tmpHome;
});
test.afterEach(() => {
  if (_prevParallixHome === undefined) delete process.env.PARALLIX_HOME;
  else process.env.PARALLIX_HOME = _prevParallixHome;
  fs.rmSync(_tmpHome, { recursive: true, force: true });
});

// Artifact files that consumeReviewerArtifacts / consumeImplementerArtifacts look for.
// Partial sets (e.g. only review-findings.md without review-outcome.md) cause the
// consumer to return { consumed: true, ok: false } which triggers exit(1).
const ARTIFACT_NAMES = [
  'review-findings.md', 'review-outcome.md', 'review-verdict.txt',
  'round-resolution.md', 'review-disposition.txt',
];
function cleanupArtifacts() {
  const tmpDir = '/tmp';
  for (const name of ARTIFACT_NAMES) {
    try { fs.unlinkSync(path.join(tmpDir, `${TEST_SLUG}-${name}`)); } catch (_) { /* ignore */ }
  }
}
test.beforeEach(() => { cleanupArtifacts(); });

function runGitOrThrow(args: string[], options: Omit<childProcess.SpawnSyncOptionsWithStringEncoding, 'encoding'> = {}) {
  const result = childProcess.spawnSync('git', args, {
    encoding: 'utf8',
    ...options
  });
  if (result.error && result.status !== 0) {
    throw result.error;
  }
  if (typeof result.status === 'number' && result.status !== 0) {
    const error = Object.assign(new Error((result.stderr || result.stdout || `git ${args.join(' ')} failed`).trim()), { result });
    throw error;
  }
  return result.stdout || '';
}

// The watcher body runs in a separate `node -e` process, so it is written as
// source text rather than as a function serialized with `toString()`: this file
// is transpiled before it runs, and the transpiler rewrites function bodies
// (name-preserving `__name(...)` wrappers) into a form that no longer evaluates
// standalone. It is plain CommonJS with no closure over this module.
function cleanInterruptedReviewFixtureSource(parentPid: number, root: string): string {
  return `
    const fs = require('node:fs');
    const parentPid = ${JSON.stringify(parentPid)};
    const root = ${JSON.stringify(root)};
    const isAlive = () => {
      try {
        process.kill(parentPid, 0);
        return true;
      } catch (_) {
        return false;
      }
    };
    while (isAlive()) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
    }
    fs.rmSync(root, { recursive: true, force: true });
  `;
}

function watchInterruptedReviewFixture(root: string) {
  // The watcher outlives the test process and exits after the enclosing run may
  // already be reading raw V8 coverage; an inherited coverage directory leaves a
  // half-written file that fails the whole run ("coverage file is empty").
  const watcherEnv = { ...process.env };
  delete watcherEnv.NODE_V8_COVERAGE;
  const watcher = childProcess.spawn(process.execPath, [
    '-e', cleanInterruptedReviewFixtureSource(process.pid, root)
  ], { detached: true, stdio: 'ignore', env: watcherEnv });
  watcher.unref();
}

async function passingPreReviewGate() {
  return { ok: true as const, area: 'all' as const, command: 'test gate', exitCode: 0, stdout: '', stderr: '' };
}

async function captureExit(fn: () => unknown | Promise<unknown>) {
  const originalExit = process.exit;
  const originalError = console.error;
  const originalLog = console.log;
  const errors: (string | unknown)[] = [];
  const logs: (string | unknown)[] = [];
  let exitCode: { value: Parameters<typeof process.exit>[0] } = { value: null };

  process.exit = (code) => {
    exitCode.value = code;
    throw new Error(`process.exit(${code})`);
  };
  console.error = (...args) => errors.push(args.join(' '));
  console.log = (...args) => logs.push(args.join(' '));

  const oldLogger = fmt.setLogger({
    log: (msg) => logs.push(msg),
    error: (msg) => errors.push(msg),
  });

  try {
    await fn();
  } catch (err) {
    if (!(err instanceof Error) || !err.message.startsWith('process.exit(')) throw err;
  } finally {
    process.exit = originalExit;
    console.error = originalError;
    console.log = originalLog;
    fmt.setLogger(oldLogger);
  }

  return { exitCode: exitCode.value, errors, logs };
}








test('verifyReview handles task status edge cases', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const exitCodes: number[] = [];

  const baseOptions = {
    log: (m: string) => logs.push(m),
    error: (m: string) => errors.push(m),
    exit: (c: number) => exitCodes.push(c),
    resolveWorktreeFn: () => null,
    findMissionDirFn: () => '/tmp/mission',
    getCurrentBranchFn: () => `mission/${TEST_SLUG}`,
    getPrStatusFn: () => ({ raw: '', title: undefined, merged: false, url: undefined, createdAt: null,  exists: true as const, state: 'open', number: 41 }),
    findMissionAreaFn: () => 'docs',
    runFn: () => ({ signal: null, stdout: '', stderr: '',  status: 0 }),
    getAcceptanceCriteriaFn: () => [],
    formatMatrixSummaryFn: () => [],
    buildAutonomousReviewMatrixFn: () => ({ step: 'review', agents: [], configPath: '', configPresent: false, launchers: {} }),
    readReviewStateFn: () => null,
    cwdFn: () => '/tmp/visualBoard'
  } satisfies Partial<NonNullable<Parameters<typeof verifyReview>[2]>>;

  // 1. Task not found
  await verifyReview(TEST_SLUG, false, {
    ...baseOptions,
    resolveTaskFileFn: () => ({ matches: [],  ok: false as const, reason: 'missing' as const })
  });
  assert.ok(logs.some(l => l.includes('not found in backlog/tasks/')), 'Should log task not found');

  // 2. Task ambiguous
  logs.length = 0;
  await verifyReview(TEST_SLUG, false, {
    ...baseOptions,
    resolveTaskFileFn: () => ({ ok: false as const, reason: 'ambiguous' as const, matches: ['a.md', 'b.md'] })
  });
  assert.ok(logs.some(l => l.includes('Backlog task resolution is ambiguous')), 'Should log ambiguous task');

  // 3. Task status DONE
  logs.length = 0;
  await verifyReview(TEST_SLUG, false, {
    ...baseOptions,
    resolveTaskFileFn: () => ({ matches: ['task.md'],  ok: true as const, taskFile: 'task.md' }),
    getTaskStatusFn: () => 'done'
  });
  assert.ok(logs.some(l => l.includes('Backlog task: task is already done/integrated')), 'Should log done task error');

  // 4. Task status ACTIVE (warning)
  logs.length = 0;
  await verifyReview(TEST_SLUG, false, {
    ...baseOptions,
    resolveTaskFileFn: () => ({ matches: ['task.md'],  ok: true as const, taskFile: 'task.md' }),
    getTaskStatusFn: () => 'active'
  });
  assert.ok(logs.some(l => l.includes('Backlog task: task.md is still active')), 'Should log active task warning');

  // 5. Unexpected task status
  logs.length = 0;
  await verifyReview(TEST_SLUG, false, {
    ...baseOptions,
    resolveTaskFileFn: () => ({ matches: ['task.md'],  ok: true as const, taskFile: 'task.md' }),
    getTaskStatusFn: () => 'backlog'
  });
  assert.ok(logs.some(l => l.includes('Backlog task: unexpected status backlog')), 'Should log unexpected status error');
});

test('verifyReview handles PR state edge cases', async () => {
  const logs: string[] = [];
  const errors: string[] = [];
  const exitCodes: number[] = [];

  const baseOptions = {
    log: (m: string) => logs.push(m),
    error: (m: string) => errors.push(m),
    exit: (c: number) => exitCodes.push(c),
    resolveWorktreeFn: () => null,
    findMissionDirFn: () => '/tmp/mission',
    getCurrentBranchFn: () => `mission/${TEST_SLUG}`,
    resolveTaskFileFn: () => ({ matches: ['task.md'],  ok: true as const, taskFile: 'task.md' }),
    getTaskStatusFn: () => 'review',
    findMissionAreaFn: () => 'docs',
    runFn: () => ({ signal: null, stdout: '', stderr: '',  status: 0 }),
    getAcceptanceCriteriaFn: () => [],
    formatMatrixSummaryFn: () => [],
    buildAutonomousReviewMatrixFn: () => ({ step: 'review', agents: [], configPath: '', configPresent: false, launchers: {} }),
    readReviewStateFn: () => null,
    isForgejoReviewEnabledFn: () => true,
    cwdFn: () => '/tmp/visualBoard'
  } satisfies Partial<NonNullable<Parameters<typeof verifyReview>[2]>>;

  // 1. PR closed/merged
  await verifyReview(TEST_SLUG, false, {
    ...baseOptions,
    getPrStatusFn: () => ({ raw: '', title: undefined, url: undefined, createdAt: null,  exists: true as const, state: 'closed', merged: true, number: 41 })
  });
  assert.ok(logs.some(l => l.includes('Review PR: expected an open PR, got state=closed merged=true')), 'Should log PR state error');

  // 2. PR missing
  logs.length = 0;
  await verifyReview(TEST_SLUG, false, {
    ...baseOptions,
    getPrStatusFn: () => ({ exists: false as const, raw: 'Not found' })
  });
  assert.ok(logs.some(l => l.includes('Review PR: Not found')), 'Should log PR missing error');
});

test('verifyReview handles gate failures', async () => {
  const logs: string[] = [];
  const exitCodes: number[] = [];

  // The reviewer gate resolves its command from the review root (cwdFn when no
  // worktree resolves); the default is no validation, so configure a gate in a
  // temp root to exercise the failure path (the injected runFn makes that gate
  // command fail).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'review-gate-'));
  fs.writeFileSync(
    path.join(tmp, 'workflow.config.json'),
    JSON.stringify({ adapters: { verification: { command: 'npm test' } } })
  );
  const origCwd = process.cwd();
  process.chdir(tmp);
  try {
    await verifyReview(TEST_SLUG, false, {
      log: (m: string) => logs.push(m),
      error: () => {},
      exit: (c: number) => exitCodes.push(c),
      resolveWorktreeFn: () => null,
      findMissionDirFn: () => '/tmp/mission',
      getCurrentBranchFn: () => `mission/${TEST_SLUG}`,
      resolveTaskFileFn: () => ({ matches: ['task.md'],  ok: true as const, taskFile: 'task.md' }),
      getTaskStatusFn: () => 'review',
      getPrStatusFn: () => ({ raw: '', title: undefined, merged: false, url: undefined, createdAt: null,  exists: true as const, state: 'open', number: 41 }),
      findMissionAreaFn: () => 'docs',
      runFn: () => ({ signal: null, stdout: '', stderr: '',  status: 1 }), // Fails
      getAcceptanceCriteriaFn: () => [],
      formatMatrixSummaryFn: () => [],
      buildAutonomousReviewMatrixFn: () => ({ step: 'review', agents: [], configPath: '', configPresent: false, launchers: {} }),
      readReviewStateFn: () => null,
      // Hermetic: point at the temp dir holding the workflow.config.json written
      // above. A hardcoded developer-machine path here made the gate read no
      // config and return status 0, so the injected runFn failure never surfaced.
      cwdFn: () => tmp
    });
  } finally {
    process.chdir(origCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  assert.ok(logs.some(l => l.includes('Reviewer gate failed.')), 'Should log gate failure');
  assert.deepEqual(exitCodes, [1], 'A failed reviewer gate must reject verification');
});








test('review helper functions and error paths', async () => {
  const { pollForReview, pollForDisposition } = pollForReviewModule;
  const logs: string[] = [];
  const errors: string[] = [];
  const exitCodes: number[] = [];

  const baseOptions = {
    log: (m: string) => logs.push(m),
    error: (m: string) => errors.push(m),
    exit: (c: number) => exitCodes.push(c),
    inferSlugFn: (s) => s || 'test-slug',
    getPrStatusFn: () => ({ raw: '',  exists: false as const }),
    readReviewStateFn: () => null,
    readFileSync: (p: string) => { if (p === 'fail.md') throw new Error('read fail'); return 'content'; }
  } satisfies Partial<NonNullable<Parameters<typeof review>[1]>>;

  // 1. review usage error (missing slug)
  await review([], { ...baseOptions, inferSlugFn: () => null });
  assert.deepEqual(exitCodes, [1]);
  assert.ok(errors[0].includes('Usage: px review'), 'Should show usage');

  // 2. review status (PR not found)
  logs.length = 0;
  exitCodes.length = 0;
  await review(['test-slug', '--status'], { ...baseOptions });
  assert.ok(logs.some(l => l.includes('No persisted review state found')), 'Should log PR not found');

  // 3. readTextFlag error path
  errors.length = 0;
  exitCodes.length = 0;
  await review(['test-slug', '--comment-file', 'fail.md'], { ...baseOptions });
  assert.deepEqual(exitCodes, [1, 1]);
  assert.ok(errors[0].includes('Could not read comment from fail.md'), 'Should log read error');

  // 4. Polling helpers - No token warning
  const originalLog = console.log;
  try {
    console.log = (m: unknown) => { assert.ok(typeof m === 'string'); return logs.push(m); };
    logs.length = 0;
    const reviewResult = await pollForReview(41, 'user', 'since', null, { configuration: resolveConfiguration(process.env) });
    assert.equal(reviewResult, null);
    assert.ok(logs.some(l => l.includes('No Forgejo token — skipping review-outcome poll')), 'Should log review token warning');

    logs.length = 0;
    const dispResult = await pollForDisposition(41, 'user', 'since', null, { configuration: resolveConfiguration(process.env) });
    assert.equal(dispResult, null);
    assert.ok(logs.some(l => l.includes('No Forgejo token — skipping disposition poll')), 'Should log disposition token warning');
  } finally {
    console.log = originalLog;
  }
});

test('review function missing argument and env var error paths', async () => {
  const errors: string[] = [];
  const exitCodes: number[] = [];

  const baseOptions = {
    error: (m: string) => errors.push(m),
    exit: (c: number) => exitCodes.push(c),
    inferSlugFn: (s) => s || 'test-slug',
    readReviewStateFn: (slug: string) => (new ReviewState(slug, { reviewer: 'codex', implementer: 'codex' })),
    readCommentsFn: (slug, options) => readComments(slug, { ...options, readTokenFn: () => 'token', getCommentsFn: async () => [], isForgejoReviewEnabledFn: () => true })
  } satisfies Partial<NonNullable<Parameters<typeof review>[1]>>;

  // 1. --comments should use review-state identity without needing FORGEJO_USER
  await review(['test-slug', '--comments'], { ...baseOptions });
  assert.ok(!errors.some(e => e.includes('Cannot determine Forgejo user')), 'Should not require FORGEJO_USER for --comments');

  // 2. --comment missing message
  errors.length = 0;
  await review(['test-slug', '--comment'], { ...baseOptions });
  assert.ok(errors.some(e => e.includes('--comment requires text')), 'Should error on missing message for --comment');

  // 3. --submit-review missing outcome
  errors.length = 0;
  await review(['test-slug', '--submit-review'], { ...baseOptions });
  assert.ok(errors.some(e => e.includes('--submit-review requires an outcome')), 'Should error on missing outcome for --submit-review');
});









/**
 * In-process rebase-workflow seam (TASK-2377.02). `rebaseBeforeReviewRound` no
 * longer spawns `px rebase`, so these tests drive the `RebaseWorkflowPort`.
 */
function inProcessWorkflow(runs: string[][], { exitCode = 0, port = {}, onRun = null }: { exitCode?: number; port?: Partial<RebaseWorkflowPort>; onRun?: ((port: RebaseWorkflowPort) => void | Promise<void>) | null } = {}): Pick<NonNullable<Parameters<typeof rebaseBeforeReviewRound>[1]>, 'createRebaseWorkflowPortFn' | 'runRebaseWorkflowFn'> {
  return {
    createRebaseWorkflowPortFn: () => rebaseWorkflowFixture({ exit: () => {}, ...port }),
    runRebaseWorkflowFn: async (args, workflowPort) => {
      runs.push(args);
      if (onRun) { await onRun(workflowPort); }
      workflowPort.exit(exitCode);
    },
  };
}

test('rebaseBeforeReviewRound succeeds after a clean rebase', async () => {
  const logs: string[] = [];
  const errors: string[] = [];

  const workflowRuns: string[][] = [];
  const result = await rebaseBeforeReviewRound('task-1087', {
    executionContext: missionExecutionContext({ missionId: 'task-1087', missionWorktree: '/tmp/worktree' }),
    isForgejoReviewEnabledFn: () => true,
    ...inProcessWorkflow(workflowRuns),
    log: message => logs.push(message),
    error: message => errors.push(message)
  });

  assert.deepEqual(result, { ok: true, sharedFileConflicts: false, hookFailure: false });
  assert.deepEqual(workflowRuns, [['task-1087', '--push']], 'the rebase workflow runs in-process, not as a CLI subprocess');
  assert.ok(logs.some(message => message.includes('Rebasing mission/task-1087')));
  assert.ok(logs.some(message => message.includes('Pre-review rebase completed')));
  assert.deepEqual(errors, []);
});

test('rebaseBeforeReviewRound reports shared-file conflicts with recovery instructions', async () => {
  const logs: string[] = [];
  const errors: string[] = [];

  const result = await rebaseBeforeReviewRound('task-1087', {
    executionContext: missionExecutionContext({ missionId: 'task-1087', missionWorktree: '/tmp/worktree' }),
    isForgejoReviewEnabledFn: () => true,
    ...inProcessWorkflow([], {
      exitCode: 1,
      port: {
        resolveConflictsForMission: () => ({
          ok: true as const, conflictFiles: ['src/shared.js'], missionSpecificFiles: [], sharedFiles: ['src/shared.js'],
        }),
      },
      onRun: (workflowPort) => { workflowPort.resolveConflictsForMission('task-1087', 'lib', {}); },
    }),
    log: message => logs.push(message),
    error: message => errors.push(message)
  });

  assert.equal(result.ok, false);
  assert.equal(result.sharedFileConflicts, true);
  assert.equal(result.hookFailure, false);
  assert.deepEqual(result.failure, {
    kind: 'conflict', operation: 'rebase', sharedFiles: ['src/shared.js'],
  }, `Expected typed shared-file evidence, got: ${JSON.stringify(result.failure)}`);
  assert.equal(
    errors.filter(message => message.includes('Shared-file rebase conflicts detected')).length,
    1,
    `Expected one shared-file failure message, got: ${errors.join(' | ')}`
  );
  assert.ok(
    logs.some(message => message.includes('Resolve the conflicts in the worktree, then re-run: px review task-1087')),
    `Expected recovery instructions, got logs: ${logs.join(' | ')}`
  );
});

test('rebaseBeforeReviewRound derives sharedFileConflicts from sharedFiles when the conflict-resolution agent launches', async () => {
  const launches: string[] = [];
  const startAgent: RebaseWorkflowPort['startAgent'] = async (step) => { launches.push(step); return { agent: 'claude', result: { status: 1 } }; };

  const result = await rebaseBeforeReviewRound('task-1087', {
    executionContext: missionExecutionContext({ missionId: 'task-1087', missionWorktree: '/tmp/worktree' }),
    isForgejoReviewEnabledFn: () => true,
    ...inProcessWorkflow([], {
      exitCode: 1,
      port: {
        startAgent,
        resolveConflictsForMission: () => ({
          ok: true as const, conflictFiles: ['src/shared.js'], missionSpecificFiles: [], sharedFiles: ['src/shared.js'],
        }),
      },
      onRun: async (workflowPort) => {
        // The workflow launches the resolver through the unwrapped port method.
        assert.equal(workflowPort.startAgent, startAgent, 'startAgent must reach the workflow unwrapped');
        workflowPort.resolveConflictsForMission('task-1087', 'lib', {});
        await workflowPort.startAgent('conflict-resolution', { prompt: 'Resolve fixture conflicts', worktree: '/tmp/worktree', slug: 'task-1087' });
      },
    }),
    log: () => {},
    error: () => {},
  });

  assert.deepEqual(launches, ['conflict-resolution']);
  assert.equal(result.sharedFileConflicts, true);
  assert.deepEqual(result.failure, { kind: 'conflict', operation: 'rebase', sharedFiles: ['src/shared.js'] });
});

test('rebaseBeforeReviewRound reports non-conflict rebase failures', async () => {
  const logs: string[] = [];
  const errors: string[] = [];

  const result = await rebaseBeforeReviewRound('task-1087', {
    executionContext: missionExecutionContext({ missionId: 'task-1087', missionWorktree: '/tmp/worktree' }),
    isForgejoReviewEnabledFn: () => true,
    ...inProcessWorkflow([], { exitCode: 1 }),
    log: message => logs.push(message),
    error: message => errors.push(message)
  });

  assert.equal(result.ok, false);
  assert.equal(result.sharedFileConflicts, false);
  assert.equal(result.hookFailure, false);
  assert.ok(result.failure != null);
  assert.equal(result.failure.kind, 'other');
  assert.ok(errors.some(message => message.includes('Rebase failed before launching reviewer')));
  assert.ok(
    logs.every(message => !message.includes('Resolve the conflicts in the worktree')),
    `Did not expect shared-conflict recovery instructions, got logs: ${logs.join(' | ')}`
  );
});



test('pollForReview waits asynchronously between retries', async () => {
  const sleeps: number[] = [];
  let attempts = 0;

  const state = await pollForReview(41, 'claude', '2026-04-18T10:00:00Z', 'fake-token', { configuration: resolveConfiguration(process.env),
    async getLatestReviewForPrFn() {
      attempts += 1;
      return attempts === 2 ? { state: 'APPROVED', submittedAt: '2026-04-18T10:01:00Z', body: 'Reviewed', revision: 'reviewed-A', actor: 'claude' } : null;
    },
    async sleepFn(ms) {
      sleeps.push(ms);
    }
  });

  assert.deepEqual(state, { state: 'APPROVED', submittedAt: '2026-04-18T10:01:00Z', body: 'Reviewed', revision: 'reviewed-A', actor: 'claude' });
  assert.equal(attempts, 2);
  assert.deepEqual(sleeps, [10_000]);
});

test('pollForDisposition waits asynchronously between retries', async () => {
  const sleeps: number[] = [];
  let attempts = 0;

  const disposition = await pollForDisposition(41, 'codex', '2026-04-18T10:00:00Z', 'fake-token', { configuration: resolveConfiguration(process.env),
    async getLatestDispositionForPrFn() {
      attempts += 1;
      return attempts === 2 ? 'CHANGES_MADE' : null;
    },
    async sleepFn(ms) {
      sleeps.push(ms);
    }
  });

  assert.equal(disposition, 'CHANGES_MADE');
  assert.equal(attempts, 2);
  assert.deepEqual(sleeps, [10_000]);
});

test('pollForReview honours caller intervalMs and timeoutMs and returns timeout sentinel on timeout', async () => {
  const sleeps: number[] = [];

  // Simulated clock so the "timeout" fires after a few iterations without real time passing.
  const originalNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;

  try {
    const state = await pollForReview(99, 'claude', '2026-04-18T10:00:00Z', 'fake-token', { configuration: resolveConfiguration(process.env),
      intervalMs: 250,
      timeoutMs: 1000,
      async getLatestReviewForPrFn() {
        return null; // reviewer never posts
      },
      async sleepFn(ms) {
        sleeps.push(ms);
        fakeNow += ms;
      }
    });

    assert.ok(isPollTimeout(state), 'expected timeout sentinel when reviewer never posts before timeout');
    assert.deepEqual(sleeps, [250, 250, 250, 250], 'expected four 250ms sleeps within a 1s window');
  } finally {
    Date.now = originalNow;
  }
});

test('pollForReview emits a progress line on every tick when verbose=true', async () => {
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (msg) => logs.push(String(msg));

  let attempts = 0;
  try {
    const state = await pollForReview(42, 'claude', '2026-04-18T10:00:00Z', 'fake-token', { configuration: resolveConfiguration(process.env),
      intervalMs: 5,
      timeoutMs: 10_000,
      verbose: true,
      async getLatestReviewForPrFn() {
        attempts += 1;
        return attempts === 3 ? { state: 'COMMENT', submittedAt: '2026-04-18T10:01:00Z', body: 'Review comment', revision: 'reviewed-A', actor: 'claude' } : null;
      },
      async sleepFn() {}
    });

    assert.deepEqual(state, { state: 'COMMENT', submittedAt: '2026-04-18T10:01:00Z', body: 'Review comment', revision: 'reviewed-A', actor: 'claude' });
    const stillWaitingLines = logs.filter(l => l.includes('still waiting'));
    // verbose=true -> should log on every tick we didn't already return on (attempts 1 and 2).
    assert.equal(stillWaitingLines.length, 2, `expected 2 progress lines, got: ${logs.join(' | ')}`);
  } finally {
    console.log = originalLog;
  }
});

test('resolvePollTimeoutMs honours AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS env override', async () => {
  const previous = process.env.AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS;
  process.env.AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS = '500';

  const originalNow = Date.now;
  let fakeNow = 2_000_000_000_000;
  Date.now = () => fakeNow;

  try {
    const state = await pollForReview(43, 'claude', '2026-04-18T10:00:00Z', 'fake-token', { configuration: resolveConfiguration(process.env),
      intervalMs: 100,
      // timeoutMs intentionally omitted so the env override resolves the default.
      async getLatestReviewForPrFn() { return null; },
      async sleepFn(ms) { fakeNow += ms; }
    });
    assert.ok(isPollTimeout(state), 'expected timeout sentinel on timeout');
    // Bounded both sides: if the env override were ignored, fakeNow would advance past the
    // default 600_000ms timeout (many intervalMs=100 iterations), not sit just past 500ms.
    const elapsed = fakeNow - 2_000_000_000_000;
    assert.ok(elapsed >= 500, `expected env timeout (500ms) to fire; elapsed=${elapsed}`);
    assert.ok(elapsed < 1000, `expected env timeout to cap well under 1s; elapsed=${elapsed} (env override ignored?)`);
  } finally {
    Date.now = originalNow;
    if (previous === undefined) delete process.env.AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS;
    else process.env.AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS = previous;
  }
});

test('pollForDisposition misses comment if created_at is slightly before sinceIso (clock skew)', async () => {
  const prNumber = 41;
  const implementerUser = 'gemini';
  const sinceIso = '2026-04-26T10:00:05.000Z';
  const token = 'fake-token';

  // Comment posted at 10:00:04, 1s before sinceIso
  const mockComments = [
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:04Z',
      body: 'Autonomous review disposition: CHANGES_MADE'
    }
  ];

  let callCount = 0;
  const getLatestDispositionForPrFn: NonNullable<NonNullable<Parameters<typeof pollForDisposition>[4]>["getLatestDispositionForPrFn"]> = async (prNum, user, since) => {
    callCount++;
    const eligible = mockComments.filter(c =>
      c.user.login === user && c.created_at >= since
    );
    return eligible.length > 0 ? 'CHANGES_MADE' : null;
  };

  const disposition = await pollForDisposition(prNumber, implementerUser, sinceIso, token, { configuration: resolveConfiguration(process.env),
    getLatestDispositionForPrFn,
    timeoutMs: 100,
    intervalMs: 10,
    sleepFn: async () => {}
  });

  assert.ok(isPollTimeout(disposition), 'expected timeout sentinel when comment missed due to clock skew');
  assert.ok(callCount > 1);
});

test('pollForDisposition finds comment with stable round start time despite clock skew from launch', async () => {
  const prNumber = 41;
  const implementerUser = 'gemini';
  const token = 'fake-token';

  // Round starts at 10:00:00
  const roundStartedAt = '2026-04-26T10:00:00.000Z';

  // Agent launched at 10:00:05
  // Comment posted at 10:00:03 (due to 2s clock skew from launch)
  const mockComments = [
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:03Z',
      body: 'Autonomous review disposition: CHANGES_MADE'
    }
  ];

  const getLatestDispositionForPrFn: NonNullable<NonNullable<Parameters<typeof pollForDisposition>[4]>["getLatestDispositionForPrFn"]> = async (prNum, user, since) => {
    const eligible = mockComments.filter(c =>
      c.user.login === user && c.created_at >= since
    );
    return eligible.length > 0 ? 'CHANGES_MADE' : null;
  };

  // Using roundStartedAt instead of agent launch time
  const disposition = await pollForDisposition(prNumber, implementerUser, roundStartedAt, token, { configuration: resolveConfiguration(process.env),
    getLatestDispositionForPrFn,
    timeoutMs: 100,
    intervalMs: 10,
    sleepFn: async () => {}
  });

  assert.strictEqual(disposition, 'CHANGES_MADE');
});

test('pollForDisposition finds already-posted comment when resuming a round', async () => {
  const prNumber = 41;
  const implementerUser = 'gemini';
  const token = 'fake-token';

  // Previous run started at 10:00:00
  const originalStartedAt = '2026-04-26T10:00:00.000Z';

  // Agent posted at 10:00:10
  const mockComments = [
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:10Z',
      body: 'Autonomous review disposition: CHANGES_MADE'
    }
  ];

  // We restart at 10:00:20
  const resumeTime = '2026-04-26T10:00:20.000Z';

  const getLatestDispositionForPrFn: NonNullable<NonNullable<Parameters<typeof pollForDisposition>[4]>["getLatestDispositionForPrFn"]> = async (prNum, user, since) => {
    const eligible = mockComments.filter(c =>
      c.user.login === user && c.created_at >= since
    );
    return eligible.length > 0 ? 'CHANGES_MADE' : null;
  };

  // WRONG: If we used resumeTime as sinceIso, we would miss it (old code behavior)
  // Now returns POLL_TIMEOUT instead of null on timeout
  const missed = await pollForDisposition(prNumber, implementerUser, resumeTime, token, { configuration: resolveConfiguration(process.env),
    getLatestDispositionForPrFn,
    timeoutMs: 50,
    intervalMs: 10,
    sleepFn: async () => {}
  });
  assert.ok(isPollTimeout(missed), 'expected timeout sentinel when comment missed due to wrong sinceIso');

  // CORRECT: Using the original startedAt from persisted state
  const found = await pollForDisposition(prNumber, implementerUser, originalStartedAt, token, { configuration: resolveConfiguration(process.env),
    getLatestDispositionForPrFn,
    timeoutMs: 50,
    intervalMs: 10,
    sleepFn: async () => {}
  });
  assert.strictEqual(found, 'CHANGES_MADE');
});

test('getLatestReviewForPr correctly handles mixed-precision ISO timestamps', async () => {

  // sinceIso is without milliseconds
  const sinceIso = '2026-04-26T10:00:00Z';

  const mockReviews = [
    {
      user: { login: 'codex' },
      submitted_at: '2026-04-26T10:00:00.500Z',
      state: 'CHANGES_REQUESTED'
    }
  ];

  const apiCall = forgejoAsyncApiFixture(async () => ({ ok: true as const, data: mockReviews }));

  const review = await getLatestReviewForPr(41, 'codex', sinceIso, 'fake-token', { apiCall });
  assert.ok(review, 'Should have found the review');
  assert.strictEqual(review.state, 'CHANGES_REQUESTED');
});

test('getLatestReviewForPr accepts a human request after round start but excludes stale approval', async () => {
  const review = await getLatestReviewForPr(41, 'codex', '2026-04-26T10:00:00Z', 'fake-token', {
    apiCall: forgejoAsyncApiFixture(async () => ({ ok: true as const, data: [
      { user: { login: 'codex' }, submitted_at: '2026-04-26T09:59:59Z', state: 'APPROVED' },
      { user: { login: 'human' }, submitted_at: '2026-04-26T10:00:01Z', state: 'REQUEST_CHANGES' },
    ] })),
  });
  assert.deepEqual(review, {
    state: 'REQUEST_CHANGES', submittedAt: '2026-04-26T10:00:01Z', body: '', revision: null, actor: 'human',
  });
});

test('getLatestReviewForPr correctly sorts mixed-precision ISO timestamps', async () => {

  const sinceIso = '2026-04-26T10:00:00Z';

  const mockReviews = [
    {
      user: { login: 'codex' },
      submitted_at: '2026-04-26T10:00:01Z',
      state: 'COMMENT'
    },
    {
      user: { login: 'codex' },
      submitted_at: '2026-04-26T10:00:00.500Z',
      state: 'CHANGES_REQUESTED'
    }
  ];

  const apiCall = forgejoAsyncApiFixture(async () => ({ ok: true as const, data: mockReviews }));

  const review = await getLatestReviewForPr(41, 'codex', sinceIso, 'fake-token', { apiCall });
  assert.ok(review, 'Should have found the review');
  // 10:00:01Z is later than 10:00:00.500Z
  assert.strictEqual(review.state, 'COMMENT');
});

test('getLatestDispositionForPr correctly handles mixed-precision ISO timestamps', async () => {

  const sinceIso = '2026-04-26T10:00:00Z';

  const mockComments = [
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:00.500Z',
      body: 'Autonomous review disposition: CHANGES_MADE'
    }
  ];

  const apiCall = forgejoAsyncApiFixture(async () => ({ ok: true as const, data: mockComments }));

  const disposition = await getLatestDispositionForPr(41, 'gemini', sinceIso, 'fake-token', { apiCall });
  assert.strictEqual(disposition, 'CHANGES_MADE');
});

test('getLatestDispositionForPr correctly sorts mixed-precision ISO timestamps', async () => {

  const sinceIso = '2026-04-26T10:00:00Z';

  const mockComments = [
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:01Z',
      body: 'Autonomous review disposition: PARKED'
    },
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:00.500Z',
      body: 'Autonomous review disposition: CHANGES_MADE'
    }
  ];

  const apiCall = forgejoAsyncApiFixture(async () => ({ ok: true as const, data: mockComments }));

  const disposition = await getLatestDispositionForPr(41, 'gemini', sinceIso, 'fake-token', { apiCall });
  // 10:00:01Z is later than 10:00:00.500Z
  assert.strictEqual(disposition, 'PARKED');
});

test('getLatestDisposition correctly handles mixed-precision ISO timestamps', () => {

  const sinceIso = '2026-04-26T10:00:00Z';

  const mockComments = [
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:00.500Z',
      body: 'Autonomous review disposition: CHANGES_MADE'
    }
  ];

  const apiCall = forgejoApiFixture((method, path) => {
    if (path.startsWith('/pulls')) {
      return { ok: true as const, data: [{ number: 41, head: { ref: 'mission/task-1016' } }] };
    }
    return { ok: true as const, data: mockComments };
  });

  const disposition = getLatestDisposition('mission/task-1016', 'gemini', sinceIso, 'fake-token', { apiCall });
  assert.strictEqual(disposition, 'CHANGES_MADE');
});

test('getLatestDisposition correctly sorts mixed-precision ISO timestamps', () => {

  const sinceIso = '2026-04-26T10:00:00Z';

  const mockComments = [
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:01Z',
      body: 'Autonomous review disposition: PARKED'
    },
    {
      user: { login: 'gemini' },
      created_at: '2026-04-26T10:00:00.500Z',
      body: 'Autonomous review disposition: CHANGES_MADE'
    }
  ];

  const apiCall = forgejoApiFixture((method, path) => {
    if (path.startsWith('/pulls')) {
      return { ok: true as const, data: [{ number: 41, head: { ref: 'mission/task-1016' } }] };
    }
    return { ok: true as const, data: mockComments };
  });

  const disposition = getLatestDisposition('mission/task-1016', 'gemini', sinceIso, 'fake-token', { apiCall });
  // 10:00:01Z is later than 10:00:00.500Z
  assert.strictEqual(disposition, 'PARKED');
});

test('getLatestReview correctly handles mixed-precision ISO timestamps', () => {

  const sinceIso = '2026-04-26T10:00:00Z';

  const mockReviews = [
    {
      user: { login: 'codex' },
      state: 'CHANGES_REQUESTED',
      submitted_at: '2026-04-26T10:00:00.500Z'
    }
  ];

  const apiCall = forgejoApiFixture((method, path) => {
    if (path.includes('/reviews')) {
      return { ok: true as const, data: mockReviews };
    }
    if (path.startsWith('/pulls')) {
      return { ok: true as const, data: [{ number: 41, head: { ref: 'mission/task-1016' } }] };
    }
    return { ok: false as const };
  });

  const review = getLatestReview('mission/task-1016', 'codex', sinceIso, 'fake-token', { apiCall });
  assert.ok(review);
  assert.strictEqual(review.state, 'CHANGES_REQUESTED');
});

test('getLatestReview correctly sorts mixed-precision ISO timestamps', () => {

  const sinceIso = '2026-04-26T10:00:00Z';

  const mockReviews = [
    {
      user: { login: 'codex' },
      state: 'APPROVED',
      submitted_at: '2026-04-26T10:00:01Z'
    },
    {
      user: { login: 'codex' },
      state: 'CHANGES_REQUESTED',
      submitted_at: '2026-04-26T10:00:00.500Z'
    }
  ];

  const apiCall = forgejoApiFixture((method, path) => {
    if (path.includes('/reviews')) {
      return { ok: true as const, data: mockReviews };
    }
    if (path.startsWith('/pulls')) {
      return { ok: true as const, data: [{ number: 41, head: { ref: 'mission/task-1016' } }] };
    }
    return { ok: false as const };
  });

  const review = getLatestReview('mission/task-1016', 'codex', sinceIso, 'fake-token', { apiCall });
  assert.ok(review);
  // 10:00:01Z is later than 10:00:00.500Z
  assert.strictEqual(review.state, 'APPROVED');
});

// ---------- applyAgentFallback (regression: pinned reviewer falls back to another family) ----------

test('applyAgentFallback returns the original agent when startAgent did not fall back', async () => {
  const { applyAgentFallback } = applyAgentFallbackModule;
  const writeReviewStateFn: NonNullable<NonNullable<Parameters<typeof applyAgentFallback>[0]>["writeReviewStateFn"]> = () => { throw new Error('writeReviewState should not run when no fallback'); };
  const enforceTaskAssigneeFn: NonNullable<NonNullable<Parameters<typeof applyAgentFallback>[0]>["enforceTaskAssigneeFn"]> = () => { throw new Error('enforceTaskAssignee should not run when no fallback'); };

  const state = new ReviewState('task-test-fallback', { reviewer: 'codex', implementer: 'custom', round: 1 });

  const next = await applyAgentFallback({
    role: 'reviewer',
    original: 'codex',
    launchResult: { agent: 'codex' },
    state,
    slug: 'task-test-fallback',
    executionContext: missionExecutionContext({ missionId: 'task-test-fallback', missionWorktree: '/tmp/visualBoard-task-test-fallback' }),
    taskResolution: { ok: true, taskFile: '/tmp/task.md', matches: ['/tmp/task.md'] },
    log: () => {},
    writeReviewStateFn,
    enforceTaskAssigneeFn
  });

  assert.equal(next, 'codex');
});

test('applyAgentFallback rewrites reviewer identity and persists state but does NOT update backlog assignee', async () => {
  const { applyAgentFallback } = applyAgentFallbackModule;
  const { ReviewState } = ReviewStateModule;
  const writes: { slug: string; state: Record<string, unknown> | ReviewStateData; worktree: string | undefined; }[] = [];
  const state = new ReviewState('task-test-fallback', { reviewer: 'claude', implementer: 'custom', round: 2 });

  const next = await applyAgentFallback({
    role: 'reviewer',
    original: 'claude',
    launchResult: { agent: 'codex' },
    state,
    slug: 'task-test-fallback',
    executionContext: missionExecutionContext({ missionId: 'task-test-fallback', missionWorktree: '/tmp/visualBoard-task-test-fallback' }),
    taskResolution: { ok: true, taskFile: '/tmp/task.md', matches: ['/tmp/task.md'] },
    log: () => {},
    writeReviewStateFn: reviewStateWriterFixture((slug, st, worktree) => writes.push({ slug, state: st, worktree })),
    enforceTaskAssigneeFn: () => { throw new Error('enforceTaskAssignee must not be called for reviewer fallback'); }
  });

  assert.equal(next, 'codex');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].slug, 'task-test-fallback');
  assert.equal(writes[0].worktree, '/tmp/visualBoard-task-test-fallback');
  assert.equal(writes[0].state.reviewer, 'codex', 'persisted reviewer must be the fallback family');
  assert.equal(writes[0].state.implementer, 'custom', 'implementer must be unchanged');
  assert.equal(writes[0].state.round, 2);
});

test('applyAgentFallback rewrites implementer identity on fallback without touching reviewer', async () => {
  const { applyAgentFallback } = applyAgentFallbackModule;
  const { ReviewState } = ReviewStateModule;
  const writes: { slug: string; state: Record<string, unknown> | ReviewStateData; worktree: string | undefined; }[] = [];
  const state = new ReviewState('task-test-fallback', { reviewer: 'codex', implementer: 'custom', round: 3 });

  const next = await applyAgentFallback({
    role: 'implementer',
    original: 'custom',
    launchResult: { agent: 'gemini' },
    state,
    slug: 'task-test-fallback',
    executionContext: missionExecutionContext({ missionId: 'task-test-fallback', missionWorktree: '/tmp/visualBoard-task-test-fallback' }),
    taskResolution: { ok: false, reason: 'missing', matches: [] },
    log: () => {},
    writeReviewStateFn: reviewStateWriterFixture((slug, st, worktree) => writes.push({ slug, state: st, worktree })),
    enforceTaskAssigneeFn: () => { throw new Error('enforceTaskAssignee must not run when taskResolution.ok is false'); }
  });

  assert.equal(next, 'gemini');
  assert.equal(writes[0].state.reviewer, 'codex', 'reviewer must be untouched on implementer fallback');
  assert.equal(writes[0].state.implementer, 'gemini');
});

test('applyAgentFallback enforces implementer in backlog when implementer falls back', async () => {
  const { applyAgentFallback } = applyAgentFallbackModule;
  const { ReviewState } = ReviewStateModule;
  const writes: { slug: string; state: Record<string, unknown> | ReviewStateData; worktree: string | undefined; }[] = [];
  const enforced: { file: string; agent: string; }[] = [];
  const state = new ReviewState('task-test-fallback', { reviewer: 'custom', implementer: 'claude', round: 2 });

  const next = await applyAgentFallback({
    role: 'implementer',
    original: 'claude',
    launchResult: { agent: 'codex' },
    state,
    slug: 'task-test-fallback',
    executionContext: missionExecutionContext({ missionId: 'task-test-fallback', missionWorktree: '/tmp/visualBoard-task-test-fallback' }),
    taskResolution: { ok: true, taskFile: '/tmp/task.md', matches: ['/tmp/task.md'] },
    log: () => {},
    writeReviewStateFn: reviewStateWriterFixture((slug, st, worktree) => writes.push({ slug, state: st, worktree })),
    enforceTaskAssigneeFn: (file, agent) => { enforced.push({ file, agent }); return true; }
  });

  assert.equal(next, 'codex');
  assert.deepEqual(enforced, [{ file: '/tmp/task.md', agent: 'codex' }]);
});

test('applyAgentFallback handles a missing launchResult gracefully (catastrophic launch failure)', async () => {
  const { applyAgentFallback } = applyAgentFallbackModule;
  const { ReviewState } = ReviewStateModule;
  const state = new ReviewState('task-test-fallback', { reviewer: 'codex', implementer: 'custom', round: 1 });
  const next = await applyAgentFallback({
    role: 'reviewer',
    original: 'codex',
    launchResult: undefined,
    state,
    slug: 'task-test-fallback',
    executionContext: missionExecutionContext({ missionId: 'task-test-fallback', missionWorktree: '/tmp/x' }),
    taskResolution: { ok: false, reason: 'missing', matches: [] },
    log: () => {},
    writeReviewStateFn: () => { throw new Error('should not write'); },
    enforceTaskAssigneeFn: () => { throw new Error('should not assign'); }
  });
  assert.equal(next, 'codex');
});

test('applyAgentFallback handles a missing state during an implementer fallback', async () => {
  const writes: (Record<string, unknown> | ReviewStateData)[] = [];
  const next = await applyAgentFallback({
    role: 'implementer',
    original: 'claude',
    launchResult: { agent: 'codex' },
    slug: 'task-test-fallback',
    executionContext: missionExecutionContext({ missionId: 'task-test-fallback', missionWorktree: '/tmp/x' }),
    log: () => {},
    writeReviewStateFn: reviewStateWriterFixture((_slug, state) => writes.push(state)),
  });

  assert.equal(next, 'codex');
  assert.equal(writes[0].implementer, 'codex');
});

test('applyAgentFallback preserves the original roundStartedAt when rewriting state', async () => {
  // Regression: a crash after the fallback rewrite but before pollFor* completes
  // must leave review-state.json pinned to the original round start so the resumed
  // run still picks up comments the fallback agent already posted in this round.
  const writes: { slug: string; state: Record<string, unknown> | ReviewStateData; worktree: string | undefined; }[] = [];
  const roundStartedAt = '2026-04-27T17:00:00.000Z';
  const state = new ReviewState('task-test-fallback', { reviewer: 'claude', implementer: 'custom', round: 4, startedAt: roundStartedAt });

  const next = await applyAgentFallback({
    role: 'reviewer',
    original: 'claude',
    launchResult: { agent: 'codex' },
    state,
    slug: 'task-test-fallback',
    executionContext: missionExecutionContext({ missionId: 'task-test-fallback', missionWorktree: '/tmp/visualBoard-task-test-fallback' }),
    taskResolution: { ok: true, taskFile: '/tmp/task.md', matches: ['/tmp/task.md'] },
    log: () => {},
    writeReviewStateFn: reviewStateWriterFixture((slug, st, worktree) => writes.push({ slug, state: st, worktree })),
    enforceTaskAssigneeFn: () => true
  });

  assert.equal(next, 'codex');
  assert.equal(writes.length, 1);
  assert.equal(
    writes[0].state.startedAt,
    roundStartedAt,
    'fallback rewrite must preserve the original round-start timestamp'
  );
});



test('review dispatches to verifyReview with inferred slug and no-gate flag', async () => {
  const calls: { slug: string; skipGate: string | boolean; }[] = [];

  await review(['task-1031', '--verify', '--no-gate'], {
    inferSlugFn: explicit => explicit ?? null,
    verifyReviewFn: (slug, skipGate) => calls.push({ slug, skipGate })
  });

  assert.deepEqual(calls, [{ slug: 'task-1031', skipGate: true }]);
});

test('review dispatches to commentRound with file-backed message', async () => {
  const calls: { slug: string; message: string; }[] = [];

  await review(['task-1031', '--comment-file', '/tmp/review-comment.txt'], {
    inferSlugFn: explicit => explicit ?? null,
    readFileSync: () => 'Review body\n',
    commentRoundFn: (slug, message) => calls.push({ slug, message })
  });

  assert.deepEqual(calls, [{ slug: 'task-1031', message: 'Review body' }]);
});

test('review --status inspects the recorded round without binding a workflow', async () => {
  const lines: string[] = [];
  await review(['task-1031', '--status'], {
    inferSlugFn: explicit => explicit ?? null,
    resolveWorktreeFn: () => null,
    readReviewStateFn: (slug: string) => new ReviewState(slug, { reviewer: 'codex', implementer: 'claude', round: 2 }),
    isReviewProviderEnabledFn: () => true,
    getPrStatusFn: () => ({ exists: false, raw: 'fixture PR absent' }),
    reviewLoopMechanisms: () => assert.fail('status must not bind a review loop'),
    log: line => lines.push(line),
  });
  assert.ok(lines.some(line => line.includes('Round:') && line.includes('2')));
  assert.ok(lines.some(line => line.includes('codex')));
  assert.ok(lines.some(line => line.includes('claude')));
  assert.ok(lines.includes('fixture PR absent'));
});

test('verifyReview reports success path with gate pass and persisted state', async () => {
  const lines: string[] = [];
  let exitCode: { value: Parameters<typeof process.exit>[0] } = { value: null };

  await verifyReview('task-1031', false, {
    resolveWorktreeFn: () => '/tmp/mission-task-1031',
    findMissionDirFn: () => '/tmp/mission-task-1031/docs/missions/2026/task-1031',
    getCurrentBranchFn: () => 'mission/task-1031',
    resolveTaskFileFn: () => ({ matches: ['/tmp/task-1031.md'],  ok: true as const, taskFile: '/tmp/task-1031.md' }),
    getPrStatusFn: () => ({ raw: '', title: undefined, url: undefined, createdAt: null,  exists: true as const, state: 'open', merged: false, number: 83 }),
    getTaskStatusFn: () => 'review',
    findMissionAreaFn: () => 'workflow',
    runFn: () => ({ signal: null, stdout: '', stderr: '',  status: 0 }),
    getAcceptanceCriteriaFn: () => ['- [x] prove it'],
    formatMatrixSummaryFn: () => ['matrix line'],
    buildAutonomousReviewMatrixFn: () => ({ step: 'review', agents: [], configPath: '', configPresent: false, launchers: {} }),
    readReviewStateFn: (slug: string) => (new ReviewState(slug, { reviewer: 'codex', implementer: 'claude', round: 2, startedAt: '2026-04-30T10:00:00Z' })),
    log: line => lines.push(line),
    error: line => lines.push(`ERR:${line}`),
    exit: code => { exitCode.value = code; }
  });

  assert.equal(exitCode.value, null);
  assert.ok(lines.includes('[PASS] Branch: mission/task-1031'));
  assert.ok(lines.includes('[PASS] Reviewer gate passed.'));
  assert.ok(lines.includes('[INFO] Autonomous review runtime matrix:'));
  assert.ok(lines.includes('matrix line'));
  assert.ok(lines.includes('\n[PASS] Review verification complete.'));
});

test('verifyReview reports failure path and exits when blockers exist', async () => {
  const lines: string[] = [];
  let exitCode: { value: Parameters<typeof process.exit>[0] } = { value: null };

  await verifyReview('task-1031', true, {
    resolveWorktreeFn: () => null,
    cwdFn: () => '/tmp/random',
    isForgejoReviewEnabledFn: () => true,
    findMissionDirFn: () => null,
    getCurrentBranchFn: () => 'main',
    resolveTaskFileFn: () => ({ ok: false as const, reason: 'ambiguous' as const, matches: ['a.md', 'b.md'] }),
    getPrStatusFn: () => ({ exists: false as const, raw: 'missing' }),
    formatMatrixSummaryFn: () => [],
    buildAutonomousReviewMatrixFn: () => ({ step: 'review', agents: [], configPath: '', configPresent: false, launchers: {} }),
    readReviewStateFn: () => null,
    log: line => lines.push(line),
    error: line => lines.push(`ERR:${line}`),
    exit: code => { exitCode.value = code; }
  });

  assert.equal(exitCode.value, 1);
  assert.ok(lines.includes('[FAIL] Mission directory not found for slug: task-1031'));
  assert.ok(lines.includes('[FAIL] Branch: current branch is main, expected mission/task-1031'));
  assert.ok(lines.includes('[FAIL] Backlog task resolution is ambiguous for slug: task-1031'));
  assert.ok(lines.includes('[FAIL] Review PR: missing'));
  assert.ok(lines.some(line => line.includes('ERR:\n[INFO] Review verification failed.')));
});

test('readComments renders comment list when token and comments exist', async () => {
  const lines: string[] = [];
  let exitCode: { value: Parameters<typeof process.exit>[0] } = { value: null };
  await readComments('task-1031', {
    readTokenFn: () => 'token',
    getCommentsFn: async () => [
      { kind: 'inline', id: 'fixture-comment', isBot: false, updated: 'today', location: 'workflow/lib/review/review.js:10', user: 'claude', created: 'today', body: 'Looks good' }
    ],
    readReviewStateFn: (slug: string) => (new ReviewState(slug, { reviewer: 'codex', implementer: 'codex' })),
    isForgejoReviewEnabledFn: () => true,
    log: line => lines.push(line),
    error: line => lines.push(`ERR:${line}`),
    exit: code => { exitCode.value = code; }
  });

  assert.equal(exitCode.value, null);
  assert.ok(lines.includes('[INFO] Reading PR comments on mission/task-1031 as codex...'));
  assert.ok(lines.includes('--- inline workflow/lib/review/review.js:10 | claude (today) ---'));
  assert.ok(lines.includes('Looks good'));
});

test('pushRound resolves forgejo user from backlog assignee and reports success', async () => {
  const previous = process.env.FORGEJO_USER;
  delete process.env.FORGEJO_USER;
  const lines: string[] = [];
  let exitCode: { value: Parameters<typeof process.exit>[0] } = { value: null };
  try {
    await pushRound('task-1031', {
      executionContext: missionExecutionContext({ missionId: 'task-1031', missionWorktree: '/tmp/mission-task-1031' }),
      isForgejoReviewEnabledFn: () => false,
      resolveTaskFileFn: () => ({ matches: ['/tmp/task-1031.md'],  ok: true as const, taskFile: '/tmp/task-1031.md' }),
      getTaskImplementerFn: () => 'codex',
      readTokenFn: () => 'token',
      createPrFn: () => ({ ok: true as const }),
      log: line => lines.push(line),
      error: line => lines.push(`ERR:${line}`),
      exit: code => { exitCode.value = code; }
    });
  } finally {
    if (previous !== undefined) process.env.FORGEJO_USER = previous;
  }

  assert.equal(exitCode.value, null);
  assert.ok(lines.includes('[INFO] Pushing mission/task-1031 to the review provider as codex...'));
  assert.ok(lines.includes('[PASS] Branch pushed and PR updated for mission/task-1031.'));
});

test('commentRound and submitReviewRound fail loudly on API errors', async () => {
  const authority = reviewVerdictFixture('task-1031');
  const errors: string[] = [];
  const exits: number[] = [];
  const readReviewStateFn: ReviewStateInstanceReader = (slug: string) => (new ReviewState(slug, { reviewer: 'codex', implementer: 'codex' }));
  await commentRound('task-1031', 'body', {
    executionContext: missionExecutionContext({ missionId: 'task-1031', missionWorktree: '/tmp/mission-task-1031' }),
    readTokenFn: () => 'token',
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'boom' }),
    readReviewStateFn,
    error: line => errors.push(line),
    exit: code => exits.push(code)
  });
  await submitReviewRound('task-1031', 'approve', 'ship it', {
    executionContext: missionExecutionContext({ missionId: 'task-1031', missionWorktree: '/tmp/mission-task-1031' }),
    ...authority,
    configuration: resolveConfiguration(process.env),
    readTokenFn: () => 'token',
    getPrAuthorFn: () => 'claude',
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'nope' }),
    readReviewStateFn,
    isForgejoReviewEnabledFn: () => true,
    error: line => errors.push(line),
    exit: code => exits.push(code)
  });

  assert.deepEqual(exits, [1, 1]);
  assert.equal(authority.missionStore.mission().review!.rounds[0].decision, null, 'a failed provider POST cannot leave an approval');
  assert.ok(errors.some(line => line.includes('Could not post comment: boom')));
  assert.ok(errors.some(line => line.includes('Could not submit review: nope')));
});

test('submitForReview exits when no forgejo user and no task implementer (task-1105)', async () => {
  const previous = process.env.FORGEJO_USER;
  delete process.env.FORGEJO_USER;
  const calls: { slug: string; opts: Parameters<typeof import('../../../src/adapters/cli/commands/review-preparation.js').performReviewPreparation>[1] | undefined; }[] = [];
  let exitCode: { value: Parameters<typeof process.exit>[0] } = { value: null };
  try {
    await submitForReview('task-1105', true, {
      resolveTaskFileFn: () => ({ matches: [], reason: 'missing' as const,  ok: false as const }),
      getTaskImplementerFn: () => null,
      executionContext: missionExecutionContext({ missionId: 'task-1105', missionWorktree: '/tmp/mission-task-1105' }),
      isForgejoReviewEnabledFn: () => true,
      performReviewPreparationFn: async (slug, opts) => {
        calls.push({ slug, opts });
        return { ok: true as const };
      },
      exit: code => { exitCode.value = code; }
    });
  } finally {
    if (previous === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previous;
  }
  assert.equal(exitCode.value, 1);
  assert.equal(calls.length, 0);
});

test("submitForReview and closeMissionPr use injected review preparation and close functions", async () => {
  const previous = process.env.FORGEJO_USER;
  delete process.env.FORGEJO_USER;
  const calls: ({ slug: string; opts: Parameters<typeof import('../../../src/adapters/cli/commands/review-preparation.js').performReviewPreparation>[1] | undefined; } | { branch: string; token: string; user: string; })[] = [];
  let exitCode: { value: Parameters<typeof process.exit>[0] } = { value: null };
  try {
    await submitForReview('task-1031', true, {
      resolveTaskFileFn: () => ({ matches: ['/tmp/task-1031.md'],  ok: true as const, taskFile: '/tmp/task-1031.md' }),
      getTaskImplementerFn: () => 'gemini',
      executionContext: missionExecutionContext({ missionId: 'task-1031', missionWorktree: '/tmp/mission-task-1031' }),
      isForgejoReviewEnabledFn: () => false,
      performReviewPreparationFn: async (slug, opts) => {
        calls.push({ slug, opts });
        return { ok: true as const };
      },
      exit: code => { exitCode.value = code; }
      });

    await closeMissionPr('task-1031', {
      executionContext: missionExecutionContext({ missionId: 'task-1031', missionWorktree: '/tmp/mission-task-1031' }),
      readTokenFn: () => 'token',
      readReviewStateFn: (slug: string) => (new ReviewState(slug, { reviewer: 'codex', implementer: 'gemini' })),
      closePrFn: async (branch, token, user) => {
        calls.push({ branch, token, user });
        return { ok: true as const };
      },
      exit: code => { exitCode.value = code; }
    });
  } finally {
    if (previous === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = previous;
  }

  assert.equal(exitCode.value, null);
  assert.ok('slug' in calls[0]);
  assert.equal(calls[0].slug, 'task-1031');
  assert.ok(calls[0].opts);
  assert.equal(calls[0].opts.forgejoUser, 'gemini');
  assert.deepEqual(calls[1], { branch: 'mission/task-1031', token: 'token', user: 'codex' });
});






// ---------- startReviewLoop taskResolution scope (TASK-1041) ----------





// ---------- single-family fallback (task-1069) ----------








// Reviewer/fallback selection is owned by the application reviewer-selection
// module and pinned by test/unit/application/review-loop/reviewer-fallback-contract.test.ts.

test('review.js does not update Backlog task assignee on reviewer fallback (SC 5)', async () => {
  // applyAgentFallback lives in the extracted review-agent-fallback adapter.
  const fallbackSource = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'src', 'adapters', 'review', 'review-agent-fallback.ts'), 'utf8');
  assert.ok(!fallbackSource.includes('workflow(${slug}): fallback reviewer from'), 'Should not contain reviewer fallback commit message pattern');
  assert.ok(fallbackSource.includes("if (role === 'implementer' && taskResolution && taskResolution.ok)"), 'Backlog assignee enforcement should be guarded to implementer fallback');
  assert.ok(fallbackSource.includes('enforceTaskAssigneeFn(taskResolution.taskFile, fallback)'), 'Implementer fallback should still enforce Backlog assignee');
});

// ---------- CP-3: metadata footer and --status ----------

test('buildMetadataFooter returns empty string when no state exists', async () => {
  const { buildMetadataFooter } = consumeReviewerArtifactsModule;
  const footer = await buildMetadataFooter('no-state-slug', '/tmp/nonexistent');
  assert.equal(footer, '');
});

test('commentRound appends metadata footer to message', async () => {
  const { commentRound } = createEventHandlerModule;
  let posted: { value: string | null } = { value: null };
  await commentRound('task-meta-2', 'Test comment body', {
    executionContext: missionExecutionContext({ missionId: 'task-meta-2', missionWorktree: '/tmp/visualBoard-task-meta-2' }),
    readTokenFn: () => 'token',
    postCommentFn: (branch, token, message) => { posted.value = message; return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }; },
    readReviewStateFn: (slug: string) => (new ReviewState(slug, { reviewer: 'codex', implementer: 'codex' })),
    buildMetadataFooterFn: async () => '\n\n---\n`[workflow-round:2, workflow-phase:reviewing]`',
    writeReviewStateFn: persistenceCommitted,
    log: () => {},
    error: () => {},
    exit: () => {}
  });

  assert.ok(posted.value != null);
  assert.ok(posted.value.startsWith('Test comment body'));
  assert.ok(posted.value.includes('[workflow-round:2, workflow-phase:reviewing]'));
});

test('submitReviewRound appends metadata footer to review message', async () => {
  const { submitReviewRound } = createEventHandlerModule;
  let posted: { value: string | null } = { value: null };
  await submitReviewRound('task-meta-3', 'approve', 'Looks good', {
    executionContext: missionExecutionContext({ missionId: 'task-meta-3', missionWorktree: '/tmp/visualBoard-task-meta-3' }),
    ...reviewVerdictFixture('task-meta-3'),
    getPrAuthorFn: () => 'different-author',
    configuration: resolveConfiguration(process.env),
    readTokenFn: () => 'token',
    postReviewFn: (branch, token, outcome, message) => { posted.value = message; return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }; },
    buildMetadataFooterFn: async () => '\n\n---\n`[workflow-round:1, workflow-phase:reviewing]`',
    writeReviewStateFn: persistenceCommitted,
    isForgejoReviewEnabledFn: () => true,
    log: () => {},
    error: () => {},
    exit: () => {}
  });

  assert.ok(posted.value != null);
  assert.ok(posted.value.startsWith('Looks good'));
  assert.ok(posted.value.includes('[workflow-round:1, workflow-phase:reviewing]'));
});

test('showReviewStatus prints state details when state exists', async () => {
  const { showReviewStatus } = createEventHandlerModule;
  const { ReviewState } = ReviewStateModule;
  const lines: string[] = [];

  await showReviewStatus('task-status-1', {
    readReviewStateFn: () => new ReviewState('task-status-1', {
      reviewer: 'codex', implementer: 'claude', round: 2, phase: 'fixing',
      disposition: 'CHANGES_REQUESTED', startedAt: '2026-05-25T10:00:00Z'
    }),
    resolveWorktreeFn: () => '/tmp/visualBoard-task-status-1',
    log: line => lines.push(line)
  });

  assert.ok(lines.some(l => l.includes('task-status-1')));
  assert.ok(lines.some(l => l.includes('Round:') && l.includes('2')));
  assert.ok(lines.some(l => l.includes('Phase:') && l.includes('fixing')));
  assert.ok(lines.some(l => l.includes('codex')));
  assert.ok(lines.some(l => l.includes('claude')));
  assert.ok(lines.some(l => l.includes('CHANGES_REQUESTED')));
});

test('showReviewStatus prints no-state message when state is absent', async () => {
  const { showReviewStatus } = createEventHandlerModule;
  const lines: string[] = [];

  await showReviewStatus('task-status-2', {
    readReviewStateFn: () => null,
    resolveWorktreeFn: () => null,
    log: line => lines.push(line)
  });

  assert.ok(lines.some(l => l.includes('No persisted review state found')));
});

// ---------- State persistence after comment/review posts (Finding 2) ----------

test('commentRound persists review state after successful post', async () => {
  const { commentRound } = createEventHandlerModule;
  const { ReviewState } = ReviewStateModule;
  let stateWritten: { value: { slug: string; state: Record<string, unknown> | ReviewStateData; worktree: string | undefined; } | null } = { value: null };
  const prev = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'codex';

  try {
    await commentRound('task-persist-1', 'Test body', {
      executionContext: missionExecutionContext({ missionId: 'task-persist-1', missionWorktree: '/tmp/visualBoard-task-persist-1' }),
      readTokenFn: () => 'token',
      postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      buildMetadataFooterFn: async () => '',
      readReviewStateFn: () => new ReviewState('task-persist-1', {
        reviewer: 'codex', implementer: 'claude', round: 1, phase: 'reviewing'
      }),
      writeReviewStateFn: reviewStateWriterFixture((slug, state, worktree) => { stateWritten.value = { slug, state, worktree }; }),
      log: () => {},
      error: () => {},
      exit: () => {}
    });
  } finally {
    if (prev === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = prev;
  }

  assert.ok(stateWritten.value, 'writeReviewStateFn must be called after successful comment post');
  assert.equal(stateWritten.value.slug, 'task-persist-1');
});

test('commentRound does not persist state when no state exists', async () => {
  const { commentRound } = createEventHandlerModule;
  let writeCount = 0;
  const prev = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'codex';

  try {
    await commentRound('task-persist-2', 'Test body', {
      executionContext: missionExecutionContext({ missionId: 'task-persist-2', missionWorktree: '/tmp/visualBoard-task-persist-2' }),
      readTokenFn: () => 'token',
      postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      buildMetadataFooterFn: async () => '',
      readReviewStateFn: () => null,
      writeReviewStateFn: reviewStateWriterFixture(() => { writeCount++; }),
      log: () => {},
      error: () => {},
      exit: () => {}
    });
  } finally {
    if (prev === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = prev;
  }

  assert.equal(writeCount, 0, 'writeReviewStateFn must not be called when no state exists');
});

test('submitReviewRound records REQUEST_CHANGES on the current round after request-changes', async () => {
  const { submitReviewRound } = createEventHandlerModule;
  const authority = reviewVerdictFixture('task-persist-3');
  let backlogTransitioned: { value: { slug: string; status: string; } | null } = { value: null };
  const prev = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'codex';

  try {
    await submitReviewRound('task-persist-3', 'request-changes', 'Needs work', {
      executionContext: missionExecutionContext({ missionId: 'task-persist-3', missionWorktree: '/tmp/visualBoard-task-persist-3' }),
      ...authority,
      getPrAuthorFn: () => 'different-author',
      configuration: resolveConfiguration(process.env),
      isForgejoReviewEnabledFn: () => true,
      readTokenFn: () => 'token',
      postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      buildMetadataFooterFn: async () => '',
      transitionTaskFn: async (slug, status) => {
        backlogTransitioned.value = { slug, status };
        return true;
      },
      log: () => {},
      error: () => {},
      exit: () => {}
    });
  } finally {
    if (prev === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = prev;
  }

  const round = authority.missionStore.mission().review!.rounds[0];
  assert.equal(round.decision?.kind, 'changes-requested');
  assert.equal(round.phase, 'fixing');
  assert.equal(round.disposition, 'REQUEST_CHANGES');
  assert.equal(round.decision?.comment, 'Needs work');

  assert.deepEqual(backlogTransitioned.value, { slug: 'task-persist-3', status: 'review' });
});

test('submitReviewRound records APPROVED on the current round after approve', async () => {
  const { submitReviewRound } = createEventHandlerModule;
  const authority = reviewVerdictFixture('task-persist-4');
  let backlogTransitioned: { value: { slug: string; status: string; } | null } = { value: null };
  const prev = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'codex';

  try {
    await submitReviewRound('task-persist-4', 'approve', 'LGTM', {
      approvalPromotion: 'command',
      executionContext: missionExecutionContext({ missionId: 'task-persist-4', missionWorktree: '/tmp/visualBoard-task-persist-4' }),
      ...authority,
      getPrAuthorFn: () => 'different-author',
      configuration: resolveConfiguration(process.env),
      isForgejoReviewEnabledFn: () => true,
      readTokenFn: () => 'token',
      postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      buildMetadataFooterFn: async () => '',
      transitionTaskFn: async (slug, status) => {
        backlogTransitioned.value = { slug, status };
        return true;
      },
      log: () => {},
      error: () => {},
      exit: () => {}
    });
  } finally {
    if (prev === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = prev;
  }

  const round = authority.missionStore.mission().review!.rounds[0];
  assert.equal(round.decision?.kind, 'approved');
  assert.equal(round.phase, 'approved');
  assert.equal(round.disposition, 'APPROVED');
  assert.equal(round.decision?.comment, 'LGTM');

  assert.deepEqual(backlogTransitioned.value, { slug: 'task-persist-4', status: 'approved' });
});

test('submitReviewRound promotes an active backlog task to review after provider-backed approval', async () => {
  const { submitReviewRound } = createEventHandlerModule;
  let transitioned: { value: { slug: string; status: string; } | null } = { value: null };
  const prev = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'codex';

  try {
    await submitReviewRound('task-2197', 'approve', 'LGTM', {
      approvalPromotion: 'command',
      executionContext: missionExecutionContext({ missionId: 'task-2197', missionWorktree: '/tmp/visualBoard-task-2197' }),
      ...reviewVerdictFixture('task-2197'),
      getPrAuthorFn: () => 'different-author',
      configuration: resolveConfiguration(process.env),
      isForgejoReviewEnabledFn: () => true,
      readTokenFn: () => 'token',
      postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      buildMetadataFooterFn: async () => '',
      writeReviewStateFn: persistenceCommitted,
      resolveTaskFileFn: () => ({ matches: ['/tmp/task-2197.md'],  ok: true as const, taskFile: '/tmp/task-2197.md' }),
      getTaskStatusFn: () => 'active',
      transitionTaskFn: async (slug, status) => {
        transitioned.value = { slug, status };
        return true;
      },
      log: () => {},
      error: () => {},
      exit: () => {}
    });
  } finally {
    if (prev === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = prev;
  }

  assert.deepEqual(transitioned.value, {
    slug: 'task-2197',
    status: 'review'
  });
});

test('submitReviewRound keeps YAML and rendered task status aligned when provider-backed approval repairs active', async () => {
  const { submitReviewRound } = createEventHandlerModule;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-1327-review-round-'));
  const taskFile = path.join(root, 'backlog', 'tasks', 'task-2198 - stale-active.md');
  const prev = process.env.FORGEJO_USER;
  process.env.FORGEJO_USER = 'codex';
  watchInterruptedReviewFixture(root);

  try {
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, [
      '---',
      'id: TASK-2198',
      'title: stale active',
      'status: active',
      'assignee: [claude]',
      '---',
      '',
      'Status: ○ active',
      ''
    ].join('\n'));

    runGitOrThrow(['init'], { cwd: root });
    runGitOrThrow(['config', 'user.email', 'task-1327@example.com'], { cwd: root });
    runGitOrThrow(['config', 'user.name', 'Task 1327'], { cwd: root });
    runGitOrThrow(['add', '.'], { cwd: root });
    runGitOrThrow(['commit', '-m', 'fixture'], { cwd: root });

    await submitReviewRound('task-2198', 'approve', 'LGTM', {
      approvalPromotion: 'command',
      executionContext: missionExecutionContext({ missionId: 'task-2198', missionWorktree: root }),
      ...reviewVerdictFixture('task-2198'),
      getPrAuthorFn: () => 'different-author',
      configuration: resolveConfiguration(process.env),
      isForgejoReviewEnabledFn: () => true,
      readTokenFn: () => 'token',
      postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
      buildMetadataFooterFn: async () => '',
      writeReviewStateFn: persistenceCommitted,
      log: () => {},
      error: () => {},
      exit: () => {}
    });

    const content = fs.readFileSync(taskFile, 'utf8');
    assert.match(content, /^status:\s*review$/m);
    assert.match(content, /^Status:\s*○ review$/m);
  } finally {
    if (prev === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('submitReviewRound with provider=none refuses to fabricate a missing review', async () => {
  const authority = reviewVerdictFixture('task-test');
  await authority.missionStore.save({ ...authority.missionStore.mission(), review: null }, null);
  const errors: string[] = [];
  const exits: number[] = [];
  let posted = false;
  let mirrored = false;
  await submitReviewRound('task-test', 'approve', 'Test approval', {
    executionContext: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/tmp/test-worktree' }),
    ...authority,
    isForgejoReviewEnabledFn: () => false,
    postReviewFn: () => { posted = true; throw new Error('provider must not be called'); },
    transitionTaskFn: async () => { mirrored = true; return true; },
    log: () => {}, error: message => errors.push(message), exit: code => exits.push(code),
  });
  assert.deepEqual(exits, [1]);
  assert.ok(errors.length > 0, 'missing review must be operator-visible');
  assert.equal(authority.missionStore.mission().review, null);
  assert.equal(posted, false);
  assert.equal(mirrored, false);
});

test('submitReviewRound records changes on the current round when provider=none', async () => {
  const { submitReviewRound } = createEventHandlerModule;

  const authority = reviewVerdictFixture('task-exist');
  let backlogTransitioned: { value: { slug: string; status: string; } | null } = { value: null };

  const prevForgejo = process.env.FORGEJO_USER;
  const prevAgent = process.env.WORKFLOW_AGENT;

  try {
    await submitReviewRound('task-exist', 'request-changes', 'Needs work', {
      executionContext: missionExecutionContext({ missionId: 'task-exist', missionWorktree: '/tmp/test-worktree' }),
      ...authority,
      getPrAuthorFn: () => 'different-author',
      configuration: resolveConfiguration(process.env),
      isForgejoReviewEnabledFn: () => false, // Simulate provider=none
      transitionTaskFn: async (slug, status) => {
        backlogTransitioned.value = { slug, status };
        return true;
      },
      log: () => {},
      error: () => {},
      exit: () => {}
    });
  } finally {
    if (prevForgejo === undefined) delete process.env.FORGEJO_USER;
    else process.env.FORGEJO_USER = prevForgejo;
    if (prevAgent === undefined) delete process.env.WORKFLOW_AGENT;
    else process.env.WORKFLOW_AGENT = prevAgent;
  }

  const round = authority.missionStore.mission().review!.rounds[0];
  assert.equal(round.decision?.kind, 'changes-requested');
  assert.equal(round.phase, 'fixing');
  assert.equal(round.disposition, 'REQUEST_CHANGES');
  assert.equal(round.decision?.comment, 'Needs work');

  // Verify backlog task was transitioned to review
  assert.ok(backlogTransitioned.value, 'transitionTaskFn must be called');
  assert.equal(backlogTransitioned.value.slug, 'task-exist');
  assert.equal(backlogTransitioned.value.status, 'review');
});

// ---------- Terminal disposition state persistence (Finding 3) ----------






test('consumeImplementerArtifacts posts resolution and normalized disposition from files', async () => {
  const publication = reviewVerdictFixture('task-089', 'custom', 'codex');
  const posted: { branch: string; token: string; message: string; meta: ForgejoOptions | undefined; }[] = [];
  const deleted: string[] = [];
  const artifactMap = new Map([
    ['/tmp/task-089-round-resolution.md', '# resolution'],
    ['/tmp/task-089-review-disposition.txt', 'changes_made\n'],
  ]);

  const result = consumeImplementerArtifacts('task-089', 'codex', {
    ...publication,
    executionContext: missionExecutionContext({ missionId: 'task-089', missionWorktree: '/tmp/visualBoard-task-089' }),
    forgejoEnabled: true,
    tmpDir: '/tmp',
    readArtifactFn: (filePath) => artifactMap.get(filePath) ?? null,
    readTokenFn: () => 'token',
    getCommentsFn: async () => [],
    postCommentFn: (branch, token, message, meta) => {
      posted.push({ branch, token, message, meta });
      return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const };
    },
    deleteArtifactFn: (filePath) => deleted.push(filePath),
    buildMetadataFooterFn: async () => '',
    log: () => {},
    error: () => {},
    // /tmp/worktree is not a checkout; supply the branch tip and stub the
    // round-closing record (covered in test/unit/adapters/review/review-round-loop.test.ts).
    headRevisionFn: () => 'rev-4',
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
  });

  const actualResult = await result;
  assert.deepEqual(actualResult, { consumed: true, ok: true, disposition: 'CHANGES_MADE' });
  assert.equal(posted.length, 2);
  assert.deepEqual(deleted, [
    '/tmp/task-089-round-resolution.md',
    '/tmp/task-089-review-disposition.txt',
  ]);
  assert.match(posted[0].message, /# resolution/);
  assert.match(posted[1].message, /Autonomous review disposition: CHANGES_MADE/);
});

test('consumeReviewerArtifacts deletes artifacts only after successful comment and review posts', async () => {
  const publication = reviewVerdictFixture('task-089', 'custom', 'codex');
  const deleted: string[] = [];
  const artifactMap = new Map([
    ['/tmp/task-089-review-findings.md', '# findings'],
    ['/tmp/task-089-review-outcome.md', '# outcome'],
    ['/tmp/task-089-review-verdict.txt', 'approve\n'],
  ]);

  const result = await consumeReviewerArtifacts('task-089', 'custom', {
    ...publication,
    executionContext: missionExecutionContext({ missionId: 'task-089', missionWorktree: '/tmp/visualBoard-task-089' }),
    revision: publication.revision,
    forgejoEnabled: true,
    tmpDir: '/tmp',
    readArtifactFn: (filePath) => artifactMap.get(filePath) ?? null,
    readTokenFn: () => 'token',
    getCommentsFn: async () => [],
    getPrAuthorFn: () => 'codex',
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    postReviewFn: () => ({ data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }),
    deleteArtifactFn: (filePath) => deleted.push(filePath),
    buildMetadataFooterFn: async () => '',
    log: () => {},
    error: () => {},
    recordApprovalFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.deepEqual(result, { consumed: true, ok: true, reviewState: 'APPROVED', reviewFindings: [] });
  assert.deepEqual(deleted, [
    '/tmp/task-089-review-findings.md',
    '/tmp/task-089-review-outcome.md',
    '/tmp/task-089-review-verdict.txt',
  ]);
});

test('consumeImplementerArtifacts leaves artifacts in place when posting fails', async () => {
  const deleted: string[] = [];
  const artifactMap = new Map([
    ['/tmp/task-089-round-resolution.md', '# resolution'],
    ['/tmp/task-089-review-disposition.txt', 'changes_made\n'],
  ]);

  const result = consumeImplementerArtifacts('task-089', 'codex', {
    executionContext: missionExecutionContext({ missionId: 'task-089', missionWorktree: '/tmp/visualBoard-task-089' }),
    forgejoEnabled: true,
    tmpDir: '/tmp',
    readArtifactFn: (filePath) => artifactMap.get(filePath) ?? null,
    readTokenFn: () => 'token',
    postCommentFn: () => ({ data: null, status: null, statusCode: null, stderr: null,  ok: false as const, error: 'boom' }),
    deleteArtifactFn: (filePath) => deleted.push(filePath),
    buildMetadataFooterFn: async () => '',
    log: () => {},
    error: () => {},
    // Mock createEvent to avoid requiring real mission directory
    createEventFn: () => ({ ok: true as const, path: '/tmp/fake-event.md' }),
  });

  const actualResult = await result;
  assert.equal(actualResult.consumed, true);
  assert.equal(actualResult.ok, false);
  assert.ok(typeof actualResult.diagnostic === 'string' && actualResult.diagnostic.length > 0);
  assert.deepEqual(deleted, []);
});

// SC 1: Regression test proving persist-before-mirror ordering for reviewer artifacts
test('consumeReviewerArtifacts proves persist-before-mirror ordering', async () => {
  const publication = reviewVerdictFixture('task-089', 'custom', 'codex');
  const calls: string[] = [];
  const artifactMap = new Map([
    ['/tmp/task-089-review-findings.md', '# findings'],
    ['/tmp/task-089-review-outcome.md', '# outcome'],
    ['/tmp/task-089-review-verdict.txt', 'approve\n'],
  ]);

  const result = await consumeReviewerArtifacts('task-089', 'custom', {
    ...publication,
    executionContext: missionExecutionContext({ missionId: 'task-089', missionWorktree: '/tmp/visualBoard-task-089' }),
    revision: publication.revision,
    forgejoEnabled: true,
    tmpDir: '/tmp',
    readArtifactFn: (filePath) => artifactMap.get(filePath) ?? null,
    readTokenFn: () => 'token',
    getCommentsFn: async () => [],
    getPrAuthorFn: () => 'codex',
    postCommentFn: (branch, token, body, options) => { calls.push('postComment'); return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }; },
    postReviewFn: (branch, token, body, options) => { calls.push('postReview'); return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }; },
    deleteArtifactFn: (filePath) => {},
    buildMetadataFooterFn: async () => '',
    log: () => {},
    error: () => {},
    // Track the real in-memory persistence boundary rather than bypassing it.
    createEventFn: async (slug, eventType, params, options) => {
      calls.push('createEvent');
      return publication.createEventFn(slug, eventType, params, options);
    },
    recordApprovalFn: async () => ({ outcome: 'recorded' as const }),
  });

  assert.deepEqual(result, { consumed: true, ok: true, reviewState: 'APPROVED', reviewFindings: [] });
  // Verify createEvent was called before any Forgejo posting
  const createEventIndices = calls.map((call, idx) => call === 'createEvent' ? idx : -1).filter(i => i !== -1);
  const forgejoIndices = calls.map((call, idx) => (call === 'postComment' || call === 'postReview') ? idx : -1).filter(i => i !== -1);

  assert.ok(createEventIndices.length >= 2, 'createEvent should be called at least twice (findings + outcome)');
  assert.ok(forgejoIndices.length >= 2, 'Forgejo posting should happen at least twice (comment + review)');

  // All createEvent calls should come before all Forgejo posting calls
  const maxCreateIndex = Math.max(...createEventIndices);
  const minForgejoIndex = Math.min(...forgejoIndices);
  assert.ok(maxCreateIndex < minForgejoIndex, 'All createEvent calls must come before any Forgejo posting');
});

// SC 1: Regression test proving persist-before-mirror ordering for implementer artifacts
test('consumeImplementerArtifacts proves persist-before-mirror ordering', async () => {
  const publication = reviewVerdictFixture('task-089', 'custom', 'codex');
  const calls: string[] = [];
  const artifactMap = new Map([
    ['/tmp/task-089-round-resolution.md', '# resolution'],
    ['/tmp/task-089-review-disposition.txt', 'changes_made\n'],
  ]);

  const result = consumeImplementerArtifacts('task-089', 'codex', {
    ...publication,
    executionContext: missionExecutionContext({ missionId: 'task-089', missionWorktree: '/tmp/visualBoard-task-089' }),
    forgejoEnabled: true,
    tmpDir: '/tmp',
    readArtifactFn: (filePath) => artifactMap.get(filePath) ?? null,
    readTokenFn: () => 'token',
    getCommentsFn: async () => [],
    postCommentFn: (branch, token, body, options) => { calls.push('postComment'); return { data: null, status: null, statusCode: null, stderr: null, error: null,  ok: true as const }; },
    deleteArtifactFn: (filePath) => {},
    buildMetadataFooterFn: async () => '',
    log: () => {},
    error: () => {},
    // Track the real in-memory persistence boundary rather than bypassing it.
    createEventFn: async (slug, eventType, params, options) => {
      calls.push('createEvent');
      return publication.createEventFn(slug, eventType, params, options);
    },
    // /tmp/worktree is not a checkout; supply the branch tip and stub the
    // round-closing record (covered in test/unit/adapters/review/review-round-loop.test.ts).
    headRevisionFn: () => 'rev-4',
    recordImplementerResolutionFn: async () => ({ outcome: 'recorded' as const }),
  });

  const actualResult = await result;
  assert.deepEqual(actualResult, { consumed: true, ok: true, disposition: 'CHANGES_MADE' });
  // Verify createEvent was called before any Forgejo posting
  const createEventIndices = calls.map((call, idx) => call === 'createEvent' ? idx : -1).filter(i => i !== -1);
  const forgejoIndices = calls.map((call, idx) => call === 'postComment' ? idx : -1).filter(i => i !== -1);

  assert.ok(createEventIndices.length >= 2, 'createEvent should be called at least twice (round_summary + disposition)');
  assert.ok(forgejoIndices.length >= 1, 'Forgejo posting should happen at least once (disposition comment)');

  // All createEvent calls should come before all Forgejo posting calls
  const maxCreateIndex = Math.max(...createEventIndices);
  const minForgejoIndex = Math.min(...forgejoIndices);
  assert.ok(maxCreateIndex < minForgejoIndex, 'All createEvent calls must come before any Forgejo posting');
});
