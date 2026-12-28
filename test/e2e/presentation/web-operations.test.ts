import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { missionId } from '../../../src/domain/mission.js';
import type { WebBoardAnalytics, WebBoardSnapshot, WebMissionDetail } from '../../../src/interfaces/web/transport.js';
import { seedBoardLoading } from '../../fixtures/board-loading-state.js';
import { duringAssignment, prepareAssignments, workflow } from '../../fixtures/operations.js';
import { submitBoardCommand, withBoard, withBoardHost } from '../../fixtures/workflow-browser.js';
import { until } from '../../fixtures/workflow-wait.js';

test('Board endpoints deliver complete cold and concurrent warm responses within 200 ms', { timeout: 35000 }, async t => {
  await workflow('noCalls', async scenario => {
    const seeded = await seedBoardLoading(path.join(scenario.stateHome, 'board-latency'));
    const id = missionId('task-9001');
    const samples: Array<{ phase: string; endpoint: string; ms: number }> = [];
    const worker = { ...scenario.worker, env: { ...scenario.worker.env, PARALLIX_HOME: seeded.home,
      PARALLIX_TEST_DATABASE_HOME: seeded.home,
      PARALLIX_TEST_GIT_READ_ROOTS: JSON.stringify([seeded.root]),
    } };
    await withBoardHost({ ...scenario, repoRoot: seeded.root, worker }, async url => {
      const read = async <T>(endpoint: string, phase?: string): Promise<T> => {
        const start = performance.now();
        const response = await fetch(new URL(endpoint, url), { signal: AbortSignal.timeout(5000) });
        const body = await response.json();
        if (phase) { samples.push({ phase, endpoint, ms: performance.now() - start }); }
        if (response.status !== 200) { assert.fail(`${endpoint} returned ${response.status}: ${JSON.stringify(body)}`); }
        return body;
      };
      const snapshot = '/api/board';
      const analytics = `${snapshot}/analytics`;
      const detail = `${snapshot}/${id}/detail`;
      const readAll = async (phase: string) => {
        const [board, history, mission] = await Promise.all([
          read<WebBoardSnapshot>(snapshot, phase), read<WebBoardAnalytics>(analytics, phase),
          read<WebMissionDetail>(detail, phase),
        ]);
        assert.equal(board.kind, 'board-snapshot');
        assert.equal(board.stages.flatMap(stage => stage.cards).length, 100);
        assert.equal(board.freshness.state, 'fresh');
        assert.equal(history.kind, 'board-analytics');
        assert.equal(history.repositoryId, board.repositoryId);
        assert.equal(typeof history.metrics.health.state, 'string');
        assert.equal(mission.kind, 'mission-detail');
        assert.equal(mission.missionId, id);
        assert.equal(mission.freshness.state, 'fresh');
        assert.deepEqual(mission.checkpointEvidence, []);
        return board.freshness.revision;
      };
      const revision = await readAll('cold');
      await until(async () => (await read<WebBoardAnalytics>(analytics)).freshness.state === 'fresh', 'fresh board analytics');
      for (let round = 1; round <= 3; round++) {
        await Promise.all([readAll(`warm-${round}`), readAll(`warm-${round}`)]);
      }

      const database = new SqliteDatabaseAdapter();
      await database.open({ path: path.join(seeded.home, 'parallix.db') });
      try {
        const store = new SqliteMissionStore(database);
        const loaded = await store.load(id);
        assert.equal(loaded.kind, 'found');
        const title = 'Board latency fixture updated';
        await store.save({ ...loaded.mission, title }, loaded.version);
        await until(async () => {
          const board = await read<WebBoardSnapshot>(snapshot);
          return board.freshness.state === 'fresh' && board.freshness.revision !== revision
            && board.stages.some(stage => stage.cards.some(card => card.id === id && card.title === title));
        }, 'updated title and fresh board revision');
      } finally { await database.close(); }
      const missing = await fetch(new URL(`${snapshot}/task-9999/detail`, url));
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).kind, 'board-snapshot-error');
      t.diagnostic(JSON.stringify(samples));
      assert.deepEqual(samples.filter(({ ms }) => ms >= 200), [], 'Every full response must finish within 200 ms');
    });
  });
});

