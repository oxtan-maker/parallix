import { randomUUID } from 'node:crypto';
import { agentFamily } from '../../domain/agents.js';
import { missionId, type Mission } from '../../domain/mission.js';
import { currentReviewRound, isPausedImplementerDisposition } from '../../domain/review.js';
import { DEFAULT_REBOUND_ATTEMPTS, rebound } from '../rebound-kernel.js';
import { isArtifactInfraFailure, type ImplementerArtifactFacts, type SelectedRepairResponse } from '../ports/review-round.js';
import { TestsRepairEvidenceMissing } from '../repair-checkpoint-service.js';
import { durableHumanHandoff } from '../review-recovery.js';
import { reboundCollaborators, stopIfControllerSuperseded, type LoopContext, type ReviewRound } from './round.js';

/** Implementer-phase scratch for one round. */
export interface Disposition {
  value: unknown;
  /** A stale BLOCKED/PARKED found on continuation: the implementer is relaunched. */
  reLaunch: boolean;
  sinceIso: string;
  /** The disposition predates this run, so no relaunch produced a revision. */
  skippedLaunch: boolean;
  implementerExited: boolean;
  providerObserved: boolean;
  response?: SelectedRepairResponse;
  responseAuthority?: ReturnType<typeof responseAuthority>;
  validatedRevision?: string;
}

/**
 * A resolution may commit to Mission authority while the implementer still
 * runs. Accept it only for this exact implementer turn: same round, same
 * implementer, CHANGES_MADE, and a resulting revision equal to the branch tip.
 */
export async function storedImplementerResolution(context: LoopContext, expectedHead?: string | null): Promise<string | null> {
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
    return revision && (expectedHead === undefined || revision === expectedHead)
      && round.response.resultingRevision === revision ? 'CHANGES_MADE' : null;
  } catch {
    return null;
  }
}

/** Stop on the publication error when this repair already committed its response. */
export async function stopAfterCommittedImplementerResponse(context: LoopContext, diagnostic: string): Promise<boolean> {
  if (!await storedImplementerResolution(context)) { return false; }
  context.ports.output.error(diagnostic);
  context.exit(1);
  return true;
}

function implementerDiagnostic(context: LoopContext, artifacts: ImplementerArtifactFacts, fallback: string): string {
  return artifacts.diagnostic || (artifacts.consumed ? `Implementer ${context.identities.implementer} ${fallback}` : `Implementer ${context.identities.implementer} completed with no protocol output`);
}

export async function selectedResponseAuthority(context: LoopContext) {
  const loaded = await context.ports.missionStore?.load(missionId(context.slug));
  return responseAuthority(loaded?.kind === 'found' ? loaded.mission : undefined);
}

function responseAuthority(mission?: Mission) {
  if (!mission?.review) { return undefined; }
  const { status, assignee } = mission;
  const { number, startedAt, subject, phase, disposition, decision, implementer } = currentReviewRound(mission.review);
  return { turn: JSON.stringify({ status, number, startedAt, subject, decision }), assignee, implementer, phase, disposition };
}

function sameResponseTurn(expected: Disposition['responseAuthority'], actual: Disposition['responseAuthority'], stored: boolean): boolean {
  if (!expected || !actual) { return expected === actual; }
  return expected.turn === actual.turn && expected.assignee === actual.assignee && expected.implementer === actual.implementer
    && (stored || (expected.phase === actual.phase && expected.disposition === actual.disposition));
}

async function selectedResponseStopped(context: LoopContext, disposition: Disposition, stored = false): Promise<boolean> {
  if (await stopIfControllerSuperseded(context, 'implementer response')) { return true; }
  const loaded = await context.ports.missionStore?.load(missionId(context.slug));
  const mission = loaded?.kind === 'found' ? loaded.mission : undefined;
  const blocker = mission ? durableHumanHandoff(mission) : null;
  if (blocker) { context.ports.output.error(blocker); return true; }
  if (sameResponseTurn(disposition.responseAuthority, responseAuthority(mission), stored)) { return false; }
  context.ports.output.error(`Review repair for ${context.slug} was superseded before implementer response. Run px review ${context.slug}.`);
  return true;
}

