import { failureReason, StructuredFailure } from '../domain/failure-reason.js';
import type { MissionLoadResult, MissionVersion } from './domain-ports.js';
import { reviewPreparationNeeded } from '../domain/mission-workflow.js';
import { classifyReboundReason, type ReboundReason } from '../domain/rebound-policy.js';
import { isReviewerPoolExhausted } from '../domain/reviewer-assignment-policy.js';
import { reviewCandidateHandoffCheck, transitionReviewRepair } from './review-repair-lifecycle.js';
import { matchesReviewRecoveryPermit, retainedVerificationApprovalStop, type ReviewOperatorResumePermit } from './review-recovery.js';
import type { ReviewPreparationMissionServices } from "./ports/review-preparation-workflow.js";
/**
 * Review submission for review preparation: choose the reviewer, record legacy checkpoint
 * evidence, bind the review subject to the committed revision, and transition
 * the Mission to review.
 */

import * as path from 'node:path';
import * as fmt from './presentation/cli-format.js';
import { applyImplementerCommand, applyReviewerCommand, beginNextReviewRound, startReview, ConfiguredReviewerEligibility, changeRevision, reviewStatus, currentReviewRound, bindPreparedReviewRevision, openRepairFromReview, reviewFindingId, sameReviewedRevision, type Review } from '../domain/review.js';
import { resolutionCandidate } from './review-repair-lifecycle.js';
import { reviewedChangeCovers, type ChangeIdentityPort } from './approval-coverage.js';
import { agentFamily } from '../domain/agents.js';
import { missionId, type Mission } from '../domain/mission.js';
import type { ReviewPreparationLog, ReviewPreparationMissionServicesPort, ReviewPreparationPublicationCheck, ReviewPreparationResult, ReviewPreparationWorkflowPorts } from "./ports/review-preparation-workflow.js";
import type { VerifiedCheckpointDocument } from "./review-preparation-contract.js";
import type { WorkflowReturnStage } from '../domain/board-event.js';


/**
 * A selection failure that means "no other family is available right now",
 * as opposed to a broken configuration or an unreadable agent policy.
 *
 * Only exhaustion may fall back to self-review. Every other failure — an
 * unreadable agent config, no eligible agents at all, no working launcher —
 * must propagate: silently reviewing your own work is not the right answer to
 * a machine that is misconfigured.
 */
export { isReviewerPoolExhausted } from '../domain/reviewer-assignment-policy.js';

type ReviewPreparationAssignmentOptions = {
  worktree?: string;
  reviewer?: import('../domain/agents.js').AgentFamily;
  eligibleAgentsForStepFn?: ReviewPreparationWorkflowPorts['agentSelection']['eligibleAgentsForStep'];
  selectAgentFn?: ReviewPreparationWorkflowPorts['agentSelection']['selectAgent'];
  log?: (_msg: string) => void;
};

export function resolveReviewPreparationReviewAssignment(
  implementerName: string,
  agentSelection: ReviewPreparationWorkflowPorts['agentSelection'],
  options: ReviewPreparationAssignmentOptions = {},
) {
  const implementer = agentFamily(implementerName);
  const eligibleFn = options.eligibleAgentsForStepFn || agentSelection.eligibleAgentsForStep;
  const selectFn = options.selectAgentFn || agentSelection.selectAgent;
  const log = options.log || fmt.log.plain;
  const configured = eligibleFn('review', { worktree: options.worktree });
  const configuredFamilies = configured.map((candidate: string) => agentFamily(candidate));

  if (options.reviewer) {
    if (!configuredFamilies.includes(options.reviewer)) { throw new Error(`Reviewer ${options.reviewer} is not eligible for review`); }
    return { reviewer: options.reviewer, implementer, reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({ eligible: configuredFamilies, strategy: 'random' }) };
  }
  try {
    const reviewer = agentFamily(selectFn('review', {
      exclude: new Set([implementerName]),
      worktree: options.worktree,
    }));
    return {
      reviewer,
      implementer,
      reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({
        eligible: configuredFamilies,
        strategy: 'random',
      }),
    };
  } catch (error) {
    if (!isReviewerPoolExhausted(error)) { throw error; }
    // The documented single-family escape hatch: this workstation has no other
    // runnable reviewer at this moment. Record the eligibility that actually
    // applied — the implementer's own family — so the round states plainly that
    // it was self-reviewed instead of claiming a reviewer pool it never had.
    log(fmt.status(
      'WARN',
      `No reviewer available besides ${fmt.agent(implementer)}; falling back to self-review for this review preparation. `
      + `${(error as Error).message}`,
    ));
    return {
      reviewer: implementer,
      implementer,
      reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({
        eligible: [implementer],
        strategy: 'random',
      }),
    };
  }
}

