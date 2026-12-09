import { missionId as fixtureMissionId } from '../../../../src/domain/mission.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';

import { ConcreteMissionReadAdapter } from '../../../../src/adapters/backlog/concrete-mission-read-adapter.js';
import { missionId, type MissionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { materializeBacklogMission, type BacklogMissionRecord, type BacklogMissionSnapshot } from '../../../../src/adapters/backlog/mission-materialization.js';
import { fixtureMission } from '../../../fixtures/mission-builders.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Create a temporary directory with a realistic backlog structure. */
function createTempBacklog(files: Record<string, string>, rootDir?: string): string {
  const tmp = rootDir || registeredMkdtemp('px-mra-test-');
  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(tmp, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }
  return tmp;
}

function taskMd(frontmatter: Record<string, string | string[]>): string {
  const lines = Object.entries(frontmatter).map(([key, val]) => {
    if (Array.isArray(val)) {
      return `${key}:\n${val.map((v) => `  - ${v}`).join('\n')}`;
    }
    return `${key}: ${val}`;
  });
  return `---\n${lines.join('\n')}\n---\n\n# Task content\n`;
}

// The catalog listing, empty-catalog, archive-exclusion, store-precedence and
// initial source-fact cases were consolidated into their current owners
// (px-0088.08): createRepositoryMissionCatalog in
// test/unit/application/projections/board-projection-builder-recovery.cases.ts
// and the legacy importer in test/unit/adapters/backlog/legacy-mission-import.test.ts.

// ---------------------------------------------------------------------------
// loadMission tests
// ---------------------------------------------------------------------------

test('ConcreteMissionReadAdapter tolerates a task removed during materialization', async () => {
  const tmp = registeredMkdtemp('px-mission-read-race-');
  const missing = path.join(tmp, 'backlog', 'tasks', 'task-9999.md');
  try {
    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      resolveTaskFile: () => ({ ok: true as const, taskFile: missing, matches: [missing] }),
      resolveWorktree: () => null,
    });
    const mission = await adapter.loadMission(fixtureMissionId('task-9999') as MissionId);
    assert.equal(mission?.title, 'task-9999');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ConcreteMissionReadAdapter uses the shared assignee parser for empty inline values', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-9998.md': taskMd({ id: 'task-9998', title: 'Parser contract', status: 'active', assignee: '[, codex]' }),
  });
  try {
    const adapter = new ConcreteMissionReadAdapter({ rootDir: tmp, repositoryId: repositoryId('test-repo'), resolveWorktree: () => null });
    const mission = await adapter.loadMission(fixtureMissionId('task-9998') as MissionId);
    assert.equal(mission?.assignee, 'codex');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// materializeBacklogMission outcome coverage (via the per-Mission read)
// ---------------------------------------------------------------------------

test('Materialization: found with integration-base content and absent worktree', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-6001 - base content.md': taskMd({
      id: 'TASK-6001',
      status: 'refined',
      assignee: 'codex',
      title: 'Base Content',
    }),
  });
  try {
    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      resolveWorktree: () => null, // absent worktree
    });

    const mission = await adapter.loadMission(missionId('task-6001'));
    assert.ok(mission !== null);
    assert.equal(mission.status, 'refined');
    assert.equal(mission.closedAt, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Materialization: completed task with closedAt becomes ClosedMission', async () => {
  const tmp = createTempBacklog({
    'backlog/completed/task-7001 - closed.md': taskMd({
      id: 'TASK-7001',
      status: 'done',
      assignee: 'codex',
      title: 'Closed Mission',
      closedAt: '2026-07-15T12:00:00Z',
    }),
  });
  try {
    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      resolveWorktree: () => null,
    });

    const mission = await adapter.loadMission(missionId('task-7001'));
    assert.ok(mission !== null);
    assert.equal(mission.status, 'done');
    // Materializing a completed task closes it through closeMission, which
    // canonicalizes the closure instant to UTC ISO-8601 with millisecond
    // precision (TASK-2688).
    assert.equal(mission.closedAt, '2026-07-15T12:00:00.000Z');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Materialization: status mapping from backlog vocabulary', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-8001 - ready.md': taskMd({
      id: 'TASK-8001',
      status: 'ready',
      assignee: 'codex',
      title: 'Ready',
    }),
    'backlog/tasks/task-8002 - approved.md': taskMd({
      id: 'TASK-8002',
      status: 'approved',
      assignee: 'codex',
      title: 'Approved',
    }),
    'backlog/tasks/task-8003 - integration.md': taskMd({
      id: 'TASK-8003',
      status: 'integration',
      assignee: 'codex',
      title: 'Integration',
    }),
  });
  try {
    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      resolveWorktree: () => null,
    });

    const byId = new Map<MissionId, string>();
    for (const [slug, expected] of [
      ['task-8001', 'refined'], // ready -> refined
      ['task-8002', 'integration'], // approved -> integration
      ['task-8003', 'integration'],
    ] as const) {
      const mission = await adapter.loadMission(missionId(slug));
      assert.ok(mission !== null, `${slug} did not materialize`);
      byId.set(missionId(slug), mission.status);
    }
    assert.equal(byId.get(missionId('task-8001')), 'refined');
    assert.equal(byId.get(missionId('task-8002')), 'integration');
    assert.equal(byId.get(missionId('task-8003')), 'integration');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// checkpoint reconstruction retired
