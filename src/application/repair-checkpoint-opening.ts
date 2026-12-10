import type { OpenRepairCheckpoint, RetainedRepairCheckpoint } from './ports/repair-checkpoint.js';
import { carriedGoalCheckRows, type CheckpointData } from '../domain/checkpoint.js';
import type { Mission } from '../domain/mission.js';
import type { RepairOccurrence } from '../domain/repair-coverage.js';

export function priorRepairCheckpoint(checkpoints: readonly CheckpointData[], request: OpenRepairCheckpoint): CheckpointData | undefined {
  const { retained } = request;
  if (retained) {
    const checkpoint = checkpoints.find(cp => cp.name === retained.name);
    assertRetainedRepair(checkpoint, retained);
    if (request.command !== retained.command || request.incidentId !== retained.incidentId || request.gateKey !== retained.gateKey
      || (checkpoint.repair?.occurrence && !sameFailureOccurrence(checkpoint, request))) {
      throw new Error(`Retained failure does not match the selected occurrence of ${retained.name}`);
    }
    if (!retained.occurrence && request.failureEvidenceId && checkpoints.some(cp => cp !== checkpoint
      && cp.repair?.occurrence?.failureEvidenceId === request.failureEvidenceId)) {
      throw new Error(`Retained capture ${request.failureEvidenceId} is already claimed by another repair checkpoint`);
    }
    return checkpoint;
  }
  return checkpoints.find(cp => cp.repair?.incidentId === request.incidentId && cp.repair?.gateKey === request.gateKey);
}

export function assertRetainedRepair(checkpoint: CheckpointData | undefined, retained: RetainedRepairCheckpoint): asserts checkpoint is CheckpointData {
  const repair = checkpoint?.repair;
  const expected = retained.occurrence;
  if (!checkpoint || !repair || checkpoint.name !== retained.name || repair.verified || repair.blocker
    || repair.incidentId !== retained.incidentId || repair.gateKey !== retained.gateKey || repair.command !== retained.command
    || (expected && (repair.occurrence?.openedMissionRevision !== expected.openedMissionRevision
      || !sameFailureOccurrence(checkpoint, { ...expected, command: retained.command })))) {
    throw new Error(`Selected retained repair ${retained.name} changed during recovery`);
  }
}

export function assertRepairCheckpointOpenAuthority(mission: Mission, checkpoints: readonly CheckpointData[],
  prior: CheckpointData | undefined): void {
  if (checkpoints.some(cp => cp.repair?.blocker)) { throw new Error('Invalid locked contract awaits operator decision'); }
  const repair = prior?.repair;
  if (repair && (JSON.stringify(repair.authorizedGates) !== JSON.stringify(mission.declaredGates ?? [])
    || JSON.stringify(repair.authorizedCriteria) !== JSON.stringify(mission.successCriteria ?? []))) {
    throw new Error('Authorized required checks changed during repair; operator decision required');
  }
}

export function nextRepairCheckpointName(checkpoints: readonly CheckpointData[]): string {
  const number = Math.max(0, ...checkpoints.map(cp => Number(cp.name.slice(3)))) + 1;
  return `CP-${number}`;
}

export function openRepairCheckpoint(mission: Mission, version: number, checkpoints: readonly CheckpointData[],
  request: OpenRepairCheckpoint, prior: CheckpointData | undefined, name: string): CheckpointData {
  const { recording, occurrence } = reusableRepairHistory(prior, request);
  return {
    missionId: mission.id,
    name,
    firstLine: `Repair incident ${request.incidentId}${request.gateKey ? ` gate ${request.gateKey}` : ''}: ${request.command}`,
    // Reopening keeps its rows and provenance; a new incident carries accepted coverage.
    goalCheck: prior?.goalCheck ?? carriedGoalCheckRows(checkpoints),
    nextActionText: 'Record authorized repair evidence, complete remaining checkpoints and rerun the authorized required check.',
    // The identical occurrence keeps the evidence recorded for it; the exact verifier still owns certification.
    ...(recording ? { recording } : {}),
    repair: openRepairRow(request, mission, prior?.repair, occurrence ?? newFailureOccurrence(request, version + 1),
      Boolean(recording && prior?.repair?.evidenceRecorded)),
  };
}

function reusableRepairHistory(prior: CheckpointData | undefined, request: OpenRepairCheckpoint) {
  if (!prior?.repair || prior.repair.verified || !sameFailureOccurrence(prior, request)) { return {}; }
  if (prior.repair.attempt === request.attempt) {
    return { occurrence: prior.repair.occurrence, recording: prior.recording };
  }
  // Retained review retries spend a new attempt on the selected failure occurrence.
  return request.retained ? { occurrence: prior.repair.occurrence } : {};
}

/** Match the original failure independently of attempt use or settlement. */
export function sameFailureOccurrence(prior: CheckpointData, request: Pick<OpenRepairCheckpoint, 'command' | 'worktree' | 'failureRevision' | 'failureEvidenceId'>): boolean {
  const repair = prior.repair;
  const own = repair?.occurrence;
  return Boolean(repair && own && repair.command === request.command
    && request.worktree && request.failureEvidenceId
    && own.worktree === request.worktree && own.failureRevision === request.failureRevision
    && own.failureEvidenceId === request.failureEvidenceId);
}

function openRepairRow(request: OpenRepairCheckpoint, mission: Mission, prior: CheckpointData['repair'],
  occurrence: RepairOccurrence | undefined, evidenceRecorded: boolean): NonNullable<CheckpointData['repair']> {
  const priorUsed = prior?.attemptsUsed;
  const attemptsUsed = request.attempt === 1
    ? 0
    : typeof priorUsed === 'number' && Number.isInteger(priorUsed) && priorUsed >= 0 ? priorUsed : 0;
  return {
    ...prior, incidentId: request.incidentId, ...(request.gateKey ? { gateKey: request.gateKey } : {}),
    command: request.command,
    authorizedGates: mission.declaredGates ?? [], authorizedCriteria: mission.successCriteria ?? [],
    attempt: request.attempt, attemptsUsed, evidenceRecorded, verified: false,
    ...(request.maxAttempts === undefined ? {} : { maxAttempts: request.maxAttempts }),
    occurrence,
  };
}

function newFailureOccurrence(request: OpenRepairCheckpoint, openedMissionRevision: number) {
  if (!request.worktree || !request.failureEvidenceId
    || (!request.failureRevision && !(request.retained && request.failureRevision === null))) { return undefined; }
  return { openedMissionRevision, worktree: request.worktree, failureRevision: request.failureRevision, failureEvidenceId: request.failureEvidenceId };
}
