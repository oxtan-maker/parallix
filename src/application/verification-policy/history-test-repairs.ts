import { freshGoalCheckRows, type CheckpointData } from '../../domain/checkpoint.js';
import { isPolicyTestsRepair, isRetainedGateRepair, policyTestsEvidencePredatesExecution, policyTestsRepairOccurrence,
  verifiedPolicyTestsReceipt, type PolicyTestsRepairScope } from '../../domain/repair-coverage.js';
import { INTEGRATION_GATES_RETURN_STAGE, parseWorkflowReturnIdentity } from '../../domain/board-event.js';
import type { GateEvidenceScope, IntegrationGateEvidence } from '../ports/gate-evidence.js';
import type { OperationalHistoryEntry } from '../ports/operation-history.js';
import type { ChangeIdentityPort } from '../approval-coverage.js';
import { instant, reject } from './history-replay-errors.js';
import { hasSameRevisionIdentity } from './history-revision-identity.js';

export type LegacyTestRepair = { readonly occurrence: string; readonly gates: ReadonlySet<string>; readonly at: number; readonly complete: boolean };

function repairGates(checkpoints: readonly CheckpointData[]): Map<string, Set<string>> {
  const gates = new Map<string, Set<string>>();
  for (const checkpoint of checkpoints) {
    const repair = checkpoint.repair;
    if (!repair || repair.testsAction || !isRetainedGateRepair(repair.command)) { continue; }
    if (!repair.gateKey) { continue; }
    const incidentGates = gates.get(repair.incidentId) ?? new Set<string>();
    incidentGates.add(repair.gateKey);
    gates.set(repair.incidentId, incidentGates);
  }
  return gates;
}
export function legacyTestRepairs(rows: readonly OperationalHistoryEntry[], checkpoints: readonly CheckpointData[],
  scope: GateEvidenceScope | undefined): LegacyTestRepair[] {
  const owned = checkpoints.filter(cp => !scope || cp.missionId === scope.missionId);
  const gates = repairGates(owned);
  const repairs = new Map<string, LegacyTestRepair>();
  for (const row of rows) {
    const event = readLegacyRepairEvent(row, scope);
    if (!event) { continue; }
    const matches = gates.get(event.occurrence);
    if (!matches || ambiguousLegacyRepair(owned, event.occurrence, event.scoped)) { continue; }
    const prior = repairs.get(event.occurrence);
    if (prior && event.at < prior.at) { reject('contradiction', 'repair attempts disagree'); }
    if (!prior || !prior.complete && event.complete) { repairs.set(event.occurrence, { ...event, gates: matches }); }
  }
  return [...repairs.values()];
}

function readLegacyRepairEvent(row: OperationalHistoryEntry, scope: GateEvidenceScope | undefined) {
  let value: Record<string, unknown> | null;
  try { value = JSON.parse(row.eventData) as Record<string, unknown> | null; }
  catch { return reject('invalid', 'a repair record is malformed'); }
  if (!value) { return reject('invalid', 'a repair record is malformed'); }
  if (scope && !sameRepairScope(value, scope)) { return null; }
  if (typeof value.occurrenceId !== 'string' || typeof value.reasonKind !== 'string'
    || !['pass', 'rescue', 'advance', 'escalate'].includes(String(value.outcome))) {
    return reject('invalid', 'a repair record is incomplete');
  }
  if (value.reasonKind !== 'gate-failure') { return null; }
  const returned = parseWorkflowReturnIdentity(value.returnIdentity);
  if (value.returnIdentity !== undefined && returned?.stage !== INTEGRATION_GATES_RETURN_STAGE) { return null; }
  const at = instant(row.createdAt, 'repair record');
  return { occurrence: value.occurrenceId, at, scoped: returned !== undefined,
    complete: value.outcome === 'pass' || value.outcome === 'rescue' };
}

function sameRepairScope(value: Record<string, unknown>, scope: GateEvidenceScope): boolean {
  return (value.repositoryId === undefined || value.repositoryId === scope.repositoryId)
    && (value.missionId === undefined || value.missionId === scope.missionId);
}

