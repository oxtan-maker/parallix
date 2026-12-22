import { isStaleApprovalCause, operatorDecisionSource, revocationSuccessorRevision, type ApprovalRevocationCandidate, type OperatorReviewSource, type ReviewApprovalSource, type ReviewDecisionRevocation, type ReviewDecisionSupersession } from './review-decision-source.js';
export { operatorDecisionSource } from './review-decision-source.js';
export type { OperatorReviewSource, ReviewApprovalSource, ReviewDecisionRevocation, ReviewDecisionSupersession, ReviewRevocationCause } from './review-decision-source.js';
import { assertReviewPhaseTransition, type ReviewPhase } from './review-phase-policy.js';
import { agentFamily, type AgentFamily, type StepSelectionPolicy } from './agents.js';
import type { RepairEvidenceObligation } from './checkpoint.js';

export type ReviewFindingId = string & { readonly __brand: 'ReviewFindingId' };
export type ChangeRevision = string & { readonly __brand: 'ChangeRevision' };

export function reviewFindingId(value: string): ReviewFindingId {
  if (!value.trim()) { throw new Error('Review finding id cannot be empty'); }
  return value as ReviewFindingId;
}

export function changeRevision(value: string): ChangeRevision {
  if (!value.trim()) { throw new Error('Reviewed revision cannot be empty'); }
  return value as ChangeRevision;
}

export interface ReviewFinding {
  readonly id: ReviewFindingId;
  readonly summary: string;
  readonly location: string | null;
}

/**
 * A single finding disposition recorded by the implementer during a round.
 *
 * Replaces the previous three-column blob model (fixedItems, pushedBackItems,
 * parkedItems: unknown[]) with a typed collection. The implementer's round
 * summary classifies each finding as fixed, pushed_back, or parked.
 */
export interface ReviewItemDisposition {
  readonly kind: 'fixed' | 'pushed_back' | 'parked';
  readonly findingId: ReviewFindingId;
}

export interface PullRequestReference {
  readonly kind: 'pull-request';
  /** Local review-surface key; for example, Forgejo running in local Docker. */
  readonly provider: string;
  /** Opaque identifier within that review surface. */
  readonly id: string;
  readonly url: string | null;
  readonly sourceBranch: string;
  readonly targetBranch: string;
}

export interface LocalBranchReference {
  readonly kind: 'local-branch';
  readonly sourceBranch: string;
  readonly targetBranch: string;
}

/** Stable identity of the change across review rounds. */
export type ReviewedChange = PullRequestReference | LocalBranchReference;

/** The exact change revision presented to one review round. */
export interface ReviewedRevision {
  readonly change: ReviewedChange;
  readonly revision: ChangeRevision;
  /** Primary-branch revision the round's mission diff is measured from; absent on rounds recorded before it was kept. */
  readonly baseline?: ChangeRevision;
}

export type ReviewerDecision =
  | {
    readonly kind: 'approved';
    readonly classifier?: import('./classifier-review.js').ClassifierReviewSource;
    /** Exact judged head; null when unknown, never inferred from the start subject. */
    readonly revision?: ChangeRevision | null;
    readonly decidedAt: string;
    readonly comment: string | null;
    readonly source: ReviewApprovalSource;
    /** Present only when this formerly-effective approval was withdrawn. */
    readonly revocation?: ReviewDecisionRevocation;
    /** Present once the branch moved to a change this approval does not cover. */
    readonly supersession?: ReviewDecisionSupersession;
    readonly priorSupersessions?: readonly ReviewDecisionSupersession[];
  }
  | {
    readonly kind: 'changes-requested';
    readonly source?: OperatorReviewSource;
    readonly classifier?: import('./classifier-review.js').ClassifierReviewSource;
    /** Exact judged head; null when unknown, never inferred from the start subject. */
    readonly revision?: ChangeRevision | null;
    readonly decidedAt: string;
    readonly comment: string | null;
    readonly findings: readonly ReviewFinding[];
  };

export type FindingResolution =
  | {
    readonly findingId: ReviewFindingId;
    readonly kind: 'fixed';
    readonly evidence: string;
  }
  | {
    readonly findingId: ReviewFindingId;
    readonly kind: 'disputed';
    readonly rationale: string;
  };

export interface ImplementerResolution {
  readonly kind: 'resolved';
  readonly respondedAt: string;
  readonly resolutions: readonly FindingResolution[];
  readonly resultingRevision: ChangeRevision;
}

/**
 * The reviewer's verdict vocabulary.
 *
 * This is deliberately richer than {@link ReviewerDecision}: `BLOCKED` and
 * `PUSHBACK_ALL` both imply `changes-requested`, but the loop needs to tell them
 * apart. Inferring one from the other is lossy in the direction that matters, so
 * the disposition is stored rather than derived.
 */
export type ReviewDisposition =
  | 'APPROVED'
  | 'REQUEST_CHANGES'
  | 'COMMENT'
  | 'PUSHBACK_ALL'
  | 'BLOCKED'
  | 'PARKED'
  | 'CHANGES_MADE';

export const REVIEW_DISPOSITIONS: readonly ReviewDisposition[] =
  ['APPROVED', 'REQUEST_CHANGES', 'COMMENT', 'PUSHBACK_ALL', 'BLOCKED', 'PARKED', 'CHANGES_MADE'];

/**
 * Workflow phase of the review loop.
 *
 * Not derivable from {@link reviewStatus}: `pending-approval` and
 * `ready-for-next-round` describe the same decision history but drive different
 * loop behavior, and the phase survives a restart that has no decision to replay.
 */
