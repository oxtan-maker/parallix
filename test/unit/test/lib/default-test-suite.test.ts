import { INTEGRATION_CI_TESTS, AGENT_E2E_TESTS } from '../../../lib/test-categories.js';
import { INTEGRATION_LOCAL_TESTS } from '../../../lib/test-categories.js';
import { buildTestRunPlan } from '../../../lib/test-run-plan.js';
import * as runnerPlan from '../../../lib/test-run-plan.js';
import { readCpuBudgetPolicy, suiteCpuBudget } from '../../../lib/test-cpu-policy.mjs';
import path from 'node:path';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { UNIT_TEST_BUDGET_MS } from '../../../lib/unit-test-budget-reporter.mjs';
import { UNIT_TEST_HEADROOM_MS } from '../../../lib/unit-test-budget-reporter.mjs';
import { withCoverageReporters } from '../../../lib/test-run-plan.js';
import { discoverSuites, EARLY_CI_CPU_CUTOFF_MS, selectTierFiles, type LaneRegistry } from '../../../lib/test-tier-selection.js';
import { unitProcessPartition } from '../../../lib/unit-process-partition.js';
import os from 'node:os';
import { ChildProcess } from 'node:child_process';
import { setImmediate } from 'node:timers/promises';
import { RUNNER_HEALTH_EXIT_STATUS } from '../../../../src/adapters/process/test-memory-cgroup.js';
import { SHARD_MANIFEST, SHARD_RESULT_DIR, SHARD_WAIT_FOR_START, validateShardManifest } from '../../../lib/covered-shard-result.js';
import { mkdtemp } from '../../../helpers/temp-dir.js';
import { earlyCiOffloadEligible, selectEarlyCiHost } from '../../../lib/early-ci-host.js';

const REPO_ROOT = path.join(import.meta.dirname, '..', '..', '..', '..');

type Prepare = NonNullable<Parameters<typeof selectEarlyCiHost>[4]>['prepare'];
type Batch = Awaited<ReturnType<NonNullable<Prepare>>>;
const earlyPlan = { executionRoot: REPO_ROOT, testFiles: [] } as unknown as Parameters<typeof selectEarlyCiHost>[0];
const idleWorkstation = () => ({ admitted: 0, admit: async () => ({ slot: {}, release: async () => {} }) as never });

function remoteBatch(log: string[], host: string, fail = false): Batch {
  return {
    async close() { log.push(`close ${host}`); },
    async run() {
      log.push(`run ${host}`);
      log.push(`close ${host}`);
      if (fail) { throw new Error(`${host} connection interrupted`); }
    },
  };
}

/** Settle a placement the way the runner does, so listeners and workloads are released. */
async function settle(placement: Awaited<ReturnType<typeof selectEarlyCiHost>>) {
  if (placement.kind === 'remote') { await placement.run(); }
}

test('only gate-eligible covered early CI offloads and no workload marker is required (px-0115)', () => {
  const eligible = { cgroup: true, hosted: false, coveredEarlyCi: true, parallixCheckout: true, timingProfile: false };
  assert.equal(earlyCiOffloadEligible(eligible), true);
  for (const key of Object.keys(eligible) as (keyof typeof eligible)[]) {
    assert.equal(earlyCiOffloadEligible({ ...eligible, [key]: !eligible[key] }), false, `${key} gates offload`);
  }
});

test('covered early CI probes kub and kub2 without settings and prefers a ready remote over an idle workstation (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  process.env.PARALLIX_EARLY_CI_REMOTE_HOSTS = 'stale-host';
  t.after(() => { delete process.env.PARALLIX_EARLY_CI_REMOTE_HOSTS; });
  const log: string[] = [];
  const probed: string[] = [];
  const workstation = idleWorkstation();
  const placement = await selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => { workstation.admitted++; return null; }, {
    prepare: async (_plan, _dest, _home, host) => { probed.push(host); return remoteBatch(log, host); },
  });
  try {
    assert.deepEqual(probed.toSorted(), ['kub', 'kub2']);
    assert.equal(placement.kind, 'remote');
    assert.equal(workstation.admitted, 0, 'the workstation is never requested while a remote is ready');
  } catch (error) { await settle(placement); throw error; }
  await settle(placement);
  assert.equal(log.filter(entry => entry.startsWith('run ')).length, 1, 'one whole batch per placement');
  assert.deepEqual(log.filter(entry => entry.startsWith('close ')).length, 2, 'every prepared remote is released');
});

test('either remote alone places the batch and a busy or unreachable peer cannot block it (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  const listeners = process.listenerCount('SIGINT');
  for (const available of ['kub', 'kub2']) {
    const log: string[] = [];
    const placement = await selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => null, {
      prepare: async (_plan, _dest, _home, host, signal, declined) => {
        if (host === available) { return remoteBatch(log, host); }
        declined?.(`${host} slot is busy`);
        await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
        return null;
      },
    });
    try { assert.equal(placement.host, available); } finally { await settle(placement); }
    assert.equal(process.listenerCount('SIGINT'), listeners, 'signal listeners are released after settlement');
  }
});

test('two concurrent batches use both remotes with one whole batch per host (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  const taken = new Set<string>();
  const prepare: Prepare = async (_plan, _dest, _home, host, signal) => {
    while (taken.has(host)) {
      if (signal.aborted) { return null; }
      await new Promise(resolve => setTimeout(resolve, 2));
    }
    taken.add(host);
    return { async close() { taken.delete(host); }, async run() {} };
  };
  const options = { prepare, waitMs: 500 };
  const placements = await Promise.all([1, 2].map(() => selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => null, options)));
  try {
    assert.deepEqual(placements.filter(placement => placement.kind === 'remote').map(placement => placement.host).toSorted(), ['kub', 'kub2']);
  } finally { await Promise.all(placements.map(settle)); }
});

