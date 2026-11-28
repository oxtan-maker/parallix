import { VerificationReadSnapshot } from './verification-read-snapshot.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { IntegrationGateEvidenceOutcome, IntegrationTestsActionObservationPort,
  IntegrationVerificationEvidencePort } from '../../application/ports/integration-verification-evidence.js';
import type { IntegrationRunOwner } from '../../application/ports/integration-verification-evidence.js';
import type { GateRunReport, GateRunReportGate, GateRunReportPublisher, GateRunReportState } from '../../application/ports/gate-run-report.js';
import type { MissionId } from '../../domain/mission.js';
import { loadAdapterConfig } from '../config/product-config.js';
import { git } from '../git/git.js';
import { completedRebaseLineage, ensureRebaseCompletionRecorder } from '../git/rebase-completion-recorder.js';
import type { CompletedRebaseLineage } from '../../domain/integration-validation-policy.js';
import { verificationEquivalentRevision } from '../git/revision-equivalence.js';
import { readJson, writeJson } from '../storage/storage.js';
import { createActiveVerificationIdentity } from './active-verification-identity.js';
import { verificationDigest } from './verification-proof-inputs.js';

type Gate = { key: string; command: string };
type Outcome = IntegrationGateEvidenceOutcome;
type Identity = Extract<ReturnType<typeof createActiveVerificationIdentity>, { ok: true }>;
interface Coverage { command: string; checks: Record<string, string[]> }
type RunStatus = 'running' | 'passed' | 'failed' | 'cancelled';
/** The executor's own record of one integration gate phase attempt. */
interface RunMeta { gateRunId: string; attempt: string | null; owner: IntegrationRunOwner | null; startedAt: string; finishedAt: string | null; inputIdentity: string | null; toolchain?: string | null }
interface Evidence {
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
  outcomes: { key: string; command: string; exitCode: number | null }[];
  run: RunMeta;
}
/** A settled or in-flight run that is not reusable success evidence. */
interface RunRecord {
  policy: 'integration-verification-v1';
  status: RunStatus;
  run: RunMeta;
  revision: string;
  gates: Gate[];
  /** The whole configured plan as this run saw it, so a later config edit cannot rewrite its record. */
  configured: Gate[];
  outcomes: Outcome[];
}
interface Pending {
  root: string; file: string; coverage: Coverage | null; configured: readonly Gate[]; gates: readonly Gate[];
  identity: Identity | null; plan: string | null; revision: string; run: RunMeta;
}

const REVISION = /^[a-f0-9]{40,64}$/;
const RUN_FILE = 'integration-verification-proof.json';

/** The workflow attempt that started the run, when one owns it. */
function attemptOf(configuration?: ParallixConfiguration): string | null {
  const operation = configuration?.runtime?.workflowOperation;
  return typeof operation === 'string' && operation ? `${operation}:${configuration?.runtime?.workflowGeneration ?? 0}` : null;
}

function coverageFor(root: string): Coverage | null {
  const verification = loadAdapterConfig(root).verification as { command?: unknown; integrationCoverage?: unknown } | undefined;
  const raw = verification?.integrationCoverage;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { return null; }
  const { command, checks } = raw as Partial<Coverage>;
  if (typeof command !== 'string' || !command.trim() || typeof verification?.command !== 'string'
    || command !== verification.command.replaceAll('{{area}}', 'all')
    || !checks || typeof checks !== 'object' || Array.isArray(checks) || !Object.keys(checks).length
    || Object.entries(checks).some(([check, keys]) => !check.trim() || !Array.isArray(keys) || !keys.length
      || keys.some(key => typeof key !== 'string' || !key.trim()) || new Set(keys).size !== keys.length)) { return null; }
  return { command, checks };
}

function evidencePath(root: string, snapshot?: VerificationReadSnapshot): string | null {
  const result = (snapshot?.git ?? git)(['-C', root, 'rev-parse', '--git-path', RUN_FILE]);
  return result.status === 0 && result.stdout.trim() ? path.resolve(root, result.stdout.trim()) : null;
}

