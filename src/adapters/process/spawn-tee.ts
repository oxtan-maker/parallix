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
import { DECISION_CREDENTIAL_ENV } from '../../domain/decision-credentials.js';
import { withoutDeepInfraCredential } from '../config/deepinfra-environment.js';
import { assertDispatchAdmission, awaitDispatchAdmission, runTerminalRelay, SpawnAdmissionRefusedError, stopOnAbort, type HostPresentation, type TerminalHost } from './terminal-command-handoff.js';
import { observeWrappedTermination } from './process-exit-observer.js';
import { openProviderDispatchChannel, withUnconfirmedStartError } from './provider-dispatch-channel.js';
import type { CliInvocation } from './cli-invocation.js';

export { SpawnAdmissionRefusedError, type HostPresentation, type TerminalHost } from './terminal-command-handoff.js';

export const DEFAULT_MAX_TAIL_BYTES = 64 * 1024;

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
  /** Recheck a conditional launch after setup, immediately before dispatch. */
  admitSpawn?: () => Promise<boolean>;
  dispatchObserver?: CliInvocation & { onRefusal(): void };
  /** Cancel any dispatch still waiting for conditional admission. */
  launchSignal?: AbortSignal;
  /** Track a host or wrapper before its conditional provider start is confirmed. */
  onHostSpawn?: (_child: SupervisedChild) => void;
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

export type OutputLossSource = 'provider-pipe' | 'terminal-relay';
export interface OutputCapture {
  write(_stream: 'stdout' | 'stderr', _chunk: Buffer): void;
  noteOutputLoss?(_source: OutputLossSource): void;
}

