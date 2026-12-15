/**
 * Integration tests as a review-step verification action (TASK-2859.14).
 *
 * The executor runs only when the verification policy selected `tests`; it never
 * decides that itself. It needs no landing eligibility: it never runs the
 * integration preflight, lifecycle recovery or landing, and never records an
 * approval. It rebases through the integration rebase owner, runs the
 * configured pre-integration gates through the gate-step owner, and returns
 * the recorded result or a typed human hand-off to the review scheduler.
 */
import { missionId, type Mission } from '../../domain/mission.js';
import type { ParallixConfiguration } from '../ports/configuration.js';
import type { IntegrationMissionServices, IntegrationMissionServicesFactory } from '../ports/integration-records.js';
import type { IntegrateWorkflowPorts, IntegrationGateRunRecord } from '../ports/integrate-workflow.js';
import type { RetainedTestsFailure } from '../ports/verification-policy.js';
import type { LiveMissionExecutionContext, MissionExecutionContext } from '../ports/mission-execution-context.js';
import { verificationHardStop, verificationHardStopFacts } from '../verification-policy/hard-stop.js';
import type { IntegrationContext, IntegrationContextOptions } from './context.js';
import type { GateStepRequest, IntegrationTestsVerdict } from './gates.js';
import { IntegrationStopsForHuman } from './review-before-integration.js';
import { abortWith } from './support.js';
import type { IntegrateOptions } from '../integrate-workflow.js';
import { passingIntegrationReceiptApplies, sameIntegrationGatePlan } from '../../domain/integration-validation-policy.js';
import { isUnpaidPolicyTestsRepair } from '../../domain/repair-coverage.js';
import { staleApprovalRecovery } from '../approval-coverage.js';
import { reconcileTestRepairCheckpoints } from './test-repair-checkpoints.js';

export interface TestsActionRequest {
  readonly slug: string;
  /** Asked after the mandatory rebase with the head to be tested; false when the policy no longer recommends tests there. */
  readonly stillSelected?: (_revision: string) => Promise<boolean>;
  /** A prepared concurrent review revision already completed the review rebase; do not mutate its checkout. */
  readonly preparedRevision?: string;
  /** Approved repair recheck may use passes only from this retained failure. */
  readonly retainedFailedRunId?: string;
  readonly executionContext: MissionExecutionContext;
  readonly missionServicesFn: IntegrationMissionServicesFactory;
  readonly configuration?: ParallixConfiguration;
  readonly realAgent?: string | null;
  readonly realAgentModel?: string | null;
}

/** The gate-run writer's identity for the verdict: which run, on which revision, with which per-hook results. */
export type TestsActionEvidence = Pick<IntegrationGateRunRecord, 'gateRunId' | 'revision' | 'outcomes'>;
type RecordedGateResult = TestsActionEvidence & Pick<IntegrationGateRunRecord, 'status' | 'startedAt' | 'finishedAt'>;

export type TestsActionHandoffReason =
  | 'concurrent-entry' | 'mission-unavailable' | 'mission-checkout-unavailable' | 'rebase-dead-end'
  | 'gate-evidence-unavailable' | 'gate-evidence-refused' | 'interrupted' | 'stale-approval' | 'unknown-approval-coverage'
  | 'unsettled-test-repair';

export type TestsActionOutcome =
  | { readonly kind: 'not-selected' }
  | { readonly kind: 'completed'; readonly verdict: 'passed' | 'failed' | 'cancelled'; readonly evidence: TestsActionEvidence;
    /** True when a complete passing run already covered the candidate, so nothing ran or was written again. */
    readonly recorded: boolean }
  | { readonly kind: 'human-handoff'; readonly reason: TestsActionHandoffReason; readonly detail: string };

export interface TestsActionDependencies {
  buildIntegrationContext(_slug: string, _options: IntegrationContextOptions): Promise<IntegrationContext>;
  runIntegrationRebase(_slug: string, _target: { baseWorktree: string; baseBranch: string; git: IntegrateWorkflowPorts['git']['git'];
    executionContext: LiveMissionExecutionContext; missionServicesFn?: IntegrationMissionServicesFactory }): Promise<void>;
  runRequiredLocalGates(_request: GateStepRequest): Promise<IntegrationTestsVerdict>;
}

function handoff(reason: TestsActionHandoffReason, detail: string): TestsActionOutcome {
  return { kind: 'human-handoff', reason, detail };
}

function evidenceOf(run: RecordedGateResult): TestsActionEvidence {
  return { gateRunId: run.gateRunId, revision: run.revision, outcomes: run.outcomes };
}

