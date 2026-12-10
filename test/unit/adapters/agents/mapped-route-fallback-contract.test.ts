import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';

import { startAgent } from '../../../../src/adapters/agents/agents.js';
import { agentRouteKey, AgentPoolExhaustedError } from '../../../../src/domain/agents.js';
import type { SessionMarkerPort } from '../../../../src/application/domain-ports.js';
import { spawnAndTee } from '../../../../src/adapters/process/spawn-tee.js';
import { mockProviderDispatchSockets, requestProviderDispatch } from '../../../fixtures/provider-dispatch-sockets.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { resolveAgentBlockAuthority, resolvePersistedAgentBlock } from '../../../../src/adapters/agents/agent-block-authority.js';
import { normalizeProviderFailure } from '../../../../src/adapters/process/failure-normalization.js';
import { agentBlockState } from '../../../../src/application/services/agent-block-service.js';
import type { StartAgentOptions } from '../../../../src/adapters/agents/agent-launch-context.js';
import { selectAgent } from '../../../../src/adapters/agents/launcher-selection.js';
import { resolveBlockContext } from '../../../../src/adapters/agents/agent-block-selection.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import type { AgentBlockEntry } from '../../../../src/application/ports/agent-blocklist.js';
import { createRunHistoryStore, missionRunsDir, openRunCapture, runHistoryFileSystem, runHistoryRoot } from '../../../../src/adapters/filesystem/run-history-store.js';
import { agentRunId, agentRunIdentity } from '../../../../src/domain/agent-run.js';
import { FLOW_LAUNCH_CANCELLED_EVENT, FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT, FLOW_LAUNCH_PREPARED_EVENT, legacyLaunchHistory, recordedLaunches } from '../../../../src/application/run-launch-history.js';
import type { OperationalHistoryEntry, OperationalHistoryRepository } from '../../../../src/application/ports/operation-history.js';
import { MAX_RUNS_PER_MISSION } from '../../../../src/application/run-history-types.js';
import { listRuns } from '../../../../src/application/run-history.js';
import { bulkStorageProbe } from '../../../../src/adapters/process/bulk-storage.js';
import { createMissionTerminalCapability, resolveMissionRepository } from '../../../../src/composition/mission-terminal-capability.js';
import { retainedFlowRunRecords } from '../../../../src/composition/verification-statistics.js';

function mappedLaunch(t: TestContext, targetAgent = 'pi', exactPolicy = false, defaultPrimaryModel = 'one/vendor/main',
  primaryRoute?: { provider: string; model: string }, targetRoute?: { provider: string; model: string }) {
  const worktree = registeredMkdtemp('mapped-route-');
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const primary = { agent: 'opencode', provider: primaryRoute?.provider ?? 'one', model: primaryRoute?.model ?? 'vendor/main' };
  const target = { agent: targetAgent, provider: targetRoute?.provider ?? 'two', model: targetRoute?.model ?? 'alternate' };
  const sibling = { ...primary, model: 'sibling' };
  const primaryKey = exactPolicy ? agentRouteKey(primary) : primary.agent;
  const eligible = [primaryKey, 'codex'];
  const blocks = new Map<string, AgentBlockEntry>();
  const unavailable = new Set<string>();
  const launches: [string | undefined, string | null | undefined][] = [];
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: [primary, target, sibling], models: { opencode: defaultPrimaryModel, pi: 'two/alternate' },
    routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
  } } }));
  const options = {
    configuration: resolveConfiguration({ PARALLIX_HOME: worktree, PARALLIX_NO_BUBBLEWRAP: '1' }),
    worktree, prompt: 'repair', log: () => {},
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(eligible, tried,
      new Set(blocks.has('opencode') ? [primary.agent, primaryKey] : [])),
    selectAgentFn: (step, options) => selectAgent(step, { ...options, checkAvailability: false,
      config: { steps: { active: { eligible, selection: 'weighted', weights: { [primaryKey]: 1, codex: 0 } } } } }),
    isAgentBlockedFn: (agent, route) => {
      const now = Date.now();
      const family = agentBlockState(agent, blocks.get(agent), now);
      const exact = route && agentBlockState(agent, blocks.get(agentRouteKey({ agent, ...route })), now);
      return resolveAgentBlockAuthority(agent, family, null, now, exact, route).blocked;
    },
    assertAgentSupportedFn: agent => {
      if (unavailable.has(agent)) { throw Object.assign(new Error('missing fixture launcher'), { code: 'LAUNCHER_UNAVAILABLE' }); }
    },
    launchAgentFn: input => {
      launches.push([input.env?.FORGEJO_USER, input.model]);
      return { result: { status: 0 } };
    },
  } satisfies StartAgentOptions;
  const block = (route: typeof primary | string, until?: string) => {
    const key = typeof route === 'string' ? route : agentRouteKey(route);
    blocks.set(key, { agent: typeof route === 'string' ? route : route.agent, blocked: true, until });
  };
  return { primary, target, sibling, blocks, block, unavailable, launches, options };
}

