// Lifecycle composition owns nested review routing; real workflow admission
// stays in-process here, with execution and persistence replaced by doubles.
import test, { mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import { ExecutionActivityRecorder, NO_EXECUTION_ACTIVITY } from '../../../src/application/recording/execution-activity-recorder.js';
import { completed, failure } from '../../../src/application/contracts.js';
import type { BoardCommandRequest } from '../../../src/application/controller/board-command.js';
import type { BoardProgressSink } from '../../../src/application/controller/board-command.js';
import type { ProductionApplicationServices } from '../../../src/composition/application-services.js';
import type { CliCommandContext } from '../../../src/composition/cli-service-scope.js';
import type { Command } from '../../../src/interfaces/cli/runtime.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { approvedReview, fixtureMission } from '../../fixtures/mission-builders.js';
import { revokeApprovedDecision } from '../../../src/domain/review.js';
import type { MissionVersion } from '../../../src/application/domain-ports.js';
import { reviewBeforeIntegration } from '../../../src/application/integrate/review-before-integration.js';
import { memoryExecutionActivity } from '../../fixtures/execution-activity.js';
import { projectExecutionActivity } from '../../../src/domain/execution-activity.js';
import { workflowOperation } from '../../../src/domain/workflow-operation.js';
import type { WorkflowOperationStore } from '../../../src/application/ports/workflow-operation.js';
import { WorkflowOperationService } from '../../../src/application/workflow-operation-service.js';
import { log } from '../../../src/application/presentation/cli-format.js';
import { commandInvocation } from '../../../src/composition/command-invocation.js';
import { main } from '../../../src/interfaces/cli/runtime.js';
import { runIntegrateEntry } from '../../../src/application/integrate-entry.js';
import { failureReason } from '../../../src/domain/failure-reason.js';
import { ensureWorktree } from '../../../src/adapters/cli/commands/draft-setup.js';
import { CommandOutputLimitError } from '../../../src/adapters/git/git.js';

const integration = mockModule<typeof import('../../../src/adapters/cli/commands/integrate.js')>(
  '../../../src/adapters/cli/commands/integrate.js', import.meta.url);
const reviewCli = mockModule<typeof import('../../../src/interfaces/cli/review.js')>(
  '../../../src/interfaces/cli/review.js', import.meta.url);
await installModuleMocks();
const { createLifecycleCommands } = await import('../../../src/composition/cli-lifecycle-commands.js');
const { ownWorkflowCli } = await import('../../../src/composition/workflow-cli.js');

// Distinct from DEFAULT_CONFIGURATION so a dropped composition-root identity is
// visible instead of masked by an unconfigured default.
const configuration = resolveConfiguration({ PATH: '/composed/bin', PARALLIX_HOME: '/composed/home' });

function fixture(t: TestContext, denyAdmission = false, currentWork: ProductionApplicationServices['currentWork'] = NO_EXECUTION_ACTIVITY,
  fixtureConfiguration = configuration) {
  t.after(() => { mock.restoreAll(); configureMissionWriteAuthorization(null); });
  const requests: BoardCommandRequest[] = [];
  const borrowedGraphs: unknown[] = [];
  let directReviews = 0;
  let admissionsClosed = 0;
  const mission = fixtureMission('task-nested', { status: 'review', checkpoints: [] });
  const graph = {
    mission: { store: { load: async () => ({ kind: 'found', mission, version: 1 }) } },
    currentWork,
    operatorState: { close: async () => { admissionsClosed++; } },
    presentationCapabilities: { commandController: { dispatch: async (request: BoardCommandRequest) => {
      requests.push(request);
      return denyAdmission ? failure('conflict', 'Another workflow owns this mission') : completed({});
    } } },
  } as unknown as ProductionApplicationServices;
  const missionFactory = async () => graph.mission!;
  const scope: CliCommandContext['scope'] = {
    openServices: async () => graph,
    openWorkflowServices: async () => graph,
    withGraph: async invoke => invoke(graph),
    withMissionFactories: async invoke => invoke(missionFactory),
    withMissionAndGraph: async (invoke, _options, borrowed) => {
      borrowedGraphs.push(borrowed);
      return invoke(missionFactory, graph);
    },
  };
  const registry: Record<string, Command> = {};
  const commands = createLifecycleCommands({ rootDir: '/fixture', packageDir: '/fixture',
    configuration: fixtureConfiguration, scope, active: async () => {}, commands: () => registry });
  Object.assign(registry, commands);
  ownWorkflowCli(registry, async () => graph);
  const integrateOptions: Array<Parameters<typeof integration.default>[1]> = [];
  mock.method(integration, 'default', async (_args: string[], options: Parameters<typeof integration.default>[1]) => {
    assert.ok(options?.reReviewFn);
    integrateOptions.push(options);
    await options.reReviewFn('task-nested', '/fixture');
  });
  mock.method(reviewCli, 'createReviewCommand', () => async () => { directReviews++; });
  // Invoke the internal integration entry deliberately without its outer CLI
  // wrapper: the nested callback must itself retain the admission fallback.
  return { invoke: () => commands.integrate(['task-nested']), requests, borrowedGraphs, graph, integrateOptions,
    commands, directReviews: () => directReviews, admissionsClosed: () => admissionsClosed };
}

// The terminal CLI runtime only carries command/exit fields; the composition
// root must hand its resolved configuration to the integrate adapter, which
// resolves the mission execution context from that identity (TASK-2777).
test('terminal integrate runner retains the composition-root configuration identity (TASK-2777)', async t => {
  const f = fixture(t);
  await f.invoke();
  assert.equal(f.integrateOptions.length, 1);
  const [options] = f.integrateOptions;
  assert.ok(options, 'the terminal integrate route reached the adapter once');
  assert.equal(options.configuration, configuration);
  assert.equal(options.configuration?.storage.parallixHome, '/composed/home');
});

test('unowned integration re-review goes through workflow admission (TASK-2762)', async t => {
  const f = fixture(t);
  await f.invoke();
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].kind, 'review:submit');
  assert.deepEqual(f.requests[0].invocation?.args, ['task-nested']);
  assert.equal(f.directReviews(), 0);
  assert.equal(f.admissionsClosed(), 1);
});

