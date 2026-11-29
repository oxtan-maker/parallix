import type { Review, ReviewRound } from '../../domain/review.js'; import type { CheckpointData } from '../../domain/checkpoint.js';
import { isEffectiveReviewerResult } from '../../domain/reviewer-result.js';
import type { MissionStore } from '../domain-ports.js';
import type { GateEvidenceReader, GateEvidenceScope, IntegrationGateEvidence } from '../ports/gate-evidence.js';
import type { LifecycleHistoryEntry, OperationalHistoryEntry } from '../ports/operation-history.js';
import type { WorkflowOperation } from '../../domain/workflow-operation.js';
import { DECLARED_GATES_RETURN_STAGE, parseWorkflowReturnIdentity } from '../../domain/board-event.js';
import type { OperationalHistoryService } from '../services/operational-history-service.js';
import { missionApprovalCoverage, type ChangeIdentityPort } from '../approval-coverage.js';
import { observedRebases } from '../projections/verification-observation-reader.js';
import { verificationHistoryRecord, type BeliefRecord, type VerificationHistoryEntry } from './belief.js';
import { HUMAN_REVIEW_PASS_EVENT } from '../ports/verification-policy.js';
import { currentHumanReviewPass } from './human-review-pass.js';
import { REVIEW_START_DECISION_EVENT } from './review-start-decision.js';
import { REVIEW_START_OUTCOME_EVENT, settledTestsRuns, testsRunsForChanges, type SettledTestsRun } from './review-start-outcome.js';
/**
 * The executor receipt supplies the current pass or failure. Gate rows without
 * a receipt indicate evidence that cannot certify the current checkout and plan.
 */
export type IntegrationTestsState = 'passed' | 'failed' | 'not-current' | 'unobserved';
export type PolicyHistory = { readonly ok: true; readonly entries: readonly VerificationHistoryEntry[];
  readonly record: BeliefRecord; readonly tests: IntegrationTestsState }
  | { readonly ok: false; readonly failure: { readonly kind: 'unavailable' | 'invalid' | 'contradiction' | 'unmodelled-history'; readonly message: string } };
