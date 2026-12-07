/**
 * Review provider port factory.
 *
 * Binds the concrete Forgejo review provider (pull-request discovery,
 * review/disposition reads, polling, publication and approval withdrawal)
 * to the typed `ReviewProviderPort` for one review loop, so `review-loop.ts`
 * composes the port without owning provider mechanics.
 */
import * as path from 'path';
import { fileURLToPath } from 'node:url';
import * as fmt from '../../application/presentation/cli-format.js';
import { git, run } from '../git/git.js';
import { getPrimaryBranch } from '../filesystem/mission-utils.js';
import type { PullRequestReference } from '../../domain/review.js';
import { getPrStatus, readToken, getLatestReviewForPr, getLatestDispositionEvidenceForPr, providerAvailable, resolveReviewUser } from './review-adapter.js';
import { invalidateApprovedPrReview } from './integration-approval-invalidation.js';
import { providerReviewObservation, providerReviewChanges, providerResolution } from './review-provider-observations.js';
import { resolvePollIntervalMs, resolvePollTimeoutMs, pollForReview, pollForDisposition } from './review-polling.js';
import { pushReviewRef, isStaleInfoPushRejection, fetchReviewBranch } from '../forgejo/forgejo.js';
import { CONTINUE_SKIP_CHECK_TIMEOUT_MS } from './review-gate-handling.js';
import { packageRoot } from '../filesystem/package-root.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import type { MissionStore } from '../../application/domain-ports.js';
import type { ProviderPollRequest, ReviewProviderPort } from '../../application/ports/review-round.js';
import type { ReviewLoopBindings, ReviewLoopTarget } from './review-loop.js';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function primaryBranch(worktree: string): string {
  try { return getPrimaryBranch(worktree, git) || 'main'; } catch { return 'main'; }
}

/** The configured review provider for this mission branch. */
export function createReviewProviderPort(slug: string, branch: string, worktree: string, target: ReviewLoopTarget, log: (_msg: string) => void, error: (_msg: string) => void, configuration: ParallixConfiguration, missionStore: MissionStore | null, bindings: ReviewLoopBindings): ReviewProviderPort {
  const intervalMs = resolvePollIntervalMs(configuration);
  const timeoutMs = resolvePollTimeoutMs(target.pollTimeoutSeconds || 0, configuration);
  let prNumber: number | null = null;
  let token: string | null | undefined;
  const observationContext = { rootDir: worktree, configuration };
  const credentials = () => (token === undefined ? (token = readToken(resolveReviewUser('', configuration) as string, observationContext)) : token);
  const readReview = (pr: number, reviewer: string, since: string, token: string) =>
    getLatestReviewForPr(pr, reviewer, since, token, observationContext);
  const readDisposition = (pr: number, implementer: string, since: string, token: string) =>
    getLatestDispositionEvidenceForPr(pr, implementer, since, token, observationContext);
  const poll = (request: ProviderPollRequest, quickTimeoutMs: number) => ({
    intervalMs: request.quick ? 1000 : intervalMs,
    timeoutMs: request.quick ? quickTimeoutMs : timeoutMs,
    verbose: Boolean(target.verbose), label: request.label, log,
    ...(request.retryCount === undefined ? {} : { retryCount: request.retryCount }),
  });
  const push = () => pushReviewRef(branch, branch, worktree, { forceWithLease: true, configuration, token: credentials() });
  return {
    async dismissApproval(approvedRevision, reason) {
      if (!missionStore) { throw new Error('Mission store unavailable for durable approval withdrawal'); }
      const result = await invalidateApprovedPrReview({ slug, branch, approval: { ok: true }, summary: reason,
        approvedRevision, executionContext: target.executionContext, configuration, missionStore,
        getCommentsFn: bindings.getComments, postCommentFn: bindings.postComment });
      if (!result.ok) { throw new Error(result.errors.join('; ')); }
    },
    async ensureReachable() {
      const url = configuration.forgejo.url || 'http://localhost:3300';
      log(fmt.status('INFO', `Checking review-provider availability at ${url}...`));
      if (await providerAvailable(url, { configuration, rootDir: worktree })) {
        log(fmt.status('INFO', `Review provider is running and reachable at ${url}.`));
        return true;
      }
      error(fmt.status('FAIL', `Review provider not reachable at ${url}`));
      error('       Attempting to bootstrap provider containers...');
      if (run('bash', [path.join(packageRoot(MODULE_DIR), 'scripts', 'bootstrap.sh')], { stdio: 'inherit' }).status === 0) {
        log(fmt.status('INFO', 'Bootstrap succeeded. Continuing with review loop.'));
        return true;
      }
      error(fmt.status('FAIL', 'Bootstrap failed. Please run \'scripts/bootstrap.sh\' manually and retry.'));
      return false;
    },
    openPullRequest(): PullRequestReference | null {
      const pr = getPrStatus(branch, worktree) as Record<string, unknown>;
      const id = String(pr.number ?? '').trim();
      if (!pr.exists || pr.state !== 'open' || !id) { return null; }
      prNumber = pr.number as number;
      return { kind: 'pull-request', provider: 'forgejo', id, url: typeof pr.url === 'string' && pr.url.trim() ? pr.url : null, sourceBranch: branch, targetBranch: primaryBranch(worktree) };
    },
    async latestReview(reviewer, sinceIso) {
      return providerReviewObservation(await readReview(prNumber as number, reviewer, sinceIso, credentials() as string));
    },
    readRequestedChanges: async (reviewer, since) => providerReviewChanges(await readReview(prNumber as number, reviewer, since, credentials() as string)),
    readResolution: async (implementer, since) => providerResolution(await readDisposition(prNumber as number, implementer, since, credentials() as string)),
    async pollReview(reviewer, sinceIso, request) {
      const outcome = await pollForReview(prNumber as number, reviewer, sinceIso, credentials(), {
        ...poll(request, 2000), getLatestReviewForPrFn: readReview,
      });
      return outcome && 'state' in outcome ? providerReviewObservation(outcome) : outcome;
    },
    pollDisposition: (implementer, sinceIso, request) => pollForDisposition(prNumber as number, implementer, sinceIso, credentials(), {
      ...poll(request, CONTINUE_SKIP_CHECK_TIMEOUT_MS),
      getLatestDispositionForPrFn: async (...args) => (await readDisposition(...args))?.disposition ?? null,
    }),
    publishRevision() {
      if (!credentials()) { return null; }
      // Refresh a stale lease once; a concurrent remote update must remain protected.
      let result = push();
      if (isStaleInfoPushRejection(result)) {
        log(fmt.status('INFO', `Push rejected as stale; fetching review/${branch} and retrying.`));
        fetchReviewBranch(branch, worktree, { configuration, token: credentials() });
        result = push();
        if (isStaleInfoPushRejection(result)) {
          log(fmt.status('WARN', `Publication failed after a concurrent remote update to review/${branch}; force-with-lease still stale.`));
        }
      }
      return { ok: result.status === 0, status: result.status ?? null, detail: result.stderr || result.stdout || '' };
    },
  };
}
