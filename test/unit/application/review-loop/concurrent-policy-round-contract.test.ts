import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { settleConcurrentPolicyRound, startConcurrentPolicyRound } from '../../../../src/application/review-loop/concurrent-policy-round.js';
import { runParallelReviewerBatch } from '../../../../src/application/review-loop/parallel-reviewers.js';
import { ReviewRound } from '../../../../src/application/review-loop/round.js';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import type { PolicyActionPort, PolicyTestsOutcome } from '../../../../src/application/ports/verification-policy.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { Mission } from '../../../../src/domain/mission.js';
import { decideMission } from '../../../../src/domain/mission-workflow.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, currentReviewRound, recordReviewerResult, reviewFindingId, revokeApprovedDecision, type Review } from '../../../../src/domain/review.js';
import { createReviewerPolicyStatePort, ReviewState } from '../../../../src/adapters/review/review-state.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { repeatReview } from '../../../fixtures/repeat-review.js';
import { fakeLoopContext, fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { agentRepairPolicyArtifact, syntheticPolicyArtifactV2 } from '../verification-policy/policy-artifact.fixture.js';
import { adaptVerificationHistory } from '../../../../src/application/verification-policy/history-adapter.js';
import { deriveBelief } from '../../../../src/application/verification-policy/belief.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { recommend } from '../../../../src/application/verification-policy/recommend.js';
import type { IntegrationGateEvidence } from '../../../../src/application/ports/gate-evidence.js';
import { reviewActionStarted } from '../../../../src/application/review-action-history.js';
import type { ReviewActionStarted } from '../../../../src/application/ports/review-action-history.js';
import { missionId } from '../../../../src/domain/mission.js';
import { loadReviewActionCount, reserveOperatorFreshRound, startReviewAction } from '../../../../src/application/review-loop/action-limit.js';
import { ReviewRoundUseCase } from '../../../../src/application/review-round-use-case.js';
import type { ReviewRoundEntryPort } from '../../../../src/application/ports/review-round.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { RevokeReviewDecisionUseCase } from '../../../../src/application/revoke-review-decision-use-case.js';
import { missionApprovalCoverage } from '../../../../src/application/approval-coverage.js';

const SLUG = 'task-concurrent-policy-round';
const passed: PolicyTestsOutcome = { kind: 'completed', verdict: 'passed' };
const concurrentRuleA = syntheticPolicyArtifactV2().roundPlan;

function reviewing(): Mission {
  return fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: repeatReview() });
}

function storeFor(mission: Mission) {
  return { load: async () => ({ kind: 'found' as const, mission, version: missionVersion(1) }) } as never;
}

function concurrentActions(overrides: Partial<PolicyActionPort>): PolicyActionPort {
  return {
    select: async () => ({ action: 'agent', failure: null }),
    runTests: async () => passed,
    rebaseInProgress: () => false,
    selectRound: async () => ({ plan: concurrentRuleA, failure: null }),
    ...overrides,
  };
}

function recordedActions(slug: string, initial = 0) {
  const records: ReviewActionStarted[] = [];
  return {
    records,
    history: {
      count: async () => initial + records.length,
      record: async (input: Omit<ReviewActionStarted, 'schemaVersion' | 'repositoryId' | 'missionId' | 'actionSequence' | 'failureReason' | 'idempotencyKey' | 'recordedAt'>) => {
        const existing = records.find(record => record.action === input.action && record.correlation === input.correlation
          && record.changeIdentity === input.changeIdentity);
        if (existing) { return existing; }
        const record = reviewActionStarted({ repositoryId: 'repo-a', missionId: missionId(slug), ...input }, initial + records.length + 1);
        records.push(record);
        return record;
      },
    },
  };
}

test('rule (a) exposes human, tests and agent starts before either automated verdict (TASK-2867.08)', async () => {
  const order: string[] = [];
  let agentStarted = () => {};
  const agentStart = new Promise<void>(resolve => { agentStarted = resolve; });
  const actions = concurrentActions({
    runConcurrentTests: async () => { order.push('tests-start'); await agentStart; order.push('tests-verdict'); return passed; },
    withdrawHuman: async () => { assert.fail('all-pass round must retain the human request'); },
  });
  const actionHistory = recordedActions(SLUG);
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(reviewing()), state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    policyActions: actions,
    actionHistory: actionHistory.history,
    reviewStarts: { observe: async facts => { order.push(`${facts.actualAction}-start`); } },
    agents: { launch: async launch => {
      order.push('agent-launch');
      await launch.onStarted?.({ agent: launch.agent, runId: 'agent-run' });
      agentStarted();
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: { consumeReviewer: async () => { order.push('agent-verdict'); return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; } },
  });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 40, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(order.slice(0, 4), ['human-start', 'tests-start', 'agent-launch', 'agent-start']);
  assert.ok(order.indexOf('tests-verdict') > order.indexOf('agent-start'));
  assert.ok(order.indexOf('agent-verdict') > order.indexOf('agent-start'));
  assert.deepEqual(fake.mirrors.filter(lane => lane === 'approved'), [],
    'the concurrent join records evidence; only a later POMDP action may request a lifecycle transition');
  assert.deepEqual(actionHistory.records.map(record => [record.actionSequence, record.action]),
    [[1, 'human'], [2, 'tests'], [3, 'agent']]);
});

