import { resolveConfiguration } from '../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env };
// Custom capacity contract: cross-repo capacity leases and lease liveness identity.
//
// Behavior-owned suite (TASK-2622.11). Legacy case names are unchanged.

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { initCustomAdmissionState, tryAcquireCustomCapacity, resetCustomCapacity, type CustomCapacityReservation } from '../../../../src/adapters/agents/custom-capacity.js';
import { clearCustomAdmissionStateCache } from '../../../../src/adapters/sqlite/custom-admission-state.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { processIdentity, isSameLiveProcess } from '../../../../src/adapters/process/process-liveness.js';

describe('Custom capacity across repositories', () => {
  test('repositories sharing PARALLIX_HOME share custom capacity', async (t) => {
    const home = registeredMkdtemp('custom-capacity-home-');
    const roots = ['one', 'two'].map(name => registeredMkdtemp(`custom-capacity-${name}-`));
    for (const root of roots) fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { maxConcurrentCustom: 1 } } }));
    const oldHome = environment.PARALLIX_HOME;
    environment.PARALLIX_HOME = home;
    t.after(async () => { await resetCustomCapacity(resolveConfiguration(environment)); environment.PARALLIX_HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });
    const first = await tryAcquireCustomCapacity(roots[0], resolveConfiguration(environment));
    assert.ok(first);
    assert.equal(await tryAcquireCustomCapacity(roots[1], resolveConfiguration(environment)), null);
    first.release();
  });
});

describe('Custom capacity lease liveness identity', () => {
  test('a lease liveness identity rejects a reused PID', () => {
    const identity = processIdentity(process.pid);
    assert.ok(identity);
    assert.equal(isSameLiveProcess(process.pid, identity.startId), true);
    assert.equal(isSameLiveProcess(process.pid, `${Number(identity.startId) + 1}`), false);
  });
});

