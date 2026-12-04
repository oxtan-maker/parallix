import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { admitDeepInfraDispatch } from '../../../../src/adapters/agents/deepinfra-dispatch.js';
import { runProcessExitObserver } from '../../../../src/adapters/process/process-exit-observer.js';
import { spawnAndTee, SpawnAdmissionRefusedError } from '../../../../src/adapters/process/spawn-tee.js';
import { SqliteDatabaseAdapter } from '../../../../src/adapters/sqlite/database-adapter.js';
import { mockProviderDispatchSockets, requestProviderDispatch } from '../../../fixtures/provider-dispatch-sockets.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

test('a failed provider start callback stops and settles the observed child (px-0097.10 F30)', async t => {
  const failure = new Error('fixture lease write failed');
  const wrapper = Object.assign(new EventEmitter(), { pid: 4322, stdout: new PassThrough(), stderr: new PassThrough() });
  const captured = t.mock.fn();
  mockProviderDispatchSockets(t.mock);
  const stop = t.mock.method(process, 'kill', (_pid: number, signal: string) => {
    wrapper.emit('close', null, signal);
    return true;
  });
  t.mock.method(childProcess, 'spawn', (_command: string, args: string[]) => {
    void requestProviderDispatch(args).then(grant => {
      assert.ok(grant);
      wrapper.stdout.write('provider output\n');
      grant.reply(true);
    });
    return wrapper;
  });
  const result = await spawnAndTee('fixture-provider', [], {
    deepInfraKey: 'fixture-credential',
    launchSignal: AbortSignal.timeout(200),
    stdoutSink: { write() {} },
    capture: { write: captured },
    onSpawn: () => { throw failure; },
  });
  assert.equal(result.error, failure);
  assert.equal(result.stdout, 'provider output\n');
  assert.equal(captured.mock.callCount(), 1);
  assert.deepEqual(stop.mock.calls.map(call => call.arguments), [[-wrapper.pid, 'SIGTERM']]);
});

