// review controller concurrency.
// The application loop owns the stale-controller policy; the controller lock is
// a process-local mechanism bound by the review-loop adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { runImplementerPhase } from '../../../../src/application/review-loop/implementer-phase.js';
import { ReviewRound } from '../../../../src/application/review-loop/round.js';
import { POLL_TIMEOUT } from '../../../../src/application/ports/review-round.js';
import { createReviewLoopPorts } from '../../../../src/adapters/review/review-loop.js';
import { persistReviewStateOrThrow, readReviewState, ReviewState, writeReviewState } from '../../../../src/adapters/review/review-state.js';
import { recordImplementerResolution } from '../../../../src/adapters/review/review-round.js';
import { changeRevision, currentReviewRound, replaceCurrentRound } from '../../../../src/domain/review.js';
import { fixtureMission, inMemoryTransitionStore, requestedChangesReview } from '../../../fixtures/mission-builders.js';
import { fakeLoopContext, fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { mkdtemp } from '../../../helpers/temp-dir.js';
import fs from 'node:fs';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import type { PolicyActionPort } from '../../../../src/application/ports/verification-policy.js';

// Regression provenance: TASK-2600.
const SLUG = 'task-2600';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** One in-process fence shared by every controller in a test. */
function sharedLock() {
  let held = false;
  return { tryAcquire: () => (held ? false : (held = true)), release: () => { held = false; } };
}

/**
 * TASK-2600: a delayed round-2 reviewer launch used to resume with the
 * outer controller's flattened state after another controller had committed
 * the round-3 approval. The fallback then tried to persist round 2 and the
 * monotonic stale-round guard correctly rejected it, but the parent loop
 * failed and reported the already-approved review as broken.
 */
test('TASK-2600 repro: delayed outer fallback leaves a concurrent round-3 approval authoritative', async () => {
  const launchEntered = deferred<void>();
  const releaseOuterLaunch = deferred<{ agent: string }>();
  const writes: ReviewState[] = [];
  let authoritative = new ReviewState(SLUG, {
    reviewer: 'codex', implementer: 'claude', round: 2,
    phase: 'reviewing', startedAt: '2026-09-29T10:00:00.000Z',
  });
  const staleWrite = (state: { round: number }) => {
    if (state.round < authoritative.round) {
      throw new Error(`Cannot apply review state: supplied round ${state.round} is lower than the current round ${authoritative.round}; a stale flattened write must not renumber an existing round`);
    }
  };
  const fake = fakeReviewLoopPorts({
    slug: SLUG,
    routing: { eligibleFamilies: () => ['claude', 'codex', 'custom'] },
    stateport: {
      read: async () => authoritative,
      persist: async state => { staleWrite(state); authoritative = state as ReviewState; writes.push(state as ReviewState); },
    },
    agents: { launch: async () => { launchEntered.resolve(); return await releaseOuterLaunch.promise; } },
    output: { exit: (code: number) => { throw new Error(`unexpected exit ${code}`); } },
  });
  const outer = runReviewLoop({ slug: SLUG, implementer: 'claude', reviewer: 'codex', actionLimit: 40, skipReviewPreparation: true }, fake.ports);

  await launchEntered.promise;
  // A concurrent `px review` has advanced and approved round 3
  // while the outer round-2 launch is still in flight.
  authoritative = new ReviewState(SLUG, {
    reviewer: 'custom', implementer: 'claude', round: 3,
    phase: 'approved', disposition: 'APPROVED', startedAt: '2026-09-29T11:00:00.000Z',
  });
  const writesBeforeFallback = writes.length;
  releaseOuterLaunch.resolve({ agent: 'custom' });

  await assert.doesNotReject(outer, 'the superseded outer controller must reconcile instead of surfacing a stale write');
  assert.equal(authoritative.round, 3, 'the concurrent round remains current');
  assert.equal(authoritative.phase, 'approved', 'the concurrent approval remains intact');
  assert.equal(authoritative.disposition, 'APPROVED', 'the authoritative approval remains intact');
  assert.ok(writes.slice(writesBeforeFallback).every((state) => state.round >= 3), 'the superseded controller must not persist a round-2 snapshot after the transition');
  assert.ok(fake.logs.some(line => line.includes('was superseded before reviewer-launch fallback by authoritative round 3')), fake.logs.join('\n'));
});

for (const mode of ['missing artifacts', 'provider timeout'] as const) {
  test(`late implementer recovery after ${mode} preserves the newer approved round (PX-0054.03)`, async () => {
    const initial = new ReviewState(SLUG, {
      reviewer: 'codex', implementer: 'claude', phase: 'fixing', disposition: 'REQUEST_CHANGES',
    });
    let authoritative = initial;
    const approval = new ReviewState(SLUG, {
      reviewer: 'codex', implementer: 'claude', round: 2, phase: 'approved', disposition: 'APPROVED',
    });
    let implementerLaunches = 0;
    const fake = fakeReviewLoopPorts({
      slug: SLUG,
      state: initial,
      ...(mode === 'provider timeout' ? { provider: { pollDisposition: async () => POLL_TIMEOUT } } : {}),
      stateport: {
        read: async () => authoritative,
        persist: async state => {
          assert.ok(state.round >= authoritative.round, 'recovery must never write an obsolete round');
          authoritative = state as ReviewState;
        },
      },
      agents: { launch: async launch => {
        if (launch.role === 'implementer' && ++implementerLaunches === 2) { authoritative = approval; }
        return { agent: launch.agent, result: { status: mode === 'provider timeout' && implementerLaunches === 1 ? null : 0 } };
      } },
      artifacts: { consumeImplementer: async () => ({ consumed: false }) },
      preReview: { head: () => 'unchanged-head' },
    });
    const context = fakeLoopContext(fake, { slug: SLUG, state: initial });
    assert.equal(await runImplementerPhase(context, new ReviewRound(initial.round, context), 'REQUEST_CHANGES'), 'stop');

    assert.equal(implementerLaunches, 2, [...fake.logs, ...fake.errors].join('\n'));
    assert.equal(authoritative, approval);
    assert.deepEqual(fake.stops, []);
    assert.match(fake.logs.join('\n'), /was superseded before implementer response by authoritative round 2/);
  });
}

test('a late blocked implementer response leaves the successor round intact (PX-0062.02)', async () => {
  const initial = new ReviewState(SLUG, {
    reviewer: 'codex', implementer: 'claude', phase: 'fixing', disposition: 'REQUEST_CHANGES',
  });
  const successor = new ReviewState(SLUG, {
    reviewer: 'codex', implementer: 'claude', round: 2, phase: 'reviewing',
  });
  let authoritative = initial;
  const fake = fakeReviewLoopPorts({
    slug: SLUG, state: initial,
    provider: { pollDisposition: async () => {
      authoritative = successor;
      return 'BLOCKED';
    } },
    stateport: {
      read: async () => authoritative,
      persist: async state => {
        assert.ok(state.round >= authoritative.round, 'a late response cannot write over the successor');
        authoritative = state as ReviewState;
      },
    },
    agents: { launch: async launch => ({ agent: launch.agent, result: { status: null } }) },
    artifacts: { consumeImplementer: async () => ({ consumed: false }) },
  });
  const context = fakeLoopContext(fake, { slug: SLUG, state: initial });

  assert.equal(await runImplementerPhase(context, new ReviewRound(initial.round, context), 'REQUEST_CHANGES'), 'stop');
  assert.equal(authoritative, successor);
  assert.deepEqual(fake.stops, []);
  assert.match(fake.logs.join('\n'), /was superseded before implementer disposition by authoritative round 2/);
});

test('policy-selected repair stops when the durable round advances during selection (px-0082.07)', async () => {
  const initial = new ReviewState(SLUG, { reviewer: 'codex', implementer: 'claude', round: 1, phase: 'reviewing' });
  const newer = new ReviewState(SLUG, { reviewer: 'codex', implementer: 'claude', round: 2,
    phase: 'approved', disposition: 'APPROVED' });
  let authoritative = initial;
  let selections = 0;
  const recorded: string[] = [];
  const actions: PolicyActionPort = {
    select: async () => {
      if (++selections <= 2) { return { action: 'agent', failure: null }; }
      authoritative = newer;
      return { action: 'repair-agent', failure: null };
    },
    runTests: async () => assert.fail('no tests selected'),
    rebaseInProgress: () => false,
  };
  const fake = fakeReviewLoopPorts({
    slug: SLUG, policyActions: actions, state: initial,
    stateport: {
      read: async () => authoritative,
      persist: async state => {
        assert.ok(state.round >= authoritative.round, 'a stale fixing snapshot reached persistence');
        authoritative = ReviewState.from(SLUG, state);
      },
    },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'REQUEST_CHANGES',
      reviewFindings: [{ id: 'F1', summary: 'fix it' }] }) },
  });
  const history = fake.ports.actionHistory;
  await runReviewLoop({ slug: SLUG, isContinue: true, skipReviewPreparation: true }, {
    ...fake.ports,
    actionHistory: { ...history, record: async input => { recorded.push(input.action); return await history.record(input); } },
  });
  assert.equal(selections, 3);
  assert.equal(authoritative, newer);
  assert.deepEqual(recorded, ['agent']);
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer']);
  assert.deepEqual(fake.exits, []);
  assert.deepEqual(fake.stops, []);
});

