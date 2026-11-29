import assert from 'node:assert/strict';
import test from 'node:test';
import { createIntegrationGateStep, type GateStepRequest } from '../../../../src/application/integrate/gates.js';
import { checkIntegrationVerification, recheckIntegrationAfterApproval } from '../../../../src/application/integrate/policy-admission.js';
import { setLogger } from '../../../../src/application/presentation/cli-format.js';
import { createTestsActionExecutor, requireCurrentIntegrationTests } from '../../../../src/application/integrate/tests-action.js';
import type { IntegrateWorkflowPorts, IntegrationGateFailureRequest, IntegrationGateRunRecord, IntegrationGateRunResult } from '../../../../src/application/ports/integrate-workflow.js';
import { HUMAN_REVIEW_PASS_EVENT, type HumanReviewPass, type ReviewStartPolicyPorts } from '../../../../src/application/ports/verification-policy.js';
import { reviewEntryPin, selectPolicyAction } from '../../../../src/application/verification-policy/review-start-decision.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { verificationHistoryRecord, type VerificationHistoryEntry } from '../../../../src/application/verification-policy/belief.js';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import { missionApprovalCoverage } from '../../../../src/application/approval-coverage.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { missionId, type Mission } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';
import { changeRevision, currentReviewRound, replaceCurrentRound, revokeApprovedDecision } from '../../../../src/domain/review.js';
import { integrationContext } from '../../../fixtures/integration-context.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { integrationServices } from '../../../helpers/stub-integration-services.js';
import { stubIntegrateWorkflowPorts } from '../../../helpers/stub-integrate-workflow-ports.js';
import { syntheticPolicyArtifactV2 } from '../verification-policy/policy-artifact.fixture.js';

const gates = [
  { key: 'unit', command: 'npm test -- --unit', order: 0 },
  { key: 'types', command: 'npm run typecheck', order: 1 },
];
const passedGateOutcomes = gates.map(gate => ({ ...gate, exitCode: 0, stdout: '', stderr: '' }));

function receipt(overrides: Partial<IntegrationGateRunResult> = {}): IntegrationGateRunResult {
  return {
    ok: true,
    phase: 'integration',
    gates,
    executed: gates.length,
    skipped: false,
    dryRun: false,
    cancelled: false,
    failedGate: null,
    outcomes: passedGateOutcomes,
    proofReusable: true,
    error: null,
    ...overrides,
  };
}

async function fixture(result: IntegrationGateRunResult, configured = gates, approvalCoverage?: IntegrateWorkflowPorts['gates']['approvalCoverage']) {
  let repairRoutes = 0;
  const repairRequests: IntegrationGateFailureRequest[] = [];
  let runnerDryRun: boolean | undefined;
  let targetBranch: string | undefined;
  const unsuccessful: unknown[] = [];
  const services = integrationServices({ operationalHistory: {
    recordIntegrationValidation: async input => { unsuccessful.push(input); },
  } });
  const missionLoad = await services.store.load(missionId('px-dry-run'));
  const step = createIntegrationGateStep(stubIntegrateWorkflowPorts({
    gates: {
      resolveIntegrationVerificationWorktree: () => '/fixture/mission',
      captureFinalIntegrationTree: () => ({ ok: true, rootDir: '/fixture/mission', commit: 'a'.repeat(40), tree: 'b'.repeat(40) }),
      approvalCoverage,
      loadPhaseGates: () => configured,
      loadRequirePreIntegration: () => true,
      runPhaseGates: async (_phase, options) => { runnerDryRun = options.dryRun; targetBranch = options.targetBranch; return result; },
      routeIntegrationGateFailure: async () => { repairRoutes++; return { route: 'fixed' }; },
    },
    verification: { formatVerificationCommand: () => 'npm test' },
    landing: { createAbort: () => Object.assign(new Error('aborted'), { name: 'IntegrationAbort' }) },
  }));
  const request: GateStepRequest = {
    slug: 'px-dry-run', context: integrationContext({ slug: 'px-dry-run' }), missionLoad, missionServices: services,
    realAgent: null, realAgentModel: null,
    seams: {
      routeIntegrationGateFailureFn: async input => { repairRoutes++; repairRequests.push(input); return { route: 'human-only', diagnostic: 'fixture stop' }; },
      startAgentFn: async () => { throw new Error('fixture route must own launches'); },
      transitionTaskFn: async () => { throw new Error('fixture route must own lifecycle changes'); },
      applyAgentFallbackFn: async () => { throw new Error('fixture route must own fallback selection'); },
    },
  };
  return { step, request, observations: () => ({ repairRoutes, repairRequests, runnerDryRun, targetBranch, unsuccessful }) };
}

async function quiet<T>(run: () => Promise<T>): Promise<T> {
  const previous = setLogger({ log: () => {}, error: () => {} });
  try { return await run(); } finally { setLogger(previous); }
}