test('only an effective primary block can draw a mapped route outside the active pool (px-0097.07)', async t => {
  const f = mappedLaunch(t);
  f.block(f.sibling);
  assert.equal((await startAgent('active', f.options)).agent, f.primary.agent);
  f.unavailable.add(f.primary.agent);
  await assert.rejects(startAgent('active', f.options), AgentPoolExhaustedError);
  f.block(f.primary.agent);
  assert.equal((await startAgent('active', f.options)).agent, f.target.agent);
  f.block(f.target);
  await assert.rejects(startAgent('active', f.options), AgentPoolExhaustedError);
  f.blocks.delete(agentRouteKey(f.target));
  f.unavailable.add(f.target.agent);
  await assert.rejects(startAgent('active', f.options), AgentPoolExhaustedError);
  f.blocks.delete(f.primary.agent);
  f.unavailable.clear();
  f.block(f.primary, '2000-01-01T00:00:00Z');
  assert.equal((await startAgent('active', f.options)).agent, f.primary.agent);
  assert.deepEqual(f.launches, [['opencode', 'one/vendor/main'], ['pi', 'two/alternate'], ['opencode', 'one/vendor/main']]);
});

test('checked route blocks permit a same-family sibling but honor family exclusions (px-0097.07)', async t => {
  const f = mappedLaunch(t, 'opencode');
  const options = { ...f.options, agentRoute: f.primary };
  const launch = f.options.launchAgentFn;
  await startAgent('act-on-review', { ...options, launchAgentFn: input => {
    if (f.launches.length) { return launch(input); }
    launch(input);
    return { result: { status: 1, failureReason: { version: 1, code: 'agent-quota', source: 'provider', context: { resetAt: '2099-01-01T00:00:00Z' } } } };
  }, updateAgentBlockFn: (agent, until, write) => {
    assert.deepEqual(write?.route, { model: f.primary.model, provider: f.primary.provider });
    f.block({ agent, ...write!.route! }, until);
    return {};
  } });
  assert.deepEqual(f.launches, [['opencode', 'one/vendor/main'], ['opencode', 'two/alternate']]);
  await assert.rejects(startAgent('act-on-review', { ...options, exclude: ['opencode'] }), AgentPoolExhaustedError);
  f.block(f.primary.agent);
  await assert.rejects(startAgent('act-on-review', options), AgentPoolExhaustedError);
  await assert.rejects(startAgent('act-on-review', { ...options, agentRoute: f.sibling }), AgentPoolExhaustedError);
  assert.equal(f.launches.length, 2);
});

