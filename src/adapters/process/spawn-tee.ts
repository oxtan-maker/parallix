import { normalizeProviderFailure } from './failure-normalization.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import childProcess from 'node:child_process';
import type { SpawnOptions, ChildProcess } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import type { ProcessTreeCpuObservation } from '../../application/run-history-types.js';
import { createOutputWatchdog, type NoOutputWatchdog } from './output-watchdog.js';
import { wrapWithBubblewrap } from './bubblewrap.js';
import { settleOnExit } from '../config/child-exit.js';
import { isSea } from 'node:sea';
import { DECISION_CREDENTIAL_ENV } from '../../domain/decision-credentials.js';
import { DEEPINFRA_API_KEY, withoutDeepInfraCredential } from '../config/deepinfra-environment.js';

export const DEFAULT_MAX_TAIL_BYTES = 64 * 1024;

type ChunkType = Buffer | string;

export interface SpawnTeeResult {
  failureReason?: import('../../domain/failure-reason.js').FailureReason;
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error: unknown | null;
  startedAt: string;
  endedAt: string;
  processTreeCpu?: ProcessTreeCpuObservation | null;
}

/**
 * Minimal terminal sink contract. Widened from `NodeJS.WriteStream` so a
 * launcher can pass a renderer (see `claude-stream-view.ts`); the tail buffer
 * is unaffected, since it is pushed before the sink is written.
 */
export interface TeeSink {
  write(_chunk: Buffer | string): unknown;
}

export interface SupervisedChild extends ChildProcess {
  terminateTree?: (_signal: NodeJS.Signals) => void;
}

export interface SpawnTeeOptions {
  /** Stable run boundary for OS waited-tree CPU; nested runs name their enclosing boundary. */
  resourceBoundary?: { readonly boundary: string; readonly parent: string | null };
  onProcessTreeCpu?: (_observation: ProcessTreeCpuObservation) => void;
  /** Private input file, owned and cleaned up by the calling adapter. */
  stdinPath?: string;
  /** No-input launches may explicitly detach from the parent's shared stdin. */
  stdinPolicy?: 'inherit' | 'ignore';
  configuration?: ParallixConfiguration;
  stdoutSink?: TeeSink;
  stderrSink?: TeeSink;
  maxTailBytes?: number;
  noOutputWatchdog?: NoOutputWatchdog | null;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Scoped OpenCode credential, resolved by the admitted run immediately before spawning. */
  deepInfraKey?: string;
  /**
   * Unref the child and its piped stdio so a long-running child cannot keep
   * the host process alive. Used by board fire-and-forget dispatch, where the
   * board must exit on q/Ctrl+C while the action runs on (CP-4 ownership rule).
   */
  unrefChild?: boolean;
  onSpawn?: (_child: SupervisedChild) => void;
  /**
   * Optional terminal host (TASK-2643). Receives the already-confined launch and
   * returns the command that hosts it, for example a tmux session host script.
   * The hosted command is the one supervised child, so signals, the watchdog
   * and exit status keep this function's semantics. `cleanup` runs once.
   */
  terminalHost?: TerminalHost;
  /** Optional durable sink that receives every output chunk, before any tail bound. */
  capture?: OutputCapture;
  /**
   * Ask the terminal host to render the launch's stdout readably in its visible
   * terminal. The sinks, tail and capture still receive the raw bytes.
   */
  hostPresentation?: HostPresentation;
  /**
   * Bytes the child reads from stdin, followed by EOF. A launcher passes a
   * prompt here when the provider accepts it on stdin, so prompt size is not
   * bounded by the per-argument exec limit. Absent: stdin is inherited.
   */
  input?: string | Buffer;
  [key: string]: unknown;
}

