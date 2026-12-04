import { fixtureMission as completeMissionFixture } from '../../fixtures/mission-builders.js';
/**
 * A write the review loop leaves in flight can outlive the database handle that
 * accepted it — the loop reported
 * `Could not record review stats ... Database is not open. Call open() before
 * using the adapter.` These tests pin both halves of the fix: the loop awaits
 * its stats write, and composition drains the store before closing.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { missionId, type Mission } from '../../../src/domain/mission.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { runReviewLoop } from '../../../src/application/review-loop/review-loop.js';
import { copyMigratedSchema, prepareMigratedSchema } from '../../fixtures/migrated-database.js';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { fakeReviewLoopPorts } from '../../helpers/review-loop-ports.js';

test.before(prepareMigratedSchema);

function minimalMission(): Mission {
  return (completeMissionFixture(String(missionId('task-9003')), {
    id: missionId('task-9003'),
    repositoryId: repositoryId('repo-parallix'),
    title: 'writes outlive close',
    status: 'review',
    rawStatus: 'review',
    assignee: agentFamily('claude'),
    labels: [],
    checkpoints: [],
    netEngineeringLines: 0,
    closedAt: null,
    review: null,
  }));
}

test('drain resolves only after an in-flight aggregate write has settled', async t => {
  const dir = mkdtemp('task-2339-drain-');
  const database = new SqliteDatabaseAdapter();
  const store = new SqliteMissionStore(database);
  t.after(async () => {
    try { await store.drain(); await database.close(); }
    finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  const databasePath = path.join(dir, 'parallix.db');
  copyMigratedSchema(databasePath);
  await database.open({ path: databasePath });

  const order: string[] = [];
  const writing = store.save(minimalMission(), null).then(() => order.push('write'));
  const drained = store.drain().then(() => order.push('drain'));

  await Promise.all([writing, drained]);
  assert.deepEqual(order, ['write', 'drain'], 'drain must not resolve before the write settles');

  // Draining a quiet store is a no-op. Teardown closes it after draining.
  await store.drain();
});

test('the review loop awaits its stage-stats write before moving on', async () => {
  const order: string[] = [];
  let settleStats: () => void = () => {};
  const statsSettled = new Promise<void>((resolve) => { settleStats = resolve; });
  const fake = fakeReviewLoopPorts({
    slug: 'task-999',
    agents: {
      launch: async () => ({ agent: 'codex', result: {} }),
      recordStage: async () => {
        order.push('stats:start');
        setTimeout(() => { order.push('stats:end'); settleStats(); }, 5).unref?.();
        return statsSettled;
      },
    },
    artifacts: {
      consumeReviewer: async () => {
        order.push('consume');
        return { consumed: true, ok: true as const, reviewState: 'APPROVED' };
      },
    },
  });

  await runReviewLoop({ slug: 'task-999', implementer: 'claude', actionLimit: 40, skipReviewPreparation: true }, fake.ports);

  const statsEnd = order.indexOf('stats:end');
  const consume = order.indexOf('consume');
  assert.ok(statsEnd !== -1, `stats write never ran: ${order.join(', ')}`);
  assert.ok(consume !== -1, `artifacts were never consumed: ${order.join(', ')}`);
  assert.ok(
    statsEnd < consume,
    `the stats write must settle before the next stage runs, got: ${order.join(', ')}`,
  );
});
