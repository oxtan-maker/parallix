import type { IntegrationGateEvidenceOutcome, IntegrationRunOwner } from '../../application/ports/integration-verification-evidence.js';
import { verificationInputIdentity, type createActiveVerificationIdentity } from './active-verification-identity.js';
import { sameIntegrationGatePlan } from '../../domain/integration-validation-policy.js';

// Shapes of the integration verification proof file and the builder of its run records.
export type Gate = { key: string; command: string };
export type Outcome = IntegrationGateEvidenceOutcome;
export type Identity = Extract<ReturnType<typeof createActiveVerificationIdentity>, { ok: true }>;
export interface Coverage { command: string; checks: Record<string, string[]> }
export type RunDisposition = 'passed' | 'failed' | 'cancelled';
export type RunStatus = 'running' | RunDisposition;
/** The executor's own record of one integration gate phase attempt. */
export interface RunMeta { gateRunId: string; attempt: string | null; owner: IntegrationRunOwner | null; startedAt: string; finishedAt: string | null; inputIdentity: string | null; toolchain: string | null; scope: string | null }
export interface Evidence extends RunRecord {
  scope: string;
  inputFingerprint: string;
  toolchain: string;
  verifiedCommit: string;
  coveredCommit: string;
  verifiedAt: string;
  status: 'passed';
  plan: string;
  checks: Record<string, string[]>;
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
}

export function runRecord(pending: { revision: string; gates: readonly Gate[]; configured: readonly Gate[] }, status: RunStatus, run: RunMeta, outcomes: readonly Outcome[]): RunRecord {
  return { policy: 'integration-verification-v1', status, run, revision: pending.revision,
    gates: [...pending.gates], configured: [...pending.configured], outcomes: [...outcomes] };
}

export const isRevision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const timestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value));
const validGate = (gate: Gate) => gate && nonempty(gate.key) && nonempty(gate.command);
const validGates = (gates: Gate[]) => Array.isArray(gates) && gates.every(validGate)
  && new Set(gates.map(gate => gate.key)).size === gates.length;

function validRunOwner(owner: IntegrationRunOwner | null): boolean {
  return owner === null || (!!owner && Number.isInteger(owner.pid) && owner.pid > 0
    && (owner.startId === null || nonempty(owner.startId)));
}

function validRunInputs(run: RunMeta): boolean {
  return (run.inputIdentity === null || digest(run.inputIdentity))
    && (run.toolchain === null || nonempty(run.toolchain))
    && (run.scope === null || digest(run.scope))
    && ((run.toolchain === null) === (run.scope === null))
    && (run.inputIdentity === null || run.scope !== null);
}

function validRunMeta(run: RunMeta, status: RunStatus): boolean {
  return !!run && nonempty(run.gateRunId) && timestamp(run.startedAt)
    && (status === 'running' ? run.finishedAt === null
      : timestamp(run.finishedAt) && Date.parse(run.finishedAt) >= Date.parse(run.startedAt))
    && (run.attempt === null || nonempty(run.attempt)) && validRunOwner(run.owner) && validRunInputs(run);
}

function validOutcomes({ status, gates, outcomes }: RunRecord): boolean {
  if (!validGates(outcomes) || !outcomes.every(outcome =>
    (outcome.exitCode === null || Number.isInteger(outcome.exitCode))
    && (outcome.result === undefined || ['passed', 'failed', 'blocked', 'cancelled'].includes(outcome.result))
    && gates.some(gate => gate.key === outcome.key && gate.command === outcome.command))) { return false; }
  if (status === 'running') { return outcomes.length === 0; }
  return status !== 'passed' || (outcomes.length === gates.length && outcomes.every(outcome =>
    outcome.exitCode === 0 && (outcome.result === undefined || outcome.result === 'passed')));
}

type StoredRun = RunRecord & Partial<Omit<Evidence, keyof RunRecord>>;

function validReusableProvenance(record: StoredRun): boolean {
  return record.status === 'passed' && record.revision === record.verifiedCommit && record.revision === record.coveredCommit
    && record.run.finishedAt === record.verifiedAt && digest(record.scope)
    && nonempty(record.toolchain) && record.toolchain === record.run.toolchain
    && digest(record.inputFingerprint) && record.run.scope !== null
    && record.run.inputIdentity === verificationInputIdentity(record.run.scope, record.inputFingerprint, record.revision);
}

function validReusablePlan(record: StoredRun): boolean {
  return sameIntegrationGatePlan(record.gates, record.configured)
    && digest(record.plan) && !!record.checks && typeof record.checks === 'object'
    && !Array.isArray(record.checks) && Object.keys(record.checks).length > 0
    && Object.values(record.checks).every(keys =>
      Array.isArray(keys) && keys.length > 0 && keys.every(key => record.gates.some(gate => gate.key === key)));
}

/** Validate the same complete record at publication and at every disk read. */
export function validatedRunRecord(value: unknown): RunRecord | Evidence | null {
  if (!value || typeof value !== 'object') { return null; }
  const record = value as StoredRun;
  if (record.policy !== 'integration-verification-v1'
    || !['running', 'passed', 'failed', 'cancelled'].includes(record.status)
    || !isRevision(record.revision) || !validRunMeta(record.run, record.status)
    || !validGates(record.gates) || !validGates(record.configured) || !validOutcomes(record)) { return null; }
  if (!['verifiedCommit', 'coveredCommit', 'verifiedAt', 'plan', 'checks', 'inputFingerprint', 'toolchain', 'scope']
    .some(field => field in record)) { return record; }
  return validReusableProvenance(record) && validReusablePlan(record) ? record as Evidence : null;
}