test('a rejection of the pinned rebased candidate dispatches repair after green concurrent tests (PX-0078.01)', async () => {
  const review = pendingReview(SLUG);
  const round = { ...currentReviewRound(review), number: 6, reviewer: agentFamily('claude'), implementer: agentFamily('codex') };
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { status: 'review', assignee: round.implementer,
    review: { ...review, rounds: [round] } }));
  const pinned = changeRevision('rebased-candidate');
  let head = round.subject.revision;
  let gates: IntegrationGateEvidence | null = null;
  const actionHistory = recordedActions(SLUG, 32);
  const parsed = parsePolicyArtifact(agentRepairPolicyArtifact());
  assert.ok(parsed.ok);
  const { artifact } = parsed;
  const selections: Array<{ revision: string; action: string | null }> = [];
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: store,
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', round: 6, startedAt: round.startedAt }),
    stateport: createReviewerPolicyStatePort(SLUG, store),
    routing: { eligibleFamilies: () => ['claude', 'custom', 'codex'] },
    preReview: { head: () => head, rebase: async () => { head = pinned; return { ok: true }; } },
    actionHistory: actionHistory.history,
    policyActions: concurrentActions({
      select: async ({ revision }) => {
        const history = adaptVerificationHistory(store.mission().review, gates);
        assert.ok(history.ok);
        const belief = deriveBelief(artifact, history.entries);
        assert.ok(belief.ok);
        const selected = recommend(artifact, belief.belief, history.record);
        const action = selected.kind === 'recommendation' ? selected.action : null;
        selections.push({ revision, action });
        return { action, failure: null };
      },
      runConcurrentTests: async revision => {
        assert.equal(revision, pinned);
        assert.equal(head, pinned);
        gates = { checkout: { kind: 'present', revision: pinned, clean: true }, configured: ['unit'], running: null,
          receipt: { id: 'round-6-tests', revision: pinned, observedAt: '2026-08-04T11:00:00Z', passed: true },
          gates: [{ key: 'unit', proof: { state: 'current', revision: pinned, observedAt: '2026-08-04T11:00:00Z' }, failure: null }] };
        return passed;
      },
      withdrawHuman: async () => true,
    }),
    agents: { launch: async launch => {
      const runId = `run-${launch.agent}`;
      await launch.onStarted?.({ agent: launch.agent, runId });
      return { agent: launch.agent, result: { status: 0, runId } };
    } },
    artifacts: {
      consumeReviewer: async reviewer => {
        const { mission, version } = await store.load();
        assert.ok(mission.review);
        assert.equal(currentReviewRound(mission.review).reviewerPolicy?.revision, pinned);
        const findings = [{ id: reviewFindingId(`finding-${reviewer}`), summary: 'Needs repair', location: null }];
        const publishedAt = '2026-08-04T12:00:00Z';
        const recorded = recordReviewerResult(mission.review, { publicationId: reviewer, reviewerId: reviewer,
          agentFamily: agentFamily(reviewer), revision: pinned, decision: 'changes-requested', findings,
          outcome: 'completed', status: 0, publishedAt });
        const decision = currentReviewRound(recorded).reviewerResults!.length === 2
          ? applyReviewerCommand(recorded, { type: 'request-changes', revision: pinned, decidedAt: publishedAt, comment: null, findings })
          : recorded;
        await store.save({ ...mission, review: decision }, version);
        return { consumed: true, ok: true, reviewState: 'REQUEST_CHANGES', reviewFindings: findings };
      },
      consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'BLOCKED' }),
    },
  });

  await runReviewLoop({ slug: SLUG, isContinue: true, skipReviewPreparation: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(fake.launches.map(launch => [launch.role, launch.agent]),
    [['reviewer', 'claude'], ['reviewer', 'custom'], ['implementer', 'codex']]);
  assert.deepEqual(selections.at(-1), { revision: pinned, action: 'repair-agent' });
  assert.deepEqual(actionHistory.records.map(record => [record.actionSequence, record.action]),
    [[33, 'human'], [34, 'tests'], [35, 'agent'], [36, 'agent'], [37, 'repair']]);
  const settled = currentReviewRound(store.mission().review!);
  assert.equal(settled.subject.revision, round.subject.revision);
  assert.equal(settled.decision?.revision, pinned);
  assert.deepEqual(settled.reviewerResults?.map(result => result.revision), [pinned, pinned]);
  assert.deepEqual(fake.errors, []);
});

