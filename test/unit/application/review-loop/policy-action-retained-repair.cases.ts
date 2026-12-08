import { evidenceOutcomes } from '../../../../src/adapters/config/phase-gate-outcomes.js';
import { repairedCandidateFixture } from '../../../helpers/completed-repair-review.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPolicyArtifactLoader } from '../../../../src/adapters/config/verification-policy.js';
import { createIntegrationGateStep } from '../../../../src/application/integrate/gates.js';
import { reconcileTestRepairCheckpoints, resumeTestsRepairHandoffs } from '../../../../src/application/integrate/test-repair-checkpoints.js';
import { createTestsActionExecutor, readRetainedTestsFailure } from '../../../../src/application/integrate/tests-action.js';
import { MissionCheckpointService } from '../../../../src/application/mission-checkpoint-service.js';
import { evaluateMissionEvidence } from '../../../../src/application/mission-evidence-readiness.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import type { IntegrationGateRunRecord } from '../../../../src/application/ports/integrate-workflow.js';
import type { PolicyActionPort } from '../../../../src/application/ports/verification-policy.js';
import { RepairCheckpointService } from '../../../../src/application/repair-checkpoint-service.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { beginReviewPreparation } from '../../../../src/application/review-submission-service.js';
import { adaptVerificationHistory } from '../../../../src/application/verification-policy/history-adapter.js';
import type { PolicyActionName } from '../../../../src/application/verification-policy/policy-artifact.js';
import { reviewEntryPin, selectPolicyAction } from '../../../../src/application/verification-policy/review-start-decision.js';
import type { SettledTestsRun } from '../../../../src/application/verification-policy/review-start-outcome.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { bindReviewPersistence } from '../../../../src/adapters/review/review-persistence.js';
import { POLL_TIMEOUT } from '../../../../src/application/ports/review-round.js';
import { applyReviewStateToReview, reviewStateDataFrom } from '../../../../src/adapters/review/review-state-mapping.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { failureReason } from '../../../../src/domain/failure-reason.js';
import { repairOccurrence, verifiedPolicyTestsReceipt, verifiedRepairReceipt } from '../../../../src/domain/repair-coverage.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, currentReviewRound, replaceCurrentRound, resumeReview } from '../../../../src/domain/review.js';
import { integrationContext } from '../../../fixtures/integration-context.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { integrationServices } from '../../../helpers/stub-integration-services.js';
import { stubIntegrateWorkflowPorts } from '../../../helpers/stub-integrate-workflow-ports.js';
import { gate as gateEvidence } from '../verification-policy/history-adapter.fixture.js';

const slug = 'task-policy-undecided';
const worktree = '/fixture/mission';
const failedHead = 'a'.repeat(40);
const repairedHead = 'b'.repeat(40);
const rebasedHead = 'd'.repeat(40);
const rebasedFailure = 'e'.repeat(40);
const evidencePath = 'test/unit/application/review-loop/policy-action-retained-repair.cases.ts';
const defaultGates = [
  { key: 'unit', command: 'npm test', order: 0 },
  { key: 'workflow', command: 'npm run test:lifecycle', order: 1 },
];
const gateCommands = defaultGates.map(gate => gate.command);

