/**
 * TASK-2377: Reproduce reviewer fallback missing when all agents exhausted.
 *
 * Bug: startAgent throws "All eligible agents exhausted" when all non-excluded
 * agents fail, without trying excluded agents (like the implementer) as a
 * last-resort self-reviewer.
 *
 * Fix: startAgent tries excluded agents after non-excluded pool exhausts.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import fs from 'node:fs';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repositoryReviewPolicy = fs.readFileSync(
  path.resolve(__dirname, '../../../../prompts/review.md'),
  'utf8',
).trimEnd();

import { startAgent, setCommandPathProbe, setLauncherHealthProbe } from '../../../../src/adapters/agents/agents.js';
import { normalizeProviderFailure } from '../../../../src/adapters/process/failure-normalization.js';
import { agentFamily, agentRouteKey, AgentPoolExhaustedError, selectAgent as selectSnapshot, selectableAgents } from '../../../../src/domain/agents.js';
import { missionId } from '../../../../src/domain/mission.js';
import type { SessionMarkerPort } from '../../../../src/application/domain-ports.js';
import type { AgentLauncherInput, AgentProcessSpawn } from '../../../../src/adapters/agents/agent-process-types.js';
import { spawnAndTee, SpawnAdmissionRefusedError, type SupervisedChild } from '../../../../src/adapters/process/spawn-tee.js';
import { buildCompactReviewPrompt } from '../../../../src/adapters/review/review-prompts.js';
import { fakeLauncher } from '../../../lib/agent-mock.js';
import { mockProviderDispatchSockets, requestProviderDispatch } from '../../../fixtures/provider-dispatch-sockets.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { selectAgent } from '../../../../src/adapters/agents/launcher-selection.js';
import { SqliteAgentSelectionSnapshotAdapter } from '../../../../src/adapters/agents/agent-selection-snapshot.js';
import { materializeBlocklistSnapshot } from '../../../../src/adapters/sqlite/blocklist-snapshot.js';
import { defaultBlockContext, resolveBlockContext, type BlockContext } from '../../../../src/adapters/agents/agent-block-selection.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import { randomUUID } from 'node:crypto';
import { __setJsonFormatDetectForTest, __setJsonFormatSupportForTest, __setSpawnAndTeeForTest } from '../../../../src/adapters/agents/opencode.js';
import type { AgentBlockEntry } from '../../../../src/application/ports/agent-blocklist.js';
import { ConcreteAgentReadAdapter } from '../../../../src/adapters/backlog/concrete-agent-read-adapter.js';
import { projectAgentAvailability } from '../../../../src/application/projections/agent-status.js';
import { missionRunsDir, openRunCapture, runHistoryFileSystem } from '../../../../src/adapters/filesystem/run-history-store.js';
import { agentRunId, agentRunIdentity } from '../../../../src/domain/agent-run.js';
import { recordedLaunches } from '../../../../src/application/run-launch-history.js';
import type { OperationalHistoryEntry } from '../../../../src/application/ports/operation-history.js';
import { MAX_RUNS_PER_MISSION, RUN_RECORD_FILE } from '../../../../src/application/run-history-types.js';
import { SqliteDatabaseAdapter } from '../../../../src/adapters/sqlite/database-adapter.js';
import { showRun } from '../../../../src/application/run-history.js';

const routes = [
  { agent: 'opencode', provider: 'local', model: 'vendor/one' },
  { agent: 'opencode', provider: 'local', model: 'vendor/two' },
  { agent: 'pi', provider: 'local', model: 'vendor/one' },
];
const keys = routes.map(agentRouteKey);
const primary = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
const standard = { agent: 'opencode', provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' };
const freeModel = `${primary.provider}/${primary.model}`;
const standardModel = `${standard.provider}/${standard.model}`;
const primaryKey = agentRouteKey(primary);

function routeFixture(t: import('node:test').TestContext) {
  const worktree = registeredMkdtemp('selection-routes-');
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { routes,
    models: { custom: 'local/default' }, runners: { custom: 'pi' },
  } } }));
  const configuration = resolveConfiguration({ HOME: worktree, PARALLIX_HOME: path.join(worktree, 'operator') });
  const knownAgentFamilies = ['opencode', 'pi', 'custom'].map(agentFamily);
  return { worktree, configuration, knownAgentFamilies };
}

function standardFixture(t: import('node:test').TestContext) {
  const { worktree, configuration } = routeFixture(t);
  const eligible = [primaryKey];
  const config = { steps: { active: { eligible, selection: 'weighted', weights: { [primaryKey]: 1 } } } };
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { routes: [primary, standard] } } }));
  fs.mkdirSync(path.join(worktree, 'config'));
  fs.writeFileSync(path.join(worktree, 'config/agents.json'), JSON.stringify(config));
  const key = randomUUID();
  const options = {
    configuration: { ...configuration, agents: { ...configuration.agents, readDeepInfraKey: () => key } },
    worktree, prompt: 'fixture', assertAgentSupportedFn: () => {}, log: () => {}, noOutputWatchdog: false,
    isAgentBlockedFn: () => false,
    selectAgentFn: (step: string, options: Parameters<typeof selectAgent>[1]) => selectAgent(step, { ...options, config, checkAvailability: false }),
  };
  const primaryBlock = { agent: primary.agent, blocked: true, route: primary };
  const blocks = (tried: ReadonlySet<string>, rows: AgentBlockEntry[] = [primaryBlock]) => ({
    ...resolveBlockContext(eligible, tried, new Set()), runtimeBlocklist: materializeBlocklistSnapshot(rows),
  });
  __setJsonFormatSupportForTest(true);
  t.after(() => {
    __setJsonFormatSupportForTest(null);
    __setSpawnAndTeeForTest(null);
  });
  return { options, blocks, primaryBlock, worktree };
}

function mockOpencodeDispatch(launch: AgentProcessSpawn) {
  __setSpawnAndTeeForTest(async (command, args, options) => {
    if (options?.admitSpawn && !await options.admitSpawn()) { throw new SpawnAdmissionRefusedError(); }
    options?.onSpawn?.({ pid: process.pid } as SupervisedChild);
    return launch(command, args, options);
  });
}

test('DeepInfra Standard is recovery-only for the exact active free DeepSeek block (px-0097.10)', t => {
  const { worktree, configuration } = routeFixture(t);
  const target = standard;
  const [free, paid] = [primary, target].map(agentRouteKey);
  t.mock.method(Math, 'random', () => 0.99);
  const register = (registered: typeof primary[]) => fs.writeFileSync(path.join(worktree, 'workflow.config.json'),
    JSON.stringify({ adapters: { agents: { routes: registered } } }));
  register([primary, target]);

  const enabled = { ...configuration, agents: { ...configuration.agents, readDeepInfraKey: () => undefined } };
  const block = { agent: primary.agent, blocked: true, route: primary };
  const select = (step: string, rows: AgentBlockEntry[], options: { enabled?: boolean; other?: boolean; clear?: boolean; exclude?: string[] } = {}) =>
    selectAgent(step, {
      worktree, configuration: options.enabled === false ? configuration : enabled,
      config: {
        steps: { active: { eligible: [free, paid, ...(options.other ? ['custom'] : [])] }, review: { eligible: ['custom'] } },
        ...(options.clear ? { routeBlocklist: [{ ...primary, blocked: false }] } : {}),
      },
      runtimeBlocklist: materializeBlocklistSnapshot(rows),
      exclude: options.exclude,
    });

  setCommandPathProbe(name => name);
  setLauncherHealthProbe(() => ({ ok: true }));
  t.after(() => {
    setCommandPathProbe(name => name);
    setLauncherHealthProbe(() => ({ ok: true }));
  });
  for (const step of ['active', 'act-on-review']) {
    assert.equal(select(step, []), free);
    assert.equal(select(step, [{ ...block, route: { ...primary, model: 'sibling' } }]), free);
    assert.equal(select(step, [{ ...block, until: '2000-01-01T00:00:00Z' }]), free);
    assert.equal(select(step, [block], { clear: true }), free);
    assert.equal(select(step, [block], { other: true }), 'custom');
    assert.equal(select(step, [block]), paid);
    assert.throws(() => select(step, [block], { enabled: false }), /No agents are eligible/);
    assert.throws(() => select(step, [{ agent: primary.agent, blocked: true }]), /No agents are eligible/);
    assert.throws(() => select(step, [block, { ...block, route: target }]), /No agents are eligible/);
    assert.throws(() => select(step, [block], { exclude: [paid] }), /No agents are eligible/);
  }
  assert.equal(select('review', [block]), 'custom');
  register([primary]);
  assert.throws(() => select('active', [block]), /No agents are eligible/);
  register([primary, target]);
  setLauncherHealthProbe(() => ({ ok: false, reason: 'fixture unavailable' }));
  assert.throws(() => select('active', [block]), /No agents are eligible/);
});

test('repair reselects an inherited Standard route and a blocked exact pin refuses to switch (px-0097.10)', async t => {
  const { worktree, configuration } = routeFixture(t);
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: [primary, standard], models: { custom: 'local/default' }, runners: { custom: 'pi' },
  } } }));
  const eligible = [agentRouteKey(primary), 'custom'];
  const config = { steps: { active: { eligible } } };
  fs.mkdirSync(path.join(worktree, 'config'));
  fs.writeFileSync(path.join(worktree, 'config/agents.json'), JSON.stringify(config));
  const enabled = { ...configuration, agents: { ...configuration.agents, readDeepInfraKey: () => undefined } };
  const models: Array<string | null | undefined> = [];
  const launch = (step: string, route: typeof primary, pinnedAgent: boolean, blocked: boolean, customBlocked = true) => startAgent(step, {
    configuration: enabled, worktree, agentRoute: route, pinnedAgent, prompt: 'fixture',
    selectAgentFn: (step, options) => selectAgent(step, { ...options, config, checkAvailability: false }),
    runtimeBlockContextFn: async (_step, tried) => ({
      ...resolveBlockContext(eligible, tried, new Set([
        ...(blocked ? [agentRouteKey(primary)] : []), ...(customBlocked ? ['custom'] : []),
      ])),
      runtimeBlocklist: materializeBlocklistSnapshot(blocked ? [{ agent: primary.agent, blocked: true, route: primary }] : []),
    }),
    isAgentBlockedFn: (_family, route) => blocked && route?.provider === primary.provider,
    assertAgentSupportedFn: () => {}, log: () => {},
    launchAgentFn: input => {
      models.push(input.model);
      return { invocation: { command: 'fixture', args: [] }, result: { status: 0 } };
    },
  });

  for (const step of ['active', 'act-on-review']) {
    await assert.rejects(launch(step, primary, true, true), { code: 'PINNED_AGENT_UNAVAILABLE' });
    assert.deepEqual((await launch(step, primary, false, true)).agentRoute, standard);
    assert.deepEqual((await launch(step, standard, false, false)).agentRoute, primary);
    assert.equal((await launch(step, standard, false, true, false)).agent, 'custom');
  }
  assert.deepEqual(models, [standardModel, freeModel, 'local/default', standardModel, freeModel, 'local/default']);
});

test('normal selection excludes Standard through OpenCode family defaults and aliases (px-0097.10)', async t => {
  const fixture = routeFixture(t);
  const config = { steps: { active: { eligible: ['opencode', 'custom', agentRouteKey(primary)] } } };
  fs.writeFileSync(path.join(fixture.worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: [primary, standard], models: { opencode: standardModel, custom: standardModel }, runners: { custom: 'opencode' },
  } } }));
  const options = { ...fixture, config, checkAvailability: false };
  t.mock.method(Math, 'random', () => 0);
  for (const override of [undefined, 'opencode', 'custom']) {
    assert.equal(selectAgent('active', { ...options, configuration: {
      ...fixture.configuration, agents: { ...fixture.configuration.agents, override },
    } }), agentRouteKey(primary));
  }
  const snapshot = await new SqliteAgentSelectionSnapshotAdapter({ ...fixture, readConfig: () => config,
    blocklistRepo: { async findAll() { return []; }, async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {} },
    launcherStatus: () => ({ supported: true }),
  }).load();
  assert.deepEqual(selectableAgents(snapshot, 'active'), [agentRouteKey(primary)]);
});

for (const change of ['clear before first spawn', 'expire during cold format probe', 'clear before retry', 'expire before retry', 'missing credential'] as const) {
  test(`Standard launch handles ${change} at the spawn boundary (px-0097.10)`, async t => {
    const { worktree, configuration } = routeFixture(t);
    const primaryKey = agentRouteKey(primary);
    const config = { steps: { active: { eligible: [primaryKey] } } };
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { routes: [primary, standard] } } }));
    fs.mkdirSync(path.join(worktree, 'config'));
    fs.writeFileSync(path.join(worktree, 'config/agents.json'), JSON.stringify(config));
    const key = change === 'missing credential' ? undefined : randomUUID();
    const enabled = { ...configuration, agents: { ...configuration.agents, readDeepInfraKey: () => key } };
    let rows: AgentBlockEntry[] = [{ agent: primary.agent, blocked: true, route: primary }];
    const spawned: string[] = [];
    const started: Array<string | null> = [];
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    if (change === 'expire during cold format probe') {
      rows[0] = { ...rows[0], until: new Date(now + 1_000).toISOString() };
      __setJsonFormatDetectForTest(() => { now += 1_000; return true; });
    } else {
      __setJsonFormatSupportForTest(true);
    }
    mockOpencodeDispatch(async (_command, args, options) => {
      const model = args[args.indexOf('-m') + 1];
      spawned.push(model);
      assert.ok(options?.deepInfraKey === (model === standardModel ? key : undefined));
      if (model === freeModel) { return { status: 0 }; }
      rows = change === 'expire before retry' ? [{ ...rows[0], until: new Date(now).toISOString() }] : [];
      return { status: 1, failureReason: { version: 1, code: 'provider-unavailable', source: 'provider' } };
    });
    t.after(() => {
      __setJsonFormatSupportForTest(null);
      __setSpawnAndTeeForTest(null);
    });
    const attempt = startAgent('active', {
      configuration: enabled, worktree, assertAgentSupportedFn: () => {}, log: () => {},
      prompt: () => {
        if (change === 'clear before first spawn') { rows = []; }
        return 'fixture';
      },
      onLaunch: ({ model }) => { started.push(model); }, noOutputWatchdog: false,
      selectAgentFn: (step, options) => selectAgent(step, { ...options, config, checkAvailability: false }),
      runtimeBlockContextFn: async (_step, tried) => ({
        ...resolveBlockContext([primaryKey], tried, new Set()),
        runtimeBlocklist: materializeBlocklistSnapshot(rows),
      }),
      isAgentBlockedFn: () => false,
      updateAgentBlockFn: (_agent, _until, block) => {
        assert.deepEqual(block?.route, { provider: standard.provider, model: standard.model });
        return {};
      },
    });
    if (change === 'missing credential') {
      await assert.rejects(attempt, { message: 'Missing DEEPINFRA_API_KEY' });
      assert.deepEqual(spawned, []);
      assert.deepEqual(started, []);
    } else {
      assert.deepEqual((await attempt).agentRoute, primary);
      const retries = change === 'clear before retry' || change === 'expire before retry';
      assert.deepEqual(spawned, retries ? [standardModel, freeModel] : [freeModel]);
      assert.deepEqual(started, spawned);
    }
  });
}

test('a free-route usage limit writes its exact block and makes Standard recoverable (TASK-2891)', async t => {
  const { options, blocks } = standardFixture(t);
  const failure = normalizeProviderFailure({ status: 1, stdout: fs.readFileSync(new URL('../../../fixtures/opencode-free-usage-limit-2.4.4.jsonl', import.meta.url), 'utf8') });
  const rows: AgentBlockEntry[] = [];
  mockOpencodeDispatch(async (_command, args) =>
    args[args.indexOf('-m') + 1] === freeModel ? { status: 1, failureReason: failure } : { status: 0 });
  const launch = await startAgent('active', { ...options,
    runtimeBlockContextFn: async (_step, tried) => blocks(tried, rows),
    updateAgentBlockFn: (agent, until, write) => { rows.push({ agent, blocked: true, until, ...write }); return {}; } });
  assert.deepEqual(rows.map(({ route }) => route), [{ provider: primary.provider, model: primary.model }]);
  assert.deepEqual(launch.agentRoute, standard);
});

test('a Standard refusal after run capture opens leaves only the actual free launch in history (px-0097.10)', async t => {
  const { options, worktree, blocks } = standardFixture(t);
  const slug = 'px-4022';
  const runsDir = missionRunsDir(worktree, slug);
  const spawned: string[] = [];
  const events: OperationalHistoryEntry[] = [];
  let dispatch = false;
  __setSpawnAndTeeForTest(async (_command, args, options) => {
    dispatch = true;
    if (options?.admitSpawn && !await options.admitSpawn()) { throw new SpawnAdmissionRefusedError(); }
    spawned.push(args[args.indexOf('-m') + 1]);
    return { status: 0 };
  });
  await startAgent('active', {
    ...options, slug,
    launchHistory: { async append(event) { events.push(event); } },
    runtimeBlockContextFn: async (_step, tried) => blocks(tried, dispatch ? [] : undefined),
  });
  assert.deepEqual(spawned, [freeModel]);
  const history = recordedLaunches(events, path.basename(worktree)).get(slug);
  assert.deepEqual(history?.launches.map(launch => launch.model), [freeModel]);
  const [runId] = fs.readdirSync(runsDir);
  assert.deepEqual(fs.readdirSync(runsDir), history?.launches.map(launch => launch.sourceId));
  assert.equal(JSON.parse(fs.readFileSync(path.join(runsDir, runId, RUN_RECORD_FILE), 'utf8')).configuredProvider, 'opencode');
});

for (const retry of [false, true]) {
  test(`Standard checks expiry after synchronous ${retry ? 'retry route' : 'first dispatch policy'} reads (px-0097.10)`, async t => {
    const { options, blocks, primaryBlock, worktree } = standardFixture(t);
    let now = Date.now();
    const until = new Date(now + 1_000).toISOString();
    t.mock.method(Date, 'now', () => now);
    const read = fs.readFileSync;
    const file = path.join(worktree, retry ? 'workflow.config.json' : 'config/agents.json');
    let expiring = false;
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => {
      const content = read(...args);
      if (expiring && args[0] === file) { now += 1_000; expiring = false; }
      return content;
    });
    const spawned: string[] = [];
    __setSpawnAndTeeForTest(async (_command, args, spawnOptions) => {
      const model = args[args.indexOf('-m') + 1];
      if (spawnOptions?.admitSpawn) {
        expiring = !retry || spawned.length === 1;
        if (!await spawnOptions.admitSpawn()) { throw new SpawnAdmissionRefusedError(); }
      }
      spawned.push(model);
      spawnOptions?.onSpawn?.({ pid: process.pid } as SupervisedChild);
      return model === freeModel ? { status: 0 } : {
        status: 1, failureReason: { version: 1, code: 'provider-unavailable', source: 'provider' },
      };
    });
    const outcome = await startAgent('active', {
      ...options, runtimeBlockContextFn: async (_step, tried) => blocks(tried, [{ ...primaryBlock, until }]),
      updateAgentBlockFn: () => ({}),
    });
    assert.deepEqual(outcome.agentRoute, primary);
    assert.deepEqual(spawned, retry ? [standardModel, freeModel] : [freeModel]);
  });
}

for (const scenario of ['expiry during setup', 'setup error', 'expiry in pane', 'expiry before observer',
  'host error', 'provider exec error', 'fast provider', 'saturated pane'] as const) {
  test(`Standard terminal dispatch handles ${scenario} (px-0097.10)`, async t => {
    const { options, blocks, primaryBlock, worktree } = standardFixture(t);
    const slug = 'px-4022';
    const runsDir = missionRunsDir(worktree, slug);
    const setupError = Object.assign(new Error('Cannot write pane.env'), { code: 'ENOSPC' });
    let now = Date.now();
    const until = new Date(now + 1_000).toISOString();
    t.mock.method(Date, 'now', () => now);
    let prepared = 0;
    let cleaned = 0;
    const providerRuns = scenario === 'fast provider' || scenario === 'saturated pane';
    const wrapperDispatched = providerRuns || scenario === 'provider exec error' || scenario === 'expiry before observer';
    const hostStarts = wrapperDispatched || scenario === 'expiry in pane' || scenario === 'host error';
    const relayBytes: Buffer[] = [];
    let paneReady = false;
    let paneStatus = 70;
    let stopHost: (() => void) | undefined;
    mockProviderDispatchSockets(t.mock);
    t.mock.method(process, 'kill', (pid: number) => {
      if (pid === -4321) { stopHost?.(); }
      return true;
    });
    const spawn = t.mock.method(childProcess, 'spawn', (command: string, args: string[], spawnOptions: { env: NodeJS.ProcessEnv }) => {
      assert.ok(hostStarts, 'Terminal setup must prevent a paid spawn');
      const child = Object.assign(new EventEmitter(), { pid: command === 'host-fixture' ? 4321 : 4322,
        stdout: new PassThrough(), stderr: new PassThrough(),
        stdin: new Writable({ write(chunk, _encoding, done) {
          if (command === 'host-fixture') { relayBytes.push(Buffer.from(chunk)); child.stdout.write(chunk); }
          if (scenario !== 'saturated pane') { done(); }
        } }) });
      assert.equal(spawnOptions.env.DEEPINFRA_API_KEY, undefined);
      if (command !== 'host-fixture') {
        assert.ok(wrapperDispatched);
        void setImmediate().then(async () => {
          if (scenario === 'expiry before observer') { now += 1_000; }
          const grant = await requestProviderDispatch(args);
          if (scenario === 'expiry before observer') {
            assert.equal(grant, null);
            child.emit('close', 125, null);
            return;
          }
          assert.ok(grant && grant.key === options.configuration.agents.readDeepInfraKey());
          if (scenario === 'saturated pane') {
            for (let index = 0; index < 8; index++) {
              child.stdout.write(Buffer.alloc(64 * 1024, 's'));
              child.stderr.write(Buffer.alloc(64 * 1024, 'e'));
            }
          }
          if (providerRuns) { child.stdout.write('last stdout marker\n'); child.stderr.write('last stderr marker\n'); }
          grant.reply(providerRuns);
          child.emit('close', providerRuns ? 0 : 127, null);
        });
      } else if (scenario === 'host error') {
        void setImmediate().then(() => child.emit('close', 70, null));
      }
      else {
        stopHost = () => child.emit('close', null, 'SIGTERM');
        child.stdin.on('finish', () => child.emit('close', paneStatus, null));
        void setImmediate().then(() => {
          if (scenario === 'expiry in pane') { now += 1_000; }
          paneReady = true;
        });
      }
      return child;
    });
    const started: Array<string | null> = [];
    const events: OperationalHistoryEntry[] = [];
    __setSpawnAndTeeForTest(async (command, args, spawnOptions) => {
      if (!spawnOptions?.admitSpawn) { return { status: 0 }; }
      return spawnAndTee(command, args, {
        ...spawnOptions, stdoutSink: { write() {} },
        terminalHost: { host() {
          prepared++;
          if (scenario === 'setup error') { throw setupError; }
          if (scenario === 'expiry during setup') { now += 1_000; }
          return { command: 'host-fixture', args: [], cleanup: () => { cleaned++; },
            handoff: { ready: () => paneReady, drained: () => scenario !== 'saturated pane', complete(status) {
              paneStatus = status;
              if (scenario === 'saturated pane') { stopHost?.(); }
            } } };
        } },
      });
    });
    const launch = startAgent('active', {
      ...options, slug, onLaunch: ({ model }) => { started.push(model); },
      launchHistory: { async append(event) { events.push(event); } },
      runtimeBlockContextFn: async (_step, tried) => blocks(tried, [{ ...primaryBlock, until }]),
    });
    if (scenario === 'host error' || scenario === 'provider exec error') {
      await assert.rejects(launch, scenario === 'host error' ? /exit 70/ : /exit 127/);
    }
    const outcome = scenario === 'host error' || scenario === 'provider exec error' ? null : await launch;
    assert.equal(prepared, 1);
    assert.equal(spawn.mock.callCount(), wrapperDispatched ? 2 : Number(hostStarts));
    if (scenario === 'saturated pane') {
      assert.equal(Buffer.concat(relayBytes).length, 64 * 1024);
    } else {
      assert.equal(Buffer.concat(relayBytes).toString(), providerRuns ? 'last stdout marker\nlast stderr marker\n' : '');
    }
    if (scenario === 'setup error' || scenario === 'host error' || scenario === 'provider exec error') {
      if (scenario === 'setup error') { assert.equal(outcome?.result.error, setupError); }
      else { assert.equal(cleaned, 1); }
      assert.equal(outcome?.result.runId, undefined);
      assert.deepEqual(started, []);
      assert.deepEqual(events, []);
      assert.equal(fs.existsSync(runsDir), false);
    } else {
      assert.equal(cleaned, 1);
      const [run] = recordedLaunches(events, path.basename(worktree)).get(slug)?.launches ?? [];
      const model = providerRuns ? standardModel : freeModel;
      assert.deepEqual(started, [model]);
      assert.equal(run.model, model);
      if (providerRuns) {
        const record = JSON.parse(fs.readFileSync(path.join(runsDir, run.sourceId, RUN_RECORD_FILE), 'utf8'));
        const offset = scenario === 'saturated pane' ? 512 * 1024 : 0;
        for (const stream of ['stdout', 'stderr'] as const) {
          const snapshot = showRun({ runsDir, fs: runHistoryFileSystem, isAlive: () => false }, {
            runId: run.sourceId, stream, offset, length: 19,
          });
          assert.equal(snapshot.text, `last ${stream} marker\n`);
        }
        assert.equal(record.exitCode, 0);
        assert.equal(record.sources[0].complete, true);
        assert.equal(record.omissions.some((line: string) => line.includes('tmux pane received partial output')), scenario === 'saturated pane');
      }
    }
  });
}

test('a late Standard refusal leaves every retained run at the history cap (px-0097.10)', async t => {
  const { options, blocks, primaryBlock, worktree } = standardFixture(t);
  const slug = 'px-4022';
  const runsDir = missionRunsDir(worktree, slug);
  const now = Date.now();
  const retained = Array.from({ length: MAX_RUNS_PER_MISSION }, (_, index) => {
    const startedAtMs = now - (MAX_RUNS_PER_MISSION - index) * 1_000;
    const identity = agentRunIdentity({ repositoryId: path.basename(worktree), missionId: slug, role: 'execute', family: 'codex', attempt: 1, startedAtMs });
    const runId = agentRunId(identity);
    const capture = openRunCapture({ worktree, repositoryRoot: worktree, identity, runId, terminalHost: 'pipe' });
    capture.finish({ exitCode: 0, signal: null });
    fs.utimesSync(capture.dir, new Date(startedAtMs), new Date(startedAtMs));
    return runId;
  });
  let dispatch = false;
  let allowTarget = false;
  const events: OperationalHistoryEntry[] = [];
  __setSpawnAndTeeForTest(async (_command, _args, spawnOptions) => {
    dispatch = true;
    assert.ok(spawnOptions?.admitSpawn);
    assert.deepEqual(fs.readdirSync(runsDir).sort(), retained.toSorted());
    if (!await spawnOptions.admitSpawn()) { throw new SpawnAdmissionRefusedError(); }
    spawnOptions.onSpawn?.({ pid: process.pid } as SupervisedChild);
    return { status: 0 };
  });
  const launch = () => startAgent('active', {
    ...options, slug, launchHistory: { async append(event) { events.push(event); } },
    runtimeBlockContextFn: async (_step, tried) => blocks(tried,
      dispatch && !allowTarget ? [primaryBlock, { ...primaryBlock, route: standard }] : undefined),
  });
  await assert.rejects(launch(), AgentPoolExhaustedError);
  assert.deepEqual(events, []);
  assert.deepEqual(fs.readdirSync(runsDir).sort(), retained.toSorted());
  allowTarget = true;
  const { result } = await launch();
  assert.ok(result.runId);
  assert.deepEqual(fs.readdirSync(runsDir).sort(), [...retained.slice(1), result.runId].sort());
});

test('a pinned Standard retry refusal survives a pending FLOW append (px-0097.10)', async t => {
  const { options, blocks, worktree } = standardFixture(t);
  const slug = 'px-4022';
  const enteredAppend = Promise.withResolvers<void>();
  const finishAppend = Promise.withResolvers<void>();
  const providerExit = Promise.withResolvers<Awaited<ReturnType<AgentProcessSpawn>>>();
  let clear = false;
  let calls = 0;
  let starts = 0;
  const events: OperationalHistoryEntry[] = [];
  mockOpencodeDispatch(async () => { calls++; return providerExit.promise; });
  const attempt = assert.rejects(startAgent('active', {
    ...options, slug, agentRoute: standard, onLaunch: () => { starts++; },
    runtimeBlockContextFn: async (_step, tried) => blocks(tried, clear ? [] : undefined),
    launchHistory: { async append(event) {
      enteredAppend.resolve();
      await finishAppend.promise;
      events.push(event);
    } },
  }), { code: 'PINNED_AGENT_UNAVAILABLE' });
  try {
    await Promise.race([enteredAppend.promise, attempt]);
    clear = true;
    providerExit.resolve({ status: 1, failureReason: { version: 1, code: 'provider-unavailable', source: 'provider' } });
    await setImmediate();
  } finally { finishAppend.resolve(); }
  await attempt;
  assert.equal(calls, 1);
  assert.equal(starts, 1);
  const [run] = recordedLaunches(events, path.basename(worktree)).get(slug)?.launches ?? [];
  assert.equal(run.model, standardModel);
  const record = JSON.parse(fs.readFileSync(path.join(missionRunsDir(worktree, slug), run.sourceId, RUN_RECORD_FILE), 'utf8'));
  assert.equal(record.state, 'exited');
  assert.equal(record.exitCode, 1);
});

for (const trigger of ['launch callback failure', 'authoritative completion'] as const) {
  test(`${trigger} stops and settles the current Standard retry (px-0097.10)`, async t => {
    const { options, blocks, worktree } = standardFixture(t);
    const slug = 'px-4022';
    const enteredCallback = Promise.withResolvers<void>();
    const retryStarted = Promise.withResolvers<void>();
    const retrySignalled = Promise.withResolvers<void>();
    const releaseRetry = Promise.withResolvers<void>();
    const failure = new Error('Launch callback fixture failure');
    let calls = 0;
    let retryAlive = true;
    const signals: NodeJS.Signals[] = [];
    t.mock.method(process, 'kill', (pid: number) => {
      if (pid === 9872 && retryAlive) { return true; }
      throw Object.assign(new Error('Process exited'), { code: 'ESRCH' });
    });
    __setSpawnAndTeeForTest(async (_command, _args, spawnOptions) => {
      assert.ok(spawnOptions?.admitSpawn);
      if (!await spawnOptions.admitSpawn()) { throw new SpawnAdmissionRefusedError(); }
      if (++calls === 1) {
        spawnOptions.onSpawn?.({ pid: 9871 } as SupervisedChild);
        await enteredCallback.promise;
        return { status: 1, failureReason: { version: 1, code: 'provider-unavailable', source: 'provider' } };
      }
      spawnOptions.onSpawn?.({ pid: 9872, terminateTree(signal: NodeJS.Signals) {
        signals.push(signal);
        retryAlive = false;
        retrySignalled.resolve();
      } } as SupervisedChild);
      retryStarted.resolve();
      await releaseRetry.promise;
      return { status: null, signal: 'SIGTERM' };
    });
    const events: OperationalHistoryEntry[] = [];
    const launch = startAgent('active', {
      ...options, slug,
      onLaunch: async () => {
        enteredCallback.resolve();
        if (trigger === 'launch callback failure') { await retryStarted.promise; throw failure; }
      },
      ...(trigger === 'authoritative completion' ? {
        authoritativeCompletion: async () => { await retryStarted.promise; return true; },
      } : {}),
      runtimeBlockContextFn: async (_step, tried) => blocks(tried),
      launchHistory: { async append(event) { events.push(event); } },
    });
    const attempt = trigger === 'launch callback failure'
      ? assert.rejects(launch, error => error === failure)
      : launch.then(outcome => {
        assert.equal(outcome.result.completedAuthoritatively, true);
        assert.equal(outcome.result.status, 0);
        assert.deepEqual(outcome.result.providerExit, { status: null, signal: 'SIGTERM' });
      });
    try {
      const deadline = AbortSignal.timeout(350);
      const stalled = new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('Current retry was not stopped')), { once: true }));
      await Promise.race([retrySignalled.promise, attempt, stalled]);
      assert.deepEqual(signals, ['SIGTERM']);
      const [run] = recordedLaunches(events, path.basename(worktree)).get(slug)?.launches ?? [];
      const record = () => JSON.parse(fs.readFileSync(path.join(missionRunsDir(worktree, slug), run.sourceId, RUN_RECORD_FILE), 'utf8'));
      assert.equal(record().state, 'running');
      releaseRetry.resolve();
      await attempt;
      assert.equal(record().state, 'exited');
      assert.equal(record().signal, 'SIGTERM');
      assert.equal(calls, 2);
    } finally {
      releaseRetry.resolve();
      await attempt.catch(() => {});
    }
  });
}

test('authoritative completion cancels Standard while retry admission is pending (px-0097.10)', async t => {
  const { options, blocks } = standardFixture(t);
  const firstLaunched = Promise.withResolvers<void>();
  const retryPending = Promise.withResolvers<void>();
  const releaseRetry = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  let dispatches = 0;
  t.mock.method(process, 'kill', () => { throw Object.assign(new Error('Process exited'), { code: 'ESRCH' }); });
  __setSpawnAndTeeForTest(async (_command, _args, spawnOptions) => {
    assert.ok(spawnOptions?.launchSignal);
    if (++dispatches === 1) {
      spawnOptions.onSpawn?.({ pid: 9871 } as SupervisedChild);
      await firstLaunched.promise;
      return { status: 1, failureReason: { version: 1, code: 'provider-unavailable', source: 'provider' } };
    }
    spawnOptions.launchSignal.addEventListener('abort', () => aborted.resolve(), { once: true });
    retryPending.resolve();
    await releaseRetry.promise;
    if (spawnOptions.launchSignal.aborted) { throw new SpawnAdmissionRefusedError(); }
    assert.fail('The pending retry was permitted to start');
  });
  const launch = startAgent('active', {
    ...options,
    onLaunch: () => { firstLaunched.resolve(); },
    authoritativeCompletion: async () => { await retryPending.promise; return true; },
    runtimeBlockContextFn: async (_step, tried) => blocks(tried),
  });
  try {
    const deadline = AbortSignal.timeout(350);
    const stalled = new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('Retry admission was not cancelled')), { once: true }));
    await Promise.race([aborted.promise, launch, stalled]);
    releaseRetry.resolve();
    const { result } = await launch;
    assert.equal(result.completedAuthoritatively, true);
    assert.deepEqual(result.providerExit, { status: 1, signal: null });
    assert.equal(dispatches, 2);
  } finally {
    firstLaunched.resolve();
    releaseRetry.resolve();
    await launch.catch(() => {});
  }
});

test('active exhausts a blocked free route when the exact Standard route is excluded (px-0097.10)', async t => {
  const { options, blocks } = standardFixture(t);
  let selections = 0;
  await assert.rejects(startAgent('active', {
    ...options, exclude: [agentRouteKey(standard)],
    runtimeBlockContextFn: async (_step, tried) => blocks(tried),
    selectAgentFn: (step, selection) => {
      assert.equal(++selections, 1, 'Excluded Standard returned through the escape hatch');
      return options.selectAgentFn(step, selection);
    },
    launchAgentFn: () => assert.fail('The excluded Standard route cannot launch'),
  }), AgentPoolExhaustedError);
  assert.equal(selections, 1);
});

test('act-on-review exhausts an excluded family that resolves to Standard (px-0097.10)', async t => {
  const { worktree, configuration } = routeFixture(t);
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: [primary, standard], models: { opencode: standardModel },
  } } }));
  const eligible = ['opencode', 'claude'];
  const config = { steps: { active: { eligible, selection: 'weighted', weights: { opencode: 1, claude: 1 } } } };
  const blocked = new Set(['claude']);
  let selections = 0;
  await assert.rejects(startAgent('act-on-review', {
    worktree, configuration, prompt: 'fixture', exclude: ['opencode'],
    assertAgentSupportedFn: () => {}, isAgentBlockedFn: () => false, log: () => {},
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(eligible, tried, blocked),
    selectAgentFn: (step, options) => {
      assert.ok(++selections <= 2, 'The same excluded alias returned repeatedly');
      return selectAgent(step, { ...options, config, checkAvailability: false });
    },
    launchAgentFn: () => assert.fail('The excluded Standard alias cannot launch'),
  }), AgentPoolExhaustedError);
  assert.equal(selections, 2);
});

test('an unavailable blocklist cannot clear Standard under a local free block (px-0097.10)', async t => {
  const { worktree, configuration } = routeFixture(t);
  const config = { steps: { active: { eligible: [agentRouteKey(primary)] } }, routeBlocklist: [{ ...primary, blocked: true }] };
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { routes: [primary, standard] } } }));
  fs.mkdirSync(path.join(worktree, 'config'));
  fs.writeFileSync(path.join(worktree, 'config/agents.json'), JSON.stringify(config));
  t.mock.method(SqliteDatabaseAdapter.prototype, 'open', async () => { throw new Error('fixture blocklist unavailable'); });
  const enabled = { ...configuration, agents: { ...configuration.agents, readDeepInfraKey: randomUUID } };
  const context = await defaultBlockContext('active', new Set(), enabled, worktree);
  assert.equal(context.runtimeBlocklist, null);
  assert.ok(context.blocked.has(agentRouteKey(primary)));
  const select = (runtimeBlocklist: BlockContext['runtimeBlocklist']) =>
    selectAgent('active', { worktree, config, configuration: enabled, checkAvailability: false, runtimeBlocklist });
  assert.equal(select({}), agentRouteKey(standard));
  assert.throws(() => select(context.runtimeBlocklist), /No agents are eligible/);
  await assert.rejects(startAgent('active', {
    configuration: enabled, worktree, agentRoute: standard, assertAgentSupportedFn: () => {}, log: () => {},
    isAgentBlockedFn: () => false, prompt: 'fixture', launchAgentFn: () => assert.fail('unexpected Standard launch'),
  }), { code: 'PINNED_AGENT_UNAVAILABLE' });
});

test('normal draws distinguish registered combinations by runner and model (px-0097.06)', async t => {
  const fixture = routeFixture(t);
  const originalRandom = Math.random;
  t.after(() => { Math.random = originalRandom; });
  for (const [selection, draws] of [['random', [0, 0.4, 0.9]], ['weighted', [0, 0.25, 0.75]]] as const) {
    const config = { steps: { active: { eligible: keys, selection, weights: { [keys[0]]: 1, [keys[1]]: 2, [keys[2]]: 1 } } } };
    const adapter = new SqliteAgentSelectionSnapshotAdapter({ ...fixture, readConfig: () => config,
      blocklistRepo: { async findAll() { return []; }, async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {} },
      launcherStatus: () => ({ supported: true }),
    });
    const snapshot = await adapter.load();
    assert.deepEqual(selectableAgents(snapshot, 'active'), keys);
    for (const [index, draw] of draws.entries()) {
      Math.random = () => draw;
      assert.equal(selectSnapshot(snapshot, 'act-on-review', { random: () => draw }), keys[index]);
      assert.equal(selectAgent('active', { ...fixture, config, checkAvailability: false }), keys[index]);
    }
  }
});

test('WORKFLOW_AGENT selects an exact eligible route ahead of a weighted draw (px-0097.06)', t => {
  const fixture = routeFixture(t);
  const [first, second, other] = keys;
  const invalid = 'opencode:local/unregistered';
  const config = { steps: { active: { eligible: [...keys, invalid], selection: 'weighted',
    weights: { [first]: 0, [second]: 0, [other]: 1, [invalid]: 0 } } } };
  const select = (override: string, options: { exclude?: string[]; excludeFamilies?: Set<string>; blocked?: boolean } = {}) =>
    selectAgent('active', { ...fixture, config, checkAvailability: false,
      configuration: { ...fixture.configuration, agents: { ...fixture.configuration.agents, override } },
      exclude: options.exclude, excludeFamilies: options.excludeFamilies,
      runtimeBlocklist: materializeBlocklistSnapshot(options.blocked ? [
        { agent: routes[1].agent, blocked: true, route: { model: routes[1].model, provider: routes[1].provider } },
      ] : []),
    });

  assert.equal(select(second), second);
  assert.equal(select(second, { blocked: true }), other);
  assert.equal(select(second, { exclude: [second] }), other);
  assert.equal(select(second, { excludeFamilies: new Set(['opencode']) }), other);
  assert.equal(select(invalid), other);
});

test('a family WORKFLOW_AGENT prefers its eligible choices within an exact-route policy (px-0097.06)', t => {
  const fixture = routeFixture(t);
  const [first, second, other] = keys;
  const configuration = { ...fixture.configuration, agents: { ...fixture.configuration.agents, override: 'opencode' } };
  const select = (eligible: string[], exclude: string[] = []) => selectAgent('act-on-review', {
    ...fixture, configuration, exclude, checkAvailability: false,
    config: { steps: { active: { eligible, selection: 'weighted',
      weights: { [first]: 0, [second]: 0, [other]: 1, opencode: 0 } } } },
  });

  assert.equal(select(keys), first);
  assert.equal(select(keys, [first]), second);
  assert.equal(select(keys, ['opencode']), other);
  assert.equal(select([...keys, 'opencode']), 'opencode');
});

test('exact blocks and overrides agree across normal selection and board availability (px-0097.06)', async t => {
  const fixture = routeFixture(t);
  const [first, second] = routes;
  const exactBlock = { agent: first.agent, blocked: true, route: { model: first.model, provider: first.provider } };
  let entries: AgentBlockEntry[] = [exactBlock];
  const blocklistRepo = { async findAll() { return entries; }, async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {} };
  const active = { eligible: [keys[0], keys[1]], selection: 'weighted', weights: { [keys[0]]: 1, [keys[1]]: 1 } };
  const review = { eligible: ['opencode', 'pi'] };
  let config = { steps: { active, review }, blocklist: {}, routeBlocklist: [] as Array<typeof first & { blocked: boolean }> };
  const adapter = new SqliteAgentSelectionSnapshotAdapter({ ...fixture, readConfig: () => config, blocklistRepo, launcherStatus: () => ({ supported: true }) });
  const board = new ConcreteAgentReadAdapter({ ...fixture, rootDir: fixture.worktree, readAgentConfig: () => config, blocklistRepo });
  const selectOptions = () => ({ ...fixture, config, checkAvailability: false, runtimeBlocklist: materializeBlocklistSnapshot(entries) });

  assert.equal(selectAgent('active', selectOptions()), keys[1]);
  assert.deepEqual(selectableAgents(await adapter.load(), 'active'), [keys[1]]);
  const [row] = projectAgentAvailability(await board.loadAgentAvailability(), 0);
  assert.deepEqual(row.implementationRoutes?.map(choice => [choice.route.model, choice.available, choice.runtimeBlocked]),
    [[first.model, false, true], [second.model, true, undefined]]);
  assert.equal(selectAgent('review', { ...selectOptions(), exclude: ['opencode'] }), 'pi');

  config = { ...config, routeBlocklist: [{ ...first, blocked: false }] };
  assert.deepEqual(selectableAgents(await adapter.load(), 'active'), keys.slice(0, 2));
  entries = [{ agent: first.agent, blocked: true }, exactBlock];
  assert.deepEqual(selectableAgents(await adapter.load(), 'active'), []);
  config = { ...config, blocklist: { [first.agent]: false } };
  assert.deepEqual(selectableAgents(await adapter.load(), 'active'), keys.slice(0, 2));
  config = { ...config, steps: { ...config.steps, active: { eligible: [...active.eligible, 'opencode:local/unregistered'], selection: 'random', weights: {} } } };
  assert.deepEqual(selectableAgents(await adapter.load(), 'active'), keys.slice(0, 2));
});

test('active and repair launch a selected route and retry a healthy sibling (px-0097.06)', async t => {
  const fixture = routeFixture(t);
  const [first, second] = routes;
  const config = { steps: { active: { eligible: keys.slice(0, 2) } } };
  const originalRandom = Math.random;
  Math.random = () => 0;
  t.after(() => { Math.random = originalRandom; });
  for (const step of ['active', 'act-on-review']) {
    const models: Array<string | null | undefined> = [];
    const result = await startAgent(step, {
      ...fixture, prompt: 'fixture',
      selectAgentFn: (selectedStep, options) => selectAgent(selectedStep, { ...options, config, checkAvailability: false }),
      runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(config.steps.active.eligible, tried, new Set()),
      assertAgentSupportedFn: family => assert.equal(family, first.agent),
      isAgentBlockedFn: (_family, route) => route?.model === first.model && step === 'act-on-review',
      detectLimitHitFn: () => null,
      log: () => {},
      launchAgentFn: input => {
        models.push(input.model);
        const status = step === 'active' && input.model === `${first.provider}/${first.model}` ? 1 : 0;
        return { invocation: { command: 'fixture', args: [] }, result: { status } };
      },
    });
    assert.deepEqual(models, [
      ...(step === 'active' ? [`${first.provider}/${first.model}`] : []), `${second.provider}/${second.model}`,
    ]);
    assert.deepEqual(result.agentRoute, second);
  }
});

test('startAgent tries excluded agents after non-excluded pool exhausts (TASK-2377)', async () => {
  const tmpRoot = registeredMkdtemp('task-2377-repro-');
  try {
    // Simulate: codex and qwen fail, then pool exhausts.
    // Excluded agent 'claude' (the implementer) should be tried as last resort.
    const launched: AgentLauncherInput[] = [];
    let callCount = 0;
    const markerCalls = { find: 0, save: 0, delete: 0, findResumable: 0 };
    const markerPort: SessionMarkerPort = {
      find: async () => { markerCalls.find++; return { missionId: missionId('px-0046-fallback'), role: 'review', agent: agentFamily('claude'), lastLaunched: '2026-11-01T00:00:00Z', sessionId: 'implementation-session' }; },
      save: async () => { markerCalls.save++; },
      delete: async () => { markerCalls.delete++; },
      findResumable: async () => { markerCalls.findResumable++; return null; },
    };

    const selectAgentFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["selectAgentFn"]> = (step, opts = {}) => {
      callCount++;
      const exclude = opts.exclude instanceof Set ? opts.exclude : new Set();

      // First call: exclude has {claude} (pre-seeded). Return codex.
      // Second call: exclude has {claude, codex}. Return qwen.
      // Third call: exclude has {claude, codex, qwen}. Pool exhausted for non-excluded.
      if (callCount === 1) return 'codex';
      if (callCount === 2) return 'qwen';
      // Third call: no more non-excluded agents
      throw new AgentPoolExhaustedError(step, 'pool unavailable');
    };

    const launcherResults = [
      { status: 1, signal: null, stderr: 'Read-only file system', stdout: '' }, // codex fails
      { status: 1, signal: null, stderr: 'An unexpected critical error occurred', stdout: '' }, // qwen fails
      { status: 0, signal: null, stderr: '', stdout: '' }, // claude (excluded, last resort) succeeds
    ];
    let launcherIndex = 0;

    const result = await startAgent('review', {
      prompt: actual => buildCompactReviewPrompt({ reviewer: actual, implementer: 'claude', branch: 'mission/px-0046-fallback', attempt: 1 }),
      worktree: tmpRoot,
      slug: 'px-0046-fallback',
      role: 'reviewer',
      sessionPolicy: 'fresh-ephemeral',
      sessionMarkerPort: markerPort,
      exclude: ['claude'], // implementer excluded for family separation
      isAgentBlockedFn: () => false,
      detectLimitHitFn: () => null,
      updateAgentBlockFn: () => ({}),
      selectAgentFn,
      resolveAgentModelFn: family => `configured-${family}`,
      launchAgentFn: input => {
        launched.push(input);
        const r = launcherResults[launcherIndex];
        launcherIndex++;
        return {
          invocation: { command: 'mock', args: [], options: { cwd: tmpRoot } },
          resultPromise: Promise.resolve(r),
        };
      },
      assertAgentSupportedFn: () => {},
      log: () => {}
    });

    assert.equal(result.agent, 'claude', 'excluded agent (implementer) should be tried as last resort');
    assert.equal(launched.length, 3, 'should have launched 3 agents: codex, qwen, then claude');
    assert.deepEqual(markerCalls, { find: 0, save: 0, delete: 0, findResumable: 0 }, 'fresh review attempts never read, replace, or delete the implementer marker');
    for (const input of launched) {
      assert.equal(input.resume, false);
      assert.equal(input.sessionId, null);
      assert.equal(input.model, `configured-${input.env?.FORGEJO_USER}`, 'configured per-family model selection is preserved');
      assert.equal(input.prompt.split(repositoryReviewPolicy).length - 1, 1, 'fallback attempts retain the repository review policy exactly once');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startAgent throws exhaustion after both non-excluded and excluded agents fail (TASK-2377)', async () => {
  const tmpRoot = registeredMkdtemp('task-2377-exhaust-');
  try {
    let callCount = 0;

    const selectAgentFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["selectAgentFn"]> = (step, opts = {}) => {
      callCount++;
      if (callCount === 1) return 'codex';
      if (callCount === 2) return 'qwen';
      throw new AgentPoolExhaustedError(step, 'pool unavailable');
    };

    // All agents fail, including the excluded one
    const launched = [];
    const launcherResults = [
      { status: 1, signal: null, stderr: 'error1', stdout: '' }, // codex
      { status: 1, signal: null, stderr: 'error2', stdout: '' }, // qwen
      { status: 1, signal: null, stderr: 'error3', stdout: '' }, // claude (excluded, last resort)
    ];
    let launcherIndex = 0;

    await assert.rejects(
      startAgent('review', {
        prompt: 'Review.',
        worktree: tmpRoot,
        exclude: ['claude'],
        isAgentBlockedFn: () => false,
        detectLimitHitFn: () => null,
        updateAgentBlockFn: () => ({}),
        selectAgentFn,
        launchAgentFn: () => {
          launched.push(launcherIndex);
          const r = launcherResults[launcherIndex];
          launcherIndex++;
          return {
            invocation: { command: 'mock', args: [], options: { cwd: tmpRoot } },
            resultPromise: Promise.resolve(r),
          };
        },
        assertAgentSupportedFn: () => {},
        log: () => {}
      }),
      /All eligible agents exhausted/
    );
    assert.equal(launched.length, 3, 'all agents including excluded should be tried before throwing');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('startAgent does not try excluded agents when non-excluded agent succeeds (TASK-2377)', async () => {
  const tmpRoot = registeredMkdtemp('task-2377-succeed-');
  try {
    const result = await startAgent('review', {
      prompt: 'Review.',
      worktree: tmpRoot,
      exclude: ['claude'],
      isAgentBlockedFn: () => false,
      detectLimitHitFn: () => null,
      updateAgentBlockFn: () => ({}),
      selectAgentFn: () => 'codex', // succeeds on first try
      launchAgentFn: fakeLauncher({ exitCode: 0 }),
      assertAgentSupportedFn: () => {},
      log: () => {}
    });

    assert.equal(result.agent, 'codex', 'should succeed with non-excluded agent');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
