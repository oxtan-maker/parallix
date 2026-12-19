import { ConcreteReviewReadAdapter } from '../../../../src/adapters/backlog/concrete-review-read-adapter.js';
import { missionId } from '../../../../src/domain/mission.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { approvedReview, fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { postWorkflowComment, postWorkflowReview } from '../../../../src/adapters/review/review-workflow-posting.js';
import { recoverReviewPublications } from '../../../../src/adapters/review/review-publication-recovery.js';
import { createEvent } from '../../../../src/adapters/review/review-events.js';
import { postingOptions, publication, publicationStore, slug } from './review-publication.fixture.js';
import {
  claimReviewPublication,
  markReviewPublication,
  parseReviewPublication,
  parseReviewPublicationBody,
  reviewPublicationBody,
  reviewPublicationKey,
  reviewPublicationReference,
  type ReviewPublicationIdentity,
} from '../../../../src/adapters/review/review-publication.js';
import { changeRevision } from '../../../../src/domain/review.js';
import { agentFamily } from '../../../../src/domain/agents.js';

type WorkflowCommentOptions = Parameters<NonNullable<Parameters<typeof postWorkflowComment>[2]['postCommentFn']>>[3];

function compareAndSwapPublicationStore() {
  const store = publicationStore();
  let priorSave = Promise.resolve();
  return {
    ...store,
    async save(
      mission: Parameters<typeof store.save>[0],
      expectedVersion: Parameters<typeof store.save>[1],
    ) {
      const waitFor = priorSave;
      let release!: () => void;
      priorSave = new Promise<void>(resolve => { release = resolve; });
      await waitFor;
      try {
        const current = await store.load();
        if (expectedVersion !== current.version) {
          const stale = new Error(`stale publication write: expected ${expectedVersion}, found ${current.version}`) as Error & { disposition: string };
          stale.disposition = 'stale-write';
          throw stale;
        }
        return await store.save(mission, expectedVersion);
      } finally {
        release();
      }
    },
  };
}

test('provider rejection preserves the event and records a visible failed gap (PX-0054.02)', async () => {
  const store = publicationStore();
  const result = await postWorkflowComment(slug, '## F1: provider gap', {
    ...postingOptions(store, []),
    postCommentFn: () => ({ ok: false as const, data: null, status: 503, statusCode: 503, stderr: null, error: 'provider rejected' }),
  });

  assert.equal(result.ok, false);
  const event = store.mission().review!.reviewEvents[0];
  assert.match(event.content, /provider gap/);
  assert.deepEqual(parseReviewPublication(event.followUpReference), { ...publication, key: parseReviewPublication(event.followUpReference)!.key, state: 'failed', error: 'provider rejected' });
});

test('accepted-then-interrupted publication recovers once from the provider marker (PX-0054.02)', async () => {
  const store = publicationStore();
  const comments: { kind: string; user: string; body: string }[] = [];
  let posts = 0;
  const interrupted = await postWorkflowComment(slug, '## F1: provider gap', {
    ...postingOptions(store, comments),
    postCommentFn: (_branch, _token, body) => {
      posts += 1;
      comments.push({ kind: 'issue-comment', user: 'custom', body });
      throw new Error('connection closed after acceptance');
    },
  });
  assert.equal(interrupted.ok, false);
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0].followUpReference)?.state, 'failed');

  const recovered = await recoverReviewPublications(slug, {
    ...postingOptions(store, comments),
    postCommentFn: () => { posts += 1; return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null }; },
  });
  assert.deepEqual(recovered, { ok: true, pending: 1 });
  assert.equal(posts, 1, 'provider acceptance is reconciled instead of posted twice');
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0].followUpReference)?.state, 'completed');

  const repeated = await recoverReviewPublications(slug, { ...postingOptions(store, comments) });
  assert.deepEqual(repeated, { ok: true, pending: 0 });
  assert.equal(posts, 1);
});

