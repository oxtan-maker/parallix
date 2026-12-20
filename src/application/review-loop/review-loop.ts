import { reviewPreparationNeeded } from '../../domain/mission-workflow.js';
/**
 * The application-owned autonomous review loop.
 *
 * Start preparation (implementer identity, the start review preparation, reviewer
 * selection, the round state), the round sequence, and the lifetime action
 * escalation are decided here. Each round runs the reviewing half
 * (`reviewer-phase.ts`) and, unless the reviewer approved, the implementer half
 * (`implementer-phase.ts`). Mechanisms are reached only through the typed ports
 * in `../ports/review-round.ts`.
 */
import { recordHumanCorrection, revokeForHumanCorrection } from './human-correction.js';
import { backlogMirrorOwnership, missionId } from '../../domain/mission.js';
import { currentReviewRound, decidedRevisionOf, reviewStatus, sameReviewedChange, type PullRequestReference } from '../../domain/review.js';
import { movedCheckoutUnderOpenRound, pendingTestsRepairHandoff, transitionReviewRepair } from '../review-repair-lifecycle.js';
import { DECLARED_GATES_RETURN_STAGE } from '../../domain/board-event.js';
import { rebaseImplementer, recordImplementerLaunch } from '../rebase-identity.js';
import type { ReviewPreparationFacts, HumanReviewFeedback, ReviewLoopPorts, ReviewLoopRequest, ReviewLoopState } from '../ports/review-round.js';
import { runReviewerPhase } from './reviewer-phase.js';
import { runImplementerPhase } from './implementer-phase.js';
import { reconciledHumanFeedback, runPolicyTestsAction, runSelectedTestsRepair, type PolicyTestsStep } from './policy-action.js';
import { DEFAULT_REBOUNDS_PER_ROUND, operatorOverridesRound, ReviewRound, stopIfControllerSuperseded, type LoopContext } from './round.js';
import { recoverApprovalAfterPreparation, reviewRequestAfterPreparation, routeVerificationAction, settleResumedApproval, stopIfReviewEscalated, stopIfReviewRebasePaused, type Start } from './entry-route.js';
import { abortConcurrentPolicyRound, settleConcurrentPolicyRound, type ConcurrentAgentVerdict } from './concurrent-policy-round.js';
import { effectiveReviewActionLimit, isReviewActionLimitReached, loadReviewActionCount, reserveOperatorFreshRound } from './action-limit.js';
import { DEFAULT_REVIEW_ACTION_LIMIT } from '../ports/review-action-history.js';
import { stopOnSubmittedHandoffDrift } from './completed-repair-handoff.js';
import { resumeRecordedRejection } from './provider-observations.js';
import { selectReviewEntry } from '../review-entry-availability.js';

type Output = Pick<LoopContext, 'emit' | 'exit'>;
type RoundResult = 'stop' | 'next-round' | 'revoked' | 'replan' | 'approved' | 'repaired';

/** Explicit operator selection updates the lifecycle authority; otherwise resume its assignment. */
async function resolveImplementer(slug: string, requested: string | undefined, persisted: ReviewLoopState | null, ports: ReviewLoopPorts, out: Output, dryRun: boolean): Promise<string> {
  if (ports.missionStore) {
    const actual = await rebaseImplementer(ports.missionStore, slug);
    if (!actual) { throw new Error(`Mission ${slug} has no database-assigned implementer`); }
    if (requested && requested !== actual) {
      if (!dryRun) { await recordImplementerLaunch(slug, requested, ports.missionStore, ports.lifecycle); }
      return requested;
    }
    out.emit({ kind: 'implementer-derived', implementer: actual });
    return actual;
  }
  let implementer = requested;
  if (!implementer && persisted?.implementer) {
    implementer = persisted.implementer;
    out.emit({ kind: 'implementer-resumed', implementer: implementer });
  }
  if (!implementer && ports.task.task.ok) {
    implementer = ports.task.implementer() || undefined;
    if (implementer) { out.emit({ kind: 'implementer-derived', implementer: implementer }); }
  }
  if (!implementer) {
    implementer = 'autonomous';
    out.emit({ kind: 'implementer-unresolved', slug: slug });
  }
  return implementer;
}

