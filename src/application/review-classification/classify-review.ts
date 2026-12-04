import { changeRevision, currentReviewRound, decidedRevisionOf, reviewReturnStage } from '../../domain/review.js';
import { omissionMeasurements } from './fit-packet.js';
import { missionId } from '../../domain/mission.js';
import { applyClassifierReview, classifierDecisionComment, classifierPolicyForReview, integrationRepairFinding, successCriteriaFindings, type ClassifierReviewSource } from '../../domain/classifier-review.js';
import { resolveReviewBaseline } from '../review-baseline.js';
import { buildArchivedEvidencePacket, ARCHIVED_PACKING_VERSION } from './archived-packing.js';
import { panelRequestBudget, runPanel } from './panel.js';
import { PANEL_PROMPT_VERSION } from './panel-questions.js';
import { decideWeakening } from './weakening-review.js';
import { WEAKENING_POLICY_VERSION } from './weakening-policy.js';
import { RoundTelemetry } from './round-telemetry.js';
import { ROUTING_POLICY_VERSION, type ClassificationRoute } from './routing-policy.js';
import type { LoopContext, ReviewRound } from '../review-loop/round.js';
import type { ReviewClassificationTelemetryPort } from '../ports/review-classification-telemetry.js';
import type { ReviewClassificationPorts } from '../ports/review-classification.js';
import { EvidenceOverBudgetError, EvidencePreparationError, EvidenceReadError, type MissionRevision } from '../ports/review-evidence.js';
import type { Review, ReviewFinding, ReviewRevocationCause, ReviewRound as DomainReviewRound } from '../../domain/review.js';
import type { Mission } from '../../domain/mission.js';
import type { MissionStore, MissionVersion } from '../domain-ports.js';
import { classifierReplacementReviewer } from '../../domain/reviewer-policy.js';

type Outcome = 'APPROVED' | 'REQUEST_CHANGES' | 'stop' | null;

/** Everything the decide and commit steps need, derived once from the stored review. */
export interface ReviewScope {
  readonly mission: Mission;
  readonly version: MissionVersion;
  readonly review: Review;
  readonly current: DomainReviewRound;
  /** The earlier round whose findings or withdrawn gate are judged; null when the success criteria are judged instead. */
  readonly prior: DomainReviewRound | null;
  /** Revision the evidence diff starts from: the prior round's, or the target branch for a success-criteria round. */
  readonly baseRevision: string;
  readonly candidateRevision: string;
  /** Baseline-relative mission subjects of an answered round; absent when either side kept no baseline. */
  readonly missionRange: { readonly approved: MissionRevision; readonly candidate: MissionRevision } | null;
  readonly policyVersion: string;
  readonly original: DomainReviewRound['decision'];
  readonly repairCause: Extract<ReviewRevocationCause, { kind: 'integration-gate-failure' }> | null;
  readonly verifiedRepair: boolean;
  readonly findings: readonly ReviewFinding[];
  readonly evidenceComment: string;
  readonly evidenceResponse: string;
  readonly humanFeedback: string;
}
/** `reason` is the telemetry row reason; `message` is what the operator sees. */
type Eligibility = ReviewScope | { readonly skip: { readonly reason: string; readonly message: string } };
type Loaded = Awaited<ReturnType<MissionStore['load']>>;

/** Operators are told once per process that decision keys are absent; later attempts only add telemetry rows. */
const keyNoticeGiven = new WeakSet<object>();

/** Typed cause of a failure which escaped evidence preparation, so telemetry can tell them apart. */
export function failureReason(error: unknown): string {
  if (error instanceof EvidencePreparationError) { return 'evidence-preparation-fallback'; }
  if (error instanceof EvidenceOverBudgetError) { return 'evidence-over-budget'; }
  return error instanceof EvidenceReadError ? 'evidence-read-failed' : 'classifier-exception';
}

const failureMessage = (reason: string) => reason === 'classifier-exception' ? 'classifier exception; using general reviewer' : reason;

/** What the classifier is shown about the scope: its revisions or mission range, findings and human context. */
function evidenceInput(scope: ReviewScope) {
  return {
    priorRevision: scope.baseRevision, candidateRevision: scope.candidateRevision, ...(scope.missionRange ? { missionRange: scope.missionRange } : {}),
    findings: scope.findings, priorReviewComment: scope.evidenceComment, implementerResponse: scope.evidenceResponse,
    ...(scope.humanFeedback ? { humanFeedback: scope.humanFeedback } : {}),
  };
}

