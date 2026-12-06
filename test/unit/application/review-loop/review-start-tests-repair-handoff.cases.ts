import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFamily } from '../../../../src/domain/agents.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';

// TASK-2878: once the implementer completes a repair and records the resulting candidate,
// the Mission leaves `active` through the normal review handoff and POMDP plans the verdicts.
import { currentReviewRound } from '../../../../src/domain/review.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';
import { projectMissionCard } from '../../../../src/application/projections/mission-board.js';
import { projectReviewRecoveryCard, reviewNextAction } from '../../../../src/application/projections/workflow-board.js';
import { reviewEntryBlock, type ReviewEntryBlockReader } from '../../../../src/application/review-entry-availability.js';
import { projectedReviewRefusal } from '../../../../src/application/workflow-review-admission.js';
import { ReviewRoundUseCase } from '../../../../src/application/review-round-use-case.js';
import { assessReviewOperatorResume } from '../../../../src/application/review-recovery.js';
import { bindReviewOperatorResume } from '../../../../src/composition/review-operator-resume.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';

import { beginTestsRepairPreparation, recordTestsRepair, repairedCandidateFixture } from '../../../helpers/completed-repair-review.js';
import { submitFixtureReview } from '../../../helpers/review-preparation-ports.js';

for (const entry of ['operator', 'automatic'] as const) {
  test(`completed repair hands the changed candidate to review before POMDP dispatch (${entry} entry, TASK-2878)`, async () => {
    const taskSlug = `review-start-${entry}`;
    const { store, fake, order, repaired } = await repairedCandidateFixture(taskSlug);

    await runReviewLoop({ slug: taskSlug, isContinue: true, operatorInvocation: entry === 'operator', actionLimit: 40 }, fake.ports);

    const mission = store.mission();
    const current = currentReviewRound(mission.review!);
    const withdrawn = mission.review!.rounds[0].decision;
    assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', `policy:${repaired}`, 'tests'],
      `the completed repair must reach review before POMDP dispatches: ${fake.errors.join('\n')}`);
    assert.equal(order.filter(name => name === 'tests').length, 1, 'the selected action starts once');
    assert.equal(mission.status, 'review', 'the completed repair leaves active through the existing lifecycle handoff');
    assert.equal(current.decision, null, 'the earlier approval cannot authorize the repaired patch');
    assert.equal(current.subject.revision, repaired, 'the open round is the repaired candidate');
    assert.equal(withdrawn?.kind, 'approved', 'the earlier approval stays in history');
    assert.equal(withdrawn?.kind === 'approved' ? withdrawn.revocation?.cause?.kind : null, entry === 'automatic' ? 'completed-tests-repair' : 'stale-approval');
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(fake.exits, []);
  });
}

for (const entry of ['automatic', 'operator'] as const) {
  test(`interrupted completed-repair handoff retries on the same round (${entry}, TASK-2878)`, async () => {
    const taskSlug = 'review-start-retry';
    const { store, fake, order, repaired, gate } = await repairedCandidateFixture(taskSlug);
    gate.preparationInterrupted = true;
    await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

    const handoff = store.mission();
    const opened = currentReviewRound(handoff.review!);
    const interruptedErrors = fake.errors.length;
    assert.equal(handoff.status, 'review', 'the stand-down and handoff survived the interruption');
    assert.equal(opened.decision, null);
    assert.deepEqual(order, ['stand-down', 'prepare-interrupted']);

    gate.preparationInterrupted = false;
    await runReviewLoop({ slug: taskSlug, isContinue: true, operatorInvocation: entry === 'operator', actionLimit: 40 }, fake.ports);

    const mission = store.mission();
    assert.deepEqual(order.slice(2, 5), ['prepare', `policy:${repaired}`, 'tests'], `retry: ${fake.errors.join('\n')}`);
    assert.equal(mission.review!.rounds.length, 2, 'the retry opens no duplicate review round');
    assert.equal(currentReviewRound(mission.review!).number, opened.number);
    assert.equal(currentReviewRound(mission.review!).subject.revision, repaired);
    assert.equal(fake.errors.length, interruptedErrors, 'the retry reports nothing new');
    assert.deepEqual(fake.exits, [1], 'only the interrupted preparation exited');
    assert.deepEqual(fake.launches, []);
  });
}