async function checkTestsEvidence(check: () => Promise<void>): Promise<ImplementerArtifactFacts | null> {
  try { await check(); return null; }
  catch (error) {
    return { consumed: true, ok: false, diagnostic: error instanceof Error ? error.message : String(error),
      repairRefused: !(error instanceof TestsRepairEvidenceMissing) };
  }
}

function boundResponse(context: LoopContext, round: ReviewRound, response: SelectedRepairResponse): SelectedRepairResponse {
  const { testsRepairRunId, validateTestsRecheck } = round;
  const validate = context.ports.policyActions?.validateTestsRepair;
  return {
    ...response,
    validateTestsRecheck: validateTestsRecheck && (() => checkTestsEvidence(validateTestsRecheck)),
    validateCommittedTestsEvidence: testsRepairRunId && validate
      ? revision => checkTestsEvidence(() => validate(testsRepairRunId, revision)) : undefined,
  };
}

async function refuseSelectedResponse(context: LoopContext, diagnostic: string): Promise<'stop'> {
  context.ports.output.error(diagnostic);
  await context.escalateToHumanReview('REPAIR_TESTS_REFUSED');
  return 'stop';
}

async function checkSelectedResponse(context: LoopContext, round: ReviewRound, response: SelectedRepairResponse,
  artifacts: ImplementerArtifactFacts): Promise<ImplementerArtifactFacts | 'stop'> {
  if (artifacts.repairRefused) {
    return refuseSelectedResponse(context, artifacts.diagnostic ?? 'The selected repair handoff was refused.');
  }
  const revision = context.ports.preReview.head();
  if (artifacts.resultingRevision && artifacts.resultingRevision !== revision) {
    const diagnostic = `The checkout changed after the implementer submitted ${artifacts.resultingRevision}. Run px review ${context.slug}.`;
    context.ports.output.error(diagnostic);
    await context.ports.output.onAutonomousStop?.(diagnostic);
    context.exit(1);
    return 'stop';
  }
  if (!artifacts.ok) { return artifacts; }
  if (isPausedImplementerDisposition(artifacts.disposition) || artifacts.disposition === 'PUSHBACK_ALL') {
    return artifacts;
  }
  if (artifacts.testsOnly && revision === response.originalRevision) {
    round.testsRecheckAccepted = true;
    return artifacts;
  }
  if (!revision || !response.originalRevision || revision === response.originalRevision) {
    return { consumed: true, ok: false, diagnostic: 'A claimed code fix needs a new committed revision.' };
  }
  return completeCommittedResponse(context, round.testsRepairRunId, revision, artifacts);
}

async function completeCommittedResponse(context: LoopContext, runId: string | undefined, revision: string,
  artifacts: ImplementerArtifactFacts): Promise<ImplementerArtifactFacts | 'stop'> {
  if (!runId) { return artifacts; }
  const rejected = await checkTestsEvidence(() => context.ports.policyActions!.completeTestsRepair!(runId, revision));
  if (rejected?.repairRefused) { return refuseSelectedResponse(context, rejected.diagnostic!); }
  return rejected ?? artifacts;
}

export async function readSelectedResponse(context: LoopContext, round: ReviewRound, disposition: Disposition,
  response: SelectedRepairResponse, relaunch: boolean): Promise<ImplementerArtifactFacts | 'stop'> {
  const { ports, state, identities } = context;
  // Only the stored code-resolution fallback needs HEAD before reading the handoff.
  const canUseStoredResolution = !response.tests && (relaunch || disposition.implementerExited);
  const head = canUseStoredResolution ? ports.preReview.head() : null;
  const stored = head ? await storedImplementerResolution(context, head) : null;
  if (await selectedResponseStopped(context, disposition, Boolean(stored))) { return 'stop'; }
  if (stored) {
    disposition.validatedRevision = head ?? undefined;
    context.emit({ kind: relaunch ? 'stored-recovery-resolution' : 'stored-resolution', attempt: round.attempt, implementer: identities.implementer });
    return { consumed: true, ok: true, disposition: stored };
  }
  const output = await ports.artifacts.consumeImplementer(identities.implementer, state, boundResponse(context, round, response));
  const checked = await checkSelectedResponse(context, round, response, output);
  if (checked !== 'stop' && checked.ok) { disposition.validatedRevision = checked.resultingRevision; }
  return checked;
}

