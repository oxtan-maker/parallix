import test from 'node:test';
import assert from 'node:assert/strict';
import { postingOptions, publication, publicationStore, slug } from './review-publication.fixture.js';
import { postWorkflowComment, postWorkflowReview } from '../../../../src/adapters/review/review-workflow-posting.js';
import { recoverReviewPublications } from '../../../../src/adapters/review/review-publication-recovery.js';
import {
  claimReviewPublication,
  markReviewPublication,
  parseReviewPublication,
  reviewPublicationKey,
  reviewPublicationBody,
  reviewPublicationReference,
  type ReviewPublicationIdentity,
} from '../../../../src/adapters/review/review-publication.js';

test('recovery settles an expired PR comment claim when its accepted marker exists (PX-0120)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-comment-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  const comments = [{ kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('## F1: provider gap', publication) }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 0, 'the accepted marker settles the expired claim without posting again');
  assert.equal(comments.length, 1);
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 0);
  assert.equal(comments.length, 1);
});

test('recovery settles an expired formal review claim when its accepted marker exists (PX-0120)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  assert.equal(await claimReviewPublication(store, slug, formal, 'expired-review-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  const comments = [{ kind: 'review', state: 'REQUEST_CHANGES', user: 'custom', commitId: 'abc123', body: reviewPublicationBody('Changes required', formal) }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 0, 'the accepted review marker settles the expired claim without another provider post');
  assert.equal(comments.length, 1);
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 0);
  assert.equal(comments.length, 1);
});

test('expired claim with readable absence delivers once under a new claim (PX-0120)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-absent-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  const comments: { body: string }[] = [];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: (_branch: string, _token: string, body: string) => {
      posts += 1;
      comments.push({ body });
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'a readable absent marker still reaches the guarded provider delivery path');
  assert.equal(comments.length, 1);
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 1);
});

test('expired claim with unreadable remote evidence fails without completing (PX-0120)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-unreadable-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  const errors: string[] = [];
  let posts = 0;
  const options = {
    ...postingOptions(store, []),
    getCommentsFn: async () => null,
    error: (message: string) => { errors.push(message); },
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 });
  assert.equal(posts, 0);
  assert.ok(errors.some(message => /claim changed/.test(message)));
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'expired-unreadable-owner');
});

test('concurrently replaced claim stays intact when accepted marker settlement races (PX-0120)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-race-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  const comments = [{ kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('## F1: provider gap', publication) }];
  let posts = 0;
  let replaced = false;
  const result = await postWorkflowComment(slug, '## F1: provider gap', {
    ...postingOptions(store, comments),
    getCommentsFn: async () => {
      if (!replaced) {
        replaced = true;
        assert.equal(await claimReviewPublication(store, slug, publication, 'concurrent-owner'), 'acquired');
      }
      return comments;
    },
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  });

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /claim changed/);
  assert.equal(posts, 0);
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'concurrent-owner', 'the newer claim remains intact');
});

test('former claim tokens cannot settle after takeover (PX-0120)', async () => {
  const store = publicationStore();
  const key = reviewPublicationKey(publication);
  assert.equal(await claimReviewPublication(store, slug, publication, 'former-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  assert.equal(await claimReviewPublication(store, slug, publication, 'new-owner'), 'acquired');

  assert.equal(await markReviewPublication(store, slug, key, 'completed', null, 'former-owner'), false);
  let durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'new-owner');
  assert.equal(await markReviewPublication(store, slug, key, 'completed', null, 'new-owner'), true);
  durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
});

test('recovery settles a shared-key sibling under an expired publishing claim (PX-0120 F3)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const later = { ...publication, revision: 'reported-later' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, followUpReference: reviewPublicationReference(publication, 'completed') },
    { ...review.reviewEvents[0]!, position: 1, followUpReference: reviewPublicationReference(later, 'publishing', null,
      { token: 'foreign-stale-owner', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
  ] } }, loaded.version);
  const comments = [{ kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('## F1: provider gap', publication) }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 0, 'the accepted governed marker settles both rows without another provider entry');
  assert.equal(comments.length, 1);
  const durable = store.mission().review!.reviewEvents.map(event => parseReviewPublication(event.followUpReference)!);
  assert.deepEqual(durable.map(entry => entry.state), ['completed', 'completed'],
    'the exact selected event completes with its shared-key sibling instead of a false success');
  assert.deepEqual(durable.map(entry => entry.revision), ['abc123', 'abc123']);
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 0, 'repeated recovery stays complete without posting');
});

