import { fixtureReviewObservations, fixtureCohortMetadata } from '../../fixtures/review-statistics.js';
// ---------------------------------------------------------------------------
// TASK-2369 — the four live correctness defects that survived TASK-2367.
//
// R1  backlog promotion cannot complete a Mission
// R2  an approved normal integration completes exactly once (retry stays one)
// R3  a review-origin integration completes only after the commit has landed
// R4  a resumed integration is stamped with the landed commit time, not retry time
// R5  the live review-fix writers keep known zero and unknown apart
// R6  the reported observation count excludes unknown review-fix rounds
// R7  telemetry cannot decide Mission completion
// R8  new telemetry writes use the canonical repository id
//
// R1-R4 drive the real `px integrate` orchestration (`integrate.default`) over
// the real `MissionLifecycleService` / `MissionIntegrationService` and the real
// domain state machine, because the defects are in the CLI's *ordering*, not in
// the services. Only the Git/Forgejo/worktree boundaries are doubled. No agent,
// LLM, mission runner, or network is involved.
// ---------------------------------------------------------------------------
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';
import { finalRevisionGitResult } from '../../helpers/integrate-git-doubles.js';
import { updateGraphifyKnowledgeGraph } from '../../../src/adapters/filesystem/mission-graphify.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';

const git = mockModule<typeof import('../../../src/adapters/git/git.js')>('../../../src/adapters/git/git.js', import.meta.url);
const missionUtils = mockModule<typeof import('../../../src/adapters/filesystem/mission-utils.js')>('../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
const backlog = mockModule<typeof import('../../../src/adapters/backlog/backlog.js')>('../../../src/adapters/backlog/backlog.js', import.meta.url);
const forgejo = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const statsModule = mockModule<typeof import('../../../src/adapters/cli/commands/stats.js')>('../../../src/adapters/cli/commands/stats.js', import.meta.url);
const verification = mockModule<typeof import('../../../src/adapters/verification/verification.js')>('../../../src/adapters/verification/verification.js', import.meta.url);
mockModule('../../../src/adapters/git/mission-execution-context.js', import.meta.url);
const executionContext = mockModule<typeof import('../../../src/adapters/git/mission-execution-context.js')>('../../../src/adapters/git/mission-execution-context.js', import.meta.url);
const integrate = mockModule<typeof import('../../../src/adapters/cli/commands/integrate.js')>('../../../src/adapters/cli/commands/integrate.js', import.meta.url);
await installModuleMocks();

import { MissionIntegrationService } from '../../../src/application/mission-integration-service.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import type { MissionStatus } from '../../../src/domain/mission.js';
import { missionId } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { inMemoryTransitionStore, integrateCommandMission, pendingReview, type InMemoryTransitionStore } from '../../fixtures/mission-builders.js';
import { applyReviewerCommand, changeRevision, type Review } from '../../../src/domain/review.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../../src/adapters/sqlite/migration-runner.js';
import { SqliteUsageRepository } from '../../../src/adapters/sqlite/usage-repository.js';
import { SqliteBoardLaneEventRepository } from '../../../src/adapters/sqlite/board-lane-event-repository.js';
import { SqliteMeasurementStore } from '../../../src/adapters/sqlite/measurement-store.js';
import { ConcreteMetricsReadAdapter } from '../../../src/application/projections/metrics-read-adapter.js';
import { createPrimaryAndWorktree, laneEvent } from '../../fixtures/statistics-database.js';
import { seedStoredMissionClassification } from '../../fixtures/stored-mission-classification.js';

const SLUG = 'task-2369-fixture';
const LANDED_SHA = 'a11ced0000000000000000000000000000000001';
/** T1 — when the integration commit actually landed. */
const LANDED_AT = '2026-08-04T23:30:00+02:00';
/** T2 — when the operator resumed closeout, two days later. */
const RETRY_AT = '2026-08-06T10:00:00+02:00';

// --- shared fakes ----------------------------------------------------------

type FakeStore = InMemoryTransitionStore;

/**
 * The agent pass for these landing scenarios. px-0074.04: `px integrate` admits a standing
 * human provider approval only when the agent decision names the revision the integration
 * checkout reports, and the git double below answers rev-parse with LANDED_SHA. An approval
 * with no recorded revision is an unverifiable agent pass, so it is refused before recovery.
 */
function approvedReviewForLandedChange(): Review {
  return applyReviewerCommand(pendingReview(SLUG), {
    type: 'approve', decidedAt: '2026-08-04T10:30:00Z', comment: null, source: { kind: 'local' }, revision: changeRevision(LANDED_SHA),
  });
}

/**
 * A MissionTransitionStore that records lane events, so completions are countable.
 * An approved last round is what the CLI reads as its approval source when
 * no review provider is reachable (integrate.ts, "mission-store" approval).
 */
function createFakeStore(status: MissionStatus): FakeStore {
  return inMemoryTransitionStore(integrateCommandMission(SLUG, status, approvedReviewForLandedChange()));
}

function servicesFor(store: FakeStore) {
  return {
    store,
    lifecycle: new MissionLifecycleService(store),
    integration: new MissionIntegrationService(store),
    nel: { recordNel: async () => ({}) },
  };
}

function doneEvents(store: FakeStore) {
  return store.events.filter(event => event.to === 'done' && event.trigger === 'integrate');
}

interface Scenario {
  /** Backlog task status the CLI reads; `review` exercises the promotion path. */
  taskStatus: 'review' | 'approved';
  /** Authoritative Mission lane before integration starts. */
  missionStatus: MissionStatus;
  /** Make the landed squash commit fail, as a rejected hook or index error would. */
  commitFails?: boolean;
  /** Take the "squash commit already exists" resume branch instead of landing. */
  resume?: boolean;
  /** Refuse the completion write after landing, as a lost owner fence would. */
  fencedCompletion?: boolean;
  /** Restart over the durable state an earlier run left behind. */
  store?: FakeStore;
  /** Make `git show` for the landed commit fail (metadata-read failure). */
  gitShowFails?: boolean;
  graphify?: 'success' | 'missing-graph' | 'missing-command' | 'probe-failure' | 'probe-exit' | 'update-error' | 'update-exit';
}

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });

