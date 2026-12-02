import { recordProviderResolution } from './provider-observations.js';
/**
 * The implementer half of a round: launch act-on-review, consume and recover
 * its disposition, and decide the next step — another review round, a stop for
 * a blocked/parked implementer, or human escalation when no new revision exists.
 */
import { currentReviewRound, isPausedImplementerDisposition, reviewStatus, type ReviewRound as StoredReviewRound } from '../../domain/review.js';
import { startReviewAction } from './action-limit.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { isStaleWrite, type MissionVersion } from '../domain-ports.js';
import type { ReviewPhase } from '../../domain/review-phase-policy.js';
import { durableHumanHandoff } from '../review-recovery.js';
import { DEFAULT_REBOUND_ATTEMPTS, rebound } from '../rebound-kernel.js';
import { isArtifactInfraFailure, isPollTimeout, type ImplementerArtifactFacts } from '../ports/review-round.js';
import { persistReviewRepairPhases, transitionReviewRepair } from '../review-repair-lifecycle.js';
import { adoptLaunchedAgent, elapsedSince, reboundCollaborators, stopIfControllerSuperseded, type LoopContext, type ReviewRound } from './round.js';

/** Implementer-phase scratch for one round. */
interface Disposition {
  value: unknown;
  /** A stale BLOCKED/PARKED found on continuation: the implementer is relaunched. */
  reLaunch: boolean;
  sinceIso: string;
  /** The disposition predates this run, so no relaunch produced a revision. */
  skippedLaunch: boolean;
  implementerExited: boolean;
  providerObserved: boolean;
}

type Step = 'stop' | 'next-round' | 'repaired';

export async function stopTestsRepair(context: LoopContext, reason: 'MISSING' | 'STALE' | 'REFUSED', detail: string): Promise<'stop'> {
  context.ports.output.error(detail);
  await context.escalateToHumanReview(`REPAIR_TESTS_${reason}`);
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
    context.emit({ kind: 'implementer-dry-run-prompt', prompt: ports.agents.dryRunPrompt('implementer', round.promptFacts()) });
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
  context.emit({ kind: 'implementer-launching', attempt: round.attempt, implementer: identities.implementer });
  let launch;
  try {
    launch = await ports.agents.launch({ role: 'implementer', agent: identities.implementer,
      exclude: [identities.reviewer], prompt: round.promptFacts(reviewState),
      ...(round.approvedTestsRepair ? { pinnedAgent: true } : {}) });
  } catch (err: unknown) {
    context.emit({ kind: 'implementer-launch-failed', implementer: identities.implementer, message: (err as Error).message });
    context.exit(1);
    return 'stop';
  }
  await adoptLaunchedAgent(context, 'implementer', identities.implementer, launch);
  disposition.implementerExited = launch?.result?.status === 0;
  await ports.agents.recordStage('implementer', state, identities, launch);
  context.emit({ kind: 'implementer-completed', attempt: round.attempt, implementer: identities.implementer });
  return null;
}

/**
 * A resolution may commit to Mission authority while the implementer still
 * runs. Accept it only for this exact implementer turn: same round, same
 * implementer, CHANGES_MADE, and a resulting revision equal to the branch tip.
 */
async function storedImplementerResolution(context: LoopContext): Promise<string | null> {
  const store = context.ports.missionStore;
  if (!store) { return null; }
  try {
    const loaded = await store.load(missionId(context.slug));
    if (loaded.kind !== 'found' || !loaded.mission.review) { return null; }
    const round = currentReviewRound(loaded.mission.review);
    if (round.number !== context.state.round || round.implementer !== context.identities.implementer || round.disposition !== 'CHANGES_MADE' || !round.response) {
      return null;
    }
    const revision = context.ports.preReview.head();
    return revision && round.response.resultingRevision === revision ? 'CHANGES_MADE' : null;
  } catch {
    return null;
  }
}

function implementerDiagnostic(context: LoopContext, artifacts: ImplementerArtifactFacts, fallback: string): string {
  return artifacts.diagnostic || (artifacts.consumed ? `Implementer ${context.identities.implementer} ${fallback}` : `Implementer ${context.identities.implementer} completed with no protocol output`);
}

/**
 * Consume the implementer's output; incomplete output is relaunched through one
 * rebound occurrence, and an infrastructure failure or spent budget escalates.
 */