test('free-route usage limit writes a route block and keeps the mapped paid fallback selectable (TASK-2891)', async t => {
  const free = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
  const paid = { agent: 'opencode', provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-0901' };
  const f = mappedLaunch(t, 'opencode', false, `${free.provider}/${free.model}`, free, paid);
  const failure = normalizeProviderFailure({
    status: 1,
    stdout: fs.readFileSync(new URL('../../../fixtures/opencode-free-usage-limit-2.4.4.jsonl', import.meta.url), 'utf8'),
  });
  assert.equal(failure?.code, 'agent-quota');
  const writes: Array<{ agent: string; until: string; route?: { provider: string; model: string }; reason?: string }> = [];
  const recorded: unknown[] = [];
  const launch = f.options.launchAgentFn;
  const result = await startAgent('act-on-review', {
    ...f.options, agentRoute: f.primary,
    launchAgentFn: input => {
      if (!f.launches.length) {
        launch(input);
        return { result: { status: 1, failureReason: failure, telemetry: { inputTokens: 0 } } };
      }
      assert.equal(recorded.length, 1, 'limited usage is recorded before launching the mapped route');
      return launch(input);
    },
    recordLimitedAttempt: ({ agent, provider, model, result }) => {
      recorded.push({ agent, provider, model, status: result.status, values: result.providerResources?.values });
    },
    updateAgentBlockFn: (agent, until, write) => {
      writes.push({ agent, until, ...write });
      f.block({ agent, ...write!.route! }, until);
      return { reason: write?.reason };
    },
  });
  assert.deepEqual(writes.map(({ agent, route }) => ({ agent, route })),
    [{ agent: 'opencode', route: { provider: 'opencode', model: 'deepseek-v4.1-flash-free' } }]);
  assert.match(writes[0].until, /^\d{4}-\d{2}-\d{2} \d{2}$/);
  assert.deepEqual(f.launches.map(([, model]) => model),
    ['opencode/deepseek-v4.1-flash-free', 'deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-0901']);
  assert.equal(result.result.status, 0);
  assert.deepEqual(recorded, [{
    agent: 'opencode', provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free', status: 1,
    values: [{ name: 'input', value: 0, unit: 'tokens' }],
  }]);
});

test('a configured exact choice lends its draw to a fallback-only target (px-0097.07)', async t => {
  const f = mappedLaunch(t, 'pi', true);
  f.block(f.primary);
  const launch = await startAgent('active', f.options);
  assert.deepEqual(launch.agentRoute, f.target);
  assert.deepEqual(launch.mappedPrimary, f.primary);
  f.blocks.delete(agentRouteKey(f.primary));
  assert.deepEqual((await startAgent('active', f.options)).agentRoute, f.primary);
});

test('repair cannot retry the excluded mapped reviewer after exhausting the draw (px-0097.07 F12)', async t => {
  const f = mappedLaunch(t);
  f.block(f.primary);
  const eligible = [f.primary.agent, f.target.agent];
  const options = { ...f.options, agent: f.primary.agent, exclude: [f.target.agent],
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(eligible, tried, new Set()),
    selectAgentFn: (step, options) => selectAgent(step, { ...options, checkAvailability: false,
      config: { steps: { active: { eligible } } } }),
  } satisfies StartAgentOptions;
  await assert.rejects(startAgent('act-on-review', options), AgentPoolExhaustedError);
  assert.deepEqual(f.launches, []);
});

test('repair cannot retry an excluded reviewer mapped from a retained non-default primary (px-0097.07 F19)', async t => {
  const f = mappedLaunch(t, 'pi', false, 'one/sibling');
  f.block(f.primary.agent);
  const eligible = [f.primary.agent, f.target.agent];
  await assert.rejects(startAgent('act-on-review', {
    ...f.options, agentRoute: f.primary, exclude: [f.target.agent],
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(eligible, tried, new Set([f.primary.agent])),
    selectAgentFn: (step, options) => selectAgent(step, { ...options, checkAvailability: false,
      config: { steps: { active: { eligible } } } }),
  }), AgentPoolExhaustedError);
  assert.deepEqual(f.launches, []);
});

test('repair rechecks the primary and target after launch admission (px-0097.07)', async t => {
  const f = mappedLaunch(t);
  const options = { ...f.options, agentRoute: f.primary, exclude: ['codex'], allowExcludedFallback: false };
  f.block(f.primary);
  await assert.rejects(startAgent('act-on-review', { ...options, exclude: [f.target.agent] }), AgentPoolExhaustedError);
  await assert.rejects(startAgent('act-on-review', { ...options, launchAdmission: { async assert() { f.block(f.target); } } }),
    AgentPoolExhaustedError);
  assert.deepEqual(f.launches, []);
  f.blocks.delete(agentRouteKey(f.target));
  await startAgent('act-on-review', { ...options, launchAdmission: { async assert() { f.blocks.delete(agentRouteKey(f.primary)); } } });
  assert.deepEqual(f.launches, [['opencode', 'one/vendor/main']]);
  await assert.rejects(startAgent('act-on-review', { ...options, launchAgentFn: input => {
    f.options.launchAgentFn(input);
    return { result: { status: 1 } };
  } }), AgentPoolExhaustedError);
  assert.deepEqual(f.launches, [['opencode', 'one/vendor/main'], ['opencode', 'one/vendor/main']]);
});

for (const change of ['primary clears', 'target blocks'] as const) {
  test(`repair abandons the mapped launch when the ${change} during the history append (px-0097.07 F2)`, async t => {
    const f = mappedLaunch(t);
    const slug = 'mapped-history-fixture';
    const events: OperationalHistoryEntry[] = [];
    f.block(f.primary);
    const launch = startAgent('act-on-review', {
      ...f.options, slug, agentRoute: f.primary,
      launchHistory: { async append(event) {
        events.push(event);
        if (events.length !== 1 || event.eventType !== FLOW_LAUNCH_PREPARED_EVENT) { return; }
        await Promise.resolve();
        if (change === 'primary clears') { f.blocks.delete(agentRouteKey(f.primary)); }
        else { f.block(f.target); }
      } },
    });
    if (change === 'primary clears') {
      assert.deepEqual((await launch).agentRoute, f.primary);
      assert.deepEqual(f.launches, [['opencode', 'one/vendor/main']]);
    } else {
      await assert.rejects(launch, AgentPoolExhaustedError);
      assert.deepEqual(f.launches, []);
    }
    const { repositoryId, runId } = JSON.parse(events[0]!.eventData);
    assert.equal(events[0]?.eventType, FLOW_LAUNCH_PREPARED_EVENT);
    assert.deepEqual(events.filter(event => JSON.parse(event.eventData).runId === runId).map(event => event.eventType),
      [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_CANCELLED_EVENT]);
    const history = recordedLaunches(events, repositoryId).get(slug);
    assert.deepEqual(history?.launches.map(entry => entry.family) ?? [], change === 'primary clears' ? ['opencode'] : []);
    assert.equal(history?.incomplete ?? false, false);
  });
}

test('mapped launch confirms provisional history only after the launcher starts (px-0097.07 F9)', async t => {
  const f = mappedLaunch(t);
  const events: OperationalHistoryEntry[] = [];
  f.block(f.primary);
  const slug = 'mapped-history-start';
  const options = { ...f.options, slug, agentRoute: f.primary,
    launchHistory: { async append(event: OperationalHistoryEntry) { events.push(event); } },
  };
  await assert.rejects(startAgent('active', { ...options, launchAgentFn: () => { throw new Error('spawn failed'); } }), /spawn failed/);
  assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_CANCELLED_EVENT]);
  const { repositoryId } = JSON.parse(events[0]!.eventData);
  assert.equal(recordedLaunches(events, repositoryId).has(slug), false);
  events.length = 0;
  await startAgent('active', { ...options, launchAgentFn: input => {
    assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT]);
    return f.options.launchAgentFn(input);
  } });
  assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_EVENT]);
  assert.deepEqual(recordedLaunches(events, repositoryId).get(slug)?.launches.map(entry => entry.family), [f.target.agent]);
});