const decisionIdFor = (ports: ReviewClassificationPorts, parts: readonly unknown[]) => ports.hash(JSON.stringify([...parts, ROUTING_POLICY_VERSION]));

/** Application policy at the verified review boundary, for any round; failures retain normal review. */
export async function tryClassifyReview(context: LoopContext, round: ReviewRound, cycleStarted?: number): Promise<Outcome> {
  const ports = context.ports.classification;
  const emit = (reason: string) => context.emit({ kind: 'reviewer-classification', reason });
  if (!ports) { emit('unavailable or disabled'); return null; }
  let telemetry: ReviewClassificationTelemetryPort;
  // An unmeasured decision could never be audited, so it stays with the general reviewer.
  try { telemetry = await ports.telemetry(); } catch { emit('telemetry unavailable'); return null; }
  const loaded = context.ports.missionStore ? await context.ports.missionStore.load(missionId(context.slug)) : null;
  const eligible = assessEligibility(context, round, loaded);
  if ('skip' in eligible) {
    const identity = skippedIdentity(context, round, ports, loaded, eligible.skip.reason);
    await new RoundTelemetry(telemetry, ports, context, identity).finish(eligible.skip.reason);
    emit(eligible.skip.message); return null;
  }
  const contribution = eligible.current.reviewerPolicy?.classifierApproval;
  if (contribution?.source.candidateRevision === eligible.candidateRevision) {
    if (contribution.invalidated) { emit('success criteria changed; using general reviewer'); }
    return null;
  }
  const rows = new RoundTelemetry(telemetry, ports, context, scopeIdentity(context, ports, eligible));
  return await decideAndCommit(context, round, eligible, rows, cycleStarted);
}

/** Stored review facts available to a round which ended before its findings were established. */
function storedRounds(loaded: Loaded | null) {
  const found = loaded?.kind === 'found' ? loaded.mission : null;
  return { repository: found ? String(found.repositoryId) : null, rounds: found?.review?.rounds };
}

/** Identity of a round which ended before its findings were established. */
function skippedIdentity(context: LoopContext, round: ReviewRound, ports: ReviewClassificationPorts, loaded: Loaded | null, reason: string) {
  const { repository, rounds } = storedRounds(loaded);
  const number = rounds?.at(-1)?.number ?? context.state.round;
  return { repository, decisionId: decisionIdFor(ports, [repository, context.slug, number, reason]), round: number,
    priorRevision: String(rounds?.at(-2)?.decision?.revision ?? ''),
    candidateRevision: String(round.verifiedRevision ?? rounds?.at(-1)?.subject.revision ?? ''), findingIds: [] as string[] };
}

function scopeIdentity(context: LoopContext, ports: ReviewClassificationPorts, scope: ReviewScope) {
  const { current, baseRevision, candidateRevision, findings } = scope;
  return { repository: String(scope.mission.repositoryId), round: current.number, priorRevision: baseRevision,
    candidateRevision, findingIds: findings.map(f => String(f.id)),
    decisionId: decisionIdFor(ports, [scope.mission.repositoryId, context.slug, current.number,
      scope.policyVersion, baseRevision, candidateRevision, findings.map(f => f.id).sort((left, right) => left.localeCompare(right))]) };
}

/** Human corrections for this round, sent to the classifier as evidence rather than used to skip it. */
function humanFeedbackText(context: LoopContext, round: ReviewRound): string {
  const sources = context.state.metadata.humanFeedbackSources;
  const listed = Array.isArray(sources) ? sources.join(', ') : sources ? String(sources) : '';
  return [round.humanFeedback, listed ? `Feedback sources: ${listed}` : ''].filter(Boolean).join('\n\n');
}

/** What the mission is for, sent as context when the round is judged against its success criteria. */
function briefText(mission: Mission): string {
  const { goal, why, scope } = mission.brief ?? { goal: '', why: '', scope: null };
  return [goal && `Mission goal: ${goal}`, why && `Why: ${why}`, scope && `Scope: ${scope}`].filter(Boolean).join('\n');
}

