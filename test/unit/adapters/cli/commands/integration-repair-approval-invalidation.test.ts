// ---------------------------------------------------------------------------
// TASK-2528 — re-running integrate after an integration-error fix must not
// land the repaired code under the approval given to the pre-repair revision.
//
// The scenario modelled here is the reported one: an approved PR reaches
// `px integrate`, an integration gate reports an integration error, the
// implementer repairs the mission in its worktree, and the identical gate set
// re-runs green. Before the fix the recovery reported `fixed` and the merge
// proceeded, so the reviewer's approval of the *previous* revision carried the
// repaired diff into `main` unreviewed.
//
// Both post-error retries are covered: the changed one must invalidate the
// standing approval and refuse to land, the unchanged one must keep its
// approval and stay eligible to land.
//
// Nothing here opens a database, launches an agent, executes a gate, or talks
// to Forgejo: every boundary is injected and the real rebound kernel runs in
// the middle.
// ---------------------------------------------------------------------------
import test from 'node:test';
import assert from 'node:assert/strict';
import { invalidateApprovedPrReview, recoverApprovalWithdrawal } from '../../../../../src/adapters/review/integration-approval-invalidation.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore } from '../../../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../../../fixtures/mission-execution-context.js';
import { claimReviewPublication, parseReviewPublication, reviewPublicationReference } from '../../../../../src/adapters/review/review-publication.js';
import { changeRevision, revokeApprovedDecision } from '../../../../../src/domain/review.js';
import { recordApprovalSuperseded } from '../../../../../src/domain/approval-coverage.js';

const SLUG = 'task-2528-fixture';
const REVIEWER = 'qwen';

test('TASK-2620: a stale approval is dismissed as parallix; no review is posted as the reviewer', async () => {
  const dismissals: Array<{ branch: string; user: string; token: string; reason: string }> = [];
  const comments: string[] = [];
  const approved = approvedReview(SLUG);
  const missionStore = inMemoryTransitionStore(fixtureMission(SLUG, {
    status: 'integration',
    review: { ...approved, rounds: [{ ...approved.rounds[0], decision: {
      ...approved.rounds[0].decision!, revision: changeRevision('approved-commit'),
    } }] as typeof approved.rounds },
  }));
  const invalidate = () => invalidateApprovedPrReview({
    slug: SLUG,
    branch: `mission/${SLUG}`,
    approval: { ok: true, reviewerApproved: true },
    approvedRevision: 'approved-commit',
    executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: '/tmp/mission' }),
    missionStore,
    summary: 'Integration repair changed approved-commit to repaired-commit and requires a fresh review.',
    readTokenFn: ((user: string) => `token-for-${user}`),
    getCommentsFn: async () => comments.map((body, index) => ({
      kind: 'comment', id: String(index + 1), user: 'parallix', isBot: true,
      created: '2026-11-13T00:00:00.000Z', updated: '2026-11-13T00:00:00.000Z', body,
    })),
    postCommentFn: (_branch, _token, body) => {
      comments.push(body);
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    dismissFn: ((branch: string, token: string, reason: string, o) => {
      assert.ok(o?.forgejoUser);
      dismissals.push({ branch, user: o.forgejoUser, token, reason });
      return { ok: true as const, dismissed: dismissals.length === 1 ? [REVIEWER] : [], errors: [] };
    }),
  });
  const result = await invalidate();
  const repeated = await invalidate();

  assert.deepEqual(result, { ok: true, dismissed: [REVIEWER], errors: [] });
  assert.deepEqual(repeated, { ok: true, dismissed: [], errors: [] });
  assert.equal(dismissals.length, 1, 'the completed withdrawal claim prevents a repeated dismissal');
  assert.equal(dismissals[0]!.user, 'parallix', 'Parallix acts as its own login');
  assert.equal(dismissals[0]!.token, 'token-for-parallix', 'never the reviewer\'s token');
  assert.match(dismissals[0]!.reason, /approved-commit/);
  assert.match(dismissals[0]!.reason, /repaired-commit/);
  assert.doesNotMatch(dismissals[0]!.reason, /\bF\d+\b|blocking/i, 'the reason is not a fabricated finding');
  assert.equal(comments.length, 1, 'the withdrawal is mirrored once as a Parallix comment');
  assert.match(comments[0]!, /round 1; actor parallix; revision approved-commit/);
  const withdrawal = missionStore.mission().review?.reviewEvents.at(-1);
  assert.equal(withdrawal?.eventType, 'blocked_publication');
  assert.equal(parseReviewPublication(withdrawal?.followUpReference)?.state, 'completed');
  assert.equal(missionStore.mission().review?.reviewEvents.length, 1, 'retry retains one durable withdrawal event');
});