/**
 * A missing Backlog task file stops the loop, except for a DB-owned Mission
 * whose lifecycle is DB-authoritative.
 */
async function stopsOnMissingTaskFile(slug: string, ports: ReviewLoopPorts, out: Output): Promise<boolean> {
  if (ports.task.task.ok) { return false; }
  const stored = ports.missionStore ? await ports.missionStore.load(missionId(slug)) : null;
  const ownership = stored?.kind === 'found'
    ? backlogMirrorOwnership(stored.mission)
    : backlogMirrorOwnership({ id: missionId(slug), waveParentId: null });
  if (ownership.kind === 'none') {
    out.emit({ kind: 'adhoc-without-task', slug: slug });
    return false;
  }
  ports.task.reportUnresolved();
  out.exit(1);
  return true;
}

/**
 * A declared-gate validation failure is the mission author's to fix, so the
 * Mission bounces back to active with the reason recorded. Every other failure
 * reports the route back to the operator.
 */
async function reportFailedStartReviewPreparation(start: Start, implementer: string, reviewPreparation: ReviewPreparationFacts, ports: ReviewLoopPorts, out: Output): Promise<void> {
  const { slug } = start;
  if (reviewPreparation.reason === 'validation-failed' && !reviewPreparation.recoveryAttempted) {
    if (ports.missionStore) { await transitionReviewRepair(slug,
      { destination: 'active', sourceStage: DECLARED_GATES_RETURN_STAGE }, implementer, ports.missionStore, ports.lifecycle); }
    await ports.task.mirror('active');
    out.emit({ kind: "review-preparation-validation-failed", slug: slug });
    const recorded = (await ports.state.read()) ?? ports.state.create({});
    recorded.metadata = { ...recorded.metadata, gateFailureReason: 'validation-failed', gateFailureError: reviewPreparation.error };
    await ports.state.persist(recorded);
    return;
  }
  out.emit({ kind: "review-preparation-failed", branch: ports.branch, error: reviewPreparation.error });
  if (reviewPreparation.failureReason?.source !== 'forgejo') { out.emit({ kind: 'start-guidance', slug }); }
}

async function assertRecordedPullRequest(slug: string, pullRequest: PullRequestReference | null, ports: ReviewLoopPorts): Promise<void> {
  const recorded = pullRequest ? (await ports.state.read())?.pullRequest : null;
  if (recorded && pullRequest && !sameReviewedChange(recorded, pullRequest)) {
    throw new Error(`Review for ${slug} is bound to PR #${recorded.id}; the provider returned PR #${pullRequest.id}.`);
  }
}

async function performStartReviewPreparation(start: Start, implementer: string, ports: ReviewLoopPorts, out: Output): Promise<{ pullRequest: PullRequestReference | null } | null> {
  const { slug } = start;
  if (!ports.reviewPreparation) {
    out.emit({ kind: "review-preparation-unbound", slug: slug });
    out.exit(1);
    return null;
  }
  const taskStatus = ports.task.task.ok ? ports.task.status() : null;
  out.emit({ kind: "review-preparation-starting", branch: ports.branch, taskStatus: taskStatus, slug: slug });
  const reviewPreparation = await ports.reviewPreparation.reviewPreparation(implementer);
  if (reviewPreparation?.gatekeeperPushedBack) {
    out.emit({ kind: "review-preparation-blocked", branch: ports.branch, taskStatus: taskStatus });
    out.exit(1);
    return null;
  }
  if (!reviewPreparation?.ok) {
    await reportFailedStartReviewPreparation(start, implementer, reviewPreparation || {}, ports, out);
    const diagnostic = reviewPreparation?.error;
    if (typeof diagnostic === 'string' && diagnostic) { await ports.output.onAutonomousStop?.(diagnostic); }
    out.exit(1);
    return null;
  }
  if (!ports.provider) { return { pullRequest: null }; }
  const healed = ports.provider.openPullRequest();
  if (!healed) {
    out.emit({ kind: 'missing-review-pr', branch: ports.branch });
    out.emit({ kind: 'start-guidance', slug: slug });
    out.exit(1);
    return null;
  }
  await assertRecordedPullRequest(slug, healed, ports);
  out.emit({ kind: "review-preparation-healed", id: healed.id, branch: ports.branch });
  return { pullRequest: healed };
}

