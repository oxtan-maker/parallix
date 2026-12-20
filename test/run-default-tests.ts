import fs from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildTestRunPlan } from './lib/test-run-plan.js';
import { defaultManifestDir, ensureManifestDir, recoverRecordedTempRoots, registerRunnerOwner } from '../src/adapters/verification/temp-root-registry.js';
import { BulkStorageUnavailableError } from '../src/adapters/process/bulk-storage.js';
import { isParallixIntegrationCheckout } from '../src/adapters/cli/commands/integrate-gate-plan.js';
import { probeProcessLiveness, processStartIdentity } from '../src/adapters/process/process-liveness.js';
import { cleanupRunnerTempRoots, legacyCoverageBases, readScratchCapacity, reclaimAdmissionScratch, reportScratchPressure, reportUnresolvedTempRoots, signalExitCode } from './lib/test-runner-temp-roots.js';
import { onGitHubActions } from './lib/hosted-runner.mjs';
import { cpuSupervisor, readCpuReport } from './lib/cpu-supervisor.js';
import { childCpuUsageModule } from './lib/child-cpu-usage.js';
import { readCpuBudgetPolicy, suiteCpuBudget } from './lib/test-cpu-policy.mjs';
import { checkoutTestTmpdir, planTestScratch } from './lib/test-tmpdir.js';
import { assertValidTestLayout } from './lib/test-layout-validation.js';
import { MEMORY_BOUNDARY_ENV, MEMORY_LIMIT_ENV, classifyWorkload, formatBreachReport, MEMORY_SCOPE_ENV, resolveMemoryBoundaryPolicy } from '../src/adapters/process/test-memory-policy.js';
import { assertRunnerHealth, RunnerHealthError, RUNNER_HEALTH_EXIT_STATUS, defaultUserRuntimeDir, forgetScope, scopeCgroupDir, scopeResult, watchScope, wrapInScope } from '../src/adapters/process/test-memory-cgroup.js';
import { localTestWorkloadAdmission, LOCAL_TEST_WORKLOAD_ENV } from './lib/local-test-workload.js';

// A verifier may be launched from an operator checkout while it is validating
// a mission worktree. Capture that selected root once and use it for every
// build, test discovery, and nested Node process.
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const executionRoot = path.resolve(process.env.PARALLIX_EXECUTION_ROOT || path.join(__dirname, '..'));
// The workflow fixture bundle initializes a disposable test home during setup.
void homedir;
const admitWorkstation = localTestWorkloadAdmission(executionRoot);
const testRoot = path.join(executionRoot, 'test');
if (!fs.existsSync(path.join(executionRoot, 'package.json')) || !fs.existsSync(testRoot)) {
  throw new Error(`PARALLIX_EXECUTION_ROOT is not a Parallix checkout: ${executionRoot}`);
}

// Every plan over a checkout that carries the suite registry starts from a
// validated layout, so a misplaced or unregistered suite fails the run instead
// of silently leaving it. Runner proofs that drive a stand-in checkout without
// a registry have no layout to validate.
if (fs.existsSync(path.join(testRoot, 'lib', 'test-categories.ts'))) {
  assertValidTestLayout(executionRoot);
}

const requestedArgs = process.argv.slice(2);
const plan = buildTestRunPlan({ executionRoot, requestedArgs });
const { testNode, nodeArgs, kind } = plan;
const parallixCheckout = isParallixIntegrationCheckout(executionRoot);

