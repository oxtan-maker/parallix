import { createReviewLoopPorts } from '../../../../src/adapters/review/review-loop.js';
import { selectReviewer } from '../../../../src/application/review-loop/reviewer-selection.js';
import { createReviewPreparationPorts } from '../../../../src/adapters/cli/commands/review-preparation.js';
import { ReviewSubmissionService } from '../../../../src/application/review-submission-service.js';
import { AgentExecutionAdapter, createDefaultExecuteMissionRuntime } from '../../../../src/adapters/mission/execute-mission-adapters.js';
import { resolveAgentsLocalPath } from '../../../../src/adapters/storage/storage.js';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { AgentSelectionPolicyError, AgentPoolExhaustedError, blockedForMs, selectAgent, selectableAgents, type AgentSelectionSnapshot, agentFamily } from '../../../../src/domain/agents.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import type { AgentStepConfig } from '../../../../src/adapters/agents/agent-config.js';
import { resolveConfiguredAgentRoute, selectAgent as selectLauncherAgent } from '../../../../src/adapters/agents/launcher-selection.js';
import { startAgent } from '../../../../src/adapters/agents/agents.js';
import { defaultStepEligibleFamilies, resolveBlockContext } from '../../../../src/adapters/agents/agent-block-selection.js';
import { SqliteAgentSelectionSnapshotAdapter } from '../../../../src/adapters/agents/agent-selection-snapshot.js';
import { resolveReviewPreparationReviewAssignment } from '../../../../src/adapters/cli/commands/review-preparation.js';
import { AGENT_SELECTION_OUTCOMES, recordAgentSelectionOutcome } from '../../../../src/application/services/agent-selection-telemetry.js';
import fs from 'node:fs';
import { detectLimitHit } from '../../../../src/application/services/agent-limit.js';
import { failureReason } from '../../../../src/domain/failure-reason.js';
import { createLauncherProbe } from '../../../../src/adapters/agents/launcher-availability.js';
import { ConcreteAgentReadAdapter } from '../../../../src/adapters/backlog/concrete-agent-read-adapter.js';
import type { AgentBlockEntry, AgentBlocklistRepository } from '../../../../src/application/ports/agent-blocklist.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveKnownAgentFamilies } from '../../../../src/adapters/agents/known-agent-families.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import { setCommandPathProbe, setLauncherHealthProbe } from '../../../../src/adapters/agents/launcher-probes.js';
import { projectAgentAvailability } from '../../../../src/application/projections/agent-status.js';

test('repository active and repair policy keeps the free DeepSeek route and existing choices selectable (px-0097.08)', () => {
  const worktree = fileURLToPath(new URL('../../../..', import.meta.url));
  const route = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
  const key = 'opencode:opencode/deepseek-v4.1-flash-free';
  const choices = ['codex', 'claude', 'custom', key];
  const options = { worktree, configPath: path.join(worktree, 'config/agents.json'), mergeLocal: false, checkAvailability: false };
  for (const choice of choices) {
    const configuration = resolveConfiguration({ WORKFLOW_AGENT: choice });
    for (const step of ['active', 'act-on-review']) {
      assert.equal(selectLauncherAgent(step, { ...options, configuration }), choice);
    }
  }
  const selected = resolveConfiguredAgentRoute(route.agent, worktree, undefined, undefined, route);
  assert.equal(selected.runner, 'opencode');
  assert.equal(selected.provider, route.provider);
  assert.equal(selected.model, `${route.provider}/${route.model}`);
  assert.equal(resolveConfiguredAgentRoute('custom', worktree).runner, 'pi');
});

test('act-on-review excludes healthy qwen outside active policy (TASK-2779)', () => {
  const originalRandom = Math.random;
  setCommandPathProbe(name => name);
  setLauncherHealthProbe(() => ({ ok: true as const }));
  Math.random = () => 0.999;
  try {
    const chosen = selectLauncherAgent('act-on-review', {
      config: { steps: { active: { eligible: ['codex', 'claude', 'custom'], selection: 'random' } } },
    });
    assert.notEqual(chosen, 'qwen');
    assert.equal(chosen, 'custom');
  } finally {
    Math.random = originalRandom;
    setCommandPathProbe(name => name);
    setLauncherHealthProbe(() => ({ ok: true as const }));
  }
});