function policyRepairFixture({ incomplete = false, omittedGate, leaveHeadUnchanged = false, approved = false, gates = defaultGates, firstResponse, approvedRecheck, passingAfterSubmission = true }:
  { incomplete?: boolean; omittedGate?: string; leaveHeadUnchanged?: boolean; approved?: boolean; gates?: typeof defaultGates;
    firstResponse?: 'missing' | 'incomplete' | 'superseded' | 'infrastructure' | 'timeout';
    approvedRecheck?: 'corrected' | 'stale-run' | 'stale-approval'; passingAfterSubmission?: boolean } = {}) {
  const pending = pendingReview(slug);
  const review = approved ? applyReviewerCommand(pending, { type: 'approve', revision: changeRevision(failedHead),
    decidedAt: '2026-08-04T10:30:00Z', comment: null, source: { kind: 'local' } }) : pending;
  const initial = fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'),
    review, brief: { goal: 'Goal', why: 'Why', scope: 'Scope', outOfScope: [] },
    successCriteria: ['criterion'], completedSuccessCriteria: [0] });
  const implementation = { ...initial.checkpoints[0], goalCheck: [{ criterion: 'criterion', evidence: evidencePath }] };
  const checkpoints = incomplete ? [implementation, { ...implementation, name: 'CP-2', goalCheck: [] }] : [implementation];
  const store = inMemoryTransitionStore({ ...initial, checkpoints });
  const lifecycle = new MissionLifecycleService(store);
  const repairs = new RepairCheckpointService(store);
  const { consumeImplementerArtifacts } = bindReviewPersistence(store);
  let time = Date.now();
  const timestamp = () => new Date(time = Math.max(time + 1, Date.now() + 1)).toISOString();
  const testRepairs = () => store.mission().checkpoints.filter(cp => cp.repair?.testsAction);
  const commandTrace: string[] = [];
  const order: string[] = [];
  const blocked: string[] = [];
  let head = failedHead;
  let failedKeys = gates.map(gate => gate.key);
  let savedRun: IntegrationGateRunRecord | null = null;
  let runNumber = 0;
  let nextRebasedHead: string | null = null;
  const testsRuns: SettledTestsRun[] = [];
  const rewrites = new Map<string, string>();
  const context = integrationContext({ slug, missionWorktree: worktree });
  const services = integrationServices({ store, lifecycle });
  const integration = stubIntegrateWorkflowPorts({
    process: { cwd: () => worktree, claimIntegration: async () => async () => {} },
    git: {
      git: args => ({ status: args.at(-2) === failedHead && args.at(-1) === repairedHead ? 0 : 1, stdout: '', stderr: '' }),
      rebasedCommitInCandidate: (checkout, from, to) => checkout === worktree ? rewrites.get(`${from}:${to}`) ?? null : null,
    },
    gates: {
      captureFinalIntegrationTree: () => ({ ok: true, rootDir: worktree, commit: head, tree: 'c'.repeat(40) }),
      resolveIntegrationVerificationWorktree: () => worktree,
      loadPhaseGates: () => gates,
      loadRequirePreIntegration: () => false,
      readGateResult: () => savedRun,
      readGateRun: () => savedRun,
      runPhaseGates: async (_phase, { gates: commands, checkoutPath, retainedFailedRunId }) => {
        assert.equal(checkoutPath, worktree);
        assert.deepEqual(commands, gates);
        if (retainedFailedRunId) { order.push(`recheck:${retainedFailedRunId}`); }
        const outcomes = gates.map(gate => {
          commandTrace.push(gate.command);
          const failed = failedKeys.includes(gate.key);
          return { ...gate, exitCode: failed ? 1 : 0, stdout: '', stderr: failed ? `retained failed case: ${gate.key}` : '' };
        });
        const failures = outcomes.filter(outcome => outcome.exitCode !== 0);
        const ok = failures.length === 0;
        const startedAt = timestamp();
        savedRun = { gateRunId: `run-${++runNumber}`, revision: head, status: ok ? 'passed' : 'failed',
          current: true, carried: null, gates, startedAt, finishedAt: startedAt,
          outcomes: outcomes.map(({ key, command, exitCode, stderr }) => ({ key, command, exitCode, diagnostics: stderr })) };
        testsRuns.push({ id: savedRun.gateRunId!, changeIdentity: head,
          startedAt: Date.parse(startedAt), settledAt: Date.parse(startedAt), passed: ok });
        order.push(`settled:${savedRun.gateRunId}`);
        return { ok, phase: 'integration', gates, executed: gates.length, proofReusable: true,
          outcomes, failures, failedGate: failures[0] ?? null };
      },
    },
  });
  const gateStep = createIntegrationGateStep(integration);
  const executor = createTestsActionExecutor(integration, {
    buildIntegrationContext: async () => context,
    runIntegrationRebase: async () => {
      if (nextRebasedHead) { head = nextRebasedHead; nextRebasedHead = null; }
    },
    runRequiredLocalGates: request => gateStep.runRequiredLocalGates(request),
  });
  const gateWriter = () => gateStep.runRequiredLocalGates({
    slug, context, missionServices: services, realAgent: null, realAgentModel: null,
  });
  const evidenceFileSystem = { existsSync: (file: string) => file === `${worktree}/${evidencePath}`,
    readText: () => '', listEntries: () => [], listNames: () => [] };
  const checkpointService = new MissionCheckpointService(store, { fileSystem: evidenceFileSystem, rootFor: () => worktree }, timestamp);

  async function prepareReview() {
    await beginReviewPreparation(slug, { store, lifecycle });
    const mission = store.mission();
    const readiness = evaluateMissionEvidence({ draftedInDb: true, checkpoints: mission.checkpoints,
      gates: mission.declaredGates!, successCriteria: mission.successCriteria!, completedSuccessCriteria: mission.completedSuccessCriteria!,
      review: mission.review }, evidenceFileSystem, worktree);
    if (!readiness.ready) {
      blocked.push(...readiness.findings.map(finding => finding.message));
      return { gatekeeperPushedBack: true };
    }
    const review = mission.review!, round = currentReviewRound(review);
    assert.equal(mission.reviewPreparationPending, true);
    assert.equal(round.decision, null);
    const submitted = await lifecycle.transition({ operationId: 'prepare-repaired-candidate', missionId: mission.id,
      capabilities: new Set(['mission:transition']), actor: 'claude', occurredAt: round.startedAt,
      command: { type: 'submit-for-review', gatesPassed: true, preparedRevision: changeRevision(head),
        reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({ eligible: [round.reviewer], strategy: 'random' }),
        review: { ...review, rounds: replaceCurrentRound(review, { ...round, disposition: null,
          subject: { ...round.subject, revision: changeRevision(head) } }) } } });
    assert.equal(submitted.status, 'completed', submitted.error?.message ?? 'submit the prepared candidate');
    order.push(`prepared:${head}`);
    return { ok: true };
  }

  async function runWithSelection(select: PolicyActionPort['select']) {
    let responses = 0;
    let implementerLaunches = 0;
    const launchAuthority = () => {
      const { review, status, assignee } = store.mission();
      const { number, disposition, decision, implementer } = currentReviewRound(review!);
      return { status, assignee, number, disposition, decision, implementer, repairs: testRepairs().map(repairOccurrence) };
    };
    let authority: ReturnType<typeof launchAuthority>;
    const fake = fakeReviewLoopPorts({
      slug, worktree, missionStore: store, lifecycle,
      stateport: {
        read: async () => ReviewState.from(slug, reviewStateDataFrom(store.mission().review!)),
        persist: async state => {
          const mission = store.mission();
          await store.save({ ...mission, review: applyReviewStateToReview(mission.review!, (state as ReviewState).toJSON()) });
        },
        recordApproval: async (_, facts) => {
          const mission = store.mission();
          await store.save({ ...mission, review: applyReviewerCommand(mission.review!, {
            type: 'approve', decidedAt: facts?.decidedAt ?? new Date().toISOString(), comment: null, source: { kind: 'local' },
          }) });
          return 'recorded';
        },
      },
      reviewPreparation: { reviewPreparation: prepareReview },
      ...(firstResponse === 'timeout' ? { provider: { pollDisposition: async () => POLL_TIMEOUT } } : {}),
      policyActions: {
        select: async facts => {
          const selection = await select(facts);
          order.push(`select:${selection.action}:${facts.revision}`);
          return selection;
        },
        runTests: (stillSelected, { retainedFailedRunId } = {}) => executor.runTestsAction({
          slug, executionContext: context.executionContext, missionServicesFn: async () => services, stillSelected, retainedFailedRunId,
        }),
        retainedTestsFailure: revision => readRetainedTestsFailure(integration.gates, worktree, revision),
        openTestsRepair: (failure, revision) => repairs.openTestsRepair(slug, worktree, revision, failure),
        completeTestsRepair: (runId, revision) => repairs.completeTestsRepair(slug, runId, revision),
        validateTestsRepair: (runId, revision) => repairs.validateTestsRepair(slug, runId, revision),
        completeApprovedTestsRepair: async () => assert.fail('an unchanged recovery must preserve approval'),
        reconcileTestsCheckpoints: async () => {
          const candidate = { checkout: worktree, revision: head, target: 'main' };
          await resumeTestsRepairHandoffs(store, slug, integration.git, candidate);
          await reconcileTestRepairCheckpoints(store, slug, integration, candidate, savedRun);
        },
        rebaseInProgress: () => false,
      },
      agents: { launch: async launch => {
        if (launch.role === 'implementer') {
          implementerLaunches++;
          assert.equal(head, launch.recovery && !leaveHeadUnchanged ? repairedHead : failedHead);
          const commands = gates.map(gate => gate.command);
          assert.deepEqual(commandTrace, approved ? [...commands, ...commands] : commands);
          const prompt = launch.prompt?.jointRepair ?? '';
          const repairsToRecord = testRepairs();
          if (launch.recovery) { assert.deepEqual(launchAuthority(), authority); }
          else { authority = launchAuthority(); }
          assert.deepEqual(repairsToRecord.map(cp => cp.repair?.gateKey), gates.map(gate => gate.key));
          for (const { name, repair } of repairsToRecord) {
            assert.ok(prompt.includes(`${name} — ${repair!.gateKey}`));
            assert.ok(prompt.includes(`retained failed case: ${repair!.gateKey}`));
            if (!launch.recovery || approvedRecheck === 'corrected' && repair!.gateKey === omittedGate) {
              const invalid = !launch.recovery && repair!.gateKey === omittedGate;
              const recorded = await record(name, invalid ? 'invalid-reference' : evidencePath);
              assert.equal(recorded.status, invalid ? 'failed' : 'completed', recorded.error?.message ?? "record repair evidence");
            }
          }
          order.push('implementer');
          // The Git boundary sees a new committed revision after the stubbed implementer returns.
          if (!leaveHeadUnchanged) { head = repairedHead; }
          if (approvedRecheck && passingAfterSubmission) { failedKeys = []; }
          if (approvedRecheck === 'stale-run') { savedRun = { ...savedRun!, gateRunId: 'replacement-run' }; }
          if (!launch.recovery && firstResponse === 'superseded') {
            const mission = store.mission(), review = mission.review!, round = currentReviewRound(review);
            await store.save({ ...mission, review: { ...review, rounds: replaceCurrentRound(review, {
              ...round, subject: { ...round.subject, revision: changeRevision(rebasedHead) },
            }) } });
          }
        } else {
          order.push(`reviewer:${currentReviewRound(store.mission().review!).subject.revision}`);
        }
        const waiting = firstResponse === 'timeout' && launch.role === 'implementer' && !launch.recovery;
        return { agent: launch.agent, result: { status: waiting ? null : 0 } };
      } },
      artifacts: {
        consumeImplementer: async (implementer, _state, selectedResponse) => {
          if (firstResponse === 'timeout' && implementerLaunches === 1) { return { consumed: false }; }
          if (approvedRecheck || ++responses === 1) {
            if (firstResponse === 'missing') { return { consumed: false }; }
            if (firstResponse === 'infrastructure') {
              return { consumed: true, ok: false, diagnostic: 'Operator database unavailable',
                failureReason: failureReason('infrastructure', 'review-preparation') };
            }
            if (firstResponse === 'incomplete' || firstResponse === 'timeout' || approvedRecheck) {
              return consumeImplementerArtifacts(slug, implementer, { executionContext: context.executionContext,
                selectedResponse, providerEnabled: false, headRevisionFn: () => head, deleteArtifactFn: () => {},
                readArtifactFn: () => JSON.stringify({ actor: implementer, revision: head,
                  output: { items: [{ findingId: firstResponse === 'incomplete' ? 'OTHER' : 'TESTS', kind: 'fixed' }],
                    evidence: ['Checked retained test evidence'], disposition: 'CHANGES_MADE' } }),
              });
            }
          }
          return { consumed: true, ok: true, disposition: 'CHANGES_MADE' };
        },
        consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }),
      },
      preReview: { head: () => head, ...(approvedRecheck === 'stale-approval' ? {
        approvalCoverage: () => order.includes('implementer') ? { kind: 'stale' as const, round: 1,
          approvedRevision: changeRevision(failedHead), landedRevision: changeRevision(rebasedHead), recorded: null } : null,
      } : {}) },
    });
    await runReviewLoop({ slug, isContinue: true, actionLimit: 20 }, fake.ports);
    return fake;
  }

  const run = (...choices: Array<PolicyActionName | null>) => runWithSelection(async () => {
    const action = choices.shift();
    assert.notEqual(action, undefined, 'the scripted policy received an unexpected selection');
    return { action: action!, failure: null };
  });

  function runWithShippedPolicy() {
    const configuration = { artifact: 'config/verification-policy/time-policy.json' };
    const loadPolicy = createPolicyArtifactLoader(process.cwd(), configuration);
    const scope = { repositoryId: initial.repositoryId, missionId: initial.id };
    const identity = { branchHead: () => head, changeIdentity: (revision: string) => revision };
    return runWithSelection(facts => selectPolicyAction(facts, {
      configuration, repositoryId: scope.repositoryId, targetBranch: 'main', operationId: null, loadPolicy, identity,
      readHistory: async () => {
        const mission = store.mission();
        const evidence = savedRun && gateEvidence(savedRun.status === 'passed' ? 'pass' : 'fail',
          savedRun.revision!, head, savedRun.finishedAt!, savedRun.gateRunId!);
        return adaptVerificationHistory(mission.review, evidence, [], mission.checkpoints, { scope, worktree, identity, testsRuns });
      },
      writer: { readReviewEntryPin: async () => null, resolveReviewEntryPin: async input => reviewEntryPin(input), recordReviewStartDecision: async () => true,
        settleReviewStartOutcomes: async () => 0 },
      readOutcomeFacts: async () => ({ review: null, runs: [] }), diagnostic: () => {},
    }));
  }

  async function record(name: string, evidence = evidencePath) {
    const recorded = await checkpointService.record({ missionId: initial.id, operationId: `record-${name}`,
      capabilities: new Set(['checkpoint:record']), checkpoint: { missionId: initial.id, name,
        goalCheck: [{ criterion: 'criterion', evidence }], nextActionText: 'submit for verification',
      } });
    if (evidence === evidencePath) { assert.equal(recorded.status, 'completed', recorded.error?.message ?? 'record fix evidence'); }
    return recorded;
  }

  return { store, run, runWithShippedPolicy, testRepairs, commandTrace, order, blocked, gateWriter, record,
    moveHead: (revision: string) => { head = revision; },
    rewrite: (original: string, mapped: string, revision = mapped) => { head = revision; rewrites.set(`${original}:${revision}`, mapped); },
    rebaseDuringTests: (original: string, mapped: string) => { nextRebasedHead = mapped; rewrites.set(`${original}:${mapped}`, mapped); },
    failGates: (...keys: string[]) => { failedKeys = keys; } };
}

