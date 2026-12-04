import { headRevision } from './review-artifact-files.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
/**
 * Reviewer-side round submission: record the decision, apply local and
 * provider review state, and close the mission PR.
 */

import * as fmt from '../../application/presentation/cli-format.js';
import { missionBranchName } from '../filesystem/mission-utils.js';
import { resolveTaskFile, getTaskStatus, transitionTask } from '../backlog/backlog.js';
import { readToken, postReview, closePr, resolveReviewUser, isProviderEnabled } from './review-adapter.js';
import { type ReviewStateInstanceReader, readReviewState, writeReviewState, resolveReviewIdentity } from './review-state.js';
import type { MissionStore } from '../../application/domain-ports.js';
import type { MissionLifecycleService } from '../../application/mission-lifecycle-service.js';
import { mirrorReviewOutcome } from '../../application/review-task-mirroring.js';
import type { ReviewTaskMirror } from '../../application/ports/review-task-mirror.js';
import { reviewFindingsFromMessage, recordRequestedChanges, recordApproval, type ApprovalPromotion } from './review-round.js';
import { approvalLegalDiagnostic } from './review-approval-legality.js';
import { createEvent } from './review-events.js';
import { reviewerResultAttribution } from './reviewer-result-attribution.js';
import { createReviewerPolicyStatePort, ReviewState } from './review-state.js';
import type { ReviewStateData } from '../../application/ports/review-persistence.js';
import { reviewerRoutingPort } from './reviewer-routing.js';
import { refreshReviewerAvailability } from '../../application/review-loop/reviewer-policy.js';
import type { ReviewerRoutingPort } from '../../application/ports/review-round.js';
import { postWorkflowReview } from './review-artifacts.js';
import { runPhaseGates } from '../config/repository-gates.js';
import { repairStaleActiveTaskAfterReview } from './review-intervention-commands.js';
import type { LiveMissionExecutionContext } from '../../application/ports/mission-execution-context.js';
import { DEFAULT_FORGEJO_USER, resolveAuthorizedApproverUser } from '../forgejo/forgejo-auth.js';

type SubmitReviewOptions = {
  executionContext: LiveMissionExecutionContext;
  configuration?: ParallixConfiguration;
  reviewerRouting?: ReviewerRoutingPort;
  log?: (_msg: string) => void;
  error?: (_msg: string) => void;
  exit?: (_code: number) => void;
  transitionTaskFn?: typeof transitionTask;
  readReviewStateFn?: ReviewStateInstanceReader;
  writeReviewStateFn?: typeof writeReviewState;
  isReviewProviderEnabledFn?: typeof isProviderEnabled;
  isForgejoReviewEnabledFn?: typeof isProviderEnabled;
  resolveReviewUserFn?: typeof resolveReviewUser;
  resolveForgejoUserFn?: typeof resolveReviewUser;
  resolveTaskFileFn?: typeof resolveTaskFile;
  getTaskStatusFn?: typeof getTaskStatus;
  /** Current tested head posted to a configured provider. */
  revision?: string;
  /** Revisions already covered by verification that the provider may approve. */
  expectedProviderRevisions?: readonly string[];
  /** Revision already judged by the persisted decision and replayed locally. */
  reviewedRevision?: string;
  readTokenFn?: typeof readToken;
  postReviewFn?: typeof postReview;
  postCommentFn?: NonNullable<Parameters<typeof postWorkflowReview>[3]>['postCommentFn'];
  getPrAuthorFn?: NonNullable<Parameters<typeof postWorkflowReview>[3]>['getPrAuthorFn'];
  createEventFn?: typeof createEvent;
  buildMetadataFooterFn?: NonNullable<Parameters<typeof postWorkflowReview>[3]>['buildMetadataFooterFn'];
  missionStore?: MissionStore | null;
  lifecycleService?: Pick<MissionLifecycleService, 'transition'> | null;
  recordRequestedChangesFn?: typeof recordRequestedChanges;
  recordApprovalFn?: typeof recordApproval;
  approvalPromotion?: ApprovalPromotion;
  recordHumanPass?: (_revision: string, _comment: string) => Promise<void>;
};

