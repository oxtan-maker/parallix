import { VerificationReadSnapshot } from './verification-read-snapshot.js';
import type { WorkflowOperation } from '../../domain/workflow-operation.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type {
  DeclaredGateEvidence,
  GateCheckout,
  GateEvidenceReader,
  GateEvidenceScope,
  GateResultEvidence,
  IntegrationGateEvidence,
  IntegrationGateOutcome,
  IntegrationValidationRead,
  MissionGateEvidence,
  RunningIntegrationGate,
} from '../../application/ports/gate-evidence.js';
import { listRecoveryEvidence } from '../../application/recovery-evidence.js';
import type { RecoveryFileSystem } from '../../application/recovery-evidence-types.js';
import type { MissionId } from '../../domain/mission.js';
import { passingIntegrationReceiptApplies, sameIntegrationGatePlan } from '../../domain/integration-validation-policy.js';
import { loadPhaseGates, loadRequirePreIntegration } from '../config/repository-gates.js';
import { recoveryEvidenceFileSystem } from '../filesystem/recovery-evidence-fs.js';
import { git, type GitReader } from '../git/git.js';
import { readCheckoutCurrency } from './verification-proof-inputs.js';
import { inspectActiveVerificationProof } from './active-verification-proof.js';
import { readIntegrationGateRun, type IntegrationGateRun } from './integration-verification-proof.js';
import { completedRebaseLineageForCheckout } from '../git/rebase-completion-recorder.js';

export interface VerificationGateEvidenceOptions {
  /** Composition-owned runner, so one build's Git subprocesses share one snapshot and counter. */
  readonly gitRunner?: GitReader;
  readonly configuration?: ParallixConfiguration;
  /** Resolves the mission checkout, normally from the board's per-build worktree snapshot. */
  readonly resolveWorktree: (_missionId: MissionId) => string | null;
  /** Integration validation history; null when no operator database is open. */
  readonly integrationValidation: IntegrationValidationRead | null;
  /** Composition-owned process liveness for process-owned integration dry-runs. */
  readonly isProcessAlive?: (_pid: number, _startId: string | null) => boolean | null;
  readonly recoveryFileSystem?: RecoveryFileSystem;
}

/** Checkout currency for gate coverage: HEAD, cleanliness and branch from the one
 * consolidated status subprocess proof identity already asks for. A checkout Git
 * cannot name a HEAD for is unreadable, never a clean empty one. */
function readCheckout(worktree: string, gitRunner: GitReader = git): Extract<GateCheckout, { kind: 'present' }> {
  const currency = readCheckoutCurrency(worktree, gitRunner);
  if (!currency || currency.status !== 0 || !currency.commit) { throw new Error(`Mission checkout ${worktree} is unreadable`); }
  return { kind: 'present', revision: currency.commit, clean: currency.clean };
}

/** Match the command that ran on the checkout or on a carried revision. */
function coversCheckout(run: IntegrationGateRun, gate: { key: string; command: string }, checkout: Extract<GateCheckout, { kind: 'present' }>): boolean {
  return checkout.clean && (run.current || Boolean(run.carried?.length))
    && run.gates.some(candidate => candidate.key === gate.key && candidate.command === gate.command);
}

function applyPlanCurrency(run: IntegrationGateRun | null, configured: IntegrationGateRun['configured']): IntegrationGateRun | null {
  if (!run || sameIntegrationGatePlan(run.configured, configured)) { return run; }
  return { ...run, current: false, carried: null };
}

function newerResult<T extends GateResultEvidence>(prior: T | null, candidate: T): T {
  if (!prior) { return candidate; }
  if (prior.state !== candidate.state) { return candidate.state === 'current' ? candidate : prior; }
  return Date.parse(candidate.observedAt) >= Date.parse(prior.observedAt) ? candidate : prior;
}

/** Project one configured hook without expanding marker coverage. A marker
 * carried by completed rebases stays current with its original revision and time. */
function integrationOutcome(gate: { key: string; command: string }, checkout: Extract<GateCheckout, { kind: 'present' }>,
  run: IntegrationGateRun | null, marker: Awaited<ReturnType<IntegrationValidationRead>>, markerCarried: boolean): IntegrationGateOutcome {
  const outcome = outcomeOfRun(gate, checkout, run);
  if (!marker || !marker.hooks.includes(gate.key)) { return outcome; }
  const marked = { state: checkout.clean && (marker.sha === checkout.revision || markerCarried) ? 'current' as const : 'stale' as const,
    revision: marker.sha, observedAt: marker.createdAt };
  if (marker.failed) {
    return { ...outcome, failure: newerResult(outcome.failure, { ...marked, exitCode: null }) };
  }
  return { ...outcome, proof: newerResult(outcome.proof.state === 'absent' ? null : outcome.proof, marked) };
}