test('integration asks POMDP only while evidence is missing, including after Git carries a passing run (PX-0079)', async () => {
  const slug = 'task-policy-admission';
  const revision = '9'.repeat(40);
  const finalized = 'a'.repeat(40);
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const artifact = { ...parsed.artifact, vectors: parsed.artifact.vectors.filter(vector => vector.action === 'tests') };
  const mission = fixtureMission(slug, { status: 'review', review: approvedReview(slug) });
  const calls: string[] = [];
  let head = revision;
  let run: IntegrationGateRunRecord | null = null;
  let humanPass: HumanReviewPass | undefined;
  const history = {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => humanPass ? [{
      eventType: HUMAN_REVIEW_PASS_EVENT, eventData: JSON.stringify(humanPass), createdAt: '2026-08-04T12:00:00Z',
    }] : [],
    recordHumanReviewPass: async (pass: HumanReviewPass) => {
      assert.deepEqual({ ...pass, comment: null }, { missionId: mission.id, repositoryId: mission.repositoryId,
        round: 1, revision, comment: null });
      humanPass = pass;
      calls.push('record');
    },
  };
  const factory = (): ReviewStartPolicyPorts => ({
    configuration: { artifact: 'synthetic.json' }, repositoryId: mission.repositoryId, targetBranch: 'main', operationId: null,
    loadPolicy: () => ({ kind: 'artifact', hash: 'synthetic-hash', artifact }),
    readHistory: async () => {
      calls.push('select');
      const entries: VerificationHistoryEntry[] = [{ kind: 'verdict', check: 'human', passed: true }];
      return { ok: true, entries, record: verificationHistoryRecord(entries), tests: 'unobserved' };
    },
    identity: { branchHead: () => revision, changeIdentity: () => revision, onlyBookkeepingSince: () => false },
    writer: { recordReviewStartDecision: async () => true, resolveReviewEntryPin: async input => reviewEntryPin(input),
      settleReviewStartOutcomes: async () => 0 },
    readOutcomeFacts: async () => ({ review: null, runs: [] }),
    diagnostic: failure => { throw new Error(failure.message); },
  });
  const ports = stubIntegrateWorkflowPorts({
    git: { sameReviewedChange: (_checkout, from, to) => from === revision && to === finalized },
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, commit: head }),
      approvalCoverage: () => ({ kind: 'covers', round: 1, approvedRevision: changeRevision(revision) }),
      loadPhaseGates: () => gates,
      readGateRun: () => run,
    },
    landing: { createAbort: reason => new Error(reason) },
  });
  const select = (options: Parameters<typeof checkIntegrationVerification>[5]) => quiet(() => checkIntegrationVerification(
    integrationContext({ slug }), { kind: 'found', mission, version: missionVersion(1) }, ports, history, factory, options));
  assert.equal(await select({ record: true, dryRun: false, continueReview: async next => {
    assert.equal(next, slug);
    calls.push('review');
  } }), null);
  await assert.rejects(select({ dryRun: false }), /POMDP selected tests.*Run px review task-policy-admission to continue/);
  await assert.rejects(select({ record: true, dryRun: true, continueReview: async () => assert.fail('preview continued review') }),
    /needs current .*passing tests.*Next action is tests/);
  head = finalized;
  run = { gateRunId: 'green', revision, status: 'passed', current: false,
    carried: [{ from: revision, to: finalized }], gates, outcomes: passedGateOutcomes };
  assert.match((await select({ dryRun: false }))?.tests ?? '', /recorded run green/,
    'Git-backed evidence admits landing even without a merge vector');
  assert.deepEqual(calls, ['record', 'select', 'review', 'select', 'select']);
});

test('operator admission with durable history respects the repository gate opt-in (TASK-2457)', async () => {
  const slug = 'task-no-integration-gates';
  const revision = '9'.repeat(40);
  const context = integrationContext({ slug });
  const history = {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => [],
    recordHumanReviewPass: async () => assert.fail('the existing approval owner handles this entry'),
  };
  const admit = (required: boolean, review: Mission['review']) => checkIntegrationVerification(context, {
    kind: 'found', version: missionVersion(1), mission: fixtureMission(slug, { status: 'integration', review }),
  }, stubIntegrateWorkflowPorts({
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, commit: revision }),
      loadPhaseGates: () => [],
      loadRequirePreIntegration: () => required,
      readGateRun: () => assert.fail('an empty gate plan has no receipt to load'),
    },
    landing: { createAbort: reason => new Error(reason) },
  }), history, undefined, { record: true, dryRun: false });
  for (const review of [null, approvedReview(slug)]) {
    assert.deepEqual(await admit(false, review), { tests: 'no pre-integration tests configured', revision });
    await assert.rejects(admit(true, review), /Integration tests are mandatory.*adapters\.gates\.requirePreIntegration/);
  }
});

test('approval head movement still refuses a changed patch or a stale tests receipt', async () => {
  const slug = 'task-approval-head';
  const before = 'a'.repeat(40), after = 'b'.repeat(40);
  const context = integrationContext({ slug });
  const mission = fixtureMission(slug, { status: 'integration', review: approvedReview(slug) });
  const services = integrationServices({ store: { load: async () => ({ kind: 'found', mission, version: missionVersion(1) }) }, operationalHistory: {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => [{ eventType: HUMAN_REVIEW_PASS_EVENT, createdAt: '2026-08-04T12:00:00Z',
      eventData: JSON.stringify({ missionId: mission.id, repositoryId: mission.repositoryId, round: 1, revision: before }) }],
  } });
  const recheck = (samePatch: boolean) => recheckIntegrationAfterApproval(context, { revision: before }, stubIntegrateWorkflowPorts({
    git: { git: () => ({ status: 0, stdout: after, stderr: '' }), sameReviewedChange: () => samePatch },
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, commit: after }),
      approvalCoverage: () => ({ kind: 'covers', round: 1, approvedRevision: changeRevision(before) }),
      loadPhaseGates: () => gates,
      readGateRun: () => ({ gateRunId: 'stale', revision: before, status: 'passed', current: false, carried: null,
        gates, outcomes: passedGateOutcomes }),
    },
    landing: { createAbort: reason => new Error(reason) },
  }), services);
  await assert.rejects(quiet(() => recheck(false)), /verified revision.*moved before landing/);
  await assert.rejects(quiet(() => recheck(true)), /needs current passing tests/);
});

