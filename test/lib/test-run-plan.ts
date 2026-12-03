/**
 * test-run-plan.ts — pure suite-selection and argv assembly for the Parallix
 * test runner (TASK-2328).
 *
 * `run-default-tests.ts` owns the side effects (bundle build, manifest
 * directory, child spawn, cleanup). Everything that decides *what* runs and
 * *with which flags* lives here so `test/unit/test/lib/default-test-suite.test.ts` can assert
 * the plan by calling this function directly — no CommonJS transpile and no
 * `vm` sandbox of the runner script.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { UNIT_TEST_BUDGET_MS, UNIT_TEST_HEADROOM_MS, onGitHubActions } from './unit-test-budget-reporter.mjs';
import { readCpuBudgetPolicy, positiveCpuBudget } from './test-cpu-policy.mjs';
import { selectTierFiles, suiteIdentity, type TierFileSelection } from './test-tier-selection.js';
export { runCoveredEarlyCi } from './covered-early-ci.js';
// Re-export so the test/lib surface stays the single authority entry point for
// coverage and the regression test.
export { selectTierFiles };


/** Suites whose sole or batched selection swaps in the local-boundary bootstrap preload. */
export const REAL_AGENT_SMOKE_SUITE = 'e2e/agents/real-agent-smoke.test.ts';
export const LIFECYCLE_SUITE = 'e2e/lifecycle/mission-lifecycle.test.ts';
export const TUI_PROCESS_CONTRACT_SUITE = 'integration/presentation/presentation-tui.integration.test.ts';

export interface TestRunPlanOptions {
  /** Checkout the suite runs against. */
  executionRoot: string;
  /** `process.argv.slice(2)` equivalent. */
  requestedArgs: string[];
  /**
   * Reports a candidate Node executable's version string (`v24.15.0`), or null
   * when the candidate cannot be probed. Injected so the plan can be asserted
   * without spawning a process.
   */
  probeNodeVersion?: (executable: string) => string | null;
  /**
   * Reports whether a candidate supports `--test-concurrency`. Injected by
   * plan tests so they do not spawn a nested Node process.
   */
  probeTestConcurrency?: (executable: string) => boolean;
  /**
   * The run reports coverage (PARALLIX_TEST_COVERAGE). Coverage needs Node
   * 26.7+ for --test-coverage-include-all, so the plan selects such a Node.
   */
  coverage?: boolean;
  /** Available logical CPUs as reported by Node, injectable for planner tests. */
  availableParallelism?: number;
  /** Reuse a single filesystem snapshot when comparing multiple suite plans. */
  tierFiles?: TierFileSelection;
  coveredCiShardWorkers?: 4 | 5;
}

export interface TestRunPlan {
  testNode: string;
  testFiles: string[];
  nodeArgs: string[];
  runsIntegrationSuite: boolean;
  runsIntegrationCiSuite: boolean;
  runsIntegrationLocalSuite: boolean;
  unitTestCpuBudgetMs: number;
  unitTestHeadroomMs: number | null;
  coveredEarlyCi: boolean;
  executionRoot: string;
}

// TASK-2591 (ADR 0062): the coverage contract formerly enforced through c8.
// The denominator is every production TypeScript module, including modules no
// test loads, with test and non-source paths excluded.
export const COVERAGE_INCLUDES = ['src/**/*.ts', 'src/**/*.tsx'];
export const COVERAGE_EXCLUDES = ['test/**', 'prompts/**', 'config/*.json', '.workflow/**', 'node_modules/**'];
const MINIMUM_COVERAGE_NODE_MAJOR = 26;
const MINIMUM_COVERAGE_NODE_MINOR = 7;

/**
 * Add Node's LCOV reporter without breaking its positional reporter/destination
 * pairing. Always retain a console reporter so a failing covered gate shows
 * the failing test instead of writing its only output to the LCOV file.
 *
 * --enable-source-maps makes the reporter attribute V8 ranges to .ts source
 * lines instead of tsx's transpiled positions; --test-coverage-include-all
 * reports unloaded sources at 0% (Node 26.7+).
 */