async function consumeImplementerOutput(context: LoopContext, round: ReviewRound, reviewState: unknown, disposition: Disposition): Promise<'stop' | null> {
  const { ports, state, identities } = context;
  let artifacts = await ports.artifacts.consumeImplementer(identities.implementer, state);
  if (!artifacts.consumed && disposition.implementerExited) {
    const stored = await storedImplementerResolution(context);
    if (stored) {
      disposition.value = stored;
      context.emit({ kind: 'stored-resolution', attempt: round.attempt, implementer: identities.implementer });
      return null;
    }
    context.emit({ kind: 'missing-implementer-output', attempt: round.attempt, implementer: identities.implementer });
  }
  if (!artifacts.consumed && !disposition.implementerExited) { return null; }
  if (artifacts.changedRevision === false) {
    await context.escalateToHumanReview('IMPLEMENTER_NO_CHANGE');
    return 'stop';
  }
  if (artifacts.ok) {
    disposition.value = artifacts.disposition;
    return null;
  }
  const diagnostic = implementerDiagnostic(context, artifacts, 'produced incomplete or invalid artifacts');
  if (isArtifactInfraFailure(artifacts.failureReason)) {
    context.emit({ kind: 'implementer-artifact-infra', diagnostic: diagnostic });
    await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_INFRA_FAILURE');
    return 'stop';
  }
  if (round.capReached()) { return await round.stopForCap('implementer artifact'); }
  let stored: string | null = null;
  const maxAttempts = round.occurrenceBudget(DEFAULT_REBOUND_ATTEMPTS);
  const recovery = await rebound({ kind: 'artifact-incomplete', role: 'implementer', diagnostic, failureReason: artifacts.failureReason }, {
    ...reboundCollaborators(context, 'implementer', () => round.promptFacts(reviewState)),
    implementer: identities.implementer, maxAttempts,
    verify: async () => {
      artifacts = await ports.artifacts.consumeImplementer(identities.implementer);
      if (!artifacts.consumed) {
        stored = await storedImplementerResolution(context);
        if (stored) {
          context.emit({ kind: 'stored-recovery-resolution', attempt: round.attempt, implementer: identities.implementer });
          return { ok: true };
        }
        return { ok: false, diagnostic: `Implementer ${identities.implementer} produced no round artifacts after the relaunch` };
      }
      return artifacts.ok ? { ok: true } : { ok: false, diagnostic: artifacts.diagnostic || `Implementer ${identities.implementer} still produced incomplete artifacts after the relaunch`, reason: { kind: 'artifact-incomplete', role: 'implementer', diagnostic: artifacts.diagnostic ?? '', failureReason: artifacts.failureReason } };
    },
  });
  round.used += recovery.attempts ?? 0;
  identities.implementer = recovery.implementer || identities.implementer;
  if (recovery.outcome !== 'fixed') {
    return await failedImplementerRecovery(context, round, recovery, maxAttempts);
  }
  context.emit({ kind: 'implementer-artifacts-recovered', attempts: recovery.attempts });
  disposition.value = (artifacts.consumed ? artifacts.disposition : null) || stored;
  return null;
}

async function failedImplementerRecovery(context: LoopContext, round: ReviewRound, recovery: Awaited<ReturnType<typeof rebound>>, maxAttempts: number): Promise<'stop' | null> {
  const { slug } = context;
  if (recovery.outcome === 'human-only') {
    context.emit({ kind: 'implementer-recovery-human', slug: slug });
    await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_INFRA_FAILURE');
    return 'stop';
  }
  if (round.capReached()) { return await round.stopForCap('implementer artifact'); }
  context.emit({ kind: 'implementer-recovery-exhausted', maxAttempts: maxAttempts, slug: slug });
  await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED');
  return 'stop';
}