test('direct publication settles every pending row sharing the governed key (PX-0120 F3)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  // Both claimless rows already carry the same governed key.
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, followUpReference: reviewPublicationReference(publication) },
    { ...review.reviewEvents[0]!, position: 1, followUpReference: reviewPublicationReference(publication) },
  ] } }, loaded.version);
  const comments = [{ kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('## F1: provider gap', publication) }];
  let posts = 0;

  const result = await postWorkflowComment(slug, '## F1: provider gap', {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(posts, 0, 'the accepted marker settles the claimless rows without a new post');
  const durable = store.mission().review!.reviewEvents.map(event => parseReviewPublication(event.followUpReference)!);
  assert.deepEqual(durable.map(entry => entry.state), ['completed', 'completed'],
    'both pending rows sharing the governed key settle together');
});

test('settling an accepted marker refuses a shared-key sibling under a live claim (PX-0120 F3)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  // Both rows share the governed key: the recovered row carries the expired
  // claim, and a sibling holds a live claim that settlement must not touch.
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, followUpReference: reviewPublicationReference(publication, 'publishing', null,
      { token: 'foreign-stale-owner', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
    { ...review.reviewEvents[0]!, position: 1, followUpReference: reviewPublicationReference(publication, 'publishing', null,
      { token: 'live-sibling-owner', claimedAt: new Date().toISOString() }) },
  ] } }, loaded.version);
  const comments = [{ kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('## F1: provider gap', publication) }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 2 });
  assert.equal(posts, 0);
  const durable = store.mission().review!.reviewEvents.map(event => parseReviewPublication(event.followUpReference)!);
  assert.deepEqual(durable.map(entry => entry.state), ['publishing', 'publishing'],
    'a live sibling claim refuses the whole marker settlement');
  assert.deepEqual(durable.map(entry => entry.claim), ['foreign-stale-owner', 'live-sibling-owner']);
});

test('an expired claim is not settled by a marker found only in an inline comment (PX-0120 F4)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-inline-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // Forgejo interleaves inline review comments with top-level discussion records;
  // only a top-level surface can be delivery evidence for a publication.
  const comments = [
    { kind: 'inline-comment', body: reviewPublicationBody('## F1: provider gap', publication) },
  ];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'inline marker text cannot prove delivery, so the guarded delivery path posts once');
  assert.equal(comments.length, 1, 'the delivery is a provider post, not a rewrite of the inline record');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 1, 'the completed obligation posts nothing again');
});

test('a comment obligation is not settled by marker text on a review surface (PX-0120 F5)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-review-surface-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // The findings obligation posts a PR comment; a formal review record that
  // quotes the marker is the wrong transport and cannot prove its delivery.
  const comments = [{ kind: 'review', body: reviewPublicationBody('## F1: provider gap', publication), state: 'CHANGES_REQUESTED' }];
  let commentPosts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      commentPosts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(commentPosts, 1, 'the comment delivery path posts the findings obligation');
  assert.equal(comments.length, 1, 'the review record is not rewritten by the recovery');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(commentPosts, 1, 'the completed obligation posts nothing again');
});

test('a marker quoted inside ordinary prose does not settle an expired claim (PX-0120 F7)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-quotation-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // An ordinary comment quotes the marker in prose and continues; it carries
  // no terminal publication trailer and cannot prove delivery.
  const comments = [{
    kind: 'issue-comment',
    body: `Quoting the review:\n\n${reviewPublicationBody('## F1: provider gap', publication)}\n\nThanks for the review!`,
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'quoted marker text is not delivery evidence, so the findings comment posts once');
  assert.equal(comments.length, 1, 'the quoted comment is not rewritten by the recovery');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 1, 'the completed obligation posts nothing again');
});