type FailureKind = Extract<PolicyHistory, { ok: false }>['failure']['kind'];
type Slot = { readonly at: number; readonly order: number; readonly entry: VerificationHistoryEntry; readonly repairOf?: Slot; readonly gateRunId?: string };
type Repair = { readonly occurrence: string; readonly gates: ReadonlySet<string>; readonly at: number; readonly complete: boolean };
const compareSlots = (left: Slot, right: Slot) => left.at - right.at || left.order - right.order;
type ApprovedDecision = Extract<NonNullable<ReviewRound['decision']>, { readonly kind: 'approved' }>;
export interface VerificationHistoryFacts {
  readonly scope?: GateEvidenceScope;
  readonly lifecycle?: readonly LifecycleHistoryEntry[];
  readonly identity?: ChangeIdentityPort;
  readonly humanPasses?: readonly OperationalHistoryEntry[];
  readonly testsRuns?: readonly SettledTestsRun[];
  readonly targetBranch?: string;
}
class Unmapped extends Error { constructor(readonly kind: FailureKind, message: string) { super(message); } }
const reject = (kind: FailureKind, message: string): never => { throw new Unmapped(kind, message); };
const instant = (value: unknown, label: string): number => { const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : reject('invalid', `${label} has no valid time`); };
function repairGates(checkpoints: readonly CheckpointData[]): Map<string, Set<string>> {
  const gates = new Map<string, Set<string>>();
  for (const checkpoint of checkpoints) {
    const repair = checkpoint.repair;
    if (!repair) { continue; }
    const incidentGates = gates.get(repair.incidentId) ?? new Set<string>();
    if (repair.gateKey) { incidentGates.add(repair.gateKey); }
    gates.set(repair.incidentId, incidentGates);
  }
  return gates;
}
function repairsFrom(rows: readonly OperationalHistoryEntry[], checkpoints: readonly CheckpointData[]): Repair[] {
  const gates = repairGates(checkpoints);
  const repairs = new Map<string, Repair>();
  for (const row of rows) {
    let value = {} as Record<string, unknown>;
    try { value = JSON.parse(row.eventData) as Record<string, unknown>; } catch { reject('invalid', 'a repair record is malformed'); }
    if (typeof value.occurrenceId !== 'string' || typeof value.reasonKind !== 'string'
      || !['pass', 'rescue', 'advance', 'escalate'].includes(String(value.outcome))) {
      reject('invalid', 'a repair record is incomplete');
    }
    if (value.reasonKind !== 'gate-failure') { continue; }
    // Retained declared checks can reuse an integration incident ID. Their result only certifies that check.
    if (parseWorkflowReturnIdentity(value.returnIdentity)?.stage === DECLARED_GATES_RETURN_STAGE) { continue; }
    const candidate: Repair = { occurrence: value.occurrenceId as string, gates: gates.get(value.occurrenceId as string) ?? new Set(), at: instant(row.createdAt, 'repair record'), complete: value.outcome === 'pass' || value.outcome === 'rescue' };
    const prior = repairs.get(candidate.occurrence);
    if (prior && candidate.at < prior.at) { reject('contradiction', 'repair attempts disagree'); }
    if (!prior || candidate.complete) { repairs.set(candidate.occurrence, candidate); }
  }
  return [...repairs.values()];
}
function changeSlots(round: ReviewRound, decided: number, label: string): Slot[] {
  const check = round.decision?.kind === 'changes-requested' && round.decision.source?.kind === 'operator' ? 'human' : 'agent';
  const effective = new Map<string, NonNullable<ReviewRound['reviewerResults']>[number]>();
  if (check === 'human') {
    for (const result of round.reviewerResults ?? []) {
      if (result.revision === round.subject.revision && isEffectiveReviewerResult(result)
        && !effective.has(result.agentFamily)) { effective.set(result.agentFamily, result); }
    }
  }
  const agentResults = [...effective.values()];
  const agentResult = agentResults.length === 0 ? null : {
    passed: agentResults.every(result => result.decision === 'approved'),
    at: Math.max(...agentResults.map(result => instant(result.publishedAt, `${label} agent verdict`))),
  };
  const failure: Slot = { at: decided, order: round.number * 10, entry: { kind: 'verdict', check, passed: false } };
  const slots: Slot[] = [
    ...(agentResult ? [{ at: agentResult.at, order: round.number * 10 - 1,
      entry: { kind: 'verdict' as const, check: 'agent' as const, passed: agentResult.passed } }] : []),
    failure,
  ];
  if (!round.response) { return slots; }
  const responded = instant(round.response.respondedAt, `${label} repair`);
  if (responded < decided) { reject('contradiction', `${label} repair predates its verdict`); }
  return [...slots, { at: responded, order: round.number * 10 + 1, entry: { kind: 'repair', check }, repairOf: failure }];
}
function incidentRepair(gate: string, failed: number, next: ReviewRound | undefined,
  repairs: readonly Repair[]): Repair | undefined {
  const nextDecision = next?.decision ? instant(next.decision.decidedAt, `round ${next.number} decision`) : Number.POSITIVE_INFINITY;
  return repairs.find(item => item.complete && item.gates.has(gate)
    && item.at >= failed && item.at <= nextDecision);
}
function integrationIncidentSlots(round: ReviewRound, next: ReviewRound | undefined,
  repairs: readonly Repair[], decision: ApprovedDecision, label: string, runSlots: readonly Slot[]): Slot[] {
  const revocation = decision.revocation;
  if (revocation?.cause?.kind !== 'integration-gate-failure' || !revocation.cause.gate) { return []; }
  const failed = instant(revocation.revokedAt, `${label} gate failure`);
  const approved = instant(decision.decidedAt, `${label} decision`);
  const latestRun = runSlots.findLast(slot => slot.at >= approved && slot.at <= failed);
  const existing = latestRun?.entry.kind === 'verdict' && !latestRun.entry.passed ? latestRun : undefined;
  const failure: Slot = existing ?? { at: failed, order: round.number * 10 + 2, entry: { kind: 'verdict', check: 'tests', passed: false } };
  // Closeout can revoke the old approval after the repair and its green rerun have already completed.
  const repairedAt = incidentRepair(revocation.cause.gate, failure.at, next, repairs)?.at;
  const slots = existing ? [] : [failure];
  if (repairedAt !== undefined) {
    slots.push({ at: repairedAt, order: Math.max(round.number * 10 + 3, failure.order + 1),
      entry: { kind: 'repair', check: 'tests' }, repairOf: failure });
  }
  return slots;
}
function approvalSlots(round: ReviewRound, next: ReviewRound | undefined, repairs: readonly Repair[], decided: number, label: string,
  runSlots: readonly Slot[]): Slot[] {
  const decision = round.decision!;
  if (decision.kind !== 'approved') { return []; }
  const approved: Slot = { at: decided, order: round.number * 10, entry: { kind: 'verdict', check: 'agent', passed: true } };
  if (decision.revocation && decision.revocation.cause?.kind !== 'integration-gate-failure') {
    const revokedAt = instant(decision.revocation.revokedAt, `${label} revocation`);
    return [approved, { at: revokedAt, order: round.number * 10 + 1, entry: { kind: 'unmodelled-change' } }];
  }
  return [approved, ...integrationIncidentSlots(round, next, repairs, decision, label, runSlots)];
}
function sameChange(left: ReviewRound['subject']['change'], right: ReviewRound['subject']['change']): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
/**
 * A rebuttal is a response whose resulting revision is the revision under review (recordImplementerResolution
 * accepts that only when every finding is disputed): the same checks apply, so the
 * next round is expected on that revision and its verdict, when there is one, follows the repair. No verdict yet
 * leaves the record at the repair, never a fabricated pass or failure.
 */