test('an accepted provider review settles across a second reviewer’s publication writes (PX-0095.11)', async () => {
  const store = compareAndSwapPublicationStore();
  const initial = await store.load();
  const review = initial.mission.review!;
  const identity = { ...publication, eventType: 'reviewer_outcome', target: 'review' } as const;
  const sibling = { ...identity, actor: 'claude' };
  const event = { ...review.reviewEvents[0]!, eventType: 'reviewer_outcome' as const, verdict: 'approve', content: 'Accepted' };
  await store.save({ ...initial.mission, review: { ...review, reviewEvents: [
    { ...event, followUpReference: reviewPublicationReference(identity) },
    { ...event, position: 1, actor: sibling.actor, followUpReference: reviewPublicationReference(sibling) },
  ] } }, initial.version);

  let siblingWrites = 0;
  const racingStore = {
    ...store,
    async save(next: Parameters<typeof store.save>[0], version: Parameters<typeof store.save>[1]) {
      const state = parseReviewPublication(next.review?.reviewEvents[0]?.followUpReference)?.state;
      if (state === 'completed' && siblingWrites < 2) {
        const latest = await store.load();
        const current = latest.mission.review!;
        const firstWrite = siblingWrites++ === 0;
        const claim = firstWrite ? { token: 'sibling-claim', claimedAt: new Date().toISOString() } : null;
        await store.save({ ...latest.mission, review: { ...current, reviewEvents: [current.reviewEvents[0]!, {
          ...current.reviewEvents[1]!, followUpReference: reviewPublicationReference(sibling, firstWrite ? 'publishing' : 'completed', null, claim),
        }] } }, latest.version);
      }
      return await store.save(next, version);
    },
  };
  const posts: { body: string; kind?: string; state?: string; commitId?: string }[] = [];
  const options = { ...postingOptions(racingStore, posts), publication: identity, getPrAuthorFn: () => 'implementer',
    postReviewFn: (_branch: string, _token: string, _outcome: string, body: string) => {
      // The production adapter records the formal review with its state.
      posts.push({ kind: 'review', state: 'APPROVED', commitId: 'abc123', body });
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };

  assert.deepEqual(await postWorkflowReview(slug, 'approve', 'Accepted', options), { ok: true });
  assert.equal(siblingWrites, 2);
  assert.deepEqual(store.mission().review!.reviewEvents.map(row => parseReviewPublication(row.followUpReference)?.state), ['completed', 'completed']);
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts.length, 1, 'settlement retries never repeat the provider POST');
});

test('recovery settles the exact obligation when an earlier revision shares its coordinates (TASK-2870.02 F1)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const later = { ...publication, revision: 'reported-later' };
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: [
    { ...review.reviewEvents[0]!, followUpReference: reviewPublicationReference(publication, 'completed') },
    { ...review.reviewEvents[0]!, position: 1, followUpReference: reviewPublicationReference(later) },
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
  assert.equal(posts, 0, 'the accepted marker settles the calling obligation without another provider entry');
  assert.equal(comments.length, 1);
  const durable = store.mission().review!.reviewEvents.map(event => parseReviewPublication(event.followUpReference)!);
  assert.deepEqual(durable.map(entry => entry.state), ['completed', 'completed']);
  assert.deepEqual(durable.map(entry => entry.revision), ['abc123', 'abc123']);
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
});

test('overlapping initial and recovery publishers share one durable claim after lost acknowledgement (TASK-2870.02)', async () => {
  const store = compareAndSwapPublicationStore();
  const comments: { kind: string; user: string; body: string }[] = [];
  let reads = 0;
  let releaseReads!: () => void;
  const bothReadersArrived = new Promise<void>(resolve => { releaseReads = resolve; });
  const getCommentsFn = async () => {
    reads += 1;
    if (reads === 2) { releaseReads(); }
    if (reads <= 2) { await bothReadersArrived; }
    return [...comments];
  };
  let posts = 0;
  const postCommentFn: NonNullable<Parameters<typeof postWorkflowComment>[2]['postCommentFn']> = (_branch, _token, body) => {
    posts += 1;
    comments.push({ kind: 'issue-comment', user: 'custom', body });
    if (posts === 1) { throw new Error('connection closed after provider acceptance'); }
    return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
  };
  const options = { ...postingOptions(store, comments), getCommentsFn, postCommentFn };

  const [initial, overlappingRecovery] = await Promise.all([
    postWorkflowComment(slug, '## F1: provider gap', options),
    recoverReviewPublications(slug, options),
  ]);

  assert.equal(initial.ok, false, 'a lost acknowledgement is not reported as provider success');
  assert.deepEqual(overlappingRecovery, { ok: true, pending: 1 }, 'recovery waits and reconciles the accepted event');
  assert.equal(posts, 1, 'overlap cannot pass the provider marker check twice');
  assert.equal(comments.length, 1, 'the accepted event has one visible provider entry');

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 1, 'the marker reconciles the lost acknowledgement without another post');
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
});