function outcomeOfRun(gate: { key: string; command: string }, checkout: Extract<GateCheckout, { kind: 'present' }>,
  run: IntegrationGateRun | null): IntegrationGateOutcome {
  const observed = run?.outcomes.find(record => record.key === gate.key);
  const observedAt = run?.finishedAt ?? run?.startedAt;
  if (!run || !observed || !observedAt) { return { key: gate.key, proof: { state: 'absent' }, failure: null }; }
  const result = { state: coversCheckout(run, gate, checkout) ? 'current' as const : 'stale' as const,
    revision: run.revision, observedAt };
  // A blocked or cancelled part never ran to a verdict: neither proof nor failure.
  if (observed.result === 'blocked' || observed.result === 'cancelled') { return { key: gate.key, proof: { state: 'absent' }, failure: null }; }
  return { key: gate.key,
    proof: observed.exitCode === 0 && run.status !== 'cancelled' ? result : { state: 'absent' },
    failure: observed.exitCode !== 0 ? { ...result, exitCode: observed.exitCode } : null };
}

/**
 * Workflow-owned runs belong to their executing operation. A process-owned
 * `px integrate --dry-run` has no operation, so its recorded executor identity
 * must still be live. Neither path depends on an optional concurrency lease.
 */
function runningAttempt(run: IntegrationGateRun | null, operation: Pick<WorkflowOperation, 'id' | 'generation' | 'phase'> | null,
  checkout: Extract<GateCheckout, { kind: 'present' }>, isProcessAlive?: VerificationGateEvidenceOptions['isProcessAlive']): RunningIntegrationGate | null {
  if (!run || !run.current || !run.startedAt || run.status !== 'running' || !checkout.clean || run.revision !== checkout.revision) { return null; }
  const attemptKey = operation?.phase === 'executing' ? `${operation.id}:${operation.generation}` : null;
  if (run.attempt !== null) { return attemptKey === run.attempt ? { attempt: run.attempt, startedAt: run.startedAt } : null; }
  if (!run.owner) { return null; }
  const live = isProcessAlive?.(run.owner.pid, run.owner.startId);
  if (typeof live !== 'boolean') { throw new Error('Integration gate executor liveness is unavailable'); }
  return live ? { attempt: null, startedAt: run.startedAt } : null;
}

/** A retry on the same inputs supersedes earlier marker coverage once it starts. */
function runSupersedesMarker(run: IntegrationGateRun | null, markerTime: string): boolean {
  return Boolean((run?.current || run?.carried?.length) && run.startedAt
    && Date.parse(run.startedAt) >= Date.parse(markerTime));
}

function integrationReceipt(run: IntegrationGateRun | null, configured: IntegrationGateRun['configured'],
  checkout: Extract<GateCheckout, { kind: 'present' }>, required = false): IntegrationGateEvidence['receipt'] {
  if (!checkout.clean || !run?.gateRunId || !run.finishedAt || (!run.current && !run.carried?.length)) { return null; }
  const failed = run.status === 'failed';
  const applies = failed
    ? run.current && run.revision === checkout.revision
    : passingIntegrationReceiptApplies(run, checkout.revision, configured, 'equivalent', required);
  if (!applies) { return null; }
  return { id: run.gateRunId, revision: run.revision, observedAt: run.finishedAt, passed: !failed,
    startedAt: run.startedAt, gates: run.gates, ...(run.note ? { note: run.note } : {}) };
}

/**
 * Reads gate evidence where the gate executor leaves it: active verification
 * proofs for passing declared gates, recovery evidence captured for failing
 * ones, the integration run record written by the gate phase itself, and the
 * sha-keyed validation markers for the configured plan.
 */
export class VerificationGateEvidenceReader implements GateEvidenceReader {
  private _snapshot?: VerificationReadSnapshot;

  constructor(private readonly _options: VerificationGateEvidenceOptions) {}

  /** Called once by board composition before each build or focused read. */
  beginRead(snapshot = new VerificationReadSnapshot(this._options.gitRunner)): void { this._snapshot = snapshot; }

  private checkout(worktree: string) {
    return this._snapshot
      ? this._snapshot.memo(JSON.stringify(['checkout', worktree]), () => readCheckout(worktree, this._snapshot!.git))
      : readCheckout(worktree, this._options.gitRunner);
  }