test('a direct review after fixes keeps its agent request inside the concurrent policy round (PX-0077)', async () => {
  const order: string[] = [];
  let agentStarted = () => {};
  const agentStart = new Promise<void>(resolve => { agentStarted = resolve; });
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(reviewing()),
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', round: 11 }),
    policyActions: concurrentActions({
      select: async () => ({ action: 'human', failure: null }),
      runConcurrentTests: async () => {
        order.push('tests-start');
        await agentStart;
        order.push('tests-verdict');
        return passed;
      },
      withdrawHuman: async () => assert.fail('the passing round retains its human request'),
    }),
    reviewStarts: { observe: async facts => { order.push(`${facts.actualAction}-start`); } },
    agents: { launch: async launch => {
      order.push('agent-launch');
      await launch.onStarted?.({ agent: launch.agent, runId: 'direct-review' });
      agentStarted();
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: { consumeReviewer: async () => {
      order.push('agent-verdict');
      return { consumed: true, ok: true as const, reviewState: 'APPROVED' };
    } },
  });

  await runReviewLoop({ slug: SLUG, isContinue: true, skipReviewPreparation: true,
    operatorInvocation: true }, fake.ports);

  assert.deepEqual(order.slice(0, 4), ['human-start', 'tests-start', 'agent-launch', 'agent-start']);
  assert.ok(order.indexOf('tests-verdict') > order.indexOf('agent-start'));
  assert.ok(order.indexOf('agent-verdict') > order.indexOf('agent-start'));
});

test('plain review stands down a stale approval and starts the fresh concurrent round (PX-0077, PX-0081)', async () => {
  const approved = approvedReview(SLUG);
  const [round] = approved.rounds;
  assert.equal(round.decision?.kind, 'approved');
  const review = recordApprovalSuperseded({ ...approved,
    rounds: [{ ...round, decision: { ...round.decision, revision: round.subject.revision } }],
  }, {
    supersededAt: '2026-11-25T08:00:00Z', supersedingRevision: 'first-moved-head', recordedBy: 'px rebase',
  });
  const order: string[] = [];
  const store = inMemoryTransitionStore(fixtureMission(SLUG, {
    status: 'review', assignee: agentFamily('codex'), review,
  }));
  const lifecycle = new MissionLifecycleService(store);
  const identity = { branchHead: () => 'candidate-head', changeIdentity: (revision: string) => revision };
  const revoke = new RevokeReviewDecisionUseCase(store, lifecycle, null, identity);
  const fake = fakeReviewLoopPorts({ slug: SLUG,
    missionStore: store, lifecycle,
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', round: 1, phase: 'approved' }),
    preReview: { head: identity.branchHead, approvalCoverage: current => missionApprovalCoverage(current, identity) },
    reviewPreparation: { reviewPreparation: async () => {
      order.push('preparation');
      const loaded = await store.load();
      assert.equal(loaded.mission.reviewPreparationPending, true);
      const review = loaded.mission.review!;
      const round = currentReviewRound(review);
      const result = await lifecycle.transition({ operationId: 'prepare-fresh-review', missionId: missionId(SLUG),
        expectedVersion: loaded.version, capabilities: new Set(['mission:transition']), actor: round.reviewer,
        occurredAt: round.startedAt, command: { type: 'submit-for-review', gatesPassed: true, review,
          preparedRevision: round.subject.revision,
          reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({ eligible: [round.reviewer], strategy: 'random' }) } });
      assert.equal(result.status, 'completed', result.error?.message ?? 'fixture review round submitted');
      return { ok: true };
    } },
    policyActions: concurrentActions({
      runConcurrentTests: async () => { order.push('tests-start'); return passed; },
      withdrawHuman: async () => assert.fail('both checks pass'),
    }),
    reviewStarts: { observe: async ({ actualAction }) => { order.push(actualAction); } },
    agents: { launch: async launch => {
      await launch.onStarted?.({ agent: launch.agent, runId: 'new-review' });
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) },
  });
  Object.assign(fake.ports, { approvalRevocation: { revoke: async (request: Omit<Parameters<typeof revoke.execute>[0], 'slug' | 'occurredAt'>) => {
    order.push('revoke');
    assert.deepEqual(request.staleApproval, { approvedRevision: round.subject.revision, candidateRevision: 'candidate-head' });
    assert.equal(request.round, 1);
    assert.equal(request.operator, 'human');
    const outcome = await revoke.execute({ slug: SLUG, ...request, occurredAt: '2026-11-26T12:00:00Z' });
    assert.equal(outcome.status, 'completed');
    return { ok: true as const };
  } } });
  await runReviewLoop({ slug: SLUG, isContinue: true, skipReviewPreparation: true, operatorInvocation: true,
    operatorActor: 'human', operatorAllowanceRecoveryRound: 1 }, fake.ports);
  assert.deepEqual(order.slice(0, 5), ['revoke', 'preparation', 'human', 'tests-start', 'agent']);
  const [withdrawn, successor] = store.mission().review!.rounds;
  assert.equal(successor?.number, 2);
  assert.equal(successor?.subject.revision, 'candidate-head');
  assert.equal(withdrawn.subject, round.subject);
  assert.equal(withdrawn.decision?.kind === 'approved' && withdrawn.decision.supersession?.supersedingRevision, 'first-moved-head');
  assert.equal(withdrawn.decision?.kind === 'approved' && withdrawn.decision.revocation?.cause?.kind, 'stale-approval');
  assert.equal(fake.current()?.round, 2);
});

