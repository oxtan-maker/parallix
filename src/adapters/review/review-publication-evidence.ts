/**
 * Delivery evidence scan for review publications. A structured publication
 * trailer settles an obligation only with positive surface, author, and —
 * for formal reviews — commit-attachment and state evidence matched to the
 * obligation. Partial or unrecognized records are reported as unverifiable
 * rather than an absence; a known mismatch stays non-evidence.
 */

import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { resolveForgejoSettings } from '../forgejo/forgejo-auth.js';
import { getComments } from './review-adapter.js';
import { providerReviewOutcome } from './review-provider-observations.js';
import {
  parseReviewPublicationBody,
  type ReviewPublicationIdentity,
  type ReviewPublicationProvenance,
} from './review-publication.js';

export type ReviewCommentsFn = (_branch: string, _token: string, _options?: { rootDir?: string; configuration?: ParallixConfiguration }) => Promise<unknown[] | null>;

/** The implementer publication policy permits the repository owner as fallback. */
export function implementerCommentAccounts(publication: ReviewPublicationIdentity | undefined, options: {
  rootDir: string; configuration?: ParallixConfiguration;
}): readonly string[] | undefined {
  if (publication?.target !== 'comment' || (publication.eventType !== 'implementer_round_summary'
    && publication.eventType !== 'implementer_disposition')) { return undefined; }
  const owner = resolveForgejoSettings(options.rootDir, options.configuration).repo.split('/')[0] || 'human';
  return [...new Set([publication.actor, owner])];
}

function commentBody(comment: unknown): string {
  return comment && typeof comment === 'object' && typeof (comment as { body?: unknown }).body === 'string'
    ? (comment as { body: string }).body : '';
}

/**
 * Provider discussions interleave inline review comments with the top-level
 * surfaces the publication transports post. A typed record proves its surface
 * only when its kind names a transport the obligation can serve;
 * a record without a kind cannot positively prove its surface and is
 * reported as unknown rather than accepted.
 */
function publicationSurface(publication: ReviewPublicationIdentity, comment: unknown): 'match' | 'mismatch' | 'unknown' {
  if (!comment || typeof comment !== 'object') { return 'mismatch'; }
  const kind = (comment as { kind?: unknown }).kind;
  if (typeof kind !== 'string') { return 'unknown'; }
  return kind === (publication.target === 'review' ? 'review' : 'issue-comment') ? 'match' : 'mismatch';
}

function publicationAuthor(comment: unknown, providerUser?: string, implementerAccounts?: readonly string[]): 'match' | 'mismatch' | 'unknown' {
  const user = (comment as { user?: unknown }).user;
  if (typeof user !== 'string' || !user.trim() || user === '?') { return 'unknown'; }
  // An unrecognized implementer account may represent a previous acceptance
  // whose author cannot be verified with current repository settings.
  if (implementerAccounts) { return implementerAccounts.includes(user) ? 'match' : 'unknown'; }
  return !providerUser || user === providerUser ? 'match' : 'mismatch';
}

/** Forgejo review state recorded for each normalized publication verdict. */
export const FORGEJO_REVIEW_STATE_BY_VERDICT: Readonly<Record<string, string>> = {
  approve: 'APPROVED', 'request-changes': 'REQUEST_CHANGES', comment: 'COMMENT',
};
const RECOGNIZED_REVIEW_STATES = new Set([...Object.values(FORGEJO_REVIEW_STATE_BY_VERDICT), 'CHANGES_REQUESTED']);

function publicationIdentityMatches(provenance: ReviewPublicationProvenance, identity: ReviewPublicationIdentity): boolean {
  return provenance.slug === identity.slug && provenance.round === identity.round
    && provenance.actor === identity.actor && provenance.revision === identity.revision
    && provenance.attempt === identity.attempt && provenance.eventType === identity.eventType;
}

/**
 * Delivery evidence is the structured publication trailer with positive
 * surface, author, and — for reviews — commit-attachment and state evidence,
 * all matched to the obligation. A partial or unrecognized record is reported
 * as unverifiable rather than an absence; a known mismatch stays non-evidence.
 */
/**
 * Verdict for a review-surface candidate: the provider commit must be attached
 * to the matched trailer revision, and the normalized state must be recognized
 * before it can confirm or refute the durable verdict.
 */
function reviewEvidenceVerdict(comment: unknown, revision: string, expectedReviewState?: string): string {
  const commitId = (comment as { commitId?: unknown }).commitId;
  if (typeof commitId !== 'string' || !commitId.trim()) { return 'unverified-commit'; }
  if (commitId !== revision) { return 'mismatch'; }
  if (!expectedReviewState) { return 'match'; }
  const state = (comment as { state?: unknown }).state;
  const normalized = typeof state === 'string' ? providerReviewOutcome(state.trim().toUpperCase()) : null;
  if (!normalized) { return 'unverified-state'; }
  if (!RECOGNIZED_REVIEW_STATES.has(normalized)) { return 'unrecognized-state'; }
  return normalized === expectedReviewState ? 'match' : 'mismatch';
}

/**
 * An outcome mirror that cannot verify the durable verdict from its leading
 * verdict line: a missing line (an edited comment) or a contradicting one.
 */
function mirroredVerdictUnverified(body: string, expectedVerdict?: string): boolean {
  if (!expectedVerdict) { return false; }
  const mirrored = /^Verdict: (\S+)/.exec(body);
  return !mirrored || mirrored[1] !== expectedVerdict;
}

export async function existingPublication(
  branch: string,
  token: string,
  publications: readonly ReviewPublicationIdentity[],
  getCommentsFn: ReviewCommentsFn | undefined,
  options: { rootDir: string; configuration?: ParallixConfiguration; expectedReviewState?: string; providerUser?: string;
    expectedVerdict?: string; implementerAccounts?: readonly string[] },
): Promise<boolean | null | 'unverified-outcome' | 'unverified-evidence'> {
  const comments = await (getCommentsFn ?? getComments)(branch, token, options);
  if (!Array.isArray(comments)) { return null; }
  let unverifiedOutcome = false;
  let unverifiedEvidence = false;
  const found = publications.some(publication => comments.some(comment => {
    const body = commentBody(comment);
    if (!body) { return false; }
    const provenance = parseReviewPublicationBody(body);
    if (!provenance || !publicationIdentityMatches(provenance, publication)) { return false; }
    const surface = publicationSurface(publication, comment);
    if (surface === 'mismatch') { return false; }
    if (surface === 'unknown') { unverifiedEvidence = true; return false; }
    const author = publicationAuthor(comment, options.providerUser, options.implementerAccounts);
    if (author === 'mismatch') { return false; }
    if (author === 'unknown') { unverifiedEvidence = true; return false; }
    if (publication.target === 'review') {
      const verdict = reviewEvidenceVerdict(comment, provenance.revision, options.expectedReviewState);
      if (verdict === 'unverified-commit') { unverifiedEvidence = true; return false; }
      if (verdict === 'unverified-state' || verdict === 'unrecognized-state') { unverifiedOutcome = true; return false; }
      return verdict === 'match';
    }
    // A comment mirror carries its verdict as its leading line; without a
    // matching line the record cannot verify the durable verdict it settles.
    if (mirroredVerdictUnverified(body, options.expectedVerdict)) { unverifiedOutcome = true; return false; }
    return true;
  }));
  if (found) { return true; }
  if (unverifiedEvidence) { return 'unverified-evidence'; }
  return unverifiedOutcome ? 'unverified-outcome' : false;
}
