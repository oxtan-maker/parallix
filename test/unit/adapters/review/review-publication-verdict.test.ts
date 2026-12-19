import test from 'node:test';
import assert from 'node:assert/strict';
import { postingOptions, publication, publicationStore, slug } from './review-publication.fixture.js';
import { postWorkflowReview } from '../../../../src/adapters/review/review-workflow-posting.js';
import { recoverReviewPublications } from '../../../../src/adapters/review/review-publication-recovery.js';
import {
  parseReviewPublication,
  reviewPublicationBody,
  reviewPublicationReference,
  type ReviewPublicationIdentity,
} from '../../../../src/adapters/review/review-publication.js';
import { changeRevision } from '../../../../src/domain/review.js';

/**
 * Accepted evidence binds to the durable verdict: the resolved obligation's
 * stored verdict refuses a conflicting caller outcome, revalidates comment
 * mirrors, and settles only its own rows within a shared key group.
 */

function expiredClaim(token: string) {
  return { token, claimedAt: new Date(Date.now() - 180_000).toISOString() };
}

test('settlement binds accepted evidence to the stored verdict of a durable formal obligation (PX-0120 F24)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal, 'publishing', null, expiredClaim('expired-verdict-owner')),
  }] } }, loaded.version);
  // The durable obligation stores request-changes while the caller submits
  // an approval: the matching APPROVED evidence must not settle the stored
  // request-changes verdict.
  const comments = [{
    kind: 'review', user: 'custom', state: 'APPROVED', commitId: 'abc123',
    body: reviewPublicationBody('Changes required', formal),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  const result = await postWorkflowReview(slug, 'approve', 'Changes required', options);
  assert.equal(result.ok, false);
  assert.equal(posts, 0, 'the conflicting outcome neither settles nor posts');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing', 'the stored request-changes obligation stays recoverable');
  assert.equal(durable.claim, 'expired-verdict-owner');
});

test('the verdict binds to the resolved durable obligation on a revision rebind (PX-0120 F26)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  // The governing policy names the later revision B while the caller reports
  // the earlier revision A with no row keyed there: governance resolves the
  // durable B row by coordinates, the exact accepted B marker is real
  // evidence, and the verdict check follows the resolved obligation.
  const durable: ReviewPublicationIdentity = {
    ...publication, revision: 'later-revision', eventType: 'reviewer_outcome', target: 'review',
  };
  const round = review.rounds[0]!;
  await store.save({ ...loaded.mission, review: { ...review,
    rounds: [{ ...round,
      subject: { ...round.subject, revision: changeRevision('later-revision') },
      reviewerPolicy: { ...round.reviewerPolicy, revision: changeRevision('later-revision') }
    }] as typeof review.rounds,
    reviewEvents: [{
      ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
      followUpReference: reviewPublicationReference(durable, 'publishing', null, expiredClaim('expired-rebind-owner')),
    }] } }, loaded.version);
  const caller: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  const comments = [{
    kind: 'review', user: 'custom', state: 'APPROVED', commitId: 'later-revision',
    body: reviewPublicationBody('Changes required', durable),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: caller,
    getPrAuthorFn: () => 'implementer',
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  const result = await postWorkflowReview(slug, 'approve', 'Changes required', options);
  assert.equal(result.ok, false);
  assert.equal(posts, 0, 'the rebinding path neither settles nor posts on a conflicting outcome');
  const stored = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(stored.state, 'publishing', 'the request-changes obligation stays recoverable');
  assert.equal(stored.revision, 'later-revision', 'governance binds the governing revision without rewriting the row');
  assert.equal(stored.claim, 'expired-rebind-owner');
});

test('the self-author mirror cannot settle a stored verdict it contradicts (PX-0120 F27)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal, 'publishing', null, expiredClaim('expired-mirror-owner')),
  }] } }, loaded.version);
  // The PR author is the review identity: the self-author branch mirrors as a
  // comment, but the mirrored verdict must not contradict the stored verdict.
  const comments = [{
    kind: 'issue-comment', user: 'custom',
    body: reviewPublicationBody(`Verdict: approve\n\nChanges required`, { ...formal, target: 'comment' }),
  }];
  let commentPosts = 0;
  let reviewPosts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'custom',
    postCommentFn: () => {
      commentPosts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    postReviewFn: () => {
      reviewPosts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  const result = await postWorkflowReview(slug, 'approve', 'Changes required', options);
  assert.equal(result.ok, false);
  assert.equal([commentPosts, reviewPosts].reduce((sum, value) => sum + value, 0), 0,
    'the conflicting mirror neither settles nor reposts');
  const stored = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(stored.state, 'publishing', 'the stored request-changes obligation stays recoverable');
  assert.equal(stored.claim, 'expired-mirror-owner');
});

test('recovery from a persisted comment target refuses a contradicting mirror (PX-0120 F27)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  // The self-author governance persisted the comment target under the stored
  // request-changes verdict; recovery must verify the mirror's verdict.
  const persisted: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'comment' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(persisted, 'publishing', null, expiredClaim('expired-persisted-owner')),
  }] } }, loaded.version);
  const comments = [{
    kind: 'issue-comment', user: 'custom',
    body: reviewPublicationBody(`Verdict: approve\n\nChanges required`, persisted),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 },
    'the contradicting mirror is refused, not settled');
  assert.equal(posts, 0, 'the refusal neither reposts nor duplicates the mirror');
  const stored = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(stored.state, 'publishing', 'the refusal never completes the stored request-changes obligation');
  assert.equal(stored.claim, 'expired-persisted-owner', 'the foreign claim is preserved intact for recovery');
});