test('refused nested review admission never executes the unowned review (TASK-2762)', async t => {
  const f = fixture(t, true);
  await assert.rejects(async () => f.invoke(), /Another workflow owns this mission/);
  assert.equal(f.directReviews(), 0);
  assert.equal(f.admissionsClosed(), 1);
});

// PX-0109 F115: the composition re-review shim forwards the nested review's
// published refusal on the invocation error callback and keeps it through the
// re-review outcome; flattening a bounded nonzero exit to "not approved"
// would lose the cause before durable settlement.
test('the re-review shim retains the nested refusal on the error callback and the outcome (PX-0109 F115)', async t => {
  const captured: string[] = [];
  const f = fixture(t);
  configureMissionWriteAuthorization({ operationId: 'integrate-owner', assert: async () => {} });
  mock.method(reviewCli, 'createReviewCommand', () => async (_args: string[], options: Record<string, unknown> = {}) => {
    (options.errorFn as ((message: string) => void) | undefined)?.('provider bootstrap failed: model credential missing');
    (options.exit as ((code?: number) => never) | undefined)?.(1);
  });
  mock.method(integration, 'default', async (_args: string[], options: Parameters<typeof integration.default>[1]) => {
    await assert.rejects(async () => options!.reReviewFn!('task-nested', '/fixture'),
      /provider bootstrap failed: model credential missing/);
  });
  await f.commands.integrate(['task-nested'], { errorFn: (message: string) => { captured.push(message); } });
  assert.ok(captured.some(line => /provider bootstrap failed/.test(line)),
    'the refusal reaches the invocation error callback');
});

test('owned integration re-review reuses its graph without a second admission (TASK-2762)', async t => {
  const f = fixture(t);
  configureMissionWriteAuthorization({ operationId: 'integrate-owner', assert: async () => {} });
  await f.invoke();
  assert.equal(f.requests.length, 0);
  assert.equal(f.directReviews(), 1);
  assert.deepEqual(f.borrowedGraphs, [f.graph]);
  assert.equal(f.admissionsClosed(), 0, 'the integration owner retains its borrowed graph');
});