const memoryPolicy = resolveMemoryBoundaryPolicy({
  boundaryMode: process.env[MEMORY_BOUNDARY_ENV],
  limitMiB: process.env[MEMORY_LIMIT_ENV],
  workload: classifyWorkload({ requestedArgs, integration: kind !== 'repository', local: false, coverage: false }),
  hostedRunner: onGitHubActions(),
});
let pressureRetained = new Set<string>();
try {
  if (!process.env.XDG_RUNTIME_DIR && !process.env.DBUS_SESSION_BUS_ADDRESS) {
    const runtimeDir = defaultUserRuntimeDir();
    if (runtimeDir) { process.env.XDG_RUNTIME_DIR = runtimeDir; }
  }
  const scratch = parallixCheckout ? planTestScratch(executionRoot) : undefined;
  // Confirmed low-capacity scratch mounts get a pressure pass before admission rechecks them.
  if (parallixCheckout && kind !== 'repository') {
    const directories = [...(scratch?.scratchDirs ?? [])];
    if (memoryPolicy.mode === 'cgroup' && process.env.XDG_RUNTIME_DIR) { directories.push(process.env.XDG_RUNTIME_DIR); }
    pressureRetained = reclaimAdmissionScratch(directories, [...new Set([...legacyCoverageBases(), ...directories])]);
  }
  assertRunnerHealth(memoryPolicy.mode === 'cgroup' ? memoryPolicy.limitMiB : null, {
    runtimeDir: process.env.XDG_RUNTIME_DIR,
    scratchDirs: scratch?.scratchDirs,
    capacity: parallixCheckout && kind !== 'repository' ? readScratchCapacity : undefined,
    lowCapacityDetail: parallixCheckout && kind !== 'repository'
      ? (directory, reading) => reportScratchPressure(executionRoot, directory, reading.mountId) : undefined,
  });
} catch (error) {
  const failure = error instanceof BulkStorageUnavailableError
    ? new RunnerHealthError('select-scratch', error.candidates.join(', '), new Date().toISOString(),
      error.message, 'Set TMPDIR to a writable disk-backed directory and rerun verification')
    : error;
  console.error(failure instanceof Error ? failure.message : String(failure));
  process.exit(RUNNER_HEALTH_EXIT_STATUS);
}

const checkoutCacheBases = new Set<string>();
function runnerCheckoutTmpdir(): string {
  const root = checkoutTestTmpdir(executionRoot);
  checkoutCacheBases.add(path.dirname(root));
  return root;
}

// Per-worker manifest directory for SIGKILL orphan cleanup.
// The runner creates a PID-scoped directory and passes its path to the child
// process via PARALLIX_TEST_MANIFEST_DIR. Each worker (including the main child
// process) writes its own <worker-PID>.json file inside the directory, so
// concurrent workers do not overwrite each other's root lists.
// After the suite completes, the runner reads all files and unions the roots.
// The runner records its own scratch roots there too, with its start identity,
// so the next runner's recovery reclaims them after a SIGKILL.
const tempManifestDir = ensureManifestDir(defaultManifestDir());
const testManifestDir = path.join(tempManifestDir, `test-run-${process.pid}`);
reportUnresolvedTempRoots(recoverRecordedTempRoots({ manifestDir: tempManifestDir, ownerLiveness: probeProcessLiveness, legacyCoverageBases: legacyCoverageBases(), keepRoots: pressureRetained }));
fs.mkdirSync(testManifestDir, { recursive: true, mode: 0o700 });
const runnerRoots = registerRunnerOwner(testManifestDir, { pid: process.pid, startId: processStartIdentity(process.pid) });

// Tests import production modules directly from `src/` and replace
// dependencies through the ESM-native seam in `test/lib/module-mock.ts`
// (node:test module mocking). There is no transpiled compatibility tree.

const cpuReportPath = path.join(testManifestDir, 'suite-cpu.json');
const meter = !onGitHubActions() ? cpuSupervisor(executionRoot) : null;
const childCpuModule = kind !== 'repository' && !onGitHubActions() ? childCpuUsageModule(executionRoot, testNode) : null;

