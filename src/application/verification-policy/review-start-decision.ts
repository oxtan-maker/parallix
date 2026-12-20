import type { PerAction, PolicyActionName, PolicyRoundPlan } from './policy-artifact.js';
import { deriveBelief } from './belief.js';
import { recommend } from './recommend.js';
import { settleReviewStartOutcomes } from './review-start-outcome.js';
import type { HumanReviewWithdrawal, HumanReviewWithdrawalInput, PolicyLoadResult, PolicySelection, ReviewEntryPin, ReviewEntryPinInput, ReviewStartDecision,
  ReviewStartDecisionInput, ReviewStartFacts, ReviewStartFailure,
  ReviewStartFailureKind, ReviewStartPolicyPorts, TestsActionStartFacts,
  VerificationActionStartFacts } from '../ports/verification-policy.js';

export const REVIEW_START_DECISION_EVENT = 'verification.review-start-decision';
export const REVIEW_ENTRY_PIN_EVENT = 'verification.review-entry-assignment';
export const HUMAN_REVIEW_WITHDRAWAL_EVENT = 'verification.human-review-withdrawal';
export const REVIEW_START_OBSERVATION_DEADLINE_MS = 250;

function required(value: string, field: string): string {
  if (!value.trim()) { throw new Error(`${field} is required`); }
  return value;
}

/** Stable across restarts; deliberately contains only the three W8 identities. */
export function reviewStartDecisionKey(input: Pick<ReviewStartDecision,
  'missionId' | 'changeIdentity' | 'actionSequence'>): string {
  if (!Number.isSafeInteger(input.actionSequence) || input.actionSequence < 1) {
    throw new Error('actionSequence must be a positive safe integer');
  }
  return ['review-start', required(input.missionId, 'missionId'),
    input.changeIdentity === null ? 'unknown' : required(input.changeIdentity, 'changeIdentity'), String(input.actionSequence)]
    .map(encodeURIComponent).join(':');
}

export function reviewStartDecision(input: ReviewStartDecisionInput, actionSequence: number,
  sameRevisionRerun: boolean | null): ReviewStartDecision {
  return {
    ...input,
    schemaVersion: 1,
    actionSequence,
    sameRevisionRerun,
    idempotencyKey: reviewStartDecisionKey({ ...input, actionSequence }),
    recordedAt: new Date().toISOString(),
  };
}

export function humanReviewWithdrawal(input: HumanReviewWithdrawalInput): HumanReviewWithdrawal {
  if (!Number.isSafeInteger(input.round) || input.round < 1) { throw new Error('round must be a positive safe integer'); }
  const idempotencyKey = ['human-withdrawal', required(input.repositoryId, 'repositoryId'), required(input.missionId, 'missionId'),
    required(input.changeIdentity, 'changeIdentity'), String(input.round)].map(encodeURIComponent).join(':');
  return { ...input, schemaVersion: 1, idempotencyKey, recordedAt: new Date().toISOString() };
}

export function reviewEntryPinKey(input: Pick<ReviewEntryPin,
  'missionId' | 'repositoryId' | 'changeIdentity' | 'actionSequence'>): string {
  return ['review-entry', required(input.repositoryId, 'repositoryId'), required(input.missionId, 'missionId'),
    input.changeIdentity === null ? 'unknown' : required(input.changeIdentity, 'changeIdentity'), String(input.actionSequence)]
    .map(encodeURIComponent).join(':');
}

export function reviewEntryPin(input: ReviewEntryPinInput): ReviewEntryPin {
  const actionSequence = 1 as const;
  return {
    ...input,
    schemaVersion: 1,
    idempotencyKey: reviewEntryPinKey({ ...input, actionSequence }),
    actionSequence,
    recordedAt: new Date().toISOString(),
  };
}

function unknownProbabilities(): PerAction<null> { return { agent: null, human: null, tests: null }; }

function artifactFailure(reason: Extract<PolicyLoadResult, { kind: 'fixed' }>['reason']): ReviewStartFailure {
  return { kind: `artifact-${reason}`, message: `verification policy artifact is ${reason}` };
}

function observationFailure(scope: 'history' | 'belief',
  failure: { readonly kind: string; readonly message: string }): ReviewStartFailure {
  return { kind: `${scope}-${failure.kind}` as ReviewStartFailureKind, message: failure.message };
}

