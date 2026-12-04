import { resolveConfiguration } from '../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env };
// review launch fallback contract.
// Related scenarios share imports; each contract keeps its own hooks and mutable fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fakeLauncher } from '../../../lib/agent-mock.js';
import { resolveBlockContext } from '../../../../src/adapters/agents/agent-block-selection.js';
import { eligibleAgentsForStep, selectAgent, startAgent, startDraftAgent } from '../../../../src/adapters/agents/agents.js';
import { fingerprintSessionRoute } from '../../../../src/adapters/agents/agent-launch-authority.js';
import { mappedRouteChoices } from '../../../../src/adapters/agents/agent-route-fallback.js';
import { resolveConfiguredAgentRoute, setCommandPathProbe, setLauncherHealthProbe } from '../../../../src/adapters/agents/launcher-selection.js';
import { setBubblewrapProbeForTest } from '../../../../src/adapters/process/bubblewrap.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { AgentPoolExhaustedError, agentFamily, agentRouteKey } from '../../../../src/domain/agents.js';
import { missionId } from '../../../../src/domain/mission.js';
import { shouldResume, type SessionMarker } from '../../../../src/domain/session.js';
import type { SessionMarkerPort } from '../../../../src/application/domain-ports.js';
import type { AgentLauncherInput } from '../../../../src/adapters/agents/agent-process-types.js';
import type { StartAgentOptions } from '../../../../src/adapters/agents/agent-launch-context.js';
import { normalizeProviderFailure } from '../../../../src/adapters/process/failure-normalization.js';
import { missionRunsDir } from '../../../../src/adapters/filesystem/run-history-store.js';
import type { OperationalHistoryEntry, OperationalHistoryRepository } from '../../../../src/application/ports/operation-history.js';
import { FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT, FLOW_LAUNCH_MODEL_EVENT, FLOW_LAUNCH_PREPARED_EVENT, launchEvent, recordedLaunches } from '../../../../src/application/run-launch-history.js';
import { createMissionTerminalCapability, resolveMissionRepository } from '../../../../src/composition/mission-terminal-capability.js';
import { retainedFlowRunRecords } from '../../../../src/composition/verification-statistics.js';
import type { SupervisedChild } from '../../../../src/adapters/process/spawn-tee.js';

test('active draws skip clear mappings and share a fallback launcher probe (px-0097.07 F46)', async t => {
  const worktree = registeredMkdtemp('mapped-draw-probes-');
  const primaries = Array.from({ length: 40 }, (_, index) => ({ agent: 'opencode', provider: 'one', model: `primary-${index}` }));
  const target = { agent: 'pi', provider: 'two', model: 'alternate' };
  const eligible = primaries.map(agentRouteKey);
  const routeFallbacks = Object.fromEntries(eligible.map(key => [key, agentRouteKey(target)]));
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { routes: [...primaries, target], routeFallbacks } } }));
  const blocked = new Set<string>();
  let probes = 0;
  setCommandPathProbe(name => name);
  setLauncherHealthProbe(() => {
    if (++probes === 1) {
      blocked.delete(primaries[0]!.model);
      blocked.add(target.model);
    }
    return { ok: false, reason: 'ETIMEDOUT' };
  });
  t.after(() => { setCommandPathProbe(null); setLauncherHealthProbe(null); });
  const draw = () => mappedRouteChoices('active', eligible, { worktree, configuration: resolveConfiguration({}),
    readAgentBlockSnapshot: async () => {
      const snapshot = new Set(blocked);
      return (_agent, route) => route !== undefined && snapshot.has(route.model);
    },
  });
  assert.equal((await draw()).size, 0);
  assert.equal(probes, 0);
  primaries.forEach(route => blocked.add(route.model));
  const changed = await draw();
  assert.equal(probes, 1);
  assert.equal(changed.has(eligible[0]!), false);
  assert.equal(changed.size, eligible.length - 1);
  assert.ok([...changed.values()].every(choice => !choice.target));
  blocked.delete(target.model);
  assert.equal((await draw()).get(eligible[1]!)?.target?.model, target.model);
  assert.equal(probes, 2);
});

test('exact routes dispatch their registered model and provider without family fallback (px-0097.05)', async t => {
  const worktree = registeredMkdtemp('explicit-routes-');
  const configuration = resolveConfiguration({ PARALLIX_HOME: worktree });
  setBubblewrapProbeForTest(() => true);
  t.after(() => setBubblewrapProbeForTest(null));
  const routes = [
    { agent: 'opencode', provider: 'p1', model: 'vendor/m1', runner: 'opencode' },
    { agent: 'opencode', provider: 'p1', model: 'm2', runner: 'opencode' },
    { agent: 'opencode', provider: 'p2', model: 'vendor/m1', runner: 'opencode' },
    { agent: 'pi', provider: 'p1', model: 'vendor/m1', runner: 'pi' },
    { agent: 'custom', provider: 'p1', model: 'vendor/m1', runner: 'pi' },
  ];
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: routes.map(({ runner: _runner, ...route }) => route),
    models: { opencode: 'p1/default', custom: 'legacy/custom' }, runners: { custom: 'pi' },
  } } }));
  const launched: Array<string | null | undefined> = [];
  let blockedModel: string | undefined;
  const options = {
    configuration, worktree, prompt: 'fixture', log: () => {},
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['opencode', 'pi', 'custom'], tried, new Set()),
    assertAgentSupportedFn: () => {}, selectAgentFn: () => assert.fail('unexpected fallback'),
    isAgentBlockedFn: (family, route) => family === 'opencode' && route?.provider === 'p1' && route.model === blockedModel,
    launchAgentFn: ({ model }) => {
      launched.push(model);
      return { result: { status: 0, stdout: '', stderr: '' } };
    },
  } satisfies StartAgentOptions;
  for (const { runner, ...route } of routes) {
    const resolved = resolveConfiguredAgentRoute(route.agent, worktree, configuration, undefined, route);
    assert.equal(resolved.runner, runner);
    assert.equal(typeof resolved.launcher, 'function');
    assert.equal((await startAgent('act-on-review', { ...options, agentRoute: route })).agent, route.agent);
  }
  const { runner: _runner, ...exact } = routes[0];
  blockedModel = 'm2';
  await assert.rejects(startAgent('act-on-review', { ...options, agentRoute: { ...exact, model: blockedModel } }),
    { code: 'PINNED_AGENT_UNAVAILABLE', detail: 'route p1/m2 currently blocked by the block authority',
      failureReason: { version: 1, code: 'agent-blocked', source: 'lifecycle' } });
  await assert.rejects(startAgent('active', { ...options, agentRoute: { ...exact, model: 'unregistered' } }),
    { code: 'PINNED_AGENT_UNAVAILABLE', message: /not registered/ });
  await assert.rejects(startAgent('active', {
    ...options, agentRoute: exact, assertAgentSupportedFn: () => {
      throw Object.assign(new Error('missing launcher fixture'), { code: 'LAUNCHER_UNAVAILABLE' });
    },
  }), { code: 'PINNED_AGENT_UNAVAILABLE', detail: 'missing launcher fixture' });
  await startAgent('active', { ...options, agent: 'opencode' });
  await startAgent('active', { ...options, agent: 'custom' });
  assert.deepEqual(launched, ['p1/vendor/m1', 'p1/m2', 'p2/vendor/m1', 'p1/vendor/m1', 'p1/vendor/m1', 'p1/default', 'legacy/custom']);
});

