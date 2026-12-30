import { recordProviderResolution } from './provider-observations.js';
/**
 * The implementer half of a round: launch act-on-review, consume and recover
 * its disposition, and decide the next step — another review round, a stop for
 * a blocked/parked implementer, or human escalation when no new revision exists.
 */
import { changeRevision, currentReviewRound, isPausedImplementerDisposition, reviewStatus, type ReviewRound as StoredReviewRound } from '../../domain/review.js';
import { startReviewAction } from './action-limit.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { isStaleWrite, type MissionVersion } from '../domain-ports.js';
import type { ReviewPhase } from '../../domain/review-phase-policy.js';
import { durableHumanHandoff } from '../review-recovery.js';
import { reviewedChangeCovers } from '../approval-coverage.js';
import { DEFAULT_REBOUND_ATTEMPTS, rebound } from '../rebound-kernel.js';
import { isPollTimeout } from '../ports/review-round.js';
import { persistReviewRepairPhases, transitionReviewRepair } from '../review-repair-lifecycle.js';
import { elapsedSince, reboundCollaborators, stopIfControllerSuperseded, type LoopContext, type ReviewRound } from './round.js';
import { consumeLaunchedResponse, runImplementerLaunch } from './implementer-launch.js';
import { consumeImplementerOutput, recoverImplementerResponse, storedImplementerResolution, stopAfterCommittedImplementerResponse, type Disposition } from './implementer-response.js';
import { hasPendingResponse, reconcilePendingResponse, repairTurn, responseIdentity } from './pending-response.js';

type Step = 'stop' | 'next-round' | 'repaired';

export async function stopTestsRepair(context: LoopContext, reason: 'MISSING' | 'STALE' | 'REFUSED', detail: string): Promise<'stop'> {
  context.ports.output.error(detail);
  const blocker = `REPAIR_TESTS_${reason}`;
  await context.escalateToHumanReview(blocker, `${blocker}: ${detail}`);
  context.exit(1);
  return 'stop';
}

/**
 * A continuation re-enters its round with a disposition check: an existing
 * BLOCKED/PARKED relaunches the implementer to assess the blocker; any other
 * disposition is answered without a launch.
 */
async function existingDispositionOnContinue(context: LoopContext, round: ReviewRound, disposition: Disposition): Promise<void> {
  const { ports, state, identities } = context;
  if (!(context.isContinue && round.attempt === state.round)) { return; }
  if (!ports.provider) {
    if (context.verbose) {
      context.emit({ kind: 'local-disposition', attempt: round.attempt });
    }
    return;
  }
  context.emit({ kind: 'disposition-probe', attempt: round.attempt, implementer: identities.implementer, startedAt: state.startedAt });
  const existing = await ports.provider.pollDisposition(identities.implementer, state.startedAt, { label: `round ${round.attempt} skip-check`, quick: true });
  if (isPollTimeout(existing)) { return; }
  if (isPausedImplementerDisposition(existing)) {
    context.emit({ kind: 'stale-disposition', attempt: round.attempt, existing: existing as string });
    disposition.reLaunch = true;
    disposition.sinceIso = strictlyLaterIso(state.startedAt);
    return;
  }
  disposition.value = existing;
  disposition.providerObserved = Boolean(existing);
}

/** An instant strictly after `earlierIso`, so a fresh disposition cannot match the stale one. */
export function strictlyLaterIso(earlierIso: string, nowMs = Date.now()): string {
  const earlierMs = Date.parse(earlierIso);
  if (!Number.isFinite(earlierMs)) { return new Date(nowMs).toISOString(); }
  return new Date(Math.max(nowMs, earlierMs + 1)).toISOString();
}