/** Repository-configured pre-review gates block an approve (TASK-2457). Returns true when the outcome must stop. */
async function runPreReviewApproveGates(slug: string, worktree: string, configuration: ParallixConfiguration | undefined,
  log: (_msg: string) => void, error: (_msg: string) => void): Promise<boolean> {
  const preReviewResult = await runPhaseGates('review', {
    slug,
    checkoutPath: worktree,
    configuration,
    log: (/** @type {string} */ msg: string) => log(msg),
    error: (/** @type {string} */ msg: string) => error(msg),
  });
  if (!preReviewResult.ok && !preReviewResult.skipped) {
    error(fmt.status('FAIL', `Pre-review gate "${preReviewResult.failedGate?.key}" failed for ${slug}: ${preReviewResult.error}`));
    error(fmt.status('FAIL', `Mission stays in review. Resolve the gate and retry px review ${slug} --submit-review approve.`));
    return true;
  }
  return false;
}

/** Record the request before publishing or mirroring it. */
async function recordRequestChangesDecision(slug: string, outcome: string, message: string, options: SubmitReviewOptions, log: (_msg: string) => void, error: (_msg: string) => void): Promise<'publish' | 'answered' | 'failed'> {
  if (!options.missionStore) {
    error(fmt.status('FAIL', `No Mission authority bound for ${slug}; the review decision cannot be recorded.`));
    return 'failed';
  }
  const recordRequestedChangesFn = options.recordRequestedChangesFn || recordRequestedChanges;
  const decision = await recordRequestedChangesFn(slug, {
    findings: reviewFindingsFromMessage(message || `Changes requested for ${slug}`),
    comment: message || null,
    decidedAt: new Date().toISOString(),
    revision: options.revision ?? headRevision(options.executionContext.missionWorktree),
  }, { missionStore: options.missionStore, lifecycleService: options.lifecycleService });
  if (decision.outcome === 'failed') {
    error(fmt.status('FAIL', `Review outcome "${outcome}" could not be recorded for ${slug}: ${decision.diagnostic}`));
    return 'failed';
  }
  if (decision.outcome === 'unchanged') {
    log(fmt.status('INFO', `Review outcome "${outcome}" for ${slug} already recorded (${decision.reason}).`));
    if (decision.requestAlreadyAnswered) { return 'answered'; }
  }
  return 'publish';
}

type ApprovalDecisionResult = { stop: boolean; awaitingApprovals: number };

async function refreshSubmittedReviewerAvailability(slug: string, worktree: string, revision: string | null,
  state: ReviewStateData | null, options: SubmitReviewOptions): Promise<void> {
  if (!state || !revision || !options.missionStore || !(options.configuration || options.reviewerRouting)) { return; }
  await refreshReviewerAvailability(createReviewerPolicyStatePort(slug, options.missionStore),
    options.reviewerRouting ?? reviewerRoutingPort(worktree, options.configuration), ReviewState.from(slug, state), revision);
}

/** Record the authoritative approve on the Review aggregate. */
async function recordApprovalDecision(slug: string, outcome: string, message: string, options: SubmitReviewOptions, log: (_msg: string) => void, error: (_msg: string) => void, providerBacked = false): Promise<ApprovalDecisionResult> {
  if (!options.missionStore) {
    error(fmt.status('FAIL', `No Mission authority bound for ${slug}; the review decision cannot be recorded.`));
    return { stop: true, awaitingApprovals: 0 };
  }
  const recordApprovalFn = options.recordApprovalFn || recordApproval;
  const worktree = options.executionContext.missionWorktree;
  // The reviewer's own verdict counts toward the round's required approvals; it is attributed, never operator-directed.
  const { identityUser: identity, reviewState } = await resolveReviewIdentity(slug, worktree, { readReviewStateFn: options.readReviewStateFn });
  const revision = options.reviewedRevision ?? options.revision ?? headRevision(worktree);
  if (options.recordHumanPass) {
    if (!revision) { throw new Error(`Cannot record human approval for ${slug} without a review revision.`); }
    await options.recordHumanPass(revision, message);
    return { stop: false, awaitingApprovals: 0 };
  }
  await refreshSubmittedReviewerAvailability(slug, worktree, revision, reviewState, options);
  const decision = await recordApprovalFn(slug, {
    comment: message || null,
    decidedAt: new Date().toISOString(),
    revision,
    source: providerBacked ? { kind: 'provider', provider: 'forgejo' } : { kind: 'local' },
    promotion: options.approvalPromotion ?? 'verdict',
    result: reviewerResultAttribution(identity || 'reviewer', null),
  }, { missionStore: options.missionStore, lifecycleService: options.lifecycleService });
  if (decision.outcome === 'failed') {
    error(fmt.status('FAIL', `Review outcome "${outcome}" could not be recorded for ${slug}: ${decision.diagnostic}`));
    return { stop: true, awaitingApprovals: 0 };
  }
  if (decision.outcome === 'unchanged') {
    log(fmt.status('INFO', `Review outcome "${outcome}" for ${slug} already recorded (${decision.reason}).`));
  }
  return { stop: false, awaitingApprovals: decision.outcome === 'held' ? decision.awaitingApprovals : 0 };
}

