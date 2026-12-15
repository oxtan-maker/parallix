import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { LiveMissionExecutionContext } from '../application/ports/mission-execution-context.js';
import type { MissionTerminalCapability } from '../application/ports/mission-terminal.js';
import type { PolicySelection, ReviewStartPolicyPorts } from '../application/ports/verification-policy.js';
import type { Mission, MissionId } from '../domain/mission.js';
import { previewPolicyAction } from '../application/verification-policy/review-start-decision.js';
import { OperationalHistoryService } from '../application/services/operational-history-service.js';
import type { IdempotentOperationalHistoryRepository, OperationalHistoryRepository } from '../application/ports/operation-history.js';
import { resolveMissionBaseBranch } from '../adapters/git/worktree.js';
import { missionId as toMissionId } from '../domain/mission.js';
import { createIntegratePorts } from '../adapters/cli/commands/integrate.js';
import { integrationTestsMissing } from '../application/integrate/tests-action.js';
import { missionBranchName } from '../adapters/filesystem/mission-paths.js';
import { createMissionTerminalCapability } from './mission-terminal-capability.js';
import { createVerificationPolicyReaders,
  type VerificationPolicyReaderServices } from './verification-policy-readers.js';

/** Existing composition services needed by review-start policy evaluation. */
export type ReviewStartObservationServices = VerificationPolicyReaderServices;

/** The stored review rounds and retained run records an outcome is settled from; an unreadable source throws rather than reads empty. */
function createOutcomeReader(rootDir: string, slug: string, configuration: ParallixConfiguration, store: ReviewStartObservationServices['store']): ReviewStartPolicyPorts['readOutcomeFacts'] {
  // Keep the repository binding for this operation. Each read still loads the
  // current Mission, resolves its worktree for legacy history, and reads the runs.
  let terminal: MissionTerminalCapability | undefined;
  return async () => {
    const loaded = await store.load(toMissionId(slug));
    if (loaded.kind !== 'found') { throw new Error(`mission ${slug} review rounds are unavailable (${loaded.kind})`); }
    terminal ??= createMissionTerminalCapability(rootDir, configuration);
    const history = terminal.history(slug);
    if (!history.ok) { throw new Error(`mission ${slug} run history is unavailable`); }
    return { review: 'review' in loaded.mission ? loaded.mission.review ?? null : null,
      runs: history.runs.map(run => ({ runId: run.record.runId, startedAt: run.record.startedAt ?? null, endedAt: run.record.endedAt ?? null })) };
  };
}

function createVerificationActionPolicyPorts(
  rootDir: string,
  targetBranch: string,
  slug: string,
  configuration: ParallixConfiguration,
  services: ReviewStartObservationServices,
): Omit<ReviewStartPolicyPorts, 'diagnostic'> {
  const readers = createVerificationPolicyReaders(rootDir, configuration, services,
    { slug, branch: missionBranchName(slug, rootDir), targetBranch });
  return {
    configuration: readers.configuration,
    repositoryId: services.repositoryId,
    targetBranch,
    operationId: configuration.runtime.workflowOperation ?? null,
    loadPolicy: readers.loadPolicy,
    identity: readers.identity,
    writer: services.history,
    readHistory: signal => readers.readHistoryFor(slug, signal),
    readOutcomeFacts: createOutcomeReader(rootDir, slug, configuration, services.store),
  };
}

/** Compose artifact, history, Git, gate and operation readers for every review start. */
export function createReviewStartPolicyPorts(
  executionContext: Pick<LiveMissionExecutionContext, 'missionWorktree' | 'baseBranch'>,
  slug: string,
  configuration: ParallixConfiguration,
  services: ReviewStartObservationServices,
) {
  return createVerificationActionPolicyPorts(executionContext.missionWorktree, executionContext.baseBranch,
    slug, configuration, services);
}

/** Integration-action factory reuses the same readers, identity and sole writer as review starts. */
export function createTestsActionPolicyFactory(configuration: ParallixConfiguration,
  services: ReviewStartObservationServices) {
  return ({ rootDir, targetBranch, slug }: { rootDir: string; targetBranch: string; slug: string }) =>
    createVerificationActionPolicyPorts(rootDir, targetBranch, slug, configuration, services);
}

const isIdempotent = (repo: OperationalHistoryRepository): repo is IdempotentOperationalHistoryRepository => 'appendIdempotent' in repo;

const previewFailure = (message: string): PolicySelection => ({ action: null, failure: { kind: 'policy-exception', message } });

/**
 * The board's read-only policy preview: what the policy would select now for one Mission's checkout head.
 * It elects and records nothing. Candidate test evidence is read as execution reads it. A reviewed Mission
 * whose checkout head or policy setup cannot be read gets a typed failure, never a thrown error.
 */
export function createBoardPolicyPreview(deps: { readonly rootDir: string; readonly configuration?: ParallixConfiguration;
  readonly database?: ReviewStartObservationServices['db'] | null; readonly missionStore: ReviewStartObservationServices['store'] | null;
  readonly historyRepo: OperationalHistoryRepository; readonly laneEventRepo: ReviewStartObservationServices['lifecycle'];
  readonly repositoryId: ReviewStartObservationServices['repositoryId'] }, missionWorktree: (_id: MissionId) => string | null,
headForWorktree: (_worktree: string) => string | null): ((_mission: Mission) => Promise<PolicySelection | null>) | undefined {
  const { rootDir, configuration } = deps;
  const { historyRepo } = deps;
  if (!configuration || !deps.database || !deps.missionStore || !isIdempotent(historyRepo)) { return undefined; }
  const services: ReviewStartObservationServices = { db: deps.database, store: deps.missionStore,
    history: new OperationalHistoryService(historyRepo), lifecycle: deps.laneEventRepo, repositoryId: deps.repositoryId };
  const integration = createIntegratePorts(configuration);
  return async (mission: Mission): Promise<PolicySelection | null> => {
    const worktree = missionWorktree(mission.id);
    const head = worktree ? headForWorktree(worktree) : null;
    if (!worktree || !head) { return previewFailure(`mission ${mission.id} checkout head is unreadable`); }
    try {
      const ports = createReviewStartPolicyPorts({ missionWorktree: worktree, baseBranch: resolveMissionBaseBranch(mission.id, rootDir) },
        mission.id, configuration, services);
      return await previewPolicyAction({ missionId: mission.id, revision: head,
        integrationTestsMissing: integrationTestsMissing(integration, mission.id, worktree, head) },
      { ...ports, diagnostic: () => undefined });
    } catch (error) { return previewFailure(error instanceof Error ? error.message : String(error)); }
  };
}