test('without an available remote the workstation runs after a bounded wait with a concrete reason and later batches reconsider remotes (px-0115)', async t => {
  const messages: string[] = [];
  t.mock.method(console, 'error', (message: string) => { messages.push(String(message)); });
  let recovered = false;
  const prepare: Prepare = async (_plan, _dest, _home, host, signal, declined) => {
    if (recovered) { return remoteBatch([], host); }
    if (host === 'kub') { declined?.('kub slot is busy'); return null; }
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return null;
  };
  const local = { slot: {}, release: async () => {} } as never;
  const fallback = await selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => local, { prepare, waitMs: 30 });
  assert.equal(fallback.kind, 'local');
  assert.equal(fallback.workload, local);
  const report = messages.find(message => message.includes('selected host=workstation'));
  assert.equal(report, '[early CI] selected host=workstation fallback=kub: kub slot is busy; kub2: no answer within 30 ms');
  recovered = true;
  const next = await selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => local, { prepare, waitMs: 30 });
  try { assert.equal(next.kind, 'remote'); } finally { await settle(next); }
});

test('the workstation dispatches without waiting for slow cancelled probes (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  let settledPrepare = false;
  const prepare: Prepare = async (_plan, _dest, _home, _host, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await new Promise(resolve => setTimeout(resolve, 150));
    settledPrepare = true;
    return null;
  };
  const local = { slot: {}, release: async () => {} } as never;
  const placement = await selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => local, { prepare, waitMs: 10 });
  assert.equal(placement.kind, 'local');
  assert.equal(settledPrepare, false, 'cancelled probe teardown does not delay local dispatch');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(settledPrepare, true);
});

test('an interrupt during remote admission ends placement even when no workstation lease exists (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  const others = process.listeners('SIGTERM');
  for (const listener of others) { process.off('SIGTERM', listener); }
  t.after(() => { for (const listener of others) { process.on('SIGTERM', listener); } });
  let localRequests = 0;
  const prepare: Prepare = async (_plan, _dest, _home, _host, signal) => {
    queueMicrotask(() => process.emit('SIGTERM'));
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return null;
  };
  const before = process.listenerCount('SIGTERM');
  await assert.rejects(selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => { localRequests++; return null; }, { prepare, waitMs: 5_000 }),
    /interrupted/);
  assert.equal(localRequests, 0, 'the workstation is never requested after cancellation');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(process.listenerCount('SIGTERM'), before);
});

test('cancellation stays armed while a queued workstation admission settles after quick probe teardown (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  const others = process.listeners('SIGTERM');
  for (const listener of others) { process.off('SIGTERM', listener); }
  t.after(() => { for (const listener of others) { process.on('SIGTERM', listener); } });
  let released = 0;
  const lease = { slot: {}, release: async () => { released++; } } as never;
  const admitLocal = async () => {
    setTimeout(() => process.emit('SIGTERM'), 5);
    await new Promise(resolve => setTimeout(resolve, 40));
    return lease;
  };
  const before = process.listenerCount('SIGTERM');
  await assert.rejects(selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', admitLocal, {
    prepare: async () => null, waitMs: 1_000,
  }), /interrupted/);
  assert.equal(released, 1, 'a lease granted after cancellation is released');
  assert.equal(process.listenerCount('SIGTERM'), before);
});

test('a local placement exposes probe teardown so the runner can settle it before exiting (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  let closed = false;
  const prepare: Prepare = async (_plan, _dest, _home, _host, signal) => {
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    await new Promise(resolve => setTimeout(resolve, 60));
    closed = true;
    return null;
  };
  const placement = await selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => null, { prepare, waitMs: 10 });
  assert.equal(placement.kind, 'local');
  assert.equal(closed, false);
  if (placement.kind === 'local') { await placement.settled; }
  assert.equal(closed, true);
});

test('a remote failure after dispatch fails the placement without a local run (px-0115)', async t => {
  t.mock.method(console, 'error', () => {});
  const log: string[] = [];
  let localRequests = 0;
  const placement = await selectEarlyCiHost(earlyPlan, '/tmp/lcov', '/home/op', async () => { localRequests++; return null; }, {
    prepare: async (_plan, _dest, _home, host) => host === 'kub' ? remoteBatch(log, host, true) : null,
  });
  await assert.rejects(() => placement.run?.() ?? Promise.resolve(), /kub connection interrupted/);
  assert.equal(localRequests, 0);
  assert.equal(log.filter(entry => entry.startsWith('run ')).length, 1);
});

test('covered shard validation requires fresh identity, exact suite completion and checkout-relative coverage', () => {
  const identity = { revision: 'revision', dependencies: 'dependency-inputs', testNode: 'v26.10.0' };
  const suite = 'test/integration/verification/example.test.ts';
  const source = 'src/domain/mission.ts';
  const expected = { invocation: 'current', identity, suites: [suite], sources: new Set([source]) };
  const valid = {
    invocation: 'current', identity, host: 'kub2', startedAt: 1, settledAt: 2,
    suites: [suite], coveredSuites: [suite], lcov: `SF:${source}\nDA:1,1\nLF:1\nLH:1\nend_of_record\n`,
  };
  assert.equal(validateShardManifest(valid, expected), valid);
  for (const invalid of [
    { invocation: 'previous' }, { identity: { ...identity, revision: 'different' } },
    { identity: { ...identity, dependencies: 'different' } },
    { suites: [suite, suite] }, { coveredSuites: [] }, { lcov: undefined },
    { lcov: valid.lcov.replace('SF:src/', 'SF:/checkout/src/') },
    { lcov: valid.lcov.replace('end_of_record\n', '') },
    { lcov: valid.lcov + valid.lcov },
  ]) {
    assert.throws(() => validateShardManifest({ ...valid, ...invalid }, expected));
  }
});

test('unit workers load ESM TypeScript while boundary fixtures retain the full loader (TASK-2770)', () => {
  for (const coverage of [false, true]) {
    const plan = (requestedArgs: string[]) => buildTestRunPlan({
      executionRoot: REPO_ROOT, requestedArgs, coverage,
      probeNodeVersion: () => 'v26.10.0', probeTestConcurrency: () => true,
    });
    const unit = plan(['test/unit/test/lib/default-test-suite.test.ts']);
    const boundary = plan(['--integration-ci-all', `test/${INTEGRATION_CI_TESTS[0]}`]);
    assert.equal(unit.nodeArgs[unit.nodeArgs.indexOf('--import') + 1], 'tsx/esm');
    assert.equal(boundary.nodeArgs[boundary.nodeArgs.indexOf('--import') + 1], 'tsx');
    assert.ok(unit.nodeArgs.includes('--max-semi-space-size=16'));
    assert.ok(!boundary.nodeArgs.some(arg => arg.startsWith('--max-semi-space-size=')));
    for (const candidate of [unit, boundary]) {
      assert.ok(candidate.nodeArgs.includes('--v8-pool-size=1'), 'bounded compiler pool per concurrent worker (TASK-2762)');
      assert.ok(candidate.nodeArgs.some(arg => arg.endsWith('/bootstrap-parallix-home.ts')));
      assert.ok(candidate.nodeArgs.includes('--experimental-test-module-mocks'));
    }
  }
});