test('standalone integration defers to review within its existing workflow claim (PX-0079)', async t => {
  const f = fixture(t);
  configureMissionWriteAuthorization({ operationId: 'integrate-owner', assert: async () => {} });
  mock.method(integration, 'default', async (_args: string[], options: Parameters<typeof integration.default>[1]) => {
    assert.ok(options?.continueVerification, 'the standalone CLI always provides review continuation');
    await options.continueVerification('task-nested');
  });
  await f.invoke();
  assert.equal(f.directReviews(), 1);
  assert.deepEqual(f.borrowedGraphs, [f.graph]);
  assert.deepEqual(f.requests, [], 'handoff does not try to admit a second operation');
});

test('active borrows the title graph for execution and drains it once (PX-0090.02)', async () => {
  const rootDir = '/fixture';
  let graphOpens = 0;
  let graphCloses = 0;
  let progress: BoardProgressSink | undefined;
  const graph = {
    operatorState: { close: async () => { graphCloses++; } },
    presentationCapabilities: { commandController: {}, boardProjection: {
      buildMissionCard: async () => null,
    } },
  } as unknown as ProductionApplicationServices;
  const scope = {
    openServices: async (_root: string, sink: BoardProgressSink) => {
      graphOpens++;
      progress = sink;
      return graph;
    },
    openWorkflowServices: async () => assert.fail('the controller can use the existing graph'),
  } as unknown as CliCommandContext['scope'];
  const events: unknown[] = [];
  const commands = createLifecycleCommands({
    rootDir, packageDir: rootDir, configuration, scope, commands: () => ({}),
    active: async (_args, options) => {
      const readTitle = options?.missionTitleFn as (_slug: string) => Promise<string | null>;
      const getController = options?.controllerFactory as (_root: string, _sink: BoardProgressSink) => Promise<unknown>;
      await readTitle('task-nested');
      assert.equal(await getController(rootDir, event => { events.push(event); }), graph.presentationCapabilities?.commandController);
      const event = { operationId: 'active', sequence: 1, phase: 'active', message: 'working', timestamp: '2026-12-03T00:00:00Z' };
      progress?.(event);
      assert.deepEqual(events, [event]);
    },
  });
  await commands.active(['task-nested']);
  assert.equal(graphOpens, 1);
  assert.equal(graphCloses, 1);
});


// PX-0109: an admitted draft that aborts after parsing must publish its
// refusal through the invocation's error callback and exit through its bounded
// exit, so the executor retains the refusal instead of the worker dying on
// process.exit before settlement.
test('draft abort after parsing retains the refusal on the invocation callbacks (PX-0109)', async t => {
  const captured: string[] = [];
  const exits: number[] = [];
  const forcedExits: number[] = [];
  t.mock.method(process, 'exit', (code?: number) => { forcedExits.push(code ?? 0); throw Object.freeze({ kind: 'forced-exit' }); });
  const f = fixture(t);
  const token = Object.freeze({ kind: 'command-exit' });
  await assert.rejects(async () => f.commands.draft(['task-nested'], {
    errorFn: (message: string) => { captured.push(message); },
    exitFn: (code?: number): never => { exits.push(code ?? 0); throw token; },
    cwdFn: () => '/fixture',
    resolveMainRepoFn: () => '/fixture',
    ensureRepoExistsFn: () => true,
    ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
    ensureDraftRepoConfigCommittedFn: () => true,
    detectLaunchBaseBranchFn: () => null,
    resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/fixture/task.md', matches: [] }),
    checkBacklogIntegrityFn: () => true,
    ensureMissionBranchFn: () => {},
    conventionalWorktreePathFn: () => '/fixture/missions/task-nested',
    ensureWorktreeFn: () => {},
    runPreDraftHookFn: () => ({ ran: true, ok: false, command: 'fake-pre-draft-hook', exitCode: 2, output: 'hook diagnostic' }),
  }), (error: unknown) => error === token);
  assert.ok(captured.some(line => /pre-draft hook `fake-pre-draft-hook` exited with status 2/.test(line)),
    'the refusal reaches the invocation error callback');
  assert.deepEqual(exits, [1], 'the bounded invocation exit carries the failure');
  assert.deepEqual(forcedExits, [], 'process.exit is never used');
});