test('pending mapped capture stays out of retained history and FLOW coverage (px-0097.07 F24)', async t => {
  const f = mappedLaunch(t);
  const slug = 'mapped-history-pending';
  const repositoryRoot = f.options.worktree;
  const store = createRunHistoryStore({ repositoryRoot });
  const runsDir = missionRunsDir(repositoryRoot, slug);
  f.block(f.primary);
  let visible: ReturnType<typeof listRuns>[] | undefined;
  let coverage: ReturnType<typeof legacyLaunchHistory> | undefined;
  await startAgent('active', { ...f.options, slug, agentRoute: f.primary, launchHistory: { async append(event) {
    if (event.eventType !== FLOW_LAUNCH_PREPARED_EVENT) { return; }
    const scope = JSON.parse(event.eventData);
    visible = [store.isAlive, () => false].map(isAlive => listRuns({ runsDir, fs: store.fs, isAlive }));
    coverage = legacyLaunchHistory(store, scope, Date.now(), new Set());
    assert.deepEqual(f.launches, []);
  } } });
  assert.deepEqual(visible, [[], []]);
  assert.deepEqual(coverage, { launches: [], incomplete: false });
  assert.deepEqual(listRuns({ runsDir, fs: store.fs, isAlive: store.isAlive }).map(run => run.record.family), [f.target.agent]);

  const attemptedWrites: string[] = [];
  await assert.rejects(startAgent('active', { ...f.options, slug, agentRoute: f.primary, launchHistory: {
    async append(event) {
      attemptedWrites.push(event.eventType);
      throw new Error('history unavailable');
    },
  } }), /Could not record pending launch/);
  assert.deepEqual(attemptedWrites, [FLOW_LAUNCH_PREPARED_EVENT]);
  assert.equal(f.launches.length, 1);
});

for (const boundary of ['authorization', 'history', 'health probe'] as const) {
  test(`a checked primary block during ${boundary} redirects a direct launch (px-0097.07 ${boundary === 'health probe' ? 'F31' : 'F25'})`, async t => {
    const f = mappedLaunch(t);
    const events: OperationalHistoryEntry[] = [];
    const launch = await startAgent('active', {
      ...f.options, slug: 'mapped-direct-race', agentRoute: f.primary,
      assertAgentSupportedFn: agent => {
        if (boundary === 'health probe' && agent === f.primary.agent) { f.block(f.primary); }
      },
      launchAdmission: { async assert() { if (boundary === 'authorization') { f.block(f.primary); } } },
      launchHistory: { async append(event) {
        events.push(event);
        if (boundary === 'history' && events.length === 1) { f.block(f.primary); }
      } },
    });
    assert.deepEqual(launch.agentRoute, f.target);
    assert.deepEqual(f.launches, [[f.target.agent, 'two/alternate']]);
    const { repositoryId, missionId } = JSON.parse(events[0]!.eventData);
    assert.deepEqual(recordedLaunches(events, repositoryId).get(missionId)?.launches.map(run => run.family), [f.target.agent]);
  });
}

test('an unavailable primary probe can report a newly checked block (px-0097.07 F33)', async t => {
  const f = mappedLaunch(t);
  let canBlock = false;
  const options = { ...f.options, agentRoute: f.primary, assertAgentSupportedFn: (agent: string) => {
    if (agent !== f.primary.agent) { return; }
    if (canBlock) { f.block(f.primary); }
    throw Object.assign(new Error('primary failed its health probe'), { code: 'LAUNCHER_UNAVAILABLE' });
  } };
  await assert.rejects(startAgent('active', options), { kind: 'agent-pool-exhausted', message: /primary failed its health probe/ });
  assert.deepEqual(f.launches, []);
  canBlock = true;
  const launch = await startAgent('active', options);
  assert.deepEqual(launch.agentRoute, f.target);
  assert.deepEqual(f.launches, [[f.target.agent, 'two/alternate']]);
});

test('the active retry retains the mapped primary when a different route finishes (px-0097.07 F26)', async t => {
  const f = mappedLaunch(t, 'pi', true);
  const eligible = [agentRouteKey(f.primary), 'codex'];
  const configuration = { ...f.options.configuration, agents: { ...f.options.configuration.agents, override: eligible[0] } };
  f.block(f.primary);
  const launch = await startAgent('active', {
    ...f.options, configuration,
    selectAgentFn: (step, options) => selectAgent(step, { ...options, checkAvailability: false,
      config: { steps: { active: { eligible } } } }),
    launchAgentFn: input => {
      const observed = f.options.launchAgentFn(input);
      return input.env?.FORGEJO_USER === f.target.agent ? { result: { status: 1 } } : observed;
    },
  });
  assert.deepEqual(f.launches.map(([family]) => family), [f.target.agent, 'codex']);
  assert.equal(launch.agent, 'codex');
  assert.equal(launch.agentRoute, undefined);
  assert.deepEqual(launch.mappedPrimary, f.primary);
});