function withGitHubActions<T>(github: boolean, callback: () => T): T {
  const previous = process.env.GITHUB_ACTIONS;
  if (github) process.env.GITHUB_ACTIONS = 'true'; else delete process.env.GITHUB_ACTIONS;
  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  }
}

// Regression group from the original runner-plan suite
{
function selectedFiles(args: string[], version = process.version) {
  // TASK-2328: the runner's suite selection and argv assembly live in
  // test/lib/test-run-plan.ts, so this guard calls the same ESM module the
  // runner calls instead of transpiling the runner into a CommonJS vm sandbox.
  const plan = buildTestRunPlan({
    executionRoot: REPO_ROOT,
    requestedArgs: args,
    probeNodeVersion: () => version,
  });
  return {
    files: Array.from(plan.nodeArgs.slice(plan.nodeArgs.indexOf('--test') + 1), file => path.relative(path.join(REPO_ROOT, 'test'), path.resolve(REPO_ROOT, file))).sort(),
    args: plan.nodeArgs,
  };
}

test('default test runner routes registered integration tests out of the default suite', () => {
  const runner = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'run-default-tests.ts'), 'utf8')
    + fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'lib', 'test-run-plan.ts'), 'utf8')
    + fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'lib', 'test-tier-selection.ts'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', '..', 'package.json'), 'utf8'));

  const defaultRun = selectedFiles([]);
  const integrationRun = selectedFiles(['--integration']);
  const defaultFiles = defaultRun.files;
  const integrationFiles = integrationRun.files;

  const registeredIntegrationFiles = [...INTEGRATION_CI_TESTS, ...INTEGRATION_LOCAL_TESTS].sort();
  assert.deepEqual(integrationFiles, registeredIntegrationFiles);
  for (const file of registeredIntegrationFiles) {
    assert.ok(!defaultFiles.includes(file), `${file} must be excluded from npm test`);
  }
  assert.ok(defaultFiles.includes('unit/repository/file-size-cap.test.ts'),
    'the file-size-cap guardrail must stay in the default unit suite');
  assert.ok(!integrationFiles.includes('e2e/lifecycle/mission-lifecycle.test.ts'));
  assert.ok(!integrationFiles.includes('e2e/agents/real-agent-smoke.test.ts'));
  assert.match(runner, /runsIntegrationSuite/);
  assert.doesNotMatch(runner, /npm', \['run', 'build'/,
    'the runner selects tests and never owns canonical bundle orchestration');
  assert.equal(pkg.scripts.pretest, undefined,
    'building belongs to the runner so direct and npm-invoked suites have the same protection');
  // --test-force-exit makes file workers exit before their result stream is
  // flushed, silently dropping trailing tests while the file reports success.
  // The runner's process-group watchdog covers the hang case instead.
  assert.ok(!defaultRun.args.includes('--test-force-exit'));
  assert.ok(!integrationRun.args.includes('--test-force-exit'));
  // Integration files spawn real children; cap their parallelism so host
  // contention cannot starve child startup past test-internal deadlines.
  assert.ok(integrationRun.args.some(a => a.startsWith('--test-concurrency=')));
  assert.ok(defaultRun.args.some(a => a === '--test-concurrency=4'),
    'unit concurrency is bounded so measured durations are not host-oversubscription artifacts');
  assert.equal(pkg.scripts['test:integration:prebuilt'], 'PARALLIX_PREBUILT_PACK=1 FORCE_COLOR=0 tsx test/run-default-tests.ts --integration');
});

for (const suiteName of ['e2e/agents/real-agent-smoke.test.ts', 'e2e/lifecycle/mission-lifecycle.test.ts']) {
for (const github of [false, true]) {
  test(`focused ${suiteName} ${github ? 'suspends hosted CPU hooks' : 'uses waited-child CPU accounting'} (TASK-2739)`, () => {
    const previous = process.env.GITHUB_ACTIONS;
    withGitHubActions(github, () => {
      const suite = path.join(REPO_ROOT, 'test', suiteName);
      const plan = buildTestRunPlan({ executionRoot: REPO_ROOT,
        requestedArgs: [suite],
        probeNodeVersion: () => 'v24.15.0', probeTestConcurrency: () => true });
      assert.equal(plan.runsIntegrationSuite, true);
      assert.equal(plan.runsIntegrationCiSuite, false);
      assert.deepEqual(plan.testFiles, [suite]);
      assert.deepEqual(plan.nodeArgs.slice(plan.nodeArgs.indexOf('--test') + 1), [suite]);
      assert.equal(plan.nodeArgs.some(arg => arg.endsWith('/integration-cpu-hook.mjs')), !github);
      assert.ok(!plan.nodeArgs.some(arg => arg.endsWith('/cpu-test-hook.mjs')));
      assert.ok(plan.nodeArgs.some(arg => arg.endsWith('/bootstrap-e2e-parallix-home.ts')));
      if (suiteName.includes('mission-lifecycle')) {
        assert.throws(() => buildTestRunPlan({ executionRoot: REPO_ROOT,
          requestedArgs: [suite, suite], probeNodeVersion: () => 'v24.15.0', probeTestConcurrency: () => true }),
        /selected twice/, 'the workflow lifecycle suite cannot be scheduled twice in one guarded run');
      }
    });
    assert.equal(process.env.GITHUB_ACTIONS, previous);
  });
}
}

test('default test runner selects a Node version that supports node:test', () => {
  const runner = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'lib', 'test-run-plan.ts'), 'utf8');
  assert.match(runner, /MINIMUM_TEST_NODE_MAJOR = 20/);
  assert.match(runner, /MINIMUM_TEST_NODE_MINOR = 6/);
  assert.match(runner, /PARALLIX_TEST_NODE/);
  assert.match(runner, /compatibleTestNode\(\)/);
  assert.throws(
    () => selectedFiles([], 'v20.5.0'),
    /Node 20\.6\+ is required for TypeScript tests/
  );
});

