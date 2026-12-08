import assert from 'node:assert/strict';
import test from 'node:test';
import { closeApprovedTestsRepair } from '../../../../src/application/integrate/gate-repair-closeout.js';
import { createIntegrationGateStep, type GateStepRequest } from '../../../../src/application/integrate/gates.js';
import { checkIntegrationVerification, recheckIntegrationAfterApproval } from '../../../../src/application/integrate/policy-admission.js';
import { setLogger } from '../../../../src/application/presentation/cli-format.js';
import { createTestsActionExecutor, requireCurrentIntegrationTests } from '../../../../src/application/integrate/tests-action.js';
import type { IntegrateWorkflowPorts, IntegrationGateRunRecord, IntegrationGateRunResult } from '../../../../src/application/ports/integrate-workflow.js';
import { HUMAN_REVIEW_PASS_EVENT, type HumanReviewPass, type ReviewStartPolicyPorts } from '../../../../src/application/ports/verification-policy.js';
import { reviewEntryPin, selectPolicyAction } from '../../../../src/application/verification-policy/review-start-decision.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { verificationHistoryRecord, type VerificationHistoryEntry } from '../../../../src/application/verification-policy/belief.js';
import { missionVersion, type MissionLoadResult } from '../../../../src/application/domain-ports.js';
import type { OperationalHistoryEntry } from '../../../../src/application/ports/operation-history.js';
import { OperationalHistoryService } from '../../../../src/application/services/operational-history-service.js';
import { missionApprovalCoverage } from '../../../../src/application/approval-coverage.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { MissionCheckpointService } from '../../../../src/application/mission-checkpoint-service.js';
import { RepairCheckpointService } from '../../../../src/application/repair-checkpoint-service.js';
import { verifiedPolicyTestsReceipt } from '../../../../src/domain/repair-coverage.js';
import { NO_INTEGRATION_GATES_NOTE } from '../../../../src/domain/integration-validation-policy.js';
import { missionId, type Mission } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';
import { changeRevision, currentReviewRound, replaceCurrentRound, requestReviewIntervention } from '../../../../src/domain/review.js';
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

async function fixture(result: IntegrationGateRunResult, configured = gates, options: { required?: boolean } = {}) {
  let runnerDryRun: boolean | undefined;
  let targetBranch: string | undefined;
  const unsuccessful: unknown[] = [];
  const emptyPasses: string[] = [];
  const services = integrationServices({ operationalHistory: {
    recordIntegrationValidation: async input => { unsuccessful.push(input); },
  } });
  const step = createIntegrationGateStep(stubIntegrateWorkflowPorts({
    gates: {
      resolveIntegrationVerificationWorktree: () => '/fixture/mission',
      captureFinalIntegrationTree: () => ({ ok: true, rootDir: '/fixture/mission', commit: 'a'.repeat(40), tree: 'b'.repeat(40) }),
      loadPhaseGates: () => configured,
      loadRequirePreIntegration: () => options.required ?? true,
      recordEmptyIntegrationPass: rootDir => { emptyPasses.push(rootDir); return true; },
      runPhaseGates: async (_phase, options) => { runnerDryRun = options.dryRun; targetBranch = options.targetBranch; return result; },
    },
    verification: { formatVerificationCommand: () => 'npm test' },
    landing: { createAbort: () => Object.assign(new Error('aborted'), { name: 'IntegrationAbort' }) },
  }));
  const request: GateStepRequest = {
    slug: 'px-dry-run', context: integrationContext({ slug: 'px-dry-run' }), missionServices: services,
    realAgent: null, realAgentModel: null,
  };
  return { step, request, observations: () => ({ runnerDryRun, targetBranch, unsuccessful, emptyPasses }) };
}

async function quiet<T>(run: () => Promise<T>): Promise<T> {
  const previous = setLogger({ log: () => {}, error: () => {} });
  try { return await run(); } finally { setLogger(previous); }
}