async function interruptedRepair(incomplete = false) {
  const fixture = policyRepairFixture({ incomplete });
  const first = await fixture.run('tests', 'tests', 'repair-tests', null);
  assert.deepEqual(first.exits, [1], [...fixture.order, ...first.errors, ...first.logs].join('\n'));
  assert.deepEqual(first.launches.map(launch => launch.role), ['implementer']);
  assert.deepEqual(fixture.commandTrace, gateCommands);
  assert.deepEqual(fixture.order.slice(0, 5), [
    `select:tests:${failedHead}`, `select:tests:${failedHead}`, 'settled:run-1',
    `select:repair-tests:${failedHead}`, 'implementer',
  ]);
  assert.deepEqual(fixture.testRepairs().map(cp => [cp.repair?.incidentId, cp.repair?.testsAction?.repairedRevision,
    cp.repair?.evidenceRecorded, cp.repair?.verified]), [['run-1', repairedHead, true, false], ['run-1', repairedHead, true, false]]);
  if (!incomplete) {
    assert.equal(fixture.store.mission().status, 'review');
    assert.deepEqual(fixture.order.slice(5), [`prepared:${repairedHead}`, `select:null:${repairedHead}`]);
    assert.match(first.errors.join('\n'), /POMDP could not select verification/);
  }
  return fixture;
}

