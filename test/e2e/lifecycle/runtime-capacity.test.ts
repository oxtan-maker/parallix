import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTask } from '../../fixtures/e2e-lifecycle-fixture.js';
import { configure, draft, rows, runtime, status, createPeerRepository, restorePreReplicaSchema } from '../../fixtures/runtime-scenario.js';
import { during, operations } from '../../fixtures/runtime-process.js';

test('UC-1/UC-3.2 stopping a queued draft in another repository preserves the occupied slot and allows a retry', async t => {
  await runtime('queue', async scenario => {
    const { stateHome, repoRoot, worker, px } = scenario;
    configure(repoRoot, { agents: { maxConcurrentCustom: 1 } });
    const peer = createPeerRepository(repoRoot);
    fs.mkdirSync(path.join(peer, 'backlog/tasks'), { recursive: true });
    createTask(peer, 'task-43', 'Second greeting');
    // While the first holder is live the lower limit still governs.
    configure(peer, { agents: { maxConcurrentCustom: 2, models: { custom: 'another/model', codex: 'stub-codex' } } });
    const leases = () => rows(stateHome, "SELECT lease_id, repository_root, capacity FROM custom_agent_leases WHERE resource = 'agents'");
    const waiting = () => {
      const current = operations(stateHome).at(-1);
      if (current?.missionId !== 'task-43' || current.phase !== 'executing') { return false; }
      const [row] = rows(stateHome, "SELECT snapshot_json FROM execution_activity WHERE mission_id='task-43'");
      if (!row) { return false; }
      const snapshot = JSON.parse(String(row.snapshot_json));
      return snapshot.operationId === current.id && snapshot.frames.at(-1)?.event.phase === 'waiting';
    };
    await during(scenario, draft, 'busy', async busy => {
      const [slot] = leases();
      assert.equal(slot.repository_root, repoRoot);
      assert.equal(slot.capacity, 1);
      await t.test('a live anonymous lease survives the CLI replica upgrade (PX-0103.01)', () => {
        restorePreReplicaSchema(stateHome);
        px(status);
        assert.deepEqual(leases(), [slot]);
        assert.deepEqual(rows(stateHome, "SELECT replica_id, replica_capacity FROM custom_agent_leases WHERE resource = 'agents'"),
          [{ replica_id: null, replica_capacity: null }]);
        assert.equal(operations(stateHome)[0].phase, 'executing');
      });
      worker.env.PRIMARY_WORKTREE = peer;
      const queued = { ...scenario, repoRoot: peer };
      const request = ['draft', 'task-43'];
      await during(queued, request, waiting, async first => {
        assert.equal(operations(stateHome).at(-1)?.providerStarted, false);
        assert.deepEqual(leases(), [slot]);
        assert.match(px(['stop', 'task-43'], 'ok', peer), /owned-work shutdown confirmed/);
        await first.finish(1);
        assert.deepEqual(leases(), [slot]);
      });
      await during(queued, request, waiting, async retry => {
        assert.equal(fs.readFileSync(path.join(stateHome, 'observed.jsonl'), 'utf8'), '0\n');
        assert.deepEqual(leases(), [slot]);
        busy.release();
        assert.match(await busy.finish(0), /Next: px active/);
        assert.match(await retry.finish(0), /waiting for an available slot/);
      });
      assert.match(px(['status', 'task-43'], 'ok', peer), /Mission status: refined/);
      worker.env.PRIMARY_WORKTREE = repoRoot;
    });
    assert.deepEqual(leases(), []);
    assert.deepEqual(operations(stateHome).map(op => [op.missionId, op.phase]), [
      ['task-42', 'completed'], ['task-43', 'stopped'], ['task-43', 'completed'],
    ]);
    assert.match(px(status), /Mission status: refined/);
  });
});
