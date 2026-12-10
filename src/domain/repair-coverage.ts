import { freshGoalCheckRows, type CheckpointData } from './checkpoint.js';
import type { Mission } from './mission.js';

export const NON_GATE_REPAIR_COMMANDS = {
  'rebase-conflict': 'rebase-conflict',
  'review-preparation-verification': 'review-preparation',
  'hook-failure': 'hook-failure',
  'artifact-incomplete': 'artifact-incomplete',
  'agent-timeout': 'agent-timeout',
} as const;

/** Workflow recovery labels are historical facts, not retained executable gates. */
export function isRetainedGateRepair(command: string): boolean {
  return !Object.values(NON_GATE_REPAIR_COMMANDS).includes(command as typeof NON_GATE_REPAIR_COMMANDS[keyof typeof NON_GATE_REPAIR_COMMANDS]);
}

/** A retained gate can resume only before review preparation has completed. */
export function retainedGateRepairIsActionable(mission: Pick<Mission, 'status' | 'reviewPreparationPending'>): boolean {
  return mission.status === 'active' || mission.status === 'review' && mission.reviewPreparationPending === true;
}

/** A failure occurrence, never reconstructed from checkpoint order or command equality. */
export interface RepairOccurrence {
  readonly openedMissionRevision: number;
  readonly worktree: string;
  /** Null only for retained legacy captures whose revision was never recorded. */
  readonly failureRevision: string | null;
  readonly failureEvidenceId: string;
}

export interface CoveredRepairOccurrence extends RepairOccurrence {
  readonly checkpoint: string;
  readonly incidentId: string;
  readonly attempt: number;
}

interface RepairReceiptBinding {
  readonly producer: 'harness-exact-check';
  readonly missionId: string;
  readonly worktree: string;
  readonly command: string;
  readonly authorizedGates: readonly string[];
  readonly authorizedCriteria: readonly string[];
  readonly executionRevision: string;
  readonly executionMissionRevision: number;
  readonly checkpointEvidenceRevision: number;
  readonly verifiedMissionRevision: number;
  readonly verifiedOccurrence: CoveredRepairOccurrence;
  readonly coveredOccurrences: readonly CoveredRepairOccurrence[];
}

interface PassingExecution {
  readonly id: string;
  readonly startedAt: string;
  readonly completedAt: string;
  readonly exitCode: 0;
}

/** Receipt produced by the harness around its exact verifier. */
export interface ExactSuccessCoverage extends RepairReceiptBinding {
  readonly execution: PassingExecution & { readonly producer: 'rebound-exact-verifier' };
}

/** A policy-selected gate run verifies only the checkpoint for its own gate. */
export interface PolicyTestsSuccessReceipt extends RepairReceiptBinding {
  readonly execution: PassingExecution & { readonly producer: 'policy-tests-gate-run'; readonly gateKey: string };
}

export interface RepairSuccessReceipt extends RepairReceiptBinding {
  readonly execution: ExactSuccessCoverage['execution'] | PolicyTestsSuccessReceipt['execution'];
}

export const sameRepairAuthority = (left: readonly string[], right: readonly string[]) =>
  JSON.stringify(left) === JSON.stringify(right);

export function repairOccurrence(checkpoint: CheckpointData): CoveredRepairOccurrence | undefined {
  const repair = checkpoint.repair;
  const occurrence = repair?.occurrence;
  if (!repair || !occurrence || !Number.isSafeInteger(occurrence.openedMissionRevision)
    || occurrence.openedMissionRevision < 1 || !occurrence.worktree
    || (occurrence.failureRevision !== null && !occurrence.failureRevision) || !occurrence.failureEvidenceId) { return undefined; }
  return { ...occurrence, checkpoint: checkpoint.name, incidentId: repair.incidentId, attempt: repair.attempt };
}

export function sameRepairOccurrence(left: CoveredRepairOccurrence, right: CoveredRepairOccurrence): boolean {
  return left.checkpoint === right.checkpoint && left.incidentId === right.incidentId && left.attempt === right.attempt
    && left.openedMissionRevision === right.openedMissionRevision && left.worktree === right.worktree
    && left.failureRevision === right.failureRevision && left.failureEvidenceId === right.failureEvidenceId;
}

