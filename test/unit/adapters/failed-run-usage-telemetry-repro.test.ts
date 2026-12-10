import { DatabaseSync } from 'node:sqlite';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';

import { createMissionApplicationServices } from '../../../src/composition/mission-services.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { missionId, missionLabel } from '../../../src/domain/mission.js';
import { clearOperatorStateCache } from '../../../src/adapters/sqlite/adapter-factory.js';
import { closeMeasurementStores } from '../../../src/adapters/sqlite/measurement-store.js';
import { draftLaunchAgent } from '../../../src/adapters/cli/commands/draft-execution.js';
import { selectLaunchAndRecord } from '../../../src/adapters/cli/commands/active.js';
import { selectAgent, startAgent } from '../../../src/adapters/agents/agents.js';
import { stats } from '../../../src/adapters/cli/commands/stats.js';
import { resolveStageTelemetry } from '../../../src/adapters/agents/stage-telemetry.js';
import { ExecuteTelemetryAdapter, type ExecuteMissionRuntime } from '../../../src/adapters/mission/execute-mission-adapters.js';
import { ExecuteMissionService } from '../../../src/application/execute-mission-service.js';
import { makeExecutePorts } from '../../fixtures/execute-mission-ports.js';
import { mkdtemp } from '../../helpers/temp-dir.js';

// Failed draft and execute runs keep the telemetry the launcher captured
// (TASK-2893.01): the usage_statistics row lands with run identity even though
// the run itself failed.

const SLUG = 'task-7';
const CAPTURED = { provider: 'anthropic', model: 'claude-fixture', inputTokens: 1200, outputTokens: 340, cost_usd: 0.42 };

function launcherRun(runId: string) {
  return {
    runId,
    startedAt: '2026-12-06T10:00:00.000Z',
    endedAt: '2026-12-06T10:05:00.000Z',
    telemetry: { ...CAPTURED },
  };
}

let sharedStore: ReturnType<typeof createUsageStore> | undefined;
// One database for the file: each case reads only its own run id.
function usageStore(_t: TestContext) { return (sharedStore ??= createUsageStore()); }
after(async () => { if (sharedStore) { await (await sharedStore).close(); } });

async function createUsageStore() {
  const worktree = mkdtemp('px-failed-run-usage-');
  const configuration = resolveConfiguration({ PARALLIX_HOME: path.join(worktree, '.home'), PARALLIX_NO_BUBBLEWRAP: '1' });
  const databasePath = path.join(worktree, '.home', 'parallix.db');
  const services = await createMissionApplicationServices(worktree, { databasePath, configuration });
  const intake = await services.intake.execute({
    missionId: missionId(SLUG), repositoryId: services.repositoryId, title: 'Failed run usage fixture',
    labels: [missionLabel('ai_sdlc')], operationId: 'failed-run-usage-fixture', capabilities: new Set(['mission:intake']),
  });
  assert.equal(intake.status, 'completed');
  const rows = (stage: string, runId: string) => {
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      return db.prepare('SELECT run_id, implementer_agent, provider, model, input_tokens, output_tokens, cost_usd, duration_minutes FROM usage_statistics WHERE stage = ? AND run_id = ?').all(stage, runId);
    } finally { db.close(); }
  };
  const close = async () => {
    closeMeasurementStores();
    await clearOperatorStateCache();
    rmSync(worktree, { recursive: true, force: true });
  };
  return { worktree, configuration, rows, close };
}

function assertCapturedRow(row: Record<string, unknown> | undefined, runId: string) {
  assert.ok(row, 'a failed run still writes its usage_statistics row');
  assert.equal(row.run_id, runId);
  assert.equal(row.provider, 'anthropic');
  assert.equal(row.model, 'claude-fixture');
  assert.equal(row.input_tokens, 1200);
  assert.equal(row.output_tokens, 340);
  assert.equal(row.cost_usd, 0.42);
  assert.equal(row.duration_minutes, 5);
}

async function runDraft(t: TestContext, result: Record<string, unknown>) {
  const { worktree, configuration, rows } = await usageStore(t);
  const exits: number[] = [];
  const environment = {
    logFn() {}, errorFn() {}, debugFn() {}, plumbingLogFn() {},
    exitedContext: (partial: object) => partial,
    safeExit(code: number) { exits.push(code); return true; },
  };
  await draftLaunchAgent(environment as never, {
    slug: SLUG, mainRepo: worktree, targetWorktree: worktree, dbOwned: true, agent: 'claude',
    options: {
      configuration,
      readAgentConfigOrExitFn: () => ({}),
      selectAgentFn: () => 'claude',
      startDraftAgentFn: async () => ({ agent: 'claude', agentRoute: undefined, result }),
    },
  } as never);
  return { exits, rows };
}