test('gate step executes the complete selected plan through the live runner (PX-0031)', async () => {
  const { step, request, observations } = await fixture(receipt());
  assert.equal(await quiet(() => step.runRequiredLocalGates(request)), '2 integration gate(s) passed');
  assert.equal(observations().runnerDryRun, false);
  assert.equal(observations().targetBranch, request.context.baseBranch);
  assert.equal(observations().repairRoutes, 0);
});

test('gate step routes a repairable red receipt with exact failure evidence (PX-0031)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: 'bounded stdout', stderr: 'bounded stderr' };
  const { step, request, observations } = await fixture(receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }));
  await assert.rejects(quiet(() => step.runRequiredLocalGates(request)), { name: 'IntegrationAbort' });
  assert.equal(observations().repairRoutes, 1);
  assert.equal(observations().repairRequests[0]?.failedGate?.command, gates[0].command);
  assert.equal(observations().repairRequests[0]?.failedGate?.stderr, 'bounded stderr');
  assert.deepEqual(observations().repairRequests[0]?.gates, gates, 'repair verification receives the complete configured plan');
  assert.equal(observations().unsuccessful.length, 1, 'the red run remains recorded as failed evidence');
});

test('a changed-patch repair with a durable review handoff returns to its owning review (PX-0079)', async () => {
  const failedGate = { ...gates[0], exitCode: 1, stdout: '', stderr: 'unit defect' };
  const { step, request } = await fixture(receipt({ ok: false, failedGate, outcomes: [failedGate], error: 'red gate' }));
  const review = approvedReview(request.slug);
  const decided = currentReviewRound(review);
  const repairedRevision = 'e'.repeat(40);
  const repairedAt = '2026-11-27T13:27:10Z';
  const superseded = recordApprovalSuperseded(review, {
    supersededAt: repairedAt, supersedingRevision: repairedRevision, recordedBy: 'parallix integration repair',
  });
  const repaired = revokeApprovedDecision(superseded, decided.number, {
    revokedAt: repairedAt, revokedBy: 'workflow', reason: 'Integration repair changed the approved mission patch.',
    cause: { kind: 'integration-gate-failure', gate: failedGate.key },
  });
  const load = async () => ({ kind: 'found' as const, version: missionVersion(1),
    mission: fixtureMission(request.slug, { status: 'active', review: repaired, reviewPreparationPending: true }) });
  const missionServices = integrationServices({ store: { load } });
  const seams = { ...request.seams, routeIntegrationGateFailureFn: async () => ({ route: 'revision-changed' as const,
    rebounds: 1, approvedRevision: String(decided.decision?.revision), repairedRevision,
    invalidation: { ok: true, dismissed: [], errors: [] } }) };
  const verification = { ...request, seams, missionServices };
  await assert.rejects(quiet(() => step.runRequiredLocalGates(verification)), { name: 'IntegrationAbort' });
  await quiet(() => step.runRequiredLocalGates({ ...verification, reviewOwnsContinuation: true }));
});

test('gate repair of a carried approval names the repaired head and retains the earlier marker (TASK-2879)', async () => {
  const slug = 'px-dry-run';
  const tested = 'a'.repeat(40), waypoint = 'b'.repeat(40), repaired = 'e'.repeat(40);
  const approved = approvedReview(slug);
  const round = currentReviewRound(approved);
  assert.equal(round.decision?.kind, 'approved');
  const judged = changeRevision('c'.repeat(40));
  const reviewed = { ...approved, rounds: replaceCurrentRound(approved, { ...round, subject: { ...round.subject, revision: judged },
    decision: { ...round.decision, revision: judged } }) };
  const before = recordApprovalSuperseded(reviewed, { supersededAt: '2026-11-27T13:27:10Z', supersedingRevision: waypoint, recordedBy: 'px rebase' });
  const failedGate = { ...gates[0], exitCode: 1, stdout: '', stderr: 'unit defect' };
  const { step, request } = await fixture(receipt({ ok: false, failedGate, outcomes: [failedGate], error: 'red gate' }), gates,
    (_checkout, review, revision) => missionApprovalCoverage(review, { branchHead: () => repaired, changeIdentity: () => null,
      completedRebaseCovers: (_from, to, _branch, through) => to === tested && through === waypoint }, revision));
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', review: before }));
  const missionServices = integrationServices({ store, lifecycle: new MissionLifecycleService(store) });
  const missionLoad = await store.load();
  const result = await quiet(() => step.runRequiredLocalGates({ ...request, missionLoad, missionServices, reviewOwnsContinuation: true,
    seams: { ...request.seams, routeIntegrationGateFailureFn: async input => {
      assert.equal(input.reportedStaleness, null);
      assert.equal(input.testedRevision, tested);
      return { route: 'revision-changed', repairedRevision: repaired, rebounds: 1,
        cause: { kind: 'integration-gate-failure', gate: failedGate.key }, invalidation: { ok: true, dismissed: [], errors: [] } };
    } },
  }));
  assert.equal(result, 'Integration repair verified; fresh review required');
  const [withdrawn, successor] = store.mission().review!.rounds;
  assert.equal(successor?.subject.revision, repaired);
  assert.equal(withdrawn.decision?.kind, 'approved');
  assert.equal(withdrawn.decision.revocation?.cause?.kind, 'integration-gate-failure');
  assert.equal(withdrawn.decision.supersession?.supersedingRevision, repaired);
  assert.equal(withdrawn.decision.priorSupersessions?.[0]?.supersedingRevision, waypoint);
});

