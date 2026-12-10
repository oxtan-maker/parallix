// Policy-selected integration tests inside the existing review loop (TASK-2859.19).
import test from 'node:test';
import './policy-action-retained-repair.cases.js';
import './policy-action-evaluation.cases.js';
import './policy-action-history-stop.cases.js';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { runPolicyTestsAction } from '../../../../src/application/review-loop/policy-action.js';
import type { PolicyActionPort, PolicyTestsOutcome } from '../../../../src/application/ports/verification-policy.js';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { PolicyActionName } from '../../../../src/application/verification-policy/policy-artifact.js';
import { missionId, type Mission } from '../../../../src/domain/mission.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { repeatReview } from '../../../fixtures/repeat-review.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { fakeLoopContext, fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { syntheticPolicyArtifactV2 } from '../verification-policy/policy-artifact.fixture.js';
import { missionApprovalCoverage } from '../../../../src/application/approval-coverage.js';
import { readRetainedTestsFailure } from '../../../../src/application/integrate/tests-action.js';
import { RevokeReviewDecisionUseCase } from '../../../../src/application/revoke-review-decision-use-case.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { TestsRepairEvidenceMissing } from '../../../../src/application/repair-checkpoint-service.js';
import { bindPreparedReviewRevision, changeRevision, ConfiguredReviewerEligibility, currentReviewRound } from '../../../../src/domain/review.js';

const SLUG = 'task-policy-action';

function storeFor(mission: Mission) { return { load: async () => ({ kind: 'found' as const, mission, version: missionVersion(1) }) } as never; }

function reviewing(): Mission { return fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: repeatReview() }); }

/**
 * A Mission store that follows the loop state the way a real one does once a verdict is recorded:
 * the current round is approved only when the loop persisted the approval. The lifecycle lane move
 * asks the durable Review, so a static fixture would refuse a decision the round already made.
 */
function liveStore(state: ReviewState, base = fixtureMission(SLUG, {
  status: 'review', assignee: agentFamily('codex'), review: bindPreparedReviewRevision(pendingReview(SLUG), changeRevision('head-1')),
})) {
  return { load: async () => ({ kind: 'found' as const, mission: liveMission(state, base), version: missionVersion(1) }) } as never;
}

function liveMission(state: ReviewState, base: Mission): Mission {
  const rounds = base.review!.rounds, tail = rounds[rounds.length - 1]!;
  // The durable round is the one this loop runs, so a round beyond it means something else opened it.
  const last = { ...tail, number: state.round, startedAt: state.startedAt ?? tail.startedAt };
  const round = state.phase === 'approved'
    ? { ...last, phase: 'approved' as const, disposition: 'APPROVED' as const,
      decision: { kind: 'approved' as const, decidedAt: last.startedAt, revision: last.subject.revision, comment: null, source: 'reviewer' } as never }
    : state.phase === 'fixing' ? { ...last, phase: 'fixing' as const } : last;
  return { ...base, review: { ...base.review!, rounds: [...rounds.slice(0, -1), round] as unknown as typeof rounds } };
}

/** Lifecycle fake recording the lane moves the policy requests through the existing owner. */
function laneOwner(moves: string[] = []) { return { transition: async (command: { command: { type: string } }) => { moves.push(command.command.type); return { status: 'completed' as const }; } } as never; }

/** The decision owner following the durable round: review, repair after requested changes, human once approved. */
function following(state: ReviewState, outcome: () => PolicyTestsOutcome = () => passed) {
  const calls = { select: [] as unknown[], tests: 0, reselect: undefined as undefined | ((_revision: string) => Promise<boolean>) };
  const actions: PolicyActionPort = {
    select: async facts => { calls.select.push(facts);
      return { action: state.phase === 'fixing' ? 'repair-agent' as const : state.phase === 'approved' ? 'human' as const : 'agent' as const, failure: null }; },
    runTests: async reselect => { calls.tests += 1; calls.reselect = reselect; return outcome(); },
    rebaseInProgress: () => false,
  };
  return { actions, calls };
}

function scripted(selections: Array<PolicyActionName | null>, outcome: () => PolicyTestsOutcome,
  rebaseInProgress = () => false) {
  const calls = { select: [] as unknown[], tests: 0, reselect: undefined as undefined | ((_revision: string) => Promise<boolean>) };
  const queue = [...selections];
  const actions: PolicyActionPort = {
    select: async facts => { calls.select.push(facts); return { action: queue.length > 1 ? queue.shift()! : queue[0] ?? null, failure: null }; },
    runTests: async reselect => { calls.tests += 1; calls.reselect = reselect; return outcome(); },
    rebaseInProgress,
  };
  return { actions, calls };
}

function loop(actions: PolicyActionPort | undefined, mission = reviewing(), actionLimit = 40, operatorInvocation = false, humanFeedback?: NonNullable<Parameters<typeof fakeReviewLoopPorts>[0]>['humanFeedback']) {
  const fake = fakeReviewLoopPorts({
    slug: SLUG, ...(humanFeedback ? { humanFeedback } : {}), missionStore: storeFor(mission), state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }), ...(actions ? { policyActions: actions } : {}),
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) },
  });
  const run = () => runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit,
    skipReviewPreparation: true, operatorInvocation }, fake.ports);
  return { fake, run };
}

const passed: PolicyTestsOutcome = { kind: 'completed', verdict: 'passed' };

test('a selected tests action runs before the agent round and returns control to the policy (TASK-2859.19)', async () => {
  const { actions, calls } = scripted(['tests', 'agent', 'agent', 'human'], () => passed);
  const { fake, run } = loop(actions);
  await run();
  assert.equal(calls.tests, 1);
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer'], 'the agent review ran after the tests, as the policy chose');
  assert.equal(fake.current()?.phase, 'approved');
  assert.deepEqual(calls.select[0], { missionId: SLUG, revision: 'head-1' });
});
test('a no-gates tests pass returns control to the policy without an escalation (TASK-2889)', async () => {
  const noGates: PolicyTestsOutcome = { kind: 'completed', verdict: 'passed', evidence: { revision: 'head-1', note: 'no gates configured' } };
  const { actions, calls } = scripted(['tests', 'agent', 'agent', 'human'], () => noGates);
  const { fake, run } = loop(actions);
  await run();
  assert.equal(calls.tests, 1);
  assert.deepEqual(fake.stops, [], 'the recorded no-gates pass is not a human handoff');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer'], 'normal review continues after the tests action');
  assert.equal(fake.current()?.phase, 'approved');
});
test('an unusable policy starts no fallback work; a human stop says why and names px integrate (PX-0077, task-2894)', async () => {
  for (const selection of ['human', null] as const) {
    const { actions, calls } = scripted([selection], () => passed);
    const { fake, run } = loop(actions);
    await run();
    assert.equal(calls.tests, 0, `${selection} runs no tests`);
    assert.equal(fake.launches.length, 0, `${selection} launches no reviewer`);
    if (selection === null) {
      assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), []);
      assert.deepEqual(fake.errors, [`POMDP could not select verification for ${SLUG}.`]);
      assert.deepEqual(fake.exits, [1]);
    } else {
      assert.match(fake.logs.join('\n'), new RegExp(`POMDP selected human for ${SLUG}[^]*Run px integrate ${SLUG} as the operator`));
      assert.deepEqual(fake.exits, [], 'a human stop is not a failure');
    }
  }
  const refused = scripted(['tests'], () => ({ kind: 'not-selected' }));
  const { fake, run } = loop(refused.actions);
  await run();
  assert.equal(refused.calls.tests, 1, 'the refused action is not retried through another scheduler');
  assert.equal(fake.launches.length, 0, 'a declined tests action starts no fallback reviewer');
});