/**
 * Run the production integrate command against doubled Git/Forgejo/worktree
 * boundaries and real lifecycle services.
 *
 * `order` records the observable sequence — promotion, landing, completion,
 * statistics — which is what R3 asserts on.
 */
async function runIntegrate(scenario: Scenario) {
  const root = registeredMkdtemp('parallix-task-2369-');
  const baseRoot = scenario.graphify ? path.join(root, 'feature-base') : root;
  const missionRoot = path.join(root, 'mission');
  fs.mkdirSync(missionRoot);
  const graphCalls: Array<{ command: string; args: string[]; cwd?: string }> = [];
  if (scenario.graphify) {
    for (const worktree of [root, baseRoot, missionRoot]) {
      fs.mkdirSync(worktree, { recursive: true });
      if (worktree === baseRoot && scenario.graphify === 'missing-graph') { continue; }
      fs.mkdirSync(path.join(worktree, 'graphify-out'));
      fs.writeFileSync(path.join(worktree, 'graphify-out', 'graph.json'), JSON.stringify({ worktree }));
    }
    mock.method(missionUtils, 'resolveMissionBaseBranch', () => 'feature/base');
    mock.method(missionUtils, 'resolveBaseWorktree', () => baseRoot);
    mock.method(missionUtils, 'resolveWorktree', () => missionRoot);
  }
  fs.mkdirSync(path.join(baseRoot, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
    adapters: { review: { provider: 'forgejo' }, verification: { command: 'true' } },
  }));
  const taskFile = path.join(baseRoot, 'backlog', 'tasks', 'task.md');
  fs.writeFileSync(taskFile, `status: ${scenario.taskStatus}\n`);
  const store = scenario.store ?? createFakeStore(scenario.missionStatus);
  const services = servicesFor(store);
  const order: string[] = [];
  const occurredAt: string[] = [];

  mock.method(missionUtils, 'inferSlug', () => SLUG);
  mock.method(missionUtils, 'getPrimaryBranch', () => 'main');
  mock.method(missionUtils, 'getPrimaryWorktree', () => root);
  mock.method(missionUtils, 'findMissionDir', () => path.join(root, 'missions', SLUG));
  mock.method(missionUtils, 'findMissionArea', () => 'all');
  mock.method(missionUtils, 'conventionalWorktreePath', () => path.join(root, '..', SLUG));
  mock.method(executionContext, 'resolveMissionExecutionContext', (id: string) => ({
    ok: true as const,
    context: missionExecutionContext({ missionId: id, missionWorktree: missionRoot,
      baseWorktree: baseRoot, baseBranch: scenario.graphify ? 'feature/base' : 'main' }),
  }));
  mock.method(missionUtils, 'resolveMainRepo', () => root);
  mock.method(missionUtils, 'missionTitle', () => 'fixture');
  mock.method(missionUtils, 'updateGraphifyKnowledgeGraph', (options: Parameters<(typeof missionUtils)["updateGraphifyKnowledgeGraph"]>[0]) => {
    if (!scenario.graphify) { return false; }
    assert.equal(options!.rootDir, baseRoot);
    assert.ok(order.includes('landed') && order.includes('stats'));
    order.push('graphify');
    return updateGraphifyKnowledgeGraph({ ...options, log: () => {},
      commandRunner: (command, args, commandOptions) => {
        graphCalls.push({ command, args, cwd: commandOptions?.cwd });
        if (scenario.graphify === 'missing-command') { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); }
        if (scenario.graphify === 'probe-failure') { throw new Error('probe failed'); }
        if (scenario.graphify === 'probe-exit') { return { status: 2 }; }
        if (args[0] === '--help') { return { status: 0 }; }
        if (scenario.graphify === 'update-error') { throw new Error('spawn failed'); }
        if (scenario.graphify === 'update-exit') { return { status: 3 }; }
        assert.ok(commandOptions?.cwd);
        fs.writeFileSync(path.join(commandOptions.cwd, 'graphify-out', 'graph.json'), 'updated base');
        return { status: 0 };
      },
    });
  });
  mock.method(git, 'getCurrentBranch', () => `mission/${SLUG}`);
  mock.method(git, 'git', (args: string[]) => {
    if (args.includes('--format=%H%n%T')) { return finalRevisionGitResult(LANDED_SHA); }
    const joined = args.join(' ');
    if (joined.includes('branch --show-current')) { return ok(scenario.graphify ? 'feature/base\n' : 'main\n'); }
    if (args.includes('log') && args.includes('--ancestry-path')) { return ok(); }
    if (args.includes('log') && args.includes('--format=%x00%H%x00%B')) {
      return ok(scenario.resume ? `\0${LANDED_SHA}\0mission/${SLUG}: fixture\n` : '\0other0\0unrelated subject\n');
    }
    if (scenario.resume && args.includes('rev-list') && args.includes('--parents')) { return ok(`${LANDED_SHA} parent\n`); }
    if (scenario.resume && args.includes('--name-only') && args.includes(LANDED_SHA)) { return ok('fixture.ts\0'); }
    // Landed-commit metadata read: the timestamp must come from this commit.
    if (args.includes('show')) {
      if (scenario.gitShowFails) { return { signal: null,  status: 1, stdout: '', stderr: 'fatal: bad revision' }; }
      return args.includes(LANDED_SHA) ? ok(`${LANDED_AT}\n`) : { status: 1, stdout: '', stderr: 'unknown revision' };
    }
    if (args.includes('merge') && args.includes('--no-commit')) {
      return scenario.resume
        ? { status: 1, stdout: 'CONFLICT (content): Merge conflict in src/fixture.ts\n', stderr: '' }
        : ok('');
    }
    // The worktree matches the staged payload; HEAD comparison still models new work.
    if (args.includes('diff') && args.includes('--quiet') && !args.includes('HEAD')) { return ok(''); }
    if (args.includes('diff') && args.includes('--quiet')) { return { signal: null,  status: 1, stdout: '', stderr: '' }; }
    if (args.includes('diff') && args.includes('--cached')) { return ok('fixture.ts\n'); }
    if (args.includes('commit')) {
      if (scenario.commitFails) {
        order.push('commit-failed');
        return { signal: null, status: 1, stdout: '', stderr: 'fatal: could not write the index' };
      }
      order.push('landed');
      return ok('');
    }
    if (args.includes('rev-parse') || args.includes('merge-base')) { return ok(`${LANDED_SHA}\n`); }
    return ok('');
  });
  mock.method(backlog, 'resolveTaskFile', () => ({ ok: true as const, taskFile }));
  mock.method(backlog, 'getTaskClassification', () => 'ai_sdlc');
  mock.method(backlog, 'getTaskStatus', () => scenario.taskStatus);
  mock.method(backlog, 'getTaskAssignee', () => 'codex');
  mock.method(backlog, 'completeTask', () => true);
  mock.method(backlog, 'setTaskStatus', () => { order.push('promoted'); return true; });
  mock.method(forgejo, 'getPrStatus', () => ({ exists: true as const, state: 'open', merged: false, number: 1 }));
  mock.method(forgejo, 'getLatestReviewDecision', () => ({ ok: true as const, reviewState: 'APPROVED',
    defaultUserApproved: true, defaultUserApprovedAt: '2026-08-04T22:00:00Z' }));
  mock.method(forgejo, 'listOpenPrsForSlug', () => []);
  mock.method(forgejo, 'readToken', () => 'token');
  mock.method(forgejo, 'resolveTokenFile', () => 'token-file');
  mock.method(forgejo, 'syncMerged', () => ({ ok: true as const }));
  mock.method(statsModule, 'recordIntegrationStats', async () => {
    order.push('stats');
    return { changed: false, row: { mission: SLUG }, data: { rows: [] }, report: 'none' };
  });
  mock.method(statsModule, 'resolveMissionClassification', () => ({ classification: 'ai_sdlc' }));
  mock.method(verification, 'captureVerifiedTreeProof', () => ({ ok: true as const, proof: { rootDir: root } }));
  mock.method(verification, 'assertVerifiedTreeProof', () => ({ ok: true as const }));
  mock.method(process, 'cwd', () => root);
  let exitCode: number | undefined;
  mock.method(process, 'exit', (code?: number) => { exitCode = code; });

  // Observe what the CLI hands the completion authority, without replacing it.
  const decide = services.integration.decideIntegration.bind(services.integration);
  services.integration.decideIntegration = async (request) => {
    order.push('completed');
    occurredAt.push(String(request.occurredAt ?? '<none>'));
    if (scenario.fencedCompletion) { throw new Error('workflow owner fence refused the completion write'); }
    return decide(request);
  };

  const configuration = resolveConfiguration({ ...process.env, ...(scenario.graphify ? { GRAPHIFY_BIN: '/resolved/graphify' } : {}) });
  let error: Error | undefined;
  const diagnostics: string[] = [];
  const capture = (...values: unknown[]) => { diagnostics.push(values.join(' ')); return ''; };
  const previousLogger = scenario.fencedCompletion ? setLogger({ log: capture, error: capture }) : undefined;
  let graphs: string[] = [];
  let baseGraphDirExists = false;
  try {
    await integrate.default([SLUG], { configuration, missionServicesFn: async () => services });
  } catch (e) {
    error = e as Error;
  } finally {
    if (previousLogger) { setLogger(previousLogger); }
    if (scenario.graphify) {
      graphs = [root, baseRoot, missionRoot].map(worktree => {
        const file = path.join(worktree, 'graphify-out', 'graph.json');
        return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'absent';
      });
      baseGraphDirExists = fs.existsSync(path.join(baseRoot, 'graphify-out'));
    }
    mock.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
  return { store, order, occurredAt, mission: store.mission(), error, exitCode, diagnostics, graphCalls, graphs, baseGraphDirExists, baseRoot };
}