// ---------------------------------------------------------------------------

test('ConcreteMissionReadAdapter materializes records without Markdown-reconstructed checkpoint rows', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-5501 - base.md': taskMd({
      id: 'TASK-5501',
      status: 'active',
      assignee: 'codex',
      title: 'Checkpoint-free record',
    }),
    'docs/missions/2026/task-5501/CP-1.md': '# CP-1: Planned\n\n## Goal Check\n\n| Criterion | Evidence |\n| --- | --- |\n| Criterion | Evidence |\n',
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
      resolveWorktree: () => null,
    });

    const mission = await adapter.loadMission(fixtureMissionId('task-5501') as MissionId);
    assert.ok(mission);
    assert.deepEqual(mission.checkpoints, []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// worktree present
// ---------------------------------------------------------------------------

test('ConcreteMissionReadAdapter uses worktree content when worktree is present', async () => {
  const tmp = createTempBacklog({
    'backlog/tasks/task-4001 - base.md': taskMd({
      id: 'TASK-4001',
      status: 'integration',
      assignee: 'codex',
      title: 'Base Title',
    }),
  });
  try {
    // Simulate a worktree with updated content
    const worktreePath = path.join(tmp, 'worktree', 'task-4001');
    const worktreeTasksDir = path.join(worktreePath, 'backlog', 'tasks');
    fs.mkdirSync(worktreeTasksDir, { recursive: true });
    fs.writeFileSync(
      path.join(worktreeTasksDir, 'task-4001 - worktree.md'),
      taskMd({
        id: 'TASK-4001',
        status: 'review',
        assignee: 'custom',
        title: 'Worktree Title',
      }),
      'utf8'
    );

    const adapter = new ConcreteMissionReadAdapter({
      rootDir: tmp,
      repositoryId: repositoryId('test-repo'),
      resolveWorktree: (slug) => {
        if (slug === 'task-4001') return worktreePath;
        return null;
      },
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

    const mission = await adapter.loadMission(missionId('task-4001'));
    assert.ok(mission !== null);
    // Integration base owns status; worktree provides content
    assert.equal(mission.status, 'integration');
    assert.equal(mission.assignee, 'codex'); // base assignee
    assert.equal(mission.title, 'Worktree Title'); // worktree title
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
// Authority guard table re-homed from the retired domain materialization suite
// (px-0088.14): the live per-Mission read still routes through these guards.
test('Materialization: task-authority disagreements never materialize a mission', () => {
  const record = (overrides: Partial<BacklogMissionRecord> = {}): BacklogMissionRecord =>
    fixtureMission('task-2294', {
      id: missionId('task-2294'),
      repositoryId: repositoryId('parallix'),
      status: 'active',
      checkpoints: [],
      review: null,
      netEngineeringLines: null,
      ...overrides,
    });
  const snapshot = (overrides: Partial<BacklogMissionSnapshot> = {}): BacklogMissionSnapshot => ({
    integrationBase: { kind: 'found', mission: record(), completionRecorded: false },
    missionWorktree: { kind: 'absent' },
    closedAt: null,
    ...overrides,
  });
  const done = { kind: 'found' as const, mission: record({ status: 'done' }), completionRecorded: true };
  const cases: readonly [string, BacklogMissionSnapshot, string][] = [
    ['base missing despite a worktree copy', snapshot({
      integrationBase: { kind: 'missing' },
      missionWorktree: { kind: 'found', mission: record() },
    }), 'integration-base-missing'],
    ['duplicate or ambiguous base task', snapshot({ integrationBase: { kind: 'conflict' } }), 'integration-base-conflict'],
    ['completed placement before done status', snapshot({
      integrationBase: { kind: 'found', mission: record({ status: 'review' }), completionRecorded: true },
    }), 'completion-conflict'],
    ['done status outside completed placement', snapshot({
      integrationBase: { kind: 'found', mission: record({ status: 'done' }), completionRecorded: false },
    }), 'completion-conflict'],
    ['open worktree cannot be read', snapshot({ missionWorktree: { kind: 'unreadable' } }), 'worktree-unreadable'],
    ['closed mission lacks a closure time', snapshot({ integrationBase: done }), 'closure-time-missing'],
    ['closure is recorded before worktree removal', snapshot({
      integrationBase: done,
      missionWorktree: { kind: 'found', mission: record({ status: 'done' }) },
      closedAt: '2026-07-23T10:00:00Z',
    }), 'closure-before-worktree-removal'],
    ['worktree belongs to another mission', snapshot({
      missionWorktree: { kind: 'found', mission: record({ id: missionId('task-other') }) },
    }), 'identity-conflict'],
  ];
  for (const [label, input, reason] of cases) {
    assert.deepEqual(materializeBacklogMission(input), { kind: 'unavailable', reason }, label);
  }
});