/** Mirror an already-recorded verdict through the existing task projection owner. */
async function mirrorSubmittedReview(slug: string, outcome: string, providerBacked: boolean, worktree: string, options: SubmitReviewOptions, log: (_msg: string) => void): Promise<void> {
  if (outcome === 'approve' && options.approvalPromotion !== 'command') { return; }
  const transitionTaskFn = options.transitionTaskFn || transitionTask;
  const task = providerBacked ? (options.resolveTaskFileFn || resolveTaskFile)(slug, worktree) : null;
  const status = task?.ok ? (options.getTaskStatusFn || getTaskStatus)(task.taskFile!) : null;
  const mirror: ReviewTaskMirror = {
    transition: lane => Promise.resolve(transitionTaskFn(slug, lane, { rootDir: worktree, log })).catch(() => {
      log(fmt.status('WARN', `Could not transition backlog task ${slug} to ${lane}.`));
      return false;
    }),
  };
  await mirrorReviewOutcome(outcome, providerBacked, status, mirror);
}

/** Check that an approve can legally reach `approved` before the external POST. Returns true when the outcome must stop. */
async function checkProviderApproveLegality(slug: string, options: SubmitReviewOptions, error: (_msg: string) => void): Promise<boolean> {
  if (!options.missionStore) {
    error(fmt.status('FAIL', `No Mission authority bound for ${slug}; the review decision cannot be recorded.`));
    return true;
  }
  const legalDiagnostic = await approvalLegalDiagnostic(slug, { missionStore: options.missionStore });
  if (legalDiagnostic) {
    error(fmt.status('FAIL', `Review outcome "approve" could not be recorded for ${slug}: ${legalDiagnostic}`));
    return true;
  }
  return false;
}

export async function submitReviewRound(
  slug: string,
  outcome: string,
  message: string,
  options: SubmitReviewOptions
): Promise<void> {
  const log = options.log || fmt.log.plain;
  const error = options.error || fmt.log.plainError;
  const exit = options.exit || process.exit;
  const isReviewProviderEnabledFn = options.isReviewProviderEnabledFn || options.isForgejoReviewEnabledFn || isProviderEnabled;
  const VALID_OUTCOMES = ['approve', 'request-changes', 'comment'];
  if (!VALID_OUTCOMES.includes(outcome)) {
    error(fmt.status('FAIL', `Unknown review outcome "${outcome}". Valid: ${VALID_OUTCOMES.join(', ')}.`));
    exit(1);
    return;
  }

  const worktree = options.executionContext.missionWorktree;
  options = bindHumanPassRevision(outcome, options, worktree);
  const providerEnabled = isReviewProviderEnabledFn(worktree);

  // Repository-configured pre-review gates (TASK-2457). A gate that exits
  // non-zero blocks the approval. Runs from the review checkout
  // with the mission slug, checkout path, and exact phase in its environment.
  if (outcome === 'approve' && await runPreReviewApproveGates(slug, worktree, options.configuration, log, error)) {
    exit(1);
    return;
  }

  // A verdict is a domain decision, not only a provider comment. Recording it
  // is what returns the mission to the implementer and leaves the round able to
  // be resolved and advanced; the flat review-state write below cannot express
  // it, because it carries no findings.
  if (outcome === 'request-changes') {
    const decision = await recordRequestChangesDecision(slug, outcome, message, options, log, error);
    if (decision === 'failed') { exit(1); return; }
    if (decision === 'answered') { return; }
  }

  // Provider-backed approval is recorded only after a successful publication.
  // The approval is evidence for POMDP unless the integration owner already
  // authorized the lane transition.

  // For provider=none (standalone), skip provider posting and only update review-state
  if (!providerEnabled) {
    await submitLocalReview(slug, outcome, message, worktree, options, log, error, exit);
    return;
  }

  await submitProviderReview(slug, outcome, message, worktree, options, log, error, exit);
}