test('review recovery waits for a live publisher and delivers the second obligation (PX-0095.07)', async () => {
  const store = publicationStore();
  const { mission, version } = await store.load();
  const review = mission.review!;
  const first = review.reviewEvents[0]!;
  const second = { ...publication, eventType: 'reviewer_outcome' } as const;
  await store.save({ ...mission, review: { ...review, reviewEvents: [first,
    { ...first, position: 1, eventType: second.eventType, followUpReference: reviewPublicationReference(second) },
  ] } }, version);
  const token = 'live-first-publisher';
  assert.equal(await claimReviewPublication(store, slug, publication, token), 'acquired');
  const comments: { body: string }[] = [];
  const options = { ...postingOptions(store, comments), claimWait: {
    pause: async () => {
      assert.equal(comments.length, 0, 'recovery does not post while the live owner holds its claim');
      comments.push({ body: reviewPublicationBody('first publication', publication) });
      assert.equal(await markReviewPublication(store, slug, reviewPublicationKey(publication), 'completed', null, token), true);
    },
  }, postCommentFn: (_branch: string, _token: string, body: string) => {
    comments.push({ body });
    return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
  } };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 2 });
  assert.deepEqual(comments.map(comment => parseReviewPublicationBody(comment.body)?.eventType), ['reviewer_findings', 'reviewer_outcome']);
  assert.deepEqual(store.mission().review!.reviewEvents.map(event => parseReviewPublication(event.followUpReference)?.state), ['completed', 'completed']);
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
});

test('review recovery reconciles a claim that settled between the refusal and the next read (PX-0095.07)', async () => {
  const store = publicationStore();
  const comments: { kind: string; user: string; body: string }[] = [];
  const token = 'racing-publisher';
  let started = false;
  let settlement: Promise<boolean> | undefined;
  const racingStore = { ...store, async load() {
    if (settlement) { assert.equal(await settlement, true); }
    return store.load();
  } };
  const result = await recoverReviewPublications(slug, {
    ...postingOptions(racingStore, comments), claimWait: { pause: async () => {} },
    getCommentsFn: async () => {
      if (!started) {
        started = true;
        assert.equal(await claimReviewPublication(store, slug, publication, token), 'acquired');
      }
      return [...comments];
    },
    error: message => {
      assert.match(message, /Review publication is already in progress/);
      comments.push({ kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('first publication', publication) });
      settlement = markReviewPublication(store, slug, reviewPublicationKey(publication), 'failed', 'Lost acknowledgement', token, true);
    },
    postCommentFn: () => assert.fail('the provider already accepted the event'),
  });
  assert.deepEqual(result, { ok: true, pending: 1 });
  assert.equal(comments.length, 1);
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
});

test('a tokenless result cannot clear or complete another publisher claim (TASK-2870.02 F1)', async () => {
  const store = publicationStore();
  assert.equal(await claimReviewPublication(store, slug, publication, 'claim-owner'), 'acquired');

  const unreadable = await postWorkflowComment(slug, '## F1: provider gap', {
    ...postingOptions(store, []),
    getCommentsFn: async () => null,
  });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.error ?? '', /claim changed/);
  let durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'claim-owner');

  const accepted = await postWorkflowComment(slug, '## F1: provider gap', {
    ...postingOptions(store, []),
    getCommentsFn: async () => [{ kind: 'issue-comment', user: 'custom', body: reviewPublicationBody('accepted', publication) }],
  });
  assert.equal(accepted.ok, false);
  assert.match(accepted.error ?? '', /claim changed/);
  durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'claim-owner');
});

test('initial publication reconciles an ungoverned revision before identity creation (TASK-2870.02)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const ungoverned = { ...publication, revision: 'missing-revision' };
  await store.save({ ...loaded.mission, review: {
    ...review,
    rounds: [{ ...review.rounds[0]!, reviewerPolicy: {
      revision: changeRevision('governed-revision'), mode: 'two-independent', requiredApprovals: 2,
      selected: [agentFamily('custom'), agentFamily('claude')], independentAvailable: 2,
      unavailable: [], rerouted: [], fallbackReason: null,
    } }] as typeof review.rounds,
    reviewEvents: [{ ...review.reviewEvents[0]!, followUpReference: reviewPublicationReference(ungoverned) }],
  } }, loaded.version);
  const bodies: string[] = [];

  const result = await postWorkflowComment(slug, '## F1: provider gap', {
    ...postingOptions(store, []), publication: ungoverned,
    postCommentFn: (_branch, _token, body) => {
      bodies.push(body);
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0]!, /revision governed-revision/);
  assert.doesNotMatch(bodies[0]!, /missing-revision/);
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.revision, 'governed-revision', 'the durable key is rebound to aggregate authority');
  assert.equal(durable.state, 'completed');
});