for (const moved of [false, true]) {
test(moved ? 'a moved checkout cannot schedule work for a submitted repair handoff (TASK-2878)'
  : 'interruption after durable review submission resumes the submitted round (TASK-2878)', async () => {
  const taskSlug = 'review-start-submitted';
  const { store, fake, order, repaired, gate, branch } = await repairedCandidateFixture(taskSlug);
  gate.selectionInterrupted = true;
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports).catch(() => undefined);

  const submitted = currentReviewRound(store.mission().review!);
  assert.deepEqual(order, ['stand-down', 'prepare', 'select-interrupted']);
  assert.equal(store.mission().status, 'review');
  assert.equal(submitted.subject.revision, repaired);

  gate.selectionInterrupted = false;
  if (moved) { branch.head = 'unrelated-candidate'; }
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  const resumed = order.slice(3);
  assert.equal(resumed.includes('stand-down'), false, `the approval is not stood down twice: ${fake.errors.join('\n')}`);
  assert.deepEqual(resumed, moved ? [] : [`policy:${repaired}`, 'tests', `policy:${repaired}`]);
  if (moved) { assert.match(fake.errors.join('\n'), /checkout is now unrelated-candidate/); }
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.equal(store.mission().review!.rounds.length, 2, 'the resume opens no duplicate review round');
  assert.equal(currentReviewRound(store.mission().review!).number, submitted.number);
  assert.deepEqual(fake.launches, [], 'no repair or reviewer is relaunched');
});
}

test('drift during preparation cannot rebind the handoff at submission (TASK-2878)', async () => {
  const taskSlug = 'review-start-preparation-drift';
  const { store, fake, order, gate, branch, repaired } = await repairedCandidateFixture(taskSlug);
  gate.duringPreparation = async () => { branch.head = 'unrelated-candidate'; };

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare']);
  assert.match(fake.errors.join('\n'), /checkout is now unrelated-candidate/);
  assert.equal(store.mission().reviewPreparationPending, true);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
});

test('preparation may submit an equivalent replay of the repaired patch (TASK-2878)', async () => {
  const taskSlug = 'review-start-replayed-repair';
  const { store, fake, order, gate, branch } = await repairedCandidateFixture(taskSlug);
  branch.equivalentRevision = 'rebased-repair';
  gate.duringPreparation = async () => { branch.head = branch.equivalentRevision; };

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', 'policy:rebased-repair', 'tests']);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, 'rebased-repair');
  assert.equal(store.mission().reviewPreparationPending, undefined);
});

test('bookkeeping after durable repair submission still permits policy dispatch (TASK-2878, claude:F13)', async () => {
  const taskSlug = 'review-start-bookkeeping-after-submit';
  const { store, fake, order, gate, branch, repaired } = await repairedCandidateFixture(taskSlug);
  branch.equivalentRevision = 'backlog-mirror-commit';
  gate.afterSubmission = () => { branch.head = branch.equivalentRevision; };
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare', 'policy:backlog-mirror-commit', 'tests', 'policy:backlog-mirror-commit'],
    fake.errors.join('\n'));
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.equal(store.mission().review!.rounds.length, 2);
  assert.deepEqual(fake.exits, []);
});

