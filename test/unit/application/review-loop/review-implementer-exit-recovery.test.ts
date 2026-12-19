import { failureReason } from '../../../../src/domain/failure-reason.js';
import { fixtureMission, requestedChangesReview, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { missionVersion, type MissionStore } from '../../../../src/application/domain-ports.js';
import { changeRevision, reviewStatus } from '../../../../src/domain/review.js';
import { missionId } from '../../../../src/domain/mission.js';
import { agentFamily, agentRouteKey, AgentPoolExhaustedError } from '../../../../src/domain/agents.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { createReviewLoopPorts } from '../../../../src/adapters/review/review-loop.js';
import { persistReviewStateOrThrow, readReviewState, writeReviewState } from '../../../../src/adapters/review/review-state.js';
import { startAgent } from '../../../../src/adapters/agents/agents.js';
import { resolveBlockContext } from '../../../../src/adapters/agents/agent-block-selection.js';
import { selectAgent } from '../../../../src/adapters/agents/launcher-selection.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import fs from 'node:fs';
import path from 'node:path';
import { restoreReviewLaunchRoutes } from '../../../../src/composition/review-persistence.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import { resolveMissionRepository } from '../../../../src/composition/mission-terminal-capability.js';
import type { OperationalHistoryEntry } from '../../../../src/application/ports/operation-history.js';
import { FLOW_LAUNCH_EVENT } from '../../../../src/application/run-launch-history.js';

function storedResolution(resolved: boolean, overrides: { number?: number; implementer?: string; resultingRevision?: string } = {}) {
  const review = requestedChangesReview('task-2623', { startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T10:10:00Z' });
  return fixtureMission('task-2623', { assignee: agentFamily('claude'),
    review: { ...review, rounds: [{ ...review.rounds[0],
      number: overrides.number ?? 1, reviewer: agentFamily('codex'), implementer: agentFamily(overrides.implementer ?? 'claude'),
      phase: resolved ? 'pending-approval' : 'fixing',
      disposition: resolved ? 'CHANGES_MADE' : null,
      response: resolved ? { kind: 'resolved', respondedAt: '2026-08-04T10:30:00Z', resolutions: [], resultingRevision: changeRevision(overrides.resultingRevision ?? 'committed-fix') } : null,
    }] },
  });
}

function missingOutput(events: string[], options: { missionStore?: MissionStore; head?: () => string; onLaunch?: (_role: string) => void | Promise<void> } = {}) {
  let headReads = 0;
  const fake = fakeReviewLoopPorts({
    slug: 'task-2623',
    routing: { eligibleFamilies: () => ['codex'] },
    reviewPreparation: { reviewPreparation: async () => {
      const loaded = await options.missionStore?.load(missionId('task-2623'));
      if (loaded?.kind === 'found' && loaded.mission.review && reviewStatus(loaded.mission.review) === 'ready-for-next-round') {
        events.push('successor-preparation');
        return { ok: false, error: 'Stop at successor preparation' };
      }
      return { ok: true };
    } },
    missionStore: (options.missionStore ?? null),
    provider: {
      pollReview: async () => 'REQUEST_CHANGES',
      pollDisposition: async () => { events.push('provider-poll'); return 'CHANGES_MADE'; },
    },
    artifacts: {
      consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES', reviewFindings: [{ id: 'F1', summary: 'preserve committed fix' }] }),
      consumeImplementer: async () => ({ consumed: false }),
    },
    agents: { launch: async launch => {
      events.push(`launch:${launch.role}`);
      await options.onLaunch?.(launch.role);
      return { agent: launch.agent, result: { status: 0 } };
    } },
    preReview: { head: options.head ?? (() => (++headReads === 1 ? 'before-fix' : 'committed-fix')) },
    output: { log: message => { events.push(`log:${message}`); }, error: message => { events.push(`error:${message}`); }, onAutonomousStop: reason => { events.push(`stop:${reason}`); } },
  });
  if (!options.missionStore) { return fake; }
  const actions = fake.ports.policyActions!;
  // This suite ends when the repair hands back the committed revision.
  return { ...fake, ports: { ...fake.ports, policyActions: { ...actions,
    select: (facts: Parameters<typeof actions.select>[0]) => facts.revision === 'committed-fix'
      ? Promise.resolve({ action: 'human' as const, failure: null }) : actions.select(facts),
  } } };
}

const request = { slug: 'task-2623', implementer: 'claude', reviewer: 'codex', actionLimit: 40 };

test('a completed repair on the current checkout advances without overwriting pending approval (PX-0078.02)', async () => {
  const store = inMemoryTransitionStore(storedResolution(false));
  const worktree = '/fixture/committed-implementer-fix';
  let submissions = 0;
  const fake = fakeReviewLoopPorts({
    slug: request.slug, worktree, missionStore: store,
    preReview: { head: () => 'committed-fix' },
    stateport: {
      read: () => readReviewState(request.slug, worktree, store),
      persist: async (state, version) => {
        const saved = await persistReviewStateOrThrow(writeReviewState, request.slug, state, worktree, store, version);
        return saved.outcome === 'committed' ? saved.version : undefined;
      },
    },
    reviewPreparation: { reviewPreparation: async () => {
      submissions++;
      return { ok: false, error: 'Stop at successor preparation' };
    } },
    agents: { launch: async launch => {
      assert.equal(launch.role, 'implementer');
      const { version } = await store.load();
      await store.save(storedResolution(true), version);
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: { consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'CHANGES_MADE' }) },
  });

  await runReviewLoop({ ...request, isContinue: true, operatorInvocation: true }, fake.ports);

  assert.equal(submissions, 1);
  assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer']);
  assert.equal(store.mission().review?.rounds[0].response?.resultingRevision, 'committed-fix');
  assert.ok(!fake.stops.some(reason => /no new revision/.test(reason)));
});

test('a failed post after durable CHANGES_MADE stops with the credential diagnostic (TASK-2905)', async () => {
  const store = inMemoryTransitionStore(storedResolution(false));
  const worktree = '/fixture/committed-implementer-fix';
  const errors: string[] = [];
  const diagnostic = 'No Forgejo token found for implementer claude or repository owner';
  let submissions = 0;
  const fake = fakeReviewLoopPorts({
    slug: request.slug, worktree, missionStore: store,
    preReview: { head: () => 'committed-fix' },
    stateport: {
      read: () => readReviewState(request.slug, worktree, store),
      persist: async (state, version) => {
        const saved = await persistReviewStateOrThrow(writeReviewState, request.slug, state, worktree, store, version);
        return saved.outcome === 'committed' ? saved.version : undefined;
      },
    },
    reviewPreparation: { reviewPreparation: async () => {
      assert.equal(store.mission().review?.rounds[0].response?.resultingRevision, 'committed-fix');
      submissions++;
      return { ok: false, error: 'Stop at successor preparation' };
    } },
    agents: { launch: async launch => {
      assert.equal(launch.role, 'implementer');
      const { version } = await store.load();
      await store.save(storedResolution(true), version);
      return { agent: launch.agent, result: { status: 0 } };
    } },
    output: { error: message => { errors.push(message); } },
    artifacts: { consumeImplementer: async () => ({ consumed: true, ok: false, diagnostic,
      failureReason: failureReason('infrastructure', 'review-preparation') }) },
  });

  await runReviewLoop({ ...request, isContinue: true, operatorInvocation: true }, fake.ports);

  assert.equal(submissions, 0);
  assert.ok(errors.some(message => message.includes(diagnostic)), errors.join(' | '));
  assert.equal(store.mission().review?.rounds[0].phase, 'pending-approval');
  assert.equal(store.mission().review?.rounds[0].disposition, 'CHANGES_MADE');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer']);
  assert.equal(store.mission().review?.rounds[0].response?.resultingRevision, 'committed-fix');
  await runReviewLoop({ ...request, isContinue: true, operatorInvocation: true }, fake.ports);
  assert.equal(submissions, 1, 'resume proceeds to successor preparation');
  assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer']);
  assert.ok(!fake.stops.some(reason => /no new revision/.test(reason)));
});

test('task-2623: exited implementer with no protocol output recovers before provider disposition polling', async () => {
  const events: string[] = [];
  await runReviewLoop(request, missingOutput(events).ports);

  const recovery = events.findIndex(event => /missing protocol output|artifact recovery|relaunching implementer/i.test(event));
  const providerPoll = events.indexOf('provider-poll');
  assert.ok(events.some(event => /completed act-on-review/.test(event)), `process completion is reported: ${events.join(' | ')}`);
  assert.ok(recovery >= 0, `exited implementer is reconciled immediately: ${events.join(' | ')}`);
  assert.ok(providerPoll < 0 || recovery < providerPoll, `recovery starts before provider polling: ${events.join(' | ')}`);
  assert.ok(events.some(event => /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/.test(event)), `missing output escalates without fabricating a disposition: ${events.join(' | ')}`);
});

test('task-2623: exited implementer with no committed revision still recovers before polling', async () => {
  const events: string[] = [];
  await runReviewLoop(request, missingOutput(events, { head: () => 'unchanged-revision' }).ports);
  assert.ok(!events.includes('provider-poll'), `exited implementer does not consume the provider timeout: ${events.join(' | ')}`);
  assert.ok(events.some(event => /missing protocol output/.test(event)), `silent exit starts recovery: ${events.join(' | ')}`);
});

test('implementer rebound reassesses the mapped primary and uses the actual repair identity (px-0097.07)', async t => {
  const root = registeredMkdtemp('mapped-implementer-rebound-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const primary = { agent: 'opencode', provider: 'one', model: 'main' };
  const launches: string[] = [];
  const launched = createReviewLoopPorts(request.slug, {
    executionContext: missionExecutionContext({ missionId: request.slug, missionWorktree: root }),
  }, {
    isProviderEnabled: () => false,
    log: () => {},
    startAgent: async (step, options = { prompt: '' }) => {
      assert.equal(step, 'act-on-review');
      assert.deepEqual(options.exclude, ['codex']);
      launches.push(options.agent!);
      if (launches.length === 1) {
        return { agent: 'pi', invocation: undefined, mappedPrimary: primary, result: { status: 0 } };
      }
      assert.deepEqual(options.agentRoute, primary);
      assert.equal(options.sessionPolicy, 'fresh-ephemeral');
      return { agent: primary.agent, invocation: undefined, result: { status: 0 } };
    },
  }).agents;
  const events: string[] = [];
  const seen: string[] = [];
  const fake = missingOutput(events, { head: () => launches.length >= 2 ? 'committed-fix' : 'before-fix' });
  await runReviewLoop({ ...request, implementer: primary.agent, actionLimit: 4 }, {
    ...fake.ports,
    agents: { ...fake.ports.agents, launch: input => input.role === 'implementer'
      ? launched.launch(input) : fake.ports.agents.launch(input) },
    artifacts: { ...fake.ports.artifacts, async consumeImplementer(agent) {
      seen.push(agent);
      return launches.length < 2 ? { consumed: false } : { consumed: true, ok: true, disposition: 'CHANGES_MADE' };
    } },
  });
  assert.deepEqual(launches, ['opencode', 'opencode'], events.join(' | '));
  assert.deepEqual(seen.slice(0, 2), ['pi', 'opencode']);
  assert.ok(events.some(event => /artifacts re-consumed and complete after 1 attempt/.test(event)));
});

test('direct repair honors the reviewer-family exclusion before restoring a primary (px-0097.07 F1)', async t => {
  const root = registeredMkdtemp('mapped-repair-reviewer-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const primary = { agent: 'opencode', provider: 'one', model: 'main' };
  const ports = createReviewLoopPorts(request.slug, {
    executionContext: missionExecutionContext({ missionId: request.slug, missionWorktree: root }),
  }, {
    implementerRoute: primary, isProviderEnabled: () => false,
    startAgent: async (step, options = { prompt: '' }) => {
      assert.equal(options.agent, 'pi');
      assert.equal(options.agentRoute, undefined);
      assert.deepEqual(options.exclude, ['opencode']);
      return startAgent(step, {
        ...options,
        runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['opencode'], tried, new Set()),
        selectAgentFn: () => { throw new AgentPoolExhaustedError(step, 'Only the reviewer is eligible'); },
        isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {},
        launchAgentFn: () => assert.fail('The excluded reviewer must never launch'),
      });
    },
  });
  await assert.rejects(ports.agents.launch({ role: 'implementer', agent: 'pi', exclude: ['opencode'] }), AgentPoolExhaustedError);
});

for (const family of ['pi', 'opencode']) {
  test(`direct repair starts fresh when restoring the primary after a ${family} fallback (px-0097.07 F4)`, async t => {
    const root = registeredMkdtemp('mapped-repair-fresh-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const primary = { agent: 'opencode', provider: 'one', model: 'main' };
    const target = { agent: family, provider: 'two', model: 'alternate' };
    const policies: (string | undefined)[] = [];
    const ports = createReviewLoopPorts(request.slug, {
      executionContext: missionExecutionContext({ missionId: request.slug, missionWorktree: root }),
    }, {
      implementerRoute: primary, lastImplementerRoute: target, isProviderEnabled: () => false,
      startAgent: async (_step, options = { prompt: '' }) => {
        assert.deepEqual(options.agentRoute, primary);
        policies.push(options.sessionPolicy);
        return { agent: primary.agent, agentRoute: primary, invocation: undefined, result: { status: 0 } };
      },
    });
    await ports.agents.launch({ role: 'implementer', agent: family, exclude: ['codex'] });
    await ports.agents.launch({ role: 'implementer', agent: primary.agent, exclude: ['codex'] });
    assert.deepEqual(policies, ['fresh-ephemeral', undefined]);
  });
}

test('a same-family default repair cannot resume a retained exact primary session (px-0097.07 F27)', async t => {
  const root = registeredMkdtemp('mapped-repair-family-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const primary = { agent: 'opencode', provider: 'one', model: 'main' };
  const target = { agent: 'pi', provider: 'two', model: 'alternate' };
  const policies: (string | undefined)[] = [];
  const ports = createReviewLoopPorts(request.slug, {
    executionContext: missionExecutionContext({ missionId: request.slug, missionWorktree: root }),
  }, {
    implementerRoute: primary, lastImplementerRoute: target, isProviderEnabled: () => false,
    startAgent: async (_step, options = { prompt: '' }) => {
      assert.deepEqual(options.agentRoute, primary);
      policies.push(options.sessionPolicy);
      return { agent: primary.agent, invocation: undefined, result: { status: 0 },
        ...(policies.length === 1 ? {} : { agentRoute: primary }) };
    },
  });
  await ports.agents.launch({ role: 'implementer', agent: target.agent, exclude: ['codex'] });
  await ports.agents.launch({ role: 'implementer', agent: primary.agent, exclude: ['codex'] });
  await ports.agents.launch({ role: 'implementer', agent: primary.agent, exclude: ['codex'] });
  assert.deepEqual(policies, ['fresh-ephemeral', 'fresh-ephemeral', undefined]);
});

test('a new review entry restores the primary fresh from the confirmed fallback (px-0097.07 F39)', async t => {
  const root = registeredMkdtemp('mapped-review-reentry-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const primary = { agent: 'opencode', provider: 'one', model: 'main' };
  const target = { agent: 'pi', provider: 'two', model: 'alternate' };
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: [primary, target], routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
  } } }));
  const entries: OperationalHistoryEntry[] = [];
  const executionContext = missionExecutionContext({ missionId: request.slug, missionWorktree: root });
  const configuration = resolveConfiguration({ PARALLIX_HOME: root, PARALLIX_NO_BUBBLEWRAP: '1' });
  let blocked = true;
  const launch = (bindings: Awaited<ReturnType<typeof restoreReviewLaunchRoutes>> = {}) => createReviewLoopPorts(request.slug, { executionContext }, {
    ...bindings, configuration, isProviderEnabled: () => false, log: () => {},
    startAgent: (step, options = { prompt: '' }) => startAgent(step, {
      ...options,
      launchHistory: { async append(event) { entries.push(event); } },
      allowUnsandboxedMutation: true, isAgentBlockedFn: (_family, route) => blocked && route?.model === primary.model,
      assertAgentSupportedFn: () => {},
      runtimeBlockContextFn: async (_step, tried) => resolveBlockContext([primary.agent], tried, new Set()),
      ...(blocked ? { agentRoute: primary } : {}),
      sessionMarkerPort: {
        async find() { return null; }, async save() {}, async delete() {},
        async findResumable() { assert.fail('would resume the pre-fallback primary session'); },
      },
      launchAgentFn: input => {
        assert.equal(input.worktree, root);
        assert.equal(input.resume, false);
        assert.equal(input.model, blocked ? 'two/alternate' : 'one/main');
        return { result: { status: 0 } };
      },
    }),
  });
  const fallback = await launch().agents.launch({ role: 'implementer', agent: primary.agent, exclude: ['codex'] });
  assert.equal(fallback?.agent, target.agent);
  assert.deepEqual(JSON.parse(entries.find(row => row.eventType === FLOW_LAUNCH_EVENT)!.eventData).mappedRoutes,
    { primary: agentRouteKey(primary), actual: agentRouteKey(target) });
  blocked = false;
  const history = { async loadAllByTypeForMission(type: string, slug: string) {
    assert.equal(slug, request.slug);
    return entries.filter(row => row.eventType === type);
  } };
  const reentry = { slug: request.slug, isContinue: true, reset: false, executionContext };
  const repositoryId = resolveMissionRepository(root).id;
  const bindings = await restoreReviewLaunchRoutes(reentry, { operationalHistory: history, repositoryId });
  assert.deepEqual(bindings, { implementerRoute: primary, lastImplementerRoute: target });
  const beforeRestoration = entries.length;
  const restored = await launch(bindings).agents.launch({ role: 'implementer', agent: target.agent, exclude: ['codex'] });
  assert.equal(restored?.agent, primary.agent);
  assert.deepEqual(restored?.agentRoute, primary);
  const rows = entries.slice(0, beforeRestoration).map(row => {
    const { mappedRoutes: _saved, ...data } = JSON.parse(row.eventData);
    return { ...row, eventData: JSON.stringify(data) };
  });
  entries.splice(0, entries.length, ...rows);
  assert.deepEqual(await restoreReviewLaunchRoutes(reentry, { operationalHistory: history, repositoryId }), bindings);
});

async function checkPrimaryRestoredAfterUnrelatedLaunch(t: TestContext, separateRepair: boolean) {
  const root = registeredMkdtemp('mapped-review-unrelated-reentry-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const primary = { agent: 'opencode', provider: 'one', model: 'main' };
  const target = { agent: 'pi', provider: 'two', model: 'alternate' };
  const eligible = [primary.agent, 'custom'];
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: [primary, target], models: { opencode: 'one/main' },
    routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
  } } }));
  const resolved = resolveConfiguration({ PARALLIX_HOME: root, PARALLIX_NO_BUBBLEWRAP: '1' });
  const configuration = { ...resolved, agents: { ...resolved.agents, override: primary.agent } };
  const executionContext = missionExecutionContext({ missionId: request.slug, missionWorktree: root });
  const repositoryId = resolveMissionRepository(root).id;
  const entries: OperationalHistoryEntry[] = [];
  const launches: string[] = [];
  const edit = path.join(root, 'work.txt');
  let blocked = true;
  let targetBlocked = false;
  const start: typeof startAgent = (step, options = { prompt: '' }) => startAgent(step, {
    ...options, configuration, worktree: root, slug: request.slug,
    isAgentBlockedFn: (_family, route) => (blocked && route?.model === primary.model) || (targetBlocked && route?.model === target.model),
    assertAgentSupportedFn: () => {}, log: () => {},
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(eligible, tried, new Set()),
    selectAgentFn: (step, options) => selectAgent(step, { ...options, checkAvailability: false,
      config: { steps: { active: { eligible } } } }),
    launchHistory: { async append(event) { entries.push(event); } },
    launchAgentFn: input => {
      const family = input.env!.FORGEJO_USER!;
      launches.push(family);
      if (family === target.agent) {
        fs.writeFileSync(edit, 'fallback edit');
        return { result: { status: separateRepair ? 0 : 1 } };
      }
      if (!blocked) {
        assert.equal(input.worktree, root);
        assert.equal(input.resume, false);
        assert.equal(fs.readFileSync(edit, 'utf8'), 'fallback edit');
      }
      return { result: { status: 0 } };
    },
  });
  const result = await start('active', { prompt: '', role: 'execute' });
  assert.equal(result.agent, separateRepair ? target.agent : 'custom');
  assert.deepEqual(result.mappedPrimary, primary);
  const history = { async loadAllByTypeForMission(type: string) { return entries.filter(row => row.eventType === type); } };
  const restore = () => restoreReviewLaunchRoutes({ slug: request.slug, isContinue: true, reset: false, executionContext },
    { operationalHistory: history, repositoryId });
  if (separateRepair) {
    targetBlocked = true;
    const repair = createReviewLoopPorts(request.slug, { executionContext }, {
      ...await restore(), configuration, isProviderEnabled: () => false, log: () => {}, startAgent: start,
    });
    assert.equal((await repair.agents.launch({ role: 'implementer', agent: target.agent, exclude: ['codex'] }))?.agent, 'custom');
  }
  blocked = false;
  const bindings = await restore();
  assert.deepEqual(bindings, { implementerRoute: primary, lastImplementerFamily: 'custom' });
  const resumed = createReviewLoopPorts(request.slug, { executionContext }, {
    ...bindings, configuration, isProviderEnabled: () => false, log: () => {},
    startAgent: (step, options) => {
      assert.equal(options?.sessionPolicy, 'fresh-ephemeral');
      return start(step, options);
    },
  });
  await resumed.agents.launch({ role: 'implementer', agent: 'custom', exclude: ['codex'] });
  assert.deepEqual(launches, [target.agent, 'custom', primary.agent]);
}