for (const checkout of ['matching', 'moved'] as const) {
  test(`a resolution saved during repair selection is checked against the ${checkout} checkout (TASK-2881)`, async () => {
    const review = requestedChangesReview(SLUG, {
      startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T10:10:00Z',
    });
    const worktree = '/fixture/review-repair';
    const store = inMemoryTransitionStore(fixtureMission(SLUG, { status: 'active', review, assignee: review.rounds[0].implementer }));
    const repaired = 'repaired-revision';
    let head = String(currentReviewRound(review).subject.revision);
    let selections = 0;
    let preparations = 0;
    const fake = fakeReviewLoopPorts({
      slug: SLUG, worktree, missionStore: store,
      preReview: { head: () => head },
      stateport: {
        read: () => readReviewState(SLUG, worktree, store),
        persist: async next => { await persistReviewStateOrThrow(writeReviewState, SLUG, next, worktree, store); },
      },
      reviewPreparation: { reviewPreparation: async () => {
        preparations++;
        assert.equal(head, repaired);
        assert.equal(currentReviewRound(store.mission().review!).response?.resultingRevision, repaired);
        return { ok: false, error: 'Fixture stops at ordinary next-round preparation' };
      } },
      policyActions: {
        select: async () => {
          assert.equal(++selections, 1);
          head = repaired;
          assert.deepEqual(await recordImplementerResolution(SLUG, {
            itemDispositions: [], evidence: 'Fixed the fixture finding',
            resultingRevision: head, respondedAt: '2026-08-04T10:20:00Z',
          }, { missionStore: store }), { outcome: 'recorded' });
          assert.equal(currentReviewRound(store.mission().review!).phase, 'pending-approval');
          if (checkout === 'moved') { head = 'unreviewed-revision'; }
          return { action: 'repair-agent', failure: null };
        },
        rebaseInProgress: () => false,
        runTests: async () => assert.fail('no tests selected'),
      },
    });

    await runReviewLoop({ slug: SLUG, isContinue: true, skipReviewPreparation: true }, fake.ports);
    assert.equal(currentReviewRound(store.mission().review!).response?.resultingRevision, repaired);
    assert.equal(currentReviewRound(store.mission().review!).phase, 'pending-approval');
    if (checkout === 'matching') {
      assert.equal(preparations, 1, 'the recorded resolution immediately reaches next-round preparation');
    } else {
      assert.equal(preparations, 0);
      assert.deepEqual(fake.exits, [1]);
      assert.match(fake.stops.join('\n'), /round 1 already recorded a repair at repaired-revision/);
    }
    assert.deepEqual(fake.launches, []);
  });
}