test('UC-8.3 pending gate repair stays current on reload and Resume review reruns the gate (TASK-2858)', { timeout: 40000 }, async () => {
  await workflow('retainedGate', async scenario => {
    const { px } = scenario;
    prepareAssignments(scenario);
    assert.match(px(['active', 'task-42'], 'fail'), /Declared gate "bash hello.sh" failed/);
    const pending = px(['status', 'task-42']);
    assert.match(pending, /harness verified: false[\s\S]*carried from CP-1/);
    assert.match(px(['lead', '--dry-run']), /board offers px review task-42/);
    await withBoard(scenario, async page => {
      const card = page.getByRole('article', { name: /^task-42:/ });
      const plan = card.getByRole('button', { name: /1\/2 completed · Current: CP-2/ });
      await plan.waitFor();
      await page.reload();
      await plan.click();
      const dialog = page.getByRole('dialog', { name: /Checkpoint evidence/ });
      assert.match(await dialog.innerText(), /CP-2 · current/);
      assert.match(await dialog.innerText(), /bash hello.sh/);
      await page.keyboard.press('Escape');
      const attention = page.getByRole('region', { name: /NEEDS YOU NEXT/ })
        .locator('[data-board-card="task-42"]').filter({ hasText: 'px review task-42' });
      const stale = { kind: 'review:submit', missionId: 'task-42', missionStatusAtRequest: 'refined', requestKey: 'stale-resume' };
      assert.equal((await submitBoardCommand(page, stale, false)).code, 403);
      assert.equal((await submitBoardCommand(page, { ...stale, actor: 'operator' })).code, 400);
      const refusal = await submitBoardCommand(page, stale);
      assert.equal(refusal.code, 409);
      assert.match(refusal.result.error.message, /Mission status changed/);
      await attention.locator('[data-action-kind="review:submit"]').click();
      await card.getByRole('button', { name: /2\/2 completed/ }).waitFor({ timeout: 15000 });
      await card.locator('[data-action-kind="integrate:merge"]').waitFor({ timeout: 15000 });
    });
    const status = px(['status', 'task-42']);
    assert.match(status, /\[x\] CP-2: Repair incident .*bash hello.sh[\s\S]*harness verified: true/);
    assert.match(status, /Review: round 1, phase approved, disposition APPROVED/);
    const repair = JSON.parse(px(['status', 'task-42', '--json'])).checkpoints.at(-1);
    assert.equal(repair.repairCompleted, true);
    assert.match(px(['lead', '--dry-run']), /task-42 .*Human review is due/);
  });
});

test('UC-2.1 a stale cancellation dialog protects newly started work and deletes only the confirmed neighbor', { timeout: 35000 }, async () => {
  await workflow('cancelDuringLaunch', async scenario => {
    prepareAssignments(scenario, [42, 43]);
    const { px } = scenario;
    await withBoard(scenario, async page => {
      const first = page.getByRole('article', { name: /^task-42:/ });
      const second = page.getByRole('article', { name: /^task-43:/ });
      const open = first.locator('[data-action-kind="mission:cancel"]');
      const dialog = page.getByRole('dialog', { name: 'Confirm cancelling task-42' });
      await open.click();
      await dialog.locator('[data-cancel-keep]:focus').waitFor();
      await page.keyboard.press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      await open.click();
      await dialog.waitFor();
      await duringAssignment(scenario, 'task-42', async () => {
        await first.locator('[data-action-kind="workflow:stop"]').waitFor({ timeout: 10000 });
        await dialog.getByRole('button', { name: 'delete task-42 lifecycle rows' }).click();
        await dialog.getByText(/Cancellation was not sent/).waitFor();
        await page.keyboard.press('Escape');
      });
      await second.locator('[data-action-kind="mission:cancel"]').click();
      await page.getByRole('button', { name: 'delete task-43 lifecycle rows' }).click();
      await second.waitFor({ state: 'detached' });
      await page.reload();
      await first.waitFor();
      assert.equal(await second.count(), 0);
    });
    assert.equal(JSON.parse(px(['status', 'task-43', '--json'])).version, null);
    assert.match(px(['lead', '--dry-run']), /Worker unavailable.*board offers px active task-42/);
  });
});

test('Board host starts and preserves retry backoff when a database wake overlaps the failed warm-up', { timeout: 15000 }, async t => {
  await workflow('noCalls', async scenario => {
    scenario.worker.env.PARALLIX_TEST_HOLD_BOARD_OBSERVER = '1';
    await withBoardHost(scenario, async url => {
      const shell = await fetch(url, { signal: AbortSignal.timeout(3000) });
      assert.equal(shell.status, 200);
      assert.match(await shell.text(), /name="px-csrf"/);
      await until(() => fs.existsSync(path.join(scenario.stateHome, 'board-observer.entered')), 'board warm-up request', 3000);
      const release = path.join(scenario.stateHome, 'board-observer.release');
      const retry = path.join(scenario.stateHome, 'board-observer-retry.entered');
      // Trigger the real database watcher while the first read is still held.
      const now = new Date();
      fs.utimesSync(path.join(scenario.stateHome, 'parallix.db'), now, now);
      fs.writeFileSync(release, 'fail warm-up');
      // Wait for the subscription retry before making an HTTP read of our own.
      await until(() => fs.existsSync(retry), 'board subscription retry', 6000);
      const retryDelay = fs.statSync(retry).mtimeMs - fs.statSync(release).mtimeMs;
      t.diagnostic(`Board retried ${retryDelay.toFixed(1)} ms after warm-up release`);
      assert.ok(retryDelay >= 1000, 'Database wake bypassed the two-second retry cadence');
      fs.writeFileSync(path.join(scenario.stateHome, 'board-observer-retry.release'), 'fail retry');
      const response = await fetch(new URL('/api/board', url), { signal: AbortSignal.timeout(3000) });
      assert.equal(response.status, 503);
      const body = await response.json();
      assert.equal(body.kind, 'board-snapshot-error');
      assert.deepEqual(body.error, { kind: 'unavailable', message: 'Scripted board observer failure' });
    });
  });
});