function expectedNextRevision(prior: ReviewRound): string | null {
  if (prior.response) { return prior.response.resultingRevision; }
  return prior.subject.revision;
}
function hasSameRevisionIdentity(left: string | null, right: string | null, targetBranch: string,
  identity: ChangeIdentityPort | undefined, sourceBranch?: string): boolean {
  if (left === right) { return true; }
  if (!left || !right || !identity) { return false; }
  if (identity.sameReviewedChange?.(left, right, targetBranch, sourceBranch)) { return true; }
  const leftIdentity = identity.changeIdentity(left, targetBranch);
  const rightIdentity = identity.changeIdentity(right, targetBranch);
  if (leftIdentity === null || rightIdentity === null) {
    reject('unavailable', `change identity for ${targetBranch} is unavailable`);
  }
  return leftIdentity === rightIdentity;
}
/**
 * Older operator corrections bound to the open round without writing a separate
 * decision revision. Their round subject still identifies the rejection.
 */
function decisionRevision(round: ReviewRound) {
  const decision = round.decision;
  return decision?.revision
    ?? (decision?.kind === 'changes-requested' && decision.source?.kind === 'operator' ? round.subject.revision : null);
}
function validateRoundIdentity(round: ReviewRound, prior: ReviewRound | undefined,
  identity: ChangeIdentityPort | undefined): { slots: Slot[]; decisionMatches: boolean } {
  if (prior && round.number <= prior.number) { reject('invalid', 'review rounds are not strictly ordered'); }
  const slots: Slot[] = [];
  const { targetBranch, sourceBranch } = round.subject.change;
  if (prior && (round.decision || round.response) && (!sameChange(prior.subject.change, round.subject.change)
    || !hasSameRevisionIdentity(expectedNextRevision(prior), round.subject.revision, targetBranch, identity, sourceBranch))) {
    slots.push({ at: instant(round.startedAt, `round ${round.number} start`), order: round.number * 10 - 1,
      entry: { kind: 'unmodelled-change' } });
  }
  const revision = decisionRevision(round);
  if (round.decision && !revision) { reject('unmodelled-history', `round ${round.number} decision has no revision`); }
  const decisionMatches = !revision
    || hasSameRevisionIdentity(round.subject.revision, revision, targetBranch, identity, sourceBranch);
  if (revision && !decisionMatches) {
    slots.push({ at: instant(round.decision!.decidedAt, `round ${round.number} decision`), order: round.number * 10,
      entry: { kind: 'unmodelled-change' } });
  }
  return { slots, decisionMatches };
}
function roundSlots(rounds: readonly ReviewRound[], repairs: readonly Repair[],
  identity: ChangeIdentityPort | undefined, runs: readonly { change: string; slot: Slot }[]): Slot[] {
  return rounds.flatMap((round, index) => {
    const prior = rounds[index - 1], next = rounds.slice(index + 1).find(item => item.decision), label = `round ${round.number}`;
    const validation = validateRoundIdentity(round, prior, identity);
    const decision = round.decision;
    if (!decision) { return validation.slots; }
    const decided = instant(decision.decidedAt, `${label} decision`);
    if (!validation.decisionMatches) { return validation.slots; }
    if (decision.kind === 'changes-requested') { return [...validation.slots, ...changeSlots(round, decided, label)]; }
    const change = runs.length && decision.revocation?.cause?.kind === 'integration-gate-failure'
      ? identity?.changeIdentity(round.subject.revision, round.subject.change.targetBranch) : null;
    const approvals = approvalSlots(round, next, repairs, decided, label, runs.filter(run => run.change === change).map(run => run.slot));
    return [...validation.slots, ...approvals];
  });
}
function gateSlot(gates: IntegrationGateEvidence | null, testsAlreadyFailed: boolean): {
  slot?: Slot & { readonly gateRunId: string }; tests: IntegrationTestsState;
} {
  if (!gates || gates.checkout.kind !== 'present' || gates.configured.length === 0) { return { tests: 'unobserved' }; }
  const { receipt } = gates;
  if (!receipt) {
    return { tests: gates.gates.some(item => item.proof.state !== 'absent' || item.failure) ? 'not-current' : 'unobserved' };
  }
  const tests = receipt.passed ? 'passed' : 'failed';
  if (!receipt.passed && testsAlreadyFailed) { return { tests }; }
  return { tests, slot: {
    at: instant(receipt.observedAt, 'gate receipt'), order: 1e6, gateRunId: receipt.id,
    entry: { kind: 'verdict', check: 'tests', passed: receipt.passed },
  } };
}
function lifecycleSlots(lifecycle: readonly LifecycleHistoryEntry[]): Slot[] {
  return lifecycle.flatMap((event, index) => {
    if (event.returnIdentityDefect) { reject('invalid', event.returnIdentityDefect); }
    return event.returnIdentity?.stage === DECLARED_GATES_RETURN_STAGE
      ? [{ at: instant(event.occurredAt, 'declared-gates return'), order: 3e6 + index,
        entry: { kind: 'unmodelled-change' } as const }] : [];
  });
}
type VerdictEntry = Extract<VerificationHistoryEntry, { readonly kind: 'verdict' }>;
function updatePendingVerdicts(pending: VerdictEntry['check'][], entry: VerdictEntry, slot: Slot,
  retained: readonly Slot[]): 'keep' | 'skip' | 'defer' | 'stop' {
  const previous = pending.indexOf(entry.check);
  if (previous >= 0) { pending.splice(previous, 1); }
  else if (entry.passed && pending.length > 0) {
    // A tests pass on a rejected revision cannot clear review debt or stop replay of the response.
    if (slot.gateRunId) { return 'skip'; }
    const tests = retained.findLast(item => item.entry.kind === 'verdict' && item.entry.check === 'tests');
    return pending.includes('tests') && tests?.gateRunId ? 'defer' : 'stop';
  }
  if (!entry.passed) { pending.push(entry.check); }
  return 'keep';
}