/** The facts the policy needs to evaluate one mission; every action start supplies them. */
export type PolicyEvaluationFacts = Pick<VerificationActionStartFacts, 'missionId' | 'revision'> & {
  /**
   * Integration tests are configured and no recorded run covers the revision. The human turn waits on
   * that run, so a human selection becomes the tests action first (task-2894).
   */
  readonly integrationTestsMissing?: boolean;
};

/** What the policy concluded for one mission at one moment, before an action's own facts are attached. */
interface PolicyEvaluation {
  readonly changeIdentity: string | null;
  readonly artifactSha256: string | null;
  readonly recommendedAction: PolicyActionName | null;
  readonly probabilities: PerAction<number | null>;
  readonly failureReason: ReviewStartFailure | null;
  readonly roundPlan: PolicyRoundPlan | null;
}

type ActivePolicy = Extract<PolicyLoadResult, { kind: 'artifact' }>;
type PolicyLoadOutcome = { readonly loaded: PolicyLoadResult } | { readonly failure: ReviewStartFailure };
type PolicyHistory = Awaited<ReturnType<ReviewStartPolicyPorts['readHistory']>>;

interface EvaluationContext {
  readonly facts: PolicyEvaluationFacts;
  readonly ports: ReviewStartPolicyPorts;
  readonly changeIdentity: string | null;
}

function fallback(context: EvaluationContext, failure: ReviewStartFailure,
  artifactSha256: string | null = null,
  probabilities: PerAction<number | null> = unknownProbabilities()): PolicyEvaluation {
  context.ports.diagnostic(failure);
  return evaluation(context, artifactSha256, null, probabilities, failure, null);
}

function evaluation(context: EvaluationContext, artifactSha256: string | null, recommendedAction: PolicyActionName | null,
  probabilities: PerAction<number | null>, failureReason: ReviewStartFailure | null,
  roundPlan: PolicyRoundPlan | null): PolicyEvaluation {
  return { changeIdentity: context.changeIdentity, artifactSha256, recommendedAction, probabilities, failureReason, roundPlan };
}

/** Attach the started action's own facts; an operator-invoked action that differs from the recommendation is an override. */
function decisionInput(input: VerificationActionStartFacts, ports: ReviewStartPolicyPorts,
  concluded: PolicyEvaluation): ReviewStartDecisionInput {
  const recommendedAction = input.selectionFailure ? null : concluded.recommendedAction;
  return {
    missionId: input.missionId, repositoryId: ports.repositoryId, changeIdentity: concluded.changeIdentity,
    artifactSha256: concluded.artifactSha256,
    recommendedAction, predictedPassProbability: input.selectionFailure ? unknownProbabilities() : concluded.probabilities,
    actualAction: input.actualAction,
    operatorOverride: input.operatorInvocation && recommendedAction !== null && recommendedAction !== input.actualAction,
    verdictCorrelation: input.verdictCorrelation, agentRunId: input.agentRunId,
    gateRunId: input.actualAction === 'tests' ? input.gateRunId : null,
    operationId: ports.operationId, failureReason: input.selectionFailure ?? concluded.failureReason,
  };
}

function loadPolicy(ports: ReviewStartPolicyPorts, expectedHash?: string): PolicyLoadOutcome {
  try { return { loaded: ports.loadPolicy(expectedHash) }; }
  catch (error) {
    return { failure: { kind: 'policy-exception',
      message: error instanceof Error ? error.message : String(error) } };
  }
}

type EvaluationMode = 'start' | 'select' | 'preview';