test('integration delegates missing tests and records human approval only with current evidence (PX-0079, PX-0095.11)', async () => {
  const slug = 'task-policy-admission';
  const revision = '9'.repeat(40);
  const finalized = 'a'.repeat(40);
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  let artifact = { ...parsed.artifact, vectors: parsed.artifact.vectors.filter(vector => vector.action === 'tests') };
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
        round: 1, revision: head, comment: null });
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
      const failed = run?.status === 'failed';
      if (failed) { entries.push({ kind: 'verdict', check: 'tests', passed: false }); }
      return { ok: true, entries, record: verificationHistoryRecord(entries), tests: failed ? 'failed' : 'unobserved' };
    },
    identity: { branchHead: () => revision, changeIdentity: () => revision, onlyBookkeepingSince: () => false },
    writer: { recordReviewStartDecision: async () => true, readReviewEntryPin: async () => null, resolveReviewEntryPin: async input => reviewEntryPin(input),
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
    integrationContext({ slug, approval: { ok: true, operatorApproved: true } }),
    { kind: 'found', mission, version: missionVersion(1) }, ports, history, factory, options));
  assert.equal(await select({ record: true, dryRun: false, continueReview: async next => {
    assert.equal(next, slug);
    assert.equal(humanPass, undefined, 'verification starts before the command can record human approval');
    calls.push('review');
  } }), null);
  await assert.rejects(select({ dryRun: false }), /POMDP selected tests.*Run px review task-policy-admission to continue/);
  await assert.rejects(select({ record: true, dryRun: true, continueReview: async () => assert.fail('preview continued review') }),
    /needs current .*passing tests.*Next action is tests/);
  artifact = { ...parsed.artifact, vectors: parsed.artifact.vectors.filter(vector => vector.action === 'human') };
  run = { gateRunId: 'red', revision, status: 'failed', current: true, carried: null,
    gates, outcomes: [{ ...passedGateOutcomes[0], exitCode: 1 }, passedGateOutcomes[1]] };
  await assert.rejects(select({ dryRun: false, continueReview: async () => assert.fail('no policy action was selected') }),
    /needs current passing tests.*Run px review task-policy-admission/);
  head = finalized;
  run = { gateRunId: 'green', revision, status: 'passed', current: false,
    carried: [{ from: revision, to: finalized }], gates, outcomes: passedGateOutcomes };
  assert.match((await select({ record: true, dryRun: false }))?.tests ?? '', /recorded run green/,
    'Git-backed evidence admits landing even without a merge vector');
  assert.match((await select({ dryRun: false }))?.tests ?? '', /recorded run green/);
  assert.deepEqual(calls, ['select', 'review', 'select', 'select', 'select', 'record']);
});

for (const [failure, detail] of [
  ['a dirty candidate', 'selected execution root is not finalized (dirty tree): /fixture/mission'],
  ['a missing checkout', 'selected execution root does not exist: /fixture/mission'],
  ['a Git status failure', 'could not inspect selected execution root: index file is unreadable'],
  ['an unreadable commit and tree', 'could not resolve final commit/tree for selected execution root: /fixture/mission'],
] as const) {
  test(`integration identifies ${failure} before writing approval or starting verification`, async () => {
    const slug = 'task-unreadable-candidate';
    const loaded = { kind: 'found' as const, version: missionVersion(1), mission: fixtureMission(slug, { status: 'review' }) };
    const ports = stubIntegrateWorkflowPorts({
      gates: { captureFinalIntegrationTree: () => ({ ok: false, error: detail }) },
      landing: { createAbort: reason => new Error(reason) },
    });
    const history = {
      recordIntegrationValidation: async () => assert.fail('unreadable candidate recorded validation'),
      loadAllByTypeForMission: async () => assert.fail('unreadable candidate looked up approval'),
      recordHumanReviewPass: async () => assert.fail('unreadable candidate recorded approval'),
    };
    await assert.rejects(quiet(() => checkIntegrationVerification(integrationContext({ slug }), loaded, ports, history,
      () => assert.fail('unreadable candidate invoked policy'), { record: true, dryRun: false })),
    { message: `Cannot read the integration candidate for ${slug}: ${detail}` });
  });
}

test('operator integration consumes a stopped review without dispatching more automated work (PX-0095.10)', async () => {
  const slug = 'task-stopped-integration';
  const revision = '9'.repeat(40);
  const review = requestReviewIntervention(approvedReview(slug), {
    requestedBy: 'workflow', requestedAt: '2026-12-03T10:00:00Z', reason: 'action limit 40 reached',
  });
  const mission = fixtureMission(slug, { status: 'review', review });
  const rows: OperationalHistoryEntry[] = [];
  const history = {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => rows,
    recordHumanReviewPass: async (pass: HumanReviewPass) => {
      rows.push({ eventType: HUMAN_REVIEW_PASS_EVENT, eventData: JSON.stringify(pass), createdAt: '2026-12-03T10:01:00Z' });
    },
  };
  let passed = false;
  const ports = stubIntegrateWorkflowPorts({
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, commit: revision }),
      approvalCoverage: () => ({ kind: 'covers', round: 1, approvedRevision: changeRevision(revision) }),
      loadPhaseGates: () => gates,
      readGateRun: () => passed ? { current: true, carried: null, revision, status: 'passed',
        gateRunId: 'stopped-review-green', gates, outcomes: passedGateOutcomes } : null,
    },
    landing: { createAbort: reason => new Error(reason) },
  });
  const integrate = () => checkIntegrationVerification(integrationContext({ slug }), {
    kind: 'found', version: missionVersion(1), mission,
  }, ports, history, () => assert.fail('stopped automation invoked policy scheduling'), {
    record: true, dryRun: false, continueReview: async () => assert.fail('stopped automation entered review'),
  });
  await assert.rejects(integrate, /needs current passing tests.*action limit 40 reached/);
  assert.equal(rows.length, 0, 'missing tests prevent approval publication');
  passed = true;
  assert.match((await integrate())?.tests ?? '', /recorded run stopped-review-green/);
  assert.equal(rows.length, 0, 'admission leaves the pass to the approval publication owner');
});

