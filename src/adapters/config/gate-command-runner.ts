import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { VerificationMeasurement } from '../../application/ports/verification-observation.js';
import { failureReason, failureReasonFromCause } from '../../domain/failure-reason.js';
import { retainGateOutput } from './gate-dashboard.js';
import { settleOnExit } from './child-exit.js';

export interface GateCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  signal?: string | null;
  cpu?: VerificationMeasurement['cpu'];
  /** Child wall time, or null when launch failed before a child existed. */
  wallMs?: number | null;
  interrupted?: boolean;
  failureReason?: import('../../domain/failure-reason.js').FailureReason;
  reused?: boolean;
  /** The candidate revision the accepted proof covered, when this result settled
   * from a reusable proof instead of launching (PX-0109 F97). */
  candidateRevision?: string;
}

export interface GateCommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdio: string;
  signal?: AbortSignal;
  onOutput?: (_chunk: string, _stream: 'stdout' | 'stderr') => void;
  forwardOutput?: boolean;
  bindProcessGroup?: (_pid: number) => void | Promise<void>;
  terminationGraceMs?: number;
}

export function runGateCommand(command: string, _args: string[], options: GateCommandOptions): Promise<GateCommandResult & { signal: string | null }> {
  return new Promise(resolve => {
    if (options.signal?.aborted) {
      resolve({ status: null, signal: null, stdout: '', stderr: 'Gate cancelled before launch.', interrupted: true, wallMs: null });
      return;
    }
    const guarded = Boolean(options.bindProcessGroup);
    // Bash time uses OS rusage for the waited command tree. Dedicated fd 4
    // keeps measurements independent of command output (including forged text).
    const timed = `${guarded ? 'read -r admission <&3 || exit 125; ' : ''}TIMEFORMAT='%U %S'; { time bash -c "$1" 3>&- 4>&- 2>&5 5>&-; } 5>&2 2>&4`;
    const started = Date.now();
    const child = spawn('bash', ['-c', timed, 'gate', command], {
      cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe', guarded ? 'pipe' : 'ignore', 'pipe'], detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exitedAt: number | undefined;
    let launchFailure: GateCommandResult['failureReason'];
    let binding: Promise<void> | undefined;
    let measurement = '';
    const cpuStream = child.stdio[4] as import('node:stream').Readable;
    cpuStream.on('data', chunk => { measurement += String(chunk); });
    let watchdog: NodeJS.Timeout | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (process.platform === 'win32') { child.kill(signal); }
        else if (child.pid) { process.kill(-child.pid, signal); }
      } catch { /* The child already exited. */ }
    };
    const finish = (status: number | null, signal: string | null = null) => {
      if (settled) { return; }
      settled = true;
      if (watchdog) { clearTimeout(watchdog); }
      options.signal?.removeEventListener('abort', stop);
      cpuStream.destroy();
      const match = measurement.trim().replaceAll(',', '.').match(/^(\d+\.\d+) (\d+\.\d+)$/);
      const cpu: VerificationMeasurement['cpu'] = match && !signal ? {
        userUs: Math.round(Number(match[1]) * 1e6), systemUs: Math.round(Number(match[2]) * 1e6),
        provenance: 'bash-time-waited-tree', boundary: randomUUID(), parent: null,
      } : null;
      // Keep interruption unknown when no termination watchdog started. The
      // outcome owner must be able to infer a cancellation racing child exit.
      const result = { status, signal, stdout, stderr, cpu,
        ...(watchdog ? { interrupted: true } : {}),
        wallMs: child.pid ? (exitedAt ?? Date.now()) - started : null, failureReason: launchFailure };
      // Cancellation can stop the child while binding is still queued. Keep
      // the lease until its final write completes.
      if (binding) { void binding.then(() => resolve(result)); }
      else { resolve(result); }
    };
    const stop = () => {
      if (settled || watchdog || exitedAt !== undefined) { return; }
      signalGroup('SIGTERM');
      watchdog = setTimeout(() => {
        signalGroup('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        stderr = retainGateOutput(stderr, '\nGate cancelled after termination grace period.');
        finish(null, 'SIGKILL');
      }, options.terminationGraceMs ?? 5000);
    };
    options.signal?.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) { stop(); }
    child.stdout?.on('data', chunk => {
      stdout = retainGateOutput(stdout, String(chunk));
      options.onOutput?.(String(chunk), 'stdout');
      if (options.forwardOutput && !process.stdout.write(chunk)) { child.stdout?.pause(); process.stdout.once('drain', () => child.stdout?.resume()); }
    });
    child.stderr?.on('data', chunk => {
      stderr = retainGateOutput(stderr, String(chunk));
      options.onOutput?.(String(chunk), 'stderr');
      if (options.forwardOutput && !process.stderr.write(chunk)) { child.stderr?.pause(); process.stderr.once('drain', () => child.stderr?.resume()); }
    });
    child.once('error', (cause: NodeJS.ErrnoException) => {
      stderr = retainGateOutput(stderr, String(cause));
      launchFailure = cause.code === 'ENOENT' || cause.code === 'EACCES'
        ? failureReason('infrastructure', 'process', { errno: cause.code, executable: 'bash', cwd: options.cwd })
        : failureReasonFromCause(cause, 'process');
      if (launchFailure.code === 'infrastructure') {
        stderr = retainGateOutput(stderr, '\nEnsure Bash is executable on PATH and the verification checkout is accessible, then rerun the gate.');
      }
      finish(null);
    });
    child.once('exit', () => { exitedAt = Date.now(); });
    child.once('close', finish);
    // Cancellation keeps its termination grace and group escalation.
    settleOnExit(child, finish, { terminating: () => Boolean(watchdog) });
    const pid = child.pid;
    if (guarded && pid) {
      binding = Promise.resolve().then(async () => {
        if (options.signal?.aborted) { return; }
        await options.bindProcessGroup!(pid);
        if (!settled && !options.signal?.aborted) { (child.stdio[3] as import('node:stream').Writable).end('admitted\n'); }
      }).catch(cause => {
        if (!settled) {
          stderr = retainGateOutput(stderr, String(cause));
          launchFailure = failureReasonFromCause(cause, 'process');
          signalGroup('SIGKILL');
        }
      });
    }
  });
}
