import test from 'node:test';
import assert from 'node:assert/strict';
import { recordImplementerResolution } from '../../../../src/adapters/review/review-round.js';
import { persistReviewStateOrThrow, readReviewState, writeReviewState } from '../../../../src/adapters/review/review-state.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { recordImplementerLaunch } from '../../../../src/application/rebase-identity.js';
import { runImplementerPhase } from '../../../../src/application/review-loop/implementer-phase.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { ReviewRound } from '../../../../src/application/review-loop/round.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { currentReviewRound } from '../../../../src/domain/review.js';
import { fixtureMission, inMemoryTransitionStore, requestedChangesReview } from '../../../fixtures/mission-builders.js';
import { fakeLoopContext, fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';

test('TASK-1048: review loop adopts an implementer launcher fallback for the poll, state, and assignee', async () => {
  const dispositionPolls: string[] = [];
  let reviews = 0;
  // The implementer's act-on-review launch hits capacity and the launcher runs
  // another family. The loop must poll the disposition for the family that
  // actually ran, persist it as the implementer, and record it as assignee.
  const fake = fakeReviewLoopPorts({
    slug: 'task-1048-regress',
    routing: { eligibleFamilies: () => ['codex', 'claude', 'gemini', 'custom'] },
    provider: {
      pollReview: async () => 'REQUEST_CHANGES',
      pollDisposition: async implementer => { dispositionPolls.push(implementer); return 'CHANGES_MADE'; },
    },
    agents: {
      launch: async launch => {
        if (launch.role === 'reviewer') { return { agent: 'codex', result: { status: 0 } }; }
        assert.equal(launch.agent, 'gemini');
        assert.deepEqual(launch.exclude, ['codex']);
        // A still-running fallback whose provider disposition is polled below.
        return { agent: 'custom', result: {} };
      },
    },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true,
      reviewState: ++reviews === 1 ? 'REQUEST_CHANGES' : 'APPROVED' }) },
    preReview: { head: () => 'observable-head' },
    output: { error: message => { throw new Error(message); }, exit: code => { throw new Error(`exit(${code})`); } },
  });

  await runReviewLoop({ slug: 'task-1048-regress', implementer: 'gemini', reviewer: 'codex', actionLimit: 40 }, fake.ports);

  assert.deepEqual(dispositionPolls, ['custom'], 'disposition should have been polled for the fallback agent');
  assert.ok(fake.writes.some(state => state.implementer === 'custom'), 'review state should have been rewritten to the fallback agent');
  assert.ok(fake.mirrors.includes('assign:custom'), 'backlog assignee should have been enforced to the fallback agent');
});

test('fallback implementer resolution survives launcher return and advances review (PX-0068.03, TASK-2872.02)', async () => {
  const slug = 'px-0068.03';
  const review = requestedChangesReview(slug, { startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T10:10:00Z' });
  const rejected = currentReviewRound(review);
  const original = agentFamily('custom');
  const fallback = agentFamily('codex');
  const store = inMemoryTransitionStore(fixtureMission(slug, {
    status: 'active', assignee: original,
    review: { ...review, rounds: [{ ...rejected, implementer: original }] },
  }));
  const lifecycle = new MissionLifecycleService(store);
  let head = String(rejected.subject.revision);
  let publishedRevision: string | null = null;
  const worktree = '/fixture/review-fallback';
  const state = await readReviewState(slug, worktree, store);
  assert.ok(state);
  assert.equal(state.phase, 'fixing');
  const fake = fakeReviewLoopPorts({
    slug, state, worktree, missionStore: store, lifecycle,
    stateport: {
      read: () => readReviewState(slug, worktree, store),
      persist: async next => { await persistReviewStateOrThrow(writeReviewState, slug, next, worktree, store); },
    },
    preReview: { head: () => head },
    provider: {
      pollDisposition: async () => assert.fail('the authoritative resolution is already available'),
      publishRevision: () => { publishedRevision = head; return { ok: true, status: 0, detail: '' }; },
    },
    agents: {
      async launch(launch) {
        assert.equal(launch.agent, original);
        await recordImplementerLaunch(slug, fallback, store, lifecycle);
        head = 'repaired-revision';
        assert.deepEqual(await recordImplementerResolution(slug, {
          disposition: 'CHANGES_MADE', itemDispositions: [], evidence: 'Fixed the fixture finding',
          resultingRevision: head, respondedAt: '2026-08-04T10:20:00Z',
        }, { missionStore: store }), { outcome: 'recorded' });
        assert.equal(currentReviewRound(store.mission().review!).phase, 'pending-approval');
        return { agent: fallback, result: { status: 0 } };
      },
    },
    artifacts: { consumeImplementer: async () => ({ consumed: false }) },
  });
  const context = fakeLoopContext(fake, { slug });

  assert.equal(await runImplementerPhase(context, new ReviewRound(state.round, context), 'REQUEST_CHANGES'), 'next-round');

  const settled = currentReviewRound(store.mission().review!);
  assert.equal(settled.number, rejected.number);
  assert.equal(settled.phase, 'reviewing');
  assert.equal(settled.disposition, 'CHANGES_MADE');
  assert.equal(settled.response?.resultingRevision, head);
  assert.equal(settled.implementer, fallback);
  assert.equal(context.identities.implementer, fallback);
  assert.equal(store.mission().assignee, fallback);
  assert.equal(publishedRevision, head);
});
