import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { missionId } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { missionRunsDir, preserveWorktreeRunHistory, type openRunCapture } from '../../../src/adapters/filesystem/run-history-store.js';
import { resolveCanonicalRepositoryId } from '../../../src/adapters/git/repository-identity.js';
import { retainedFlowRunRecords } from '../../../src/composition/verification-statistics.js';
import { observedFlowMissions } from '../../../src/application/projections/flow-mission-facts.js';
import { attributeRunRecord } from '../../../src/application/mission-terminal-compat.js';
import { MAX_RUNS_PER_MISSION, type RunRecord } from '../../../src/application/run-history-types.js';
import type { MissionTerminalCapability } from '../../../src/application/ports/mission-terminal.js';
import type { OperationalHistoryEntry, OperationalHistoryRepository } from '../../../src/application/ports/operation-history.js';
import { FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT, FLOW_LAUNCH_MODEL_EVENT, FLOW_LAUNCH_PREPARED_EVENT, createRunLaunch, launchEvent, type RunLaunch } from '../../../src/application/run-launch-history.js';

interface Fixtures {
  open(_checkout: string, _options?: Partial<Parameters<typeof openRunCapture>[0]>, _mission?: string): ReturnType<typeof openRunCapture>;
  service(_repository: string, _options?: { repositoryKey?: string; worktree?: string }): MissionTerminalCapability;
}

const legacyAt = '2026-11-01T10:00:00.000Z';
const currentAt = '2026-11-03T10:00:00.000Z';
const recordPath = (dir: string) => path.join(dir, 'run.json');
const writeRecord = (dir: string, record: object) => fs.writeFileSync(recordPath(dir), JSON.stringify(record));
const directories = (dir: string) => fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory());
const legacyCoordinatorId = (i: number) => `workflow-00000000-0000-4000-8000-${String(i).padStart(12, '0')}`;

function seedCoordinators(dir: string, template: RunRecord, from: number, to: number) {
  for (let i = from; i < to; i += 1) {
    const runId = legacyCoordinatorId(i);
    const target = path.join(dir, runId);
    fs.mkdirSync(target, { recursive: true });
    writeRecord(target, { ...template, runId, sourceId: runId, captureKind: 'coordinator' });
  }
}