function retainVerdict(slot: Slot, entry: VerdictEntry, pending: VerdictEntry['check'][],
  deferred: Map<VerdictEntry['check'], Slot>, retained: Slot[]): boolean {
  const verdict = updatePendingVerdicts(pending, entry, slot, retained);
  if (verdict === 'stop') { return false; }
  deferred.delete(entry.check);
  if (verdict === 'defer') { deferred.set(entry.check, slot); }
  if (verdict !== 'keep') { return true; }
  retained.push(slot);
  if (pending.length === 0 && deferred.size > 0) {
    // A passing rerun on the same change makes its concurrent approvals eligible for replay.
    retained.push(...[...deferred.values()].map((pass, index) => ({ ...pass, at: slot.at, order: slot.order + (index + 1) / 10 })));
    deferred.clear();
  }
  return true;
}

function normalizeRepairAttempts(slots: Slot[]): Slot[] {
  const pending: VerdictEntry['check'][] = [];
  const deferred = new Map<VerdictEntry['check'], Slot>();
  const retained: Slot[] = [];
  let lastReset: Slot | undefined;
  for (const slot of slots) {
    const entry = slot.entry;
    if (entry.kind === 'verdict') {
      if (!retainVerdict(slot, entry, pending, deferred, retained)) { break; }
      continue;
    }
    if (entry.kind === 'repair') {
      // A response can finish after a recovery reset the verdict it addresses.
      if (lastReset && slot.repairOf && compareSlots(slot.repairOf, lastReset) < 0) { continue; }
      if (pending.length === 0 || !pending.includes(entry.check)) { retained.push(slot); continue; }
      retained.push(...pending.map((check, index) => ({ ...slot, order: slot.order + index / 10,
        entry: { kind: 'repair' as const, check } })));
      pending.splice(0);
      deferred.clear();
      continue;
    }
    if (entry.kind === 'unmodelled-change') { lastReset = slot; pending.splice(0); deferred.clear(); retained.push(slot); continue; }
    if (pending.length > 0) { break; }
    retained.push(slot);
  }
  return retained;
}
function mappedHistorySlots(review: Review | null, gates: IntegrationGateEvidence | null, repairRows: readonly OperationalHistoryEntry[],
  repairCheckpoints: readonly CheckpointData[], facts: VerificationHistoryFacts): Slot[] {
  const repairs = repairsFrom(repairRows, repairCheckpoints);
  const rounds = review?.rounds ?? [];
  const identity = facts.identity;
  const runs = testsRunsForChanges(facts.testsRuns ?? [], gates?.checkout, rounds, identity, facts.targetBranch, gates?.receipt?.id).map((run, index) => {
    const slot: Slot = { at: run.settledAt, order: 2e6 + index, gateRunId: run.id,
      entry: { kind: 'verdict', check: 'tests', passed: run.passed } };
    return { change: run.changeIdentity, slot };
  });
  const slots = [...roundSlots(rounds, repairs, identity, runs), ...runs.map(run => run.slot), ...lifecycleSlots(facts.lifecycle ?? [])];
  slots.sort(compareSlots);
  return slots;
}

