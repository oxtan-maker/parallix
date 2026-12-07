// The settled-round submission boundary of the review-start owner (TASK-2882).
// Split from review-start-contract.test.ts along this cohesive contract so the
// owning suite stays under the test file size cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agentFamily } from '../../../../src/domain/agents.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { persistReviewingRound } from '../../../../src/adapters/review/review-round-open.js';
import { readReviewState, writeReviewState } from '../../../../src/adapters/review/review-state.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { fixtureMission, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { missionVersion, MissionStaleVersion } from '../../../../src/application/domain-ports.js';
import { applyReviewerCommand, applyImplementerCommand, beginNextReviewRound, ConfiguredReviewerEligibility, currentReviewRound, reviewFindingId, reviewStatus, startReview, changeRevision } from '../../../../src/domain/review.js';
import { submitFixtureReview } from '../../../helpers/review-preparation-ports.js';
import { applyReviewStateToReview, reviewStateDataFrom } from '../../../../src/adapters/review/review-state-mapping.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';

function settledRoundFixture(options: { operatorInvocation?: boolean } = {}) {
  const slug = 'review-start-settled';
  const reviewer = agentFamily('claude');
  const implementer = agentFamily('codex');
  const eligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' });
  const pr = { kind: 'pull-request' as const, provider: 'forgejo' as const, id: '7', url: null,
    sourceBranch: `mission/${slug}`, targetBranch: 'main' };
  const reviewed = changeRevision('a'.repeat(40));
  const repaired = changeRevision('b'.repeat(40));
  const requestChanges = (review: ReturnType<typeof startReview>, day: string) => applyReviewerCommand(review, {
    type: 'request-changes', decidedAt: `2026-12-${day}T10:00:00Z`, comment: null,
    findings: ['F5', 'F6'].map(id => ({ id: reviewFindingId(id), summary: `Repair ${id}`, location: null })),
  });
  const resolve = (review: ReturnType<typeof startReview>, resultingRevision: typeof repaired, day: string) =>
    applyImplementerCommand(review, {
      type: 'submit-resolution', respondedAt: `2026-12-${day}T11:00:00Z`, resultingRevision,
      resolutions: ['F5', 'F6'].map(id => ({ findingId: reviewFindingId(id), kind: 'fixed', evidence: `Fixed ${id}` })),
    });
  const first = startReview({ change: pr, revision: changeRevision('0'.repeat(40)) },
    reviewer, implementer, '2026-12-01T09:00:00Z', eligibility);
  const second = beginNextReviewRound(resolve(requestChanges(first, '01'), reviewed, '01'),
    reviewer, implementer, '2026-12-02T09:00:00Z', eligibility);
  const unresolved = requestChanges(second, '02');
  const resolved = resolve(unresolved, repaired, '02');
  // The controller can persist reviewing after publishing CHANGES_MADE, while
  // the resolved response still leaves the authoritative round due for submission.
  const reviewing = applyReviewStateToReview(resolved, { ...reviewStateDataFrom(resolved), phase: 'reviewing' });
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review: reviewing, assignee: implementer }));
  const lifecycle = new MissionLifecycleService(store);
  const checkout = { head: String(repaired), equivalent: '', publication: pr };
  const changeIdentity = { branchHead: () => checkout.head, changeIdentity: (revision: string) => revision,
    sameReviewedChange: (from: string, to: string) => from === repaired && to === checkout.equivalent };
  const order: string[] = [];
  const submit = () => submitFixtureReview({ store, lifecycle, slug, worktree: fake.ports.worktree,
    revision: checkout.head, submittedPr: checkout.publication, changeIdentity, reviewer, implementer,
    operatorInvocation: options.operatorInvocation, occurredAt: '2026-12-02T12:00:00Z' });
  const fake = fakeReviewLoopPorts({
    slug, missionStore: store, lifecycle, provider: { openPullRequest: () => pr },
    stateport: {
      read: () => readReviewState(slug, fake.ports.worktree, store),
      persist: async state => { await writeReviewState(slug, state, fake.ports.worktree, { missionStore: store }); },
      openRound: async state => {
        order.push(`open:${state.round}`);
        return await persistReviewingRound(slug, state, { worktree: fake.ports.worktree, missionStore: store,
          log: fake.ports.output.log, error: fake.ports.output.error });
      },
    },
    reviewPreparation: { reviewPreparation: async () => { order.push('submit'); return await submit(); } },
    preReview: { head: () => checkout.head, sameReviewedChange: changeIdentity.sameReviewedChange },
    policyActions: {
      select: async () => ({ action: 'agent', failure: null }),
      runTests: async () => ({ kind: 'not-selected' }),
      rebaseInProgress: () => false,
    },
    agents: { launch: async launch => {
      order.push(`dispatch:${launch.role}:${launch.prompt?.attempt}:${checkout.head}`);
      return { agent: launch.agent };
    } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
  });
  return { slug, store, fake, checkout, order, submit, reviewed, repaired, pr, unresolved, resolved, second };
}
test('plain review submits the settled round before the real reviewer setup guard (TASK-2882)', async () => {
  const { slug, store, fake, order, reviewed, repaired, pr } = settledRoundFixture();
  const before = currentReviewRound(store.mission().review!);
  assert.equal(reviewStatus(store.mission().review!), 'ready-for-next-round');
  assert.equal(store.mission().reviewPreparationPending, undefined);
  assert.equal(before.number, 2);
  assert.equal(before.subject.revision, reviewed);
  assert.equal(before.response?.resultingRevision, repaired);

  await runReviewLoop({ slug, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['submit', 'open:3', `dispatch:reviewer:3:${repaired}`], fake.errors.join('\n'));
  const review = store.mission().review!;
  assert.deepEqual(review.rounds.map(round => round.number), [1, 2, 3]);
  assert.deepEqual(review.rounds[1], before);
  assert.deepEqual(currentReviewRound(review).subject.change, pr);
  assert.equal(currentReviewRound(review).subject.revision, repaired);
  assert.equal(currentReviewRound(review).decision, null);
});

for (const entry of ['continue', 'automatic', 'pending'] as const) {
  test(`review preparation resumes a recorded obligation before reviewer setup (${entry}, TASK-2882)`, async () => {
    const { slug, store, fake, resolved, second, order, repaired } = settledRoundFixture();
    const { mission, version } = await store.load();
    await store.save({ ...mission, review: entry === 'pending' ? second : resolved,
      ...(entry === 'pending' ? { reviewPreparationPending: true } : {}) }, version);

    await runReviewLoop({ slug, isContinue: entry === 'continue', skipReviewPreparation: entry === 'automatic', actionLimit: 40 }, fake.ports);

    const expected = entry === 'pending' ? 2 : 3;
    assert.deepEqual(order, ['submit', `open:${expected}`, `dispatch:reviewer:${expected}:${repaired}`], fake.errors.join('\n'));
    assert.equal(store.mission().reviewPreparationPending, undefined);
    assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  });
}

for (const committed of [false, true]) {
  test(`review retry after interruption ${committed ? 'after' : 'before'} durable submission dispatches once (TASK-2882)`, async () => {
    const { slug, store, fake, order, repaired } = settledRoundFixture();
    const preparation = fake.ports.reviewPreparation!;
    const original = preparation.reviewPreparation;
    preparation.reviewPreparation = async implementer => {
      if (committed) { assert.equal((await original(implementer))?.ok, true); }
      return { ok: false, error: 'interrupted preparation' };
    };
    await runReviewLoop({ slug, actionLimit: 40 }, fake.ports);
    assert.equal(currentReviewRound(store.mission().review!).number, committed ? 3 : 2);
    assert.deepEqual(fake.launches, []);

    preparation.reviewPreparation = original;
    await runReviewLoop({ slug, isContinue: true, actionLimit: 40 }, fake.ports);

    assert.deepEqual(order, ['submit', 'open:3', `dispatch:reviewer:3:${repaired}`], fake.errors.join('\n'));
    assert.deepEqual(fake.exits, [1]);
    assert.equal(store.mission().review!.rounds.length, 3);
  });
}

test('concurrent submissions of the same settled successor reconcile the stale write (TASK-2882)', async () => {
  const { store, submit, repaired } = settledRoundFixture();
  const save = store.save;
  const before = await store.load();
  let version = before.version;
  let conflicts = 0;
  store.save = async (mission, expected) => {
    if (expected !== version) {
      conflicts += 1;
      throw new MissionStaleVersion(mission.id, expected ?? null, version);
    }
    version = missionVersion(version + 1);
    return await save(mission, expected);
  };

  assert.deepEqual(await Promise.all([submit(), submit()]), [{ ok: true }, { ok: true }]);
  assert.equal(conflicts, 1);
  const after = await store.load();
  assert.equal(after.version, before.version + 1, 'one submission changed the Mission');
  assert.deepEqual(after.mission.review!.rounds.map(round => round.number), [1, 2, 3]);
  assert.equal(currentReviewRound(after.mission.review!).subject.revision, repaired);
  assert.deepEqual(await submit(), { ok: true });
  assert.equal((await store.load()).version, after.version, 'a later explicit submission is a no-op');
});

test('review entry reloads a successor submitted during the provider check (TASK-2882)', async () => {
  const { slug, store, fake, order, repaired, submit } = settledRoundFixture();
  fake.ports.provider!.ensureReachable = async () => {
    assert.deepEqual(await submit(), { ok: true });
    order.push('concurrent-submit');
    return true;
  };

  await runReviewLoop({ slug, isContinue: true, operatorInvocation: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['concurrent-submit', 'open:3', `dispatch:reviewer:3:${repaired}`], fake.errors.join('\n'));
  assert.deepEqual(store.mission().review!.rounds.map(round => round.number), [1, 2, 3]);
});

// TASK-2888: a moved checkout under an operator entry is no longer a stall. The
// open round records the human request-changes with the new commits as its
// answer, and review continues on the current candidate. Only a mismatched pull
// request is still refused.
for (const moved of ['checkout', 'pull request', 'after submission'] as const) {
  test(`settled review ${moved === 'pull request' ? 'refuses the mismatched pull request at' : 'continues on the current candidate for the'} ${moved} boundary (TASK-2882, TASK-2888)`, async () => {
    const { slug, store, fake, checkout, order, submit } = settledRoundFixture({ operatorInvocation: true });
    if (moved === 'after submission') { assert.deepEqual(await submit(), { ok: true }); }
    if (moved === 'pull request') { checkout.publication = { ...checkout.publication, id: '8' }; }
    else { checkout.head = 'unrelated-candidate'; }
    const before = await store.load();

    await runReviewLoop({ slug, operatorInvocation: true, actionLimit: 40 }, fake.ports);

    if (moved === 'pull request') {
      assert.deepEqual(order, ['submit']);
      assert.match(fake.errors.join('\n'), /expected pull request #7.*published #8/);
      assert.deepEqual(store.mission(), before.mission);
      assert.deepEqual(fake.launches, []);
      assert.deepEqual(fake.exits, [1]);
      return;
    }
    const expectedRound = moved === 'after submission' ? 4 : 3;
    assert.deepEqual(order, ['submit', `open:${expectedRound}`, `dispatch:reviewer:${expectedRound}:unrelated-candidate`], fake.errors.join('\n'));
    assert.deepEqual(fake.exits, []);
    const review = store.mission().review!;
    assert.deepEqual(review.rounds.map(round => round.number), [1, 2, ...Array.from({ length: expectedRound - 2 }, (_, i) => i + 3)]);
    assert.equal(currentReviewRound(review).subject.revision, 'unrelated-candidate');
    assert.equal(currentReviewRound(review).decision, null);
    // The successor recorded on the current candidate; the previous rounds keep their history.
    assert.equal(review.rounds[expectedRound - 2].decision?.kind, 'changes-requested');
  });
}

test('operator review continues on the current candidate after a commit lands under an open round (TASK-2888)', async () => {
  const { slug, store, fake, checkout, order, submit } = settledRoundFixture({ operatorInvocation: true });
  const moved = changeRevision('c'.repeat(40));
  // The settled successor submits normally; round 3 is open for its reviewer.
  assert.deepEqual(await submit(), { ok: true });
  // A fix commit lands on the branch before the round's reviewer decides.
  checkout.head = String(moved);

  await runReviewLoop({ slug, operatorInvocation: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['submit', 'open:4', `dispatch:reviewer:4:${moved}`], fake.errors.join('\n'));
  assert.deepEqual(fake.exits, []);
  const review = store.mission().review!;
  assert.deepEqual(review.rounds.map(round => round.number), [1, 2, 3, 4]);
  // The open round records the operator's request-changes with the new commits as its
  // answer; the decision judges the round's reviewed candidate, not the moved head.
  const opened = review.rounds[2];
  assert.equal(opened.decision?.kind, 'changes-requested');
  assert.equal(opened.decision?.source?.kind, 'operator');
  assert.equal(opened.decision?.revision, opened.subject.revision);
  assert.match(opened.decision?.findings?.[0]?.summary ?? '', new RegExp(moved));
  assert.equal(opened.response?.resultingRevision, moved);
  // Review continues on the current candidate.
  assert.equal(currentReviewRound(review).subject.revision, moved);
  assert.equal(currentReviewRound(review).decision, null);
});

test('the submit-only entry reconciles a moved checkout on the same submission owner (TASK-2888)', async () => {
  const { store, fake, checkout, submit } = settledRoundFixture({ operatorInvocation: true });
  const moved = changeRevision('c'.repeat(40));
  assert.deepEqual(await submit(), { ok: true });
  checkout.head = String(moved);

  const result = await submit();

  assert.deepEqual(result, { ok: true }, result.error ?? 'the submit-only entry reconciled the moved checkout');
  const review = store.mission().review!;
  assert.deepEqual(review.rounds.map(round => round.number), [1, 2, 3, 4]);
  assert.equal(currentReviewRound(review).subject.revision, moved);
  assert.equal(review.rounds[2].decision?.source?.kind, 'operator');
  assert.equal(review.rounds[2].decision?.revision, review.rounds[2].subject.revision);
  assert.equal(review.rounds[2].response?.resultingRevision, moved);
  assert.deepEqual(fake.launches, [], 'a submission launches no reviewer');
});

test('a rerun on unchanged facts opens no second round and launches no duplicate reviewer (TASK-2888)', async () => {
  const { slug, store, fake, checkout, order, submit } = settledRoundFixture({ operatorInvocation: true });
  const moved = changeRevision('c'.repeat(40));
  assert.deepEqual(await submit(), { ok: true });
  checkout.head = String(moved);

  await runReviewLoop({ slug, operatorInvocation: true, actionLimit: 40 }, fake.ports);
  const rounds = store.mission().review!.rounds.map(round => round.number);
  assert.deepEqual(rounds, [1, 2, 3, 4]);
  const afterFirstRun = [...order];

  await runReviewLoop({ slug, operatorInvocation: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(store.mission().review!.rounds.map(round => round.number), rounds, 'no second round opens');
  // The reconciliation ran once; the rerun resumes round 4 and retries its
  // verdict-less reviewer dispatch without opening another round.
  assert.deepEqual(order, [...afterFirstRun, 'open:4', `dispatch:reviewer:4:${moved}`]);
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer', 'reviewer']);
  assert.deepEqual(fake.errors, []);
});