test('integrate cannot record operator approval ahead of a stopped tests repair (TASK-2887.03)', async () => {
  const slug = 'task-stopped-tests-repair';
  const revision = '9'.repeat(40);
  const review = requestReviewIntervention(approvedReview(slug), {
    requestedBy: 'workflow', requestedAt: '2026-12-03T10:00:00Z', reason: 'IMPLEMENTER_NO_CHANGE',
  });
  const mission = fixtureMission(slug, { status: 'integration', review });
  const approvals: HumanReviewPass[] = [];
  const ports = stubIntegrateWorkflowPorts({
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, commit: revision }),
      approvalCoverage: () => ({ kind: 'covers', round: 1, approvedRevision: changeRevision(revision) }),
      loadPhaseGates: () => gates,
      readGateRun: () => null,
    },
    landing: { createAbort: reason => new Error(reason) },
  });
  const history = {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => [],
    recordHumanReviewPass: async (pass: HumanReviewPass) => { approvals.push(pass); },
  };
  await assert.rejects(quiet(() => checkIntegrationVerification(integrationContext({ slug }), {
    kind: 'found', version: missionVersion(1), mission,
  }, ports, history, () => assert.fail('an outstanding stop entered policy selection'), {
    record: true, dryRun: false, continueReview: async () => assert.fail('an outstanding stop entered review'),
  })), /passing tests.*IMPLEMENTER_NO_CHANGE.*Run px review/);
  assert.deepEqual(approvals, []);
});

test('a current passing receipt cannot override an unresolved integration contract (PX-0066)', async () => {
  const slug = 'task-blocked-integration-contract';
  const revision = '9'.repeat(40);
  const command = gates[0].command;
  const baseline = fixtureMission(slug, { status: 'integration', review: approvedReview(slug), declaredGates: [command] });
  const blocked = { ...baseline, checkpoints: [{ missionId: baseline.id, name: 'CP-2', goalCheck: [], nextActionText: 'Wait for operator correction',
    repair: { incidentId: 'incident-locked-gate', command, attempt: 1, authorizedGates: [command], authorizedCriteria: [], evidenceRecorded: false,
      verified: false, blocker: { command, diagnostic: 'The exact gate requires a human decision',
        authorityReason: 'The repository owns this gate', proposedCorrection: 'Have the operator resolve the gate prerequisite' } } }] };
  const approvals: OperationalHistoryEntry[] = [];
  const history = {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => approvals,
    recordHumanReviewPass: async (pass: HumanReviewPass) => {
      approvals.push({ eventType: HUMAN_REVIEW_PASS_EVENT, eventData: JSON.stringify(pass), createdAt: '2026-12-03T10:01:00Z' });
    },
  };
  const ports = stubIntegrateWorkflowPorts({
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, commit: revision }),
      approvalCoverage: () => ({ kind: 'covers', round: 1, approvedRevision: changeRevision(revision) }),
      loadPhaseGates: () => gates,
      readGateRun: () => ({ gateRunId: 'locked-green', current: true, carried: null, revision, status: 'passed', gates, outcomes: passedGateOutcomes }),
    },
    landing: { createAbort: reason => new Error(reason) },
  });
  const admit = (mission: Mission, withHistory: boolean) => quiet(() => checkIntegrationVerification(integrationContext({ slug }), {
    kind: 'found', version: missionVersion(1), mission,
  }, ports, withHistory ? history : null, undefined, { record: true, dryRun: false }));

  for (const withHistory of [true, false]) {
    await assert.rejects(admit(blocked, withHistory), /Invalid locked contract requires human review.*The exact gate requires a human decision/);
  }
  assert.deepEqual(approvals, []);
  assert.equal((await admit(baseline, true))?.revision, revision);
  assert.equal(approvals.length, 1);
});