async function prepareStart(start: Start, skipReviewPreparation: boolean, implementer: string, ports: ReviewLoopPorts, out: Output): Promise<{ pullRequest: PullRequestReference | null } | null> {
  const { dryRun, isContinue } = start;
  const providerStart = await prepareProviderStart(start, ports, out);
  if (providerStart === null) { return null; }
  const { pullRequest } = providerStart;
  await assertRecordedPullRequest(start.slug, pullRequest, ports);
  const required = await continuesReviewPreparation(start, ports, skipReviewPreparation);
  if (dryRun || !required && (isContinue
    || await recordedReviewPreparationCanBeSkipped(start, skipReviewPreparation || pullRequest !== null, ports))) {
    return providerStart;
  }
  return await performStartReviewPreparation(start, implementer, ports, out);
}

async function startState(persisted: ReviewLoopState | null, identity: { reviewer: string; implementer: string }, pullRequest: PullRequestReference | null, dryRun: boolean, ports: ReviewLoopPorts, out: Output): Promise<ReviewLoopState> {
  let state: ReviewLoopState;
  if (persisted) {
    state = ports.state.resume(persisted);
    state.reviewer = identity.reviewer;
    state.implementer = identity.implementer;
    if (!dryRun) {
      await settleResumedApproval(state, ports);
      await ports.state.persist(state);
    }
  } else {
    state = ports.state.create(identity);
  }
  if (pullRequest) { state.pullRequest = pullRequest; }
  if (persisted && state.round > 1 && !dryRun) {
    out.emit({ kind: 'review-resumed', round: state.round, phase: state.phase });
  }
  return state;
}

/**
 * An approval is terminal in the round state machine.  The human who requested
 * changes is the operator of record for revoking it; on success the Review
 * reopens and the loop restarts to open the next round, which finds the
 * correction unconsumed.  Otherwise stop with guidance; reconciliation left
 * the correction unconsumed for a retry.
 */
async function handleApprovedRoundCorrection(context: LoopContext, feedback: HumanReviewFeedback): Promise<'stop' | 'revoked'> {
  const revoked = await revokeForHumanCorrection(context.ports, context.state.round, feedback);
  if (revoked?.ok) {
    context.emit({ kind: 'approved-round-revoked', slug: context.slug, round: context.state.round, operator: feedback.author });
    return 'revoked';
  }
  context.emit({ kind: 'approved-round-correction', slug: context.slug, round: context.state.round, ...(revoked?.ok === false ? { diagnostic: revoked.diagnostic } : {}) });
  await context.escalateToHumanReview('APPROVED_ROUND_HUMAN_CORRECTION');
  return 'stop';
}

async function handleHumanCorrection(context: LoopContext, round: ReviewRound, feedback: HumanReviewFeedback | null): Promise<RoundResult | null> {
  if (feedback?.disposition !== 'REQUEST_CHANGES' || feedback.state !== 'current') { return null; }
  if (context.state.phase === 'approved') { return await handleApprovedRoundCorrection(context, feedback); }
  round.blockingFindings = [...feedback.findings];
  round.humanFeedback = `${feedback.author} (${feedback.source}): ${feedback.reason}`;
  if (!context.dryRun) {
    const recorded = await recordHumanCorrection(context, round, feedback);
    if (recorded !== 'recorded') { return recorded; }
  }
  context.state.disposition = 'REQUEST_CHANGES';
  return await runImplementerPhase(context, round, 'REQUEST_CHANGES');
}

