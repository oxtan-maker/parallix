import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

import { composeBoardProjection, createRepositoryMissionCatalog } from '../../../../src/composition/board-projection.js';
import { BoardProjectionBuilder, type BoardProjectionOptions } from '../../../../src/application/projections/board-readers.js';
import { findBoardMission } from '../../../../src/application/projections/board.js';
import { ConcreteMissionReadAdapter } from '../../../../src/adapters/backlog/concrete-mission-read-adapter.js';
import { ConcreteReviewReadAdapter } from '../../../../src/adapters/backlog/concrete-review-read-adapter.js';
import { ConcreteAgentReadAdapter } from '../../../../src/adapters/backlog/concrete-agent-read-adapter.js';
import { ConcreteOperationLogReadAdapter } from '../../../../src/adapters/backlog/concrete-operation-log-read-adapter.js';
import { ConcreteGitReadAdapter } from '../../../../src/adapters/backlog/concrete-git-read-adapter.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { missionId, missionLabels } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import type {
  AgentBlockEntry, AgentBlocklistRepository,
} from '../../../../src/application/ports/agent-blocklist.js';
import type { BoardLaneEventRepository, OperationalHistoryRepository } from '../../../../src/application/ports/operation-history.js';
import type { UsageRepository } from '../../../../src/application/ports/mission-measurements.js';
import type { MissionStore } from '../../../../src/application/domain-ports.js';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import type { Mission } from '../../../../src/domain/mission.js';
import type { OperationalHistoryEntry, BoardLaneEventEntry, ReboundRepairHistoryEntry } from '../../../../src/application/ports/operation-history.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { fixtureMission, requestedChangesReview } from '../../../fixtures/mission-builders.js';
import { applyImplementerCommand, changeRevision, reviewFindingId } from '../../../../src/domain/review.js';
import { emptyMetrics } from '../../../fixtures/board-projection.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * px-0088.06: a persisted Mission aggregate. Board composition reads recorded
 * Missions from the store; only uningested Backlog inputs come from Markdown,
 * so lifecycle scenarios record their fixture here.
 */
function persistedMissionStore(missions: readonly Mission[]): MissionStore {
  return {
    load: async id => {
      const mission = missions.find(candidate => candidate.id === id);
      return mission ? { kind: 'found' as const, mission, version: missionVersion(1) } : { kind: 'missing' as const };
    },
    save: async () => missionVersion(1),
    loadByRepository: async () => missions,
  };
}

function taskMd(frontmatter: Record<string, string>): string {
  const lines = Object.entries(frontmatter).map(([key, val]) => `${key}: ${val}`);
  return `---\n${lines.join('\n')}\n---\n\n# Task content\n`;
}