/** Evidence text for the classifier: the prior reviewer outcome and implementer response, the revoked gate, or the mission brief. */
function evidenceText(review: Review, prior: DomainReviewRound | undefined, mission: Mission,
  scope: { verifiedRepair: boolean; repairCause: ReviewScope['repairCause'] }): { comment: string; response: string } {
  if (!prior || !(scope.verifiedRepair || prior.decision?.kind === 'changes-requested')) { return { comment: briefText(mission), response: '' }; }
  const eventContent = (type: string) => review.reviewEvents.filter(e => e.roundNumber === prior.number && e.eventType === type).at(-1)?.content || '';
  if (scope.verifiedRepair) {
    return { comment: `Integration approval was revoked because ${scope.repairCause!.gate} failed: ${scope.repairCause!.log ?? 'no retained gate output'}.`,
      response: 'The repaired revision passed the declared pre-review verification.' };
  }
  const requested = prior.decision?.kind === 'changes-requested' ? prior.decision : null;
  const comment = requested?.comment && !['REQUEST_CHANGES', 'request-changes'].includes(requested.comment.trim())
    ? requested.comment : eventContent('reviewer_outcome');
  return { comment, response: prior.implementerResponseContent || eventContent('implementer_round_summary') };
}

/** What the previous round left open for this round: answered findings, a withdrawn gate, or neither. */
function reviewShape(round: ReviewRound, prior: DomainReviewRound | undefined, candidateRevision: string) {
  const revocation = prior?.decision?.kind === 'approved' ? prior.decision.revocation : undefined;
  const repairCause = revocation?.cause?.kind === 'integration-gate-failure' ? revocation.cause : null;
  const changesRequested = prior?.decision?.kind === 'changes-requested' ? prior.decision : null;
  return {
    repairCause, changesRequested,
    verifiedRepair: Boolean(repairCause && round.integrationRepair && round.verifiedRevision === candidateRevision),
  };
}

/** Why classification cannot even look at this round: opted out or required ports missing. */
function unavailableReason(context: LoopContext): { reason: string; message: string } | null {
  const { classification: ports, missionStore: store, lifecycle } = context.ports;
  if (!ports || ports.mode === 'disabled') { return { reason: 'opted-out', message: 'unavailable or disabled' }; }
  return !store || !lifecycle || !context.ports.provider ? { reason: 'ports-unavailable', message: 'ineligible due to review context' } : null;
}

/** Why the stored round lacks the data its obligations need, or null when it can be judged. */
function dataSkip(context: LoopContext, review: Review, shape: ReturnType<typeof reviewShape>, mission: Mission): { reason: string; message: string } | null {
  const current = review.rounds.at(-1)!;
  if (unknownPriorRevision(review.rounds.at(-2))) {
    return { reason: 'review-evidence-unavailable', message: 'prior decided revision was not recorded' };
  }
  if (current.decision || current.number !== context.state.round) {
    return { reason: 'review-evidence-unavailable', message: 'ineligible because review evidence is unavailable' };
  }
  if (shape.repairCause && !shape.verifiedRepair) {
    return { reason: 'integration-repair-unverified', message: 'ineligible integration repair lacks verified revision evidence' };
  }
  if (shape.changesRequested && !review.rounds.at(-2)?.response) {
    return { reason: 'implementer-response-missing', message: 'ineligible because the implementer has not answered the prior findings' };
  }
  return !shape.changesRequested && !shape.repairCause && !mission.successCriteria?.length
    ? { reason: 'no-success-criteria', message: 'ineligible because the mission records no success criteria' } : null;
}

/** The prior findings, the withdrawn gate, or the mission success criteria this round must satisfy. */
function obligations(shape: ReturnType<typeof reviewShape>, mission: Mission): readonly ReviewFinding[] {
  if (shape.changesRequested) { return shape.changesRequested.findings; }
  return shape.repairCause ? [integrationRepairFinding(shape.repairCause)] : successCriteriaFindings(mission.successCriteria ?? []);
}

/** Both subjects' mission diffs, each from its own baseline; null when the earlier round kept none. */
function missionRangeOf(prior: DomainReviewRound, candidateBaseline: string | undefined, candidateRevision: string): ReviewScope['missionRange'] {
  const baseline = prior.subject.baseline;
  return baseline && candidateBaseline
    ? { approved: { baseline: String(baseline), revision: String(decidedRevisionOf(prior)) }, candidate: { baseline: candidateBaseline, revision: candidateRevision } } : null;
}