test('a draft run that fails to start records its launcher-captured draft telemetry (TASK-2893.01)', async t => {
  const { exits, rows } = await runDraft(t, { ...launcherRun('run-draft-error'), error: new Error('spawn failed'), status: null });
  assert.deepEqual(exits, [1]);
  assertCapturedRow(rows('draft', 'run-draft-error')[0], 'run-draft-error');
});

test('a draft run that exits non-zero records its launcher-captured draft telemetry (TASK-2893.01)', async t => {
  const { exits, rows } = await runDraft(t, { ...launcherRun('run-draft-status'), status: 3 });
  assert.deepEqual(exits, [3]);
  assertCapturedRow(rows('draft', 'run-draft-status')[0], 'run-draft-status');
});

function executeTelemetry(configuration: Awaited<ReturnType<typeof createUsageStore>>['configuration']) {
  const runtime = {
    recordActiveStats: (options: object) => stats.recordActiveStats({ ...options, configuration }),
    resolveStageTelemetry,
  } as unknown as ExecuteMissionRuntime;
  return new ExecuteTelemetryAdapter(runtime);
}

async function runExecute(t: TestContext, launch: Record<string, unknown>) {
  const { worktree, configuration, rows } = await usageStore(t);
  const { ports } = makeExecutePorts({
    workspace: { async resolveWorktree() { return worktree; } },
    agentExecution: {
      async launch() {
        return { agent: 'claude', rebaseDeferred: false, errored: false, errorMessage: null, exitStatus: 0, detail: null, ...launch };
      },
    },
    telemetry: executeTelemetry(configuration),
  });
  const outcome = await new ExecuteMissionService(ports).execute({
    operationId: `active:${SLUG}`, slug: SLUG, agent: 'claude', capabilities: new Set(['active:execute'] as const),
  });
  return { outcome, rows };
}

test('an execute run whose launch errored records its launcher-captured active telemetry (TASK-2893.01)', async t => {
  const { outcome, rows } = await runExecute(t, { errored: true, errorMessage: 'spawn failed', exitStatus: null, detail: launcherRun('run-exec-error') });
  assert.equal(outcome.status, 'failed');
  assertCapturedRow(rows('active', 'run-exec-error')[0], 'run-exec-error');
});

test('an execute run that exits non-zero records its launcher-captured active telemetry (TASK-2893.01)', async t => {
  const { outcome, rows } = await runExecute(t, { exitStatus: 9, detail: launcherRun('run-exec-status') });
  assert.equal(outcome.status, 'failed');
  assertCapturedRow(rows('active', 'run-exec-status')[0], 'run-exec-status');
});

