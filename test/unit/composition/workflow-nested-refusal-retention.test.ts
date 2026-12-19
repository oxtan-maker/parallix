// Boundary: this suite owns one contract — an admitted workflow operation
// settles with the refusal its nested command published rather than a generic
// exit status (PX-0109). Each owned-route case drives the production worker
// and the real CLI dispatch through the executor's capture boundary, against
// isolated stores. Split out of workflow-operations.test.ts, which owns the
// supervisor contract and sits at its size cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runWorkflowWorker, composeWorkflowOperations } from '../../../src/composition/workflow-operations.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import type { WorkflowOperation } from '../../../src/domain/workflow-operation.js';
import { moduleMockOptions } from '../../lib/module-mock.js';

test('nested workflow invocation retains the refusal it published before exiting (PX-0109)', async t => {
  const { nestedCommandExitFailure } = await import('../../../src/composition/workflow-operations.js');
  const rendered = nestedCommandExitFailure(1, ['\u001b[31mReview entry blocked for task-test: reviewer setup refused\u001b[39m', '  ']);
  assert.equal(rendered.error?.message, 'Review entry blocked for task-test: reviewer setup refused');
  assert.equal(rendered.error?.failureReason?.context?.exitCode, 1);
  assert.equal(nestedCommandExitFailure(1, []).error?.message, 'Workflow exited with status 1');
  // The retained diagnostic passes through the configured credential redactor.
  const redacted = nestedCommandExitFailure(1, ['bootstrap failed: remote token ghp_leaked123'],
    text => text.replace('ghp_leaked123', '[redacted]'));
  assert.equal(redacted.error?.message, 'bootstrap failed: remote token [redacted]');
  // An ANSI sequence inside a credential must not split it past the redactor (PX-0109).
  const ansiSplit = nestedCommandExitFailure(1, ['bootstrap failed: remote token ghp_\u001b[31mleaked123\u001b[39m'],
    text => text.replace(/ghp_leaked123/g, '[redacted]'));
  assert.equal(ansiSplit.error?.message, 'bootstrap failed: remote token [redacted]');
  // A non-SGR terminal control must not split the credential either: retention normalizes the controls before redacting (PX-0109).
  const controlSplit = nestedCommandExitFailure(1, ['bootstrap failed: remote token ghp_\u001b[?25lleaked123\u0007'],
    text => text.replace(/ghp_leaked123/g, '[redacted]'));
  assert.equal(controlSplit.error?.message, 'bootstrap failed: remote token [redacted]');
  // The draft environment failure publishes the bounded diagnostic first and the
  // hook status second: the settled reason keeps both (PX-0109).
  const draftPair = nestedCommandExitFailure(2, ['dependency registry unavailable',
    '[FAIL] Environment failure: the pre-draft hook `fake-pre-draft-hook` exited with status 2 in /worktree.']);
  assert.equal(draftPair.error?.message, 'dependency registry unavailable; [FAIL] Environment failure: the pre-draft hook `fake-pre-draft-hook` exited with status 2 in /worktree.');
  assert.equal(draftPair.error?.failureReason?.context?.exitCode, 2);

  // Real CLI dispatch: the registered draft command publishes its unknown-option refusal through
  // the dispatcher's error function, and the executor retains it.
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => {
      const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
      const { main } = await import('../../../src/interfaces/cli/runtime.js');
      const { createDraftCommand } = await import('../../../src/interfaces/cli/draft.js');
      return commandInvocation(exit => main(argv, {
        commandFns: { draft: createDraftCommand({ execute: async () => { throw new Error('draft use case must not run'); } } as never) },
        cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
        ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
        runtime: resolveConfiguration({}).runtime,
      }));
    },
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'draft:create', phase: 'executing', generation: 1,
    invocation: { command: 'draft', args: ['task-test', '--bogus'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'draft:create', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /Unknown draft option: --bogus/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});

test('the admitted draft worker retains the hook diagnostic beside the hook status context (PX-0109)', async t => {
  // F90 owned route: the admitted Draft worker settles through the production
  // WorkflowOperationService against an isolated store; the diagnostic published
  // before the hook status survives into the stored settlement reason and the
  // published settlement activity (PX-0109).
  const { workflowOperationFixture } = await import('../../helpers/workflow-operation-service.js');
  const { draftSetup } = await import('../../../src/adapters/cli/commands/draft-preparation.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => {
      const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
      const { main } = await import('../../../src/interfaces/cli/runtime.js');
      return commandInvocation(exit => main(argv, {
        commandFns: { draft: (_args: string[], cmdOptions: Record<string, unknown> = {}) => draftSetup(
          { logFn: () => {}, errorFn: cmdOptions.errorFn, debugFn: () => {}, plumbingLogFn: () => {},
            exitedContext: (context: object) => ({ ...context, exited: true }),
            safeExit: (code?: number) => (cmdOptions.exitFn as (value?: number) => never)(code) } as never,
          { slug: 'task-nested', mainRepo: '/unused', recordedBase: 'main',
            options: { ensureMissionBranchFn: () => {}, conventionalWorktreePathFn: () => '/worktree', ensureWorktreeFn: () => {},
              runPreDraftHookFn: () => ({ ran: true, ok: false, command: 'fake-pre-draft-hook', exitCode: 2, output: 'dependency registry unavailable' }) } } as never) },
        cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
        ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
        runtime: resolveConfiguration({}).runtime,
      }));
    },
  }));
  // Production settlement: admit the Draft intent, then let the worker claim and settle
  // it through WorkflowOperationService.run against the isolated operation store.
  const f = workflowOperationFixture(true);
  const admitted = await f.service.admit({ operationId: 'operation', requestKey: 'operation', actor: 'board',
    kind: 'draft:create', missionId: 'task-nested', missionStatusAtRequest: 'backlog',
    capabilities: new Set(['draft:create']), invocation: { command: 'draft', args: ['task-nested'] } } as never);
  assert.equal(admitted.status, 'accepted', 'the production service admits the Draft intent');
  const compose = async () => ({ service: f.service, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  const retained = /dependency registry unavailable; \[FAIL\] Environment failure: the pre-draft hook `fake-pre-draft-hook` exited with status 2/;
  const stored = await f.service.operation('operation');
  assert.equal(stored?.phase, 'blocked', 'the production settlement blocks the claimed draft operation');
  assert.match(stored?.reason ?? '', retained, 'the persisted settlement reason retains the diagnostic beside the hook context');
  assert.match(f.publications.at(-1)?.blockedReason ?? '', retained, 'the published settlement activity retains the diagnostic beside the hook context');
});

test('an owned review entry refusal at the action budget settles both readbacks with the diagnostic (PX-0109)', async t => {
  // F99 owned route: the admitted review:submit worker runs the real review
  // command; the automation entry check refuses because the recorded action
  // count sits at the configured ceiling (workflow admission never checks it).
  // The round-entry refusal publishes through the invocation's error binding,
  // so the stored settlement reason and the published settlement activity both
  // retain the budget diagnostic instead of the generic exit status (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createReviewCommand } = await import('../../../src/interfaces/cli/review.js');
  const { ReviewCommandUseCase } = await import('../../../src/application/review-command-use-case.js');
  const { createReviewWorkflowAdapter } = await import('../../../src/adapters/review/review-commands.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { workflowOperationFixture } = await import('../../helpers/workflow-operation-service.js');
  const { fixtureMission } = await import('../../fixtures/mission-builders.js');
  const budgetRefusal = 'The autonomous Review budget is exhausted (12 used, configured limit 12). Run px review task-one directly as the operator.';
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { review: createReviewCommand(new ReviewCommandUseCase(createReviewWorkflowAdapter({
        // The automation entry check owns the budget refusal; the workflow
        // admission never checks the action count (F99).
        checkAutomaticEntry: async () => budgetRefusal,
        rootDir: '/unused',
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-one', missionWorktree: '/worktree', baseWorktree: '/unused', baseBranch: 'main' }) }),
      }))) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  // Production settlement: admit the Review intent for a Review-lane mission,
  // then let the worker claim and settle it through WorkflowOperationService.run.
  const f = workflowOperationFixture(true);
  f.missions.set('task-one', fixtureMission('task-one', { status: 'review' }));
  const admitted = await f.service.admit({ operationId: 'operation', requestKey: 'operation', actor: 'board',
    kind: 'review:submit', missionId: 'task-one', missionStatusAtRequest: 'review',
    capabilities: new Set(['review:submit']), invocation: { command: 'review', args: ['task-one'] } } as never);
  assert.equal(admitted.status, 'accepted', 'the production service admits the Review intent');
  const compose = async () => ({ service: f.service, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  const retained = /The autonomous Review budget is exhausted \(12 used, configured limit 12\)/;
  const stored = await f.service.operation('operation');
  assert.equal(stored?.phase, 'blocked', 'the production settlement blocks the claimed review operation');
  assert.match(stored?.reason ?? '', retained, 'the persisted settlement reason retains the budget diagnostic');
  assert.match(f.publications.at(-1)?.blockedReason ?? '', retained, 'the published settlement activity retains the budget diagnostic');
});

test('a claimed Board Resume grants bounded headroom to a settled active fixing round (PX-0121)', async t => {
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createReviewCommand } = await import('../../../src/interfaces/cli/review.js');
  const { ReviewCommandUseCase } = await import('../../../src/application/review-command-use-case.js');
  const { createReviewWorkflowAdapter } = await import('../../../src/adapters/review/review-commands.js');
  const { ReviewState } = await import('../../../src/adapters/review/review-state.js');
  const { bindReviewOperatorResume } = await import('../../../src/composition/review-operator-resume.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { confirmedAbsence, workflowOperationFixture } = await import('../../helpers/workflow-operation-service.js');
  const { fixtureMission, requestedChangesReview } = await import('../../fixtures/mission-builders.js');
  const { fakeReviewLoopPorts } = await import('../../helpers/review-loop-ports.js');
  const f = workflowOperationFixture(true);
  const slug = 'task-one';
  const review = requestedChangesReview(slug, { startedAt: '2026-12-01', decidedAt: '2026-12-02' });
  f.missions.set(slug, fixtureMission(slug, { status: 'active', review: {
    ...review, rounds: [{ ...review.rounds[0], number: 5 }],
  } }));
  const configuration = resolveConfiguration({});
  const starts: number[] = [];
  const diagnostics: string[] = [];
  const countReviewActions = async () => 46;
  const admitted = await f.service.admit({ operationId: 'operation', requestKey: 'operation', actor: 'board',
    kind: 'review:submit', missionId: slug, missionStatusAtRequest: 'active', capabilities: new Set(['review:submit']) });
  assert.equal(admitted.status, 'accepted');
  const permit = (await f.service.operation('operation'))?.reviewOperatorResume;
  assert.equal(permit?.actor, 'board');
  assert.equal(permit?.recovery.action, 'acknowledge-and-resume');
  assert.equal(permit?.recovery.humanStop, null);

  const run = async (argv: string[], options: { operatorInvocation?: boolean; error?: (text: string) => void },
    worker = true) => {
    const operation = worker ? await f.service.operation('operation') : null;
    if (worker) { assert.equal(operation?.phase, 'executing'); }
    const state = new ReviewState(slug, { round: 5, phase: 'fixing', disposition: 'REQUEST_CHANGES',
      reviewer: 'claude', implementer: 'codex' });
    return commandInvocation(exit => main(argv, {
      commandFns: { review: createReviewCommand(new ReviewCommandUseCase(createReviewWorkflowAdapter({
        rootDir: '/unused',
        operatorInvocation: options.operatorInvocation,
        run: () => ({ status: 0, signal: null, stdout: 'Fixture operator', stderr: '' }),
        operatorResume: bindReviewOperatorResume(f.store, options.operatorInvocation === true,
          { countReviewActions }, confirmedAbsence, operation?.reviewOperatorResume),
        readReviewStateFn: () => state,
        continueReviewClearsInterventionFn: async () => {},
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: slug, missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        reviewLoopMechanisms: (request, observers) => {
          assert.ok('operatorAllowanceRecoveryRound' in request);
          assert.equal(request.operatorAllowanceRecoveryRound, 5);
          return fakeReviewLoopPorts({ slug, state, provider: null,
            actionHistory: { count: countReviewActions, record: async () => assert.fail('no policy action selected') },
            policyActions: { select: async () => ({ action: null, failure: null }),
              runTests: async () => ({ kind: 'not-selected' }), rebaseInProgress: () => false },
            output: { emit: event => { if (event.kind === 'review-started') { starts.push(event.actionLimit); } },
              error: observers.error, exit: observers.exit },
          }).ports;
        },
      }))) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (line => diagnostics.push(line)), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: configuration.runtime,
    }));
  };

  assert.equal(await run(['review', slug], { operatorInvocation: true }, false), 0, diagnostics.join('\n'));
  assert.deepEqual(starts, [52], 'direct operator control retains the lifetime count plus bounded headroom');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({ run }));
  const compose = async () => ({ service: f.service, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  const exit = await runWorkflowWorker('operation', '/unused', configuration, true, createGraph, { compose });
  assert.equal(exit, 0, (await f.service.operation('operation'))?.reason ?? 'Board Resume worker failed');
  assert.deepEqual(starts, [52, 52], 'Board Resume enters the same bounded continuation as direct CLI');
});

test('an owned review entry whose provider bootstrap fails retains the provider refusal in both readbacks (PX-0109)', async t => {
  // F101 owned route: the admitted review worker runs the real review loop
  // against a configured Forgejo provider that is unreachable and whose
  // bootstrap command exits nonzero. The provider port publishes its
  // diagnostics on the loop's error channel; the round boundary normalizes
  // that channel onto the invocation capture, so both settled readbacks
  // retain the provider refusal instead of the generic exit status.
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createReviewCommand } = await import('../../../src/interfaces/cli/review.js');
  const { ReviewCommandUseCase } = await import('../../../src/application/review-command-use-case.js');
  const { createReviewWorkflowAdapter } = await import('../../../src/adapters/review/review-commands.js');
  const { createReviewLoopPorts } = await import('../../../src/adapters/review/review-loop.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { workflowOperationFixture } = await import('../../helpers/workflow-operation-service.js');
  const { fixtureMission } = await import('../../fixtures/mission-builders.js');
  const { mkdtemp } = await import('../../helpers/temp-dir.js');
  const { initCommittedRepository } = await import('../../fixtures/git-repository.js');

  const worktree = mkdtemp('px-0109-provider-refusal-');
  t.after(() => { fs.rmSync(worktree, { recursive: true, force: true }); });
  initCommittedRepository(worktree);
  // The loop requires the mission's backlog task file before it reaches the
  // provider start; a single prefix match resolves it.
  fs.mkdirSync(path.join(worktree, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'backlog', 'tasks', 'task-one.md'),
    '---\nid: TASK-ONE\n---\n\n# Provider refusal scenario\n');
  const configuration = resolveConfiguration({});
  // The provider reachability check fails and the bootstrap command exits
  // nonzero; every other Git and Forgejo behavior stays production-real.
  const gitModule = await import('../../../src/adapters/git/git.js');
  t.mock.module(new URL('../../../src/adapters/git/git.js', import.meta.url).href,
    moduleMockOptions({ ...gitModule, run: () => ({ status: 1, stdout: '', stderr: '' }) }));
  const providerSurface = await import('../../../src/adapters/review/review-adapter.js');
  t.mock.module(new URL('../../../src/adapters/review/review-adapter.js', import.meta.url).href,
    moduleMockOptions({ ...providerSurface, providerAvailable: async () => false }));

  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { review: createReviewCommand(new ReviewCommandUseCase(createReviewWorkflowAdapter({
        rootDir: '/unused',
        requireReviewAggregate: false,
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-one', missionWorktree: worktree, baseWorktree: '/unused', baseBranch: 'main' }) }),
        // The composition root binds the loop mechanisms; the test supplies
        // the production port factory with only the provider seams the
        // scenario varies.
        reviewLoopMechanisms: (request, observers) => createReviewLoopPorts(request.slug, { ...request },
          { ...observers, isProviderEnabled: () => true, configuration }),
      }))) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: configuration.runtime,
    })),
  }));
  // Production settlement: admit the Review intent for a Review-lane mission,
  // then let the worker claim and settle it through WorkflowOperationService.run.
  const f = workflowOperationFixture(true);
  f.missions.set('task-one', fixtureMission('task-one', { status: 'review' }));
  const admitted = await f.service.admit({ operationId: 'operation', requestKey: 'operation', actor: 'board',
    kind: 'review:submit', missionId: 'task-one', missionStatusAtRequest: 'review',
    capabilities: new Set(['review:submit']), invocation: { command: 'review', args: ['task-one'] } } as never);
  assert.equal(admitted.status, 'accepted', 'the production service admits the Review intent');
  const compose = async () => ({ service: f.service, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', configuration, true, createGraph, { compose }), 1);
  const retained = [/Review provider not reachable/, /Bootstrap failed/];
  const stored = await f.service.operation('operation');
  assert.equal(stored?.phase, 'blocked', 'the production settlement blocks the claimed review operation');
  for (const diagnostic of retained) {
    assert.match(stored?.reason ?? '', diagnostic, 'the persisted settlement reason retains the provider diagnostic');
    assert.match(f.publications.at(-1)?.blockedReason ?? '', diagnostic, 'the published settlement activity retains the provider diagnostic');
  }
});

test('an owned integration that delegates to a failing review retains the provider refusal in both readbacks (PX-0109)', async t => {
  // F104/F107 owned route: the admitted integrate worker's integration workflow
  // delegates to Review through the composition-root continuation. The configured
  // provider is unreachable and its bootstrap exits nonzero. The delegated
  // Review publishes its provider diagnostics on the invocation error channel
  // the continuation carries into the delegated call. The real Integrate
  // failure translation wraps the status in "Integration failed: ..." and the
  // observed exit publishes the parent's status-translation frame beside the
  // diagnostics; both settled readbacks retain the provider refusal instead of
  // the status-derived parent failure (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { workflowOperationFixture } = await import('../../helpers/workflow-operation-service.js');
  const { fixtureMission } = await import('../../fixtures/mission-builders.js');
  const { runIntegrateEntry } = await import('../../../src/application/integrate-entry.js');
  const { ExecutionActivityRecorder } = await import('../../../src/application/recording/execution-activity-recorder.js');
  const { missionId } = await import('../../../src/domain/mission.js');
  const configuration = resolveConfiguration({});
  const mission = fixtureMission('task-one', { status: 'integration' });

  // Production settlement fixture first: the graph's current work records into
  // the fixture's activity store, so the parent's publications fence onto the
  // claimed operation exactly as the production recorder does.
  const f = workflowOperationFixture(true);
  f.missions.set('task-one', mission);

  // The composition-root lifecycle commands over an isolated mission graph: the
  // integration continuation and review routing are the real composition ones;
  // the integration workflow's body and the delegated review's provider failure
  // are the only doubled seams.
  const graph = {
    mission: { store: { load: async () => ({ kind: 'found', mission, version: 1 }) } },
    currentWork: new ExecutionActivityRecorder(f.activity, { processId: 100, revision: 'abc1234' }),
    operatorState: { close: async () => {} },
    presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  };
  const scope = {
    openServices: async () => graph,
    openWorkflowServices: async () => graph,
    withGraph: async (invoke: (services: unknown) => unknown) => invoke(graph),
    withMissionFactories: async (invoke: (factories: unknown) => unknown) => invoke(async () => graph),
    withMissionAndGraph: async (invoke: (...args: unknown[]) => unknown) => invoke(async () => graph, graph),
  };
  // The real integrate entry runs: the workflow body is doubled to delegate to
  // Review through the composition-root continuation, while runResolvedIntegration
  // performs the real failure translation and the observed exit publishes the
  // parent's status-translation frame exactly as production does (PX-0109 F107).
  const integrationModule = await import('../../../src/adapters/cli/commands/integrate.js');
  t.mock.module(new URL('../../../src/adapters/cli/commands/integrate.js', import.meta.url).href,
    moduleMockOptions({ ...integrationModule, default: async (args: string[], options: Record<string, unknown>) =>
      runIntegrateEntry(args, options, {
        missionPaths: { inferSlug: (explicit: string | null | undefined) => explicit ?? 'task-one' },
        process: { claimIntegration: async () => async () => {}, cwd: () => '/unused' },
        missionContext: { resolve: () => ({ ok: true, context: {} }) },
        landing: { isAbort: () => false },
        agents: {
          startAgent: async () => { throw new Error('unexpected agent launch'); },
          selectAgent: async () => { throw new Error('unexpected agent selection'); },
          applyAgentFallback: async () => { throw new Error('unexpected agent fallback'); },
          workflowLauncherStatus: async () => null,
        },
        backlog: { transitionTask: async () => {} },
      } as never, {
        runIntegration: async (_slug: string, _request: unknown, innerOptions: { continueVerification?: (slug: string) => Promise<void> }) => {
          await innerOptions.continueVerification?.('task-one');
          return 0;
        },
        restoreTemporaryStash: () => 0,
      })}));
  // The delegated Review's provider start fails: review-provider-port.ts publishes
  // both diagnostics on the invocation error channel, then the round stops nonzero.
  const reviewModule = await import('../../../src/interfaces/cli/review.js');
  t.mock.module(new URL('../../../src/interfaces/cli/review.js', import.meta.url).href,
    moduleMockOptions({ ...reviewModule, createReviewCommand: () => async (_args: string[], options: { errorFn?: (msg: string) => void; exit?: (code: number) => never }) => {
      options.errorFn?.('Review provider not reachable at http://localhost:3300');
      options.errorFn?.('Bootstrap failed. Please run scripts/bootstrap.sh manually and retry.');
      options.exit?.(1);
    } }));
  const { createLifecycleCommands } = await import('../../../src/composition/cli-lifecycle-commands.js');
  const commands = createLifecycleCommands({ rootDir: '/unused', packageDir: '/unused', configuration,
    scope, active: async () => {}, commands: () => ({}) } as never);

  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href,
    moduleMockOptions({
      run: async (argv: string[], options: { error?: (text: string) => void }) => {
        const capture = options.error ?? (() => {});
        try {
          return await commandInvocation(exit => main(argv, {
            commandFns: { integrate: commands.integrate },
            cwdFn: () => '/unused', exitFn: exit, errorFn: capture, logFn: () => {},
            ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
            runtime: configuration.runtime,
          }));
        } catch (error) {
          // The production runTargetCommand retains a command's thrown refusal as a
          // bounded FAIL diagnostic and a nonzero status (PX-0109).
          capture(`[FAIL] ${error instanceof Error ? error.message : String(error)}`);
          return 1;
        }
      },
    }));

  const admitted = await f.service.admit({ operationId: 'operation', requestKey: 'operation', actor: 'board',
    kind: 'integrate:merge', missionId: 'task-one', missionStatusAtRequest: 'integration',
    capabilities: new Set(['integrate:merge']), invocation: { command: 'integrate', args: ['task-one'] } } as never);
  assert.equal(admitted.status, 'accepted', 'the production service admits the integrate intent');
  const compose = async () => ({ service: f.service, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', configuration, true, createGraph, { compose }), 1);
  // The real failure translation published its status-translation frame on the
  // claimed operation: the regression exercises the frame that wins in
  // production, not a substituted adapter letting the error escape directly.
  assert.ok(f.publications.some(p => p.state === 'blocked' && !p.workflowBoundary
    && p.blockedReason === 'px integrate task-one exited with status 1: Integration failed: Review verification for task-one exited with status 1.'),
  'the real Integrate failure translation published its status-translation frame');
  const retained = [/Review provider not reachable/, /Bootstrap failed/];
  const stored = await f.service.operation('operation');
  assert.equal(stored?.phase, 'blocked', 'the production settlement blocks the claimed integrate operation');
  for (const diagnostic of retained) {
    assert.match(stored?.reason ?? '', diagnostic, 'the persisted settlement reason retains the provider diagnostic');
    assert.match(f.publications.at(-1)?.blockedReason ?? '', diagnostic, 'the published settlement activity retains the provider diagnostic');
  }
  assert.ok(!(stored?.reason ?? '').includes('Integration failed:'),
    'the status-translation frame never displaces the retained provider refusal (PX-0109)');
});

test('an owned rebase over an active merge retains its entry refusal (PX-0109)', async t => {
  // The admitted rebase route runs the real command, adapter and entry guard with only
  // the Git rebase-state observation doubled; the refusal reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/worktree', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: () => ({ inProgress: false, otherOperation: 'merge', branch: 'mission/task-test', unmergedFiles: [] }),
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /Cannot start rebase over active merge/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});

test('an owned rebase --push without publication credentials retains its push refusal (PX-0109)', async t => {
  // The admitted push route: a clean rebase reaches publication, which has no preferred-user
  // or repository-owner token; the refusal reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: () => ({ inProgress: false, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] }),
        getCurrentBranchFn: () => 'mission/task-test',
        isForgejoReviewEnabledFn: () => true,
        resolveForgejoUserFn: () => 'default',
        readTokenFn: () => null,
        resolveTaskFileFn: () => ({ ok: false as const, reason: 'missing' as const, matches: [] as string[] }),
        gitFn: (gitArgs: string[]) => {
          const joined = gitArgs.join(' ');
          if (joined.includes('--verify')) { return { status: 1, stdout: '', stderr: '' }; }
          if (joined.includes('rebase')) { return { status: 0, stdout: 'Successfully rebased.', stderr: '' }; }
          return { status: 0, stdout: 'head-sha\n', stderr: '' };
        },
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test', '--push'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /No Forgejo token found/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});

test('an owned rebase with a shared-file conflict and no recorded implementer retains its launch refusal (PX-0109)', async t => {
  // The admitted shared-conflict route: the rebase pauses on a shared file and the mission has
  // no recorded assignee; the launch refusal reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { failureReason } = await import('../../../src/domain/failure-reason.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            return calls === 1
              ? { inProgress: false, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] }
              : { inProgress: true, otherOperation: null, branch: 'mission/task-test', unmergedFiles: ['shared.txt'] };
          };
        })(),
        getCurrentBranchFn: () => 'mission/task-test',
        resolveTaskFileFn: () => ({ ok: false as const, reason: 'missing' as const, matches: [] as string[] }),
        gitFn: (gitArgs: string[]) => {
          const joined = gitArgs.join(' ');
          if (joined.includes('--verify')) { return { status: 1, stdout: '', stderr: '' }; }
          if (joined.includes('rebase')) { return { status: 1, stdout: '',
            stderr: 'CONFLICT (content): Merge conflict in shared.txt',
            failureReason: failureReason('git-conflict', 'git') }; }
          return { status: 0, stdout: 'head-sha\n', stderr: '' };
        },
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /No recorded implementer/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});

test('an owned rebase --push whose completion recovery exhausts retains its diagnostic (PX-0109)', async t => {
  // The admitted exhausted-completion route: a shared-file conflict's resolver leaves the
  // checkout on main and both repairs fail; the recovery diagnostic reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { failureReason } = await import('../../../src/domain/failure-reason.js');
  let branch = 'mission/task-test';
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            return calls === 1
              ? { inProgress: false, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] }
              : { inProgress: true, otherOperation: null, branch: 'mission/task-test', unmergedFiles: ['shared.txt'] };
          };
        })(),
        getCurrentBranchFn: () => branch,
        resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/unused/backlog/tasks/task-test.md', task: {}, matches: [] as string[] }),
        getTaskImplementerFn: () => 'fixture-agent',
        isForgejoReviewEnabledFn: () => true,
        readTokenFn: () => 'fixture-token',
        resolveForgejoUserFn: () => 'default',
        startAgentFn: async () => { branch = 'main'; return { agent: 'fixture-agent', result: { status: 0, stdout: '', stderr: '' } }; },
        gitFn: (gitArgs: string[]) => {
          const joined = gitArgs.join(' ');
          if (joined.includes('--verify')) { return { status: 1, stdout: '', stderr: '' }; }
          if (joined.includes('rebase')) { return { status: 1, stdout: '',
            stderr: 'CONFLICT (content): Merge conflict in shared.txt',
            failureReason: failureReason('git-conflict', 'git') }; }
          return { status: 0, stdout: 'head-sha\n', stderr: '' };
        },
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test', '--push'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /Expected checkout mission\/task-test, found main/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});

test('an owned rebase whose shared-conflict resolver exits nonzero retains the resolver failure (PX-0109)', async t => {
  // The admitted resolver-failure route: the resolver leaves the expected branch clean but returns
  // nonzero; the named failure reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { failureReason } = await import('../../../src/domain/failure-reason.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            return calls === 2
              ? { inProgress: true, otherOperation: null, branch: 'mission/task-test', unmergedFiles: ['shared.txt'] }
              : { inProgress: false, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] };
          };
        })(),
        getCurrentBranchFn: () => 'mission/task-test',
        resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/unused/backlog/tasks/task-test.md', task: {}, matches: [] as string[] }),
        getTaskImplementerFn: () => 'fixture-agent',
        startAgentFn: async () => ({ agent: 'fixture-agent', result: { status: 3, stdout: '', stderr: '' } }),
        gitFn: (gitArgs: string[]) => {
          const joined = gitArgs.join(' ');
          if (joined.includes('--verify')) { return { status: 1, stdout: '', stderr: '' }; }
          if (joined.includes('rebase')) { return { status: 1, stdout: '',
            stderr: 'CONFLICT (content): Merge conflict in shared.txt',
            failureReason: failureReason('git-conflict', 'git') }; }
          return { status: 0, stdout: 'head-sha\n', stderr: '' };
        },
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /exited with status 3/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 3');
});