test('operator recovery opens its fresh prepared round through the concurrent policy owner (PX-0077)', async () => {
  for (const initial of [39, 40]) {
    const slug = `${SLUG}-${initial}`;
    const order: string[] = [];
    let head = 'stopped-head';
    let agentStarted = () => {};
    const agentStart = new Promise<void>(resolve => { agentStarted = resolve; });
    const actions = concurrentActions({
      runConcurrentTests: async () => {
        order.push('tests-start');
        await agentStart;
        order.push('tests-verdict');
        return passed;
      },
      withdrawHuman: async () => { assert.fail('all-pass fresh round must retain the human request'); },
    });
    const actionHistory = recordedActions(slug, initial);
    const stopped = new ReviewState(slug, { reviewer: 'claude', implementer: 'codex', round: 2,
      startedAt: '2026-10-01T00:03:00Z', phase: 'fixing', disposition: 'REQUEST_CHANGES' });
    const fake = fakeReviewLoopPorts({
      slug, missionStore: storeFor(reviewing()), state: stopped, policyActions: actions,
      actionHistory: actionHistory.history,
      preReview: { head: () => head },
      reviewStarts: { observe: async facts => { order.push(`${facts.actualAction}-start`); } },
      agents: { launch: async launch => {
        if (launch.role === 'implementer') {
          order.push('recovery-start');
          head = 'prepared-head';
          return { agent: launch.agent, result: { status: 0 } };
        }
        order.push('agent-launch');
        await launch.onStarted?.({ agent: launch.agent, runId: 'fresh-agent-run' });
        agentStarted();
        return { agent: launch.agent, result: { status: 0 } };
      } },
      artifacts: {
        consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'CHANGES_MADE', changedRevision: true }),
        consumeReviewer: async () => { order.push('agent-verdict'); return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; },
      },
    });

    await runReviewLoop({ slug, implementer: 'codex', reviewer: 'claude', actionLimit: 40,
      isContinue: true, skipReviewPreparation: true, operatorInvocation: true,
      operatorAllowanceRecoveryRound: stopped.round }, fake.ports);

    assert.deepEqual(order.slice(0, 5), ['recovery-start', 'human-start', 'tests-start', 'agent-launch', 'agent-start'],
      `initial action count ${initial}`);
    assert.ok(order.indexOf('tests-verdict') > order.indexOf('agent-start'));
    assert.ok(order.indexOf('agent-verdict') > order.indexOf('agent-start'));
    assert.deepEqual(actionHistory.records.map(record => [record.actionSequence, record.action, record.changeIdentity]), [
      [initial + 1, 'repair', 'stopped-head'],
      [initial + 2, 'human', 'prepared-head'],
      [initial + 3, 'tests', 'prepared-head'],
      [initial + 4, 'agent', 'prepared-head'],
    ]);
    assert.deepEqual(new Set(actionHistory.records.map(record => record.configuredLimit)),
      new Set([initial + 6, initial + 7]), 'recovery keeps the entry ceiling and the fresh round uses its fixed reserve');
    assert.deepEqual(fake.stops, [], `initial action count ${initial} reaches the automated join`);
  }
});