// The worktree-setup branch that throws (a Git adapter error such as an
// output-limit failure) publishes its refusal and must exit through the
// invocation's bounded exit, never the default process.exit, so the executor
// retains the refusal instead of dying before settlement (PX-0109).
test('a throwing worktree setup retains the refusal on the invocation callbacks (PX-0109)', async t => {
  const captured: string[] = [];
  const exits: number[] = [];
  const forcedExits: number[] = [];
  t.mock.method(process, 'exit', (code?: number) => { forcedExits.push(code ?? 0); throw Object.freeze({ kind: 'forced-exit' }); });
  const f = fixture(t);
  const token = Object.freeze({ kind: 'command-exit' });
  await assert.rejects(async () => f.commands.draft(['task-nested'], {
    errorFn: (message: string) => { captured.push(message); },
    exitFn: (code?: number): never => { exits.push(code ?? 0); throw token; },
    cwdFn: () => '/fixture',
    resolveMainRepoFn: () => '/fixture',
    ensureRepoExistsFn: () => true,
    ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
    ensureDraftRepoConfigCommittedFn: () => true,
    detectLaunchBaseBranchFn: () => null,
    resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/fixture/task.md', matches: [] }),
    checkBacklogIntegrityFn: () => true,
    ensureMissionBranchFn: () => {},
    conventionalWorktreePathFn: () => '/fixture/missions/task-nested',
    // Forward draftSetup's options into the production helper while the Git
    // adapter surfaces an output-limit failure — the throw surface the
    // helper's worktree-add catch branch handles.
    ensureWorktreeFn: (mainRepo: string, targetWorktree: string, branchName: string,
      helperOptions: NonNullable<Parameters<typeof ensureWorktree>[3]>) => ensureWorktree(mainRepo, targetWorktree, branchName, {
        ...helperOptions,
        gitFn: () => { throw new CommandOutputLimitError('git worktree add', 'ENOBUFS', null, 'the bounded capture rejected the output'); },
      }),
  }), (error: unknown) => error === token);
  assert.ok(captured.some(line => /Could not create worktree/.test(line)),
    'the refusal reaches the invocation error callback');
  assert.deepEqual(exits, [1], 'the bounded invocation exit carries the failure');
  assert.deepEqual(forcedExits, [], 'process.exit is never used');
});

// A worktree failure whose bounded exit binding returns must still stop
// setup: a returning DraftExit cannot fall through to the pre-draft hook or
// the scaffold steps at a failed checkout path (PX-0109).
test('a returning worktree exit stops draft setup before the later steps (PX-0109)', async t => {
  const captured: string[] = [];
  const exits: number[] = [];
  const hookRuns: string[] = [];
  const graphifyRuns: string[] = [];
  const f = fixture(t);
  await f.commands.draft(['task-nested'], {
    errorFn: (message: string) => { captured.push(message); },
    // A returning DraftExit: the exit callback records and returns instead of
    // throwing the bounded token.
    exitFn: (code?: number) => { exits.push(code ?? 0); },
    cwdFn: () => '/fixture',
    resolveMainRepoFn: () => '/fixture',
    ensureRepoExistsFn: () => true,
    ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
    ensureDraftRepoConfigCommittedFn: () => true,
    detectLaunchBaseBranchFn: () => null,
    resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/fixture/task.md', matches: [] }),
    checkBacklogIntegrityFn: () => true,
    ensureMissionBranchFn: () => {},
    conventionalWorktreePathFn: () => '/fixture/missions/task-nested',
    // The production helper with a throwing git worktree add surfaces the
    // refusal at the failed checkout path.
    ensureWorktreeFn: (mainRepo: string, targetWorktree: string, branchName: string,
      helperOptions: NonNullable<Parameters<typeof ensureWorktree>[3]>) => ensureWorktree(mainRepo, targetWorktree, branchName, {
        ...helperOptions,
        gitFn: () => { throw new CommandOutputLimitError('git worktree add', 'ENOBUFS', null, 'the bounded capture rejected the output'); },
      }),
    runPreDraftHookFn: () => { hookRuns.push('hook'); return { ran: false, ok: true }; },
    ensureGraphifyWorkspaceFn: () => { graphifyRuns.push('graphify'); return true; },
  });
  assert.ok(captured.some(line => /Could not create worktree/.test(line)),
    'the refusal reaches the invocation error callback');
  assert.deepEqual(exits, [1], 'the returning exit callback still carries the failure');
  assert.deepEqual(hookRuns, [], 'the pre-draft hook is skipped after the worktree failure');
  assert.deepEqual(graphifyRuns, [], 'the graphify workspace is skipped after the worktree failure');
});