test('escalation, repair, human intervention, rebase conflict and dry-run make no policy decision (TASK-2859.19)', async () => {
  const intervention = fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: { ...repeatReview(),
    intervention: { requestedAt: '2026-11-19T10:00:00Z', requestedBy: 'reviewer', reason: 'needs a human' } } });
  const cases: Array<[string, Mission, () => boolean]> = [
    ['human intervention', intervention, () => false],
    ['rebase conflict', reviewing(), () => true],
  ];
  for (const [name, mission, rebase] of cases) {
    const { actions, calls } = scripted(['tests'], () => passed, rebase);
    const { run } = loop(actions, mission);
    await run();
    assert.deepEqual([calls.select.length, calls.tests], [0, 0], name);
  }
  const dry = scripted(['tests'], () => passed);
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: storeFor(reviewing()), policyActions: dry.actions,
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }) });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 40, dryRun: true,
    skipReviewPreparation: true }, fake.ports);
  assert.deepEqual([dry.calls.select.length, dry.calls.tests], [0, 0], 'dry-run');
});

test('every non-pass tests exit returns to a typed human handoff, never a silent stop (TASK-2859.19)', async () => {
  const handoffs: Array<[PolicyTestsOutcome, string | null]> = [
    [{ kind: 'completed', verdict: 'cancelled' }, 'TESTS_ACTION_CANCELLED'],
    [{ kind: 'human-handoff', reason: 'interrupted', detail: 'killed' }, 'TESTS_ACTION_INTERRUPTED'],
    [{ kind: 'human-handoff', reason: 'gate-evidence-unavailable', detail: 'no run' }, 'TESTS_ACTION_GATE_EVIDENCE_UNAVAILABLE'],
    [{ kind: 'human-handoff', reason: 'rebase-dead-end', detail: 'conflict' }, 'TESTS_ACTION_REBASE_DEAD_END'],
    [{ kind: 'human-handoff', reason: 'concurrent-entry', detail: 'running in process 4242' }, null],
  ];
  for (const [outcome, escalation] of handoffs) {
    const { actions, calls } = scripted(['tests'], () => outcome);
    const { fake, run } = loop(actions);
    await run();
    assert.equal(calls.tests, 1);
    assert.deepEqual(fake.stops, escalation ? [escalation] : [], escalation ?? 'a refused second actor is not an escalation');
    assert.equal(fake.launches.length, 0, 'no agent round runs after a handoff');
    if (outcome.kind === 'human-handoff') { assert.ok(fake.errors.includes(outcome.detail), 'the refusal names its owner'); }
  }
});

test('a restart after an interrupted tests action rederives the next action from recorded history (TASK-2859.19)', async () => {
  const interrupted = scripted(['tests'], () => ({ kind: 'human-handoff', reason: 'interrupted', detail: 'killed mid-run' }));
  const first = loop(interrupted.actions);
  await first.run();
  assert.deepEqual(first.fake.stops, ['TESTS_ACTION_INTERRUPTED']);
  // A new process holds no memory of the first: the recorded history alone decides.
  const resumed = scripted(['tests', 'agent', 'agent', 'human'], () => passed);
  const second = loop(resumed.actions);
  await second.run();
  assert.equal(resumed.calls.tests, 1);
  assert.equal(second.fake.current()?.phase, 'approved');
  assert.deepEqual(second.fake.launches.map(launch => launch.role), ['reviewer']);
});

test('a pending human change request is routed before any policy action and is not consumed by it (TASK-2859.19)', async () => {
  const feedback = { source: 'review-1', author: 'operator', state: 'current' as const, disposition: 'REQUEST_CHANGES' as const,
    approval: false, reason: 'fix it', reviewId: '1', findings: [] };
  let reads = 0;
  const { actions, calls } = scripted(['tests'], () => passed);
  const { fake, run } = loop(actions, reviewing(), 3, false, { reconcile: async () => { reads += 1; return feedback; } });
  await run();
  assert.deepEqual([calls.select.length, calls.tests], [0, 0], 'the policy made no decision while a human correction was pending');
  assert.equal(reads, 1, 'the policy step read the feedback once and handed it to the round instead of consuming it');
  assert.ok(fake.errors.some(line => line.includes('Operator correction')), 'the round itself handled the pending correction');
  assert.equal(fake.launches.length, 0, 'no reviewer ran ahead of the correction');
});

test('the tests action re-asks the policy on the rebased head (TASK-2859.19)', async () => {
  const { actions, calls } = scripted(['tests', 'agent', 'agent', 'human'], () => passed);
  const { run } = loop(actions);
  await run();
  assert.ok(calls.reselect);
  const before = calls.select.length;
  assert.equal(await calls.reselect('rebased-head'), false, 'the scripted policy now recommends the agent');
  assert.deepEqual(calls.select[before], { missionId: SLUG, revision: 'rebased-head' });
});

test('a rebase that changes the recommendation sends the round back to the policy before any reviewer launches (TASK-2859.19)', async () => {
  const { actions, calls } = scripted(['agent', 'tests', 'tests', 'agent', 'agent', 'human'], () => passed);
  const { fake, run } = loop(actions);
  await run();
  assert.equal(calls.tests, 1, 'the tests the rebased head calls for ran first');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer'], 'one reviewer launched, after the tests');
  assert.equal(fake.current()?.phase, 'approved');
  const flapping = scripted(['agent', 'tests'], () => ({ kind: 'not-selected' }));
  const bounded = loop(flapping.actions, reviewing(), 5);
  await bounded.run();
  assert.ok(flapping.calls.select.length < 40, 'a recommendation that keeps flipping still reaches the lifetime action limit');
});

test('a direct operator command owns its stopped round and returns the completed round to policy (PX-0077)', async () => {
  const { actions, calls } = scripted(['tests', 'human'], () => passed);
  const { fake, run } = loop(actions, reviewing(), 3, true);
  await run();
  assert.deepEqual([calls.select.length, calls.tests], [2, 1], 'the operator admitted the review, then policy owned the next action');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer']);
});
test('a transient selection failure fails closed without an automatic route (PX-0077)', async () => {
  const failure = { kind: 'policy-exception' as const, message: 'selection blew up' };
  const answers = [{ action: null, failure }, { action: null, failure: null }, { action: null, failure: null }];
  const observed: Array<{ actualAction: string; selectionFailure?: unknown }> = [];
  const actions: PolicyActionPort = { ...scripted([null], () => passed).actions,
    select: async () => answers.length > 1 ? answers.shift()! : answers[0]! };
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(reviewing()), state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    policyActions: actions, reviewStarts: { observe: async facts => { observed.push(facts); } },
    agents: { launch: async launch => { await launch.onStarted?.({ agent: launch.agent, runId: 'run-1' }); return { agent: launch.agent, result: { status: 0 } }; } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) },
  });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 40, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(observed, [], 'no action start is fabricated for a failed selection');
  assert.equal(fake.launches.length, 0);
  assert.deepEqual(fake.exits, [1]);
  assert.match(fake.errors.join('\n'), /policy-exception.*selection blew up/);
});