export function withCoverageReporters(
  nodeArgs: readonly string[], coverageDestination: string, options: { includeAll?: boolean } = {},
): string[] {
  const testIndex = nodeArgs.indexOf('--test');
  const hasExistingReporter = nodeArgs.some(arg => arg.startsWith('--test-reporter='));
  return [
    ...nodeArgs.slice(0, testIndex),
    ...(hasExistingReporter
      ? ['--test-reporter-destination=stdout']
      : ['--test-reporter=spec', '--test-reporter-destination=stdout']),
    '--enable-source-maps',
    '--experimental-test-coverage',
    ...(options.includeAll === false ? [] : ['--test-coverage-include-all']),
    ...COVERAGE_INCLUDES.map(pattern => `--test-coverage-include=${pattern}`),
    ...COVERAGE_EXCLUDES.map(pattern => `--test-coverage-exclude=${pattern}`),
    '--test-coverage-lines=0',
    '--test-reporter=lcov',
    `--test-reporter-destination=${coverageDestination}`,
    ...nodeArgs.slice(testIndex),
  ];
}

/**
 * TASK-2590: add the opt-in per-file timing reporter. Node pairs reporters with
 * destinations by index and only lets a lone reporter omit its destination, so
 * existing console output is pinned to stdout (the implicit `spec` default
 * when no reporter is configured) before the timing reporter is appended with
 * its own file destination. Callers invoke this only when profiling is enabled;
 * disabled runs keep the exact argv from {@link buildTestRunPlan}.
 */
export function withFileTimingReporter(nodeArgs: readonly string[], reporterModule: string, destination: string): string[] {
  const testIndex = nodeArgs.indexOf('--test');
  const reporters = nodeArgs.filter(arg => arg.startsWith('--test-reporter=')).length;
  const destinations = nodeArgs.filter(arg => arg.startsWith('--test-reporter-destination=')).length;
  const consoleArgs = reporters === 0
    ? ['--test-reporter=spec', '--test-reporter-destination=stdout']
    : reporters > destinations ? ['--test-reporter-destination=stdout'] : [];
  return [
    ...nodeArgs.slice(0, testIndex),
    // Node attaches one `end` listener per reporter to its shared TestsStream;
    // a third reporter (unit budget + coverage + timing) crosses the default
    // limit of ten and prints a spurious leak warning in the parent process.
    '--disable-warning=MaxListenersExceededWarning',
    ...consoleArgs,
    `--test-reporter=${reporterModule}`,
    `--test-reporter-destination=${destination}`,
    ...nodeArgs.slice(testIndex),
  ];
}

function defaultProbeNodeVersion(executable: string): string | null {
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? String(result.stdout || '') : null;
}

const testConcurrencySupport = new Map<string, boolean>();