/** Persist the request-changes outcome and launch act-on-review. */
async function launchImplementer(context: LoopContext, round: ReviewRound, reviewState: unknown, disposition: Disposition,
  candidate: RepairDispatchCandidate): Promise<'stop' | null> {
  const { ports, state, identities } = context;
  if (context.dryRun) {
    context.emit({ kind: 'implementer-dry-run-header', implementer: identities.implementer });
    context.emit({ kind: 'implementer-dry-run-prompt', prompt: await ports.agents.dryRunPrompt('implementer', round.promptFacts()) });
    if (disposition.reLaunch) {
      context.emit({ kind: 'disposition-relaunched', attempt: round.attempt });
    }
    return 'stop';
  }
  if (await persistImplementerStart(context, round, candidate)) { return 'stop'; }
  context.emit({ kind: 'review-verdict', disposition: state.disposition, findings: round.blockingFindings, verbose: context.verbose });
  if (round.blockingFindings.length > 0) {
    context.emit({ kind: 'acting-on-review' });
    for (const finding of round.blockingFindings) {
      context.emit({ kind: 'acting-on-finding', id: finding.id, summary: finding.summary });
    }
  }
  // A selected test repair keeps the exact tested candidate through launch.
  if (round.testsRepairRevision) {
    if (ports.preReview.head() !== round.testsRepairRevision) {
      return await stopTestsRepair(context, 'STALE', `The candidate changed before implementer launch for ${context.slug}.`);
    }
  } else {
    await ports.task.mirror('active', identities.implementer);
  }
  if (identities.implementer === 'autonomous' && !ports.provider) {
    context.emit({ kind: 'autonomous-implementer', attempt: round.attempt });
    return null;
  }
  return await runImplementerLaunch(context, round, reviewState, disposition);
}

/** Poll for the disposition; a timeout relaunches the implementer through the kernel. */
async function pollDisposition(context: LoopContext, round: ReviewRound, reviewState: unknown, disposition: Disposition): Promise<'stop' | null> {
  const { ports, state, identities } = context;
  if (!disposition.value && ports.provider) {
    disposition.providerObserved = true;
    const observed = await ports.provider.pollDisposition(identities.implementer, disposition.sinceIso, { label: `round ${round.attempt} disposition`, retryCount: 0 });
    if (disposition.response) {
      if (await consumeImplementerOutput(context, round, reviewState, disposition)) { return 'stop'; }
      if (disposition.value) { disposition.providerObserved = false; return null; }
    }
    disposition.value = observed;
  }
  if (!isPollTimeout(disposition.value)) {
    if (disposition.value) { return acceptPolledDisposition(context, round, reviewState, disposition); }
    context.emit({ kind: 'missing-disposition', implementer: identities.implementer });
    await ports.output.onAutonomousStop?.(`Implementer ${identities.implementer} did not produce an autonomous review disposition.`);
    context.exit(1);
    return 'stop';
  }
  const timeout = {
    kind: 'agent-timeout', role: 'implementer',
    diagnostic: `No implementer disposition for ${ports.branch} after ${elapsedSince(state.startedAt)}.`,
    expectedOutput: 'a disposition: PUSHBACK_ALL, BLOCKED, PARKED, or a completed fix response',
  } as const;
  if (disposition.response) { return recoverImplementerResponse(context, round, reviewState, disposition, timeout); }
  return recoverProviderTimeout(context, round, reviewState, disposition, timeout);
}

function acceptPolledDisposition(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition): Promise<'stop' | null> | null {
  const { value, response } = disposition;
  if (!disposition.providerObserved || !response?.tests || isPausedImplementerDisposition(value)) { return null; }
  if (value === 'PUSHBACK_ALL') {
    return stopTestsRepair(context, 'REFUSED', 'The implementer disputed the retained test failure.');
  }
  return recoverImplementerResponse(context, round, reviewState, disposition, {
    kind: 'artifact-incomplete', role: 'implementer', diagnostic: 'Submit the retained TESTS response with px resolve.',
  });
}