for (const blockOnRefusal of [false, true]) {
  test(`a refused primary considers the mapped route or returns to the draw (checked block: ${blockOnRefusal}, px-0097.07 F43)`, async t => {
    t.mock.method(Math, 'random', () => 0);
    const f = mappedLaunch(t, 'pi', true);
    const primaryKey = agentRouteKey(f.primary);
    const configuration = { ...f.options.configuration, agents: { ...f.options.configuration.agents, override: primaryKey } };
    const eligible = blockOnRefusal ? [primaryKey, 'codex'] : [primaryKey, f.primary.agent, 'codex'];
    const launches: string[] = [];
    let draws = 0;
    const launch = await startAgent('active', {
      ...f.options, configuration,
      runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(eligible, tried, new Set()),
      selectAgentFn: (step, options) => {
        assert.ok(++draws <= 3, 'the alternate key for the same route must also be retired');
        return selectAgent(step, { ...options, checkAvailability: false, config: { steps: { active: { eligible } } } });
      },
      launchAgentFn: input => {
        const family = input.env!.FORGEJO_USER!;
        launches.push(family);
        if (family !== f.primary.agent) { return { result: { status: 0 } }; }
        assert.equal(launches.length, 1, 'a refused primary must not be retried directly');
        if (blockOnRefusal) { f.block(f.primary); }
        return { resultPromise: Promise.resolve({ status: null, error: Object.assign(new Error('missing in worktree'), { code: 'ENOENT' }) }) };
      },
    });
    const expected = blockOnRefusal ? f.target.agent : 'codex';
    assert.equal(draws, blockOnRefusal ? 1 : 3);
    assert.deepEqual(launches, [f.primary.agent, expected]);
    assert.equal(launch.agent, expected);
  });
}

test('a refused mapped launch preserves the retained captures at capacity (px-0097.07 F20)', async t => {
  const f = mappedLaunch(t);
  const slug = 'mapped-history-retention';
  const runsDir = missionRunsDir(f.options.worktree, slug);
  fs.mkdirSync(runsDir, { recursive: true });
  const now = Date.now();
  const prior = Array.from({ length: MAX_RUNS_PER_MISSION }, (_, index) => {
    const name = `execute-opencode-a1-old${index}`;
    const dir = path.join(runsDir, name);
    fs.mkdirSync(dir);
    const stamp = new Date(now - (MAX_RUNS_PER_MISSION - index) * 1000);
    fs.utimesSync(dir, stamp, stamp);
    return name;
  });
  f.block(f.primary);
  const options = { ...f.options, slug, agentRoute: f.primary };
  await assert.rejects(startAgent('active', { ...options, launchHistory: { async append(event) {
    if (event.eventType === FLOW_LAUNCH_PREPARED_EVENT) { f.block(f.target); }
  } } }), AgentPoolExhaustedError);
  assert.deepEqual(f.launches, []);
  assert.deepEqual(fs.readdirSync(runsDir).sort(), [...prior].sort());

  f.blocks.delete(agentRouteKey(f.target));
  const launch = await startAgent('active', options);
  assert.equal(launch.agent, f.target.agent);
  assert.deepEqual(fs.readdirSync(runsDir).sort(), [...prior.slice(1), launch.result.runId].sort());
});

for (const interim of [undefined, {}]) {
  test(`an ENOENT result with no mapped child never publishes a launch identity ${interim ? 'with an interim result (px-0097.07 F32)' : '(px-0097.07 F13)'}`, async t => {
    const f = mappedLaunch(t);
    const events: OperationalHistoryEntry[] = [];
    f.block(f.primary);
    const slug = 'mapped-missing-child';
    await assert.rejects(startAgent('active', { ...f.options, slug, agentRoute: f.primary,
      launchHistory: { async append(event) { events.push(event); } },
      launchAgentFn: () => ({ result: interim, resultPromise: Promise.resolve({
        status: null, error: Object.assign(new Error('launcher disappeared'), { code: 'ENOENT' }),
      }) }),
      onLaunch: () => assert.fail('an unstarted launcher must not publish the implementer'),
    }), { kind: 'agent-pool-exhausted', message: /launcher could not be started \(ENOENT\)/ });
    assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_CANCELLED_EVENT]);
    const { runId } = JSON.parse(events[0]!.eventData);
    assert.ok(!fs.existsSync(path.join(missionRunsDir(f.options.worktree, slug), runId)));
  });
}

test('a mapped spawn refusal throws without returning a repair implementer (px-0097.07 F23)', async t => {
  const f = mappedLaunch(t);
  const events: OperationalHistoryEntry[] = [];
  const slug = 'mapped-spawn-refusal';
  const runsDir = missionRunsDir(f.options.worktree, slug);
  const openSync = fs.openSync;
  let captureFd: number | undefined;
  t.mock.method(fs, 'openSync', (file: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode | null) => {
    const fd = openSync(file, flags, mode);
    if (typeof file === 'string' && file.startsWith(path.join(runHistoryRoot(f.options.worktree), '.pending-')) && path.basename(path.dirname(file)) === 'stderr') {
      captureFd = fd;
    }
    return fd;
  });
  t.after(() => {
    if (captureFd === undefined) { return; }
    try { fs.closeSync(captureFd); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EBADF') { throw error; } }
  });
  f.block(f.primary);
  const error = Object.assign(new Error('spawn temporarily unavailable'), { code: 'EAGAIN' });
  await assert.rejects(startAgent('act-on-review', {
    ...f.options, slug, agentRoute: f.primary,
    launchHistory: { async append(event) { events.push(event); } },
    launchAgentFn: input => {
      input.teeOptions?.capture?.write('stderr', Buffer.from('launcher diagnostic\n'));
      return { resultPromise: Promise.resolve({ status: null, error }) };
    },
    onLaunch: () => assert.fail('an unstarted launcher must not publish the implementer'),
  }), { code: 'EAGAIN' });
  assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_CANCELLED_EVENT]);
  const { runId } = JSON.parse(events[0]!.eventData);
  assert.ok(!fs.existsSync(path.join(runsDir, runId)));
  assert.notEqual(captureFd, undefined);
  assert.throws(() => fs.fstatSync(captureFd!), { code: 'EBADF' });
});

