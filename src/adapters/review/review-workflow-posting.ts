/**
 * Workflow comment and review publication. Mission decisions remain with
 * the review round owner; provider authorship selects the transport only.
 */

import * as fmt from '../../application/presentation/cli-format.js';
import { randomUUID } from 'node:crypto';
import { missionBranchName } from '../filesystem/mission-utils.js';
import { readReviewState, writeReviewState, resolveReviewIdentity } from './review-state.js';
import { missionId } from '../../domain/mission.js';
import type { MissionStore } from '../../application/domain-ports.js';
import { readToken, postComment, postReview, getPrAuthor } from './review-adapter.js';
import { existingPublication, implementerCommentAccounts, FORGEJO_REVIEW_STATE_BY_VERDICT, type ReviewCommentsFn } from './review-publication-evidence.js';
import { recordApproval } from './review-round.js';
import type { MissionLifecycleService } from '../../application/mission-lifecycle-service.js';
import { buildMetadataFooter, type ReviewStateReader } from './review-artifact-files.js';
import type { CreateEventFn } from './review-events.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { LiveMissionExecutionContext } from '../../application/ports/mission-execution-context.js';
import {
  claimReviewPublication,
  governReviewPublication,
  markReviewPublication,
  parseReviewPublication,
  reviewPublicationBody,
  reviewPublicationKey,
  reviewPublicationsCompleted,
  settleAcceptedReviewPublications,
  type ReviewPublicationIdentity,
} from './review-publication.js';

type PublicationPostingOptions = {
  publication?: ReviewPublicationIdentity;
  /** Existing claim for compound operations such as approval withdrawal. */
  publicationClaim?: string;
  publicationStoredBody?: boolean;
  getCommentsFn?: ReviewCommentsFn;
};

async function recordPublicationResult(
  slug: string,
  publication: ReviewPublicationIdentity | undefined,
  missionStore: MissionStore | null | undefined,
  ok: boolean,
  error: string | null = null,
  claimToken?: string,
  retainClaim = false,
): Promise<boolean> {
  if (!publication || !missionStore) { return true; }
  return markReviewPublication(missionStore, slug, reviewPublicationKey(publication), ok ? 'completed' : 'failed', error, claimToken, retainClaim);
}

const CLAIM_CHANGED_ERROR = 'Review publication claim changed before its durable result could be recorded.';

type PublicationResult = { ok: boolean; error?: string; claimBusy?: true };
type PreparedPublication =
  | { ok: true; body: string; published: boolean; publication?: ReviewPublicationIdentity; claimToken?: string }
  | { ok: false; error: string; claimBusy?: true };

async function failedPreparation(
  slug: string,
  publication: ReviewPublicationIdentity,
  missionStore: MissionStore | null | undefined,
  error: string,
  claimToken?: string,
  retainClaim = false,
): Promise<PreparedPublication> {
  const recorded = await recordPublicationResult(slug, publication, missionStore, false, error, claimToken, retainClaim);
  return { ok: false, error: recorded ? error : `${error} ${CLAIM_CHANGED_ERROR}` };
}

async function completedPreparation(
  slug: string,
  publication: ReviewPublicationIdentity,
  missionStore: MissionStore | null | undefined,
  body: string,
  claimToken?: string,
): Promise<PreparedPublication> {
  const recorded = await recordPublicationResult(slug, publication, missionStore, true, null, claimToken);
  return recorded
    ? { ok: true, body, published: true, publication }
    : { ok: false, error: CLAIM_CHANGED_ERROR };
}

/**
 * Settle a provider-accepted publication without another provider post. Every
 * durable row sharing the governed key settles together: an expired predecessor
 * claim is taken over, while a live or concurrently replaced claim refuses
 * takeover and remains untouched.
 */
async function settleAcceptedPublication(
  slug: string,
  publication: ReviewPublicationIdentity,
  missionStore: MissionStore | null | undefined,
  body: string,
  publicationClaim?: string,
  expectedVerdict?: string,
): Promise<PreparedPublication> {
  if (!missionStore || publicationClaim) {
    return completedPreparation(slug, publication, missionStore, body, publicationClaim);
  }
  const settled = await settleAcceptedReviewPublications(missionStore, slug, publication, undefined, expectedVerdict);
  if (settled === 'busy') { return { ok: false, error: CLAIM_CHANGED_ERROR }; }
  if (settled === 'missing') { return { ok: false, error: 'Durable review publication obligation disappeared before provider delivery.' }; }
  return { ok: true, body, published: true, publication };
}

