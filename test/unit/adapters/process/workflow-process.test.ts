import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { WorkflowProcessAdapter, workflowProcessSystem as system } from '../../../../src/adapters/process/workflow-process.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import type { WorkflowOperation } from '../../../../src/domain/workflow-operation.js';

for (const observation of ['live owner', 'inaccessible group', 'unavailable process listing', 'unreadable group member'] as const) {
  test(`workflow liveness preserves authoritative absence: ${observation} (PX-0095.06)`, async t => {
    t.mock.method(system, 'probeProcessLiveness', () => observation === 'live owner');
    t.mock.method(system, 'readFile', async () => { throw Object.assign(new Error('Cannot read stat'), { code: 'EACCES' }); });
    t.mock.method(system, 'kill', () => {
      if (observation === 'inaccessible group') { throw Object.assign(new Error('Cannot probe group'), { code: 'EPERM' }); }
      return true;
    });
    t.mock.method(system, 'readdir', async () => {
      if (observation === 'unavailable process listing') { throw new Error('Cannot list processes'); }
      return ['101'];
    });
    const adapter = new WorkflowProcessAdapter({ command: 'unused', args: [] }, '/unused', resolveConfiguration({}));
    assert.equal(await adapter.alive({ pid: 100, identity: '1000' }), observation === 'live owner' ? true : null);
  });
}

test('stop signals descendants and reparented group members, preserves other missions and rejects recycled PID (TASK-2750 F9)', async t => {
  const live = new Map([[100, '1000'], [101, '1001'], [102, '1002'], [200, '2000']]);
  const signals: Array<[number, string | number]> = [];
  t.after(() => mock.restoreAll());
  mock.method(system, 'processStartIdentity', (pid: number) => live.get(pid) ?? null);
  mock.method(system, 'probeProcessLiveness', (pid: number, identity: string | null | undefined) => live.get(pid) === identity);
  mock.method(system, 'pause', async () => {});
  mock.method(system, 'readdir', async () => [...live.keys()].map(String));
  mock.method(system, 'readFile', async (file: string) => {
    const pid = Number(file.split('/')[2]);
    if (file.endsWith('/children')) { return pid === 100 ? '101' : ''; }
    const fields = Array<string>(20).fill('0'); fields[0] = 'S'; fields[2] = pid < 200 ? '100' : '200';
    return `${pid} (worker) ${fields.join(' ')}`;
  });
  mock.method(system, 'kill', (pid: number, signal: NodeJS.Signals | 0) => {
    signals.push([pid, signal]);
    if (signal === 'SIGTERM') { live.delete(pid); }
    if (signal === 0 && ![...live.keys()].some(p => p < 200 && pid === -100)) {
      throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
    }
    return true;
  });
  const adapter = new WorkflowProcessAdapter({ command: 'unused', args: [] }, '/unused', resolveConfiguration({}));
  assert.equal(await adapter.stop({ pid: 100, identity: 'wrong' }), false);
  assert.deepEqual(signals.filter(([, signal]) => signal !== 0), []);
  assert.equal(await adapter.stop({ pid: 100, identity: '1000' }), true);
  assert.deepEqual(signals.filter(([, signal]) => signal === 'SIGTERM').map(([pid]) => pid).sort(), [100, 101, 102]);
  assert.equal(live.has(200), true);
});

test('launch surfaces spawn failure and stop delegates attributed external effects (TASK-2750 F7)', async t => {
  t.after(() => mock.restoreAll());
  const child = new EventEmitter();
  mock.method(system, 'spawn', () => { queueMicrotask(() => child.emit('error', new Error('cannot spawn'))); return child; });
  const adapter = new WorkflowProcessAdapter({ command: 'unused', args: [] }, '/unused', resolveConfiguration({}), async () => false, async () => true);
  await assert.rejects(() => adapter.launch('operation'), /cannot spawn/);
  assert.equal(await adapter.stopEffects({} as never), true);
  assert.equal(await adapter.effectsSettled({} as never), false);
});

for (const outcome of ['terminated', 'recycled', 'permission-denied'] as const) {
  test(`stop escalates a SIGTERM-resistant provider safely: ${outcome} (TASK-2750)`, async t => {
    t.after(() => mock.restoreAll());
    const live = new Map([[100, '1000'], [101, '1001'], [102, '1002'], [200, '2000']]);
    const signals: Array<[number, NodeJS.Signals | 0]> = [];
    let polls = 0;
    mock.method(system, 'processStartIdentity', (pid: number) => live.get(pid) ?? null);
    mock.method(system, 'probeProcessLiveness', (pid: number, identity: string) => live.get(pid) === identity);
    mock.method(system, 'pause', async () => {
      polls++;
      if (outcome === 'recycled' && polls === 40) { live.set(101, '9999'); }
    });
    mock.method(system, 'readdir', async () => [...live.keys()].map(String));
    mock.method(system, 'readFile', async (file: string) => {
      const pid = Number(file.split('/')[2]);
      if (file.endsWith('/children')) { return pid === 100 ? '101' : ''; }
      const fields = Array<string>(20).fill('0');
      fields[0] = 'S'; fields[2] = pid < 200 ? '100' : '200';
      return `${pid} (provider) ${fields.join(' ')}`;
    });
    mock.method(system, 'kill', (pid: number, signal: NodeJS.Signals | 0) => {
      if (signal === 0) {
        if (![...live.keys()].some(member => member < 200 && pid === -100)) {
          throw Object.assign(new Error('No such process'), { code: 'ESRCH' });
        }
        return true;
      }
      signals.push([pid, signal]);
      if (signal === 'SIGKILL') {
        if (outcome === 'permission-denied') { throw new Error('EPERM'); }
        live.delete(pid);
      }
      return true;
    });
    const adapter = new WorkflowProcessAdapter({ command: 'unused', args: [] }, '/unused', resolveConfiguration({}));
    assert.equal(await adapter.stop({ pid: 100, identity: '1000' }), outcome === 'terminated');
    assert.equal(polls, outcome === 'terminated' ? 41 : 80);
    assert.deepEqual(signals.filter(([, signal]) => signal === 'SIGKILL').map(([pid]) => pid),
      outcome === 'recycled' ? [102, 100] : [102, 101, 100]);
    assert.equal(live.has(200), true, 'another mission must survive escalation');
    if (outcome === 'recycled') { assert.equal(live.get(101), '9999'); }
  });
}