export function policyTestsEvidencePredatesExecution(checkpoint: CheckpointData, startedAt: string): boolean {
  const recordedAt = Date.parse(checkpoint.recording?.recordedAt ?? '');
  const handedOffAt = checkpoint.repair?.testsAction?.completedAt;
  return Date.parse(startedAt) >= Math.max(recordedAt, handedOffAt === undefined ? recordedAt : Date.parse(handedOffAt));
}

export function validCheckpointExecution(execution: RepairSuccessReceipt['execution'], checkpoint: CheckpointData): boolean {
  const repair = checkpoint.repair!;
  const matchesAuthority = repair.testsAction
    ? execution?.producer === 'policy-tests-gate-run' && Boolean(policyTestsRepairOccurrence(checkpoint, { runId: repair.incidentId }))
      && execution.gateKey === repair.gateKey
      && execution.id !== repair.incidentId && policyTestsEvidencePredatesExecution(checkpoint, execution.startedAt)
    : execution?.producer === 'rebound-exact-verifier';
  return matchesAuthority && Boolean(execution.id) && execution.exitCode === 0
    && Number.isFinite(Date.parse(execution.startedAt)) && Number.isFinite(Date.parse(execution.completedAt))
    && Date.parse(execution.completedAt) >= Date.parse(execution.startedAt);
}

export function verifiedRepairReceipt(source: CheckpointData): ExactSuccessCoverage | undefined {
  const proof = source.repair?.exactSuccessCoverage;
  return proof && isExactSuccessCoverage(proof) && validReceipt(source, proof) ? proof : undefined;
}

export function verifiedPolicyTestsReceipt(source: CheckpointData): PolicyTestsSuccessReceipt | undefined {
  const proof = source.repair?.exactSuccessCoverage;
  return proof && isPolicyTestsSuccessReceipt(proof) && validReceipt(source, proof) ? proof : undefined;
}

export interface PolicyTestsRepairScope {
  readonly missionId?: string;
  readonly worktree?: string;
}

export function isPolicyTestsRepair(checkpoint: CheckpointData, scope: PolicyTestsRepairScope): boolean {
  return Boolean(checkpoint.repair?.testsAction
    && (scope.missionId === undefined || checkpoint.missionId === scope.missionId)
    && (scope.worktree === undefined || checkpoint.repair.occurrence?.worktree === scope.worktree));
}

/** An explicit policy receipt settles the repair in its own Mission checkout. */
export function isUnpaidPolicyTestsRepair(checkpoint: CheckpointData, scope: PolicyTestsRepairScope): boolean {
  return isPolicyTestsRepair(checkpoint, scope) && !verifiedPolicyTestsReceipt(checkpoint);
}

/** A checkpoint must name its failed executor run in both identity fields. */
export function policyTestsRepairOccurrence(checkpoint: CheckpointData, scope: PolicyTestsRepairScope & {
  readonly runId: string; readonly failureRevision?: string;
}): (CoveredRepairOccurrence & { readonly failureRevision: string }) | undefined {
  if (!isPolicyTestsRepair(checkpoint, scope) || !checkpoint.repair?.gateKey) { return undefined; }
  const occurrence = repairOccurrence(checkpoint);
  return occurrence?.incidentId === scope.runId && occurrence.failureEvidenceId === scope.runId
    && occurrence.failureRevision && (scope.failureRevision === undefined || occurrence.failureRevision === scope.failureRevision)
    ? { ...occurrence, failureRevision: occurrence.failureRevision } : undefined;
}

function isExactSuccessCoverage(proof: RepairSuccessReceipt): proof is ExactSuccessCoverage {
  return proof.execution?.producer === 'rebound-exact-verifier';
}

function isPolicyTestsSuccessReceipt(proof: RepairSuccessReceipt): proof is PolicyTestsSuccessReceipt {
  return proof.execution?.producer === 'policy-tests-gate-run';
}

/** Evidence and occurrence links must still describe the certified source. */
function validReceipt(source: CheckpointData, proof: RepairSuccessReceipt): boolean {
  const repair = source.repair;
  const own = repairOccurrence(source);
  if (!repair?.verified || repair.blocker || !repair.evidenceRecorded || !freshGoalCheckRows(source.goalCheck).length || !own) { return false; }
  return validCoverageLinks(source, proof, own)
    && sameRepairAuthority(proof.authorizedGates, repair.authorizedGates)
    && sameRepairAuthority(proof.authorizedCriteria, repair.authorizedCriteria);
}