test('an asynchronous in-process mapped launch confirms and retains its run (px-0097.07 F14)', async t => {
  const f = mappedLaunch(t);
  const events: OperationalHistoryEntry[] = [];
  const slug = 'mapped-in-process';
  f.block(f.primary);
  let published: string | null | undefined;
  const launch = await startAgent('active', { ...f.options, slug, agentRoute: f.primary,
    launchHistory: { async append(event) { events.push(event); } },
    launchAgentFn: () => ({ resultPromise: Promise.resolve({ status: 0 }) }),
    onLaunch: event => { published = event.runId; },
  });
  const { repositoryId, runId } = JSON.parse(events[0]!.eventData);
  assert.equal(launch.result.runId, runId);
  assert.equal(published, runId);
  assert.deepEqual(recordedLaunches(events, repositoryId).get(slug)?.launches.map(entry => entry.runId), [runId]);
  assert.ok(fs.existsSync(path.join(missionRunsDir(f.options.worktree, slug), runId)));
});

for (const pane of ['refused', 'exec refused', 'primary cleared', 'target blocked', 'started and exited', 'still running']) {
  test(`tmux publishes a mapped launch only on command startup (${pane}, px-0097.07 F34, F37, F38)`, async t => {
    const f = mappedLaunch(t, 'opencode');
    const { worktree } = f.options;
    const configFile = path.join(worktree, 'workflow.config.json');
    const product = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    product.adapters.terminal = { host: 'tmux', whenUnavailable: 'fail' };
    fs.writeFileSync(configFile, JSON.stringify(product));
    for (const stream of [process.stdin, process.stdout]) {
      const tty = Object.getOwnPropertyDescriptor(stream, 'isTTY');
      Object.defineProperty(stream, 'isTTY', { value: true, configurable: true });
      t.after(() => {
        if (tty) { Object.defineProperty(stream, 'isTTY', tty); }
        else { Reflect.deleteProperty(stream, 'isTTY'); }
      });
    }
    const configuration = resolveConfiguration({ PARALLIX_HOME: worktree, PARALLIX_NO_BUBBLEWRAP: '1',
      PARALLIX_TERMINAL_STATE_DIR: path.join(worktree, 'terminal') });
    t.mock.method(bulkStorageProbe, 'statfs', () => ({ type: 0xef53 }));
    const originalSpawnSync = childProcess.spawnSync;
    t.mock.method(childProcess, 'spawnSync', (command: string, args: string[], options: childProcess.SpawnSyncOptions) =>
      command === 'tmux' ? { status: 0, stdout: 'tmux 3.7', stderr: '' } : originalSpawnSync(command, args, options));
    mockProviderDispatchSockets(t.mock);
    const stale = pane === 'primary cleared' || pane === 'target blocked';
    const refused = pane === 'refused' || pane === 'exec refused';
    let commandStarted = false;
    let commandSettled = false;
    let hostScript: string | undefined;
    let closeProvider: (() => void) | undefined;
    let stopHost: (() => void) | undefined;
    const launches: { runId: string | null; commandStarted: boolean; commandSettled: boolean }[] = [];
    const originalKill = process.kill;
    t.mock.method(process, 'kill', (pid: number, signal?: number | NodeJS.Signals) => {
      if (pid === -2_000_000_001) { stopHost?.(); return true; }
      return originalKill(pid, signal);
    });
    t.mock.method(childProcess, 'spawn', (command: string, args: string[]) => {
      const hosted = command === 'sh' && path.basename(args[0] ?? '') === 'host.sh';
      const child = Object.assign(new EventEmitter(), { pid: hosted ? 2_000_000_001 : 2_000_000_002,
        stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough() });
      if (hosted) {
        hostScript = args[0];
        const scratch = path.dirname(hostScript!);
        let hostClosed = false;
        const closeHost = (status: number) => {
          if (hostClosed) { return; }
          hostClosed = true;
          child.emit('close', status, null);
        };
        stopHost = () => closeHost(70);
        child.stdin.on('finish', () => {
          fs.writeFileSync(path.join(scratch, 'output.drained'), '');
          closeHost(Number(fs.readFileSync(path.join(scratch, 'output.status'), 'utf8')));
        });
        void setImmediate().then(() => {
          if (pane === 'refused') { closeHost(70); return; }
          if (pane === 'primary cleared') { f.blocks.delete(agentRouteKey(f.primary)); }
          if (pane === 'target blocked') { f.block(f.target); }
          fs.writeFileSync(path.join(scratch, 'output.ready'), '');
        });
      } else {
        assert.ok(hostScript, 'the terminal host starts before the provider wrapper');
        assert.equal(stale, false, 'a stale mapping cannot release the provider wrapper');
        void setImmediate().then(async () => {
          const grant = await requestProviderDispatch(args);
          assert.deepEqual(grant?.key, null, 'the mapped route requires admission without a credential');
          const started = pane !== 'exec refused';
          commandStarted = started;
          closeProvider = () => {
            commandSettled = true;
            child.emit('close', started ? 0 : 127, null);
          };
          grant!.reply(started);
          if (pane !== 'still running') { closeProvider(); }
        });
      }
      return child;
    });
    f.block(f.primary);
    const slug = 'mapped-hosted-command';
    const events: OperationalHistoryEntry[] = [];
    const launch = startAgent('active', { ...f.options, configuration, slug, agentRoute: f.primary,
      launchHistory: { async append(event) { events.push(event); } },
      launchAgentFn: input => input.model === `${f.primary.provider}/${f.primary.model}`
        ? { result: { status: 0 } }
        : { resultPromise: spawnAndTee('opencode', [], { ...input.teeOptions, cwd: worktree, configuration }) },
      onLaunch: event => {
        assert.ok(event.runId);
        launches.push({ runId: event.runId, commandStarted, commandSettled });
        if (pane === 'still running' && commandStarted) { closeProvider?.(); }
      },
    });
    const runsDir = missionRunsDir(worktree, slug);
    if (pane === 'primary cleared') {
      const result = await launch;
      assert.deepEqual(result.agentRoute, f.primary);
      assert.equal(commandStarted, false);
      assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_CANCELLED_EVENT,
        FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_EVENT]);
      assert.deepEqual(fs.readdirSync(runsDir), [result.result.runId]);
    } else if (refused || stale) {
      await assert.rejects(launch, (error: Error & { code?: string; detail?: string }) => {
        if (pane === 'exec refused') { assert.match(error.message, /launcher could not be started \(ENOENT\)/); }
        else if (stale) { assert.ok(error instanceof AgentPoolExhaustedError); }
        else { assert.ok(error instanceof Error); }
        return true;
      });
      assert.deepEqual(launches, []);
      assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_CANCELLED_EVENT]);
      assert.deepEqual(runHistoryFileSystem.listDirs(runsDir), []);
    } else {
      const { result } = await launch;
      assert.equal(result.status, 0);
      assert.deepEqual(launches, [{ runId: result.runId, commandStarted: true, commandSettled: pane === 'started and exited' }]);
      assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_EVENT]);
      assert.deepEqual(fs.readdirSync(runsDir), [result.runId]);
    }
    assert.ok(hostScript?.endsWith('/host.sh'));
  });
}

