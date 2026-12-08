import { webProjection } from '../../fixtures/web-projection.js';
// Historical regression provenance: TASK-2363.
import { fixtureCohortMetadata } from '../../fixtures/review-statistics.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ConcreteGitReadAdapter } from '../../../src/adapters/backlog/concrete-git-read-adapter.js';
import { createRepositoryMissionCatalog } from '../../../src/composition/board-projection.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { ConcreteOperationLogReadAdapter } from '../../../src/adapters/backlog/concrete-operation-log-read-adapter.js';
import { ConcreteReviewReadAdapter } from '../../../src/adapters/backlog/concrete-review-read-adapter.js';
import { BoardProjectionBuilder } from '../../../src/application/projections/board-readers.js';
import { ConcreteMetricsReadAdapter } from '../../../src/application/projections/metrics-read-adapter.js';
import { repositoryId } from '../../../src/domain/repository.js';
import {
  createPrimaryAndWorktree,
  fixedClock,
  withStatisticsDatabase,
} from '../../fixtures/statistics-database.js';
import {
  CURRENT_SHAPE,
  OLD_SHAPE,
  PREVIOUS_SHAPE,
  persistMission,
  persistOpenMission,
} from '../../fixtures/flow-persistence.js';

const NOW = '2026-08-11T12:00:00.000Z';
const REPO = repositoryId('task-2363-certification');
const CURRENT_CLOSED = '2026-08-11T10:00:00.000Z';
const PREVIOUS_CLOSED = '2026-08-04T10:00:00.000Z';
const OLD_CLOSED = '2026-06-01T10:00:00.000Z';
const ESC = String.fromCharCode(27);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g');

function writeOpenTask(root: string): void {
  const dir = path.join(root, 'backlog', 'tasks');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'task-open - fixture.md'), `---
id: TASK-OPEN
title: Open certification mission
status: active
labels: [ai_sdlc]
---
`);
}

async function renderFlow(metrics: Awaited<ReturnType<BoardProjectionBuilder['build']>>['metrics']): Promise<string> {
  const ink = await import('ink');
  const React = await import('react');
  const { FlowPanel } = await import('../../../src/interfaces/tui/flow-panel.js');
  return ink.renderToString(
    React.createElement(FlowPanel, { metrics, columns: 200 }),
    { columns: 200 },
  ).replace(ANSI, '');
}