test('TASK-2620: no provider approval means nothing to dismiss', async () => {
  const result = await invalidateApprovedPrReview({
    slug: SLUG, branch: `mission/${SLUG}`, approval: { ok: false, error: 'forgejo-off' }, summary: 'irrelevant',
    readTokenFn: (() => { throw new Error('must not read a token'); }),
  });
  assert.deepEqual(result, { ok: true, dismissed: [], errors: [] });
});

test('a busy approval-withdrawal claim fails closed until provider dismissal completes (TASK-2870.02)', async () => {
  const publication = {
    slug: SLUG, round: 1, actor: 'parallix', revision: 'fixture-revision',
    eventType: 'blocked_publication' as const, target: 'comment' as const,
  };
  const approved = approvedReview(SLUG);
  const store = inMemoryTransitionStore(fixtureMission(SLUG, {
    status: 'integration',
    review: { ...approved, rounds: [{ ...approved.rounds[0], decision: {
      ...approved.rounds[0]!.decision!, revision: changeRevision('fixture-revision'),
    } }] as typeof approved.rounds, reviewEvents: [{
      position: 0, eventType: 'blocked_publication', roundNumber: 1, phase: 'approved', actor: 'parallix',
      content: 'withdraw stale approval', disposition: null, verdict: null, itemDispositions: null,
      blockedReason: null, followUpReference: reviewPublicationReference(publication),
      createdAt: '2026-11-23T10:00:00.000Z',
    }] },
  }));
  assert.equal(await claimReviewPublication(store, SLUG, publication, 'recovery-publisher'), 'acquired');
  let dismissals = 0;

  const result = await invalidateApprovedPrReview({
    slug: SLUG, branch: `mission/${SLUG}`, approval: { ok: true }, summary: 'withdraw stale approval',
    approvedRevision: 'fixture-revision', missionStore: store,
    executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: '/tmp/mission' }),
    readTokenFn: () => 'parallix-token',
    dismissFn: () => { dismissals += 1; return { ok: true, dismissed: [REVIEWER], errors: [] }; },
  });

  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /already in progress/);
  assert.equal(dismissals, 0, 'a competing publisher cannot imply that dismissal succeeded');

  const missingCredentials = await invalidateApprovedPrReview({
    slug: SLUG, branch: `mission/${SLUG}`, approval: { ok: true }, summary: 'withdraw stale approval',
    approvedRevision: 'fixture-revision', missionStore: store,
    executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: '/tmp/mission' }),
    readTokenFn: () => null,
  });
  assert.equal(missingCredentials.ok, false);
  assert.match(missingCredentials.errors.join('\n'), /claim is busy/);
  const durable = parseReviewPublication(store.mission().review?.reviewEvents[0]?.followUpReference);
  assert.equal(durable?.state, 'publishing');
  assert.equal(durable?.claim, 'recovery-publisher', 'missing credentials cannot clear a foreign withdrawal claim');
});

test('missing withdrawal credentials retain a visible failed publication gap (PX-0054.02 F1)', async () => {
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { review: approvedReview(SLUG) }));
  const result = await invalidateApprovedPrReview({
    slug: SLUG, branch: `mission/${SLUG}`, approval: { ok: true }, summary: 'withdrawal',
    approvedRevision: 'approved-commit', missionStore: store,
    executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: '/tmp/mission' }),
    readTokenFn: () => null,
  });

  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /no Forgejo token for parallix/);
  const publication = parseReviewPublication(store.mission().review?.reviewEvents.at(-1)?.followUpReference);
  assert.equal(publication?.state, 'failed');
  assert.match(publication?.error ?? '', /no Forgejo token for parallix/);
});

