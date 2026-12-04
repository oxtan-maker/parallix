import test from 'node:test';
import assert from 'node:assert/strict';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { readVerificationHistory } from '../../../../src/application/verification-policy/history-reader.js';
import { observePolicyReviewStart, reviewEntryPin, selectPolicyAction } from '../../../../src/application/verification-policy/review-start-decision.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import type { PolicyActionPort, ReviewStartDecisionInput, ReviewStartPolicyPorts } from '../../../../src/application/ports/verification-policy.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { applyReviewerCommand, currentReviewRound } from '../../../../src/domain/review.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { repeatReview } from '../../../fixtures/repeat-review.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { syntheticPolicyArtifactV2 } from '../verification-policy/policy-artifact.fixture.js';
import { gate } from '../verification-policy/history-adapter.fixture.js';

const SLUG = 'task-policy-action';
const reviewing = () => fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: repeatReview() });

const parsedPolicy = parsePolicyArtifact(syntheticPolicyArtifactV2());
if (!parsedPolicy.ok) { throw new Error(parsedPolicy.rejection.message); }
// Narrowed here, at module scope: a hoisted function body never inherits the
// guard's narrowing, so the factory below reads this already-parsed artifact.
const parsedPolicyArtifact = parsedPolicy.artifact;

function realPolicyPorts(overrides: Partial<ReviewStartPolicyPorts> = {}) {
  const records: ReviewStartDecisionInput[] = [];
  const ports: ReviewStartPolicyPorts = {
    configuration: { artifact: 'policy.json' }, repositoryId: repositoryId('repository-1'), targetBranch: 'main',
    operationId: 'operation-1', loadPolicy: () => ({ kind: 'artifact', hash: 'pinned-hash', artifact: parsedPolicyArtifact }),
    readHistory: async () => ({ ok: true, entries: [], record: { passed: [], failed: [] }, tests: 'unobserved' }),
    identity: { branchHead: () => 'head-1', changeIdentity: () => 'patch-1', onlyBookkeepingSince: () => false },
    writer: { recordReviewStartDecision: async input => { records.push(input); return true; },
      readReviewEntryPin: async () => null, resolveReviewEntryPin: async input => reviewEntryPin(input),
      settleReviewStartOutcomes: async () => 0 },
    readOutcomeFacts: async () => ({ review: null, runs: [] }),
    diagnostic: () => {}, ...overrides,
  };
  return { ports, records };
}

/** The real selector and start recorder drive the real loop; only the mechanisms are fakes. */
async function runWithRealPolicy(policy: ReturnType<typeof realPolicyPorts>, operatorInvocation: boolean) {
  const actions: PolicyActionPort = { select: facts => selectPolicyAction(facts, policy.ports),
    runTests: async () => ({ kind: 'not-selected' }), rebaseInProgress: () => false };
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: inMemoryTransitionStore(reviewing()) as never, policyActions: actions,
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    reviewStarts: { observe: async facts => { await observePolicyReviewStart(facts, policy.ports); } },
    agents: { launch: async launch => { await launch.onStarted?.({ agent: launch.agent, runId: 'run-1' }); return { agent: launch.agent, result: { status: 0 } }; } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 3, skipReviewPreparation: true, operatorInvocation }, fake.ports);
  return fake;
}

test('an unusable artifact or history starts no work instead of a fixed fallback (PX-0077)', async () => {
  const cases: Array<[string, Partial<ReviewStartPolicyPorts>]> = [
    ['writer-failure', { writer: { recordReviewStartDecision: async () => true, readReviewEntryPin: async () => null, resolveReviewEntryPin: async () => { throw new Error('pin unavailable'); }, settleReviewStartOutcomes: async () => 0 } }],
    ['artifact-missing', { loadPolicy: () => ({ kind: 'fixed', reason: 'missing' }) }],
    ['history-unavailable', { readHistory: async () => ({ ok: false, failure: { kind: 'unavailable', message: 'gone' } }) }],
  ];
  for (const [kind, overrides] of cases) {
    const policy = realPolicyPorts(overrides);
    const records = policy.records;
    const fake = await runWithRealPolicy({ ...policy, ports: { ...policy.ports, writer: { ...policy.ports.writer,
      recordReviewStartDecision: async input => { records.push(input); return true; } } } }, false);
    assert.deepEqual(fake.launches, [], `${kind}: no reviewer fallback`);
    assert.deepEqual(records, [], `${kind}: no action start is fabricated`);
  }
});