function configuredPlan(root: string): readonly Gate[] | null {
  const raw = (loadAdapterConfig(root).gates as { preIntegration?: unknown } | undefined)?.preIntegration;
  if (!Array.isArray(raw) || !raw.length || raw.some(gate => !gate || typeof gate.key !== 'string'
    || !gate.key || typeof gate.command !== 'string' || !gate.command.trim())
    || new Set(raw.map(gate => gate.key)).size !== raw.length) { return null; }
  return raw as readonly Gate[];
}

const planDigest = (gates: readonly Gate[], coverage: Coverage) => verificationDigest(JSON.stringify({ gates, coverage }));
function covers(coverage: Coverage, gates: readonly Gate[]): boolean {
  return Object.values(coverage.checks).flat().every(key => gates.some(gate => gate.key === key));
}

/** Gate execution identity includes its plan, checkout branch, inputs and toolchain. */
function runIdentity(root: string, gates: readonly Gate[], configuration?: ParallixConfiguration, readSnapshot?: VerificationReadSnapshot) {
  const current = createActiveVerificationIdentity(JSON.stringify(gates.map(({ key, command }) => ({ key, command }))), root, { configuration }, readSnapshot);
  return current.ok ? current : null;
}

function reusablePlan(coverage: Coverage | null, configured: readonly Gate[] | null, gates: readonly Gate[]): boolean {
  return coverage !== null && configured !== null && covers(coverage, configured)
    && gates.length === configured.length
    && gates.every(gate => configured.some(expected => expected.key === gate.key && expected.command === gate.command));
}

function successfulOutcomes(pending: Pending, outcomes: readonly Outcome[]): boolean {
  return pending.gates.length === pending.configured.length && outcomes.length === pending.gates.length
    && pending.gates.every(gate => outcomes.some(outcome => outcome.key === gate.key
      && outcome.command === gate.command && outcome.exitCode === 0));
}

/** The run's own identity, captured before its first gate. */
function startedRun(root: string, gates: readonly Gate[], configuration?: ParallixConfiguration,
  owner: IntegrationRunOwner | null = null, snapshot?: VerificationReadSnapshot): RunMeta {
  const inputs = runIdentity(root, gates, configuration, snapshot);
  return { gateRunId: randomUUID(), attempt: attemptOf(configuration), owner,
    startedAt: new Date().toISOString(), finishedAt: null,
    inputIdentity: inputs?.identity ?? null, toolchain: inputs?.toolchain ?? null };
}

function prepareRunInputs(root: string, gates: readonly Gate[], configuration?: ParallixConfiguration) {
  const coverage = coverageFor(root);
  const configured = configuredPlan(root);
  const snapshot = reusablePlan(coverage, configured, gates) ? new VerificationReadSnapshot() : undefined;
  const identity = snapshot && coverage ? createActiveVerificationIdentity(coverage.command, root, { configuration }, snapshot) : null;
  return { coverage, configured: configured ?? gates, identity: identity?.ok ? identity : null,
    plan: coverage && configured ? planDigest(configured, coverage) : null, snapshot };
}

/**
 * Record that the configured integration gate phase started, then let it settle.
 * The record replaces prior evidence before execution, including for partial or
 * failed retries, and it is the only authority for "a gate run is in progress".
 * Inputs for proof reuse are captured before the first gate, so a changed
 * checkout cannot be certified.
 */
function beginIntegrationRun(root: string, gates: readonly Gate[], configuration?: ParallixConfiguration,
  owner: IntegrationRunOwner | null = null): Pending | null {
  if (gates.length === 0) { return null; }
  const result = git(['-C', root, 'rev-parse', '--git-path', RUN_FILE, 'HEAD']);
  const output = result.stdout.trim();
  const separator = output.lastIndexOf('\n');
  const revision = output.slice(separator + 1);
  if (result.status !== 0 || separator < 1 || !REVISION.test(revision)) { return null; }
  const file = path.resolve(root, output.slice(0, separator).trim());
  // Completed rebases can carry this run only when Git records them.
  try { ensureRebaseCompletionRecorder(root, { writeJson }); } catch { /* unusual layouts keep ordinary reruns */ }
  try {
    const { snapshot, ...inputs } = prepareRunInputs(root, gates, configuration);
    const pending: Pending = {
      root, file, gates, ...inputs,
      revision, run: startedRun(root, gates, configuration, owner, snapshot),
    };
    writeJson(file, { policy: 'integration-verification-v1', status: 'running', run: pending.run, revision,
      gates: gates.map(({ key, command }) => ({ key, command })),
      configured: pending.configured.map(({ key, command }) => ({ key, command })),
      outcomes: [] } satisfies RunRecord, { mode: 0o600 });
    return pending;
  } catch {
    // Prior evidence must not survive a run that could not be recorded.
    try { fs.rmSync(file, { force: true }); } catch { /* clearing is best effort */ }
    return null;
  }
}

