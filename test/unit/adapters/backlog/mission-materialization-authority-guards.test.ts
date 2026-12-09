// Materialization authority guards: the task-authority disagreements that
// never materialize a Mission — the "Unavailable" outcomes documented for
// materializeBacklogMission() in src/domain/README.md.
//
// Suite boundary: owns only the guard table for mission-materialization.ts
// snapshots. px-0088.14 re-homed this table from the retired domain
// materialization suite into mission-read-adapter.test.ts; when px-0088.10
// retired that concrete reader's direct test suite, the table landed here as
// its own contract owner. The retired reader's Markdown-synthesizing cases
// stay retired; their live behaviors are proved by the legacy import,
// persisted lifecycle and worktree-path suites.
import test from 'node:test';
import assert from 'node:assert/strict';

import { materializeBacklogMission, type BacklogMissionRecord, type BacklogMissionSnapshot } from '../../../../src/adapters/backlog/mission-materialization.js';
import { missionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { fixtureMission } from '../../../fixtures/mission-builders.js';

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