export class ReviewSubmissionService {
  private readonly ports: ReviewPreparationWorkflowPorts;

  constructor(ports: ReviewPreparationWorkflowPorts) {
    this.ports = ports;
  }

  resolveReviewPreparationReviewAssignment(implementerName: string, options?: ReviewPreparationAssignmentOptions) {
    return resolveReviewPreparationReviewAssignment(implementerName, this.ports.agentSelection, options);
  }

  /** Check the loaded handoff before entering preparation or performing any effects. */
  async beginPreparation(slug: string, services: Pick<ReviewPreparationMissionServices, 'store' | 'lifecycle'>,
    worktree: string, operatorInvocation?: boolean): Promise<ReviewPreparationPublicationCheck | undefined> {
    const loaded = await services.store.load(missionId(slug));
    const priorReview = priorReviewPreparationReview(loaded);
    const check = handoffCheck(this.ports, loaded, worktree, operatorInvocation);
    const unresolved = loaded.kind === 'found' && loaded.mission.status === 'review' ? unresolvedFindings(slug, priorReview) : null;
    const drift = unresolved ?? check?.();
    if (drift) { throw new StructuredFailure(drift, failureReason('state-machine', 'lifecycle')); }
    await beginLoadedPreparation(slug, services.lifecycle, loaded);
    return check;
  }