test('settlement revalidates each formal row verdict within a shared key group (PX-0120 F28)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  // Two formal rows share the governed key with different verdicts: an
  // approval's evidence completes only the approve row, leaving the
  // request-changes obligation recoverable for its own evidence.
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Accepted', verdict: 'approve',
      followUpReference: reviewPublicationReference(formal, 'publishing', null, expiredClaim('expired-approve-owner')) },
    { ...review.reviewEvents[0]!, position: 1, eventType: 'reviewer_outcome', content: 'Changes required',
      verdict: 'request-changes', followUpReference: reviewPublicationReference(formal, 'publishing', null,
        expiredClaim('expired-changes-owner')) },
  ] } }, loaded.version);
  const comments = [{
    kind: 'review', user: 'custom', state: 'APPROVED', commitId: 'abc123',
    body: reviewPublicationBody('Accepted', formal),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await postWorkflowReview(slug, 'approve', 'Accepted', options), { ok: true });
  assert.equal(posts, 0, 'the accepted approval settles without a new post');
  const rows = store.mission().review!.reviewEvents
    .map(event => parseReviewPublication(event.followUpReference));
  assert.deepEqual(rows.map(row => [row!.state, row!.claim]),
    [['completed', undefined], ['publishing', 'expired-changes-owner']],
    'the approve row settles and the request-changes row keeps its own claim');
});
test('verdict binding carries the selected transport of a mixed key group (PX-0120 F30)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  // An approve comment row comes first under the shared key; the selected
  // formal row's request-changes verdict must drive the binding, never the
  // sibling comment row's verdict.
  const commentRow: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'comment' };
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Accepted', verdict: 'approve',
      followUpReference: reviewPublicationReference(commentRow, 'publishing', null, expiredClaim('expired-comment-verdict')) },
    { ...review.reviewEvents[0]!, position: 1, eventType: 'reviewer_outcome', content: 'Changes required',
      verdict: 'request-changes', followUpReference: reviewPublicationReference(formal, 'publishing', null,
        expiredClaim('expired-formal-verdict')) },
  ] } }, loaded.version);
  const comments = [{
    kind: 'review', user: 'custom', state: 'REQUEST_CHANGES', commitId: 'abc123',
    body: reviewPublicationBody('Changes required', formal),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await postWorkflowReview(slug, 'request-changes', 'Changes required', options), { ok: true });
  assert.equal(posts, 0, 'the accepted formal review settles without a new post');
  const rows = store.mission().review!.reviewEvents
    .map(event => parseReviewPublication(event.followUpReference));
  assert.deepEqual(rows.map(row => [row!.target, row!.state, row!.claim]),
    [['comment', 'publishing', 'expired-comment-verdict'], ['review', 'completed', undefined]],
    'only the selected formal row settles and the comment row stays recoverable');
});

test('recovery delivers the pending obligation whose verdict claim skips a settled sibling (PX-0120 F31)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  // The F28 fixture continued through recovery: the approval settles, then
  // the request-changes row's claim must scope to itself — not report the
  // completed approve sibling as success — and deliver its own review.
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Accepted', verdict: 'approve',
      followUpReference: reviewPublicationReference(formal, 'publishing', null, expiredClaim('expired-approve-owner')) },
    { ...review.reviewEvents[0]!, position: 1, eventType: 'reviewer_outcome', content: 'Changes required',
      verdict: 'request-changes', followUpReference: reviewPublicationReference(formal, 'publishing', null,
        expiredClaim('expired-changes-owner')) },
  ] } }, loaded.version);
  // Only the approval's accepted review exists on the PR surface.
  const comments = [{
    kind: 'review', user: 'custom', state: 'APPROVED', commitId: 'abc123',
    body: reviewPublicationBody('Accepted', formal),
  }];
  const posted: string[] = [];
  const options = {
    ...postingOptions(store, comments),
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => assert.fail('the formal rows never deliver as comments'),
    postReviewFn: (_branch: string, _token: string, body: string) => {
      posted.push(body);
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  const first = await recoverReviewPublications(slug, options);
  assert.equal(first.ok, true);
  assert.equal(posted.length, 1, 'only the pending request-changes obligation delivers');
  const rows = store.mission().review!.reviewEvents
    .map(event => [event.verdict ?? null, parseReviewPublication(event.followUpReference)!.state]);
  assert.deepEqual(rows,
    [['approve', 'completed'], ['request-changes', 'completed']],
    'both obligations complete with their own delivery or accepted evidence');
  const second = await recoverReviewPublications(slug, options);
  assert.deepEqual(second, { ok: true, pending: 0 });
  assert.equal(posted.length, 1, 'repeated recovery posts nothing again');
});

test('an outcome mirror missing its verdict line cannot settle an expired claim (PX-0120 F32)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const persisted: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'comment' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(persisted, 'publishing', null, expiredClaim('expired-edited-owner')),
  }] } }, loaded.version);
  // An edited comment lost its leading verdict line: the exact trailer alone
  // cannot verify the durable verdict the obligation records.
  const comments = [{
    kind: 'issue-comment', user: 'custom',
    body: reviewPublicationBody('Changes required', persisted),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 },
    'the unverifiable mirror neither settles nor implies success');
  assert.equal(posts, 0, 'the refusal does not duplicate the mirror');
  const stored = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(stored.state, 'publishing', 'the expired claim stays intact for recovery');
  assert.equal(stored.claim, 'expired-edited-owner');
});