export { REVIEW_PHASES, parseReviewPhase } from './review-phase-policy.js';
export type { ReviewPhase } from './review-phase-policy.js';
/** Coerce untrusted text to a disposition, or null when it names none. */
export function parseReviewDisposition(
  value: string | null | undefined,
): ReviewDisposition | null {
  const candidate = String(value ?? '').trim().toUpperCase();
  return (REVIEW_DISPOSITIONS as readonly string[]).includes(candidate)
    ? candidate as ReviewDisposition
    : null;
}

const RESOLUTION_SECTIONS: readonly (readonly [string, ReviewItemDisposition['kind']])[] = [
  ['fixed_items', 'fixed'],
  ['pushed_back_items', 'pushed_back'],
  ['parked_items', 'parked'],
];

/** Strip list/heading decoration from one resolution item, or null when it names none. */
function resolutionItemId(text: string): string | null {
  // `**Label:** detail` — the label names the finding the item answers.
  const label = text.match(/^\*\*(.+?):?\*\*/)?.[1] ?? text;
  const id = label.trim().replace(/^Finding\s*\d*\s*:?\s*/i, '').replace(/[.:]$/, '').trim();
  if (!id || id.toLowerCase() === 'none' || id.toLowerCase() === '(none)') { return null; }
  return id;
}

/**
 * Read one `## <section>` list out of a round-resolution artifact.
 *
 * Items appear either as a list under the section heading or as deeper
 * sub-headings (`### Finding: … — Label`); both forms are in use, so a section
 * ends at the next heading of the same or shallower level, not at the next
 * heading of any level.
 */
function resolutionSectionItems(
  lines: readonly string[],
  section: string,
  kind: ReviewItemDisposition['kind'],
): ReviewItemDisposition[] {
  const headingPattern = new RegExp(`^(#{1,6})\\s*${section}\\s*$`, 'i');
  const start = lines.findIndex((line) => headingPattern.test(line.trim()));
  if (start === -1) { return []; }
  const sectionLevel = (lines[start].trim().match(headingPattern) as RegExpMatchArray)[1].length;

  const subHeadings: string[] = [];
  const listItems: string[] = [];
  for (const line of lines.slice(start + 1)) {
    const trimmed = line.trim();
    const heading = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (heading) {
      if (heading[1].length <= sectionLevel) { break; }
      subHeadings.push(heading[2]);
      continue;
    }
    const item = trimmed.match(/^(?:[-*]|\d+[.)])\s+(.*)$/);
    if (item) { listItems.push(item[1]); }
  }

  // When the section names its items as sub-headings, the lists beneath them
  // are that item's detail, not further items.
  const raw = subHeadings.length > 0 ? subHeadings : listItems;
  return raw
    .map(resolutionItemId)
    .filter((id): id is string => id !== null)
    .map((id) => ({ kind, findingId: reviewFindingId(id) }));
}

const DISPOSITION_WORDS = new Map<string, ReviewItemDisposition['kind']>([
  ['FIXED', 'fixed'],
  ['PUSHBACK', 'pushed_back'],
  ['PUSHED_BACK', 'pushed_back'],
  ['PUSHBACK_ALL', 'pushed_back'],
  ['PARKED', 'parked'],
]);

/**
 * Read a resolution written as one heading per finding with a
 * `**Disposition:** FIXED` line under it, rather than as `fixed_items` sections.
 *
 * Only consulted when no section yielded items: this shape carries the same
 * information, so a round written this way would otherwise report its verdict
 * with no fixes or pushbacks under it.
 */