test('default test runner preserves an explicitly selected execution root for every child process', () => {
  const runner = fs.readFileSync(path.join(import.meta.dirname, '..', '..', '..', 'run-default-tests.ts'), 'utf8');
  assert.match(runner, /PARALLIX_EXECUTION_ROOT/);
  assert.match(runner, /cwd: executionRoot/);
  assert.match(runner, /env: \{[\s\S]*?\.\.\.process\.env[\s\S]*?PARALLIX_EXECUTION_ROOT: executionRoot[\s\S]*?PARALLIX_TEST_MANIFEST_DIR/);
});

test('default test runner classifies the TUI boundary contract as integration and preserves its bootstrap isolation', () => {
  const defaultRun = selectedFiles([]);
  const integrationRun = selectedFiles(['--integration']);
  const defaultFiles = defaultRun.files;
  const integrationFiles = integrationRun.files;

  assert.ok(!defaultFiles.includes('integration/presentation/presentation-tui.integration.test.ts'),
    'the TUI process/PTY contract must NOT be in the default (unit) suite');
  assert.ok(integrationFiles.includes('integration/presentation/presentation-tui.integration.test.ts'),
    'the TUI process/PTY contract must be in the integration suite');

  const soloRun = selectedFiles(['test/integration/presentation/presentation-tui.integration.test.ts']);
  assert.ok(!soloRun.args.some(a => typeof a === 'string' && a.includes('bootstrap-parallix-home')),
    'a solo TUI process/PTY contract run must bypass the full bootstrap preload');

  const batchedRun = selectedFiles(['test/integration/presentation/presentation-tui.integration.test.ts', 'test/unit/interfaces/tui/agent-strip.test.ts']);
  assert.ok(batchedRun.args.some(a => typeof a === 'string' && a.includes('bootstrap-parallix-home')),
    'a batched TUI process/PTY contract run must retain the bootstrap preload for co-requested files');
});
}

// Regression group from test/unit-cpu-hosted-policy.test.ts
{
const BUDGET_REPORTER_PATH = 'unit-test-budget-reporter.mjs';

test('TASK-2423: GitHub default plan omits the unit-test budget reporter', () => {
  const plan = withGitHubActions(true, () => buildTestRunPlan({
    executionRoot: process.cwd(),
    requestedArgs: [],
    probeNodeVersion: () => 'v24.15.0',
  }));

  assert.ok(!plan.nodeArgs.some(arg => arg.includes(BUDGET_REPORTER_PATH)));
});

test('TASK-2423: headroom remains an opt-in per-test CPU bound', () => {
  const { defaultPlan, headroomPlan } = withGitHubActions(false, () => {
    const options = { executionRoot: process.cwd(), probeNodeVersion: () => 'v24.15.0' } satisfies Partial<NonNullable<Parameters<typeof buildTestRunPlan>[0]>>;
    return {
      defaultPlan: buildTestRunPlan({ ...options, requestedArgs: [] }),
      headroomPlan: buildTestRunPlan({ ...options, requestedArgs: ['--unit-test-headroom'] }),
    };
  });

  assert.equal(UNIT_TEST_BUDGET_MS, 1_000);
  assert.equal(defaultPlan.unitTestHeadroomMs, null);
  assert.equal(headroomPlan.unitTestHeadroomMs, UNIT_TEST_HEADROOM_MS);
  assert.ok(defaultPlan.nodeArgs.some(arg => arg.includes('cpu-test-hook.mjs')));
  assert.ok(headroomPlan.nodeArgs.some(arg => arg.includes('cpu-test-hook.mjs')));
  assert.ok(defaultPlan.nodeArgs.some(arg => arg.includes(BUDGET_REPORTER_PATH)));
  assert.ok(headroomPlan.nodeArgs.some(arg => arg.includes(BUDGET_REPORTER_PATH)));
});
}

// Regression group from test/test-timing-tier-policy.test.ts
{
const ROOT = process.cwd();

const BUDGET_REPORTER_ARG = '--test-reporter=';
const BUDGET_REPORTER_PATH = 'unit-test-budget-reporter';
const TIMEOUT_GUARD = 'unit-test-timeout-guard';

/**
 * Resolve a run plan with the GitHub Actions env flag toggled so the plan's
 * `onGitHubActions()` branch is exercised deterministically. `--unit-test-
 * headroom` is the local authoring path and never carries the GitHub flag.
 */
function planFor(args: string[], github: boolean) {
  const previous = process.env.GITHUB_ACTIONS;
  try {
    if (github) {
      process.env.GITHUB_ACTIONS = 'true';
    } else {
      delete process.env.GITHUB_ACTIONS;
    }
    return buildTestRunPlan({
      executionRoot: ROOT,
      requestedArgs: args,
      probeNodeVersion: () => 'v24.15.0',
      probeTestConcurrency: () => true,
    });
  } finally {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  }
}

test('task-2542: GitHub default plan must not select the timing reporter', () => {
  const plan = planFor([], true);
  const hasReporter = plan.nodeArgs.some(
    arg => arg.startsWith(BUDGET_REPORTER_ARG) && arg.includes(BUDGET_REPORTER_PATH),
  );
  assert.ok(
    !hasReporter,
    'GitHub CI must not execute the unit-test budget reporter; nodeArgs='
      + JSON.stringify(plan.nodeArgs.slice(0, 8)),
  );
});

test('task-2542: GitHub integration-ci plan must not select the timing test', () => {
  const plan = planFor(['--integration-ci'], true);
  const selected = plan.testFiles
    .map(file => path.relative(ROOT, file))
    .filter(file => file.includes(TIMEOUT_GUARD));
  assert.deepEqual(
    selected,
    [],
    'GitHub CI must not run unit-test-timeout-guard; selected=' + JSON.stringify(selected),
  );
});

test('task-2542: local headroom path retains the timing reporter and budget', () => {
  const plan = planFor(['--unit-test-headroom'], false);
  const hasReporter = plan.nodeArgs.some(
    arg => arg.startsWith(BUDGET_REPORTER_ARG) && arg.includes(BUDGET_REPORTER_PATH),
  );
  assert.ok(
    hasReporter,
    'local headroom plan must select the unit-test budget reporter',
  );
  const reporterArg = plan.nodeArgs.find(
    arg => arg.startsWith(BUDGET_REPORTER_ARG) && arg.includes(BUDGET_REPORTER_PATH),
  );
  assert.match(
    reporterArg ?? '',
    /unit-test-budget-reporter\.mjs$/,
    'custom reporters must be native ESM because Node 22 does not apply the TypeScript preload to them',
  );
  assert.equal(
    plan.unitTestHeadroomMs,
    UNIT_TEST_HEADROOM_MS,
    'local headroom plan must enforce the unit-test headroom budget',
  );
});

test('task-2542: local integration-local lane still selects the timing test', () => {
  const plan = planFor(['--integration-local'], false);
  const selected = plan.testFiles
    .map(file => path.relative(ROOT, file))
    .filter(file => file.includes(TIMEOUT_GUARD));
  assert.deepEqual(
    selected,
    ['test/integration/test-harness/unit-test-timeout-guard.test.ts'],
    'required local verification must still run unit-test-timeout-guard; selected=' + JSON.stringify(selected),
  );
});
}