async function runAutomatedReview(context: LoopContext, round: ReviewRound,
  dismissedApproval: boolean, repairSelected: boolean): Promise<RoundResult> {
  const resumesRepair = context.state.phase === 'fixing' && (repairSelected || operatorOverridesRound(context, round.attempt))
    || context.state.phase === 'pending-approval' && repairSelected;
  const reviewed = await runReviewerPhase(context, round, dismissedApproval).catch(async error => {
    await abortConcurrentPolicyRound(context, round);
    throw error;
  });
  const concurrent = await settleConcurrentPolicyRound(context, round, concurrentAgentVerdict(reviewed));
  if (concurrent === 'stop') { return 'stop'; }
  if (concurrent === 'human-correction') {
    return await handleHumanCorrection(context, round, round.concurrentHumanCorrection!) ?? 'stop';
  }
  if (concurrent !== 'joined' && 'outcome' in reviewed) { return reviewed.outcome; }
  if (resumesRepair && 'reviewState' in reviewed) { return await runImplementerPhase(context, round, reviewed.reviewState); }
  return await continueAfterVerdict(context, round, reviewed);
}

function concurrentAgentVerdict(reviewed: Awaited<ReturnType<typeof runReviewerPhase>>): ConcurrentAgentVerdict {
  if ('outcome' in reviewed) { return reviewed.outcome === 'approved' ? 'passed' : 'stopped'; }
  return reviewed.reviewState === 'APPROVED' ? 'passed' : 'failed';
}

/** Review owns the aggregate verdict; once durable, policy owns the next automatic action. */
async function continueAfterVerdict(context: LoopContext, round: ReviewRound,
  reviewed: Awaited<ReturnType<typeof runReviewerPhase>>): Promise<RoundResult> {
  for (;;) {
    const selected = await runPolicyTestsAction(context, true, round.attempt, await judgedRevision(context));
    if (selected === 'ran') { continue; }
    if (selected === 'repaired') { return 'repaired'; }
    if (selected === 'repair-tests') {
      return await runSelectedTestsRepair(context, round, 'reviewState' in reviewed ? reviewed.reviewState : context.state.disposition);
    }
    if (selected === 'repair' && 'reviewState' in reviewed) {
      return await runImplementerPhase(context, round, reviewed.reviewState);
    }
    // The reviewing half approved this revision while its check failed, so the round holds no
    // changes-requested verdict to answer. The repair brief is the failed check itself; dropping the
    // selection here would leave a policy decision with no effect.
    if (selected === 'repair' && 'outcome' in reviewed && reviewed.outcome === 'approved') {
      return await runImplementerPhase(context, round, context.state.disposition);
    }
    return 'stop';
  }
}

/** The revision the recorded verdict actually judged; the follow-up decision is asked on that identity. */
async function judgedRevision(context: LoopContext): Promise<string | null> {
  if (!context.ports.missionStore) { return null; }
  const loaded = await context.ports.missionStore.load(missionId(context.slug));
  return loaded.kind === 'found' && loaded.mission.review
    ? decidedRevisionOf(currentReviewRound(loaded.mission.review)) : null;
}

/** One round: the reviewing half, then the implementer's answer to it. */
async function runRound(context: LoopContext, attempt: number, selected: PolicyTestsStep): Promise<RoundResult> {
  if (await stopIfControllerSuperseded(context, `round ${attempt}`)) { return 'stop'; }
  if (await stopOnSubmittedHandoffDrift(context, undefined, attempt)) { return 'stop'; }
  context.emit({ kind: 'round-started', attempt: attempt, actionLimit: effectiveReviewActionLimit(context) });
  if (attempt > context.state.round) { context.state.advanceRound(); }
  const round = new ReviewRound(attempt, context);
  await resumeRecordedRejection(context);
  const humanFeedback = await reconciledHumanFeedback(context);
  // Human correction is newer authority than a provider approval; enter fixing directly.
  const corrected = await handleHumanCorrection(context, round, humanFeedback);
  if (corrected) { return corrected; }
  if (selected === 'repair-tests') { return await runSelectedTestsRepair(context, round, context.state.disposition); }
  return await runAutomatedReview(context, round,
    Boolean(humanFeedback?.state === 'dismissed' && humanFeedback.approval), selected === 'repair');
}

