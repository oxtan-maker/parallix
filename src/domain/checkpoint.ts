import type { InvalidContractBlocker } from './rebound-policy.js';
import type { SuccessCriterion } from './mission-success-criteria.js';
import { isExplicitlyCovered, verifiedRepairReceipt, type RepairOccurrence, type RepairSuccessReceipt } from './repair-coverage.js';
import type { MissionId } from './mission.js';

/** One Goal Check evidence row. ReviewPreparation requires each row to cite a verifiable
 * reference (recognized command, test name, ADR, or test-file path; file:line is accepted when necessary). */
export interface GoalCheckRow {
  readonly criterion: string;
  /** Null means legacy evidence has no exact criterion match. */
  readonly criterionId?: string | null;
  readonly evidence: string;
  /**
   * Review round current when the row was recorded; absent when the Mission had
   * no review yet. A repair round owes fresh rows stamped with its own number, so
   * a row kept from an earlier round is distinguishable from a repair's fix.
   */
  readonly recordedRound?: number;
  /** Integration gate (or command) this row was recorded to repair; keeps the criterion owed when that gate fails again. */
  readonly repairedGate?: string;
  /** All integration gates previously repaired by this criterion; retained across later updates. */
  readonly repairedGates?: readonly string[];
  /**
   * Checkpoint this row was copied from when a repair incident opened. Carried
   * rows keep accepted coverage visible but are never fresh repair proof; a
   * recorded row for the same criterion replaces it.
   */
  readonly carriedFrom?: string;
}

export interface CheckpointData {
  readonly missionId: MissionId;
  /** Recording metadata; absent for legacy evidence and checkpoint plans. */
  readonly recording?: {
    readonly recordedAt: string;
    readonly recordedRound: number | null;
    /** Mission aggregate revision committed by the recording write. */
    readonly missionRevision: number;
  };
  /** Normalized name (e.g. "CP-2"). Used for board rendering and sorting. */
  readonly name: string;
  /** Original filename with .md extension (e.g. "CP-2.md"). Preserves legacy output contract.
   * Optional for backward compatibility; defaults to name when absent. */
  readonly rawFilename?: string;
  /** First line of the checkpoint file (e.g. "CP-2: Status Command Re-implemented"). Preserves legacy output contract.
   * Optional for backward compatibility; defaults to empty string when absent. */
  readonly firstLine?: string;
  /** Harness-owned incident identity; agent recording preserves this metadata. */
  readonly repair?: {
    readonly incidentId: string;
    /** Gate identity within an aggregate integration incident. */
    readonly gateKey?: string;
    readonly command: string;
    readonly authorizedGates: readonly string[];
    readonly authorizedCriteria: readonly string[];
    readonly attempt: number;
    /** Agent repair processes that actually ran; prompt/launcher failures do not count. */
    readonly attemptsUsed?: number;
    /** Attempts granted to this repair invocation. */
    readonly maxAttempts?: number;
    readonly evidenceRecorded: boolean;
    readonly verified: boolean;
    /** Completion records the integration repair handoff before test verification. */
    readonly testsAction?: { readonly completedAt?: string; readonly repairedRevision?: string;
      readonly implementer?: import('./agents.js').AgentFamily };
    readonly occurrence?: RepairOccurrence;
    readonly exactSuccessCoverage?: RepairSuccessReceipt;
    readonly blocker?: InvalidContractBlocker;
    /**
     * A human-only contract stop an operator acknowledged and cleared by an
     * explicit `px active` (TASK-2756). Retained with its proposal so the prior
     * stop and who cleared it stay readable after the resume.
     */
    readonly acknowledgedBlocker?: InvalidContractBlocker;
    /** The command that carried the operator authority for the acknowledgment. */
    readonly acknowledgedBy?: string;
    readonly acknowledgedAt?: string;
    /** Append-only operator decisions; correction evidence never becomes a Goal Check row. */
    readonly corrections?: readonly {
      /** Authorization before this decision; absent on historical correction records. */
      readonly authorizedCriteria?: readonly string[];
      readonly authorizedGates?: readonly string[];
      readonly blocker: InvalidContractBlocker;
      readonly operator: string;
      readonly decision: string;
      readonly evidence: string;
      readonly occurredAt: string;
      readonly missionRevision: number;
    }[];
  };
  readonly goalCheck: readonly GoalCheckRow[];
  /** Operator guidance rendered in checkpoint and board views; never executed. */
  readonly nextActionText: string;
}

const CP_NAME_PATTERN = /^CP-\d+$/;

export function isCheckpointName(value: string): boolean {
  return CP_NAME_PATTERN.test(value);
}