test('a terminal that stalls before readiness settles before provider start (px-0097.10 F25)', async t => {
  const host = Object.assign(new EventEmitter(), { pid: 4321, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  mockProviderDispatchSockets(t.mock);
  const spawn = t.mock.method(childProcess, 'spawn', (command: string) => {
    assert.equal(command, 'fixture-host');
    return host;
  });
  const stop = t.mock.method(process, 'kill', (_pid: number, signal: string) => {
    host.emit('close', null, signal);
    return true;
  });
  const cleanup = t.mock.fn();
  const started = t.mock.fn();
  const result = await spawnAndTee('fixture-provider', [], {
    admitSpawn: async () => true,
    noOutputWatchdog: { maxNoOutputMs: 25 },
    launchSignal: AbortSignal.timeout(200),
    onSpawn: started,
    terminalHost: { host: () => ({ command: 'fixture-host', args: [], cleanup,
      handoff: { ready: () => false, complete() {}, drained: () => false } }) },
  });
  assert.match(String(result.error), /terminal output relay.*ready.*before provider launch/i);
  assert.equal(result.status, null);
  assert.equal(spawn.mock.callCount(), 1);
  assert.equal(started.mock.callCount(), 0);
  assert.deepEqual(stop.mock.calls.map(call => call.arguments), [[-host.pid, 'SIGTERM']]);
  assert.equal(cleanup.mock.callCount(), 1);
});

for (const [trigger, finding] of [
  ['cancellation', 'F18'], ['drain deadline', 'F23'], ['early host exit', 'F27'], ['pane completion', 'F27'],
]) {
  test(`${trigger} settles the relayed host after the provider exits (px-0097.10 ${finding})`, async t => {
    const providerStatus = trigger === 'cancellation' ? 42 : 0;
    const cancellation = new AbortController();
    const drain = Promise.withResolvers<void>();
    const host = Object.assign(new EventEmitter(), { pid: 4321, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const wrapper = Object.assign(new EventEmitter(), { pid: 4322, stdout: new PassThrough(), stderr: new PassThrough() });
    const flushed = once(host.stdin, 'finish');
    let paneDrained = false;
    const losses: string[] = [];
    const stopped: Array<[number, string]> = [];
    mockProviderDispatchSockets(t.mock);
    t.mock.method(process, 'kill', (pid: number, signal: string) => {
      stopped.push([pid, signal]);
      if (pid === -host.pid) { host.emit('close', null, signal); }
      return true;
    });
    t.mock.method(childProcess, 'spawn', (command: string, args: string[]) => {
      if (command === 'fixture-host') { return host; }
      void requestProviderDispatch(args).then(grant => {
        assert.ok(grant);
        grant.reply(true);
        wrapper.stdout.write('short provider output\n');
        wrapper.emit('close', providerStatus, null);
      });
      return wrapper;
    });
    const result = spawnAndTee('fixture-provider', [], {
      admitSpawn: async () => true, launchSignal: cancellation.signal,
      capture: { write() {}, noteOutputLoss: source => losses.push(source) },
      terminalHost: { host: () => ({ command: 'fixture-host', args: [], cleanup() {},
        handoff: { ready: () => true, drained: () => paneDrained, complete() {
          if (trigger === 'drain deadline') { t.mock.timers.enable({ apis: ['setTimeout'] }); }
          drain.resolve();
        } } }) },
    });
    const deadline = AbortSignal.timeout(350);
    const stalled = new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('Terminal drain did not settle')), { once: true }));
    try {
      await Promise.race([drain.promise, stalled]);
      await Promise.race([flushed, stalled]);
      assert.equal(host.stdin.writableFinished, true);
      if (trigger === 'cancellation') { cancellation.abort(); }
      else if (trigger === 'drain deadline') { t.mock.timers.tick(500); }
      else {
        paneDrained = trigger === 'pane completion';
        host.emit('close', paneDrained ? 0 : null, paneDrained ? null : 'SIGTERM');
      }
      const completed = await Promise.race([result, stalled]) as Awaited<typeof result>;
      assert.equal(completed.status, providerStatus);
      assert.equal(completed.stdout, 'short provider output\n');
      assert.deepEqual(losses, trigger === 'pane completion' ? [] : ['terminal-relay']);
      assert.deepEqual(stopped, ['cancellation', 'drain deadline'].includes(trigger) ? [[-host.pid, 'SIGTERM']] : []);
    } finally { host.emit('close', null, 'SIGTERM'); }
  });
}

for (const [revocation, finding] of [
  ['on grant receipt', 'F14'], ['during the blocklist read', 'F24'],
  ['by clearing the primary during the policy read', 'F26'],
  ['by blocking Standard during the policy read', 'F26'],
]) {
  test(`the spawning observer refuses a grant revoked ${revocation} (px-0097.10 ${finding})`, async t => {
    let received = false;
    let rechecked = false;
    let refusal = false;
    const worktree = registeredMkdtemp('observer-block-authority-');
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    const primary = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
    const target = { agent: 'opencode', provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' };
    const localPath = path.join(worktree, 'agents.local.json');
    fs.mkdirSync(path.join(worktree, 'config'));
    const policyPath = path.join(worktree, 'config/agents.json');
    fs.writeFileSync(policyPath, JSON.stringify({
      steps: { active: { eligible: ['opencode:opencode/deepseek-v4.1-flash-free'] } },
    }));
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { routes: [primary, target] } } }));
    const writeLocalBlock = (blocked: boolean) => fs.writeFileSync(localPath, JSON.stringify({ routeBlocklist: [{ ...primary, blocked }] }));
    const runtimeChange = finding === 'F26';
    const runtimeBlock = (route: typeof primary) => ({ ...route, blocked: 1, until: null, reason: null });
    let rows = runtimeChange ? [runtimeBlock(primary)] : [];
    if (runtimeChange) {
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
        const content = read(...args);
        if (args[0] === policyPath) {
          rows = revocation.includes('clearing') ? [] : [runtimeBlock(primary), runtimeBlock(target)];
        }
        return content;
      });
    } else { writeLocalBlock(true); }
    t.mock.method(SqliteDatabaseAdapter.prototype, 'openSync', () => {});
    const query = t.mock.method(SqliteDatabaseAdapter.prototype, 'querySync', () => {
      if (revocation === 'during the blocklist read') { writeLocalBlock(false); }
      return rows;
    });
    mockProviderDispatchSockets(t.mock, () => {
      received = true;
      if (revocation === 'on grant receipt') { writeLocalBlock(false); }
    });
    const spawn = t.mock.method(childProcess, 'spawn', (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
      assert.equal(command, 'fixture-observer');
      assert.equal(options.env.DEEPINFRA_API_KEY, undefined);
      const [report, address, provider, ...providerArgs] = args;
      const wrapper = new EventEmitter();
      void runProcessExitObserver(report, address, provider, providerArgs, () => {
        assert.equal(received, true);
        rechecked = true;
        return admitDeepInfraDispatch('active', 'fixture.db', localPath, worktree);
      }).then(status => wrapper.emit('close', status, null));
      return wrapper;
    });
    await assert.rejects(spawnAndTee('fixture-provider', [], {
      deepInfraKey: 'fixture-credential',
      admitSpawn: async () => true,
      dispatchObserver: { command: 'fixture-observer', args: [], onRefusal: () => { refusal = true; } },
      onSpawn: () => assert.fail('Revoked provider was recorded as started'),
    }), SpawnAdmissionRefusedError);
    assert.equal(rechecked, true);
    assert.ok(query.mock.callCount() > 0);
    assert.equal(refusal, true);
    assert.equal(spawn.mock.callCount(), 1);
  });
}