async function resetAtEntry(request: ReviewLoopRequest, persisted: ReviewLoopState | null, ports: ReviewLoopPorts, out: Output): Promise<ReviewLoopState | null> {
  if (!request.reset || request.dryRun || !await ports.state.reset()) { return persisted; }
  out.emit({ kind: 'review-reset', slug: request.slug });
  return await ports.state.read();
}

function operatorContinuation(request: ReviewLoopRequest, round: number): Pick<LoopContext,
  'operatorOverrideRound' | 'operatorAllowanceRecoveryRound' | 'operatorAllowanceReserved'> {
  // Preparation may already have opened the next round. A recovery marker retains
  // the stopped round the operator authorized, so the fresh round returns to policy.
  const operatorOverrideRound = request.operatorOverrideRound === null ? undefined
    : request.operatorOverrideRound ?? request.operatorAllowanceRecoveryRound ?? (request.operatorInvocation ? round : undefined);
  return {
    ...(operatorOverrideRound === undefined ? {} : { operatorOverrideRound }),
    ...(request.operatorAllowanceRecoveryRound === undefined
      ? {} : { operatorAllowanceRecoveryRound: request.operatorAllowanceRecoveryRound }),
    operatorAllowanceReserved: request.operatorAllowanceReserved ?? false,
  };
}

function continuationRequest(context: LoopContext, request: ReviewLoopRequest): ReviewLoopRequest {
  // Apply the override once. Replaying it here can erase a fallback author's saved response.
  return { ...request, isContinue: true, reset: false, implementer: undefined,
    effectiveActionLimit: effectiveReviewActionLimit(context),
    operatorAllowanceReserved: context.operatorAllowanceReserved };
}

async function runOwnedReviewLoop(request: ReviewLoopRequest, ports: ReviewLoopPorts, restarted = false): Promise<void> {
  const { slug } = request;
  const out: Output = { emit: event => ports.output.emit(event), exit: code => ports.output.exit(code) };
  const start = reviewStart(request);
  const actionLimit = request.actionLimit ?? DEFAULT_REVIEW_ACTION_LIMIT;
  let persisted = await ports.state.read();
  if (await stopIfReviewEscalated(start, persisted, ports, out)) { return; }
  if (await stopIfReviewRebasePaused(start, ports, out)) { return; }
  persisted = await resetAtEntry(request, persisted, ports, out);
  const implementer = await resolveImplementer(slug, request.implementer, persisted, ports, out, start.dryRun);
  if (await stopsOnMissingTaskFile(slug, ports, out)) { return; }
  const route = await routeVerificationAction(request, start, persisted, implementer, ports, out);
  if (route === 'stop') { return; }
  const enteredRound = persisted?.round;
  const prepared = await prepareStart(start, request.skipReviewPreparation ?? false, implementer, ports, out);
  if (!prepared) { return; }
  // Preparation or a concurrent submit may have advanced the authoritative round.
  persisted = await ports.state.read();
  request = reviewRequestAfterPreparation(request, route, enteredRound, persisted);
  const selected = await selectReviewEntry({
    preferredReviewer: request.reviewer, implementer, isContinue: start.isContinue, persisted,
    dryRun: start.dryRun, providerEnabled: Boolean(ports.provider), slug,
  }, ports, out);
  if (!selected) {
    out.exit(1);
    return;
  }
  const identities = { implementer, reviewer: selected.reviewer };
  const state = await startState(persisted, identities, prepared.pullRequest, start.dryRun, ports, out);
  const continuation = operatorContinuation(request, state.round);
  const context: LoopContext = {
    ...out, ...start, ports, state, identities, actionLimit, actionCount: 0,
    recordedEntry: selected.recordedEntry,
    ...(request.effectiveActionLimit === undefined ? {} : { effectiveActionLimit: request.effectiveActionLimit }),
    ...continuation,
    operatorInvocation: request.operatorInvocation ?? false,
    ...(request.operatorInvocation ? { recoverApprovalAfterPreparation: () => recoverApprovalAfterPreparation(request, start, state, ports, out) } : {}),
    ...loopSettings(request),
    initialRound: state.round,
    escalateToHumanReview: async (reason, diagnostic = reason) => {
      state.disposition = state.disposition || reason;
      state.metadata = { ...state.metadata, humanEscalationReason: reason, humanEscalatedAt: new Date().toISOString() };
      await ports.state.persist(state);
      // The mission now waits on a human; publish why (TASK-2373 SC10).
      await ports.output.onAutonomousStop?.(diagnostic);
      out.emit({ kind: 'reviewer-escalated', reason: reason });
    },
  };
  if (!await loadReviewActionCount(context)) { return; }
  const effectiveActionLimit = effectiveReviewActionLimit(context);
  context.emit({ kind: 'review-started', slug, implementer, reviewer: identities.reviewer, branch: ports.branch, focus: context.focus, actionLimit: effectiveActionLimit, intervalMs: ports.polling.intervalMs, timeoutMs: ports.polling.timeoutMs, verbose: start.verbose, dryRun: start.dryRun });
  await runReviewRounds(context, { ...request, effectiveActionLimit, ...continuation }, restarted);
}