test('policy-selected review restarts with both repaired test checkpoints open and runs no integration commands (TASK-2880)', async () => {
  const fixture = await interruptedRepair();
  const before = structuredClone(fixture.testRepairs());
  const restart = await fixture.run('agent', 'agent', 'human');
  assert.deepEqual(restart.exits, [], restart.errors.join('\n'));
  assert.deepEqual(restart.launches.map(launch => launch.role), ['reviewer']);
  assert.ok(fixture.order.includes(`reviewer:${repairedHead}`));
  assert.deepEqual(fixture.commandTrace, gateCommands);
  assert.deepEqual(fixture.testRepairs(), before);
});

test('policy-selected tests after restart certify each passing gate independently (TASK-2880)', async () => {
  const fixture = await interruptedRepair();
  const before = structuredClone(fixture.testRepairs());
  fixture.failGates('workflow');
  const unitRun = await fixture.run('tests', 'tests', null);
  assert.deepEqual(unitRun.exits, [1]);
  assert.deepEqual(unitRun.launches, []);
  assert.deepEqual(fixture.commandTrace, [...gateCommands, ...gateCommands]);
  const [unit, workflow] = structuredClone(fixture.testRepairs());
  const unitProof = verifiedPolicyTestsReceipt(unit);
  assert.equal(verifiedRepairReceipt(unit), undefined, 'a policy gate receipt cannot supply rebound coverage');
  assert.equal(unitProof?.execution.id, 'run-2');
  assert.equal(unitProof?.execution.producer === 'policy-tests-gate-run' && unitProof.execution.gateKey, 'unit');
  assert.equal(unitProof?.command, gateCommands[0]);
  assert.equal(unitProof?.executionRevision, repairedHead);
  assert.deepEqual(unitProof?.verifiedOccurrence, repairOccurrence(before[0]));
  assert.deepEqual(unitProof?.coveredOccurrences, []);
  assert.deepEqual(workflow, before[1], 'a failed sibling remains open for its own pass');

  fixture.failGates('unit');
  const workflowRun = await fixture.run('tests', 'tests', null);
  assert.deepEqual(workflowRun.exits, [1]);
  assert.deepEqual(workflowRun.launches, []);
  assert.deepEqual(fixture.commandTrace, [...gateCommands, ...gateCommands, ...gateCommands]);
  assert.deepEqual(fixture.testRepairs()[0], unit, 'a sibling rerun preserves the original receipt');
  const workflowProof = verifiedPolicyTestsReceipt(fixture.testRepairs()[1]);
  assert.equal(workflowProof?.execution.id, 'run-3');
  assert.equal(workflowProof?.execution.producer === 'policy-tests-gate-run' && workflowProof.execution.gateKey, 'workflow');
  assert.equal(workflowProof?.command, gateCommands[1]);
  assert.equal(workflowProof?.executionRevision, repairedHead);
  assert.deepEqual(workflowProof?.verifiedOccurrence, repairOccurrence(before[1]));
  assert.deepEqual(workflowProof?.coveredOccurrences, []);
});

