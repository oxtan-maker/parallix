import type { VerificationMeasurement } from '../../application/ports/verification-observation.js';
import type { IntegrationGateEvidenceOutcome, RetainedIntegrationGatePass } from '../../application/ports/integration-verification-evidence.js';
import { gateFailureReasonFromProcess } from '../../domain/failure-classification.js';
import { failureReason, failureReasonFromCause } from '../../domain/failure-reason.js';
import type { GateCommandResult } from './gate-command-runner.js';
import type { RepositoryGate } from './repository-gate-schema.js';
import type { GateLog, GatePhase } from './repository-gates.js';

/** Result of running a configured gate. */
export interface GateRunOutcome {
  cpu?: VerificationMeasurement['cpu'];
  /** True when the gate's command actually ran as a process. Outcomes from a
   * pre-launch admission refusal, a failed spawn, or proof reuse carry no
   * affirmative launch (PX-0109). */
  launched?: boolean;
  reused?: boolean;
  /** The candidate revision the accepted proof covered, when the gate settled
   * from a reusable proof (PX-0109 F97). */
  candidateRevision?: string;
  reusedFrom?: IntegrationGateEvidenceOutcome['reusedFrom'];
  interrupted?: boolean;
  failureReason?: import('../../domain/failure-reason.js').FailureReason;
  signal?: string | null;
  key: string;
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs?: number;
}

export function retainedGateOutcome({ key, command, reusedFrom }: RetainedIntegrationGatePass): GateRunOutcome {
  return { key, command, exitCode: 0, stdout: `reused pass from run ${reusedFrom.gateRunId} on ${reusedFrom.revision}`,
    stderr: '', durationMs: 0, reused: true, reusedFrom };
}

export function gateProcessOutcome(gate: Pick<RepositoryGate, 'key' | 'command'>, result: GateCommandResult,
  signal: AbortSignal, started: number): GateRunOutcome {
  const exitCode = typeof result.status === 'number' ? result.status : null;
  const interrupted = result.interrupted ?? (signal.aborted && (exitCode === null || Boolean(result.signal)));
  const durationMs = result.wallMs === null ? undefined : result.wallMs ?? Date.now() - started;
  return {
    key: gate.key,
    command: gate.command,
    exitCode,
    interrupted,
    // The runner's own launch evidence decides: wallMs is null when the launch
    // failed before a child existed (a spawn error or a cancellation before
    // launch), and the runner settles reused commands without spawning them.
    // Neither is an affirmative launch (PX-0109).
    launched: result.reused !== true && result.wallMs !== null,
    durationMs,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
    cpu: result.cpu,
    reused: result.reused,
    ...(result.candidateRevision ? { candidateRevision: result.candidateRevision } : {}),
    signal: result.signal ?? null,
    failureReason: interrupted ? failureReason('process-terminated', 'process') : result.failureReason ?? gateFailureReasonFromProcess(result),
  };
}

export function gateLaunchFailure(gate: Pick<RepositoryGate, 'key' | 'command'>, cause: unknown,
  signal: AbortSignal, started: number | undefined): GateRunOutcome {
  const interrupted = (signal.aborted && cause === signal.reason) || (cause instanceof Error && cause.name === 'AbortError');
  return { key: gate.key, command: gate.command, interrupted, exitCode: null, stdout: '', stderr: String(cause),
    durationMs: started === undefined ? undefined : Date.now() - started,
    failureReason: interrupted ? failureReason('process-terminated', 'process') : failureReasonFromCause(cause, 'process') };
}

export function gateOutcomeMeasurement(outcome: GateRunOutcome): Pick<VerificationMeasurement, 'result' | 'exitCode' | 'signal' | 'failureReason' | 'wallMs' | 'cpu'> {
  return {
    result: outcome.interrupted ? 'interrupted' : outcome.reused ? 'reused' : outcome.exitCode === 0 ? 'passed' : 'failed',
    exitCode: outcome.exitCode,
    signal: outcome.signal ?? null,
    failureReason: outcome.failureReason ?? null,
    wallMs: outcome.reused ? null : outcome.durationMs ?? null,
    cpu: outcome.cpu ?? null,
  };
}

/** A gate that never ran because a prerequisite failed or was itself blocked. */
export interface BlockedGate {
  key: string;
  command: string;
  /** The failed or blocked prerequisites that prevented the launch. */
  blockedBy: string[];
}