// The suite runs in its own process group (detached) so the watchdog and the
// signal handler can terminate the whole tree — node --test, its per-file
// workers, and their spawned git/tsx children — with one call. Terminating
// only the node --test parent is not enough: it exits without killing its
// own workers, which leak forever once a test file holds a handle. If this
// runner itself is killed abnormally the detached suite outlives it; that is
// acceptable because healthy workers self-clean their temp roots on exit and
// finish their file, and a worker that would hang is exactly the case the
// watchdog turns into a loud failure.
// The aggregate memory boundary is established by launching the suite inside
// a memory-limited cgroup scope. This runner stays outside it, so it survives
// a breach to report it. An unenforceable boundary fails here, before any test
// allocates; only an explicit opt-out runs unbounded.
const suiteCommand = meter ?? testNode;
const suiteArgs = meter ? ['--cpu-report', cpuReportPath, testNode, ...nodeArgs] : nodeArgs;
let launch: { command: string; args: string[]; unit: string | null } = { command: suiteCommand, args: suiteArgs, unit: null };
// A nested runner inside a verified enclosing scope stays in it: a new scope
// would be a sibling that the enclosing limit neither counts nor kills.
const enclosingScope = process.env[MEMORY_SCOPE_ENV];
const insideEnclosingScope = memoryPolicy.mode === 'cgroup' && enclosingScope !== undefined && scopeCgroupDir(process.pid, enclosingScope) !== null;
if (memoryPolicy.mode === 'cgroup' && !insideEnclosingScope) {
  launch = wrapInScope(memoryPolicy.limitMiB, suiteCommand, suiteArgs, undefined, true);
} else if (memoryPolicy.mode === 'off') {
  console.error(`[test-memory-boundary] WARNING: no aggregate memory boundary (${memoryPolicy.reason}); a memory-growing test is not contained.`);
}
// The workflow-child fixture bundle is an immutable, content-keyed asset that
// every real-process journey spawns from. Left to the run, the first journey
// pays that build inside its own measured case, and sibling workers that start
// before the build is published rebuild the same key concurrently. Build it
// once here, before any worker starts, so no case is charged for it.
if (kind !== 'repository' && fs.existsSync(path.join(testRoot, 'fixtures', 'workflow-bundle.ts'))) {
  const { bundleWorkflowChild } = await import('./fixtures/workflow-bundle.js');
  await bundleWorkflowChild();
}
runnerRoots.prepareChild();
const localWorkload = await admitWorkstation();
if (localWorkload?.slot.signal.aborted) {
  await localWorkload.release();
  cleanupRunnerOwnedRoots();
  localWorkload.slot.signal.throwIfAborted();
}
const child = spawn(launch.command, launch.args, {
  stdio: ['inherit', 'pipe', 'pipe'],
  cwd: executionRoot,
  env: {
    ...process.env,
    ...localWorkload?.slot.environment,
    [LOCAL_TEST_WORKLOAD_ENV]: '',
    ...(launch.unit !== null ? { [MEMORY_SCOPE_ENV]: launch.unit } : {}),
    ...(childCpuModule ? { PARALLIX_CHILD_CPU_USAGE_MODULE: childCpuModule } : {}),
    PARALLIX_EXECUTION_ROOT: executionRoot,
    PARALLIX_TEST_MANIFEST_DIR: testManifestDir,
    PARALLIX_TEST_FIXTURE_TMPDIR: runnerCheckoutTmpdir(),
    TMPDIR: runnerCheckoutTmpdir(),
    // Reuse V8 bytecode across isolated workers without sharing module
    // state. tsx's transform cache avoids transpilation, but each new worker
    // otherwise compiles the same dependency graph again.
    NODE_COMPILE_CACHE: path.join(runnerCheckoutTmpdir(), 'node-compile-cache'),
  },
  detached: process.platform !== 'win32'
});
if (child.pid !== undefined) {
  runnerRoots.recordChild({ pid: child.pid, startId: processStartIdentity(child.pid) });
}
const leaseBinding = child.pid === undefined ? undefined
  : Promise.resolve(localWorkload?.slot.bindProcessGroup(child.pid)).catch((error: unknown) => {
    killSuite('SIGKILL');
    return { error };
  });
let outputBytes = 0;
child.stdout.on('data', (chunk: Buffer) => {
  outputBytes += chunk.length;
  process.stdout.write(chunk);
});
child.stderr.pipe(process.stderr);
const memoryWatch = launch.unit !== null && child.pid !== undefined
  ? watchScope(child.pid, launch.unit, () => killSuite('SIGKILL'))
  : null;

function killSuite(signal: NodeJS.Signals) {
  try {
    if (process.platform === 'win32' || child.pid === undefined) {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
    }
  } catch (_) {
    // The suite may already be gone.
  }
}

// Without `--test-force-exit` a test file that leaks a handle (uncleared
// timer, unclosed socket) keeps its worker alive forever and node --test
// waits for that file indefinitely. The watchdog terminates the group and
// fails the suite loudly instead of hanging the gate. A fixture that must
// prove work completed before the hang (descendant spawned, PID recorded) can
// name PARALLIX_SUITE_READY_FILE; the watchdog then waits a finite readiness
// grace before starting the hang deadline from that observed boundary instead
// of from runner spawn.
const DEFAULT_SUITE_HANG_TIMEOUT_MS = 10 * 60 * 1000;
const SUITE_HANG_TIMEOUT_MS = Number(process.env.PARALLIX_SUITE_HANG_TIMEOUT_MS) || DEFAULT_SUITE_HANG_TIMEOUT_MS;
const SUITE_READY_FILE = process.env.PARALLIX_SUITE_READY_FILE || null;
const parsedReadyGraceMs = Number(process.env.PARALLIX_SUITE_READY_GRACE_MS);
const isTimerDelay = (ms: number) => Number.isInteger(ms) && ms >= 1 && ms <= 0x7fff_ffff;
const SUITE_READY_GRACE_MS = isTimerDelay(parsedReadyGraceMs)
  ? parsedReadyGraceMs
  : isTimerDelay(SUITE_HANG_TIMEOUT_MS) ? SUITE_HANG_TIMEOUT_MS : DEFAULT_SUITE_HANG_TIMEOUT_MS;