async function resolvePin(facts: PolicyEvaluationFacts, ports: ReviewStartPolicyPorts, mode: EvaluationMode) {
  const scope = { missionId: facts.missionId, repositoryId: ports.repositoryId };
  const initialLoad = loadPolicy(ports);
  const failed = (error: unknown, changeIdentity: string | null) => ({
    pin: null, changeIdentity, initialLoad,
    failure: { kind: 'writer-failure' as const, message: error instanceof Error ? error.message : String(error) },
  });
  // An existing Mission pin selects the artifact across repairs and rebases.
  // Every durable action start still records its own change identity.
  if (mode !== 'start') {
    try {
      const pin = await ports.writer.readReviewEntryPin(scope);
      if (pin) { return { pin, changeIdentity: null, initialLoad }; }
    } catch (error) { return failed(error, null); }
  }
  const changeIdentity = ports.identity.changeIdentity(facts.revision, ports.targetBranch);
  let artifactSha256: string | null = null;
  let failureReason: ReviewStartFailure | null = null;
  if ('failure' in initialLoad) { failureReason = initialLoad.failure; }
  else if (initialLoad.loaded.kind === 'fixed') { failureReason = artifactFailure(initialLoad.loaded.reason); }
  else { artifactSha256 = initialLoad.loaded.hash; }
  const candidate: ReviewEntryPinInput = { ...scope, artifactSha256, failureReason, changeIdentity };
  try {
    const pin = mode === 'preview' ? reviewEntryPin(candidate) : await ports.writer.resolveReviewEntryPin(candidate);
    return { pin, changeIdentity, initialLoad };
  } catch (error) { return failed(error, changeIdentity); }
}

/** The pin fixes the artifact a mission entered review under. */
function pinEvaluation(context: EvaluationContext,
  resolved: Awaited<ReturnType<typeof resolvePin>>): PolicyEvaluation | undefined {
  if ('failure' in resolved && resolved.failure) { return fallback(context, resolved.failure); }
  const pin = resolved.pin;
  if (pin?.failureReason) { return fallback(context, pin.failureReason, pin.artifactSha256); }
  return undefined;
}

function policyException(error: unknown): ReviewStartFailure {
  return { kind: 'policy-exception', message: error instanceof Error ? error.message : String(error) };
}

function evaluateHistory(context: EvaluationContext, loaded: ActivePolicy,
  history: Extract<PolicyHistory, { ok: true }>): PolicyEvaluation {
  let belief: ReturnType<typeof deriveBelief>;
  try { belief = deriveBelief(loaded.artifact, history.entries); }
  catch (error) { return fallback(context, policyException(error), loaded.hash); }
  if (!belief.ok) { return fallback(context, observationFailure('belief', belief.failure), loaded.hash); }
  let recommendation: ReturnType<typeof recommend>;
  try {
    // Settled runs inform the belief even when a fresh failure is required to start repair.
    recommendation = recommend(loaded.artifact, belief.belief, history.record, history.tests === 'failed');
  } catch (error) { return fallback(context, policyException(error), loaded.hash); }
  if (recommendation.kind === 'invalid-belief') {
    return fallback(context, { kind: 'belief-invalid', message: `policy belief is ${recommendation.reason}` }, loaded.hash);
  }
  if (recommendation.kind === 'no-recommendation') {
    return fallback(context, { kind: 'no-recommendation', message: 'policy has no permitted recommendation' },
      loaded.hash, recommendation.passProbabilities);
  }
  return evaluation(context, loaded.hash, recommendation.action, recommendation.passProbabilities, null, loaded.artifact.roundPlan);
}

async function evaluateWithPolicy(context: EvaluationContext, resolved: Awaited<ReturnType<typeof resolvePin>>,
  signal: AbortSignal): Promise<PolicyEvaluation | null> {
  const { ports } = context;
  const pinned = resolved.pin?.artifactSha256 ?? null;
  const outcome = resolved.pin
    ? loadPolicy(ports, pinned ?? undefined)
    : resolved.initialLoad;
  if ('failure' in outcome) { return fallback(context, outcome.failure, pinned); }
  const loaded = outcome.loaded;
  if (loaded.kind === 'fixed') { return fallback(context, artifactFailure(loaded.reason), pinned); }
  let history: PolicyHistory;
  try { history = await ports.readHistory(signal); }
  catch (error) { return fallback(context, policyException(error), loaded.hash); }
  if (signal.aborted) { return null; }
  if (!history.ok) { return fallback(context, observationFailure('history', history.failure), loaded.hash); }
  return evaluateHistory(context, loaded, history);
}

/** The one policy evaluator used by selection, preview and durable observation. */
async function evaluatePolicy(facts: PolicyEvaluationFacts, ports: ReviewStartPolicyPorts,
  signal: AbortSignal, mode: EvaluationMode): Promise<PolicyEvaluation | null> {
  if (signal.aborted) { return null; }
  const resolved = await resolvePin(facts, ports, mode);
  const context = { facts, ports, changeIdentity: resolved.changeIdentity };
  if (signal.aborted) { return null; }
  return pinEvaluation(context, resolved) ?? await evaluateWithPolicy(context, resolved, signal);
}