// A typed workflow port can reject with a non-Error value after the running
// fact: only the bounded invocation exit token skips the blocked publication,
// so unrelated non-Error rejections keep their failure frame (PX-0109).
test('a non-Error workflow rejection retains its blocked publication (PX-0109)', async t => {
  const activity = memoryExecutionActivity();
  const f = fixture(t, false, new ExecutionActivityRecorder(activity));
  const publications: Array<{ state: string; reason: string | null }> = [];
  const publish = activity.publish;
  activity.publish = async (event, source) => {
    publications.push({ state: event.state, reason: event.blockedReason });
    await publish(event, source);
  };
  await assert.rejects(async () => f.commands.draft(['task-nested'], {
    errorFn: () => {},
    exitFn: () => { throw Object.freeze({ kind: 'command-exit' }); },
    cwdFn: () => '/fixture',
    resolveMainRepoFn: () => '/fixture',
    ensureRepoExistsFn: () => true,
    ensureStandaloneMissionBaselineFn: () => ({ committed: false }),
    ensureDraftRepoConfigCommittedFn: () => true,
    detectLaunchBaseBranchFn: () => null,
    resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/fixture/task.md', matches: [] }),
    checkBacklogIntegrityFn: () => true,
    // A typed workflow port rejection that is not an Error.
    ensureMissionBranchFn: () => { throw 'launcher refused'; },
    conventionalWorktreePathFn: () => '/fixture/missions/task-nested',
    ensureWorktreeFn: () => {},
  }), (error: unknown) => error === 'launcher refused');
  assert.ok(publications.some(p => p.state === 'blocked' && p.reason === 'draft operation cannot continue autonomously'),
    `the non-Error rejection keeps its blocked publication: ${JSON.stringify(publications)}`);
});