async function recoverProviderTimeout(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition, timeout: Extract<Parameters<typeof rebound>[0], { kind: 'agent-timeout' }>): Promise<'stop' | null> {
  const { ports, state, identities } = context;
  let superseded = false;
  const recovery = await rebound(timeout, {
    ...reboundCollaborators(context, 'implementer', () => round.promptFacts(reviewState)),
    implementer: identities.implementer, step: 'act-on-review', role: 'implementer', exclude: [identities.reviewer],
    maxAttempts: round.occurrenceBudget(DEFAULT_REBOUND_ATTEMPTS),
    verify: async () => {
      if (await stopIfControllerSuperseded(context, 'implementer response')) {
        superseded = true;
        return { ok: false, workflowBlock: { cause: 'repair-handoff-stopped',
          diagnostic: 'A newer round superseded this implementer recovery.', nextAction: `Inspect px status ${context.slug}.` } };
      }
      const retry = await ports.artifacts.consumeImplementer(identities.implementer);
      const retryArtifactDiagnostic = retry.diagnostic || `Implementer disposition still missing for ${ports.branch}`;
      const diagnostic = retryArtifactDiagnostic;
      disposition.value = retry.consumed && retry.ok ? retry.disposition : null;
      disposition.providerObserved = false;
      if (!disposition.value && ports.provider) {
        disposition.providerObserved = true;
        disposition.value = await ports.provider.pollDisposition(identities.implementer, disposition.sinceIso, { label: `round ${round.attempt} disposition recovery`, retryCount: 0 });
      }
      return disposition.value && !isPollTimeout(disposition.value)
        ? { ok: true }
        : { ok: false, diagnostic, reason: { kind: 'artifact-incomplete', role: 'implementer', diagnostic, failureReason: retry.failureReason } };
    },
  });
  if (superseded || (recovery.outcome !== 'fixed' && await stopIfControllerSuperseded(context, 'implementer response'))) { return 'stop'; }
  round.used += recovery.attempts;
  identities.implementer = recovery.implementer || identities.implementer;
  if (recovery.outcome === 'fixed') { return null; }
  if (recovery.outcome === 'human-only') {
    if (!await stopAfterCommittedImplementerResponse(context, recovery.diagnostic)) {
      context.emit({ kind: 'implementer-timeout-infra', diagnostic: recovery.diagnostic });
      await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_INFRA_FAILURE');
    }
    return 'stop';
  }
  if (round.capReached()) { return await round.stopForCap('implementer timeout recovery'); }
  await ports.state.persist(state);
  context.emit({ kind: 'implementer-timeout-exhausted', dossier: recovery.dossier, branch: ports.branch });
  await context.escalateToHumanReview('IMPLEMENTER_TIMEOUT_EXHAUSTED');
  return 'stop';
}

/** Artifact and stored responses already passed through the resolution owner. */
async function recordObservedResolution(context: LoopContext, disposition: Disposition, value: string): Promise<void> {
  if (disposition.providerObserved) { await recordProviderResolution(context, value, disposition.sinceIso); }
}

async function finishApprovedTestsRepair(context: LoopContext, round: ReviewRound, previous: string | null,
  revision: string | null): Promise<Step> {
  if (!revision || revision === previous) {
    return await stopTestsRepair(context, 'REFUSED', 'The test repair did not leave a readable new revision.');
  }
  try {
    await context.ports.policyActions!.completeApprovedTestsRepair!(round.approvedTestsRepair!, revision);
    context.emit({ kind: 'revision-recorded', attempt: round.attempt, revisedHead: revision });
    return 'repaired';
  } catch (error) {
    return await stopTestsRepair(context, 'REFUSED', String(error));
  }
}

/** Turn the final disposition into the next step. */
async function applyDisposition(context: LoopContext, round: ReviewRound, disposition: Disposition, preFixHead: string | null): Promise<Step> {
  const { ports, state } = context;
  if (disposition.validatedRevision && disposition.validatedRevision !== ports.preReview.head()) {
    return refuseRepair(context, `the checkout changed after the implementer submitted ${disposition.validatedRevision}`);
  }
  if (round.testsRecheckAccepted) { return 'repaired'; }
  if (await stopIfControllerSuperseded(context, 'implementer disposition')) { return 'stop'; }
  const value = disposition.value as string;
  context.emit({ kind: 'implementer-disposition', attempt: round.attempt, value: value });
  state.disposition = value;
  if (value === 'PUSHBACK_ALL') {
    if (round.approvedTestsRepair) { return await stopTestsRepair(context, 'REFUSED', 'The implementer disputed the retained test failure.'); }
    await recordObservedResolution(context, disposition, value);
    if (state.phase !== 'reviewing') { state.transitionTo('reviewing'); }
    await ports.state.persist(state);
    context.emit({ kind: 'pushback-next-round', attempt: round.attempt });
    return 'next-round';
  }
  if (isPausedImplementerDisposition(value)) {
    await ports.state.persist(state);
    await ports.output.onAutonomousStop?.(`implementer reported ${value}`);
    context.emit({ kind: 'implementer-stopped', value: value });
    return 'stop';
  }
  const postFixHead = ports.preReview.head();
  if (!await committedImplementation(context, round, disposition, preFixHead, postFixHead)) {
    state.disposition = 'IMPLEMENTER_NO_CHANGE';
    state.metadata = { ...state.metadata, humanEscalationReason: 'IMPLEMENTER_NO_CHANGE', humanEscalatedAt: new Date().toISOString() };
    await ports.state.persist(state);
    await ports.output.onAutonomousStop?.('implementer reported CHANGES_MADE with no new revision');
    context.emit({ kind: 'implementer-no-change', attempt: round.attempt });
    return 'stop';
  }
  await recordObservedResolution(context, disposition, value);
  if (round.approvedTestsRepair) { return await finishApprovedTestsRepair(context, round, preFixHead, postFixHead); }
  return await publishImplementerRevision(context, round, preFixHead);
}