test('interrupted preparation resumes a later tests repair on the same round (TASK-2878, F14)', async () => {
  const taskSlug = 'review-start-later-tests-repair';
  const fixture = await repairedCandidateFixture(taskSlug);
  const { store, fake, order, gate, branch, repaired } = fixture;
  gate.failTestsAndInterrupt = true;
  const entry = { slug: taskSlug, isContinue: true, actionLimit: 40 };
  await assert.rejects(runReviewLoop(entry, fake.ports), /controller interrupted/);
  const mission = store.mission();
  const submitted = currentReviewRound(mission.review!);
  assert.equal(mission.reviewPreparationPending, undefined);
  assert.equal(submitted.subject.revision, repaired);
  assert.deepEqual(order, ['stand-down', 'prepare', `policy:${repaired}`, 'tests', 'select-interrupted']);

  branch.head = 'subsequent-tests-repair';
  await beginTestsRepairPreparation(fixture, taskSlug, submitted.number);
  assert.equal(store.mission().reviewPreparationPending, true);
  const beforeRetry = order.length;
  gate.failTestsAndInterrupt = false;
  gate.selectionInterrupted = false;

  await runReviewLoop(entry, fake.ports);

  assert.deepEqual(order.slice(beforeRetry), ['prepare', `policy:${branch.head}`, 'tests', `policy:${branch.head}`],
    fake.errors.join('\n'));
  assert.equal(store.mission().reviewPreparationPending, undefined);
  assert.equal(currentReviewRound(store.mission().review!).number, submitted.number);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, branch.head);
  assert.deepEqual(fake.launches, []);
});

// A changed HEAD alone cannot hand off an approval, even with an unrelated checkpoint.
for (const mismatch of ['supersession-only', 'unfinished', 'pre-approval', 'revision', 'round', 'implementer', 'worktree'] as const) {
  test(`automatic entry keeps the approval when tests repair evidence is ${mismatch} (TASK-2878)`, async () => {
    const taskSlug = 'review-start-unexplained';
    const { store, fake, order, repaired, branch } = await repairedCandidateFixture(taskSlug,
      mismatch === 'supersession-only' ? 'missing' : mismatch === 'unfinished' || mismatch === 'pre-approval' ? mismatch : 'completed');
    const { mission, version } = await store.load();
    if (mismatch === 'supersession-only') {
      await store.save({ ...mission, review: recordApprovalSuperseded(mission.review!,
        { supersededAt: '2026-11-27T12:00:00Z', supersedingRevision: repaired, recordedBy: 'px rebase' }) }, version);
    }
    if (mismatch === 'revision') { branch.head = 'unexplained-candidate'; }
    if (mismatch === 'round' || mismatch === 'implementer' || mismatch === 'worktree') {
      await store.save({ ...mission, checkpoints: mission.checkpoints.map(cp => cp.repair?.testsAction ? { ...cp,
        recording: { ...cp.recording!, recordedRound: mismatch === 'round' ? 2 : 1 },
        repair: { ...cp.repair,
          occurrence: { ...cp.repair.occurrence!, worktree: mismatch === 'worktree' ? '/another-checkout' : fake.ports.worktree },
          testsAction: { ...cp.repair.testsAction, ...(mismatch === 'implementer' ? { implementer: agentFamily('claude') } : {}) },
        },
      } : cp) }, version);
    }

    await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

    assert.deepEqual(order, []);
    assert.equal(store.mission().status, 'active');
    assert.equal(store.mission().review!.rounds.length, 1);
    assert.deepEqual(fake.exits, [1]);
  });
}

// The authorized candidate is fixed when the checkpoint is read, not when each later owner reads HEAD.
test('a candidate that moves while the stand-down is pending keeps the approval (TASK-2878)', async () => {
  const taskSlug = 'review-start-moved';
  const { store, fake, order, branch } = await repairedCandidateFixture(taskSlug);
  Object.assign(fake.ports, { humanFeedback: { ...fake.ports.humanFeedback,
    reconcile: async () => { branch.head = 'unrelated-candidate'; return null; } } });
  await fake.ports.state.persist(new ReviewState(taskSlug, { round: 1, phase: 'approved' }));

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down']);
  assert.equal(store.mission().review!.rounds.length, 1);
  assert.match(fake.errors.join('\n'), /candidate changed during review entry/);
});