/** True when a checkpoint carries at least one Goal Check row and a
 * non-empty next action — the minimum review preparation accepts. */
export function isReviewPreparationReadyCheckpoint(cp: CheckpointData): boolean {
  return (
    isCheckpointName(cp.name) &&
    cp.goalCheck.length > 0 &&
    cp.nextActionText.trim().length > 0
  );
}

/**
 * Latest-state projection by checkpoint name. Durable storage retains each
 * recorded version separately from this replaceable view.
 */
export function recordCheckpoint(
  checkpoints: readonly CheckpointData[],
  replacement: CheckpointData,
): CheckpointData[] {
  if (!isReviewPreparationReadyCheckpoint(replacement)) {
    throw new Error(`Checkpoint ${replacement.name} is not ready for review preparation`);
  }
  assertGoalCheckRows(replacement.goalCheck);
  if (checkpoints.some((checkpoint) => checkpoint.missionId !== replacement.missionId)) {
    throw new Error('Cannot record checkpoint evidence from another mission');
  }
  // Recording evidence for a planned checkpoint keeps what it was planned to
  // deliver unless the evidence supplies its own description.
  const planned = checkpoints.find((checkpoint) => checkpoint.name === replacement.name);
  const recorded = replacement.firstLine || !planned?.firstLine ? replacement : { ...replacement, firstLine: planned.firstLine };
  return byNumber([...checkpoints.filter((checkpoint) => checkpoint.name !== replacement.name), recorded]);
}

function byNumber(checkpoints: CheckpointData[]): CheckpointData[] {
  return checkpoints.sort((left, right) => Number(left.name.slice(3)) - Number(right.name.slice(3)));
}

/**
 * Plan a checkpoint: its name and what it delivers, with no evidence yet.
 *
 * A checkpoint is planned at draft and evidenced during execution, and both
 * are the same `CheckpointData`: evidence recorded under the planned name
 * replaces it in place. The planned checkpoints without Goal Check rows are
 * where a relaunched agent resumes.
 */
export function planCheckpoint(
  checkpoints: readonly CheckpointData[],
  planned: { readonly missionId: CheckpointData['missionId']; readonly name: string; readonly description: string },
): CheckpointData[] {
  if (!isCheckpointName(planned.name)) { throw new Error(`Checkpoint name must look like CP-1: ${planned.name}`); }
  const description = planned.description.trim();
  if (!description || description.length > 512) { throw new Error('Checkpoint description must be non-empty and at most 512 characters'); }
  if (checkpoints.some((checkpoint) => checkpoint.name === planned.name)) { throw new Error(`Checkpoint ${planned.name} is already planned`); }
  return byNumber([...checkpoints, { missionId: planned.missionId, name: planned.name, firstLine: description, goalCheck: [], nextActionText: '' }]);
}

/**
 * Planned and not yet evidenced: no Goal Check rows and no checkpoint document.
 * A document read from a mission drafted before recorded checkpoints is real
 * progress even when its table did not parse, so it is never "only planned".
 */
export function isPlannedCheckpoint(checkpoint: CheckpointData): boolean {
  return checkpoint.goalCheck.length === 0 && !checkpoint.rawFilename;
}

/** The most recent checkpoint that is progress rather than only a plan. */
export function latestEvidencedCheckpoint(checkpoints: readonly CheckpointData[]): CheckpointData | null {
  return [...checkpoints].reverse().find((checkpoint) => !isPlannedCheckpoint(checkpoint)) ?? null;
}

/**
 * Success-criterion identities with no evidence row in any recorded checkpoint.
 * A row covers the criterion whose identity its `criterion` field equals, so
 * repeated rows for one criterion do not count as coverage for another: coverage
 * is the union of the identities the rows name, not a sum of row counts. Returns
 * the uncovered identities in `requiredCriteria` order; empty when every required
 * criterion is covered. Because coverage is the union across every recorded
 * checkpoint, a repair checkpoint that carries only its affected criteria does
 * not read as a shortfall while earlier evidence for the others is retained.
 */
export function uncoveredCriteria(
  checkpoints: readonly { readonly goalCheck: readonly GoalCheckRow[] }[],
  requiredCriteria: readonly string[],
  identities?: readonly string[],
): readonly string[] {
  const covered = new Set<string>();
  for (const checkpoint of checkpoints) {
    for (const row of checkpoint.goalCheck) {
      if (typeof row.criterion === 'string' && row.criterion.length > 0) {
        covered.add(identities ? row.criterionId ?? '' : row.criterion);
      }
    }
  }
  return requiredCriteria.filter((criterion, index) => !covered.has(identities?.[index] ?? criterion));
}