test('a pending implementation checkpoint still blocks review after test repair restart (TASK-2880)', async () => {
  const fixture = await interruptedRepair(true);
  assert.equal(fixture.store.mission().reviewPreparationPending, true);
  const beforeRestart = [...fixture.order];
  fixture.blocked.length = 0;
  const restart = await fixture.run('agent');
  assert.deepEqual(restart.exits, [1]);
  assert.deepEqual(restart.launches, []);
  assert.deepEqual(fixture.commandTrace, gateCommands);
  assert.deepEqual(fixture.order, beforeRestart);
  assert.deepEqual(fixture.blocked, [
    'Planned checkpoint evidence is missing before review preparation: CP-2. Record fresh evidence with px checkpoint record before review preparation.',
  ]);
});

test('a review restart certifies an already recorded pass without rerunning its gates (TASK-2880)', async () => {
  const fixture = await interruptedRepair();
  fixture.failGates('workflow');
  const partial = await fixture.run('tests', 'tests', null);
  assert.deepEqual(partial.exits, [1]);
  const [unit, workflow] = structuredClone(fixture.testRepairs());
  assert.equal(unit.repair?.verified, true);
  assert.equal(workflow.repair?.verified, false);
  fixture.failGates();
  // Simulate interruption after the gate-run writer commits, before the executor can reconcile it.
  assert.equal(await fixture.gateWriter(), 'passed');
  assert.deepEqual(fixture.testRepairs(), [unit, workflow]);
  const beforeRestart = [...fixture.commandTrace];

  const restart = await fixture.run('agent', 'agent', 'human');
  assert.deepEqual(restart.exits, [], restart.errors.join('\n'));
  assert.deepEqual(restart.launches.map(launch => launch.role), ['reviewer']);
  assert.deepEqual(fixture.commandTrace, beforeRestart);
  assert.deepEqual(fixture.testRepairs()[0], unit);
  const proof = verifiedPolicyTestsReceipt(fixture.testRepairs()[1]);
  assert.equal(proof?.execution.id, 'run-3');
  assert.equal(proof?.execution.producer === 'policy-tests-gate-run' && proof.execution.gateKey, 'workflow');
  assert.deepEqual(proof?.verifiedOccurrence, repairOccurrence(workflow));
});

for (const [firstResponse, diagnostic] of [
  ['missing', 'completed with no protocol output'],
  ['timeout', 'No implementer disposition'],
  ['incomplete', 'Submit a fixed response for TESTS.'],
  ['superseded', 'was superseded'],
  ['infrastructure', 'Operator database unavailable'],
] as const) {
  test(`selected test repair preserves its authority on ${firstResponse} response (px-0098)`, async () => {
    const fixture = policyRepairFixture({ firstResponse });
    const run = await fixture.run('tests', 'tests', 'repair-tests', null);
    const retry = run.launches[1];
    if (firstResponse === 'superseded' || firstResponse === 'infrastructure') {
      assert.equal(retry, undefined);
      assert.match(run.errors.join('\n'), new RegExp(diagnostic));
      assert.deepEqual(run.stops, firstResponse === 'infrastructure' ? ['IMPLEMENTER_ARTIFACT_INFRA_FAILURE'] : []);
      assert.ok(fixture.testRepairs().every(cp => !cp.repair?.testsAction?.repairedRevision));
      return;
    }
    assert.equal(run.launches.length, 2);
    assert.match(String(retry?.recovery?.prompt('codex')), new RegExp(diagnostic));
    assert.ok(String(retry?.recovery?.prompt('codex')).includes(repairedHead));
    assert.ok(retry?.prompt?.responseId);
    assert.notEqual(retry.prompt.responseId, run.launches[0]?.prompt?.responseId);
    assert.equal(retry.pinnedAgent, true);
    assert.equal(retry.agent, run.launches[0].agent);
    assert.ok(fixture.testRepairs().every(cp => cp.repair?.incidentId === 'run-1' && cp.repair.testsAction?.repairedRevision === repairedHead));
    assert.deepEqual(fixture.order.slice(3), [
      `select:repair-tests:${failedHead}`, 'implementer', 'implementer', `prepared:${repairedHead}`, `select:null:${repairedHead}`,
    ]);
  });
}

test('an interrupted test handoff resumes after the missing gate evidence is recorded (TASK-2880)', async () => {
  const fixture = policyRepairFixture({ omittedGate: 'workflow' });
  const first = await fixture.run('tests', 'tests', 'repair-tests');
  assert.deepEqual(first.launches.map(launch => launch.role), ['implementer', 'implementer', 'implementer']);
  assert.deepEqual(first.stops, ['IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED']);
  const before = structuredClone(fixture.testRepairs());
  assert.deepEqual(before.map(cp => [cp.repair?.evidenceRecorded, cp.repair?.testsAction?.completedAt]), [[true, undefined], [false, undefined]]);
  assert.match(first.errors.join('\n'), new RegExp(`Record fix evidence for ${before[1].name}`));
  const stopped = fixture.store.mission();
  await fixture.store.save({ ...stopped, review: resumeReview(stopped.review!) });

  const refused = await fixture.run(null);
  assert.deepEqual(refused.exits, [1]);
  assert.deepEqual(refused.launches, []);
  assert.match(refused.errors.join('\n'), new RegExp(`Record fix evidence for ${before[1].name}`));
  assert.deepEqual(fixture.testRepairs(), before);

  await fixture.record(before[1].name);
  const resumed = await fixture.run('agent', 'agent', 'human');
  assert.deepEqual(resumed.exits, [], resumed.errors.join('\n'));
  assert.deepEqual(resumed.launches.map(launch => launch.role), ['reviewer']);
  assert.deepEqual(fixture.commandTrace, gateCommands);
  assert.deepEqual(fixture.testRepairs().map(cp => [cp.repair?.testsAction?.repairedRevision, cp.repair?.verified]),
    [[repairedHead, false], [repairedHead, false]]);

  fixture.failGates();
  await fixture.run('tests', 'tests', null);
  assert.deepEqual(fixture.testRepairs().map(cp => verifiedPolicyTestsReceipt(cp)?.verifiedOccurrence),
    before.map(repairOccurrence));
});