  /** Record evidence and move the Mission to review; null means the transition committed. */
  async submit(slug: string, context: SubmissionContext): Promise<ReviewPreparationResult | null> {
    const ports = this.ports;
    const { rootDir, missionDirPath, forgejoUser, checkpoint, occurredAt, missionServicesFn, eligibleAgentsForStepFn, selectAgentFn, log, error } = context;
    const missionServices = await missionServicesFn(rootDir, { missionDir: missionDirPath });

    // architecture invariant: the checkpoint this review preparation verified becomes durable Mission evidence
    // in SQLite. CP-N.md stays an operator-authored input; it is never the
    // authority the review transition reads.
    // Evidence recorded through `px checkpoint record` is already durable, so
    // review preparation re-records only when it verified a legacy checkpoint document.
    const checkpointFailure = await recordLegacyReviewPreparationCheckpoint(slug, checkpoint, missionServices, error);
    if (checkpointFailure) { return checkpointFailure; }

    // The review subject records where the branch is headed. A repository without
    // a detectable primary branch still hands off; the target is nominal here.
    const targetBranch = reviewPreparationTargetBranch(ports, rootDir);
    const existing = await missionServices.store.load(missionId(slug));
    // AC11: capture the commit hash the branch is headed to. A review subject
    // is a git commit hash, never a placeholder, so an approval of A covers A
    // (plus whitelisted bookkeeping) and a moved branch is provably stale.
    const reviewHeadSha = readPreparationHead(ports, rootDir);
    if (!reviewHeadSha) {
      const msg = `Cannot capture the HEAD commit for ${slug}; repair the Git checkout and retry review preparation before starting review.`;
      error(msg);
      return { ok: false, error: msg, failureReason: failureReason('state-machine', 'lifecycle') };
    }
    // A mission that already carries a Review is handing back a later round of
    // the same change, not starting a new review. Restarting it would submit
    // round 1 against a recorded round N and the workflow would reject the
    // review preparation ("A new review round must advance the same pull request or local
    // branch"); the change identity (pull request or branch) is preserved by
    // advancing the existing aggregate instead.
    const priorReview = priorReviewPreparationReview(existing);
    const stopped = stoppedPreparation(slug, priorReview);
    if (stopped) {
      error(stopped.message);
      return { ok: false, error: stopped.message, failureReason: stopped.failureReason };
    }
    // An operator entry treats new commits under an open round as the fix for a
    // human request-changes (TASK-2888): the open round records that decision
    // with the new commits as its answer, and the successor binds the current
    // candidate. A mismatched pull request still refuses through submissionRefusal.
    const reconciled = context.operatorInvocation
      ? reconcileMovedCheckoutReview(ports, context, existing, priorReview, reviewHeadSha) : null;
    const handing = reconciled?.review ?? priorReview;
    const drift = submissionRefusal(ports, slug, context, existing, handing, reviewHeadSha);
    if (drift) {
      error(drift);
      return { ok: false, error: drift, failureReason: failureReason('state-machine', 'lifecycle') };
    }
    if (alreadySubmitted(existing, handing)) { return null; }
    const { reviewer, implementer, reviewerEligibility } = this.resolveReviewPreparationReviewAssignment(forgejoUser, {
      worktree: rootDir,
      reviewer: context.reviewer,
      eligibleAgentsForStepFn,
      selectAgentFn,
      log,
    });
    let review = reviewSubmissionRound(handing, { reviewer, implementer, reviewerEligibility }, context, targetBranch, reviewHeadSha);
    if (reconciled?.rebind) {
      review = bindPreparedReviewRevision(review, changeRevision(reviewHeadSha), { reviewer, implementer, startedAt: context.occurredAt });
    }
    // Repair invalidation has already opened an undecided round. Bind it to
    // the committed repair only when review preparation's gates have passed, retaining
    // the revoked decision and its original subject in the preceding round.
    review = bindCommittedReviewPreparationRepair(review, handing, existing, context, { reviewer, implementer, reviewerEligibility }, reviewHeadSha);
    const transitionResult = await missionServices.lifecycle.transition({
      operationId: `review-preparation-transition-${slug}`,
      missionId: missionId(slug),
      ...(existing.kind === 'found' ? { expectedVersion: existing.version } : {}),
      capabilities: new Set(['mission:transition']),
      command: {
        type: 'submit-for-review',
        gatesPassed: true,
        preparedRevision: changeRevision(reviewHeadSha),
        review,
        reviewerEligibility,
      },
      actor: reviewer,
      occurredAt,
      // Stable across relaunches so the lane-event UNIQUE constraint deduplicates
      // a retried review preparation instead of recording a second entry per attempt.
      idempotencyKey: priorReview ? `review-preparation-${slug}:round-${currentReviewRound(review).number}` : `review-preparation-${slug}`,
    });
    return await finishReviewSubmission(transitionResult, missionServices.store, slug, review, error);
  }
}

async function finishReviewSubmission(result: Awaited<ReturnType<MissionServices['lifecycle']['transition']>>,
  store: MissionServices['store'], slug: string, review: Review, error: ReviewPreparationLog): Promise<ReviewPreparationResult | null> {
  if (result.status === 'completed') { return null; }
  if (result.error?.kind === 'conflict' && await matchingSubmission(store, slug, review)) { return null; }
  const msg = `Mission state transition failed: ${result.error?.message || 'unknown'}.`;
  error(msg);
  const reason = result.error?.failureReason ?? failureReason('state-machine', 'lifecycle', { operation: 'submit-for-review' });
  return { ok: false, error: msg, failureReason: reason, recoveryFailure: { kind: 'review-preparation-verification', error: msg, failureReason: reason } };
}

/** Stage entry records intent, without inventing a Review subject or verification. */
export async function beginReviewPreparation(slug: string, services: Pick<ReviewPreparationMissionServices, 'store' | 'lifecycle'>,
  permit?: ReviewOperatorResumePermit): Promise<{ version: MissionVersion; resumeReview: boolean }> {
  return beginLoadedPreparation(slug, services.lifecycle, await services.store.load(missionId(slug)), permit);
}