// --- R1 --------------------------------------------------------------------

// Old behavior that fails this test: `promoteTaskForIntegrationIfNeeded()` ran
// `lifecycle.transition({ command: { type: 'integrate' } })`, and `integrate`
// maps `review -> done` in the domain state machine. Promotion happens at
// Step 4, before the squash commit at Step 5, so a commit that never lands left
// the Mission `done` with one `integration -> done` lane event and no commit.
test('R1: backlog promotion cannot complete the Mission when landing fails', async () => {
  const result = await runIntegrate({ taskStatus: 'review', missionStatus: 'review', commitFails: true });

  assert.deepEqual(result.order, ['promoted', 'commit-failed'], 'the squash commit fails after Backlog promotion');
  assert.equal(result.mission.status, 'integration', 'approval moves the authoritative Mission into integration before landing');
  assert.deepEqual(
    result.store.events.filter(event => String(event.trigger) !== 'close').map(event => [event.from, event.to, event.trigger]),
    [['review', 'integration', 'approve']],
    'failed landing preserves the approved integration lane and records no done event',
  );
  assert.equal(doneEvents(result.store).length, 0, 'no integration -> done event may exist without a landed commit');
  assert.ok(!result.order.includes('completed'), 'completion must not be reached without a landed commit');
});

// --- R2 --------------------------------------------------------------------