let suiteSettled = false;
let exitCodeAfterKill = 1;
let watchdog: NodeJS.Timeout | undefined;
let readyPoll: NodeJS.Timeout | undefined;
let readyGraceTimer: NodeJS.Timeout | undefined;
let readinessObserved = false;

function clearWatchdogTimers() {
  if (watchdog !== undefined) { clearTimeout(watchdog); watchdog = undefined; }
  if (readyGraceTimer !== undefined) { clearTimeout(readyGraceTimer); readyGraceTimer = undefined; }
  if (readyPoll !== undefined) { clearInterval(readyPoll); readyPoll = undefined; }
}

function fireWatchdog(reason: string) {
  if (suiteSettled) { return; }
  clearWatchdogTimers();
  console.error(`[suite-watchdog] test suite did not finish ${reason}; killing the test process group (a test file likely leaked a handle)`);
  killSuite('SIGTERM');
  setTimeout(() => killSuite('SIGKILL'), 5000).unref();
}

function armHangWatchdog(phase: string) {
  if (suiteSettled || watchdog !== undefined) { return; }
  watchdog = setTimeout(() => {
    fireWatchdog(`within ${Math.round(SUITE_HANG_TIMEOUT_MS / 1000)}s${phase}`);
  }, SUITE_HANG_TIMEOUT_MS);
  watchdog.unref();
}

function watchForReadiness() {
  if (SUITE_READY_FILE === null) {
    armHangWatchdog('');
    return;
  }
  const observe = () => {
    if (suiteSettled || readinessObserved || !fs.existsSync(SUITE_READY_FILE)) { return; }
    readinessObserved = true;
    if (readyPoll !== undefined) { clearInterval(readyPoll); readyPoll = undefined; }
    if (readyGraceTimer !== undefined) { clearTimeout(readyGraceTimer); readyGraceTimer = undefined; }
    armHangWatchdog(' after readiness');
  };
  readyGraceTimer = setTimeout(() => {
    if (suiteSettled || readinessObserved) { return; }
    clearWatchdogTimers();
    fireWatchdog(`within readiness grace ${SUITE_READY_GRACE_MS}ms (readiness marker was not observed)`);
  }, SUITE_READY_GRACE_MS);
  readyGraceTimer.unref();
  readyPoll = setInterval(observe, 25);
  readyPoll.unref();
  observe();
}
watchForReadiness();

let forwardingSignal = false;
function forwardSignal(signal: NodeJS.Signals) {
  if (forwardingSignal) { return; }
  forwardingSignal = true;
  clearWatchdogTimers();
  exitCodeAfterKill = signalExitCode(signal);
  killSuite('SIGTERM');
  setTimeout(() => killSuite('SIGKILL'), 5000).unref();
}

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

// A readiness fixture may start this runner in its own group with an IPC
// channel. It can then reclaim its suite even if the fixture worker is killed.
if (SUITE_READY_FILE !== null && typeof process.send === 'function') {
  const parentDisconnected = () => {
    if (suiteSettled || forwardingSignal) { return; }
    forwardingSignal = true;
    clearWatchdogTimers();
    killSuite('SIGKILL');
  };
  process.once('disconnect', parentDisconnected);
  // The output pipes can report the same parent loss before IPC does.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') { throw error; }
      parentDisconnected();
    });
  }
  if (!process.connected) { parentDisconnected(); }
}

// Every exit path (spawn error, watchdog or forwarded signal, normal close)
// reclaims the worker manifests and the runner-owned scratch roots.
function cleanupRunnerOwnedRoots() {
  if (launch.unit !== null) { forgetScope(launch.unit); }
  cleanupRunnerTempRoots(testManifestDir, { executionRoot, checkoutCacheBases: [...checkoutCacheBases] });
}

