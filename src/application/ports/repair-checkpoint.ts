import type { InvalidContractBlocker } from '../../domain/rebound-policy.js';
import type { CoveredRepairOccurrence, ExactSuccessCoverage, PolicyTestsSuccessReceipt, RepairOccurrence } from '../../domain/repair-coverage.js';

/** The outstanding checkpoint selected when review resumes. */
export interface RetainedRepairCheckpoint {
  readonly name: string;
  readonly incidentId: string;
  readonly gateKey?: string;
  readonly command: string;
  readonly occurrence?: RepairOccurrence;
}

export interface RepairVerificationScope {
  readonly worktree: string;
  readonly executionRevision: string | null;
  readonly retained?: RetainedRepairCheckpoint;
  /** Sibling occurrences whose original captures the retained reader has matched. */
  readonly retainedSiblings?: readonly CoveredRepairOccurrence[];
}

export interface RepairVerificationSnapshot {
  readonly missionId: string;
  readonly command: string;
  readonly worktree: string;
  readonly executionRevision: string;
  readonly executionMissionRevision: number;
  readonly checkpointEvidenceRevision: number;
  readonly authorizedGates: readonly string[];
  readonly authorizedCriteria: readonly string[];
  readonly verifiedOccurrence: CoveredRepairOccurrence;
  readonly coveredOccurrences: readonly CoveredRepairOccurrence[];
}

export interface RepairVerificationProof {
  readonly snapshot: RepairVerificationSnapshot;
  readonly command: string;
  readonly revisionAfter: string | null;
  readonly execution: ExactSuccessCoverage['execution'];
  readonly retained?: RetainedRepairCheckpoint;
}

export type PolicyTestsRepairProof = Omit<RepairVerificationProof, 'execution' | 'retained'> & Pick<PolicyTestsSuccessReceipt, 'execution'>;

export interface OpenRepairCheckpoint {
  readonly slug: string;
  readonly incidentId: string;
  /** Gate identity within an aggregate incident; absent for legacy/single repairs. */
  readonly gateKey?: string;
  readonly command: string;
  readonly attempt: number;
  readonly maxAttempts?: number;
  readonly worktree?: string;
  readonly failureRevision?: string | null;
  readonly failureEvidenceId?: string;
  readonly retained?: RetainedRepairCheckpoint;
}

/**
 * What an explicit operator resume changed on the recorded repair stops.
 * Names checkpoints, never evidence claims: clearing a stop proves nothing
 * about the repair (TASK-2756).
 */
export interface OperatorResumeVerdict {
  /** Checkpoints whose retained contract stop the operator acknowledged and cleared. */
  readonly cleared: readonly string[];
  /** Checkpoints whose repair authorization was refreshed to the current recorded contract. */
  readonly refreshed: readonly string[];
  /** The prior blockers in checkpoint order, so the operator output can name them. */
  readonly priorBlockers: readonly InvalidContractBlocker[];
}

/** Harness-owned durable repair boundary, composed once for all rebound consumers. */
export interface RepairCheckpointPort {
  open(_request: OpenRepairCheckpoint): Promise<{ name: string; version: number } | null>;
  /** Retain one consumed attempt only after the agent process actually ran. */
  recordAttempt?(_slug: string, _name: string, _attempt: number): Promise<void>;
  /**
   * Read-only: the unsettled checkpoint whose identical occurrence (worktree, failure revision and
   * failure evidence) already carries valid fresh recorded evidence. Absent for anything else.
   */
  recordedEvidence?(_request: OpenRepairCheckpoint): Promise<{ name: string; version: number } | null>;
  /** Withdraw recorded evidence that an exact check just failed to certify; it is owed again. */
  discardEvidence?(_slug: string, _name: string, _retained?: RetainedRepairCheckpoint): Promise<void>;
  readBlocker(_slug: string, _name: string): Promise<InvalidContractBlocker | undefined>;
  /** Snapshot accepted evidence and occurrences before execution. Legacy adapters produce no coverage. */
  prepareVerification?(_slug: string, _name: string, _scope: RepairVerificationScope): Promise<RepairVerificationSnapshot | undefined>;
  verify(_slug: string, _name: string, _proof?: RepairVerificationProof): Promise<void>;
  /** Atomically certify an authorized rerun after every checkpoint in its collection supplied valid evidence. */
  verifyAll?(_slug: string, _checks: readonly { readonly name: string; readonly proof: RepairVerificationProof }[]): Promise<void>;
}

let productionPort: RepairCheckpointPort | undefined;
export function configureRepairCheckpoints(port: RepairCheckpointPort | undefined): void { productionPort = port; }
export function repairCheckpointPort(): RepairCheckpointPort | undefined { return productionPort; }
