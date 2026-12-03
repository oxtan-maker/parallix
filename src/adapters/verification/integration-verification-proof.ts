import { VerificationReadSnapshot } from './verification-read-snapshot.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { IntegrationGateEvidenceOutcome, IntegrationTestsActionObservationPort,
  IntegrationVerificationEvidencePort, RetainedIntegrationGatePass } from '../../application/ports/integration-verification-evidence.js';
import type { IntegrationRunOwner } from '../../application/ports/integration-verification-evidence.js';
import type { GateRunReport, GateRunReportPublisher } from '../../application/ports/gate-run-report.js';
import type { MissionId } from '../../domain/mission.js';
import { loadAdapterConfig } from '../config/product-config.js';
import { normalizeGates } from '../config/repository-gate-schema.js';
import { git } from '../git/git.js';
import { completedRebaseLineage, ensureRebaseCompletionRecorder } from '../git/rebase-completion-recorder.js';
import { sameIntegrationGatePlan, type CompletedRebaseLineage } from '../../domain/integration-validation-policy.js';
import { verificationEquivalentRevision } from '../git/revision-equivalence.js';
import { readJson, writeJson } from '../storage/storage.js';
import { createActiveVerificationIdentity } from './active-verification-identity.js';
import { verificationDigest } from './verification-proof-inputs.js';
import { gateRunReport, publishReport, retainGateReportEvidence } from './integration-gate-run-report.js';

type Gate = { key: string; command: string };
type Outcome = IntegrationGateEvidenceOutcome;
type Identity = Extract<ReturnType<typeof createActiveVerificationIdentity>, { ok: true }>;
interface Coverage { command: string; checks: Record<string, string[]> }
type RunDisposition = 'passed' | 'failed' | 'cancelled';
type RunStatus = 'running' | RunDisposition;
/** The executor's own record of one integration gate phase attempt. */
interface RunMeta { gateRunId: string; attempt: string | null; owner: IntegrationRunOwner | null; startedAt: string; finishedAt: string | null; inputIdentity: string | null; toolchain?: string | null; scope?: string | null }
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
  outcomes: Outcome[];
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
  retainedPasses: readonly RetainedIntegrationGatePass[];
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
    && sameIntegrationGatePlan(gates, configured);
}

function successfulOutcomes(pending: Pending, outcomes: readonly Outcome[]): boolean {
  return sameIntegrationGatePlan(pending.gates, pending.configured) && outcomes.length === pending.gates.length
    && pending.gates.every(gate => outcomes.some(outcome => outcome.key === gate.key
      && outcome.command === gate.command && outcome.exitCode === 0 && (outcome.result ?? 'passed') === 'passed'));
}

/** The run's own identity, captured before its first gate. */
function startedRun(inputs: Identity | null, configuration: ParallixConfiguration | undefined, owner: IntegrationRunOwner | null): RunMeta {
  return { gateRunId: randomUUID(), attempt: attemptOf(configuration), owner,
    startedAt: new Date().toISOString(), finishedAt: null,
    inputIdentity: inputs?.identity ?? null, toolchain: inputs?.toolchain ?? null, scope: inputs?.scope ?? null };
}

function prepareRunInputs(root: string, gates: readonly Gate[], configuration?: ParallixConfiguration) {
  const coverage = coverageFor(root);
  const configured = configuredPlan(root);
  const snapshot = new VerificationReadSnapshot();
  const identity = coverage && reusablePlan(coverage, configured, gates)
    ? createActiveVerificationIdentity(coverage.command, root, { configuration }, snapshot) : null;
  return { coverage, configured: configured ?? gates, identity: identity?.ok ? identity : null,
    plan: coverage && configured ? planDigest(configured, coverage) : null, snapshot };
}

type RetainedFailure = StoredRun & { revision: string; outcomes: Outcome[] };

function isRetainedFailure(prior: StoredRun | null, id: string): prior is RetainedFailure {
  return prior?.policy === 'integration-verification-v1' && prior.status === 'failed' && storedGateRunId(prior) === id
    && typeof prior.revision === 'string' && REVISION.test(prior.revision) && Array.isArray(prior.outcomes);
}

function retainedFailureCoversCandidate(root: string, prior: RetainedFailure, current: Identity): boolean {
  const stored = prior?.run;
  if (!stored?.finishedAt || !Number.isFinite(Date.parse(stored.finishedAt)) || stored.toolchain !== current.toolchain
    || stored.scope !== current.scope || typeof stored.inputIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(stored.inputIdentity)) { return false; }
  return prior.revision === current.commit ? stored.inputIdentity === current.identity
    : verificationEquivalentRevision(root, prior.revision, current.commit);
}