test('an approved agent round returns to the policy, which dispatches the selected tests once before the human turn begins (PX-0074.01)', async () => {
  const order: string[] = [];
  const starts: Array<{ actualAction: string; gateRunId: string | null }> = [];
  const base = scripted(['agent', 'agent', 'tests', 'human'], () => passed);
  const actions: PolicyActionPort = { ...base.actions,
    runTests: async reselect => {
      order.push('tests');
      starts.push({ actualAction: 'tests', gateRunId: 'gate-1' });
      return await base.actions.runTests(reselect);
    } };
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(reviewing()), state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    policyActions: actions,
    reviewStarts: { observe: async facts => { order.push(facts.actualAction); starts.push({ actualAction: facts.actualAction, gateRunId: null }); } },
    agents: { launch: async launch => { await launch.onStarted?.({ agent: launch.agent, runId: 'run-1' }); return { agent: launch.agent, result: { status: 0 } }; } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) },
    task: { mirrorApproved: async () => { order.push('mirror-approved'); } },
  });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(order, ['agent', 'tests', 'human', 'mirror-approved'], 'the tests ran after approval and before the human turn');
  assert.equal(base.calls.tests, 1, 'the selected action is dispatched exactly once');
  assert.equal(starts.find(start => start.actualAction === 'tests')?.gateRunId, 'gate-1', 'a gate run was recorded for the tests action');
  assert.equal(fake.current()?.phase, 'approved');
  assert.equal(fake.current()?.disposition, 'APPROVED', 'the agent approval stays the only verdict; none is fabricated for the human');
});

type Verdict = 'APPROVED' | 'REQUEST_CHANGES';

/** A loop whose reviewer verdicts are scripted per launch and whose implementer commits a new head on every launch. */
function repairing(verdicts: Verdict[], base: ReturnType<typeof scripted>, extra: Parameters<typeof fakeReviewLoopPorts>[0] = {}) {
  let head = 1;
  const resolutions: string[] = [];
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(reviewing()), state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    policyActions: base.actions,
    agents: { launch: async launch => {
      if (launch.role === 'implementer') { head += 1; resolutions.push(`implementer@head-${head}`); }
      await launch.onStarted?.({ agent: launch.agent, runId: `run-${resolutions.length}` });
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: {
      consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: verdicts.length > 1 ? verdicts.shift()! : verdicts[0]!,
        reviewFindings: [{ id: 'F1', summary: 'fix it' }] }),
      consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'CHANGES_MADE' }),
    },
    preReview: { head: () => `head-${head}` },
    ...extra,
  });
  const run = (actionLimit = 40, operatorInvocation = false, isContinue = false) => runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude',
    actionLimit, skipReviewPreparation: true, operatorInvocation, isContinue }, fake.ports);
  return { fake, run, resolutions };
}

test('agent changes requested dispatches the implementer repair, records it and returns control to the decision owner (PX-0074.03)', async () => {
  // The verdict alone does not schedule the repair: the decision owner selects repair-agent for it.
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const base = following(state);
  const { fake, run, resolutions } = repairing(['REQUEST_CHANGES', 'APPROVED'], base, { state, missionStore: liveStore(state), lifecycle: laneOwner() });
  await run();
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer', 'implementer', 'reviewer'], 'review, repair, then the re-review the decision owner chose');
  assert.deepEqual(resolutions, ['implementer@head-2']);
  const phases = fake.writes.map(write => `${String(write.round)}:${String(write.phase)}`);
  assert.ok(phases.includes('1:fixing'), 'the negative verdict is durable before the repair launches');
  assert.ok(phases.indexOf('1:fixing') < phases.findIndex(phase => phase.startsWith('2:')), 'the repair is recorded before round 2 opens');
  assert.deepEqual([fake.current()?.round, fake.current()?.phase, fake.current()?.disposition], [2, 'approved', 'APPROVED']);
  assert.ok(base.calls.select.length >= 2, 'the decision owner is consulted again after the repair');
  assert.deepEqual(base.calls.select.at(-1), { missionId: SLUG, revision: 'head-2' }, 'on the repaired revision');
  assert.deepEqual(fake.mirrors.filter(lane => lane === 'active'), ['active'], 'the lane moved to the implementer once');
});

test('human changes requested records the operator correction, repairs before any reviewer and returns to the decision owner (PX-0074.03)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const finding = { id: 'F1', summary: 'fix it' };
  const base = changesRecordedMission(state, finding);
  const events: string[] = [];
  let pending = true;
  const feedback = { source: 'review-1', author: 'operator', state: 'current' as const, disposition: 'REQUEST_CHANGES' as const,
    approval: false, reason: 'fix it', reviewId: '1', findings: [finding as never] };
  const policy = scripted(['agent'], () => passed);
  let head = 1;
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(base), state, policyActions: policy.actions,
    humanFeedback: { reconcile: async () => pending ? feedback : null, acknowledge: async () => { pending = false; events.push('acknowledge'); } },
    stateport: { recordRequestedChanges: async (_state, decision) => { events.push(`record:${decision.source?.kind}`); return 'recorded'; } },
    agents: { launch: async launch => { events.push(launch.role); if (launch.role === 'implementer') { head += 1; } return { agent: launch.agent, result: { status: 0 } }; } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }),
      consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'CHANGES_MADE' }) },
    preReview: { head: () => `head-${head}` },
  });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(events.slice(0, 3), ['record:operator', 'acknowledge', 'implementer'], 'the correction is durable and acknowledged before the repair launches');
  assert.equal(events.filter(event => event === 'implementer').length, 1, 'the repair is dispatched once');
  assert.equal(events.indexOf('reviewer') > events.indexOf('implementer'), true, 'no reviewer ran ahead of the correction');
  assert.equal(fake.current()?.disposition, 'APPROVED', 'the decision owner then re-reviewed the repaired change');
  assert.deepEqual(fake.errors, []);
});

test('a failed integration-test check is dispatched once by the loop and returns to the decision owner (PX-0074.03)', async () => {
  const base = scripted(['tests', 'agent'], () => ({ kind: 'completed', verdict: 'failed' }), () => false);
  const { fake, run } = repairing(['APPROVED'], base);
  await run(5);
  assert.equal(base.calls.tests, 1, 'the failed check was dispatched once and the loop never re-ran it');
  assert.ok(base.calls.select.length >= 2, 'the decision owner is consulted again once the check owner returns');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer'], 'control returned to the decision owner, which chose the agent review');
  assert.equal(fake.current()?.phase, 'approved');
  assert.deepEqual(fake.stops, [], 'a settled red check is available to the policy without a handoff');
});