for (const boundary of [FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT]) {
  test(`a mapped ${boundary} preserves a legacy capture retained during admission (px-0097.07 F35)`, async t => {
    const f = mappedLaunch(t);
    const other = registeredMkdtemp('other-launch-history-');
    const repository = resolveMissionRepository(other);
    const terminal = createMissionTerminalCapability(other, f.options.configuration, () => null, repository);
    const preparedAt = '2026-11-10T00:00:00.000Z';
    const legacyAt = '2026-11-11T00:00:00.000Z';
    const startedAt = '2026-11-12T00:00:00.000Z';
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(preparedAt) });
    const rows: OperationalHistoryEntry[] = [];
    const legacySlug = 'legacy-mission';
    const history: OperationalHistoryRepository = {
      async findAll() { return rows; },
      async findByType(type) { return rows.filter(row => row.eventType === type); },
      async findByTypeForMission() { return []; },
      async earliestCreatedAtForTypes(types) { return rows.find(row => types.includes(row.eventType))?.createdAt ?? null; },
      async clear() { rows.length = 0; },
      async append(row) {
        if (boundary === FLOW_LAUNCH_GAP_EVENT && row.eventType === FLOW_LAUNCH_EVENT) { throw new Error('append refused'); }
        rows.push(row);
        if (row.eventType !== FLOW_LAUNCH_PREPARED_EVENT) { return; }
        t.mock.timers.setTime(Date.parse(legacyAt));
        const identity = agentRunIdentity({ repositoryId: repository.id, missionId: legacySlug, role: 'execute', family: 'codex', attempt: 1,
          startedAtMs: Date.now() });
        openRunCapture({ worktree: other, repositoryRoot: other, identity, runId: agentRunId(identity), terminalHost: 'pipe',
          configuredModel: 'legacy' }).finish({ exitCode: 0, signal: null });
        t.mock.timers.setTime(Date.parse(startedAt));
      },
    };
    f.block(f.primary);
    const slug = 'mapped-history-start-time';
    const { result } = await startAgent('active', { ...f.options, slug, agentRoute: f.primary, launchHistory: history });
    const flow = await retainedFlowRunRecords(terminal, new Set([legacySlug]), history, repository.id, [], []);
    assert.deepEqual(flow.get(legacySlug)?.launches.map(run => run.model), ['legacy']);
    assert.deepEqual(rows.map(row => [row.eventType, row.createdAt]), [[FLOW_LAUNCH_PREPARED_EVENT, preparedAt], [boundary, startedAt]]);
    if (boundary === FLOW_LAUNCH_EVENT) { assert.equal(JSON.parse(rows[1]!.eventData).startedAt, startedAt); }
    const record = JSON.parse(fs.readFileSync(path.join(missionRunsDir(f.options.worktree, slug), result.runId!, 'run.json'), 'utf8'));
    assert.equal(record.startedAt, startedAt);
  });
}