async function publishImplementerRevision(context: LoopContext, round: ReviewRound, preFixHead: string | null): Promise<Step> {
  const { ports, state } = context;
  if (state.phase !== 'reviewing') { state.transitionTo('reviewing'); }
  const pushed = ports.provider?.publishRevision() ?? null;
  if (pushed) {
    context.emit({ kind: 'revision-published', ok: pushed.ok, attempt: round.attempt, branch: ports.branch, status: pushed.status, detail: pushed.detail });
  }
  await ports.state.persist(state);
  // TASK-2478/criterion 6: the corrected tree is what the next review evaluates.
  const revisedHead = ports.preReview.head();
  if (revisedHead && preFixHead && revisedHead !== preFixHead) {
    context.emit({ kind: 'revision-recorded', attempt: round.attempt, revisedHead: revisedHead });
  }
  const store = ports.missionStore;
  if (round.testsRepairRevision && store) {
    const loaded = await store.load(missionId(context.slug));
    const review = loaded.kind === 'found' ? loaded.mission.review : null;
    if (review && currentReviewRound(review).number === round.attempt && reviewStatus(review) === 'awaiting-review') {
      // No verdict exists to advance. Preparation binds the existing undecided round to the repaired commit.
      try {
        await transitionReviewRepair(context.slug, { destination: 'active', sourceStage: 'agent-review' },
          context.identities.implementer, store, ports.lifecycle);
      } catch (error) {
        return await stopTestsRepair(context, 'REFUSED', String(error));
      }
      return 'repaired';
    }
  }
  context.emit({ kind: 'implementer-next-round', attempt: round.attempt });
  return 'next-round';
}

async function initializeRepairResponse(context: LoopContext, round: ReviewRound, disposition: Disposition,
  candidate: RepairDispatchCandidate, preFixHead: string | null, directOperatorRetry: boolean): Promise<RepairDispatchCandidate | 'stop'> {
  // An interrupted repair may already contain the fix. Compare against the
  // exact rejection revision from the same snapshot used to dispatch the retry.
  const originalRevision = directOperatorRetry && !round.testsRepairRevision ? candidate.decisionRevision : preFixHead;
  if (originalRevision === undefined) {
    return await refuseRepair(context, 'the rejection has no exact reviewed revision. Obtain a review decision tied to a specific commit before retrying');
  }
  if (context.selectedRepair || round.testsRepairRevision || directOperatorRetry) {
    disposition.response = { id: responseIdentity(candidate.turn), originalRevision, tests: Boolean(round.testsRepairRevision),
      approved: Boolean(round.approvedTestsRepair), requiredFindings: round.blockingFindings.map(finding => finding.id) };
  }
  return candidate;
}

function repairActionCorrelation(round: ReviewRound, disposition: Disposition, directOperatorRetry: boolean): string {
  if (directOperatorRetry && disposition.response) {
    return `review:${round.attempt}:repair:${disposition.response.id}`;
  }
  return `review:${round.attempt}:repair`;
}

/**
 * Run the implementer answer to the current round's findings. Automatic and nested continuation only
 * settles an answer that already exists (`settleOnly`); direct operator resume may retry the original
 * unanswered repair without changing the policy's automatic scheduling authority.
 */