type PreparePublicationOptions = {
  missionStore?: MissionStore | null; getCommentsFn?: ReviewCommentsFn; rootDir: string;
  configuration?: ParallixConfiguration; publicationClaim?: string; expectedReviewState?: string; providerUser?: string;
  callerOutcome?: string; expectedVerdict?: string; implementerAccounts?: readonly string[];
};

/** Scan for accepted delivery evidence, refusing an unreadable or unverifiable discussion. */
async function acceptedEvidencePreparation(
  slug: string,
  branch: string,
  token: string,
  identities: readonly ReviewPublicationIdentity[],
  governed: ReviewPublicationIdentity,
  options: PreparePublicationOptions,
  claimToken?: string,
  retainClaim = false,
  unreadableError = 'Could not read existing PR discussion; refusing a publication that could duplicate an accepted event.',
): Promise<PreparedPublication | boolean> {
  const found = await existingPublication(branch, token, identities, options.getCommentsFn,
    { rootDir: options.rootDir, configuration: options.configuration, expectedReviewState: options.expectedReviewState,
      providerUser: options.providerUser, expectedVerdict: options.expectedVerdict, implementerAccounts: options.implementerAccounts });
  if (found === null) {
    return failedPreparation(slug, governed, options.missionStore, unreadableError, claimToken, retainClaim);
  }
  const unverifiable = {
    'unverified-outcome': 'Could not verify the recorded review outcome of a matching publication; refusing to settle or duplicate it.',
    'unverified-evidence': 'Could not verify the author or surface of a matching publication; refusing to settle or duplicate it.',
  } as const;
  if (found === 'unverified-outcome' || found === 'unverified-evidence') {
    // A replay that observes incomplete evidence for an already completed
    // obligation preserves the durable completion: continue as absence so
    // claim reports completed without a failed write or a duplicate post.
    if (!retainClaim && options.missionStore
      && await reviewPublicationsCompleted(options.missionStore, slug, governed, options.expectedVerdict)) {
      return false;
    }
    return failedPreparation(slug, governed, options.missionStore, unverifiable[found], claimToken, retainClaim);
  }
  return found;
}

/**
 * Bind the caller's outcome to the resolved durable verdict of the governed
 * obligation: a conflict refuses, and the stored verdict revalidates the
 * evidence scan and the settlement for every row of the key group.
 */
async function bindVerdictExpectation(
  missionStore: MissionStore,
  slug: string,
  governed: ReviewPublicationIdentity,
  callerOutcome: string | undefined,
): Promise<{ ok: true; expectedVerdict?: string } | { ok: false; error: string }> {
  const storedVerdict = await storedFormalVerdict(missionStore, slug, governed);
  if (storedVerdict && callerOutcome && storedVerdict !== callerOutcome) {
    return { ok: false, error: `Stored review verdict "${storedVerdict}" conflicts with the caller outcome "${callerOutcome}".` };
  }
  return { ok: true, expectedVerdict: storedVerdict ?? undefined };
}