test('repair refuses both family and exact pins outside active eligibility (px-0097.05)', async () => {
  const worktree = registeredMkdtemp('excluded-route-pin-');
  const route = { agent: 'opencode', provider: 'p1', model: 'm1' };
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { routes: [route] } } }));
  const options = {
    configuration: resolveConfiguration({ PARALLIX_HOME: worktree }), worktree, prompt: 'repair', log: () => {},
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['custom'], tried, new Set()),
    assertAgentSupportedFn: () => {},
    isAgentBlockedFn: () => false,
    selectAgentFn: () => assert.fail('an excluded pin must not select a fallback'),
    launchAgentFn: () => assert.fail('an excluded pin must not launch'),
  } satisfies StartAgentOptions;
  for (const pin of [{ agent: route.agent, pinnedAgent: true }, { agentRoute: route }]) {
    await assert.rejects(startAgent('act-on-review', { ...options, ...pin }),
      { code: 'PINNED_AGENT_UNAVAILABLE', detail: 'excluded by active agent policy' });
  }
});

// Regression provenance: TASK-1036.

test('fresh conflict launches preserve the normal session on success and failure (px-0021)', async () => {
  const worktree = registeredMkdtemp('fresh-conflict-session-');
  const calls = { checked: 0, find: 0, save: 0, delete: 0 };
  const marker = { missionId: 'px-0021', role: 'implementer', agent: agentFamily('claude'),
    lastLaunched: '2026-10-01T00:00:00Z', sessionId: 'original-implementation-session' };
  const sessionMarkerPort: SessionMarkerPort = {
    findResumable: async (id, role) => (++calls.checked, { ...marker, missionId: id, role }),
    find: async () => (++calls.find, null),
    save: async () => { calls.save++; },
    delete: async () => { calls.delete++; },
  };
  const launches: AgentLauncherInput[] = [];
  let status = 0;
  const common = { configuration: resolveConfiguration(environment), worktree, slug: 'px-0021',
    role: 'implementer', agent: 'claude', pinnedAgent: true, prompt: 'current mission and Git context',
    sessionMarkerPort, isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {},
    resolveAgentModelFn: () => null, detectLimitHitFn: () => null, log: () => {},
    launchAgentFn: (input: AgentLauncherInput) => {
      launches.push(input);
      return { invocation: { command: 'claude', args: [], options: {} },
        resultPromise: Promise.resolve({ status, stdout: '', stderr: '', sessionId: 'ephemeral-session' }) };
    },
  };
  setBubblewrapProbeForTest(() => true);
  try {
    for (status of [0, 1, 0]) {
      await startAgent('conflict-resolution', { ...common, sessionPolicy: 'fresh-ephemeral' });
      assert.deepEqual(calls, { checked: 0, find: 0, save: 0, delete: 0 });
    }
    for (const launch of launches) {
      assert.equal(launch.resume, false);
      assert.equal(launch.sessionId, null);
      assert.equal(launch.prompt, common.prompt, 'no prior transcript is injected');
    }
    await startAgent('execute', common);
    assert.equal(launches[3].resume, true);
    assert.equal(launches[3].sessionId, marker.sessionId);
    assert.deepEqual(calls, { checked: 1, find: 0, save: 1, delete: 0 });
  } finally {
    setBubblewrapProbeForTest(null);
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

for (const [label, runner, model, priorId, expectedId] of [
  ['same route', 'opencode', 'provider-a/model-a', 'prior-session', 'prior-session'],
  ['changed model', 'opencode', 'provider-a/model-b', 'prior-session', null],
  ['changed provider', 'opencode', 'provider-b/model-a', 'prior-session', null],
  ['changed runner', 'pi', 'provider-a/model-a', 'prior-session', null],
  ['missing session ID', 'opencode', 'provider-a/model-a', null, null],
] as const) {
  test(`implementation and repair use the checked marker for ${label} (px-0097.02)`, async t => {
    const worktree = registeredMkdtemp('session-route-');
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    setBubblewrapProbeForTest(() => true);
    t.after(() => setBubblewrapProbeForTest(null));
    const configure = (custom: string, modelName: string) => {
      fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({
        adapters: { agents: { runners: { custom }, models: { custom: modelName } } },
      }));
    };
    const stored: { marker: SessionMarker | null } = { marker: null };
    let checked = 0;
    const sessionMarkerPort: SessionMarkerPort = {
      find: async () => { throw new Error('Unexpected unchecked marker lookup'); },
      findResumable: async (id, role, agent, routeKey) => {
        checked++;
        return shouldResume(stored.marker, id, role, agent, routeKey) ? stored.marker : null;
      },
      save: async latest => { stored.marker = latest; },
      delete: async () => { throw new Error('Unexpected marker deletion'); },
    };
    const launches: AgentLauncherInput[] = [];
    const options: StartAgentOptions = {
      configuration: resolveConfiguration({ PARALLIX_HOME: worktree }), worktree, slug: 'px-0097.02',
      role: 'implementer', agent: 'custom', pinnedAgent: true, prompt: 'continue in this worktree',
      sessionMarkerPort, isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {},
      runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['custom'], tried, new Set()),
      detectLimitHitFn: () => null, log: () => {},
      launchAgentFn: input => {
        launches.push(input);
        return { result: { status: 0, stdout: '', stderr: '', sessionId: launches.length === 1 ? priorId : 'repair-session' } };
      },
    };

    configure('opencode', 'provider-a/model-a');
    await startAgent('active', options);
    assert.equal(stored.marker?.routeKey, fingerprintSessionRoute('opencode', 'provider-a/model-a', 'provider-a'));

    configure(runner, model);
    await startAgent('act-on-review', options);
    assert.deepEqual(launches.map(input => [input.resume, input.sessionId, input.model]), [
      [false, null, 'provider-a/model-a'],
      [expectedId !== null, expectedId, model],
    ]);
    assert.equal(checked, 2);
    assert.equal(stored.marker?.routeKey, fingerprintSessionRoute(runner, model, model.split('/')[0]));
  });
}

// ---------- TASK-1036: review/act-on-review fallback pool tracks current launchers ----------

test('review requires explicit eligibility instead of a generic launcher fallback (TASK-2788)', () => {
  assert.throws(() => eligibleAgentsForStep('review', { config: { steps: { active: { eligible: ['vibe'] } } } }), /review requires explicit/);
});

test('startAgent carries reviewer stdin isolation to the native process boundary (PX-0046.04)', async () => {
  const worktree = registeredMkdtemp('reviewer-stdin-');
  let stdinPolicy: unknown;
  setBubblewrapProbeForTest(() => true);
  try {
    const { result } = await startAgent('review', {
      configuration: resolveConfiguration(environment), worktree, slug: 'task-7', prompt: 'review', agent: 'claude', stdinPolicy: 'ignore',
      isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null,
      detectLimitHitFn: () => null, log: () => {}, launchAgentFn: input => {
        stdinPolicy = input.teeOptions?.stdinPolicy;
        return { invocation: { command: 'claude', args: [] }, result: { status: 0, stdout: '', stderr: '' } };
      },
    });
    assert.equal(stdinPolicy, 'ignore');
    assert.ok(result.runId);
    const retained = JSON.parse(fs.readFileSync(path.join(missionRunsDir(worktree, 'task-7'), result.runId, 'run.json'), 'utf8'));
    assert.equal(retained.family, 'claude');
    assert.equal(retained.runner, null, 'an injected launcher supplies no observed runner identity (PX-0068.04)');
  } finally {
    setBubblewrapProbeForTest(null);
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('eligibleAgentsForStep returns all current launchers when act-on-review step is missing from config (TASK-1036)', () => {
  const configWithoutActOnReview = {
    steps: {
      draft: { eligible: ['vibe', 'codex', 'custom'], selection: 'random' },
      active: { eligible: ['codex', 'claude', 'vibe', 'custom'], selection: 'random' }
    }
  } satisfies import("../../../../src/adapters/agents/agent-config.js").AgentConfig;
  const eligible = eligibleAgentsForStep('act-on-review', { config: configWithoutActOnReview });
  assert.ok(eligible.includes('vibe'), 'mistral must be in fallback pool when act-on-review step is absent');
});

test('startAgent review fallback selects configured vibe when claude hits limit (TASK-1036 transcript)', async () => {
  // Preferred reviewer=claude, implementer=codex, claude limit-hit; fallback
  // selects vibe from explicit review eligibility.
  const tmpRoot = registeredMkdtemp('task-1036-review-fallback-');
  try {
    const order = ['claude', 'vibe'];
    const selectAgentFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["selectAgentFn"]> = (step, opts = {}) => {
      const exclude = opts.exclude instanceof Set ? opts.exclude : new Set();
      const selected = order.find(a => !exclude.has(a));
      assert.ok(selected, 'a fixture launcher must remain eligible');
      return selected;
    };

    const detectLimitHitFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["detectLimitHitFn"]> = ({ agent } = { agent: '' }) => {
      if (agent === 'claude') return { until: '2026-05-01 18', source: 'parsed', reason: 'fixture usage limit' };
      return null;
    };

    const blocks: { agent: string; until: string; }[] = [];
    const updateAgentBlockFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["updateAgentBlockFn"]> = (agent, until) => {
      blocks.push({ agent, until });
      return { reason: null };
    };

    const previousAgent = environment.WORKFLOW_AGENT;
    delete environment.WORKFLOW_AGENT;

    try {
      // Retain the provider-limit fallback assertions under explicit review policy.
      const configuredReview = {
        steps: {
          review: { eligible: ['claude', 'vibe'], selection: 'random' },
          draft: { eligible: ['vibe', 'codex', 'custom'], selection: 'random' },
          active: { eligible: ['codex', 'claude', 'vibe', 'custom'], selection: 'random' }
        }
      };

      assert.ok(eligibleAgentsForStep('review', { config: configuredReview }).includes('vibe'));
      const result = await startAgent('review', { configuration: resolveConfiguration(environment),
        prompt: 'Execute the mission.',
        worktree: tmpRoot,
        agent: 'claude',
        exclude: ['codex'], // implementer excluded for family separation

        detectLimitHitFn,
        updateAgentBlockFn,
        selectAgentFn,
        launchAgentFn: fakeLauncher(),
        assertAgentSupportedFn: () => {},
        isAgentBlockedFn: () => false,
        log: () => {}
      });

      assert.equal(result.agent, 'vibe', 'mistral should be selected as fallback when claude hits limit within configured review eligibility');
      assert.ok(blocks.length <= 1, `expected at most one block write, got ${blocks.length}`);
      if (blocks.length === 1) {
        assert.deepEqual(blocks[0], { agent: 'claude', until: '2026-05-01 18' });
      }
    } finally {
      if (previousAgent !== undefined) environment.WORKFLOW_AGENT = previousAgent;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

const preferredReviewerFailureCases = [
  ['typed quota', { status: 1, failureReason: { version: 1, code: 'agent-quota', source: 'provider', context: { resetAt: '2026-11-04T08:00:00Z' } } }, true],
  ['provider unavailable', { status: 1, failureReason: { version: 1, code: 'provider-unavailable', source: 'provider' } }, true],
  ['provider entitlement', { status: 1, failureReason: { version: 1, code: 'provider-entitlement', source: 'provider' } }, false],
  ['missing launcher', { status: null, error: Object.assign(new Error('missing launcher'), { code: 'ENOENT' }) }, false],
  ['liveness timeout', { status: null, error: Object.assign(new Error('no output'), { code: 'NO_OUTPUT_TIMEOUT' }) }, false],
  ['unambiguous nonzero exit without artifacts', { status: 2, stdout: '', stderr: 'controlled failure' }, false],
] as const;

for (const [cause, failedResult, writesBlock] of preferredReviewerFailureCases) {
  test(`preferred reviewer falls back after ${cause} (TASK-2837)`, async () => {
    const launched: string[] = [];
    const blocked: string[] = [];
    const result = await startAgent('review', {
      configuration: resolveConfiguration(environment),
      prompt: 'Review',
      agent: 'claude',
      preferredAgent: true,
      exclude: ['codex'],
      isAgentBlockedFn: family => blocked.includes(family),
      assertAgentSupportedFn: () => {},
      resolveAgentModelFn: () => null,
      updateAgentBlockFn: family => { blocked.push(family); return { reason: cause }; },
      selectAgentFn: (_step, options) => {
        const excluded = new Set(options?.exclude);
        assert.equal(blocked.includes('claude'), writesBlock, 'checked provider block is written before reselection only for positive evidence');
        assert.ok(excluded.has('claude'), 'failed preferred family is bounded out of the retry');
        assert.ok(excluded.has('codex'), 'implementer stays excluded');
        return 'vibe';
      },
      launchAgentFn: input => {
        const family = input.env!.FORGEJO_USER!;
        launched.push(family);
        return { invocation: { command: family, args: [] }, result: family === 'claude' ? failedResult : { status: 0, stdout: '', stderr: '' } };
      },
      log: () => {},
    });

    assert.equal(result.agent, 'vibe');
    assert.deepEqual(launched, ['claude', 'vibe']);
    assert.deepEqual(blocked, writesBlock ? ['claude'] : []);
  });
}

test('startAgent act-on-review fallback selects vibe when implementer hits limit and act-on-review step is missing (TASK-1036)', async () => {
  const tmpRoot = registeredMkdtemp('task-1036-act-on-review-fallback-');
  try {
    const order = ['custom', 'vibe'];
    const selectAgentFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["selectAgentFn"]> = (step, opts = {}) => {
      const exclude = opts.exclude instanceof Set ? opts.exclude : new Set();
      const selected = order.find(a => !exclude.has(a));
      assert.ok(selected, 'a fixture launcher must remain eligible');
      return selected;
    };

    const detectLimitHitFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["detectLimitHitFn"]> = ({ agent } = { agent: '' }) => {
      if (agent === 'custom') return { until: '2026-05-01 18', source: 'parsed', reason: 'fixture usage limit' };
      return null;
    };

    const blocks: { agent: string; until: string; }[] = [];
    const updateAgentBlockFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["updateAgentBlockFn"]> = (agent, until) => {
      blocks.push({ agent, until });
      return { reason: null };
    };

    const previousAgent = environment.WORKFLOW_AGENT;
    delete environment.WORKFLOW_AGENT;
    // act-on-review is a mutating launch, so the task-2513 confinement gate
    // blocks `custom`/`vibe` on hosts without bwrap (e.g. GitHub runners).
    // Pin the probe so this fallback test does not depend on the host.
    setBubblewrapProbeForTest(() => true);

    try {
      const configWithoutActOnReview = {
        steps: {
          draft: { eligible: ['vibe', 'codex', 'custom'], selection: 'random' },
          active: { eligible: ['codex', 'claude', 'vibe', 'custom'], selection: 'random' }
        }
      };

      const result = await startAgent('act-on-review', { configuration: resolveConfiguration(environment),
        prompt: 'Address review.',
        worktree: tmpRoot,
        agent: 'custom',
        exclude: ['claude'], // reviewer excluded for family separation

        detectLimitHitFn,
        updateAgentBlockFn,
        selectAgentFn,
        launchAgentFn: fakeLauncher(),
        assertAgentSupportedFn: () => {},
        isAgentBlockedFn: () => false,
        log: () => {}
      });

      assert.equal(result.agent, 'vibe', 'mistral should be selected as fallback in act-on-review when custom hits limit and step is missing');
      assert.equal(blocks.length, 1);
    } finally {
      setBubblewrapProbeForTest(null);
      if (previousAgent !== undefined) environment.WORKFLOW_AGENT = previousAgent;
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

for (const pinned of [false, true]) {
  test(`normalized Claude limit persists its reason before ${pinned ? 'pinned refusal' : 'eligible review fallback'} (TASK-2838)`, async () => {
    const { detectLimitHit, formatBlockUntil, ceilToNextHour } = await import('../../../../src/application/services/agent-limit.js');
    const { resolveBlockContext } = await import('../../../../src/adapters/agents/agent-block-selection.js');
    const blocks = new Map<string, { until: string; reason?: string }>();
    const launched: string[] = [];
    const claudeStdout = fs.readFileSync(new URL('../../../fixtures/claude-quota-rejected.jsonl', import.meta.url), 'utf8');
    const options: StartAgentOptions = {
      configuration: resolveConfiguration(environment), prompt: 'Review', agent: 'claude', pinnedAgent: pinned,
      isAgentBlockedFn: (family: string) => blocks.has(family),
      assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null, log: () => {},
      runtimeBlockContextFn: async (_step: string, tried: ReadonlySet<string>) => resolveBlockContext(['claude', 'vibe'], tried, new Set(blocks.keys())),
      selectAgentFn: (_step, opts) => {
        assert.ok(blocks.has('claude'), 'selection follows the checked write');
        assert.ok(new Set(opts?.exclude).has('claude'), 'blocked family cannot be retried');
        return 'vibe';
      },
      detectLimitHitFn: (input) => {
        assert.ok(input, 'launch outcome supplies detector input');
        return detectLimitHit({ ...input, now: new Date('2026-11-03T18:00:00Z') });
      },
      updateAgentBlockFn: (family: string, until: string, options?: { reason?: string }) => {
        blocks.set(family, { until, reason: options?.reason }); return { reason: options?.reason };
      },
      launchAgentFn: (input: AgentLauncherInput) => {
        const family = input.env!.FORGEJO_USER!;
        launched.push(family);
        return { invocation: { command: family, args: [] }, result: {
          failureReason: family === 'claude' ? normalizeProviderFailure({ status: 1, stdout: claudeStdout }) : undefined,
          status: family === 'claude' ? 1 : 0,
          stdout: family === 'claude' ? claudeStdout : '',
          stderr: '',
        } };
      },
    };
    if (pinned) {
      await assert.rejects(startAgent('review', options), (error: Error & { failureReason?: unknown }) => {
        assert.match(error.message, /Pinned agent.*usage limit hit/);
        assert.deepEqual(error.failureReason, { version: 1, code: 'agent-quota', source: 'provider', context: { resetAt: blocks.get('claude')!.until } });
        return true;
      });
      assert.deepEqual(launched, ['claude']);
    } else {
      assert.equal((await startAgent('review', options)).agent, 'vibe');
      assert.deepEqual(launched, ['claude', 'vibe']);
    }
    assert.equal(blocks.size, 1);
    assert.match(blocks.get('claude')!.reason!, /^typed: agent-quota/);
    assert.equal(blocks.get('claude')!.until, formatBlockUntil(ceilToNextHour(new Date('2026-11-03T20:50:00.000Z'))));
  });
}

test('a pinned launch reports the existing family block without launching (PX-0068.02)', async () => {
  await assert.rejects(startAgent('conflict-resolution', {
    configuration: resolveConfiguration(environment), prompt: 'Resolve conflict', agent: 'claude', pinnedAgent: true,
    isAgentBlockedFn: family => family === 'claude', log: () => {},
    selectAgentFn: () => assert.fail('a pinned launch cannot select an alternative'),
    launchAgentFn: () => assert.fail('the block must prevent launch'),
  }), (error: Error & { failureReason?: unknown }) => {
    assert.match(error.message, /family currently blocked by the block authority/);
    assert.deepEqual(error.failureReason, { version: 1, code: 'agent-blocked', source: 'lifecycle' });
    return true;
  });
});

test('pinned draft and execute launches retain the provider quota stop (PX-0095.11)', async () => {
  for (const [step, agent] of [['active', 'claude'], ['active', 'codex'], ['draft', 'codex']] as const) {
    const resetAt = '2099-01-01T10:00:00Z';
    const written: Array<{ family: string; until: string; reason?: string }> = [];
    const launches: string[] = [];
    const options: StartAgentOptions = {
      configuration: resolveConfiguration(environment), prompt: 'Prepare the mission', agent, pinnedAgent: true,
      isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null, log: () => {},
      selectAgentFn: () => assert.fail('quota must not replace the pinned family'),
      updateAgentBlockFn: (family, until, block) => {
        written.push({ family, until, reason: block?.reason });
        return { reason: block?.reason };
      },
      launchAgentFn: input => {
        launches.push(input.env!.FORGEJO_USER!);
        return { invocation: { command: agent, args: [] }, result: { status: 1, stdout: '', stderr: '',
          failureReason: { version: 1, code: 'agent-quota', source: 'provider', context: { resetAt } } } };
      },
    };
    const run = step === 'draft' ? startDraftAgent(options) : startAgent(step, options);
    await assert.rejects(run, (error: Error & { failureReason?: unknown }) => {
      assert.equal(written.length, 1);
      assert.equal(written[0].family, agent);
      assert.equal(written[0].reason, 'typed: agent-quota');
      assert.equal(error.message, `Pinned agent "${agent}" cannot run this step: usage limit hit; blocked until ${written[0].until}`);
      assert.deepEqual(error.failureReason, { version: 1, code: 'agent-quota', source: 'provider', context: { resetAt: written[0].until } });
      return true;
    });
    assert.deepEqual(launches, [agent]);
  }
});

test('pinned Claude refusal after a structured 529 reports provider availability, not usage quota (TASK-2871)', async () => {
  const { detectLimitHit } = await import('../../../../src/application/services/agent-limit.js');
  const { resolveBlockContext } = await import('../../../../src/adapters/agents/agent-block-selection.js');
  const blocks = new Map<string, { until: string; reason?: string }>();
  const stdout = JSON.stringify({ type: 'result', is_error: true, api_error_status: 529, api_error: 'overloaded_error' });
  const now = new Date('2026-11-23T09:43:00Z');
  const options: StartAgentOptions = {
    configuration: resolveConfiguration(environment), prompt: 'Review', agent: 'claude', pinnedAgent: true,
    isAgentBlockedFn: (family: string) => blocks.has(family),
    assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null, log: () => {},
    runtimeBlockContextFn: async (_step: string, tried: ReadonlySet<string>) => resolveBlockContext(['claude', 'vibe'], tried, new Set(blocks.keys())),
    selectAgentFn: () => { throw new Error('a pinned agent never reselects'); },
    detectLimitHitFn: (input) => detectLimitHit({ ...input!, now }),
    updateAgentBlockFn: (family: string, until: string, writeOptions?: { reason?: string }) => {
      blocks.set(family, { until, reason: writeOptions?.reason }); return { reason: writeOptions?.reason };
    },
    launchAgentFn: () => ({ invocation: { command: 'claude', args: [] }, result: { failureReason: normalizeProviderFailure({ status: 1, stdout }), status: 1, stdout, stderr: '' } }),
  };
  await assert.rejects(startAgent('review', options), (error: Error & { failureReason?: { code?: string; context?: unknown } }) => {
    assert.match(error.message, /Pinned agent.*provider unavailable; blocked until 2026-11-23T09:48:00.000Z/);
    assert.doesNotMatch(error.message, /usage limit/);
    assert.equal(error.failureReason?.code, 'provider-unavailable');
    assert.equal(error.failureReason?.context, undefined);
    return true;
  });
  assert.deepEqual(blocks.get('claude'), { until: '2026-11-23T09:48:00.000Z', reason: 'typed: provider-unavailable' });
});

// ---------- px-0051: a saturated custom pool reroutes to another eligible agent instead of waiting ----------

import { tryAcquireCustomCapacity, waitForCustomCapacity, activeCustomCapacityCount } from '../../../../src/adapters/agents/custom-capacity.js';
import { clearCustomAdmissionStateCache } from '../../../../src/adapters/sqlite/custom-admission-state.js';
import { admitCustomCapacity } from '../../../../src/adapters/agents/agent-launch-preparation.js';
import type { StartAgentLoopDeps } from '../../../../src/adapters/agents/agent-launch-context.js';
import { mockModule, installModuleMocks, importFresh } from '../../../lib/module-mock.js';

const customCapacity = mockModule<typeof import('../../../../src/adapters/agents/custom-capacity.js')>(
  '../../../../src/adapters/agents/custom-capacity.js', import.meta.url);
const launchPreparation = mockModule<typeof import('../../../../src/adapters/agents/agent-launch-preparation.js')>(
  '../../../../src/adapters/agents/agent-launch-preparation.js', import.meta.url);
const operatorState = mockModule<typeof import('../../../../src/adapters/sqlite/adapter-factory.js')>(
  '../../../../src/adapters/sqlite/adapter-factory.js', import.meta.url);
await installModuleMocks();

type CapacityFixture = {
  options: StartAgentOptions; launched: string[]; logs: string[]; configuration: ReturnType<typeof resolveConfiguration>;
  holder: { release(): void } | null;
};

/** One custom slot (maxConcurrentCustom 1), optionally held, with a recording launcher and ordered selection. */
async function capacityFixture(t: { after(fn: () => Promise<void> | void): void }, order: string[], eligible: string[], opts: {
  held?: boolean; unlimited?: boolean; exclude?: string[]; blocked?: string[]; failing?: string[]; pinned?: boolean; agent?: string;
} = {}): Promise<CapacityFixture> {
  const root = registeredMkdtemp('px-0051-capacity-');
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { agents: opts.unlimited ? {} : { maxConcurrentCustom: 1 } } }));
  const configuration = resolveConfiguration({ ...environment, PARALLIX_CUSTOM_ADMISSION_HOME: root, PARALLIX_CUSTOM_ADMISSION_REPOSITORY: root });
  const holder = opts.held ? await tryAcquireCustomCapacity(root, configuration) : null;
  const fixture: CapacityFixture = { launched: [], logs: [], configuration, holder, options: {} as StartAgentOptions };
  t.after(async () => { fixture.holder?.release(); await clearCustomAdmissionStateCache(); });
  const blocked = new Set(opts.blocked ?? []);
  const failing = new Set(opts.failing ?? []);
  fixture.options = {
    configuration, worktree: root, prompt: 'Work', exclude: opts.exclude ?? [], pinnedAgent: opts.pinned, ...(opts.agent ? { agent: opts.agent } : {}),
    isAgentBlockedFn: family => blocked.has(family), assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null,
    detectLimitHitFn: () => null, updateAgentBlockFn: () => ({ reason: null }), log: (line: string) => { fixture.logs.push(line); },
    runtimeBlockContextFn: async (_step: string, tried: ReadonlySet<string>) => resolveBlockContext(eligible, tried, blocked),
    selectAgentFn: (_step, selection) => {
      const exclude = selection?.exclude instanceof Set ? selection.exclude : new Set<string>();
      const selected = order.find(family => !exclude.has(family));
      if (!selected) { throw new Error('No eligible agents are available: all eligible agents have been tried or are excluded.'); }
      return selected;
    },
    launchAgentFn: (input: AgentLauncherInput) => {
      const family = input.env!.FORGEJO_USER!;
      fixture.launched.push(family);
      return { invocation: { command: family, args: [] }, result: { status: failing.has(family) ? 1 : 0, stdout: '', stderr: failing.has(family) ? 'controlled failure' : '' } };
    },
  };
  return fixture;
}

for (const step of ['draft', 'active', 'act-on-review']) {
  test(`saturated custom reroutes an unpinned ${step} launch to another eligible agent (px-0051)`, async (t) => {
    const f = await capacityFixture(t, ['custom', 'codex'], ['custom', 'codex'], { held: true });
    const result = await startAgent(step, f.options);
    assert.equal(result.agent, 'codex');
    assert.deepEqual(f.launched, ['codex'], 'custom is never launched');
    assert.ok(f.logs.some(line => /saturated; switching step ".*" to .*codex.* instead of waiting/.test(line)));
    assert.ok(!f.logs.some(line => /waiting for an available slot/.test(line)), 'no capacity wait begins');
  });
}

test('saturated custom review switches to an independent agent and never to the implementer family (px-0051)', async (t) => {
  const f = await capacityFixture(t, ['custom', 'codex', 'vibe'], ['custom', 'codex', 'vibe'], { held: true, exclude: ['codex'] });
  assert.equal((await startAgent('review', f.options)).agent, 'vibe');
  assert.deepEqual(f.launched, ['vibe']);
});

test('saturated custom switches to a mapped route and rechecks it before launching (px-0097.07 F8)', async t => {
  const primary = { agent: 'opencode', provider: 'local', model: 'primary' };
  const target = { agent: 'pi', provider: 'local', model: 'fallback' };
  const eligible = ['custom', agentRouteKey(primary)];
  const f = await capacityFixture(t, eligible, eligible);
  fs.writeFileSync(path.join(f.options.worktree!, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    maxConcurrentCustom: 1, routes: [primary, target],
    routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
  } } }));
  t.mock.method(customCapacity, 'tryAcquireCustomCapacity', async () => null);
  t.mock.method(customCapacity, 'waitForCustomCapacity', async () => assert.fail('an eligible alternate must avoid the capacity wait'));
  const { startAgent: launchWithCapacityDouble } = await importFresh<typeof import('../../../../src/adapters/agents/agents.js')>(
    '../../../../src/adapters/agents/agents.js', import.meta.url);
  let blocked = true;
  f.options.isAgentBlockedFn = (agent, route) => blocked && agent === primary.agent && route?.model === primary.model;
  const launch = await launchWithCapacityDouble('active', f.options);
  assert.deepEqual(launch.agentRoute, target);
  assert.deepEqual(launch.mappedPrimary, primary);
  const resumed = await launchWithCapacityDouble('active', { ...f.options, launchAdmission: { async assert() { blocked = false; } } });
  assert.deepEqual(resumed.agentRoute, primary);
  assert.deepEqual(f.launched, [target.agent, primary.agent]);
});

test('saturated custom can draw a blocked custom sibling mapped outside the pool (px-0097.07 F21)', async t => {
  const primary = { agent: 'custom', provider: 'local', model: 'blocked' };
  const chosen = { ...primary, model: 'preferred' };
  const target = { agent: 'pi', provider: 'local', model: 'fallback' };
  const eligible = [agentRouteKey(chosen), agentRouteKey(primary)];
  const f = await capacityFixture(t, eligible, eligible, { held: true });
  fs.writeFileSync(path.join(f.options.worktree!, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    maxConcurrentCustom: 1, runners: { custom: 'opencode' }, routes: [chosen, primary, target],
    routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
  } } }));
  f.options.isAgentBlockedFn = (agent, route) => agent === primary.agent && route?.model === primary.model;
  f.options.selectAgentFn = (step, options) => selectAgent(step, { ...options, checkAvailability: false,
    config: { steps: { active: { eligible } } } });
  t.mock.method(customCapacity, 'waitForCustomCapacity', async () => assert.fail('Pi never needs a custom slot'));
  const { startAgent: launchWithCapacityDouble } = await importFresh<typeof import('../../../../src/adapters/agents/agents.js')>(
    '../../../../src/adapters/agents/agents.js', import.meta.url);
  const launch = await launchWithCapacityDouble('active', { ...f.options, agentRoute: chosen, pinnedAgent: false });
  assert.deepEqual(launch.agentRoute, target);
  assert.deepEqual(launch.mappedPrimary, primary);
  assert.deepEqual(f.launched, [target.agent]);
});

for (const hasAlternate of [true, false]) {
  test(`saturated mapped custom route reassesses selection with alternate=${hasAlternate} (px-0097.07 F15)`, async t => {
    const primary = { agent: 'opencode', provider: 'local', model: 'primary' };
    const target = { agent: 'custom', provider: 'local', model: 'fallback' };
    const eligible = [agentRouteKey(primary), ...(hasAlternate ? ['codex'] : [])];
    const f = await capacityFixture(t, eligible, eligible);
    fs.writeFileSync(path.join(f.options.worktree!, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
      maxConcurrentCustom: 1, runners: { custom: 'opencode' }, routes: [primary, target],
      routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
    } } }));
    let blocked = true;
    let pauses = 0;
    f.options.isAgentBlockedFn = (agent, route) => blocked && agent === primary.agent && route?.model === primary.model;
    f.options.selectAgentFn = (step, options) => selectAgent(step, { ...options, checkAvailability: false,
      config: { steps: { active: { eligible } } },
    });
    t.mock.method(customCapacity, 'tryAcquireCustomCapacity', async () => null);
    t.mock.method(customCapacity, 'waitForCustomCapacity', (...args: Parameters<typeof waitForCustomCapacity>) => {
      assert.equal(hasAlternate, false, 'an eligible alternate must avoid the capacity wait');
      args[3] = async () => {
        assert.equal(++pauses, 1, 'a primary clear must end the wait without a free slot');
        blocked = false;
      };
      return waitForCustomCapacity(...args);
    });
    const { startAgent: launchWithCapacityDouble } = await importFresh<typeof import('../../../../src/adapters/agents/agents.js')>(
      '../../../../src/adapters/agents/agents.js', import.meta.url);
    if (hasAlternate) { f.options.agentRoute = primary; f.options.pinnedAgent = false; }
    const launch = await launchWithCapacityDouble('active', f.options);
    assert.equal(launch.agent, hasAlternate ? 'codex' : primary.agent);
    assert.deepEqual(f.launched, [launch.agent]);
    assert.equal(pauses, hasAlternate ? 0 : 1);
  });
}