test('a failed check whose repair cannot finish stops on a typed handoff and dispatches no reviewer (PX-0074.03)', async () => {
  const base = scripted(['tests'], () => ({ kind: 'human-handoff', reason: 'rebase-dead-end', detail: 'repair needs a human' }));
  const { fake, run } = repairing(['APPROVED'], base);
  await run(5);
  assert.deepEqual(fake.stops, ['TESTS_ACTION_REBASE_DEAD_END']);
  assert.equal(fake.launches.length, 0);
  assert.equal(base.calls.tests, 1, 'the loop does not retry a check that went to a human');
});

test('a repeated approval delivery is ignored and never begins a second human turn (PX-0074.03)', async () => {
  const starts: string[] = [];
  const base = scripted(['agent'], () => passed);
  const { fake, run } = repairing(['APPROVED'], base, {
    stateport: { recordApproval: async () => 'ignored' },
    reviewStarts: { observe: async facts => { starts.push(facts.actualAction); } },
  });
  await run(3);
  assert.deepEqual(fake.stops, ['REVIEWER_NON_APPROVAL'], 'an ignored verdict ends in a typed stop, not a silent one');
  assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), [], 'no approved lane for an ignored delivery');
  assert.equal(starts.includes('human'), false, 'no human turn began');
  assert.ok(fake.launches.length <= 1 + 3, 'recovery relaunches stay bounded');
});

test('an approval recorded for another round is stale and never reaches the human turn (PX-0074.03)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  state.advanceRound();
  const stale = ReviewState.from(SLUG, { ...state, round: state.round - 1, phase: 'approved', disposition: 'APPROVED' } as ReviewState);
  const base = scripted(['agent'], () => passed);
  let launched = () => false;
  const mission = reviewing();
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(mission), state, policyActions: base.actions,
    preReview: { head: () => currentReviewRound(mission.review!).subject.revision },
    stateport: { read: async () => launched() ? stale : state },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES' }),
      consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'PUSHBACK_ALL' }) },
  });
  launched = () => fake.launches.length > 0;
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 2, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), [], 'a previous round approval is not this round outcome');
  assert.ok(fake.launches.some(launch => launch.role === 'reviewer'), 'the current round still ran its own reviewer');
});

test('a rebase that moves the head re-evaluates the decision on the new identity, while an unchanged head keeps the existing pass (PX-0074.03)', async () => {
  const rebased = { head: 'head-1' };
  const byRevision = (changed: string, reviewed: () => boolean) => {
    const calls = { select: [] as string[], tests: 0 };
    const actions: PolicyActionPort = { select: async facts => { calls.select.push(facts.revision);
      if (reviewed()) { return { action: 'human', failure: null }; }
      return { action: facts.revision === changed && calls.tests === 0 ? 'tests' : 'agent', failure: null }; },
    runTests: async () => { calls.tests += 1; rebased.head = 'head-2'; return passed; }, rebaseInProgress: () => false };
    return { actions, calls };
  };
  rebased.head = 'head-1';
  let movedReviewed = false;
  const moved = byRevision('head-2', () => movedReviewed);
  const changedState = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const changed = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(changedState), lifecycle: laneOwner(), policyActions: moved.actions,
    state: changedState,
    preReview: { head: () => rebased.head, rebase: async () => { rebased.head = 'head-2'; return { ok: true as const }; } },
    artifacts: { consumeReviewer: async () => { movedReviewed = true;
      return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; } } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, changed.ports);
  assert.ok(moved.calls.select.includes('head-2'), 'the rebased change identity was evaluated');
  assert.equal(moved.calls.tests, 1, 'the new identity owed the tests check, which ran before any reviewer launched');
  assert.equal(changed.launches[0]?.role, 'reviewer');
  const order = moved.calls.select;
  assert.ok(order.indexOf('head-2') > order.indexOf('head-1'), 'the decision was first made on the old identity');

  rebased.head = 'head-1';
  let sameReviewed = false;
  const same = byRevision('never', () => sameReviewed);
  const sameState = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const unchanged = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(sameState), lifecycle: laneOwner(), policyActions: same.actions,
    state: sameState,
    preReview: { head: () => rebased.head, rebase: async () => ({ ok: true as const }) },
    artifacts: { consumeReviewer: async () => { sameReviewed = true;
      return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; } } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, unchanged.ports);
  assert.equal(same.calls.tests, 0, 'a same-identity rebase dispatches nothing new');
  assert.deepEqual(unchanged.launches.map(launch => launch.role), ['reviewer'], 'the existing pass stands: one review, no replan');
  assert.deepEqual(unchanged.mirrors.filter(lane => lane === 'approved'), ['approved']);
});

test('a passing tests receipt settles the rebased revision once (px-0082.07)', async () => {
  let head = 'head-1';
  const tested: string[] = [];
  const actions: PolicyActionPort = {
    select: async () => ({ action: 'tests', failure: null }),
    runTests: async reselect => {
      head = 'head-2';
      assert.equal(await reselect(head), true);
      tested.push(head);
      const receipt = { kind: 'completed', verdict: 'passed',
        evidence: { revision: head, gateRunId: 'gate-rebased', outcomes: [] } } as const;
      return receipt;
    },
    rebaseInProgress: () => false,
  };
  const fake = fakeReviewLoopPorts({ slug: SLUG, policyActions: actions,
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    preReview: { head: () => head } });
  await runReviewLoop({ slug: SLUG, skipReviewPreparation: true, isContinue: true }, fake.ports);
  assert.deepEqual(tested, ['head-2']);
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.exits, []);
});

test('the post-verdict selection continues on the current tested revision (px-0082.07)', async () => {
  let head = 'reviewed-head';
  const selected: string[] = [];
  const actions: PolicyActionPort = {
    select: async ({ revision }) => {
      selected.push(revision);
      return { action: selected.length === 3 && revision === 'rebased-head' ? 'human' : 'tests', failure: null };
    },
    runTests: async reselect => {
      head = 'rebased-head';
      assert.equal(await reselect(head), true);
      return { kind: 'completed', verdict: 'passed', evidence: { revision: head } };
    },
    rebaseInProgress: () => false,
  };
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved', disposition: 'APPROVED' });
  const fake = fakeReviewLoopPorts({ slug: SLUG, state, policyActions: actions, preReview: { head: () => head } });
  const context = fakeLoopContext(fake);
  assert.equal(await runPolicyTestsAction(context, true, 1, 'reviewed-head'), 'ran');
  assert.equal(await runPolicyTestsAction(context, true, 1, 'reviewed-head'), 'stop');
  assert.deepEqual(selected, ['reviewed-head', 'rebased-head', 'rebased-head']);
  assert.deepEqual(fake.mirrors, ['approved']);
});

test('negative verdicts that never clear stop at the lifetime action limit (PX-0074.03)', async () => {
  // A policy that keeps choosing review then repair is bounded by the lifetime action limit, not by a fallback.
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const base = following(state);
  const { fake, run } = repairing(['REQUEST_CHANGES'], base, { state, missionStore: liveStore(state) });
  await run(5);
  assert.deepEqual(fake.stops, ['action limit 5 reached']);
  assert.equal(fake.current()?.metadata.humanEscalationReason, 'action limit 5 reached');
  assert.equal(fake.launches.filter(launch => launch.role === 'reviewer').length, 2);
  assert.equal(fake.launches.filter(launch => launch.role === 'implementer').length, 2);
  assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), []);
});