/** A lost or already-failed evaluation keeps its typed reason with every unknown left unknown. */
function unknownEvaluation(failure: ReviewStartFailure): PolicyEvaluation {
  return { changeIdentity: null, artifactSha256: null, recommendedAction: null,
    probabilities: unknownProbabilities(), failureReason: failure, roundPlan: null };
}

async function buildDecision(input: VerificationActionStartFacts, ports: ReviewStartPolicyPorts,
  signal: AbortSignal): Promise<ReviewStartDecisionInput | null> {
  try {
    const concluded = await evaluatePolicy(input, ports, signal, 'start');
    return concluded && decisionInput(input, ports, concluded);
  } catch (error) {
    if (!input.selectionFailure) { throw error; }
    return decisionInput(input, ports, unknownEvaluation(input.selectionFailure));
  }
}

function unusable(ports: ReviewStartPolicyPorts, failure: ReviewStartFailure): PolicySelection {
  try { ports.diagnostic(failure); } catch { /* Diagnostics cannot steer the mission. */ }
  return { action: null, failure };
}

async function selectAction(facts: PolicyEvaluationFacts, ports: ReviewStartPolicyPorts,
  mode: 'select' | 'preview'): Promise<PolicySelection> {
  const controller = new AbortController();
  const lost = { kind: 'observation-timeout' as const, message: `policy selection exceeded ${REVIEW_START_OBSERVATION_DEADLINE_MS} ms` };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<PolicySelection>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(unusable(ports, lost)); }, REVIEW_START_OBSERVATION_DEADLINE_MS);
    timer.unref?.();
  });
  try {
    const concluded = await Promise.race([evaluatePolicy(facts, ports, controller.signal, mode), timeout]);
    if (concluded === null) { return unusable(ports, lost); }
    const selection: PolicySelection = 'action' in concluded ? concluded
      : { action: concluded.recommendedAction, failure: concluded.failureReason };
    return selection.action === 'human' && facts.integrationTestsMissing ? { ...selection, action: 'tests' } : selection;
  } catch (error) { return unusable(ports, policyException(error)); }
  finally { if (timer !== undefined) { clearTimeout(timer); } }
}

/**
 * The policy's sole scheduling choice for the current change. A null action starts
 * no work. Return its reason so the caller can report what stopped scheduling.
 */
export async function selectPolicyAction(facts: PolicyEvaluationFacts,
  ports: ReviewStartPolicyPorts): Promise<PolicySelection> {
  return await selectAction(facts, ports, 'select');
}

/**
 * What selectPolicyAction would conclude now, without pinning or recording anything.
 * A missing pin is evaluated as the one selection would elect, so the artifact is
 * loaded by the same hash; it is never stored.
 */
export async function previewPolicyAction(facts: PolicyEvaluationFacts,
  ports: ReviewStartPolicyPorts): Promise<PolicySelection> {
  return await selectAction(facts, ports, 'preview');
}

/** Select the concurrent tree through the same mission pin, artifact identity and timeout boundary as action choice. */
export async function selectPolicyRound(facts: PolicyEvaluationFacts,
  ports: ReviewStartPolicyPorts): Promise<{ readonly plan: PolicyRoundPlan | null; readonly failure: ReviewStartFailure | null }> {
  const controller = new AbortController();
  const lost = { kind: 'observation-timeout' as const, message: `policy round selection exceeded ${REVIEW_START_OBSERVATION_DEADLINE_MS} ms` };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(null); }, REVIEW_START_OBSERVATION_DEADLINE_MS);
    timer.unref?.();
  });
  try {
    const selected = await Promise.race([(async () => {
      const concluded = await evaluatePolicy(facts, ports, controller.signal, 'select');
      if (!concluded) { return null; }
      return { plan: concluded.failureReason || concluded.recommendedAction === null
        || concluded.recommendedAction === 'repair-tests' ? null : concluded.roundPlan,
        failure: concluded.failureReason };
    })(), timeout]);
    if (!selected) { try { ports.diagnostic(lost); } catch { /* diagnostic only */ } return { plan: null, failure: lost }; }
    return selected;
  } catch (error) {
    const failure = policyException(error);
    try { ports.diagnostic(failure); } catch { /* diagnostic only */ }
    return { plan: null, failure };
  } finally { if (timer !== undefined) { clearTimeout(timer); } }
}