test('the supervisor handles a rejection while mapped launch confirmation is pending (px-0097.07 F36)', async t => {
  const f = mappedLaunch(t);
  const { promise, reject } = Promise.withResolvers<never>();
  const error = new Error('provider result rejected');
  const child = Object.assign(new childProcess.ChildProcess(), { pid: 2_000_000_001 });
  const slug = 'mapped-pending-confirmation';
  let runId: string | null = null;
  const launches: string[] = [];
  f.block(f.primary);
  await assert.rejects(startAgent('active', { ...f.options, slug, agentRoute: f.primary,
    launchHistory: { async append(event) {
      if (event.eventType === FLOW_LAUNCH_EVENT) {
        reject(error);
        await setImmediate();
      }
    } },
    launchAgentFn: input => {
      input.teeOptions?.onSpawn?.(child);
      return { resultPromise: promise };
    },
    onLaunch: event => { runId = event.runId ?? null; launches.push(event.agent); },
  }), rejection => rejection === error);
  assert.deepEqual(launches, [f.target.agent]);
  assert.ok(runId);
  const record = JSON.parse(fs.readFileSync(path.join(missionRunsDir(f.options.worktree, slug), runId, 'run.json'), 'utf8'));
  assert.equal(record.state, 'exited');
});

for (const promptError of [false, true]) {
  test(`a retry with fallback enabled restores a cleared primary after a mapped exit (px-0097.07 ${promptError ? 'F22' : 'F17'})`, async t => {
    const f = mappedLaunch(t);
    f.block(f.primary);
    const sessionMarkerPort: SessionMarkerPort = {
      findResumable: async (missionId, role, agent, routeKey) => ({
        missionId, role, agent, sessionId: 'old-primary-session', lastLaunched: new Date().toISOString(), routeKey,
      }),
      find: async () => null, save: async () => {}, delete: async () => {},
    };
    const sessions: Array<[boolean | undefined, string | null | undefined]> = [];
    const events: OperationalHistoryEntry[] = [];
    const published: string[] = [];
    const slug = 'mapped-retry';
    const launch = await startAgent('active', { ...f.options, slug, role: 'implementer', sessionMarkerPort,
      onLaunch: event => { published.push(event.agent); },
      launchHistory: { async append(event) { events.push(event); } },
      launchAgentFn: input => {
        sessions.push([input.resume, input.sessionId]);
        f.options.launchAgentFn(input);
        if (f.launches.length === 1) {
          f.blocks.delete(agentRouteKey(f.primary));
          if (promptError) {
            input.teeOptions?.capture?.write('stdout', Buffer.from('Pi rendered output\n'));
            return { resultPromise: Promise.resolve({ status: 1, sessionId: 'started-pi-session', error: new Error('prompt failed') }) };
          }
          return { result: { status: 1, stderr: 'controlled failure' } };
        }
        return { result: { status: 0 } };
      },
    });
    assert.equal(launch.agent, f.primary.agent);
    assert.deepEqual(f.launches, [['pi', 'two/alternate'], ['opencode', 'one/vendor/main']]);
    assert.deepEqual(sessions, [[false, null], [false, null]]);
    assert.deepEqual(published, [f.target.agent, f.primary.agent]);
    const { repositoryId, runId } = JSON.parse(events[0]!.eventData);
    assert.deepEqual(recordedLaunches(events, repositoryId).get(slug)?.launches.map(entry => entry.family), published);
    if (promptError) {
      const capture = path.join(missionRunsDir(f.options.worktree, slug), runId);
      const segment = fs.readdirSync(path.join(capture, 'stdout'))[0]!;
      assert.equal(fs.readFileSync(path.join(capture, 'stdout', segment), 'utf8'), 'Pi rendered output\n');
      const metadata = JSON.parse(fs.readFileSync(path.join(capture, 'run.json'), 'utf8'));
      assert.equal(metadata.providerSessionId, 'started-pi-session');
      assert.equal(metadata.exitCode, 1);
    }
  });
}

test('final mapping admission snapshots both block scopes after the target availability probe (px-0097.07 F10)', async t => {
  const f = mappedLaunch(t);
  f.block(f.primary);
  let historyPrepared = false;
  let clearedDuringProbe = false;
  const launch = await startAgent('active', { ...f.options, slug: 'mapped-snapshot', agentRoute: f.primary,
    readAgentBlockSnapshot: async () => {
      const entries = Object.fromEntries(f.blocks);
      const now = Date.now();
      return (agent, route) => resolvePersistedAgentBlock(agent, entries, null, now, route).blocked;
    },
    assertAgentSupportedFn: agent => {
      if (agent !== f.target.agent || !historyPrepared) { return; }
      f.blocks.delete(agentRouteKey(f.primary));
      clearedDuringProbe = true;
    },
    launchHistory: { async append(event) { historyPrepared ||= event.eventType === FLOW_LAUNCH_PREPARED_EVENT; } },
  });
  assert.equal(clearedDuringProbe, true);
  assert.deepEqual(launch.agentRoute, f.primary);
  assert.deepEqual(f.launches, [['opencode', 'one/vendor/main']]);
});