test('publication recovery retires a superseded round without another provider mutation (TASK-2855)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  await store.save({ ...loaded.mission, review: { ...review, rounds: [{ ...review.rounds[0]!,
    number: 12, subject: { ...review.rounds[0]!.subject, revision: changeRevision('new-head') },
  }] as typeof review.rounds } }, loaded.version);
  let posts = 0;
  const options = {
    ...postingOptions(store, []),
    postCommentFn: () => { posts += 1; return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null }; },
  };

  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 0);
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal(posts, 0, 'repeated recovery cannot replay the superseded verdict');
});

test('publication recovery cannot retire a superseded event under another live claim (TASK-2870.02 F1)', async () => {
  const store = publicationStore();
  let now = Date.now();
  assert.equal(await claimReviewPublication(store, slug, publication, 'claim-owner', new Date(now + 1000)), 'acquired');
  const loaded = await store.load();
  const review = loaded.mission.review!;
  await store.save({ ...loaded.mission, review: { ...review, rounds: [{ ...review.rounds[0]!,
    number: 12, subject: { ...review.rounds[0]!.subject, revision: changeRevision('new-head') },
  }] as typeof review.rounds } }, loaded.version);

  assert.deepEqual(await recoverReviewPublications(slug, { ...postingOptions(store, []), claimWait: {
    now: () => now, pause: async delay => { now += delay; },
  } }), { ok: false, pending: 1 });
  const durable = parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)!;
  assert.equal(durable.state, 'publishing');
  assert.equal(durable.claim, 'claim-owner');
});

test('publication recovery keeps a selected reviewer obligation when the primary reviewer differs (TASK-2855 F2)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  await store.save({ ...loaded.mission, review: { ...review, rounds: [{ ...review.rounds[0]!,
    reviewer: agentFamily('claude'), reviewerPolicy: {
      revision: changeRevision('abc123'), mode: 'two-independent', requiredApprovals: 2,
      selected: [agentFamily('custom'), agentFamily('claude')], independentAvailable: 2,
      unavailable: [], rerouted: [], fallbackReason: null,
    },
  }] as typeof review.rounds } }, loaded.version);
  let posts = 0;

  assert.deepEqual(await recoverReviewPublications(slug, {
    ...postingOptions(store, []),
    postCommentFn: () => { posts += 1; return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null }; },
  }), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'the selected reviewer publication remains current even when round.reviewer names its peer');
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
});

test('publication recovery keeps a reviewer obligation at the governed revision (TASK-2855 F8)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const governed = { ...publication, revision: 'reviewed-head' };
  await store.save({ ...loaded.mission, review: {
    ...review,
    rounds: [{ ...review.rounds[0]!, reviewerPolicy: {
      revision: changeRevision(governed.revision), mode: 'two-independent', requiredApprovals: 2,
      selected: [agentFamily('custom'), agentFamily('claude')], independentAvailable: 2,
      unavailable: [], rerouted: [], fallbackReason: null,
    } }] as typeof review.rounds,
    reviewEvents: [{ ...review.reviewEvents[0]!, followUpReference: reviewPublicationReference(governed) }],
  } }, loaded.version);
  let posts = 0;

  assert.equal(store.mission().review!.rounds[0]!.subject.revision, changeRevision('abc123'),
    'the round-open subject remains distinct from the governed review revision');
  assert.deepEqual(await recoverReviewPublications(slug, {
    ...postingOptions(store, []),
    postCommentFn: () => { posts += 1; return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null }; },
  }), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'the current governed-revision publication is posted instead of falsely retired');
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
});