test('an exact tests pass settles repairs only when the rebased candidate includes the repair (TASK-2880)', async () => {
  const fixture = await interruptedRepair();
  const before = structuredClone(fixture.testRepairs());
  fixture.moveHead(rebasedHead);
  fixture.failGates('workflow');
  await fixture.run('tests', 'tests', null);
  assert.deepEqual(fixture.testRepairs(), before);

  fixture.rewrite(repairedHead, rebasedHead);
  const beforeReplay = [...fixture.commandTrace];
  await fixture.run('tests', 'tests', null);
  const [unit, sibling] = fixture.testRepairs();
  const proof = verifiedPolicyTestsReceipt(unit);
  assert.equal(proof?.executionRevision, rebasedHead);
  assert.equal(proof?.execution.id, 'run-2');
  assert.deepEqual(fixture.commandTrace, [...beforeReplay, ...gateCommands]);
  assert.deepEqual(proof?.verifiedOccurrence, repairOccurrence(before[0]));
  assert.deepEqual(sibling, before[1]);
});

test('a committed repair interrupted before handoff resumes after its failure revision is rebased (TASK-2880)', async () => {
  const fixture = policyRepairFixture({ omittedGate: 'workflow' });
  const initial = await fixture.run('tests', 'tests', 'repair-tests');
  const opened = structuredClone(fixture.testRepairs());
  assert.deepEqual(initial.launches.map(launch => launch.role), ['implementer', 'implementer', 'implementer']);
  const stopped = fixture.store.mission();
  await fixture.store.save({ ...stopped, review: resumeReview(stopped.review!) });
  await fixture.record(opened[1].name);
  fixture.moveHead(rebasedHead);
  const unproven = await fixture.run(null);
  assert.match(unproven.errors.join('\n'), /POMDP could not select verification/);
  assert.deepEqual(fixture.testRepairs().map(cp => cp.repair?.testsAction), [{}, {}]);
  fixture.rewrite(failedHead, rebasedFailure, rebasedHead);
  fixture.failGates();

  const resumed = await fixture.run('tests', 'tests', null);
  assert.deepEqual(resumed.launches, []);
  assert.deepEqual(fixture.commandTrace, [...gateCommands, ...gateCommands], resumed.errors.join('\n'));
  for (const [index, cp] of fixture.testRepairs().entries()) {
    assert.equal(cp.repair?.testsAction?.repairedRevision, rebasedHead);
    assert.equal(verifiedPolicyTestsReceipt(cp)?.executionRevision, rebasedHead);
    assert.deepEqual(verifiedPolicyTestsReceipt(cp)?.verifiedOccurrence, repairOccurrence(opened[index]));
  }
});

for (const rewritten of [false, true]) {
  test(`an exact green rerun settles an interrupted test repair without a commit (rewritten=${rewritten}, TASK-2880)`, async () => {
    const fixture = policyRepairFixture({ leaveHeadUnchanged: true, omittedGate: 'workflow' });
    const initial = await fixture.run('tests', 'tests', 'repair-tests');
    assert.deepEqual(initial.launches.map(launch => launch.role), ['implementer', 'implementer', 'implementer']);
    const original = structuredClone(fixture.testRepairs());
    const stopped = fixture.store.mission();
    await fixture.store.save({ ...stopped, review: resumeReview(stopped.review!) });
    if (rewritten) { fixture.rewrite(failedHead, rebasedFailure); }
    fixture.failGates();

    const first = await fixture.run('tests', 'tests', null);
    assert.deepEqual(first.launches, []);
    assert.deepEqual(fixture.commandTrace, [...gateCommands, ...gateCommands], first.errors.join('\n'));
    const [settled, pending] = structuredClone(fixture.testRepairs());
    assert.equal(verifiedPolicyTestsReceipt(settled)?.execution.id, 'run-2');
    assert.deepEqual(settled.repair?.testsAction, {});
    assert.deepEqual(pending, original[1], 'the green run cannot substitute for missing checkpoint evidence');

    await fixture.record(pending.name);
    const second = await fixture.run('tests', 'tests', null);
    assert.deepEqual(second.launches, []);
    assert.deepEqual(fixture.commandTrace, [...gateCommands, ...gateCommands, ...gateCommands], second.errors.join('\n'));
    assert.deepEqual(fixture.testRepairs()[0], settled);
    const proof = verifiedPolicyTestsReceipt(fixture.testRepairs()[1]);
    assert.equal(proof?.execution.id, 'run-3');
    assert.equal(proof?.executionRevision, rewritten ? rebasedFailure : failedHead);
    assert.deepEqual(proof?.verifiedOccurrence, repairOccurrence(original[1]));
  });
}

async function interruptedApprovedTestsRepair() {
  const command = 'PARALLIX_TEST_COVERAGE=1 npm run test:integration:ci:prebuilt';
  const fixture = policyRepairFixture({ approved: true, leaveHeadUnchanged: true,
    gates: [{ key: 'integration-ci', command, order: 0 }] });
  const approval = currentReviewRound(fixture.store.mission().review!).decision;
  await fixture.gateWriter();
  await fixture.gateWriter();
  const first = await fixture.runWithShippedPolicy();
  assert.deepEqual(first.launches.map(launch => launch.role), ['implementer', 'implementer', 'implementer']);
  const [original] = structuredClone(fixture.testRepairs());
  assert.equal(original.repair?.incidentId, 'run-2');
  assert.equal(original.repair?.evidenceRecorded, true);
  assert.equal(verifiedPolicyTestsReceipt(original), undefined);
  const stopped = fixture.store.mission();
  await fixture.store.save({ ...stopped, review: resumeReview(stopped.review!) });
  return { fixture, command, approval, original };
}