function perFindingDispositions(lines: readonly string[]): readonly ReviewItemDisposition[] {
  const items: ReviewItemDisposition[] = [];
  let heading: string | null = null;
  for (const line of lines) {
    const trimmed = line.trim();
    const match = trimmed.match(/^#{1,6}\s+(.*)$/);
    if (match) { heading = match[1]; continue; }
    const stated = trimmed.match(/^\*\*Disposition:?\*\*:?\s*(.+)$/i);
    if (!stated || !heading) { continue; }
    const kind = DISPOSITION_WORDS.get(stated[1].trim().toUpperCase().replace(/[^A-Z_]/g, ''));
    const id = kind ? resolutionItemId(heading) : null;
    if (kind && id) { items.push({ kind, findingId: reviewFindingId(id) }); }
    heading = null;
  }
  return items;
}

/**
 * Read the fixed, pushed-back and parked items out of a round-resolution
 * artifact.
 *
 * Two shapes are accepted because both are produced. The review loop asks the
 * implementer for Markdown sections (`## fixed_items` and a numbered list),
 * which is what mission round resolutions actually contain; the inline
 * `fixed_items: ["id"]` form predates it. Reading only the inline form left
 * every real resolution with no item dispositions, so `px status` reported a
 * round's verdict with no fixes or pushbacks under it.
 *
 * Returns no items rather than throwing on malformed input: an unreadable
 * resolution must not fail the round it summarises.
 */
export function parseResolutionDispositions(resolution: string): readonly ReviewItemDisposition[] {
  const lines = resolution.split('\n');
  const items: ReviewItemDisposition[] = [];
  for (const [section, kind] of RESOLUTION_SECTIONS) {
    const inline = resolution.match(new RegExp(`${section}:\\s*(\\[[^\\]]*\\])`, 'i'));
    if (inline) {
      try {
        items.push(...(JSON.parse(inline[1]) as string[]).map((id) => ({ kind, findingId: reviewFindingId(id) })));
        continue;
      } catch { /* fall through to the Markdown section */ }
    }
    items.push(...resolutionSectionItems(lines, section, kind));
  }
  return items.length > 0 ? items : perFindingDispositions(lines);
}

/** Upper bound on retained fingerprints per stage window. */
export const STAGE_LAUNCH_HISTORY_LIMIT = 20;

/**
 * De-duplication record for agent launches within one stage window.
 *
 * The loop records a launch fingerprint before acting on it so that a restart
 * mid-stage does not double-count the same agent run.
 */
export interface StageLaunchWindow {
  readonly stageKey: string;
  readonly fingerprints: readonly string[];
}

/**
 * Build stage-launch windows from an untyped `{ stageKey: fingerprints[] }` bag.
 *
 * Both legacy read paths carry this shape in an untyped metadata blob, so the
 * coercion lives here rather than being duplicated per adapter. Malformed
 * windows are dropped instead of throwing: a corrupt de-duplication hint costs
 * at worst one repeated launch, which is not worth failing a mission read over.
 */
export function stageLaunchWindowsFrom(source: unknown): readonly StageLaunchWindow[] {
  if (!source || typeof source !== 'object') { return []; }
  const windows: StageLaunchWindow[] = [];
  for (const [stageKey, value] of Object.entries(source as Record<string, unknown>)) {
    if (!stageKey.trim() || !Array.isArray(value)) { continue; }
    const fingerprints = value
      .filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      .slice(-STAGE_LAUNCH_HISTORY_LIMIT);
    if (fingerprints.length > 0) { windows.push({ stageKey, fingerprints }); }
  }
  return sortStageLaunchWindows(windows);
}

export interface ReviewRound {
  readonly number: number;
  readonly subject: ReviewedRevision;
  readonly reviewer: AgentFamily;
  readonly implementer: AgentFamily;
  readonly startedAt: string;
  readonly decision: ReviewerDecision | null;
  /** Immutable per-reviewer publications; absent only on pre-PX-0046 rounds. */
  readonly reviewerResults?: readonly import('./reviewer-result.js').ReviewerResult[];
  /** Reviewer identities, availability and required approval count decided for this round's revision. */
  readonly reviewerPolicy?: import('./reviewer-policy.js').ReviewerPolicy;
  readonly response: ImplementerResolution | null;
  /** Workflow phase of this round. Reset to `reviewing` when a round begins. */
  readonly phase: ReviewPhase;
  /** Reviewer's verdict for this round, richer than `decision.kind`. */
  readonly disposition: ReviewDisposition | null;
  /** Gate retries consumed by the reviewer in this round. Reset per round. */
  readonly reviewerRetryCount: number;
  /** Gate retries consumed by the implementer in this round. Reset per round. */
  readonly implementerRetryCount: number;
  /** Full text of the implementer's round summary (from implementer artifact). */
  readonly implementerResponseContent?: string;
  /**
   * How the implementer classified each finding in this round.
   * Populated from the implementer's round summary artifact.
   */
  readonly itemDispositions?: readonly ReviewItemDisposition[];
  /** Reason the round was blocked, if BLOCKED disposition. */
  readonly blockedReason?: string;
}

export interface ReviewIntervention {
  readonly requestedAt: string;
  readonly requestedBy: 'reviewer' | 'implementer' | 'workflow';
  readonly reason: string;
}

/** Canonical event types stored in the review audit trail. */
export type ReviewEventType =
  | 'reviewer_findings'
  | 'reviewer_outcome'
  | 'implementer_round_summary'
  | 'implementer_disposition'
  | 'neutral_discussion'
  | 'human_note'
  | 'blocked_publication'
  | 'parked_followup';

/** One review event from the audit trail (replaces .md files). */
export interface ReviewEventRecord {
  readonly position: number;
  readonly eventType: ReviewEventType;
  readonly roundNumber: number | null;
  readonly phase: string | null;
  readonly actor: string | null;
  readonly content: string;
  readonly disposition: string | null;
  readonly verdict: string | null;
  /** How the implementer classified findings in this event (round summary). */
  readonly itemDispositions: readonly ReviewItemDisposition[] | null;
  readonly blockedReason: string | null;
  readonly followUpReference: string | null;
  readonly createdAt: string;
}

/**
 * Review is an ordered conversation. The current state is derived from the
 * latest round and an optional human-intervention request.
 */
export interface Review {
  readonly rounds: readonly [ReviewRound, ...ReviewRound[]];
  readonly intervention: ReviewIntervention | null;
  /**
   * Stage-launch de-duplication windows, cumulative across rounds. A round
   * boundary does not clear these: the same agent run must not be recorded twice
   * even if the loop advances between the launch and its bookkeeping.
   */
  readonly stageLaunches: readonly StageLaunchWindow[];
  /**
   * Full audit trail for review events (replaced the retired .md files under
   * missions/<slug>/review-events/). Stores reviewer findings/outcomes,
   * implementer summaries/dispositions, human notes, and blocked/parked
   * publication records.
   */
  readonly reviewEvents: readonly ReviewEventRecord[];
}

/** Whether an approved self-review still needs a provider-side approval. */
export function reviewApprovalOwed(review: Review | null): boolean {
  const current = review?.rounds.at(-1);
  // The audit event is historical evidence, not a permanent blocker. A later
  // provider-backed decision on that round fulfils the owed approval while
  // preserving the event for the review timeline.
  if (current?.decision?.kind === 'approved' && current.decision.source.kind === 'provider') { return false; }
  return review?.reviewEvents.some((event) => event.blockedReason === 'external-formal-approval-owed') ?? false;
}

export type ReviewStatus =
  | 'awaiting-review'
  | 'awaiting-implementation'
  | 'ready-for-next-round'
  | 'approved'
  | 'human-intervention';

/**
 * The explicit reviewer allow-list from the user-configured `review` step.
 *
 * This value cannot be constructed from a default selection policy. The
 * application must pass the configured review step itself; an absent or empty
 * step makes review assignment unavailable instead of activating a built-in
 * agent-family fallback.
 */
export class ConfiguredReviewerEligibility {
  private readonly source = 'configured-review-step';
  readonly reviewers: readonly AgentFamily[];

  private constructor(reviewers: readonly AgentFamily[]) {
    this.reviewers = reviewers;
  }

  static fromReviewStep(policy: StepSelectionPolicy | undefined): ConfiguredReviewerEligibility {
    if (!policy) {
      throw new Error('Reviewer eligibility requires an explicitly configured review step');
    }
    if (policy.eligible.length === 0) {
      throw new Error('Configured review step requires at least one eligible reviewer');
    }
    if (new Set(policy.eligible).size !== policy.eligible.length) {
      throw new Error('Configured review step contains duplicate eligible reviewers');
    }
    return new ConfiguredReviewerEligibility(policy.eligible.map(agentFamily));
  }

  includes(reviewer: AgentFamily): boolean {
    return this.reviewers.includes(reviewer);
  }
}

export type ReviewerCommand =
  | {
    readonly type: 'approve';
    /** Exact judged head; null when unknown, never inferred from the start subject. */
    readonly revision?: ChangeRevision | null;
    readonly decidedAt: string;
    readonly comment: string | null;
    readonly source: ReviewApprovalSource;
  }
  | {
    readonly type: 'request-changes';
    readonly source?: OperatorReviewSource;
    /** Exact judged head; null when unknown, never inferred from the start subject. */
    readonly revision?: ChangeRevision | null;
    readonly decidedAt: string;
    readonly comment: string | null;
    readonly findings: readonly ReviewFinding[];
    /**
     * Which flavour of "changes requested" this is. Omitted means the generic
     * `REQUEST_CHANGES`; `BLOCKED`, `PUSHBACK_ALL`, `COMMENT` and `PARKED` all
     * imply the same decision kind but drive the loop differently.
     */
    readonly disposition?: Exclude<ReviewDisposition, 'APPROVED' | 'CHANGES_MADE'>;
  };

export type ImplementerCommand =
  | {
    readonly type: 'submit-resolution';
    readonly respondedAt: string;
    readonly resolutions: readonly FindingResolution[];
    readonly resultingRevision: ChangeRevision;
  }
  | {
    readonly type: 'request-human-intervention';
    readonly requestedAt: string;
    readonly reason: string;
  };

export function assertReviewedChange(change: ReviewedChange): void {
  if (!change.sourceBranch.trim() || !change.targetBranch.trim()) {
    throw new Error('Reviewed change requires source and target branches');
  }
  if (change.kind === 'pull-request' && (!change.provider.trim() || !change.id.trim())) {
    throw new Error('Pull request requires a provider and its opaque id');
  }
}

export function sameReviewedChange(left: ReviewedChange, right: ReviewedChange): boolean {
  return left.kind === right.kind
    && left.sourceBranch === right.sourceBranch
    && left.targetBranch === right.targetBranch
    && (left.kind !== 'pull-request'
      || (right.kind === 'pull-request'
        && left.provider === right.provider
        && left.id === right.id));
}

export function sameReviewedRevision(left: ReviewedRevision, right: ReviewedRevision): boolean {
  return sameReviewedChange(left.change, right.change) && left.revision === right.revision;
}

/** Recorded judged head, including explicit unknowns on legacy decisions. */
export function decidedRevisionOf(round: ReviewRound | null | undefined): ChangeRevision | null {
  return round?.decision?.revision ?? null;
}

export function currentReviewRound(review: Review): ReviewRound {
  return review.rounds[review.rounds.length - 1];
}

export function isPausedImplementerDisposition(disposition: unknown): boolean {
  return disposition === 'BLOCKED' || disposition === 'PARKED';
}

/** The latest reply for this implementer turn takes precedence over the round projection. */
export function currentImplementerDisposition(review: Review, implementer: AgentFamily): string | null {
  const round = currentReviewRound(review);
  const startedAt = Date.parse(round.decision?.decidedAt ?? round.startedAt);
  const reply = review.reviewEvents.findLast(event => event.eventType === 'implementer_disposition'
    && event.roundNumber === round.number && event.actor === implementer && Date.parse(event.createdAt) >= startedAt);
  return reply?.disposition ?? round.disposition;
}

export function currentImplementerPaused(review: Review, implementer: AgentFamily): boolean {
  return isPausedImplementerDisposition(currentImplementerDisposition(review, implementer));
}

/** The approval withdrawn to open the current round, including after it receives a verdict. */
export function previousApprovalWithdrawal(review: Review | null | undefined) {
  const prior = review?.rounds.at(-2);
  if (prior?.decision?.kind !== 'approved' || !prior.decision.revocation) { return null; }
  return { round: prior.number, decision: prior.decision, revocation: prior.decision.revocation };
}

/** Find the undecided successor of a withdrawn approval. */
export function pendingApprovalSuccessor(review: Review | null | undefined) {
  const withdrawal = previousApprovalWithdrawal(review);
  const round = review?.rounds.at(-1);
  return withdrawal && round?.decision === null ? { round, revocation: withdrawal.revocation } : null;
}

/** The review lane a returned round actually left. */
export function reviewReturnStage(round: ReviewRound): 'agent-review' | 'human-review' {
  return round.decision?.kind === 'changes-requested' && round.decision.source?.kind === 'operator'
    ? 'human-review' : 'agent-review';
}

const CRITERION_REFERENCE = /(?:success[- ])?criteri(?:on|a)\s+((?:#?\d+(?:\s*(?:,|and|&)\s*)?)+)/gi;

/**
 * 1-based success-criterion numbers a finding names: the classifier id
 * `success-criterion-N`, or reviewer text such as "Success criterion 2" /
 * "criteria 1, 3" in the finding summary or location. Reviewers are instructed
 * to name the criterion this way, so the finding itself is the authoritative
 * mapping to the criteria a repair must re-evidence.
 */
function criterionNumbersNamedBy(finding: ReviewFinding): readonly number[] {
  const numbers: number[] = [];
  const id = /^success-criterion-(\d+)$/.exec(finding.id);
  if (id) { numbers.push(Number(id[1])); }
  for (const match of `${finding.summary} ${finding.location ?? ''}`.matchAll(CRITERION_REFERENCE)) {
    for (const digits of match[1].matchAll(/\d+/g)) { numbers.push(Number(digits[0])); }
  }
  return numbers;
}

type RecordedRow = { readonly criterion: string; readonly evidence: string; readonly recordedRound?: number; readonly repairedGate?: string; readonly repairedGates?: readonly string[] };

/** The failed integration gate or command a revocation names, when it is a gate failure. */
function failedGateNames(revocation: ReviewDecisionRevocation): readonly string[] {
  const cause = revocation.cause;
  if (cause?.kind !== 'integration-gate-failure') { return []; }
  return [cause.command, cause.gate].map((name) => name?.trim() ?? '').filter((name) => name.length > 0);
}

/**
 * A failed integration gate invalidates the proof that depends on it: criteria
 * whose recorded rows name the failed gate or command, and criteria whose row
 * was recorded to repair that same gate earlier. The latter keeps the obligation
 * across repeated bouncebacks when the repair replaced the gate-citing reference.
 */
function criteriaCitingFailedGate(
  names: readonly string[],
  successCriteria: readonly string[],
  recordedRows: readonly RecordedRow[],
): readonly string[] {
  return successCriteria.filter((criterion) => recordedRows.some(
    (row) => row.criterion === criterion
      && names.some((name) => row.evidence.includes(name) || row.repairedGate === name || row.repairedGates?.includes(name)),
  ));
}

/**
 * The open repair the implementer owes evidence for, from authoritative review
 * facts: the latest `changes-requested` round (reviewer-requested changes; the
 * repair is recorded in it, and review preparation begins the next round), or
 * a pending round that follows a repair-related withdrawal. An operator who
 * withdraws approval to reopen review leaves repair findings to a review decision.
 * `affected` lists the criteria the findings name (see
 * `criterionNumbersNamedBy`); a finding naming none leaves it empty. For a bounceback it is the
 * criteria whose recorded rows cite the failed gate or command, or were
 * recorded to repair it before (`gate` names it); when none do,
 * the repair owes fresh proof in `round` without a criterion mapping. Null when no repair is open.
 */
export function openRepairFromReview(
  review: Review | null,
  successCriteria: readonly string[],
  recordedRows: readonly RecordedRow[] = [],
): RepairEvidenceObligation | null {
  if (!review) { return null; }
  const round = currentReviewRound(review);
  if (!round) { return null; }
  if (round.decision?.kind === 'changes-requested') {
    return { round: round.number, affected: criteriaNamedByFindings(round.decision.findings, successCriteria) };
  }
  const previous = review.rounds[review.rounds.length - 2];
  if (round.decision === null && previous?.decision?.kind === 'approved'
    && previous.decision.revocation && previous.decision.revocation.cause?.kind !== 'operator'
    && !isStaleApprovalCause(previous.decision.revocation.cause)) {
    return withdrawnRepairObligation(round, previous, previous.decision.revocation, successCriteria, recordedRows);
  }
  return null;
}

function criteriaNamedByFindings(findings: readonly ReviewFinding[], successCriteria: readonly string[]): readonly string[] {
  const affected = new Set<string>();
  for (const finding of findings) {
    for (const index of criterionNumbersNamedBy(finding)) {
      const criterion = successCriteria[index - 1];
      if (criterion) { affected.add(criterion); }
    }
  }
  return [...affected];
}

function withdrawnRepairObligation(round: ReviewRound, previous: ReviewRound, revocation: ReviewDecisionRevocation, successCriteria: readonly string[],
  recordedRows: readonly RecordedRow[]): RepairEvidenceObligation {
  const names = failedGateNames(revocation);
  const incident = revocation.cause?.kind === 'integration-gate-failure' ? revocation : null;
  const approval = previous.decision?.kind === 'approved' ? previous.decision : null;
  const superseded = approval?.supersession?.supersedingRevision;
  return { round: round.number, affected: criteriaCitingFailedGate(names, successCriteria, recordedRows), gate: names[0],
    ...(incident ? { integrationIncident: { round: previous.number, withdrawnAt: incident.revokedAt,
      ...(approval && superseded && round.subject.revision === superseded
        ? { changedRepair: { revision: superseded, approvedAt: approval.decidedAt } } : {}) } } : {}) };
}

export function replaceCurrentRound(review: Review, round: ReviewRound): Review['rounds'] {
  const [first, ...rest] = review.rounds;
  if (rest.length === 0) { return [round]; }
  return [first, ...rest.slice(0, -1), round];
}

/** Bind a prepared candidate to its undecided round while keeping its recorded history. */
export function bindPreparedReviewRevision(review: Review, revision: ChangeRevision,
  assignment?: Pick<ReviewRound, 'reviewer' | 'implementer' | 'startedAt'>): Review {
  const round = currentReviewRound(review);
  if (round.decision) { throw new Error('Review preparation requires an undecided round'); }
  return { ...review, rounds: replaceCurrentRound(review, {
    ...round, ...assignment, phase: 'reviewing', subject: { ...round.subject, revision },
  }) };
}

export function reviewStatus(review: Review): ReviewStatus {
  const round = currentReviewRound(review);
  // A verification stop can pause the workflow while its round's decision stays
  // approved. Use currentReviewIntervention for workflow admission and recovery.
  if (round.decision?.kind === 'approved' && !round.decision.revocation) { return 'approved'; }
  if (currentReviewIntervention(review)) { return 'human-intervention'; }
  if (round.response) { return 'ready-for-next-round'; }
  if (round.decision?.kind === 'changes-requested') { return 'awaiting-implementation'; }
  return 'awaiting-review';
}

/** An effective approval supersedes an earlier stop. Unknown times cannot supersede it. */
export function currentReviewIntervention(review: Review | null | undefined): Review['intervention'] {
  const intervention = review?.intervention;
  if (!review || !intervention) { return null; }
  const decision = currentReviewRound(review).decision;
  if (decision?.kind !== 'approved' || decision.revocation) { return intervention; }
  const requestedAt = Date.parse(intervention.requestedAt);
  const decidedAt = Date.parse(decision.decidedAt);
  return requestedAt < decidedAt ? null : intervention;
}

/**
 * Revoke the current approved decision without erasing its round, then open a
 * fresh awaiting-review round.  The new round reviews the superseding revision
 * when a branch move was recorded against the approval, and the same reviewed
 * revision otherwise.  This is a deliberately narrow recovery operation: it is
 * not a general way to edit review history or choose a lifecycle lane.
 */
export function revokeApprovedDecision(
  review: Review,
  roundNumber: number,
  revocation: ReviewDecisionRevocation,
  candidate?: ApprovalRevocationCandidate,
): Review {
  requireRevocationIdentity(roundNumber, revocation);
  const current = currentReviewRound(review);
  if (current.number !== roundNumber) {
    throw new Error(`Review decision ${roundNumber} is not the current effective decision`);
  }
  if (current.decision?.kind !== 'approved') {
    throw new Error(`Review decision ${roundNumber} is not an approval that can be revoked`);
  }
  if (current.decision.revocation) {
    throw new Error(`Review decision ${roundNumber} is already revoked`);
  }
  if (reviewStatus(review) !== 'approved') {
    throw new Error(`Review decision ${roundNumber} is not the current effective decision`);
  }
  const revokedRound: ReviewRound = {
    ...current,
    decision: { ...current.decision, revocation },
    ...(current.reviewerResults ? { reviewerResults: current.reviewerResults.map(result =>
      result.decision === 'approved' && result.revision === current.decision!.revision
        ? { ...result, revokedAt: revocation.revokedAt } : result) } : {}),
  };
  const revision = revocationSuccessorRevision(current.subject.revision, current.decision.supersession, revocation.cause, candidate);
  if (!revision) { throw new Error('A fresh candidate requires proven approval coverage'); }
  const subject = { ...current.subject, revision };
  return appendReviewRound({ ...review, rounds: replaceCurrentRound(review, revokedRound) },
    subject, current.reviewer, current.implementer, revocation.revokedAt);
}

function requireRevocationIdentity(roundNumber: number, revocation: ReviewDecisionRevocation): void {
  if (!Number.isSafeInteger(roundNumber) || roundNumber < 1) {
    throw new Error('Revocation requires a valid review round number');
  }
  if (!revocation.reason.trim()) { throw new Error('Revocation requires an operator reason'); }
  if (!revocation.revokedBy.trim()) { throw new Error('Revocation requires the operator identity'); }
  if (!revocation.revokedAt.trim()) { throw new Error('Revocation requires a time'); }
}

export { currentRevisionApprovals, effectiveReviewerResults, recordReviewerResult, validReviewerApprovals } from './reviewer-result.js';
export type { ReviewerMode, ReviewerPolicy } from './reviewer-policy.js';
export type { ReviewerResult, ReviewerResultAttribution, ReviewerResultDecision, ReviewerResultOutcome } from './reviewer-result.js';

function requireEligibleReviewer(
  reviewer: AgentFamily,
  eligibility: ConfiguredReviewerEligibility,
): void {
  if (!eligibility.includes(reviewer)) {
    throw new Error(`Reviewer ${reviewer} is not eligible under the configured review policy`);
  }
}

/**
 * An agent family may not review its own work.
 *
 * The single exception is the workstation that has no second family to ask:
 * when the eligibility recorded on the round is exactly the implementer's own
 * family, self-review is the only review available and is recorded as such.
 * Callers must therefore narrow the eligibility they pass to that one family
 * rather than keep a multi-family policy and quietly reuse the implementer —
 * a round that names four eligible reviewers and picks the implementer is not
 * an escape hatch, it is a selection defect.
 */
export function requireSeparateReviewer(
  reviewer: AgentFamily,
  implementer: AgentFamily,
  eligibility: ConfiguredReviewerEligibility,
): void {
  if (reviewer !== implementer) { return; }
  const soleEligible = eligibility.reviewers.length === 1 && eligibility.reviewers[0] === reviewer;
  if (soleEligible) { return; }
  throw new Error(
    `Reviewer ${reviewer} may not review its own work: the configured review policy `
    + `also allows ${eligibility.reviewers.filter((family) => family !== reviewer).join(', ')}`,
  );
}

function newReviewRound(number: number, subject: ReviewedRevision, reviewer: AgentFamily,
  implementer: AgentFamily, startedAt: string): ReviewRound {
  return { number, subject, reviewer, implementer, startedAt, decision: null, response: null,
    phase: 'reviewing', disposition: null, reviewerRetryCount: 0, implementerRetryCount: 0 };
}

function appendReviewRound(review: Review, subject: ReviewedRevision, reviewer: AgentFamily,
  implementer: AgentFamily, startedAt: string): Review {
  const current = currentReviewRound(review);
  const next = { ...newReviewRound(current.number + 1, subject, reviewer, implementer, startedAt),
    ...(current.reviewerResults ? { reviewerResults: [] } : {}) };
  return { ...review, rounds: [...review.rounds, next], intervention: null };
}

export function startReview(
  subject: ReviewedRevision,
  reviewer: AgentFamily,
  implementer: AgentFamily,
  startedAt: string,
  reviewerEligibility: ConfiguredReviewerEligibility,
): Review {
  assertReviewedChange(subject.change);
  changeRevision(subject.revision);
  requireEligibleReviewer(reviewer, reviewerEligibility);
  requireSeparateReviewer(reviewer, implementer, reviewerEligibility);
  if (!startedAt.trim()) { throw new Error('Review round requires a start time'); }
  return {
    rounds: [newReviewRound(1, subject, reviewer, implementer, startedAt)],
    intervention: null,
    stageLaunches: [],
    reviewEvents: [],
  };
}

export function applyReviewerCommand(review: Review, command: ReviewerCommand): Review {
  if (reviewStatus(review) !== 'awaiting-review') {
    throw new Error(`Reviewer cannot ${command.type} while review is ${reviewStatus(review)}`);
  }
  if (command.type === 'approve' && !['provider', 'local'].includes(command.source.kind)) { throw new Error('New approvals require local or provider review'); }
  if (!command.decidedAt.trim()) { throw new Error('Reviewer decision requires a time'); }
  if (command.type === 'request-changes') {
    if (command.findings.length === 0) {
      throw new Error('Requested changes require at least one finding');
    }
    validateRequestChanges(command.findings);
  }
  const current = currentReviewRound(review);
  if (command.type === 'approve') { assertReviewPhaseTransition(current.phase, 'approved'); }
  const decision: ReviewerDecision = command.type === 'approve'
    ? {
      kind: 'approved',
      decidedAt: command.decidedAt,
      revision: typeof command.revision === 'string' ? changeRevision(command.revision) : null,
      comment: command.comment,
      source: command.source,
    }
    : {
      kind: 'changes-requested',
      decidedAt: command.decidedAt,
      revision: typeof command.revision === 'string' ? changeRevision(command.revision) : null,
      comment: command.comment,
      findings: command.findings,
      ...operatorDecisionSource(command.source),
    };
  const disposition: ReviewDisposition = command.type === 'approve'
    ? 'APPROVED'
    : command.disposition ?? 'REQUEST_CHANGES';
  return {
    ...review,
    rounds: replaceCurrentRound(review, {
      ...current,
      decision,
      disposition,
      phase: command.type === 'approve' ? 'approved' : 'fixing',
    }),
  };
}

/** Validate that every requested-change finding carries an id and summary and is not duplicated. */
export function validateRequestChanges(findings: readonly ReviewFinding[]): void {
  const ids = new Set<string>();
  for (const finding of findings) {
    if (!finding.id.trim() || !finding.summary.trim()) {
      throw new Error('Review finding requires an id and summary');
    }
    if (ids.has(finding.id)) {
      throw new Error(`Review finding ${finding.id} is duplicated`);
    }
    ids.add(finding.id);
  }
}

/**
 * Move the current round to `phase`, enforcing the loop's transition table.
 *
 * The phase is workflow state, not a projection of the decision history, so it
 * is advanced explicitly rather than inferred.
 */
export function transitionReviewPhase(review: Review, phase: ReviewPhase): Review {
  const current = currentReviewRound(review);
  assertReviewPhaseTransition(current.phase, phase);
  return { ...review, rounds: replaceCurrentRound(review, { ...current, phase }) };
}

/** Whether `fingerprint` was already recorded in the `stageKey` window. */
export function hasRecordedStageLaunch(
  review: Review,
  stageKey: string,
  fingerprint: string,
): boolean {
  const window = review.stageLaunches.find((entry) => entry.stageKey === stageKey);
  return window ? window.fingerprints.includes(fingerprint) : false;
}

/**
 * Record `fingerprint` in the `stageKey` window.
 *
 * Returns the review unchanged when the fingerprint is already present, so the
 * caller can treat identity of the result as "already recorded" and skip the
 * duplicate launch.
 */
export function recordStageLaunch(
  review: Review,
  stageKey: string,
  fingerprint: string,
): Review {
  if (!stageKey.trim()) { throw new Error('Stage launch requires a stage key'); }
  if (hasRecordedStageLaunch(review, stageKey, fingerprint)) { return review; }
  const existing = review.stageLaunches.find((entry) => entry.stageKey === stageKey);
  const fingerprints = [...(existing?.fingerprints ?? []), fingerprint]
    .slice(-STAGE_LAUNCH_HISTORY_LIMIT);
  const others = review.stageLaunches.filter((entry) => entry.stageKey !== stageKey);
  return {
    ...review,
    stageLaunches: sortStageLaunchWindows([...others, { stageKey, fingerprints }]),
  };
}

/**
 * Windows are an unordered set keyed by stage. Sorting them makes the aggregate
 * representation canonical, so a persist/reload cycle is value-identical.
 */
function sortStageLaunchWindows(
  windows: readonly StageLaunchWindow[],
): readonly StageLaunchWindow[] {
  return [...windows].sort((left, right) => left.stageKey.localeCompare(right.stageKey));
}

function validateResolutions(
  findings: readonly ReviewFinding[],
  resolutions: readonly FindingResolution[],
): void {
  const expected = new Set(findings.map(({ id }) => id));
  const seen = new Set<ReviewFindingId>();
  for (const resolution of resolutions) {
    if (!expected.has(resolution.findingId)) {
      throw new Error(`Resolution references unknown finding ${resolution.findingId}`);
    }
    if (seen.has(resolution.findingId)) {
      throw new Error(`Finding ${resolution.findingId} has multiple resolutions`);
    }
    const explanation = resolution.kind === 'fixed' ? resolution.evidence : resolution.rationale;
    if (!explanation.trim()) {
      throw new Error(`Resolution for ${resolution.findingId} requires evidence or rationale`);
    }
    seen.add(resolution.findingId);
  }
  const unresolved = findings.filter(({ id }) => !seen.has(id));
  if (unresolved.length > 0) {
    throw new Error(`Missing resolution for ${unresolved.map(({ id }) => id).join(', ')}`);
  }
}

export function applyImplementerCommand(review: Review, command: ImplementerCommand): Review {
  if (reviewStatus(review) !== 'awaiting-implementation') {
    throw new Error(`Implementer cannot ${command.type} while review is ${reviewStatus(review)}`);
  }
  if (command.type === 'request-human-intervention') {
    if (!command.reason.trim() || !command.requestedAt.trim()) {
      throw new Error('Human intervention requires a reason and time');
    }
    return {
      ...review,
      intervention: {
        requestedAt: command.requestedAt,
        requestedBy: 'implementer',
        reason: command.reason,
      },
    };
  }

  const current = currentReviewRound(review);
  if (current.decision?.kind !== 'changes-requested') {
    throw new Error('Implementer resolution requires requested changes');
  }
  validateResolutions(current.decision.findings, command.resolutions);
  if (!command.respondedAt.trim()) {
    throw new Error('Implementer resolution requires a response time');
  }
  changeRevision(command.resultingRevision);
  const completedRound: ReviewRound = {
    ...current,
    phase: 'pending-approval',
    disposition: 'CHANGES_MADE',
    response: {
      kind: 'resolved',
      respondedAt: command.respondedAt,
      resolutions: command.resolutions,
      resultingRevision: command.resultingRevision,
    },
  };
  return {
    ...review,
    rounds: replaceCurrentRound(review, completedRound),
    intervention: null,
  };
}

export function beginNextReviewRound(
  review: Review,
  reviewer: AgentFamily,
  implementer: AgentFamily,
  startedAt: string,
  reviewerEligibility: ConfiguredReviewerEligibility,
): Review {
  if (reviewStatus(review) !== 'ready-for-next-round') {
    throw new Error(`Cannot begin a new round while review is ${reviewStatus(review)}`);
  }
  requireEligibleReviewer(reviewer, reviewerEligibility);
  requireSeparateReviewer(reviewer, implementer, reviewerEligibility);
  if (!startedAt.trim()) { throw new Error('Review round requires a start time'); }
  const current = currentReviewRound(review);
  if (!current.response) { throw new Error('New review round requires an implementer resolution'); }
  const subject = { change: current.subject.change, revision: current.response.resultingRevision };
  return appendReviewRound(review, subject, reviewer, implementer, startedAt);
}

export function requestReviewIntervention(
  review: Review,
  intervention: ReviewIntervention,
): Review {
  if (reviewStatus(review) === 'approved' && intervention.requestedBy !== 'workflow') {
    throw new Error('Only the workflow can request intervention after an approval');
  }
  if (!intervention.reason.trim() || !intervention.requestedAt.trim()) {
    throw new Error('Human intervention requires a reason and time');
  }
  return { ...review, intervention };
}

export function resumeReview(review: Review): Review {
  if (!review.intervention) {
    throw new Error('Review is not waiting for human intervention');
  }
  return { ...review, intervention: null, stageLaunches: [] };
}

/**
 * Invalidate a BLOCKED/PARKED implementer stop for the `px review`
 * path, then return so the caller relaunches the loop.
 *
 * An implementer BLOCKED/PARKED disposition pins the current round in the
 * fixing phase; the review loop relaunches the implementer on every
 * review entry because it treats any existing disposition as "resolve the
 * blocker". When the operator runs `px review`, they declare the blocker
 * resolved by hand, so preserve that round and open a fresh round in
 * `reviewing`. The loop then re-polls the reviewer on the current tree instead
 * of relaunching the stuck implementer.
 */
export function invalidateBlocker(review: Review, startedAt: string): Review {
  const round = currentReviewRound(review);
  if (!isPausedImplementerDisposition(round.disposition)) {
    throw new Error('Review is not blocked; nothing to invalidate');
  }
  if (!startedAt.trim()) { throw new Error('Continuing a blocked review requires a start time'); }
  return appendReviewRound({ ...review, stageLaunches: [] }, round.subject, round.reviewer, round.implementer, startedAt);
}