function bindHumanPassRevision(outcome: string, options: SubmitReviewOptions, worktree: string): SubmitReviewOptions {
  if (outcome === 'approve' && options.recordHumanPass && !options.revision) {
    return { ...options, revision: headRevision(worktree) };
  }
  return options;
}

async function submitLocalReview(slug: string, outcome: string, message: string, worktree: string, options: SubmitReviewOptions, log: (_msg: string) => void, error: (_msg: string) => void, exit: (_code: number) => void): Promise<void> {
  log(fmt.status('INFO', `Review provider is none — skipping provider posting, updating review-state only for ${slug}.`));
  // No external POST can fail here, so record the authoritative approve
  // immediately — before the flat review-state write — mirroring the
  // provider-backed post-success recording.
  if (outcome === 'approve') {
    if (options.recordHumanPass && await checkProviderApproveLegality(slug, options, error)) { exit(1); return; }
    const decision = await recordApprovalDecision(slug, outcome, message, options, log, error);
    if (decision.stop) { exit(1); return; }
    if (decision.awaitingApprovals > 0) {
      log(fmt.status('INFO', `Approval recorded for ${slug}; ${decision.awaitingApprovals} additional reviewer approval${decision.awaitingApprovals === 1 ? '' : 's'} required before integration.`));
      return;
    }
  }
  await mirrorSubmittedReview(slug, outcome, false, worktree, options, log);
  log(fmt.status('PASS', `Review outcome "${outcome}" recorded locally for ${slug}.`));
}

function providerReviewBindings(options: SubmitReviewOptions) {
  const transitionTaskFn = options.transitionTaskFn || transitionTask;
  const readReviewStateFn = options.readReviewStateFn || readReviewState;
  const resolveReviewUserFn = options.resolveReviewUserFn || options.resolveForgejoUserFn || resolveReviewUser;
  const resolveTaskFileFn = options.resolveTaskFileFn || resolveTaskFile;
  const getTaskStatusFn = options.getTaskStatusFn || getTaskStatus;
  return { transitionTaskFn, readReviewStateFn, resolveReviewUserFn, resolveTaskFileFn, getTaskStatusFn };
}

async function providerSubmissionIdentity(slug: string, worktree: string, options: SubmitReviewOptions) {
  const { readReviewStateFn, resolveReviewUserFn } = providerReviewBindings(options);
  const identity = options.recordHumanPass
    ? resolveAuthorizedApproverUser(null, options.configuration) ?? DEFAULT_FORGEJO_USER
    : (await resolveReviewIdentity(slug, worktree, { readReviewStateFn })).identityUser;
  return identity ? resolveReviewUserFn(identity, options.configuration) : null;
}