test('an aggregate red receipt records every failed gate while repair keeps the singular projection (px-0050.01)', async () => {
  const unit = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  const types = { ...gates[1], exitCode: 2, stdout: '', stderr: 'type defect' };
  const { step, request, observations } = await fixture(receipt({ ok: false, failedGate: unit, failures: [unit, types], outcomes: [unit, types], error: 'two failed' }));
  await assert.rejects(quiet(() => step.runRequiredLocalGates(request)), { name: 'IntegrationAbort' });
  assert.equal(observations().repairRequests[0]?.failedGate?.command, unit.command);
  assert.deepEqual((observations().unsuccessful[0] as { hooks: string[]; failed: boolean }).hooks, ['unit', 'types']);
  assert.equal((observations().unsuccessful[0] as { failed: boolean }).failed, true);
});

for (const [scenario, result] of [
  ['cancelled', receipt({ ok: false, cancelled: true, executed: 1, outcomes: [{ ...gates[0], exitCode: null, stdout: '', stderr: 'cancelled' }], error: 'cancelled' })],
  ['partial', receipt({ executed: 1, outcomes: [{ ...gates[0], exitCode: 0, stdout: '', stderr: '' }] })],
  ['malformed', { ok: true }],
] as const) {
  test(`gate step rejects ${scenario} execution without repair or landing (PX-0031)`, async () => {
    const { step, request, observations } = await fixture(result);
    await assert.rejects(quiet(() => step.runRequiredLocalGates(request)), { name: 'IntegrationAbort' });
    assert.equal(observations().runnerDryRun, false);
    assert.equal(observations().repairRoutes, 0);
    assert.equal(observations().unsuccessful.length, 1);
  });
}

test('gate step accepts a complete green receipt when optional reusable proof is unavailable (PX-0031)', async () => {
  const { step, request, observations } = await fixture(receipt({ proofReusable: false }));
  assert.equal(await quiet(() => step.runRequiredLocalGates(request)), '2 integration gate(s) passed');
  assert.equal(observations().repairRoutes, 0);
  assert.deepEqual(observations().unsuccessful, [], 'a green execution must not create failed validation history');
});

test('gate step fails closed when mandatory preIntegration is missing (PX-0031)', async () => {
  const { step, request, observations } = await fixture(receipt({ ok: true, executed: 0, skipped: true, outcomes: [] }), []);
  await assert.rejects(quiet(() => step.runRequiredLocalGates(request)), { name: 'IntegrationAbort' });
  assert.equal(observations().repairRoutes, 0);
});

// ── Tests action in the review step (TASK-2859.14) ─────────────────────────
// The executor drives the real gate-step owner above; rebase, gate runner and
// rebound kernel are the recorded boundaries each case asserts against.

type GateRunRecord = NonNullable<ReturnType<NonNullable<IntegrateWorkflowPorts['gates']['readGateRun']>>>;
const HEAD = 'c'.repeat(40);
const plan = gates.map(({ key, command }) => ({ key, command }));
const passedRun = (gateRunId: string | null, revision = HEAD, ran = plan): GateRunRecord => ({ gateRunId, revision, status: 'passed',
  current: true, carried: null, gates: ran, outcomes: ran.map(gate => ({ ...gate, exitCode: 0, result: 'passed' as const })) });