test('a review-surface obligation is not settled by a review with the wrong outcome (PX-0120 F8)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  assert.equal(await claimReviewPublication(store, slug, formal, 'expired-outcome-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // Forgejo recorded only a COMMENT review: matching trailer and revision,
  // but the wrong provider state for the durable request-changes verdict.
  const comments = [{
    kind: 'review', user: 'custom', state: 'COMMENT', commitId: 'abc123', body: reviewPublicationBody('Changes required', formal),
  }];
  let reviewPosts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => {
      reviewPosts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    postReviewFn: () => {
      reviewPosts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(reviewPosts, 1, 'the wrong-outcome review is not delivery evidence, so REQUEST_CHANGES posts');
  assert.equal(comments.length, 1, 'the COMMENT review is not rewritten by the recovery');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(reviewPosts, 1, 'the completed obligation posts nothing again');
});

test('a malformed publication key in unrelated prose does not abort recovery (PX-0120 F9)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-before-malformed-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // An unrelated earlier comment carries a trailer whose key cannot decode;
  // it is a non-match, and the genuine accepted entry after it still settles.
  const comments = [
    { kind: 'issue-comment', body: 'Earlier note:\n\nReview provenance: round 1; actor codex; revision abc\n<!-- parallix-publication:% -->' },
    { kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('## F1: provider gap', publication) },
  ];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 0, 'the malformed key is skipped and the genuine marker settles the expired claim');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 0);
});

test('an expired review obligation refuses a matching candidate whose review state is unknown (PX-0120 F10)', async () => {
  for (const [label, state] of [['omitted', undefined], ['blank', '   ']] as const) {
    const store = publicationStore();
    const loaded = await store.load();
    const review = loaded.mission.review!;
    const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
    await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
      ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
      followUpReference: reviewPublicationReference(formal),
    }] } }, loaded.version);
    assert.equal(await claimReviewPublication(store, slug, formal, `expired-${label}-state-owner`,
      new Date(Date.now() - 121_000)), 'acquired');
    const comment: { kind: string; user: string; commitId: string; body: string; state?: string } = {
      kind: 'review', user: 'custom', commitId: 'abc123', body: reviewPublicationBody('Changes required', formal),
    };
    if (state !== undefined) { comment.state = state; }
    let posts = 0;
    const options = {
      ...postingOptions(store, [comment]),
      publication: formal,
      getPrAuthorFn: () => 'implementer',
      postCommentFn: () => {
        posts += 1;
        return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
      },
      postReviewFn: () => {
        posts += 1;
        return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
      },
    };

    assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 },
      `a ${label} review state cannot verify the durable verdict`);
    assert.equal(posts, 0, 'an unverifiable candidate neither settles nor justifies a second post');
    const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
    assert.equal(durable.state, 'publishing');
    assert.equal(durable.claim, `expired-${label}-state-owner`);
  }
});

test('a matching trailer from a different provider account does not settle an expired claim (PX-0120 F11)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'expired-foreign-author-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // A different Forgejo account copied the complete structured trailer; the
  // publication account never posted, so delivery is not proven.
  const comments = [{ kind: 'issue-comment', user: 'other-account', body: reviewPublicationBody('## F1: provider gap', publication) }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'the foreign-authored trailer is not delivery evidence, so the findings comment posts');
  assert.equal(comments.length, 1, 'the foreign comment is not rewritten by the recovery');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 1, 'the completed obligation posts nothing again');
});