export async function runImplementerPhase(context: LoopContext, round: ReviewRound, reviewState: unknown,
  settleOnly = false, directOperatorRetry = false): Promise<Step> {
  const preFixHead = context.ports.preReview.head();
  const disposition: Disposition = { value: undefined, reLaunch: false, sinceIso: context.state.startedAt, skippedLaunch: false, implementerExited: false, providerObserved: false };
  const candidate = await selectRepairDispatch(context, round, disposition, preFixHead, directOperatorRetry);
  if (typeof candidate === 'string') {
    if (candidate === 'next-round' && context.dryRun) {
      context.ports.output.log(`Round ${round.attempt} of ${context.slug} has a recorded repair answer; no implementer was launched.`);
    }
    return candidate;
  }
  // Dispatch can advance a recorded response. A provider observation alone cannot authorize settlement.
  if (directOperatorRetry && disposition.value) {
    // A provider comment alone is not a revision-bound answer to this retry.
    disposition.value = undefined;
    disposition.providerObserved = false;
    disposition.sinceIso = strictlyLaterIso(context.state.startedAt);
  }
  if (settleOnly) { return stopWithoutLaunch(context, round, candidate); }
  if (await reconcilePendingResponse(context, round, disposition, candidate.turn)) { return 'stop'; }
  if (disposition.value && !context.dryRun) {
    context.emit({ kind: 'existing-disposition', attempt: round.attempt, value: disposition.value });
    disposition.skippedLaunch = true;
  } else {
    // A direct retry has a fresh selected handoff; its response ID also keeps
    // repeated operator dispatches distinct in the lifetime action history.
    const correlation = repairActionCorrelation(round, disposition, directOperatorRetry);
    if (!await startReviewAction(context, 'repair', correlation)) { return 'stop'; }
    if (await launchAndReadAnswer(context, round, reviewState, disposition, candidate)) { return 'stop'; }
  }
  return applyDisposition(context, round, disposition, preFixHead);
}

async function launchAndReadAnswer(context: LoopContext, round: ReviewRound, reviewState: unknown, disposition: Disposition,
  candidate: RepairDispatchCandidate): Promise<'stop' | null> {
  if (await launchImplementer(context, round, reviewState, disposition, candidate)) { return 'stop'; }
  if (await consumeLaunchedResponse(context, round, reviewState, disposition)) { return 'stop'; }
  if (await pollDisposition(context, round, reviewState, disposition)) { return 'stop'; }
  return null;
}

/** Automatic, nested and preview entries never launch. Name an unrecorded answer so it is not mistaken for a missing one. */
function stopWithoutLaunch(context: LoopContext, round: ReviewRound, candidate: RepairDispatchCandidate): 'stop' {
  const subject = `Round ${round.attempt} of ${context.slug}`;
  context.ports.output.log(hasPendingResponse(context, candidate.turn)
    ? `${subject} has a submitted repair answer that is not recorded yet; no implementer was launched. A direct px review ${context.slug} checks it before any launch.`
    : `${subject} has no recorded repair answer and the policy did not select a repair; no implementer was launched.`);
  return 'stop';
}

async function selectRepairDispatch(context: LoopContext, round: ReviewRound, disposition: Disposition,
  preFixHead: string | null, directOperatorRetry: boolean) {
  if (await stopIfControllerSuperseded(context, 'implementer dispatch')) { return 'stop'; }
  let candidate = await repairDispatchCandidate(context, round);
  if (typeof candidate === 'string') { return candidate; }
  if (!round.testsRepairRevision && context.isContinue && round.attempt === context.state.round && context.ports.provider) {
    await existingDispositionOnContinue(context, round, disposition);
    if (await stopIfControllerSuperseded(context, 'implementer dispatch')) { return 'stop'; }
    candidate = await repairDispatchCandidate(context, round);
    if (typeof candidate === 'string') { return candidate; }
  }
  return initializeRepairResponse(context, round, disposition, candidate, preFixHead, directOperatorRetry);
}

interface RepairDispatchCandidate {
  readonly phase: ReviewPhase;
  readonly version?: MissionVersion;
  readonly decisionRevision?: string;
  readonly turn?: string;
}

async function refuseRepair(context: LoopContext, reason: string): Promise<'stop'> {
  const detail = `Review repair for ${context.slug} stopped: ${reason}. Run px review ${context.slug}.`;
  context.ports.output.error(detail);
  if (!context.dryRun) { await context.ports.output.onAutonomousStop?.(detail); }
  context.exit(1);
  return 'stop';
}

