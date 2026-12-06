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

function settledRoundFixture() {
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
    revision: checkout.head, submittedPr: checkout.publication, changeIdentity, reviewer, implementer, occurredAt: '2026-12-02T12:00:00Z' });
  const fake = fakeReviewLoopPorts({
    slug, missionStore: store, lifecycle, provider: { openPullRequest: () => pr },
    stateport: {
      read: () => readReviewState(slug, fake.ports.worktree, store),
      persist: async state => { await writeReviewState(slug, state, fake.ports.worktree, { missionStore: store }); },
      openRound: async state => {
        order.push(`open:${state.round}`);
        return (await persistReviewingRound(slug, state, { worktree: fake.ports.worktree, missionStore: store,
          log: fake.ports.output.log, error: fake.ports.output.error })).ok;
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

for (const moved of ['checkout', 'pull request', 'after submission'] as const) {
  test(`settled review refuses subject drift at the ${moved} boundary (TASK-2882)`, async () => {
    const { slug, store, fake, checkout, order, submit } = settledRoundFixture();
    if (moved === 'after submission') { assert.deepEqual(await submit(), { ok: true }); }
    if (moved === 'pull request') { checkout.publication = { ...checkout.publication, id: '8' }; }
    else { checkout.head = 'unrelated-candidate'; }
    const before = await store.load();

    await runReviewLoop({ slug, operatorInvocation: true, actionLimit: 40 }, fake.ports);

    assert.deepEqual(order, moved === 'after submission' ? [] : ['submit']);
    assert.match(fake.errors.join('\n'), moved === 'pull request' ? /expected pull request #7.*published #8/ : /checkout is now unrelated-candidate/);
    assert.deepEqual(store.mission(), before.mission);
    assert.deepEqual(fake.launches, []);
    assert.deepEqual(fake.exits, [1]);
  });
}