// Exercise the production exit adapter inside the same activity/owner nesting
// as the executor. Only storage, process launch and integration effects are doubled.
async function integrationCompletion(t: TestContext, control: { code?: 0 | 1; error?: Error; cleanup?: Error; resolutionFailure?: string;
  mission?: ReturnType<typeof fixtureMission>; pendingRepair?: { refusal: string }; configuration?: typeof configuration } = {}) {
  const activity = memoryExecutionActivity();
  const f = fixture(t, false, new ExecutionActivityRecorder(activity), control.configuration);
  if (control.pendingRepair) {
    // The nested review fails at provider bootstrap: it publishes the refusal
    // on the invocation error callback and exits through the bounded exit.
    const refusal = control.pendingRepair.refusal;
    mock.method(reviewCli, 'createReviewCommand', () => async (_args: string[], options: Record<string, unknown> = {}) => {
      (options.errorFn as ((message: string) => void) | undefined)?.(refusal);
      (options.exit as ((code?: number) => never) | undefined)?.(1);
    });
  }
  const diagnostics: string[] = [];
  mock.method(log, 'fail', (message: string) => { diagnostics.push(message); });
  const publications: Array<{ phase: string; state: string; reason: string | null }> = [];
  const publish = activity.publish;
  activity.publish = async (event, source) => {
    publications.push({ phase: event.phase, state: event.state, reason: event.blockedReason });
    await publish(event, source);
  };
  const mission = control.mission ?? fixtureMission('task-nested', { status: 'integration' });
  const loadMission = async () => ({ kind: 'found' as const, mission, version: 1 as MissionVersion });
  f.graph.mission!.store.load = loadMission;
  let row = workflowOperation({ id: 'integration-owner', requestKey: 'integration-owner',
    missionId: mission.id, repositoryId: mission.repositoryId, command: 'integrate:merge',
    generation: 0, phase: 'accepted', owner: null, providerStarted: false, agent: null, reviewer: null,
    originalStatus: 'integration', previousAssignee: null, reason: null,
    createdAt: '2026-11-02T10:00:00Z', updatedAt: '2026-11-02T10:00:00Z' });
  const operations: WorkflowOperationStore = {
    activity, readOnly: work => work(), transaction: work => work(),
    get: async () => row, byRequest: async () => row, current: async () => row,
    open: async () => [row], latest: async () => row, latestByMission: async () => [row],
    insert: async value => { row = value; }, replace: async value => { row = value; },
  };
  const service = new WorkflowOperationService(operations, f.graph.mission!.store,
    { canExecute: () => true, async dispatch<T>() { return completed({} as T); } },
    { identity: () => ({ pid: 100, identity: 'fixture' }), launch: async () => {},
      alive: async () => true, stop: async () => true },
    mission.repositoryId, async () => 'codex', async () => {});
  const productionPorts = integration.createIntegratePorts();
  productionPorts.missionPaths.inferSlug = () => mission.id;
  // The checkouts are the composition's to resolve; this suite doubles storage,
  // process launch and integration effects, so it supplies that resolution too.
  const ports = {
    ...productionPorts,
    missionContext: {
      resolve: () => control.resolutionFailure
        ? { ok: false as const, reason: control.resolutionFailure }
        : { ok: true as const, context: missionExecutionContext({ missionId: mission.id, missionWorktree: `/fixture/${mission.id}`, baseWorktree: '/fixture', baseBranch: 'main' }) },
    },
  };
  let released = false;
  ports.process.claimIntegration = async () => async () => { released = true; if (control.cleanup) { throw control.cleanup; } };
  mock.method(integration, 'default', (args: string[], options: Parameters<typeof integration.default>[1]) =>
    runIntegrateEntry(args, options!, ports, {
      runIntegration: control.pendingRepair
        ? async (slugArg, _request, _runOptions, seams) => {
          // The production pending-repair gate sends the repaired revision
          // back through the composition-provided re-review seam.
          await reviewBeforeIntegration(slugArg, '/fixture/task-nested', ports.landing, seams.reReviewFn);
          return 0 as const;
        }
        : async () => { if (control.error) { throw control.error; } return control.code ?? 0; },
      restoreTemporaryStash: () => 0,
    }));
  let status: number | undefined;
  await service.run(row.id, async () => {
    configureMissionWriteAuthorization({ operationId: row.id, assert: async () => {},
      activity: (event, source) => service.activity(row.id, row.generation, event, source) });
    try {
      status = await commandInvocation(exitFn => main(['integrate', mission.id], {
        commandFns: f.commands, exitFn, cwdFn: () => '/fixture', runtime: resolveConfiguration({}).runtime,
        ensureStandaloneGitRepoFn: () => ({}), loadAliasesFn: () => ({}),
      }));
      return status === 0 ? completed({}) : failure('execution', `Workflow exited with status ${status}`, [],
        failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: status }));
    } finally { configureMissionWriteAuthorization(null); }
  });
  return { status, row, publications, released, diagnostics,
    snapshot: (await activity.loadCurrentWork())[0],
    facts: projectExecutionActivity(await activity.loadCurrentWork(), { nowMs: Date.now(), ttlMs: 300000 }).get(mission.id)! };
}

test('successful CLI integration exit ends its activity without a false blocker (px-0024)', async t => {
  const f = await integrationCompletion(t);
  assert.equal(f.status, 0);
  assert.equal(f.row.phase, 'completed');
  assert.equal(f.released, true);
  assert.equal(f.facts.blockingReason, null);
  assert.equal(f.facts.currentWork, null);
  assert.ok(f.publications.some(event => event.phase === 'integrate' && event.state === 'ended'));
  assert.ok(!f.publications.some(event => event.state === 'blocked'));
  assert.equal(f.snapshot.frames.length, 0);
});