test('stop remains pending when permission prevents freezing its owner (TASK-2750)', async t => {
  t.after(() => mock.restoreAll());
  mock.method(system, 'processStartIdentity', () => '1000');
  mock.method(system, 'probeProcessLiveness', () => true);
  mock.method(system, 'readFile', async () => '100 (provider) S 0 100');
  mock.method(system, 'pause', async () => {});
  mock.method(system, 'kill', () => { throw new Error('EPERM'); });
  const adapter = new WorkflowProcessAdapter({ command: 'unused', args: [] }, '/unused', resolveConfiguration({}));
  assert.equal(await adapter.stop({ pid: 100, identity: '1000' }), false);
});

for (const outcome of ['forced exit', 'recycled PID', 'unconfirmed exit'] as const) {
  test(`stop fences detached test workers by operation, generation and start identity: ${outcome} (TASK-2875)`, async t => {
    t.after(() => mock.restoreAll());
    const operation = { id: 'workflow-one', generation: 3 } as WorkflowOperation;
    const current = 'PARALLIX_WORKFLOW_OPERATION=workflow-one\0PARALLIX_WORKFLOW_GENERATION=3\0';
    const verification = 'PARALLIX_VERIFICATION_WORKFLOW=3:workflow-one\0';
    const environments = new Map([
      [101, current],
      [102, verification],
      [201, current.replace('workflow-one', 'workflow-two')],
      [202, current.replace('GENERATION=3', 'GENERATION=30') + verification],
      [203, 'NODE_TEST_CONTEXT=child-v8\0'],
      [204, current.replace('GENERATION=3\0', 'GENERATION=\0') + verification],
    ]);
    const live = new Map([...environments.keys()].map(pid => [pid, String(pid + 1000)]));
    const signals: Array<[number, NodeJS.Signals]> = [];
    let polls = 0;
    mock.method(system, 'readdir', async () => [...live.keys()].map(String));
    mock.method(system, 'readFile', async (file: string) => environments.get(Number(file.split('/')[2])) ?? '');
    mock.method(system, 'processStartIdentity', (pid: number) => live.get(pid) ?? null);
    mock.method(system, 'probeProcessLiveness', (pid: number, identity: string) =>
      live.get(pid) === identity ? (pid === 102 && outcome === 'unconfirmed exit' ? null : true) : false);
    mock.method(system, 'pause', async () => {
      if (++polls === 40 && outcome === 'recycled PID') {
        live.set(102, '9999');
        environments.set(102, environments.get(203)!);
      }
    });
    mock.method(system, 'kill', (pid: number, signal: NodeJS.Signals) => {
      signals.push([pid, signal]);
      if (pid === 101 && signal === 'SIGTERM') { live.delete(pid); }
      if (signal === 'SIGKILL') {
        if (outcome === 'unconfirmed exit') { throw new Error('EPERM'); }
        live.delete(pid);
      }
      return true;
    });
    const adapter = new WorkflowProcessAdapter({ command: 'unused', args: [] }, '/unused', resolveConfiguration({}), async () => true);
    assert.equal(await adapter.effectsSettled(operation), false);
    assert.equal(await adapter.stopEffects(operation), outcome !== 'unconfirmed exit');
    assert.equal(polls, { 'forced exit': 41, 'recycled PID': 40, 'unconfirmed exit': 80 }[outcome]);
    assert.deepEqual(signals.filter(([, signal]) => signal === 'SIGTERM'), [[102, 'SIGTERM'], [101, 'SIGTERM']]);
    assert.deepEqual(signals.filter(([, signal]) => signal === 'SIGKILL'), outcome === 'recycled PID' ? [] : [[102, 'SIGKILL']]);
    assert.ok(signals.every(([pid]) => pid < 200));
    assert.deepEqual([...live.keys()].filter(pid => pid >= 200), [201, 202, 203, 204]);
    if (outcome === 'recycled PID') { assert.equal(live.get(102), '9999'); }
    if (outcome === 'unconfirmed exit') {
      assert.equal(await adapter.effectsSettled(operation), false);
      live.delete(102);
      assert.equal(await adapter.stopEffects(operation), true);
    }
    assert.equal(await adapter.effectsSettled(operation), true);
  });
}