async function preparePublication(
  slug: string,
  branch: string,
  token: string,
  body: string,
  publication: ReviewPublicationIdentity | undefined,
  options: PreparePublicationOptions,
): Promise<PreparedPublication> {
  if (!publication) { return { ok: true, body, published: false }; }
  let governed = publication;
  let expectedVerdict: string | undefined;
  if (options.missionStore) {
    const binding = await governReviewPublication(options.missionStore, slug, publication);
    if (!binding.ok) { return { ok: false, error: binding.error }; }
    governed = binding.identity;
    // Accepted evidence settles the obligation it belongs to: the verdict
    // binds to the resolved durable obligation, so a caller outcome
    // conflicting with the stored verdict is refused before any settlement
    // or delivery, and the stored verdict revalidates every scan and
    // settlement row of the governed key group.
    const bound = await bindVerdictExpectation(options.missionStore, slug, governed, options.callerOutcome);
    if (!bound.ok) { return { ok: false, error: bound.error }; }
    expectedVerdict = bound.expectedVerdict;
  }
  const scanOptions = expectedVerdict ? { ...options, expectedVerdict } : options;
  const tagged = reviewPublicationBody(body, governed);
  const identities = [publication, governed];
  const found = await acceptedEvidencePreparation(slug, branch, token, identities, governed, scanOptions, options.publicationClaim);
  if (typeof found !== 'boolean') { return found; }
  if (found) {
    return settleAcceptedPublication(slug, governed, options.missionStore, tagged, options.publicationClaim, expectedVerdict);
  }
  if (!options.missionStore) { return { ok: true, body: tagged, published: false, publication: governed }; }
  const claimToken = options.publicationClaim ?? randomUUID();
  // The claim scopes to the selected obligation: a completed sibling of a
  // different verdict is another obligation, never this delivery's success.
  const claim = await claimReviewPublication(options.missionStore, slug, governed, claimToken,
    undefined, expectedVerdict);
  if (claim === 'completed') {
    return { ok: true, body: tagged, published: true, publication: governed };
  }
  if (claim === 'busy') {
    return { ok: false, error: 'Review publication is already in progress.', claimBusy: true };
  }
  if (claim === 'missing') { return { ok: false, error: 'Durable review publication obligation disappeared before provider delivery.' }; }
  // A failed predecessor may have been accepted by the provider before its
  // acknowledgement was lost. Re-read after claim acquisition so a waiter
  // that observed the earlier empty discussion cannot replay that mutation.
  const reconciled = await acceptedEvidencePreparation(slug, branch, token, identities, governed, scanOptions,
    claimToken, true, 'Could not recheck PR discussion after acquiring the publication claim.');
  if (typeof reconciled !== 'boolean') { return reconciled; }
  if (reconciled) {
    return completedPreparation(slug, governed, options.missionStore, tagged, claimToken);
  }
  return { ok: true, body: tagged, published: false, publication: governed, claimToken };
}

async function runProviderPublication(
  slug: string,
  publication: ReviewPublicationIdentity | undefined,
  missionStore: MissionStore | null | undefined,
  operation: () => ReturnType<typeof postComment>,
  failure: (_result: ReturnType<typeof postComment>) => string,
  claimToken?: string,
): Promise<{ ok: boolean; error?: string }> {
  let result: ReturnType<typeof postComment>;
  try { result = operation(); }
  catch (postError) {
    const error = postError instanceof Error ? postError.message : String(postError);
    const recorded = await recordPublicationResult(slug, publication, missionStore, false, error, claimToken, true);
    return { ok: false, error: recorded ? error : `${error} ${CLAIM_CHANGED_ERROR}` };
  }
  if (!result.ok) {
    const error = failure(result);
    const recorded = await recordPublicationResult(slug, publication, missionStore, false, error, claimToken);
    return { ok: false, error: recorded ? error : `${error} ${CLAIM_CHANGED_ERROR}` };
  }
  const recorded = await recordPublicationResult(slug, publication, missionStore, true, null, claimToken);
  return recorded ? { ok: true } : { ok: false, error: CLAIM_CHANGED_ERROR };
}