async function testsAction(options: { status?: Mission['status']; review?: Mission['review']; result?: IntegrationGateRunResult;
  previous?: GateRunRecord | null; claim?: boolean; holder?: string; stillSelected?: (_revision: string) => Promise<boolean>; rebase?: () => void; refuseRepair?: string;
  redUnreadable?: boolean; results?: IntegrationGateRunResult[]; validationWriteFails?: boolean; configured?: typeof gates;
  beforeRepair?: () => Promise<void>; preparedRevision?: string; jointRepair?: (_revision: string) => Promise<boolean>;
  repairRevision?: string; approvedHead?: string; rebasedHead?: string } = {}) {
  const slug = 'px-tests-action';
  const calls: string[] = [];
  let mission = fixtureMission(slug, { repositoryId: repositoryId('test-repo'), status: options.status ?? 'review',
    review: options.review === undefined ? pendingReview(slug) : options.review, checkpoints: [] });
  let record: GateRunRecord | null = options.previous ?? null;
  let head = HEAD;
  const received: { runner?: Parameters<IntegrateWorkflowPorts['gates']['runPhaseGates']>[1]; rebase?: unknown; route?: IntegrationGateFailureRequest } = {};
  const unsuccessful: unknown[] = [];
  const services = integrationServices({
    store: { load: async id => ({ kind: 'found', mission: { ...mission, id }, version: missionVersion(1) }) },
    operationalHistory: { recordIntegrationValidation: async input => {
        if (options.validationWriteFails) { throw new Error('operator database unavailable'); }
        unsuccessful.push(input);
      } },
  });
  let runs = 1;
  const ports = stubIntegrateWorkflowPorts({
    process: { cwd: () => '/fixture/mission',
      claimIntegration: async () => options.claim === false ? null : async () => { calls.push('release'); },
      integrationClaimHolder: () => options.holder ?? null },
    git: { git: () => ({ status: 0, stdout: '', stderr: '' }), getCurrentBranch: () => `mission/${slug}` },
    gates: {
      readGateRun: () => record,
      resolveIntegrationVerificationWorktree: () => '/fixture/mission',
      captureFinalIntegrationTree: () => ({ ok: true, rootDir: '/fixture/mission', commit: head, tree: 'd'.repeat(40) }),
      approvalCoverage: () => options.approvedHead === undefined ? null : head === options.approvedHead
        ? { kind: 'covers', round: 1, approvedRevision: changeRevision(options.approvedHead) }
        : { kind: 'stale', round: 1, approvedRevision: changeRevision(options.approvedHead),
          landedRevision: changeRevision(head), recorded: null },
      loadPhaseGates: () => options.configured ?? gates,
      loadRequirePreIntegration: () => true,
      runPhaseGates: async (_phase, runnerOptions) => {
        calls.push('gates');
        received.runner = runnerOptions;
        const result = options.results?.shift() ?? options.result ?? receipt();
        const status = result.cancelled ? 'cancelled' : result.ok ? 'passed' : 'failed';
        // The single writer persists the outcomes the runner settled, with the run's input-identity currency.
        record = options.redUnreadable && status === 'failed' ? null : { gateRunId: `run-${++runs}`, revision: HEAD, status,
          current: true, carried: null, gates: plan,
          outcomes: (result.outcomes ?? []).map(outcome => ({ key: outcome.key, command: outcome.command, exitCode: outcome.exitCode ?? null })) };
        return result;
      },
    },
    verification: { formatVerificationCommand: () => 'npm test' },
    landing: { createAbort: message => Object.assign(new Error(message ?? 'aborted'), { name: 'IntegrationAbort' }),
      isAbort: error => (error as Error)?.name === 'IntegrationAbort' },
  });
  const executor = createTestsActionExecutor(ports, {
    buildIntegrationContext: async (contextSlug, contextOptions) => integrationContext({ slug: contextSlug,
      executionContext: contextOptions.executionContext, reviewState: { implementer: 'codex' } }),
    runIntegrationRebase: async (_slug, target) => {
      calls.push('rebase'); received.rebase = target; options.rebase?.(); head = options.rebasedHead ?? head;
    },
    runRequiredLocalGates: request => createIntegrationGateStep(ports).runRequiredLocalGates(request),
  });
  const executionContext = missionExecutionContext({ missionId: slug, missionWorktree: '/fixture/mission' });
  const run = () => quiet(() => executor.runTestsAction({ slug, executionContext, missionServicesFn: async () => services, stillSelected: options.stillSelected,
    beforeRepair: options.beforeRepair, preparedRevision: options.preparedRevision, jointRepair: options.jointRepair,
    seams: {
      // The rebound kernel boundary: it owns the transition to active and the repair rerun.
      routeIntegrationGateFailureFn: async input => {
        calls.push('rebound');
        received.route = input;
        if (options.refuseRepair) { throw new Error(options.refuseRepair); }
        mission = { ...mission, status: 'active', closedAt: null } as Mission;
        head = options.repairRevision ?? 'e'.repeat(40);
        record = passedRun('run-3', head);
        return { route: 'blocked', rebounds: 1 };
      },
      startAgentFn: async () => { throw new Error('the rebound kernel owns launches'); },
      transitionTaskFn: async () => { throw new Error('the rebound kernel owns lifecycle changes'); },
      applyAgentFallbackFn: async () => { throw new Error('the rebound kernel owns fallback selection'); },
    } }));
  return { run, calls, received, unsuccessful, executionContext, mission: () => mission, ports,
    setReview: (review: Mission['review']) => { mission = { ...mission, review }; } };
}

test('review and integration name the stale approval before missing gate evidence (PX-0077)', async () => {
  const review = approvedReview('px-tests-action');
  const fixture = await testsAction({ status: 'integration', review, approvedHead: 'f'.repeat(40) });
  const outcome = await fixture.run();
  assert.equal(outcome.kind, 'human-handoff');
  if (outcome.kind !== 'human-handoff') { return; }
  assert.equal(outcome.reason, 'stale-approval');
  assert.match(outcome.detail, /Run px review px-tests-action; it stands down the stale approval and starts the fresh round automatically/);
  await assert.rejects(quiet(async () => requireCurrentIntegrationTests(fixture.ports, 'px-tests-action', '/fixture', review)), /Run px review px-tests-action/);
  assert.deepEqual(fixture.calls, ['release'], 'neither command runs a gate or enters repair');
});

