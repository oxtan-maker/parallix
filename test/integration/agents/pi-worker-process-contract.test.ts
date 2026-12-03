import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { startPiWorker } from '../../../src/adapters/agents/pi-worker-client.js';
import { probeProcessLiveness, processStartIdentity } from '../../../src/adapters/process/process-liveness.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { mkdtemp } from '../../helpers/temp-dir.js';

// Owns the real IPC/process boundary; SDK semantics stay in pi-runner's unit suite.
const worker = { command: process.execPath, args: ['--import', import.meta.resolve('tsx'), path.resolve('test/fixtures/pi-worker/runner.ts')] };

test('Pi workers isolate concurrent SDK/tool environments and preserve stream, resume and result metadata (TASK-2668.08)', { timeout: 15000 }, async t => {
  const worktree = mkdtemp('pi-worker-contract-');
  const children: ChildProcess[] = [];
  t.after(() => { for (const child of children) { if (child.exitCode === null) { child.kill('SIGKILL'); } } });
  const parentValue = process.env.PI_WORKER_TEST_VALUE;
  let cleared = 0;
  const launch = (value: string, sessionId: string) => {
    const environment = { ...process.env, PARALLIX_NO_BUBBLEWRAP: '1', PI_WORKER_TEST_VALUE: value, TYPESAFE_API_KEY: 'secret-sentinel' };
    const configuration = resolveConfiguration(environment);
    let output = '';
    const result = startPiWorker({ configuration, prompt: 'respond', worktree, resume: true, sessionId,
      teeOptions: { stdoutSink: { write(chunk) { output += chunk; } }, stderrSink: { write() {} }, onSpawn: child => children.push(child) },
    }, { command: 'pi', args: [], options: { env: environment } }, async () => { cleared++; }, worker);
    return result.then(result => ({ result, output }));
  };
  const [first, second] = await Promise.all([launch('first', 'existing'), launch('second', 'missing')]);
  assert.equal(process.env.PI_WORKER_TEST_VALUE, parentValue);
  assert.equal(first.result.status, 0, first.result.stderr);
  assert.equal(first.result.stdout, 'resumed:first:first:stripped');
  assert.equal(second.result.stdout, 'new:second:second:stripped');
  assert.equal(cleared, 1);
  assert.equal(first.result.sessionId, 'worker-session');
  assert.equal(first.result.telemetry?.totalTokens, 6);
  assert.equal(first.result.model, 'fixture-model');
  assert.match(first.output, /streamed-before-result/);
  assert.match(second.output, /stored Pi session is unavailable/);
});

test('Pi worker interruption settles and reaps the isolated process (TASK-2668.08)', { timeout: 15000 }, async t => {
  const worktree = mkdtemp('pi-worker-interrupt-');
  const environment = { ...process.env, PARALLIX_NO_BUBBLEWRAP: '1' };
  // Acknowledge the run request before killing the child. The fixture has no
  // signal handler, so the immediate-death case cannot race the client's send.
  const interruptibleWorker = {
    command: process.execPath,
    args: ['-e', 'process.on("message", ({ kind }) => { if (kind === "run") process.send("request-received"); });', '--'],
  };
  let child: ChildProcess | undefined;
  t.after(() => child?.kill('SIGKILL'));
  const result = await startPiWorker({ configuration: resolveConfiguration(environment), prompt: 'hang', worktree,
    teeOptions: {
      stdoutSink: { write() {} }, stderrSink: { write() {} },
      onSpawn(spawned) {
        child = spawned;
        spawned.once('message', () => spawned.kill('SIGTERM'));
      },
    },
  }, { command: 'pi', args: [], options: { env: environment } }, async () => {}, interruptibleWorker);
  assert.equal(result.status, 1);
  if (child && child.exitCode === null && child.signalCode === null) { await new Promise(resolve => child!.once('exit', resolve)); }
  assert.equal(child?.signalCode, 'SIGTERM');
  assert.equal(child?.connected, false);
});