test('R2: an approved normal integration completes exactly once and a retry stays at one', async () => {
  const first = await runIntegrate({ taskStatus: 'approved', missionStatus: 'integration' });
  assert.equal(first.mission.status, 'done');
  assert.equal(doneEvents(first.store).length, 1);

  // Re-running closeout against an already-done Mission reconciles, never doubles.
  const services = servicesFor(first.store as FakeStore);
  const again = await services.integration.decideIntegration({
    operationId: 'retry', missionId: missionId(SLUG),
    expectedVersion: undefined,
    capabilities: new Set(['integration:decide']),
    occurredAt: LANDED_AT,
    facts: {
      git: { source: 'git', status: 'fresh', value: { merged: true } },
      verification: { source: 'git', status: 'fresh', value: { passed: true } },
    },
  });
  assert.equal(again.status, 'failed', 'a done Mission cannot integrate a second time');
  assert.equal(doneEvents(first.store).length, 1, 'the done event count stays 1, not 2');
});

// --- R3 --------------------------------------------------------------------

test('R3: a review-origin integration completes only after the commit has landed', async () => {
  const result = await runIntegrate({ taskStatus: 'review', missionStatus: 'review' });

  assert.equal(result.mission.status, 'done');
  assert.equal(doneEvents(result.store).length, 1);
  assert.deepEqual(
    result.store.events.filter(event => String(event.trigger) !== 'close').map(event => [event.from, event.to, event.trigger]),
    [
      ['review', 'integration', 'approve'],
      ['integration', 'done', 'integrate'],
    ],
    'review-origin landing must never record a direct review -> done transition',
  );
  assert.deepEqual(
    result.order,
    ['promoted', 'landed', 'completed', 'stats'],
    'promotion precedes landing, and completion follows the landed commit',
  );
});

// --- R4 --------------------------------------------------------------------

// Old behavior that fails this test: `persistLandedIntegrationOrAbort()` called
// `decideIntegration()` with no `occurredAt`, so the service fell back to
// `new Date()` — the retry time — and a mission that landed on August 4 was
// counted in the decision window containing the August 6 rerun.
test('R4: a resumed integration is stamped with the landed commit time, not the retry time', async () => {
  const result = await runIntegrate({ taskStatus: 'approved', missionStatus: 'integration', resume: true });

  assert.equal(result.mission.status, 'done');
  assert.deepEqual(result.occurredAt, [new Date(LANDED_AT).toISOString()], 'the CLI must resolve and pass the landed commit timestamp');
  const [event] = doneEvents(result.store);
  assert.equal(event.occurredAt, new Date(LANDED_AT).toISOString());
  assert.notEqual(event.occurredAt, new Date(RETRY_AT).toISOString());
});

test('a restart completes a landed squash once after the owner fence refused completion (wr-landed-closeout-fenced)', async () => {
  const fenced = await runIntegrate({ taskStatus: 'approved', missionStatus: 'integration', resume: true, fencedCompletion: true });
  assert.ok(fenced.error || fenced.exitCode, 'the refused completion stops the run');
  assert.match([fenced.error?.message, ...fenced.diagnostics].join('\n'), /workflow owner fence refused the completion write/);
  assert.equal(fenced.mission.status, 'integration');
  assert.equal(doneEvents(fenced.store).length, 0);
  assert.ok(!fenced.order.includes('stats'), 'no post-completion effect runs without the completion write');

  const restarted = await runIntegrate({ taskStatus: 'approved', missionStatus: 'integration', resume: true, store: fenced.store });
  assert.equal(restarted.mission.status, 'done');
  assert.equal(doneEvents(restarted.store).length, 1);
  assert.ok(!restarted.order.includes('landed'), 'the restart never commits a second squash');
});