test('active mapping uses the normalized policy family in the runtime block context (px-0097.07 F18)', async t => {
  const primary = { agent: 'opencode', provider: 'local', model: 'primary' };
  const target = { agent: 'pi', provider: 'local', model: 'fallback' };
  const f = await capacityFixture(t, [], []);
  const root = f.options.worktree!;
  fs.mkdirSync(path.join(root, 'config'));
  fs.writeFileSync(path.join(root, 'config/agents.json'), JSON.stringify({ steps: { active: { eligible: [' opencode '] } } }));
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    models: { opencode: 'local/primary' }, routes: [primary, target],
    routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
  } } }));
  t.mock.method(operatorState, 'initOperatorState', async () => ({
    db: { async query() { return [{ agent: 'opencode', model: '', provider: '', blocked: 1, until: null, reason: null }]; } },
  }));
  const { startAgent: launchWithBlockSnapshot } = await importFresh<typeof import('../../../../src/adapters/agents/agents.js')>(
    '../../../../src/adapters/agents/agents.js', import.meta.url);
  const launch = await launchWithBlockSnapshot('active', { ...f.options, resolveAgentModelFn: undefined, isAgentBlockedFn: undefined,
    runtimeBlockContextFn: undefined, selectAgentFn: (step, options) => selectAgent(step, { ...options, checkAvailability: false }),
  });
  assert.deepEqual(launch.agentRoute, target);
  assert.deepEqual(f.launched, [target.agent]);
});

