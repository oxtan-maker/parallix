/**
 * Integration tests as a review-step verification action (TASK-2859.14).
 *
 * The executor runs only when the verification policy selected `tests`; it never
 * decides that itself. It needs no landing eligibility: it never runs the
 * integration preflight, lifecycle recovery or landing, and never records an
 * approval. It rebases through the integration rebase owner, runs the
 * configured pre-integration gates through the gate-step owner (which writes the
 * gate-run record and routes a red run through the rebound kernel), and returns
 * control to the policy or a typed human hand-off.
 */
import { missionId, type Mission } from '../../domain/mission.js';
import type { ParallixConfiguration } from '../ports/configuration.js';
import type { IntegrationMissionServices, IntegrationMissionServicesFactory } from '../ports/integration-records.js';
import type { IntegrateWorkflowPorts, IntegrationGateRoute, IntegrationGateRunRecord } from '../ports/integrate-workflow.js';
import type { LiveMissionExecutionContext, MissionExecutionContext } from '../ports/mission-execution-context.js';
import { fixedVerificationNextAction } from '../verification-policy/fixed-next-action.js';
import type { IntegrationContext, IntegrationContextOptions } from './context.js';
import type { GateStepRequest, IntegrateSeams } from './gates.js';
import { IntegrationStopsForHuman } from './review-before-integration.js';
import { abortWith } from './support.js';
import { integrationSeams } from '../integrate-entry.js';
import type { IntegrateOptions } from '../integrate-workflow.js';
import { passingIntegrationReceiptApplies } from '../../domain/integration-validation-policy.js';
import { staleApprovalRecovery } from '../approval-coverage.js';

export interface TestsActionRequest {
  readonly slug: string;
  /** Asked after the mandatory rebase with the head to be tested; false when the policy no longer recommends tests there. */
  readonly stillSelected?: (_revision: string) => Promise<boolean>;
  /** Concurrent rule-(a) join: a red run is durable, then waits here before the repair route may launch. */
  readonly beforeRepair?: () => Promise<void>;
  /** A prepared concurrent review revision already completed the review rebase; do not mutate its checkout. */
  readonly preparedRevision?: string;
  /** True keeps a red run for the review loop's joint implementer instead of starting the gate-only repair. */
  readonly jointRepair?: (_revision: string) => Promise<boolean>;
  readonly executionContext: MissionExecutionContext;
  readonly missionServicesFn: IntegrationMissionServicesFactory;
  readonly seams: IntegrateSeams;
  readonly configuration?: ParallixConfiguration;
  readonly realAgent?: string | null;
  readonly realAgentModel?: string | null;
}

/** The gate-run writer's identity for the verdict: which run, on which revision, with which per-hook results. */
export type TestsActionEvidence = Pick<IntegrationGateRunRecord, 'gateRunId' | 'revision' | 'outcomes'>;
type RecordedGateResult = TestsActionEvidence & Pick<IntegrationGateRunRecord, 'status'>;

export type TestsActionHandoffReason =
  | 'concurrent-entry' | 'mission-unavailable' | 'mission-checkout-unavailable' | 'rebase-dead-end'
  | 'gate-evidence-unavailable' | 'gate-evidence-refused' | 'repair-refused' | 'interrupted' | 'stale-approval' | 'unknown-approval-coverage';

export type TestsActionOutcome =
  | { readonly kind: 'not-selected' }
  | { readonly kind: 'completed'; readonly verdict: 'passed' | 'cancelled'; readonly evidence: TestsActionEvidence;
    /** True when a complete passing run already covered this exact head, so nothing ran or was written again. */
    readonly recorded: boolean; readonly repairRoute: null }
  | { readonly kind: 'completed'; readonly verdict: 'failed';
    /** The red run's record; null (unknown) when it could not be read before repair replaced it. */
    readonly evidence: TestsActionEvidence | null;
    readonly recorded: false; readonly repairRoute: IntegrationGateRoute }
  | { readonly kind: 'completed'; readonly verdict: 'failed'; readonly evidence: TestsActionEvidence | null;
    readonly recorded: false; readonly repairRoute: null; readonly retryWithoutRepair: true }
  | { readonly kind: 'human-handoff'; readonly reason: TestsActionHandoffReason; readonly detail: string };