test('R4: decision-window membership follows the landed timestamp', async () => {
  const result = await runIntegrate({ taskStatus: 'approved', missionStatus: 'integration', resume: true });
  const [event] = doneEvents(result.store);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-task-2369-window-'));
  const db = new SqliteDatabaseAdapter();
  try {
    await db.open({ path: path.join(directory, 'parallix.db') });
    await new SqliteMigrationRunner(db).applyPending(loadDefaultMigrations());
    const repo = repositoryId('task-2369-window');
    const events = new SqliteBoardLaneEventRepository(db);
    await events.append(laneEvent({ repositoryId: repo, missionId: SLUG, from: null, to: 'backlog', at: '2026-08-01T09:00:00.000Z' }));
    await events.append(laneEvent({ repositoryId: repo, missionId: SLUG, from: 'integration', to: 'done', at: event.occurredAt }));

    // The rolling window is anchored on the retry day. A mission stamped with
    // the retry time would land in `current`; stamped with T1 it is `previous`.
    const metrics = await new ConcreteMetricsReadAdapter({
      laneEventRepo: events, usageRepo: new SqliteUsageRepository(db),
      repositoryId: repo, clock: () => '2026-08-11T10:00:00.000Z',
    }).buildMetrics(new Map([[missionId(SLUG), 'done' as MissionStatus]]));

    assert.equal(metrics.decisionWindow?.current.completedMissions, 0, 'T1 is outside the window anchored on the retry day');
    assert.equal(metrics.decisionWindow?.previous.completedMissions, 1, 'the mission belongs to the window containing T1');
  } finally {
    await db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// Old behavior that fails this test: `persistLandedIntegrationOrAbort()` omitted
// `occurredAt` when `git show` failed, letting `decideIntegration()` fall back to
// `new Date()` — silently recording retry time as delivery completion.
test('R4: closeout aborts when landed commit timestamp cannot be resolved', async () => {
  const result = await runIntegrate({ taskStatus: 'approved', missionStatus: 'integration', resume: true, gitShowFails: true });
  assert.equal(result.exitCode, 1, 'integrate must exit with error code when timestamp unresolvable');
  assert.ok(!result.order.includes('completed'), 'decideIntegration must not run without a landed timestamp');
});

// --- R5 / R6 ---------------------------------------------------------------

/** A checkout the live stats writers can resolve a classification from. */
function createStatsRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-task-2369-stats-'));
  fs.mkdirSync(path.join(root, 'backlog', 'tasks'), { recursive: true });
  return root;
}

function writeTask(root: string, slug: string) {
  fs.mkdirSync(path.join(root, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'backlog', 'tasks', `${slug} - fixture.md`),
    ['---', `id: ${slug.toUpperCase()}`, 'labels: [ai_sdlc]', 'assignee: [claude]', 'status: active', '---', ''].join('\n'),
  );
}

// Old behavior that fails this test: `defaultPrFixRounds()` returned the string
// `'0'` whenever the caller supplied no count and no prior row carried one, and
// `measurementToStatsRow()` mapped SQL NULL to `'0'`. Both turn "we never
// measured this" into "we measured zero".
test('R5: the live review-fix writers keep known zero and unknown apart', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');
  const root = createStatsRepo();
  const dbPath = path.join(root, 'parallix.db');
  try {
    writeTask(root, 'task-2369-known');
    writeTask(root, 'task-2369-unknown');
    await seedStoredMissionClassification('task-2369-known');
    await seedStoredMissionClassification('task-2369-unknown');

    stats.upsertMeasurementRow({ repo: stats.resolveStatsRepoName(root), mission: 'task-2369-known', implementer: 'claude', classification: 'ai_sdlc', pr_fix_rounds: '0',  stage: 'default', date: '2026-08-04' }, { dbPath });
    stats.recordReviewStats({ configuration: resolveConfiguration(process.env), slug: 'task-2369-unknown', rootDir: root, dbPath, reviewer: 'claude', implementer: 'claude', date: '2026-08-04' });

    const rows = stats.loadMeasurementRows({ configuration: resolveConfiguration(process.env), dbPath }).rows;
    const known = rows.find(row => row.mission === 'task-2369-known');
    const unknown = rows.find(row => row.mission === 'task-2369-unknown');
    assert.ok(known);
    assert.ok(unknown);
    assert.equal(known?.pr_fix_rounds, '0', 'a known zero stays a real observed zero');
    assert.equal(unknown?.pr_fix_rounds, undefined, 'an unmeasured count stays unknown, never zero');

    // SQL NULL -> StatsRow unknown -> SQL NULL, without becoming zero. The
    // measurement record spells "no value" as `undefined` and binds it back as
    // SQL NULL, so the round trip is checked on both sides of the mapping.
    const store = new SqliteMeasurementStore(dbPath);
    try {
      const stored = store.listMeasurements().find(record => record.mission === 'task-2369-unknown');
      assert.equal(stored?.pr_fix_rounds, undefined, 'an unknown count reads back as no value, not zero');
      assert.equal(stats.statsRowToMeasurement(unknown).pr_fix_rounds, undefined,
        'the port preserves unknown as undefined; its SQLite adapter binds that value as SQL NULL');
      assert.equal(stats.statsRowToMeasurement(known).pr_fix_rounds, 0, 'a known zero writes back as a genuine 0');

      // Rewriting the row read back from the store must not manufacture a zero.
      stats.upsertMeasurementRow(unknown, { configuration: resolveConfiguration(process.env), rootDir: root, store });
      const rewritten = store.listMeasurements().find(record => record.mission === 'task-2369-unknown');
      assert.equal(rewritten?.pr_fix_rounds, undefined, 'the round trip is stable — unknown stays unknown');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R5: stage writers leave prior integration observations in their owning scope', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');
  const root = createStatsRepo();
  const dbPath = path.join(root, 'parallix.db');
  const store = new SqliteMeasurementStore(dbPath);
  try {
    for (const slug of ['task-2369-nulls', 'task-2369-carry', 'task-2369-broken']) {
      writeTask(root, slug);
      await seedStoredMissionClassification(slug);
    }

    // [NULL, NULL] -> unknown.
    stats.recordActiveStats({ configuration: resolveConfiguration(process.env), slug: 'task-2369-nulls', rootDir: root, store, implementer: 'claude', date: '2026-08-04' });
    const nulls = stats.recordReviewStats({ configuration: resolveConfiguration(process.env), slug: 'task-2369-nulls', rootDir: root, store, reviewer: 'claude', implementer: 'claude', date: '2026-08-04' });
    assert.equal(nulls.row.pr_fix_rounds, undefined, '[NULL, NULL] stays unknown');

    // A prior integration observation must never become a stage observation.
    stats.recordActiveStats({ configuration: resolveConfiguration(process.env), slug: 'task-2369-carry', rootDir: root, store, implementer: 'claude', date: '2026-08-04' });
    stats.upsertMeasurementRow({ repo: stats.resolveStatsRepoName(root), mission: 'task-2369-carry', implementer: 'claude', classification: 'ai_sdlc', pr_fix_rounds: '2',  stage: 'default', date: '2026-08-04' }, { store });
    const carried = stats.recordReviewStats({ configuration: resolveConfiguration(process.env), slug: 'task-2369-carry', rootDir: root, store, reviewer: 'claude', implementer: 'claude', date: '2026-08-04' });
    assert.equal(carried.row.pr_fix_rounds, undefined, 'stage telemetry does not copy a prior review observation');


  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('R6: [0, 2, unknown, unknown] reports exactly two review-fix observations', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');
  const checkout = createPrimaryAndWorktree('task-2369-observations');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-task-2369-cohort-'));
  const dbPath = path.join(directory, 'parallix.db');
  const db = new SqliteDatabaseAdapter();
  const missions = [
    { slug: 'task-2369-a', rounds: '0' },
    { slug: 'task-2369-b', rounds: '2' },
    { slug: 'task-2369-c', rounds: undefined },
    { slug: 'task-2369-d', rounds: undefined },
  ];
  try {
    await db.open({ path: dbPath });
    await new SqliteMigrationRunner(db).applyPending(loadDefaultMigrations());
    const repo = repositoryId(path.basename(checkout.primary));
    const events = new SqliteBoardLaneEventRepository(db);
    const store = new SqliteMeasurementStore(dbPath);
    try {
      for (const mission of missions) {
        writeTask(checkout.primary, mission.slug);
        await seedStoredMissionClassification(mission.slug);
        stats.upsertMeasurementRow({ repo, mission: mission.slug, date: '2026-08-04',
          implementer: 'claude', classification: 'ai_sdlc', stage: 'default', pr_fix_rounds: mission.rounds,

        }, { store });
        await events.append(laneEvent({ repositoryId: repo, missionId: mission.slug, from: null, to: 'backlog', at: '2026-08-01T09:00:00.000Z' }));
        await events.append(laneEvent({ repositoryId: repo, missionId: mission.slug, from: 'integration', to: 'done', at: '2026-08-04T21:30:00.000Z' }));
      }
    } finally {
      store.close();
    }

    const metrics = await new ConcreteMetricsReadAdapter({
      laneEventRepo: events, usageRepo: new SqliteUsageRepository(db),
      repositoryId: repo, clock: () => '2026-08-05T10:00:00.000Z',
      cohortMetadata: async () => fixtureCohortMetadata(missions.map(mission => ({ repo, mission: mission.slug, implementer: 'claude', pr_fix_rounds: mission.rounds }))),
    }).buildMetrics(new Map(missions.map(mission => [missionId(mission.slug), 'done' as MissionStatus])));

    const cohort = metrics.cohorts?.cohorts.find(entry => entry.key === 'ai_sdlc');
    assert.equal(cohort?.n, 4, 'the completed population is all four missions');
    assert.equal(cohort?.observationCounts.reviewFixRounds, 2, 'only the two known counts are observations');
  } finally {
    await db.close();
    checkout.cleanup();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// --- Part H: stats-surface agreement ---------------------------------------

// Removing the premature completion path must not break the correct post-landed
// reporting path. The integration-time report (recordIntegrationStats) and
// `px stats` both render through `renderWeeklyStatsReport` over the mission-flow
// population that `ConcreteMetricsReadAdapter` also feeds to BoardMetrics, so
// all three must observe the same newly completed missions.
test('the integration-time report, px stats, and BoardMetrics agree on the completed population', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');
  const checkout = createPrimaryAndWorktree('task-2369-agreement');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-task-2369-agreement-'));
  const dbPath = path.join(directory, 'parallix.db');
  const db = new SqliteDatabaseAdapter();
  try {
    await db.open({ path: dbPath });
    await new SqliteMigrationRunner(db).applyPending(loadDefaultMigrations());
    const repo = repositoryId(path.basename(checkout.primary));
    const events = new SqliteBoardLaneEventRepository(db);
    const store = new SqliteMeasurementStore(dbPath);
    try {
      for (const [slug, completed] of [['task-2369-landed', true], ['task-2369-open', false]] as const) {
        writeTask(checkout.primary, slug);
        await seedStoredMissionClassification(slug);
        stats.recordActiveStats({ configuration: resolveConfiguration(process.env), slug, rootDir: checkout.primary, store, implementer: 'claude', date: '2026-08-04' });
        await events.append(laneEvent({ repositoryId: repo, missionId: slug, from: null, to: 'backlog', at: '2026-08-01T09:00:00.000Z' }));
        if (completed) {
          await events.append(laneEvent({ repositoryId: repo, missionId: slug, from: 'integration', to: 'done', at: '2026-08-04T21:30:00.000Z' }));
        }
      }
    } finally {
      store.close();
    }

    const adapter = new ConcreteMetricsReadAdapter({
      laneEventRepo: events, usageRepo: new SqliteUsageRepository(db),
      repositoryId: repo, clock: () => '2026-08-05T10:00:00.000Z',
    });
    const outcomes = await adapter.readOutcomes();
    const metrics = await adapter.buildMetrics(new Map([
      [missionId('task-2369-landed'), 'done' as MissionStatus],
      [missionId('task-2369-open'), 'integration' as MissionStatus],
    ]));
    const report = stats.renderWeeklyStatsReport(stats.loadMeasurementRows({ configuration: resolveConfiguration(process.env), dbPath }).rows, {
      today: '2026-08-05',
      missionFlow: outcomes.map(outcome => ({ repo: String(repo), mission: outcome.missionId, closedAt: outcome.closedAt, labels: outcome.labels })),
    });

    assert.deepEqual(outcomes.map(outcome => String(outcome.missionId)), ['task-2369-landed'], 'lifecycle owns the population');
    assert.equal(metrics.decisionWindow?.current.completedMissions, 1, 'BoardMetrics sees exactly the landed mission');
    assert.match(report, /# completed missions[\s\S]*\n1\s/, 'the report sees the same one completed mission');
  } finally {
    await db.close();
    checkout.cleanup();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// --- R7 --------------------------------------------------------------------

test('R7: telemetry cannot decide Mission completion', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');

  // No contemporary StatsRow column can express completion.
  for (const forbidden of ['closed', 'completed', 'is_final', 'is_closed']) {
    assert.ok(!stats.STATS_HEADERS.includes(forbidden), `${forbidden} must not be a live StatsRow column`);
  }

  const rows = [{
    date: '2026-08-04', repo: 'parallix', mission: 'task-2369-telemetry', classification: 'ai_sdlc',
    implementer: 'claude', pr_fix_rounds: '1', stage: 'default', closed: 'yes', completed: 'yes',
  }];
  const window = { start: new Date('2026-07-29T00:00:00Z'), end: new Date('2026-08-05T00:00:00Z') };

  // Lifecycle supplies the completed population; a final-looking row supplies none.
  const { summarizeCompletedMissionWindow } = await import('../../../src/application/services/statistics-service.js');
  assert.equal(summarizeCompletedMissionWindow(rows, window, new Set()).missions.length, 0);
  assert.equal(
    summarizeCompletedMissionWindow(rows, window, new Set(['parallix::task-2369-telemetry'])).missions.length,
    1,
    'only the lifecycle key admits the mission to the completed population',
  );
});

// --- R8 --------------------------------------------------------------------

// The full identity regression (worktree + product.name mismatch joining the
// authoritative Mission) lives in test/task-2363-repository-identity.test.ts.
// This keeps the TASK-2369 set self-contained on the write-side invariant.
test('R8: new telemetry writes use the canonical repository id, not product.name', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');
  const identity = await import('../../../src/adapters/git/repository-identity.js');
  const checkout = createPrimaryAndWorktree('task-2369-canonical');
  try {
    for (const root of [checkout.primary, checkout.worktree]) {
      fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ product: { name: 'a-different-display-name' } }));
    }
    assert.equal(stats.resolveStatsRepoName(checkout.worktree), identity.resolveCanonicalRepositoryId(checkout.primary));
    assert.notEqual(stats.resolveStatsRepoName(checkout.worktree), 'a-different-display-name');
  } finally {
    checkout.cleanup();
  }
});

test('R5/R6: Agent Performance follows completed Missions, not telemetry dates', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');
  const rows = [
    { repo: 'parallix', mission: 'task-2371-a', date: '2026-08-04', classification: 'ai_sdlc', implementer: 'terra', stage: 'execute', pr_fix_rounds: '2' },
    { repo: 'parallix', mission: 'task-2371-a', date: '2026-08-05', classification: 'ai_sdlc', implementer: 'terra', stage: 'review', pr_fix_rounds: '2' },
    { repo: 'parallix', mission: 'task-2371-b', date: '2026-08-02', classification: 'ai_sdlc', implementer: 'terra', stage: 'execute', pr_fix_rounds: '0' },
    { repo: 'parallix', mission: 'task-2371-b', date: '2026-08-08', classification: 'ai_sdlc', implementer: 'terra', stage: 'default', pr_fix_rounds: '0' },
  ];
  const current = { start: new Date('2026-08-06T00:00:00Z'), end: new Date('2026-08-12T00:00:00Z') };
  const previous = { start: new Date('2026-07-30T00:00:00Z'), end: new Date('2026-08-05T00:00:00Z') };

  const currentPerformance = stats.summarizeAgentWindow(rows, current, { completedMissionKeys: new Set(['parallix::task-2371-a']), completedMissionOwners: new Map([['parallix::task-2371-a', 'codex']]) });
  const previousPerformance = stats.summarizeAgentWindow(rows, previous, { completedMissionKeys: new Set(['parallix::task-2371-b']), completedMissionOwners: new Map([['parallix::task-2371-b', 'codex']]) });

  assert.deepEqual(currentPerformance.map(row => row.missions), [1], 'A completed Aug 10 belongs to current despite Aug 4/5 telemetry');
  assert.deepEqual(previousPerformance.map(row => row.missions), [1], 'B completed Aug 4 belongs to previous despite Aug 8 closeout telemetry');
  assert.deepEqual(stats.summarizeAgentStageSpend(rows, current).map(row => row.actor), ['terra'], 'spend remains intentionally telemetry-date windowed');
});

test('R7/R8: unmeasured missions stay out of the average and known zero stays zero (TASK-2832)', async () => {
  const stats = await import('../../../src/adapters/cli/commands/stats.js');
  const window = { start: new Date('2026-08-06T00:00:00Z'), end: new Date('2026-08-12T00:00:00Z') };
  const rows = [
    { repo: 'parallix', mission: 'task-2371-zero', date: '2026-08-10', classification: 'ai_sdlc', implementer: 'terra', stage: 'default', pr_fix_rounds: '0'},
    { repo: 'parallix', mission: 'task-2371-two', date: '2026-08-10', classification: 'ai_sdlc', implementer: 'terra', stage: 'default', pr_fix_rounds: '2'},
    { repo: 'parallix', mission: 'task-2371-unknown-a', date: '2026-08-10', classification: 'ai_sdlc', implementer: 'terra', stage: 'default' },
    { repo: 'parallix', mission: 'task-2371-unknown-b', date: '2026-08-10', classification: 'ai_sdlc', implementer: 'terra', stage: 'default' },
  ];
  const keys = new Set(rows.map(row => `${row.repo}::${row.mission}`));
  const modelled = rows.map(row => ({ ...row, model: 'terra-1' }));
  const owners = new Map([...keys].map(key => [key, 'terra'] as const));
  const [summary] = stats.summarizeAgentWindow(modelled, window, { completedMissionKeys: keys, completedMissionOwners: owners,
    reviewObservations: new Map(fixtureReviewObservations(rows)) });
  assert.deepEqual(summary, { model: 'terra-1', missions: 4, measuredMissions: 2, reimplementationRounds: 2, incomplete: false });
  const unavailable = stats.summarizeAgentWindow(modelled.slice(2), window, { completedMissionKeys: new Set(['parallix::task-2371-unknown-a', 'parallix::task-2371-unknown-b']),
    completedMissionOwners: owners });
  assert.deepEqual(unavailable.map(row => [row.reimplementationRounds, row.incomplete]), [[0, false]]);
});


for (const graphify of ['success', 'missing-graph', 'missing-command', 'probe-failure', 'probe-exit', 'update-error', 'update-exit'] as const) {
  test(`integration closes after Graphify ${graphify} on an isolated feature base (TASK-2725)`, async () => {
    const result = await runIntegrate({ taskStatus: 'approved', missionStatus: 'integration', graphify });
    assert.equal(result.error, undefined);
    assert.equal(result.exitCode, 0);
    assert.equal(result.mission.status, 'done');
    assert.ok(result.mission.closedAt);
    assert.equal(doneEvents(result.store).length, 1);
    assert.deepEqual(result.order, ['landed', 'completed', 'stats', 'graphify']);
    const primaryRoot = path.dirname(result.baseRoot);
    assert.equal(result.graphs[0], JSON.stringify({ worktree: primaryRoot }));
    assert.equal(result.graphs[2], JSON.stringify({ worktree: path.join(primaryRoot, 'mission') }));
    if (graphify === 'missing-graph') {
      assert.deepEqual(result.graphCalls, []);
      assert.equal(result.baseGraphDirExists, false);
      assert.equal(result.graphs[1], 'absent');
    } else if (graphify === 'success' || graphify.startsWith('update-')) {
      assert.deepEqual(result.graphCalls, [
        { command: '/resolved/graphify', args: ['--help'], cwd: undefined },
        { command: '/resolved/graphify', args: ['update', '.'], cwd: result.baseRoot },
      ]);
      assert.equal(result.graphs[1] === 'updated base', graphify === 'success');
    } else {
      assert.ok(result.graphCalls.every(call => call.args.join(' ') === '--help'));
    }
  });
}