for (const scenario of [
  { label: 'a failed policy selection stops an approved candidate with a missing test receipt', receipt: 'absent', evaluated: true },
  { label: 'a failed policy selection stops an approved candidate with a covering test receipt', receipt: 'pass', evaluated: true },
  { label: 'a null policy selection without a failure reason stops an approved candidate', receipt: 'absent', evaluated: false },
] as const) {
  test(`${scenario.label} (TASK-2887.03)`, async () => {
    const pending = pendingReview(SLUG);
    const revision = currentReviewRound(pending).subject.revision;
    const review = applyReviewerCommand(pending, { type: 'approve', revision, decidedAt: '2026-08-04T10:30:00Z',
      comment: null, source: { kind: 'local' } });
    const mission = fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review });
    const store = inMemoryTransitionStore(mission);
    const scope = { repositoryId: mission.repositoryId, missionId: mission.id };
    const evidence = gate(scenario.receipt, revision, revision);
    const policy = realPolicyPorts({ readHistory: () => readVerificationHistory({
      store, gates: { readIntegrationGates: async () => evidence },
      history: { loadAllByTypeForMission: async () => { throw new Error('history unavailable'); } },
      lifecycle: { findByMissionId: async () => [] }, operations: { all: async () => [] },
      identity: { branchHead: () => revision, changeIdentity: () => 'patch-1' },
    }, scope) });
    const lifecycle = new MissionLifecycleService(store as never);
    const started: string[] = [];
    let mergeAdmissions = 0;
    const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: store as never,
      state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved', round: 1 }),
      preReview: { head: () => revision },
      lifecycle: { transition: request => { mergeAdmissions += 1; return lifecycle.transition(request); } },
      reviewStarts: { observe: async facts => { started.push(facts.actualAction); } },
      policyActions: {
        select: async facts => scenario.evaluated ? await selectPolicyAction(facts, policy.ports) : { action: null, failure: null },
        rebaseInProgress: () => false,
        runTests: async () => { started.push('tests'); return { kind: 'not-selected' }; },
      },
    });

    await runReviewLoop({ slug: SLUG, isContinue: true, operatorInvocation: true }, fake.ports);

    assert.deepEqual(started, [], 'no tests or human turn started');
    assert.deepEqual(fake.launches, [], 'no reviewer launched');
    assert.equal(mergeAdmissions, 0, 'no integration admission requested');
    assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), [], 'no approval mirroring occurred');
    const diagnostic = `POMDP could not select verification for ${SLUG}`;
    const reason = scenario.evaluated ? `${diagnostic} (history-unavailable). verification history could not be read` : `${diagnostic}.`;
    assert.deepEqual(fake.errors, [reason]);
    assert.deepEqual(fake.stops, [reason], 'the operation owner receives the same stop reason');
    assert.deepEqual(fake.exits, [1]);
  });
}

test('an explicit operator override of the recommendation is recorded and the requested action runs (PX-0074.03)', async () => {
  const active = realPolicyPorts({ configuration: { artifact: 'policy.json' } });
  const overridden = await (async () => {
    const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: inMemoryTransitionStore(reviewing()) as never,
      state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
      reviewStarts: { observe: async facts => { await observePolicyReviewStart(facts, active.ports); } },
      agents: { launch: async launch => { await launch.onStarted?.({ agent: launch.agent, runId: 'run-1' }); return { agent: launch.agent, result: { status: 0 } }; } },
      artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) } });
    await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 3, skipReviewPreparation: true, operatorInvocation: true }, fake.ports);
    return fake;
  })();
  const agentRow = active.records.find(record => record.actualAction === 'agent');
  assert.equal(agentRow?.recommendedAction, 'tests', 'the policy recommended another check');
  assert.equal(agentRow?.operatorOverride, true, 'the operator asked for the agent review instead');
  assert.deepEqual(overridden.launches.map(launch => launch.role), ['reviewer'], 'the requested action ran');
  assert.equal(overridden.current()?.phase, 'approved');
});