for (const control of [
  { name: 'nonzero exit', code: 1 as const, reason: 'px integrate task-nested exited with status 1' },
  { name: 'missing checkout', resolutionFailure: 'Mission checkout is missing. Restore the recorded worktree.',
    reason: 'px integrate task-nested exited with status 1: Mission checkout is missing. Restore the recorded worktree.' },
  { name: 'workflow exception', error: new Error('landing failed'), reason: 'px integrate task-nested exited with status 1: Integration failed: landing failed' },
  { name: 'cleanup', cleanup: new Error('release failed'), reason: 'release failed' },
]) {
  test(`CLI integration preserves ${control.name} failure (px-0024)`, async t => {
    const f = await integrationCompletion(t, control);
    assert.equal(f.row.phase, 'blocked');
    assert.notEqual(f.status, 0);
    assert.equal(f.facts.blockingReason, control.reason);
    assert.equal(f.released, true);
    if (control.error) { assert.ok(f.diagnostics.some(message => message.includes(control.error!.message))); }
    assert.ok(f.publications.some(event => event.state === 'blocked' && event.reason === control.reason));
    assert.ok(!f.publications.some(event => event.phase === 'integrate' && event.state === 'ended'));
  });
}

// PX-0109 F115: on the pending integration-repair command path, a nested
// review that fails at provider bootstrap must carry its published refusal
// through the composition re-review seam, so the settled operation and its
// activity retain the cause instead of a causeless "not approved" frame.
test('the pending integration-repair re-review refusal settles through the composition boundary (PX-0109 F115)', async t => {
  const review = revokeApprovedDecision(approvedReview('task-nested'), 1, {
    revokedAt: '2026-12-14T09:00:00Z',
    revokedBy: 'workflow',
    reason: 'Gate failed before interruption',
    cause: { kind: 'integration-gate-failure', gate: 'unit', command: 'npm test', log: 'F115 fixture' },
  });
  const f = await integrationCompletion(t, {
    mission: fixtureMission('task-nested', { status: 'review', rawStatus: 'review', checkpoints: [], review }),
    pendingRepair: { refusal: 'provider bootstrap failed: model credential missing' },
  });
  assert.equal(f.status, 1);
  assert.equal(f.row.phase, 'blocked');
  assert.equal(f.released, true);
  assert.match(f.facts.blockingReason ?? '',
    /Review of task-nested could not run: provider bootstrap failed: model credential missing/);
  assert.ok(f.publications.some(event => event.state === 'blocked'
    && /provider bootstrap failed: model credential missing/.test(event.reason ?? '')),
  `the settled blocked reason retains the refusal: ${JSON.stringify(f.publications)}`);
});

// PX-0109 F117: with a credential redactor configured, the retained refusal
// must be normalised and redacted before it enters the durable activity path:
// the settled operation reason, the activity projection and the child blocked
// publication all carry the masked form, never the raw credential.
test('the pending integration-repair refusal is redacted before durable settlement when a redactor is configured (PX-0109 F117)', async t => {
  const review = revokeApprovedDecision(approvedReview('task-nested'), 1, {
    revokedAt: '2026-12-14T09:00:00Z',
    revokedBy: 'workflow',
    reason: 'Gate failed before interruption',
    cause: { kind: 'integration-gate-failure', gate: 'unit', command: 'npm test', log: 'F117 fixture' },
  });
  const f = await integrationCompletion(t, {
    mission: fixtureMission('task-nested', { status: 'review', rawStatus: 'review', checkpoints: [], review }),
    pendingRepair: { refusal: 'provider bootstrap failed: token=abcdefghijklmnopqrstuvwx' },
    configuration: resolveConfiguration({ PATH: '/composed/bin', PARALLIX_HOME: '/composed/home', PARALLIX_CREDENTIAL_REDACTOR: '1' }),
  });
  assert.equal(f.status, 1);
  assert.equal(f.row.phase, 'blocked');
  const redacted = 'provider bootstrap failed: token=<redacted>';
  assert.match(f.row.reason ?? '', /token=<redacted>/, 'the settled operation retains the redacted refusal');
  assert.ok(!/abcdefghijklmnopqrstuvwx/.test(f.row.reason ?? ''), 'the settled operation never carries the raw credential');
  assert.match(f.facts.blockingReason ?? '', /token=<redacted>/);
  assert.ok(f.publications.some(event => event.state === 'blocked' && (event.reason ?? '').includes(redacted)),
    `a blocked publication retains the redacted refusal: ${JSON.stringify(f.publications)}`);
  assert.ok(!/abcdefghijklmnopqrstuvwx/.test(JSON.stringify(f.publications)),
    `no durable publication carries the raw credential: ${JSON.stringify(f.publications)}`);
});