/** How the gate-step owner settled the action; the record only supplies identity. */
type GateStepDecision =
  | { readonly kind: 'passed' }
  | { readonly kind: 'retry-selected'; readonly redRun: RecordedGateResult | null }
  | { readonly kind: 'routed'; readonly route: IntegrationGateRoute; readonly redRun: RecordedGateResult | null }
  | { readonly kind: 'repair-refused'; readonly detail: string }
  | { readonly kind: 'stopped'; readonly detail: string };

export interface TestsActionDependencies {
  buildIntegrationContext(_slug: string, _options: IntegrationContextOptions): Promise<IntegrationContext>;
  runIntegrationRebase(_slug: string, _target: { baseWorktree: string; baseBranch: string; git: IntegrateWorkflowPorts['git']['git'];
    executionContext: LiveMissionExecutionContext; missionServicesFn?: IntegrationMissionServicesFactory }): Promise<void>;
  runRequiredLocalGates(_request: GateStepRequest): Promise<string>;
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
 * Only a complete, current passing run of the configured plan on this exact
 * head can stand in for a rerun. It must carry the gate owner's receipt over
 * persisted fields (one green outcome per configured gate and nothing else; the
 * single writer settles executed and outcomes together, so this is the receipt
 * completeIntegrationGateRunReceipt accepts) and the adapter's input-identity
 * currency, the rule the existing consumers of the same record apply. Failed,
 * cancelled, partial, other-plan, unidentified or non-current records rerun.
 */
export function completeCurrentTestsPass(run: IntegrationGateRunRecord | null, head: string | null,
  configured: readonly { key: string; command: string }[],
  mode: 'exact' | 'equivalent' = 'exact'): run is IntegrationGateRunRecord {
  return passingIntegrationReceiptApplies(run, head, configured, mode);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stoppedByGateStep(ports: IntegrateWorkflowPorts, error: unknown): boolean {
  return error instanceof IntegrationStopsForHuman || ports.landing.isAbort(error);
}

/** Map the gate step's own decision to a completion edge; the record never upgrades it. */
async function settle(slug: string, decision: GateStepDecision, run: RecordedGateResult | null, tested: string | null,
  previous: IntegrationGateRunRecord | null): Promise<TestsActionOutcome> {
  if (decision.kind === 'repair-refused') { return handoff('repair-refused', decision.detail); }
  if (decision.kind === 'retry-selected') {
    const evidence = freshRun(decision.redRun, tested, previous, 'failed') ? evidenceOf(decision.redRun) : null;
    return { kind: 'completed', verdict: 'failed', evidence, recorded: false, repairRoute: null,
      retryWithoutRepair: true };
  }
  if (decision.kind === 'routed') {
    const evidence = freshRun(decision.redRun, tested, previous, 'failed') ? evidenceOf(decision.redRun) : null;
    return { kind: 'completed', verdict: 'failed', evidence, recorded: false, repairRoute: decision.route };
  }
  const status = decision.kind === 'passed' ? 'passed' : 'cancelled';
  if (!freshRun(run, tested, previous, status)) {
    return decision.kind === 'passed'
      ? handoff('gate-evidence-unavailable', `The gate step passed ${slug}, but no identified gate run was recorded for the tested head.`)
      : handoff('gate-evidence-refused', `The gate step stopped ${slug} without a passing verdict: ${decision.detail}`);
  }
  return { kind: 'completed', verdict: status, evidence: evidenceOf(run), recorded: false, repairRoute: null };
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
        `\nIntegration tests are mandatory for ${slug}: no preIntegration gates are configured in workflow.config.json, but adapters.gates.requirePreIntegration is set. Configure adapters.gates.preIntegration, then run px review ${slug}.`,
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

async function runTestsActionGates(ports: IntegrateWorkflowPorts, dependencies: TestsActionDependencies,
  request: TestsActionRequest, context: IntegrationContext, services: IntegrationMissionServices,
  checkout: string): Promise<GateStepDecision> {
  let route: IntegrationGateRoute | null = null;
  let redRun: RecordedGateResult | null = null;
  let routed = false;
  let retrySelected = false;
  const jointRepair = request.jointRepair;
  const seams: IntegrateSeams = { ...request.seams, routeIntegrationGateFailureFn: async failure => {
    routed = true;
    redRun = readGateResult(ports, checkout);
    await request.beforeRepair?.();
    route = await request.seams.routeIntegrationGateFailureFn(failure);
    return route;
  } };
  const missionLoad = await services.store.load(missionId(request.slug));
  try {
    await dependencies.runRequiredLocalGates({ slug: request.slug, context, missionLoad, missionServices: services,
      realAgent: request.realAgent ?? null,
      realAgentModel: request.realAgentModel ?? null, seams, configuration: request.configuration, reviewOwnsContinuation: true,
      ...(jointRepair ? { retryFailedTestsWithoutRepair: async revision => {
        redRun = readGateResult(ports, checkout);
        retrySelected = await jointRepair(revision);
        return retrySelected;
      } } : {}) });
  } catch (error) {
    if (routed && !route) { return { kind: 'repair-refused', detail: messageOf(error) }; }
    if (!stoppedByGateStep(ports, error)) { throw error; }
    if (!route) { return { kind: 'stopped', detail: messageOf(error) }; }
  }
  return retrySelected ? { kind: 'retry-selected', redRun }
    : route ? { kind: 'routed', route, redRun } : { kind: 'passed' };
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
  return fixedVerificationNextAction({ mission, policySelection: 'tests' }).kind === 'tests';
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
    const { slug } = request;
    const prepared = await prepareTestsAction(ports, dependencies, request);
    if ('outcome' in prepared) { return prepared.outcome; }
    const { services, resolved, checkout } = prepared;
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
    const previous = readGateRun(ports, checkout);
    if (completeCurrentTestsPass(previous, tested, ports.gates.loadPhaseGates(checkout, 'preIntegration'))) {
      return { kind: 'completed', verdict: 'passed', evidence: evidenceOf(previous), recorded: true, repairRoute: null };
    }
    const decision = await runTestsActionGates(ports, dependencies, request, context, services, checkout);
    const settledRun = decision.kind === 'passed' || decision.kind === 'stopped' ? readGateResult(ports, checkout) : null;
    return await settle(slug, decision, settledRun, tested, previous);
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

export type PolicyTestsActionOptions = IntegrateOptions & {
  readonly stillSelected?: TestsActionRequest['stillSelected'];
  readonly beforeRepair?: TestsActionRequest['beforeRepair'];
  readonly preparedRevision?: TestsActionRequest['preparedRevision'];
  /** An enclosing `px integrate` already holds the mission's integration claim for this nested review. */
  readonly integrationClaimHeld?: boolean;
  readonly jointRepair?: TestsActionRequest['jointRepair'];
  readonly executionContext: MissionExecutionContext;
  readonly missionServicesFn: IntegrationMissionServicesFactory;
};

/** The review loop's policy-selected tests action: the integrate claim, rebase and gate owners, never landing. */
export async function runPolicyTestsAction(ports: IntegrateWorkflowPorts, dependencies: TestsActionDependencies,
  slug: string, options: PolicyTestsActionOptions): Promise<TestsActionOutcome> {
  return await createTestsActionExecutor(ports, dependencies).runTestsAction({ slug,
    executionContext: options.executionContext, missionServicesFn: options.missionServicesFn,
    seams: integrationSeams(options, ports), configuration: options.configuration, stillSelected: options.stillSelected,
    beforeRepair: options.beforeRepair, preparedRevision: options.preparedRevision, jointRepair: options.jointRepair });
}