async function readImplementerResponse(context: LoopContext, round: ReviewRound, disposition: Disposition,
  relaunch = false): Promise<ImplementerArtifactFacts | 'stop'> {
  if (disposition.response) { return readSelectedResponse(context, round, disposition, disposition.response, relaunch); }
  if (await stopIfControllerSuperseded(context, 'implementer response')) { return 'stop'; }
  const { ports, state, identities } = context;
  const artifacts = await ports.artifacts.consumeImplementer(identities.implementer, relaunch ? undefined : state);
  if (artifacts.consumed || (!relaunch && !disposition.implementerExited)) { return artifacts; }
  const stored = await storedImplementerResolution(context);
  if (stored) {
    context.emit({ kind: relaunch ? 'stored-recovery-resolution' : 'stored-resolution', attempt: round.attempt, implementer: identities.implementer });
    return { consumed: true, ok: true, disposition: stored };
  }
  if (!relaunch) { context.emit({ kind: 'missing-implementer-output', attempt: round.attempt, implementer: identities.implementer }); }
  return artifacts;
}

/** Consume the immediate response. After a launch error, reconcile any submitted answer without retrying. */
export async function consumeImplementerOutput(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition, reconcileOnly = false): Promise<'stop' | null> {
  const artifacts = await readImplementerResponse(context, round, disposition);
  if (artifacts === 'stop') { return 'stop'; }
  if (!artifacts.consumed && (reconcileOnly || !disposition.implementerExited)) { return null; }
  if (!disposition.response && artifacts.changedRevision === false) {
    await context.escalateToHumanReview('IMPLEMENTER_NO_CHANGE');
    return 'stop';
  }
  if (artifacts.ok) {
    disposition.value = artifacts.disposition;
    return null;
  }
  const diagnostic = implementerDiagnostic(context, artifacts, 'produced incomplete or invalid artifacts');
  if (reconcileOnly) {
    if (artifacts.diagnostic) { context.ports.output.error(artifacts.diagnostic); }
    return 'stop';
  }
  if (isArtifactInfraFailure(artifacts.failureReason)) {
    if (!await stopAfterCommittedImplementerResponse(context, diagnostic)) {
      context.emit({ kind: 'implementer-artifact-infra', diagnostic });
      await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_INFRA_FAILURE');
    }
    return 'stop';
  }
  return recoverImplementerResponse(context, round, reviewState, disposition,
    { kind: 'artifact-incomplete', role: 'implementer', diagnostic, failureReason: artifacts.failureReason });
}

type ResponseRecovery = Extract<Parameters<typeof rebound>[0], { kind: 'artifact-incomplete' | 'agent-timeout' }>;