test('publication recovery keeps a current blocked implementer obligation without a response (TASK-2855 F1)', async () => {
  const base = pendingReview(slug);
  const round = { ...base.rounds[0]!, number: 11, disposition: 'BLOCKED' as const, response: null };
  const identity: ReviewPublicationIdentity = {
    slug, round: 11, actor: String(round.implementer), revision: 'blocked-head',
    eventType: 'implementer_disposition', target: 'comment',
  };
  const store = inMemoryTransitionStore(fixtureMission(slug, { review: {
    ...base,
    rounds: [round] as typeof base.rounds,
    reviewEvents: [{
      position: 0, eventType: 'implementer_disposition', roundNumber: 11, phase: 'fixing', actor: identity.actor,
      content: 'Autonomous review disposition: BLOCKED', disposition: 'BLOCKED', verdict: null,
      itemDispositions: null, blockedReason: 'external dependency',
      followUpReference: reviewPublicationReference(identity), createdAt: '2026-11-13T00:00:00.000Z',
    }],
  } }));
  let posts = 0;

  assert.deepEqual(await recoverReviewPublications(slug, {
    ...postingOptions(store, []),
    postCommentFn: () => { posts += 1; return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null }; },
  }), { ok: true, pending: 1 });
  assert.equal(posts, 1, 'the current blocked-round evidence is posted instead of falsely retired');
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
});

function completedImplementerPublications() {
  const base = pendingReview(slug);
  const revision = 'completed-fix';
  const round = { ...base.rounds[0]!, phase: 'pending-approval' as const, disposition: 'CHANGES_MADE' as const,
    response: { kind: 'resolved' as const, respondedAt: '2026-11-13T00:00:00.000Z',
      resolutions: [], resultingRevision: changeRevision(revision) } };
  const actor = String(round.implementer);
  const obligations = (['implementer_round_summary', 'implementer_disposition'] as const).map(eventType =>
    ({ slug, round: round.number, actor, revision, eventType, target: 'comment' as const }));
  const store = inMemoryTransitionStore(fixtureMission(slug, { review: {
    ...base, rounds: [round],
    reviewEvents: obligations.map((identity, position) => ({
      position, eventType: identity.eventType, roundNumber: round.number, phase: 'fixing', actor,
      content: identity.eventType, disposition: round.disposition, verdict: null,
      itemDispositions: null, blockedReason: null, followUpReference: reviewPublicationReference(identity),
      createdAt: round.response.respondedAt,
    })),
  } }));
  return { store, obligations, round, actor };
}

test('completed implementer response recovers both comments with the repository token (TASK-2905)', async () => {
  const { store, obligations, round } = completedImplementerPublications();
  const comments: { kind: string; user: string; body: string }[] = [];
  const boardReader = new ConcreteReviewReadAdapter({ missionStore: store });
  const readBoardFact = async () => (await boardReader.loadReviews([missionId(slug)])).get(missionId(slug));
  let restored = false;
  const errors: string[] = [];
  const options = {
    ...postingOptions(store, comments),
    configuration: resolveConfiguration({ FORGEJO_REPO: 'fixture-owner/fixture-repo' }),
    readTokenFn: (user: string) => restored && user === 'fixture-owner' ? 'repository-token' : null,
    error: (message: string) => { errors.push(message); },
    postCommentFn: (_branch: string, token: string, body: string, postOptions?: WorkflowCommentOptions) => {
      assert.equal(token, 'repository-token');
      assert.equal(postOptions?.forgejoUser, 'fixture-owner');
      comments.push({ kind: 'issue-comment', user: 'fixture-owner', body });
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 2 });
  assert.equal(comments.length, 0);
  assert.match((await readBoardFact())?.publicationError ?? '', /fixture-owner.*px setup-review/);
  assert.deepEqual(store.mission().review?.rounds[0], round);
  restored = true;
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 2 }, errors.join(' | '));
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.equal((await readBoardFact())?.publicationError, undefined);
  assert.deepEqual(comments.map(comment => reviewPublicationKey({ ...parseReviewPublicationBody(comment.body)!, target: 'comment' })), obligations.map(reviewPublicationKey));
  assert.deepEqual(store.mission().review?.rounds[0], round);
});

