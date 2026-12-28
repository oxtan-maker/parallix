import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { verificationEnvironment } from '../../../src/adapters/config/verification-environment.js';
import { probeProcessLiveness, processStartIdentity } from '../../../src/adapters/process/process-liveness.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteCustomAgentLeaseRepository } from '../../../src/adapters/sqlite/custom-agent-lease-repository.js';
import { createTask } from '../../fixtures/e2e-lifecycle-fixture.js';
import { runtime, configure, rows, draft, status } from '../../fixtures/runtime-scenario.js';
import { during, operations, inherited, writeAs } from '../../fixtures/runtime-process.js';

const leases = (home: string) => rows(home, "SELECT lease_id, launcher_pid FROM custom_agent_leases WHERE resource = 'agents'");
const custom = [...draft, '--agent', 'custom'];

test('UC-3.2 recover stale capacity after worker loss and repair the route in the mission checkout', async t => {
  await runtime('crash', async scenario => {
    const { stateHome, repoRoot, px } = scenario;
    configure(repoRoot, { agents: { maxConcurrentCustom: 1 } });
    await during(scenario, draft, 'crash', async running => {
      const original = operations(stateHome).at(-1)!;
      assert.ok(original.owner);
      assert.equal(leases(stateHome)[0].launcher_pid, original.owner.pid);
      assert.equal(probeProcessLiveness(original.owner.pid, original.owner.identity), true);
      process.kill(original.owner.pid, 'SIGKILL');
      assert.match(await running.finish(1), /Workflow owner exited/);
    });
    assert.equal(operations(stateHome).at(-1)?.phase, 'interrupted');
    assert.equal(leases(stateHome).length, 1);
    const checkout = scenario.worktreePath('task-42');
    await t.test('a valid primary policy cannot authorize a missing model in the linked checkout', () => {
      configure(checkout, { agents: { models: { custom: '', codex: 'stub-codex' } } });
      assert.match(px(draft, 'fail'), /custom has no configured model/);
      assert.equal(operations(stateHome).at(-1)?.providerStarted, false);
      configure(checkout, { agents: { models: { custom: 'repaired/model', codex: 'stub-codex' } } });
    });
    assert.match(px(draft), /Next: px active/);
    assert.deepEqual(operations(stateHome).map(op => op.phase), ['interrupted', 'blocked', 'completed']);
    assert.deepEqual(leases(stateHome), []);
    assert.match(px(status), /Mission status: refined/);
  });
});

// The intermediate parent exits before stop. The kernel can only identify
// this independent node:test worker by its inherited workflow attribution.
function reparent(env: NodeJS.ProcessEnv) {
  const script = "require('node:test')('held', () => new Promise(resolve => setTimeout(resolve, 30000)))";
  const launch = spawnSync(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(script)}],
      { detached: true, stdio: 'ignore' });
    child.unref();
    console.log(child.pid);
  `], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(launch.status, 0, launch.stderr);
  const pid = Number(launch.stdout);
  const identity = processStartIdentity(pid);
  assert.ok(identity);
  return { pid, alive: () => probeProcessLiveness(pid, identity) };
}

test('UC-1/UC-3.2 stop reaps attributed work while the other drafter and replacement remain independent (TASK-2875)', async t => {
  await runtime('capacity', async scenario => {
    const { stateHome, repoRoot, px, worker } = scenario;
    createTask(repoRoot, 'task-43', 'Fix a second greeting');
    configure(repoRoot, { agents: { maxConcurrentCustom: 1 } }, { draft: ['custom', 'codex'] });
    await during(scenario, custom, 'first', async first => {
      const [original] = operations(stateHome);
      const [old] = leases(stateHome);
      assert.equal(old.launcher_pid, original.owner?.pid);
      assert.match(px(custom, 'fail'), /owns this mission/);
      await during(scenario, ['draft', 'task-43', '--agent', 'custom'], 'other', async other => {
        const second = operations(stateHome)[1];
        assert.equal(second.missionId, 'task-43');
        assert.equal(second.phase, 'executing');
        assert.deepEqual(leases(stateHome), [old]);
        await t.test('stop follows verification tags but respects explicit ownership and generation', check => {
          const launch = (env: NodeJS.ProcessEnv) => {
            const child = reparent(env);
            check.after(() => { if (child.alive()) { process.kill(child.pid, 'SIGKILL'); } });
            assert.equal(child.alive(), true);
            return child;
          };
          const env = { ...worker.env, ...inherited(original) };
          const gate = verificationEnvironment(resolveConfiguration(env).forwardedEnvironment);
          assert.equal(gate.PARALLIX_WORKFLOW_OPERATION, undefined);
          assert.equal(gate.PARALLIX_WORKFLOW_GENERATION, undefined);
          assert.equal(gate.PARALLIX_AGENT_LAUNCH, undefined);
          const direct = launch(env);
          const verification = launch(gate);
          const nested = launch({ ...gate, ...inherited(second) });
          const newer = launch({ ...env, PARALLIX_WORKFLOW_GENERATION: String(original.generation + 1) });
          assert.match(px(['stop', 'task-42']), /owned-work shutdown confirmed/);
          assert.equal(direct.alive(), false);
          assert.equal(verification.alive(), false);
          assert.equal(nested.alive(), true);
          assert.equal(newer.alive(), true);
        });
        await first.finish(1);
        assert.equal(operations(stateHome)[0].phase, 'stopped');
        assert.equal(operations(stateHome)[0].generation, original.generation + 1);
        assert.equal(operations(stateHome)[1].phase, 'executing');
        await during(scenario, custom, 'replacement', async replacement => {
          const [current] = leases(stateHome);
          assert.notEqual(current.lease_id, old.lease_id);
          assert.equal(current.launcher_pid, operations(stateHome)[2].owner?.pid);
          const stale = ['goal', 'set', '--goal', 'Overwrite newer work', '--why', 'stale'];
          const missions = () => rows(stateHome, 'SELECT id, version, assignee FROM missions ORDER BY id');
          const before = missions();
          assert.match(writeAs(scenario, original, stale, 1), /fenced or stopped/);
          assert.deepEqual(missions(), before);
          // Replay the expired launcher's delayed release via the real lease owner.
          const db = new SqliteDatabaseAdapter();
          await db.open({ path: path.join(stateHome, 'parallix.db') });
          try { new SqliteCustomAgentLeaseRepository(db).release(String(old.lease_id)); }
          finally { await db.close(); }
          assert.deepEqual(leases(stateHome), [current]);
          other.release();
          assert.match(await other.finish(0), /capacity is saturated; switching/);
          assert.deepEqual(leases(stateHome), [current]);
          replacement.release();
          assert.match(await replacement.finish(0), /Next: px active/);
        });
      });
    });
    assert.deepEqual(leases(stateHome), []);
    assert.deepEqual(operations(stateHome).map(op => op.phase), ['stopped', 'completed', 'completed']);
    assert.match(px(status), /Goal: Fix the greeting/);
    assert.match(px(['status', 'task-43']), /Mission status: refined/);
  });
});