test('blocked, parked and no-change implementer exits stay explicit typed stops with the round durable (PX-0074.03)', async () => {
  const outcomes: Array<[string, { disposition: string; changed: boolean }, string]> = [
    ['blocked', { disposition: 'BLOCKED', changed: false }, 'implementer reported BLOCKED'],
    ['parked', { disposition: 'PARKED', changed: false }, 'implementer reported PARKED'],
    ['no change', { disposition: 'CHANGES_MADE', changed: false }, 'IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED'],
  ];
  for (const [name, outcome, stop] of outcomes) {
    const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
    const base = following(state);
    const { fake, run } = repairing(['REQUEST_CHANGES'], base, { state, missionStore: liveStore(state),
      artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES' }),
        consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: outcome.disposition }) },
      ...(outcome.changed ? {} : { preReview: { head: () => 'head-1' } }),
    });
    await run(8);
    assert.deepEqual(fake.stops, [stop], name);
    assert.equal(fake.launches.filter(launch => launch.recovery).length, name === 'no change' ? 2 : 0, name);
    assert.equal(fake.launches.filter(launch => launch.role === 'reviewer').length, 1, `${name}: no second review after the stop`);
    assert.equal(fake.current()?.phase, 'fixing', `${name}: the unrepaired round stays durable for a restart`);
  }
});

test('an implementer launch that throws is a typed stop and leaves the repair resumable (PX-0074.03)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const base = following(state);
  const { fake, run } = repairing(['REQUEST_CHANGES'], base, { state, missionStore: liveStore(state),
    agents: { launch: async launch => { if (launch.role === 'implementer') { throw new Error('launcher interrupted'); } return { agent: launch.agent, result: { status: 0 } }; } },
  });
  await run(4);
  assert.deepEqual(fake.exits, [1]);
  assert.equal(fake.launches.filter(launch => launch.role === 'implementer').length, 1, 'the interrupted repair is not retried in-process');
  assert.equal(fake.current()?.phase, 'fixing');
});

test('a restart on a round recorded as fixing repairs once and never re-runs the recorded review (PX-0074.03)', async () => {
  const fixing = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  fixing.transitionTo('fixing');
  fixing.disposition = 'REQUEST_CHANGES';
  let head = 1;
  const base = following(fixing);
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(fixing, changesRecordedMission(fixing, { id: 'F1', summary: 'fix it' })), lifecycle: laneOwner(), policyActions: base.actions, state: fixing,
    agents: { launch: async launch => { if (launch.role === 'implementer') { head += 1; } return { agent: launch.agent, result: { status: 0 } }; } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }),
      consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'CHANGES_MADE' }) },
    preReview: { head: () => `head-${head}` } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, isContinue: true, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer', 'reviewer'], 'the recorded negative verdict is repaired, not re-reviewed');
});

test('a recorded human-intervention blocker stops the entry with no decision, launch or action (PX-0074.03)', async () => {
  const intervention = fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: { ...repeatReview(),
    intervention: { requestedAt: '2026-11-19T10:00:00Z', requestedBy: 'reviewer', reason: 'needs a human' } } });
  const base = scripted(['tests'], () => passed);
  const { fake, run } = repairing(['APPROVED'], base, { missionStore: storeFor(intervention) });
  await run(4);
  assert.deepEqual(fake.exits, [1]);
  assert.ok(fake.errors.some(line => line.includes('requires human intervention')), 'the stop is named');
  assert.deepEqual([base.calls.select.length, base.calls.tests, fake.launches.length], [0, 0, 0]);
});

test('a check that fails after the agent approval is repaired once, then the approval reaches its human turn exactly once (PX-0074.03)', async () => {
  const order: string[] = [];
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const base = scripted(['agent', 'agent', 'tests', 'human'], () => ({ kind: 'completed', verdict: 'failed' }), () => false);
  const { fake, run } = repairing(['APPROVED'], base, { state, missionStore: liveStore(state), lifecycle: laneOwner(),
    reviewStarts: { observe: async facts => { order.push(facts.actualAction); } },
    task: { mirrorApproved: async () => { order.push('mirror-approved'); } },
  });
  await run(4);
  assert.equal(base.calls.tests, 1, 'the failed check was dispatched once');
  assert.deepEqual(order.filter(entry => entry === 'agent'), ['agent'], 'the repair did not re-dispatch the agent review');
  assert.deepEqual(order.filter(entry => entry === 'human'), ['human'], 'one human turn');
  assert.deepEqual(order.filter(entry => entry === 'mirror-approved'), ['mirror-approved']);
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer']);
});

test('after approval a completed policy action is not repeated on restart (PX-0074.01)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const once = scripted(['agent', 'agent', 'tests', 'human'], () => passed);
  const starts: string[] = [];
  const bounded = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(state), lifecycle: laneOwner(),
    state, policyActions: once.actions, reviewStarts: { observe: async facts => { starts.push(facts.actualAction); } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, bounded.ports);
  assert.equal(once.calls.tests, 1, 'the selected check ran once on the approved change');
  assert.equal(starts.filter(action => action === 'human').length, 1, 'the human turn then begins once');
  assert.deepEqual(bounded.mirrors.filter(lane => lane === 'approved'), ['approved']);
  assert.equal(bounded.current()?.disposition, 'APPROVED');
  // A policy that re-selects the check it already passed dispatches nothing new; it does not spin on its own result.
  const spin = scripted(['agent', 'agent', 'tests', 'tests', 'human'], () => passed);
  const spinning = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' })),
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }), policyActions: spin.actions,
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, spinning.ports);
  assert.equal(spin.calls.tests, 1, 'the completed check is not re-dispatched for the same revision');
  // A restart over the approved round sees the recorded history, which no longer recommends tests: nothing is dispatched again.
  const restarted = scripted(['human'], () => passed);
  const approved = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  approved.transitionTo('approved');
  approved.disposition = 'APPROVED';
  const again = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(approved), lifecycle: laneOwner(), state: approved, policyActions: restarted.actions });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, isContinue: true, skipReviewPreparation: true }, again.ports);
  assert.equal(restarted.calls.tests, 0, 'a completed action is not re-dispatched on restart');
  assert.equal(again.launches.length, 0, 'no second reviewer ran for the already approved round');
  assert.deepEqual(again.mirrors.filter(lane => lane === 'approved'), ['approved']);
});

test('resumed approved repair uses the retained failed case before any gate run (TASK-2877.01)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved', round: 1 });
  const base = scripted(['repair-tests', 'human'], () => passed);
  const caseOutput = 'fails to reconcile the retained receipt: expected gate-42, got gate-41';
  const readRevisions: string[] = [];
  const actions: PolicyActionPort = { ...base.actions,
    retainedTestsFailure: revision => {
      readRevisions.push(revision);
      const gate = { key: 'unit', command: 'npm test', exitCode: 1, diagnostics: caseOutput };
      return { kind: 'ready', runId: 'gate-42', brief: `Integration run gate-42 failed on ${revision}: ${caseOutput}`,
        failedGate: gate, failedGates: [gate] };
    },
    completeApprovedTestsRepair: async () => {},
  };
  const { fake, run } = repairing(['APPROVED'], base, {
    state, missionStore: liveStore(state), lifecycle: laneOwner(), policyActions: actions,
  });
  await run(40, true, true);
  assert.equal(base.calls.tests, 0, 'repair-tests starts no gate run');
  assert.deepEqual(readRevisions, ['head-1', 'head-1'], 'recheck eligibility and repair dispatch both read the approved revision');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer']);
  assert.match(fake.launches[0]?.prompt?.jointRepair ?? '', /expected gate-42, got gate-41/);
  assert.deepEqual(base.calls.select.at(-1), { missionId: SLUG, revision: 'head-2' });
});

