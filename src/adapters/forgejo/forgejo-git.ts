import { randomUUID } from 'node:crypto';
import { failureReason, recognizedFailureReason } from '../../domain/failure-reason.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { GitOptions, GitResult } from '../git/git.js';
import { git } from '../git/git.js';
import { extractSlugFromBranch, getPrimaryBranch } from '../filesystem/mission-utils.js';
import { resolveForgejoAuth, resolveForgejoUser } from './forgejo-auth.js';
import { forgejoApi } from './forgejo-api.js';
import type { ForgejoApiCall, ForgejoLogFn, ForgejoPrLookupFailure, ForgejoPullRequest } from './forgejo-types.js';
import * as fmt from '../../application/presentation/cli-format.js';
import { authenticatedReviewUrl, getPrNumber, isApiErrorResult, resolvePrBase } from './forgejo-pr.js';

/**
 * Injectable git seams for the review remote. Declaring them as ports keeps the
 * sync-merged flow testable without reaching for `Function`/`any`.
 */
export type GitRunner = (args: string[], options?: GitOptions) => GitResult;
export type ReviewRefAuthOptions = { user?: string; token?: string | null; configuration?: ParallixConfiguration };
export type PushReviewRefOptions = ReviewRefAuthOptions & {
  force?: boolean;
  forceWithLease?: boolean;
  forceWithLeaseRef?: string;
};
export type ReviewRefPush = (sourceRef: string, destinationRef: string, rootDir?: string, options?: PushReviewRefOptions) => GitResult;
export type ReviewRefFetch = (branch: string, rootDir?: string, options?: ReviewRefAuthOptions) => GitResult;
export type ReviewRefDelete = (branch: string, rootDir?: string, options?: ReviewRefAuthOptions) => GitResult;
export type CommitAncestryCheck = (commit: string, remoteRef?: string, rootDir?: string) => GitResult;
export type CommitExistenceCheck = (commit: string, rootDir?: string) => GitResult;

/**
 * @param {string} sourceRef
 * @param {string} destinationRef
 * @param {string} rootDir
 * @param {{force?: boolean, forceWithLease?: boolean, user?: string, token?: string}} [opts]
 * @returns {*}
 */
function pushReviewRef(sourceRef: string, destinationRef: string, rootDir: string = process.cwd(), options?: PushReviewRefOptions) {
  const {
    force = false,
    forceWithLease = false,
    forceWithLeaseRef,
    user,
    token
  } = options || {};
  const remote = reviewPushRemote(user, token, rootDir, options?.configuration);
  const pushArgs = /** @type {string[]} */ (['-C', rootDir, 'push', remote]);
  // An authenticated URL needs an explicit lease on the review tracking ref.
  const lease = forceWithLeaseRef ?? (forceWithLease && token ? trackedReviewLease(destinationRef, rootDir) : undefined);
  if (forceWithLease) {
    pushArgs.push(lease ? `--force-with-lease=${lease}` : '--force-with-lease');
  } else if (force) {
    pushArgs.push('--force');
  }
  pushArgs.push(`${sourceRef}:${destinationRef}`);
  let result = pushWithReviewTracking(pushArgs, remote, sourceRef, destinationRef, rootDir);
  if (result.status !== 0 && forceWithLease) {
    result = annotateLeaseFailure(result, destinationRef, lease, rootDir, remote);
  }
  writeReviewPushOutput({
    ...result,
    stdout: withoutPushToken(result.stdout, token),
    stderr: withoutPushToken(result.stderr, token)
  });
  return result;
}

const REVIEW_TRACKING_PREFIX = 'refs/remotes/review/';

/** Give the URL a fetch mapping for this invocation. Git updates tracking refs
 * from the receive-pack result inside the push's existing mutation admission. */
function pushWithReviewTracking(args: string[], remote: string, source: string, destination: string, rootDir: string): GitResult {
  const stdio: GitOptions['stdio'] = ['ignore', 'pipe', 'pipe'];
  if (remote === 'review' || (destination && !source.replace(/^\+/, ''))) { return git(args, { stdio }); }
  const symbolic = symbolicReviewTrackingRefs(destination, rootDir);
  const scratch = symbolic.length ? `refs/parallix/review-push/${randomUUID()}/` : '';
  // Git's native tracking update dereferences symrefs. Capture those updates
  // under private refs so the published SHA can replace the symref itself safely.
  const mappings = symbolic.map(branch => `+refs/heads/${branch}:${scratch}${branch}`);
  mappings.push(`+refs/heads/*:${REVIEW_TRACKING_PREFIX}*`);
  const configArgs = mappings.flatMap(mapping => ['-c', `remote.${remote}.fetch=${mapping}`]);
  try {
    return git([...configArgs, ...args], { stdio });
  } finally {
    for (const branch of symbolic) { finishSymbolicReviewTracking(branch, scratch, rootDir); }
  }
}