test('only a claimed direct operator review rebinds a moved tests-repair handoff (TASK-2878, TASK-2882.01 F17)', async () => {
  const taskSlug = 'review-start-drift';
  const { store, fake, order, repaired, gate, branch, identity, lifecycle } = await repairedCandidateFixture(taskSlug);
  gate.preparationInterrupted = true;
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  gate.preparationInterrupted = false;
  branch.head = 'unrelated-candidate';
  const retained = await store.load();
  const entry: ReviewEntryBlockReader = (mission, options) => reviewEntryBlock(mission, {
    worktree: fake.ports.worktree, head: () => branch.head, sameReviewedChange: identity.sameReviewedChange,
    providerEnabled: () => true, routing: () => fake.ports.routing,
  }, options?.operatorInvocation);
  const block = await entry(store.mission());
  assert.equal(block?.refusesOperator, false, 'TASK-2882.01 F7');
  assert.match(String(block?.detail), /handed off the repaired candidate/);
  const projected = projectMissionCard(store.mission(), {
    latestGate: 'stale', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });
  const absent = async () => ({
    workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
  });
  const card = await projectReviewRecoveryCard({ ...projected, reviewEntryBlock: block }, absent);
  const request = { operationId: 'stale-resume', kind: 'review:submit' as const, missionId: taskSlug,
    capabilities: new Set(['review:submit'] as const) };
  assert.equal(card.commands.find(command => command.command === 'review')?.enabled, false);
  assert.match(reviewNextAction(card) ?? '', /repaired-candidate.*unrelated-candidate.*directly as the operator/);
  for (const actor of ['automation', 'board'] as const) {
    assert.match((await projectedReviewRefusal({ ...request, actor }, async () => card))?.error?.message ?? '', /handed off the repaired candidate/);
  }
  assert.equal(await projectedReviewRefusal({ ...request, actor: 'operator' }, async () => card), null);
  assert.deepEqual(await store.load(), retained);
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare-interrupted', 'prepare']);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.match(fake.errors.join('\n'), /handed off the repaired candidate repaired-candidate, but the checkout is now unrelated-candidate/);
  const priorRound = currentReviewRound(store.mission().review!);
  const assessment = await assessReviewOperatorResume(taskSlug, store.load, absent);
  assert.equal(assessment.outcome, 'permitted');
  const permit = { missionId: retained.mission.id, missionVersion: (await store.load()).version, recovery: assessment.recovery };
  const board = bindReviewOperatorResume(store, true, { countReviewActions: async () => 0 }, absent, { ...permit, actor: 'board' }, entry)!;
  assert.equal((await board.assess(taskSlug, 40)).outcome, 'refused');
  const operatorResume = bindReviewOperatorResume(store, true, {}, absent, { ...permit, actor: 'operator' }, entry);
  await new ReviewRoundUseCase({
    operatorResume,
    loadRound: async () => ({ round: priorRound.number }),
    loadMission: () => store.load(),
    clearHumanIntervention: async () => {},
    invalidateResolvedBlocker: async () => {},
    missingReviewAggregate: () => assert.fail('the retained round exists'),
    missionUnavailable: (_slug, reason) => assert.fail(reason),
    reviewRecoveryRefused: (_slug, reason) => assert.fail(reason),
    mechanisms: request => ({
      ...fake.ports, reviewPreparation: { ...fake.ports.reviewPreparation, reviewPreparation: () => submitFixtureReview({
        store, lifecycle, slug: taskSlug, worktree: fake.ports.worktree, revision: branch.head, reviewer: priorRound.reviewer,
        implementer: priorRound.implementer, changeIdentity: identity, occurredAt: '2026-11-27T13:30:00Z',
        operatorInvocation: request.operatorInvocation,
      }) },
    }),
  }).enter({ slug: taskSlug, focus: 'all', actionLimit: 40, dryRun: false, reset: false, verbose: false, pollTimeoutSeconds: null,
    executionContext: missionExecutionContext({ missionId: taskSlug, missionWorktree: fake.ports.worktree }), operatorInvocation: true });
  assert.equal(store.mission().reviewPreparationPending, undefined);
  assert.deepEqual(store.mission().review?.rounds.map(round => round.subject.revision), [
    retained.mission.review?.rounds[0].subject.revision, branch.head,
  ]);
});