export async function postWorkflowComment(
  slug: string,
  message: string,
  options: {
    log?: (_msg: string) => void;
    error?: (_msg: string) => void;
    readTokenFn?: (_user: string, _opts: { rootDir?: string; configuration?: ParallixConfiguration }) => string | null;
    postCommentFn?: typeof postComment;
    buildMetadataFooterFn?: (_s: string, _r?: string, _store?: MissionStore | null) => string | Promise<string>;
    readReviewStateFn?: ReviewStateReader;
    executionContext: LiveMissionExecutionContext;
    reviewIdentity?: string;
    forgejoUser?: string;
    missionStore?: MissionStore | null;
    configuration?: ParallixConfiguration;
    callerOutcome?: string;
  } & PublicationPostingOptions
): Promise<PublicationResult> {
  const { log, error, readTokenFn, postCommentFn, buildMetadataFooterFn, readReviewStateFn } = postWorkflowCommentBindings(options);
  const rootDir = options.executionContext.missionWorktree;
  const branch = missionBranchName(slug, rootDir);
  const settings = { rootDir, configuration: options.configuration };
  const implementerAccounts = implementerCommentAccounts(options.publication, settings);
  const reviewIdentity = implementerAccounts?.[0] || await resolveCommentIdentity(options, slug, rootDir, readReviewStateFn);
  const preferredToken = readTokenFn(reviewIdentity, settings);
  const providerUser = (!preferredToken && implementerAccounts?.[1]) || reviewIdentity;
  const token = providerUser === reviewIdentity ? preferredToken : readTokenFn(providerUser, settings);
  if (!token) {
    const diagnostic = implementerAccounts
      ? `No Forgejo token found for implementer "${reviewIdentity}" or repository publication account "${providerUser}". Configure either token with px setup-review and retry.`
      : `No Forgejo token found for user "${reviewIdentity}". Cannot post comment.`;
    error(fmt.status('FAIL', diagnostic));
    if (implementerAccounts) { await recordPublicationResult(slug, options.publication, options.missionStore, false, diagnostic); }
    return { ok: false, error: diagnostic };
  }

  const storedBody = options.publicationStoredBody ? message
    : message + await Promise.resolve(buildMetadataFooterFn(slug, rootDir, options.missionStore ?? null));
  const prepared = await preparePublication(slug, branch, token, storedBody, options.publication,
    { missionStore: options.missionStore, getCommentsFn: options.getCommentsFn, rootDir,
      configuration: options.configuration, publicationClaim: options.publicationClaim, providerUser, implementerAccounts,
      callerOutcome: options.callerOutcome });
  if (!prepared.ok) { error(fmt.status('FAIL', prepared.error)); return prepared; }
  if (prepared.published) { return { ok: true }; }
  log(fmt.status('INFO', `Posting PR comment on ${branch} as ${providerUser}...`));
  const posted = await runProviderPublication(slug, prepared.publication, options.missionStore,
    () => postCommentFn(branch, token, prepared.body, { forgejoUser: providerUser, reviewIdentity: providerUser, rootDir, configuration: options.configuration }),
    result => implementerAccounts
      ? `Forgejo comment as ${providerUser} failed: ${describeProviderFailure(result)}. Check PR access and retry.`
      : providerError(result) || 'API error', prepared.claimToken);
  if (!posted.ok) { error(fmt.status('FAIL', `Could not post comment: ${posted.error}`)); return posted; }
  log(fmt.status('PASS', `Comment posted on PR for ${branch}.`));
  return { ok: true };
}

async function resolveCommentIdentity(options: { reviewIdentity?: string; forgejoUser?: string },
  slug: string, rootDir: string, readReviewStateFn: ReviewStateReader) {
  return options.reviewIdentity || options.forgejoUser
    || (await resolveReviewIdentity(slug, rootDir, { readReviewStateFn })).commentIdentityUser || 'human';
}

function describeProviderFailure(result: unknown): string {
  if (!result || typeof result !== 'object') { return 'API error'; }
  const r = result as Record<string, unknown>;
  const httpStatus = providerHttpStatus(r);
  const body = providerFailureBody(r);
  const parts: string[] = [];
  if (httpStatus !== null) { parts.push(String(httpStatus)); }
  if (body) { parts.push(body); }
  if (parts.length) { return parts.join(' '); }
  return (r.error as string) || (r.raw as string) || 'API error';
}

/**
 * Submit a review outcome to the provider.
 */