test('implementer resume reconciles a fallback acceptance before posting the remaining comment (TASK-2905)', async () => {
  const { store, obligations: [summary, disposition], actor } = completedImplementerPublications();
  const comments: { kind: string; user: string; body: string }[] = [];
  let preferredAvailable = false;
  let rejectDisposition = true;
  const options = {
    ...postingOptions(store, comments),
    configuration: resolveConfiguration({ FORGEJO_REPO: 'fixture-owner/fixture-repo' }),
    readTokenFn: (user: string) => user === 'fixture-owner' || (preferredAvailable && user === actor) ? `${user}-token` : null,
  };
  const initial = await postWorkflowComment(slug, 'repair summary', {
    ...options, publication: summary,
    postCommentFn: (_branch, token, body, posting) => {
      assert.equal(token, 'fixture-owner-token');
      assert.equal(posting?.forgejoUser, 'fixture-owner');
      comments.push({ kind: 'issue-comment', user: '?', body });
      return { ok: false as const, data: null, status: null, statusCode: null, stderr: null, error: 'connection closed after acceptance' };
    },
  });
  assert.equal(initial.ok, false);
  preferredAvailable = true;
  const recovery = {
    ...options,
    postCommentFn: (_branch: string, token: string, body: string, posting?: WorkflowCommentOptions) => {
      assert.equal(token, `${actor}-token`);
      assert.equal(posting?.forgejoUser, actor);
      assert.equal(reviewPublicationKey({ ...parseReviewPublicationBody(body)!, target: 'comment' }), reviewPublicationKey(disposition!));
      if (rejectDisposition) {
        return { ok: false as const, data: { message: 'permission denied' }, status: 403, statusCode: 403, stderr: null, error: 'API error' };
      }
      comments.push({ kind: 'issue-comment', user: actor, body });
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };
  assert.deepEqual(await recoverReviewPublications(slug, recovery), { ok: false, pending: 2 });
  assert.match(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.error ?? '', /verify the author/);
  assert.equal(comments.length, 1);
  comments[0]!.user = 'fixture-owner';
  assert.deepEqual(await recoverReviewPublications(slug, recovery), { ok: false, pending: 2 });
  const blockedEvents = store.mission().review!.reviewEvents;
  assert.equal(parseReviewPublication(blockedEvents[0]!.followUpReference)?.state, 'completed');
  assert.match(parseReviewPublication(blockedEvents[1]!.followUpReference)?.error ?? '', /403 permission denied.*Check PR access/);
  assert.equal(comments.length, 1);
  rejectDisposition = false;
  assert.deepEqual(await recoverReviewPublications(slug, recovery), { ok: true, pending: 1 });
  assert.deepEqual(await recoverReviewPublications(slug, recovery), { ok: true, pending: 0 });
  assert.deepEqual(comments.map(comment => comment.user), ['fixture-owner', actor]);
  assert.deepEqual(store.mission().review!.reviewEvents.map(event => parseReviewPublication(event.followUpReference)?.state),
    ['completed', 'completed']);
});

test('restart recovery completes a same-agent self-author approval as one PR comment (PX-0054.02 F3)', async () => {
  const approved = approvedReview(slug);
  const actor = String(approved.rounds[0].reviewer);
  const identity: ReviewPublicationIdentity = {
    slug, round: 1, actor, revision: 'fixture-revision', eventType: 'reviewer_outcome', target: 'review',
  };
  const event = {
    position: 0, eventType: 'reviewer_outcome' as const, roundNumber: 1, phase: 'approved', actor,
    content: 'approved', disposition: null, verdict: 'approve', itemDispositions: null, blockedReason: null,
    followUpReference: reviewPublicationReference(identity), createdAt: '2026-11-13T00:00:00.000Z',
  };
  const review = {
    ...approved,
    rounds: [{ ...approved.rounds[0], implementer: approved.rounds[0].reviewer }] as typeof approved.rounds,
    reviewEvents: [event],
  };
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'integration', review }));
  const comments: string[] = [];
  const recovered = await recoverReviewPublications(slug, {
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/controlled-review-worktree' }),
    missionStore: store,
    readTokenFn: () => 'token',
    getCommentsFn: async () => [],
    getPrAuthorFn: () => actor,
    postReviewFn: () => assert.fail('Forgejo self-approval reviews remain forbidden'),
    postCommentFn: (_branch, _token, body) => {
      comments.push(body);
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
    log: () => {}, error: () => {},
  });

  assert.deepEqual(recovered, { ok: true, pending: 1 });
  assert.equal(comments.length, 1);
  assert.match(comments[0]!, /round 1; actor/);
  assert.equal(parseReviewPublication(store.mission().review?.reviewEvents[0]?.followUpReference)?.state, 'completed');
});