/** The CLI resume and the web resume enter through the same use case; only the entry's operator flag and pre-clearing differ. */
for (const entryKind of ['cli', 'web'] as const) {
test(`pending-approval recovery keeps its override on the stopped round when preparation opens the next round, ${entryKind} entry (PX-0077)`, async () => {
  const slug = `${SLUG}-pending-approval-${entryKind}`;
  const order: string[] = [];
  let head = 'stopped-head';
  let agentStarted = () => {};
  const agentStart = new Promise<void>(resolve => { agentStarted = resolve; });
  const recoveredReview = repeatReview();
  const stoppedReview: Review = {
    ...recoveredReview,
    intervention: entryKind === 'cli'
      ? { requestedAt: '2026-10-01T00:02:30Z', requestedBy: 'implementer' as const, reason: 'TESTS_ACTION_LIMIT' } : null,
    rounds: [recoveredReview.rounds[0]!],
  };
  let mission = fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'), review: stoppedReview });
  const stopped = new ReviewState(slug, { reviewer: 'claude', implementer: 'codex', round: 1,
    startedAt: '2026-10-01T00:00:00Z', phase: 'pending-approval', disposition: 'CHANGES_MADE' });
  const actions = concurrentActions({
    runConcurrentTests: async () => {
      order.push('tests-start');
      await agentStart;
      order.push('tests-verdict');
      return passed;
    },
    withdrawHuman: async () => { assert.fail('all-pass fresh round must retain the human request'); },
  });
  const fake = fakeReviewLoopPorts({
    slug, state: stopped,
    missionStore: { load: async () => ({ kind: 'found' as const, mission, version: missionVersion(1) }) } as never,
    policyActions: actions,
    preReview: { head: () => head },
    reviewPreparation: { reviewPreparation: async () => {
      order.push('preparation');
      head = currentReviewRound(recoveredReview).subject.revision;
      stopped.advanceRound();
      await fake.ports.state.persist(stopped);
      mission = fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'), review: recoveredReview });
      return { ok: true as const };
    } },
    reviewStarts: { observe: async facts => { order.push(`${facts.actualAction}-start:${facts.operatorInvocation}`); } },
    agents: { launch: async launch => {
      order.push('agent-launch');
      await launch.onStarted?.({ agent: launch.agent, runId: 'fresh-agent-run' });
      agentStarted();
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: {
      consumeReviewer: async () => { order.push('agent-verdict'); return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; },
    },
  });
  const entry: ReviewRoundEntryPort = {
    ...(entryKind === 'web' ? {} : { operatorResume: {
      assess: async () => ({ outcome: 'permitted', recovery: { action: 'acknowledge-and-resume',
        humanStop: 'TESTS_ACTION_LIMIT', evidence: ['stopped round 1'], guidance: 'resume' } }),
      acknowledge: async () => { order.push('acknowledge'); },
    } }),
    loadRound: async () => ({ round: 1 }),
    loadMission: async () => ({ kind: 'found' }),
    clearHumanIntervention: async () => {
      order.push('intervention-cleared');
      mission = { ...mission, review: { ...mission.review!, intervention: null } };
    },
    invalidateResolvedBlocker: async () => { order.push('blocker-invalidated'); },
    mechanisms: () => fake.ports,
    missingReviewAggregate: () => assert.fail('the stopped review aggregate exists'),
    missionUnavailable: () => assert.fail('the mission store is available'),
    reviewRecoveryRefused: () => assert.fail('the stopped round is recoverable'),
  };

  await new ReviewRoundUseCase(entry).enter({
    slug,
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: `/fixture/${slug}` }),
    focus: 'all', actionLimit: 40, dryRun: false, reset: false, verbose: false, pollTimeoutSeconds: null,
    implementer: 'codex', reviewer: 'claude', operatorInvocation: entryKind === 'cli',
  });

  const resume = entryKind === 'cli' ? ['acknowledge', 'intervention-cleared', 'blocker-invalidated'] : [];
  assert.deepEqual(order.slice(0, resume.length + 5), [
    ...resume, 'preparation', 'human-start:false', 'tests-start', 'agent-launch', 'agent-start:false',
  ], 'both entries reach the same fan-out through the one scheduler');
  assert.ok(order.indexOf('tests-verdict') > order.indexOf('agent-start:false'));
  assert.ok(order.indexOf('agent-verdict') > order.indexOf('agent-start:false'));
  assert.equal(fake.current()?.round, 2);
  assert.deepEqual(fake.stops, []);
});
}