/** Pure scope derivation: the prior findings, withdrawn gate or success criteria this round is judged against. */
function isFirstReview(roundNumber: number, prior: unknown): boolean {
  return roundNumber === 1 || !prior;
}

/** An integration repair is judged by the weakening question; every other scope by the frozen panel. */
function scopePolicy(review: Review, repairCause: ReviewScope['repairCause']): string {
  return repairCause ? WEAKENING_POLICY_VERSION : classifierPolicyForReview(review);
}

const candidateHead = (round: ReviewRound, current: DomainReviewRound) => round.verifiedRevision ?? String(current.subject.revision);

function assessEligibility(context: LoopContext, round: ReviewRound, loaded: Loaded | null): Eligibility {
  const unavailable = unavailableReason(context);
  if (unavailable) { return { skip: unavailable }; }
  if (loaded?.kind !== 'found' || !loaded.mission.review) {
    return { skip: { reason: 'review-evidence-unavailable', message: 'ineligible because review evidence is unavailable' } };
  }
  const { mission, version } = loaded;
  const review = mission.review!;
  const current = review.rounds.at(-1)!;
  const prior = review.rounds.at(-2);
  if (isFirstReview(current.number, prior)) {
    return { skip: { reason: 'first-review', message: 'first review requires the general reviewer' } };
  }
  const candidateRevision = candidateHead(round, current);
  const shape = reviewShape(round, prior, candidateRevision);
  const { repairCause, changesRequested, verifiedRepair } = shape;
  const skip = dataSkip(context, review, shape, mission);
  if (skip) { return { skip }; }
  const answered = Boolean(prior && (changesRequested || repairCause));
  const findings = obligations(shape, mission);
  const text = evidenceText(review, prior, mission, { verifiedRepair, repairCause });
  return {
    mission, version, review, current, policyVersion: scopePolicy(review, repairCause), prior: answered ? prior! : null, candidateRevision, original: prior?.decision ?? null,
    baseRevision: answered ? String(decidedRevisionOf(prior)) : resolveReviewBaseline(round.reviewBaseline, current.subject.change.targetBranch),
    missionRange: answered ? missionRangeOf(prior!, round.reviewBaseline, candidateRevision) : null,
    repairCause, verifiedRepair, findings, evidenceComment: text.comment, evidenceResponse: text.response, humanFeedback: humanFeedbackText(context, round),
  };
}

export interface Decision {
  readonly selected: ClassificationRoute & { readonly route: 'clear' | 'implementer' };
  readonly provider: string;
  readonly model: string;
  readonly packetHash: string;
  /** Present when the weakening question approves the repaired revision. */
  readonly weakening?: ClassifierReviewSource['weakening'];
}

/** An absent key is its own cause and is announced once per process; any other setup problem keeps its reason. */
async function unavailableProvider(context: LoopContext, ports: ReviewClassificationPorts, availability: { cause?: 'credentials-missing' },
  rows: RoundTelemetry): Promise<null> {
  if (availability.cause !== 'credentials-missing') {
    await rows.finish('provider-unavailable'); context.emit({ kind: 'reviewer-classification', reason: 'provider unavailable' }); return null;
  }
  await rows.finish('provider-key-missing');
  if (!keyNoticeGiven.has(ports)) { keyNoticeGiven.add(ports); context.emit({ kind: 'decision-key-missing' }); }
  return null;
}

/** Count only the uninterrupted suffix of recorded decisions on this mission. */
function consecutiveClassifierReturns(review: Review): number {
  let count = 0;
  for (const round of review.rounds.slice(0, -1).reverse()) {
    if (!round.decision) { continue; }
    if (round.decision.kind !== 'changes-requested' || !round.decision.classifier) { break; }
    count++;
  }
  return count;
}