test('an owned rebase whose continue budget exhausts retains its terminal diagnostic (PX-0109)', async t => {
  // The owned budget-exhaustion route: the initial rebase hits only a mission-owned conflict and three
  // non-hook --continue attempts fail without new conflicts while the metadata remains and porcelain is
  // empty; the terminal budget diagnostic reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { failureReason } = await import('../../../src/domain/failure-reason.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            if (calls === 1) { return { inProgress: false, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] }; }
            if (calls === 2) { return { inProgress: true, otherOperation: null, branch: 'mission/task-test', unmergedFiles: ['missions/task-test/notes.md'] }; }
            return { inProgress: true, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] };
          };
        })(),
        getCurrentBranchFn: () => 'mission/task-test',
        resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/unused/backlog/tasks/task-test.md', task: {}, matches: [] as string[] }),
        gitFn: (gitArgs: string[]) => {
          const joined = gitArgs.join(' ');
          if (joined.includes('--verify')) { return { status: 1, stdout: '', stderr: '' }; }
          if (joined.includes('--continue')) { return { status: 1, stdout: '', stderr: 'could not apply the staged changes' }; }
          if (joined.includes('rebase')) { return { status: 1, stdout: '',
            stderr: 'CONFLICT (content): Merge conflict in missions/task-test/notes.md',
            failureReason: failureReason('git-conflict', 'git') }; }
          if (joined.includes('--porcelain')) { return { status: 0, stdout: '', stderr: '' }; }
          return { status: 0, stdout: 'head-sha\n', stderr: '' };
        },
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /after 3 failed --continue attempt/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});