/** Use only the named failure still occupying the run slot before this retry replaces it. */
function retainedIntegrationPasses(root: string, file: string, id: string | undefined, current: Identity | null,
  gates: readonly Gate[], configured: readonly Gate[]): RetainedIntegrationGatePass[] {
  if (!id || !current) { return []; }
  const prior = readJson<StoredRun>(file).data;
  if (!isRetainedFailure(prior, id) || !retainedFailureCoversCandidate(root, prior, current)) { return []; }
  const plan = normalizeGates(gates);
  if (!sameIntegrationGatePlan(gates, configured) || ![configured, prior.gates, prior.configured].every(candidate =>
    candidate?.length === gates.length && isDeepStrictEqual(plan, normalizeGates(candidate)))) { return []; }
  const outcomes = runOutcomes(prior);
  const rawOutcomes = prior.outcomes;
  const revision = prior.revision;
  return gates.flatMap(({ key, command }) => {
    const pass = outcomes.find(outcome => outcome.key === key);
    if (rawOutcomes.filter(outcome => outcome?.key === key).length !== 1 || !pass || pass.command !== command || pass.result !== 'passed' || pass.exitCode !== 0
      || pass.signal || pass.blockedBy?.length || pass.failureReason) { return []; }
    const origin = pass.reusedFrom ?? { gateRunId: id, revision, result: 'passed' as const };
    return typeof origin.gateRunId === 'string' && origin.gateRunId && REVISION.test(origin.revision) && origin.result === 'passed'
      ? [{ key, command, exitCode: 0, result: 'passed', reusedFrom: origin }] : [];
  });
}

/**
 * Record that the configured integration gate phase started, then let it settle.
 * The record replaces prior evidence before execution, including for partial or
 * failed retries, and it is the only authority for "a gate run is in progress".
 * Inputs for proof reuse are captured before the first gate, so a changed
 * checkout cannot be certified.
 */
