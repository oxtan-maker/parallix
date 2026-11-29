import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureMission, approvedReview, inMemoryTransitionStore } from '../../../../fixtures/mission-builders.js';
import { integrationContext } from '../../../../fixtures/integration-context.js';
import { integrationServices } from '../../../../helpers/stub-integration-services.js';
import { stubIntegrateWorkflowPorts } from '../../../../helpers/stub-integrate-workflow-ports.js';
import { agentFamily } from '../../../../../src/domain/agents.js';

/** Cases for the implementer identity used by integration hook repair. */
export function integrationGateCheckpointCases(): void {
  test('squash-hook repair retains the database-only Mission implementer (px-0021)', async () => {
    const { createSquashLanding } = await import('../../../../../src/application/integrate/squash.js');
    const slug = 'px-0099';
    const store = inMemoryTransitionStore(fixtureMission(slug, {
      status: 'integration', assignee: agentFamily('codex'), review: approvedReview(slug),
    }));
    const launches: string[] = [];
    let selections = 0;
    const { squashAndLand } = createSquashLanding(stubIntegrateWorkflowPorts({
      git: { git: args => {
        if (args.includes('commit')) { return { status: 1, stdout: '', stderr: 'pre-commit: failed' }; }
        if (args.includes('diff')) { return { status: 0, stdout: args.includes('--cached') ? 'fixture.ts\0' : '', stderr: '' }; }
        if (args.includes('ls-files')) { return { status: 0, stdout: '', stderr: '' }; }
        return { status: 0, stdout: 'commit\n', stderr: '' };
      } },
      backlog: { checkBacklogIntegrity: () => [] }, fileSystem: { existsSync: () => false },
      missionPaths: { softResetTrailingBacklogNoise: () => false },
      gates: { isIntendedPayloadAtHead: () => false },
      landing: { classifyHookFailure: () => ({ isHookFailure: true, hookType: 'pre-commit' }), createAbort: () => new Error('fixture abort') },
    }), { promoteTaskForIntegrationIfNeeded: async () => {} });
    await assert.rejects(() => squashAndLand({
      slug, context: integrationContext({ slug }), missionServices: integrationServices({ store }),
      baseWorktree: '/base', baseBranch: 'main', state: { temporaryStash: null, nextActionMessage: null },
      seams: {
        selectAgentFn: () => { selections++; return 'custom'; },
        startAgentFn: async (_step, options) => {
          launches.push(options.agent!);
          return { agent: options.agent, result: { status: 1 } };
        },
        transitionTaskFn: () => true, applyAgentFallbackFn: async ({ original }) => original,
      },
    }, { branch: `mission/${slug}`, summary: 'fixture', landedFromSha: 'before', mainTaskFile: '' }), /fixture abort/);
    assert.ok(launches.length > 0);
    assert.ok(launches.every(agent => agent === 'codex'), JSON.stringify(launches));
    assert.equal(selections, 0);
    assert.equal(store.mission().assignee, 'codex');
  });

  test('integration repair uses recorded review identity when unassigned and preserves explicit replacement (px-0021)', async () => {
    const { resolveBounceImplementer } = await import('../../../../../src/application/integrate/support.js');
    const context = integrationContext({ taskAssignee: 'custom', reviewState: { implementer: 'custom' } });
    for (const assignee of [null, agentFamily('claude')]) {
      const store = inMemoryTransitionStore(fixtureMission('px-0099', { assignee, review: approvedReview('px-0099') }));
      assert.equal(await resolveBounceImplementer('px-0099', store, context, '/fixture', {
        selectAgentFn: () => { throw new Error('must retain recorded identity'); },
      }), assignee ?? 'codex');
    }
  });

  test('integration repair does not select a new family after an unreadable Mission with no known identity (px-0021)', async () => {
    const { resolveBounceImplementer } = await import('../../../../../src/application/integrate/support.js');
    await assert.rejects(() => resolveBounceImplementer('px-0099', {
      load: async () => { throw new Error('fixture database unavailable'); },
    }, integrationContext(), '/fixture', {
      selectAgentFn: () => { throw new Error('must not reselect'); },
    }), /fixture database unavailable/);
  });

}