export async function postWorkflowReview(
  slug: string,
  outcome: string,
  message: string,
  options: {
    log?: (_msg: string) => void;
    error?: (_msg: string) => void;
    readTokenFn?: (_user: string, _opts: { rootDir?: string; configuration?: ParallixConfiguration }) => string | null;
    postReviewFn?: typeof postReview;
    postCommentFn?: typeof postComment;
    buildMetadataFooterFn?: (_s: string, _r?: string, _store?: MissionStore | null) => string | Promise<string>;
    readReviewStateFn?: ReviewStateReader;
    executionContext: LiveMissionExecutionContext;
    revision?: string;
    expectedRevisions?: readonly string[];
    reviewIdentity?: string;
    forgejoUser?: string;
    getPrAuthorFn?: typeof getPrAuthor;
    writeReviewStateFn?: typeof writeReviewState;
    createEventFn?: CreateEventFn;
    missionStore?: MissionStore | null;
    lifecycleService?: Pick<MissionLifecycleService, 'transition'> | null;
    recordApprovalFn?: typeof recordApproval;
    configuration?: ParallixConfiguration;
  } & PublicationPostingOptions
): Promise<PublicationResult & { skipped?: boolean; reason?: string; prAuthor?: unknown }> {
  const { log, error, readTokenFn, postReviewFn, buildMetadataFooterFn, readReviewStateFn } = postWorkflowReviewBindings(options);
  const worktree = options.executionContext.missionWorktree;
  const branch = missionBranchName(slug, worktree);
  const identityResolved = options.reviewIdentity
    || options.forgejoUser
    || (await resolveReviewIdentity(slug, worktree, { readReviewStateFn: readReviewStateFn })).identityUser
    || 'human';
  const reviewIdentity = identityResolved;
  const missionStore = options.missionStore ?? null;
  const token = readTokenFn(reviewIdentity, { rootDir: worktree, configuration: options.configuration });
  if (!token) {
    error(fmt.status('FAIL', `No Forgejo token found for user "${reviewIdentity}". Cannot submit review.`));
    return { ok: false };
  }

  const getPrAuthorFn = options.getPrAuthorFn || getPrAuthor;
  const prAuthor = providerPrAuthor(getPrAuthorFn, branch, token, reviewIdentity, worktree, options.configuration);
  if (prAuthor && prAuthor === reviewIdentity) {
    // Provider authorship controls only the transport. The Mission's current
    // reviewer policy owns verdict authority, including after reassignment.
    const mirrored = await postWorkflowComment(slug, `Verdict: ${outcome}\n\n${message}`, {
      ...options,
      reviewIdentity,
      callerOutcome: outcome,
      ...(options.publication ? { publication: { ...options.publication, target: 'comment' } } : {}),
    });
    return { ...mirrored, skipped: true, reason: 'self-author', prAuthor };
  }

  return postPreparedWorkflowReview(slug, outcome, message, {
    options, missionStore, branch, token, reviewIdentity, worktree,
    postReviewFn, buildMetadataFooterFn, log, error,
  });
}