function reusableEvidence(pending: Pending, outcomes: readonly Outcome[], finishedAt: string,
  configuration?: ParallixConfiguration): Evidence | null {
  const { identity, coverage, plan } = pending;
  if (identity === null || coverage === null || plan === null || !successfulOutcomes(pending, outcomes)) { return null; }
  const current = createActiveVerificationIdentity(coverage.command, pending.root, { configuration });
  if (!current.ok || current.identity !== identity.identity) { return null; }
  return { policy: 'integration-verification-v1', scope: current.scope,
    inputFingerprint: current.inputFingerprint, toolchain: current.toolchain,
    verifiedCommit: current.commit, coveredCommit: current.commit, verifiedAt: finishedAt,
    status: 'passed', plan, checks: coverage.checks,
    outcomes: outcomes.map(({ key, command, exitCode }) => ({ key, command, exitCode })),
    run: { ...pending.run, finishedAt } };
}

function finishIntegrationRun(pending: Pending, outcomes: readonly Outcome[], disposition: 'passed' | 'failed' | 'cancelled',
  configuration?: ParallixConfiguration): boolean {
  const finishedAt = new Date().toISOString();
  try {
    const evidence = disposition === 'passed' ? reusableEvidence(pending, outcomes, finishedAt, configuration) : null;
    if (evidence) {
      writeJson(pending.file, evidence, { mode: 0o600 });
      return true;
    }
    // A run that is not reusable success evidence still settles: its per-gate
    // outcomes are what the board reports, and an unsettled record is what it
    // reports as running.
    writeJson(pending.file, { policy: 'integration-verification-v1',
      status: disposition, run: { ...pending.run, finishedAt }, revision: pending.revision,
      gates: pending.gates.map(({ key, command }) => ({ key, command })),
      configured: pending.configured.map(({ key, command }) => ({ key, command })),
      outcomes: [...outcomes] } satisfies RunRecord, { mode: 0o600 });
    return false;
  } catch { return false; }
}

/** The executor's integration run observation for this checkout, if any. */
export interface IntegrationGateRun {
  readonly current: boolean;
  /** Completed rebases that carried this run, on the same toolchain, to the checked-out HEAD. */
  readonly carried: CompletedRebaseLineage | null;
  readonly status: RunStatus;
  readonly gateRunId: string | null;
  readonly attempt: string | null;
  readonly owner: IntegrationRunOwner | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly revision: string;
  readonly gates: readonly Gate[];
  /** Every gate configured for this run, whether or not it executed; equals `gates` for records written before this field existed. */
  readonly configured: readonly Gate[];
  readonly outcomes: readonly Outcome[];
}

interface StoredRun {
  policy?: unknown; status?: RunStatus; run?: Partial<RunMeta>; revision?: string;
  coveredCommit?: string; verifiedAt?: string; gates?: Gate[]; configured?: Gate[]; outcomes?: Outcome[];
}
function validStatus(status: unknown): status is RunStatus {
  return status === 'running' || status === 'passed' || status === 'failed' || status === 'cancelled';
}
function runOutcomes(data: StoredRun): Outcome[] {
  return (Array.isArray(data.outcomes) ? data.outcomes : []).filter((outcome): outcome is Outcome =>
    !!outcome && typeof outcome.key === 'string' && typeof outcome.command === 'string'
    && (outcome.exitCode === null || typeof outcome.exitCode === 'number')
    && (outcome.result === undefined || ['passed', 'failed', 'blocked', 'cancelled'].includes(outcome.result)));
}
function runGates(data: StoredRun, outcomes: Outcome[]): Gate[] {
  const gates = (Array.isArray(data.gates) ? data.gates : []).filter((gate): gate is Gate =>
    !!gate && typeof gate.key === 'string' && typeof gate.command === 'string');
  return gates.length ? gates : outcomes.map(({ key, command }) => ({ key, command }));
}