/** Begin preparation on admission only when Review does not already own the handoff. */
export async function beginAdmittedReviewPreparation(mission: Mission, services: Pick<ReviewPreparationMissionServices, 'store' | 'lifecycle'>,
  permit: ReviewOperatorResumePermit | null): Promise<MissionVersion | null> {
  const approvedIntegration = mission.status === 'integration' && !mission.reviewPreparationPending
    && mission.review && reviewStatus(mission.review) === 'approved';
  if (approvedIntegration || retainedVerificationApprovalStop(mission)) { return null; }
  const { version } = await beginReviewPreparation(mission.id, services, permit ?? undefined);
  return version;
}

async function beginLoadedPreparation(slug: string, lifecycle: ReviewPreparationMissionServices['lifecycle'],
  loaded: Awaited<ReturnType<MissionServices['store']['load']>>, permit?: ReviewOperatorResumePermit): Promise<{ version: MissionVersion; resumeReview: boolean }> {
  if (loaded.kind !== 'found') { throw new Error(`The operator database holds no Mission ${slug}; review preparation cannot read its recorded contract.`); }
  const { status } = loaded.mission;
  const review = priorReviewPreparationReview(loaded);
  assertPreparationResume(slug, loaded, review, permit);
  // Review entry may be resuming implementation. Only its resolved
  // successor belongs in review preparation.
  const resumeReview = review !== null && reviewStatus(review) === 'awaiting-implementation';
  if (status === 'review' || (status === 'active' && resumeReview)) {
    return { version: loaded.version, resumeReview };
  }
  const result = await lifecycle.transition({
    operationId: `review-preparation:${slug}`, missionId: loaded.mission.id, expectedVersion: loaded.version,
    capabilities: new Set(['mission:transition']), command: { type: 'begin-review-preparation' },
    actor: loaded.mission.assignee ?? 'review', occurredAt: new Date().toISOString(),
    idempotencyKey: `review-preparation:${slug}:${loaded.version}`,
  });
  if (result.status !== 'completed' || !result.value) { throw new StructuredFailure(result.error?.message ?? 'Cannot enter review preparation', result.error?.failureReason ?? failureReason('state-machine', 'lifecycle', { operation: 'begin-review-preparation' })); }
  return { version: result.value.version, resumeReview: false };
}

function assertPreparationResume(slug: string, loaded: Extract<MissionLoadResult, { kind: 'found' }>,
  review: Review | null, permit?: ReviewOperatorResumePermit): void {
  const stopped = stoppedPreparation(slug, review);
  if (stopped && (!permit || !matchesReviewRecoveryPermit(loaded, permit))) {
    throw stopped;
  }
  const approvalStop = retainedVerificationApprovalStop(loaded.mission);
  if (approvalStop) {
    throw new StructuredFailure(approvalStop, failureReason('state-machine', 'lifecycle', { operation: 'review-preparation' }));
  }
}

function stoppedPreparation(slug: string, review: Review | null): StructuredFailure | null {
  if (!review?.intervention || reviewStatus(review) !== 'human-intervention') { return null; }
  return new StructuredFailure(`Review for ${slug} stopped (${review.intervention.reason}). Run px review ${slug} to resume verification`,
    failureReason('workflow-stopped', 'lifecycle', { operation: 'review-preparation' }));
}