test('free custom capacity launches custom immediately, passes the reservation to the launch and releases it on settle (px-0051)', async (t) => {
  const f = await capacityFixture(t, ['custom', 'codex'], ['custom', 'codex']);
  let heldDuringLaunch = -1;
  f.options.onLaunch = async () => { heldDuringLaunch = await activeCustomCapacityCount(f.configuration); };
  assert.equal((await startAgent('review', f.options)).agent, 'custom');
  assert.deepEqual(f.launched, ['custom']);
  assert.equal(await activeCustomCapacityCount(f.configuration), 0, 'settled launch releases its slot');
  assert.equal(heldDuringLaunch, 1, 'the acquired reservation is held while the launch runs');
  assert.ok(!f.logs.some(line => /saturated/.test(line)));
});

test('unset maxConcurrentCustom launches custom immediately (px-0051)', async (t) => {
  const f = await capacityFixture(t, ['custom', 'codex'], ['custom', 'codex'], { unlimited: true });
  assert.equal((await startAgent('draft', f.options)).agent, 'custom');
  assert.deepEqual(f.launched, ['custom']);
});

// Waiting decisions: the admission pause is a real 1 s timer, so the wait-versus-switch decision is asserted at its owner.
for (const [label, step, order, eligible, exclude] of [
  ['no alternative is eligible', 'draft', ['custom'], ['custom'], []],
  ['the only alternative is the implementer family', 'review', ['custom', 'codex'], ['custom', 'codex'], ['codex']],
  ['pinned custom is saturated', 'active', ['custom', 'codex'], ['custom', 'codex'], []],
  ['a step outside draft, active, act-on-review and review is saturated', 'conflict-resolution', ['custom', 'codex'], ['custom', 'codex'], []],
] as const) {
  test(`saturated custom still waits when ${label} (px-0051)`, async (t) => {
    const pinned = label.startsWith('pinned');
    const f = await capacityFixture(t, [...order], [...eligible], { held: true, exclude: [...exclude], pinned, agent: pinned ? 'custom' : undefined });
    const state = { chosen: 'custom', tried: new Set<string>(exclude), attemptedRoutes: new Set<string>(), launched: new Set<string>(),
      blocked: new Set<string>(), rejectedMappedTargets: new Set<string>(), agentErrors: new Map(), iteration: 1 };
    const deps = { configuration: f.configuration, step, opts: f.options, pinnedAgent: pinned, worktree: f.options.worktree, exclude,
      log: f.options.log!, selectAgentFn: f.options.selectAgentFn!, isAgentBlockedFn: f.options.isAgentBlockedFn!,
      assertAgentSupportedFn: f.options.assertAgentSupportedFn!, runtimeBlockContext: f.options.runtimeBlockContextFn! };
    assert.deepEqual(await admitCustomCapacity(state, deps as unknown as StartAgentLoopDeps), { kind: 'wait' });
    assert.equal(state.chosen, 'custom');
    assert.ok(!state.tried.has('custom') && !state.launched.has('custom'));
    assert.ok(!f.logs.some(line => /switching step/.test(line)), 'no reroute is logged');
  });
}