/** The durable verdict recorded for a formal publication obligation, if any. */
async function storedFormalVerdict(
  missionStore: MissionStore,
  slug: string,
  publication: ReviewPublicationIdentity,
): Promise<string | null> {
  const loaded = await missionStore.load(missionId(slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) { return null; }
  const key = reviewPublicationKey(publication);
  const event = loaded.mission.review.reviewEvents.find(candidate => {
    const row = parseReviewPublication(candidate.followUpReference);
    // The verdict binds to the selected obligation still pending delivery:
    // the key omits the transport target, so a sibling row of the other
    // transport never shadows it, and completed rows are other obligations
    // settled in their own time.
    return row?.key === key && row.target === publication.target && row.state !== 'completed';
  });
  return event?.verdict ?? null;
}

async function postPreparedWorkflowReview(
  slug: string,
  outcome: string,
  message: string,
  context: {
    options: NonNullable<Parameters<typeof postWorkflowReview>[3]>;
    missionStore: MissionStore | null; branch: string; token: string; reviewIdentity: string; worktree: string;
    postReviewFn: typeof postReview; buildMetadataFooterFn: NonNullable<Parameters<typeof postWorkflowReview>[3]['buildMetadataFooterFn']>;
    log: (_message: string) => void; error: (_message: string) => void;
  },
): Promise<PublicationResult> {
  const { options, missionStore, branch, token, reviewIdentity, worktree, postReviewFn, buildMetadataFooterFn, log, error } = context;
  const storedBody = options.publicationStoredBody ? message
    : message + await Promise.resolve(buildMetadataFooterFn(slug, worktree, missionStore));
  const prepared = await preparePublication(slug, branch, token, storedBody, options.publication,
    { missionStore, getCommentsFn: options.getCommentsFn, rootDir: worktree,
      configuration: options.configuration, publicationClaim: options.publicationClaim,
      expectedReviewState: FORGEJO_REVIEW_STATE_BY_VERDICT[outcome], providerUser: reviewIdentity,
      callerOutcome: outcome });
  if (!prepared.ok || prepared.published) { return prepared.ok ? { ok: true } : prepared; }
  log(fmt.status('INFO', `Submitting review outcome "${outcome}" on ${branch} as ${reviewIdentity}...`));
  // A publication obligation is delivered only against the commit its trailer
  // names. The governed revision is the guard constraint and the caller's
  // expected revisions stay an independent constraint: a caller allowlist that
  // does not cover the governed revision conflicts and refuses before any
  // POST, never widening the guard into an any-of list.
  const governedRevision = prepared.publication?.revision;
  const callerRevisions = options.expectedRevisions;
  if (governedRevision && callerRevisions && !callerRevisions.includes(governedRevision)) {
    const conflict = `Publication revision ${governedRevision} conflicts with the caller's expected revisions (${callerRevisions.join(', ')}); refusing delivery.`;
    error(fmt.status('FAIL', conflict));
    return failedPreparation(slug, prepared.publication!, missionStore, conflict, prepared.claimToken);
  }
  const posted = await runProviderPublication(slug, prepared.publication, missionStore,
    () => postReviewFn(branch, token, outcome, prepared.body, {
      forgejoUser: reviewIdentity, reviewIdentity, rootDir: worktree, configuration: options.configuration,
      expectedRevisions: governedRevision ? [governedRevision] : callerRevisions,
    }),
    describeProviderFailure, prepared.claimToken);
  if (!posted.ok) { error(fmt.status('FAIL', `Could not submit review: ${posted.error}`)); return posted; }
  log(fmt.status('PASS', `Review outcome "${outcome}" posted on PR for ${branch}.`));
  return { ok: true };
}
function providerPrAuthor(
  getPrAuthorFn: typeof getPrAuthor,
  branch: string,
  token: string,
  reviewIdentity: string,
  worktree: string,
  configuration?: ParallixConfiguration,
): ReturnType<typeof getPrAuthor> {
  try {
    return getPrAuthorFn(branch, token, { forgejoUser: reviewIdentity, reviewIdentity, rootDir: worktree, configuration });
  } catch {
    return null;
  }
}

function providerError(result: ReturnType<typeof postComment>): string | null | undefined { return 'error' in result ? result.error : undefined; }

function postWorkflowCommentBindings(options: NonNullable<Parameters<typeof postWorkflowComment>[2]>) {
  const log = options.log || fmt.log.plain;
  const error = options.error || fmt.log.plainError;
  const readTokenFn = options.readTokenFn || readToken;
  const postCommentFn = options.postCommentFn || postComment;
  const buildMetadataFooterFn = options.buildMetadataFooterFn || buildMetadataFooter;
  const readReviewStateFn = options.readReviewStateFn || readReviewState;
  return { log, error, readTokenFn, postCommentFn, buildMetadataFooterFn, readReviewStateFn };
}

function postWorkflowReviewBindings(options: NonNullable<Parameters<typeof postWorkflowReview>[3]>) {
  const log = options.log || fmt.log.plain;
  const error = options.error || fmt.log.plainError;
  const readTokenFn = options.readTokenFn || readToken;
  const postReviewFn = options.postReviewFn || postReview;
  const buildMetadataFooterFn = options.buildMetadataFooterFn || buildMetadataFooter;
  const readReviewStateFn = options.readReviewStateFn || readReviewState;
  return { log, error, readTokenFn, postReviewFn, buildMetadataFooterFn, readReviewStateFn };
}

function providerHttpStatus(r: Record<string, unknown>) {
  const httpStatus = (r.statusCode !== null && Number(r.statusCode) > 0)
    ? r.statusCode
    : (r.status !== null && Number(r.status) >= 100 ? r.status : null);
  return httpStatus;
}

function providerFailureBody(r: Record<string, unknown>): string | null {
  let body: string | null = null;
  if (r.data && typeof r.data === 'object') {
    body = (r.data as { message?: string }).message || JSON.stringify(r.data);
  } else if (typeof r.data === 'string' && r.data) {
    body = r.data as string;
  }
  return body;
}
