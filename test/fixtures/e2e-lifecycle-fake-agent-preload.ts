import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { fakeLifecycleAgent } from './e2e-lifecycle-fake-agent.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { createMissionAuthority } from '../../src/composition/mission-authority.js';
import { createMissionApplicationServices } from '../../src/composition/mission-services.js';
import { runPolicyTestsAction } from '../../src/adapters/cli/commands/integrate.js';
import { readReviewState } from '../../src/adapters/review/review-state.js';
import { agentFamily } from '../../src/domain/agents.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, startReview } from '../../src/domain/review.js';
import { fixtureMission } from './mission-builders.js';

// The mocked lifecycle suite supplies a port before the CLI composition loads.
// Any attempt to resolve or probe an executable is therefore a regression.
setCommandPathProbe(() => '/in-process-fake-agent');
setLauncherHealthProbe(() => ({ ok: true as const }));
setWorkflowLaunchPort(fakeLifecycleAgent);

// Keep the CLI and its fixture ports in the same bundled module graph.
export { run } from '../../src/composition/create-cli.js';
export { configureMissionWriteAuthorization } from '../../src/application/ports/mission-write-authorization.js';
export { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
export { readIntegrationGateResult, readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';

export async function readFixtureReview(slug: string, worktree: string, environment: NodeJS.ProcessEnv) {
  const { store } = await createMissionAuthority(worktree, { configuration: resolveConfiguration(environment) });
  return await readReviewState(slug, worktree, store);
}

export async function seedApprovedFixtureReview(slug: string, worktree: string, revision: string, environment: NodeJS.ProcessEnv) {
  const { repositoryId, store } = await createMissionAuthority(worktree, {
    configuration: resolveConfiguration(environment), inheritWorkflowAuthorization: false,
  });
  const reviewer = agentFamily('codex');
  const implementer = agentFamily('custom');
  const review = startReview({
    change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' },
    revision: changeRevision(revision),
  }, reviewer, implementer, new Date().toISOString(),
  ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' }));
  const mission = fixtureMission(slug, {
    repositoryId, status: 'review', assignee: implementer, checkpoints: [],
    review: applyReviewerCommand(review, { type: 'approve', revision: changeRevision(revision),
      comment: 'Fixture candidate approved', decidedAt: new Date().toISOString(), source: { kind: 'local' } }),
    brief: { goal: 'Exercise recorded integration gate refusal', why: 'Keep failed gates authoritative',
      scope: 'Test the fixture gate plan', outOfScope: [] },
  });
  await store.save(mission, null);
}

export async function runFixtureTestsAction(slug: string, worktree: string, revision: string, baseWorktree: string) {
  const configuration = resolveConfiguration(process.env);
  const services = await createMissionApplicationServices(worktree, { configuration, inheritWorkflowAuthorization: false });
  return await runPolicyTestsAction(slug, {
    configuration, operatorInvocation: true, preparedRevision: revision, missionServicesFn: async () => services,
    executionContext: { missionId: slug, missionWorktree: worktree, missionBranch: `mission/${slug}`,
      baseWorktree, baseBranch: 'main' },
  });
}
