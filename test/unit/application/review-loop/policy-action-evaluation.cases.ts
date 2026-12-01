import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { observePolicyReviewStart, observePolicyTestsStart, reviewEntryPin, selectPolicyAction } from '../../../../src/application/verification-policy/review-start-decision.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import type { PolicyActionPort, ReviewStartDecisionInput, ReviewStartPolicyPorts } from '../../../../src/application/ports/verification-policy.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { missionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { applyReviewerCommand, currentReviewRound } from '../../../../src/domain/review.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { repeatReview } from '../../../fixtures/repeat-review.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { syntheticPolicyArtifactV2 } from '../verification-policy/policy-artifact.fixture.js';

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
      resolveReviewEntryPin: async input => reviewEntryPin(input),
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
    ['writer-failure', { writer: { recordReviewStartDecision: async () => true, resolveReviewEntryPin: async () => { throw new Error('pin unavailable'); }, settleReviewStartOutcomes: async () => 0 } }],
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

for (const scenario of ['passes', 'reuses', 'fails', 'interrupted', 'unreadable', 'no-tests', 'unevaluated', 'post-rebase-unknown'] as const) {
  test(`approved fallback ${scenario} with independently checked receipt currency (TASK-2874)`, async () => {
    const pending = pendingReview(SLUG);
    const revision = currentReviewRound(pending).subject.revision;
    const review = applyReviewerCommand(pending, { type: 'approve', revision, decidedAt: '2026-08-04T10:30:00Z',
      comment: null, source: { kind: 'local' } });
    const mission = fixtureMission(SLUG, { status: scenario === 'reuses' ? 'integration' : 'review', assignee: agentFamily('codex'), review });
    const failure = { kind: 'unmodelled-history' as const, message: 'retained history cannot be replayed' };
    const policy = realPolicyPorts({ readHistory: async () => ({ ok: false, failure }) });
    const order: string[] = [];
    let currentReceipt = scenario === 'reuses';
    let evidenceUnreadable = scenario === 'unreadable';
    const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: inMemoryTransitionStore(mission) as never,
      state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved', round: 1 }),
      preReview: { head: () => revision },
      reviewStarts: { observe: async facts => { order.push('human'); await observePolicyReviewStart(facts, policy.ports); } },
      policyActions: {
        select: async facts => scenario === 'unevaluated'
          ? { action: null, failure: null }
          : await selectPolicyAction(facts, policy.ports),
        rebaseInProgress: () => false,
        readIntegrationGates: async () => {
          if (evidenceUnreadable) { throw new Error('receipt unavailable'); }
          return { checkout: { kind: 'present', revision, clean: true }, configured: scenario === 'no-tests' ? [] : ['unit'],
            gates: [], running: null, receipt: currentReceipt ? { id: 'green', revision: 'covered-revision',
              observedAt: '2026-08-04T11:00:00Z', passed: true } : null };
        },
        runTests: async (stillSelected, selectionFailure) => {
          evidenceUnreadable = scenario === 'post-rebase-unknown';
          if (!await stillSelected(revision)) { return { kind: 'not-selected' }; }
          order.push('tests');
          assert.deepEqual(selectionFailure, { kind: 'history-unmodelled-history', message: failure.message });
          await observePolicyTestsStart({ missionId: missionId(SLUG), revision, actualAction: 'tests',
            agentRunId: null, gateRunId: 'green', verdictCorrelation: 'green', operatorInvocation: false, selectionFailure }, policy.ports);
          if (scenario === 'fails') { return { kind: 'completed', verdict: 'failed' }; }
          if (scenario === 'interrupted') { return { kind: 'human-handoff', reason: 'interrupted', detail: 'stopped midway' }; }
          currentReceipt = true;
          return { kind: 'completed', verdict: 'passed', evidence: { revision } };
        },
      } });
    await runReviewLoop({ slug: SLUG, isContinue: true, operatorInvocation: true }, fake.ports);

    const expected = scenario === 'passes' ? ['tests', 'human'] : scenario === 'reuses' ? ['human']
      : scenario === 'fails' || scenario === 'interrupted' ? ['tests'] : [];
    assert.deepEqual(order, expected, fake.errors.join('\n'));
    assert.deepEqual(policy.records.map(record => [record.actualAction, record.recommendedAction, record.failureReason?.kind]),
      expected.map(action => [action, null, 'history-unmodelled-history']));
    assert.deepEqual(fake.launches, []);
    assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), expected.includes('human') ? ['approved'] : []);
    if (scenario === 'fails') {
      assert.deepEqual(fake.exits, [1]);
      assert.match(fake.errors.join('\n'), /fallback integration tests failed.*history-unmodelled-history.*retained history cannot be replayed/i);
    }
    if (scenario === 'interrupted') { assert.equal(fake.current()?.metadata.humanEscalationReason, 'TESTS_ACTION_INTERRUPTED'); }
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