async function runReviewRounds(context: LoopContext, request: ReviewLoopRequest, restarted: boolean): Promise<void> {
  const { ports } = context;
  for (let attempt = context.initialRound;;) {
    reserveOperatorFreshRound(context, attempt);
    const tests = await runPolicyTestsAction(context, false, attempt);
    if (tests === 'stop' || tests === 'none') { return; }
    if (tests === 'ran') { continue; }
    if (tests === 'repaired') { await runOwnedReviewLoop(continuationRequest(context, request), ports, restarted); return; }
    const outcome = await runRound(context, attempt, tests);
    // Policy evaluation and re-planning are not review-step actions.
    if (outcome === 'replan') { continue; }
    attempt += 1;
    if (outcome === 'stop') { return; }
    if (outcome === 'repaired' || outcome === 'next-round'
      && await continuesReviewPreparation({ slug: context.slug, dryRun: context.dryRun, isContinue: true }, ports)) {
      await runOwnedReviewLoop(continuationRequest(context, request), ports, restarted);
      return;
    }
    // The policy chooses the next action on the durable approved state.
    if (outcome === 'approved') {
      if (await settleApproval(context) === 'repaired') {
        await runOwnedReviewLoop(continuationRequest(context, request), ports, restarted);
      }
      return;
    }
    // A revoked approval reopened the Review: start again as a continuation
    // so the review preparation opens the next round.  One restart per run bounds it.
    if (outcome === 'revoked') {
      if (restarted) {
        await context.escalateToHumanReview('APPROVED_ROUND_HUMAN_CORRECTION');
        return;
      }
      await runOwnedReviewLoop(continuationRequest(context, request), ports, true);
      return;
    }
  }
}

/** Return an approved round to the next-action owner before opening its human turn. */
async function settleApproval(context: LoopContext): Promise<'done' | 'repaired'> {
  for (;;) {
    const tests = await runPolicyTestsAction(context, true);
    if (tests === 'ran') { continue; }
    if (tests === 'repair-tests') {
      const result = await runSelectedTestsRepair(context, new ReviewRound(context.state.round, context), context.state.disposition);
      if (result === 'approved') { continue; }
      return result === 'repaired' ? 'repaired' : 'done';
    }
    return tests === 'repaired' ? 'repaired' : 'done';
  }
}

/**
 * Run the autonomous review loop for one Mission. A second in-process
 * controller for the same worktree is told how to resume instead of racing the
 * active one; a cross-process loser is stopped at each authoritative boundary.
 */