for (const movement of ['current', 'newer round', 'same-round revision', 'checkout revision', 'revision between phase writes'] as const) {
  test(`pending-approval repair dispatch uses the durable candidate when it is ${movement} (TASK-2881)`, async () => {
    const worktree = '/fixture/pending-review-repair';
    const review = requestedChangesReview(SLUG, {
      startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T10:10:00Z',
    });
    const round = { ...currentReviewRound(review), phase: 'pending-approval' as const };
    const store = inMemoryTransitionStore(fixtureMission(SLUG, {
      status: 'active', review: { ...review, rounds: [round] }, assignee: round.implementer,
    }));
    let head = String(round.subject.revision);
    const phases: string[] = [round.phase];
    let consumed = 0;
    let preparationEntries = 0;
    const move = async () => {
      const { mission, version } = await store.load();
      const review = mission.review!;
      const current = currentReviewRound(review);
      head = 'moved-revision';
      const subject = { ...current.subject, revision: changeRevision(head) };
      const rounds: typeof review.rounds = movement === 'newer round'
        ? [review.rounds[0], ...review.rounds.slice(1), { ...current, subject, number: current.number + 1 }]
        : replaceCurrentRound(review, { ...current, subject });
      await store.save({ ...mission, review: { ...review, rounds } }, version);
    };
    const fake = fakeReviewLoopPorts({
      slug: SLUG, worktree, missionStore: store,
      preReview: { head: () => head },
      stateport: {
        read: () => readReviewState(SLUG, worktree, store),
        persist: async (state, expectedVersion) => {
          if (movement === 'revision between phase writes' && state.phase === 'fixing') { await move(); }
          const result = await persistReviewStateOrThrow(writeReviewState, SLUG, state, worktree, store, expectedVersion);
          const phase = currentReviewRound(store.mission().review!).phase;
          if (phase !== phases.at(-1)) { phases.push(phase); }
          return result.outcome === 'committed' ? result.version : undefined;
        },
      },
      reviewPreparation: { reviewPreparation: async () => {
        preparationEntries++;
        return { ok: false, error: 'Fixture stops at ordinary next-round preparation' };
      } },
      policyActions: {
        select: async () => {
          if (movement === 'newer round' || movement === 'same-round revision') { await move(); }
          if (movement === 'checkout revision') { head = 'moved-checkout'; }
          return { action: 'repair-agent', failure: null };
        },
        rebaseInProgress: () => false,
        runTests: async () => assert.fail('no tests selected'),
      },
      agents: { launch: async launch => {
        assert.equal(launch.role, 'implementer');
        assert.deepEqual(phases, ['pending-approval', 'reviewing', 'fixing']);
        return { agent: round.implementer, result: { status: 0 } };
      } },
      artifacts: { consumeImplementer: async () => {
        consumed++;
        head = 'completed-repair';
        assert.deepEqual(await recordImplementerResolution(SLUG, {
          itemDispositions: [], evidence: 'Fixed the fixture finding',
          resultingRevision: head, respondedAt: '2026-08-04T10:20:00Z',
        }, { missionStore: store }), { outcome: 'recorded' });
        return { consumed: true, ok: true, disposition: 'CHANGES_MADE' };
      } },
    });
    const request = { slug: SLUG, isContinue: true, skipReviewPreparation: true };

    await runReviewLoop(request, fake.ports);
    if (movement === 'current') {
      const settled = currentReviewRound(store.mission().review!);
      await runReviewLoop(request, fake.ports);
      assert.equal(currentReviewRound(store.mission().review!), settled);
      assert.equal(settled.response?.resultingRevision, 'completed-repair');
      assert.equal(preparationEntries, 2, 'both entries reach the existing preparation boundary');
      assert.equal(consumed, 1);
      assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer']);
    } else {
      const current = currentReviewRound(store.mission().review!);
      assert.equal(current.subject.revision, movement === 'checkout revision' ? round.subject.revision : 'moved-revision');
      assert.equal(current.number, movement === 'newer round' ? 2 : 1);
      assert.deepEqual(phases, movement === 'revision between phase writes' ? ['pending-approval', 'reviewing'] : ['pending-approval']);
      assert.match([...fake.errors, ...fake.logs].join('\n'), /superseded|revision moved-revision, phase reviewing|checkout revision changed to moved-checkout/);
      if (movement === 'checkout revision' || movement === 'revision between phase writes') {
        assert.match(fake.stops.join('\n'), /Review repair for .* stopped: .*revision/);
        assert.deepEqual(fake.exits, [1]);
      }
      assert.equal(consumed, 0);
      assert.deepEqual(fake.launches, []);
    }
  });
}