test('an owned rebase whose staged continue fails retains its failure diagnostic (PX-0109)', async t => {
  // The owned staged-failure route: a --continue attempt fails while the worktree still holds staged
  // changes and the budget remains; the cause-bearing Git diagnostic reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { failureReason } = await import('../../../src/domain/failure-reason.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: (() => {
          let calls = 0;
          return () => {
            calls += 1;
            if (calls === 1) { return { inProgress: false, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] }; }
            if (calls === 2) { return { inProgress: true, otherOperation: null, branch: 'mission/task-test', unmergedFiles: ['missions/task-test/notes.md'] }; }
            return { inProgress: true, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] };
          };
        })(),
        getCurrentBranchFn: () => 'mission/task-test',
        resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/unused/backlog/tasks/task-test.md', task: {}, matches: [] as string[] }),
        gitFn: (gitArgs: string[]) => {
          const joined = gitArgs.join(' ');
          if (joined.includes('--verify')) { return { status: 1, stdout: '', stderr: '' }; }
          if (joined.includes('--continue')) { return { status: 1, stdout: '', stderr: 'could not apply the staged changes' }; }
          if (joined.includes('rebase')) { return { status: 1, stdout: '',
            stderr: 'CONFLICT (content): Merge conflict in missions/task-test/notes.md',
            failureReason: failureReason('git-conflict', 'git') }; }
          if (joined.includes('--porcelain')) { return { status: 0, stdout: 'M  missions/task-test/notes.md\n', stderr: '' }; }
          return { status: 0, stdout: 'head-sha\n', stderr: '' };
        },
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /could not apply the staged changes/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});