function testsRepairCompletedAfter(mapped: readonly Slot[], observedAt: number): Slot | undefined {
  let failed = false;
  for (const slot of mapped) {
    const { at, entry } = slot;
    if (at > observedAt && !failed) { return undefined; }
    if (entry.kind === 'unmodelled-change') { failed = false; }
    if (entry.kind === 'verdict' && entry.check === 'tests') { failed = !entry.passed && at <= observedAt; }
    if (entry.kind === 'repair' && entry.check === 'tests') {
      if (failed && at >= observedAt) { return slot; }
      failed = false;
    }
  }
  return undefined;
}

function replayGateSlot(history: readonly Slot[], slot: Slot): Slot | undefined {
  const repair = testsRepairCompletedAfter(history, slot.at);
  if (slot.entry.kind !== 'verdict' || !slot.entry.passed) { return repair === undefined ? slot : undefined; }
  // Current proof covers the checkout even when a fresh review reset the earlier judgement.
  const reset = history.findLast(({ entry }) => entry.kind === 'unmodelled-change');
  return { ...slot, at: Math.max(slot.at, repair?.at ?? slot.at, reset?.at ?? slot.at),
    order: Math.max(slot.order, (repair?.order ?? slot.order - 1) + 1, (reset?.order ?? slot.order - 1) + 1) };
}

