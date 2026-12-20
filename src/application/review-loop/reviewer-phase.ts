import { observeProviderReview, pollProviderReview, settleRecordedChanges } from './provider-observations.js';
import { tryClassifyReview } from '../review-classification/classify-review.js';
/**
 * The reviewing half of a round: open the round, run the pre-review
 * prerequisites, launch the reviewer, consume and recover its output, and turn
 * the outcome into the next step — approval stops the loop, anything else moves
 * the round to fixing.
 */
import { missionIntegrationRepairReviewBrief } from '../integration-repair-review.js';
import { DEFAULT_REBOUND_ATTEMPTS, rebound } from '../rebound-kernel.js';
import { isArtifactInfraFailure, isPollTimeout, POLL_TIMEOUT, type ReviewerArtifactFacts } from '../ports/review-round.js';
import { pinReviewBaseline } from './pin-baseline.js';
import { emitReviewerProgress, establishReviewerPolicy, nextOutstandingReviewer, reconcileReroutedReviewer, recordedApprovalReady, recordObservedApproval, recoverReviewerLaunchFailure } from './reviewer-policy.js';
import { runDeclaredPreReviewGate, runPreReviewRebase } from './pre-review.js';
import { runPreparedPolicyRound } from './policy-action.js';
import { adoptLaunchedAgent, elapsedSince, reboundCollaborators, stopIfControllerSuperseded, type LoopContext, type ReviewRound, type RoundStep } from './round.js';
import { selectReviewer } from './reviewer-selection.js';
import { runParallelReviewerBatch } from './parallel-reviewers.js';
import { applyReviewerArtifacts, incompleteReviewerDiagnostic, missingReviewerArtifacts, reviewerArtifactDiagnostic } from './reviewer-artifacts.js';
import { applyReviewerOutcome, persistedReviewerOutcome } from './reviewer-outcome.js';
import { observeAgentReviewStart } from './review-start-observation.js';
import { admitReviewerLaunch, completedReviewerOutput, recordedVerdict, stopForVerdictBlock } from './reviewer-admission.js';
import { readRecordedReviewEntry, type RecordedReviewEntry } from '../review-entry-availability.js';

type ReviewOutcome = { outcome: 'stop' | 'replan' | 'approved' } | { reviewState: unknown };
/** Re-evaluate separation only at a judgment boundary, using the actual roles. */
function routeCollidingReviewer(context: LoopContext, needsRoute: boolean): boolean {
  const { identities, state } = context;
  if (!needsRoute && identities.reviewer !== identities.implementer) { return true; }
  // Provider-disabled autonomous review consumes workflow-owned artifacts and
  // launches neither role, so there is no agent-family collision to reroute.
  if (identities.reviewer === 'autonomous' && !context.ports.provider) { return true; }
  const selected = selectReviewer({
    implementer: identities.implementer,
    isContinue: true,
    persisted: state,
    dryRun: context.dryRun,
    providerEnabled: Boolean(context.ports.provider),
    slug: context.slug,
  }, context.ports.routing, context);
  if (!selected) {
    context.exit(1);
    return false;
  }
  identities.reviewer = selected.reviewer;
  state.reviewer = selected.reviewer;
  return true;
}

/** A continuation re-enters its first round with a check for an existing review. */
async function existingReviewOnContinue(context: LoopContext, round: ReviewRound): Promise<unknown> {
  const { ports, state, identities } = context;
  if (!(context.isContinue && round.attempt === context.initialRound)) { return undefined; }
  if (!context.dryRun) { await ports.task.mirror('review'); }
  if (!ports.provider) {
    if (context.verbose) {
      context.emit({ kind: 'local-review', attempt: round.attempt });
    }
    return null;
  }
  context.emit({ kind: 'review-probe', attempt: round.attempt, reviewer: identities.reviewer, startedAt: state.startedAt });
  const existing = await pollProviderReview(context, round, { label: `round ${round.attempt} skip-check`, quick: true, retryCount: 0 });
  return isPollTimeout(existing) ? null : existing;
}

