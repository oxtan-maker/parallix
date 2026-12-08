import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import test, { after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';

import { createMissionApplicationServices } from '../../../src/composition/mission-services.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { missionId, missionLabel } from '../../../src/domain/mission.js';
import { clearOperatorStateCache } from '../../../src/adapters/sqlite/adapter-factory.js';
import { closeMeasurementStores } from '../../../src/adapters/sqlite/measurement-store.js';
import { draftLaunchAgent } from '../../../src/adapters/cli/commands/draft-execution.js';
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
after(async () => { if (sharedStore) { await sharedStore; closeMeasurementStores(); await clearOperatorStateCache(); } });

async function createUsageStore() {
  const worktree = mkdtemp('px-failed-run-usage-');
  const configuration = resolveConfiguration({ PARALLIX_HOME: path.join(worktree, '.home') });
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
      return db.prepare('SELECT run_id, provider, model, input_tokens, output_tokens, cost_usd, duration_minutes FROM usage_statistics WHERE stage = ? AND run_id = ?').all(stage, runId);
    } finally { db.close(); }
  };
  return { worktree, configuration, rows };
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

async function runExecute(t: TestContext, launch: Record<string, unknown>) {
  const { worktree, configuration, rows } = await usageStore(t);
  const runtime = {
    recordActiveStats: (options: object) => stats.recordActiveStats({ ...options, configuration }),
    resolveStageTelemetry,
  } as unknown as ExecuteMissionRuntime;
  const { ports } = makeExecutePorts({
    workspace: { async resolveWorktree() { return worktree; } },
    agentExecution: {
      async launch() {
        return { agent: 'claude', rebaseDeferred: false, errored: false, errorMessage: null, exitStatus: 0, detail: null, ...launch };
      },
    },
    telemetry: new ExecuteTelemetryAdapter(runtime),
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