// Measure elapsed time for the suite-level budget check.
const suiteStart = process.hrtime.bigint();
child.on('error', async (error) => {
  if (suiteSettled) { return; }
  suiteSettled = true;
  clearWatchdogTimers();
  await leaseBinding;
  await localWorkload?.release();
  cleanupRunnerOwnedRoots();
  throw error;
});
child.on('close', async (code, signal) => {
  if (suiteSettled) { return; }
  suiteSettled = true;
  clearWatchdogTimers();
  const suiteElapsedMs = Number(process.hrtime.bigint() - suiteStart) / 1e6;

  // A memory breach outranks every other outcome: the killed tree's exit code
  // or signal says nothing about the cause, the cgroup evidence does.
  const memory = memoryWatch?.stop();
  // Only kernel OOM evidence proves the cause: a sampled OOM kill, or the
  // retained scope's terminal `oom-kill` Result when the scope vanished between
  // samples. A failure near the cap without either keeps its own outcome.
  const terminalResult = launch.unit !== null && memory && !memory.breached ? scopeResult(launch.unit) : null;
  const bindingFailure = await leaseBinding;
  await localWorkload?.release();
  if (bindingFailure) {
    cleanupRunnerOwnedRoots();
    console.error(bindingFailure.error);
    process.exit(1);
  }
  if ((memory?.breached || terminalResult === 'oom-kill') && memoryPolicy.mode === 'cgroup') {
    console.error(formatBreachReport({
      command: process.env.npm_lifecycle_event ? `npm run ${process.env.npm_lifecycle_event}` : 'tsx test/run-default-tests.ts',
      suite: requestedArgs.filter(arg => !arg.startsWith('-')).join(' ') || memoryPolicy.workload,
      limitMiB: memoryPolicy.limitMiB,
      peakBytes: memory?.peakBytes ?? null,
      oomKills: memory?.oomKills ?? null,
      scopeResult: terminalResult,
      elapsedMs: suiteElapsedMs,
    }));
    cleanupRunnerOwnedRoots();
    process.exit(137);
  }
  if (memory && memoryPolicy.mode === 'cgroup' && memory.peakBytes !== null) {
    const peakMiB = memory.peakBytes / 1048576;
    console.error(`[test-memory-boundary] peak=${peakMiB.toFixed(0)} MiB of limit=${memoryPolicy.limitMiB} MiB (${Math.round(100 * peakMiB / memoryPolicy.limitMiB)}%), workload=${memoryPolicy.workload}`);
  }

  if (signal !== null) {
    // The group was terminated by the watchdog or a forwarded signal; a
    // terminated suite is a failed suite.
    console.error(`[suite-process] test runner terminated by ${signal} after ${Math.round(suiteElapsedMs)}ms`);
    cleanupRunnerOwnedRoots();
    process.exit(exitCodeAfterKill);
  }

  if (code !== 0 && outputBytes === 0) {
    console.error(`[suite-process] test runner exited ${code} after ${Math.round(suiteElapsedMs)}ms without stdout`);
  }

  // The scripted run's cost is user+system CPU of the waited process tree
  // against one total budget, however many workers shared it. Elapsed time is
  // reported beside it; the separate watchdog remains the liveness bound. On
  // GitHub-hosted runners the budget is disabled: runner speed is
  // uncontrollable, so the suite must not fail on the timing gate there.
  let suiteExceeded = false;
  if (kind === 'workflow' && !onGitHubActions()) {
    try {
      const cpu = readCpuReport(cpuReportPath);
      const cpuMs = (cpu.userUs + cpu.systemUs) / 1_000;
      const budget = suiteCpuBudget(readCpuBudgetPolicy(executionRoot));
      console.error(`[workflow-cpu] suite budget=${budget}ms CPU, used=${Math.round(cpuMs)}ms CPU, elapsed=${Math.round(suiteElapsedMs)}ms, workers=${plan.concurrency ?? 'default'}`);
      if (cpuMs > budget) {
        console.error(JSON.stringify({ type: 'parallix.failure', failureReason: { version: 1, code: 'cpu-budget-exceeded', source: 'verification' } }));
        console.error(`[workflow-cpu] SUITE CPU BUDGET EXCEEDED: ${Math.round(cpuMs)}ms > ${budget}ms`);
        suiteExceeded = true;
      }
    } catch (error) {
      console.error(`[test-suite-cpu] measurement unavailable: ${error instanceof Error ? error.message : String(error)}`);
      suiteExceeded = true;
    }
  }

  // Clean up roots before propagating failure status.
  cleanupRunnerOwnedRoots();
  process.exit((code ?? 0) || (suiteExceeded ? 1 : 0));
});