/** Reuse the planned checkpoint owner for concrete implementation/evidence repairs. */
export async function recordReviewPreparationFailure(slug: string, diagnostic: string,
  services: Pick<ReviewPreparationMissionServices, 'store' | 'lifecycle' | 'checkpoints'>,
  reason: ReboundReason, returnStage: WorkflowReturnStage): Promise<void> {
  const action = classifyReboundReason(reason).dispatchAction;
  if (action !== 'AutoSendBack') { return; }
  const loaded = await services.store.load(missionId(slug));
  if (loaded.kind !== 'found' || !loaded.mission.assignee) { return; }
  const stopped = stoppedPreparation(slug, priorReviewPreparationReview(loaded));
  if (stopped) { throw stopped; }
  await transitionReviewRepair(slug,
    { destination: 'active', sourceStage: returnStage, expectedVersion: loaded.version }, loaded.mission.assignee, services.store, services.lifecycle);
  if (reason?.kind === 'gate-failure') { return; } // The gate incident already has its own checkpoint owner.
  const current = await services.store.load(missionId(slug));
  if (current.kind !== 'found' || !services.checkpoints.plan) { return; }
  // A pending plan already tells the implementer what remains. Replays add no work.
  if (current.mission.checkpoints.some(cp => !cp.repair?.testsAction?.completedAt
    && (cp.goalCheck.length === 0 || cp.repair && !cp.repair.verified))) { return; }
  if (openRepairFromReview(current.mission.review, current.mission.successCriteria ?? [], current.mission.checkpoints.flatMap(cp => cp.goalCheck))) { return; }
  const number = Math.max(0, ...current.mission.checkpoints.map(cp => Number(cp.name.slice(3)))) + 1;
  const result = await services.checkpoints.plan({
    operationId: `review-preparation-repair:${slug}`, missionId: current.mission.id, expectedVersion: current.version,
    capabilities: new Set(['mission:context']), name: `CP-${number}`, description: `Review preparation repair: ${diagnostic}`.slice(0, 512),
  });
  // Planning enriches recovery; an unavailable optional plan cannot create a new launch gate.
  if (result.status !== 'completed') { return; }
}

type SubmissionContext = {
  operatorInvocation?: boolean;
  reviewer?: import('../domain/agents.js').AgentFamily;
  rootDir: string;
  branch: string;
  missionDirPath: string;
  forgejoUser: string;
  submittedPr: { id: string; url: string | null } | null;
  checkpoint: VerifiedCheckpointDocument | null;
  occurredAt: string;
  missionServicesFn: ReviewPreparationMissionServicesPort;
  eligibleAgentsForStepFn: ReviewPreparationWorkflowPorts['agentSelection']['eligibleAgentsForStep'];
  selectAgentFn: ReviewPreparationWorkflowPorts['agentSelection']['selectAgent'];
  log: ReviewPreparationLog;
  error: ReviewPreparationLog;
};
type MissionServices = Awaited<ReturnType<ReviewPreparationMissionServicesPort>>;

function readPreparationHead(ports: ReviewPreparationWorkflowPorts, worktree: string): string | null {
  try {
    const head = ports.git.git(['-C', worktree, 'rev-parse', 'HEAD']);
    return head.status === 0 ? head.stdout?.trim() || null : null;
  } catch { return null; }
}

function handoffCheck(ports: ReviewPreparationWorkflowPorts,
  loaded: MissionLoadResult, worktree: string, operatorInvocation?: boolean) {
  if (loaded.kind !== 'found') { return undefined; }
  const compare = ports.git.changeIdentity?.(worktree).sameReviewedChange;
  const handoff = reviewCandidateHandoffCheck(loaded.mission, worktree, compare, operatorInvocation);
  return handoff ? (revision = readPreparationHead(ports, worktree)) => handoff.check(revision) : undefined;
}

/**
 * An operator entry treats new commits under an open round as the fix for a
 * human request-changes: the open round records the decision attributed to the
 * human operator, the new commits are its answer, and the successor binds the
 * current candidate. The operator source keeps reviewer statistics from
 * counting the decision as a reviewer send-back.
 */