/** Result of running a phase's gates. */
export interface PhaseGateRunResult {
  /** True when every configured gate passed (or no gates were configured). */
  ok: boolean;
  phase: GatePhase;
  /** Gates that were configured for this phase. */
  gates: RepositoryGate[];
  /** Number of gates executed or satisfied by reusable proof. */
  executed: number;
  /** True when no gates were configured (nothing ran). */
  skipped: boolean;
  /** True when the run was a plan-only dry run that executed nothing. */
  dryRun: boolean;
  /** Operator cancelled the active gate process groups. */
  cancelled?: boolean;
  /** The first failing gate, if any. Compatible singular projection of `failures`. */
  failedGate: GateRunOutcome | null;
  /** Every actual failure in settle order; integration continues past failures, other phases stop at the first. */
  failures?: GateRunOutcome[];
  /** Integration gates that did not run because a prerequisite failed. */
  blocked?: BlockedGate[];
  /** Gates stopped or never started by operator cancellation. */
  cancelledGates?: string[];
  /** Settlements for gates that were attempted, including admission refusals. */
  outcomes?: GateRunOutcome[];
  /** Whether the complete phase minted reusable integration proof. */
  proofReusable?: boolean;
  error: string | null;
}

const DIAGNOSTIC_TAIL = 4000;

/** Moves pending gates whose prerequisites failed or were blocked into `blocked`, transitively. */
export function blockDependents(pending: RepositoryGate[], failed: readonly GateRunOutcome[], blocked: BlockedGate[]): void {
  for (let moved = true; moved;) {
    moved = false;
    const unmet = new Set([...failed.map(outcome => outcome.key), ...blocked.map(gate => gate.key)]);
    for (let index = pending.length - 1; index >= 0; index--) {
      const blockedBy = (pending[index].after ?? []).filter(dependency => unmet.has(dependency));
      if (blockedBy.length === 0) { continue; }
      const [gate] = pending.splice(index, 1);
      blocked.push({ key: gate.key, command: gate.command, blockedBy });
      moved = true;
    }
  }
}

/** Distinct per-gate evidence: passes, failures with diagnostics, blocked and cancelled parts. */
export function evidenceOutcomes(gates: readonly RepositoryGate[], outcomes: readonly GateRunOutcome[], blocked: readonly BlockedGate[],
  cancelledKeys: ReadonlySet<string>): IntegrationGateEvidenceOutcome[] {
  return gates.flatMap((gate): IntegrationGateEvidenceOutcome[] => {
    const ran = outcomes.find(outcome => outcome.key === gate.key);
    const stopped = blocked.find(item => item.key === gate.key);
    if (stopped) { return [{ key: gate.key, command: gate.command, exitCode: null, result: 'blocked', blockedBy: stopped.blockedBy }]; }
    if (!ran) { return cancelledKeys.has(gate.key) ? [{ key: gate.key, command: gate.command, exitCode: null, result: 'cancelled' }] : []; }
    const base = { key: ran.key, command: ran.command, exitCode: ran.exitCode };
    if (cancelledKeys.has(ran.key)) { return [{ ...base, result: 'cancelled', signal: ran.signal ?? null }]; }
    if (ran.exitCode === 0) { return [{ ...base, result: 'passed', ...(ran.reusedFrom ? { reusedFrom: ran.reusedFrom } : {}) }]; }
    const tail = [ran.stdout, ran.stderr].filter(text => text?.trim()).join('\n').trim().slice(-DIAGNOSTIC_TAIL);
    const diagnostics = tail || (ran.exitCode === null ? '' : 'The gate produced no diagnostic output.');
    return [{ ...base, result: 'failed', signal: ran.signal ?? null, diagnostics,
      ...(ran.failureReason ? { failureReason: ran.failureReason } : {}) }];
  });
}

/** One aggregate line plus a line per failed, blocked, and cancelled part. */
export function phaseSummary(phase: GatePhase, failures: readonly GateRunOutcome[], blocked: readonly BlockedGate[], cancelledKeys: readonly string[]): string[] {
  const counts = `${failures.length} failed, ${blocked.length} blocked, ${cancelledKeys.length} cancelled`;
  return [`Repository gates (${phase}) did not pass: ${counts}.`,
    ...failures.map(outcome => `  ✗ ${outcome.key} failed (exit ${outcome.exitCode ?? 'unknown'}${outcome.signal ? `, signal ${outcome.signal}` : ''}): ${outcome.command}`),
    ...blocked.map(gate => `  ⊘ ${gate.key} blocked by ${gate.blockedBy.join(', ')}: not run`),
    ...cancelledKeys.map(key => `  × ${key} cancelled`)];
}

export function renderGateOutput(phase: GatePhase, outcome: GateRunOutcome, log: GateLog): void {
  log(`\n--- Repository gate (${phase}): ${outcome.key} output (exit ${outcome.exitCode ?? 'unknown'}) ---`);
  log(`Command: ${outcome.command}`);
  if (outcome.stdout) { log(outcome.stdout.trimEnd()); }
  if (outcome.stderr) { log(outcome.stderr.trimEnd()); }
  log(`--- End repository gate (${phase}): ${outcome.key} ---`);
}
