import type { IntegrationGateEvidenceOutcome, IntegrationRunOwner } from '../../application/ports/integration-verification-evidence.js';
import { NO_INTEGRATION_GATES_NOTE } from '../../domain/integration-validation-policy.js';
import type { createActiveVerificationIdentity } from './active-verification-identity.js';

// Shapes of the integration verification proof file and the builder of its run records.
export type Gate = { key: string; command: string };
export type Outcome = IntegrationGateEvidenceOutcome;
export type Identity = Extract<ReturnType<typeof createActiveVerificationIdentity>, { ok: true }>;
export interface Coverage { command: string; checks: Record<string, string[]> }
export type RunDisposition = 'passed' | 'failed' | 'cancelled';
export type RunStatus = 'running' | RunDisposition;
/** The executor's own record of one integration gate phase attempt. */
export interface RunMeta { gateRunId: string; attempt: string | null; owner: IntegrationRunOwner | null; startedAt: string; finishedAt: string | null; inputIdentity: string | null; toolchain?: string | null; scope?: string | null }
export interface Evidence {
  policy: 'integration-verification-v1';
  scope: string;
  inputFingerprint: string;
  toolchain: string;
  verifiedCommit: string;
  coveredCommit: string;
  verifiedAt: string;
  status: 'passed';
  plan: string;
  checks: Record<string, string[]>;
  outcomes: Outcome[];
  run: RunMeta;
}
/** A settled or in-flight run that is not reusable success evidence. */
export interface RunRecord {
  policy: 'integration-verification-v1';
  status: RunStatus;
  run: RunMeta;
  revision: string;
  gates: Gate[];
  /** The whole configured plan as this run saw it, so a later config edit cannot rewrite its record. */
  configured: Gate[];
  outcomes: Outcome[];
  /** Present when the run executed no gate because the repository configures none. */
  note?: string;
}

export function runRecord(pending: { revision: string; gates: readonly Gate[]; configured: readonly Gate[] }, status: RunStatus, run: RunMeta, outcomes: readonly Outcome[]): RunRecord {
  return { policy: 'integration-verification-v1', status, run, revision: pending.revision,
    gates: [...pending.gates], configured: [...pending.configured],
    ...(pending.gates.length === 0 ? { note: NO_INTEGRATION_GATES_NOTE } : {}), outcomes: [...outcomes] };
}