test('a submitted unchanged approved tests repair rechecks in the same workflow (PX-0088.01)', async () => {
  const command = 'PARALLIX_TEST_COVERAGE=1 npm run test:integration:ci:prebuilt';
  for (const passingAfterSubmission of [true, false]) {
    const fixture = policyRepairFixture({ approved: true, leaveHeadUnchanged: true, approvedRecheck: 'corrected',
      passingAfterSubmission, gates: [{ key: 'integration-ci', command, order: 0 }] });
    const approval = currentReviewRound(fixture.store.mission().review!).decision;
    await fixture.gateWriter();
    await fixture.gateWriter();
    const result = await fixture.runWithShippedPolicy();
    assert.ok(fixture.order.includes('recheck:run-2'), [...fixture.order, ...result.errors].join('\n'));
    assert.deepEqual(result.launches.map(launch => launch.role), ['implementer']);
    assert.deepEqual(fixture.commandTrace, [command, command, command]);
    assert.deepEqual(currentReviewRound(fixture.store.mission().review!).decision, approval);
    const receipt = verifiedPolicyTestsReceipt(fixture.testRepairs()[0]);
    assert.equal(receipt?.executionRevision, passingAfterSubmission ? failedHead : undefined);
    assert.deepEqual(result.exits, passingAfterSubmission ? [] : [1]);
  }
});

test('a corrected TESTS handoff rechecks the approved revision before the next policy action (px-0098)', async () => {
  const fixture = policyRepairFixture({ approved: true, leaveHeadUnchanged: true, approvedRecheck: 'corrected', omittedGate: 'workflow' });
  const original = currentReviewRound(fixture.store.mission().review!);
  await fixture.gateWriter();
  await fixture.gateWriter();
  const run = await fixture.run('repair-tests', 'repair-tests', 'human');
  assert.deepEqual(run.stops, [], run.errors.join('\n'));
  assert.deepEqual(run.exits, [], run.errors.join('\n'));
  assert.equal(run.launches.length, 2);
  const [unit, workflow] = fixture.testRepairs();
  assert.ok(String(run.launches[1]?.recovery?.prompt('codex')).includes(
    `Record fix evidence for ${workflow.name} before handing off test repair run-2`));
  assert.deepEqual(fixture.order.slice(2), [`select:repair-tests:${failedHead}`, 'implementer', 'implementer',
    `select:repair-tests:${failedHead}`, 'recheck:run-2', 'settled:run-3', `select:human:${failedHead}`]);
  const { review } = fixture.store.mission();
  const settled = currentReviewRound(review!);
  assert.deepEqual(settled.decision, original.decision);
  assert.equal(settled.response?.resultingRevision, failedHead);
  const events = review!.reviewEvents.filter(event => event.eventType === 'implementer_round_summary');
  assert.deepEqual(events.map(event => [event.roundNumber, event.itemDispositions]),
    [[original.number, [{ findingId: 'TESTS', kind: 'fixed' }]]]);
  assert.match(events[0].content ?? '', /Checked retained test evidence/);
  assert.deepEqual([unit, workflow].map(cp => [repairOccurrence(cp)?.failureRevision, cp.repair?.testsAction?.repairedRevision,
    verifiedPolicyTestsReceipt(cp)?.execution.id, verifiedPolicyTestsReceipt(cp)?.executionRevision]),
  [[failedHead, undefined, 'run-3', failedHead], [failedHead, undefined, 'run-3', failedHead]]);
});

for (const [approvedRecheck, diagnostic] of [
  ['stale-run', 'Retained test run run-2 no longer covers'],
  ['stale-approval', 'The approval no longer covers'],
] as const) {
  test(`an approved TESTS handoff with ${approvedRecheck} starts no recheck (px-0098)`, async () => {
    const fixture = policyRepairFixture({ approved: true, leaveHeadUnchanged: true, approvedRecheck });
    await fixture.gateWriter();
    await fixture.gateWriter();
    const run = await fixture.run('repair-tests');
    assert.deepEqual(run.stops, ['REPAIR_TESTS_REFUSED']);
    assert.ok(run.errors.join('\n').includes(diagnostic));
    assert.equal(run.launches.length, 1);
    assert.deepEqual(fixture.order.slice(2), [`select:repair-tests:${failedHead}`, 'implementer']);
    assert.ok(fixture.testRepairs().every(cp => !verifiedPolicyTestsReceipt(cp)));
    const { review } = fixture.store.mission();
    assert.equal(currentReviewRound(review!).response, null);
    assert.ok(!review!.reviewEvents.some(event => event.eventType === 'implementer_round_summary'));
  });
}

test('shipped policy resumes an unchanged approved tests repair with one exact recheck (human-review-5049)', async () => {
  const { fixture, command, approval, original } = await interruptedApprovedTestsRepair();
  fixture.failGates();

  const resumeAt = fixture.order.length;
  const resumed = await fixture.runWithShippedPolicy();
  assert.equal(fixture.order[resumeAt], `select:repair-tests:${failedHead}`);
  assert.ok(fixture.order.slice(resumeAt).includes('recheck:run-2'));
  assert.deepEqual(resumed.launches, [], [...fixture.order, ...resumed.errors].join('\n'));
  assert.deepEqual(resumed.exits, [], resumed.errors.join('\n'));
  assert.deepEqual(fixture.commandTrace, [command, command, command]);
  const [settled] = fixture.testRepairs();
  const receipt = verifiedPolicyTestsReceipt(settled);
  assert.equal(receipt?.execution.id, 'run-3');
  assert.equal(receipt.executionRevision, failedHead);
  assert.deepEqual(receipt.verifiedOccurrence, repairOccurrence(original));
  assert.deepEqual(currentReviewRound(fixture.store.mission().review!).decision, approval);

  const replay = await fixture.runWithShippedPolicy();
  assert.deepEqual(replay.launches, []);
  assert.deepEqual(fixture.testRepairs(), [settled]);
  assert.deepEqual(fixture.commandTrace, [command, command, command]);
});