test('a candidate that moves during the awaited provider check is not submitted automatically (TASK-2878)', async () => {
  const taskSlug = 'review-start-provider-drift';
  const { store, fake, order, repaired, branch } = await repairedCandidateFixture(taskSlug);
  Object.assign(fake.ports, { provider: {
    ensureReachable: async () => { branch.head = 'unrelated-candidate'; return true; },
    openPullRequest: () => ({ kind: 'pull-request', provider: 'forgejo', id: '7', url: null,
      sourceBranch: `mission/${taskSlug}`, targetBranch: 'main' }),
  } });

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare'], `preparation must not submit the moved candidate: ${fake.errors.join('\n')}`);
  assert.equal(store.mission().review!.rounds.length, 2, 'the stand-down is not repeated');
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.match(fake.errors.join('\n'), /handed off the repaired candidate repaired-candidate, but the checkout is now unrelated-candidate/);
});

test('a loop entry without the continuation flag still prepares the handoff (TASK-2878)', async () => {
  const taskSlug = 'review-start-unflagged';
  const { fake, order, repaired } = await repairedCandidateFixture(taskSlug);
  Object.assign(fake.ports, { provider: { ...fake.ports.provider, ensureReachable: async () => true,
    openPullRequest: () => ({ id: '7', url: 'http://fixture/pulls/7' }) } });

  await runReviewLoop({ slug: taskSlug, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order.slice(0, 3), ['stand-down', 'prepare', `policy:${repaired}`], fake.errors.join('\n'));
});

for (const completion of ['BLOCKED', 'PARKED', 'committed'] as const) {
  test(`reconciles an interrupted tests handoff according to its durable reply (${completion}, TASK-2878)`, async () => {
    const taskSlug = 'review-start-reconcile-tests';
    const { store, fake, order, repaired } = await repairedCandidateFixture(taskSlug, completion);
    await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

    const mission = store.mission();
    const recorded = mission.checkpoints.at(-1)?.repair?.testsAction;
    if (completion === 'committed') {
      assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', `policy:${repaired}`, 'tests']);
      assert.equal(recorded?.repairedRevision, repaired);
      assert.equal(mission.review!.rounds.length, 2);
    } else {
      assert.deepEqual(order, []);
      assert.equal(recorded?.completedAt, undefined);
      assert.equal(mission.status, 'active');
      assert.equal(mission.review!.rounds.length, 1);
    }
  });
}

test('a providerless completed tests checkpoint drives the first handoff (TASK-2878)', async () => {
  const taskSlug = 'review-start-providerless';
  const { store, fake, order, repaired } = await repairedCandidateFixture(taskSlug);
  assert.equal(fake.ports.provider, null);
  assert.deepEqual(store.mission().review!.reviewEvents, []);
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', `policy:${repaired}`, 'tests'], fake.errors.join('\n'));
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
});

test('a newer unfinished tests occurrence cannot borrow an earlier completion (TASK-2878)', async () => {
  const taskSlug = 'review-start-newer-repair';
  const { store, fake, order } = await repairedCandidateFixture(taskSlug);
  await recordTestsRepair(store, taskSlug, fake.ports.worktree, 'judged-patch', null, { runId: 'newer-tests' });

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, []);
  assert.equal(store.mission().review!.rounds.length, 1);
  assert.match(fake.errors.join('\n'), /waiting for a direct operator review/);
});
