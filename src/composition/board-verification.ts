import type { BoardProjectionCompositionDeps } from './board-projection.js';
import type { MissionId } from '../domain/mission.js';
import { processLivenessProbe } from '../adapters/process/process-liveness.js';
import { VerificationReadSnapshot } from '../adapters/verification/verification-read-snapshot.js';
import { SqliteIntegrationValidationReader } from '../adapters/sqlite/integration-validation-reader.js';
import { VerificationGateEvidenceReader } from '../adapters/verification/gate-evidence-reader.js';
import { VerificationGateObserver } from '../application/projections/gate-observation.js';
import { createBoardPolicyPreview } from './review-start-observation.js';

/** Gate evidence, candidate tests and policy history describe one read-only board build. */
export function createBoardVerification(deps: BoardProjectionCompositionDeps,
  resolveWorktree: (_id: MissionId) => string | null, headForWorktree: (_path: string) => string | null) {
  let snapshot: VerificationReadSnapshot | undefined;
  const validations = deps.database ? new SqliteIntegrationValidationReader(deps.database) : null;
  const reader = deps.gateEvidence ?? new VerificationGateEvidenceReader({
    gitRunner: deps.gitFn ?? undefined,
    configuration: deps.configuration,
    resolveWorktree,
    integrationValidation: validations ? mission => validations.read(mission) : null,
    isProcessAlive: processLivenessProbe,
  });
  return {
    gates: new VerificationGateObserver(reader),
    policyPreview: createBoardPolicyPreview(deps, resolveWorktree, headForWorktree, () => snapshot),
    beginRead() {
      snapshot = new VerificationReadSnapshot(deps.gitFn ?? undefined);
      if (reader instanceof VerificationGateEvidenceReader) { reader.beginRead(snapshot); }
      else { reader.beginRead?.(); }
    },
  };
}