test('recovery settles an expired request-changes obligation under the CHANGES_REQUESTED spelling (PX-0120 F12)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  assert.equal(await claimReviewPublication(store, slug, formal, 'expired-changes-requested-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // The provider recorded the accepted review with its alternate CHANGES_REQUESTED
  // spelling; the boundary normalization must still recognize it as REQUEST_CHANGES.
  const comments = [{
    kind: 'review', user: 'custom', state: 'CHANGES_REQUESTED', commitId: 'abc123', body: reviewPublicationBody('Changes required', formal),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 0, 'the accepted review settles the expired claim without a duplicate post');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 0, 'repeated recovery stays complete without posting');
});

test('a matching trailer without positive author or surface evidence is unverifiable (PX-0120 F13)', async () => {
  const trailer = reviewPublicationBody('## F1: provider gap', publication);
  const candidates: [label: string, record: { body: string; kind?: string; user?: string }][] = [
    ['missing author', { kind: 'issue-comment', body: trailer }],
    ['unknown surface', { user: 'custom', body: trailer }],
    ['placeholder login', { kind: 'issue-comment', user: '?', body: trailer }],
  ];
  for (const [label, record] of candidates) {
    const store = publicationStore();
    assert.equal(await claimReviewPublication(store, slug, publication, `expired-${label.replace(/ /g, '-')}-owner`,
      new Date(Date.now() - 121_000)), 'acquired');
    let posts = 0;
    const options = {
      ...postingOptions(store, [record]),
      postCommentFn: () => {
        posts += 1;
        return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
      },
    };

    assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 },
      `a record with a ${label} cannot verify the matching trailer`);
    assert.equal(posts, 0, 'an unverifiable candidate neither settles nor justifies a second post');
    const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
    assert.equal(durable.state, 'publishing');
    assert.equal(durable.claim, `expired-${label.replace(/ /g, '-')}-owner`);
  }
});
test('a review attached to a different commit does not settle an expired claim (PX-0120 F14)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  assert.equal(await claimReviewPublication(store, slug, formal, 'expired-other-commit-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // The matching trailer names revision abc123, but Forgejo attached the
  // review to a different commit: it is not this obligation's delivery.
  const comments = [{
    kind: 'review', user: 'custom', state: 'CHANGES_REQUESTED', commitId: 'later-revision',
    body: reviewPublicationBody('Changes required', formal),
  }];
  let posts = 0;
  const boundRevisions: string[] = [];
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    // The head advanced to the governed commit, so the revision-guard-bound
    // fallback delivery posts there.
    postReviewFn: (_branch: string, _token: string, _outcome: string, _body: string,
      reviewOptions?: { expectedRevisions?: readonly string[] }) => {
      boundRevisions.push(...(reviewOptions?.expectedRevisions ?? []));
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'the commit-mismatched review is not delivery evidence, so the obligation posts');
  assert.ok(boundRevisions.includes('abc123'), 'the fallback delivery is bound to the governed commit');
  assert.equal(comments.length, 1, 'the commit-mismatched review is not rewritten by the recovery');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 1, 'the completed obligation posts nothing again');
});

test('a review without commit evidence neither settles nor reposts an expired claim (PX-0120 F14)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  assert.equal(await claimReviewPublication(store, slug, formal, 'expired-no-commit-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  const comments = [{
    kind: 'review', user: 'custom', state: 'CHANGES_REQUESTED', body: reviewPublicationBody('Changes required', formal),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 });
  assert.equal(posts, 0, 'missing commit evidence neither proves delivery nor justifies a second post');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'expired-no-commit-owner');
});