/**
 * The plan the run itself was started against. Reading the current checkout
 * instead would let a later config edit drop the prior run's keys and credit
 * gates it never had on the revision it tested.
 */
function runConfiguredPlan(data: StoredRun, observed: Gate[]): Gate[] {
  const configured = (Array.isArray(data.configured) ? data.configured : []).filter((gate): gate is Gate =>
    !!gate && typeof gate.key === 'string' && typeof gate.command === 'string');
  return configured.length ? configured : observed;
}
function runTimes(data: StoredRun, status: RunStatus) {
  const stored = data.run;
  const verifiedAt = typeof data.verifiedAt === 'string' ? data.verifiedAt : null;
  const startedAt = typeof stored?.startedAt === 'string' ? stored.startedAt : verifiedAt;
  const finishedAt = typeof stored?.finishedAt === 'string' ? stored.finishedAt : status === 'running' ? null : startedAt;
  return { startedAt, finishedAt };
}

function runOwner(data: StoredRun): IntegrationRunOwner | null {
  const owner = data.run?.owner;
  return owner && Number.isInteger(owner.pid) && owner.pid > 0
    && (typeof owner.startId === 'string' || owner.startId === null) ? owner : null;
}

function storedRevision(data: StoredRun): string {
  if (typeof data.revision === 'string') { return data.revision; }
  return typeof data.coveredCommit === 'string' ? data.coveredCommit : '';
}

function storedGateRunId(data: StoredRun): string | null {
  const gateRunId = data.run?.gateRunId;
  return typeof gateRunId === 'string' && gateRunId ? gateRunId : null;
}

/** Whether the run covers the current inputs, or completed rebases carried it there on the same toolchain. */
function runCurrency(root: string, data: StoredRun, revision: string, gates: readonly Gate[],
  configuration?: ParallixConfiguration, snapshot?: VerificationReadSnapshot) {
  const inputs = runIdentity(root, gates, configuration, snapshot);
  const storedIdentity = data.run?.inputIdentity;
  const exact = typeof storedIdentity === 'string' && storedIdentity === inputs?.identity;
  if (exact || typeof storedIdentity !== 'string' || !inputs || data.run?.toolchain !== inputs.toolchain || inputs.commit === revision) {
    return { current: exact, carried: null };
  }
  const target = inputs.commit;
  if (verificationEquivalentRevision(root, revision, target, snapshot?.git ?? git)) {
    return { current: true, carried: null };
  }
  return { current: false,
    carried: completedRebaseLineage(root, inputs.branch, revision, target, snapshot?.git) };
}

type RecordedIntegrationGateRun = Omit<IntegrationGateRun, 'current' | 'carried'>;

function readRecordedRun(root: string, snapshot?: VerificationReadSnapshot): { data: StoredRun; run: RecordedIntegrationGateRun } | null {
  try {
    const file = evidencePath(root, snapshot);
    if (!file) { return null; }
    const result = readJson<StoredRun>(file);
    if (!result.ok && result.error) { throw result.error; }
    const data = result.ok ? result.data : null;
    if (!data || data.policy !== 'integration-verification-v1') { return null; }
    const status = data.status;
    if (!validStatus(status)) { return null; }
    const revision = storedRevision(data);
    if (!REVISION.test(revision)) { return null; }
    const outcomes = runOutcomes(data);
    const observedGates = runGates(data, outcomes);
    const stored = data.run;
    const { startedAt, finishedAt } = runTimes(data, status);
    if (!startedAt) { return null; } // a record without run identity predates observation
    const run: RecordedIntegrationGateRun = {
      status, attempt: typeof stored?.attempt === 'string' ? stored.attempt : null,
      gateRunId: storedGateRunId(data),
      owner: runOwner(data),
      startedAt, finishedAt,
      revision,
      gates: observedGates,
      configured: runConfiguredPlan(data, observedGates),
      outcomes,
    };
    return { data, run };
  } catch (error) { throw new Error('Integration execution evidence is unreadable', { cause: error }); }
}

/** Read the executor's recorded result when no checkout comparison is needed. */
export function readIntegrationGateResult(root: string): RecordedIntegrationGateRun | null {
  return readRecordedRun(root)?.run ?? null;
}