function ambiguousLegacyRepair(checkpoints: readonly CheckpointData[], id: string, scoped: boolean): boolean {
  return checkpoints.some(({ repair }) => repair?.incidentId === id && (repair.testsAction
    || !scoped && !repair.gateKey && isRetainedGateRepair(repair.command)));
}

export interface PolicyTestRepair {
  readonly id: string;
  readonly revision: string;
  readonly evidenceAt: number | undefined;
  readonly completedAt: number | undefined;
  readonly receiptIds: readonly string[];
}

/** A later executor verdict can be observed while reconciliation still owes the checkpoint receipt. */
export function blocksPassingTestsReceipt(receipt: IntegrationGateEvidence['receipt'] | undefined,
  unpaid: readonly CheckpointData[], repairs: readonly PolicyTestRepair[], identity?: ChangeIdentityPort,
  target?: string, source?: string): boolean {
  if (!receipt?.passed) { return false; }
  return unpaid.some(cp => !receiptFollowsTestRepairHandoff(cp,
    repairs.find(repair => repair.id === cp.repair!.incidentId), receipt,
    (repaired, tested) => hasSameRevisionIdentity(repaired, tested, target, identity, source)));
}

function receiptFollowsTestRepairHandoff(checkpoint: CheckpointData, repair: PolicyTestRepair | undefined,
  receipt: NonNullable<IntegrationGateEvidence['receipt']>, coversRepair: (_repaired: string, _tested: string) => boolean): boolean {
  const { testsAction, command, gateKey, blocker, evidenceRecorded } = checkpoint.repair!;
  const repaired = testsAction?.repairedRevision;
  if (repair?.completedAt === undefined || repair.id === receipt.id || !repaired
    || blocker || !evidenceRecorded || !freshGoalCheckRows(checkpoint.goalCheck).length) { return false; }
  return receiptFollowsHandoffTime(checkpoint, receipt, repair.completedAt)
    && receipt.gates?.some(gate => gate.key === gateKey && gate.command === command) === true
    && coversRepair(repaired, receipt.revision);
}

function receiptFollowsHandoffTime(checkpoint: CheckpointData, { startedAt = '', observedAt }: NonNullable<IntegrationGateEvidence['receipt']>,
  completedAt: number): boolean {
  const started = Date.parse(startedAt);
  const observed = Date.parse(observedAt);
  return started >= completedAt && observed >= started && observed > completedAt
    && policyTestsEvidencePredatesExecution(checkpoint, startedAt);
}

/** Tests checkpoints explicitly name the failed executor run, including across a changed checkout. */
export function readPolicyTestRepairs(checkpoints: readonly CheckpointData[], scope: PolicyTestsRepairScope): PolicyTestRepair[] {
  const owned = checkpoints.filter(cp => isPolicyTestsRepair(cp, scope));
  return [...Map.groupBy(owned, cp => cp.repair!.incidentId)].flatMap(([id, gates]) => {
    const occurrence = policyTestsRepairOccurrence(gates[0], { ...scope, runId: id });
    if (!occurrence || new Set(gates.map(cp => cp.repair!.gateKey)).size !== gates.length
      || !gates.every(cp => policyTestsRepairOccurrence(cp, { missionId: scope.missionId, runId: id,
        worktree: occurrence.worktree, failureRevision: occurrence.failureRevision }))) { return []; }
    const receipts = gates.map(verifiedPolicyTestsReceipt);
    const closures = gates.map((gate, index) => {
      const { repairedRevision, completedAt } = gate.repair!.testsAction!;
      return Date.parse((repairedRevision ? completedAt : receipts[index]?.execution.startedAt) ?? '');
    });
    const recorded = gates.map(gate => Date.parse(gate.recording?.recordedAt ?? '')).filter(Number.isFinite);
    return [{ id, revision: occurrence.failureRevision,
      evidenceAt: recorded.length ? Math.min(...recorded) : undefined,
      completedAt: closures.every(Number.isFinite) ? Math.max(...closures) : undefined,
      receiptIds: receipts.flatMap(receipt => receipt ? [receipt.execution.id] : []),
    }];
  });
}