test('a dry run on an unpinned Mission appends no review-entry assignment (TASK-2887.02)', async () => {
  const slug = 'task-preview-unpinned';
  const revision = '9'.repeat(40);
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const mission = fixtureMission(slug, { status: 'review', review: approvedReview(slug) });
  const rows: OperationalHistoryEntry[] = [];
  const history = new OperationalHistoryService({
    findAll: async () => rows,
    findByType: async type => rows.filter(row => row.eventType === type),
    findByTypeForMission: async type => rows.filter(row => row.eventType === type),
    append: async row => { rows.push(row); },
    appendIdempotent: async row => { rows.push(row); return true; },
    clear: async () => { rows.length = 0; },
  });
  const factory = (): ReviewStartPolicyPorts => ({
    configuration: { artifact: 'synthetic.json' }, repositoryId: mission.repositoryId, targetBranch: 'main', operationId: null,
    loadPolicy: () => ({ kind: 'artifact', hash: 'synthetic-hash', artifact: parsed.artifact }),
    readHistory: async () => ({ ok: true, entries: [], record: verificationHistoryRecord([]), tests: 'unobserved' }),
    identity: { branchHead: () => revision, changeIdentity: () => revision, onlyBookkeepingSince: () => false },
    writer: history,
    readOutcomeFacts: async () => ({ review: null, runs: [] }),
    diagnostic: failure => { throw new Error(failure.message); },
  });
  const ports = stubIntegrateWorkflowPorts({
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, commit: revision }),
      approvalCoverage: () => ({ kind: 'covers', round: 1, approvedRevision: changeRevision(revision) }),
      loadPhaseGates: () => gates,
      readGateRun: () => null,
    },
    landing: { createAbort: reason => new Error(reason) },
  });
  await assert.rejects(quiet(() => checkIntegrationVerification(integrationContext({ slug }),
    { kind: 'found', mission, version: missionVersion(1) }, ports, history, factory, { dryRun: true })),
  /needs current .*passing tests.*Next action is tests/);
  assert.deepEqual(rows, [], 'the preview read history and elected no pin');
});