describe("production certification: persisted weekly FLOW decision surface", () => {
  it('keeps 240 historical rows out of the hand-computed current weekly FLOW population', async () => {
    // Boundary coverage: this uses a real git worktree and migrated SQLite,
    // so the test-run plan schedules it only in the integration suite.
    const checkouts = createPrimaryAndWorktree('task-2363-certification');
    try {
      // The linked worktree is deliberate: canonical identity and board reads
      // must remain safe in a real Git worktree topology, without launching an agent.
      assert.ok(fs.existsSync(checkouts.worktree));
      writeOpenTask(checkouts.primary);

      await withStatisticsDatabase(async ({ db, laneEventRepo, usageRepo, historyRepo }) => {
        // All rows still traverse the production repositories. One outer
        // transaction removes only repeated SQLite fsync/lock churn while
        // keeping the real migrated database, worktree and projection proof.
        const recordDone = async (id: string, closedAt: string | null) => db.execute(
          'INSERT INTO missions(id, repository_id, title, status, closed_at) VALUES (?, ?, ?, ?, ?)',
          [id, REPO, id, 'done', closedAt],
        );
        await db.beginTransaction();
        try {
          for (let index = 0; index < 240; index += 1) {
            const id = `task-old-${index}`;
            await recordDone(id, OLD_CLOSED);
            await persistMission(laneEventRepo, db, {
              repositoryId: REPO, missionId: id, closedAt: OLD_CLOSED,
              cycleTimeMinutes: 1_000, shape: OLD_SHAPE, bounced: false, classification: 'ai_sdlc',
              telemetry: { durationMinutes: 1_000, prFixRounds: 9 },
            });
          }
          for (let index = 0; index < 28; index += 1) {
            const id = `task-previous-${index}`;
            await recordDone(id, PREVIOUS_CLOSED);
            await persistMission(laneEventRepo, db, {
              repositoryId: REPO, missionId: id, closedAt: PREVIOUS_CLOSED,
              cycleTimeMinutes: 140, shape: PREVIOUS_SHAPE, bounced: true, classification: 'ai_sdlc',
              telemetry: { durationMinutes: 25, prFixRounds: 1 },
            });
          }
          for (let index = 0; index < 31; index += 1) {
            const id = `task-current-${index}`;
            await recordDone(id, CURRENT_CLOSED);
            await persistMission(laneEventRepo, db, {
              repositoryId: REPO, missionId: id, closedAt: CURRENT_CLOSED,
              cycleTimeMinutes: 40, shape: CURRENT_SHAPE, bounced: index < 5, classification: 'ai_sdlc',
              telemetry: { durationMinutes: 15, prFixRounds: 99 },
            });
          }
          await recordDone('task-old-unclosed', null);
          await persistMission(laneEventRepo, db, {
            repositoryId: REPO, missionId: 'task-old-unclosed', closedAt: OLD_CLOSED,
            cycleTimeMinutes: 1000, shape: OLD_SHAPE, bounced: false, classification: 'ai_sdlc',
          });
          await recordDone('task-unknown-delivery', OLD_CLOSED);
          await persistOpenMission(laneEventRepo, REPO, 'task-open', '2026-08-10T08:00:00.000Z');
          await db.commitTransaction();
        } catch (error) {
          await db.rollbackTransaction();
          throw error;
        }

        // An old delivery is administratively closed this week. Its closure
        // event must not move the delivery into the weekly DONE population.
        await laneEventRepo.append({ repositoryId: REPO, missionId: 'task-old-0',
          fromStatus: 'done', toStatus: 'done', trigger: 'close', agent: 'codex',
          occurredAt: '2026-08-11T12:00:00+02:00', idempotencyKey: 'old-admin-close' });

        const catalog = createRepositoryMissionCatalog({ rootDir: checkouts.primary,
          repositoryId: REPO, missionStore: new SqliteMissionStore(db) });
        const missionReader = { ...catalog,
          loadMission: async (id: string) => (await catalog.loadAllMissions()).find(mission => mission.id === id) ?? null,
          getSourceFacts: () => [],
        } satisfies NonNullable<ConstructorParameters<typeof BoardProjectionBuilder>[0]>;
        const metricsAdapter = new ConcreteMetricsReadAdapter({
          laneEventRepo, usageRepo, historyRepo, repositoryId: REPO, clock: fixedClock(NOW),
          // Review observations come from canonical mission metadata, not usage rows.
          cohortMetadata: async () => fixtureCohortMetadata([
            ...Array.from({ length: 240 }, (_, index) => ({ mission: `task-old-${index}`, pr_fix_rounds: 9 })),
            ...Array.from({ length: 28 }, (_, index) => ({ mission: `task-previous-${index}`, pr_fix_rounds: 1 })),
            ...Array.from({ length: 31 }, (_, index) => ({ mission: `task-current-${index}`, pr_fix_rounds: index === 0 ? 0 : index === 1 ? null : 1 })),
          ].map(row => ({ ...row, repo: REPO, implementer: 'claude', classification: 'ai_sdlc' }))),
        });
        const builder = new BoardProjectionBuilder(
          missionReader,
          new ConcreteReviewReadAdapter({ missionStore: null }),
          { observeGate: async () => ({ state: 'not-run', note: null }) },
          {
            loadAgentAvailability: async () => [],
            loadAssignedAgent: async () => null,
            // The certification never probes or starts an agent process.
            loadRunningSessions: async () => [],
          },
          new ConcreteGitReadAdapter({ rootDir: checkouts.primary, repositoryId: REPO }),
          new ConcreteOperationLogReadAdapter({ historyRepo }),
          { metricsAdapter, now: () => Date.parse(NOW) },
        );
        assert.equal((await builder.build()).metrics.analytics?.freshness, 'unavailable');
        await new Promise<void>(resolve => setImmediate(resolve));
        const projection = await builder.build();
        assert.equal(projection.metrics.analytics?.freshness, 'fresh');
        const done = projection.stages.find(stage => stage.lane === 'done')!;
        assert.equal(done.count, 31, 'DONE uses the same verified delivery week as missions/wk');
        assert.deepEqual(new Set(done.cards.map(card => card.id)),
          new Set(Array.from({ length: 31 }, (_, index) => `task-current-${index}`)));
        assert.deepEqual(new Set(done.historyCards?.map(card => card.id)),
          new Set(['task-old-unclosed', 'task-unknown-delivery']));
        const snapshot = webProjection.snapshot(projection);
        assert.equal(snapshot.stages.find(stage => stage.lane === 'done')!.count,
          webProjection.analytics(projection).metrics.weeklyCompletedMissions);
        assert.equal(projection.metrics.weeklyCumulativeFlow?.series.at(-1)?.counts.done, 31);
        assert.equal(webProjection.analytics(projection).metrics.weeklyCompletedMissions, 31);

        // Hand-computed oracle: 31 current missions × 40 min; old 240 × 1000
        // min and the 28 previous missions are deliberately outside Aug 5–11.
        assert.equal(projection.metrics.decisionWindow?.current.completedMissions, 31);
        assert.deepEqual(projection.metrics.decisionWindow?.current.cycleTime, { value: 40, observationCount: 31 });
        assert.deepEqual(projection.metrics.decisionWindow?.previous.cycleTime, { value: 140, observationCount: 28 });
        assert.deepEqual(projection.metrics.decisionWindow?.current.agentRuntime, { value: 15, observationCount: 31 });
        // TASK-2682: 26 missions have single visits; five bounced missions sum
        // to active 18 / review 8 minutes. Each lane has 31 mission observations.
        assert.deepEqual(projection.metrics.decisionWindow?.current.activeDwell, { value: 9, observationCount: 31 });
        assert.deepEqual(projection.metrics.decisionWindow?.current.reviewDwell, { value: 4, observationCount: 31 });
        assert.deepEqual(projection.metrics.decisionWindow?.current.integrationDwell, { value: 3, observationCount: 31 });
        assert.deepEqual(projection.metrics.decisionWindow?.current.reviewBounce, { value: 5 / 31, observationCount: 31 });
        assert.equal(projection.metrics.cohorts?.cohorts[0]?.n, 31);
        // One current mission deliberately has an unknown count; known zero is
        // still an observation, so only that unknown is excluded.
        assert.equal(projection.metrics.cohorts?.cohorts[0]?.observationCounts.reviewFixRounds, 30);
        assert.equal(projection.metrics.cohorts?.cohorts[0]?.medianReviewFixRounds, 1);

        const flow = await renderFlow(projection.metrics);
        assert.match(flow, /decision window 2026-08-05 → 2026-08-11/);
        assert.match(flow, /Completed missions\s+n=31\s+n=28/);
        assert.match(flow, /Lifecycle cycle median\s+40 min \(n=31\)\s+140 min/);
        assert.match(flow, /\(n=28\)/);
        assert.match(flow, /population n=300 \(all recorded history, not the decision sample\)/);
      });
    } finally {
      checkouts.cleanup();
    }
  });
});