// Regression group from test/coverage-reporter-pairing.test.ts
{
const root = path.join(import.meta.dirname, '..', '..', '..', '..');

function withGitHubActions<T>(callback: () => T): T {
  const previous = process.env.GITHUB_ACTIONS;
  process.env.GITHUB_ACTIONS = 'true';
  try {
    return callback();
  } finally {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  }
}

test('task-2586: GitHub coverage balances reporter and destination flags for unit and integration-ci', () => {
  for (const requestedArgs of [[], ['--integration-ci'], ['--integration-ci-all']]) {
    const plan = withGitHubActions(() => buildTestRunPlan({
      executionRoot: root,
      requestedArgs,
      probeNodeVersion: () => 'v24.15.0',
    }));
    const args = withCoverageReporters(plan.nodeArgs, 'coverage/test.info');
    assert.equal(
      args.filter(arg => arg.startsWith('--test-reporter=')).length,
      args.filter(arg => arg.startsWith('--test-reporter-destination=')).length,
      `${requestedArgs.join(' ') || 'unit'} has one destination per reporter`,
    );
    assert.deepEqual(args.filter(arg => arg.startsWith('--test-reporter-destination=')), [
      '--test-reporter-destination=stdout',
      '--test-reporter-destination=coverage/test.info',
    ]);
    assert.ok(args.includes('--test-reporter=spec'));
  }
});
}

// TASK-2622.20: performance policy is the authority for every runner profile.

test('CPU policy covers unit and integration profiles and rejects invalid overrides (TASK-2622.20)', () => {
  const policy = readCpuBudgetPolicy(path.join(import.meta.dirname, '..', '..', '..', '..'));
  for (const integration of [false, true]) {
    for (const covered of [false, true]) {
      for (const fast of [false, true]) {
        for (const ci of [false, true]) {
          const options = { integration, ci, local: !ci, fast, covered, env: {} } satisfies Partial<NonNullable<Parameters<typeof suiteCpuBudget>[1]>>;
          const budget = suiteCpuBudget(policy, options);
          assert.ok(Number.isSafeInteger(budget) && budget > 0);
          const key = integration ? 'PARALLIX_INTEGRATION_SUITE_CPU_BUDGET_MS' : 'PARALLIX_UNIT_TEST_CPU_BUDGET_MS';
          assert.equal(suiteCpuBudget(policy, { ...options, env: { [key]: '7' } }), 7);
          for (const invalid of ['', '0', '-1', 'NaN', 'Infinity', '2.5']) {
            assert.throws(() => suiteCpuBudget(policy, { ...options, env: { [key]: invalid } }), /invalid .* CPU budget/);
          }
        }
      }
    }
  }
});

test('focused integration hooks retain CPU enforcement and tier boundaries (TASK-2622.20)', () => {
  const root = path.join(import.meta.dirname, '..', '..', '..', '..');
  const options = { executionRoot: root, probeNodeVersion: () => 'v24.15.0', probeTestConcurrency: () => true } satisfies Partial<NonNullable<Parameters<typeof buildTestRunPlan>[0]>>;
  const previous = process.env.GITHUB_ACTIONS;
  try {
    delete process.env.GITHUB_ACTIONS;
    assert.throws(() => buildTestRunPlan({ ...options, requestedArgs: ['test/missing-contract.test.ts'] }), /requested test file does not exist/);
    const file = 'test/integration/verification/repository-gates.integration.test.ts';
    const plan = buildTestRunPlan({ ...options, requestedArgs: [file] });
    assert.equal(plan.runsIntegrationSuite, true);
    assert.equal(plan.runsIntegrationCiSuite, true);
    assert.deepEqual(plan.testFiles, [file]);
    assert.ok(plan.nodeArgs.some(arg => arg.endsWith('integration-cpu-hook.mjs')));
    const tierPlan = buildTestRunPlan({ ...options, requestedArgs: ['--integration-ci', file] });
    assert.deepEqual(tierPlan.testFiles, [file]);
    assert.throws(() => buildTestRunPlan({ ...options, requestedArgs: ['--integration-ci', 'test/integration/test-harness/unit-test-timeout-guard.test.ts'] }),
      /must belong to the requested verification tier/);
    process.env.GITHUB_ACTIONS = 'true';
    const hosted = buildTestRunPlan({ ...options, requestedArgs: [file] });
    assert.ok(!hosted.nodeArgs.some(arg => arg.endsWith('integration-cpu-hook.mjs')));
  } finally {
    if (previous === undefined) delete process.env.GITHUB_ACTIONS;
    else process.env.GITHUB_ACTIONS = previous;
  }
});

