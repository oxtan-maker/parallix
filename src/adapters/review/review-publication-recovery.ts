/**
 * Recovery of durable review publications whose provider outcome is uncertain.
 * Superseded obligations retire without provider mutation; interrupted
 * obligations reconcile through the publication transports.
 */

import { randomUUID } from 'node:crypto';
import type { MissionStore } from '../../application/domain-ports.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { LiveMissionExecutionContext } from '../../application/ports/mission-execution-context.js';
import type { AdmissionWaitOptions } from '../../application/admission-wait.js';
import { missionId } from '../../domain/mission.js';
import { postComment, postReview, getPrAuthor } from './review-adapter.js';
import {
  claimReviewPublication,
  currentReviewPublication,
  markReviewPublication,
  parseReviewPublication,
  recoverReviewPublicationEvent,
  reviewPublicationKey,
  type ReviewPublicationIdentity,
} from './review-publication.js';
import { postWorkflowComment, postWorkflowReview } from './review-workflow-posting.js';

const CLAIM_CHANGED_ERROR = 'Review publication claim changed before its durable result could be recorded.';
type ReviewCommentsFn = Parameters<typeof postWorkflowComment>[2]['getCommentsFn'];

async function retireSupersededPublication(
  slug: string,
  identity: ReviewPublicationIdentity,
  store: MissionStore,
): Promise<boolean | null> {
  const claimToken = randomUUID();
  const claim = await claimReviewPublication(store, slug, identity, claimToken);
  if (claim === 'completed') { return true; }
  if (claim === 'busy') { return null; }
  if (claim !== 'acquired') { return false; }
  return markReviewPublication(store, slug, reviewPublicationKey(identity), 'completed', null, claimToken);
}

export async function recoverReviewPublications(
  slug: string,
  options: {
    executionContext: LiveMissionExecutionContext;
    missionStore: MissionStore;
    configuration?: ParallixConfiguration;
    readTokenFn?: Parameters<typeof postWorkflowComment>[2]['readTokenFn'];
    getCommentsFn?: ReviewCommentsFn;
    postCommentFn?: typeof postComment;
    postReviewFn?: typeof postReview;
    getPrAuthorFn?: typeof getPrAuthor;
    claimWait?: Pick<AdmissionWaitOptions, 'now' | 'pause' | 'signal'>;
    log?: (_message: string) => void;
    error?: (_message: string) => void;
  },
): Promise<{ ok: boolean; pending: number }> {
  const loaded = await options.missionStore.load(missionId(slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) { return { ok: true, pending: 0 }; }
  const pending = loaded.mission.review.reviewEvents.filter(event => {
    const publication = parseReviewPublication(event.followUpReference);
    return publication && publication.eventType !== 'blocked_publication' && publication.state !== 'completed';
  });
  for (const event of pending) {
    const publication = parseReviewPublication(event.followUpReference)!;
    const settled = await recoverReviewPublicationEvent(options.missionStore, slug, event.position, publication,
      async ({ event, publication, round }) => {
        const identity: ReviewPublicationIdentity = {
          slug,
          round: publication.round,
          actor: publication.actor,
          revision: publication.revision,
          ...(publication.attempt ? { attempt: publication.attempt } : {}),
          eventType: publication.eventType,
          target: publication.target,
        };
        if (!currentReviewPublication(slug, publication, event, round)) {
          const retired = await retireSupersededPublication(slug, identity, options.missionStore);
          if (retired === null) { return null; }
          if (!retired) {
            options.error?.(`Could not retire superseded review publication: ${CLAIM_CHANGED_ERROR}`);
            return false;
          }
          options.log?.(`Ignoring superseded review publication for round ${publication.round}; current round is ${round.number}.`);
          return true;
        }
        const common = {
          executionContext: options.executionContext,
          missionStore: options.missionStore,
          configuration: options.configuration,
          reviewIdentity: publication.actor,
          readTokenFn: options.readTokenFn,
          getCommentsFn: options.getCommentsFn,
          publication: identity,
          publicationStoredBody: true,
          log: options.log,
          error: options.error,
        };
        const result = publication.target === 'review'
          ? await postWorkflowReview(slug, event.verdict ?? 'comment', event.content, {
            ...common,
            postReviewFn: options.postReviewFn,
            postCommentFn: options.postCommentFn,
            getPrAuthorFn: options.getPrAuthorFn,
          })
          : await postWorkflowComment(slug, event.content, { ...common, postCommentFn: options.postCommentFn });
        return result.claimBusy ? null : result.ok;
      }, { ...options.claimWait, onWaiting: () => options.log?.(`Waiting for review publication in round ${publication.round} to settle.`) });
    if (!settled) { return { ok: false, pending: pending.length }; }
  }
  return { ok: true, pending: pending.length };
}