function reconcileMovedCheckoutReview(ports: ReviewPreparationWorkflowPorts, context: SubmissionContext,
  existing: MissionLoadResult, priorReview: Review | null, reviewHeadSha: string): { review: Review; rebind?: boolean } | null {
  if (existing.kind !== 'found' || existing.mission.status !== 'review'
    || existing.mission.reviewPreparationPending || !priorReview) { return null; }
  const subject = resolutionCandidate(existing.mission);
  const compare: ChangeIdentityPort['sameReviewedChange'] | undefined = ports.git.changeIdentity?.(context.rootDir)?.sameReviewedChange;
  const head = changeRevision(reviewHeadSha);
  if (!subject || !compare || reviewedChangeCovers(compare, subject, head)) { return null; }
  const review = existing.mission.review!;
  if (currentReviewRound(review).decision) {
    // A decided round owes no new decision; its successor binds the current candidate.
    return { review: priorReview, rebind: true };
  }
  if (reviewStatus(review) !== 'awaiting-review') { return null; }
  // The decision judges the candidate the open round was opened on; the new
  // commits stay the diff under review as the response's resulting revision.
  const reviewedRevision = currentReviewRound(review).subject.revision;
  const finding = { id: reviewFindingId('branch-moved-under-open-round'),
    summary: `The branch moved to ${reviewHeadSha} under the open round; the new commits are the answer.`, location: null };
  const decided = applyReviewerCommand(review, { type: 'request-changes',
    source: { kind: 'operator', author: 'operator' }, decidedAt: context.occurredAt, comment: null,
    revision: reviewedRevision, findings: [finding] });
  const answered = applyImplementerCommand(decided, { type: 'submit-resolution', respondedAt: context.occurredAt,
    resultingRevision: head,
    resolutions: [{ findingId: finding.id, kind: 'fixed', evidence: `Committed the branch move through ${reviewHeadSha}.` }] });
  return { review: answered };
}

function submissionRefusal(ports: ReviewPreparationWorkflowPorts, slug: string, context: SubmissionContext,
  existing: MissionLoadResult, priorReview: Review | null, revision: string): string | null | undefined {
  const { rootDir, operatorInvocation } = context;
  return unresolvedFindings(slug, priorReview)
    ?? (priorReview ? submittedPullRequestMismatch(priorReview, context) : null)
    ?? handoffCheck(ports, existing, rootDir, operatorInvocation)?.(revision);
}

function alreadySubmitted(existing: MissionLoadResult, review: Review | null): boolean {
  if (existing.kind !== 'found' || existing.mission.status !== 'review' || !review
    || existing.mission.reviewPreparationPending || reviewPreparationNeeded(existing.mission)) { return false; }
  const status = reviewStatus(review);
  return status === 'approved' || status === 'awaiting-review';
}

function unresolvedFindings(slug: string, review: Review | null): string | null {
  return review && reviewStatus(review) === 'awaiting-implementation'
    ? `Review findings for ${slug} are awaiting an implementer resolution; record the actual finding dispositions before starting the next round.`
    : null;
}

function submittedPullRequestMismatch(review: Review, { branch, submittedPr }: SubmissionContext): string | null {
  const { change } = currentReviewRound(review).subject;
  if (change.kind !== 'pull-request' || !submittedPr) { return null; }
  return change.id === submittedPr.id && change.sourceBranch === branch ? null
    : `Review preparation expected pull request #${change.id} for ${change.sourceBranch}, but published #${submittedPr.id} for ${branch}.`;
}

async function matchingSubmission(store: MissionServices['store'], slug: string, attempted: Review): Promise<boolean> {
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found' || loaded.mission.status !== 'review' || loaded.mission.reviewPreparationPending
    || !loaded.mission.review?.rounds?.length || reviewStatus(loaded.mission.review) !== 'awaiting-review') { return false; }
  const recorded = currentReviewRound(loaded.mission.review);
  const submitted = currentReviewRound(attempted);
  return recorded.number === submitted.number && sameReviewedRevision(recorded.subject, submitted.subject);
}