for (const verdict of ['approve', 'request-changes', 'comment']) {
  test(`restart publishes the original PR author's ${verdict} without changing the current round`, async () => {
    const review = pendingReview(slug);
    const identity: ReviewPublicationIdentity = {
      slug, round: 1, actor: 'claude', revision: 'fixture-revision', eventType: 'reviewer_outcome', target: 'review',
    };
    const store = inMemoryTransitionStore(fixtureMission(slug, { review: {
      ...review,
      reviewEvents: [{ position: 0, eventType: 'reviewer_outcome', roundNumber: 1, phase: 'reviewing',
        actor: 'claude', content: `Retained ${verdict}`, verdict, disposition: null, itemDispositions: null,
        blockedReason: null, followUpReference: reviewPublicationReference(identity), createdAt: '2026-11-13T00:00:00.000Z' }],
    } }));
    const before = structuredClone(store.mission().review!.rounds);
    const comments: { body: string }[] = [];
    const options = {
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/controlled-review-worktree' }),
      missionStore: store, readTokenFn: () => 'token', getCommentsFn: async () => comments,
      getPrAuthorFn: () => 'claude',
      postReviewFn: () => assert.fail('Forgejo forbids formal reviews from the PR author'),
      postCommentFn: (_branch: string, _token: string, body: string) => {
        comments.push({ body });
        return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
      },
      log: () => {}, error: () => {},
    };
    assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
    assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
    assert.equal(comments.length, 1);
    assert.ok(comments[0]!.body.startsWith(`Verdict: ${verdict}\n`));
    assert.match(comments[0]!.body, /round 1; actor claude; revision fixture-revision/);
    assert.deepEqual(store.mission().review!.rounds, before, 'publication cannot rewrite decisions or implementer responses');
    assert.equal(store.mission().status, 'active', 'publication cannot advance the Mission');
    assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'completed');
  });
}

test('an interrupted PR-author comment recovers its marker without a duplicate verdict or decision', async () => {
  const review = pendingReview(slug);
  const identity: ReviewPublicationIdentity = {
    slug, round: 1, actor: 'claude', revision: 'fixture-revision', eventType: 'reviewer_outcome', target: 'review',
  };
  const store = inMemoryTransitionStore(fixtureMission(slug, { review: { ...review, reviewEvents: [{
    position: 0, eventType: 'reviewer_outcome', roundNumber: 1, phase: 'reviewing', actor: 'claude',
    content: 'Changes required', verdict: 'request-changes', disposition: null, itemDispositions: null,
    blockedReason: null, followUpReference: reviewPublicationReference(identity), createdAt: '2026-11-13T00:00:00.000Z',
  }] } }));
  const before = structuredClone(store.mission().review!.rounds);
  const comments: { kind: string; user: string; body: string }[] = [];
  let posts = 0;
  const options = {
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/controlled-review-worktree' }),
    missionStore: store, readTokenFn: () => 'token', getCommentsFn: async () => comments,
    getPrAuthorFn: () => 'claude', postReviewFn: () => assert.fail('PR author must publish a comment'),
    postCommentFn: (_branch: string, _token: string, body: string): never => {
      posts++;
      comments.push({ kind: 'issue-comment', user: 'claude', body });
      throw new Error('connection closed after acceptance');
    },
    log: () => {}, error: () => {},
  };
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: false, pending: 1 });
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.state, 'failed');
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 1 });
  assert.equal(posts, 1);
  assert.equal(store.mission().review!.reviewEvents.length, 1);
  assert.deepEqual(store.mission().review!.rounds, before);
});

test('publication body carries visible round actor revision provenance and a stable marker (PX-0054.02)', () => {
  const first = reviewPublicationBody('finding', publication);
  const second = reviewPublicationBody('finding', publication);
  assert.equal(first, second);
  assert.match(first, /round 11; actor custom; revision abc123/);
  assert.match(first, /<!-- parallix-publication:/);
  assert.deepEqual(parseReviewPublicationBody(first), {
    slug, round: 11, actor: 'custom', revision: 'abc123', eventType: 'reviewer_findings',
  });
  assert.equal(parseReviewPublicationBody(first.replace('actor custom', 'actor codex')), null,
    'visible provenance cannot contradict the durable marker');
});

test('publication identity preserves distinct native attempts and event types with identical prose (TASK-2870.02)', () => {
  const firstAttempt = { ...publication, attempt: 'native-run-1' };
  const secondAttempt = { ...publication, attempt: 'native-run-2' };
  const outcome = { ...firstAttempt, eventType: 'reviewer_outcome' as const, target: 'review' as const };

  assert.notEqual(reviewPublicationKey(firstAttempt), reviewPublicationKey(secondAttempt));
  assert.notEqual(reviewPublicationKey(firstAttempt), reviewPublicationKey(outcome));
  assert.equal(parseReviewPublication(reviewPublicationReference(firstAttempt))?.attempt, 'native-run-1');
  assert.equal(reviewPublicationBody('identical prose', firstAttempt).startsWith('identical prose'), true);
  assert.equal(reviewPublicationBody('identical prose', outcome).startsWith('identical prose'), true);
});