test('integration identifies a dirty candidate before writing approval or starting verification', async () => {
  const slug = 'task-dirty-candidate';
  const detail = 'selected execution root is not finalized (dirty tree): /fixture/mission';
  const loaded = { kind: 'found' as const, version: missionVersion(1), mission: fixtureMission(slug, { status: 'review' }) };
  const ports = stubIntegrateWorkflowPorts({
    gates: { captureFinalIntegrationTree: () => ({ ok: false, error: detail }) },
    landing: { createAbort: reason => new Error(reason) },
  });
  const history = {
    recordIntegrationValidation: async () => assert.fail('dirty candidate recorded validation'),
    loadAllByTypeForMission: async () => assert.fail('dirty candidate looked up approval'),
    recordHumanReviewPass: async () => assert.fail('dirty candidate recorded approval'),
  };
  await assert.rejects(quiet(() => checkIntegrationVerification(integrationContext({ slug }), loaded, ports, history,
    () => assert.fail('dirty candidate invoked policy'), { record: true, dryRun: false })),
  { message: `Cannot read the integration candidate for ${slug}: ${detail}` });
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

test('landing recheck preserves the Mission authority failure after approval (PX-0068.05)', async () => {
  const slug = 'task-approval-recheck';
  const context = integrationContext({ slug });
  const ports = stubIntegrateWorkflowPorts({
    git: { git: () => ({ status: 0, stdout: 'b'.repeat(40), stderr: '' }), sameReviewedChange: () => true },
    gates: { captureFinalIntegrationTree: () => assert.fail('an unreadable Mission cannot reach Git or gate checks') },
    landing: { createAbort: reason => new Error(reason) },
  });
  const recheck = (loaded: MissionLoadResult) => quiet(() =>
    recheckIntegrationAfterApproval(context, { revision: 'a'.repeat(40) }, ports,
      integrationServices({ store: { load: async () => loaded } })));

  await assert.rejects(recheck({ kind: 'unavailable', reason: 'review rows could not be decoded' }),
    /Mission store unavailable.*review rows could not be decoded/);
  await assert.rejects(recheck({ kind: 'missing' }), /Mission task-approval-recheck not found in SQLite/);
});

test('gate step executes the complete selected plan through the live runner (PX-0031)', async () => {
  const { step, request, observations } = await fixture(receipt());
  assert.equal(await quiet(() => step.runRequiredLocalGates(request)), 'passed');
  assert.equal(observations().runnerDryRun, false);
  assert.equal(observations().targetBranch, request.context.baseBranch);
});

test('repair of a carried approval records the repaired head and retains the earlier marker (TASK-2879)', async () => {
  const slug = 'px-dry-run';
  const tested = 'a'.repeat(40), waypoint = 'b'.repeat(40), repaired = 'e'.repeat(40);
  const approved = approvedReview(slug);
  const round = currentReviewRound(approved);
  assert.equal(round.decision?.kind, 'approved');
  const judged = changeRevision('c'.repeat(40));
  const reviewed = { ...approved, rounds: replaceCurrentRound(approved, { ...round, subject: { ...round.subject, revision: judged },
    decision: { ...round.decision, revision: judged } }) };
  const before = recordApprovalSuperseded(reviewed, { supersededAt: '2026-11-27T13:27:10Z', supersedingRevision: waypoint, recordedBy: 'px rebase' });
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', review: before }));
  const missionServices = integrationServices({ store, lifecycle: new MissionLifecycleService(store) });
  const ports = stubIntegrateWorkflowPorts({ gates: {
    resolveIntegrationVerificationWorktree: () => '/fixture/mission',
    approvalCoverage: (_checkout, review, revision) => missionApprovalCoverage(review, {
      branchHead: () => repaired, changeIdentity: () => null,
      completedRebaseCovers: (_from, to, _branch, through) => to === tested && through === waypoint,
    }, revision),
    invalidateApproval: async input => {
      assert.equal(input.approvedRevision, judged);
      return { ok: true, dismissed: [], errors: [] };
    },
  } });
  await closeApprovedTestsRepair(ports, missionServices, missionExecutionContext({ missionId: slug }), false, {
    round: round.number, testedRevision: tested, failedGate: { ...gates[0], exitCode: 1, diagnostics: 'unit defect' },
  }, repaired);
  const [withdrawn, successor] = store.mission().review!.rounds;
  assert.equal(successor?.subject.revision, repaired);
  assert.equal(withdrawn.decision?.kind, 'approved');
  assert.equal(withdrawn.decision.revocation?.cause?.kind, 'stale-approval');
  assert.equal(withdrawn.decision.supersession?.supersedingRevision, repaired);
  assert.equal(withdrawn.decision.priorSupersessions?.[0]?.supersedingRevision, waypoint);
});

test('an aggregate red receipt records every failed gate before returning the verdict (px-0050.01)', async () => {
  const unit = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  const types = { ...gates[1], exitCode: 2, stdout: '', stderr: 'type defect' };
  const { step, request, observations } = await fixture(receipt({ ok: false, failedGate: unit, failures: [unit, types], outcomes: [unit, types], error: 'two failed' }));
  assert.equal(await quiet(() => step.runRequiredLocalGates(request)), 'failed');
  assert.deepEqual((observations().unsuccessful[0] as { hooks: string[]; failed: boolean }).hooks, ['unit', 'types']);
  assert.equal((observations().unsuccessful[0] as { failed: boolean }).failed, true);
});

for (const [scenario, result] of [
  ['partial', receipt({ executed: 1, outcomes: [{ ...gates[0], exitCode: 0, stdout: '', stderr: '' }] })],
  ['malformed', { ok: true }],
] as const) {
  test(`gate step rejects ${scenario} execution without repair or landing (PX-0031)`, async () => {
    const { step, request, observations } = await fixture(result);
    await assert.rejects(quiet(() => step.runRequiredLocalGates(request)), { name: 'IntegrationAbort' });
    assert.equal(observations().runnerDryRun, false);
    assert.equal(observations().unsuccessful.length, 1);
  });
}

test('gate step accepts a complete green receipt when optional reusable proof is unavailable (PX-0031)', async () => {
  const { step, request, observations } = await fixture(receipt({ proofReusable: false }));
  assert.equal(await quiet(() => step.runRequiredLocalGates(request)), 'passed');
  assert.deepEqual(observations().unsuccessful, [], 'a green execution must not create failed validation history');
});

test('gate step passes a skipped empty plan instead of aborting (TASK-2889)', async () => {
  const { step, request } = await fixture(receipt({ executed: 0, skipped: true, gates: [], outcomes: [] }), [], { required: false });
  assert.equal(await quiet(() => step.runRequiredLocalGates(request)), 'passed');
});

test('a repository with no integration gates records an explicit empty pass (TASK-2889)', async () => {
  const { step, request, observations } = await fixture(receipt({ executed: 0, skipped: true, gates: [], outcomes: [] }), [], { required: false });
  assert.equal(await quiet(() => step.runRequiredLocalGates(request)), 'passed');
  assert.deepEqual(observations().emptyPasses, ['/fixture/mission'], 'the empty pass is recorded directly, not through the executor');
  assert.equal(observations().runnerDryRun, undefined, 'the empty plan never reaches the gate executor');
  assert.deepEqual(observations().unsuccessful, [], 'a no-gates pass is not failed validation history');
});

// ── Tests action in the review step (TASK-2859.14) ─────────────────────────
// The executor drives the real gate-step owner above; rebase, gate runner and
// gate-result persistence are the recorded boundaries each case asserts against.

type GateRunRecord = NonNullable<ReturnType<NonNullable<IntegrateWorkflowPorts['gates']['readGateRun']>>>;
const HEAD = 'c'.repeat(40);
const plan = gates.map(({ key, command }) => ({ key, command }));
const passedRun = (gateRunId: string | null, revision = HEAD, ran = plan): GateRunRecord => ({ gateRunId, revision, status: 'passed',
  current: true, carried: null, gates: ran, outcomes: ran.map(gate => ({ ...gate, exitCode: 0, result: 'passed' as const })) });

async function testsAction(options: { status?: Mission['status']; review?: Mission['review']; result?: IntegrationGateRunResult;
  previous?: GateRunRecord | null; claim?: boolean; holder?: string; stillSelected?: (_revision: string) => Promise<boolean>; rebase?: () => void;
  redUnreadable?: boolean; results?: IntegrationGateRunResult[]; validationWriteFails?: boolean; configured?: typeof gates;
  preparedRevision?: string; approvedHead?: string; rebasedHead?: string; store?: ReturnType<typeof inMemoryTransitionStore> } = {}) {
  const slug = 'px-tests-action';
  const calls: string[] = [];
  const mission = fixtureMission(slug, { repositoryId: repositoryId('test-repo'), status: options.status ?? 'review',
    review: options.review === undefined ? pendingReview(slug) : options.review, checkpoints: [] });
  let record: GateRunRecord | null = options.previous ?? null;
  let head = HEAD;
  const received: { runner?: Parameters<IntegrateWorkflowPorts['gates']['runPhaseGates']>[1]; rebase?: unknown } = {};
  const unsuccessful: unknown[] = [];
  const services = integrationServices({
    store: options.store ?? { load: async id => ({ kind: 'found', mission: { ...mission, id }, version: missionVersion(1) }) },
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
      loadRequirePreIntegration: () => false,
      recordEmptyIntegrationPass: () => {
        record = { gateRunId: `run-${++runs}`, revision: head, status: 'passed', current: true, carried: null,
          gates: [], outcomes: [], note: NO_INTEGRATION_GATES_NOTE,
          ...(options.store ? { startedAt: new Date(Date.now() + 1000).toISOString(), finishedAt: new Date(Date.now() + 1000).toISOString() } : {}) };
        return true;
      },
      runPhaseGates: async (_phase, runnerOptions) => {
        calls.push('gates');
        received.runner = runnerOptions;
        const result = options.results?.shift() ?? options.result ?? receipt();
        const configured = options.configured ?? gates;
        const gatePlan = configured.length === 0 ? [] : plan;
        const status = result.cancelled ? 'cancelled' : result.ok ? 'passed' : 'failed';
        // The single writer persists the outcomes the runner settled, with the run's input-identity currency.
        // A skipped phase settles nothing: the empty-plan pass is recorded by the gate step itself.
        if (!result.skipped) {
          record = options.redUnreadable && status === 'failed' ? null : { gateRunId: `run-${++runs}`, revision: head, status,
            current: true, carried: null, gates: gatePlan,
            ...(options.store ? { startedAt: new Date(Date.now() + 1000).toISOString(), finishedAt: new Date(Date.now() + 1000).toISOString() } : {}),
            outcomes: (result.outcomes ?? []).map(outcome => ({ key: outcome.key, command: outcome.command, exitCode: outcome.exitCode ?? null,
              ...(outcome.stderr ? { diagnostics: outcome.stderr } : {}) })) };
        }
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
    preparedRevision: options.preparedRevision }));
  return { run, calls, received, unsuccessful, executionContext, mission: () => mission, ports };
}

test('tests certify matching checkpoints independently and recover a recorded pass without another run (TASK-2880)', async () => {
  const slug = 'px-tests-action';
  const mission = fixtureMission(slug, { status: 'review', review: pendingReview(slug), reviewPreparationPending: true,
    brief: { goal: 'Goal', why: 'Why', scope: 'Scope', outOfScope: [] }, successCriteria: ['criterion'] });
  const store = inMemoryTransitionStore(mission);
  const repairs = new RepairCheckpointService(store);
  const failing = plan.map(gate => ({ ...gate, exitCode: 1 }));
  const refs = await repairs.openTestsRepair(slug, '/fixture/mission', 'a'.repeat(40), {
    kind: 'ready', runId: 'original-red', brief: 'two failures', failedGate: failing[0], failedGates: failing,
  });
  await assert.rejects(repairs.completeTestsRepair(slug, 'original-red', HEAD), /Record fix evidence/);
  for (const { name } of refs) {
    const result = await new MissionCheckpointService(store).record({ missionId: mission.id, operationId: `record-${name}`,
      capabilities: new Set(['checkpoint:record']), checkpoint: { missionId: mission.id, name,
        goalCheck: [{ criterion: 'criterion', evidence: 'repaired assertion' }], nextActionText: 'return to verification' } });
    assert.equal(result.status, 'completed', result.error?.message ?? 'record fix evidence');
  }
  await repairs.completeTestsRepair(slug, 'original-red', HEAD);
  const bad = { ...passedGateOutcomes[1], exitCode: 7, stderr: 'still failing' };
  const first = await testsAction({ store, result: receipt({ ok: false, error: 'still failing', failedGate: bad,
    outcomes: [passedGateOutcomes[0], bad] }) });
  const partial = await first.run();
  assert.ok(partial.kind === 'completed' && partial.verdict === 'failed');
  assert.equal(partial.evidence.gateRunId, 'run-2');
  const firstProof = verifiedPolicyTestsReceipt(store.mission().checkpoints[1]);
  assert.equal(firstProof?.execution.id, 'run-2');
  assert.equal(store.mission().checkpoints[2].repair?.verified, false);

  const startedAt = new Date(Date.now() + 2000).toISOString();
  const recorded = { ...passedRun('recorded-green'), startedAt, finishedAt: startedAt };
  const carried = await testsAction({ store, previous: { ...recorded, outcomes: recorded.outcomes.map((outcome, index) =>
    index === 1 ? { ...outcome, reusedFrom: { gateRunId: 'earlier-run', revision: HEAD, result: 'passed' } } : outcome) },
    result: receipt({ ok: false, error: 'still failing', failedGate: bad, outcomes: [passedGateOutcomes[0], bad] }) });
  const fresh = await carried.run();
  assert.ok(fresh.kind === 'completed' && fresh.verdict === 'failed', 'a reused pass cannot certify another outstanding repair (TASK-2883.03)');
  assert.deepEqual(carried.calls, ['rebase', 'gates', 'release']);
  assert.equal(store.mission().checkpoints[2].repair?.verified, false);
  const restarted = await testsAction({ store, previous: { ...passedRun('recorded-green'), startedAt, finishedAt: startedAt } });
  const green = await restarted.run();
  assert.ok(green.kind === 'completed' && green.verdict === 'passed' && green.recorded);
  assert.deepEqual(restarted.calls, ['rebase', 'release']);
  assert.deepEqual(verifiedPolicyTestsReceipt(store.mission().checkpoints[1]), firstProof);
  const secondProof = verifiedPolicyTestsReceipt(store.mission().checkpoints[2]);
  assert.equal(secondProof?.execution.id, 'recorded-green');
  assert.equal(secondProof?.verifiedOccurrence.checkpoint, refs[1].name);
  assert.deepEqual(await repairs.openTestsRepair(slug, '/fixture/mission', 'a'.repeat(40), {
    kind: 'ready', runId: 'original-red', brief: 'replayed failure', failedGate: failing[0], failedGates: failing,
  }), [], 'a replay cannot open another repair for the settled run');
  assert.deepEqual(verifiedPolicyTestsReceipt(store.mission().checkpoints[1]), firstProof);
});

test('a concurrent or mismatched integration receipt leaves the open repair visible (px-0095.04)', async () => {
  const slug = 'px-tests-action';
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review: pendingReview(slug),
    brief: { goal: 'Goal', why: 'Why', scope: 'Scope', outOfScope: [] }, successCriteria: ['criterion'] }));
  const repairs = new RepairCheckpointService(store);
  const failedGate = { ...plan[0], exitCode: 1 };
  const [owed] = await repairs.openTestsRepair(slug, '/fixture/mission', 'a'.repeat(40), {
    kind: 'ready', runId: 'owed-red', brief: 'failure', failedGate, failedGates: [failedGate],
  });
  const at = new Date().toISOString();
  const samePlanButUnrelated = { ...passedRun('not-the-repair'), startedAt: at, finishedAt: at };
  const refused = await testsAction({ store, previous: samePlanButUnrelated, claim: false });
  const concurrent = await refused.run();
  assert.equal(concurrent.kind === 'human-handoff' && concurrent.reason, 'concurrent-entry');
  assert.deepEqual(refused.calls, []);
  const restarted = await testsAction({ store, previous: samePlanButUnrelated });
  const outcome = await restarted.run();
  assert.equal(outcome.kind === 'human-handoff' && outcome.reason, 'unsettled-test-repair');
  assert.match(outcome.kind === 'human-handoff' ? outcome.detail : '', new RegExp(owed.name));
  assert.deepEqual(restarted.calls, ['rebase', 'release']);
  assert.equal(store.mission().checkpoints.at(-1)?.repair?.verified, false);
});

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
    assert.deepEqual(outcome, { kind: 'completed', verdict: 'passed', recorded: false,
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

test('the review tests action completes a no-gates repository as a recorded pass with a no-gates note (TASK-2889)', async () => {
  const fixture = await testsAction({ configured: [],
    result: receipt({ executed: 0, skipped: true, gates: [], outcomes: [] }) });
  const outcome = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'release'], 'the empty plan skips the gate executor entirely');
  assert.deepEqual(outcome, { kind: 'completed', verdict: 'passed', recorded: false,
    evidence: { gateRunId: 'run-2', revision: HEAD, outcomes: [], note: NO_INTEGRATION_GATES_NOTE } });
});