export async function runReviewLoop(request: ReviewLoopRequest, ports: ReviewLoopPorts): Promise<void> {
  if (!ports.lock.tryAcquire()) {
    ports.output.emit({ kind: 'controller-active', slug: request.slug });
    return;
  }
  try {
    await runOwnedReviewLoop(request, ports);
  } catch (error) {
    if (!isReviewActionLimitReached(error)) { throw error; }
  } finally {
    ports.lock.release();
  }
}

async function prepareProviderStart(start: Start, ports: ReviewLoopPorts, out: Output): Promise<{ pullRequest: PullRequestReference | null } | null> {
  const { dryRun } = start;
  let pullRequest: PullRequestReference | null = null;
  if (!dryRun && ports.provider) {
    if (!await ports.provider.ensureReachable()) {
      out.exit(1);
      return null;
    }
    pullRequest = ports.provider.openPullRequest();
    if (pullRequest) {
      out.emit({ kind: 'review-pr-confirmed', id: pullRequest.id, branch: ports.branch });
    }
  } else if (start.verbose && !dryRun && !ports.provider) {
    out.emit({ kind: 'local-provider' });
  }
  return { pullRequest };
}

async function continuesReviewPreparation(start: Pick<Start, 'slug' | 'dryRun' | 'isContinue' | 'operatorInvocation'>, ports: ReviewLoopPorts,
  skipReviewPreparation = false): Promise<boolean> {
  const { slug, dryRun, isContinue } = start;
  const store = ports.missionStore;
  if (!store || dryRun) { return false; }
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found') { return false; }
  const { mission } = loaded;
  const { review } = mission;
  if (!review?.rounds?.length) { return false; }
  // Verification resumed from active must submit its recorded approval under the Review lane first.
  const status = reviewStatus(review);
  if (mission.status === 'active' && status === 'approved') { return true; }
  if (!reviewPreparationNeeded(mission)) {
    return operatorReconcilesMovedCheckout(start, skipReviewPreparation, mission, ports);
  }
  return isContinue || mission.status === 'review' && !skipReviewPreparation
    || status === 'ready-for-next-round'
    || pendingTestsRepairHandoff(mission, ports.worktree, ports.preReview.sameReviewedChange) !== null;
}

/**
 * An operator entry continues a moved checkout under an open round through review
 * preparation, which records the human decision when it submits (TASK-2888). A
 * caller that already ran the preparation skips this reconciliation.
 */
function operatorReconcilesMovedCheckout(start: Pick<Start, 'operatorInvocation'>, skipReviewPreparation: boolean,
  mission: import('../../domain/mission.js').Mission, ports: ReviewLoopPorts): boolean {
  return !skipReviewPreparation && Boolean(start.operatorInvocation)
    && movedCheckoutUnderOpenRound(mission, ports.preReview.head(), ports.preReview.sameReviewedChange);
}

function reviewStart(request: ReviewLoopRequest): Start {
  return { slug: request.slug, dryRun: request.dryRun ?? false, isContinue: request.isContinue ?? false, verbose: request.verbose ?? false,
    operatorInvocation: request.operatorInvocation };
}

async function recordedReviewPreparationCanBeSkipped(start: Start, skipReviewPreparation: boolean, ports: ReviewLoopPorts): Promise<boolean> {
  const { isContinue, dryRun } = start;
  const store = ports.missionStore;
  if (store && skipReviewPreparation && !isContinue && !dryRun) {
    const recorded = await ports.state.read();
    const taskStatus = ports.task.task.ok ? ports.task.status() : null;
    if (!recorded || (taskStatus && taskStatus !== 'review')) { return false; }
  }
  return skipReviewPreparation;
}

function loopSettings(request: ReviewLoopRequest) {
  return { focus: request.focus ?? 'all', reboundsPerRound: request.reboundsPerRound ?? DEFAULT_REBOUNDS_PER_ROUND };
}
