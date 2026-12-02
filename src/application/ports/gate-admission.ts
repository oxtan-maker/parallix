import { StructuredFailure, failureReason } from '../../domain/failure-reason.js';

/** A run owns exclusion until its children and their process groups settle. */
export interface GateAdmissionRun {
  readonly signal: AbortSignal;
  readonly environment: Readonly<Record<string, string>>;
  bindProcessGroup(_pid: number): void | Promise<void>;
}
export interface GateAdmissionPort {
  assertIndependent(): void;
  run<T>(_root: string, _action: (_run: GateAdmissionRun) => Promise<T>, _signal?: AbortSignal): Promise<T>;
  /** Admits a run on a named shared resource; the slot is held until its descendants settle. */
  runOnResource<T>(_root: string, _resource: { name: string; capacity: number }, _action: (_run: GateAdmissionRun) => Promise<T>, _signal?: AbortSignal): Promise<T>;
}

let admission: GateAdmissionPort | null = null;
/** Composition binds the process capability before any command effects. */
export function configureGateAdmission(port: GateAdmissionPort | null): void { admission = port; }
export function gateAdmission(): GateAdmissionPort {
  if (!admission) {
    throw new StructuredFailure('Verification admission is unavailable. Use a Parallix runtime with verification admission configured, then rerun the gate.',
      failureReason('infrastructure', 'verification', { capability: 'verification admission' }));
  }
  return admission;
}

export function assertIndependentGateInvocation(): void { admission?.assertIndependent(); }