test('saturated custom review waits when every independent alternative is usage blocked (px-0051)', async (t) => {
  const f = await capacityFixture(t, ['custom', 'claude', 'codex'], ['custom', 'claude', 'codex'], {
    held: true, exclude: ['codex'], blocked: ['claude'],
  });
  const state = { chosen: 'custom', tried: new Set<string>(['codex']), attemptedRoutes: new Set<string>(), launched: new Set<string>(),
    blocked: new Set<string>(), rejectedMappedTargets: new Set<string>(), agentErrors: new Map(), iteration: 1 };
  const deps = { configuration: f.configuration, step: 'review', opts: f.options, pinnedAgent: false, worktree: f.options.worktree,
    log: f.options.log!, selectAgentFn: f.options.selectAgentFn!, isAgentBlockedFn: f.options.isAgentBlockedFn!, exclude: ['codex'],
    assertAgentSupportedFn: f.options.assertAgentSupportedFn!, runtimeBlockContext: f.options.runtimeBlockContextFn! };
  assert.deepEqual(await admitCustomCapacity(state, deps as unknown as StartAgentLoopDeps), { kind: 'wait' });
  assert.equal(state.chosen, 'custom');
  assert.ok(!f.logs.some(line => /switching step/.test(line)));
});

test('saturated custom skips blocked configured routes and waits when none are eligible (px-0097.03)', async t => {
  const worktree = registeredMkdtemp('capacity-route-block-');
  const configuration = resolveConfiguration({ CODEX_HOME: path.join(worktree, 'codex-home') });
  const eligible = ['custom', 'codex', 'claude'];
  t.mock.method(customCapacity, 'tryAcquireCustomCapacity', async () => null);
  let claudeBlocked = true;
  const deps: Pick<StartAgentLoopDeps, 'configuration' | 'step' | 'opts' | 'pinnedAgent' | 'worktree' | 'exclude' | 'log'
    | 'selectAgentFn' | 'refuseFallbackWhenPinned' | 'assertAgentSupportedFn' | 'runtimeBlockContext'
    | 'resolveAgentModelFn' | 'isAgentBlockedFn'> = {
    configuration, step: 'review', opts: { prompt: '' }, pinnedAgent: false, worktree, exclude: [],
    log: () => {},
    selectAgentFn: (step, options) => {
      const excluded = new Set(options?.exclude);
      const candidate = eligible.find(agent => !excluded.has(agent));
      if (!candidate) { throw new AgentPoolExhaustedError(step, 'No alternative'); }
      return candidate;
    },
    refuseFallbackWhenPinned: () => {},
    assertAgentSupportedFn: () => {},
    runtimeBlockContext: async (_step, tried) => resolveBlockContext(eligible, tried, new Set()),
    resolveAgentModelFn: agent => agent === 'codex' ? 'model-a' : null,
    isAgentBlockedFn: (agent, route) =>
      (agent === 'codex' && route?.model === 'model-a' && route.provider === 'openai') || (agent === 'claude' && claudeBlocked),
  };
  const state = { chosen: 'custom', tried: new Set<string>(), attemptedRoutes: new Set<string>(), launched: new Set<string>(),
    blocked: new Set<string>(), rejectedMappedTargets: new Set<string>(), agentErrors: new Map(), iteration: 1 };
  const admit = () => launchPreparation.admitCustomCapacity(state, deps as StartAgentLoopDeps);
  assert.deepEqual(await admit(), { kind: 'wait' });
  assert.equal(state.chosen, 'custom');
  assert.deepEqual([...state.tried], []);
  claudeBlocked = false;
  assert.deepEqual(await admit(), { kind: 'switched' });
  assert.equal(state.chosen, 'claude');
});