for (const hasFallback of [false, true]) {
  test(`an execute usage-limit hit records the discarded attempt (${hasFallback ? 'family reroute' : 'pool exhaustion'}, TASK-2893.02)`, async t => {
    const { worktree, configuration, rows, close } = await createUsageStore();
    t.after(close);
    let failedRun: string | null = null;
    const launches: string[] = [];
    const eligible = hasFallback ? ['claude', 'codex'] : ['claude'];
    const launch = selectLaunchAndRecord({
      slug: SLUG, worktree, configuration, prompt: 'fixture', agentConfig: {},
      preselectedAgent: 'claude', log() {},
      startAgentFn: (step, options) => startAgent(step, {
        ...options,
        assertAgentSupportedFn() {},
        isAgentBlockedFn: () => false,
        updateAgentBlockFn: () => ({}),
        selectAgentFn: (step, options) => selectAgent(step, {
          ...options, checkAvailability: false, config: { steps: { active: { eligible } } },
        }),
        runtimeBlockContextFn: async (_step, tried) => ({
          exclude: tried, allEligibleBlocked: false, eligible, blockedEligible: [], blocked: new Set(),
        }),
        onLaunch: async event => {
          launches.push(event.agent);
          if (event.agent === 'claude') { failedRun = event.runId ?? null; }
          await options.onLaunch?.(event);
        },
        launchAgentFn: () => ({
          result: !launches.length ? {
            ...launcherRun('run-limit'),
            status: 1,
            failureReason: { version: 1, code: 'agent-quota', source: 'provider' },
          } : {
            status: 0,
            telemetry: { provider: 'openai', model: 'codex-fixture', inputTokens: 50, outputTokens: 12 },
          },
        }),
      }),
    });
    if (!hasFallback) {
      await assert.rejects(launch, { kind: 'agent-pool-exhausted', message: /claude: typed: agent-quota/ });
    } else {
      const { agent, result } = await launch;
      assert.equal(agent, 'codex');
      assert.equal(result.status, 0);
      assert.ok(result.runId);
      await executeTelemetry(configuration).recordLaunchTelemetry({
        slug: SLUG, worktree, agent, launch: { agent, detail: result, rebaseDeferred: false, errored: false, exitStatus: 0, errorMessage: null },
      });
      const [fallback] = rows('active', result.runId);
      assert.equal(fallback.implementer_agent, 'codex');
      assert.equal(fallback.model, 'codex-fixture');
      assert.equal(fallback.input_tokens, 50);
    }
    assert.deepEqual(launches, hasFallback ? ['claude', 'codex'] : ['claude']);
    assert.ok(failedRun, 'the capped launch has a captured run ID');
    const failed = rows('active', failedRun);
    assert.equal(failed.length, 1, 'one usage_statistics row for the capped attempt');
    assertCapturedRow(failed[0], failedRun);
    assert.equal(failed[0].implementer_agent, 'claude');
  });
}

for (const sameModel of [true, false]) {
  test(`a mapped retry retains partial and zero usage with ${sameModel ? 'the same model' : 'a distinct model'} (TASK-2893.02)`, async t => {
    const { worktree, configuration, rows, close } = await createUsageStore();
    t.after(close);
    const primary = { agent: 'opencode', provider: 'fixture', model: 'primary' };
    const fallback = { ...primary, model: 'fallback' };
    writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
      routes: [primary, fallback],
      routeFallbacks: { 'opencode:fixture/primary': 'opencode:fixture/fallback' },
    } } }));
    let blocked = false;
    let cappedRunId: string | null = null;
    const retryModel = sameModel ? 'reported' : 'other-reported';
    const launches: (string | null | undefined)[] = [];
    const { agent, result } = await selectLaunchAndRecord({
      slug: SLUG, worktree, configuration, prompt: 'fixture', agentConfig: {},
      preselectedAgent: 'opencode', agentRoute: primary, log() {},
      startAgentFn: (step, options) => startAgent(step, {
        ...options,
        assertAgentSupportedFn() {},
        isAgentBlockedFn: (_agent, route) => route?.model === primary.model && blocked,
        updateAgentBlockFn: () => { blocked = true; return {}; },
        onLaunch: async event => {
          if (!blocked) { cappedRunId = event.runId ?? null; }
          await options.onLaunch?.(event);
        },
        launchAgentFn: ({ model }) => {
          launches.push(model);
          const telemetry = { provider: 'fixture', model: 'reported', inputTokens: 17 };
          return model === 'fixture/primary'
            ? { result: { status: 1, failureReason: { version: 1, code: 'agent-quota', source: 'provider' },
              telemetry: { ...telemetry, outputTokens: 0 } } }
            : { result: { status: 0, telemetry: { ...telemetry, model: retryModel } } };
        },
      }),
    });
    assert.deepEqual(launches, ['fixture/primary', 'fixture/fallback']);
    assert.ok(result.runId);
    await executeTelemetry(configuration).recordLaunchTelemetry({
      slug: SLUG, worktree, agent, launch: { agent, detail: result, rebaseDeferred: false, errored: false, exitStatus: 0, errorMessage: null },
    });
    const row = { implementer_agent: 'opencode', provider: 'fixture', cost_usd: null, duration_minutes: null };
    assert.deepEqual(rows('active', result.runId).map(row => ({ ...row })), [{
      ...row, run_id: result.runId, model: retryModel, input_tokens: sameModel ? 34 : 17, output_tokens: sameModel ? 0 : null,
    }]);
    assert.ok(cappedRunId);
    assert.deepEqual(rows('active', cappedRunId).map(row => ({ ...row })), sameModel ? [] : [{
      ...row, run_id: cappedRunId, model: 'reported', input_tokens: 17, output_tokens: 0,
    }]);
  });
}