test('reviewing-phase recovery at the default limit leaves a two-reviewer fresh round runnable (PX-0077)', async () => {
  const slug = SLUG;
  const actionHistory = recordedActions(slug, 40);
  for (const [action, correlation] of [
    ['agent', 'recover-reviewer:claude'], ['agent', 'recover-reviewer:vibe'], ['repair', 'recover-findings'],
  ] as const) {
    await actionHistory.history.record({ action, correlation, changeIdentity: 'stopped-head', configuredLimit: 46 });
  }
  const state = new ReviewState(slug, { reviewer: 'claude', implementer: 'codex', round: 3, phase: 'reviewing' });
  const fake = fakeReviewLoopPorts({
    slug, state, policyActions: concurrentActions({
      runConcurrentTests: async () => passed,
      withdrawHuman: async () => { assert.fail('the passing joined round retains its human request'); },
    }),
    actionHistory: actionHistory.history,
    preReview: { head: () => 'prepared-head' },
    reviewStarts: { observe: async () => {} },
  });
  const context = fakeLoopContext(fake, { slug, state, actionLimit: 40, effectiveActionLimit: 46,
    operatorInvocation: true, operatorOverrideRound: 2, operatorAllowanceRecoveryRound: 2 });
  assert.equal(await loadReviewActionCount(context), true);
  reserveOperatorFreshRound(context, state.round);
  const round = new ReviewRound(3, context);
  round.verifiedRevision = 'prepared-head';

  assert.equal(await startConcurrentPolicyRound(context, round, concurrentRuleA), true);
  assert.equal(await startReviewAction(context, 'agent', 'fresh-reviewer:claude', 'prepared-head'), true);
  assert.equal(await startReviewAction(context, 'agent', 'fresh-reviewer:vibe', 'prepared-head'), true);
  assert.equal(await settleConcurrentPolicyRound(context, round, 'passed'), 'joined');

  assert.deepEqual(actionHistory.records.map(record => [record.actionSequence, record.action]), [
    [41, 'agent'], [42, 'agent'], [43, 'repair'], [44, 'human'], [45, 'tests'], [46, 'agent'], [47, 'agent'],
  ]);
  assert.deepEqual(new Set(actionHistory.records.slice(3).map(record => record.configuredLimit)), new Set([49]));
  assert.deepEqual(fake.stops, [], 'the fresh concurrent join cannot stop after a partial reviewer fan-out');
});

test('concurrent no-gates tests settle as a pass and retain the human request (TASK-2889)', async () => {
  const order: string[] = [];
  const fake = fakeReviewLoopPorts({ slug: SLUG, policyActions: concurrentActions({
    runConcurrentTests: async () => {
      order.push('no-gates pass');
      return { kind: 'completed', verdict: 'passed', evidence: { revision: 'head-1', note: 'no gates configured' } };
    },
    withdrawHuman: async () => { order.push('withdraw'); return true; },
  }) });
  const context = fakeLoopContext(fake, { slug: SLUG });
  const round = new ReviewRound(1, context);
  round.verifiedRevision = 'head-1';
  assert.equal(await startConcurrentPolicyRound(context, round, concurrentRuleA), true);
  assert.equal(await settleConcurrentPolicyRound(context, round, 'passed'), 'joined');
  assert.deepEqual(order, ['no-gates pass'], 'a passing no-gates run never withdraws the human request');
  assert.deepEqual(fake.stops, []);
});

test('concurrent red gates settle and fence the human request before the next policy decision (TASK-2877.01)', async () => {
  const order: string[] = [];
  const fake = fakeReviewLoopPorts({ slug: SLUG, policyActions: concurrentActions({
    select: async () => { assert.fail('the tests mechanism does not select another action'); },
    runConcurrentTests: async revision => {
      assert.equal(revision, 'head-1');
      order.push('red gates');
      return { kind: 'completed', verdict: 'failed', repairBrief: 'failed case output' };
    },
    withdrawHuman: async () => { order.push('withdraw'); return true; },
  }) });
  const context = fakeLoopContext(fake, { slug: SLUG });
  const round = new ReviewRound(1, context);
  round.verifiedRevision = 'head-1';
  assert.equal(await startConcurrentPolicyRound(context, round, concurrentRuleA), true);
  order.push('reviewer approved');
  assert.equal(await settleConcurrentPolicyRound(context, round, 'passed'), 'joined');
  assert.deepEqual(order, ['red gates', 'reviewer approved', 'withdraw']);
  assert.match(round.jointRepair, /failed case output/);
  assert.deepEqual(fake.launches, []);
});