async function dryRunReviewerPrompt(context: LoopContext, round: ReviewRound): Promise<void> {
  const reviewer = context.identities.reviewer;
  if (reviewer === 'autonomous') {
    context.emit({ kind: 'autonomous-reviewer-dry-run', attempt: round.attempt });
    return;
  }
  context.emit({ kind: 'reviewer-dry-run-header', reviewer: reviewer });
  context.emit({ kind: 'reviewer-dry-run-prompt', prompt: await context.ports.agents.dryRunPrompt('reviewer', round.promptFacts()) });
}

async function launchReviewer(context: LoopContext, round: ReviewRound): Promise<RoundStep | 'replaced' | 'approved'> {
  const { ports, identities } = context;
  const admission = await admitReviewerLaunch(context, round);
  if (admission !== 'launch') { return admission === 'autonomous' ? null : 'stop'; }
  context.emit({ kind: 'reviewer-launching', attempt: round.attempt, reviewer: identities.reviewer });
  let launch;
  try {
    launch = await ports.agents.launch({
      role: 'reviewer',
      agent: identities.reviewer,
      exclude: [identities.implementer, ...(context.parallelReviewerExclusions?.(identities.reviewer) ?? [])]
        .filter(family => family !== identities.reviewer),
      prompt: round.promptFacts(),
      sessionPolicy: 'fresh-ephemeral',
      onStarted: async ({ agent, runId }) => {
        await emitReviewerProgress(context, round, 'running', { reviewer: agent, runLabel: runId });
        await observeAgentReviewStart(context, round, agent, runId);
      },
      ...(context.parallelReviewer ? { waitForCapacity: true } : {}),
    });
  } catch (err: unknown) {
    if (await recordedVerdict(context, round)) { return null; }
    await emitReviewerProgress(context, round, 'failed', { blocker: (err as Error).message, nextAction: `Run px review ${context.slug}.` });
    context.emit({ kind: 'agent-selection', outcome: 'launch-failed', fields: { agent: identities.reviewer, step: 'review', error: (err as Error).message } });
    context.emit({ kind: 'reviewer-launch-failed', reviewer: identities.reviewer, message: (err as Error).message });
    const replacement = await recoverReviewerLaunchFailure(context, round, err);
    if (replacement) { return replacement === 'retry' ? 'replaced' : 'approved'; }
    await context.escalateToHumanReview('REVIEWER_LAUNCH_FAILURE');
    return 'stop';
  }
  await emitReviewerProgress(context, round, 'waiting', { reviewer: launch?.agent ?? identities.reviewer,
    runLabel: typeof launch?.result?.runId === 'string' ? launch.result.runId : null });
  return await recordReviewerLaunch(context, round, launch);
}

/** Reconcile one completed launch after the await boundary that may have advanced the round. */
async function recordReviewerLaunch(
  context: LoopContext,
  round: ReviewRound,
  launch: Awaited<ReturnType<LoopContext['ports']['agents']['launch']>>,
): Promise<RoundStep> {
  const { ports, identities } = context;
  if (await stopIfControllerSuperseded(context, 'reviewer-launch fallback')) { return 'stop'; }
  round.reviewerLaunch = launch;
  await reconcileReroutedReviewer(context, round, identities.reviewer, launch?.agent);
  const authoritative = await ports.state.read();
  if (persistedReviewerOutcome(context.state, authoritative)) {
    const actual = launch?.agent;
    if (actual && actual !== identities.reviewer) {
      context.emit({ kind: 'agent-fallback', role: 'reviewer', original: identities.reviewer, fallback: actual });
      identities.reviewer = actual;
      // Keep the controller snapshot aligned as well as the freshly-read
      // authoritative state. A request-changes verdict continues into the
      // implementer phase, whose later bookkeeping persists `context.state`;
      // leaving the preferred family here would overwrite the actual reviewer.
      context.state.reviewer = actual;
      if (authoritative) {
        authoritative.reviewer = actual;
        await ports.state.persist(authoritative);
      }
    }
    await ports.agents.recordStage('reviewer', authoritative ?? context.state, identities, launch);
    return null;
  }
  await adoptLaunchedAgent(context, 'reviewer', identities.reviewer, launch);
  await ports.agents.recordStage('reviewer', context.state, identities, launch);
  return null;
}

