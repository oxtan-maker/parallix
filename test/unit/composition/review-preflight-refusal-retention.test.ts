// Boundary: this suite owns one contract — an admitted review preflight refusal
// retains through the nested workflow executor route (PX-0109 F95): the Review
// adapter publishes it on the invocation error channel, the executor captures
// it, and the production settlement keeps it instead of the generic exit status.
// Split out of workflow-operations.test.ts, which owns the broader executor
// contract and sits at its size cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runWorkflowWorker, composeWorkflowOperations } from '../../../src/composition/workflow-operations.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { moduleMockOptions } from '../../lib/module-mock.js';

const REFUSAL = 'Mission task-one: receiving base worktree for main cannot be resolved: fatal: not empty';

test('the admitted review submit whose preflight base resolution is refused retains its refusal (PX-0109)', async t => {
  // F95 owned route: the mutation resolver's Git refusal publishes through the
  // invocation error channel; the production WorkflowOperationService settles
  // the admitted review intent against an isolated store, and the stored
  // settlement reason and published settlement activity retain the refusal
  // after the nested command's nonzero exit (PX-0109).
  const { workflowOperationFixture } = await import('../../helpers/workflow-operation-service.js');
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { reviewCommand } = await import('../../../src/adapters/cli/commands/review.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { review: (args: string[], cmdOptions: Record<string, unknown> = {}) => reviewCommand(args, {
        ...cmdOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: false as const, reason: REFUSAL }),
      }) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}), runtime: resolveConfiguration({}).runtime,
    })),
  }));
  // Production settlement: admit the review intent, then let the worker claim
  // and settle it through WorkflowOperationService.run against the isolated store.
  const f = workflowOperationFixture(true);
  const mission = f.missions.get('task-one')!;
  f.missions.set('task-one', { ...mission, status: 'review', closedAt: null } as typeof mission);
  const admitted = await f.service.admit({ operationId: 'operation', requestKey: 'operation', actor: 'board',
    kind: 'review:submit', missionId: 'task-one', missionStatusAtRequest: 'review',
    capabilities: new Set(['review:submit']), invocation: { command: 'review', args: ['task-one', '--submit'] } } as never);
  assert.equal(admitted.status, 'accepted', 'the production service admits the review intent');
  const compose = async () => ({ service: f.service, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  const stored = await f.service.operation('operation');
  assert.equal(stored?.phase, 'blocked', 'the production settlement blocks the claimed review operation');
  assert.match(stored?.reason ?? '', /receiving base worktree for main cannot be resolved/,
    'the persisted settlement reason retains the published refusal');
  assert.notEqual(stored?.reason, 'Workflow exited with status 1', 'the generic exit status never replaces the refusal');
  assert.match(f.publications.at(-1)?.blockedReason ?? '', /receiving base worktree for main cannot be resolved/,
    'the published settlement activity retains the refusal');
});