/**
 * When re-recording a checkpoint, retain prior rows for criteria the new record
 * does not touch so a repair records only its affected criteria without rewriting
 * the whole Goal Check table. New rows take precedence for a criterion they share
 * with earlier evidence; criteria introduced by the new record are appended.
 */
export function retainPriorGoalCheckRows(
  priorRows: readonly GoalCheckRow[],
  newRows: readonly GoalCheckRow[],
): GoalCheckRow[] {
  if (priorRows.length === 0) {
    return [...newRows];
  }
  const priorByCriterion = new Map(priorRows.map((row) => [row.criterionId ?? row.criterion, row] as const));
  // New rows overwrite a shared criterion in place and append criteria the
  // earlier evidence did not cover, preserving order. A prior row without a
  // criterion identity (legacy or carried) still matches by exact text.
  for (const row of newRows) {
    const key = row.criterionId ?? row.criterion;
    const textMatch = priorRows.find((prior) => prior.criterion === row.criterion);
    priorByCriterion.set(priorByCriterion.has(key) || !textMatch ? key : textMatch.criterionId ?? textMatch.criterion, row);
  }
  return [...priorByCriterion.values()];
}

/**
 * Rows a newly opened repair incident starts from: every row of the
 * highest-numbered evidence-bearing checkpoint that is not a repair or is a
 * verified one, each naming that checkpoint as its source. Empty plans and
 * unverified repairs are skipped; empty when no checkpoint qualifies.
 */
export function carriedGoalCheckRows(checkpoints: readonly CheckpointData[]): GoalCheckRow[] {
  const source = byNumber(checkpoints.filter((checkpoint) => checkpoint.goalCheck.length > 0
    && (!checkpoint.repair || checkpoint.repair.verified))).at(-1);
  return source ? source.goalCheck.map((row) => ({ ...row, carriedFrom: source.name })) : [];
}

/** Rows recorded for the checkpoint itself rather than carried from an earlier one. */
export function freshGoalCheckRows(rows: readonly GoalCheckRow[]): readonly GoalCheckRow[] {
  return rows.filter((row) => row.carriedFrom === undefined);
}

/**
 * Success-criterion identities with no evidence row in any recorded checkpoint.
 * ReviewPreparation requires every completed criterion to be named by a row across the
 * recorded checkpoints; empty when all are covered. A row covers the criterion
 * whose identity its `criterion` field equals, so a repair row for one criterion
 * does not count as evidence for another.
 */
export function uncoveredCompletedCriteria(
  checkpoints: readonly { readonly goalCheck: readonly GoalCheckRow[] }[],
  successCriteria: readonly string[],
  completedSuccessCriteria: readonly number[],
  identities?: readonly string[],
): readonly string[] {
  const completed = successCriteria.filter((_, index) => completedSuccessCriteria.includes(index));
  return uncoveredCriteria(checkpoints, completed, identities?.filter((_, index) => completedSuccessCriteria.includes(index)));
}

/** Reject blank Goal Check text before it can reach persistence. */
export function assertGoalCheckRows(rows: readonly GoalCheckRow[]): void {
  for (const row of rows) {
    if (row.criterion.trim().length === 0) { throw new Error('Checkpoint goal criterion must not be empty'); }
    if (row.evidence.trim().length === 0) { throw new Error('Checkpoint goal evidence must not be empty'); }
  }
}

interface ChangedIntegrationRepair {
  readonly approvedAt: string;
  readonly revision: string;
}

export interface RepairEvidenceObligation {
  readonly round: number;
  readonly affected: readonly string[];
  readonly gate?: string;
  readonly integrationIncident?: {
    readonly round: number;
    readonly withdrawnAt: string;
    readonly changedRepair?: ChangedIntegrationRepair;
  };
}

/** Return the affected criteria missing fresh proof, or `['(any)']` when the
 * repair names no specific criterion and recorded no fresh rows.
 */
export function staleRepairCriteria(checkpoints: readonly CheckpointData[], repair: RepairEvidenceObligation): readonly string[] {
  const fresh = new Set<string>();
  for (const checkpoint of checkpoints) {
    for (const row of checkpoint.goalCheck) {
      if (row.recordedRound === repair.round || incidentEvidenceIsFresh(checkpoint, row, repair)) { fresh.add(row.criterion); }
    }
  }
  if (repair.affected.length === 0) { return fresh.size > 0 ? [] : ['(any)']; }
  return repair.affected.filter((criterion) => !fresh.has(criterion));
}