/** Consume completed output or enter bounded artifact recovery. */
async function consumeReviewerOutput(context: LoopContext, round: ReviewRound): Promise<{ step: RoundStep; reviewState?: unknown }> {
  const { ports, state, identities } = context;
  const completed = await completedReviewerOutput(context, round);
  if (completed) { return completed; }
  let artifacts = await ports.artifacts.consumeReviewer(identities.reviewer, state, round.reviewerLaunch);
  let reviewState: unknown = null;
  const diagnostic = incompleteReviewerDiagnostic(context, round, artifacts);
  if (diagnostic) {
    if (isArtifactInfraFailure(artifacts.failureReason)) {
      context.emit({ kind: 'reviewer-artifact-infra', diagnostic: diagnostic });
      await context.escalateToHumanReview('REVIEWER_ARTIFACT_INFRA_FAILURE');
      return { step: 'stop' };
    }
    context.emit({ kind: 'reviewer-artifact-incomplete', diagnostic });
    if (round.capReached()) {
      context.emit({ kind: 'reviewer-recovery-exhausted', maxAttempts: 0, slug: context.slug, diagnostic });
      return { step: await round.stopForCap('reviewer artifact') };
    }
    // `fixed` requires the re-consumed artifacts to be complete: a relaunch
    // alone is no evidence that the reviewer produced anything.
    const maxAttempts = round.occurrenceBudget(DEFAULT_REBOUND_ATTEMPTS);
    const collaborators = reboundCollaborators(context, 'reviewer', () => round.promptFacts());
    const recovery = await rebound({ kind: 'artifact-incomplete', role: 'reviewer', diagnostic, failureReason: artifacts.failureReason }, {
      ...collaborators,
      applyAgentFallback: async options => {
        round.reviewerLaunch = options.launchResult;
        await reconcileReroutedReviewer(context, round, options.original, options.launchResult?.agent);
        return await collaborators.applyAgentFallback!(options);
      },
      implementer: identities.reviewer, step: 'review', role: 'reviewer', exclude: [identities.implementer], maxAttempts,
      verify: async () => {
        const retry = await reviewerRecoveryOutput(context, round);
        if (retry.workflowBlock) { return { ok: false, workflowBlock: retry.workflowBlock }; }
        artifacts = retry.artifacts;
        if (!artifacts.consumed) { return { ok: false, diagnostic: missingReviewerArtifacts(context, round) }; }
        return artifacts.ok ? { ok: true } : { ok: false, diagnostic: reviewerArtifactDiagnostic(context, artifacts), reason: { kind: 'artifact-incomplete', role: 'reviewer', diagnostic: reviewerArtifactDiagnostic(context, artifacts), failureReason: artifacts.failureReason } };
      },
    });
    round.used += recovery.attempts;
    identities.reviewer = recovery.implementer || identities.reviewer;
    const accepted = await recordedVerdict(context, round);
    if (accepted) { return { step: null, reviewState: accepted }; }
    if (await stopForVerdictBlock(context)) { return { step: 'stop' }; }
    const recoveryStop = await stopForArtifactRecovery(context, round, recovery, maxAttempts);
    if (recoveryStop) { return { step: recoveryStop }; }
    context.emit({ kind: 'reviewer-artifacts-recovered', attempts: recovery.attempts });
  }
  if (artifacts.consumed) {
    reviewState = applyReviewerArtifacts(round, artifacts);
  }
  if (await stopForUnresolvedVerdictBlock(context)) { return { step: 'stop' }; }
  if (!reviewState && ports.provider) {
    reviewState = await pollProviderReview(context, round, { label: `round ${round.attempt} review`, retryCount: 0 });
  }
  return { step: null, reviewState };
}