/** Tests-only and joint repair prompts assign configured integration verification to Parallix and never ask the agent to run it. */
function assertParallixOwnsVerification(prompt: string): void {
  assert.match(prompt, /Parallix runs the configured integration verification after you submit; do not run it yourself/);
  assert.match(prompt, /Focused diagnosis of the failing case is fine/);
  assert.doesNotMatch(prompt, /(?:^|[.\n]\s*)(?:please )?run the (?:configured )?integration/i);
}

test('an approved tests selection settles red before selecting one retained repair (TASK-2877.01)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const order: string[] = [];
  const base = scripted(['agent', 'agent', 'tests', 'repair-tests', 'human'], () => ({ kind: 'completed', verdict: 'failed' }));
  const gate = { key: 'integration-ci', command: 'npm test', exitCode: 1, diagnostics: 'FAIL invoice preview: 12 !== 10' };
  const actions: PolicyActionPort = { ...base.actions,
    select: async facts => { const picked = await base.actions.select(facts); order.push(`select ${picked.action}`); return picked; },
    runTests: async select => { const result = await base.actions.runTests(select); order.push('gate settled'); return result; },
    retainedTestsFailure: revision => readRetainedTestsFailure({
      readGateResult: () => ({ status: 'failed', gateRunId: 'gate-1', revision: 'head-1', outcomes: [gate] }),
      loadPhaseGates: () => [{ ...gate, order: 1 }],
    }, '/fixture', revision),
    completeApprovedTestsRepair: async () => { order.push('complete repair'); },
  };
  const { fake, run } = repairing(['APPROVED'], base, { state, missionStore: liveStore(state), lifecycle: laneOwner(), policyActions: actions });
  await run();
  assert.deepEqual(order.slice(2), ['select tests', 'gate settled', 'select repair-tests', 'complete repair', 'select human']);
  assert.equal(base.calls.tests, 1);
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer', 'implementer']);
  assert.match(fake.launches.at(-1)?.prompt?.jointRepair ?? '', /FAIL invoice preview: 12 !== 10/);
  assertParallixOwnsVerification(fake.launches.at(-1)?.prompt?.jointRepair ?? '');
});

test('a selected repair receives the checkpoint rejection before policy selects again (px-0098)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved', round: 1 });
  const base = scripted(['repair-tests', 'human'], () => passed);
  const gate = { key: 'unit', command: 'npm test', exitCode: 1, diagnostics: 'retained failure' };
  const diagnostic = 'Record fix evidence for CP-2 before handing off test repair gate-42';
  const order: string[] = [];
  let head = 'head-1';
  const stages: Array<string | undefined> = [];
  const actions: PolicyActionPort = { ...base.actions,
    select: async facts => {
      const selected = await base.actions.select(facts);
      order.push(`select ${selected.action}`);
      return selected;
    },
    retainedTestsFailure: () => ({ kind: 'ready', runId: 'gate-42', brief: gate.diagnostics, failedGate: gate, failedGates: [gate] }),
    openTestsRepair: async () => [{ name: 'CP-2', gateKey: gate.key }],
    completeTestsRepair: async () => {
      if (!order.includes('retry')) { throw new TestsRepairEvidenceMissing('CP-2', 'gate-42'); }
      order.push('validated');
    },
    completeApprovedTestsRepair: async (_repair, revision) => {
      assert.equal(state.phase, 'approved', 'the original approval is never moved back to reviewing');
      assert.equal(revision, 'head-2', 'the handoff receives the committed repair');
      order.push('handoff');
    },
  };
  const { fake, run } = repairing(['APPROVED'], base, {
    state, missionStore: liveStore(state), lifecycle: laneOwner(), policyActions: actions,
    preReview: { head: () => head },
    agents: { recordStage: async (_role, _state, _identity, launch) => { stages.push(launch?.result?.runId as string); },
      launch: async launch => {
      order.push(launch.recovery ? 'retry' : 'implementer');
      head = 'head-2';
      return { agent: launch.agent, result: { status: 0, runId: `run-${stages.length + 1}` } };
    } },
  });
  await run(40, true, true);
  const retry = fake.launches[1];
  const prompt = `${retry?.prompt?.jointRepair ?? ''}\n${retry?.recovery?.prompt('codex') ?? ''}`;
  assert.ok(prompt.includes(diagnostic), `retry prompt must include the exact checkpoint rejection: ${prompt}`);
  assert.match(prompt, /px checkpoint record[^\n]*--name CP-2/);
  assert.match(prompt, /px resolve[^\n]*--finding TESTS/);
  assert.deepEqual(stages, ['run-1', 'run-2']);
  assert.deepEqual(fake.exits, []);
  assert.deepEqual(order, ['select repair-tests', 'implementer', 'retry', 'validated', 'handoff', 'select human']);
});

test('missing, incomplete or stale retained test results start no work (TASK-2877.01)', async () => {
  const gate = { key: 'unit', command: 'npm test', exitCode: 1, diagnostics: 'failed case' };
  for (const [revision, diagnostic, stop] of [
    [null, '', 'MISSING'], ['head-1', '', 'MISSING'], ['other-head', gate.diagnostics, 'STALE'],
  ] as const) {
    const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved' });
    const base = scripted(['repair-tests'], () => passed);
    const actions: PolicyActionPort = { ...base.actions, retainedTestsFailure: head => readRetainedTestsFailure({
      readGateResult: () => revision ? { status: 'failed', gateRunId: 'old-run', revision, outcomes: [{ ...gate, diagnostics: diagnostic }] } : null,
      loadPhaseGates: () => [{ ...gate, order: 1 }],
    }, '/fixture', head) };
    const { fake, run } = repairing(['APPROVED'], base, { state, missionStore: liveStore(state), policyActions: actions });
    await run();
    const detail = stop === 'STALE'
      ? 'Retained integration failure old-run does not match head-1 and its gate plan.'
      : 'No retained integration failure with case output for head-1.';
    assert.deepEqual(fake.stops, [`REPAIR_TESTS_${stop}: ${detail}`], 'workflow retains the cause of the refused repair (PX-0068.05)');
    assert.equal(state.metadata.humanEscalationReason, `REPAIR_TESTS_${stop}`);
    assert.deepEqual(fake.exits, [1], 'a retained repair refusal must fail the workflow command');
    assert.equal(base.calls.tests, 0);
    assert.deepEqual(fake.launches, []);
  }
});