function validCoverageLinks(source: CheckpointData, proof: RepairSuccessReceipt, own: CoveredRepairOccurrence): boolean {
  return proof.producer === 'harness-exact-check' && proof.missionId === source.missionId
    && proof.worktree === own.worktree && proof.command === source.repair!.command && Boolean(proof.executionRevision)
    && Boolean(proof.verifiedOccurrence) && sameRepairOccurrence(proof.verifiedOccurrence, own)
    && source.recording?.missionRevision === proof.checkpointEvidenceRevision
    && validCoverageRevisions(proof, own) && validCheckpointExecution(proof.execution, source)
    && (proof.execution.producer === 'rebound-exact-verifier' || proof.coveredOccurrences?.length === 0);
}

function validCoverageRevisions(proof: RepairSuccessReceipt, own: CoveredRepairOccurrence): boolean {
  return proof.checkpointEvidenceRevision >= own.openedMissionRevision
    && proof.executionMissionRevision >= proof.checkpointEvidenceRevision
    && proof.verifiedMissionRevision > proof.executionMissionRevision;
}

function compatibleCoverageAuthority(proof: ExactSuccessCoverage, target: CheckpointData,
  gates?: readonly string[], criteria?: readonly string[]): boolean {
  return sameRepairAuthority(proof.authorizedGates, target.repair!.authorizedGates)
    && sameRepairAuthority(proof.authorizedCriteria, target.repair!.authorizedCriteria)
    && (!gates || sameRepairAuthority(proof.authorizedGates, gates))
    && (!criteria || sameRepairAuthority(proof.authorizedCriteria, criteria));
}

/** Invalid or incomplete receipts supply no coverage. Blockers always remain visible. */
export function isExplicitlyCovered(checkpoint: CheckpointData, checkpoints: readonly CheckpointData[],
  gates?: readonly string[], criteria?: readonly string[], worktree?: string): boolean {
  const target = repairOccurrence(checkpoint);
  if (!target || checkpoint.repair?.blocker || (worktree && target.worktree !== worktree)) { return false; }
  return checkpoints.some(source => {
    const proof = verifiedRepairReceipt(source);
    if (!proof || checkpoint.repair?.testsAction || source.missionId !== checkpoint.missionId || proof.worktree !== target.worktree
      || proof.command !== checkpoint.repair?.command || !compatibleCoverageAuthority(proof, checkpoint, gates, criteria)) { return false; }
    return proof.coveredOccurrences?.some(item => sameRepairOccurrence(item, target)
      && item.openedMissionRevision <= proof.executionMissionRevision) ?? false;
  });
}

/** One selection rule for continuation, contract validation and evidence readiness. */
export function effectiveRepairObligations(checkpoints: readonly CheckpointData[], gates?: readonly string[],
  criteria?: readonly string[], worktree?: string): readonly CheckpointData[] {
  return checkpoints.filter(cp => cp.repair && !cp.repair.verified && !isExplicitlyCovered(cp, checkpoints, gates, criteria, worktree));
}

/** Open siblings the same exact command could cover under the current repair authority. */
export function repairCoverageCandidates(mission: Mission, source: CheckpointData, worktree: string): CoveredRepairOccurrence[] {
  if (!source.repair || source.repair.testsAction) { return []; }
  const { command, authorizedGates, authorizedCriteria } = source.repair;
  return effectiveRepairObligations(mission.checkpoints, mission.declaredGates, mission.successCriteria, worktree).flatMap(cp => {
    const repair = cp.repair!;
    if (cp.name === source.name || cp.missionId !== source.missionId || repair.testsAction || repair.command !== command
      || !sameRepairAuthority(repair.authorizedGates, authorizedGates)
      || !sameRepairAuthority(repair.authorizedCriteria, authorizedCriteria)) { return []; }
    const occurrence = repairOccurrence(cp);
    return occurrence?.worktree === worktree ? [occurrence] : [];
  });
}
