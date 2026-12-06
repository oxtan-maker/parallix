import type { FailureReason } from '../../domain/failure-reason.js';

/** Measurements are observations, never passing proof or workflow authority. */
export interface VerificationMeasurement {
  readonly id: string;
  readonly repositoryId: string;
  readonly missionId: string | null;
  readonly operationId: string | null;
  readonly operationGeneration?: number | null;
  readonly sourceId?: string | null;
  readonly revision: string | null;
  readonly configuration?: string | null;
  readonly runtime?: string;
  readonly batchId: string;
  readonly gate: string;
  readonly command: string;
  readonly phase: string;
  /** null means dependencies were not observed, [] means an observed root. */
  readonly after: readonly string[] | null;
  /** Stable causal observation identities, including dependencies outside this batch. */
  readonly dependencies?: readonly string[] | null;
  readonly plan?: readonly string[];
  readonly requestedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly result: 'running' | 'passed' | 'failed' | 'interrupted' | 'reused';
  readonly failureReason: FailureReason | null;
  readonly exitCode: number | null;
  readonly signal?: string | null;
  readonly wallMs: number | null;
  readonly cpu: { readonly userUs: number; readonly systemUs: number;
    readonly provenance: 'bash-time-waited-tree'; readonly boundary: string; readonly parent: string | null } | null;
  readonly profile: { readonly reference: string; readonly samples: number | null;
    readonly controlledComparisons?: readonly import('./verification-profile.js').ControlledVerificationComparison[] } | null;
}
export const VERIFICATION_MEASUREMENT_EVENT = 'verification.attempt';

/** Direct verification can run in a mission checkout without belonging to its workflow. */
export function isDirectVerification(value: Pick<VerificationMeasurement, 'phase' | 'operationId'>): boolean {
  return value.phase === 'verification' && !value.operationId;
}

export interface VerificationObservationInput {
  readonly root: string; readonly mission: string; readonly batchId: string;
  readonly gate: string; readonly command: string; readonly phase: string;
  readonly after: readonly string[] | null;
  readonly dependencies?: readonly string[] | null;
  readonly plan?: readonly string[];
}
export interface VerificationOperationContext {
  readonly id: string;
  readonly generation: number;
  readonly sourceId: string;
}
export interface VerificationObservationPort {
  begin(_input: VerificationObservationInput): Promise<{
    started(): Promise<void>;
    complete(_result: Pick<VerificationMeasurement, 'result' | 'failureReason' | 'exitCode' | 'signal' | 'wallMs' | 'cpu'>): Promise<void>;
  } | null>;
}
let observation: VerificationObservationPort | null = null;
/** Composition owns this optional process capability, just like gate admission. */
export function configureVerificationObservation(port: VerificationObservationPort | null): void { observation = port; }
export function verificationObservation(): VerificationObservationPort | null { return observation; }