test('a new review entry restores the primary after an unrelated route finishes in the same launch loop (px-0097.07 F41)',
  t => checkPrimaryRestoredAfterUnrelatedLaunch(t, false));
test('a new review entry restores the primary after an unrelated route finishes in a separate repair (px-0097.07 F44)',
  t => checkPrimaryRestoredAfterUnrelatedLaunch(t, true));

test('task-2623: recovery accepts a matching stored resolution written by the relaunch', async () => {
  const events: string[] = [];
  let actOnReviewLaunches = 0;
  let resolved = false;
  const missionStore: MissionStore = {
    async load() { return { kind: 'found', mission: storedResolution(resolved), version: missionVersion(1) }; },
    async save(): Promise<never> { throw new Error('Unexpected resolution fixture save'); },
  };
  const fake = missingOutput(events, { missionStore, head: () => resolved ? 'committed-fix' : 'before-fix',
    onLaunch: role => { if (role === 'implementer') { resolved = ++actOnReviewLaunches >= 2; } } });
  await runReviewLoop(request, fake.ports);
  assert.ok(events.some(event => /recovery recognized stored workflow resolution/.test(event)), `relaunch resolution is accepted: ${events.join(' | ')}`);
  assert.ok(events.includes('successor-preparation'));
  assert.ok(!events.some(event => /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/.test(event)), `matching authority prevents false escalation: ${events.join(' | ')}`);
  assert.ok(!events.includes('provider-poll'), `stored recovery resolution avoids polling: ${events.join(' | ')}`);
});

