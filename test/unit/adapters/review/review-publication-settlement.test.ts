import test from 'node:test';
import assert from 'node:assert/strict';
import { postingOptions, publication, publicationStore, slug } from './review-publication.fixture.js';
import { settleAcceptedReviewPublications } from '../../../../src/adapters/review/review-publication.js';
import { parseReviewPublication, reviewPublicationReference, type ReviewPublicationIdentity } from '../../../../src/adapters/review/review-publication.js';
import { MissionStaleVersion } from '../../../../src/application/domain-ports.js';
import { missionId } from '../../../../src/domain/mission.js';

/**
 * Durable publication settlement revalidation: the governed key omits the
 * transport target, so settlement re-checks each durable row's own target,
 * including across a stale-write retry.
 */
test('settlement revalidates each durable target and never rewrites a mixed-transport sibling (PX-0120 F23)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const commentObligation: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'comment' };
  const reviewObligation: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
      followUpReference: reviewPublicationReference(commentObligation, 'publishing', null,
        { token: 'expired-comment-row', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
    { ...review.reviewEvents[0]!, position: 1, eventType: 'reviewer_outcome', content: 'Changes required',
      verdict: 'request-changes', followUpReference: reviewPublicationReference(reviewObligation, 'publishing', null,
        { token: 'expired-review-row', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
  ] } }, loaded.version);
  // The governed key omits the transport target: settling the comment row
  // from its accepted issue comment must leave the review row untouched, so
  // the formal obligation still recovers on its own surface.
  assert.equal(await settleAcceptedReviewPublications(store, slug, commentObligation), 'settled');
  const rows = store.mission().review!.reviewEvents
    .map(event => parseReviewPublication(event.followUpReference));
  assert.deepEqual(rows.map(row => [row!.target, row!.state]), [['comment', 'completed'], ['review', 'publishing']],
    'the review row keeps its own target and stays recoverable');
  assert.equal(rows[1]!.claim, 'expired-review-row');
});

test('a concurrent target change between evidence read and settlement is revalidated (PX-0120 F23)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const commentObligation: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'comment' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
      followUpReference: reviewPublicationReference(commentObligation, 'publishing', null,
        { token: 'expired-comment-row', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
    { ...review.reviewEvents[0]!, position: 1, eventType: 'reviewer_outcome', content: 'Changes required',
      verdict: 'request-changes', followUpReference: reviewPublicationReference(commentObligation, 'publishing', null,
        { token: 'expired-sibling', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
  ] } }, loaded.version);
  // The sibling's target changes to a review between the settlement's read
  // and its save: the stale write forces the version-checked retry, which
  // must revalidate the target and leave the changed row untouched instead
  // of completing it as a comment.
  let flipped = false;
  const racingStore = {
    ...store,
    async save(next: Parameters<typeof store.save>[0], version: Parameters<typeof store.save>[1]) {
      if (!flipped && parseReviewPublication(next.review?.reviewEvents[0]?.followUpReference)?.state === 'completed') {
        flipped = true;
        const latest = await store.load();
        const current = latest.mission.review!;
        await store.save({ ...latest.mission, review: { ...current, reviewEvents: [current.reviewEvents[0]!, {
          ...current.reviewEvents[1]!, followUpReference: reviewPublicationReference(
            { ...commentObligation, target: 'review' }, 'publishing', null,
            { token: 'flipped-sibling', claimedAt: new Date().toISOString() }) }] } }, latest.version);
        throw new MissionStaleVersion(missionId(slug), null, null);
      }
      return await store.save(next, version);
    },
  };

  assert.equal(await settleAcceptedReviewPublications(racingStore, slug, commentObligation), 'settled');
  assert.equal(flipped, true, 'the race actually landed between the read and the save');
  const rows = store.mission().review!.reviewEvents
    .map(event => parseReviewPublication(event.followUpReference));
  assert.deepEqual(rows.map(row => [row!.target, row!.state]), [['comment', 'completed'], ['review', 'publishing']],
    'the retried settlement revalidates the changed target');
  assert.equal(rows[1]!.claim, 'flipped-sibling');
});

