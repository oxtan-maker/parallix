import type { ChildProcess } from 'node:child_process';
import { constants } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import type { SupervisedChild, TeeSink } from './spawn-tee.js';
import { EXIT_DRAIN_MS } from '../config/child-exit.js';

export class SpawnAdmissionRefusedError extends Error {}

export interface TerminalOutputHandoff {
  ready(): boolean;
  complete(_status: number): void;
  drained(): boolean;
}

export function assertDispatchAdmission(admitted: boolean, signal?: AbortSignal): void {
  if (!admitted || signal?.aborted) { throw new SpawnAdmissionRefusedError(); }
}

export async function awaitDispatchAdmission(admit: () => Promise<boolean>, signal?: AbortSignal): Promise<void> {
  if (!signal) { return assertDispatchAdmission(await admit()); }
  assertDispatchAdmission(true, signal);
  const cancelled = Promise.withResolvers<boolean>();
  const onAbort = () => cancelled.resolve(false);
  signal.addEventListener('abort', onAbort, { once: true });
  try { assertDispatchAdmission(await Promise.race([admit(), cancelled.promise]), signal); }
  finally { signal.removeEventListener('abort', onAbort); }
}

/** Readable presentation a host should give the launch's stdout inside its visible terminal. */
export type HostPresentation = 'claude-stream' | 'opencode-stream';

export interface TerminalHost {
  /** Deliver command input followed by EOF, or display bytes from the supervisor's stdin pipe. */
  host(_launch: { command: string; args: string[]; input?: Buffer }, _context: {
    cwd: string; env: NodeJS.ProcessEnv; presentation?: HostPresentation; streamInput?: 'output';
  }): { command: string; args: string[]; handoff?: TerminalOutputHandoff; cleanup(): void };
}

const DEFAULT_TERMINAL_STARTUP_MS = 30_000;

async function waitForTerminalOutput(handoff: TerminalOutputHandoff, exited: () => boolean,
  signal: AbortSignal | undefined, maxNoOutputMs: number | null | undefined): Promise<boolean> {
  const timeoutMs = maxNoOutputMs && Number.isFinite(maxNoOutputMs) && maxNoOutputMs > 0
    ? maxNoOutputMs : DEFAULT_TERMINAL_STARTUP_MS;
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    assertDispatchAdmission(true, signal);
    if (exited()) { return false; }
    const remaining = deadline - performance.now();
    if (remaining <= 0) { throw new Error(`Terminal output relay did not become ready within ${timeoutMs} ms before provider launch`); }
    if (handoff.ready()) { return true; }
    await delay(Math.min(10, remaining));
  }
}

export function endTerminalOutput(host: ChildProcess, handoff: TerminalOutputHandoff, status: number): void {
  try { handoff.complete(status); }
  catch { /* The pane reports its default status if the transport is gone. */ }
  finally { host.stdin?.end(); }
}

function signalChild(child: SupervisedChild, signal: NodeJS.Signals): void {
  if (child.terminateTree) { child.terminateTree(signal); }
  else { child.kill(signal); }
}

/** Own a child during cancellation, including the terminal's output drain. */
export function stopOnAbort(child: SupervisedChild, exit: Promise<unknown>, signal?: AbortSignal): void {
  if (!signal) { return; }
  let escalation: NodeJS.Timeout | undefined;
  const stop = () => {
    child.stdin?.destroy();
    signalChild(child, 'SIGTERM');
    escalation = setTimeout(() => signalChild(child, 'SIGKILL'), 250);
  };
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) { stop(); }
  void exit.finally(() => {
    signal.removeEventListener('abort', stop);
    clearTimeout(escalation);
  });
}

const MAX_PANE_BACKLOG_BYTES = 256 * 1024;

/** A stalled pane can lose its display suffix without pausing provider reads. */
function terminalRelaySink(host: SupervisedChild, onLoss: () => void) {
  let discarded = false;
  const discard = () => {
    if (discarded) { return; }
    discarded = true;
    onLoss();
  };
  return {
    discard,
    write(chunk: Buffer | string) {
      if (discarded) { return; }
      const input = host.stdin;
      const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length;
      if (!input?.writable || input.writableLength + bytes > MAX_PANE_BACKLOG_BYTES) { discard(); return; }
      input.write(chunk, error => { if (error) { discard(); } });
    },
  };
}

/** Keep the provider tied to the operation window even though the supervisor spawned it. */
function stopProviderWithTerminal(provider: SupervisedChild,
  hostExit: Promise<{ signal: string | null }>): () => void {
  const settled = new AbortController();
  void hostExit.then(async ({ signal }) => {
    if (settled.signal.aborted) { return; }
    signalChild(provider, signal === 'SIGINT' || signal === 'SIGTERM' ? signal : 'SIGTERM');
    await delay(250, undefined, { signal: settled.signal });
    signalChild(provider, 'SIGKILL');
  }).catch(() => { /* The provider or terminal has already settled. */ });
  return () => settled.abort();
}

/** The provider result owns attribution and status, while the host owns visible output. */
export async function runTerminalRelay<T extends { status: number | null; signal: string | null }>(
  host: SupervisedChild, hostExit: Promise<T>, handoff: TerminalOutputHandoff, signal: AbortSignal | undefined,
  maxNoOutputMs: number | null | undefined, onLoss: () => void,
  dispatch: (_hostRunning: () => boolean, _pane: TeeSink) => Promise<{ child: SupervisedChild; exit: Promise<T> } | null>,
): Promise<T> {
  let hostRunning = true;
  const terminal = hostExit.then(result => { hostRunning = false; return result; });
  const failed = new AbortController();
  stopOnAbort(host, terminal, signal ? AbortSignal.any([signal, failed.signal]) : failed.signal);
  const pane = terminalRelaySink(host, onLoss);
  let provider: T | undefined;
  try {
    if (await waitForTerminalOutput(handoff, () => !hostRunning, signal, maxNoOutputMs) && hostRunning) {
      const launch = await dispatch(() => hostRunning, pane);
      if (launch) {
        const stopRelay = stopProviderWithTerminal(launch.child, terminal);
        try { provider = await launch.exit; }
        finally { stopRelay(); }
      }
    }
  } catch (error) {
    failed.abort();
    throw error;
  } finally {
    let drain: NodeJS.Timeout | undefined;
    if (hostRunning) {
      const status = provider?.status ?? (provider?.signal ? 128 + constants.signals[provider.signal as NodeJS.Signals] : 70);
      endTerminalOutput(host, handoff, status);
      if (provider) {
        drain = setTimeout(() => failed.abort(), EXIT_DRAIN_MS);
      }
    }
    try { await terminal; }
    finally { clearTimeout(drain); }
    if (provider && !handoff.drained()) { pane.discard(); }
  }
  return provider ?? terminal;
}