test('TASK-2600 controller fence declines a concurrent continue while a start owns the round', async () => {
  const launchEntered = deferred<void>();
  const releaseLaunch = deferred<{ agent: string }>();
  const lock = sharedLock();
  const state = new ReviewState(SLUG, { reviewer: 'codex', implementer: 'claude', round: 2, phase: 'reviewing' });
  const start = fakeReviewLoopPorts({
    slug: SLUG, state, lock,
    agents: { launch: async () => { launchEntered.resolve(); return await releaseLaunch.promise; } },
    output: { exit: (code: number) => { throw new Error(`unexpected exit ${code}`); } },
  });
  const competing = fakeReviewLoopPorts({ slug: SLUG, state, lock });
  const running = runReviewLoop({ slug: SLUG, implementer: 'claude', reviewer: 'codex', actionLimit: 40, skipReviewPreparation: true }, start.ports);
  await launchEntered.promise;
  await runReviewLoop({ slug: SLUG, implementer: 'claude', reviewer: 'codex', actionLimit: 40, skipReviewPreparation: true, isContinue: true }, competing.ports);
  assert.equal(start.launches.length + competing.launches.length, 1, 'the concurrent continue must not launch another reviewer');
  assert.ok(competing.logs.some((line) => /not starting a competing loop.*px review task-2600/i.test(line)), 'the declined invocation names the precise continuation action');
  releaseLaunch.resolve({ agent: 'codex' });
  await running;
});

test('the review-loop controller lock admits one owner per worktree and mission until released', () => {
  const root = mkdtemp('task-2600-lock-');
  try {
    const first = createReviewLoopPorts(SLUG, { executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: root }) }, { log: () => {}, error: () => {} });
    const second = createReviewLoopPorts(SLUG, { executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: root }) }, { log: () => {}, error: () => {} });
    const other = createReviewLoopPorts('task-2601', { executionContext: missionExecutionContext({ missionId: 'task-2601', missionWorktree: root }) }, { log: () => {}, error: () => {} });
    assert.equal(first.lock.tryAcquire(), true);
    assert.equal(second.lock.tryAcquire(), false, 'a second controller for the same mission worktree is refused');
    assert.equal(other.lock.tryAcquire(), true, 'another mission is independent');
    first.lock.release();
    other.lock.release();
    assert.equal(second.lock.tryAcquire(), true, 'release frees the fence');
    second.lock.release();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