describe('Replica-pool capacity enforcement', () => {
  test('admission fills distinct replicas in pool order under either overall policy (px-0103.01)', async t => {
    const root = registeredMkdtemp('custom-capacity-pool-');
    const reservations: CustomCapacityReservation[] = [];
    const config = resolveConfiguration({ PARALLIX_CUSTOM_ADMISSION_HOME: root });
    t.after(async () => {
      for (const reservation of reservations) reservation.release();
      await clearCustomAdmissionStateCache();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const replicaPools = { logical: [
      { id: 'replica-a', model: 'serving', capacity: 1 },
      { id: 'replica-b', model: 'serving', capacity: 2 },
    ] };
    const acquire = async () => {
      const reservation = await tryAcquireCustomCapacity(root, config, 'logical');
      if (reservation) reservations.push(reservation);
      return reservation;
    };
    for (const maxConcurrentCustom of [undefined, 2]) {
      fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
        adapters: { agents: { maxConcurrentCustom, replicaPools } },
      }));
      assert.ok(await acquire());
      assert.ok(await acquire());
      if (maxConcurrentCustom === undefined) assert.ok(await acquire());
      assert.equal(await acquire(), null);
      const { db } = await initCustomAdmissionState(config);
      const ids = await db.query<{ replica_id: string }>('SELECT replica_id FROM custom_agent_leases ORDER BY rowid');
      assert.deepEqual(ids.map(row => row.replica_id), maxConcurrentCustom === undefined
        ? ['replica-a', 'replica-b', 'replica-b'] : ['replica-a', 'replica-b']);
      // Stickiness (px-0103.02): the reservation exposes the allocated replica so the launch path can bind the serving model.
      assert.ok(reservations.every(r => r.replica && typeof r.replica.id === 'string' && typeof r.replica.model === 'string'));
      for (const reservation of reservations.splice(0)) reservation.release();
    }
  });

  test('continuation prefers a free previous replica and immediately falls back when it is full (px-0103.02)', async t => {
    const root = registeredMkdtemp('custom-capacity-preference-');
    const config = resolveConfiguration({ PARALLIX_CUSTOM_ADMISSION_HOME: root });
    const reservations: CustomCapacityReservation[] = [];
    t.after(async () => {
      for (const reservation of reservations) reservation.release();
      await clearCustomAdmissionStateCache();
      fs.rmSync(root, { recursive: true, force: true });
    });
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      adapters: { agents: { maxConcurrentCustom: 2, replicaPools: { logical: [
        { id: 'first', model: 'serving-a', capacity: 1 },
        { id: 'previous', model: 'serving-b', capacity: 1 },
      ] } } },
    }));
    const acquire = async () => {
      const reservation = await tryAcquireCustomCapacity(root, config, 'logical', 'previous');
      assert.ok(reservation);
      reservations.push(reservation);
      return reservation;
    };
    const previous = await acquire();
    assert.equal(previous.replica?.id, 'previous');
    const { db } = await initCustomAdmissionState(config);
    await db.execute("UPDATE custom_agent_leases SET child_pid = ?, child_start_id = ? WHERE replica_id = ?", [
      process.pid, 'stale-child-identity', 'previous',
    ]);
    // While the launcher is alive, an exited child cannot free the pooled slot.
    const fallback = await acquire();
    assert.equal(fallback.replica?.id, 'first');
    previous.release();
    assert.equal((await acquire()).replica?.id, 'previous');
  });

  test('replica capacity one rejects a second lease below the overall limit (px-0103)', async (t) => {
    const home = registeredMkdtemp('custom-capacity-replica-home-');
    const root = registeredMkdtemp('custom-capacity-replica-root-');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      adapters: { agents: { maxConcurrentCustom: 4, replicaPools: { 'test-model': [{ id: 'replica-a', model: 'serving-v1', capacity: 1 }] } } }
    }));
    const oldHome = environment.PARALLIX_HOME;
    environment.PARALLIX_HOME = home;
    t.after(async () => { await resetCustomCapacity(resolveConfiguration(environment)); environment.PARALLIX_HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
    const config = resolveConfiguration(environment);
    const first = await tryAcquireCustomCapacity(root, config, 'test-model');
    assert.ok(first);
    const second = await tryAcquireCustomCapacity(root, config, 'test-model');
    assert.equal(second, null);
    first.release();
    const third = await tryAcquireCustomCapacity(root, config, 'test-model');
    assert.ok(third);
    third.release();
  });

  test('replica-pool capacity two allows two concurrent leases (px-0103)', async (t) => {
    const home = registeredMkdtemp('custom-capacity-replica2-home-');
    const root = registeredMkdtemp('custom-capacity-replica2-root-');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      adapters: { agents: { replicaPools: { 'model-b': [{ id: 'replica-b', model: 'serving-v2', capacity: 2 }] } } }
    }));
    const oldHome = environment.PARALLIX_HOME;
    environment.PARALLIX_HOME = home;
    t.after(async () => { await resetCustomCapacity(resolveConfiguration(environment)); environment.PARALLIX_HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
    const config = resolveConfiguration(environment);
    const first = await tryAcquireCustomCapacity(root, config, 'model-b');
    assert.ok(first);
    const second = await tryAcquireCustomCapacity(root, config, 'model-b');
    assert.ok(second);
    const third = await tryAcquireCustomCapacity(root, config, 'model-b');
    assert.equal(third, null);
    first.release();
    second.release();
  });

  test('anonymous leases without pool are unlimited when no maxConcurrentCustom (px-0103)', async (t) => {
    const home = registeredMkdtemp('custom-capacity-anon-home-');
    const root = registeredMkdtemp('custom-capacity-anon-root-');
    // No maxConcurrentCustom, no replicaPools for this model
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      adapters: { agents: {} }
    }));
    const oldHome = environment.PARALLIX_HOME;
    environment.PARALLIX_HOME = home;
    t.after(async () => { await resetCustomCapacity(resolveConfiguration(environment)); environment.PARALLIX_HOME = oldHome; fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(root, { recursive: true, force: true }); });
    const config = resolveConfiguration(environment);
    const first = await tryAcquireCustomCapacity(root, config, 'unknown-model');
    assert.ok(first);
    const second = await tryAcquireCustomCapacity(root, config, 'unknown-model');
    assert.ok(second);
    first.release();
    second.release();
  });
});