test('CPU profiles name live integration owners and new cases retain a finite fallback (TASK-2622.20)', () => {
  const root = path.join(import.meta.dirname, '..', '..', '..', '..');
  const policy = readCpuBudgetPolicy(root);
  const integration = new Set(buildTestRunPlan({ executionRoot: root, requestedArgs: ['--integration'], probeNodeVersion: () => 'v24.15.0' })
    .testFiles.map(file => path.relative(path.join(root, 'test'), file)));
  for (const file of AGENT_E2E_TESTS) { integration.add(file); }
  for (const profile of ['plain', 'covered'] as const) {
    assert.deepEqual(Object.keys(policy.integrationCases[profile]).filter(file => !integration.has(file)), [],
      'Remove stale CPU profile entries when behavior ownership changes.');
  }
  assert.ok(policy.integrationCases.plain['e2e/lifecycle/mission-lifecycle.test.ts'] <= 3_500,
    'the workflow lifecycle keeps a finite plain per-case CPU ceiling no greater than 3500 ms');
  assert.ok(policy.integrationCases.covered['e2e/lifecycle/mission-lifecycle.test.ts'] > 0,
    'the workflow lifecycle keeps a finite covered per-case CPU ceiling');
  assert.ok(policy.integrationCases.defaultMs <= 1_000,
    'New integration cases must begin with a finite CPU ceiling; expensive contracts require a measured profile.');
  assert.ok(policy.unitSuites.plain < 650_000 && policy.unitSuites.covered < 900_000
    && policy.unitSuites.fastCovered < 520_000,
    'The pre-wave provisional limits must not silently replace the calibrated CPU policy.');
});