async function stopForArtifactRecovery(context: LoopContext, round: ReviewRound, recovery: Awaited<ReturnType<typeof rebound>>, maxAttempts: number): Promise<RoundStep> {
  if (recovery.outcome !== 'fixed') {
    if (recovery.outcome === 'human-only') {
      context.emit({ kind: 'reviewer-recovery-human', slug: context.slug });
      await context.escalateToHumanReview('REVIEWER_ARTIFACT_INFRA_FAILURE');
      return 'stop';
    }
    context.emit({ kind: 'reviewer-recovery-exhausted', maxAttempts, slug: context.slug, diagnostic: recovery.diagnostic });
    if (round.capReached()) { return await round.stopForCap('reviewer artifact'); }
    await context.escalateToHumanReview('REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
    return 'stop';
  }
  return null;
}

/** A retried child can close readiness by submitting its accepted verdict. */
async function reviewerRecoveryOutput(context: LoopContext, round: ReviewRound) {
  const accepted = await recordedVerdict(context, round);
  if (accepted) {
    return { artifacts: { consumed: true, ok: true, reviewState: accepted } satisfies ReviewerArtifactFacts };
  }
  const workflowBlock = await context.ports.state.verdictBlock?.();
  if (workflowBlock) { return { workflowBlock }; }
  return { artifacts: await context.ports.artifacts.consumeReviewer(context.identities.reviewer, undefined, round.reviewerLaunch) };
}

async function stopForUnresolvedVerdictBlock(context: LoopContext): Promise<boolean> {
  if (persistedReviewerOutcome(context.state, await context.ports.state.read())) { return false; }
  return stopForVerdictBlock(context);
}

/**
 * A round with no usable review outcome (poll timeout or nothing at all)
 * relaunches the reviewer through the kernel; a spent budget needs a human.
 */
async function recoverReviewerTimeout(context: LoopContext, round: ReviewRound, reviewState: unknown): Promise<{ step: RoundStep; reviewState?: unknown }> {
  const { ports, state, identities } = context;
  // An accepted child verdict closes verdict readiness as part of its normal
  // transition. Reconcile that outcome before deciding whether output recovery
  // is blocked; request-changes must proceed to the implementer.
  const accepted = await recordedVerdict(context, round);
  if (accepted) { return { step: null, reviewState: accepted }; }
  if (await stopForVerdictBlock(context)) { return { step: 'stop' }; }
  if (!isPollTimeout(reviewState) && reviewState) { return { step: null, reviewState }; }
  if (!reviewState) {
    context.emit({ kind: 'missing-review-outcome', reviewer: identities.reviewer, providerEnabled: Boolean(ports.provider), branch: ports.branch });
  }
  let recovered: unknown = POLL_TIMEOUT;
  const collaborators = reboundCollaborators(context, 'reviewer', () => round.promptFacts());
  const recovery = await rebound({
    kind: 'agent-timeout', role: 'reviewer',
    diagnostic: `No usable review outcome for ${ports.branch} after ${elapsedSince(state.startedAt)}.`,
    expectedOutput: ports.provider ? 'a formal review outcome' : 'a review verdict through px',
  }, {
    ...collaborators,
    applyAgentFallback: async options => {
      round.reviewerLaunch = options.launchResult;
      await reconcileReroutedReviewer(context, round, options.original, options.launchResult?.agent);
      return await collaborators.applyAgentFallback!(options);
    },
    implementer: identities.reviewer, step: 'review', role: 'reviewer', exclude: [identities.implementer],
    maxAttempts: round.occurrenceBudget(DEFAULT_REBOUND_ATTEMPTS),
    verify: async () => {
      const output = await reviewerRecoveryOutput(context, round);
      if (output.workflowBlock) { return { ok: false, workflowBlock: output.workflowBlock }; }
      const retry = output.artifacts;
      const diagnostic = retry.diagnostic || `Reviewer output still missing for ${ports.branch}`;
      recovered = retry.consumed && retry.ok ? retry.reviewState : null;
      if (!recovered && ports.provider) {
        recovered = await pollProviderReview(context, round, { label: `round ${round.attempt} review recovery`, retryCount: 0 });
      }
      return recovered && !isPollTimeout(recovered)
        ? { ok: true }
        : { ok: false, diagnostic, reason: { kind: 'artifact-incomplete', role: 'reviewer', diagnostic } };
    },
  });
  round.used += recovery.attempts;
  identities.reviewer = recovery.implementer || identities.reviewer;
  const acceptedAfterRetry = await recordedVerdict(context, round);
  if (acceptedAfterRetry) { return { step: null, reviewState: acceptedAfterRetry }; }
  if (await stopForVerdictBlock(context)) { return { step: 'stop' }; }
  if (recovery.outcome === 'fixed') { return { step: null, reviewState: recovered }; }
  if (round.capReached()) { return { step: await round.stopForCap('reviewer timeout recovery') }; }
  context.emit({ kind: 'reviewer-timeout-exhausted', dossier: recovery.dossier, reviewer: identities.reviewer, attempts: recovery.attempts });
  context.emit({ kind: 'human-review-guidance' });
  await context.escalateToHumanReview('REVIEWER_NON_APPROVAL');
  return { step: 'stop' };
}

/** A round resumed in fixing reads the recorded outcome (provider or local). */
async function resumeFixingPhaseReview(context: LoopContext, round: ReviewRound): Promise<unknown> {
  const { ports, state, identities } = context;
  const settled = !context.dryRun && ports.missionStore && await settleRecordedChanges(context, round);
  let reviewState: unknown = settled ? state.disposition || 'REQUEST_CHANGES' : state.disposition || null;
  if (!settled && ports.provider) {
    reviewState = await observeProviderReview(context, round, await ports.provider.latestReview(identities.reviewer, state.startedAt));
  }
  if (isPollTimeout(reviewState)) { reviewState = null; }
  if (!reviewState) {
    context.emit({ kind: 'missing-resumed-review', providerEnabled: Boolean(ports.provider), reviewer: identities.reviewer, startedAt: state.startedAt });
    reviewState = 'REQUEST_CHANGES';
  }
  context.emit({ kind: 'fixing-resumed', attempt: round.attempt, reviewState: reviewState });
  return reviewState;
}

/** Settle retained results or persist the boundary for new reviewer work. */
async function enterReviewerRound(context: LoopContext, round: ReviewRound, dismissedApproval: boolean): Promise<ReviewOutcome | null> {
  const entry = round.attempt === context.initialRound ? context.recordedEntry : null;
  if (entry && !(dismissedApproval && entry.kind === 'approved')) {
    return await settleRecordedReviewEntry(context, round, entry);
  }
  if (!routeCollidingReviewer(context, Boolean(entry))) { return { outcome: 'stop' }; }
  if (context.dryRun || (await context.ports.state.openRound(context.state)).ok) { return null; }
  context.exit(1);
  return { outcome: 'stop' };
}

/** Run the reviewing half; the outcome the implementer answers, or 'stop'. */
export async function runReviewerPhase(context: LoopContext, round: ReviewRound, dismissedApproval = false): Promise<ReviewOutcome> {
  const { state } = context;
  round.integrationRepair = await missionIntegrationRepairReviewBrief(context.ports.missionStore, context.slug);
  if (state.phase === 'approved') {
    return { outcome: 'approved' };
  }
  if (state.phase !== 'reviewing') { return { reviewState: await resumeFixingPhaseReview(context, round) }; }
  const entered = await enterReviewerRound(context, round, dismissedApproval);
  if (entered) { return entered; }
  // A dismissed approval requires a fresh reviewer, never the continuation skip-check.
  let reviewState = dismissedApproval ? null : await existingReviewOnContinue(context, round);
  const resumedApproval = reviewState === 'APPROVED';
  if (context.dryRun) {
    if (!reviewState) { await dryRunReviewerPrompt(context, round); }
    return { outcome: 'stop' };
  }
  if (!reviewState) {
    const fresh = await runFreshReviewer(context, round);
    if (fresh.action === 'return') { return fresh.value; }
    reviewState = fresh.reviewState;
  }
  if (resumedApproval) {
    // Provider polling may rediscover the persisted reviewer's approval while
    // the Review authority still owes another selected family. Re-enter the
    // existing serialized policy owner before treating that approval as the
    // round outcome, so only an authoritative decision reaches task mirroring.
    const continued = await continueResumedApproval(context, round);
    if (continued.action === 'return') { return continued.value; }
    reviewState = continued.reviewState;
  }
  return await finishReviewerOutcome(context, round, reviewState);
}

async function settleRecordedReviewEntry(context: LoopContext, round: ReviewRound, entry: RecordedReviewEntry): Promise<ReviewOutcome> {
  const { ports, state, slug } = context;
  const current = await readRecordedReviewEntry(ports, state);
  if (!current || current.revision !== entry.revision || current.kind !== entry.kind || current.reviewer !== entry.reviewer) {
    ports.output.error(`Recorded review evidence changed for ${slug}. Inspect px status ${slug} before resuming review.`);
    context.exit(1);
    return { outcome: 'stop' };
  }
  round.verifiedRevision = current.revision;
  if (current.kind === 'approved') {
    const outcome = await applyReviewerOutcome(context, round, 'APPROVED');
    return { outcome: outcome === 'approved' || outcome === 'replan' ? outcome : 'stop' };
  }
  const findings = await ports.state.settleReviewerRejection?.(state, current.revision);
  if (!findings) { return { outcome: 'stop' }; }
  round.blockingFindings = [...findings];
  await applyReviewerOutcome(context, round, 'REQUEST_CHANGES');
  return { reviewState: 'REQUEST_CHANGES' };
}

type FreshReviewerResult = { action: 'return'; value: ReviewOutcome } | { action: 'continue'; reviewState: unknown };

async function finishReviewerOutcome(context: LoopContext, round: ReviewRound, reviewState: unknown): Promise<ReviewOutcome> {
  const applied = await applyReviewerOutcome(context, round, reviewState);
  if (applied !== 'ignored') { return applied ? { outcome: applied } : { reviewState }; }
  const recovered = await recoverReviewerTimeout(context, round, POLL_TIMEOUT);
  if (recovered.step) { return { outcome: 'stop' }; }
  const retried = await applyReviewerOutcome(context, round, recovered.reviewState);
  if (retried === 'ignored') {
    await context.escalateToHumanReview('REVIEWER_NON_APPROVAL');
    return { outcome: 'stop' };
  }
  return retried ? { outcome: retried } : { reviewState: recovered.reviewState };
}

async function continueResumedApproval(context: LoopContext, round: ReviewRound): Promise<FreshReviewerResult> {
  const next = await nextOutstandingReviewer(context, round, new Set([context.identities.reviewer]));
  if (next === 'next') { return await runSelectedReviewers(context, round); }
  if (next === 'exhausted') {
    await context.escalateToHumanReview('REVIEWER_NON_APPROVAL');
    return { action: 'return', value: { outcome: 'stop' } };
  }
  return { action: 'continue', reviewState: 'APPROVED' };
}

async function runFreshReviewer(context: LoopContext, round: ReviewRound): Promise<FreshReviewerResult> {
  if (await freshReviewSetup(context, round)) { return { action: 'return', value: { outcome: 'stop' } }; }
  const schedule = await runPreparedPolicyRound(context, round);
  if (schedule === 'replan') { return { action: 'return', value: { outcome: 'replan' } }; }
  if (schedule === 'stop') { return { action: 'return', value: { outcome: 'stop' } }; }
  // Record the round's reviewer requirement before anything can decide it, so a
  // classifier verdict is measured against the same authority the reviewers answer (PX-0046.03).
  await establishReviewerPolicy(context, round);
  round.integrationRepair = await missionIntegrationRepairReviewBrief(context.ports.missionStore, context.slug);
  const cycleStarted = context.ports.classification?.clock();
  const classified = await tryClassifyReview(context, round, cycleStarted);
  if (classified === 'stop') { return { action: 'return', value: { outcome: 'stop' } }; }
  if (classified) {
    const applied = await applyReviewerOutcome(context, round, classified);
    if (applied) { return { action: 'return', value: { outcome: applied === 'ignored' ? 'stop' : applied } }; }
    return { action: 'return', value: { reviewState: classified } };
  }
  return await runSelectedReviewers(context, round);
}

/** Launch selected reviewers concurrently when the recorded policy owes two independent identities. */
async function runSelectedReviewers(context: LoopContext, round: ReviewRound): Promise<FreshReviewerResult> {
  const policyApplies = await establishReviewerPolicy(context, round);
  if (policyApplies && await recordedApprovalReady(context, round)) { return { action: 'continue', reviewState: 'APPROVED' }; }
  const revision = round.verifiedRevision ?? context.ports.preReview.head();
  const progress = policyApplies && revision ? await context.ports.state.reviewerProgress(context.state, revision) : null;
  if (progress && progress.outstanding.length > 1) {
    return await runConcurrentReviewers(context, round, progress.outstanding);
  }
  return await runSequentialReviewers(context, round, policyApplies);
}

async function runSequentialReviewers(
  context: LoopContext,
  round: ReviewRound,
  policyApplies: boolean,
): Promise<FreshReviewerResult> {
  const stop: FreshReviewerResult = { action: 'return', value: { outcome: 'stop' } };
  const launched = new Set<string>();
  for (;;) {
    launched.add(context.identities.reviewer);
    const launch = await launchReviewer(context, round);
    if (launch === 'approved') { return { action: 'continue', reviewState: 'APPROVED' }; }
    if (launch === 'replaced') { continue; }
    if (launch) { return stop; }
    launched.add(context.identities.reviewer);
    const consumed = await consumeReviewerOutput(context, round);
    if (consumed.step) { return stop; }
    const recovered = await recoverReviewerTimeout(context, round, consumed.reviewState);
    if (recovered.step) { return stop; }
    await emitReviewerProgress(context, round, 'completed', { outcome: recovered.reviewState === 'APPROVED' ? 'approved' : 'changes-requested',
      runLabel: typeof round.reviewerLaunch?.result?.runId === 'string' ? round.reviewerLaunch.result.runId : null });
    // Only an approval can leave a revision owing another reviewer; a negative verdict is decisive.
    const next = policyApplies && recovered.reviewState === 'APPROVED' ? await nextOutstandingReviewer(context, round, launched) : 'done';
    if (next === 'next') { round.reviewerLaunch = undefined; continue; }
    if (next === 'exhausted') {
      await context.escalateToHumanReview('REVIEWER_NON_APPROVAL');
      return stop;
    }
    return { action: 'continue', reviewState: recovered.reviewState };
  }
}

async function runConcurrentReviewers(
  context: LoopContext,
  round: ReviewRound,
  reviewers: readonly string[],
): Promise<FreshReviewerResult> {
  const batch = await runParallelReviewerBatch(context, round, reviewers, {
    launch: launchReviewer,
    consume: consumeReviewerOutput,
    recover: recoverReviewerTimeout,
    settled: async (isolated, isolatedRound, state, outcome) => await emitReviewerProgress(isolated, isolatedRound, state, { outcome, runLabel: typeof isolatedRound.reviewerLaunch?.result?.runId === 'string' ? isolatedRound.reviewerLaunch.result.runId : null }),
    recordApproval: async (isolated, isolatedRound) => {
      const reviewed = isolatedRound.verifiedRevision ?? isolated.ports.preReview.head();
      if (reviewed) { await recordObservedApproval(isolated, isolatedRound, reviewed); }
    },
    persistedOutcome: async () => persistedReviewerOutcome(context.state, await context.ports.state.read()),
    settleRejected: async () => round.verifiedRevision
      ? await context.ports.state.settleReviewerRejection?.(context.state, round.verifiedRevision) ?? null : null,
  });
  return batch.stopped
    ? { action: 'return', value: { outcome: 'stop' } }
    : { action: 'continue', reviewState: batch.reviewState };
}

async function freshReviewSetup(context: LoopContext, round: ReviewRound): Promise<boolean> {
  if (await runPreReviewRebase(context, round)) { return true; }
  if (await runDeclaredPreReviewGate(context, round)) { return true; }
  round.preReviewSetupVerified = false;
  // TASK-2478/criterion 7: a passing re-round gate is the post-fix
  // verification the operator sees before the second review runs.
  if (round.attempt > 1) {
    context.emit({ kind: 'revision-verified', attempt: round.attempt });
  }
  // The task mirror can commit Backlog bookkeeping after the round was
  // opened. Pin routing to the revision that passed the complete setup.
  round.verifiedRevision = context.ports.preReview.head() ?? undefined;
  await pinReviewBaseline(context, round);
  return false;
}