/** The sole policy evaluator used by every durable verification-action start boundary. */
async function observePolicyVerificationActionStart(input: VerificationActionStartFacts,
  ports: ReviewStartPolicyPorts): Promise<ReviewStartObservationOutcome> {
  const outcome = await recordStartDecision(input, ports);
  // Earlier starts of the Mission have ended or been superseded; their outcomes are stored now.
  await settleReviewStartOutcomes(input.missionId, ports, REVIEW_START_OBSERVATION_DEADLINE_MS);
  return outcome;
}

async function recordStartDecision(input: VerificationActionStartFacts,
  ports: ReviewStartPolicyPorts): Promise<ReviewStartObservationOutcome> {
  const outcome = await observeReviewStartDecision(signal => buildDecision(input, ports, signal),
    ports.writer, ports.diagnostic);
  if (outcome !== 'timed-out') { return outcome; }
  const lost = unknownEvaluation({ kind: 'observation-timeout', message: `policy evaluation exceeded ${REVIEW_START_OBSERVATION_DEADLINE_MS} ms` });
  return await observeReviewStartDecision(async () => decisionInput(input, ports, lost), ports.writer, ports.diagnostic);
}

/** Review-loop binding retained at its existing two durable review-start boundaries. */
export async function observePolicyReviewStart(input: ReviewStartFacts,
  ports: ReviewStartPolicyPorts): Promise<ReviewStartObservationOutcome> {
  return await observePolicyVerificationActionStart(input, ports);
}

/** Integration binding invoked after the gate-run start record commits. */
export async function observePolicyTestsStart(input: TestsActionStartFacts,
  ports: ReviewStartPolicyPorts): Promise<ReviewStartObservationOutcome> {
  return await observePolicyVerificationActionStart(input, ports);
}

/** `write-timed-out`: the deadline passed while the writer was running, so that write may still land and no second one is made. */
type ReviewStartObservationOutcome = 'recorded' | 'duplicate' | 'skipped' | 'failed' | 'timed-out' | 'write-timed-out';

/** Failure-isolated deadline around metadata/evaluation and the durable writer. */
export async function observeReviewStartDecision(
  build: (_signal: AbortSignal) => Promise<ReviewStartDecisionInput | null>,
  writer: Pick<ReviewStartPolicyPorts['writer'], 'recordReviewStartDecision'>,
  diagnostic: (_failure: ReviewStartFailure) => void,
  options: { readonly deadlineMs?: number } = {},
): Promise<ReviewStartObservationOutcome> {
  const controller = new AbortController();
  const deadlineMs = options.deadlineMs ?? REVIEW_START_OBSERVATION_DEADLINE_MS;
  const report = (failure: ReviewStartFailure) => {
    try { diagnostic(failure); } catch { /* Diagnostics cannot alter review control flow. */ }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let writing = false;
  const timeout = new Promise<'timed-out' | 'write-timed-out'>(resolve => {
    const scheduled = setTimeout(() => {
      controller.abort();
      report({ kind: 'observation-timeout', message: `review-start observation exceeded ${deadlineMs} ms` });
      resolve(writing ? 'write-timed-out' : 'timed-out');
    }, deadlineMs);
    timer = scheduled;
    scheduled.unref?.();
  });
  const work = (async (): Promise<Exclude<ReviewStartObservationOutcome, 'timed-out' | 'write-timed-out'>> => {
    let input: ReviewStartDecisionInput | null;
    try { input = await build(controller.signal); }
    catch (error) {
      report({ kind: 'policy-exception', message: error instanceof Error ? error.message : String(error) });
      return 'failed';
    }
    if (input === null || controller.signal.aborted) { return 'skipped'; }
    try { writing = true; return await writer.recordReviewStartDecision(input) ? 'recorded' : 'duplicate'; }
    catch (error) {
      report({ kind: 'writer-failure', message: error instanceof Error ? error.message : String(error) });
      return 'failed';
    }
  })();
  try { return await Promise.race([work, timeout]); }
  finally { if (timer !== undefined) { clearTimeout(timer); } }
}