test('a recorded no-gates pass is reused on the next review tests action (TASK-2889)', async () => {
  const emptyPass = { gateRunId: 'no-gates-run', revision: HEAD, status: 'passed' as const, current: true, carried: null,
    gates: [], outcomes: [], note: NO_INTEGRATION_GATES_NOTE };
  const fixture = await testsAction({ configured: [], previous: emptyPass });
  const outcome = await fixture.run();
  assert.deepEqual(fixture.calls, ['rebase', 'release'], 'the empty plan receipt already covers the tested head');
  assert.equal(outcome.kind === 'completed' && outcome.recorded, true);
  assert.equal(outcome.kind === 'completed' && outcome.evidence.note, NO_INTEGRATION_GATES_NOTE);
});

test('a prepared concurrent revision runs gates without rebasing the reviewer worktree (TASK-2867.08)', async () => {
  const fixture = await testsAction({ preparedRevision: HEAD });
  const outcome = await fixture.run();
  assert.equal(outcome.kind === 'completed' && outcome.verdict, 'passed');
  assert.deepEqual(fixture.calls, ['gates', 'release'], 'the pinned review head is verified in place and never rewritten');
});

test('the tests executor consults policy before a gate run and returns the settled red evidence (TASK-2872.01)', async () => {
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
    writer: { recordReviewStartDecision: async () => true, readReviewEntryPin: async () => null, resolveReviewEntryPin: async input => reviewEntryPin(input),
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
    evidence: { gateRunId: 'run-2', revision: HEAD, outcomes: [{ ...plan[0], exitCode: 7, diagnostics: 'synthetic flake' }] } });
  assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release']);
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

test('the review tests executor settles a whole red run before repair (TASK-2877.01)', async () => {
  const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
  const result = receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' });
  const recorded = await testsAction({ result });
  const red = await recorded.run();
  assert.ok(red.kind === 'completed' && red.verdict === 'failed');
  assert.equal(red.evidence?.gateRunId, 'run-2');
  assert.deepEqual(recorded.calls, ['rebase', 'gates', 'release']);
  const unreadable = await testsAction({ result, redUnreadable: true });
  assert.equal((await unreadable.run() as { reason?: string }).reason, 'gate-evidence-unavailable');
  assert.deepEqual(unreadable.calls, ['rebase', 'gates', 'release']);
});

for (const [name, previous] of [
  ['failed', { ...passedRun('run-1'), status: 'failed' as const, outcomes: [{ ...plan[0], exitCode: 7 }] }],
  ['cancelled', { ...passedRun('run-1'), status: 'cancelled' as const, outcomes: [{ ...plan[0], exitCode: null }] }],
  ['running', { ...passedRun('run-1'), status: 'running' as const, outcomes: [] }],
  ['partial-plan', passedRun('run-1', HEAD, [plan[0]])],
  ['other-plan', passedRun('run-1', HEAD, plan.map(gate => ({ ...gate, command: `${gate.command} --changed` })))],
  ['unidentified', passedRun(null)],
  ['non-current', { ...passedRun('run-1'), current: false }],
  ['duplicated-outcome', { ...passedRun('run-1'), outcomes: [...passedRun('run-1').outcomes, passedRun('run-1').outcomes[0]!] }],
] as const) {
  test(`a ${name} receipt forces fresh tests on the same or equivalent candidate (TASK-2859.14, TASK-2883.02)`, async () => {
    const failedGate = { ...gates[0], exitCode: 7, stdout: '', stderr: 'unit defect' };
    for (const prior of [previous, { ...previous, revision: 'e'.repeat(40) }]) {
      const fixture = await testsAction({ previous: prior,
        result: receipt({ ok: false, executed: 1, failedGate, outcomes: [failedGate], error: 'red gate' }) });
      const outcome = await fixture.run();
      assert.deepEqual(fixture.calls, ['rebase', 'gates', 'release'], 'the selected gate run returns to the policy');
      assert.equal(outcome.kind === 'completed' && outcome.verdict, 'failed');
      assert.equal(outcome.kind === 'completed' && outcome.recorded, false);
    }
  });
}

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