/** Repair evidence can precede the withdrawal that opens its review round. */
function incidentEvidenceIsFresh(checkpoint: CheckpointData, row: GoalCheckRow, repair: RepairEvidenceObligation): boolean {
  const incident = repair.integrationIncident;
  const record = checkpoint.recording;
  const proofState = checkpoint.repair;
  if (!incident || !record || !proofState?.evidenceRecorded || proofState.blocker
    || row.recordedRound !== incident.round || row.carriedFrom !== undefined
    || !repair.gate || !repairGateMatches(proofState, repair.gate)) { return false; }
  const recordedAt = Date.parse(record.recordedAt);
  const withdrawnAt = Date.parse(incident.withdrawnAt);
  if (policyRepairEvidenceMatches(proofState.testsAction, incident, recordedAt, withdrawnAt)) { return true; }
  if (!proofState.verified) { return false; }
  if (recordedAt >= withdrawnAt) { return true; }
  return incident.changedRepair !== undefined && record.recordedRound === incident.round
    && matchesRepairReceipt(checkpoint, incident.changedRepair, repair.gate, recordedAt, withdrawnAt);
}

function policyRepairEvidenceMatches(testsAction: NonNullable<CheckpointData['repair']>['testsAction'],
  incident: NonNullable<RepairEvidenceObligation['integrationIncident']>, recordedAt: number, withdrawnAt: number): boolean {
  const changed = incident.changedRepair;
  return Boolean(testsAction?.completedAt && (recordedAt >= withdrawnAt
    || (changed && changed.revision === testsAction.repairedRevision && recordedAt >= Date.parse(changed.approvedAt))));
}

function repairGateMatches(repair: NonNullable<CheckpointData['repair']>, gate: string): boolean {
  return repair.command === gate || (repair.testsAction ? repair.gateKey === gate : repair.authorizedGates.includes(gate));
}

function matchesRepairReceipt(checkpoint: CheckpointData, changed: ChangedIntegrationRepair, gate: string,
  recordedAt: number, withdrawnAt: number): boolean {
  // A live integration repair records and verifies its evidence before withdrawing the
  // approval. Only the exact receipt on the successor's revision bridges those rounds.
  const exact = verifiedRepairReceipt(checkpoint);
  return Boolean(exact && exact.command === gate
    && exact.executionRevision === changed.revision
    && exact.verifiedOccurrence.failureRevision
    && exact.executionRevision !== exact.verifiedOccurrence.failureRevision
    && recordedAt >= Date.parse(changed.approvedAt)
    && recordedAt <= Date.parse(exact.execution.startedAt)
    && Date.parse(exact.execution.completedAt) <= withdrawnAt);
}

/** Immutable evidence record; null metadata identifies migrated legacy evidence. */
export interface CheckpointVersion {
  readonly version: number;
  readonly checkpoint: CheckpointData;
  readonly recordedAt: string | null;
  readonly recordedRound: number | null;
  readonly missionRevision: number | null;
}

/** Exact latest checkpoint view and immutable version references at round start. */
export interface ReviewCheckpointState {
  readonly round: number;
  readonly versions: readonly number[];
  /** Null for boundaries captured before criterion identity was available. */
  readonly successCriteria?: readonly SuccessCriterion[] | null;
  readonly uncoveredCriterionIds?: readonly string[] | null;
  readonly checkpoints: readonly CheckpointData[];
}

/** Bind a review boundary to its latest checkpoint view and retained records. */
export function captureReviewCheckpointState(
  round: number,
  checkpoints: readonly CheckpointData[],
  history: readonly CheckpointVersion[],
  successCriteria: readonly SuccessCriterion[] = [],
): ReviewCheckpointState {
  const uncovered = uncoveredCriteria(checkpoints, successCriteria.map(item => item.text), successCriteria.map(item => item.id));
  return { round, checkpoints, successCriteria, uncoveredCriterionIds: successCriteria.filter(item => uncovered.includes(item.text)).map(item => item.id), versions: checkpoints.flatMap(checkpoint => {
    const current = history.findLast(item => item.checkpoint.name === checkpoint.name);
    return current ? [current.version] : [];
  }) };
}

/** Planned or incident evidence still owed; shared by review preparation and readiness. */
export function missingCheckpointEvidence(checkpoints: readonly CheckpointData[], gates?: readonly string[], criteria?: readonly string[]): readonly CheckpointData[] {
  return checkpoints.filter(cp => !cp.goalCheck.length
    || (cp.repair && !cp.repair.evidenceRecorded && !isExplicitlyCovered(cp, checkpoints, gates, criteria)));
}
