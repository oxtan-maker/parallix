import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { fakeLifecycleAgent } from './e2e-lifecycle-fake-agent.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { createMissionAuthority } from '../../src/composition/mission-authority.js';
import { readReviewState } from '../../src/adapters/review/review-state.js';

// The mocked lifecycle suite supplies a port before the CLI composition loads.
// Any attempt to resolve or probe an executable is therefore a regression.
setCommandPathProbe(() => '/in-process-fake-agent');
setLauncherHealthProbe(() => ({ ok: true as const }));
setWorkflowLaunchPort(fakeLifecycleAgent);

// Keep the CLI and its fixture ports in the same bundled module graph.
export { run } from '../../src/composition/create-cli.js';
export { configureMissionWriteAuthorization } from '../../src/application/ports/mission-write-authorization.js';
export { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
export { readIntegrationGateResult } from '../../src/adapters/verification/integration-verification-proof.js';
export { clearOperatorStateCache } from '../../src/adapters/sqlite/adapter-factory.js';

export async function readFixtureReview(slug: string, worktree: string, environment: NodeJS.ProcessEnv) {
  const { store } = await createMissionAuthority(worktree, { configuration: resolveConfiguration(environment) });
  return await readReviewState(slug, worktree, store);
}