test('changed-patch selected repair prepares the successor and asks POMDP in the same review invocation (PX-0079)', async () => {
  const initialHead = 'fixture-revision';
  let head = initialHead;
  let testsStarted = false;
  const order: string[] = [];
  const withdrawnAt = '2026-11-27T13:27:10Z';
  let mission = fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: pendingReview(SLUG) });
  const fake = fakeReviewLoopPorts({
    slug: SLUG, state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    missionStore: { load: async () => ({ kind: 'found', mission, version: missionVersion(1) }) } as never,
    preReview: { head: () => head },
    reviewPreparation: { reviewPreparation: async () => {
      order.push('prepare repaired round');
      assert.equal(mission.reviewPreparationPending, true);
      const { review } = mission;
      assert.ok(review);
      const { reviewer } = currentReviewRound(review);
      mission = decideMission(mission, {
        type: 'submit-for-review', gatesPassed: true, review, preparedRevision: changeRevision(head),
        reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' }),
      });
      return { ok: true };
    } },
    stateport: { read: async () => {
      const round = currentReviewRound(mission.review!);
      return new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex', round: round.number });
    } },
    policyActions: concurrentActions({
      select: async ({ revision }) => {
        if (revision === 'repair-head') { order.push('select on repaired head'); return { action: 'human', failure: null }; }
        return { action: testsStarted ? 'repair-tests' : 'agent', failure: null };
      },
      runConcurrentTests: async revision => {
        testsStarted = true;
        assert.equal(revision, initialHead);
        return { kind: 'completed', verdict: 'failed', repairBrief: 'unit case failed' };
      },
      retainedTestsFailure: () => {
        const gate = { key: 'unit', command: 'test', exitCode: 1, diagnostics: 'unit case failed' };
        return { kind: 'ready', runId: 'failed-unit', brief: 'unit case failed', failedGate: gate, failedGates: [gate] };
      },
      completeApprovedTestsRepair: async (_repair, revision) => {
        assert.equal(revision, 'repair-head');
        const approval = recordApprovalSuperseded(approvedReview(SLUG), {
          supersededAt: withdrawnAt, supersedingRevision: revision, recordedBy: 'parallix integration repair',
        });
        const review = revokeApprovedDecision(approval, 1, {
          revokedAt: withdrawnAt, revokedBy: 'workflow', reason: 'Integration repair changed the approved mission patch.',
          cause: { kind: 'integration-gate-failure', gate: 'unit' },
        });
        mission = { ...mission, status: 'active', closedAt: null, review, reviewPreparationPending: true };
      },
      withdrawHuman: async () => { order.push('withdraw old human request'); return true; },
    }),
    agents: { launch: async launch => {
      if (launch.role === 'implementer') {
        order.push('shared implementer');
        head = 'repair-head';
      }
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: {
      consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }),
      consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'CHANGES_MADE' }),
    },
  });

  await runReviewLoop({ slug: SLUG, skipReviewPreparation: true, operatorInvocation: true }, fake.ports);

  assert.deepEqual(fake.errors, []);
  assert.deepEqual(order, ['withdraw old human request', 'shared implementer', 'prepare repaired round', 'select on repaired head']);
  assert.equal(mission.status, 'review');
  assert.equal(currentReviewRound(mission.review!).decision, null);
  assert.deepEqual(fake.stops, []);
  assert.deepEqual(fake.exits, []);
});

test('dual automated failure withdraws human and releases exactly one joint repair route (TASK-2867.08)', async () => {
  const order: string[] = [];
  const mission = reviewing();
  const round = currentReviewRound(mission.review!);
  let head: string = round.subject.revision;
  let selections = 0;
  const actions = concurrentActions({
    select: async () => {
      order.push('policy selection');
      return { action: selections++ === 0 ? 'agent' : 'repair-agent', failure: null };
    },
    runConcurrentTests: async preparedRevision => {
      order.push('tests-failed');
      assert.equal(preparedRevision, round.subject.revision);
      return { kind: 'completed', verdict: 'failed', repairBrief: 'Integration tests failed: gate finding' };
    },
    withdrawHuman: async () => { order.push('human-withdrawn'); return true; },
  });
  const actionHistory = recordedActions(SLUG);
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(mission),
    state: new ReviewState(SLUG, { reviewer: round.reviewer, implementer: round.implementer,
      round: round.number, startedAt: round.startedAt }),
    preReview: { head: () => head },
    policyActions: actions,
    actionHistory: actionHistory.history,
    reviewStarts: { observe: async facts => { order.push(`${facts.actualAction}-start`); } },
    agents: { launch: async launch => {
      if (launch.role === 'implementer') {
        order.push(`implementer:${launch.prompt?.jointRepair ?? ''}`);
        head = 'head-2';
      } else await launch.onStarted?.({ agent: launch.agent, runId: 'agent-run' });
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: { consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'CHANGES_MADE', changedRevision: true }), consumeReviewer: async () => {
      order.push('agent-failed');
      return { consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES', reviewFindings: [{ id: 'A1', summary: 'agent finding' }] };
    } },
  });
  await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 5, skipReviewPreparation: true }, fake.ports);
  assert.deepEqual(order.filter(item => item === 'human-withdrawn'), ['human-withdrawn']);
  assert.ok(order.lastIndexOf('policy selection') > order.indexOf('agent-failed'), 'the next decision waits for both verdicts');
  assert.equal(fake.launches.filter(launch => launch.role === 'implementer').length, 1,
    'both automated failures enter one implementer attempt');
  assert.match(order.find(item => item.startsWith('implementer:')) ?? '', /gate finding[\s\S]*A1: agent finding/,
    'the one repair input carries gate and agent findings');
});