export async function recoverImplementerResponse(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition, reason: ResponseRecovery): Promise<'stop' | null> {
  if (round.capReached()) { return await round.stopForCap('implementer artifact'); }
  const { ports, identities } = context;
  const selected = disposition.response;
  let stopped = false;
  let latestDiagnostic = reason.diagnostic;
  let retryHead = selected ? ports.preReview.head() : null;
  const maxAttempts = round.occurrenceBudget(DEFAULT_REBOUND_ATTEMPTS);
  const collaborators = reboundCollaborators(context, 'implementer', () => {
    if (selected) { disposition.response = { ...selected, id: selected.id.slice(0, -12) + randomUUID().slice(-12) }; }
    return { ...round.promptFacts(reviewState), responseId: disposition.response?.id };
  });
  const recovery = await rebound(reason, {
    ...collaborators,
    applyAgentFallback: async input => {
      const actual = await collaborators.applyAgentFallback?.(input) ?? input.original;
      if (actual !== input.original && disposition.responseAuthority) {
        disposition.responseAuthority.assignee = agentFamily(actual);
        disposition.responseAuthority.implementer = agentFamily(actual);
      }
      return actual;
    },
    // Both artifact rejections and selected timeouts keep the same repair authority.
    ...(selected ? { repairPrompt: async () => {
      if (await selectedResponseStopped(context, disposition) || ports.preReview.head() !== retryHead) {
        stopped = true;
        throw new Error('The selected repair was superseded before its handoff retry.');
      }
      return `The selected act-on-review handoff was rejected:
${latestDiagnostic}

Resume this repair at ${retryHead}. Record any missing evidence on the original checkpoint and submit the complete response with px resolve before exiting.`;
    } } : {}),
    implementer: identities.implementer, maxAttempts,
    verify: async () => {
      const artifacts = await readImplementerResponse(context, round, disposition, true);
      if (artifacts === 'stop') {
        stopped = true;
        return { ok: false, workflowBlock: { cause: 'repair-handoff-stopped',
          diagnostic: 'The selected repair response cannot proceed.', nextAction: `Inspect px status ${context.slug}.` } };
      }
      if (artifacts.ok) {
        disposition.value = artifacts.disposition;
        return { ok: true };
      }
      if (selected) { retryHead = ports.preReview.head(); }
      latestDiagnostic = implementerDiagnostic(context, artifacts, 'still produced incomplete artifacts after the relaunch');
      return { ok: false, diagnostic: latestDiagnostic, reason: { kind: 'artifact-incomplete', role: 'implementer', diagnostic: latestDiagnostic, failureReason: artifacts.failureReason } };
    },
  });
  if (stopped || (recovery.outcome !== 'fixed' && await stopIfControllerSuperseded(context, 'implementer response'))) { return 'stop'; }
  round.used += recovery.attempts ?? 0;
  identities.implementer = recovery.implementer || identities.implementer;
  if (recovery.outcome !== 'fixed') {
    return await failedImplementerRecovery(context, round, recovery, maxAttempts, reason.kind === 'agent-timeout');
  }
  disposition.providerObserved = false;
  context.emit({ kind: 'implementer-artifacts-recovered', attempts: recovery.attempts });
  return null;
}

async function failedImplementerRecovery(context: LoopContext, round: ReviewRound, recovery: Awaited<ReturnType<typeof rebound>>,
  maxAttempts: number, timeout: boolean): Promise<'stop'> {
  const { slug, state, ports } = context;
  if (recovery.outcome === 'human-only') {
    if (!await stopAfterCommittedImplementerResponse(context, recovery.diagnostic)) {
      context.emit({ kind: 'implementer-recovery-human', slug });
      await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_INFRA_FAILURE');
    }
    return 'stop';
  }
  if (round.capReached()) { return await round.stopForCap(timeout ? 'implementer timeout recovery' : 'implementer artifact'); }
  if (timeout) {
    await ports.state.persist(state);
    context.emit({ kind: 'implementer-timeout-exhausted', dossier: recovery.dossier, branch: ports.branch });
    await context.escalateToHumanReview('IMPLEMENTER_TIMEOUT_EXHAUSTED');
    return 'stop';
  }
  context.emit({ kind: 'implementer-recovery-exhausted', maxAttempts, slug });
  await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED');
  return 'stop';
}

export async function stopForInvalidImplementerContract(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition, blocker: import('../../domain/rebound-policy.js').InvalidContractBlocker): Promise<'stop'> {
  if (await consumeImplementerOutput(context, round, reviewState, disposition, true)) {
    context.exit(1);
    return 'stop';
  }
  const { diagnostic, authorityReason, proposedCorrection } = blocker;
  const detail = `${diagnostic} Operator action required: ${authorityReason}. Proposed correction: ${proposedCorrection}.`;
  context.ports.output.error(detail);
  // Persist the handoff against the phase left by response reconciliation.
  const current = await context.ports.state.read();
  if (current?.round === context.state.round && current.startedAt === context.state.startedAt
    && !await stopIfControllerSuperseded(context, 'implementer contract escalation')) {
    Object.assign(context.state, current);
    await context.escalateToHumanReview('IMPLEMENTER_ARTIFACT_INFRA_FAILURE', detail);
  }
  context.exit(1);
  return 'stop';
}