test('saturated custom returns to waiting when every alternative fails instead of exhausting the pool (px-0051)', async (t) => {
  const f = await capacityFixture(t, ['custom', 'codex'], ['custom', 'codex'], { held: true, failing: ['codex'] });
  const launchAgentFn = f.options.launchAgentFn!;
  // The failing alternative frees the slot, so the returned custom attempt is admitted without a wall-clock wait.
  f.options.launchAgentFn = (input: AgentLauncherInput) => { f.holder?.release(); f.holder = null; return launchAgentFn(input); };
  const result = await startAgent('draft', f.options);
  assert.equal(result.agent, 'custom');
  assert.deepEqual(f.launched, ['codex', 'custom'], 'custom launches after the alternative failed, not pool exhaustion');
  assert.ok(f.logs.some(line => /saturated; switching/.test(line)));
});

test('every agent launch carries the agent-launch marker with or without a workflow operation (TASK-2860)', async () => {
  const worktree = registeredMkdtemp('agent-launch-marker-');
  setBubblewrapProbeForTest(() => true);
  try {
    const seen: NodeJS.ProcessEnv[] = [];
    for (const extra of [{}, { PARALLIX_WORKFLOW_OPERATION: 'op-1', PARALLIX_WORKFLOW_GENERATION: '2' }]) {
      await startAgent('execute', {
        configuration: resolveConfiguration({ ...extra }), worktree, prompt: 'work', agent: 'claude', pinnedAgent: true,
        isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null,
        detectLimitHitFn: () => null, log: () => {},
        launchAgentFn: input => {
          seen.push(input.env!);
          return { invocation: { command: 'claude', args: [] }, result: { status: 0, stdout: '', stderr: '' } };
        },
      });
    }
    assert.equal(seen[0]!.PARALLIX_AGENT_LAUNCH, '1');
    assert.equal(seen[0]!.PARALLIX_WORKFLOW_OPERATION, undefined, 'no operation is invented for an unfenced launch');
    assert.equal(seen[1]!.PARALLIX_AGENT_LAUNCH, '1');
    assert.equal(seen[1]!.PARALLIX_WORKFLOW_OPERATION, 'op-1');
  } finally {
    setBubblewrapProbeForTest(null);
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('launch records identity before the provider, enriches its model once, and records an append gap (px-0068.05)', async () => {
  const worktree = registeredMkdtemp('flow-launch-observation-');
  setBubblewrapProbeForTest(() => true);
  try {
    for (const failedEvent of [null, FLOW_LAUNCH_EVENT, FLOW_LAUNCH_MODEL_EVENT]) {
      const events: OperationalHistoryEntry[] = [];
      const logs: string[] = [];
      const { result } = await startAgent('execute', {
        configuration: resolveConfiguration({ PARALLIX_WORKFLOW_OPERATION: 'op-1', PARALLIX_WORKFLOW_GENERATION: '2' }),
        worktree, slug: 'task-9', prompt: 'work', agent: 'claude', pinnedAgent: true,
        isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null,
        detectLimitHitFn: () => null, log: line => logs.push(line),
        launchHistory: { async append(event) {
          if (event.eventType === failedEvent) { throw new Error('injected append failure'); }
          events.push(event);
        } },
        launchAgentFn: () => {
          assert.deepEqual(events.map(event => event.eventType), [failedEvent === FLOW_LAUNCH_EVENT ? FLOW_LAUNCH_GAP_EVENT : FLOW_LAUNCH_EVENT]);
          return { invocation: { command: 'claude', args: [] }, result: { status: 0, stdout: '', stderr: '', model: 'observed' } };
        },
      });
      const { repositoryId } = JSON.parse(events[0]!.eventData);
      const history = recordedLaunches(events, repositoryId).get('task-9');
      if (failedEvent) { assert.match(logs.join('\n'), /injected append failure/); }
      if (failedEvent === FLOW_LAUNCH_EVENT) {
        assert.deepEqual(history, { launches: [], incomplete: true });
      } else {
        const modelLost = failedEvent === FLOW_LAUNCH_MODEL_EVENT;
        assert.deepEqual(events.map(event => event.eventType), [FLOW_LAUNCH_EVENT, modelLost ? FLOW_LAUNCH_GAP_EVENT : FLOW_LAUNCH_MODEL_EVENT]);
        assert.equal(history?.incomplete, modelLost);
        assert.equal(history?.launches.length, 1);
        const launch = history?.launches[0];
        assert.deepEqual([launch?.sourceId, launch?.operationId, launch?.operationGeneration, launch?.model],
          [result.runId, 'op-1', 2, modelLost ? null : 'observed']);
      }
    }
    let invoked = false;
    await assert.rejects(startAgent('execute', {
      configuration: resolveConfiguration({}), worktree, slug: 'task-9', prompt: 'work', agent: 'claude', pinnedAgent: true,
      isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null,
      detectLimitHitFn: () => null, log: () => {},
      launchHistory: { async append() { throw new Error('injected outage'); } },
      launchAgentFn: () => { invoked = true; throw new Error('unexpected launch'); },
    }), /or its coverage gap in operational history/);
    assert.equal(invoked, false);
  } finally {
    setBubblewrapProbeForTest(null);
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

test('a mapped launch with two failed history writes stops and leaves FLOW incomplete after rotation (px-0097.07 F45)', async t => {
  const worktree = registeredMkdtemp('mapped-launch-write-failure-');
  const configuration = resolveConfiguration({ PARALLIX_HOME: worktree, PARALLIX_NO_BUBBLEWRAP: '1' });
  const repository = resolveMissionRepository(worktree);
  const terminal = createMissionTerminalCapability(worktree, configuration, () => null, repository);
  const slug = 'task-45';
  const primary = { agent: 'opencode', provider: 'one', model: 'main' };
  const target = { agent: 'pi', provider: 'two', model: 'alternate' };
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
    routes: [primary, target], routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
  } } }));
  const rows: OperationalHistoryEntry[] = [launchEvent(FLOW_LAUNCH_GAP_EVENT,
    { repositoryId: repository.id, missionId: missionId('earlier-mission') }, '2026-01-01T00:00:00Z')];
  const writes: string[] = [];
  const history: OperationalHistoryRepository = {
    async findAll() { return rows; },
    async findByType(type) { return rows.filter(row => row.eventType === type); },
    async findByTypeForMission() { return []; },
    async earliestCreatedAtForTypes(types) { return rows.find(row => types.includes(row.eventType))?.createdAt ?? null; },
    async clear() { rows.length = 0; },
    async append(row) {
      writes.push(row.eventType);
      if (row.eventType !== FLOW_LAUNCH_PREPARED_EVENT) { throw new Error('injected append failure'); }
      rows.push(row);
    },
  };
  const result = Promise.withResolvers<{ status: number | null; signal?: string }>();
  let alive = true;
  let stopped = false;
  let announced = false;
  const pid = 2_000_000_001;
  t.mock.method(process, 'kill', (queried: number, signal: number) => {
    assert.deepEqual([queried, signal], [pid, 0]);
    if (!alive) { throw Object.assign(new Error('exited'), { code: 'ESRCH' }); }
    return true;
  });
  const child = { pid, terminateTree(signal: string) {
    assert.equal(signal, 'SIGTERM');
    alive = false;
    stopped = true;
    result.resolve({ status: null, signal });
  } } as SupervisedChild;
  t.after(() => result.resolve({ status: 0 }));
  // Give the original supervisor a normal result even if it fails to stop the child.
  const deadline = setTimeout(() => result.resolve({ status: 0 }), 100);
  t.after(() => clearTimeout(deadline));
  await assert.rejects(startAgent('active', { configuration, worktree, slug, prompt: '', agentRoute: primary,
    isAgentBlockedFn: (_agent, route) => route?.model === primary.model, assertAgentSupportedFn: () => {},
    launchHistory: history, log: () => {}, onLaunch: () => { announced = true; },
    launchAgentFn: input => {
      assert.equal(input.model, 'two/alternate');
      input.teeOptions?.onSpawn?.(child);
      return { resultPromise: result.promise };
    },
  }), /or its coverage gap in operational history/);
  assert.deepEqual(writes, [FLOW_LAUNCH_PREPARED_EVENT, FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT]);
  assert.equal(stopped, true);
  assert.equal(announced, false);
  const { runId } = JSON.parse(rows[1]!.eventData);
  const dir = path.join(missionRunsDir(worktree, slug), runId);
  assert.equal(fs.existsSync(dir), true);
  fs.rmSync(dir, { recursive: true });
  const flow = await retainedFlowRunRecords(terminal, new Set([slug]), history, repository.id, [], []);
  assert.deepEqual(flow.get(slug), { launches: [], incomplete: true });
});