test('an unrecognized review state neither settles nor reposts an expired claim (PX-0120 F15)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  assert.equal(await claimReviewPublication(store, slug, formal, 'expired-unknown-state-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // A nonblank state outside the provider's review vocabulary is unknown,
  // unlike a recognized different verdict such as COMMENT.
  const comments = [{
    kind: 'review', user: 'custom', state: 'UNKNOWN', commitId: 'abc123',
    body: reviewPublicationBody('Changes required', formal),
  }];
  let posts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 });
  assert.equal(posts, 0, 'an unrecognized state neither proves delivery nor justifies a second post');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'expired-unknown-state-owner');
});
test('fallback formal delivery refuses a drifted head instead of posting a wrong-commit review (PX-0120 F16)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  assert.equal(await claimReviewPublication(store, slug, formal, 'expired-drifted-head-owner',
    new Date(Date.now() - 121_000)), 'acquired');
  // The obligation is governed by abc123 while the PR head remains at the
  // drifted commit. The Forgejo revision guard must refuse before any POST,
  // so a trailer for abc123 can never be attached to the drifted head.
  const comments = [{
    kind: 'review', user: 'custom', state: 'CHANGES_REQUESTED', commitId: 'later-revision',
    body: reviewPublicationBody('Changes required', formal),
  }];
  const head = 'later-revision';
  let providerEntries = 0;
  let refusedReason: string | null = null;
  const options = {
    ...postingOptions(store, comments),
    publication: formal,
    getPrAuthorFn: () => 'implementer',
    postReviewFn: (_branch: string, _token: string, _outcome: string, _body: string,
      reviewOptions?: { expectedRevisions?: readonly string[] }) => {
      // Emulate the Forgejo revision guard: an unconstrained call posts at
      // the drifted head; a covered call posts only when the head matches.
      const covered = reviewOptions?.expectedRevisions;
      if (covered && !covered.includes(head)) {
        refusedReason = 'revision-drift';
        return { ok: false as const, data: null, status: null, statusCode: null, stderr: null, error: 'revision-drift' };
      }
      providerEntries += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  const recovered = await recoverReviewPublications(slug, options);
  assert.equal(recovered.ok, false);
  assert.equal(refusedReason, 'revision-drift', 'the drifted head is refused by the revision guard');
  assert.equal(providerEntries, 0, 'zero new provider entries while the head remains drifted');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.notEqual(durable.state, 'completed', 'the wrong-commit state never completes the obligation');
  assert.match(durable.error ?? '', /revision-drift/);
});
test('conflicting publication and caller revisions refuse the formal delivery with zero posts (PX-0120 F17)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  // The obligation is governed by abc123 while the caller allowlists only a
  // different revision: the constraints conflict, so the delivery refuses
  // before any POST instead of widening the guard into an any-of list.
  let posts = 0;
  const options = {
    ...postingOptions(store, []),
    publication: formal,
    expectedRevisions: ['later-revision'],
    getPrAuthorFn: () => 'implementer',
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  const result = await postWorkflowReview(slug, 'request-changes', 'Changes required', options);
  assert.equal(result.ok, false);
  assert.equal(posts, 0, 'the conflicting caller allowlist refuses the delivery before any POST');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'failed', 'the refusal records the obligation failed, never completed');
});

test('a caller allowlist covering the governed revision still delivers under the governed guard (PX-0120 F17)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  let posts = 0;
  const bound: (readonly string[] | undefined)[] = [];
  const options = {
    ...postingOptions(store, []),
    publication: formal,
    expectedRevisions: ['abc123'],
    getPrAuthorFn: () => 'implementer',
    postReviewFn: (_branch: string, _token: string, _outcome: string, _body: string,
      reviewOptions?: { expectedRevisions?: readonly string[] }) => {
      bound.push(reviewOptions?.expectedRevisions);
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await postWorkflowReview(slug, 'request-changes', 'Changes required', options), { ok: true });
  assert.equal(posts, 1);
  assert.deepEqual(bound[0], ['abc123'], 'the governed revision alone guards the delivery');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed');
});