/** Poll for the disposition; a timeout relaunches the implementer through the kernel. */
async function pollDisposition(context: LoopContext, round: ReviewRound, reviewState: unknown, disposition: Disposition): Promise<'stop' | null> {
  const { ports, state, identities } = context;
  if (!disposition.value && ports.provider) {
    disposition.providerObserved = true;
    disposition.value = await ports.provider.pollDisposition(identities.implementer, disposition.sinceIso, { label: `round ${round.attempt} disposition`, retryCount: 0 });
  }
  if (!isPollTimeout(disposition.value)) {
    if (disposition.value) { return null; }
    context.emit({ kind: 'missing-disposition', implementer: identities.implementer });
    context.exit(1);
    return 'stop';
  }
  const recovery = await rebound({
    kind: 'agent-timeout', role: 'implementer',
    diagnostic: `No implementer disposition for ${ports.branch} after ${elapsedSince(state.startedAt)}.`,
    expectedOutput: 'a disposition: PUSHBACK_ALL, BLOCKED, PARKED, or a completed fix response',
  }, {
    ...reboundCollaborators(context, 'implementer', () => round.promptFacts(reviewState)),
    implementer: identities.implementer, step: 'act-on-review', role: 'implementer', exclude: [identities.reviewer],
    maxAttempts: round.occurrenceBudget(DEFAULT_REBOUND_ATTEMPTS),
    verify: async () => {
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
  round.used += recovery.attempts;
  identities.implementer = recovery.implementer || identities.implementer;
  if (recovery.outcome === 'fixed') { return null; }
  if (recovery.outcome === 'human-only') {
    context.emit({ kind: 'implementer-timeout-infra', diagnostic: recovery.diagnostic });
    await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_INFRA_FAILURE');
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
  const hasCommittedChange = committedImplementation(disposition, preFixHead, postFixHead);
  if (!hasCommittedChange) {
    state.disposition = 'IMPLEMENTER_NO_CHANGE';
    state.metadata = { ...state.metadata, humanEscalationReason: 'IMPLEMENTER_NO_CHANGE', humanEscalatedAt: new Date().toISOString() };
    await ports.state.persist(state);
    await ports.output.onAutonomousStop?.('implementer reported CHANGES_MADE with no new revision');
    context.emit({ kind: 'implementer-no-change', attempt: round.attempt });
    return 'stop';
  }
  await recordObservedResolution(context, disposition, value);
  if (round.testsRepairRunId && postFixHead) {
    try { await ports.policyActions!.completeTestsRepair!(round.testsRepairRunId, postFixHead); }
    catch (error) { return await stopTestsRepair(context, 'REFUSED', String(error)); }
  }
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

/** Run the implementer answer to the current round's findings. */
export async function runImplementerPhase(context: LoopContext, round: ReviewRound, reviewState: unknown): Promise<Step> {
  const preFixHead = context.ports.preReview.head();
  const disposition: Disposition = { value: undefined, reLaunch: false, sinceIso: context.state.startedAt, skippedLaunch: false, implementerExited: false, providerObserved: false };
  if (await stopIfControllerSuperseded(context, 'implementer dispatch')) { return 'stop'; }
  let candidate = await repairDispatchCandidate(context, round);
  if (!candidate) { return 'stop'; }
  if (!round.testsRepairRevision) { await existingDispositionOnContinue(context, round, disposition); }
  if (!round.testsRepairRevision && context.isContinue && round.attempt === context.state.round && context.ports.provider) {
    if (await stopIfControllerSuperseded(context, 'implementer dispatch')) { return 'stop'; }
    candidate = await repairDispatchCandidate(context, round);
    if (!candidate) { return 'stop'; }
  }
  if (disposition.value) {
    context.emit({ kind: 'existing-disposition', attempt: round.attempt, value: disposition.value });
    disposition.skippedLaunch = true;
  } else {
    if (!await startReviewAction(context, 'repair', `review:${round.attempt}:repair`)) { return 'stop'; }
    if (await launchImplementer(context, round, reviewState, disposition, candidate)) { return 'stop'; }
    if (await consumeImplementerOutput(context, round, reviewState, disposition)) { return 'stop'; }
    if (await pollDisposition(context, round, reviewState, disposition)) { return 'stop'; }
  }
  return applyDisposition(context, round, disposition, preFixHead);
}

interface RepairDispatchCandidate {
  readonly phase: ReviewPhase;
  readonly version?: MissionVersion;
}

function refuseRepair(context: LoopContext, reason: string): 'stop' {
  context.ports.output.error(`Review repair for ${context.slug} stopped: ${reason}. Run px review ${context.slug}.`);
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
    return refusal ? refuseRepair(context, refusal) : null;
  } catch (error) {
    if (!isStaleWrite(error)) { throw error; }
    const loaded = await ports.missionStore?.load(missionId(context.slug));
    const current = loaded?.kind === 'found' ? loaded.mission.review?.rounds.at(-1) : undefined;
    const blocker = loaded?.kind === 'found' ? durableHumanHandoff(loaded.mission) : null;
    return refuseRepair(context, blocker ?? (current
      ? `the Mission changed to round ${current.number}, revision ${current.subject.revision}, phase ${current.phase}`
      : 'the current review could not be reloaded after a concurrent write'));
  }
}

/** Re-read repair authority after policy selection and before consulting implementer output. */
async function repairDispatchCandidate(context: LoopContext, round: ReviewRound): Promise<RepairDispatchCandidate | null> {
  const { ports, state } = context;
  if (!ports.missionStore || context.dryRun) { return { phase: state.phase }; }
  const loaded = await ports.missionStore.load(missionId(context.slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) {
    refuseRepair(context, 'the current review is unavailable');
    return null;
  }
  const current = currentReviewRound(loaded.mission.review);
  const blocker = repairDispatchBlocker(context, round, loaded.mission, current);
  if (blocker) { refuseRepair(context, blocker); return null; }
  return { phase: current.phase, version: loaded.version };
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
    return `round ${current.number} already recorded a repair at ${current.response.resultingRevision} and is ${current.phase}`;
  }
  if (!selected?.head) { return null; }
  const head = context.ports.preReview.head();
  return selected.head === head ? null
    : `checkout revision changed to ${head ?? 'unavailable'} while round ${current.number} was ${current.phase}`;
}

function committedImplementation(disposition: Disposition, preFixHead: string | null, postFixHead: string | null): boolean {
  return disposition.skippedLaunch || preFixHead === null || postFixHead === null || postFixHead !== preFixHead;
}
