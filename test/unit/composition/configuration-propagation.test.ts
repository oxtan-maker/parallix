// Cross-factory composition contract. External storage, processes and provider
// calls are doubled; the configuration-bearing factories remain production code.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mockModule, installModuleMocks, importFresh } from '../../lib/module-mock.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { agentFamily } from '../../../src/domain/agents.js';
import type { WorkflowOperation } from '../../../src/domain/workflow-operation.js';
import { NO_EXECUTION_ACTIVITY } from '../../../src/application/recording/execution-activity-recorder.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { fixtureMission, pendingReview, requestedChangesReview } from '../../fixtures/mission-builders.js';
import { applyImplementerCommand, changeRevision } from '../../../src/domain/review.js';
import { setLauncherHealthProbe } from '../../../src/adapters/agents/launcher-probes.js';

const agents = mockModule<typeof import('../../../src/adapters/agents/agents.js')>('../../../src/adapters/agents/agents.js', import.meta.url);
const selection = mockModule<typeof import('../../../src/adapters/agents/launcher-selection.js')>('../../../src/adapters/agents/launcher-selection.js', import.meta.url);
const git = mockModule<typeof import('../../../src/adapters/git/git.js')>('../../../src/adapters/git/git.js', import.meta.url);
const backlog = mockModule<typeof import('../../../src/adapters/backlog/backlog.js')>('../../../src/adapters/backlog/backlog.js', import.meta.url);
const paths = mockModule<typeof import('../../../src/adapters/filesystem/mission-utils.js')>('../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
const provider = mockModule<typeof import('../../../src/adapters/review/review-adapter.js')>('../../../src/adapters/review/review-adapter.js', import.meta.url);
const rebase = mockModule<typeof import('../../../src/adapters/rebase/rebase-workflow-adapter.js')>('../../../src/adapters/rebase/rebase-workflow-adapter.js', import.meta.url);
const workflow = mockModule<typeof import('../../../src/application/rebase-workflow.js')>('../../../src/application/rebase-workflow.js', import.meta.url);
const reviewPreparation = mockModule<typeof import('../../../src/adapters/cli/commands/review-preparation.js')>('../../../src/adapters/cli/commands/review-preparation.js', import.meta.url);
const repair = mockModule<typeof import('../../../src/adapters/cli/commands/repair-review-preparation.js')>('../../../src/adapters/cli/commands/repair-review-preparation.js', import.meta.url);
const execution = mockModule<typeof import('../../../src/adapters/git/mission-execution-context.js')>('../../../src/adapters/git/mission-execution-context.js', import.meta.url);
const integration = mockModule<typeof import('../../../src/adapters/cli/commands/integrate.js')>('../../../src/adapters/cli/commands/integrate.js', import.meta.url);
const registry = mockModule<typeof import('../../../src/composition/cli-command-registry.js')>('../../../src/composition/cli-command-registry.js', import.meta.url);
const execute = mockModule<typeof import('../../../src/adapters/mission/execute-mission-adapters.js')>('../../../src/adapters/mission/execute-mission-adapters.js', import.meta.url);
const reviewPersistence = mockModule<typeof import('../../../src/composition/review-persistence.js')>('../../../src/composition/review-persistence.js', import.meta.url);
await installModuleMocks();
const { createDefaultExecuteMissionRuntime, createExecuteMissionPorts } = await import('../../../src/adapters/mission/execute-mission-adapters.js');
const { createReviewLoopPorts } = await importFresh<typeof import('../../../src/adapters/review/review-loop.js')>('../../../src/adapters/review/review-loop.js', import.meta.url);
const { createLauncherProbe } = await import('../../../src/adapters/agents/launcher-availability.js');
const { createBoardIntegrateService, createProductionApplicationServices } = await importFresh<typeof import('../../../src/composition/application-services.js')>('../../../src/composition/application-services.js', import.meta.url);
const { reviewVerbPorts } = await importFresh<typeof import('../../../src/composition/cli-review-verbs.js')>('../../../src/composition/cli-review-verbs.js', import.meta.url);
const { bindBoardReviewEntryAvailability, bindReviewEntryAvailability } = await import('../../../src/composition/review-entry-availability.js');

const configuration = resolveConfiguration({ PATH: '/composed/bin', PARALLIX_HOME: '/composed/home', TASK_CONFIGURATION: 'composed' });
const executionContext = { missionId: 'task-fixture', missionWorktree: '/external/mission', missionBranch: 'mission/task-fixture', baseWorktree: '/external/base', baseBranch: 'main' } as const;

test('child verdict and resolution producers retain composed configuration (px-0042.02 F9)', async t => {
  const original = reviewPersistence.bindReviewPersistence;
  const observed: string[] = [];
  t.mock.method(reviewPersistence, 'bindReviewPersistence', (...args: Parameters<typeof original>) => ({
    ...original(...args),
    consumeReviewerArtifacts: async (_slug: string, _reviewer: string, options: { configuration?: unknown }) => {
      assert.strictEqual(options.configuration, configuration); observed.push('verdict');
      return { consumed: true, ok: true };
    },
    consumeImplementerArtifacts: async (_slug: string, _implementer: string, options: { configuration?: unknown }) => {
      assert.strictEqual(options.configuration, configuration); observed.push('resolve');
      return { consumed: true, ok: true };
    },
  }));
  const ports = reviewVerbPorts({ rootDir: '/isolated/repo', configuration });
  await ports.consumeReviewerOutput('task-fixture', 'codex', { findings: [], comment: null, verdict: 'comment', turn: 'agent', authority: 'reviewer' }, executionContext, 1);
  await ports.consumeImplementerOutput('task-fixture', 'codex', { items: [], evidence: ['fixed'], blockedReason: null, disposition: 'CHANGES_MADE' }, executionContext, 1);
  assert.deepEqual(observed, ['verdict', 'resolve']);
});

function boundaries(t: TestContext) {
  t.mock.method(git, 'git', () => ({ status: 0, stdout: '', stderr: '' }));
  t.mock.method(paths, 'findMissionDir', () => null);
  t.mock.method(paths, 'missionBranchName', () => 'mission/task-fixture');
  t.mock.method(backlog, 'resolveTaskFile', () => ({ ok: true, taskFile: '/fixture/task.md', matches: ['/fixture/task.md'] }));
  t.mock.method(provider, 'isProviderEnabled', () => true);
}

for (const route of ['review', 'handoff'] as const) {
 test(`nested ${route} rebase factory retains configuration identity (TASK-2709, TASK-2744)`, async t => {
  boundaries(t);
  const original = rebase.createRebaseWorkflowPort;
  let factories = 0;
  let probes = 0;
  t.mock.method(rebase, 'createRebaseWorkflowPort', (options: Parameters<typeof original>[0]) => {
    factories++;
    assert.strictEqual(options?.configuration, configuration);
    return original(options);
  });
  t.mock.method(agents, 'workflowLauncherStatus', (_agent: string, _root: string, resolved: unknown) => {
    probes++;
    assert.strictEqual(resolved, configuration);
    return { supported: true };
  });
  t.mock.method(workflow, 'runRebaseWorkflow', async (_args: string[], port: ReturnType<typeof original>) => {
    assert.deepEqual(port.resolveExecutionContext('task-fixture', '/web-host'), { ok: true, context: executionContext });
    assert.equal(port.workflowLauncherStatus('codex', executionContext.missionWorktree).supported, true);
  });
  if (route === 'review') {
    const ports = createReviewLoopPorts('task-fixture', { executionContext }, { configuration, log: () => {}, error: () => {} });
    assert.equal((await ports.preReview.rebase()).ok, true);
  } else {
    assert.equal((await reviewPreparation.createReviewPreparationPorts(configuration).rebase.rebaseBeforeReviewRound('task-fixture', {
      executionContext, log: () => {}, error: () => {}, isForgejoReviewEnabledFn: () => true,
    })).ok, true);
  }
  assert.equal(factories, 1);
  assert.equal(probes, 1);
});

}

test('launcher availability passes composed configuration to discovery (TASK-2724)', t => {
  boundaries(t);
  let probes = 0;
  t.mock.method(selection, 'workflowLauncherStatus', (_agent: string, _root: string, resolved: unknown) => {
    probes++;
    assert.strictEqual(resolved, configuration);
    return { supported: true };
  });
  const probe = createLauncherProbe({ configuration, worktree: '/fixture' });
  assert.equal(probe(agentFamily('codex')).available, true);
  assert.equal(probe(agentFamily('codex')).available, true);
  assert.equal(probes, 1);
});

test('Review recovery reuses launcher health across cards and refreshes it at admission (TASK-2882.01)', async t => {
  t.mock.method(agents, 'defaultIsAgentBlockedNow', async () => false);
  t.mock.method(provider, 'isProviderEnabled', () => true);
  const unexpected = t.mock.fn(() => ({ ok: true }));
  setLauncherHealthProbe(unexpected);
  t.after(() => setLauncherHealthProbe(() => ({ ok: true })));
  let replacementReady = true;
  const probe = t.mock.fn((runner: string) => ({ supported: runner === 'opencode' && replacementReady, health: 'missing' }));
  const launcherProbe = createLauncherProbe({ probe });
  const read = bindBoardReviewEntryAvailability(id => `/isolated/${id}`, {
    configuration: resolveConfiguration(process.env), launcherProbe, headForWorktree: () => 'fixture-revision',
    gitFn: () => ({ status: 0, stdout: 'fixture-revision', stderr: '' }),
  });
  const missions = ['task-one', 'task-two'].map(id => fixtureMission(id, { status: 'review', review: pendingReview(id) }));
  for (const mission of [...missions, ...missions]) { assert.equal(await read(mission, false), null); }
  const runners = () => probe.mock.calls.map(call => call.arguments[0]).sort();
  assert.deepEqual(runners(), ['claude', 'codex', 'opencode']);
  replacementReady = false;
  assert.equal(await read(missions[0], false), null, 'the Board had advertised Resume from the warm observation');
  assert.match(String((await read(missions[0], true))?.detail), /No runnable reviewer route/);
  const admissionProbes = runners();
  assert.deepEqual(admissionProbes, ['claude', 'claude', 'codex', 'codex', 'opencode', 'opencode']);
  assert.match(String((await read(missions[0], false))?.detail), /No runnable reviewer route/, 'the refusal removes the stale offer');
  assert.deepEqual(runners(), admissionProbes);
  assert.equal(unexpected.mock.callCount(), 0, 'fallback nomination uses the same launcher observations');
});

test('Review recovery uses the mission worktree across routing reads (TASK-2882.01 F5)', async t => {
  const worktree = executionContext.missionWorktree;
  const eligible: typeof agents.eligibleAgentsForStep = (_step, options) =>
    options?.worktree === worktree ? ['claude'] : ['codex'];
  const blocked: typeof agents.defaultIsAgentBlockedNow = async (_agent, _config, _route, root) => root !== worktree;
  const configRead = t.mock.method(agents, 'eligibleAgentsForStep', eligible);
  const blockRead = t.mock.method(agents, 'defaultIsAgentBlockedNow', blocked);
  const launcher = t.mock.fn((family: string) => ({ supported: family === 'claude' }));
  const mission = fixtureMission('task-fixture', { status: 'review', review: pendingReview('task-fixture') });
  const read = bindBoardReviewEntryAvailability(() => worktree, {
    configuration, headForWorktree: () => 'fixture-revision', launcherProbe: createLauncherProbe({ probe: launcher }),
  });
  assert.equal(await read(mission, false), null);
  assert.equal(await read(mission, true), null);
  assert.deepEqual(configRead.mock.calls.map(call => call.arguments[1]?.worktree), [worktree, worktree]);
  assert.deepEqual(blockRead.mock.calls.map(call => call.arguments[3]), [worktree, worktree]);
  assert.deepEqual(launcher.mock.calls.map(call => call.arguments[0]), ['claude', 'claude']);
});

test('fresh settled-review routing probes the reviewer pool concurrently and shares the results with the Board (TASK-2882.01 F12)', async t => {
  const eligible = ['claude', 'vibe', 'opencode', 'qwen'];
  t.mock.method(agents, 'eligibleAgentsForStep', () => eligible);
  t.mock.method(agents, 'defaultIsAgentBlockedNow', async () => false);
  const nominate: typeof agents.selectAgent = (_step, options) => eligible.find(family => options?.launcherStatus?.(family).supported)!;
  t.mock.method(agents, 'selectAgent', nominate);
  t.mock.method(provider, 'isProviderEnabled', () => true);
  const prior = requestedChangesReview('task-fixture', { startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T11:00:00Z' });
  const decision = prior.rounds[0].decision;
  assert.equal(decision?.kind, 'changes-requested');
  const revision = changeRevision('repaired-candidate');
  const review = applyImplementerCommand(prior, { type: 'submit-resolution', respondedAt: '2026-08-04T12:00:00Z',
    resultingRevision: revision, resolutions: decision.findings.map(finding => ({ findingId: finding.id, kind: 'fixed', evidence: 'candidate' })),
  });
  const mission = fixtureMission('task-fixture', { status: 'review', assignee: agentFamily('codex'), review });
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let warm = false;
  const probeAsync = t.mock.fn(async (runner: string) => {
    if (warm) { await slow; }
    return { supported: runner === 'claude' };
  });
  const syncProbe = t.mock.fn((runner: string) => ({ supported: runner === 'claude' }));
  const read = bindBoardReviewEntryAvailability(() => executionContext.missionWorktree, {
    configuration, gitFn: () => ({ status: 0, stdout: revision, stderr: '' }),
    launcherProbe: createLauncherProbe({ probe: syncProbe, probeAsync }),
  });
  assert.equal(await read(mission, false), null);
  warm = true;
  const admission = read(mission, true);
  try {
    await new Promise<void>(resolve => { setImmediate(resolve); });
    const freshRunners = probeAsync.mock.calls.slice(eligible.length).map(call => call.arguments[0]);
    assert.deepEqual(freshRunners.sort(), [...eligible].sort(), 'all fresh probes start before any slow probe completes');
  } finally { release(); }
  assert.equal(await admission, null);
  assert.equal(await read(mission, false), null);
  assert.equal(probeAsync.mock.callCount(), 2 * eligible.length);
  assert.equal(syncProbe.mock.callCount(), 0);
});

test('a claimed Review refusal expires launcher health from before settlement (TASK-2882.01 F6)', async t => {
  t.mock.method(agents, 'defaultIsAgentBlockedNow', async () => false);
  t.mock.method(agents, 'eligibleAgentsForStep', () => ['claude']);
  t.mock.method(provider, 'isProviderEnabled', () => true);
  let now = 100;
  let available = true;
  const launcher = t.mock.fn(() => ({ supported: available, health: 'missing' }));
  t.mock.method(agents, 'workflowLauncherStatus', () => ({ ...launcher(), agent: 'claude', detail: 'fixture' }));
  t.mock.method(agents, 'selectAgent', () => { throw new Error('No replacement reviewer'); });
  const mission = fixtureMission('task-fixture', { status: 'review', review: pendingReview('task-fixture') });
  const options = { configuration, headForWorktree: () => 'fixture-revision' };
  const read = bindBoardReviewEntryAvailability(() => executionContext.missionWorktree,
    { ...options, launcherProbe: createLauncherProbe({ now: () => now, probe: launcher }) });
  const workerRead = bindReviewEntryAvailability(() => executionContext.missionWorktree, options);
  assert.equal(await read(mission, false), null);
  now++;
  assert.equal(await read(mission, true), null, 'the fresh admission probe succeeds');
  available = false;
  now++;
  assert.match(String((await workerRead(mission))?.detail), /No runnable reviewer route/);
  const settled: WorkflowOperation = {
    id: 'refused-review', repositoryId: mission.repositoryId, missionId: mission.id, requestKey: 'resume',
    command: 'review:submit', phase: 'blocked', generation: 1, providerStarted: false,
    agent: null, reviewer: null, owner: { pid: 1, identity: 'fixture' }, reason: 'refused',
    originalStatus: 'review', previousAssignee: null, createdAt: new Date(101).toISOString(), updatedAt: new Date(now).toISOString(),
  };
  assert.match(String((await read(mission, false, settled))?.detail), /No runnable reviewer route/);
  const probes = launcher.mock.callCount();
  assert.match(String((await read(mission, false, settled))?.detail), /No runnable reviewer route/);
  assert.equal(launcher.mock.callCount(), probes);
});

test('fresh Board admissions sample their own launcher health while an earlier probe is pending (TASK-2882.01 F19)', async t => {
  t.mock.method(agents, 'defaultIsAgentBlockedNow', async () => false);
  t.mock.method(agents, 'eligibleAgentsForStep', () => ['claude']);
  t.mock.method(agents, 'selectAgent', () => { throw new Error('No replacement reviewer'); });
  t.mock.method(provider, 'isProviderEnabled', () => true);
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let healthy = true;
  const launcher = t.mock.fn(async () => {
    const supported = healthy;
    if (supported) { await slow; }
    return { supported, health: 'missing' };
  });
  const read = bindBoardReviewEntryAvailability(id => `/isolated/${id}`, {
    configuration, headForWorktree: () => 'fixture-revision',
    launcherProbe: createLauncherProbe({ now: () => 100, probeAsync: launcher }),
  });
  const [first, second] = ['task-first', 'task-second'].map(id =>
    fixtureMission(id, { status: 'review', review: pendingReview(id) }));
  const earlier = read(first, true);
  try {
    await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.equal(launcher.mock.callCount(), 1);
    healthy = false;
    const later = read(second, true);
    await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.equal(launcher.mock.callCount(), 2);
    assert.match(String((await later)?.detail), /No runnable reviewer route/);
  } finally { release(); }
  assert.equal(await earlier, null);
  assert.match(String((await read(second, false))?.detail), /No runnable reviewer route/, 'the slower older result cannot replace the fresh refusal');
  assert.equal(launcher.mock.callCount(), 2);
});

test("execution runtime binds review preparation and repair-review preparation configuration (TASK-2744)", async t => {
  boundaries(t);
  let calls = 0;
  t.mock.method(reviewPreparation, "performReviewPreparation", async (_slug: string, options: { configuration?: unknown }) => {
    assert.strictEqual(options.configuration, configuration); calls++; return { ok: true };
  });
  t.mock.method(repair, 'default', async (_slug: string, _root: string, _error: string, options: { configuration?: unknown }) => {
    assert.strictEqual(options.configuration, configuration); calls++; return { repaired: true };
  });
  const runtime = createDefaultExecuteMissionRuntime(configuration);
  await runtime.performReviewPreparation('task-fixture', { executionContext: missionExecutionContext({ missionId: 'task-fixture', missionWorktree: '/fixture' }) });
  await runtime.repairReviewPreparation('task-fixture', '/fixture', 'failure', {});
  assert.equal(calls, 2);
});

test('execute repair passes the resolved checkout and preferred agent to the shared launcher', async t => {
  boundaries(t);
  let launches = 0;
  t.mock.method(agents, 'workflowLauncherStatus', () => assert.fail('launcher availability belongs to startAgent'));
  t.mock.method(agents, 'startAgent', async (step: string, options: NonNullable<Parameters<typeof agents.startAgent>[1]>) => {
    assert.equal(step, 'active');
    assert.equal(options.worktree, executionContext.missionWorktree);
    assert.strictEqual(options.configuration, configuration);
    assert.equal(options.agent, 'codex');
    launches++;
    return { agent: 'custom', result: { status: 0 } };
  });
  const store = { load: async () => ({ kind: 'missing' as const }), save: async () => { throw new Error('unused'); }, saveWithTransition: async () => { throw new Error('unused'); } };
  const ports = createExecuteMissionPorts('/web-host', { configuration, missionTransitionStore: store });
  const launch = await ports.repairLaunch.launch({ slug: 'task-fixture', worktree: executionContext.missionWorktree, agent: 'codex', prompt: 'repair' });
  assert.equal(launch?.agent, 'custom');
  assert.equal(launches, 1);
});

test('an already composed integration Git port forwards to the current adapter with options', t => {
  const ports = integration.createIntegratePorts(configuration);
  const expected = { signal: null, status: 0, stdout: 'verified\n', stderr: '' };
  const args = ['rev-parse', 'HEAD'];
  const options = { cwd: executionContext.missionWorktree, maxBuffer: 4096 };
  t.mock.method(git, 'git', (actualArgs: string[], actualOptions: unknown) => {
    assert.equal(actualArgs, args);
    assert.equal(actualOptions, options);
    return expected;
  });
  assert.equal(ports.git.git(args, options), expected);
});

test('board integration observation and nested adapter retain configuration', async t => {
  boundaries(t);
  let observations = 0;
  let integrations = 0;
  t.mock.method(execution, 'observeMissionCheckout', (_slug: string, _root: string, resolved: unknown) => {
    assert.strictEqual(resolved, configuration); observations++;
    return { ok: true, missionWorktree: '/fixture', baseBranch: 'main' };
  });
  t.mock.method(integration, 'default', async (_args: string[], options: { configuration?: unknown; executionRoot?: unknown; executionContext?: unknown }) => {
    assert.strictEqual(options.configuration, configuration);
    // The board only locates the repository; the entry resolves the checkouts under its claim.
    assert.equal(options.executionRoot, '/fixture');
    assert.equal(options.executionContext, undefined); integrations++;
  });
  // The adapter is doubled, so the service never loads Mission persistence.
  const mission = {} as Parameters<typeof createBoardIntegrateService>[0];
  const service = createBoardIntegrateService(mission, NO_EXECUTION_ACTIVITY, configuration, '/fixture');
  await service.execute(['task-fixture']);
  assert.equal(observations, 1);
  assert.equal(integrations, 1);
});

test('board integration returns the workflow’s concrete exit reason (PX-0095.11)', async t => {
  boundaries(t);
  const reason = 'Mission checkout is missing. Restore the recorded worktree.';
  t.mock.method(integration, 'default', async (_args: string[], options: { exitFn: (_status: number, _reason: string) => void }) => {
    options.exitFn(1, reason);
  });
  const mission = {} as Parameters<typeof createBoardIntegrateService>[0];
  const service = createBoardIntegrateService(mission, NO_EXECUTION_ACTIVITY, configuration, '/fixture',
    () => ({ ok: true, missionWorktree: '/fixture', baseBranch: 'main' }));
  await assert.rejects(service.executeForSlug('task-fixture'), new Error(reason));
});

test('Board Integrate continues Review under its claim when verification is missing (TASK-2876, PX-0082.01)', async t => {
  boundaries(t);
  const slug = 'task-fixture';
  let reviewRuns = 0;
  t.mock.method(registry, 'createRuntimeOptions', (root: string, resolved: unknown) => {
    assert.equal(root, '/fixture');
    assert.equal(resolved, configuration);
    return { commandFns: { review: async (args: string[], options: Record<string, unknown>) => {
      assert.deepEqual(args, [slug]);
      assert.equal(options.integrationOwnsReview, true);
      assert.equal(options.operatorInvocation, false);
      reviewRuns++;
    } } };
  });
  t.mock.method(integration, 'default', async (_args: string[], options: Parameters<typeof integration.default>[1]) => {
    assert.equal(options?.operatorInvocation, true);
    assert.ok(options?.continueVerification);
    await options.continueVerification(slug);
  });
  const mission = {} as Parameters<typeof createBoardIntegrateService>[0];
  const service = createBoardIntegrateService(mission, NO_EXECUTION_ACTIVITY, configuration, '/fixture',
    () => ({ ok: true, missionWorktree: '/fixture', baseBranch: 'main' }));

  await service.executeForSlug(slug, true);

  assert.equal(reviewRuns, 1);
});

test('production graph resolves execute factories from its supplied configuration', async t => {
  boundaries(t);
  const original = execute.createExecuteMissionPorts;
  let factories = 0;
  t.mock.method(execute, 'createExecuteMissionPorts', (...args: Parameters<typeof original>) => {
    assert.strictEqual(args[1].configuration, configuration); factories++;
    return original(...args);
  });
  const graph = await createProductionApplicationServices('/fixture', undefined, {
    configuration, includeOperatorState: false, includePresentationCapabilities: false,
  });
  t.after(() => graph.operatorState.close());
  assert.ok(graph.executePorts.reviewPreparationExecution);
  assert.equal(factories, 1);
});