test('task-2623: a stored resolution is consumed only for the exiting implementer, round, and committed revision', async () => {
  const runWithCompletion = async (events: string[], overrides?: Parameters<typeof storedResolution>[1]) => {
    const missionStore = inMemoryTransitionStore(storedResolution(false));
    let head = 'before-fix';
    const fake = missingOutput(events, { missionStore, head: () => head, onLaunch: async role => {
      if (role === 'implementer') {
        const { version } = await missionStore.load();
        await missionStore.save(storedResolution(true, overrides), version);
        head = 'committed-fix';
      }
    } });
    await runReviewLoop(request, fake.ports);
  };
  const events: string[] = [];
  await runWithCompletion(events);
  assert.ok(events.some(event => /recognized stored workflow resolution/.test(event)), `matching resolution is recognized: ${events.join(' | ')}`);
  assert.ok(events.includes('successor-preparation'));
  assert.ok(!events.includes('provider-poll'), `matching workflow resolution avoids provider polling: ${events.join(' | ')}`);

  const mismatches = [
    { number: 1, implementer: 'other-agent', resultingRevision: 'committed-fix' },
    { number: 2, implementer: 'claude', resultingRevision: 'committed-fix' },
    { number: 1, implementer: 'claude', resultingRevision: 'different-revision' },
  ];
  for (const mismatch of mismatches) {
    const rejected: string[] = [];
    await runWithCompletion(rejected, mismatch);
    assert.ok(!rejected.some(event => /recognized stored workflow resolution/.test(event)), `mismatch is not accepted: ${JSON.stringify(mismatch)}`);
    assert.ok(!rejected.includes('successor-preparation'));
    assert.ok(rejected.some(event => /superseded/.test(event)), `a different response cannot supersede the selected turn: ${JSON.stringify(mismatch)}`);
    assert.ok(!rejected.includes('provider-poll'));
  }
});