test('a red approved recheck leaves the original repair open and ends the entry (human-review-5049)', async () => {
  const { fixture, command, approval, original } = await interruptedApprovedTestsRepair();

  const resumed = await fixture.runWithShippedPolicy();
  assert.deepEqual(resumed.launches, []);
  assert.deepEqual(resumed.exits, [1]);
  assert.match(resumed.errors.join('\n'), /recheck for repair run-2 did not pass/);
  assert.match(resumed.stops.join('\n'), /recheck for repair run-2 did not pass/);
  assert.deepEqual(fixture.commandTrace, [command, command, command]);
  assert.deepEqual(fixture.testRepairs(), [original]);
  assert.deepEqual(currentReviewRound(fixture.store.mission().review!).decision, approval);
});

test('a clean rebase during an approved recheck schedules fresh tests for the rebased candidate (PX-0088.01)', async () => {
  const { fixture, command, approval, original } = await interruptedApprovedTestsRepair();
  fixture.failGates();
  fixture.rebaseDuringTests(failedHead, rebasedHead);

  const resumed = await fixture.run('repair-tests', 'tests', 'tests', 'tests', 'human');

  assert.deepEqual(resumed.exits, [], resumed.errors.join('\n'));
  assert.deepEqual(resumed.launches, []);
  assert.deepEqual(fixture.commandTrace, [command, command, command]);
  assert.ok(!fixture.order.includes('recheck:run-2'), 'the run on the rebased head uses fresh gate results');
  const receipt = verifiedPolicyTestsReceipt(fixture.testRepairs()[0]);
  assert.equal(receipt?.executionRevision, rebasedHead);
  assert.deepEqual(receipt?.verifiedOccurrence, repairOccurrence(original));
  assert.deepEqual(currentReviewRound(fixture.store.mission().review!).decision, approval);
});

test('a later committed fix preserves the sibling receipt from an exact no-commit rerun (TASK-2880)', async () => {
  const fixture = policyRepairFixture({ leaveHeadUnchanged: true, omittedGate: 'workflow' });
  await fixture.run('tests', 'tests', 'repair-tests');
  const stopped = fixture.store.mission();
  await fixture.store.save({ ...stopped, review: resumeReview(stopped.review!) });
  fixture.failGates('workflow');
  await fixture.run('tests', 'tests', null);
  const [settled, pending] = structuredClone(fixture.testRepairs());
  const receipt = verifiedPolicyTestsReceipt(settled);
  assert.equal(receipt?.execution.id, 'run-2');

  await fixture.record(pending.name);
  fixture.moveHead(repairedHead);
  fixture.failGates();
  const resumed = await fixture.run('tests', 'tests', null);
  assert.deepEqual(resumed.launches, []);
  assert.deepEqual(fixture.testRepairs()[0], settled);
  assert.deepEqual(verifiedPolicyTestsReceipt(fixture.testRepairs()[0]), receipt);
  assert.equal(verifiedPolicyTestsReceipt(fixture.testRepairs()[1])?.executionRevision, repairedHead);
});

for (const completion of ['reported', 'undecided-round resume'] as const) {
  test(`paused approval handoff guard leaves the existing completion owner in scope (${completion}, TASK-2878)`, async () => {
    const slug = 'policy-unrelated-paused-tests';
    const { store, fake, repaired } = await repairedCandidateFixture(slug, 'PARKED');
    if (completion === 'reported') {
      await new RepairCheckpointService(store).completeTestsRepair(slug, 'failed-tests', repaired);
    } else {
      const { mission, version } = await store.load();
      const review = mission.review!;
      const round = review.rounds[0];
      await store.save({ ...mission, review: { ...review, rounds: [{ ...round, decision: null, phase: 'reviewing' }] } }, version);
      await fake.ports.policyActions!.reconcileTestsCheckpoints!();
    }
    const action = store.mission().checkpoints.at(-1)?.repair?.testsAction;
    assert.equal(action?.repairedRevision, repaired);
    assert.ok(action.completedAt);
  });
}

test('a silent failed integration gate supplies its recorded outcome to repair', async () => {
  const gate = { key: 'unit', command: 'test -f repaired.txt', order: 1 };
  const outcomes = evidenceOutcomes([gate], [{ ...gate, exitCode: 1, stdout: '', stderr: '' }], [], new Set());
  const run = { status: 'failed' as const, gateRunId: 'silent-run', revision: 'head-1', outcomes };
  const failure = readRetainedTestsFailure({
    readGateResult: () => run,
    loadPhaseGates: () => [gate],
  }, '/fixture', run.revision);

  assert.equal(failure.kind, 'ready');
  assert.equal(failure.runId, run.gateRunId);
  assert.equal(failure.failedGate.exitCode, 1);
  assert.match(failure.brief, /unit: test -f repaired\.txt \(exit 1\)\nThe gate produced no diagnostic output\./);
});

test('selected test repair receives bounded diagnostics for every failed gate (PX-0082.06, PX-0082.08)', () => {
  const gates = ['unit', 'integration-ci'].map((key, index) => ({ key, command: `verify ${key}`, order: index + 1 }));
  const outcomes = evidenceOutcomes(gates, gates.map(gate => ({ ...gate, exitCode: 1,
    stdout: `obsolete prompt context\n${'coverage output\n'.repeat(65_000)}`, stderr: `${gate.key} final error`,
  })), [], new Set());
  const run = { status: 'failed' as const, gateRunId: 'verbose-run', revision: 'head-1', outcomes };
  const failure = readRetainedTestsFailure({ readGateResult: () => run, loadPhaseGates: () => gates }, '/fixture', run.revision);

  assert.equal(failure.kind, 'ready');
  assert.equal(failure.runId, run.gateRunId);
  assert.deepEqual(failure.failedGates.map(gate => gate.key), ['unit', 'integration-ci']);
  assert.ok(failure.brief.length < 9_000, `repair brief is ${failure.brief.length} characters`);
  assert.ok(!failure.brief.includes('obsolete prompt context'));
  for (const { key, command } of gates) {
    assert.ok(failure.brief.includes(`${key}: ${command} (exit 1)`));
    assert.ok(failure.brief.includes(`${key} final error`));
  }
});