/** A run this action settled: identified, on the tested head, and not the record that existed before it. */
function freshRun(run: RecordedGateResult | null, head: string | null, previous: IntegrationGateRunRecord | null,
  status: RecordedGateResult['status']): run is RecordedGateResult {
  return run !== null && run.status === status && run.gateRunId !== null && head !== null && run.revision === head
    && run.gateRunId !== previous?.gateRunId;
}

/**
 * The gate owner's receipt must both cover the candidate and prove one passing
 * outcome per configured gate. Equivalent mode accepts adapter-proven inputs or
 * recorded completed-rebase lineage as coverage.
 */
export function completeCurrentTestsPass(run: IntegrationGateRunRecord | null, head: string | null,
  configured: readonly { key: string; command: string }[],
  mode: 'exact' | 'equivalent' = 'exact', required = false): run is IntegrationGateRunRecord {
  return passingIntegrationReceiptApplies(run, head, configured, mode, required);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stoppedByGateStep(ports: IntegrateWorkflowPorts, error: unknown): boolean {
  return error instanceof IntegrationStopsForHuman || ports.landing.isAbort(error);
}

/** Map the gate step's own decision to a completion edge; the record never upgrades it. */
function settle(slug: string, status: IntegrationTestsVerdict, run: RecordedGateResult | null, tested: string | null,
  previous: IntegrationGateRunRecord | null): TestsActionOutcome {
  if (!freshRun(run, tested, previous, status)) {
    return handoff(status === 'cancelled' ? 'gate-evidence-refused' : 'gate-evidence-unavailable',
      `The gate step returned ${status} for ${slug}, but no identified ${status} run was recorded for the tested head.`);
  }
  return { kind: 'completed', verdict: status, evidence: evidenceOf(run), recorded: false };
}

/** A rebase that changed the change identity resets what the policy knows, so its choice is asked again on the head that would be tested. */
async function choiceChanged(request: TestsActionRequest, tested: string | null): Promise<boolean> {
  return tested !== null && request.stillSelected !== undefined && !await request.stillSelected(tested);
}

/** The refused second actor is told which process owns the integration claim. */
function claimRefused(ports: IntegrateWorkflowPorts, slug: string): TestsActionOutcome {
  return handoff('concurrent-entry', `Integration of ${slug} is already running in ${ports.process.integrationClaimHolder?.(slug) ?? 'another process'}.`);
}

function readGateRun(ports: IntegrateWorkflowPorts, checkout: string): IntegrationGateRunRecord | null {
  try { return ports.gates.readGateRun?.(checkout) ?? null; } catch { return null; }
}

function readGateResult(ports: IntegrateWorkflowPorts, checkout: string): RecordedGateResult | null {
  try {
    return ports.gates.readGateResult ? ports.gates.readGateResult(checkout) : readGateRun(ports, checkout);
  } catch { return null; }
}

async function unpaidTestsRepair(services: IntegrationMissionServices, slug: string, checkout: string): Promise<TestsActionOutcome | null> {
  const loaded = await services.store.load(missionId(slug));
  if (loaded.kind !== 'found') { return handoff('mission-unavailable', `Cannot read ${slug} after tests.`); }
  const scope = { missionId: loaded.mission.id, worktree: checkout };
  const pending = loaded.mission.checkpoints.find(cp => isUnpaidPolicyTestsRepair(cp, scope));
  return pending ? handoff('unsettled-test-repair',
    `The integration receipt did not settle ${pending.name} (${pending.repair!.incidentId}). Inspect its repair evidence in px status ${slug}.`) : null;
}

/** Share the retained case output between serial repair and the concurrent join. */
export function retainedFailureBrief(run: TestsActionEvidence, requireDiagnostics = false): Extract<RetainedTestsFailure, { kind: 'ready' }> | null {
  const failures = run.outcomes.filter(outcome => outcome.result === 'failed'
    || (outcome.result === undefined && outcome.exitCode !== null && outcome.exitCode !== 0));
  const failedGate = failures[0];
  if (!run.gateRunId || !failedGate || requireDiagnostics && failures.some(gate => !gate.diagnostics?.trim())) { return null; }
  return { kind: 'ready', runId: run.gateRunId, failedGate, failedGates: failures, brief: [
    `Integration tests run ${run.gateRunId} failed on ${run.revision}.`,
    ...failures.map(gate => [`${gate.key}: ${gate.command} (${gate.signal ?? `exit ${gate.exitCode}`})`, gate.diagnostics].filter(Boolean).join('\n')),
  ].join('\n\n') };
}

export function readRetainedTestsFailure(gates: Pick<IntegrateWorkflowPorts['gates'], 'readGateResult' | 'loadPhaseGates'>,
  checkout: string, revision: string): RetainedTestsFailure {
  try {
    const run = gates.readGateResult?.(checkout);
    if (run?.status === 'failed') {
      const configured = gates.loadPhaseGates(checkout, 'preIntegration');
      if (run.revision !== revision || !sameIntegrationGatePlan(run.outcomes, configured)) {
        return { kind: 'stale', detail: `Retained integration failure ${run.gateRunId ?? '(unidentified)'} does not match ${revision} and its gate plan.` };
      }
      const failure = retainedFailureBrief(run, true);
      if (failure) { return failure; }
    }
  } catch (error) {
    return { kind: 'missing', detail: `Cannot read the retained integration failure for ${revision}: ${messageOf(error)}` };
  }
  return { kind: 'missing', detail: `No retained integration failure with case output for ${revision}.` };
}

function staleApprovalDetail(ports: IntegrateWorkflowPorts, slug: string, checkout: string, review?: Mission['review']): string | null {
  const coverage = review ? ports.gates.approvalCoverage?.(checkout, review) : null;
  return coverage?.kind === 'stale' ? staleApprovalRecovery(slug, coverage) : null;
}

export function requireNonStaleIntegrationApproval(ports: IntegrateWorkflowPorts, slug: string, checkout: string, review?: Mission['review']): void {
  const detail = staleApprovalDetail(ports, slug, checkout, review);
  if (detail) { throw abortWith(ports.landing, detail); }
}

export function readIntegrationTestsForCandidate(ports: IntegrateWorkflowPorts, slug: string, checkout: string, revision: string | null) {
  const configured = ports.gates.loadPhaseGates(checkout, 'preIntegration');
  if (configured.length === 0) {
    if (ports.gates.loadRequirePreIntegration(checkout)) {
      throw abortWith(ports.landing,
        `\nIntegration tests are mandatory for ${slug}: no pre-integration gates are configured in workflow.config.json, but adapters.gates.requirePreIntegration is set. Configure adapters.gates.preIntegration, then run px review ${slug}.`,
        'Aborting before merge.');
    }
    return { kind: 'not-required' as const, summary: 'no pre-integration tests configured' };
  }
  const run = readGateRun(ports, checkout);
  const detail = run ? `the latest recorded run (${run.status}) does not cover revision ${revision ?? 'unknown'}` : 'no run is recorded';
  return completeCurrentTestsPass(run, revision, configured, 'equivalent')
    ? { kind: 'passed' as const, summary: `${configured.length} integration test(s) passed in recorded run ${run.gateRunId}` }
    : { kind: 'missing' as const, detail };
}

/** True when integration tests are configured and no recorded run covers the revision; unreadable configuration is not a fact. */
export function integrationTestsMissing(ports: IntegrateWorkflowPorts, slug: string, checkout: string, revision: string): boolean {
  try { return readIntegrationTestsForCandidate(ports, slug, checkout, revision).kind === 'missing'; } catch { return false; }
}

/**
 * Integration reads the tests the tests action recorded and never starts a
 * gate. The recorded run must be a complete passing run of the configured plan
 * that still covers the candidate: the same head, or inputs the gate adapter
 * proves equivalent, or completed-rebase lineage. A rebase or base advance that
 * moved the candidate therefore refuses here, naming tests, until the tests
 * action records a current run. Returns the readiness row text.
 */
export function requireCurrentIntegrationTests(ports: IntegrateWorkflowPorts, slug: string, baseWorktree: string,
  review?: Mission['review']): string {
  const checkout = ports.gates.resolveIntegrationVerificationWorktree(slug, { baseWorktree });
  const tree = ports.gates.captureFinalIntegrationTree(checkout);
  if (!tree.ok) {
    throw abortWith(ports.landing, `Integration of ${slug} cannot read the candidate to check its tests: ${tree.error}`);
  }
  requireNonStaleIntegrationApproval(ports, slug, checkout, review);
  const tests = readIntegrationTestsForCandidate(ports, slug, checkout, tree.commit ?? null);
  if (tests.kind === 'missing') {
    throw abortWith(ports.landing,
      `Integration of ${slug} needs current passing tests: ${tests.detail}. px integrate never runs them. Run px review ${slug} so the tests action records a current run, then retry.`);
  }
  return tests.summary;
}

async function resolveTestsContext(ports: IntegrateWorkflowPorts, dependencies: TestsActionDependencies,
  request: TestsActionRequest, services: IntegrationMissionServices)
  : Promise<{ context: IntegrationContext; executionContext: LiveMissionExecutionContext } | { handoff: TestsActionOutcome }> {
  const { slug } = request;
  if (request.executionContext.missionId !== slug) {
    return { handoff: handoff('mission-unavailable', `Execution context for ${request.executionContext.missionId} cannot run tests for ${slug}.`) };
  }
  const missionWorktree = request.executionContext.missionWorktree;
  if (!missionWorktree) {
    return { handoff: handoff('mission-checkout-unavailable', `Mission ${slug} has no checkout to test.`) };
  }
  const executionContext = { ...request.executionContext, missionWorktree };
  const context = await dependencies.buildIntegrationContext(slug, { missionStore: services.store, executionContext,
    getCurrentBranchFn: () => ports.git.getCurrentBranch(missionWorktree) });
  return { context, executionContext };
}

type PreparedTestsAction = {
  readonly services: IntegrationMissionServices;
  readonly resolved: { context: IntegrationContext; executionContext: LiveMissionExecutionContext };
  readonly checkout: string;
};

/** The lifecycle guard for a policy-selected run: never during repair, intervention, a recorded blocker or a closed lane. */
function lifecycleAllowsTests(mission: Mission): boolean {
  const facts = verificationHardStopFacts({ mission });
  return verificationHardStop(facts) === null && !facts.checkpointRepairPending
    && (facts.status === 'review' || facts.status === 'active' || facts.status === 'integration') && facts.reviewPhase !== 'fixing';
}

/** A tests action reports coverage blockers to its caller without mutating review authority. */
function approvalHandoff(ports: IntegrateWorkflowPorts, slug: string, checkout: string, mission: Mission): TestsActionOutcome | null {
  const coverage = ports.gates.approvalCoverage?.(checkout, mission.review);
  if (coverage?.kind === 'stale') { return handoff('stale-approval', staleApprovalRecovery(slug, coverage)); }
  return coverage?.kind === 'unverifiable' ? handoff('unknown-approval-coverage',
    `Cannot verify approval coverage for ${slug} round ${coverage.round}: ${coverage.reason}. Restore the revision evidence and retry px review ${slug}.`) : null;
}

async function prepareTestsAction(ports: IntegrateWorkflowPorts, dependencies: TestsActionDependencies,
  request: TestsActionRequest): Promise<PreparedTestsAction | { outcome: TestsActionOutcome }> {
  const services = await request.missionServicesFn(ports.process.cwd());
  const loaded = await services.store.load(missionId(request.slug));
  if (loaded.kind !== 'found' || !lifecycleAllowsTests(loaded.mission)) { return { outcome: { kind: 'not-selected' } }; }
  const resolved = await resolveTestsContext(ports, dependencies, request, services);
  if ('handoff' in resolved) { return { outcome: resolved.handoff }; }
  const checkout = ports.gates.resolveIntegrationVerificationWorktree(request.slug, { baseWorktree: resolved.context.baseWorktree });
  const blocked = approvalHandoff(ports, request.slug, checkout, loaded.mission);
  return blocked ? { outcome: blocked } : { services, resolved, checkout };
}

async function rebaseAndRecheckTestsAction(ports: IntegrateWorkflowPorts, dependencies: TestsActionDependencies,
  request: TestsActionRequest, prepared: PreparedTestsAction): Promise<TestsActionOutcome | null> {
  const { services, resolved, checkout } = prepared;
  const { slug } = request;
  const { baseWorktree, baseBranch } = resolved.context;
  try {
    await dependencies.runIntegrationRebase(slug, { baseWorktree, baseBranch, git: ports.git.git,
      executionContext: resolved.executionContext, missionServicesFn: request.missionServicesFn });
  } catch (error) {
    if (stoppedByGateStep(ports, error)) { return handoff('rebase-dead-end', messageOf(error)); }
    throw error;
  }
  const current = await services.store.load(missionId(slug));
  if (current.kind !== 'found' || !lifecycleAllowsTests(current.mission)) { return { kind: 'not-selected' }; }
  return approvalHandoff(ports, slug, checkout, current.mission);
}

export function createTestsActionExecutor(ports: IntegrateWorkflowPorts, dependencies: TestsActionDependencies) {
  async function execute(request: TestsActionRequest): Promise<TestsActionOutcome> {
    const prepared = await prepareTestsAction(ports, dependencies, request);
    if ('outcome' in prepared) { return prepared.outcome; }
    const { resolved, checkout } = prepared;
    if (!request.preparedRevision) {
      const blocked = await rebaseAndRecheckTestsAction(ports, dependencies, request, prepared);
      if (blocked) { return blocked; }
    }
    const { context } = resolved;
    const head = ports.gates.captureFinalIntegrationTree(checkout);
    const tested = head.ok ? head.commit ?? null : null;
    context.missionHeadSha = tested;
    if (request.preparedRevision && tested !== request.preparedRevision) {
      return handoff('interrupted', `Prepared concurrent revision ${request.preparedRevision} changed to ${tested ?? 'unreadable'} before its gates started.`);
    }
    if (await choiceChanged(request, tested)) { return { kind: 'not-selected' }; }
    return await runSelectedPlan(request, prepared, tested);
  }

  async function runSelectedPlan(request: TestsActionRequest, prepared: PreparedTestsAction, tested: string | null): Promise<TestsActionOutcome> {
    const { slug } = request;
    const { services, resolved: { context }, checkout } = prepared;
    const candidate = { checkout, revision: tested, target: context.baseBranch };
    const previous = readGateRun(ports, checkout);
    if (currentPassForOrdinaryTests(request, previous, tested, checkout)) {
      const needsFreshRun = await reconcileTestRepairCheckpoints(services.store, slug, ports, candidate, previous);
      if (!needsFreshRun) {
        return await unpaidTestsRepair(services, slug, checkout)
          ?? { kind: 'completed', verdict: 'passed', evidence: evidenceOf(previous), recorded: true };
      }
    }
    try {
      const verdict = await dependencies.runRequiredLocalGates({ slug, context, missionServices: services,
        realAgent: request.realAgent ?? null, realAgentModel: request.realAgentModel ?? null,
        configuration: request.configuration, retainedFailedRunId: request.retainedFailedRunId });
      const record = readGateResult(ports, checkout);
      const outcome = settle(slug, verdict, record, tested, previous);
      if (outcome.kind !== 'completed') { return outcome; }
      if (record?.startedAt) {
        const current = ports.gates.captureFinalIntegrationTree(checkout);
        if (current.ok && current.commit === tested) { await reconcileTestRepairCheckpoints(services.store, slug, ports, candidate, record); }
      }
      return outcome.verdict === 'passed' ? await unpaidTestsRepair(services, slug, checkout) ?? outcome : outcome;
    } catch (error) {
      if (!stoppedByGateStep(ports, error)) { throw error; }
      return handoff('gate-evidence-refused', messageOf(error));
    }
  }

  function currentPassForOrdinaryTests(request: TestsActionRequest, previous: IntegrationGateRunRecord | null,
    tested: string | null, checkout: string): previous is IntegrationGateRunRecord {
    return !request.retainedFailedRunId
      && completeCurrentTestsPass(previous, tested, ports.gates.loadPhaseGates(checkout, 'preIntegration'), 'equivalent',
        ports.gates.loadRequirePreIntegration(checkout));
  }

  /** Run one policy-selected tests action under the mission's exclusive integration claim. */
  async function runTestsAction(request: TestsActionRequest): Promise<TestsActionOutcome> {
    const release = await ports.process.claimIntegration(request.slug);
    if (!release) { return claimRefused(ports, request.slug); }
    try { return await execute(request); }
    catch (error) { return handoff('interrupted', messageOf(error)); }
    finally { await release(); }
  }

  return { runTestsAction };
}

export type PolicyTestsActionOptions = Pick<IntegrateOptions, 'configuration' | 'verificationActionPolicy' | 'operatorInvocation'> & {
  readonly stillSelected?: TestsActionRequest['stillSelected'];
  readonly preparedRevision?: TestsActionRequest['preparedRevision'];
  readonly retainedFailedRunId?: TestsActionRequest['retainedFailedRunId'];
  /** An enclosing `px integrate` already holds the mission's integration claim for this nested action. */
  readonly integrationClaimHeld?: boolean;
  readonly executionContext: MissionExecutionContext;
  readonly missionServicesFn: IntegrationMissionServicesFactory;
};

/** The review loop's policy-selected tests action: the integrate claim, rebase and gate owners, never landing. */
export async function runPolicyTestsAction(ports: IntegrateWorkflowPorts, dependencies: TestsActionDependencies,
  slug: string, options: PolicyTestsActionOptions): Promise<TestsActionOutcome> {
  return await createTestsActionExecutor(ports, dependencies).runTestsAction({ slug,
    executionContext: options.executionContext, missionServicesFn: options.missionServicesFn,
    configuration: options.configuration, stillSelected: options.stillSelected, preparedRevision: options.preparedRevision,
    retainedFailedRunId: options.retainedFailedRunId });
}
