// Behavior-owned suite: the review-preparation port graph records the agent family an
// automatic repair actually launched, against the checkout the invocation resolved,
// so a gate or gatekeeper repair cannot leave a stale Mission implementer (TASK-2850 F1).
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mockModule, installModuleMocks, importFresh } from '../../../../lib/module-mock.js';
import { fixtureMission, pendingReview } from '../../../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../../../fixtures/mission-execution-context.js';
import { resolveConfiguration } from '../../../../../src/composition/config.js';
import { agentFamily } from '../../../../../src/domain/agents.js';
import { missionVersion } from '../../../../../src/application/domain-ports.js';
import type { MissionTransitionRequest } from '../../../../../src/application/mission-lifecycle-service.js';
import type { AgentRoute } from '../../../../../src/domain/agents.js';

const agents = mockModule<typeof import('../../../../../src/adapters/agents/agents.js')>('../../../../../src/adapters/agents/agents.js', import.meta.url);
const rebase = mockModule<typeof import('../../../../../src/adapters/review/rebase.js')>('../../../../../src/adapters/review/rebase.js', import.meta.url);
await installModuleMocks();
const { createReviewPreparationPorts } = await importFresh<typeof import('../../../../../src/adapters/cli/commands/review-preparation.js')>(
  '../../../../../src/adapters/cli/commands/review-preparation.js', import.meta.url);
const { createRebaseWorkflowPort } = await import('../../../../../src/adapters/rebase/rebase-workflow-adapter.js');

const SLUG = 'task-2850-launch';

function launchGraph(t: TestContext, executionContext: ReturnType<typeof missionExecutionContext> | undefined, route?: AgentRoute) {
  let mission = fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: pendingReview(SLUG) });
  let version = missionVersion(1);
  const openedRoots: string[] = [];
  const transitions: MissionTransitionRequest[] = [];
  const store = { load: async () => ({ kind: 'found' as const, mission, version }) };
  const lifecycle = {
    transition: async (request: MissionTransitionRequest) => {
      transitions.push(request);
      if (request.command.type === 'record-implementer') {
        mission = { ...mission, assignee: request.command.agent };
        version = missionVersion(Number(version) + 1);
      }
      return { status: 'completed' as const, durableEvidence: [] };
    },
  };
  const missionServices = async (root: string) => {
    openedRoots.push(root);
    return {
      store, lifecycle,
      checkpoints: { record: async () => { throw new Error('Unexpected checkpoint recording during launch identity capture'); } },
      nel: { recordNel: async () => { throw new Error('Unexpected NEL recording during launch identity capture'); } },
    };
  };
  const launches: Array<Parameters<typeof agents.startAgent>[1]> = [];
  t.mock.method(agents, 'startAgent', async (_step: string, options: NonNullable<Parameters<typeof agents.startAgent>[1]>) => {
    launches.push(options);
    const agent = route?.agent ?? 'qwen';
    await options.onLaunch?.({ agent, model: null, invocation: null, startedAtMs: 0 });
    return { agent, result: { status: 0 } };
  });
  const ports = createReviewPreparationPorts(resolveConfiguration({}), missionServices, executionContext, route);
  return { ports, openedRoots, transitions, launches };
}

test('review preparation records the family an automatic repair actually launched in the resolved checkout (TASK-2850 F1)', async t => {
  const { ports, openedRoots, transitions } = launchGraph(t,
    missionExecutionContext({ missionId: SLUG, missionWorktree: '/work/mission-checkout', baseWorktree: '/work/base' }));
  await ports.agents.startAgent('implementer', { prompt: 'repair the failed gate', slug: SLUG, worktree: '/work/mission-checkout' });
  assert.deepEqual(openedRoots, ['/work/mission-checkout'], 'launch recording opens Mission services for the resolved checkout, not the process checkout');
  assert.equal(transitions.length, 1, 'the launch is recorded once through the existing lifecycle authority');
  assert.equal(transitions[0].command.type, 'record-implementer');
  assert.equal(transitions[0].command.agent, agentFamily('qwen'), 'the actually launched family becomes the recorded implementer');
});

test('review preparation repair forwards the exact pin and records only its family as implementer (px-0097.05)', async t => {
  const route = { agent: 'opencode', provider: 'provider-b', model: 'vendor/model' };
  const worktree = '/work/mission-checkout';
  const { ports, launches, transitions } = launchGraph(t,
    missionExecutionContext({ missionId: SLUG, missionWorktree: worktree, baseWorktree: '/work/base' }), route);
  await ports.agents.startAgent('act-on-review', { prompt: 'repair', slug: SLUG, worktree, agent: route.agent });
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0]?.agentRoute, route);
  assert.deepEqual(transitions.map(({ command }) => [command.type, 'agent' in command ? command.agent : null]), [
    ['record-implementer', agentFamily('opencode')],
  ]);
});

test('review preparation leaves the conflict resolver and its retry under rebase ownership (px-0097.07 F7)', async t => {
  const primary = { agent: 'codex', provider: 'openai', model: 'primary' };
  const target = { agent: 'opencode', provider: 'local', model: 'fallback' };
  const worktree = '/work/mission-checkout';
  const executionContext = missionExecutionContext({ missionId: SLUG, missionWorktree: worktree });
  const launches: Array<[string | undefined, AgentRoute | undefined, boolean | undefined]> = [];
  t.mock.method(agents, 'startAgent', async (_step: string, options: NonNullable<Parameters<typeof agents.startAgent>[1]>) => {
    launches.push([options.agent, options.agentRoute, options.pinnedAgent]);
    return { agent: options.agent, result: { status: 0 } };
  });
  t.mock.method(rebase, 'rebaseBeforeReviewRound', async (_slug: string, options: Parameters<typeof rebase.rebaseBeforeReviewRound>[1]) => {
    const launch = createRebaseWorkflowPort({ ...options.rebaseWorkflowOptions, cwd: worktree, executionContext }).startAgent;
    await launch('conflict-resolution', { agent: target.agent, pinnedAgent: true, prompt: 'resolve conflict' });
    await launch('conflict-resolution', { agent: 'pi', prompt: 'retry conflict resolution' });
    return { ok: true, sharedFileConflicts: false, hookFailure: false };
  });
  const ports = createReviewPreparationPorts(resolveConfiguration({}), undefined, executionContext, primary, true, primary, undefined, target);
  await ports.rebase.rebaseBeforeReviewRound(SLUG, { executionContext, log: () => {}, error: () => {}, isForgejoReviewEnabledFn: () => true });
  assert.deepEqual(launches, [[target.agent, target, true], ['pi', undefined, undefined]]);
});