test('a replay preserving durable completion never reopens an obligation it cannot fully verify (PX-0120 F18)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal, 'completed'),
  }] } }, loaded.version);
  // Forgejo reports the already-accepted review without a state field; the
  // scan cannot fully verify it, but the replay must preserve the durable
  // completion instead of writing failed over it.
  const comments = [{
    kind: 'review', user: 'custom', commitId: 'abc123',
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
  assert.equal(posts, 0, 'the replay never posts again');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'completed', 'the durable completion is preserved');
  assert.ok(!durable.claim, 'the preserved completion carries no claim');
});
test('an explicit empty caller allowlist conflicts with the governed delivery (PX-0120 F22)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [{
    ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
    followUpReference: reviewPublicationReference(formal),
  }] } }, loaded.version);
  // The caller explicitly allowlists no revision: the governed delivery
  // conflicts with that constraint instead of substituting the governed
  // revision for the empty list.
  let posts = 0;
  const options = {
    ...postingOptions(store, []),
    publication: formal,
    expectedRevisions: [],
    getPrAuthorFn: () => 'implementer',
    postReviewFn: () => {
      posts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  const result = await postWorkflowReview(slug, 'request-changes', 'Changes required', options);
  assert.equal(result.ok, false);
  assert.equal(posts, 0, 'the empty allowlist refuses the delivery before any POST');
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.notEqual(durable.state, 'completed', 'the refused delivery never completes the obligation');
});

test('a failed write never rewrites the completed member of a mixed key group (PX-0120 F21)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
      followUpReference: reviewPublicationReference(formal, 'completed') },
    { ...review.reviewEvents[0]!, position: 1, eventType: 'reviewer_outcome', content: 'Changes required',
      verdict: 'request-changes', followUpReference: reviewPublicationReference(formal, 'publishing', null,
        { token: 'expired-sibling', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
  ] } }, loaded.version);
  // The matching evidence omits the provider state, so the scan cannot fully
  // verify it and the key group is not wholly completed: the refusal write
  // must preserve the completed member while it fails the claimed sibling.
  const comments = [{
    kind: 'review', user: 'custom', commitId: 'abc123',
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

  const result = await postWorkflowReview(slug, 'request-changes', 'Changes required', options);
  assert.equal(result.ok, false);
  assert.equal(posts, 0, 'the unverifiable replay never posts again');
  const states = store.mission().review!.reviewEvents
    .map(row => parseReviewPublication(row.followUpReference)?.state);
  assert.deepEqual(states, ['completed', 'publishing'],
    'the completed member survives the failure write and the tokenless write cannot touch the claimed sibling');
});
test('binding preserves the selected transport when a key group mixes comment and review rows (PX-0120 F25)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const formal: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'review' };
  const commentObligation: ReviewPublicationIdentity = { ...publication, eventType: 'reviewer_outcome', target: 'comment' };
  // The formal-review row comes first under the same governed key. Binding
  // for the comment obligation must select the comment row's transport and
  // never rebind the formal row, so the comment settlement stays honest.
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome', content: 'Changes required', verdict: 'request-changes',
      followUpReference: reviewPublicationReference(formal, 'publishing', null,
        { token: 'expired-formal-row', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
    { ...review.reviewEvents[0]!, position: 1, eventType: 'reviewer_outcome', content: 'Changes required',
      verdict: 'request-changes', followUpReference: reviewPublicationReference(commentObligation, 'publishing', null,
        { token: 'expired-comment-row', claimedAt: new Date(Date.now() - 180_000).toISOString() }) },
  ] } }, loaded.version);
  const comments = [{
    kind: 'issue-comment', user: 'custom',
    body: reviewPublicationBody('Verdict: request-changes\n\nChanges required', commentObligation),
  }];
  let commentPosts = 0;
  let reviewPosts = 0;
  const options = {
    ...postingOptions(store, comments),
    publication: commentObligation,
    getPrAuthorFn: () => 'implementer',
    postCommentFn: () => {
      commentPosts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    postReviewFn: () => {
      reviewPosts += 1;
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await postWorkflowComment(slug, 'Changes required', options), { ok: true });
  assert.deepEqual([commentPosts, reviewPosts], [0, 0], 'the accepted comment settles without any provider post');
  const rows = store.mission().review!.reviewEvents
    .map(event => parseReviewPublication(event.followUpReference));
  assert.deepEqual(rows.map(row => [row!.target, row!.state]), [['review', 'publishing'], ['comment', 'completed']],
    'the formal row keeps its transport and stays recoverable');
  assert.equal(rows[0]!.claim, 'expired-formal-row');
});