test('a reviewer settlement throw drains the concurrent gate and withdraws before propagating (TASK-2867.08)', async () => {
  const order: string[] = [];
  let selections = 0;
  const actions = concurrentActions({
    select: async () => ({ action: selections++ === 0 ? 'agent' : 'repair-tests', failure: null }),
    runConcurrentTests: async () => {
      order.push('tests-failed');
      await Promise.resolve();
      order.push('tests-drained');
      return { kind: 'completed', verdict: 'failed' };
    },
    withdrawHuman: async () => { order.push('human-withdrawal-attempted'); throw new Error('withdrawal writer failed'); },
  });
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: storeFor(reviewing()), state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    policyActions: actions,
    artifacts: { consumeReviewer: async () => { throw new Error('review settlement exploded'); } },
  });
  await assert.rejects(
    runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 40, skipReviewPreparation: true }, fake.ports),
    /review settlement exploded/,
  );
  assert.deepEqual(order, ['tests-failed', 'tests-drained', 'human-withdrawal-attempted'],
    'the rejected reviewer drains its gate and attempts withdrawal without masking the original error');
});

test('an unsettled concurrent test run withdraws human and preserves its typed handoff (TASK-2867.08)', async () => {
  const withdrawals: number[] = [];
  const actions = concurrentActions({
    runConcurrentTests: async () => ({
      kind: 'human-handoff', reason: 'gate-evidence-unavailable', detail: 'gate evidence could not be read',
    }),
    withdrawHuman: async () => { withdrawals.push(1); return true; },
  });
  const fake = fakeReviewLoopPorts({ slug: SLUG, policyActions: actions });
  const context = fakeLoopContext(fake, { slug: SLUG });
  const round = new ReviewRound(1, context);
  round.verifiedRevision = 'head-1';

  assert.equal(await startConcurrentPolicyRound(context, round, concurrentRuleA), true);
  assert.equal(await settleConcurrentPolicyRound(context, round, 'passed'), 'stop');
  assert.deepEqual(withdrawals, [1]);
  assert.deepEqual(fake.errors, ['gate evidence could not be read']);
  assert.deepEqual(fake.stops, ['CONCURRENT_TESTS_GATE_EVIDENCE_UNAVAILABLE']);
});

test('a concurrent candidate that drifts after tests started is refused (PX-0077)', async () => {
  let head = 'head-1';
  const fake = fakeReviewLoopPorts({
    slug: SLUG, preReview: { head: () => head },
    policyActions: concurrentActions({
      runConcurrentTests: async () => {
        head = 'repair-head';
        return { kind: 'completed', verdict: 'failed' };
      },
      withdrawHuman: async () => true,
    }),
  });
  const context = fakeLoopContext(fake, { slug: SLUG });
  const round = new ReviewRound(1, context);
  round.verifiedRevision = 'head-1';
  assert.equal(await startConcurrentPolicyRound(context, round, concurrentRuleA), true);
  assert.equal(await settleConcurrentPolicyRound(context, round, 'failed'), 'stop');
  assert.deepEqual(fake.stops, ['CONCURRENT_REVIEW_REVISION_DRIFT']);
});

test('a failed parallel settlement cannot mask a same-revision authoritative negative decision (PX-0046.05)', async () => {
  const context = fakeLoopContext(fakeReviewLoopPorts());
  const round = new ReviewRound(1, context);
  const settlements: string[] = [];
  const batch = await runParallelReviewerBatch(context, round, ['claude', 'vibe'], {
    launch: async () => null,
    consume: async isolated => {
      if (isolated.identities.reviewer === 'vibe') { throw new Error('terminal detached after peer verdict'); }
      return { step: null, reviewState: 'REQUEST_CHANGES' };
    },
    recover: async (_isolated, _localRound, reviewState) => ({ step: null, reviewState }),
    settled: async (isolated, _localRound, state) => { settlements.push(`${isolated.identities.reviewer}:${state}`); },
    recordApproval: async () => {},
    persistedOutcome: async () => 'REQUEST_CHANGES',
  });
  assert.deepEqual(batch, { stopped: false, reviewState: 'REQUEST_CHANGES' });
  assert.ok(settlements.includes('claude:completed'));
  assert.ok(settlements.includes('vibe:failed'));
});