/** Calls the classifier for the scope; a null decision means the general reviewer decides. */
async function decideAndCommit(context: LoopContext, round: ReviewRound, scope: ReviewScope, rows: RoundTelemetry,
  cycleStarted?: number): Promise<Outcome> {
  const ports = context.ports.classification!;
  const emit = (value: string) => context.emit({ kind: 'reviewer-classification', reason: value });
  const fallback = async (why: string, message = why) => { await rows.finish(why); emit(message); return null; };
  const started = cycleStarted ?? ports.clock();
  rows.note({ policyVersion: scope.policyVersion, promptVersion: PANEL_PROMPT_VERSION, packetVersion: ARCHIVED_PACKING_VERSION });
  if (consecutiveClassifierReturns(scope.review) >= 2) { return await fallback('consecutive-classifier-returns'); }
  if (scope.repairCause) {
    const weakening = await decideWeakening(context, round, scope, rows, started);
    return weakening ? await commitDecision(context, round, scope, weakening, rows) : null;
  }
  let decision: Decision;
  try {
    const availability = await ports.decision.available();
    if (availability.status !== 'available') { return await unavailableProvider(context, ports, availability, rows); }
    rows.note({ provider: availability.provider, model: availability.model });
    const packet = await buildArchivedEvidencePacket(evidenceInput(scope), ports.evidence, request => panelRequestBudget(request, ports.decision),
      undefined, context.ports.worktree);
    const packetHash = ports.hash(JSON.stringify(packet.request.state));
    rows.note({ preparationMs: ports.clock() - started, packetHash, ...omissionMeasurements(packet.request.state) });
    const classifyStart = ports.clock();
    const result = await runPanel(packet.request.state, ports.decision, availability, ports.hash);
    const selected = result.selected;
    rows.note({ panel: result.measurement, label: selected.label, score: selected.score, provider: result.provider, model: result.model, classificationMs: ports.clock() - classifyStart });
    if (selected.route === 'reviewer' || ports.mode === 'shadow') {
      await rows.finish(selected.reason, { route: selected.route });
      const failedMembers = result.measurement.members.flatMap(({ question, failure }) => failure ? [{ question, failure }] : []);
      context.emit({ kind: 'reviewer-classification', reason: selected.route === 'reviewer' ? selected.reason : 'shadow fallback',
        failedMembers });
      return null;
    }
    decision = { selected: { ...selected, route: selected.route }, provider: result.provider, model: result.model, packetHash };
  } catch (error) {
    const reason = failureReason(error);
    return await fallback(reason, failureMessage(reason));
  }
  return await commitDecision(context, round, scope, decision, rows);
}

/** Typed provenance binding the decision to the exact scope it judged. */
function classifierSource(scope: ReviewScope, decision: Decision, decisionId: string, findingIds: readonly string[]): ClassifierReviewSource {
  const { prior, current, candidateRevision, original } = scope;
  return {
    kind: 'classifier', identity: 'jev', decisionId, provider: decision.provider, model: decision.model,
    packetHash: decision.packetHash, priorRevision: prior ? String(decidedRevisionOf(prior)) : candidateRevision, candidateRevision,
    ...(prior ? { responseRevision: String(scope.verifiedRepair ? current.subject.revision : prior.response!.resultingRevision) }
      : { successCriteria: { baseRef: scope.baseRevision } }),
    ...(decision.weakening ? { weakening: decision.weakening } : {}),
    ...(scope.verifiedRepair && original?.kind === 'approved'
      ? { integrationRepair: { revokedAt: original.revocation!.revokedAt, gate: scope.repairCause!.gate } } : {}),
    findingIds: [...findingIds], policyVersion: scope.policyVersion, label: decision.selected.label!, score: decision.selected.score!,
  };
}

type FoundMission = Extract<Loaded, { readonly kind: 'found' }>;

async function classifierCommitSnapshot(
  context: LoopContext,
  scope: ReviewScope,
  selected: Decision['selected'],
  store: MissionStore,
): Promise<{ readonly latest: FoundMission; readonly review: Review } | { readonly failure: string }> {
  const latest = await store.load(scope.mission.id);
  if (latest.kind !== 'found' || !latest.mission.review) { return { failure: 'review-evidence-unavailable' }; }
  if (latest.version !== scope.version || context.ports.preReview.head() !== scope.candidateRevision) {
    return { failure: 'classifier-stale-result' };
  }
  if (selected.route === 'clear' && currentReviewRound(latest.mission.review).reviewerPolicy
    && !classifierReplacementReviewer(latest.mission.review, changeRevision(scope.candidateRevision))) {
    return { failure: 'reviewer-requirement-unmet' };
  }
  return { latest, review: latest.mission.review };
}