async function recordLegacyReviewPreparationCheckpoint(slug: string, checkpoint: VerifiedCheckpointDocument | null, missionServices: MissionServices, error: ReviewPreparationLog): Promise<ReviewPreparationResult | null> {
  const { finalCheckpoint, checkpointContent, evidenceRows } = checkpoint ?? { finalCheckpoint: null, checkpointContent: '', evidenceRows: [] };
  if (finalCheckpoint) {
    const checkpointName = path.basename(finalCheckpoint).replace(/\.md$/, '');
    const nextActionMatch = checkpointContent.match(/^[ \t]*(?:\*\*)?Next action(?:\*\*)?:[ \t]*(\S.*)$/mi);
    const checkpointOutcome = await missionServices.checkpoints.record({
      operationId: `review-preparation-checkpoint-${slug}`,
      missionId: missionId(slug),
      capabilities: new Set(['checkpoint:record']),
      checkpoint: {
        missionId: missionId(slug),
        name: checkpointName,
        rawFilename: path.basename(finalCheckpoint),
        firstLine: (checkpointContent.split('\n')[0] || '').replace(/^#+\s*/, ''),
        goalCheck: evidenceRows.map((row) => {
          const cells = row.split('|').slice(1, -1).map((cell) => cell.trim());
          return { criterion: cells[0] || '', evidence: cells[1] || '' };
        }),
        nextActionText: nextActionMatch ? nextActionMatch[1].trim() : 'Review the handed-off change.',
      },
    });
    if (checkpointOutcome.status !== 'completed') {
      const msg = `Recording checkpoint ${checkpointName} failed: ${checkpointOutcome.error?.message || 'unknown'}.`;
      error(msg);
      return { ok: false, error: msg, failureReason: failureReason('state-machine', 'lifecycle') };
    }
  }

  return null;
}

function reviewPreparationTargetBranch(ports: ReviewPreparationWorkflowPorts, rootDir: string): string {
  let targetBranch = 'main';
  try {
    targetBranch = ports.missionUtils.getPrimaryBranch(rootDir) || 'main';
  } catch {
    targetBranch = 'main';
  }
  return targetBranch;
}

function priorReviewPreparationReview(existing: Awaited<ReturnType<MissionServices['store']['load']>>) {
  const loadedReview = existing.kind === 'found' && 'review' in existing.mission
    ? existing.mission.review
    : null;
  // A review with no round carries no change identity to advance, so it is
  // treated as no review at all rather than read for a current round.
  const priorReview = loadedReview && loadedReview.rounds?.length > 0 ? loadedReview : null;
  return priorReview;
}

function reviewSubmissionRound(reviewForReviewPreparation: import('../domain/review.js').Review | null, assignment: ReturnType<ReviewSubmissionService["resolveReviewPreparationReviewAssignment"]>, context: SubmissionContext, targetBranch: string, reviewHeadSha: string): import('../domain/review.js').Review {
  const { reviewer, implementer, reviewerEligibility } = assignment;
  const { occurredAt: startedAt, submittedPr, branch } = context;
  return reviewForReviewPreparation
    ? (reviewStatus(reviewForReviewPreparation) === 'ready-for-next-round'
      ? beginNextReviewRound(reviewForReviewPreparation, reviewer, implementer, startedAt, reviewerEligibility)
      // Undecided round: this review preparation is a resubmission of the round already
      // recorded (a relaunch, a retried CLI invocation), so it is submitted
      // unchanged rather than rewritten.
      : reviewForReviewPreparation)
    : startReview({
      change: submittedPr
        ? {
          kind: 'pull-request' as const,
          provider: 'forgejo',
          id: submittedPr.id,
          url: submittedPr.url,
          sourceBranch: branch,
          targetBranch,
        }
        : {
          kind: 'local-branch' as const,
          sourceBranch: branch,
          targetBranch,
        },
      revision: changeRevision(reviewHeadSha),
    }, reviewer, implementer, startedAt, reviewerEligibility);
}

function bindCommittedReviewPreparationRepair(review: import('../domain/review.js').Review, priorReview: import('../domain/review.js').Review | null, existing: Awaited<ReturnType<MissionServices['store']['load']>>, context: SubmissionContext, assignment: ReturnType<ReviewSubmissionService["resolveReviewPreparationReviewAssignment"]>, reviewHeadSha: string): import('../domain/review.js').Review {
  const { reviewer, implementer } = assignment;
  const startedAt = context.occurredAt;
  if (priorReview && existing.kind === 'found' && reviewStatus(review) === 'awaiting-review'
    && reviewPreparationNeeded(existing.mission)) {
    return bindPreparedReviewRevision(review, changeRevision(reviewHeadSha), { reviewer, implementer, startedAt });
  }
  return review;
}