test('a Pi session stopped mid-run flushes the model and session it observed (px-0036.01)', { timeout: 15000 }, async t => {
  const worktree = mkdtemp('pi-worker-drain-');
  const environment = { ...process.env, PARALLIX_NO_BUBBLEWRAP: '1' };
  let child: ChildProcess | undefined;
  let requestStop: ((signal: NodeJS.Signals) => void) | undefined;
  t.after(() => { if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); } });
  let announceSessionCreated: () => void;
  const announced = new Promise<void>(resolve => { announceSessionCreated = resolve; });
  const pending = startPiWorker({ configuration: resolveConfiguration(environment), prompt: 'hang', worktree,
    teeOptions: { stdoutSink: { write(chunk) { if (String(chunk).includes('session-created')) { announceSessionCreated(); } } },
      stderrSink: { write() {} }, onSpawn(spawned) { child = spawned; requestStop = spawned.terminateTree; } },
  }, { command: 'pi', args: [], options: { env: environment } }, async () => {}, worker);
  await announced;
  // The same stop a verdict-first shutdown makes: the client's own bounded stop
  // target, not a raw signal that would kill the worker before it can drain.
  requestStop?.('SIGTERM');
  const result = await pending;
  assert.equal(result.status, 1, 'a stopped provider session is never reported as provider success');
  assert.equal(result.model, 'fixture-model', 'the resolved model survives a mid-run stop');
  assert.equal(result.sessionId, 'worker-session', 'the provider session survives a mid-run stop');
  assert.equal(result.telemetry?.provider, 'pi', 'provider usage survives a mid-run stop');
  if (child && child.exitCode === null && child.signalCode === null) { await new Promise(resolve => child!.once('exit', resolve)); }
  assert.notEqual(child?.exitCode, null, 'the worker exited on its own after flushing, leaving no orphan');
  assert.equal(child?.signalCode, null);
  assert.equal(child?.connected, false);
});

test('a Pi worker killed before its result still reports the model and session it observed (px-0036.01)', { timeout: 15000 }, async t => {
  const worktree = mkdtemp('pi-worker-observed-');
  const environment = { ...process.env, PARALLIX_NO_BUBBLEWRAP: '1' };
  let child: ChildProcess | undefined;
  t.after(() => { if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); } });
  let announceSessionCreated: () => void;
  const announced = new Promise<void>(resolve => { announceSessionCreated = resolve; });
  const pending = startPiWorker({ configuration: resolveConfiguration(environment), prompt: 'hang', worktree,
    teeOptions: {
      stdoutSink: { write(chunk) { if (String(chunk).includes('session-created')) { announceSessionCreated(); } } },
      stderrSink: { write() {} }, onSpawn(spawned) { child = spawned; },
    },
  }, { command: 'pi', args: [], options: { env: environment } }, async () => {}, worker);
  await announced;
  // The observation travels on IPC and the marker on stdout; let the earlier IPC
  // frame land before the hard kill removes the worker's chance to report.
  await new Promise(resolve => setTimeout(resolve, 100));
  child?.kill('SIGKILL');
  const result = await pending;
  assert.equal(result.status, 1, 'a worker that never returned a result is not provider success');
  assert.equal(result.model, 'fixture-model');
  assert.equal(result.sessionId, 'worker-session');
  assert.equal(result.telemetry?.provider, 'pi');
  assert.equal(child?.signalCode, 'SIGKILL', 'the hard kill still reaps the worker');
});