async function recoverCommitFailure(
  context: LoopContext,
  rows: RoundTelemetry,
  committed: 'APPROVED' | 'REQUEST_CHANGES' | 'CONTRIBUTED' | null,
  published: boolean,
): Promise<Outcome> {
  if (committed === 'APPROVED' || committed === 'REQUEST_CHANGES') { return committed; }
  if (committed === 'CONTRIBUTED') { return null; }
  if (published) {
    await context.escalateToHumanReview('CLASSIFIER_REVIEW_PERSIST_FAILURE'); return 'stop';
  }
  await rows.finish('classifier-exception');
  context.emit({ kind: 'reviewer-classification', reason: 'classifier-exception' });
  return null;
}

/** Publish first, then persist; persistence failure after publication escalates to a human. */
async function commitDecision(context: LoopContext, round: ReviewRound, scope: ReviewScope, decision: Decision, rows: RoundTelemetry): Promise<Outcome> {
  const ports = context.ports.classification!;
  const { missionStore: store, lifecycle } = context.ports;
  const { candidateRevision, findings } = scope;
  const { selected } = decision;
  const decisionId = rows.current.decisionId;
  const fallback = async (why: string) => { await rows.finish(why); context.emit({ kind: 'reviewer-classification', reason: why }); return null; };
  let published = false;
  let committed: 'APPROVED' | 'REQUEST_CHANGES' | 'CONTRIBUTED' | null = null;
  try {
    const source = classifierSource(scope, decision, decisionId, rows.current.findingIds);
    const at = ports.now();
    // Refuse any version or candidate drift before publishing a result.
    const snapshot = await classifierCommitSnapshot(context, scope, selected, store!);
    if ('failure' in snapshot) { return await fallback(snapshot.failure); }
    const { latest, review } = snapshot;
    const classified = applyClassifierReview(review, source, selected.route, at, findings, candidateRevision);
    // The domain owner records only a contribution when the policy still owes a general approval.
    const joint = selected.route === 'clear' && !currentReviewRound(classified).decision;
    const summary = `${classifierDecisionComment(source, selected.route)}\n\nScope: ${source.findingIds.join(', ')}; revision: ${source.candidateRevision}; policy: ${source.policyVersion}; selected score: ${source.score}.\n[classifier-decision:${decisionId}]`;
    if (!(await ports.publish(source, selected.route, summary))) { return await fallback('classifier-publication-failed'); }
    published = true;
    await rows.finish(selected.reason, { route: selected.route });
    if (joint) {
      await store!.save({ ...latest.mission, review: classified }, latest.version);
      committed = 'CONTRIBUTED';
      context.ports.output.log(`Classifier: contributed an exact-revision approval (${source.findingIds.join(', ')}).`);
      return null;
    }
    if (selected.route === 'clear') {
      // Jev's verdict is recorded in review; the policy scheduler asks the lifecycle owner for the
      // review → integration boundary once this exact revision's gate joins (PX-0077 round 9).
      await store!.save({ ...latest.mission, review: classified }, latest.version);
      committed = 'APPROVED';
      context.ports.output.log(`Classifier: cleared the findings (${source.findingIds.join(', ')}).`);
      return committed;
    }
    const transition = await lifecycle!.transition({
      operationId: `classifier:${decisionId}`, missionId: scope.mission.id, expectedVersion: latest.version,
      capabilities: new Set(['mission:transition']), command: { type: 'request-changes', review: classified },
      actor: 'jev', occurredAt: at,
      workflowReturn: reviewReturnStage(classified.rounds.at(-1)!),
    });
    if (transition.status !== 'completed') {
      await context.escalateToHumanReview('CLASSIFIER_REVIEW_PERSIST_FAILURE'); return 'stop';
    }
    committed = 'REQUEST_CHANGES';
    round.blockingFindings = findings.map(f => ({ id: String(f.id), summary: f.summary }));
    context.ports.output.log(`Classifier: likely unresolved findings (${source.findingIds.join(', ')}).`);
    return committed;
  } catch { return await recoverCommitFailure(context, rows, committed, published); }
}

function unknownPriorRevision(prior: DomainReviewRound | undefined): boolean {
  return Boolean(prior?.decision && !decidedRevisionOf(prior));
}