describe('Act-on-review active policy authority', () => {
  const families = ['codex', 'claude', 'custom', 'qwen'].map(agentFamily);
  const blocklistRepo: AgentBlocklistRepository = {
    async findAll() { return []; }, async findByAgent() { return undefined; },
    async save() {}, async deleteByAgent() {}, async clear() {},
  };

  test('shares strategy and weights, ignores conflicting policy and reloads operator changes (TASK-2779)', async () => {
    const root = registeredMkdtemp('recovery-policy-');
    const configPath = path.join(root, 'agents.json');
    const originalRandom = Math.random;
    let config: { steps: { active: AgentStepConfig; 'act-on-review': AgentStepConfig } } = { steps: {
      active: { eligible: ['codex', 'claude'], selection: 'weighted', weights: { codex: 9, claude: 1 } },
      'act-on-review': { eligible: ['qwen'], selection: 'random' },
    } };
    const adapter = new SqliteAgentSelectionSnapshotAdapter({
      knownAgentFamilies: families, blocklistRepo, readConfig: () => config,
      launcherStatus: () => ({ supported: true }),
    });
    try {
      for (const selection of ['weighted', 'random']) {
        config.steps.active.selection = selection;
        fs.writeFileSync(configPath, JSON.stringify(config));
        Math.random = () => 0.8;
        const snapshot = await adapter.load();
        assert.deepEqual(snapshot.steps['act-on-review'], snapshot.steps.active);
        const expected = selection === 'weighted' ? 'codex' : 'claude';
        assert.equal(selectLauncherAgent('act-on-review', { configPath, mergeLocal: false, checkAvailability: false }), expected);
        assert.equal(selectAgent(snapshot, 'act-on-review', { random: () => 0.8, preferred: agentFamily('qwen') }), expected);
      }
      config = { ...config, steps: { ...config.steps, active: { eligible: ['custom'], selection: 'random', weights: {} } } };
      fs.writeFileSync(configPath, JSON.stringify(config));
      assert.equal(selectLauncherAgent('act-on-review', { configPath, mergeLocal: false, checkAvailability: false,
        configuration: resolveConfiguration({ WORKFLOW_AGENT: 'qwen' }) }), 'custom');
      assert.equal(selectAgent(await adapter.load(), 'act-on-review'), 'custom');
    } finally {
      Math.random = originalRandom;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('empty, unavailable, blocked and excluded pools never expand to healthy qwen (TASK-2779)', async () => {
    for (const kind of ['empty', 'unavailable', 'blocked', 'excluded']) {
      const config = { steps: { active: { eligible: kind === 'empty' ? [] : ['codex'] } } };
      const adapter = new SqliteAgentSelectionSnapshotAdapter({
        knownAgentFamilies: families, readConfig: () => config,
        blocklistRepo: { ...blocklistRepo, async findAll() {
          return kind === 'blocked' ? [{ agent: 'codex', blocked: true }] : [];
        } },
        launcherStatus: family => ({ supported: kind !== 'unavailable' || family !== 'codex' }),
      });
      assert.throws(() => selectLauncherAgent('act-on-review', { config, checkAvailability: false,
        exclude: new Set(['codex']) }), kind === 'empty' ? /No agents are eligible/ : AgentPoolExhaustedError);
      const snapshot = await adapter.load();
      assert.throws(() => selectAgent(snapshot, 'act-on-review', {
        preferred: agentFamily('qwen'), excluded: kind === 'excluded' ? new Set([agentFamily('codex')]) : undefined,
      }), AgentPoolExhaustedError);
    }
  });

  test('runtime policy uses active and retains missing-config defaults (TASK-2779)', () => {
    const root = registeredMkdtemp('runtime-recovery-policy-');
    const previous = process.cwd();
    try {
      fs.mkdirSync(path.join(root, 'config'));
      fs.writeFileSync(path.join(root, 'config/agents.json'), JSON.stringify({ steps: {
        active: { eligible: ['codex'] }, 'act-on-review': { eligible: ['qwen'] },
      } }));
      process.chdir(root);
      const configuration = resolveConfiguration({ PARALLIX_HOME: root });
      fs.writeFileSync(path.join(root, 'agents.local.json'), '{}');
      assert.deepEqual(defaultStepEligibleFamilies('act-on-review', configuration), ['codex']);
      fs.writeFileSync(path.join(root, 'config/agents.json'), '{}');
      assert.deepEqual(defaultStepEligibleFamilies('act-on-review', configuration), defaultStepEligibleFamilies('active', configuration));
    } finally {
      process.chdir(previous);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('override, retry and last-resort fallback stay in active pool and exhaust (TASK-2779)', async () => {
    for (const blocked of [false, true]) {
      const launched: string[] = [];
      await assert.rejects(startAgent('act-on-review', {
        agent: 'qwen', exclude: ['qwen', 'codex'], prompt: 'repair',
        runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['codex'], tried, new Set(blocked ? ['codex'] : [])),
        selectAgentFn: step => { throw new AgentPoolExhaustedError(step, 'exhausted'); },
        assertAgentSupportedFn: () => {}, isAgentBlockedFn: async () => false,
        launchAgentFn: deps => {
          launched.push(deps.env!.FORGEJO_USER!);
          return { invocation: { command: 'fixture', args: [] }, result: { status: 429 } };
        },
        detectLimitHitFn: () => ({ reroute: true, kind: 'rate-limit', reason: 'rate limit' }),
        resolveAgentModelFn: () => null, onLaunch: async () => {}, onLimitHit: async () => {},
      }), blocked ? /blocked by the runtime blocklist/ : /All eligible agents exhausted/);
      assert.deepEqual(launched, blocked ? [] : ['codex']);
    }
  });
});

describe('Domain agent selection', () => {
  const codex = agentFamily('codex');
  const custom = agentFamily('custom');
  const future = agentFamily('future-runner');

  function snapshot(): AgentSelectionSnapshot {
    return {
      capturedAtMs: 1_000,
      defaultPolicy: { eligible: [codex, custom, future], strategy: 'random' },
      steps: { review: { eligible: [codex, custom, future], strategy: 'random' } },
      agents: [
        { family: codex, launcherAvailable: true, block: { kind: 'none' } },
        { family: custom, launcherAvailable: false, block: { kind: 'none' } },
        { family: future, launcherAvailable: true, block: { kind: 'until', untilMs: 2_000, reason: 'limit' } },
      ],
    };
  }

  test('selection uses only materialized availability and remains synchronous', () => {
    const eligible = selectableAgents(snapshot(), 'active');
    const chosen = selectAgent(snapshot(), 'active');
    assert.deepEqual(eligible, [codex]);
    assert.equal(chosen, codex);
    assert.equal(typeof chosen, 'string');
  });

  test('empty pools report a typed exhaustion signal regardless of diagnostics (TASK-2668.04)', () => {
    const unavailable = {
      ...snapshot(),
      agents: snapshot().agents.map((candidate) => ({ ...candidate, launcherAvailable: false })),
    } satisfies NonNullable<Parameters<typeof selectAgent>[0]>;
    assert.throws(
      () => selectAgent(unavailable, 'review'),
      (error: unknown) => error instanceof AgentPoolExhaustedError
        && error.step === 'review'
        && error.message === 'No available agent for step review',
    );
  });

  test('preferred family and configured future families are supported', () => {
    const current = snapshot();
    const ready = {
      ...current,
      agents: current.agents.map((candidate) => candidate.family === future
        ? { ...candidate, block: { kind: 'none' as const } }
        : candidate),
    } satisfies NonNullable<Parameters<typeof selectAgent>[0]>;
    assert.equal(selectAgent(ready, 'active', { preferred: future }), future);
  });

  test('unweighted selection is random rather than biased by eligible order', () => {
    const current = snapshot();
    const ready = {
      ...current,
      agents: current.agents.map((candidate) => candidate.family === future
        ? { ...candidate, block: { kind: 'none' as const } }
        : candidate),
    } satisfies NonNullable<Parameters<typeof selectAgent>[0]>;
    assert.equal(selectAgent(ready, 'active', { random: () => 0 }), codex);
    assert.equal(selectAgent(ready, 'active', { random: () => 0.99 }), future);
  });

  test('block countdown is a projection of materialized time', () => {
    assert.equal(blockedForMs({ kind: 'until', untilMs: 2_000, reason: null }, 1_250), 750);
    assert.equal(blockedForMs({ kind: 'until', untilMs: 2_000, reason: null }, 2_500), 0);
    assert.equal(blockedForMs({ kind: 'indefinite', reason: null }, 2_500), Infinity);
  });

  test('async port is crossed once while snapshot selection stays synchronous', async () => {
    let loads = 0;
    const port = {
      async load() {
        loads += 1;
        return snapshot();
      },
    };
    const materialized = await port.load();
    const picks = ['active', 'review', 'draft'].map((step) => selectAgent(materialized, step));
    assert.equal(loads, 1);
    assert.deepEqual(picks, [codex, codex, codex]);
    assert.ok(picks.every((pick) => typeof pick === 'string'));
  });
});

describe("Workflow selection excludes runtime-blocked families", () => {
  // Exercise the production startAgent loop with doubles that capture its exclusions
  // and record each launch's family from the FORGEJO_USER environment variable.
  function runLoop(opts: {
    blocked: readonly string[];
    candidates: readonly string[];
    eligible?: readonly string[];
    excludeFromDeps?: readonly string[];
  }) {
    const launched: string[] = [];
    const excludeSets: Set<string>[] = [];
    const eligible = opts.eligible ?? opts.candidates;
    return {
      launched,
      run: async () =>
        startAgent('draft', {
          prompt: 'x',
          exclude: [...(opts.excludeFromDeps ?? [])],
          selectAgentFn: (step, options) => {
            const exclude = options?.exclude instanceof Set
              ? [...options.exclude]
              : [...(options?.exclude ?? [])];
            excludeSets.push(new Set(exclude));
            const pool = eligible.filter((candidate) => !exclude.includes(candidate));
            if (pool.length === 0) {
              throw new AgentPoolExhaustedError(step, 'pool unavailable');
            }
            return pool[0];
          },
          launchAgentFn: (launchDeps) => {
            assert.ok(launchDeps.env?.FORGEJO_USER);
            launched.push(launchDeps.env.FORGEJO_USER);
            return { invocation: { command: 'fixture-agent', args: [] }, result: { status: 0 } };
          },
          assertAgentSupportedFn: () => {},
          runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(eligible, tried, new Set(opts.blocked)),
          detectLimitHitFn: () => null,
          resolveAgentModelFn: () => null,
          isAgentBlockedFn: async () => false,
          updateAgentBlockFn: async () => ({}),
          onLaunch: async () => {},
        }),
      excludeSets,
    };
  }

  test('excludes a runtime-blocked family and selects an available eligible family (TASK-2626)', async () => {
    const loop = runLoop({ blocked: ['vibe'], candidates: ['codex', 'vibe'] });
    await loop.run();
    // The build selection exclude set must carry the runtime-blocked family so
    // selection never considers it.
    assert.ok(loop.excludeSets.at(-1)!.has('vibe'), 'runtime-blocked family must be in the selection exclude set');
    // The launch record must never name the blocked family.
    assert.deepEqual(loop.launched, ['codex'], 'an available eligible family must start, not the blocked one');
  });

  test('never launches a blocked family when another eligible family is available (TASK-2626)', async () => {
    // The loop builds the selection exclude set with the runtime-blocked family
    // up front, so no launch is ever attempted against it.
    const loop = runLoop({ blocked: ['vibe'], candidates: ['qwen', 'vibe', 'codex'] });
    await loop.run();
    assert.ok(loop.excludeSets.at(-1)!.has('vibe'), 'the blocked family must be excluded before selection');
    // Prove via launchAgentFn which family actually launched.
    assert.deepEqual(loop.launched, ['qwen'], 'the launch record must name the available family, not the blocked one');
    assert.equal(loop.launched.length, 1, 'exactly one available family should start');
  });

  test('fails naming every blocked family when all eligible families are blocked (TASK-2626)', async () => {
    const loop = runLoop({ blocked: ['vibe', 'codex'], candidates: ['vibe', 'codex'] });
    await assert.rejects(
      () => loop.run(),
      /All eligible agents for step "draft" are blocked by the runtime blocklist: vibe, codex\. No agent started\./,
      'the step must fail naming the blocked families and start no agent',
    );
    // No launch was attempted against any family.
    assert.deepEqual(loop.launched, [], 'no family should launch when every eligible family is blocked');
  });

  test('keeps the generic exhaustion error when the pool is exhausted by limit-hit agents, not the blocklist (TASK-2626)', async () => {
    // qwen and claude both limit-hit (reroute); vibe is runtime-blocked but not
    // eligible for this step. The pool is exhausted by limit-hit agents, not by
    // the blocklist covering every eligible family, so the step must keep the
    // generic exhaustion diagnostic (which carries the error detail) rather than
    // the all-blocked message.
    const realLoop = {
      launched: [] as string[],
      run: async () =>
        startAgent('draft', {
          prompt: 'x',
          selectAgentFn: (step, options) => {
            const exclude = [...(options?.exclude ?? [])];
            const pool = ['qwen', 'claude'].filter((c) => !exclude.includes(c));
            if (pool.length === 0) {
              throw new AgentPoolExhaustedError(step, 'pool unavailable');
            }
            return pool[0];
          },
          launchAgentFn: (launchDeps) => {
            assert.ok(launchDeps.env?.FORGEJO_USER);
            realLoop.launched.push(launchDeps.env.FORGEJO_USER);
            return { invocation: { command: 'fixture-agent', args: [] }, result: { status: 429 } };
          },
          assertAgentSupportedFn: () => {},
          runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['qwen', 'claude'], tried, new Set(['vibe'])),
          detectLimitHitFn: () => ({ reroute: true, kind: 'rate-limit' as const, reason: 'rate limit' as const }),
          resolveAgentModelFn: () => null,
          isAgentBlockedFn: async () => false,
          updateAgentBlockFn: async () => ({}),
          onLimitHit: async () => {},
          onLaunch: async () => {},
        }),
    };
    await assert.rejects(
      () => realLoop.run(),
      /All eligible agents exhausted for step "draft". Tried: qwen, claude\./,
      'the generic exhaustion diagnostic must be kept, not the all-blocked message',
    );
    // No launch was attempted against the blocked family.
    assert.ok(!realLoop.launched.includes('vibe'), 'the blocked family must never be launched');
  });

  test('last-resort fallback skips a runtime-blocked excluded family (TASK-2626)', async () => {
    // The caller excludes a runtime-blocked family (vibe) plus claude. The
    // escape hatch must skip the blocked family and start the next available
    // one from the caller's exclude list. Force selectAgent to throw pool
    // exhaustion (all candidates excluded by the caller) so the last-resort
    // fallback path runs.
    const realLoop = {
      launched: [] as string[],
      run: async () =>
        startAgent('draft', {
          prompt: 'x',
          exclude: ['vibe', 'claude'],
          selectAgentFn: () => {
            throw new AgentPoolExhaustedError('draft', 'pool unavailable');
          },
          launchAgentFn: (launchDeps) => {
            assert.ok(launchDeps.env?.FORGEJO_USER);
            realLoop.launched.push(launchDeps.env.FORGEJO_USER);
            return { invocation: { command: 'fixture-agent', args: [] }, result: { status: 0 } };
          },
          assertAgentSupportedFn: () => {},
          runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['vibe', 'claude'], tried, new Set(['vibe'])),
          detectLimitHitFn: () => null,
          resolveAgentModelFn: () => null,
          isAgentBlockedFn: async () => false,
          updateAgentBlockFn: async () => ({}),
          onLaunch: async () => {},
        }),
    };
    await realLoop.run();
    assert.deepEqual(realLoop.launched, ['claude'], 'the fallback must skip the runtime-blocked excluded family and start claude');
  });
});

describe("SQLite agent selection snapshot adapter", () => {
  const families = [agentFamily('codex'), agentFamily('claude')];

  test('SQLite snapshot adapter materializes active blocks, launcher status, and step policy', async () => {
    let reads = 0;
    const adapter = new SqliteAgentSelectionSnapshotAdapter({
      knownAgentFamilies: families,
      blocklistRepo: { async findAll() { reads += 1; return [{ agent: 'codex', blocked: true, until: '2099-01-01 00', reason: 'limit' }]; }, async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {} },
      readConfig: () => ({ blocklist: { claude: { blocked: true } }, steps: { review: { eligible: ['codex', 'claude'], selection: 'weighted', weights: { codex: 0, claude: 2 } } } }),
      launcherStatus: (family) => ({ supported: family === 'codex', reason: 'mocked missing launcher' as const }),
      now: () => 1_000,
    });

    const snapshot = await adapter.load();
    assert.equal(reads, 1);
    assert.equal(snapshot.agents[0].block.kind, 'until');
    assert.equal(snapshot.agents[0].block.reason, 'limit');
    assert.ok(snapshot.agents[0].block.kind !== 'until' || snapshot.agents[0].block.untilMs > snapshot.capturedAtMs);
    assert.equal(snapshot.agents[1].launcherAvailable, false);
    assert.deepEqual(snapshot.steps.review, { eligible: families, strategy: 'weighted', weights: { codex: 0, claude: 2 } });
    assert.deepEqual(selectableAgents(snapshot, 'review'), []);
  });

  test('SQLite snapshot adapter treats expired SQLite block as selectable', async () => {
    const adapter = new SqliteAgentSelectionSnapshotAdapter({
      knownAgentFamilies: families,
      blocklistRepo: { async findAll() { return [{ agent: 'codex', blocked: true, until: '2000-01-01 00' }]; }, async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {} },
      readConfig: () => ({ steps: { review: { eligible: ['codex'] } } }),
      launcherStatus: () => ({ supported: true }),
      now: () => Date.parse('2001-01-01T00:00:00'),
    });

    assert.deepEqual(selectableAgents(await adapter.load(), 'review'), [agentFamily('codex')]);
  });
});

describe("Reviewer nomination with stale JSON blocklist", () => {
  test('SQLite-blocked reviewer is not nominated when JSON blocklist is stale (TASK-2351 repro)', async () => {
    const codex = agentFamily('codex');
    const claude = agentFamily('claude');
    const port = {
      async load(): Promise<AgentSelectionSnapshot> {
        return {
          capturedAtMs: 1_000,
          defaultPolicy: { eligible: [codex, claude], strategy: 'random' },
          steps: { review: { eligible: [codex, claude], strategy: 'random' } },
          agents: [
            { family: codex, launcherAvailable: true, block: { kind: 'until', untilMs: 2_000, reason: 'usage limit' } },
            { family: claude, launcherAvailable: true, block: { kind: 'none' } },
          ],
        };
      },
    };
    const materialized = await port.load();
    const assignment = resolveReviewPreparationReviewAssignment('vibe', {
      eligibleAgentsForStepFn: () => ['codex', 'claude'],
      selectAgentFn: (step, options) => selectAgent(materialized, step, { excluded: new Set([...(options?.exclude ?? [])].map(agentFamily)) }),
    });
    assert.equal(assignment.reviewer, 'claude', 'SQLite-blocked codex must be excluded before nomination');
  });
});

describe("Agent selection telemetry outcomes", () => {
  test('selection telemetry records nominated, skipped-blocked, launch-failed, and fallback outcomes', () => {
    const lines: string[] = [];
    for (const outcome of AGENT_SELECTION_OUTCOMES) {
      recordAgentSelectionOutcome((line) => lines.push(line), outcome, { agent: 'codex', step: 'review' });
    }
    assert.deepEqual(lines.map((line) => JSON.parse(line).outcome), ['nominated', 'skipped-blocked', 'launch-failed', 'fallback']);
    assert.ok(lines.every((line) => JSON.parse(line).event === 'agent-selection'));
  });

  test('review flow emits skipped-blocked and launch-failed outcomes from production branches', () => {
    // The review-loop ownership migrated to the application layer (task-2647), so
    // the production branches that emit these outcomes now live there, not in the
    // review adapter. The invariant is unchanged: the emitted outcomes come from
    // the owning review-flow branches.
    const fallbackSource = fs.readFileSync(new URL('../../../../src/application/review-loop/reviewer-selection.ts', import.meta.url), 'utf8');
    const loopSource = fs.readFileSync(new URL('../../../../src/application/review-loop/reviewer-phase.ts', import.meta.url), 'utf8');
    assert.ok(fallbackSource.includes("kind: 'agent-selection', outcome: 'skipped-blocked'"));
    assert.ok(loopSource.includes("kind: 'agent-selection', outcome: 'launch-failed'"));
  });
});

describe('Launcher availability', () => {
  test('configured Custom probes retain authority through TTL expiry and separate caches (TASK-2724)', () => {
    const root = registeredMkdtemp('launcher-cache-authority-');
    const runner = path.join(root, 'configured-runner');
    fs.writeFileSync(runner, '', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { runners: { custom: 'opencode' } } } }));
    let clock = 0;
    const commands: string[] = [];
    setCommandPathProbe(() => null);
    setLauncherHealthProbe(command => { commands.push(command); return { ok: true as const }; });
    try {
      const configured = createLauncherProbe({
        configuration: resolveConfiguration({ HOME: root, PATH: '', OPENCODE_BIN: runner }),
        worktree: root, ttlMs: 100, now: () => clock,
      });
      const absent = createLauncherProbe({
        configuration: resolveConfiguration({ HOME: root, PATH: '' }),
        worktree: root, ttlMs: 100, now: () => clock,
      });
      assert.equal(configured(agentFamily('custom')).available, true);
      assert.equal(absent(agentFamily('custom')).available, false);
      assert.equal(configured(agentFamily('custom')).available, true);
      assert.deepEqual(commands, [runner]);
      clock = 100;
      assert.equal(configured(agentFamily('custom')).available, true);
      assert.deepEqual(commands, [runner, runner], 'expiry retains supplied runner authority');
      assert.equal(configured(agentFamily('codex')).available, false, 'families have separate entries');
      fs.rmSync(runner);
      assert.equal(configured(agentFamily('custom')).available, true, 'refresh uses bounded cached result');
      clock = 200;
      assert.deepEqual(configured(agentFamily('custom')), { available: false, detail: 'launcher missing' });
    } finally {
      setCommandPathProbe(name => name);
      setLauncherHealthProbe(() => ({ ok: true as const }));
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('real status mapping preserves failed health and inconclusive timeout (TASK-2724)', () => {
    setCommandPathProbe(name => name);
    try {
      setLauncherHealthProbe(() => ({ ok: false as const, reason: 'exit 9' as const }));
      assert.deepEqual(createLauncherProbe()(agentFamily('codex')), { available: false, detail: 'launcher probe-failed: exit 9' });
      setLauncherHealthProbe(() => ({ ok: false as const, reason: 'ETIMEDOUT' as const }));
      assert.deepEqual(createLauncherProbe()(agentFamily('codex')), { available: true, detail: null });
    } finally {
      setLauncherHealthProbe(() => ({ ok: true as const }));
    }
  });

  test('launcher availability preserves the effective block source and runtime expiry (TASK-2724, px-0080)', async () => {
    const untilMs = Date.now() + 60_000;
    let override: boolean | undefined;
    const adapter = new ConcreteAgentReadAdapter({
      rootDir: '/fixture',
      knownAgentFamilies: [agentFamily('codex')],
      blocklistRepo: {
        async findAll() { return [{ agent: 'codex', blocked: true, until: new Date(untilMs).toISOString(), reason: 'runtime limit' }]; },
        async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {},
      },
      readAgentConfig: () => override === undefined ? null : { blocklist: { codex: override } },
      launcherAvailable: createLauncherProbe({ probe: () => ({ supported: true }) }),
    });
    const availability = await adapter.loadAgentAvailability();
    assert.equal(projectAgentAvailability(availability, untilMs - 1)[0].available, false);
    assert.equal(projectAgentAvailability(availability, untilMs - 1)[0].reason, 'runtime limit');
    assert.equal(projectAgentAvailability(availability, untilMs - 1)[0].runtimeBlocked, true);
    assert.equal(projectAgentAvailability(availability, untilMs)[0].available, true);
    assert.equal(projectAgentAvailability(availability, untilMs)[0].reason, null);
    assert.equal(projectAgentAvailability(availability, untilMs)[0].runtimeBlocked, undefined);

    override = true;
    const configured = projectAgentAvailability(await adapter.loadAgentAvailability(), untilMs - 1)[0];
    assert.equal(configured.available, false);
    assert.equal(configured.runtimeBlocked, undefined);

    override = false;
    const allowed = projectAgentAvailability(await adapter.loadAgentAvailability(), untilMs - 1)[0];
    assert.equal(allowed.available, true);
    assert.equal(allowed.runtimeBlocked, undefined);
  });

  test('a persisted five-minute provider-unavailable row is selectable exactly at expiry (TASK-2871)', async () => {
    const detected = new Date();
    const hit = detectLimitHit({ agent: 'claude', status: 1, failureReason: failureReason('provider-unavailable', 'provider'), now: detected });
    assert.ok(hit && !hit.reroute);
    const adapter = new ConcreteAgentReadAdapter({
      rootDir: '/fixture',
      knownAgentFamilies: [agentFamily('claude')],
      blocklistRepo: {
        async findAll() { return [{ agent: 'claude', blocked: true, until: hit.until, reason: hit.reason }]; },
        async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {},
      },
      readAgentConfig: () => null,
      launcherAvailable: createLauncherProbe({ probe: () => ({ supported: true }) }),
    });
    const availability = await adapter.loadAgentAvailability();
    const expiry = detected.getTime() + 300_000;
    assert.equal(projectAgentAvailability(availability, expiry - 1)[0].available, false);
    assert.equal(projectAgentAvailability(availability, expiry)[0].available, true);
    assert.equal(projectAgentAvailability(availability, expiry + 1)[0].available, true);
  });
  // ---------------------------------------------------------------------------
  // The board's launcher probe. `workflowLauncherStatus` spawns per call, so the
  // probe caches; a board that never probes reports every configured family as
  // available even when its CLI is absent.
  // ---------------------------------------------------------------------------

  class EmptyBlocklistRepo implements AgentBlocklistRepository {
    async findAll(): Promise<readonly AgentBlockEntry[]> { return []; }
    async findByAgent(): Promise<AgentBlockEntry | undefined> { return undefined; }
    async save(): Promise<void> { /* no writes in these tests */ }
    async deleteByAgent(): Promise<void> { /* no writes in these tests */ }
    async clear(): Promise<void> { /* no writes in these tests */ }
  }

  test('createLauncherProbe reports a supported launcher as available with no detail', () => {
    const probe = createLauncherProbe({ probe: () => ({ supported: true }) });

    assert.deepEqual(probe(agentFamily('codex')), { available: true, detail: null });
  });

  test('createLauncherProbe reports a missing launcher with a short reason', () => {
    const probe = createLauncherProbe({ probe: () => ({ supported: false, health: 'missing' }) });

    assert.deepEqual(probe(agentFamily('vibe')), { available: false, detail: 'launcher missing' });
  });

  test('createLauncherProbe includes the probe failure reason', () => {
    const probe = createLauncherProbe({
      probe: () => ({ supported: false, health: 'probe-failed', reason: 'exit 1' as const }),
    });

    assert.deepEqual(probe(agentFamily('claude')), {
      available: false,
      detail: 'launcher probe-failed: exit 1',
    });
  });

  test('createLauncherProbe reports a throwing probe as unavailable instead of propagating', () => {
    const probe = createLauncherProbe({
      probe: () => { throw new Error('Unknown agent: "ghost"'); },
    });

    const result = probe(agentFamily('ghost'));
    assert.equal(result.available, false);
    assert.match(String(result.detail), /launcher probe failed: Unknown agent/);
  });

  test('createLauncherProbe caches per family until the ttl expires', () => {
    let calls = 0;
    let clock = 1_000;
    const probe = createLauncherProbe({
      ttlMs: 500,
      now: () => clock,
      probe: () => { calls += 1; return { supported: true }; },
    });

    probe(agentFamily('codex'));
    probe(agentFamily('codex'));
    assert.equal(calls, 1, 'a cached family must not re-spawn the probe');

    probe(agentFamily('claude'));
    assert.equal(calls, 2, 'the cache is keyed by family');

    clock += 501;
    probe(agentFamily('codex'));
    assert.equal(calls, 3, 'an expired entry must be re-probed');
  });

  test('ConcreteAgentReadAdapter reports a family whose launcher is missing as unavailable', async () => {
    const adapter = new ConcreteAgentReadAdapter({
      rootDir: '/tmp',
      blocklistRepo: new EmptyBlocklistRepo(),
      knownAgentFamilies: [agentFamily('codex'), agentFamily('vibe')],
      launcherAvailable: (family) => family === 'vibe'
        ? { available: false, detail: 'launcher missing' }
        : { available: true, detail: null },
      resolveTaskFile: () => ({ ok: false as const, matches: [] }),
    });

    const availability = await adapter.loadAgentAvailability();

    const vibe = availability.find((agent) => agent.family === 'vibe');
    assert.equal(vibe?.launcherAvailable, false, 'the probe result must reach the read model');
    assert.equal(vibe?.launcherDetail, 'launcher missing', 'the probe detail must reach the read model');
    assert.equal(vibe?.block.kind, 'none', 'a missing launcher is not a block');

    const codex = availability.find((agent) => agent.family === 'codex');
    assert.equal(codex?.launcherAvailable, true);
    assert.equal(codex?.launcherDetail, null);
  });
});

describe('Known agent family resolution', () => {
  // ---------------------------------------------------------------------------
  // resolveKnownAgentFamilies — family derivation for the board's agent strip.
  // Precedence: explicit `families` array, else the sorted union of
  // `steps.<step>.eligible`. Invalid entries are dropped; a missing or malformed
  // config yields an empty list without throwing.
  // ---------------------------------------------------------------------------

  /** Create a temp root, optionally writing raw config/agents.json contents. */
  function tempRoot(contents?: string): string {
    const root = registeredMkdtemp('agent-config-resolver-');
    if (contents !== undefined) {
      fs.mkdirSync(path.join(root, 'config'), { recursive: true });
      fs.writeFileSync(path.join(root, 'config', 'agents.json'), contents);
    }
    return root;
  }

  function withRoot(contents: string | undefined, assertions: (_root: string) => void): void {
    const root = tempRoot(contents);
    try {
      assertions(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  test('resolveKnownAgentFamilies returns the explicit families array when the config declares one', () => {
    withRoot(
      JSON.stringify({
        families: ['vibe', 'claude'],
        steps: { draft: { eligible: ['codex'] } },
      }),
      (root) => {
        assert.deepEqual(
          [...resolveKnownAgentFamilies(root)],
          ['vibe', 'claude'],
          'an explicit families array must take precedence over steps.*.eligible',
        );
      },
    );
  });

  test('resolveKnownAgentFamilies falls back to the sorted union of steps.*.eligible', () => {
    withRoot(
      JSON.stringify({
        steps: {
          draft: { eligible: ['codex', 'custom', 'vibe'], selection: 'random' },
          active: { eligible: ['codex', 'claude', 'custom', 'vibe'], selection: 'random' },
          review: { eligible: ['codex', 'claude'], selection: 'random' },
        },
      }),
      (root) => {
        assert.deepEqual(
          [...resolveKnownAgentFamilies(root)],
          ['claude', 'codex', 'custom', 'vibe'],
          'the fallback must be the de-duplicated, sorted union of every eligible list',
        );
      },
    );
  });

  test('resolveKnownAgentFamilies returns an empty list when config/agents.json is missing', () => {
    withRoot(undefined, (root) => {
      assert.deepEqual([...resolveKnownAgentFamilies(root)], [], 'a missing config must fail soft');
    });
  });

  test('resolveKnownAgentFamilies returns an empty list for non-JSON config contents', () => {
    withRoot('not json at all {', (root) => {
      assert.deepEqual([...resolveKnownAgentFamilies(root)], [], 'unparsable config must fail soft');
    });
  });

  test('resolveKnownAgentFamilies returns an empty list when the config has neither families nor steps', () => {
    withRoot(JSON.stringify({ overrides: { _comment: 'nothing useful here' } }), (root) => {
      assert.deepEqual(
        [...resolveKnownAgentFamilies(root)],
        [],
        'a config without families or steps must fail soft',
      );
    });
  });

  test('resolveKnownAgentFamilies drops entries that fail agentFamily() validation', () => {
    withRoot(
      JSON.stringify({ families: ['claude', 'Claude Opus', '', 'codex', 42, null, '-bad'] }),
      (root) => {
        assert.deepEqual(
          [...resolveKnownAgentFamilies(root)],
          ['claude', 'codex'],
          'invalid family values must be dropped rather than cast to AgentFamily',
        );
      },
    );

    withRoot(
      JSON.stringify({ steps: { draft: { eligible: ['vibe', 'Claude Opus', ''] } } }),
      (root) => {
        assert.deepEqual(
          [...resolveKnownAgentFamilies(root)],
          ['vibe'],
          'invalid eligible values must be dropped from the steps fallback too',
        );
      },
    );
  });

  test('resolveKnownAgentFamilies ignores steps whose eligible field is missing or not an array', () => {
    withRoot(
      JSON.stringify({
        steps: {
          draft: { selection: 'random' },
          active: { eligible: 'codex' },
          review: { eligible: ['codex'] },
        },
      }),
      (root) => {
        assert.deepEqual(
          [...resolveKnownAgentFamilies(root)],
          ['codex'],
          'malformed step entries must not break the union',
        );
      },
    );
  });
});


describe('Explicit operator selection policy', () => {
  function draw(policy: AgentStepConfig, value: number, extra = {}) {
    const previous = Math.random;
    Math.random = () => value;
    try {
      const eligible = (policy.eligible ?? []).map(agentFamily);
      const snapshot: AgentSelectionSnapshot = {
        capturedAtMs: 0, defaultPolicy: { eligible, strategy: policy.selection ?? 'random', weights: policy.weights }, steps: {},
        agents: eligible.map(family => ({ family, launcherAvailable: true, block: { kind: 'none' } })),
      };
      if (Object.keys(extra).length === 0) {
        const result = selectAgent(snapshot, 'active', { random: () => value });
        assert.equal(result, selectLauncherAgent('active', { config: { steps: { active: policy } }, checkAvailability: false }));
        return result;
      }
      return selectLauncherAgent('active', { config: { steps: { active: policy } }, checkAvailability: false, ...extra });
    } finally { Math.random = previous; }
  }

  test('uniform intervals follow candidate permutations without identity preference (TASK-2788)', () => {
    for (const eligible of [['codex', 'claude', 'qwen'], ['qwen', 'codex', 'claude'], ['claude', 'qwen', 'codex']]) {
      for (let index = 0; index < eligible.length; index += 1) {
        for (const offset of [0, 0.5, 0.999]) {
          assert.equal(draw({ eligible, selection: 'random' }, (index + offset) / 3), eligible[index]);
        }
      }
    }
  });

  test('zero weight stays zero at draw zero and interval boundaries (TASK-2788)', () => {
    const policy = { eligible: ['codex', 'claude', 'qwen'], selection: 'weighted', weights: { codex: 0, claude: 1, qwen: 3 } };
    for (const value of [0, 0.1, 0.249999]) { assert.equal(draw(policy, value), 'claude'); }
    for (const value of [0.25, 0.5, 0.99999]) { assert.equal(draw(policy, value), 'qwen'); }
    assert.equal(draw({ ...policy, weights: { codex: 0, claude: Number.MAX_VALUE, qwen: Number.MAX_VALUE } }, 0.75), 'qwen');
  });

  test('invalid weights and strategies fail before exclusions hide configured families (TASK-2788)', () => {
    for (const weight of [undefined, -1, '2', NaN, Infinity, -Infinity]) {
      const weights = { codex: 1, claude: weight } as Record<string, number>;
      assert.throws(() => draw({ eligible: ['codex', 'claude'], selection: 'weighted', weights }, 0,
        { exclude: new Set(['claude']) }), /weight.*claude|claude.*weight/i);
    }
    assert.throws(() => draw({ eligible: ['codex'], selection: 'unknown' }, 0), /strategy.*unknown|unknown.*strategy/i);
    assert.throws(() => draw({ eligible: ['codex'], selection: 'weighted', weights: { codex: 0 } }, 0), /positive.*weight/i);
    assert.throws(() => draw({ eligible: ['codex', 'claude'], selection: 'weighted', weights: { codex: 1, claude: 0 } }, 0,
      { exclude: new Set(['codex']) }), /positive.*weight/i);
  });

  test('review cannot inherit a generic eligibility pool (TASK-2788)', () => {
    assert.throws(() => selectLauncherAgent('review', { config: {}, checkAvailability: false }), /review.*eligib|eligib.*review/i);
  });

  test('explicit operator override precedes weighted draws while respecting eligibility and exclusions (TASK-2788)', () => {
    const policy = { eligible: ['codex', 'claude'], selection: 'weighted', weights: { codex: 0, claude: 1 } };
    const configuration = resolveConfiguration({ WORKFLOW_AGENT: 'codex' });
    assert.equal(draw(policy, 0.9, { configuration }), 'codex');
    assert.equal(draw(policy, 0, { configuration, exclude: ['codex'] }), 'claude');
  });
});


test("composed review, review preparation, active and runtime fallback obey the same draws and policy failures (TASK-2788)", async t => {
  const root = registeredMkdtemp('selection-composition-');
  const previousCwd = process.cwd();
  const previousRandom = Math.random;
  const configuration = resolveConfiguration({ HOME: root, PARALLIX_HOME: path.join(root, 'operator') });
  t.after(() => {
    process.chdir(previousCwd); Math.random = previousRandom;
    setCommandPathProbe(null); setLauncherHealthProbe(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'config'));
  const localPath = resolveAgentsLocalPath({ configuration, ensureDir: true });
  fs.writeFileSync(localPath, '{}');
  process.chdir(root);
  setCommandPathProbe(name => name);
  setLauncherHealthProbe(() => ({ ok: true as const }));
  let policy: AgentStepConfig = { eligible: ['codex', 'claude', 'qwen'], selection: 'weighted', weights: { codex: 0, claude: 1, qwen: 3 } };
  const config = () => ({ steps: { review: policy, active: policy } });
  const write = () => fs.writeFileSync(path.join(root, 'config/agents.json'), JSON.stringify(config()));
  const runtime = { ...createDefaultExecuteMissionRuntime(), readAgentConfig: config };
  const active = new AgentExecutionAdapter(runtime, null as never, null, null, configuration);
  const reviewPreparation = new ReviewSubmissionService(createReviewPreparationPorts(configuration));
  const review = () => selectReviewer({ implementer: 'vibe', isContinue: false, persisted: null,
    dryRun: false, providerEnabled: false, slug: 'selection-fixture' },
    createReviewLoopPorts('selection-fixture', { executionContext: missionExecutionContext({ missionId: 'selection-fixture', missionWorktree: root }) }, { configuration, isProviderEnabled: () => false }).routing,
    { emit: () => {} });
  for (const [strategy, value, expected] of [['random', 0.4, 'claude'], ['weighted', 0.75, 'qwen']] as const) {
    policy.selection = strategy; Math.random = () => value; write();
    assert.equal(await active.select('selection-fixture'), expected);
    assert.equal(reviewPreparation.resolveReviewPreparationReviewAssignment('vibe').reviewer, expected);
    assert.equal(review()?.reviewer, expected);
  }
  const launched: string[] = [];
  await startAgent('active', { configuration, prompt: 'fixture',
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(policy.eligible!, tried, new Set()),
    isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null,
    detectLimitHitFn: () => null, updateAgentBlockFn: () => ({}), log: () => {},
    launchAgentFn: deps => {
      launched.push(deps.env!.FORGEJO_USER!);
      return { invocation: { command: 'fixture', args: [] }, result: { status: launched.length === 1 ? 1 : 0 } };
    },
  });
  assert.deepEqual(launched, ['qwen', 'claude']);
  for (const invalid of [{ selection: 'unknown' }, { selection: 'weighted', weights: { codex: 0, claude: 1 } }]) {
    policy = { ...policy, ...invalid }; write();
    await assert.rejects(active.select('selection-fixture'), /Invalid agent policy/);
    assert.throws(() => reviewPreparation.resolveReviewPreparationReviewAssignment('vibe'), /Invalid agent policy/);
    assert.throws(review, /Invalid agent policy/);
    await assert.rejects(startAgent('active', { configuration, prompt: 'fixture',
      runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(policy.eligible!, tried, new Set()),
      launchAgentFn: () => assert.fail('invalid policy must not launch'),
    }), /Invalid agent policy/);
  }
});


test('weighted pools report recoverable exhaustion after availability, blocks and exclusions (TASK-2788)', () => {
  const families = ['codex', 'claude'].map(agentFamily);
  for (const kind of ['unavailable', 'blocked', 'excluded']) {
    const snapshot: AgentSelectionSnapshot = {
      capturedAtMs: 0, defaultPolicy: { eligible: families, strategy: 'weighted', weights: { [families[0]]: 1, [families[1]]: 0 } }, steps: {},
      agents: families.map(family => ({ family, launcherAvailable: kind !== 'unavailable' || family !== 'codex',
        block: kind === 'blocked' && family === 'codex' ? { kind: 'indefinite', reason: null } : { kind: 'none' } })),
    };
    assert.throws(() => selectAgent(snapshot, 'active', { excluded: kind === 'excluded' ? new Set(families) : undefined }), error => error instanceof AgentPoolExhaustedError && /positive weight/.test(error.message));
  }
  const weighted = { eligible: ['codex', 'claude'], selection: 'weighted', weights: { codex: 1, claude: 0 } };
  assert.throws(() => selectLauncherAgent('active', { config: { blocklist: { codex: true, claude: true }, steps: { active: weighted } }, checkAvailability: false }), AgentPoolExhaustedError);
  assert.throws(() => selectLauncherAgent('active', { config: { steps: { active: { ...weighted, weights: { codex: 0, claude: 0 } } } }, exclude: new Set(['codex', 'claude']) }), AgentSelectionPolicyError);
  setCommandPathProbe(name => name);
  setLauncherHealthProbe(command => command.includes('codex') ? { ok: false as const, reason: 'exit 9' } : { ok: true as const });
  try {
    assert.throws(() => selectLauncherAgent('active', { config: { steps: { active: {
      eligible: ['codex', 'claude'], selection: 'weighted', weights: { codex: 1, claude: 0 },
    } } } }), error => error instanceof AgentPoolExhaustedError && /positive weight/.test(error.message));
    assert.throws(() => selectLauncherAgent('active', { config: { steps: { active: {
      eligible: ['codex', 'claude'], selection: 'weighted', weights: { claude: 1 },
    } } } }), /weight for codex/);
  } finally { setCommandPathProbe(null); setLauncherHealthProbe(null); }
});


test('explicit override bypasses a launcher probe but never operator blocks (TASK-2788)', () => {
  const configuration = resolveConfiguration({ WORKFLOW_AGENT: 'codex' });
  setCommandPathProbe(() => { throw new Error('override must precede probing'); });
  const config = { steps: { active: { eligible: ['codex', 'claude'], selection: 'weighted', weights: { codex: 0, claude: 1 } } } };
  try {
    assert.equal(selectLauncherAgent('active', { config, configuration }), 'codex');
    assert.equal(selectLauncherAgent('active', { config: { ...config, blocklist: { codex: true } }, configuration, checkAvailability: false }), 'claude');
    const primary = { agent: 'codex', provider: 'openai', model: 'gpt-test' };
    const target = { agent: 'pi', provider: 'test', model: 'stub' };
    const mappedRoutes = new Map([['codex', { primary, blocked: true, target }]]);
    const blockedPrimary = { ...config, blocklist: { codex: true } };
    assert.equal(selectLauncherAgent('active', { config: blockedPrimary, configuration, mappedRoutes }), 'codex');
    assert.equal(selectLauncherAgent('active', {
      config: blockedPrimary, configuration, mappedRoutes, exclude: ['codex'], checkAvailability: false,
    }), 'claude');
  } finally { setCommandPathProbe(null); }
});

test('snapshot materialization retains unknown strategy for actionable rejection (TASK-2788)', async () => {
  const adapter = new SqliteAgentSelectionSnapshotAdapter({
    knownAgentFamilies: [agentFamily('codex')], readConfig: () => ({ steps: { review: { eligible: ['codex'], selection: 'unknown' } } }),
    blocklistRepo: { async findAll() { return []; }, async findByAgent() { return undefined; }, async save() {}, async deleteByAgent() {}, async clear() {} },
    launcherStatus: () => ({ supported: true }),
  });
  const snapshot = await adapter.load();
  assert.equal(snapshot.steps.review.strategy, 'unknown');
  assert.throws(() => selectAgent(snapshot, 'review'), /unknown selection strategy/);
});

test('runtime block writer rejects missing configuration before opening operator storage (TASK-2789)', async (t) => {
  let opened = false;
  t.mock.module('../../../../src/adapters/sqlite/adapter-factory.js', {
    namedExports: { initOperatorState: async () => { opened = true; throw new Error('unexpected storage access'); } },
  });
  const { updateAgentBlockChecked } = await import('../../../../src/adapters/agents/agent-launch-authority.js');
  await assert.rejects(
    updateAgentBlockChecked('codex', '2099-01-01 00', { reason: 'quota' }),
    /requires explicit configuration/,
  );
  assert.equal(opened, false);
});
