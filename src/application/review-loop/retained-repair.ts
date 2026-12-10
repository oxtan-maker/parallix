import { missionId, type Mission } from '../../domain/mission.js';
import type { ReviewLoopPorts, ReviewLoopRequest } from '../ports/review-round.js';
import { rebound, causeText, DEFAULT_REBOUND_ATTEMPTS } from '../rebound-kernel.js';
import { repairContractFailure } from '../repair-checkpoint-service.js';
import { effectiveRepairObligations, repairCoverageCandidates, type CoveredRepairOccurrence } from '../../domain/repair-coverage.js';
import { transitionReviewRepair } from '../review-repair-lifecycle.js';
import { failureOccurrence, isRetainedGateRepair } from '../rebound-checkpoints.js';
import { DECLARED_GATES_RETURN_STAGE } from '../../domain/board-event.js';
import { recoveryEvidenceId, type RecoveryEvidenceRef } from '../recovery-evidence-types.js';
import type { RetainedRepairCheckpoint } from '../ports/repair-checkpoint.js';
import type { CheckpointData } from '../../domain/checkpoint.js';

/** Gate checkpoints alone own retained process output; workflow repairs do not. */
export function pendingRetainedRepair(mission: Mission, worktree?: string) {
  return effectiveRepairObligations(mission.checkpoints, mission.declaredGates, mission.successCriteria, worktree)
    .findLast(cp => !cp.repair!.testsAction && isRetainedGateRepair(cp.repair!.command));
}

/** Continuation is recovery until the original check and checkpoint are verified. */
export async function resumeRetainedRepair(request: ReviewLoopRequest, mission: Mission, implementer: string, ports: ReviewLoopPorts, reviewer?: string): Promise<boolean> {
  const checkpoint = pendingRetainedRepair(mission, ports.worktree)!;
  try {
    const contractFailure = repairContractFailure(mission.checkpoints, mission.declaredGates, mission.successCriteria);
    if (contractFailure) { throw new Error(contractFailure); }
    const { command, incidentId, gateKey, occurrence } = checkpoint.repair!;
    const selected = { name: checkpoint.name, command, incidentId, gateKey, occurrence };
    const retained = ports.retainedRepair;
    if (!retained) { throw new Error('Retained repair evidence port is unavailable'); }
    const { evidence, stdout, stderr } = await readRetainedRepairFailure(checkpoint, mission, ports.worktree, retained.read);
    if (request.dryRun) {
      ports.output.log(`Retained repair: ${command}\nWorking directory: ${evidence.cwd}\nstdout: ${evidence.stdoutPath}\nstderr: ${evidence.stderrPath}`);
      return false;
    }
    const retainedSiblings = await readMatchingSiblings(retained, command, ports.worktree,
      repairCoverageCandidates(mission, checkpoint, ports.worktree));
    const result = await rebound({ kind: 'gate-failure', area: 'retained verification', command,
      failureReason: evidence.failureReason, signal: evidence.signal, exitCode: evidence.exitCode, stdout, stderr }, {
      slug: request.slug, worktree: ports.worktree, implementer,
      returnStage: DECLARED_GATES_RETURN_STAGE,
      retainedFailure: evidence, repairIncidentId: incidentId, repairCheckpoints: retained.checkpoints,
      retainedCheckpoint: selected, retainedSiblings,
      maxAttempts: request.reboundsPerRound !== undefined && request.reboundsPerRound >= 0
        ? Math.min(DEFAULT_REBOUND_ATTEMPTS, request.reboundsPerRound) : DEFAULT_REBOUND_ATTEMPTS,
      readHead: () => ports.preReview.head(),
      verify: async () => {
        const current = await ports.missionStore!.load(missionId(request.slug));
        if (current.kind !== 'found') { throw new Error('Repair authority is unavailable before verification'); }
        const failure = repairContractFailure(current.mission.checkpoints, current.mission.declaredGates, current.mission.successCriteria);
        if (failure) { throw new Error(failure); }
        return await retained.verify(command, evidence.cwd);
      },
      transitionToImplementer: async (_missionSlug, returnStage) => {
        if (ports.missionStore) { await transitionReviewRepair(request.slug,
          { destination: 'active', sourceStage: returnStage }, implementer, ports.missionStore, ports.lifecycle); }
      },
      startAgent: async (_step, options) => await ports.agents.launch({ role: 'implementer', agent: options.agent as string,
        exclude: [reviewer], recovery: { prompt: options.prompt as (_agent: string) => string, sessionPolicy: options.sessionPolicy } }),
      log: message => ports.output.log(message), error: message => ports.output.error(message),
    });
    if (result.outcome !== 'fixed') { ports.output.exit(1); return false; }
    return true;
  } catch (cause) {
    const reason = `Retained verification repair failed for ${checkpoint?.name ?? request.slug}: ${causeText(cause)}`;
    ports.output.error(reason);
    if (!request.dryRun) { await ports.output.onAutonomousStop?.(reason); }
    ports.output.exit(1);
    return false;
  }
}

export async function readRetainedRepairFailure(checkpoint: CheckpointData, mission: Mission, worktree: string,
  read?: NonNullable<ReviewLoopPorts['retainedRepair']>['read']) {
  if (!read) { throw new Error('Retained repair evidence port is unavailable'); }
  const { command, occurrence } = checkpoint.repair!;
  const claimed = occurrence ? [] : mission.checkpoints.flatMap(({ repair }) =>
    repair?.occurrence ? [repair.occurrence.failureEvidenceId] : []);
  const capture = await read(command, occurrence?.failureEvidenceId, claimed);
  assertRetainedFailure({ name: checkpoint.name, command, occurrence }, worktree, capture.evidence);
  if (claimed.includes(recoveryEvidenceId(capture.evidence))) {
    throw new Error('Legacy repair has no unclaimed original capture');
  }
  return capture;
}

async function readMatchingSiblings(retained: NonNullable<ReviewLoopPorts['retainedRepair']>, command: string, worktree: string,
  siblings: readonly CoveredRepairOccurrence[]) {
  const matched: CoveredRepairOccurrence[] = [];
  for (const occurrence of siblings) {
    try {
      const { evidence } = await retained.read(command, occurrence.failureEvidenceId);
      assertRetainedFailure({ name: occurrence.checkpoint, command, occurrence }, worktree, evidence);
      matched.push(occurrence);
    } catch { /* Leave this obligation for its own recovery entry. */ }
  }
  return matched;
}

function assertRetainedFailure({ command, name, occurrence }: Pick<RetainedRepairCheckpoint, 'command' | 'name' | 'occurrence'>,
  worktree: string, evidence: RecoveryEvidenceRef): void {
  const captured = failureOccurrence(command, worktree, evidence);
  if (!captured.worktree) {
    throw new Error('Retained failure does not match the authorized command and working directory or is incomplete');
  }
  if (occurrence && (captured.worktree !== occurrence.worktree || captured.failureRevision !== occurrence.failureRevision
    || captured.failureEvidenceId !== occurrence.failureEvidenceId)) {
    throw new Error(`Retained failure does not match the selected occurrence of ${name}`);
  }
}
