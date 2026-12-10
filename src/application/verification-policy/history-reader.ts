import type { WorkflowOperation } from '../../domain/workflow-operation.js';
import type { ChangeIdentityPort } from '../approval-coverage.js';
import type { MissionStore } from '../domain-ports.js';
import type { GateEvidenceReader, GateEvidenceScope } from '../ports/gate-evidence.js';
import type { LifecycleHistoryEntry } from '../ports/operation-history.js';
import { HUMAN_REVIEW_PASS_EVENT } from '../ports/verification-policy.js';
import type { ObservationDiagnostic } from '../projections/verification-diagnostic.js';
import { observedRebases } from '../projections/verification-observation-reader.js';
import type { OperationalHistoryService } from '../services/operational-history-service.js';
import { adaptVerificationHistory, type PolicyHistory } from './history-adapter.js';
import { REVIEW_START_DECISION_EVENT } from './review-start-decision.js';
import { REVIEW_START_OUTCOME_EVENT, settledTestsRuns } from './review-start-outcome.js';

export interface PolicyHistoryPorts {
  readonly store: Pick<MissionStore, 'load'>;
  readonly gates: Pick<GateEvidenceReader, 'readIntegrationGates'>;
  readonly history: Pick<OperationalHistoryService, 'loadAllByTypeForMission'>;
  readonly lifecycle: { findByMissionId(_missionId: string): Promise<readonly LifecycleHistoryEntry[]> };
  readonly operations: { all(): Promise<readonly WorkflowOperation[]> };
  readonly identity: ChangeIdentityPort & { beginRead?(): void };
  readonly targetBranch?: () => string;
  readonly worktree?: string;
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
    const unknowns = new Set<string>(), diagnostics: ObservationDiagnostic[] = [];
    observedRebases({ repositoryId: scope.repositoryId, history: rebaseRows, operations }, unknowns, diagnostics);
    const blocking = diagnostics.filter(item => item.code !== 'rebase-operation-id-missing');
    if (unknowns.size || blocking.length) {
      return { ok: false, failure: { kind: 'unmodelled-history', message: [...unknowns, ...blocking.map(item => item.message)].join('; ') } };
    }
    const review = loaded.mission.review ?? null;
    const testsRuns = settledTestsRuns(scope, testStarts, testOutcomes);
    return adaptVerificationHistory(review, gates, repairs, loaded.mission.checkpoints,
      { scope, worktree: ports.worktree, lifecycle, identity: ports.identity, testsRuns, humanPasses,
        targetBranch: testsRuns.length && !review?.rounds.length ? ports.targetBranch?.() : undefined });
  } catch { return { ok: false, failure: { kind: 'unavailable', message: 'verification history could not be read' } }; }
}