test('an owned rebase whose conflict classification finds no worktree retains the refusal (PX-0109)', async t => {
  // The owned classification-refusal route: the initial rebase pauses on a conflict, but the
  // classification read finds no active rebase and an empty index, and the mission worktree is
  // missing; the "Mission worktree not found" refusal reaches the executor's capture (PX-0109).
  const { commandInvocation } = await import('../../../src/composition/command-invocation.js');
  const { main } = await import('../../../src/interfaces/cli/runtime.js');
  const { createRebaseCommand } = await import('../../../src/interfaces/cli/rebase.js');
  const { rebase } = await import('../../../src/adapters/cli/commands/rebase.js');
  const { missionExecutionContext } = await import('../../fixtures/mission-execution-context.js');
  const { failureReason } = await import('../../../src/domain/failure-reason.js');
  t.mock.module(new URL('../../../src/composition/create-cli.js', import.meta.url).href, moduleMockOptions({
    run: async (argv: string[], options: { error?: (text: string) => void }) => commandInvocation(exit => main(argv, {
      commandFns: { rebase: createRebaseCommand((args, commandOptions) => rebase(args, {
        ...commandOptions, rootDir: '/unused', configuration: resolveConfiguration({}),
        resolveExecutionContextFn: () => ({ ok: true as const,
          context: missionExecutionContext({ missionId: 'task-test', missionWorktree: '/unused', baseWorktree: '/unused', baseBranch: 'main' }) }),
        detectRebaseStateFn: () => ({ inProgress: false, otherOperation: null, branch: 'mission/task-test', unmergedFiles: [] }),
        getCurrentBranchFn: () => 'mission/task-test',
        resolveTaskFileFn: () => ({ ok: false as const, reason: 'missing' as const, matches: [] as string[] }),
        gitFn: (gitArgs: string[]) => {
          const joined = gitArgs.join(' ');
          if (joined.includes('--verify')) { return { status: 1, stdout: '', stderr: '' }; }
          if (joined.includes('rebase')) { return { status: 1, stdout: '',
            stderr: 'CONFLICT (content): Merge conflict in shared.txt',
            failureReason: failureReason('git-conflict', 'git') }; }
          return { status: 0, stdout: 'head-sha\n', stderr: '' };
        },
      })) },
      cwdFn: () => '/unused', exitFn: exit, errorFn: options.error ?? (() => {}), logFn: () => {},
      ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      runtime: resolveConfiguration({}).runtime,
    })),
  }));
  const operation = { id: 'operation', missionId: 'task-test', repositoryId: 'repo', command: 'rebase', phase: 'executing', generation: 1,
    invocation: { command: 'rebase', args: ['task-test'] } } as unknown as WorkflowOperation;
  let outcome: { error?: { message?: string } } | undefined;
  const failures: string[] = [];
  const compose = async () => ({ service: {
    operation: async () => operation,
    run: async (_id: string, execute: (request: unknown) => Promise<unknown>) => {
      outcome = await execute({ kind: 'rebase', missionId: 'task-test' }) as typeof outcome;
    },
    startupFailed: async (_id: string, reason: string) => { failures.push(reason); },
  }, close: async () => {} }) as unknown as Awaited<ReturnType<typeof composeWorkflowOperations>>;
  const createGraph: typeof import('../../../src/composition/application-services.js').createProductionApplicationServices = async () => ({
    operatorState: { close: async () => {} }, presentationCapabilities: { commandController: { dispatch: async () => ({ status: 'completed' }) } },
  } as unknown as Awaited<ReturnType<typeof createGraph>>);
  assert.equal(await runWorkflowWorker('operation', '/unused', resolveConfiguration({}), true, createGraph, { compose }), 1);
  assert.deepEqual(failures, []);
  assert.match(outcome?.error?.message ?? '', /Mission worktree not found/);
  assert.notEqual(outcome?.error?.message, 'Workflow exited with status 1');
});
