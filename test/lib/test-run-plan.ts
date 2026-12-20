/**
 * test-run-plan.ts — pure suite selection and argv assembly for the Parallix
 * test runner.
 *
 * `run-default-tests.ts` owns the side effects (manifest directory, child
 * spawn, cleanup). Everything that decides *what* runs and *with which flags*
 * lives here so the plan can be asserted by calling this function directly.
 *
 * Three selections exist:
 * - default: every registered scripted journey, together, under one CPU budget
 *   and one worker count;
 * - `--repository`: repository rules and packaging, script and runner guards;
 * - focused paths: files from exactly one of those groups, or the live-agent
 *   suites, under the same limits as the group they belong to.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { onGitHubActions } from './hosted-runner.mjs';
import { readCpuBudgetPolicy } from './test-cpu-policy.mjs';
import { selectSuites, suiteIdentity, type SuiteSelection } from './test-tier-selection.js';

export const REAL_AGENT_SMOKE_SUITE = 'e2e/agents/real-agent-smoke.test.ts';
export const REPOSITORY_FLAG = '--repository';

/** What a run is: scripted journeys with a CPU budget, live agents, or repository rules. */
export type RunKind = 'workflow' | 'live' | 'repository';

/** Largest worker count an operator may request. */
export const MAX_TEST_CONCURRENCY = 16;
/** Measured 6 workers at about 118 s elapsed against 176 s for 4, with CPU inside the one budget; 8 workers exceeded it from contention. */
export const WORKFLOW_DEFAULT_CONCURRENCY = 6;
const REPOSITORY_DEFAULT_CONCURRENCY = 4;

export interface TestRunPlanOptions {
  /** Checkout the suite runs against. */
  executionRoot: string;
  /** `process.argv.slice(2)` equivalent. */
  requestedArgs: string[];
  /** Reports a candidate Node executable's version string, or null when it cannot be probed. */
  probeNodeVersion?: (executable: string) => string | null;
  /** Reports whether a candidate supports `--test-concurrency`. */
  probeTestConcurrency?: (executable: string) => boolean;
  /** Available logical CPUs as reported by Node, injectable for planner tests. */
  availableParallelism?: number;
  /** Reuse a single filesystem snapshot when comparing multiple plans. */
  suites?: SuiteSelection;
}

export interface TestRunPlan {
  kind: RunKind;
  testNode: string;
  testFiles: string[];
  nodeArgs: string[];
  /** Worker count handed to node --test, or null when the Node cannot set one. */
  concurrency: number | null;
  executionRoot: string;
}

const MINIMUM_NODE: readonly [number, number] = [20, 6];

function defaultProbeNodeVersion(executable: string): string | null {
  const result = spawnSync(executable, ['--version'], { encoding: 'utf8' });
  return result.status === 0 ? String(result.stdout || '') : null;
}

const testConcurrencySupport = new Map<string, boolean>();

/** The worker count for a kind: an explicit valid request, else the kind's default bounded by the host. */
export function testConcurrency(kind: RunKind, availableParallelism: number, env: NodeJS.ProcessEnv = process.env): number {
  const requested = Number(env.PARALLIX_TEST_CONCURRENCY);
  if (Number.isInteger(requested) && requested >= 1 && requested <= MAX_TEST_CONCURRENCY) { return requested; }
  const fallback = kind === 'repository' ? REPOSITORY_DEFAULT_CONCURRENCY : WORKFLOW_DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(fallback, availableParallelism));
}