/** Wrap a launch so the CPU of the whole tree it waits for is reported through `finish`. */
export function processTreeMeasurement(launch: { command: string; args: string[] }, boundary: SpawnTeeOptions['resourceBoundary']) {
  if (!boundary || process.platform === 'win32') { return null; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-run-cpu-'));
  const report = path.join(dir, 'usage');
  const script = "report=$1; shift; TIMEFORMAT='%U %S'; { time \"$@\" 2>&5; } 5>&2 2>\"$report\"";
  let read = false;
  return {
    launch: { command: 'bash', args: ['-c', script, 'px-run-cpu', report, launch.command, ...launch.args] },
    finish(): ProcessTreeCpuObservation | null {
      if (read) { return null; }
      read = true;
      try {
        const match = fs.readFileSync(report, 'utf8').trim().replaceAll(',', '.').match(/^(\d+\.\d+) (\d+\.\d+)$/);
        return match ? { userUs: Math.round(Number(match[1]) * 1e6), systemUs: Math.round(Number(match[2]) * 1e6),
          provenance: 'bash-time-waited-tree', ...boundary } : null;
      } catch { return null; }
      finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
    },
  };
}

/** Carry a child's actual cancellation signal across wrappers with numeric-only exit status. */
function observeWrappedTermination(launch: { command: string; args: string[] }, temporaryRoot = os.tmpdir()) {
  let directory: string;
  try { directory = fs.mkdtempSync(path.join(temporaryRoot, 'px-process-exit-')); }
  catch { return null; }
  const report = path.join(directory, 'signal');
  const workerArgs = isSea() ? ['--process-exit-observer'] : ['--input-type=module', '-e', OBSERVER_PROGRAM, '--'];
  return {
    launch: { command: process.execPath, args: [...workerArgs, report, launch.command, ...launch.args] },
    finish(status: number | null = null): NodeJS.Signals | null {
      try {
        const signal = fs.readFileSync(report, 'utf8');
        return (signal === 'SIGINT' || signal === 'SIGTERM') && status === 128 + os.constants.signals[signal] ? signal : null;
      } catch { return null; }
      finally { try { fs.rmSync(directory, { recursive: true, force: true }); } catch {} }
    },
  };
}

/** Observe the child directly while leaving its streams and wrapper exit status intact. */
export function runProcessExitObserver(report: string, command: string, args: string[]): Promise<number> {
  return waitForObservedExit(report, command, args, childProcess.spawn, fs, os.constants.signals);
}

// Keep this function self-contained. The normal Node launcher runs it directly
// without loading the CLI or inheriting a source loader from the parent.
function waitForObservedExit(report: string, command: string, args: string[], spawnChild: typeof childProcess.spawn,
  files: Pick<typeof fs, 'writeFileSync' | 'renameSync'>, signals: typeof os.constants.signals): Promise<number> {
  return new Promise(resolve => {
    const child = spawnChild(command, args, { stdio: 'inherit' });
    const handlers = {
      SIGINT() { child.kill('SIGINT'); },
      SIGTERM() { child.kill('SIGTERM'); },
    };
    process.on('SIGINT', handlers.SIGINT);
    process.on('SIGTERM', handlers.SIGTERM);
    child.once('close', (status, signal) => {
      process.off('SIGINT', handlers.SIGINT);
      process.off('SIGTERM', handlers.SIGTERM);
      try {
        const pending = `${report}.tmp`;
        files.writeFileSync(pending, signal ?? '', { flag: 'wx' });
        files.renameSync(pending, report);
      } catch { /* The wrapper may have already stopped. */ }
      resolve(status ?? (signal ? 128 + signals[signal] : 1));
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      console.error(error.message);
      resolve(error.code === 'ENOENT' ? 127 : 126);
    });
  });
}

const OBSERVER_PROGRAM = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { constants } from 'node:os';
const [, report, command, ...args] = process.argv;
process.exitCode = await (${waitForObservedExit.toString()})(report, command, args, spawn, fs, constants.signals);
`;

/** Readable presentation a host should give the launch's stdout inside its visible terminal. */
export type HostPresentation = 'claude-stream';

export interface TerminalHost {
  /**
   * Deliver `input` as the command's stdin followed by EOF. When credentialInput
   * is set, the host receives the credential through its own stdin separately.
   */
  host(_launch: { command: string; args: string[]; input?: Buffer }, _context: { cwd: string; env: NodeJS.ProcessEnv; presentation?: HostPresentation; credentialInput?: 'provider' }): { command: string; args: string[]; cleanup(): void };
}

export interface OutputCapture {
  write(_stream: 'stdout' | 'stderr', _chunk: Buffer): void;
}

export class TailBuffer {
  maxBytes: number;
  chunks: ChunkType[];
  size: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.size = 0;
  }

  push(chunk: ChunkType): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    while (this.size > this.maxBytes && this.chunks.length > 0) {
      const head = this.chunks[0];
      const overflow = this.size - this.maxBytes;
      if (head.length <= overflow) {
        this.chunks.shift();
        this.size -= head.length;
      } else {
        if (Buffer.isBuffer(head)) {
          this.chunks[0] = head.subarray(overflow);
        } else {
          this.chunks.shift();
          this.size -= head.length;
        }
        this.size -= overflow;
      }
    }
  }

  toString(): string {
    if (this.chunks.length === 0) {return '';}
    return Buffer.concat(this.chunks as Buffer[]).toString('utf8');
  }
}

interface FinishPayload {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error: unknown | null;
  startedAt?: string;
  endedAt?: string;
}

function outputDeadlineEnabled(watchdog: NoOutputWatchdog | null) { return Number.isFinite(watchdog?.maxNoOutputMs) && (watchdog?.maxNoOutputMs ?? 0) > 0; }

function superviseOutput(child: ChildProcess, noOutputWatchdog: NoOutputWatchdog | null, hasNoOutputDeadline: boolean,
  forwardSignals: boolean, command: string, args: string[], startTime: number) {
  const watchdog = createOutputWatchdog(noOutputWatchdog, { command, args, pid: child.pid }, startTime);
  let noOutputTimedOut = false;
  let noOutputTimer: ReturnType<typeof setTimeout> | null = null;
  let escalationTimer: ReturnType<typeof setTimeout> | null = null;
  const clearDeadlineTimer = () => {
    if (noOutputTimer) { clearTimeout(noOutputTimer); noOutputTimer = null; }
  };
  const clearEscalationTimer = () => {
    if (escalationTimer) { clearTimeout(escalationTimer); escalationTimer = null; }
  };
  const killGroup = (signal: NodeJS.Signals) => {
    try { process.kill(-child.pid!, signal); } catch { try { child.kill(signal); } catch { /* settled */ } }
  };
  const forward = (signal: NodeJS.Signals) => {
    killGroup(signal);
    // Detached children miss the terminal signal, but the parent must retain
    // Node's normal termination semantics after forwarding it.
    process.kill(process.pid, signal);
  };
  const forwardSigint = () => forward('SIGINT');
  const forwardSigterm = () => forward('SIGTERM');
  if (forwardSignals) {
    process.once('SIGINT', forwardSigint);
    process.once('SIGTERM', forwardSigterm);
  }
  if (hasNoOutputDeadline) {
    noOutputTimer = setTimeout(() => {
      noOutputTimer = null;
      noOutputTimedOut = true;
      killGroup('SIGINT');
      escalationTimer = setTimeout(() => {
        killGroup('SIGTERM');
        escalationTimer = setTimeout(() => killGroup('SIGKILL'), 250);
        escalationTimer.unref?.();
      }, 250);
      escalationTimer.unref?.();
    }, noOutputWatchdog!.maxNoOutputMs!);
    noOutputTimer.unref?.();
  }

  return {
    get timedOut() { return noOutputTimedOut; },
    noteOutput() { if (!noOutputTimedOut) { clearDeadlineTimer(); } watchdog.noteOutput(); },
    clear() {
      watchdog.clear();
      clearDeadlineTimer();
      clearEscalationTimer();
      if (forwardSignals) {
        process.removeListener('SIGINT', forwardSigint);
        process.removeListener('SIGTERM', forwardSigterm);
      }
    },
  };
}

function forwardOutput(chunk: Buffer, stream: 'stdout' | 'stderr', tail: TailBuffer, sink: TeeSink, supervisor: ReturnType<typeof superviseOutput>, capture?: OutputCapture) {
  supervisor.noteOutput();
  capture?.write(stream, chunk);
  tail.push(chunk);
  if (sink && typeof sink.write === 'function') { sink.write(chunk); }
}

function spawnCapturedChild(launch: { command: string; args: string[] }, spawnOptions: SpawnOptions, env: NodeJS.ProcessEnv, detached: boolean, onSpawn: SpawnTeeOptions['onSpawn'], unrefChild: boolean, inputBytes: Buffer | null, stdinPolicy: 'inherit' | 'ignore'): ChildProcess {
  const child = childProcess.spawn(launch.command, launch.args, {
    ...spawnOptions, env, ...(detached ? { detached: true } : {}), stdio: [inputBytes ? 'pipe' : stdinPolicy, 'pipe', 'pipe'],
  }) as SupervisedChild;
  if (detached) {
    child.terminateTree = signal => {
      try { if (child.pid) { process.kill(-child.pid, signal); } } catch { try { child.kill(signal); } catch {} }
    };
  }
  if (inputBytes) {
    // An early child exit can close stdin before the prompt is flushed.
    child.stdin?.on('error', () => { /* reported through the exit status */ });
    child.stdin?.end(inputBytes);
  }
  onSpawn?.(child);
  if (unrefChild) {
    child.unref();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
    (child.stderr as { unref?: () => void } | null)?.unref?.();
  }
  return child;
}

function routeStdin(launch: { command: string; args: string[] }, stdinPath?: string) {
  return stdinPath
    ? { command: 'bash', args: ['-c', 'exec "$@" < "$0"', stdinPath, launch.command, ...launch.args] }
    : launch;
}

function childEnvironment(spawnOptions: SpawnOptions, resolvedCwd: string,
  resourceBoundary: SpawnTeeOptions['resourceBoundary']): NodeJS.ProcessEnv {
  const env = withoutDeepInfraCredential({
    ...process.env,
    ...(spawnOptions.env || {}),
    PWD: resolvedCwd,
    ...(resourceBoundary ? { PARALLIX_RESOURCE_BOUNDARY: resourceBoundary.boundary } : {}),
  });
  for (const name of DECISION_CREDENTIAL_ENV) { delete env[name]; }
  return env;
}

function measuredLaunch(command: string, args: string[], resolvedCwd: string,
  configuration: ParallixConfiguration, stdinPath: string | undefined,
  resourceBoundary: SpawnTeeOptions['resourceBoundary'], terminalHost: TerminalHost | undefined, presentation: HostPresentation | undefined) {
  const evidence: { termination?: ReturnType<typeof observeWrappedTermination> } = {};
  const confined = wrapWithBubblewrap(command, args, resolvedCwd, configuration, launch => {
    // The sandbox's wait also flattens signals. Observe its child from inside
    // the configured confinement, using the existing writable /tmp bind.
    evidence.termination = observeWrappedTermination(launch, '/tmp');
    return evidence.termination?.launch ?? launch;
  });
  const wrapped = resourceBoundary || (terminalHost && presentation);
  const outer = wrapped && !evidence.termination ? observeWrappedTermination(confined) : null;
  const observed = routeStdin(outer?.launch ?? confined, stdinPath);
  let cpu: ReturnType<typeof processTreeMeasurement> = null;
  try { cpu = processTreeMeasurement(observed, resourceBoundary); }
  catch { cpu = null; }
  return { cpu, termination: evidence.termination ?? outer, launch: cpu?.launch ?? observed };
}

function hostedLaunch(terminalHost: TerminalHost | undefined, launch: { command: string; args: string[] },
  inputBytes: Buffer | null, resolvedCwd: string, env: NodeJS.ProcessEnv, hostPresentation: HostPresentation | undefined, deepInfraKey: string | undefined) {
  if (!terminalHost) { return null; }
  return terminalHost.host({ ...launch, ...(inputBytes ? { input: inputBytes } : {}) },
    { cwd: resolvedCwd, env, ...(hostPresentation ? { presentation: hostPresentation } : {}), ...(deepInfraKey ? { credentialInput: 'provider' } : {}) });
}

function scopedLaunchInput(env: NodeJS.ProcessEnv, hosted: boolean, input: Buffer | null, deepInfraKey: string | undefined): Buffer | null {
  if (hosted) { return deepInfraKey ? Buffer.from(deepInfraKey) : null; }
  if (deepInfraKey) { env[DEEPINFRA_API_KEY] = deepInfraKey; }
  return input;
}

export function spawnAndTee(command: string, args: string[], options: SpawnTeeOptions = {}): Promise<SpawnTeeResult> {
  const {
    configuration = DEFAULT_CONFIGURATION,
    stdoutSink = process.stdout,
    stderrSink = process.stderr,
    maxTailBytes = DEFAULT_MAX_TAIL_BYTES,
    noOutputWatchdog = null,
    unrefChild = false,
    onSpawn,
    terminalHost,
    deepInfraKey,
    capture,
    hostPresentation,
    input,
    stdinPath,
    stdinPolicy = 'inherit',
    resourceBoundary,
    onProcessTreeCpu,
    ...spawnOptions
  } = options;

  return new Promise((resolve) => {
    const stdoutTail = new TailBuffer(maxTailBytes);
    const stderrTail = new TailBuffer(maxTailBytes);
    let settled = false;
    const startTime = Date.now();
    const resolvedCwd = path.resolve((spawnOptions.cwd as string) || process.cwd());
    const env = childEnvironment(spawnOptions as SpawnOptions, resolvedCwd, resourceBoundary);
    // Guard construction errors deliberately reject this launch. An available
    // but broken Bubblewrap guard must never retry the child unsandboxed.
    const measured = measuredLaunch(command, args, resolvedCwd, configuration, stdinPath, resourceBoundary,
      terminalHost, hostPresentation);
    const cpu = measured.cpu;
    const inputBytes = input === undefined ? null : Buffer.from(input);
    let hosted: ReturnType<TerminalHost['host']> | null = null;
    try {
      hosted = hostedLaunch(terminalHost, measured.launch, inputBytes, resolvedCwd, env, hostPresentation, deepInfraKey);
    } catch (err) {
      cpu?.finish();
      measured.termination?.finish();
      const now = new Date().toISOString();
      resolve({ status: null, signal: null, stdout: '', stderr: '', error: err, startedAt: now, endedAt: now });
      return;
    }
    const launch = hosted ?? measured.launch;

    const hasNoOutputDeadline = outputDeadlineEnabled(noOutputWatchdog);
    const detached = hasNoOutputDeadline || Boolean(resourceBoundary);
    let child: ChildProcess;
    try {
      const childInput = scopedLaunchInput(env, Boolean(hosted), inputBytes, deepInfraKey);
      child = spawnCapturedChild(launch, spawnOptions as SpawnOptions, env, detached, onSpawn, unrefChild, childInput, stdinPolicy);
    } catch (err) {
      cpu?.finish();
      measured.termination?.finish();
      hosted?.cleanup();
      resolve({
        status: null, signal: null, stdout: '', stderr: '', error: err,
        startedAt: new Date(startTime).toISOString(), endedAt: new Date().toISOString()
      });
      return;
    }

    const supervisor = superviseOutput(child, noOutputWatchdog, hasNoOutputDeadline, detached, command, args, startTime);

    const finish = (payload: FinishPayload): void => {
      if (settled) {return;}
      settled = true;
      try { hosted?.cleanup(); } catch { /* a failed host cleanup must not mask the launch result */ }
      supervisor.clear();
      payload.startedAt = new Date(startTime).toISOString();
      payload.endedAt = new Date().toISOString();
      const processTreeCpu = cpu?.finish() ?? null;
      if (processTreeCpu) { try { onProcessTreeCpu?.(processTreeCpu); } catch {} }
      const completed = { ...payload, ...(resourceBoundary ? { processTreeCpu } : {}) };
      const observedSignal = measured.termination?.finish(payload.error ? null : payload.status);
      // Keep wrapper-specific launch classification and expose observed child
      // cancellation separately. The watchdog still owns a liveness timeout.
      const restored = !payload.signal && !payload.error ? observedSignal : null;
      resolve({ ...completed, ...(restored ? { signal: restored } : {}), failureReason: normalizeProviderFailure(completed as SpawnTeeResult) } as SpawnTeeResult);
    };

    child.stdout?.on('data', (chunk: Buffer) => forwardOutput(chunk, 'stdout', stdoutTail, stdoutSink, supervisor, capture));
    child.stderr?.on('data', (chunk: Buffer) => forwardOutput(chunk, 'stderr', stderrTail, stderrSink, supervisor, capture));

    child.on('error', (err: Error) => {
      finish({
        status: null,
        signal: null,
        stdout: stdoutTail.toString(),
        stderr: stderrTail.toString(),
        error: err,
      });
    });

    const settle = (code: number | null, signal: string | null) => {
      finish({
        status: supervisor.timedOut ? null : code,
        signal: supervisor.timedOut ? null : signal,
        stdout: stdoutTail.toString(),
        stderr: stderrTail.toString(),
        error: supervisor.timedOut ? Object.assign(new Error('No output before configured liveness deadline'), { code: 'NO_OUTPUT_TIMEOUT' }) : null,
      });
    };
    child.on('close', settle);
    // A liveness timeout keeps its group escalation; only a normal exit settles early.
    settleOnExit(child, settle, { terminating: () => supervisor.timedOut });
  });
}