test('a Pi session that cannot be aborted still settles within its flush bound and exits itself (px-0036.01)', { timeout: 15000 }, async t => {
  const worktree = mkdtemp('pi-worker-reap-');
  const environment = { ...process.env, PARALLIX_NO_BUBBLEWRAP: '1' };
  let child: ChildProcess | undefined;
  let requestStop: ((signal: NodeJS.Signals) => void) | undefined;
  t.after(() => { if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); } });
  let announceSessionCreated: () => void;
  const announced = new Promise<void>(resolve => { announceSessionCreated = resolve; });
  const pending = startPiWorker({ configuration: resolveConfiguration(environment), prompt: 'hang without abort', worktree,
    teeOptions: { stdoutSink: { write(chunk) { if (String(chunk).includes('session-created')) { announceSessionCreated(); } } },
      stderrSink: { write() {} }, onSpawn(spawned) { child = spawned; requestStop = spawned.terminateTree; } },
  }, { command: 'pi', args: [], options: { env: environment } }, async () => {}, worker);
  await announced;
  requestStop?.('SIGTERM');
  const settledAt = Date.now();
  const result = await pending;
  assert.equal(result.status, 1, 'a session that had to be interrupted is never reported as provider success');
  assert.equal(result.model, 'fixture-model', 'the interrupted snapshot keeps the model the worker observed');
  assert.equal(result.sessionId, 'worker-session', 'the interrupted snapshot keeps the session the worker observed');
  assert.ok(Date.now() - settledAt < 1500, 'the flush is finite: the worker settles inside its own bound');
  assert.equal(child?.signalCode, null, 'the worker exits itself, so no signal escalation was needed');
  assert.notEqual(child?.exitCode, null, 'no worker or wrapper survives the stop');
  assert.equal(child?.connected, false);
});

function identify(pid: number, group = false) { return { pid, startId: processStartIdentity(pid), group }; }
type OwnedProcess = ReturnType<typeof identify>;
const isLive = ({ pid, startId }: OwnedProcess) => probeProcessLiveness(pid, startId) === true;

async function assertReaped(processes: readonly OwnedProcess[]): Promise<void> {
  for (let attempt = 0; attempt < 30 && processes.some(isLive); attempt++) { await delay(10); }
  for (const process of processes) { assert.equal(isLive(process), false, `process ${process.pid} was reaped`); }
}

function cleanUp(processes: readonly OwnedProcess[]): void {
  for (const owned of processes.filter(isLive)) {
    try { process.kill(owned.group ? -owned.pid : owned.pid, 'SIGKILL'); } catch { /* Already exited. */ }
  }
}

const stalledWorkerEnvironment = () => ({ ...process.env, PARALLIX_NO_BUBBLEWRAP: '1', PI_WORKER_STALL_STARTUP: '1' });

test('a timed Pi worker reaps the wrapper and tool when its startup exceeds the IPC flush bound (PX-0068.04)',
  { timeout: 15000, skip: process.platform === 'win32' }, async t => {
    const worktree = mkdtemp('pi-worker-flush-reap-');
    const environment = stalledWorkerEnvironment();
    const owned: OwnedProcess[] = [];
    let requestStop: ((signal: NodeJS.Signals) => void) | undefined;
    const receipts: unknown[] = [];
    t.after(() => cleanUp(owned));
    let output = '';
    let toolStarted!: () => void;
    const ready = new Promise<void>(resolve => { toolStarted = resolve; });
    const pending = startPiWorker({ configuration: resolveConfiguration(environment), prompt: 'respond', worktree,
      teeOptions: {
        resourceBoundary: { boundary: 'pi-worker-flush', parent: null },
        onProcessTreeCpu: receipt => receipts.push(receipt),
        onSpawn(child) { owned.push(identify(child.pid!, true)); requestStop = child.terminateTree; },
        stdoutSink: { write(chunk) {
          output += String(chunk);
          const tool = /tool-started (\d+)\n/.exec(output);
          if (tool && owned.length === 1) { owned.push(identify(Number(tool[1]))); toolStarted(); }
        } },
        stderrSink: { write() {} },
      },
    }, { command: 'pi', args: [], options: { env: environment } }, async () => {}, worker);
    await ready;
    assert.ok(owned.every(isLive));
    assert.ok(requestStop);
    requestStop('SIGTERM');
    const result = await pending;
    assert.equal(result.status, 1);
    assert.deepEqual(result.providerExit, { status: null, signal: 'SIGKILL' });
    assert.deepEqual(receipts, [], 'the hard-killed wrapper produced no report');
    await assertReaped(owned);
  });

