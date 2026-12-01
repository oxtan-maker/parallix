import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { LiveMissionExecutionContext } from '../application/ports/mission-execution-context.js';
import type { MissionTerminalCapability } from '../application/ports/mission-terminal.js';
import type { PolicyActionPort, ReviewStartPolicyPorts } from '../application/ports/verification-policy.js';
import { missionId as toMissionId } from '../domain/mission.js';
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
): Omit<ReviewStartPolicyPorts, 'diagnostic'> & Required<Pick<PolicyActionPort, 'readIntegrationGates'>> {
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
    readIntegrationGates: () => readers.readIntegrationGatesFor(slug),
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
