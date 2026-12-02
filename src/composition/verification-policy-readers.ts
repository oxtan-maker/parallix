import type { MissionStore } from '../application/domain-ports.js';
import fs from 'node:fs';
import path from 'node:path';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { ReviewStartPolicyPorts } from '../application/ports/verification-policy.js';
import type { OperationalHistoryService } from '../application/services/operational-history-service.js';
import { readVerificationHistory, type PolicyHistoryPorts } from '../application/verification-policy/history-reader.js';
import { missionId } from '../domain/mission.js';
import type { RepositoryId } from '../domain/repository.js';
import { loadEffectiveConfig } from '../adapters/config/product-config.js';
import { createPolicyArtifactLoader } from '../adapters/config/verification-policy.js';
import { createGitChangeIdentity } from '../adapters/git/change-identity.js';
import { resolveMissionBaseBranch, snapshotWorktreeTopology } from '../adapters/git/worktree.js';
import { processLivenessProbe } from '../adapters/process/process-liveness.js';
import type { SqliteDatabaseAdapter } from '../adapters/sqlite/database-adapter.js';
import { SqliteIntegrationValidationReader } from '../adapters/sqlite/integration-validation-reader.js';
import { SqliteWorkflowOperationStore } from '../adapters/sqlite/workflow-operation-store.js';
import { VerificationGateEvidenceReader } from '../adapters/verification/gate-evidence-reader.js';
import { readCheckoutCurrency } from '../adapters/verification/verification-proof-inputs.js';
import { VerificationReadSnapshot } from '../adapters/verification/verification-read-snapshot.js';
import type { IntegrationGateEvidence } from '../application/ports/gate-evidence.js';

/** Existing authorities required by every verification-policy observation reader. */
export interface VerificationPolicyReaderServices {
  readonly db: SqliteDatabaseAdapter;
  readonly store: MissionStore;
  readonly history: OperationalHistoryService;
  readonly lifecycle: PolicyHistoryPorts['lifecycle'];
  readonly repositoryId: RepositoryId;
}

/** One active policy loader and history reader graph per checkout root. */
export function createVerificationPolicyReaders(
  rootDir: string,
  configuration: ParallixConfiguration,
  services: VerificationPolicyReaderServices,
  missionCheckout?: { readonly slug: string; readonly branch: string; readonly targetBranch: string },
): Pick<ReviewStartPolicyPorts, 'configuration' | 'loadPolicy' | 'identity'> & {
  readonly readHistoryFor: (_slug: string, _signal?: AbortSignal) => ReturnType<ReviewStartPolicyPorts['readHistory']>;
  readonly readIntegrationGatesFor: (_slug: string) => Promise<IntegrationGateEvidence>;
} {
  const policy = loadEffectiveConfig(rootDir).verificationPolicy;
  const identity = createGitChangeIdentity(rootDir, undefined, { snapshotBranchHeads: true });
  const operations = new SqliteWorkflowOperationStore(services.db, services.repositoryId);
  const gateReadFor = (slug: string) => {
    const snapshot = new VerificationReadSnapshot();
    const validations = new SqliteIntegrationValidationReader(services.db);
    const id = missionId(slug);
    const currency = missionCheckout?.slug === id && fs.existsSync(path.join(rootDir, '.git'))
      ? readCheckoutCurrency(rootDir, snapshot.git) : null;
    const worktree = currency?.status === 0 && currency.branch === missionCheckout?.branch ? rootDir
      : snapshotWorktreeTopology({ cwd: rootDir }).resolveWorktree(id, { cwd: rootDir });
    const historyIdentity = worktree && worktree !== rootDir ? createGitChangeIdentity(worktree, snapshot.git) : identity;
    const gates = new VerificationGateEvidenceReader({ configuration, resolveWorktree: () => worktree,
      integrationValidation: id => validations.read(id), isProcessAlive: processLivenessProbe });
    gates.beginRead(snapshot);
    return { gates, historyIdentity, snapshot, worktree, scope: { repositoryId: services.repositoryId, missionId: id } };
  };
  const readHistoryFor = async (slug: string, _signal?: AbortSignal) => {
    const { gates, historyIdentity, snapshot, worktree, scope } = gateReadFor(slug);
    return await readVerificationHistory({ store: services.store, gates, history: services.history,
      lifecycle: services.lifecycle, operations, identity: historyIdentity, worktree: worktree ?? undefined,
      targetBranch: () => missionCheckout?.targetBranch ?? resolveMissionBaseBranch(slug, rootDir, { gitFn: snapshot.git }) },
    scope);
  };
  return {
    configuration: policy,
    loadPolicy: createPolicyArtifactLoader(rootDir, policy),
    identity,
    readHistoryFor,
    readIntegrationGatesFor: slug => {
      const { gates, scope } = gateReadFor(slug);
      return gates.readIntegrationGates(scope, null);
    },
  };
}