export function launchIdentityCases({ open, service }: Fixtures): void {
  function fixture(worktree?: string) {
    const repository = mkdtemp('px-launch-');
    const repoId = worktree ? resolveCanonicalRepositoryId(repository) : repositoryId('abc123');
    const rows: OperationalHistoryEntry[] = [];
    const history: OperationalHistoryRepository = {
      async findAll() { return rows; },
      async findByType(type) { return rows.filter(row => row.eventType === type); },
      async earliestCreatedAtForTypes(types) {
        return rows.filter(row => types.includes(row.eventType)).map(row => row.createdAt)
          .sort((left, right) => left.localeCompare(right))[0] ?? null;
      },
      async findByTypeForMission() { return []; },
      async append(row) { rows.push(row); },
      async clear() { rows.length = 0; },
    };
    const terminal = (withWorktree = true) => service(repository, { repositoryKey: repoId, worktree: withWorktree ? worktree : undefined });
    function capture(options: Partial<Parameters<typeof openRunCapture>[0]> = {}, mission = 'task-9') {
      const identity = { missionId: missionId(mission), repositoryId: repoId, role: 'execute', family: agentFamily('codex'), attempt: 1 };
      return open(repository, { identity, now: () => new Date(currentAt), ...options }, mission);
    }
    function publish(record: RunRecord, model = record.configuredModel ?? null) {
      const launch: RunLaunch = { repositoryId: repoId, missionId: missionId(record.missionId), runId: record.runId,
        sourceId: record.runId, role: record.role, family: agentFamily('codex'), attempt: record.attempt!,
        startedAt: record.startedAt, operationId: record.operationId ?? null, operationGeneration: record.operationGeneration ?? null, model };
      rows.push(launchEvent(FLOW_LAUNCH_EVENT, launch, launch.startedAt));
      return launch;
    }
    async function flow(missions: readonly string[] = ['task-9'], withWorktree = true, historical = false) {
      const lifecycle = [...new Set(missions.map(id => id.toLowerCase()))].flatMap(missionId => [
        ...(historical ? [{ repositoryId: repoId, missionId, fromStatus: null, toStatus: 'active',
          occurredAt: legacyAt, trigger: 'admit', agent: 'codex', idempotencyKey: `start-${missionId}` }] : []),
        { repositoryId: repoId, missionId, fromStatus: 'integration', toStatus: 'done',
          occurredAt: currentAt, trigger: 'land', agent: 'codex', idempotencyKey: `done-${missionId}` },
      ] as const);
      const operations = [] as const;
      const flowLaunchHistory = await retainedFlowRunRecords(terminal(withWorktree), new Set(missions), history, repoId, operations, lifecycle);
      return observedFlowMissions({ repositoryId: repoId, lifecycle, operations, flowLaunchHistory }, null, [], [])
        .map(fact => [fact.actualAgentLaunches, fact.agentLaunchesLowerBound, fact.agentLaunches.map(launch => launch.model).sort()]);
    }
    return { repository, repoId, terminal, capture, publish, flow, history, runsDir: missionRunsDir(repository, 'task-9') };
  }
  const done = (run: ReturnType<typeof openRunCapture>) => run.finish({ exitCode: 0, signal: null });

  // DB purity (px-0103.02 criterion 5): the production launch record carries the configured logical
  // model and never a replica or GPU identity field, so statistics and run history stay schema-identical.
  test('RunLaunch carries no replica or GPU identity fields (px-0103.02)', () => {
    const launch = createRunLaunch({ repositoryId: repositoryId('abc123'), missionId: missionId('task-9') }, {
      runId: 'execute-codex-a1-1', sourceId: 'execute-codex-a1-1', family: agentFamily('codex'),
      role: 'execute', attempt: 1, startedAt: currentAt, operationId: null, operationGeneration: null,
      model: 'logical-model',
    });
    assert.ok(launch !== null, 'createRunLaunch must accept a clean logical-model observation');
    const keys = Object.keys(launch);
    assert.ok(!keys.some(k => /replica|gpu|serving/i.test(k)), 'RunLaunch must not carry replica/GPU/serving fields');
    assert.equal(launch.model, 'logical-model');
  });

  test('age and count rotation keep recorded identity, model and retries exactly once (px-0068.05)', async () => {
    const { capture, flow, publish, runsDir, history, repoId, terminal } = fixture();
    const aged = capture({ configuredModel: 'configured', operationGeneration: 2 });
    aged.correlateOperation('original-operation');
    const original = publish(done(aged));
    fs.utimesSync(aged.dir, new Date(0), new Date(0));
    const retry = capture({ configuredModel: 'retry' });
    publish(done(retry));
    assert.equal(fs.existsSync(aged.dir), false);
    const template = done(capture({ captureKind: 'coordinator' }));
    seedCoordinators(runsDir, template, 0, MAX_RUNS_PER_MISSION - 2);
    const older = new Date(Date.now() - 3_600_000);
    fs.utimesSync(retry.dir, older, older);
    publish(done(capture({ configuredModel: 'retained' })));
    assert.equal(fs.existsSync(retry.dir), false);
    assert.equal(directories(runsDir).length, MAX_RUNS_PER_MISSION);
    assert.deepEqual(await flow(), [[3, false, ['configured', 'retained', 'retry']]]);
    const read = await retainedFlowRunRecords(terminal(), new Set(['task-9']), history, repoId, [], []);
    assert.deepEqual(read.get('task-9')?.launches.find(row => row.runId === aged.runId), original);
    assert.deepEqual([original.operationId, original.operationGeneration, original.sourceId], ['original-operation', 2, aged.runId]);
  });

  test('a legacy cap yields a lower bound with verified models and stays incomplete after retirement (px-0068.05)', async () => {
    const { capture, flow, publish, runsDir } = fixture();
    const old = capture({ configuredModel: 'legacy-model', now: () => new Date(legacyAt) });
    const template = done(old);
    seedCoordinators(runsDir, template, 0, MAX_RUNS_PER_MISSION - 1);
    assert.deepEqual(await flow(), [[1, true, ['legacy-model']]]);
    fs.utimesSync(old.dir, new Date(0), new Date(0));
    done(capture({ captureKind: 'coordinator' }));
    assert.equal(fs.existsSync(old.dir), false);
    assert.deepEqual(await flow(['task-9'], true, true), [[null, true, []]]);
    publish(done(capture({ configuredModel: 'verified' })));
    assert.deepEqual(await flow(['task-9'], true, true), [[1, true, ['verified']]]);
  });

  test('a below-cap legacy transcript bounds coverage even without old workflow rows (px-0068.05)', async () => {
    const { capture, flow } = fixture();
    done(capture({ configuredModel: 'legacy-model', now: () => new Date(legacyAt) }));
    assert.deepEqual(await flow(), [[1, true, ['legacy-model']]]);
  });

  test('the earliest launch or gap bounds legacy reads across repositories (px-0068.05)', async () => {
    const { capture, flow, history, publish } = fixture();
    done(capture({ configuredModel: 'legacy', now: () => new Date(legacyAt) }));
    assert.deepEqual(await flow(), [[1, true, ['legacy']]], 'without events the history predates recording');
    const gapAt = '2026-11-02T00:00:00.000Z';
    done(capture({ configuredModel: 'transcript-only', now: () => new Date(gapAt) }));
    publish(done(capture({ configuredModel: 'event-model' })));
    await history.append(launchEvent(FLOW_LAUNCH_GAP_EVENT, { repositoryId: repositoryId('other'), missionId: missionId('task-10') }, gapAt));
    assert.deepEqual(await flow(), [[2, true, ['event-model', 'legacy']]]);
  });

  test('an unavailable boundary keeps only durable launch observations (px-0068.05)', async () => {
    const { capture, history, publish, repoId, terminal } = fixture();
    done(capture({ configuredModel: 'legacy', now: () => new Date(legacyAt) }));
    const stored = publish(done(capture({ configuredModel: 'durable' })));
    const read = await retainedFlowRunRecords(terminal(), new Set(['task-9']),
      { ...history, earliestCreatedAtForTypes: undefined }, repoId, [], []);
    assert.deepEqual(read.get('task-9'), { launches: [stored], incomplete: true });
  });

  test('an abandoned preparation does not establish a recording boundary across repositories (px-0097.07 F30)', async () => {
    const { capture, flow, history } = fixture();
    const foreign = { repositoryId: repositoryId('other'), missionId: missionId('task-10') };
    await history.append(launchEvent(FLOW_LAUNCH_PREPARED_EVENT, { ...foreign, runId: 'execute-pi-a1-abandoned' }, legacyAt));
    done(capture({ configuredModel: 'legacy', now: () => new Date('2026-11-02T00:00:00.000Z') }));
    assert.deepEqual(await flow(), [[1, true, ['legacy']]]);
    assert.deepEqual(await flow(['task-11']), [[null, true, []]]);

    await history.append(launchEvent(FLOW_LAUNCH_GAP_EVENT, foreign, currentAt));
    assert.deepEqual(await flow(), [[1, true, ['legacy']]]);
    assert.deepEqual(await flow(['task-11']), [[0, false, []]]);
  });

  test('foreign Missions leave FLOW coverage intact and unresolved ownership bounds it (px-0068.05)', async () => {
    const { capture, flow, publish } = fixture();
    publish(done(capture({ configuredModel: 'durable' })));
    const stray = capture({ configuredModel: 'stray' });
    const record = done(stray);
    writeRecord(stray.dir, { ...record, missionId: 'task-10' });
    assert.deepEqual(await flow(), [[1, false, ['durable']]]);
    writeRecord(stray.dir, { ...record, missionId: undefined });
    assert.deepEqual(await flow(), [[1, true, ['durable']]]);
  });

  test('legacy terminal attribution accepts matching absent repository keys (px-0068.05)', () => {
    const scope = { repositoryId: repositoryId('abc123'), missionId: missionId('task-9') };
    assert.deepEqual(attributeRunRecord(scope, { missionId: scope.missionId }, { legacy: true }),
      { kind: 'attributed', legacy: true });
  });

  test('worktree cleanup preserves transcripts independently of recorded launches and never replays legacy rows (px-0068.05)', async () => {
    const worktree = mkdtemp('px-launch-worktree-');
    const { repository, repoId, flow, publish, history } = fixture(worktree);
    const mission = 'task-9.2';
    const old = open(worktree, { configuredModel: 'legacy-model', now: () => new Date(legacyAt) }, mission);
    writeRecord(old.dir, { ...done(old), repositoryId: undefined, repositoryKey: repoId, missionId: 'task-9_2' });
    const fresh = open(worktree, { configuredModel: 'durable', now: () => new Date(currentAt) }, mission);
    writeRecord(fresh.dir, { ...done(fresh), repositoryId: repoId });
    const current = JSON.parse(fs.readFileSync(recordPath(fresh.dir), 'utf8')) as RunRecord;
    publish(current);
    const foreign = open(worktree, { configuredModel: 'foreign-model' }, mission);
    writeRecord(foreign.dir, { ...done(foreign), repositoryId: 'other' });
    fs.renameSync(missionRunsDir(worktree, mission), missionRunsDir(worktree, 'task-9_2'));
    assert.deepEqual(await flow([mission], true, true), [[2, true, ['durable', 'legacy-model']]]);
    assert.deepEqual(new Set(preserveWorktreeRunHistory(worktree, repository, { repositoryKey: repoId, missionId: mission })),
      new Set([fresh.runId, old.runId]));
    fs.rmSync(worktree, { recursive: true });
    fs.rmSync(path.join(missionRunsDir(repository, mission), fresh.runId), { recursive: true });
    assert.deepEqual(await flow([mission], false, true), [[2, true, ['durable', 'legacy-model']]]);
    assert.equal((await history.findByType(FLOW_LAUNCH_EVENT)).length, 1);
  });

  test('new transcripts cannot supply launch or model facts, even if the operational event is missing (px-0068.05)', async () => {
    const { capture, flow, publish, history, repoId } = fixture();
    const ghost = capture({ configuredModel: 'transcript-only' });
    done(ghost);
    const real = capture({ configuredModel: 'transcript-model' });
    const recorded = publish(done(real), null);
    assert.deepEqual(await flow(), [[1, true, [null]]]);
    await history.append(launchEvent(FLOW_LAUNCH_MODEL_EVENT, { ...recorded, model: 'observed' }, currentAt));
    await history.append(launchEvent(FLOW_LAUNCH_GAP_EVENT, { repositoryId: repoId, missionId: missionId('task-9') }, currentAt));
    fs.rmSync(ghost.dir, { recursive: true });
    assert.deepEqual(await flow(), [[1, true, ['observed']]]);
  });

  test('one run ID remains distinct across Missions and rejects a foreign replacement (px-0068.05)', async () => {
    const { capture, flow, publish } = fixture();
    const runId = 'execute-codex-a1-same';
    const first = capture({ runId, configuredModel: 'first' });
    const recorded = done(first);
    publish(recorded);
    writeRecord(first.dir, { ...recorded, repositoryId: 'foreign', configuredModel: 'foreign-model' });
    publish(done(capture({ runId, configuredModel: 'second' }, 'task-10')));
    assert.deepEqual(await flow(['task-9', 'task-10', 'TASK-10']), [[1, false, ['first']], [1, false, ['second']]]);
  });
}