async function persistImplementerStart(context: LoopContext, round: ReviewRound, candidate: RepairDispatchCandidate): Promise<'stop' | null> {
  const { ports, state } = context;
  try {
    if (round.testsRepairRevision && candidate.phase === 'reviewing') {
      await ports.state.persist(state, candidate.version);
      return null;
    }
    const refusal = await persistReviewRepairPhases(state, ports.state, candidate.phase, candidate.version, Boolean(round.approvedTestsRepair));
    return refusal ? await refuseRepair(context, refusal) : null;
  } catch (error) {
    if (!isStaleWrite(error)) { throw error; }
    const loaded = await ports.missionStore?.load(missionId(context.slug));
    const current = loaded?.kind === 'found' ? loaded.mission.review?.rounds.at(-1) : undefined;
    const blocker = loaded?.kind === 'found' ? durableHumanHandoff(loaded.mission) : null;
    return await refuseRepair(context, blocker ?? (current
      ? `the Mission changed to round ${current.number}, revision ${current.subject.revision}, phase ${current.phase}`
      : 'the current review could not be reloaded after a concurrent write'));
  }
}

/** Re-read repair authority after policy selection and before consulting implementer output. */
async function repairDispatchCandidate(context: LoopContext, round: ReviewRound): Promise<RepairDispatchCandidate | 'stop' | 'next-round'> {
  const { ports, state } = context;
  if (!ports.missionStore) { return { phase: state.phase }; }
  const loaded = await ports.missionStore.load(missionId(context.slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) {
    return await refuseRepair(context, 'the current review is unavailable');
  }
  const current = currentReviewRound(loaded.mission.review);
  const blocker = repairDispatchBlocker(context, round, loaded.mission, current);
  if (blocker) { return await refuseRepair(context, blocker); }
  // The resolution owner can finish while policy chooses a repair. Let the
  // ordinary next-round preparation verify and submit that recorded candidate.
  if (!round.testsRepairRevision && current.response) { return 'next-round'; }
  return { phase: current.phase, version: loaded.version, decisionRevision: current.decision?.revision ?? undefined, turn: repairTurn(current) };
}

function repairDispatchBlocker(context: LoopContext, round: ReviewRound, mission: Mission, current: StoredReviewRound): string | null {
  const handoff = durableHumanHandoff(mission);
  if (handoff) { return handoff; }
  const selection = context.selectedRepair;
  const selected = selection?.round.number === context.state.round ? selection : undefined;
  const changedSubject = selected && (current.startedAt !== selected.round.startedAt
    || current.subject.revision !== selected.round.subject.revision);
  if (current.number !== context.state.round || changedSubject) {
    return `current round ${current.number}, revision ${current.subject.revision}, phase ${current.phase} superseded this repair`;
  }
  if (!round.testsRepairRevision && current.response) {
    if (matchesRecordedRepair(context, mission.status, current, current.response.resultingRevision)) { return null; }
    return `round ${current.number} already recorded a repair at ${current.response.resultingRevision} and is ${current.phase}`;
  }
  if (!selected?.head) { return null; }
  const head = context.ports.preReview.head();
  return selected.head === head ? null
    : `checkout revision changed to ${head ?? 'unavailable'} while round ${current.number} was ${current.phase}`;
}

function matchesRecordedRepair(context: LoopContext, lane: Mission['status'], round: StoredReviewRound, resultingRevision: string): boolean {
  const head = context.ports.preReview.head();
  const subject = { ...round.subject, revision: changeRevision(resultingRevision) };
  return (lane === 'active' || lane === 'review') && round.decision?.kind === 'changes-requested'
    && round.startedAt === context.state.startedAt && round.implementer === context.identities.implementer
    && Boolean(head && reviewedChangeCovers(context.ports.preReview.sameReviewedChange, subject, head));
}

async function committedImplementation(context: LoopContext, round: ReviewRound, disposition: Disposition,
  preFixHead: string | null, postFixHead: string | null): Promise<boolean> {
  if (disposition.skippedLaunch || preFixHead === null || postFixHead === null || postFixHead !== preFixHead) { return true; }
  return disposition.value === 'CHANGES_MADE' && !round.testsRepairRevision
    && await storedImplementerResolution(context, postFixHead) === 'CHANGES_MADE';
}