test('direct approved reentry runs owed tests and returns their result to policy on the existing round (PX-0081)', async () => {
  const review = approvedReview(SLUG);
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { status: 'integration', assignee: agentFamily('codex'), review }));
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved', round: 1 });
  const actions: string[] = [];
  let passingReceipt = false;
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: store, lifecycle: laneOwner(), state,
    provider: {},
    policyActions: {
      select: async () => {
        actions.push(passingReceipt ? 'merge' : 'tests');
        return { action: passingReceipt ? 'merge' : 'tests', failure: null };
      },
      runTests: async () => {
        actions.push('passed');
        assert.equal(store.mission().review, review);
        passingReceipt = true;
        return passed;
      },
      rebaseInProgress: () => false,
    },
  });
  Object.assign(fake.ports, { approvalRevocation: { revoke: async () => assert.fail('the existing approval must stay effective') } });
  const enter = () => runReviewLoop({ slug: SLUG, isContinue: true, operatorInvocation: true }, fake.ports);
  await enter();
  await enter();

  assert.deepEqual(actions, ['tests', 'passed', 'merge', 'merge']);
  assert.equal(store.mission().review, review);
  assert.equal(fake.current()?.round, 1);
  assert.equal(fake.current()?.phase, 'approved');
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.exits, []);
});

test('direct review recovers approval made stale by tests preparation and replans once on the new candidate (PX-0081)', async () => {
  const base = approvedReview(SLUG);
  const [round] = base.rounds;
  assert.equal(round.decision?.kind, 'approved');
  const review = { ...base, rounds: [{ ...round, decision: { ...round.decision, revision: round.subject.revision } }] } as typeof base;
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { status: 'integration', assignee: agentFamily('codex'), review }));
  const lifecycle = new MissionLifecycleService(store);
  let head = String(round.subject.revision);
  const identity = { branchHead: () => head, changeIdentity: (revision: string) => revision };
  const useCase = new RevokeReviewDecisionUseCase(store, lifecycle, null, identity);
  const actions: string[] = [];
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: store, lifecycle,
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', phase: 'approved' }),
    preReview: { head: identity.branchHead, approvalCoverage: current => missionApprovalCoverage(current, identity) },
    reviewPreparation: { reviewPreparation: async () => {
      actions.push('review-preparation');
      const { mission, version } = await store.load();
      assert.equal(mission.reviewPreparationPending, true);
      const successor = currentReviewRound(mission.review!);
      const submitted = await lifecycle.transition({ operationId: 'prepare-stale-successor', missionId: mission.id,
        expectedVersion: version, capabilities: new Set(['mission:transition']), actor: successor.reviewer,
        occurredAt: successor.startedAt, command: { type: 'submit-for-review', gatesPassed: true, review: mission.review!,
          preparedRevision: successor.subject.revision,
          reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({ eligible: [successor.reviewer], strategy: 'random' }) } });
      assert.equal(submitted.status, 'completed', submitted.error?.message ?? 'the successor round must enter review');
      return { ok: true };
    } },
    policyActions: {
      select: async ({ revision }) => {
        actions.push(`select:${revision}`);
        return { action: revision === round.subject.revision ? 'tests' : 'human', failure: null };
      },
      runTests: async () => {
        head = 'prepared-candidate';
        actions.push('prepare');
        return { kind: 'human-handoff', reason: 'stale-approval', detail: 'coverage changed during preparation' };
      },
      rebaseInProgress: () => false,
    },
  });
  Object.assign(fake.ports, { approvalRevocation: { revoke: async (request: Omit<Parameters<typeof useCase.execute>[0], 'slug' | 'occurredAt'>) => {
    actions.push('revoke');
    const result = await useCase.execute({ ...request, slug: SLUG, occurredAt: '2026-11-26T12:00:00Z' });
    assert.equal(result.status, 'completed');
    return { ok: true };
  } } });
  const enter = () => runReviewLoop({ slug: SLUG, isContinue: true, operatorInvocation: true }, fake.ports);
  await enter();
  await enter();

  assert.deepEqual(actions, [`select:${round.subject.revision}`, 'prepare', 'revoke', 'review-preparation',
    'select:prepared-candidate', 'select:prepared-candidate']);
  const [withdrawn, successor] = store.mission().review!.rounds;
  assert.equal(withdrawn.subject, round.subject);
  assert.equal(successor?.subject.revision, head);
  assert.equal(store.mission().review!.rounds.length, 2);
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.exits, []);
});

test('a tests action that ends in a handoff or cancellation stops the approved round typed and never re-dispatches (PX-0074.01)', async () => {
  const outcomes: Array<[PolicyTestsOutcome, string | null]> = [
    [{ kind: 'completed', verdict: 'cancelled' }, 'TESTS_ACTION_CANCELLED'],
    [{ kind: 'human-handoff', reason: 'interrupted', detail: 'killed' }, 'TESTS_ACTION_INTERRUPTED'],
    [{ kind: 'human-handoff', reason: 'concurrent-entry', detail: 'running in process 4242' }, null],
  ];
  for (const [outcome, escalation] of outcomes) {
    const order: string[] = [];
    const base = scripted(['agent', 'agent', 'tests'], () => outcome);
    const fake = fakeReviewLoopPorts({
      slug: SLUG, missionStore: storeFor(reviewing()), state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
      policyActions: base.actions,
      reviewStarts: { observe: async facts => { order.push(facts.actualAction); } },
      agents: { launch: async launch => { await launch.onStarted?.({ agent: launch.agent, runId: 'run-1' }); return { agent: launch.agent, result: { status: 0 } }; } },
      artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) },
      task: { mirrorApproved: async () => { order.push('mirror-approved'); } },
    });
    await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, fake.ports);
    assert.deepEqual(order, ['agent'], JSON.stringify(outcome));
    assert.deepEqual(fake.stops, escalation ? [escalation] : [], JSON.stringify(outcome));
    assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), [], 'a check that needs a human does not open the human turn');
    assert.equal(base.calls.tests, 1, 'the loop does not retry a check that went to a human');
  }
});

/** An active Mission whose current round durably records a changes-requested decision awaiting repair. */
function changesRecordedMission(state: ReviewState, finding: { id: string; summary: string }): Mission {
  const review = repeatReview();
  const round = review.rounds[1]!;
  return fixtureMission(SLUG, { status: 'active', assignee: agentFamily('codex'), review: { ...review, rounds: [{ ...round, number: 1,
    startedAt: state.startedAt, phase: 'fixing' as const,
    decision: { kind: 'changes-requested' as const, revision: round.subject.revision, decidedAt: '2026-10-01T00:04:00Z', comment: 'fix it',
      findings: [{ ...finding, id: finding.id as never, location: null }] } }] } });
}

test('a red automated join moves to active only when policy selects one repair (PX-0077)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  state.transitionTo('fixing');
  state.disposition = 'REQUEST_CHANGES';
  const policy = scripted(['repair-agent'], () => passed);
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: storeFor(changesRecordedMission(state, { id: 'F1', summary: 'fix it' })),
    state, policyActions: policy.actions });
  const result = await runPolicyTestsAction(fakeLoopContext(fake, { slug: SLUG }), true);
  assert.equal(result, 'repair', 'policy requests the existing lifecycle/repair owner exactly once');
  assert.equal(policy.calls.select.length, 1);
  assert.equal(fake.launches.length, 0, 'selection itself never launches the repair agent');
});