  private integrationPlan(worktree: string) {
    return this._snapshot
      ? this._snapshot.memo(JSON.stringify(['integration-plan', worktree]), () => loadPhaseGates(worktree, 'preIntegration'))
      : loadPhaseGates(worktree, 'preIntegration');
  }

  private integrationRequired(worktree: string) {
    return this._snapshot
      ? this._snapshot.memo(JSON.stringify(['integration-required', worktree]), () => loadRequirePreIntegration(worktree))
      : loadRequirePreIntegration(worktree);
  }

  async readDeclaredGates(scope: GateEvidenceScope, commands: readonly string[]): Promise<MissionGateEvidence> {
    const worktree = this._options.resolveWorktree(scope.missionId);
    if (!worktree) { return { checkout: { kind: 'absent' }, gates: [] }; }
    const checkout = this.checkout(worktree);
    const failures = this.failures(worktree, scope.missionId);
    const gates = commands.map((command): DeclaredGateEvidence => {
      // Newest first, so the first match is the latest failure of this command.
      const failure = failures.find(record => record.command === command && record.exitCode !== 0);
      return {
        command,
        proof: inspectActiveVerificationProof(command, worktree, { configuration: this._options.configuration }, this._snapshot),
        failure: failure ? {
          state: checkout.clean && failure.capturedRevision === checkout.revision ? 'current' : 'stale',
          revision: failure.capturedRevision,
          observedAt: failure.capturedAt,
          exitCode: failure.exitCode,
        } : null,
      };
    });
    return { checkout, gates };
  }

  /**
   * ReviewPreparation captures under the mission slug; publication verification captures
   * under the worktree name. Both stores live in the mission's own worktree.
   */
  private failures(worktree: string, missionId: MissionId) {
    const fs = this._options.recoveryFileSystem ?? recoveryEvidenceFileSystem;
    const stores = [missionId, undefined].flatMap(store => listRecoveryEvidence({ cwd: worktree, missionId: store, fs }));
    const unique = new Map(stores.map(record => [record.stdoutPath, record]));
    return [...unique.values()].sort((left, right) => right.capturedAt.localeCompare(left.capturedAt));
  }

  /**
   * The configured pre-integration plan observed per gate. Two authorities cover
   * hooks: the executor's run record for this checkout, and sha-keyed validation
   * markers, which whitelist only the hooks they name.
   */
  async readIntegrationGates(scope: GateEvidenceScope, operation: Pick<WorkflowOperation, 'id' | 'generation' | 'phase'> | null): Promise<IntegrationGateEvidence> {
    const worktree = this._options.resolveWorktree(scope.missionId);
    if (!worktree) { return { checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }; }
    const checkout = this.checkout(worktree);
    // One validated read: a configuration that cannot be read has no observable
    // plan, and it must not fall back to the empty plan of the built-in defaults.
    const configured = this.integrationPlan(worktree);
    if (configured.length === 0) {
      // The empty plan is observed through its recorded no-gates run, so a pass on the tested head is evidence, not absence.
      const emptyRun = checkout.kind === 'present'
        ? applyPlanCurrency(readIntegrationGateRun(worktree, this._options.configuration, this._snapshot), configured) : null;
      return { checkout, configured: [], gates: [], running: null,
        receipt: checkout.kind === 'present' ? integrationReceipt(emptyRun, configured, checkout, this.integrationRequired(worktree)) : null };
    }
    if (!this._options.integrationValidation) { throw new Error('Integration validation history is unavailable'); }
    const observed = readIntegrationGateRun(worktree, this._options.configuration, this._snapshot);
    const run = applyPlanCurrency(observed, configured);
    const recordedMarker = await this._options.integrationValidation(scope.missionId);
    const marker = recordedMarker && runSupersedesMarker(observed, recordedMarker.createdAt) ? null : recordedMarker;
    const markerCarried = Boolean(marker && checkout.clean && marker.sha !== checkout.revision
      && completedRebaseLineageForCheckout(worktree, marker.sha, checkout.revision, this._snapshot?.git ?? this._options.gitRunner));
    const gates = configured.map(gate => integrationOutcome(gate, checkout, run, marker, markerCarried));
    const running = runningAttempt(run, operation, checkout, this._options.isProcessAlive);
    return { checkout, configured: configured.map(gate => gate.key), gates, running, receipt: integrationReceipt(run, configured, checkout) };
  }
}