export class TailBuffer {
  maxBytes: number;
  chunks: (Buffer | string)[];
  size: number;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.size = 0;
  }

  push(chunk: Buffer | string): void {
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

function unrefCapturedChild(child: SupervisedChild): void {
  child.unref();
  (child.stdout as { unref?: () => void } | null)?.unref?.();
  (child.stderr as { unref?: () => void } | null)?.unref?.();
}

function spawnCapturedChild(launch: { command: string; args: string[] }, spawnOptions: SpawnOptions, env: NodeJS.ProcessEnv, detached: boolean, onSpawn: SpawnTeeOptions['onSpawn'], unrefChild: boolean, input: Buffer | 'relay' | null, stdinPolicy: 'inherit' | 'ignore'): SupervisedChild {
  const child = childProcess.spawn(launch.command, launch.args, {
    ...spawnOptions, env, ...(detached ? { detached: true } : {}), stdio: [input ? 'pipe' : stdinPolicy, 'pipe', 'pipe'],
  }) as SupervisedChild;
  if (detached) {
    child.terminateTree = signal => {
      try { if (child.pid) { process.kill(-child.pid, signal); } } catch { try { child.kill(signal); } catch {} }
    };
  }
  if (input) {
    // An early child exit can close stdin before the prompt is flushed.
    child.stdin?.on('error', () => { /* reported through the exit status */ });
    if (input !== 'relay') { child.stdin?.end(input); }
  }
  onSpawn?.(child);
  if (unrefChild) { unrefCapturedChild(child); }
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
  resourceBoundary: SpawnTeeOptions['resourceBoundary'], terminalHost: TerminalHost | undefined, presentation: HostPresentation | undefined,
  confirmStart: boolean, observer: SpawnTeeOptions['dispatchObserver']) {
  const evidence: { termination?: ReturnType<typeof observeWrappedTermination> } = {};
  const confined = wrapWithBubblewrap(command, args, resolvedCwd, configuration, launch => {
    // The sandbox's wait also flattens signals. Observe its child from inside
    // the configured confinement, using the existing writable /tmp bind.
    evidence.termination = observeWrappedTermination(launch, '/tmp', confirmStart, observer);
    return evidence.termination?.launch ?? launch;
  });
  const wrapped = resourceBoundary || (terminalHost && presentation) || confirmStart;
  const outer = wrapped && !evidence.termination ? observeWrappedTermination(confined, undefined, confirmStart, observer) : null;
  const observed = routeStdin(outer?.launch ?? confined, stdinPath);
  let cpu: ReturnType<typeof processTreeMeasurement> = null;
  try { cpu = processTreeMeasurement(observed, resourceBoundary); }
  catch { cpu = null; }
  return { cpu, termination: evidence.termination ?? outer, launch: cpu?.launch ?? observed };
}

function captureChildExit(child: ChildProcess, launch: { command: string; args: string[]; startTime: number; detached: boolean },
  { stdoutSink = process.stdout, stderrSink = process.stderr, maxTailBytes, noOutputWatchdog = null, capture }: SpawnTeeOptions) {
  const { command, args, startTime, detached } = launch;
  const hasNoOutputDeadline = outputDeadlineEnabled(noOutputWatchdog);
  let settled = false;
  return new Promise<FinishPayload>(resolve => {
    const stdoutTail = new TailBuffer(maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
    const stderrTail = new TailBuffer(maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES);
    const supervisor = superviseOutput(child, noOutputWatchdog, hasNoOutputDeadline, detached, command, args, startTime);

    const finish = (payload: FinishPayload): void => {
      if (settled) { return; }
      settled = true;
      supervisor.clear();
      resolve(payload);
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
    settleOnExit(child, settle, { terminating: () => supervisor.timedOut, onTruncated: () => capture?.noteOutputLoss?.('provider-pipe') });
  });
}

function capturedResult(payload: FinishPayload, startTime: number, termination: ReturnType<typeof observeWrappedTermination>,
  resourceBoundary: SpawnTeeOptions['resourceBoundary'], processTreeCpu: ProcessTreeCpuObservation | null): SpawnTeeResult {
  const completed = { ...payload, startedAt: new Date(startTime).toISOString(), endedAt: new Date().toISOString(),
    ...(resourceBoundary ? { processTreeCpu } : {}) };
  const observedSignal = termination?.finish(payload.error ? null : payload.status);
  const restored = !payload.signal && !payload.error ? observedSignal : null;
  return { ...completed, ...(restored ? { signal: restored } : {}), failureReason: normalizeProviderFailure(completed) };
}

export async function spawnAndTee(command: string, args: string[], options: SpawnTeeOptions = {}): Promise<SpawnTeeResult> {
  const prepared = prepareCapturedLaunch(command, args, options);
  const { measured, launch, relayed } = prepared;
  const { resourceBoundary, onProcessTreeCpu, admitSpawn } = options;
  const address = measured.termination?.dispatchAddress;
  const dispatch = providerDispatch(options);
  let hosted: ReturnType<TerminalHost['host']> | null = null;
  const cleanup = () => {
    dispatch.close();
    try { hosted?.cleanup(); } catch { /* Cleanup cannot mask the launch outcome. */ }
    return measured.cpu?.finish() ?? null;
  };
  const { startTime } = launch.details;
  try {
    hosted = prepareTerminalHost(prepared);
    if (admitSpawn) { await dispatch.admit(); }
    if (address) { await dispatch.listen(address); }
    const payload = relayed ? await captureTerminalRelay(hosted, launch, options, dispatch, measured.launch)
      : await dispatch.run(hosted ?? measured.launch, hosted ? { ...launch, input: null } : launch).exit;
    const observed = await dispatch.verifyResult(payload);
    const processTreeCpu = cleanup();
    reportProcessTreeCpu(processTreeCpu, onProcessTreeCpu);
    return capturedResult(observed, startTime, measured.termination, resourceBoundary, processTreeCpu);
  } catch (error) {
    cleanup();
    measured.termination?.finish();
    if (dispatch.isRefusal(error)) { throw error; }
    return { status: null, signal: null, stdout: '', stderr: '', error,
      startedAt: new Date(startTime).toISOString(), endedAt: new Date().toISOString() };
  }
}

function reportProcessTreeCpu(receipt: ProcessTreeCpuObservation | null, report: SpawnTeeOptions['onProcessTreeCpu']) {
  if (receipt) { try { report?.(receipt); } catch {} }
}

function prepareTerminalHost({ measured, launch, terminalHost, relayed, resolvedCwd, hostPresentation }: ReturnType<typeof prepareCapturedLaunch>) {
  return terminalHost?.host({ ...measured.launch, ...(launch.input && !relayed ? { input: launch.input } : {}) },
    { cwd: resolvedCwd, env: launch.env, presentation: hostPresentation, ...(relayed ? { streamInput: 'output' } : {}) }) ?? null;
}

function prepareCapturedLaunch(command: string, args: string[], options: SpawnTeeOptions) {
  const {
    configuration = DEFAULT_CONFIGURATION, stdoutSink, stderrSink, maxTailBytes, capture, noOutputWatchdog = null,
    unrefChild = false, onSpawn, terminalHost, deepInfraKey, admitSpawn, dispatchObserver, launchSignal: _launchSignal, onHostSpawn,
    hostPresentation, input, stdinPath, stdinPolicy = 'inherit', resourceBoundary, onProcessTreeCpu: _onProcessTreeCpu,
    ...spawnOptions
  } = options;

  const startTime = Date.now();
  const resolvedCwd = path.resolve((spawnOptions.cwd as string) || process.cwd());
  const env = childEnvironment(spawnOptions as SpawnOptions, resolvedCwd, resourceBoundary);
  const confirmStart = Boolean(admitSpawn || deepInfraKey || dispatchObserver);
  const relayed = Boolean(terminalHost && confirmStart);
  // Guard construction errors deliberately reject this launch.
  const measured = measuredLaunch(command, args, resolvedCwd, configuration, stdinPath, resourceBoundary,
    terminalHost, hostPresentation, confirmStart, dispatchObserver);
  const detached = outputDeadlineEnabled(noOutputWatchdog) || Boolean(resourceBoundary) || confirmStart;
  const details = { command, args, startTime, detached };
  const sinks = { stdoutSink, stderrSink, maxTailBytes, noOutputWatchdog, capture };
  const inputBytes = input === undefined ? null : Buffer.from(input);
  const launch = { spawnOptions, env, details, sinks, onSpawn: confirmStart ? onHostSpawn : onSpawn,
    unrefChild, input: inputBytes, stdinPolicy };
  return { measured, launch, terminalHost, relayed, resolvedCwd, hostPresentation };
}

function providerDispatch(options: SpawnTeeOptions) {
  const { admitSpawn, launchSignal, deepInfraKey, onSpawn, dispatchObserver } = options;
  const admission: { failure?: { error: unknown } } = {};
  let channel: Awaited<ReturnType<typeof openProviderDispatchChannel>> | undefined;
  let provider: SupervisedChild | undefined;
  let hostRunning = () => true;
  const admit = async () => {
    try { await awaitDispatchAdmission(admitSpawn ?? (() => Promise.resolve(true)), launchSignal); }
    catch (error) { admission.failure = { error }; throw error; }
  };
  return {
    admit,
    async listen(address: string) {
      channel = await openProviderDispatchChannel(address, async () => {
        await admit();
        assertDispatchAdmission(hostRunning(), launchSignal);
        return deepInfraKey ?? null;
      }, () => { if (provider) { onSpawn?.(provider); } }, launchSignal);
    },
    run(launch: { command: string; args: string[] }, input: CaptureLaunchOptions, stillHosted?: () => boolean) {
      if (stillHosted) { hostRunning = stillHosted; }
      assertDispatchAdmission(true, launchSignal);
      const { child, exit } = spawnAndCapture(launch, input);
      provider = child;
      stopOnAbort(child, exit, channel?.stopSignal ?? launchSignal);
      return { child, exit: exit.then(async payload => {
        const outcome = await channel?.outcome();
        if (outcome === 'refused') {
          try { dispatchObserver?.onRefusal(); assertDispatchAdmission(false); }
          catch (error) { admission.failure = { error }; }
        }
        if (outcome !== 'started' && admission.failure) { throw admission.failure.error; }
        return channel?.startFailure ? { ...payload, status: null, error: channel.startFailure.error } : payload;
      }) };
    },
    async verifyResult(payload: FinishPayload) {
      const outcome = await channel?.outcome();
      if (channel && outcome !== 'started' && payload.status === 0) { throw new Error('Missing provider start observation'); }
      return channel && outcome !== 'started' && admitSpawn && !dispatchObserver ? withUnconfirmedStartError(payload) : payload;
    },
    isRefusal: (error: unknown) => error instanceof SpawnAdmissionRefusedError || admission.failure?.error === error,
    close() { channel?.close(); },
  };
}

interface CaptureLaunchOptions {
  spawnOptions: SpawnOptions;
  env: NodeJS.ProcessEnv;
  details: Parameters<typeof captureChildExit>[1];
  sinks: SpawnTeeOptions;
  onSpawn: SpawnTeeOptions['onSpawn'];
  unrefChild: boolean;
  input: Buffer | 'relay' | null;
  stdinPolicy: 'inherit' | 'ignore';
}

function spawnAndCapture(launch: { command: string; args: string[] }, options: CaptureLaunchOptions) {
  const { spawnOptions, env, details, sinks, onSpawn, unrefChild, input, stdinPolicy } = options;
  const child = spawnCapturedChild(launch, spawnOptions, env, details.detached, onSpawn, unrefChild, input, stdinPolicy);
  return { child, exit: captureChildExit(child, details, sinks) };
}

function captureTerminalRelay(hosted: ReturnType<TerminalHost['host']> | null, launch: CaptureLaunchOptions,
  options: SpawnTeeOptions, dispatch: ReturnType<typeof providerDispatch>, provider: { command: string; args: string[] }) {
  if (!hosted?.handoff) { throw new Error('Terminal host cannot relay provider output'); }
  assertDispatchAdmission(true, options.launchSignal);
  const { sinks } = launch;
  const { child, exit } = spawnAndCapture(hosted, { ...launch, input: 'relay', stdinPolicy: 'ignore', sinks: { ...sinks, capture: undefined, noOutputWatchdog: null } });
  return runTerminalRelay(child, exit, hosted.handoff, options.launchSignal, sinks.noOutputWatchdog?.maxNoOutputMs,
    () => sinks.capture?.noteOutputLoss?.('terminal-relay'), async (hostRunning, pane) => {
      if (options.admitSpawn) { await dispatch.admit(); }
      if (!hostRunning()) { return null; }
      return dispatch.run(provider, { ...launch, sinks: { ...sinks, stdoutSink: pane, stderrSink: pane } }, hostRunning);
    });
}