test('tests preparation reports newly stale approval before selecting or running gates on the moved candidate (PX-0081)', async () => {
  const review = approvedReview('px-tests-action');
  const rebasedHead = 'e'.repeat(40);
  const fixture = await testsAction({ status: 'integration', review, approvedHead: HEAD, rebasedHead,
    stillSelected: async () => assert.fail('coverage must be checked before policy can continue on the prepared revision') });
  const outcome = await fixture.run();
  assert.equal(outcome.kind, 'human-handoff');
  assert.equal(outcome.kind === 'human-handoff' && outcome.reason, 'stale-approval');
  assert.match(outcome.kind === 'human-handoff' ? outcome.detail : '', new RegExp(rebasedHead));
  assert.deepEqual(fixture.calls, ['rebase', 'release']);
  assert.equal(fixture.mission().review, review);
});

for (const [lane, review] of [['review', pendingReview('px-tests-action')], ['active', null]] as const) {
  test(`a selected tests action in ${lane} rebases, then runs the full plan without landing eligibility or approval (TASK-2859.14)`, async () => {
    const fixture = await testsAction({ status: lane, review });
    const outcome = await fixture.run();
    assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release'], 'rebase precedes every gate; no preflight, recovery or landing boundary ran');
    assert.deepEqual(outcome, { kind: 'completed', verdict: 'passed', recorded: false, repairRoute: null,
      evidence: { gateRunId: 'run-2', revision: HEAD, outcomes: plan.map(gate => ({ ...gate, exitCode: 0 })) } });
    assert.equal(fixture.mission().status, lane, 'no approval or lane change was fabricated');
    assert.deepEqual(fixture.unsuccessful, [], 'a green first run writes no integration-validation marker for landing to reuse');
    assert.deepEqual(fixture.received.runner?.gates, gates, 'the complete configured plan ran, not a validated subset');
    assert.equal(fixture.received.runner?.slug, 'px-tests-action');
    assert.equal(fixture.received.runner?.checkoutPath, '/fixture/mission');
    assert.equal(fixture.received.runner?.targetBranch, 'main');
    assert.deepEqual((fixture.received.rebase as { executionContext: unknown }).executionContext, fixture.executionContext);
  });
}

test('a failed tests action routes repair through the rebound kernel and returns control unlanded (TASK-2859.14)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  let selections = 0;
  const fixture = await testsAction({
    result: receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }),
    stillSelected: async () => selections++ === 0,
  });
  const outcome = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'rebound', 'release']);
  assert.deepEqual(outcome, { kind: 'completed', verdict: 'failed', recorded: false, repairRoute: { route: 'blocked', rebounds: 1 },
    evidence: { gateRunId: 'run-2', revision: HEAD, outcomes: [{ ...plan[0], exitCode: 7 }] } }, 'the red run is the verdict, not the repair rerun');
  assert.equal(fixture.received.route?.implementer, 'codex');
  assert.equal(fixture.received.route?.repositoryId, 'test-repo');
  assert.equal(fixture.received.route?.testedRevision, HEAD);
  assert.deepEqual(fixture.received.route?.executionContext, fixture.executionContext);
  assert.equal(fixture.unsuccessful.length, 1, 'the failed run stays recorded once through the validation writer');
  assert.equal(selections, 1, 'policy selection is checked before the run; the red verdict enters rebound directly');
});

test('a concurrent red verdict waits for the automated join before entering the one repair owner (TASK-2867.08)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  let joined = false;
  const fixture = await testsAction({ result: receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }),
    beforeRepair: async () => { fixture.calls.push('join'); joined = true; } });
  const outcome = await fixture.run();
  assert.equal(joined, true);
  assert.equal(outcome.kind === 'completed' && outcome.verdict, 'failed');
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'join', 'rebound', 'release']);
});

test('a prepared concurrent revision runs gates without rebasing the reviewer worktree (TASK-2867.08)', async () => {
  const fixture = await testsAction({ preparedRevision: HEAD });
  const outcome = await fixture.run();
  assert.equal(outcome.kind === 'completed' && outcome.verdict, 'passed');
  assert.deepEqual(fixture.calls, ['gates', 'release'], 'the pinned review head is verified in place and never rewritten');
});

test('a synthetic policy re-selection cannot bypass repair after a red verdict (TASK-2872.01)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'synthetic flake' };
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2(undefined, undefined, 0.25));
  assert.ok(parsed.ok);
  let evaluations = 0;
  const selectionPorts: ReviewStartPolicyPorts = {
    configuration: { artifact: 'synthetic.json' }, repositoryId: repositoryId('test-repo'),
    targetBranch: 'main', operationId: null,
    loadPolicy: () => ({ kind: 'artifact', hash: 'synthetic-hash', artifact: parsed.artifact }),
    readHistory: async () => {
      const entries: VerificationHistoryEntry[] = evaluations++ === 0 ? []
        : [{ kind: 'verdict', check: 'tests', passed: false }];
      return { ok: true, entries, record: verificationHistoryRecord(entries), tests: evaluations > 1 ? 'failed' : 'unobserved' };
    },
    identity: { branchHead: () => HEAD, changeIdentity: () => HEAD, onlyBookkeepingSince: () => false },
    writer: { recordReviewStartDecision: async () => true, resolveReviewEntryPin: async input => reviewEntryPin(input),
      settleReviewStartOutcomes: async () => 0 },
    readOutcomeFacts: async () => ({ review: null, runs: [] }),
    diagnostic: failure => { throw new Error(failure.message); },
  };
  const fixture = await testsAction({
    results: [receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }), receipt()],
    stillSelected: async revision => (await selectPolicyAction({ missionId: missionId('px-tests-action'), revision }, selectionPorts)).action === 'tests',
  });
  const failed = await fixture.run();
  assert.deepEqual(failed, { kind: 'completed', verdict: 'failed', recorded: false,
    repairRoute: { route: 'blocked', rebounds: 1 },
    evidence: { gateRunId: 'run-2', revision: HEAD, outcomes: [{ ...plan[0], exitCode: 7 }] } });
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'rebound', 'release']);
  assert.equal(evaluations, 1, 'the artifact is checked before the run, not after its red verdict');
  assert.equal(fixture.unsuccessful.length, 1, 'the red verdict wrote one unsuccessful validation fact');
});