function createTempBacklog(files: Record<string, string>): string {
  const tmp = registeredMkdtemp('px-board-test-');
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(tmp, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return tmp;
}

class MockBlocklistRepo implements AgentBlocklistRepository {
  constructor(readonly entries: readonly AgentBlockEntry[] = []) {}
  async findAll() { return this.entries; }
  async findByAgent() { return undefined; }
  async save() {}
  async deleteByAgent() {}
  async clear() {}
}

class MockHistoryRepo implements OperationalHistoryRepository {
  constructor(readonly entries: readonly OperationalHistoryEntry[] = []) {}
  async findAll() { return this.entries; }
  async findByTypes(types: readonly string[]) { return this.entries.filter(row => types.includes(row.eventType)); }
  async findByType(type: string) { return this.entries.filter(row => row.eventType === type); }
  async findByTypeForMission(type: string, id: string) { return this.entries.filter(row => row.eventType === type
    && (JSON.parse(row.eventData) as { missionId?: unknown }).missionId === id); }
  async append() {}
  async clear() {}
}

class ScopedActionHistoryRepo extends MockHistoryRepo {
  readonly scopedReads: { types: readonly string[]; missionIds: readonly string[]; repositoryId: string }[] = [];
  async findByTypesForMissions(types: readonly string[], missionIds: readonly string[], repositoryId: string) {
    this.scopedReads.push({ types, missionIds, repositoryId });
    return this.entries.filter(row => {
      if (!types.includes(row.eventType)) { return false; }
      const data = JSON.parse(row.eventData) as { missionId?: unknown; repositoryId?: unknown };
      return missionIds.includes(String(data.missionId ?? ''))
        && (data.repositoryId === undefined || data.repositoryId === null || data.repositoryId === repositoryId);
    });
  }
}

/**
 * Records what the board's analytical read session asks of operational history,
 * so a retained repair transcript cannot cross the boundary unnoticed
 * (TASK-2854.02).
 */
class RecordingHistoryRepo implements OperationalHistoryRepository {
  readonly analyticalTypeReads: string[][] = [];
  readonly missionScopedReads: string[][] = [];
  analyticalBytes = 0;
  compactRepairReads = 0;
  readonly findReboundRepairs?: () => Promise<readonly ReboundRepairHistoryEntry[]>;
  constructor(readonly entries: readonly OperationalHistoryEntry[] = [],
    compactRepairs?: readonly ReboundRepairHistoryEntry[]) {
    if (compactRepairs) {
      this.findReboundRepairs = () => { this.compactRepairReads += 1; return Promise.resolve(compactRepairs); };
    }
  }
  async findAll() { return this.entries; }
  async findByTypes(types: readonly string[]) {
    this.analyticalTypeReads.push([...types]);
    const rows = this.entries.filter(row => types.includes(row.eventType));
    this.analyticalBytes += rows.reduce((sum, row) => sum + row.eventData.length, 0);
    return rows;
  }
  async findByType(type: string) { return this.entries.filter(row => row.eventType === type); }
  async findByTypeForMission(type: string, id: string) {
    this.missionScopedReads.push([type, id]);
    return this.entries.filter(row => row.eventType === type
      && (JSON.parse(row.eventData) as { missionId?: unknown }).missionId === id);
  }
  async append() {}
  async clear() {}
}

class MockLaneEventRepo implements BoardLaneEventRepository {
  constructor(readonly entries: readonly BoardLaneEventEntry[] = []) {}
  async findAll() { return this.entries; }
  async findByMissionId(id: string) { return this.entries.filter(row => row.missionId === id); }
  async findByRepositoryId(id: string) { return this.entries.filter(row => row.repositoryId === id); }
  async append() { return true; }
  async clear() {}
}

class MockUsageRepo implements UsageRepository {
  async findAll() { return []; }
  async findWhere() { return []; }
  async save() {}
  async saveAll() {}
  async clear() {}
}

// ---------------------------------------------------------------------------
// BoardProjectionBuilder wiring tests
// ---------------------------------------------------------------------------

test('historical-only rebuild prepares its read scope and forwards adapter inputs (PX-0094)', async t => {
  const states = new Map([[missionId('task-1001'), 'active' as const]]);
  const options = { signal: new AbortController().signal };
  const prepareReads = t.mock.fn();
  const buildMetrics = t.mock.fn(async () => {
    assert.deepEqual(prepareReads.mock.calls.map(call => call.arguments), [['historical']]);
    return emptyMetrics;
  });
  const unexpectedRead = () => assert.fail('historical reconstruction only needs the metrics adapter');
  const builder = (config?: BoardProjectionOptions) => new BoardProjectionBuilder(
    { loadAllMissions: unexpectedRead, loadMission: unexpectedRead, getSourceFacts: unexpectedRead },
    { loadReviews: unexpectedRead },
    { observeGate: unexpectedRead },
    { loadAgentAvailability: unexpectedRead, loadAssignedAgent: unexpectedRead },
    { loadRepositoryId: unexpectedRead, loadHeadCommit: unexpectedRead },
    { loadOperationLog: unexpectedRead },
    config,
  );

  await assert.rejects(builder().rebuildHistoricalMetrics(states), /Historical analytics are not configured/);
  const configured = builder({ prepareReads, metricsAdapter: { buildMetrics } });
  assert.equal(await configured.rebuildHistoricalMetrics(states, [], options), emptyMetrics);
  assert.deepEqual(buildMetrics.mock.calls.map(call => call.arguments), [[states, [], options]]);
});

test('BoardProjectionBuilder is wired in composition root over all six concrete adapters', () => {
  const tmp = createTempBacklog({});
  try {
    const builder = composeBoardProjection({
      rootDir: tmp,
      missionStore: persistedMissionStore([fixtureMission('task-1001', { status: 'refined', assignee: agentFamily('codex'), title: 'Test Mission' })]),
      repositoryId: repositoryId('test-repo'),
      blocklistRepo: new MockBlocklistRepo(),
      historyRepo: new MockHistoryRepo(),
      laneEventRepo: new MockLaneEventRepo(),
      usageRepo: new MockUsageRepo(),
      knownAgentFamilies: [agentFamily('codex'), agentFamily('claude')],
    }).builder;

    assert.ok(builder instanceof BoardProjectionBuilder);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Board availability follows effective route and family scope across refreshes (px-0097.04)', async (t) => {
  const route = { provider: 'fixture-provider', model: 'models/fixture' };
  const rootDir = createTempBacklog({
    'workflow.config.json': JSON.stringify({ adapters: { agents: { models: { opencode: `${route.provider}/${route.model}` } } } }),
  });
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const entries: AgentBlockEntry[] = [
    { agent: 'opencode', blocked: true, until: new Date(Date.now() + 60_000).toISOString(), reason: 'route quota', route },
    { agent: 'opencode', blocked: true, reason: 'sibling overload', route: { ...route, provider: 'sibling' } },
    { agent: 'opencode', blocked: true, reason: 'legacy family quota' },
  ];
  let familyOverride: boolean | undefined;
  let routeOverride: boolean | undefined;
  const { builder } = composeBoardProjection({
    rootDir, missionStore: null, repositoryId: repositoryId('test-repo'), blocklistRepo: new MockBlocklistRepo(entries),
    historyRepo: new MockHistoryRepo(), laneEventRepo: new MockLaneEventRepo(), usageRepo: new MockUsageRepo(),
    knownAgentFamilies: [agentFamily('opencode')], launcherProbe: () => ({ available: true, detail: null }),
    gitFn: () => ({ status: 0, stdout: '', stderr: '' }), detectRunningSessions: () => [],
    readAgentConfig: () => ({
      blocklist: { opencode: familyOverride },
      routeBlocklist: routeOverride === undefined ? [] : [{ agent: 'opencode', ...route, blocked: routeOverride }],
    }),
  });
  const availability = async () => (await builder.build()).metrics.agentAvailability[0];
  const family = await availability();
  assert.equal(family.blockedForMs, Infinity);
  assert.equal(family.reason, 'legacy family quota');
  assert.equal(family.blockRoute, undefined);
  assert.equal(family.runtimeBlocked, true);

  familyOverride = false;
  const exact = await availability();
  assert.ok(exact.blockedForMs > 0 && exact.blockedForMs <= 60_000);
  assert.equal(exact.reason, 'route quota');
  assert.deepEqual(exact.blockRoute, route);
  assert.equal(exact.runtimeBlocked, true);

  routeOverride = true;
  const local = await availability();
  assert.equal(local.blockedForMs, Infinity);
  assert.deepEqual(local.blockRoute, route);
  assert.equal(local.runtimeBlocked, undefined);

  routeOverride = false;
  const unblocked = await availability();
  assert.equal(unblocked.available, true);
  assert.equal(unblocked.blockRoute, undefined);
  assert.equal(unblocked.runtimeBlocked, undefined);
});

test('board without Mission authority shows only uningested inputs', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-2000 - input.md': taskMd({ id: 'TASK-2000', title: 'Input', status: 'backlog' }),
    'backlog/tasks/task-2001 - active mission.md': taskMd({
      id: 'TASK-2001',
      status: 'active',
      assignee: 'codex',
      title: 'Active Mission',
    }),
    'backlog/completed/task-2002 - done mission.md': taskMd({
      id: 'TASK-2002',
      status: 'done',
      assignee: 'codex',
      title: 'Done Mission',
      closedAt: '2026-07-01T00:00:00Z',
    }),
  });
  try {
    const builder = composeBoardProjection({
      rootDir: tmp,
      missionStore: null,
      repositoryId: repositoryId('test-repo'),
      blocklistRepo: new MockBlocklistRepo(),
      historyRepo: new MockHistoryRepo(),
      laneEventRepo: new MockLaneEventRepo(),
      usageRepo: new MockUsageRepo(),
      knownAgentFamilies: [agentFamily('codex')],
    }).builder;

    const projection = await builder.build();

    // Active/completed Markdown cannot reconstruct Mission lifecycle or evidence.
    const totalCards = projection.stages.reduce((sum, stage) => sum + stage.count, 0);
    assert.equal(totalCards, 1);
    assert.equal(projection.stages.flatMap(stage => stage.cards)[0].id, missionId('task-2000'));

    // Source facts should be populated
    assert.ok(projection.sourceFacts.length > 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('board catalog keeps recorded Missions over stale task copies and ignores the archive (px-0088.08)', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-2003 - recorded input copy.md': taskMd({ id: 'TASK-2003', title: 'Stale Input Copy', status: 'backlog' }),
    'backlog/tasks/task-2004 - unrecorded input.md': taskMd({ id: 'TASK-2004', title: 'Unrecorded Input', status: 'open' }),
    'backlog/completed/task-2003 - recorded done.md': taskMd({ id: 'TASK-2003', title: 'Recorded Done', status: 'done', closedAt: '2026-07-01T00:00:00Z' }),
    'backlog/archive/tasks/task-2005 - archived.md': taskMd({ id: 'TASK-2005', title: 'Archived', status: 'backlog' }),
  });
  try {
    const recorded = fixtureMission('task-2003', {
      repositoryId: repositoryId('test-repo'), title: 'Recorded Done', status: 'done', closedAt: '2026-07-01T00:00:00Z',
    });
    const catalog = createRepositoryMissionCatalog({
      rootDir: tmp,
      missionStore: persistedMissionStore([recorded]),
      repositoryId: repositoryId('test-repo'),
    });

    const missions = await catalog.loadAllMissions();
    // The recorded aggregate wins over both the stale tasks/ copy and the
    // completed/ copy, and the unrecorded open input still joins the catalog.
    const task2003 = missions.filter(mission => mission.id === missionId('task-2003'));
    assert.equal(task2003.length, 1);
    assert.equal(task2003[0].closedAt, '2026-07-01T00:00:00Z');
    assert.ok(missions.some(mission => mission.id === missionId('task-2004')));
    // Only backlog-lane inputs enter the catalog; the archive never does.
    assert.ok(!missions.some(mission => mission.id === missionId('task-2005')));

    // An empty catalog: no recorded Missions and no task files at all.
    const emptyRoot = registeredMkdtemp('px-board-empty-catalog-');
    try {
      const empty = createRepositoryMissionCatalog({
        rootDir: emptyRoot, missionStore: persistedMissionStore([]), repositoryId: repositoryId('test-repo'),
      });
      assert.deepEqual(await empty.loadAllMissions(), []);
    } finally {
      fs.rmSync(emptyRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Integration-base vs worktree reconciliation test
// ---------------------------------------------------------------------------

test('Integration-base vs worktree reconciliation: base owns status, worktree provides newer content', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-3001 - base task.md': taskMd({
      id: 'TASK-3001',
      status: 'integration',
      assignee: 'codex',
      title: 'Base Title',
    }),
  });
  try {
    // Simulate a worktree with updated content
    const worktreePath = path.join(tmp, 'worktree', 'task-3001');
    const worktreeTasksDir = path.join(worktreePath, 'backlog', 'tasks');
    fs.mkdirSync(worktreeTasksDir, { recursive: true });
    fs.writeFileSync(
      path.join(worktreeTasksDir, 'task-3001 - worktree task.md'),
      taskMd({
        id: 'TASK-3001',
        status: 'review',
        assignee: 'custom',
        title: 'Worktree Title',
      }),
      'utf8'
    );

    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      getTaskStorage: () => ({
        tasksDir: path.join(tmp, 'backlog', 'tasks'),
        completedDir: path.join(tmp, 'backlog', 'completed'),
        archiveTasksDir: path.join(tmp, 'backlog', 'archive', 'tasks'),
      }),
      findMissionDir: () => null,
      findCheckpoints: () => [],
      resolveWorktree: (slug) => slug === 'task-3001' ? worktreePath : null,
      resolveTaskFile: (slug, rootDir) => {
        const dir = rootDir || tmp;
        const tasksDir = path.join(dir, 'backlog', 'tasks');
        if (!fs.existsSync(tasksDir)) return { ok: false as const, matches: [] };
        const files = fs.readdirSync(tasksDir).filter((f) => f.endsWith('.md'));
        const file = files.find((f) => f.toLowerCase().startsWith(slug.toLowerCase()));
        if (file) return { ok: true as const, taskFile: path.join(tasksDir, file), matches: [file] };
        return { ok: false as const, matches: [] };
      },
    });

    const mission = await adapter.loadMission(missionId('task-3001'));
    assert.ok(mission !== null);

    // ADR 0051: integration base owns status and assignee; worktree provides content
    assert.equal(mission.status, 'integration'); // from base
    assert.equal(mission.assignee, 'codex'); // from base
    assert.equal(mission.title, 'Worktree Title'); // from worktree
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Integration-base vs worktree reconciliation: done + worktree present = unclosed mission', async () => {
  const tmp = createTempBacklog({
    'backlog/completed/task-4001 - done task.md': taskMd({
      id: 'TASK-4001',
      status: 'done',
      assignee: 'codex',
      title: 'Done Task',
    }),
  });
  try {
    // Worktree still exists (not cleaned up yet)
    const worktreePath = path.join(tmp, 'worktree', 'task-4001');
    const worktreeTasksDir = path.join(worktreePath, 'backlog', 'tasks');
    fs.mkdirSync(worktreeTasksDir, { recursive: true });
    fs.writeFileSync(
      path.join(worktreeTasksDir, 'task-4001 - worktree.md'),
      taskMd({
        id: 'TASK-4001',
        status: 'done',
        assignee: 'codex',
        title: 'Worktree Title',
      }),
      'utf8'
    );

    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      getTaskStorage: () => ({
        tasksDir: path.join(tmp, 'backlog', 'tasks'),
        completedDir: path.join(tmp, 'backlog', 'completed'),
        archiveTasksDir: path.join(tmp, 'backlog', 'archive', 'tasks'),
      }),
      findMissionDir: () => null,
      findCheckpoints: () => [],
      resolveWorktree: (slug) => slug === 'task-4001' ? worktreePath : null,
      resolveTaskFile: (slug, rootDir) => {
        const dir = rootDir || tmp;
        for (const tasksDir of [
          path.join(dir, 'backlog', 'tasks'),
          path.join(dir, 'backlog', 'completed'),
        ]) {
          if (!fs.existsSync(tasksDir)) continue;
          const files = fs.readdirSync(tasksDir).filter((f) => f.endsWith('.md'));
          const file = files.find((f) => f.toLowerCase().startsWith(slug.toLowerCase()));
          if (file) return { ok: true as const, taskFile: path.join(tasksDir, file), matches: [file] };
        }
        return { ok: false as const, matches: [] };
      },
    });

    const mission = await adapter.loadMission(missionId('task-4001'));
    // done + worktree present = unclosed (open mission, not closed)
    assert.ok(mission !== null);
    assert.equal(mission.status, 'done');
    assert.equal(mission.closedAt, null); // unclosed because worktree still exists
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Integration-base vs worktree reconciliation: done + worktree absent + closedAt = closed mission', async () => {
  const tmp = createTempBacklog({
    'backlog/completed/task-5001 - closed task.md': taskMd({
      id: 'TASK-5001',
      status: 'done',
      assignee: 'codex',
      title: 'Closed Task',
      closedAt: '2026-07-15T12:00:00Z',
    }),
  });
  try {
    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      getTaskStorage: () => ({
        tasksDir: path.join(tmp, 'backlog', 'tasks'),
        completedDir: path.join(tmp, 'backlog', 'completed'),
        archiveTasksDir: path.join(tmp, 'backlog', 'archive', 'tasks'),
      }),
      findMissionDir: () => null,
      findCheckpoints: () => [],
      resolveWorktree: () => null, // worktree absent
    });

    const mission = await adapter.loadMission(missionId('task-5001'));
    assert.ok(mission !== null);
    assert.equal(mission.status, 'done');
    // Materializing a completed task closes it through closeMission, which
    // canonicalizes the closure instant to UTC ISO-8601 with millisecond
    // precision (TASK-2688).
    assert.equal(mission.closedAt, '2026-07-15T12:00:00.000Z'); // closed
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('composeBoardProjection wires all eight adapters into BoardProjectionBuilder', () => {
  const builder = composeBoardProjection({
    rootDir: '/tmp',
    missionStore: null,
    repositoryId: repositoryId('test-repo'),
    blocklistRepo: new MockBlocklistRepo(),
    historyRepo: new MockHistoryRepo(),
    laneEventRepo: new MockLaneEventRepo(),
    usageRepo: new MockUsageRepo(),
    knownAgentFamilies: [agentFamily('codex')],
  }).builder;

  // Verify the builder is a BoardProjectionBuilder instance
  assert.ok(builder instanceof BoardProjectionBuilder);
});