test('a timed Pi worker reaps the wrapper and tool after its supervisor is killed (PX-0068.04)',
  { timeout: 15000, skip: process.platform === 'win32' }, async t => {
    const environment = stalledWorkerEnvironment();
    const script = `
      import { startPiWorker } from './src/adapters/agents/pi-worker-client.ts';
      import { resolveConfiguration } from './src/composition/config.ts';
      const worker = { command: process.execPath, args: JSON.parse(process.argv[2]) };
      await startPiWorker({ configuration: resolveConfiguration(process.env), prompt: 'respond', worktree: process.argv[1],
        teeOptions: {
          resourceBoundary: { boundary: 'pi-worker-disconnect', parent: null },
          onSpawn: child => console.log('timed-wrapper', child.pid),
        },
      }, { command: 'pi', args: [], options: { env: process.env } }, async () => {}, worker);
    `;
    const supervisor = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '-e', script,
      mkdtemp('pi-worker-disconnect-reap-'), JSON.stringify(worker.args)],
    { env: environment, stdio: ['ignore', 'pipe', 'ignore'] });
    const owned: OwnedProcess[] = [identify(supervisor.pid!)];
    t.after(() => cleanUp(owned));
    const closed = once(supervisor, 'close');
    let output = '';
    let observed: OwnedProcess[] | undefined;
    for await (const chunk of supervisor.stdout) {
      output += String(chunk);
      const wrapper = /timed-wrapper (\d+)\n/.exec(output);
      const tool = /tool-started (\d+)\n/.exec(output);
      if (wrapper && owned.length === 1) { owned.push(identify(Number(wrapper[1]), true)); }
      if (tool && owned.length === 2) {
        owned.push(identify(Number(tool[1])));
        observed = owned.slice(1);
        assert.ok(observed.every(isLive));
        supervisor.kill('SIGKILL');
        break;
      }
    }
    assert.ok(observed, output);
    await assertReaped(observed);
    assert.deepEqual(await closed, [null, 'SIGKILL']);
  });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  test(`parent ${signal} during a Pi worker run re-raises instead of returning a retryable result (TASK-2729)`, { timeout: 15000 }, async t => {
    const worktree = mkdtemp('pi-worker-cancel-');
    const environment = { ...process.env, PARALLIX_NO_BUBBLEWRAP: '1' };
    const before = process.listeners(signal);
    const realKill = process.kill.bind(process);
    const selfSignals: Array<string | number | undefined> = [];
    let child: ChildProcess | undefined;
    process.kill = ((pid: number, sig?: string | number) => {
      if (pid === process.pid && sig !== 0) { selfSignals.push(sig); return true; }
      return realKill(pid, sig as NodeJS.Signals);
    }) as typeof process.kill;
    t.after(() => {
      process.kill = realKill;
      if (child && child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); }
    });
    await startPiWorker({ configuration: resolveConfiguration(environment), prompt: 'hang', worktree,
      teeOptions: { stdoutSink: { write() {} }, stderrSink: { write() {} }, onSpawn(spawned) {
        child = spawned;
        // Invoke only the client's own listener; the test runner owns the others.
        const own = process.listeners(signal).filter(listener => !before.includes(listener));
        setImmediate(() => own.forEach(listener => (listener as (_s: string) => void)(signal)));
      } },
    }, { command: 'pi', args: [], options: { env: environment } }, async () => {}, worker);
    // The re-raise is deliberately one event-loop turn after result delivery so
    // the production launch continuation can finalize durable run history.
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(selfSignals, [signal]);
    if (child && child.exitCode === null && child.signalCode === null) { await new Promise(resolve => child!.once('exit', resolve)); }
    assert.equal(child?.connected, false);
  });
}