test('a cancelled tests action records its verdict and returns control without repair (TASK-2859.14)', async () => {
  const fixture = await testsAction({ result: receipt({ ok: false, cancelled: true, executed: 1,
    outcomes: [{ ...gates[0], exitCode: null, stdout: '', stderr: 'cancelled' }], error: 'cancelled' }) });
  const outcome = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release']);
  assert.equal(outcome.kind === 'completed' && outcome.verdict, 'cancelled');
});

test('a restarted tests action reuses the settled exact-head run instead of writing it twice (TASK-2859.14)', async () => {
  const review = approvedReview('px-tests-action');
  const fixture = await testsAction({ status: 'integration', review, approvedHead: HEAD, previous: passedRun('run-1') });
  const outcome = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'release'], 'no second gate run or record');
  assert.equal(outcome.kind === 'completed' && outcome.recorded, true);
  assert.equal(outcome.kind === 'completed' && outcome.evidence?.gateRunId, 'run-1');
  assert.equal(fixture.mission().review, review);
});

test('a policy selection runs the tests action after an agent approval moved the lane, never landing (TASK-2859.14, PX-0074.01)', async () => {
  const fixture = await testsAction({ status: 'integration', review: approvedReview('px-tests-action') });
  const first = await fixture.run();
  assert.equal(first.kind, 'completed', 'integration-lane');
  assert.equal(first.kind === 'completed' && first.evidence?.revision, HEAD);
  assert.equal(first.kind === 'completed' && first.recorded, false);
  const replay = await fixture.run();
  assert.equal(replay.kind === 'completed' && replay.recorded, true);
  assert.equal(replay.kind === 'completed' && replay.evidence?.gateRunId, first.kind === 'completed' && first.evidence?.gateRunId);
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release', 'rebase', 'release'], 'the replay retains one current gate run');
  assert.equal(fixture.mission().status, 'integration', 'no approval, lane change or landing was recorded');
});


test('a tests recommendation is asked again on the rebased head and a changed choice runs no gate (TASK-2859.19)', async () => {
  const asked: string[] = [];
  const declined = await testsAction({ stillSelected: async revision => { asked.push(revision); return false; } });
  const outcome = await declined.run();
  assert.equal(outcome.kind, 'not-selected');
  assert.deepEqual(declined.calls, ['rebase', 'release'], 'the mandatory rebase ran, then no gate');
  assert.equal(asked.length, 1);
  assert.match(asked[0] ?? '', /^[0-9a-f]{40}$/, 'the policy is asked about the head that would be tested');
  const kept = await testsAction({ stillSelected: async () => true });
  assert.equal((await kept.run()).kind, 'completed');
  assert.deepEqual(kept.calls, ['rebase', 'gates', 'release']);
});

test('tests-action entries that cannot complete hand off with a typed reason (TASK-2859.14)', async () => {
  const concurrent = await testsAction({ claim: false });
  assert.deepEqual(await concurrent.run(), { kind: 'human-handoff', reason: 'concurrent-entry',
    detail: 'Integration of px-tests-action is already running in another process.' });
  assert.deepEqual(concurrent.calls, []);
  const named = await testsAction({ claim: false, holder: 'process 4242' });
  assert.deepEqual(await named.run(), { kind: 'human-handoff', reason: 'concurrent-entry',
    detail: 'Integration of px-tests-action is already running in process 4242.' }, 'the refused second actor is told who owns the claim (TASK-2859.19)');
  assert.deepEqual(named.calls, [], 'the refused actor starts nothing');
  const conflict = await testsAction({ rebase: () => { throw Object.assign(new Error('conflict'), { name: 'IntegrationAbort' }); } });
  assert.equal((await conflict.run() as { reason?: string }).reason, 'rebase-dead-end');
  assert.deepEqual(conflict.calls, ['rebase', 'release'], 'no gate runs after a rebase dead end');
  const interrupted = await testsAction({ rebase: () => { throw new Error('SIGINT'); } });
  assert.deepEqual(await interrupted.run(), { kind: 'human-handoff', reason: 'interrupted', detail: 'SIGINT' });
  assert.deepEqual(interrupted.calls, ['rebase', 'release'], 'the claim is released on interruption');
});

test('a lifecycle refusal of the tests repair is a typed hand-off, never a completed repair (TASK-2859.14)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  const fixture = await testsAction({ review: approvedReview('px-tests-action'), refuseRepair: 'A review repair rebound requires an undecided review round',
    result: receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }) });
  assert.deepEqual(await fixture.run(), { kind: 'human-handoff', reason: 'repair-refused',
    detail: 'A review repair rebound requires an undecided review round' });
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'rebound', 'release']);
  assert.equal(fixture.mission().status, 'review', 'the refused repair leaves the mission unlanded where it was');
});