export function buildTestRunPlan(options: TestRunPlanOptions): TestRunPlan {
  const { executionRoot, requestedArgs } = options;
  const probeNodeVersion = options.probeNodeVersion ?? defaultProbeNodeVersion;
  const testRoot = path.join(executionRoot, 'test');

  function supportsTestImports(executable: string): boolean {
    const match = probeNodeVersion(executable)?.match(/^v(\d+)\.(\d+)\./);
    if (!match) { return false; }
    const [major, minor] = [Number(match[1]), Number(match[2])];
    return major > MINIMUM_NODE[0] || (major === MINIMUM_NODE[0] && minor >= MINIMUM_NODE[1]);
  }

  function compatibleTestNode(): string {
    const candidates: Array<string | undefined> = [process.env.PARALLIX_TEST_NODE, process.execPath];
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (dir) { candidates.push(path.join(dir, 'node')); }
    }
    const nvmNodeRoot = path.join(os.homedir(), '.nvm', 'versions', 'node');
    try {
      for (const version of fs.readdirSync(nvmNodeRoot)) { candidates.push(path.join(nvmNodeRoot, version, 'bin', 'node')); }
    } catch (_) {
      // nvm is optional; PATH and the current executable remain valid sources.
    }
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (!candidate || seen.has(candidate)) { continue; }
      seen.add(candidate);
      if (supportsTestImports(candidate)) { return candidate; }
    }
    throw new Error(`Node ${MINIMUM_NODE[0]}.${MINIMUM_NODE[1]}+ is required for TypeScript tests; set PARALLIX_TEST_NODE to a compatible executable.`);
  }

  // `--test-concurrency` exists from Node 20.15 on; probe empirically so no
  // version table has to be maintained for older supported runtimes.
  function supportsTestConcurrency(executable: string): boolean {
    if (options.probeTestConcurrency) { return options.probeTestConcurrency(executable); }
    const cached = testConcurrencySupport.get(executable);
    if (cached !== undefined) { return cached; }
    const supported = spawnSync(executable, ['--test', '--test-concurrency=1', '--help'], { stdio: 'ignore' }).status === 0;
    testConcurrencySupport.set(executable, supported);
    return supported;
  }

  const suites = options.suites ?? selectSuites(executionRoot);
  const repositoryRun = requestedArgs.includes(REPOSITORY_FLAG);
  const requestedTestFiles = requestedArgs.filter(arg => arg !== REPOSITORY_FLAG);
  const requestedPaths = requestedTestFiles.map(file => path.resolve(executionRoot, file));
  // A focused selector must name a discovered suite exactly once: a typo, a
  // moved path, or a support file would otherwise run nothing, or something
  // else, and still report green. Inside the checkout the catalog is
  // authoritative; runner proofs may still name a fixture outside it.
  const discovered = new Set([...suites.workflow, ...suites.live, ...suites.repository]);
  for (const [index, file] of requestedPaths.entries()) {
    if (!fs.existsSync(file)) { throw new Error(`requested test file does not exist: ${file}`); }
    if (!discovered.has(file) && !path.relative(executionRoot, file).startsWith('..')) {
      throw new Error(`requested test file matches no registered suite below test/{e2e,repository}: ${file}`);
    }
    if (requestedPaths.indexOf(file) !== index) { throw new Error(`requested test file is selected twice: ${file}`); }
  }
  const within = (group: readonly string[]) => requestedPaths.length > 0 && requestedPaths.every(file => group.includes(file));
  if (repositoryRun && requestedPaths.length > 0 && !within(suites.repository)) {
    throw new Error('focused files for --repository must be repository suites');
  }
  const kind: RunKind = repositoryRun || within(suites.repository) ? 'repository'
    : requestedPaths.length === 0 || within(suites.workflow) ? 'workflow'
      : within(suites.live) ? 'live'
        : (() => { throw new Error('run scripted journeys, live-agent suites and repository suites separately'); })();
  const testFiles = requestedTestFiles.length > 0 ? requestedTestFiles
    : kind === 'repository' ? suites.repository : suites.workflow;
  if (testFiles.length === 0) { throw new Error(`no ${kind} suites are registered`); }

  const identities = requestedPaths.map(file => suiteIdentity(testRoot, file));
  // The real-agent smoke test reads the operator's configured Pi model/auth
  // files and copies them into its own disposable state root, so it keeps the
  // operator HOME. It still gets the PARALLIX_HOME-only isolation preload so
  // the test process never resolves the operator's default database.
  const bootstrapFile = identities.includes(REAL_AGENT_SMOKE_SUITE) ? 'bootstrap-e2e-parallix-home.ts' : 'bootstrap-parallix-home.ts';
  const testNode = compatibleTestNode();
  const concurrency = supportsTestConcurrency(testNode)
    ? testConcurrency(kind, options.availableParallelism ?? os.availableParallelism()) : null;
  // Per-case CPU limits come from the registered journeys; hosted runners
  // cannot honour them, so GitHub keeps only the budgets it can control.
  const accountsCpu = kind !== 'repository' && !onGitHubActions();

  return {
    kind,
    executionRoot,
    testNode,
    testFiles,
    concurrency,
    // Deliberately no `--test-force-exit`: it makes the per-file workers call
    // process.exit() before their result stream is flushed, so trailing test
    // results are silently dropped while the file still reports success.
    // Hang protection (a leaked test handle) is provided by the runner's
    // process-group watchdog instead.
    nodeArgs: [
      // File workers already run concurrently. Host-sized V8 pools multiply
      // compiler threads per worker and inflate CPU cost.
      '--v8-pool-size=1',
      // tsx must be registered before the bootstrap preload so the TypeScript
      // bootstrap module resolves (--import entries load in argv order).
      ...(testFiles.some(file => file.endsWith('.ts')) ? ['--import', 'tsx'] : []),
      '--import', pathToFileURL(path.join(testRoot, bootstrapFile)).href,
      ...(accountsCpu ? ['--import', pathToFileURL(path.join(testRoot, 'lib', 'case-cpu-hook.mjs')).href] : []),
      '--experimental-test-module-mocks',
      ...(concurrency === null ? [] : [`--test-concurrency=${concurrency}`]),
      '--test',
      ...testFiles,
    ],
  };
}

/** The CPU budget of a scripted run, in milliseconds. */
export function workflowCpuBudgetMs(executionRoot: string): number {
  return readCpuBudgetPolicy(executionRoot).workflowMs;
}