function beginIntegrationRun(root: string, gates: readonly Gate[], configuration: ParallixConfiguration | undefined,
  owner: IntegrationRunOwner | null, retainedFailedRunId?: string): Pending | null {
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
    const current = runIdentity(root, gates, configuration, snapshot);
    const pending: Pending = {
      root, file, gates, ...inputs, revision, run: startedRun(current, configuration, owner),
      retainedPasses: current?.commit === revision ? retainedIntegrationPasses(root, file, retainedFailedRunId, current, gates, inputs.configured) : [],
    };
    writeJson(file, { policy: 'integration-verification-v1', status: 'running', run: pending.run, revision,
      gates: [...gates], configured: [...pending.configured],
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
    outcomes: outcomes.map(({ key, command, exitCode, reusedFrom }) =>
      ({ key, command, exitCode, ...(reusedFrom ? { result: 'passed' as const, reusedFrom } : {}) })),
    run: { ...pending.run, finishedAt } };
}

function finishIntegrationRun(pending: Pending, outcomes: readonly Outcome[], disposition: RunDisposition,
  finishedAt: string, sameInputs: boolean, configuration?: ParallixConfiguration): boolean | null {
  try {
    const active = readJson<StoredRun>(pending.file).data;
    if (active?.status !== 'running' || storedGateRunId(active) !== pending.run.gateRunId) { return null; }
    const evidence = disposition === 'passed' ? reusableEvidence(pending, outcomes, finishedAt, configuration) : null;
    if (evidence) {
      writeJson(pending.file, evidence, { mode: 0o600 });
      return true;
    }
    // A run that is not reusable success evidence still settles: its per-gate
    // outcomes are what the board reports, and an unsettled record is what it
    // reports as running.
    const run = { ...pending.run, finishedAt, inputIdentity: sameInputs ? pending.run.inputIdentity : null };
    writeJson(pending.file, { policy: 'integration-verification-v1',
      status: disposition, run, revision: pending.revision,
      gates: [...pending.gates], configured: [...pending.configured],
      outcomes: [...outcomes] } satisfies RunRecord, { mode: 0o600 });
    return false;
  } catch { return null; }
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
  /** Older proofs can have an observation time without a recorded executor start. */
  readonly startedAt?: string;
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
  return (gates.length ? gates : outcomes).map(({ key, command }) => ({ key, command }));
}

/**
 * The plan the run itself was started against. Reading the current checkout
 * instead would let a later config edit drop the prior run's keys and credit
 * gates it never had on the revision it tested.
 */
function runConfiguredPlan(data: StoredRun, observed: Gate[]): Gate[] {
  const configured = (Array.isArray(data.configured) ? data.configured : []).filter((gate): gate is Gate =>
    !!gate && typeof gate.key === 'string' && typeof gate.command === 'string');
  return configured.length ? configured.map(({ key, command }) => ({ key, command })) : observed;
}
function runTimes(data: StoredRun, status: RunStatus) {
  const stored = data.run;
  const verifiedAt = typeof data.verifiedAt === 'string' ? data.verifiedAt : null;
  const startedAt = typeof stored?.startedAt === 'string' ? stored.startedAt : undefined;
  const finishedAt = status === 'running' ? null
    : typeof stored?.finishedAt === 'string' ? stored.finishedAt : verifiedAt ?? startedAt ?? null;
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

function compatibleRunScope(data: StoredRun, inputs: Identity): boolean {
  return data.run?.toolchain === inputs.toolchain && (data.run.scope === undefined || data.run.scope === inputs.scope);
}

/** Whether the run covers the current inputs, or completed rebases carried it there on the same toolchain. */
function runCurrency(root: string, data: StoredRun, revision: string, gates: readonly Gate[],
  configuration?: ParallixConfiguration, snapshot?: VerificationReadSnapshot) {
  const inputs = runIdentity(root, gates, configuration, snapshot);
  const storedIdentity = data.run?.inputIdentity;
  const exact = typeof storedIdentity === 'string' && storedIdentity === inputs?.identity;
  if (exact || typeof storedIdentity !== 'string' || !inputs || !compatibleRunScope(data, inputs) || inputs.commit === revision) {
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
    if (!startedAt && !finishedAt) { return null; }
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
    if (!matchesCoverage(proof, gates, coverage)) { return miss; }
    const diagnostic = (suffix: string) => `Repository verification passed by reuse of integration evidence ${file}; validated ${proof.verifiedCommit}, covered ${current.commit}${suffix}.`;
    if (proof.inputFingerprint === current.inputFingerprint
      && verificationEquivalentRevision(root, proof.verifiedCommit, current.commit, snapshot?.git ?? git)) {
      return { ok: true as const, proof, diagnostic: diagnostic('') };
    }
    const lineage = completedRebaseLineage(root, current.branch, proof.verifiedCommit, current.commit, snapshot?.git);
    if (!lineage) { return miss; }
    return { ok: true as const, proof, lineage, diagnostic: diagnostic(` after ${lineage.length} completed rebase(s)`) };
  } catch { return miss; }
}

/** A run record still marked running when a new run replaces it never settled: it was interrupted. */
function interruptedPriorRun(root: string, missionId: MissionId): GateRunReport | null {
  try {
    const prior = readIntegrationGateResult(root);
    // The prior run is reported against the plan it started on, never the plan this checkout configures now.
    return prior?.status === 'running' ? gateRunReport(missionId, prior, 'interrupted', prior.configured) : null;
  } catch { return null; }
}

function runInputsStillMatch(pending: Pending, configuration?: ParallixConfiguration): boolean {
  try { return runIdentity(pending.root, pending.gates, configuration)?.identity === pending.run.inputIdentity; }
  catch { return false; }
}

function checkSettlement(pending: Pending, outcomes: readonly Outcome[], disposition: RunDisposition, configuration?: ParallixConfiguration) {
  const carried = outcomes.filter(outcome => outcome.reusedFrom);
  const sameInputs = (disposition !== 'failed' && carried.length === 0) || runInputsStillMatch(pending, configuration);
  const carriesValid = carried.length === 0 || (sameInputs
    && carried.every(outcome => pending.retainedPasses.some(pass => isDeepStrictEqual(pass, outcome))));
  const settledOutcomes = carriesValid ? outcomes : outcomes.filter(outcome => !outcome.reusedFrom);
  const settled = disposition === 'passed' && pending.retainedPasses.length > 0
    && (!carriesValid || !successfulOutcomes(pending, outcomes)) ? 'cancelled' : disposition;
  return { settled, settledOutcomes, sameInputs };
}

/** Bound by CLI composition; the generic gate executor imports only the port. */
export function createIntegrationVerificationEvidencePort(configuration?: ParallixConfiguration,
  owner: IntegrationRunOwner | null = null,
  testsAction?: IntegrationTestsActionObservationPort,
  reports?: GateRunReportPublisher): IntegrationVerificationEvidencePort {
  return { start: async (root, gates, context) => {
    const interrupted = reports ? interruptedPriorRun(root, context.missionId) : null;
    const pending = beginIntegrationRun(root, gates, configuration, owner, context.retainedFailedRunId);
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
    return { retainedPasses: pending.retainedPasses, complete: async (outcomes, disposition, output) => {
      const finishedAt = new Date().toISOString();
      const { settled, settledOutcomes, sameInputs } = checkSettlement(pending, outcomes, disposition, configuration);
      const reusable = finishIntegrationRun(pending, settledOutcomes, settled, finishedAt, sameInputs, configuration);
      // Await the bounded observer so the next selection can use this run's durable verdict.
      if (testsAction && reusable !== null && (settled === 'failed'
        || (settled === 'passed' && successfulOutcomes(pending, settledOutcomes)))) {
        await testsAction.settle({ missionId: context.missionId, gateRunId: pending.run.gateRunId,
          passed: settled === 'passed', finishedAt }).catch(() => undefined);
      }
      if (reports && reusable !== null) {
        const report = gateRunReport(context.missionId, { ...pending.run, finishedAt, revision: pending.revision, gates: pending.gates, outcomes: settledOutcomes }, settled, pending.configured);
        await publishReport(reports, root, retainGateReportEvidence(root, report, settledOutcomes, output, configuration));
      }
      if (disposition === 'passed' && pending.retainedPasses.length > 0 && (settled !== 'passed' || reusable === null)) {
        throw new Error('Retained integration recheck did not settle a complete current receipt.');
      }
      return reusable ?? false;
    } };
  } };
}