test('concurrent gate repair reads the approval settled after tests started (PX-0079)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  const approved = approvedReview('px-tests-action');
  const round = currentReviewRound(approved);
  assert.equal(round.decision?.kind, 'approved');
  if (round.decision?.kind !== 'approved') { return; }
  const review = { ...approved, rounds: replaceCurrentRound(approved, {
    ...round, decision: { ...round.decision, revision: changeRevision(HEAD) },
  }) };
  const fixture = await testsAction({ preparedRevision: HEAD,
    result: receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }),
    jointRepair: async () => { fixture.setReview(review); return false; },
  });
  const outcome = await fixture.run();
  assert.equal(fixture.received.route?.approvedRevision, HEAD);
  assert.equal(outcome.kind === 'completed' && outcome.evidence?.revision, HEAD);
  assert.deepEqual(fixture.calls, ['gates', 'rebound', 'release']);
});

for (const [name, previous] of [
  ['failed', { ...passedRun('run-1'), status: 'failed' as const, outcomes: [{ ...plan[0], exitCode: 7 }] }],
  ['cancelled', { ...passedRun('run-1'), status: 'cancelled' as const, outcomes: [{ ...plan[0], exitCode: null }] }],
  ['partial-plan', passedRun('run-1', HEAD, [plan[0]])],
  ['other-plan', passedRun('run-1', HEAD, plan.map(gate => ({ ...gate, command: `${gate.command} --changed` })))],
  ['unidentified', passedRun(null)],
  ['non-current', { ...passedRun('run-1'), current: false }],
  ['duplicated-outcome', { ...passedRun('run-1'), outcomes: [...passedRun('run-1').outcomes, passedRun('run-1').outcomes[0]!] }],
] as const) {
  test(`a ${name} exact-head record never stands in for the tests action; it reruns and routes red runs (TASK-2859.14)`, async () => {
    const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
    const fixture = await testsAction({ previous, result: receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }) });
    const outcome = await fixture.run();
    assert.deepEqual(fixture.calls, ['rebase', 'gates', 'rebound', 'release'], 'the gates run again and the red run reaches repair');
    assert.equal(outcome.kind === 'completed' && outcome.verdict, 'failed');
    assert.equal(outcome.kind === 'completed' && outcome.recorded, false);
  });
}

test('an unreadable red run stays a failed verdict with unknown evidence, never the repair rerun (TASK-2859.14)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  const fixture = await testsAction({ redUnreadable: true, result: receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }) });
  const outcome = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'rebound', 'release']);
  assert.equal(outcome.kind === 'completed' && outcome.verdict, 'failed', 'the gate step routed a red run');
  assert.equal(outcome.kind === 'completed' && outcome.evidence, null, 'the green repair run run-3 is not the action evidence');
});

test('a gate-step refusal of an incomplete green receipt is a typed hand-off, never a passed verdict (TASK-2859.14)', async () => {
  const fixture = await testsAction({ result: receipt({ executed: 1, outcomes: [{ ...gates[0], exitCode: 0, stdout: '', stderr: '' }] }) });
  const outcome = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release']);
  assert.equal(outcome.kind, 'human-handoff');
  assert.equal((outcome as { reason?: string }).reason, 'gate-evidence-refused',
    'the record says passed, but the gate step refused it fail-closed');
});

test('a run the gate step refused never becomes a passing restart, even when the refusal could not be recorded (TASK-2859.14)', async () => {
  // The runner settled one of two gates while reporting ok; the writer stores status passed with that one outcome.
  const partial = () => receipt({ executed: 1, outcomes: [{ ...gates[0], exitCode: 0, stdout: '', stderr: '' }] });
  for (const validationWriteFails of [false, true]) {
    const fixture = await testsAction({ results: [partial(), partial()], validationWriteFails });
    const first = await fixture.run();
    assert.equal((first as { reason?: string }).reason, validationWriteFails ? 'interrupted' : 'gate-evidence-refused');
    const restart = await fixture.run();
    assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release', 'rebase', 'gates', 'release'],
      `failed-validation write ${validationWriteFails ? 'lost' : 'kept'}: the refused head is tested again, never reused`);
    assert.notEqual(restart.kind === 'completed' && restart.verdict, 'passed');
  }
});

test('a successful retry after a cancelled run is reused on the next restart (TASK-2859.14)', async () => {
  const cancelled = receipt({ ok: false, cancelled: true, executed: 1, outcomes: [{ ...gates[0], exitCode: null, stdout: '', stderr: 'cancelled' }], error: 'cancelled' });
  const fixture = await testsAction({ results: [cancelled, receipt()] });
  assert.equal((await fixture.run() as { verdict?: string }).verdict, 'cancelled');
  assert.equal((await fixture.run() as { verdict?: string }).verdict, 'passed');
  const restart = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release', 'rebase', 'gates', 'release', 'rebase', 'release'],
    'the stale cancellation does not force a third gate run');
  assert.equal(restart.kind === 'completed' && restart.recorded, true);
  assert.equal(restart.kind === 'completed' && restart.evidence?.gateRunId, 'run-3');
});