/** Read the run and assess whether its evidence still covers the checkout. */
export function readIntegrationGateRun(root: string, configuration?: ParallixConfiguration, snapshot = new VerificationReadSnapshot()): IntegrationGateRun | null {
  const observed = readRecordedRun(root, snapshot);
  if (!observed) { return null; }
  const { data, run } = observed;
  try { return { ...run, ...runCurrency(root, data, run.revision, run.gates, configuration, snapshot) }; }
  catch (error) { throw new Error('Integration execution evidence is unreadable', { cause: error }); }
}

function matchesIdentity(proof: Evidence, current: Identity): boolean {
  return proof.policy === 'integration-verification-v1' && proof.status === 'passed'
    && proof.scope === current.scope && proof.toolchain === current.toolchain
    && typeof proof.verifiedCommit === 'string' && /^[a-f0-9]{40,64}$/.test(proof.verifiedCommit)
    && proof.coveredCommit === proof.verifiedCommit && typeof proof.verifiedAt === 'string'
    && Number.isFinite(Date.parse(proof.verifiedAt));
}

function matchesCoverage(proof: Evidence, gates: readonly Gate[], coverage: Coverage): boolean {
  return proof.plan === planDigest(gates, coverage) && JSON.stringify(proof.checks) === JSON.stringify(coverage.checks)
    && Array.isArray(proof.outcomes) && proof.outcomes.length === gates.length
    && gates.every(gate => proof.outcomes.some(outcome => outcome && outcome.key === gate.key
      && outcome.command === gate.command && outcome.exitCode === 0));
}

/** After completed rebases, each configured gate is carried by its own successful outcome. */
function carriedCoverage(proof: Evidence, gates: readonly Gate[]): boolean {
  return Array.isArray(proof.outcomes) && gates.every(gate => proof.outcomes.some(outcome => outcome && outcome.key === gate.key && outcome.exitCode === 0));
}

/** The configured coverage and a passed proof of the same scope and toolchain, or null. */
function storedProof(command: string, root: string, current: Identity, snapshot?: VerificationReadSnapshot) {
  const coverage = coverageFor(root);
  const gates = configuredPlan(root);
  if (!coverage || coverage.command !== command || !gates || !covers(coverage, gates)) { return null; }
  const file = evidencePath(root, snapshot);
  if (!file) { return null; }
  const result = readJson<Evidence>(file);
  const proof = result.data;
  return result.ok && proof && matchesIdentity(proof, current) ? { coverage, gates, file, proof } : null;
}

/** Integration evidence covers its own inputs, bookkeeping-only movement, or
 * the candidate that completed rebases carried it to, as active/review proof does.
 * The original verified commit and time are reported, never rewritten. */
export function readIntegrationVerificationProof(command: string, root: string, current: Identity, snapshot?: VerificationReadSnapshot) {
  const miss = { ok: false as const };
  try {
    const stored = storedProof(command, root, current, snapshot);
    if (!stored) { return miss; }
    const { coverage, gates, file, proof } = stored;
    const diagnostic = (suffix: string) => `Repository verification passed by reuse of integration evidence ${file}; validated ${proof.verifiedCommit}, covered ${current.commit}${suffix}.`;
    if (proof.inputFingerprint === current.inputFingerprint && matchesCoverage(proof, gates, coverage)
      && verificationEquivalentRevision(root, proof.verifiedCommit, current.commit, snapshot?.git ?? git)) {
      return { ok: true as const, proof, diagnostic: diagnostic('') };
    }
    const lineage = completedRebaseLineage(root, current.branch, proof.verifiedCommit, current.commit, snapshot?.git);
    if (!lineage || !carriedCoverage(proof, gates)) { return miss; }
    return { ok: true as const, proof, lineage, diagnostic: diagnostic(` after ${lineage.length} completed rebase(s)`) };
  } catch { return miss; }
}

/** The run facts a report is built from: a pending or settled record, or a prior run found unsettled. */
interface ReportableRun {
  readonly gateRunId: string | null; readonly revision: string; readonly startedAt: string; readonly finishedAt: string | null;
  readonly gates: readonly Gate[]; readonly outcomes: readonly Outcome[];
}