test('recovering two attempts with identical findings posts each attempt once (PX-0093)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const review = loaded.mission.review!;
  const event = review.reviewEvents[0]!;
  const attempts = ['native-run-1', 'native-run-2'];
  await store.save({ ...loaded.mission, review: { ...review, reviewEvents: attempts.map((attempt, position) => ({
    ...event, position, followUpReference: reviewPublicationReference({ ...publication, attempt }),
  })) } }, loaded.version);
  const comments: { body: string }[] = [];
  const options = { ...postingOptions(store, comments),
    postCommentFn: (_branch: string, _token: string, body: string) => {
      comments.push({ body });
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  };
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 2 });
  assert.deepEqual(await recoverReviewPublications(slug, options), { ok: true, pending: 0 });
  assert.deepEqual(comments.map(comment => parseReviewPublicationBody(comment.body)?.attempt), attempts);
});

test('publication recovery retains the native attempt identity (TASK-2870.02)', async () => {
  const store = publicationStore();
  const loaded = await store.load();
  const attempted = { ...publication, attempt: 'native-run-recovery' };
  await store.save({ ...loaded.mission, review: { ...loaded.mission.review!, reviewEvents: [
    { ...loaded.mission.review!.reviewEvents[0]!, followUpReference: reviewPublicationReference(attempted) },
  ] } }, loaded.version);
  const bodies: string[] = [];

  assert.deepEqual(await recoverReviewPublications(slug, {
    ...postingOptions(store, []),
    postCommentFn: (_branch, _token, body) => {
      bodies.push(body);
      return { ok: true as const, data: null, status: 201, statusCode: 201, stderr: null, error: null };
    },
  }), { ok: true, pending: 1 });
  assert.equal(parseReviewPublicationBody(bodies[0]!)?.attempt, 'native-run-recovery');
  assert.equal(parseReviewPublication(store.mission().review!.reviewEvents[0]!.followUpReference)?.attempt, 'native-run-recovery');
});

test('repeated local persistence keeps one event for the publication identity (PX-0054.02)', async () => {
  const store = publicationStore();
  const before = store.mission().review!.reviewEvents.length;
  for (const state of ['pending', 'failed'] as const) {
    const result = await createEvent(slug, 'reviewer_findings', {
      content: `retry ${state}`,
      round: publication.round,
      phase: 'reviewing',
      actor: publication.actor,
      followUpReference: reviewPublicationReference(publication, state, state === 'failed' ? 'rejected' : null),
    }, {
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/controlled-review-worktree' }),
      missionStore: store,
      log: () => {},
      error: () => {},
    });
    assert.equal(result.ok, true);
  }
  assert.equal(store.mission().review!.reviewEvents.length, before, 'the publication key is the local idempotency key');
});

test('a reviewer’s findings are appended once across two concurrent Mission writes (PX-0095.11)', async () => {
  const store = compareAndSwapPublicationStore();
  const sibling = { ...publication, actor: 'claude' };
  let concurrentWrites = 0;
  const racingStore = {
    ...store,
    async save(next: Parameters<typeof store.save>[0], version: Parameters<typeof store.save>[1]) {
      if (concurrentWrites < 2) {
        const latest = await store.load();
        const review = latest.mission.review!;
        const event = { ...review.reviewEvents[0]!, position: review.reviewEvents.length,
          followUpReference: reviewPublicationReference({ ...publication, attempt: `first-reviewer-${++concurrentWrites}` }) };
        await store.save({ ...latest.mission, review: { ...review, reviewEvents: [...review.reviewEvents, event] } }, latest.version);
      }
      return await store.save(next, version);
    },
  };
  const spec = { content: '## F1: Independent findings', round: sibling.round, phase: 'reviewing' as const,
    actor: sibling.actor, followUpReference: reviewPublicationReference(sibling) };
  const options = postingOptions(racingStore, []);

  assert.equal((await createEvent(slug, 'reviewer_findings', spec, options)).ok, true);
  assert.equal((await createEvent(slug, 'reviewer_findings', spec, options)).ok, true);
  const events = store.mission().review!.reviewEvents;
  assert.equal(events.length, 4, 'both concurrent writes and the original event are retained');
  assert.deepEqual(events.filter(row => row.actor === sibling.actor).map(row => row.position), [3]);
});