test('a failed tests result returns to policy before repair is requested (PX-0077)', async () => {
  const state = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  state.transitionTo('fixing');
  state.disposition = 'REQUEST_CHANGES';
  const policy = scripted(['tests', 'repair-tests'], () => ({ kind: 'completed', verdict: 'failed' }));
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: storeFor(changesRecordedMission(state, { id: 'F1', summary: 'tests failed' })), state,
    policyActions: policy.actions });
  const context = fakeLoopContext(fake, { slug: SLUG });
  assert.equal(await runPolicyTestsAction(context, true), 'ran', 'the failed result is evidence for another selection');
  assert.equal(await runPolicyTestsAction(context, true), 'repair-tests');
  assert.equal(policy.calls.tests, 1);
  assert.equal(fake.launches.length, 0);
});

/** A persisted repair history: a retained gate repair row, optionally answered by a human-only blocker. */
function repairHistory(blocker: string | null): Mission {
  return fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: repeatReview(),
    checkpoints: [{ missionId: missionId(SLUG), name: 'CP-1', nextActionText: 'repair the gate',
      goalCheck: [{ criterion: 'the gate passes', evidence: 'recorded failure' }],
      repair: { incidentId: 'gate-1', command: 'npm run test:ci', authorizedGates: ['npm run test:ci'],
        authorizedCriteria: ['the gate passes'], attempt: 1, verified: false, evidenceRecorded: true,
        occurrence: { openedMissionRevision: 1, worktree: '/worktree', failureRevision: 'a1b2c3', failureEvidenceId: 'ev-1' },
        ...(blocker ? { blocker: { command: 'npm run test:ci', diagnostic: 'the gate cannot be repaired automatically', authorityReason: blocker, proposedCorrection: 'a human decides' } } : {}) } }] });
}

test('a persisted repair blocker is durable human authority and the entry starts no work (PX-0077)', async () => {
  const { actions, calls } = scripted(['agent'], () => passed);
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: storeFor(repairHistory('the locked contract changed')),
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }), policyActions: actions });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(calls.select, [], 'the history already names the human, so no action is scheduled');
  assert.deepEqual(fake.launches, [], 'no reviewer or implementer is launched for a human-only repair');
  assert.deepEqual(fake.mirrors, [], 'the entry moves no lane');
  assert.deepEqual(fake.exits, [1], 'the entry stops with a typed failure');
  assert.match(fake.errors.join('\n'), /requires human intervention/);
});

test('a retained repair row without a blocker leaves the next action to the policy (PX-0077)', async () => {
  const { actions, calls } = scripted(['agent'], () => passed);
  const fake = fakeReviewLoopPorts({ slug: SLUG, missionStore: storeFor(repairHistory(null)),
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }), policyActions: actions,
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, fake.ports);
  assert.ok(calls.select.length >= 1, 'the policy is asked before any work runs');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer'], 'the policy-selected review ran, not a repair');
  assert.equal(fake.stops.length + fake.exits.length, 0, 'the retained row neither stops nor escalates the entry');
});

test('a green join moves the candidate to integration only after its revision passes, a red join repairs once (PX-0077)', async () => {
  const green = scripted(['agent', 'agent', 'tests', 'merge'], () => passed);
  const greenMoves: string[] = [];
  const greenState = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const greenFake = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(greenState), lifecycle: laneOwner(greenMoves),
    state: greenState, policyActions: green.actions,
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, greenFake.ports);
  assert.deepEqual(greenFake.launches.map(launch => launch.role), ['reviewer'], 'the green join launched only the selected review');
  assert.deepEqual(greenMoves, ['approve'], 'the candidate moved to integration once its revision passed');
  assert.deepEqual(greenFake.mirrors.filter(lane => lane === 'approved'), ['approved'], 'the merge decision promotes the candidate');

  const red = scripted(['agent', 'agent', 'tests', 'repair-agent', 'agent'], () => ({ kind: 'completed', verdict: 'failed' }));
  const redMoves: string[] = [];
  const redState = new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' });
  const redFake = fakeReviewLoopPorts({ slug: SLUG, missionStore: liveStore(redState), lifecycle: laneOwner(redMoves),
    state: redState, policyActions: red.actions,
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES' }) } });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 4, skipReviewPreparation: true }, redFake.ports);
  assert.equal(red.calls.tests, 1, 'the failed check ran once');
  assert.deepEqual(redMoves, [], 'a failed join never moves the candidate to integration');
  assert(redFake.launches.some(launch => launch.role === 'implementer'), 'the policy-selected repair ran');
  assert.equal(redFake.launches.filter(launch => launch.role === 'implementer').length, 1, 'the failed join goes to active for one repair only');
});

test('joined tests, agent and human findings reach one implementer before a fresh selection (TASK-2877.01)', async () => {
  let submitted = false;
  let head = 'head-1';
  const acknowledged: string[] = [];
  const feedback = { source: 'forgejo:review:4706', author: 'operator', state: 'current' as const,
    disposition: 'REQUEST_CHANGES' as const, approval: false, reason: 'shorten the configuration guide',
    findings: [{ id: 'H1', summary: 'shorten the configuration guide' }] };
  const actions = scripted(['agent'], () => passed).actions;
  const seen: string[] = [];
  const fake = fakeReviewLoopPorts({
    slug: SLUG, state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    policyActions: { ...actions,
      select: async ({ revision }) => {
        seen.push(revision);
        return { action: revision === 'head-1' ? 'agent' : 'human', failure: null };
      },
      selectRound: async () => ({ plan: syntheticPolicyArtifactV2().roundPlan, failure: null }),
      runConcurrentTests: async () => ({ kind: 'completed', verdict: 'failed', repairBrief: 'gate finding: expected 12, got 10' }),
      withdrawHuman: async () => assert.fail('an answered human request cannot be withdrawn'),
    },
    preReview: { head: () => head },
    humanFeedback: {
      reconcile: async () => submitted ? feedback : null,
      acknowledge: async (_state, current) => { acknowledged.push(current.source); submitted = false; },
    },
    artifacts: {
      consumeReviewer: async () => {
        submitted = true;
        return { consumed: true, ok: true, reviewState: 'REQUEST_CHANGES',
          reviewFindings: [{ id: 'A1', summary: 'agent finding' }] };
      },
      consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'CHANGES_MADE', changedRevision: true }),
    },
    agents: { launch: async launch => {
      if (launch.role === 'implementer') { head = 'head-2'; }
      return { agent: launch.agent, result: { status: 0 } };
    } },
  });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 5, skipReviewPreparation: true }, fake.ports);
  const repairs = fake.launches.filter(launch => launch.role === 'implementer');
  assert.equal(repairs.length, 1);
  const [repair] = repairs;
  assert.deepEqual(seen, ['head-1', 'head-2']);
  assert.deepEqual(acknowledged, [feedback.source]);
  assert.match(repair?.prompt?.humanFeedback ?? '', /shorten the configuration guide/);
  assert.match(repair?.prompt?.jointRepair ?? '', /expected 12, got 10[\s\S]*agent finding/);
  assertParallixOwnsVerification(repair?.prompt?.jointRepair ?? '');
});