// Regression group for path-declared levels and catalog-validated focused
// selection (TASK-2638). Synthetic checkouts prove the planning rules rather
// than today's inventory.
{
const SYNTHETIC_REGISTRY: LaneRegistry = {
  ci: ['integration/git/deep/worktree/index.test.ts', 'e2e/cli/deterministic-workflow.test.ts'],
  local: ['integration/sandbox/bwrap.test.ts'],
  agentE2e: ['e2e/agents/real-agent.test.ts'],
};

function syntheticCheckout(): { root: string; dispose: () => void } {
  const root = mkdtemp('level-tree-');
  const write = (relative: string, content = "import test from 'node:test';\ntest('case', () => {});\n") => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  };
  for (const file of [
    'test/unit/domain/missions/deep/index.test.ts',
    'test/unit/adapters/sqlite/index.test.ts',
    'test/unit/adapters/sqlite/store.test.ts',
    'test/unit/scripts/coverage-merge.test.ts',
    'test/integration/git/deep/worktree/index.test.ts',
    'test/integration/sandbox/bwrap.test.ts',
    'test/e2e/cli/deterministic-workflow.test.ts',
    'test/e2e/agents/real-agent.test.ts',
  ]) { write(file); }
  write('test/unit/domain/missions/deep/lifecycle.cases.ts');
  write('test/integration/git/deep/worktree/repo.fixture.ts');
  write('test/lib/helper.ts');
  write('test/fixtures/program.test.ts');
  write('test/unit/adapters/sqlite/stateful.test.ts', "import test, { beforeEach } from 'node:test';\nbeforeEach(() => {});\ntest('case', () => {});\n");
  write('test/lib/shared-unit-files.json', JSON.stringify({ files: ['unit/adapters/sqlite/index.test.ts', 'unit/adapters/sqlite/stateful.test.ts'] }));
  write('test/lib/test-cpu-budgets.json', fs.readFileSync(path.join(REPO_ROOT, 'test', 'lib', 'test-cpu-budgets.json'), 'utf8'));
  return { root, dispose: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const relativeTo = (root: string) => (files: string[]) => files.map(file => path.relative(path.join(root, 'test'), file).split(path.sep).join('/'));

test('CPU cutoff shifts expensive suites without requiring expensive repository members (TASK-2762)', () => {
  const checkout = syntheticCheckout();
  try {
    const expensive = SYNTHETIC_REGISTRY.ci[0];
    fs.writeFileSync(path.join(checkout.root, 'test/lib/test-cpu-budgets.json'), JSON.stringify({
      integrationCases: { defaultMs: 1000, plain: { [expensive]: EARLY_CI_CPU_CUTOFF_MS + 1 }, covered: {} },
    }));
    const tiers = selectTierFiles(checkout.root, SYNTHETIC_REGISTRY);
    const rel = relativeTo(checkout.root);
    assert.ok(rel(tiers.integrationCi).includes(expensive));
    assert.ok(!rel(tiers.integrationCiEarly).includes(expensive));
    assert.ok(rel(tiers.integrationCiEarly).includes(SYNTHETIC_REGISTRY.ci[1]));
  } finally { checkout.dispose(); }
});

test('nested suites below each level root are discovered exactly once and support files never run (TASK-2638)', () => {
  const checkout = syntheticCheckout();
  try {
    assert.deepEqual(discoverSuites(path.join(checkout.root, 'test')), [
      'e2e/agents/real-agent.test.ts',
      'e2e/cli/deterministic-workflow.test.ts',
      'integration/git/deep/worktree/index.test.ts',
      'integration/sandbox/bwrap.test.ts',
      'unit/adapters/sqlite/index.test.ts',
      'unit/adapters/sqlite/stateful.test.ts',
      'unit/adapters/sqlite/store.test.ts',
      'unit/domain/missions/deep/index.test.ts',
      'unit/scripts/coverage-merge.test.ts',
    ]);
    const tiers = selectTierFiles(checkout.root, SYNTHETIC_REGISTRY);
    const rel = relativeTo(checkout.root);
    assert.deepEqual(rel(tiers.unit), [
      'unit/adapters/sqlite/index.test.ts',
      'unit/adapters/sqlite/stateful.test.ts',
      'unit/adapters/sqlite/store.test.ts',
      'unit/domain/missions/deep/index.test.ts',
      'unit/scripts/coverage-merge.test.ts',
    ]);
    const everyLane = [...tiers.unit, ...tiers.allIntegration, ...tiers.agentE2e];
    assert.equal(new Set(everyLane).size, everyLane.length, 'no suite may run twice across the lanes of one plan');
  } finally { checkout.dispose(); }
});

test('same-basename suites stay distinct and an exact focused path selects only that suite (TASK-2638)', () => {
  const checkout = syntheticCheckout();
  try {
    const tierFiles = selectTierFiles(checkout.root, SYNTHETIC_REGISTRY);
    const options = { executionRoot: checkout.root, probeNodeVersion: () => 'v24.15.0', probeTestConcurrency: () => true, tierFiles } satisfies Partial<NonNullable<Parameters<typeof buildTestRunPlan>[0]>>;
    const indexSuites = relativeTo(checkout.root)([...tierFiles.unit, ...tierFiles.allIntegration]).filter(file => file.endsWith('/index.test.ts'));
    assert.deepEqual(indexSuites, ['unit/adapters/sqlite/index.test.ts', 'unit/domain/missions/deep/index.test.ts', 'integration/git/deep/worktree/index.test.ts']);
    const plan = buildTestRunPlan({ ...options, requestedArgs: ['test/unit/domain/missions/deep/index.test.ts'] });
    assert.deepEqual(plan.testFiles, ['test/unit/domain/missions/deep/index.test.ts']);
    assert.deepEqual(plan.nodeArgs.slice(plan.nodeArgs.indexOf('--test') + 1), ['test/unit/domain/missions/deep/index.test.ts']);
    assert.equal(plan.runsIntegrationSuite, false);
  } finally { checkout.dispose(); }
});

test('focused selectors that match no discovered suite, or one suite twice, fail instead of running green (TASK-2638)', () => {
  const checkout = syntheticCheckout();
  try {
    const tierFiles = selectTierFiles(checkout.root, SYNTHETIC_REGISTRY);
    const plan = (requestedArgs: string[]) => buildTestRunPlan({
      executionRoot: checkout.root, requestedArgs, probeNodeVersion: () => 'v24.15.0', probeTestConcurrency: () => true, tierFiles,
    });
    assert.throws(() => plan(['test/unit/domain/missions/index.test.ts']), /requested test file does not exist/);
    assert.throws(() => plan(['test/fixtures/program.test.ts']), /matches no discovered suite/);
    assert.throws(() => plan(['test/unit/domain/missions/deep/lifecycle.cases.ts']), /matches no discovered suite/);
    assert.throws(() => plan(['test/lib/helper.ts']), /matches no discovered suite/);
    assert.throws(() => plan(['test/unit/adapters/sqlite/store.test.ts', `${checkout.root}/test/unit/adapters/sqlite/store.test.ts`]), /selected twice/);
  } finally { checkout.dispose(); }
});

test('an e2e workflow keeps its integration-ci assignment and real-agent suites stay out of unit and hosted lanes (TASK-2638)', () => {
  const checkout = syntheticCheckout();
  try {
    const tierFiles = selectTierFiles(checkout.root, SYNTHETIC_REGISTRY);
    const rel = relativeTo(checkout.root);
    assert.deepEqual(rel(tierFiles.integrationCi), ['e2e/cli/deterministic-workflow.test.ts', 'integration/git/deep/worktree/index.test.ts']);
    assert.deepEqual(rel(tierFiles.integrationLocal), ['integration/sandbox/bwrap.test.ts']);
    assert.deepEqual(rel(tierFiles.agentE2e), ['e2e/agents/real-agent.test.ts']);
    const plan = (requestedArgs: string[]) => rel(buildTestRunPlan({
      executionRoot: checkout.root, requestedArgs, probeNodeVersion: () => 'v24.15.0', probeTestConcurrency: () => true, tierFiles,
    }).testFiles);
    for (const lane of [plan([]), plan(['--integration-ci']), plan(['--integration'])]) {
      assert.ok(!lane.includes('e2e/agents/real-agent.test.ts'), 'real-agent suites run only through their dedicated commands');
    }
    assert.ok(plan(['--integration-ci']).includes('e2e/cli/deterministic-workflow.test.ts'));
    const focused = buildTestRunPlan({
      executionRoot: checkout.root, requestedArgs: ['test/e2e/cli/deterministic-workflow.test.ts'],
      probeNodeVersion: () => 'v24.15.0', probeTestConcurrency: () => true, tierFiles,
    });
    assert.equal(focused.runsIntegrationCiSuite, true, 'a focused e2e workflow keeps its integration-ci profile');
  } finally { checkout.dispose(); }
});

test('full CI preserves population and budgets across covered worker profiles (TASK-2807, PX-0086.01)', () => {
  const previous = process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
  const tierFiles = selectTierFiles(REPO_ROOT);
  const matched = { ...tierFiles, integrationCiEarly: tierFiles.integrationCi };
  const shifted = { ...tierFiles, integrationCiEarly: tierFiles.integrationCi.slice(1) };
  const plan = (coverage: boolean, tiers = matched, availableParallelism = 16, hosted = false) =>
    withGitHubActions(hosted, () => buildTestRunPlan({
      executionRoot: REPO_ROOT, requestedArgs: ['--integration-ci-all'], coverage, tierFiles: tiers,
      availableParallelism, probeNodeVersion: () => 'v26.10.0', probeTestConcurrency: () => true,
    }));
  try {
    for (const [override, validWorkers] of [[undefined, undefined], ['1', 1], ['2', 2], ['8', 8],
      ['0', undefined], ['9', undefined], ['1.5', undefined], ['invalid', undefined]] as const) {
      if (override === undefined) delete process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
      else process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY = override;
      const ordinary = plan(false);
      const covered = plan(true);
      assert.ok(covered.nodeArgs.includes(`--test-concurrency=${validWorkers ?? 5}`));
      assert.ok(ordinary.nodeArgs.includes(`--test-concurrency=${validWorkers ?? 4}`));
      assert.deepEqual(covered.testFiles, tierFiles.integrationCi);
      assert.equal(new Set(covered.testFiles).size, covered.testFiles.length, 'each registered full-lane suite runs exactly once');
      assert.deepEqual(covered.testFiles, ordinary.testFiles);
      assert.equal(covered.unitTestCpuBudgetMs, ordinary.unitTestCpuBudgetMs);
      assert.deepEqual(covered.nodeArgs.filter(arg => arg.endsWith('/integration-cpu-hook.mjs')),
        ordinary.nodeArgs.filter(arg => arg.endsWith('/integration-cpu-hook.mjs')));
    }
    delete process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
    const shiftedCovered = plan(true, shifted);
    assert.ok(shiftedCovered.nodeArgs.includes('--test-concurrency=4'));
    assert.deepEqual(shiftedCovered.testFiles, tierFiles.integrationCi);
    assert.ok(plan(true, matched, 15).nodeArgs.includes('--test-concurrency=4'));
    assert.ok(plan(true, matched, 16, true).nodeArgs.includes('--test-concurrency=4'));
  } finally {
    if (previous === undefined) delete process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
    else process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY = previous;
  }
});

test('ordinary and covered plans select the same population (TASK-2638)', () => {
  const tierFiles = selectTierFiles(REPO_ROOT);
  for (const args of [[], ['--integration-ci'], ['--integration-ci-all']]) {
    const plan = (coverage: boolean) => buildTestRunPlan({
      executionRoot: REPO_ROOT, requestedArgs: args, coverage, tierFiles,
      probeNodeVersion: () => (coverage ? 'v26.7.0' : 'v24.15.0'), probeTestConcurrency: () => true,
    });
    const ordinary = plan(false);
    const covered = plan(true);
    assert.deepEqual(covered.testFiles, ordinary.testFiles);
    const coveredArgs = withCoverageReporters(covered.nodeArgs, 'coverage/x.info');
    assert.deepEqual(coveredArgs.slice(coveredArgs.indexOf('--test') + 1), ordinary.testFiles,
      'coverage is a reporting mode of the same selection, never a second population');
  }
});

test('the covered early lane selects workers by local capacity and honors an explicit override (PX-0081, PX-0086.01)', () => {
  const previous = process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
  const tierFiles = selectTierFiles(REPO_ROOT);
  try {
    delete process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
    const plan = (coverage: boolean, availableParallelism: number, hosted = false) => withGitHubActions(hosted, () => buildTestRunPlan({
      executionRoot: REPO_ROOT, requestedArgs: ['--integration-ci'], coverage, tierFiles,
      availableParallelism,
      probeNodeVersion: () => 'v26.10.0', probeTestConcurrency: () => true,
    }));
    const ordinary = plan(false, 16);
    const covered = plan(true, 16);
    assert.ok(ordinary.nodeArgs.includes('--test-concurrency=4'));
    assert.ok(plan(true, 15).nodeArgs.includes('--test-concurrency=1'));
    assert.ok(covered.nodeArgs.includes('--test-concurrency=5'));
    assert.ok(plan(true, 32).nodeArgs.includes('--test-concurrency=5'));
    assert.ok(plan(true, 2, true).nodeArgs.includes('--test-concurrency=4'));
    assert.deepEqual(covered.testFiles, ordinary.testFiles);
    process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY = '9';
    assert.ok(plan(true, 16).nodeArgs.includes('--test-concurrency=5'));
    process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY = '2';
    assert.ok(plan(true, 1).nodeArgs.includes('--test-concurrency=2'));
  } finally {
    if (previous === undefined) delete process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
    else process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY = previous;
  }
});

test('local integration commands cap default workers at available CPU parallelism (PX-0086.01)', () => {
  const previous = process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
  const tierFiles = selectTierFiles(REPO_ROOT);
  try {
    delete process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
    withGitHubActions(false, () => {
      for (const [flag, coverage, wideWorkers] of [
        ['--integration', false, 4],
        ['--integration-ci', false, 4],
        ['--integration-ci-all', false, 4],
        ['--integration-local', false, 7],
        ['--integration-local', true, 4],
      ] as const) {
        const plan = (availableParallelism: number) => buildTestRunPlan({
          executionRoot: REPO_ROOT, requestedArgs: [flag], tierFiles, availableParallelism,
          coverage,
          probeNodeVersion: () => 'v26.10.0', probeTestConcurrency: () => true,
        });
        const narrow = plan(2);
        const belowMeasuredCapacity = plan(15);
        const wide = plan(16);
        const wideWorkerArg = `--test-concurrency=${wideWorkers}`;
        assert.ok(narrow.nodeArgs.includes('--test-concurrency=2'), flag);
        assert.ok(belowMeasuredCapacity.nodeArgs.includes('--test-concurrency=4'), flag);
        assert.ok(wide.nodeArgs.includes(wideWorkerArg), flag);
        assert.deepEqual(narrow.nodeArgs, wide.nodeArgs.map(arg => arg === wideWorkerArg ? '--test-concurrency=2' : arg));
      }
    });
  } finally {
    if (previous === undefined) delete process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY;
    else process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY = previous;
  }
});

test('shared-process assignments follow the suite path, never its directory or basename (TASK-2638)', () => {
  const checkout = syntheticCheckout();
  try {
    const { safe, isolated } = unitProcessPartition(checkout.root);
    const rel = relativeTo(checkout.root);
    assert.deepEqual(rel(safe), ['unit/adapters/sqlite/index.test.ts']);
    assert.deepEqual(rel(isolated), [
      'unit/adapters/sqlite/stateful.test.ts',
      'unit/adapters/sqlite/store.test.ts',
      'unit/domain/missions/deep/index.test.ts',
      'unit/scripts/coverage-merge.test.ts',
    ], 'a same-basename or same-directory suite never inherits a shared assignment, and a stateful marker keeps a listed suite isolated');
  } finally { checkout.dispose(); }
});

// TASK-2813: performance enforcement is the local-only CPU hook (asserted above);
// a workstation-speed wall deadline in an integration case would also fail on GitHub.
test('CI integration cases carry no workstation-speed wall deadline (TASK-2813)', () => {
  const offenders: string[] = [];
  const deadline = (line: string) => /\b(?:timeout:|timeoutMs =|Date\.now\(\) \+|BUDGET_MS =) (\d[\d_]*)\s*[;,}]|\buntil\([^\n]*,\s*(\d[\d_]*)\)|\bsetTimeout\(\(\) => (?:finish|reject)\(.*, (\d[\d_]*)\)\)|\bwaitFor\([^\n]*,\s*['"`][^'"`]+['"`],\s*(\d[\d_]*)\)|\},\s*['"`][^'"`]+['"`],\s*(\d[\d_]*)\);/.exec(line);
  assert.equal(deadline("  }, 'fixture ready', 1000);")?.[5], '1000',
    'multiline waitFor-style deadlines remain covered by the hosted-CI policy');
  // The TUI command-flow cases module is imported by a CI suite and carries its deadlines.
  for (const suite of [...INTEGRATION_CI_TESTS, 'integration/presentation/tui-command-flow.cases.ts']) {
    fs.readFileSync(path.join(REPO_ROOT, 'test', suite), 'utf8').split('\n').forEach((line, index) => {
      const bound = deadline(line);
      const milliseconds = bound?.slice(1).find(Boolean);
      if (milliseconds && Number(milliseconds.replaceAll('_', '')) < 5000) offenders.push(`${suite}:${index + 1}`);
    });
  }
  assert.deepEqual(offenders, []);
});
}