function symbolicReviewTrackingRefs(destination: string, rootDir: string): string[] {
  if (!destination || destination.includes('*')) {
    const listing = git(['-C', rootDir, 'for-each-ref', '--format=%(if)%(symref)%(then)%(refname)%(end)', REVIEW_TRACKING_PREFIX]);
    return listing.stdout.split('\n').filter(ref => ref.startsWith(REVIEW_TRACKING_PREFIX))
      .map(ref => ref.slice(REVIEW_TRACKING_PREFIX.length));
  }
  if (destination.startsWith('refs/') && !destination.startsWith('refs/heads/')) { return []; }
  const candidates = destination.startsWith('heads/')
    ? [destination, destination.slice('heads/'.length)]
    : [destination.replace(/^refs\/heads\//, '')];
  return candidates.filter(branch =>
    git(['-C', rootDir, 'symbolic-ref', '--quiet', `${REVIEW_TRACKING_PREFIX}${branch}`]).status === 0);
}

function finishSymbolicReviewTracking(branch: string, scratch: string, rootDir: string): void {
  const source = `${scratch}${branch}`;
  const target = `${REVIEW_TRACKING_PREFIX}${branch}`;
  try {
    const recorded = git(['-C', rootDir, 'rev-parse', '--verify', '--quiet', source]);
    if (recorded.status !== 0) { return; }
    try {
      const updated = git(['-C', rootDir, 'update-ref', '--no-deref', target, recorded.stdout.trim()]);
      if (updated.status !== 0) { process.stderr.write(updated.stderr); }
    } finally {
      const removed = git(['-C', rootDir, 'update-ref', '--no-deref', '-d', source]);
      if (removed.status !== 0) { process.stderr.write(removed.stderr); }
    }
  } catch {
    process.stderr.write(`warning: could not finish review tracking update for ${target}\n`);
  }
}

function withoutPushToken(output: string, token: string | null | undefined): string {
  return token ? output.replaceAll(token, '[redacted]') : output;
}

function writeReviewPushOutput(result: GitResult): void {
  if (result.stdout) { process.stdout.write(result.stdout); }
  if (result.stderr) { process.stderr.write(result.stderr); }
}

function trackedReviewLease(destinationRef: string, rootDir: string): string {
  const branch = destinationRef.replace(/^refs\/heads\//, '');
  const tracked = resolveTrackingBranchSha(branch, rootDir);
  return `refs/heads/${branch}:${tracked.ok ? tracked.sha ?? '' : ''}`;
}

function reviewPushRemote(user: string | undefined, token: string | null | undefined, rootDir: string, configuration: ParallixConfiguration | undefined): string {
  return token
    ? authenticatedReviewUrl(user || resolveForgejoUser(undefined, configuration), token, rootDir, configuration)
    : 'review';
}

export function annotateLeaseFailure(result: ReturnType<typeof git>, destinationRef: string, forceWithLeaseRef: string | undefined, rootDir: string, remote: string) {
    const remoteRef = destinationRef.startsWith('refs/') ? destinationRef : `refs/heads/${destinationRef}`;
    const expected = forceWithLeaseRef?.split(':')[1] ?? git(['-C', rootDir, 'rev-parse', '--verify', `refs/remotes/review/${remoteRef.slice('refs/heads/'.length)}`]).stdout.trim();
    const observed = git(['-C', rootDir, 'ls-remote', '--exit-code', '--refs', remote, remoteRef]);
    const actual = observed.stdout.trim().split('\t')[0];
    if (expected && observed.status === 0 && actual && actual !== expected) { result = { ...result, failureReason: failureReason('git-behind', 'git', { expectedRevision: expected, observedRevision: actual }) }; }
  return result;
}

/**
 * @param {string} branch
 * @param {string} rootDir
 * @param {{user?: string, token?: string}} options
 * @returns {*}
 */
function fetchReviewBranch(branch: string, rootDir: string = process.cwd(), options: ReviewRefAuthOptions = {}) {
   const { user, token } = options || {};
  const source = token
    ? authenticatedReviewUrl(user || resolveForgejoUser(undefined, options?.configuration), token, rootDir, options?.configuration)
    : 'review';
  const result = git(['-C', rootDir, 'fetch', source, `+refs/heads/${branch}:refs/remotes/review/${branch}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) {
    const ref = git(['-C', rootDir, 'ls-remote', '--exit-code', '--heads', source, `refs/heads/${branch}`]);
    if (ref.status === 2) { return { ...result, failureReason: failureReason('git-remote-missing', 'git', { branch }) }; }
  }
  return result;
}

/** @param {string} branch @param {string} rootDir @returns {{ok: boolean, ref?: string, sha?: string, error?: string}} */
function resolveTrackingBranchSha(branch: string, rootDir: string = process.cwd()): TrackingRefResolution {
  const candidateRefs = [`refs/remotes/review/${branch}`];
  for (const ref of candidateRefs) {
    const result = git(['-C', rootDir, 'rev-parse', '--verify', `${ref}^{commit}`], {
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const sha = (result.stdout || '').trim();
    if (result.status === 0 && sha) {
      return { ok: true, ref, sha };
    }
  }
  return {
    ok: false,
    error: `could not resolve tracking ref for ${branch}; checked ${candidateRefs.join(' and ')}`
  };
}

type TrackingRefResolution = { ok: true; ref?: string; sha?: string; firstPush?: boolean } | { ok: false; error: string };

function fetchTrackingBranchSha(branch: string, rootDir: string, gitFetch: ReviewRefFetch): TrackingRefResolution {
  const result = gitFetch(branch, rootDir);
  if (result.status === 0) { return resolveTrackingBranchSha(branch, rootDir); }
  if (isMissingRemoteRef(result)) { return { ok: true, firstPush: true }; }
  return { ok: false, error: `failed to fetch tracking ref for ${branch}: ${pushOutput(result) || 'git fetch failed'}` };
}

function forceWithLeaseArgument(branch: string, rootDir: string, remoteUrl: string, gitFetch: ReviewRefFetch, refreshTrackingRef: boolean): { ok: boolean; pushArgs?: string[]; lease?: string; error?: string } {
  if (refreshTrackingRef) {
    const refreshed = gitFetch(branch, rootDir);
    if (refreshed.status !== 0) {
      if (isMissingRemoteRef(refreshed)) { return { ok: true, pushArgs: ['-C', rootDir, 'push', remoteUrl, branch] }; }
      return { ok: false, error: `failed to refresh tracking ref for ${branch}: ${pushOutput(refreshed) || 'git fetch failed'}` };
    }
  }
  let tracked = resolveTrackingBranchSha(branch, rootDir);
  if (!tracked.ok && !refreshTrackingRef) {
    const fetched = fetchTrackingBranchSha(branch, rootDir, gitFetch);
    if (fetched.ok && fetched.firstPush) { return { ok: true, pushArgs: ['-C', rootDir, 'push', remoteUrl, branch] }; }
    if (!fetched.ok) { return fetched; }
    tracked = fetched;
  }
  if (!tracked.ok) { return tracked; }
  return { ok: true, lease: `--force-with-lease=refs/heads/${branch}:${tracked.sha}` };
}

/**
 * @param {string} branch
 * @param {string} remoteUrl
 * @param {string} rootDir
 * @param {{force?: boolean, forceWithLease?: boolean, gitFetch?: Function, refreshTrackingRef?: boolean}} [options]
 * @returns {{ok: boolean, pushArgs?: string[], error?: string}}
 */
function buildCreatePrPushArgs(branch: string, remoteUrl: string, rootDir: string = process.cwd(), options: {
  force?: boolean;
  forceWithLease?: boolean;
  gitFetch?: ReviewRefFetch;
  refreshTrackingRef?: boolean;
} = {}) {
  const {
    force = false,
    forceWithLease = false,
    gitFetch = fetchReviewBranch,
    refreshTrackingRef = false
  } = options;

  const pushArgs = ['-C', rootDir, 'push'];
  if (forceWithLease) {
    const lease = forceWithLeaseArgument(branch, rootDir, remoteUrl, gitFetch, refreshTrackingRef);
    if (lease.pushArgs || !lease.ok) { return lease; }
    pushArgs.push(lease.lease!);
  } else if (force) {
    pushArgs.push('--force-with-lease');
  }
  pushArgs.push(remoteUrl, branch);
  return { ok: true, pushArgs };
}

/**
 * @param {string} branch
 * @param {string} rootDir
 * @param {{user?: string, token?: string}} [opts]
 * @returns {*}
 */
function deleteReviewRef(branch: string, rootDir: string = process.cwd(), options?: { configuration?: ParallixConfiguration; user?: string, token?: string | null }) {
   const { user, token } = options || {};
   const remote = token
     ? authenticatedReviewUrl(user || resolveForgejoUser(undefined, options?.configuration), token, rootDir, options?.configuration)
     : 'review';
   const result = git(['-C', rootDir, 'push', remote, '--delete', branch], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  writeReviewPushOutput(result);
  return result;
}

type ReconcileBasePolicy = 'landing' | 'pr-creation';

type ReconcileForgejoBaseResult =
  | { ok: true, action: 'unchanged' | 'fast-forward' | 'force-with-lease', oldSha: string, newSha: string, diagnostic: string }
  | { ok: true, action: 'created', newSha: string }
  | { ok: false, error: 'diverged-with-unique-content', remoteSha: string, localSha: string, diagnostic: string }
  | { ok: false, error: 'forgejo-base-fetch-failed' | 'forgejo-base-sha-unresolved' | 'forgejo-base-push-failed' | 'forgejo-base-containment-failed', raw?: string, diagnostic: string, leaseRaced?: boolean };

type ReconcileForgejoBaseParams = {
  branch: string;
  rootDir: string;
  forgejoUser: string | undefined;
  token: string | undefined;
  gitFetch: typeof fetchReviewBranch;
  gitRunner: typeof git;
  gitPush: typeof pushReviewRef;
  log: ForgejoLogFn;
  policy?: ReconcileBasePolicy;
  configuration?: ParallixConfiguration;
};

/**
 * Reconcile the Forgejo review mirror with the local base before landing (TASK-2520)
 * or before PR creation. A divergent base can be replaced when a clean merge
 * produces the local tree, and PR creation overwrites unique Forgejo content
 * on operator policy. Pin every force push to the fetched SHA so a concurrent
 * ref update rejects it.
 */
function reconcileForgejoBase(params: ReconcileForgejoBaseParams): ReconcileForgejoBaseResult {
  const { branch, log, policy = 'landing' } = params;
  // PR creation re-fetches and retries a raced lease until a stable base
  // accepts the pinned update; it has no exhaustion refusal because a diverged
  // base holding unique content must never block PR creation. Landing makes
  // one attempt and surfaces any race as a failure.
  for (let attempt = 1; ; attempt += 1) {
    const result = reconcileForgejoBaseAttempt(params);
    const leaseRaced = !result.ok && 'leaseRaced' in result && result.leaseRaced === true;
    if (!leaseRaced || policy !== 'pr-creation') {
      return result;
    }
    log(`Forgejo ${branch} lease raced during reconcile; re-fetching and retrying (attempt ${attempt + 1})...`);
  }
}

type ResolvedBaseShas =
  | { ok: true; missing: boolean; localSha: string; fetchedSha: string }
  | { ok: false; result: ReconcileForgejoBaseResult };

function resolveBaseShas(params: Pick<ReconcileForgejoBaseParams, 'branch' | 'rootDir' | 'forgejoUser' | 'token' | 'gitFetch' | 'gitRunner' | 'configuration'>): ResolvedBaseShas {
  const { branch, rootDir, forgejoUser, token, gitFetch, gitRunner, configuration } = params;
  const remoteRef = `refs/remotes/review/${branch}`;
  // Refresh our view of Forgejo's base before reading or leasing it.
  const fetchResult = gitFetch(branch, rootDir, { user: forgejoUser, token, configuration });
  const missing = fetchResult.status !== 0 && isMissingRemoteRef(fetchResult);
  if (fetchResult.status !== 0 && !missing) {
    return { ok: false, result: { ok: false, error: 'forgejo-base-fetch-failed', raw: pushOutput(fetchResult), diagnostic: `Could not fetch Forgejo ${branch} to reconcile its base: ${pushOutput(fetchResult)}` } };
  }
  const localResult = gitRunner(['-C', rootDir, 'rev-parse', '--verify', `refs/heads/${branch}^{commit}`]);
  const localSha = localResult.status === 0 ? (localResult.stdout || '').trim() : '';
  if (!localSha) {
    return { ok: false, result: { ok: false, error: 'forgejo-base-sha-unresolved', diagnostic: `Could not resolve the Forgejo ${branch} base SHA to reconcile it. Local branch ${branch} does not exist.` } };
  }
  if (missing) {
    return { ok: true, missing, localSha, fetchedSha: '' };
  }
  const fetchedSha = (gitRunner(['-C', rootDir, 'rev-parse', remoteRef]).stdout || '').trim();
  if (!fetchedSha) {
    return { ok: false, result: { ok: false, error: 'forgejo-base-sha-unresolved', diagnostic: `Could not resolve the Forgejo ${branch} base SHA to reconcile it.` } };
  }
  return { ok: true, missing, localSha, fetchedSha };
}

function basePushRaced(push: GitResult, fetchedSha: string, params: Omit<ReconcileForgejoBaseParams, 'gitFetch'>): boolean {
  if (params.policy !== 'pr-creation') { return false; }
  if (isStaleInfoPushRejection(push)) { return true; }
  if (!/^\s*!\s*\[remote rejected\].*\((?:failed to update ref|incorrect old value provided)\)\s*$/im.test(pushOutput(push))) { return false; }

  // Receive-pack also reports ref storage failures this way. Confirm that the
  // destination moved before re-fetching and attempting reconciliation again.
  const actual = readForgejoBaseSha(params);
  return actual !== null && actual !== fetchedSha;
}

/** An empty SHA means the destination is missing. Null means the read failed. */
function readForgejoBaseSha({ branch, rootDir, forgejoUser, token, configuration, gitRunner }: Pick<ReconcileForgejoBaseParams, 'branch' | 'rootDir' | 'forgejoUser' | 'token' | 'configuration' | 'gitRunner'>): string | null {
  const remote = reviewPushRemote(forgejoUser, token, rootDir, configuration);
  const ref = `refs/heads/${branch}`;
  const observed = gitRunner(['-C', rootDir, 'ls-remote', '--exit-code', '--refs', remote, ref]);
  if (observed.status === 2) { return ''; }
  if (observed.status !== 0) { return null; }
  const matchingRef = observed.stdout.trim().split('\n').find(line => line.endsWith(`\t${ref}`));
  return matchingRef?.split('\t')[0] ?? '';
}

function reconcileForgejoBaseAttempt(params: ReconcileForgejoBaseParams): ReconcileForgejoBaseResult {
  const { branch, rootDir, forgejoUser, token, gitPush, gitRunner, log, policy = 'landing', configuration } = params;
  const shas = resolveBaseShas(params);
  if (!shas.ok) { return shas.result; }
  const { missing, localSha, fetchedSha } = shas;
  if (fetchedSha === localSha) {
    return { ok: true, action: 'unchanged', oldSha: fetchedSha, newSha: localSha, diagnostic: 'Forgejo base already in sync' };
  }

  let forceWithLease = false;
  let uniqueContent = false;
  if (!missing) {
    const ancestry = gitRunner(['-C', rootDir, 'merge-base', '--is-ancestor', fetchedSha, localSha]);
    forceWithLease = ancestry.status !== 0;
    if (forceWithLease) {
      const comparison = compareDivergedTrees({ rootDir, gitRunner, localSha, fetchedSha, ancestry, policy });
      if (!comparison.ok) {
        return { ok: false, error: 'forgejo-base-containment-failed', raw: comparison.raw, diagnostic: `Could not compare Forgejo ${branch} ${fetchedSha} with local ${localSha}: ${comparison.raw}` };
      }
      uniqueContent = comparison.uniqueContent;
      if (uniqueContent && policy !== 'pr-creation') {
        return {
          ok: false,
          error: 'diverged-with-unique-content',
          remoteSha: fetchedSha,
          localSha,
          diagnostic: `Forgejo ${branch} ${fetchedSha} diverges from local ${localSha} with incoming changes or merge conflicts.`
        };
      }
    }
  }

  const push = gitPush(localSha, `refs/heads/${branch}`, rootDir, {
    user: forgejoUser, token, configuration,
    ...(forceWithLease ? { forceWithLease: true, forceWithLeaseRef: `${branch}:${fetchedSha}` } : {})
  });
  const observedSha = push.status === 0 ? readForgejoBaseSha(params) : null;
  if (observedSha !== localSha) {
    return basePushFailure(params, localSha, fetchedSha, push, observedSha);
  }
  if (missing) { return { ok: true, action: 'created', newSha: localSha }; }
  if (uniqueContent) {
    log(`WARNING: overwrote Forgejo ${branch} SHA ${fetchedSha} which held content absent from local ${localSha}; the overwritten SHA is ${fetchedSha}.`);
  }
  return {
    ok: true,
    action: forceWithLease ? 'force-with-lease' : 'fast-forward',
    oldSha: fetchedSha,
    newSha: localSha,
    diagnostic: `Updated Forgejo ${branch} ${fetchedSha.slice(0, 12)} to local ${localSha.slice(0, 12)}`
  };
}

function basePushFailure(
  params: ReconcileForgejoBaseParams, localSha: string, fetchedSha: string, push: GitResult, observedSha: string | null
): ReconcileForgejoBaseResult {
  const { branch, forgejoUser, token, configuration, policy } = params;
  const raw = withoutPushToken(pushOutput(push), token);
  const observed = observedSha === null ? 'ref read failed' : observedSha || 'missing ref';
  const reason = push.status !== 0 ? 'Git push failed' : `could not confirm ${localSha} on Forgejo (observed ${observed})`;
  const identity = forgejoUser || (token ? resolveForgejoUser(undefined, configuration) : 'Git credentials for review');
  const retry = policy === 'pr-creation' ? 'retry PR creation' : 'rerun px integrate';
  const detail = policy === 'pr-creation' && raw ? ` (${raw})` : '';
  return {
    ok: false,
    error: 'forgejo-base-push-failed',
    raw,
    diagnostic: `Forgejo ${branch} reconciliation failed using ${identity}: ${reason}${detail}. Recovery: verify write access for ${identity} and any branch protection on ${branch}, then ${retry}.`,
    leaseRaced: push.status !== 0 && basePushRaced(push, fetchedSha, params)
  };
}

type DivergedTreeComparison =
  | { ok: false; raw: string }
  | { ok: true; uniqueContent: boolean };

/** Compare diverged tips; PR creation treats an uncomparable pair as unique content. */
function compareDivergedTrees({
  rootDir, gitRunner, localSha, fetchedSha, ancestry, policy
}: {
  rootDir: string;
  gitRunner: typeof git;
  localSha: string;
  fetchedSha: string;
  ancestry: GitResult;
  policy: ReconcileBasePolicy;
}): DivergedTreeComparison {
  const localTree = gitRunner(['-C', rootDir, 'rev-parse', `${localSha}^{tree}`]);
  const mergedTree = gitRunner(['-C', rootDir, 'merge-tree', '--write-tree', localSha, fetchedSha]);
  const mergedSha = mergedTree.stdout.trim().split('\n', 1)[0];
  const localTreeSha = localTree.stdout.trim();
  // Unrelated histories make merge-tree refuse (status 128, empty stdout).
  // PR creation owns the remote mirror and may overwrite that content under a
  // pinned lease; landing cannot prove containment and keeps its safety stop.
  const mergeTreeUnavailable = mergedTree.status !== 0 && mergedTree.status !== 1;
  const prMayOverwriteUncontained = policy === 'pr-creation' && mergeTreeUnavailable;
  if (ancestry.status !== 1 || localTree.status !== 0 || !localTreeSha
    || (!prMayOverwriteUncontained && (!mergedSha || mergeTreeUnavailable))) {
    const raw = [ancestry.stderr, localTree.stderr, mergedTree.stderr].filter(Boolean).join('\n').trim();
    return { ok: false, raw };
  }
  return {
    ok: true,
    uniqueContent: prMayOverwriteUncontained || mergedTree.status === 1 || mergedSha !== localTreeSha
  };
}

/** @param {string} commit @param {string} rootDir @returns {*} */
function verifyCommitExists(commit: string, rootDir: string = process.cwd()) {
  return git(['-C', rootDir, 'rev-parse', '--verify', `${commit}^{commit}`], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

/** @param {string} commit @param {string} [remoteRef] @param {string} rootDir @returns {*} */
function remoteRefContainsCommit(commit: string, remoteRef: string = `refs/remotes/review/${getPrimaryBranch(process.cwd())}`, rootDir: string = process.cwd()) {
  return git(['-C', rootDir, 'merge-base', '--is-ancestor', commit, remoteRef], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
}

// inspect, keeping detection language-independent.
/** @returns {Record<string, string>} */
function cLocaleEnv(): Record<string, string> {
  return { ...process.env, LC_ALL: 'C', LANG: 'C' };
}

/** @param {{stderr?: string, stdout?: string}} result @returns {string} */
function pushOutput(result: { stderr?: string | null, stdout?: string | null }): string {
  return [result && result.stderr, result && result.stdout]
    .filter(Boolean)
    .join('\n')
    .trim();
}

/** Ref absence and lease mismatch are adapter facts, independent of locale. */
function isMissingRemoteRef(result: { failureReason?: unknown }): boolean {
  return recognizedFailureReason(result.failureReason)?.code === 'git-remote-missing';
}
function isStaleInfoPushRejection(result: { status: number | null; failureReason?: unknown; stderr?: string | null; stdout?: string | null }): boolean {
  if (result.status === 0) { return false; }
  return recognizedFailureReason(result.failureReason)?.code === 'git-behind'
    || /^\s*!\s*\[rejected\].*\((?:stale info|stale ref|fetch first|non-fast-forward)\)\s*$/im.test(pushOutput(result));
}

/** Ports the sync-merged flow drives. Every one is a seam a test can replace. */
type SyncMergedPorts = {
  forgejoUser?: string;
  rootDir?: string;
  token?: string | null;
  baseBranch?: string | null;
  apiCall?: ForgejoApiCall;
  resolvePrNumber?: (branch: string, token: string, options: Record<string, unknown>) => number | null | ForgejoPrLookupFailure;
  gitPush?: ReviewRefPush;
  gitFetch?: ReviewRefFetch;
  gitContainsCommit?: CommitAncestryCheck;
  gitDelete?: ReviewRefDelete;
  verifyCommit?: CommitExistenceCheck;
  gitRunner?: GitRunner;
  log?: ForgejoLogFn;
  configuration?: ParallixConfiguration;
  slug?: string | null;
  [key: string]: unknown;
};

type SyncMergedResult = {
  ok: boolean;
  error?: string;
  prNumber?: number;
  statusCode?: number | null;
  raw?: string;
  branchDeleted?: boolean;
  expected?: string;
  baseSha?: string | null;
  headSha?: string | null;
  diagnostic?: string;
  remoteSha?: string;
  localSha?: string;
  classification?: 'diverged-with-unique-content';
};

type SyncMergedGitPorts = {
  forgejoUser?: string;
  token: string;
  rootDir: string;
  gitPush: ReviewRefPush;
  gitFetch: ReviewRefFetch;
  configuration?: ParallixConfiguration;
  log: ForgejoLogFn;
};

/** The branch a mission lands back onto when it recorded no base of its own. */
function resolvePrimaryBranchForSync(rootDir: string): string {
  try {
    return getPrimaryBranch(rootDir);
  } catch (_) {
    return 'main';
  }
}

/** Resolve the PR the landed commit belongs to, or the reason it cannot be found. */
function resolveSyncMergedPr(
  branch: string,
  token: string,
  slug: string | null,
  ports: ReturnType<typeof syncMergedPorts>
): { ok: true; prNumber: number } | { ok: false; error: string; raw?: string } {
  const { rootDir, resolvePrNumber, apiCall, configuration } = ports;
  const prNumber = resolvePrNumber(branch, token, { slug, rootDir, apiCall, configuration });
  if (isApiErrorResult(prNumber)) {
    const apiErr = prNumber._apiError || {};
    return {
      ok: false,
      error: 'api-failed',
      raw: `failed to resolve PR for ${branch}${apiErr.error ? `: ${apiErr.error}` : ''}`
    };
  }
  if (!prNumber) { return { ok: false, error: 'pr-not-found' }; }
  return { ok: true, prNumber };
}

/**
 * Push the landed commit onto the review remote's base branch. A rejected push
 * is accepted when the freshly fetched remote ref already contains the commit,
 * which is the case when an earlier attempt landed but its response was lost.
 */
function pushLandedCommitToBase(
  prNumber: number,
  branch: string,
  primaryBranch: string,
  mergedCommit: string,
  ports: SyncMergedGitPorts & { gitContainsCommit: CommitAncestryCheck }
): SyncMergedResult | null {
  const { forgejoUser, token, rootDir, gitPush, gitFetch, gitContainsCommit, configuration, log } = ports;
  log(`PR #${prNumber} (${branch}): pushing landed commit ${mergedCommit} to Forgejo ${primaryBranch}...`);
  const pushMasterResult = gitPush(mergedCommit, `refs/heads/${primaryBranch}`, rootDir, { user: forgejoUser, token, configuration });
  if (pushMasterResult.status === 0) { return null; }
  log(`PR #${prNumber} (${branch}): ${primaryBranch} push failed; checking whether review/${primaryBranch} already contains ${mergedCommit}`);
  const fetchMasterResult = gitFetch(primaryBranch, rootDir, { user: forgejoUser, token, configuration });
  const containsResult = fetchMasterResult.status === 0
    ? gitContainsCommit(mergedCommit, `refs/remotes/review/${primaryBranch}`, rootDir)
    : { status: 1 as number | null, signal: null, stdout: '', stderr: '', error: null };
  if (containsResult.status === 0) {
    log(`PR #${prNumber} (${branch}): review/${primaryBranch} already contains ${mergedCommit}; continuing sync-merged closeout`);
    return null;
  }
  return { ok: false, error: 'push-primary-failed', prNumber, raw: pushOutput(pushMasterResult) };
}

/**
 * Point the mission branch ref at the landed squash commit. The squash commit is
 * not a descendant of the branch tip, so a force push is required; a stale lease
 * is retried once against a refreshed ref and then escalated to a plain force.
 */
function syncMergedBranchRef(
  prNumber: number,
  branch: string,
  mergedCommit: string,
  ports: SyncMergedGitPorts
): SyncMergedResult | null {
  const { forgejoUser, token, rootDir, gitPush, gitFetch, configuration, log } = ports;
  log(`PR #${prNumber} (${branch}): updating remote branch to ${mergedCommit}...`);
  const fetchBeforePushResult = gitFetch(branch, rootDir, { user: forgejoUser, token, configuration });
  if (fetchBeforePushResult.status === 0) {
    log(`PR #${prNumber} (${branch}): refreshed review/${branch} before branch sync`);
  } else {
    log(`PR #${prNumber} (${branch}): could not refresh review/${branch}; attempting force-with-lease branch sync`);
  }

  // The squash commit is not a descendant of the mission branch tip, so a force push is required.
  let pushBranchResult = gitPush(mergedCommit, `refs/heads/${branch}`, rootDir, { forceWithLease: true, user: forgejoUser, token, configuration });
  if (isStaleInfoPushRejection(pushBranchResult)) {
    log(`PR #${prNumber} (${branch}): branch sync rejected as stale; fetching review/${branch} and retrying`);
    gitFetch(branch, rootDir, { user: forgejoUser, token, configuration });
    pushBranchResult = gitPush(mergedCommit, `refs/heads/${branch}`, rootDir, { forceWithLease: true, user: forgejoUser, token, configuration });
    if (isStaleInfoPushRejection(pushBranchResult)) {
      log(`PR #${prNumber} (${branch}): force-with-lease still stale; using force push for landed squash commit`);
      pushBranchResult = gitPush(mergedCommit, `refs/heads/${branch}`, rootDir, { force: true, user: forgejoUser, token, configuration });
    }
  }
  if (pushBranchResult.status !== 0) {
    return { ok: false, error: 'push-branch-failed', prNumber, raw: pushOutput(pushBranchResult) };
  }
  return null;
}

/**
 * Confirm on Forgejo that the PR already carries the landed commit, which is the
 * only reading that makes a 409/405 merge answer non-fatal.
 */
function verifyMergeState(
  prNumber: number,
  branch: string,
  expectedBase: string,
  mergedCommit: string,
  token: string,
  ports: ReturnType<typeof syncMergedPorts>,
  statusCode: number | null
): SyncMergedResult {
  const { rootDir, apiCall, log, configuration } = ports;
  const prDetails = apiCall<ForgejoPullRequest>('GET', `/pulls/${prNumber}`, token, undefined, { rootDir, configuration });
  if (!prDetails.ok) {
    return { ok: false, error: 'merge-verify-failed', prNumber, statusCode: prDetails.statusCode };
  }

  const pr = prDetails.data || {};
  const baseSha = pr.base ? pr.base.sha : null;
  const headSha = pr.head ? pr.head.sha : null;
  const shaMatch = (a: string | null | undefined, b: string | null | undefined) => Boolean(a && b && (a === b || b.startsWith(a)));
  const baseMatches = shaMatch(baseSha, mergedCommit);
  if (baseMatches && shaMatch(headSha, mergedCommit)) {
    log(`PR #${prNumber} (${branch}): confirmed head/base match ${mergedCommit} (already merged)`);
    return { ok: true };
  }

  return {
    ok: false,
    error: 'merge-conflict-sha-mismatch',
    prNumber,
    statusCode,
    expected: mergedCommit,
    raw: baseMatches ? undefined
      : `PR base mismatch for #${prNumber}: actual branch ${pr.base?.ref || '(unknown)'} at ${baseSha || '(unknown)'}, expected branch ${expectedBase} at ${mergedCommit}.`,
    baseSha,
    headSha
  };
}

/**
 * Record the manual merge on Forgejo. A 409/405 answer is not proof of failure:
 * the PR may already carry the landed commit, so the head/base SHAs decide.
 */
function recordForgejoMerge(
  prNumber: number,
  branch: string,
  expectedBase: string,
  mergedCommit: string,
  token: string,
  ports: ReturnType<typeof syncMergedPorts>
): SyncMergedResult | null {
  const { rootDir, apiCall, log, configuration } = ports;
  const mergePayload = {
    Do: 'manually-merged',
    MergeCommitID: mergedCommit,
    head_commit_id: mergedCommit,
    delete_branch_after_merge: true
  };
  const mergeResult = apiCall('POST', `/pulls/${prNumber}/merge`, token, mergePayload, { rootDir, configuration });
  if (mergeResult.ok) { return null; }
  if (mergeResult.statusCode !== 409 && mergeResult.statusCode !== 405) {
    return { ok: false, error: 'merge-api-failed', prNumber, statusCode: mergeResult.statusCode };
  }
  log(`PR #${prNumber} (${branch}): received ${mergeResult.statusCode}${mergeResult.statusCode === 405 ? ' Method Not Allowed' : ' Conflict'}, verifying remote commit state...`);
  const verification = verifyMergeState(prNumber, branch, expectedBase, mergedCommit, token, ports, mergeResult.statusCode);
  return verification.ok ? null : verification;
}

function syncMergedPorts(options: SyncMergedPorts) {
  return {
    ...options,
    rootDir: options.rootDir ?? process.cwd(),
    apiCall: options.apiCall ?? forgejoApi,
    resolvePrNumber: options.resolvePrNumber ?? getPrNumber,
    gitPush: options.gitPush ?? pushReviewRef,
    gitFetch: options.gitFetch ?? fetchReviewBranch,
    gitContainsCommit: options.gitContainsCommit ?? remoteRefContainsCommit,
    gitDelete: options.gitDelete ?? deleteReviewRef,
    verifyCommit: options.verifyCommit ?? verifyCommitExists,
    gitRunner: options.gitRunner ?? git,
    log: options.log ?? fmt.log.info
  };
}

function reconcileMergedBase(prNumber: number, branch: string, primaryBranch: string, token: string, ports: ReturnType<typeof syncMergedPorts>) {
  const { rootDir, forgejoUser } = ports;
  const reconcile = reconcileForgejoBase({
    branch: primaryBranch,
    rootDir,
    forgejoUser,
    token,
    gitFetch: ports.gitFetch,
    gitRunner: ports.gitRunner,
    gitPush: ports.gitPush,
    log: ports.log,
    configuration: ports.configuration
  });
  if (!reconcile.ok && reconcile.error === 'diverged-with-unique-content') {
    const diagnostic = `${reconcile.diagnostic} Refusing force push. Recovery: fetch Forgejo ${primaryBranch}, merge its unique content into local ${primaryBranch}, and retry integration.`;
    ports.log(`PR #${prNumber} (${branch}): ${diagnostic}`);
    return { ...reconcile, error: 'overwrite-refused', classification: reconcile.error, raw: diagnostic, diagnostic };
  }
  if (!reconcile.ok) {
    if (reconcile.error !== 'forgejo-base-push-failed') {
      ports.log(`PR #${prNumber} (${branch}): ${reconcile.diagnostic}`);
    }
    return reconcile;
  }
  if (reconcile.action === 'force-with-lease' || reconcile.action === 'fast-forward') {
    ports.log(`PR #${prNumber} (${branch}): Forgejo ${primaryBranch} reconciled ${reconcile.oldSha.slice(0, 12)} → ${reconcile.newSha.slice(0, 12)} before landing landed commit.`);
  }

  return null;
}

function deleteMergedBranch(prNumber: number, branch: string, token: string, ports: ReturnType<typeof syncMergedPorts>) {
  const { rootDir, forgejoUser, configuration } = ports;
  const deleteResult = ports.gitDelete(branch, rootDir, { user: forgejoUser, token, configuration });
  const branchDeleted = deleteResult.status === 0;
  if (branchDeleted) {
    ports.log(`PR #${prNumber} (${branch}): remote branch deleted`);
  } else {
    ports.log(`PR #${prNumber} (${branch}): remote branch already gone or could not be deleted after merge`);
  }

  return branchDeleted;
}

function reconcileOpenPrBase(
  missionSlug: string | null,
  prNumber: number,
  expectedBase: string,
  token: string,
  ports: ReturnType<typeof syncMergedPorts>,
): SyncMergedResult | null {
  if (!missionSlug) { return null; }

  const { rootDir, apiCall, configuration, log } = ports;
  const endpoint = `/pulls/${prNumber}`;
  const details = apiCall<ForgejoPullRequest>('GET', endpoint, token, undefined, { rootDir, configuration });
  if (!details.ok || !details.data?.state) {
    return { ok: false, error: 'pr-base-read-failed', prNumber, statusCode: details.statusCode };
  }
  if (details.data.state !== 'open') { return null; }

  const actualBase = details.data.base?.ref;
  if (!actualBase) {
    return { ok: false, error: 'pr-base-read-failed', prNumber, raw: `PR #${prNumber} did not report its base branch.` };
  }
  if (actualBase === expectedBase) { return null; }

  const update = apiCall<ForgejoPullRequest>('PATCH', endpoint, token, { base: expectedBase }, { rootDir, configuration });
  if (!update.ok || update.data?.base?.ref !== expectedBase) {
    return {
      ok: false, error: 'pr-base-update-failed', prNumber, statusCode: update.statusCode,
      raw: `PR #${prNumber}: Forgejo did not confirm the base change from ${actualBase} to ${expectedBase}.`,
    };
  }
  log(`PR #${prNumber}: changed base from ${actualBase} to ${expectedBase}.`);
  return null;
}

function syncMerged(branch: string, mergedCommit: string, options: SyncMergedPorts = {}): SyncMergedResult {
  const ports = syncMergedPorts(options);
  const { forgejoUser, token: providedToken, baseBranch = null, rootDir } = ports;

  if (!branch) {
    return { ok: false, error: 'missing-branch' };
  }

  if (!mergedCommit) {
    return { ok: false, error: 'missing-merged-commit' };
  }

  const { token } = resolveForgejoAuth({ forgejoUser, token: providedToken || undefined, rootDir, configuration: options.configuration });
  if (!token) {
    return { ok: false, error: 'missing-token' };
  }

  const slug = extractSlugFromBranch(branch, rootDir);

  const target = resolveSyncMergedPr(branch, token, slug, ports);
  if (!target.ok) {
    return target;
  }
  const prNumber = target.prNumber;

  const commitResult = ports.verifyCommit(mergedCommit, rootDir);
  if (commitResult.status !== 0) {
    return { ok: false, error: 'missing-commit' };
  }

  // The mission lands back onto its recorded base branch, which is the primary
  // branch (main) for normal missions but a feature branch (e.g. skunkworks) for
  // missions started from a feature branch. Pushing the squash commit anywhere
  // other than that base branch is a non-fast-forward and is rejected.
  const landingBase = baseBranch || resolvePrBase(slug, resolvePrimaryBranchForSync(rootDir), rootDir);
  const prBaseFailure = reconcileOpenPrBase(slug, prNumber, landingBase, token, ports);
  if (prBaseFailure) { return prBaseFailure; }
  // Reconcile Forgejo's recorded base with the authoritative local base before
  // the landed commit is pushed (task-2520). Local base is the integration
  // authority; Forgejo is a review mirror. A rewritten or diverged local base
  // otherwise leaves Forgejo's base stale, so the landed-commit push below is a
  // non-fast-forward and fails with `push-primary-failed`. Reconcile first so
  // that push is always a fast-forward (SC1 / SC2). Divergence with unique remote content is
  // refused before any force push (SC3).
  const reconcileFailure = reconcileMergedBase(prNumber, branch, landingBase, token, ports);
  if (reconcileFailure) { return reconcileFailure; }

  const pushFailure = pushLandedCommitToBase(prNumber, branch, landingBase, mergedCommit, {
    forgejoUser, token, rootDir, configuration: ports.configuration,
    gitPush: ports.gitPush, gitFetch: ports.gitFetch,
    gitContainsCommit: ports.gitContainsCommit, log: ports.log
  });
  if (pushFailure) { return pushFailure; }

  const branchFailure = syncMergedBranchRef(prNumber, branch, mergedCommit, {
    forgejoUser, token, rootDir, configuration: ports.configuration,
    gitPush: ports.gitPush, gitFetch: ports.gitFetch, log: ports.log
  });
  if (branchFailure) { return branchFailure; }

  const mergeFailure = recordForgejoMerge(prNumber, branch, landingBase, mergedCommit, token, ports);
  if (mergeFailure) { return mergeFailure; }

  const branchDeleted = deleteMergedBranch(prNumber, branch, token, ports);

  ports.log(`PR #${prNumber} (${branch}) marked merged at ${mergedCommit}`);
  return {
    ok: true,
    prNumber,
    branchDeleted
  };
}

export { reconcileForgejoBase };
export { pushReviewRef };
export { fetchReviewBranch };
export { resolveTrackingBranchSha };
export { buildCreatePrPushArgs };
export { deleteReviewRef };
export { verifyCommitExists };
export { remoteRefContainsCommit };
export { syncMerged };
export { cLocaleEnv };
export { pushOutput };
export { isMissingRemoteRef };
export { isStaleInfoPushRejection };