test('restart recovery rechecks dismissal before publishing an interrupted withdrawal (PX-0054.02 F1/F4)', async () => {
  const base = approvedReview(SLUG);
  const revoked = {
    ...base,
    rounds: [{
      ...base.rounds[0],
      decision: {
        ...base.rounds[0].decision!,
        revision: changeRevision('approved-commit'),
        revocation: {
          revokedAt: '2026-11-13T00:00:00.000Z', revokedBy: 'workflow', reason: 'repair changed patch',
          cause: { kind: 'integration-gate-failure' as const, gate: 'unit' },
        },
      },
    }] as typeof base.rounds,
  };
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { status: 'active', review: revoked }));
  const comments: string[] = [];
  let dismissals = 0;
  const common = {
    slug: SLUG, branch: `mission/${SLUG}`,
    executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: '/tmp/mission' }),
    missionStore: store,
    readTokenFn: () => 'parallix-token',
    dismissFn: (() => ({ ok: true as const, dismissed: dismissals++ === 0 ? [REVIEWER] : [], errors: [] })),
    getCommentsFn: async () => comments.map((body, index) => ({
      kind: 'comment' as const, id: String(index), user: 'parallix', isBot: true,
      created: '', updated: '', body,
    })),
  };
  const interrupted = await invalidateApprovedPrReview({
    ...common, approval: { ok: true }, approvedRevision: 'approved-commit', summary: 'withdrawal',
    postCommentFn: () => { throw new Error('connection closed after dismissal'); },
  });
  assert.equal(interrupted.ok, false);
  assert.equal(dismissals, 1);

  const recovered = await recoverApprovalWithdrawal({
    ...common,
    postCommentFn: (_branch, _token, body) => {
      comments.push(body);
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(dismissals, 2, 'restart rechecks the idempotent provider dismissal before announcing withdrawal');
  assert.equal(comments.length, 1);
  assert.equal(parseReviewPublication(store.mission().review?.reviewEvents.at(-1)?.followUpReference)?.state, 'completed');
});

test('TASK-2528: an approval that cannot be retracted is reported', async () => {
  const result = await invalidateApprovedPrReview({
    slug: SLUG,
    branch: `mission/${SLUG}`,
    approval: { ok: true, reviewerApproved: true },
    summary: 'irrelevant',
    readTokenFn: (() => null),
    dismissFn: (() => { throw new Error('must not dismiss without a token'); }),
  });

  assert.equal(result.ok, false, 'a missing token is a failure, never a silent skip');
  assert.deepEqual(result.dismissed, []);
  assert.match(result.errors.join('\n'), /no Forgejo token for parallix/);


});

test('review entry recovers the provider withdrawal for its exact historical approval once (PX-0081)', async () => {
  const base = approvedReview(SLUG);
  const [round] = base.rounds;
  assert.equal(round.decision?.kind, 'approved');
  const approvedRevision = changeRevision('approved-commit');
  const superseded = recordApprovalSuperseded({ ...base, rounds: [{ ...round, decision: { ...round.decision, revision: approvedRevision } }] },
    { supersedingRevision: 'new-commit', supersededAt: '2026-11-13T00:00:00Z', recordedBy: 'px rebase' });
  const review = revokeApprovedDecision(superseded, 1, { revokedBy: 'operator', revokedAt: '2026-11-13T01:00:00Z',
    reason: 'changed patch', cause: { kind: 'stale-approval' } });
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { status: 'review', review }));
  const dismissals: string[] = [];
  const comments: string[] = [];
  const resume = () => recoverApprovalWithdrawal({
    slug: SLUG, branch: `mission/${SLUG}`, missionStore: store,
    executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: '/tmp/mission' }),
    readTokenFn: () => 'parallix-token', getCommentsFn: async () => [],
    dismissFn: (_branch, _token, _reason, options) => {
      dismissals.push(options?.expectedRevision ?? 'missing');
      return dismissals.length === 1 ? { ok: false, dismissed: [], errors: ['temporary provider error'] }
        : { ok: true, dismissed: [REVIEWER], errors: [] };
    },
    postCommentFn: (_branch, _token, body) => {
      comments.push(body);
      return { ok: true, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  });

  assert.equal((await resume()).ok, false);
  assert.deepEqual((await resume()).dismissed, [REVIEWER]);
  assert.equal((await resume()).ok, true);
  assert.deepEqual(dismissals, [approvedRevision, approvedRevision]);
  assert.equal(comments.length, 1);
  assert.equal(parseReviewPublication(store.mission().review?.reviewEvents.at(-1)?.followUpReference)?.state, 'completed');
  assert.deepEqual(store.mission().review?.rounds, review.rounds);
});