test('board review actions use repository scope and retain legacy rows when ids collide (TASK-2859.21 F1, F3)', async () => {
  const rootDir = createTempBacklog({});
  const repo = repositoryId('repo-a'), id = missionId('px-0042');
  const mission = fixtureMission(id, { repositoryId: repo, status: 'active' });
  const store: MissionStore = { load: async () => ({ kind: 'found', mission, version: missionVersion(1) }),
    save: async () => missionVersion(1), loadByRepository: async () => [mission] };
  const action = (repositoryId: string | null, actionSequence: number) => ({ eventType: 'review.action-started',
    createdAt: '2026-11-23T10:00:00.000Z', eventData: JSON.stringify({ schemaVersion: 1,
      ...(repositoryId === null ? {} : { repositoryId }),
      missionId: id, changeIdentity: 'rev', action: 'agent', correlation: `c-${repositoryId}-${actionSequence}`,
      actionSequence, configuredLimit: 40, failureReason: actionSequence === 40
        ? { version: 1, code: 'review-action-limit', source: 'lifecycle' } : null,
      idempotencyKey: `review-action:${repositoryId}:${id}:${actionSequence}`, recordedAt: '2026-11-23T10:00:00.000Z' }) });
  const history = new ScopedActionHistoryRepo([action(repo, 2), action(null, 3), action('repo-b', 40)]);
  try {
    const worktree = path.join(rootDir, id);
    fs.mkdirSync(worktree);
    fs.writeFileSync(path.join(rootDir, 'workflow.config.json'), '{"reviewActionLimit":40}');
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), '{"reviewActionLimit":3}');
    const builder = composeBoardProjection({ rootDir, missionStore: store, repositoryId: repo,
      blocklistRepo: new MockBlocklistRepo(), historyRepo: history, laneEventRepo: new MockLaneEventRepo(),
      usageRepo: new MockUsageRepo(), knownAgentFamilies: [], launcherProbe: () => ({ available: true, detail: null }),
      readAgentConfig: () => null, detectRunningSessions: () => null, gitFn: args => ({
        status: 0, stdout: args[2] === 'worktree' ? `worktree ${worktree}\nHEAD ${'a'.repeat(40)}\nbranch refs/heads/mission/${id}\n\n` : '', stderr: '',
      }),
      gateEvidence: { readDeclaredGates: async () => ({ checkout: { kind: 'absent' }, gates: [] }),
        readIntegrationGates: async () => ({ checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }) } }).builder;
    const card = (await builder.build()).stages.flatMap(stage => stage.cards).find(value => value.id === id);
    assert.deepEqual(card?.reviewActions, { used: 3, limit: 3, limitHit: null }, 'the Mission checkout owns the limit (TASK-2882.01 F10)');
    assert.deepEqual((await builder.buildMissionCard(id, { freshReviewEntry: true }))?.reviewActions, card?.reviewActions);
    assert.ok(history.scopedReads.some(read => read.types.includes('review.action-started')
      && read.repositoryId === repo && read.missionIds.length === 1 && read.missionIds[0] === id),
    'the card read is bounded by repository and its owned Mission population');
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

test('board FLOW retains recovered returns outside its cached analytical event families (TASK-2836 F1)', async () => {
  const rootDir = createTempBacklog({}), repo = repositoryId('test-repo'), id = missionId('task-2836-recovered');
  const closedAt = new Date().toISOString();
  const mission: Mission = { id, repositoryId: repo, title: 'Recovered return', labels: missionLabels(['user_value']),
    assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null, status: 'done', closedAt, declaredGates: [] };
  const store: MissionStore = { load: async () => ({ kind: 'found', mission, version: missionVersion(1) }),
    save: async () => missionVersion(1), loadByRepository: async () => [mission] };
  const evidence = { identity: 'forgejo-review:1', source: 'forgejo-review', kind: 'review-decision', observedAt: closedAt,
    links: { repositoryId: repo, missionId: id, revision: null, pullRequest: 1 }, provenance: 'fixture',
    collectionEra: 'historical-reconstruction', classification: 'direct-observation', raw: { state: 'REQUEST_CHANGES', user: { login: 'human' } } };
  const history = new MockHistoryRepo([{ eventType: 'stats.recovery.evidence', eventData: JSON.stringify({ missionId: id, evidence }), createdAt: closedAt }]);
  const lanes = new MockLaneEventRepo([{ repositoryId: repo, missionId: id, fromStatus: 'integration', toStatus: 'done', trigger: 'land',
    agent: 'human', occurredAt: closedAt, idempotencyKey: 'land' }]);
  try {
    const builder = composeBoardProjection({ rootDir, missionStore: store, repositoryId: repo,
      blocklistRepo: new MockBlocklistRepo(), historyRepo: history, laneEventRepo: lanes, usageRepo: new MockUsageRepo(), knownAgentFamilies: [],
      launcherProbe: () => ({ available: true, detail: null }), readAgentConfig: () => null, detectRunningSessions: () => null,
      providerExecution: { observe: () => ({ observedAt: closedAt, complete: true, invocations: [], limitations: [] }) },
      gitFn: () => ({ status: 0, stdout: '', stderr: '' }), gateEvidence: { readDeclaredGates: async () => ({ checkout: { kind: 'absent' }, gates: [] }),
        readIntegrationGates: async () => ({ checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }) } }).builder;
    const current = await builder.build();
    assert.equal(current.metrics.analytics?.freshness, 'unavailable');
    await new Promise(resolve => setImmediate(resolve));
    const projection = await builder.build();
    assert.equal(projection.metrics.analytics?.freshness, 'fresh');
    assert.equal(projection.metrics.flow?.current.graph.nodes.find(node => node.id === 'implement')?.rework, 1);
    assert.equal(projection.metrics.flow?.current.sendBacks.human.numerator, 1);
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

// TASK-2854.02: the shared analytical read must stay compact. A retained repair
// transcript keeps its full diagnostic text in the audit row, and the board must
// still attribute the repair from compact repository facts.
const REPAIR_TRANSCRIPT = 'gate output line\n'.repeat(20_000);

function repairedMissionFixture() {
  const repo = repositoryId('test-repo');
  const id = missionId('task-2854-repair');
  const closedAt = new Date().toISOString();
  const mission: Mission = { id, repositoryId: repo, title: 'Repaired return', labels: missionLabels(['user_value']),
    assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null, status: 'done', closedAt, declaredGates: [] };
  const store: MissionStore = { load: async () => ({ kind: 'found', mission, version: missionVersion(1) }),
    save: async () => missionVersion(1), loadByRepository: async () => [mission] };
  const row: OperationalHistoryEntry = { eventType: 'rebound.repair', createdAt: closedAt,
    eventData: JSON.stringify({ missionId: id, occurrenceId: 'repair-1', reasonKind: 'gate-failure', area: 'declared gate',
      agent: 'codex', durationMs: 60_000, fingerprintBefore: REPAIR_TRANSCRIPT, fingerprintAfter: REPAIR_TRANSCRIPT,
      returnIdentity: { stage: 'declared-gates', operationId: 'op-1', operationGeneration: 3 }, repositoryId: repo }) };
  const compact: ReboundRepairHistoryEntry = { missionId: id, occurrenceId: 'repair-1', reasonKind: 'gate-failure',
    area: 'declared gate', agent: 'codex', headBefore: null, durationMs: 60_000, occurredAt: closedAt,
    returnIdentity: { stage: 'declared-gates', operationId: 'op-1', operationGeneration: 3 } };
  const lanes = new MockLaneEventRepo([{ repositoryId: repo, missionId: id, fromStatus: 'integration', toStatus: 'done',
    trigger: 'land', agent: 'human', occurredAt: closedAt, idempotencyKey: 'land' }]);
  return { repo, id, closedAt, mission, store, row, compact, lanes };
}

function composeRepairBoard(rootDir: string, fixture: ReturnType<typeof repairedMissionFixture>,
  historyRepo: OperationalHistoryRepository) {
  return composeBoardProjection({ rootDir, missionStore: fixture.store, repositoryId: fixture.repo,
    blocklistRepo: new MockBlocklistRepo(), historyRepo, laneEventRepo: fixture.lanes, usageRepo: new MockUsageRepo(),
    knownAgentFamilies: [], launcherProbe: () => ({ available: true, detail: null }), readAgentConfig: () => null,
    detectRunningSessions: () => null,
    providerExecution: { observe: () => ({ observedAt: fixture.closedAt, complete: true, invocations: [], limitations: [] }) },
    gitFn: () => ({ status: 0, stdout: '', stderr: '' }),
    gateEvidence: { readDeclaredGates: async () => ({ checkout: { kind: 'absent' }, gates: [] }),
      readIntegrationGates: async () => ({ checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }) } }).builder;
}

test('board analytical read selects compact repair facts and never a retained repair transcript (TASK-2854.02)', async () => {
  const rootDir = createTempBacklog({});
  const fixture = repairedMissionFixture();
  const history = new RecordingHistoryRepo([fixture.row], [fixture.compact]);
  try {
    const builder = composeRepairBoard(rootDir, fixture, history);
    await builder.build();
    await new Promise(resolve => setImmediate(resolve));
    const projection = await builder.build();
    assert.ok(history.analyticalTypeReads.length > 0, 'the board performs its shared analytical read');
    assert.ok(history.analyticalTypeReads.every(types => !types.includes('rebound.repair')),
      'the shared analytical read never selects raw rebound.repair event JSON');
    assert.ok(history.analyticalBytes < 4_096, `analytical read carried ${history.analyticalBytes} bytes of event JSON`);
    assert.ok(history.compactRepairReads > 0, 'repair facts come from the compact repository read');
    assert.deepEqual(projection.metrics.flow?.current.returns.map(item => [item.identity, item.actor, item.stage, item.cause]),
      [['repair:repair-1', 'workflow', 'declared-gates', 'gate-failure']],
      'the compact repair fact still attributes the same return');
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

test('board analytical read scopes a rebound repair read to the Mission when no compact read exists (TASK-2854.02)', async () => {
  const rootDir = createTempBacklog({});
  const fixture = repairedMissionFixture();
  const history = new RecordingHistoryRepo([fixture.row]);
  try {
    const builder = composeRepairBoard(rootDir, fixture, history);
    await builder.build();
    await new Promise(resolve => setImmediate(resolve));
    const projection = await builder.build();
    assert.ok(history.analyticalTypeReads.every(types => !types.includes('rebound.repair')),
      'the fallback still keeps rebound.repair out of the shared analytical read');
    assert.deepEqual(history.missionScopedReads.filter(([type]) => type === 'rebound.repair'),
      [['rebound.repair', fixture.id]], 'the repair read is scoped to the Mission, not the whole history');
    assert.equal(projection.metrics.flow?.current.returns.length, 1, 'the mission-scoped read attributes the same return');
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

// PX-0058.05 F2: one board build reads the repository worktree topology once and
// shares that read with the running-session scan. Red on the parent revision,
// where the scan listed worktrees through its own `git` runner, so the topology
// the build already held never reached it and this slug-less session stayed
// unattributed.
test('a board build shares its worktree topology with running-session detection (PX-0058.05 F2)', async () => {
  const rootDir = createTempBacklog({});
  const repo = repositoryId('test-repo');
  const id = missionId('task-2858-topology');
  const worktree = path.join(rootDir, 'wt', 'task-2858-topology');
  const mission: Mission = { id, repositoryId: repo, title: 'Shared topology', labels: missionLabels(['user_value']),
    assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null, status: 'active',
    closedAt: null, declaredGates: [] };
  const store: MissionStore = { load: async () => ({ kind: 'found', mission, version: missionVersion(1) }),
    save: async () => missionVersion(1), loadByRepository: async () => [mission] };
  let worktreeListings = 0;
  const gitFn = (args: string[]) => {
    if (args.join(' ').endsWith('worktree list --porcelain')) {
      worktreeListings += 1;
      return { status: 0, stderr: '', stdout: `worktree ${rootDir}\nbranch refs/heads/main\n\n`
        + `worktree ${worktree}\nbranch refs/heads/mission/${id}\n\n` };
    }
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const builder = composeBoardProjection({
      rootDir, missionStore: store, repositoryId: repo, blocklistRepo: new MockBlocklistRepo(),
      historyRepo: new MockHistoryRepo(), laneEventRepo: new MockLaneEventRepo(), usageRepo: new MockUsageRepo(),
      knownAgentFamilies: [], launcherProbe: () => ({ available: true, detail: null }), readAgentConfig: () => null,
      // A slug-less `px review` can only be attributed through a worktree path, and the
      // process table is injected so the case never scans the live OS.
      listRunningProcesses: async () => [{ pid: 4242, elapsedSeconds: 45, args: `node ${worktree}/node_modules/.bin/px review` }],
      providerExecution: { observe: () => ({ observedAt: new Date().toISOString(), complete: true, invocations: [], limitations: [] }) },
      gitFn, gateEvidence: { readDeclaredGates: async () => ({ checkout: { kind: 'absent' }, gates: [] }),
        readIntegrationGates: async () => ({ checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }) },
    }).builder;
    const board = await builder.build();
    const card = board.stages.flatMap(stage => stage.cards).find(entry => entry.id === id);
    assert.ok(card, 'the Mission is on the board');
    assert.equal(card?.liveSession?.missionId, id, 'the session resolves through the build topology');
    assert.equal(worktreeListings, 1, 'one git worktree listing per board build');
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

test('a failed shared worktree listing keeps running-session evidence unknown (PX-0058.05 F6)', async () => {
  const rootDir = createTempBacklog({});
  const repo = repositoryId('test-repo');
  const id = missionId('task-2858-topology-failure');
  const mission: Mission = { id, repositoryId: repo, title: 'Unavailable topology', labels: missionLabels(['user_value']),
    assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null, status: 'active',
    closedAt: null, declaredGates: [] };
  const store: MissionStore = { load: async () => ({ kind: 'found', mission, version: missionVersion(1) }),
    save: async () => missionVersion(1), loadByRepository: async () => [mission] };
  let worktreeListings = 0;
  try {
    const builder = composeBoardProjection({
      rootDir, missionStore: store, repositoryId: repo, blocklistRepo: new MockBlocklistRepo(),
      historyRepo: new MockHistoryRepo(), laneEventRepo: new MockLaneEventRepo(), usageRepo: new MockUsageRepo(),
      knownAgentFamilies: [], launcherProbe: () => ({ available: true, detail: null }), readAgentConfig: () => null,
      listRunningProcesses: async () => [{ pid: 4243, elapsedSeconds: 45, args: 'node px review' }],
      providerExecution: { observe: () => ({ observedAt: new Date().toISOString(), complete: true, invocations: [], limitations: [] }) },
      gitFn: args => {
        if (args.join(' ').endsWith('worktree list --porcelain')) {
          worktreeListings += 1;
          return { status: 128, stderr: 'fatal: worktree listing unavailable', stdout: '' };
        }
        return { status: 0, stdout: '', stderr: '' };
      },
      gateEvidence: { readDeclaredGates: async () => ({ checkout: { kind: 'absent' }, gates: [] }),
        readIntegrationGates: async () => ({ checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }) },
    }).builder;
    const board = await builder.build();
    const card = board.stages.flatMap(stage => stage.cards).find(entry => entry.id === id);
    assert.ok(card, 'the Mission is on the board');
    assert.equal(card?.liveSession, undefined, 'failed attribution stays unknown instead of reporting a confident zero');
    assert.equal(worktreeListings, 1, 'the failed shared listing is not repeated by the session scan');
  } finally { fs.rmSync(rootDir, { recursive: true, force: true }); }
});

test('Board refresh reuses checkout heads and candidate comparisons while admission rereads HEAD (TASK-2882.01)', async t => {
  const rootDir = createTempBacklog({});
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const repo = repositoryId('test-repo');
  const repaired = changeRevision('a'.repeat(40));
  const equivalent = 'b'.repeat(40);
  const unrelated = 'c'.repeat(40);
  const missions = ['task-one', 'task-two'].map(id => fixtureMission(id, { repositoryId: repo, status: 'review',
    review: applyImplementerCommand(requestedChangesReview(id, {
      startedAt: '2026-08-04T10:00:00Z', decidedAt: '2026-08-04T10:30:00Z',
    }), { type: 'submit-resolution', respondedAt: '2026-08-04T11:00:00Z', resultingRevision: repaired,
      resolutions: [{ findingId: reviewFindingId('fixture-finding'), kind: 'fixed', evidence: 'Committed repair' }] }),
  }));
  const store: MissionStore = {
    load: async id => {
      const mission = missions.find(mission => mission.id === id);
      return mission ? { kind: 'found', mission, version: missionVersion(1) } : { kind: 'missing' };
    },
    save: async () => missionVersion(1), loadByRepository: async () => missions,
  };
  const gitFn = t.mock.fn((args: string[]) => {
    const [, , command, flag] = args;
    if (command === 'worktree') {
      return { status: 0, stdout: missions.map(({ id }) =>
        `worktree ${path.join(rootDir, id)}\nHEAD ${equivalent}\nbranch refs/heads/mission/${id}\n\n`).join(''), stderr: '' };
    }
    if (command === 'rev-parse' && flag === 'HEAD') { return { status: 0, stdout: unrelated, stderr: '' }; }
    if (command === 'diff' && flag === '--name-only') {
      return { status: 0, stdout: args.includes(unrelated) ? 'source.ts\0' : '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: '' };
  });
  const { builder } = composeBoardProjection({
    rootDir, missionStore: store, repositoryId: repo, blocklistRepo: new MockBlocklistRepo(),
    historyRepo: new MockHistoryRepo(), laneEventRepo: new MockLaneEventRepo(), usageRepo: new MockUsageRepo(),
    knownAgentFamilies: [], readAgentConfig: () => null, detectRunningSessions: () => [], gitFn,
    providerExecution: { observe: () => ({ observedAt: '2026-08-04T11:00:00Z', complete: true, invocations: [], limitations: [] }) },
    gateEvidence: { readDeclaredGates: async () => ({ checkout: { kind: 'absent' }, gates: [] }),
      readIntegrationGates: async () => ({ checkout: { kind: 'absent' }, configured: [], gates: [], running: null, receipt: null }) },
  });
  for (const board of [await builder.build(), await builder.build()]) {
    for (const { id } of missions) { assert.equal(findBoardMission(board, id)?.reviewEntryBlock, null); }
  }
  const boardReads = gitFn.mock.calls.map(call => call.arguments[0]);
  assert.equal(boardReads.filter(args => args[2] === 'rev-parse' && args[3] === 'HEAD').length, 0);
  assert.equal(boardReads.filter(args => args[2] === 'diff' && args[3] === '--name-only').length, 1);
  const fresh = await builder.buildMissionCard(missions[0].id, { freshReviewEntry: true });
  assert.equal(fresh?.reviewEntryBlock?.refusesOperator, true);
  assert.match(fresh?.reviewEntryBlock?.detail ?? '', new RegExp(unrelated));
});