function acceptsSnapshotVerdict(history: readonly Slot[], distinctRun: boolean): boolean {
  const latest = history.at(-1)?.entry;
  if (latest?.kind !== 'verdict' || latest.passed) { return true; }
  return latest.check === 'tests' && distinctRun;
}

function addGateSnapshot(mapped: Slot[], history: readonly Slot[], gate: ReturnType<typeof gateSlot>, distinctRun: boolean): void {
  const slot = gate.slot;
  if (!slot) { return; }
  const observed = mapped.find(item => item.gateRunId === slot.gateRunId);
  if (observed) {
    if (gate.tests === 'passed') {
      mapped[mapped.indexOf(observed)] = replayGateSlot(history.filter(item => item !== observed), observed) ?? observed;
    }
    return;
  }
  if (!acceptsSnapshotVerdict(history, distinctRun)) { return; }
  const replayed = replayGateSlot(history, slot);
  if (replayed) { mapped.push(replayed); }
}

function withGateSlot(mapped: Slot[], gates: IntegrationGateEvidence | null) {
  const history = normalizeRepairAttempts(mapped);
  const lastTests = history.findLast(({ entry }) => entry.kind === 'unmodelled-change' || entry.kind === 'repair' || entry.check === 'tests');
  const receipt = gates?.receipt;
  const distinctRun = Boolean(receipt && lastTests?.gateRunId !== undefined && receipt.id !== lastTests.gateRunId);
  const failed = lastTests?.entry.kind === 'verdict' && !lastTests.entry.passed;
  const gate = gateSlot(gates, failed && !distinctRun);
  addGateSnapshot(mapped, history, gate, distinctRun);
  mapped.sort(compareSlots);
  return { mapped: normalizeRepairAttempts(mapped), tests: gate.tests };
}

function currentHumanPass(review: Review | null, gates: IntegrationGateEvidence | null,
  facts: VerificationHistoryFacts): Slot | null {
  const round = review?.rounds.at(-1);
  const checkout = gates?.checkout;
  if (!round || checkout?.kind !== 'present' || !checkout.clean) { return null; }
  const { identity } = facts;
  const matching = currentHumanReviewPass(review, checkout.revision, facts.humanPasses ?? [],
    identity?.sameReviewedChange ?? ((from, to, target) => identity?.sameVerificationInputs?.(from, to) === true
      || hasSameRevisionIdentity(from, to, target, identity)), facts.scope);
  return matching ? { at: instant(matching.createdAt, 'human review pass'), order: round.number * 10 + 5,
    entry: { kind: 'verdict', check: 'human', passed: true } } : null;
}