function reportedGate(gate: Gate, outcomes: readonly Outcome[], state: GateRunReportState): GateRunReportGate {
  const observed = outcomes.find(outcome => outcome.key === gate.key);
  if (!observed) { return { key: gate.key, outcome: state === 'running' ? 'pending' : 'not-run', exitCode: null, blockedBy: [], diagnostics: null }; }
  const outcome = observed.result ?? (observed.exitCode === 0 ? 'passed' : 'failed');
  return { key: gate.key, outcome, exitCode: observed.exitCode, blockedBy: observed.blockedBy ?? [], diagnostics: observed.diagnostics ?? null };
}

/**
 * The one provider-neutral report of a gate run: every configured gate with its
 * own outcome, identified by run id and bound to the tested revision. Configured
 * gates this run did not execute were validated by earlier evidence and stay
 * listed as such. A run without an identity cannot be ordered, so it has no report.
 */
export function gateRunReport(missionId: MissionId, run: ReportableRun, state: GateRunReportState,
  plan: readonly Gate[] = run.gates): GateRunReport | null {
  if (!run.gateRunId) { return null; }
  const executed = new Set(run.gates.map(gate => gate.key));
  const listed = [...plan, ...run.gates.filter(gate => !plan.some(planned => planned.key === gate.key))];
  const gates = listed.map((gate): GateRunReportGate => executed.has(gate.key) ? reportedGate(gate, run.outcomes, state)
    : { key: gate.key, outcome: 'validated', exitCode: null, blockedBy: [], diagnostics: null });
  return { missionId, gateRunId: run.gateRunId, revision: run.revision, startedAt: run.startedAt, finishedAt: run.finishedAt, state, gates };
}

/** Publication is best effort: a lost report is a missing display, never a wrong verdict. */
function publishReport(publisher: GateRunReportPublisher | undefined, root: string, report: GateRunReport | null): Promise<void> {
  return publisher && report ? publisher.publish(root, report).catch(() => undefined) : Promise.resolve();
}

/** A run record still marked running when a new run replaces it never settled: it was interrupted. */
function interruptedPriorRun(root: string, missionId: MissionId): GateRunReport | null {
  try {
    const prior = readIntegrationGateResult(root);
    // The prior run is reported against the plan it started on, never the plan this checkout configures now.
    return prior?.status === 'running' ? gateRunReport(missionId, prior, 'interrupted', prior.configured) : null;
  } catch { return null; }
}

/** Bound by CLI composition; the generic gate executor imports only the port. */
export function createIntegrationVerificationEvidencePort(configuration?: ParallixConfiguration,
  owner: IntegrationRunOwner | null = null,
  testsAction?: IntegrationTestsActionObservationPort,
  reports?: GateRunReportPublisher): IntegrationVerificationEvidencePort {
  return { start: async (root, gates, context) => {
    const interrupted = reports ? interruptedPriorRun(root, context.missionId) : null;
    const pending = beginIntegrationRun(root, gates, configuration, owner);
    await publishReport(reports, root, interrupted);
    if (pending) {
      await publishReport(reports, root, gateRunReport(context.missionId,
        { ...pending.run, revision: pending.revision, gates: pending.gates, outcomes: [] }, 'running', pending.configured));
    }
    if (pending && testsAction) {
      await testsAction.observe({ missionId: context.missionId, actualAction: 'tests', revision: pending.revision,
        verdictCorrelation: pending.run.gateRunId, agentRunId: null, gateRunId: pending.run.gateRunId,
        operatorInvocation: context.operatorInvocation }).catch(() => undefined);
    }
    if (!pending) { return null; }
    return { complete: (outcomes, disposition) => {
      const reusable = finishIntegrationRun(pending, outcomes, disposition, configuration);
      // Best effort and unawaited: the gate executor settles synchronously and a lost write is an unknown outcome, never a wrong one.
      if (testsAction && disposition !== 'cancelled') {
        void testsAction.settle({ missionId: context.missionId, gateRunId: pending.run.gateRunId, passed: disposition === 'passed' }).catch(() => undefined);
      }
      if (!reports) { return reusable; }
      // The settlement is awaited by the executor so a short-lived command still delivers its terminal result.
      return publishReport(reports, root, gateRunReport(context.missionId,
        { ...pending.run, finishedAt: new Date().toISOString(), revision: pending.revision, gates: pending.gates, outcomes }, disposition, pending.configured))
        .then(() => reusable);
    } };
  } };
}
