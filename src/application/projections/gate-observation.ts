import type { Mission } from '../../domain/mission.js';
import { reviewStatus } from '../../domain/review.js';
import type { WorkflowOperation } from '../../domain/workflow-operation.js';
import type {
  GateEvidenceReader,
  GateEvidenceScope,
  GateOutcomeEvidence,
} from '../ports/gate-evidence.js';

/**
 * What the board can say about the gate that applies to a mission now.
 *
 *  - `unconfigured` — no gate is declared or configured for this stage, so
 *    none will run;
 *  - `not-run`      — gates apply but no result exists for them yet;
 *  - `running`      — the gate phase itself is observed in progress for the
 *    owning attempt, with no current result yet;
 *  - `passed` / `failed` — a recorded result covers the current inputs;
 *  - `stale`        — the only results cover an earlier revision or inputs;
 *  - `unavailable`  — the evidence could not be observed.
 */
export type GateState = 'unconfigured' | 'not-run' | 'running' | 'passed' | 'failed' | 'stale' | 'unavailable';

/** One gate observation: the state plus the note of a pass that ran no gate. */
export interface GateObservation {
  readonly state: GateState;
  /** Note of an integration pass that ran no gate; null otherwise. */
  readonly note: string | null;
}

/** Read port for the gate that applies to a mission, from the verification authority. */
export interface GateReadAdapter {
  /** Observe the mission's gate, given the workflow that currently owns it. */
  observeGate(_mission: Mission, _operation: WorkflowOperation | null): Promise<GateObservation>;
}

/**
 * One gate's own result. A failure recorded after the passing proof on the same
 * inputs is the newer observation and wins.
 */
function gateResultState(gate: GateOutcomeEvidence): GateState {
  const { proof, failure } = gate;
  const currentFailure = failure?.state === 'current' ? failure : null;
  if (proof.state === 'current' && (!currentFailure || currentFailure.observedAt <= proof.observedAt)) { return 'passed'; }
  if (currentFailure) { return 'failed'; }
  return proof.state === 'stale' || failure !== null ? 'stale' : 'not-run';
}

const PRECEDENCE: readonly GateState[] = ['failed', 'stale', 'not-run', 'passed'];

/** A gate set passes only when every gate does; any failure outranks the rest. */
export function combineGateStates(states: readonly GateState[]): GateState {
  return PRECEDENCE.find(state => states.includes(state)) ?? 'not-run';
}

export function isApprovedReviewLane(mission: Mission): boolean {
  return mission.status === 'review' && mission.review !== null && reviewStatus(mission.review) === 'approved';
}

/**
 * Derives a mission's gate state from typed verification facts and its owning
 * workflow. Lifecycle selects which gates apply and whether a checkout is
 * expected; it never supplies a result.
 */
export class VerificationGateObserver {
  constructor(private readonly _evidence: GateEvidenceReader) {}

  async observeGate(mission: Mission, operation: WorkflowOperation | null): Promise<GateObservation> {
    const scope: GateEvidenceScope = { repositoryId: mission.repositoryId, missionId: mission.id };
    const approvedReview = isApprovedReviewLane(mission);
    try {
      if (approvedReview || mission.status === 'integration' || mission.status === 'done' || operation?.command === 'integrate:merge') {
        return await this.integration(scope, operation, approvedReview);
      }
      if ((mission.status === 'active' || mission.status === 'review')
        && (await this._evidence.readIntegrationGates(scope, operation)).running) { return { state: 'running', note: null }; }
      return { state: await this.declared(mission, scope), note: null };
    } catch {
      return { state: 'unavailable', note: null };
    }
  }

  private async declared(mission: Mission, scope: GateEvidenceScope): Promise<GateState> {
    const commands = mission.declaredGates ?? [];
    if (commands.length === 0) { return 'unconfigured'; }
    const evidence = await this._evidence.readDeclaredGates(scope, commands);
    if (evidence.checkout.kind === 'absent') {
      return mission.status === 'backlog' || mission.status === 'refined' ? 'not-run' : 'unavailable';
    }
    const result = combineGateStates(commands.map(command => {
      const gate = evidence.gates.find(candidate => candidate.command === command);
      return gate ? gateResultState(gate) : 'not-run';
    }));
    return result;
  }

  /**
   * The configured plan is observed per gate, so a marker or run record that
   * covers only some hooks never passes the whole plan. Running comes from the
   * executor's own unsettled run record for the open attempt; the integrate
   * workflow's checking phase also covers preflight, rebase and landing, so it
   * cannot stand in for gate execution.
   */
  private async integration(scope: GateEvidenceScope, operation: WorkflowOperation | null, requireReceipt: boolean): Promise<GateObservation> {
    const evidence = await this._evidence.readIntegrationGates(scope, operation);
    if (evidence.checkout.kind === 'absent') { return { state: 'unavailable', note: null }; }
    if (evidence.configured.length === 0) {
      // An empty plan is observed through its recorded no-gates run; its note
      // is what lets a pass by an empty plan read differently from a pass by
      // running gates, from the same single evidence read.
      const passed = evidence.receipt?.passed === true;
      return { state: passed ? 'passed' : 'unconfigured', note: passed ? evidence.receipt?.note ?? null : null };
    }
    if (evidence.running) { return { state: 'running', note: null }; }
    const result = combineGateStates(evidence.configured.map(key => {
      const gate = evidence.gates.find(candidate => candidate.key === key);
      return gate ? gateResultState(gate) : 'not-run';
    }));
    return { state: requireReceipt && result === 'passed' && !evidence.receipt?.passed ? 'not-run' : result, note: null };
  }
}