async function submitProviderReview(slug: string, outcome: string, message: string, worktree: string, options: SubmitReviewOptions, log: (_msg: string) => void, error: (_msg: string) => void, exit: (_code: number) => void): Promise<void> {
  const reviewIdentity = await providerSubmissionIdentity(slug, worktree, options);
  if (!reviewIdentity) {
    error(fmt.status('FAIL', `Cannot determine review identity for ${slug}. Start the review with px review ${slug}, or set FORGEJO_USER.`));
    exit(1);
    return;
  }
  // An approve is the integration gate itself: check legality *before* the
  // external POST so an illegal approve (for example still in `fixing` after a
  // request-changes) fails loudly without ever posting, and record the
  // authoritative decision only after the POST succeeds — a failed POST must
  // never leave an approval on the aggregate that `px integrate` would merge
  // with no approval on the pull request. The recording itself happens below,
  // after the `!result.ok` guard.
  if (outcome === 'approve' && await checkProviderApproveLegality(slug, options, error)) {
    exit(1);
    return;
  }
  const result = await postWorkflowReview(slug, outcome, message, {
    executionContext: options.executionContext,
    revision: options.revision ?? headRevision(worktree),
    expectedRevisions: options.expectedProviderRevisions,
    reviewIdentity: reviewIdentity || undefined,
    readTokenFn: options.readTokenFn,
    postReviewFn: options.postReviewFn,
    postCommentFn: options.postCommentFn,
    getPrAuthorFn: options.getPrAuthorFn,
    writeReviewStateFn: options.writeReviewStateFn,
    createEventFn: options.createEventFn,
    readReviewStateFn: options.readReviewStateFn,
    buildMetadataFooterFn: options.buildMetadataFooterFn,
    log,
    error,
    missionStore: options.missionStore,
    lifecycleService: options.lifecycleService,
    configuration: options.configuration,
  });

  if (!result.ok) {
    exit(1);
    return;
  }

  // A formal review or author-attributed comment is now durable. The Mission
  // owns approval authority independently of the provider's authorship rule.
  if (outcome === 'approve') {
    const decision = await recordApprovalDecision(slug, outcome, message, options, log, error, true);
    if (decision.stop) { exit(1); return; }
    if (decision.awaitingApprovals > 0) {
      log(fmt.status('INFO', `Approval recorded for ${slug}; ${decision.awaitingApprovals} additional reviewer approval${decision.awaitingApprovals === 1 ? '' : 's'} required before integration.`));
      return;
    }
  }

  if (result.skipped && result.reason === 'self-author' && !options.recordHumanPass) {
    const { resolveTaskFileFn, getTaskStatusFn, transitionTaskFn } = providerReviewBindings(options);
    await repairStaleActiveTaskAfterReview(slug, {
      executionContext: options.executionContext, resolveTaskFileFn, getTaskStatusFn, transitionTaskFn, log, error,
    });
    return;
  }
  await mirrorSubmittedReview(slug, outcome, true, worktree, options, log);
}

// ============================================================================
// Command: closeMissionPr
// ============================================================================

export async function closeMissionPr(
  slug: string,
  options: {
    log?: (_msg: string) => void;
    error?: (_msg: string) => void;
    exit?: (_code: number) => void;
    readTokenFn?: typeof readToken;
    readReviewStateFn?: ReviewStateInstanceReader;
    resolveReviewUserFn?: typeof resolveReviewUser;
    resolveForgejoUserFn?: typeof resolveReviewUser;
    closePrFn?: typeof closePr;
    executionContext: LiveMissionExecutionContext;
    configuration?: ParallixConfiguration;
  }
): Promise<void> {
  const log = options.log || fmt.log.plain;
  const error = options.error || fmt.log.plainError;
  const exit = options.exit || process.exit;
  const readTokenFn = options.readTokenFn || readToken;
  const readReviewStateFn = options.readReviewStateFn || readReviewState;
  const resolveReviewUserFn = options.resolveReviewUserFn || options.resolveForgejoUserFn || resolveReviewUser;
  const closePrFn = options.closePrFn || closePr;
  const worktree = options.executionContext.missionWorktree;
  const branch = missionBranchName(slug, worktree);

  let reviewIdentity = (await resolveReviewIdentity(slug, worktree, {
    readReviewStateFn,
  })).identityUser;

  if (!reviewIdentity) {
    error(fmt.status('FAIL', `Cannot determine review identity for ${slug}. Start the review with px review ${slug}, or set FORGEJO_USER.`));
    exit(1);
    return;
  }
  reviewIdentity = resolveReviewUserFn(reviewIdentity, options.configuration);

  const token = readTokenFn(reviewIdentity!, { rootDir: worktree, configuration: options.configuration });
  if (!token) {
    error(fmt.status('FAIL', `No Forgejo token found for user "${reviewIdentity}".`));
    exit(1);
    return;
  }

  log(fmt.status('INFO', `Closing PR for ${branch} as ${reviewIdentity}...`));
  const result = await closePrFn(branch, token, reviewIdentity!, {
    rootDir: worktree,
    configuration: options.configuration,
  }) as Record<string, unknown>;

  if (!result.ok) {
    exit(1);
  }
}

// ============================================================================
// Event CLI Handlers
// ============================================================================

/** One `<key>: [ids]` frontmatter list and the disposition kind it records. */