/** Keep replayed actions in history, while admitting only evidence that still covers this checkout. */
function currentRecord(entries: readonly VerificationHistoryEntry[], review: Review | null, gates: IntegrationGateEvidence | null,
  identity: ChangeIdentityPort | undefined, tests: IntegrationTestsState): BeliefRecord {
  const record = verificationHistoryRecord(entries);
  const approved = review?.rounds.at(-1)?.decision?.kind === 'approved';
  const agentCurrent = approved && gates?.checkout.kind === 'present' && gates.checkout.clean && identity
    && missionApprovalCoverage(review, identity, gates.checkout.revision)?.kind === 'covers';
  return { ...record, passed: record.passed.filter(check => (check !== 'tests' || tests === 'passed')
    && (check !== 'agent' || !gates || !approved || agentCurrent)) };
}
export function adaptVerificationHistory(review: Review | null, gates: IntegrationGateEvidence | null,
  repairRows: readonly OperationalHistoryEntry[] = [], repairCheckpoints: readonly CheckpointData[] = [],
  facts: VerificationHistoryFacts = {}): PolicyHistory {
  try {
    const slots = mappedHistorySlots(review, gates, repairRows, repairCheckpoints, facts);
    const human = currentHumanPass(review, gates, facts);
    if (human) { slots.push(human); slots.sort(compareSlots); }
    const { mapped, tests } = withGateSlot(slots, gates);
    const entries = mapped.map(item => item.entry);
    return { ok: true, entries, record: currentRecord(entries, review, gates, facts.identity, tests), tests };
  } catch (error) {
    const failure = error instanceof Unmapped ? { kind: error.kind, message: error.message }
      : { kind: 'invalid' as const, message: 'recorded facts could not be read' };
    return { ok: false, failure };
  }
}
export interface PolicyHistoryPorts {
  readonly store: Pick<MissionStore, 'load'>;
  readonly gates: Pick<GateEvidenceReader, 'readIntegrationGates'>;
  readonly history: Pick<OperationalHistoryService, 'loadAllByTypeForMission'>;
  readonly lifecycle: { findByMissionId(_missionId: string): Promise<readonly LifecycleHistoryEntry[]> };
  readonly operations: { all(): Promise<readonly WorkflowOperation[]> };
  readonly identity: ChangeIdentityPort & { beginRead?(): void };
  readonly targetBranch?: () => string;
}
/** Read through the existing typed owners only. */
export async function readVerificationHistory(ports: PolicyHistoryPorts, scope: GateEvidenceScope): Promise<PolicyHistory> {
  try {
    const loaded = await ports.store.load(scope.missionId);
    if (loaded.kind !== 'found' || loaded.mission.repositoryId !== scope.repositoryId || loaded.mission.id !== scope.missionId) {
      return { ok: false, failure: { kind: 'unavailable', message: 'the Mission record could not be read' } };
    }
    ports.identity.beginRead?.();
    const [gates, repairs, rebaseRows, lifecycle, operations, humanPasses, testStarts, testOutcomes] = await Promise.all([
      ports.gates.readIntegrationGates(scope, null), ports.history.loadAllByTypeForMission('rebound.repair', scope.missionId),
      ports.history.loadAllByTypeForMission('flow.rebase', scope.missionId), ports.lifecycle.findByMissionId(scope.missionId), ports.operations.all(),
      ports.history.loadAllByTypeForMission(HUMAN_REVIEW_PASS_EVENT, scope.missionId),
      ports.history.loadAllByTypeForMission(REVIEW_START_DECISION_EVENT, scope.missionId),
      ports.history.loadAllByTypeForMission(REVIEW_START_OUTCOME_EVENT, scope.missionId),
    ]);
    if (lifecycle.some(event => event.repositoryId !== scope.repositoryId || event.missionId !== scope.missionId)) {
      return { ok: false, failure: { kind: 'unmodelled-history', message: 'lifecycle history identity does not match the Mission' } };
    }
    const unknowns = new Set<string>(), diagnostics: import('../projections/verification-diagnostic.js').ObservationDiagnostic[] = [];
    observedRebases({ repositoryId: scope.repositoryId, history: rebaseRows, operations }, unknowns, diagnostics);
    if (unknowns.size || diagnostics.length) {
      return { ok: false, failure: { kind: 'unmodelled-history', message: [...unknowns, ...diagnostics.map(item => item.message)].join('; ') } };
    }
    const review = loaded.mission.review ?? null;
    const testsRuns = settledTestsRuns(scope, testStarts, testOutcomes);
    return adaptVerificationHistory(review, gates, repairs, loaded.mission.checkpoints,
      { scope, lifecycle, identity: ports.identity, testsRuns, humanPasses,
        targetBranch: testsRuns.length && !review?.rounds.length ? ports.targetBranch?.() : undefined,
      });
  } catch { return { ok: false, failure: { kind: 'unavailable', message: 'verification history could not be read' } }; }
}
