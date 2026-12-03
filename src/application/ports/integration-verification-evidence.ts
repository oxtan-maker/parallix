import type { ParallixConfiguration } from './configuration.js';
import type { ProcessIdentity } from './process-identity.js';
import type { MissionId } from '../../domain/mission.js';
import type { TestsActionStartFacts } from './verification-policy.js';

export type IntegrationRunOwner = ProcessIdentity;

/** Optional validation evidence produced by an integration gate phase.
 * The gate executor owns execution, including how the phase settled, and the
 * evidence adapter owns persistence and input identity. Neither capability
 * grants review or publication authority. */
export interface IntegrationVerificationEvidencePort {
  start(_root: string, _gates: readonly { key: string; command: string }[], _context: {
    readonly missionId: MissionId;
    readonly operatorInvocation: boolean;
    readonly retainedFailedRunId?: string;
  }): Promise<{
    /** Passing outcomes that the receipt writer verified against this run's inputs and plan. */
    readonly retainedPasses?: readonly RetainedIntegrationGatePass[];
    /** Settles the run; resolves after any outward publication of the terminal result. */
    complete(_outcomes: readonly IntegrationGateEvidenceOutcome[],
      _disposition: 'passed' | 'failed' | 'cancelled',
      _output?: readonly IntegrationGateOutput[]): boolean | Promise<boolean>;
  } | null>;
}

export interface IntegrationGateOutput {
  readonly key: string;
  readonly stdout: string;
  readonly stderr: string;
}

/** Optional verification observer composed at the action-start boundary. */
export interface IntegrationTestsActionObservationPort {
  observe(_facts: TestsActionStartFacts): Promise<void>;
  /** The verdict of the gate run an observed tests start began; a cancelled run reaches none and is never settled. */
  settle(_facts: { readonly missionId: MissionId; readonly gateRunId: string; readonly passed: boolean; readonly finishedAt: string }): Promise<void>;
}

/** One configured gate's settlement. Cancelled children can have an observed exit
 * status. `result` is absent on records written before aggregate outcomes. */
export interface IntegrationGateEvidenceOutcome {
  key: string; command: string; exitCode: number | null;
  result?: 'passed' | 'failed' | 'blocked' | 'cancelled';
  blockedBy?: string[]; signal?: string | null;
  failureReason?: import('../../domain/failure-reason.js').FailureReason;
  /** Bounded tail of a failed gate's captured output. */
  diagnostics?: string;
  reusedFrom?: { readonly gateRunId: string; readonly revision: string; readonly result: 'passed' };
}

export type RetainedIntegrationGatePass = IntegrationGateEvidenceOutcome & {
  exitCode: 0; result: 'passed'; reusedFrom: NonNullable<IntegrationGateEvidenceOutcome['reusedFrom']>;
};

/** Clean-tree proof reuse requested by the repository gate executor. */
export interface ReusableGateProofOptions {
  context: string;
  configuration?: ParallixConfiguration;
}

export interface ReusableVerificationProofPort {
  readCleanTreeGateProof(_command: string, _root: string, _options: ReusableGateProofOptions): {
    ok: boolean; identity?: string; error?: string; judgedRevision?: string;
  };
  writeCleanTreeGateProof(_command: string, _root: string, _options: ReusableGateProofOptions & {
    expectedIdentity: string; failed: boolean;
  }): { ok: boolean; error?: string };
}
