/**
 * Shared fixtures for the review publication contract suites: one governed
 * comment obligation and the mission store and posting options around it.
 */

import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { reviewPublicationReference, type ReviewPublicationIdentity } from '../../../../src/adapters/review/review-publication.js';
import { changeRevision } from '../../../../src/domain/review.js';
import { agentFamily } from '../../../../src/domain/agents.js';

export const slug = 'task-97782';

export const publication: ReviewPublicationIdentity = {
  slug,
  round: 11,
  actor: 'custom',
  revision: 'abc123',
  eventType: 'reviewer_findings',
  target: 'comment',
};

export function publicationStore() {
  const pending = pendingReview(slug);
  const review = { ...pending, rounds: [{ ...pending.rounds[0]!, number: 11,
    subject: { ...pending.rounds[0]!.subject, revision: changeRevision('abc123') },
    reviewerPolicy: {
      revision: changeRevision('abc123'), mode: 'two-independent' as const, requiredApprovals: 2 as const,
      selected: [agentFamily('custom'), agentFamily('claude')], independentAvailable: 2,
      unavailable: [], rerouted: [], fallbackReason: null,
    } }] as typeof pending.rounds };
  return inMemoryTransitionStore(fixtureMission(slug, { review: {
    ...review,
    reviewEvents: [{
      position: 0,
      eventType: 'reviewer_findings',
      roundNumber: 11,
      phase: 'reviewing',
      actor: 'custom',
      content: '## F1: provider gap',
      disposition: null,
      verdict: null,
      itemDispositions: null,
      blockedReason: null,
      followUpReference: reviewPublicationReference(publication),
      createdAt: '2026-11-13T00:00:00.000Z',
    }],
  } }));
}

export function postingOptions(store: ReturnType<typeof publicationStore>, comments: { body: string }[]) {
  return {
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/controlled-review-worktree' }),
    missionStore: store,
    reviewIdentity: 'custom',
    readTokenFn: () => 'token',
    getCommentsFn: async () => comments,
    buildMetadataFooterFn: () => '',
    publication,
    log: () => {},
    error: () => {},
  };
}