export function buildTestRunPlan(options: TestRunPlanOptions): TestRunPlan {
  const { executionRoot, requestedArgs } = options;
  const probeNodeVersion = options.probeNodeVersion ?? defaultProbeNodeVersion;
  const probeTestConcurrency = options.probeTestConcurrency;
  const testRoot = path.join(executionRoot, 'test');
  const MINIMUM_TEST_NODE_MAJOR = 20;
  const MINIMUM_TEST_NODE_MINOR = 6;
  const [minimumMajor, minimumMinor] = options.coverage
    ? [MINIMUM_COVERAGE_NODE_MAJOR, MINIMUM_COVERAGE_NODE_MINOR]
    : [MINIMUM_TEST_NODE_MAJOR, MINIMUM_TEST_NODE_MINOR];

  function supportsTestImports(executable: string): boolean {
    const version = probeNodeVersion(executable);
    const match = version !== null && version.match(/^v(\d+)\.(\d+)\./);
    if (!match) { return false; }
    const major = Number(match[1]);
    const minor = Number(match[2]);
    return major > minimumMajor
      || (major === minimumMajor && minor >= minimumMinor);
  }

  function compatibleTestNode(): string {
    const candidates: Array<string | undefined> = [process.env.PARALLIX_TEST_NODE, process.execPath];
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (dir) { candidates.push(path.join(dir, 'node')); }
    }
    const nvmNodeRoot = path.join(os.homedir(), '.nvm', 'versions', 'node');
    try {
      for (const version of fs.readdirSync(nvmNodeRoot)) {
        candidates.push(path.join(nvmNodeRoot, version, 'bin', 'node'));
      }
    } catch (_) {
      // nvm is optional; PATH and the current executable remain valid sources.
    }

    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) { continue; }
      seen.add(candidate);
      if (supportsTestImports(candidate)) {
        return candidate;
      }
    }
    throw new Error(options.coverage
      ? `Node ${minimumMajor}.${minimumMinor}+ is required for coverage runs (--test-coverage-include-all); set PARALLIX_TEST_NODE to a compatible executable.`
      : `Node ${MINIMUM_TEST_NODE_MAJOR}.${MINIMUM_TEST_NODE_MINOR}+ is required for TypeScript tests; set PARALLIX_TEST_NODE to a compatible executable.`);
  }

  // `--test-concurrency` exists from Node 20.15 on; probe empirically so no
  // version table has to be maintained for older supported runtimes.
  function supportsTestConcurrency(executable: string): boolean {
    if (probeTestConcurrency) {
      return probeTestConcurrency(executable);
    }
    const cached = testConcurrencySupport.get(executable);
    if (cached !== undefined) { return cached; }
    const result = spawnSync(executable, ['--test', '--test-concurrency=1', '--help'], { stdio: 'ignore' });
    const supported = result.status === 0;
    testConcurrencySupport.set(executable, supported);
    return supported;
  }

  const tierFiles = options.tierFiles ?? selectTierFiles(executionRoot);
  // Verification-tier selectors (TASK-2500.04). `--integration` keeps running
  // the whole integration layer so the existing local gate is unchanged, while
  // `--integration-ci` and `--integration-local` select POSITIVELY from the
  // registry in test/lib/test-categories.ts. A newly authored integration test
  // that nobody classified therefore reaches neither tier command, instead of
  // silently inheriting GitHub-CI membership. Membership comes from the shared
  // selectTierFiles() authority (test/lib/test-tier-selection.ts, extracted
  // from here), never a glob.
  const SUITE_FLAGS = new Set(['--integration', '--integration-ci', '--integration-ci-all', '--integration-local', '--unit-test-headroom']);
  const requestedTestFiles = requestedArgs.filter(arg => !SUITE_FLAGS.has(arg));
  const requestedPaths = requestedTestFiles.map(file => path.resolve(executionRoot, file));
  // A focused selector must name a discovered suite exactly once (TASK-2638):
  // a typo, a moved path, or a support file would otherwise run nothing, or
  // something else, and still report green. Inside the checkout the catalog is
  // authoritative; runner proofs may still name a fixture outside it.
  const discovered = new Set([...tierFiles.unit, ...tierFiles.allIntegration, ...tierFiles.agentE2e]);
  for (const [index, file] of requestedPaths.entries()) {
    if (!fs.existsSync(file)) {
      throw new Error(`requested test file does not exist: ${file}`);
    }
    if (!discovered.has(file) && !path.relative(executionRoot, file).startsWith('..')) {
      throw new Error(`requested test file matches no discovered suite below test/{unit,integration,e2e}: ${file}`);
    }
    if (requestedPaths.indexOf(file) !== index) {
      throw new Error(`requested test file is selected twice: ${file}`);
    }
  }
  // `--integration-ci` is the early lane (suites at or under the declared CPU
  // cutoff); `--integration-ci-all` is the full CI-safe population the GitHub
  // push gate runs. Focused files may name any CI-safe suite in either.
  const explicitCiAll = requestedArgs.includes('--integration-ci-all');
  const explicitCi = requestedArgs.includes('--integration-ci') || explicitCiAll;
  const explicitLocal = requestedArgs.includes('--integration-local');
  const explicitIntegration = requestedArgs.includes('--integration') || explicitCi || explicitLocal;
  // Focused adapter contracts retain their actual CPU/timing profile, even
  // when invoked as npm test -- path/to/contract.test.ts.
  const focusedIntegration = requestedPaths.some(file => tierFiles.allIntegration.includes(file));
  const runsIntegrationCiSuite = explicitCi || (!explicitIntegration && requestedPaths.length > 0
    && requestedPaths.every(file => tierFiles.integrationCi.includes(file)));
  const runsIntegrationLocalSuite = explicitLocal || (!explicitIntegration && requestedPaths.length > 0
    && requestedPaths.every(file => tierFiles.integrationLocal.includes(file)));
  // Explicit agent-E2E selection keeps its separate population, but real
  // processes need waited-child accounting rather than the unit CPU hook.
  const focusedAgentE2e = requestedPaths.some(file => tierFiles.agentE2e.includes(file));
  const runsIntegrationSuite = explicitIntegration || focusedIntegration || focusedAgentE2e;
  const enforcesUnitTestHeadroom = requestedArgs.includes('--unit-test-headroom');
  const population = runsIntegrationCiSuite ? (explicitCi && !explicitCiAll && requestedPaths.length === 0 ? tierFiles.integrationCiEarly : tierFiles.integrationCi)
    : runsIntegrationLocalSuite ? tierFiles.integrationLocal
      : runsIntegrationSuite ? tierFiles.allIntegration : tierFiles.unit;
  if (explicitIntegration && requestedPaths.some(file => !population.includes(file))) {
    throw new Error('focused integration files must belong to the requested verification tier');
  }
  const testFiles = requestedTestFiles.length > 0 ? requestedTestFiles : population;
  // The real-agent smoke test deliberately reads the operator's configured Pi
  // model/auth files and then copies them into its own disposable state root.
  // The consolidated TUI process/PTY contract, when explicitly requested as the
  // sole file, also benefits
  // from running without the bootstrap's temp HOME and curl shim.
  // Do not preload the full unit-test HOME isolation shim for these local-boundary runs.
  // TASK-2554: they still get the PARALLIX_HOME-only isolation preload so the
  // test process never resolves the operator's default database.
  // When that contract is batched with other files the bootstrap stays active — the
  // 30 s timeout and marker unlink in the test handle the shim impact.
  const requestedIdentities = requestedPaths.map(file => suiteIdentity(testRoot, file));
  const runsRealAgentSmoke = requestedIdentities.includes(REAL_AGENT_SMOKE_SUITE);
  const runsLifecycle = requestedIdentities.includes(LIFECYCLE_SUITE);
  const runsTuiContractSolo = requestedIdentities.length === 1 && requestedIdentities[0] === TUI_PROCESS_CONTRACT_SUITE;
  const runsLocalBoundarySuite = runsRealAgentSmoke || runsLifecycle || runsTuiContractSolo;
  const boundaryBootstrapFile = runsLocalBoundarySuite ? 'bootstrap-e2e-parallix-home.ts' : 'bootstrap-parallix-home.ts';
  const bootstrapArgs = [
    '--import', pathToFileURL(path.join(testRoot, boundaryBootstrapFile)).href
  ];
  // TASK-2288: the source-runtime-alias.js shim is retired. TASK-2328 removed the
  // transpiled compatibility tree as well. Test files now name modules under
  // src/ directly instead of relying on a runtime resolver hook.
  // Unit sources and module doubles use native ESM. Installing tsx's CJS
  // hooks as well repeats unnecessary loader initialization in every worker.
  // Boundary suites retain the full loader for their child-process fixtures.
  const typeScriptLoaderArgs = testFiles.some(file => file.endsWith('.ts'))
    ? ['--import', runsIntegrationSuite ? 'tsx' : 'tsx/esm']
    : [];
  // TASK-2328: mock.module() requires the experimental flag in Node 22+
  const moduleMockArgs = ['--experimental-test-module-mocks'];
  // Integration files spawn real children; task-2318/2327/2212 showed that
  // unrestricted concurrency can starve their startup past internal deadlines.
  const githubTimingSuspended = onGitHubActions();
  const localTierRun = explicitIntegration && !githubTimingSuspended;
  const wholeTier = requestedPaths.length === 0;
  const coveredCi = options.coverage && explicitCi && wholeTier;
  const plainLocalLane = explicitLocal && !runsIntegrationCiSuite && !options.coverage && wholeTier;
  const availableParallelism = options.availableParallelism ?? os.availableParallelism();
  let integrationWorkerCap = localTierRun && coveredCi && !explicitCiAll ? 1 : 4;
  if (localTierRun && availableParallelism >= 16) {
    // The full lane can use the measured covered cap when the CPU cutoff
    // excluded no suites. The early list is a subset of the full list.
    if (coveredCi && (!explicitCiAll || tierFiles.integrationCiEarly.length === tierFiles.integrationCi.length)) {
      integrationWorkerCap = 5;
    } else if (plainLocalLane) {
      integrationWorkerCap = 7;
    }
  }
  const defaultIntegrationConcurrency = localTierRun
    ? Math.min(integrationWorkerCap, availableParallelism)
    : integrationWorkerCap;
  // Profiling may opt into a bounded worker-count matrix without changing the
  // repository defaults. Invalid values retain the lane's bounded default.
  const requestedIntegrationConcurrency = Number(process.env.PARALLIX_INTEGRATION_TEST_CONCURRENCY);
  const integrationTestConcurrency = options.coveredCiShardWorkers !== undefined
    ? Math.min(options.coveredCiShardWorkers, availableParallelism)
    : Number.isInteger(requestedIntegrationConcurrency)
    && requestedIntegrationConcurrency >= 1
    && requestedIntegrationConcurrency <= 8
    ? requestedIntegrationConcurrency
    : defaultIntegrationConcurrency;
  // Unit-test timing is per test, so avoid worker contention turning hermetic
  // tests into false budget failures on a shared developer machine.
  const UNIT_TEST_CONCURRENCY = 4;
  const testNode = compatibleTestNode();
  const testConcurrencyArgs = supportsTestConcurrency(testNode)
    ? [`--test-concurrency=${runsIntegrationSuite ? integrationTestConcurrency : UNIT_TEST_CONCURRENCY}`]
    : [];

  // Cost is sampled in the isolated worker; elapsed time remains a separate
  // liveness contract. GitHub-hosted runners retain their suspended local
  // budget policy.
  if (process.env.PARALLIX_UNIT_TEST_BUDGET_MS !== undefined) {
    throw new Error('PARALLIX_UNIT_TEST_BUDGET_MS was a wall-time override; use PARALLIX_UNIT_TEST_CPU_BUDGET_MS for CPU time');
  }
  const testReporterArgs = runsIntegrationSuite ? [] : [
    ...(githubTimingSuspended ? [] : [
      // Node loads custom reporters outside the test files' TypeScript preload
      // on Node 22, so this entrypoint must be native ESM rather than `.ts`.
      '--test-reporter=' + pathToFileURL(path.join(testRoot, 'lib', 'unit-test-budget-reporter.mjs')).href,
    ]),
  ];

  return {
    executionRoot,
    coveredEarlyCi: options.coverage === true && requestedArgs.length === 1 && requestedArgs[0] === '--integration-ci',
    testNode,
    testFiles,
    runsIntegrationSuite,
    runsIntegrationCiSuite,
    runsIntegrationLocalSuite,
    unitTestCpuBudgetMs: positiveCpuBudget(process.env.PARALLIX_UNIT_TEST_CPU_BUDGET_MS
      ?? readCpuBudgetPolicy(executionRoot).unitSuites.plain, 'unit suite'),
    unitTestHeadroomMs: enforcesUnitTestHeadroom ? UNIT_TEST_HEADROOM_MS : null,
    // Deliberately no `--test-force-exit`: it makes the per-file workers call
    // process.exit() before their result stream is flushed, so trailing test
    // results are silently dropped while the file still reports success
    // (reproduced on Node 24 and 26). Hang protection (a leaked test handle)
    // is provided by the runner's process-group watchdog instead.
    nodeArgs: [
      // Import-heavy isolated units otherwise repeatedly collect V8's small
      // default young generation. Bound each semi-space at 16 MiB; the outer
      // runner still enforces the process tree's aggregate memory limit.
      ...(!runsIntegrationSuite ? ['--max-semi-space-size=16'] : []),
      // File workers already run concurrently. Host-sized V8 pools multiply
      // compiler threads per worker and inflate CPU cost (TASK-2762).
      '--v8-pool-size=1',
      // tsx must be registered before the bootstrap preload so the TypeScript
      // bootstrap module resolves (--import entries load in argv order).
      ...typeScriptLoaderArgs,
      ...bootstrapArgs,
      ...(!githubTimingSuspended
        ? ['--import', pathToFileURL(path.join(testRoot, 'lib', runsIntegrationSuite ? 'integration-cpu-hook.mjs' : 'cpu-test-hook.mjs')).href]
        : []),
      ...moduleMockArgs,
      ...testConcurrencyArgs,
      ...testReporterArgs,
      '--test',
      ...testFiles,
    ],
  };
}
