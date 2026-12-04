import { resolveConfiguration } from '../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env };


import fs from 'fs';
import os from 'os';
import path from 'path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { PassThrough, Writable } from 'node:stream';
import { mockModule, installModuleMocks } from '../../../lib/module-mock.js';
import { mockProviderDispatchSockets, requestProviderDispatch } from '../../../fixtures/provider-dispatch-sockets.js';
import { runProcessExitObserver } from '../../../../src/adapters/process/process-exit-observer.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
const spawnAndTeeModule = mockModule<typeof import('../../../../src/adapters/process/spawn-tee.js')>('../../../../src/adapters/process/spawn-tee.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
const { spawnAndTee, DEFAULT_MAX_TAIL_BYTES, SpawnAdmissionRefusedError } = spawnAndTeeModule;
'use strict';

const { mock } = test;

function noopSink() {
  return new Writable({ write(chunk, enc, cb) { cb(); } });
}

function sleep(ms: number|undefined) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

interface MockChildConfig {
  pid?: number;
  chunkGapMs?: number;
  stdoutChunks?: readonly (string | Buffer)[];
  stderrChunks?: readonly (string | Buffer)[];
  stdoutDelayMs?: number;
  stderrDelayMs?: number;
  closeDelayMs?: number;
  status?: number | null;
  signal?: NodeJS.Signals | null;
  error?: Error;
}

function createMockChild(config: MockChildConfig = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: config.pid || 1234,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    kill: (_signal?: NodeJS.Signals | number) => true,
    disconnect: () => {},
  });

  const emitChunks = (stream: { emit: (arg0: string,arg1: Buffer) => void; }, chunks: readonly (string | Buffer)[] = [], delayMs = 0) => {
    chunks.forEach((chunk, index) => {
      const payload = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      setTimeout(() => stream.emit('data', payload), delayMs + index * (config.chunkGapMs || 0));
    });
  };
  if (config.error) {
    setImmediate(() => child.emit('error', config.error));
  } else {
    emitChunks(child.stdout, config.stdoutChunks, config.stdoutDelayMs || 0);
    emitChunks(child.stderr, config.stderrChunks, config.stderrDelayMs || 0);
    const closeDelayMs = config.closeDelayMs ?? Math.max(config.stdoutDelayMs || 0, config.stderrDelayMs || 0) + 1;
    const status = config.status === undefined ? 0 : config.status;
    const signal = config.signal === undefined ? null : config.signal;
    setTimeout(() => child.emit('close', status, signal), closeDelayMs);
  }

  return child;
}

type ObservedSpawn = { command: string; args: readonly string[]; options: childProcess.SpawnOptions };
async function withMockSpawn<T>(config: MockChildConfig, fn: (observed: ObservedSpawn[]) => Promise<T>): Promise<T> {
  const observed: ObservedSpawn[] = [];
  const mocked = mock.method(childProcess, 'spawn', (command: Parameters<(typeof childProcess)["spawn"]>[0], args: Parameters<(typeof childProcess)["spawn"]>[1], options: Parameters<(typeof childProcess)["spawn"]>[2]) => {
    observed.push({ command, args, options });
    return createMockChild(config);
  });
  try {
    return await fn(observed);
  } finally {
    mocked.mock.restore();
  }
}

test('spawnAndTee retains the full transcript when output stays under the cap', async () => {
  const result = await withMockSpawn({
    stdoutChunks: ['hello'],
    stderrChunks: ['world'],
    status: 0
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink()
  }));
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'hello');
  assert.equal(result.stderr, 'world');
});

test('spawnAndTee bounds the in-memory transcript via maxTailBytes', async () => {
  // Regression for round-5 finding 2: previously every chunk was retained for
  // the lifetime of the spawn, so a chatty agent could push the harness into
  // O(total output) memory. Now we keep only a bounded tail.
  const cap = 1024;
  const totalChunks = 200;
  const chunkSize = 200; // 200 * 200 = 40 KiB total -> well above the 1 KiB cap
  const script = `
    const chunk = 'x'.repeat(${chunkSize});
    let i = 0;
    function tick() {
      if (i++ >= ${totalChunks}) { process.stdout.write('END'); return; }
      process.stdout.write(chunk);
      setImmediate(tick);
    }
    tick();
  `;
  const result = await withMockSpawn({
    stdoutChunks: Array.from({ length: totalChunks }, () => 'x'.repeat(chunkSize)).concat(['END']),
    status: 0
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    maxTailBytes: cap
  }));
  assert.equal(result.status, 0);
  // The retained tail must not exceed the cap (small overshoot tolerance for
  // the final chunk push, but never close to the unbounded total of 40 KiB).
  assert.ok(
    result.stdout.length <= cap,
    `expected tail length <= ${cap}, got ${result.stdout.length}`
  );
  // The most recent bytes ("END") must still be present at the end so a real
  // limit-hit phrase emitted just before exit would still be detectable.
  assert.ok(result.stdout.endsWith('END'), `expected tail to end with "END", got: ...${result.stdout.slice(-16)}`);
});

test('spawnAndTee tail buffer preserves enough context for limit-hit detection', async () => {
  // The detector clips ~200 chars around the matched phrase; the bounded tail
  // must keep both the match and the surrounding reset-time context.
  const script = `
    process.stdout.write('x'.repeat(8 * 1024));
    process.stderr.write("Claude usage limit reached. Your limit will reset at 5pm (UTC).");
    process.exit(1);
  `;
  const result = await withMockSpawn({
    stdoutChunks: ['x'.repeat(8 * 1024)],
    stderrChunks: ['Claude usage limit reached. Your limit will reset at 5pm (UTC).'],
    status: 1
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    maxTailBytes: 4 * 1024
  }));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Claude usage limit reached\. Your limit will reset at 5pm \(UTC\)\./);
});

test('spawnAndTee exposes a sane DEFAULT_MAX_TAIL_BYTES', () => {
  // The default must be large enough for typical limit-hit messages and small
  // enough to bound memory in a long autonomous-review session.
  assert.equal(typeof DEFAULT_MAX_TAIL_BYTES, 'number');
  assert.ok(DEFAULT_MAX_TAIL_BYTES >= 8 * 1024);
  assert.ok(DEFAULT_MAX_TAIL_BYTES <= 1024 * 1024);
});

test('spawnAndTee reports no-output intervals until the child writes output', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const pending = withMockSpawn({
    stdoutChunks: ['ready'],
    stdoutDelayMs: 75,
    status: 0,
    closeDelayMs: 90
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 20,
      intervalMs: 20,
      onNoOutput: event => diagnostics.push(event)
    }
  }));
  // Advance in steps so recursively scheduled watchdog intervals run before close.
  for (let elapsed = 0; elapsed < 100; elapsed += 5) { t.mock.timers.tick(5); }
  const result = await pending;

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'ready');
  assert.ok(diagnostics.length >= 1, 'expected at least one no-output diagnostic before delayed stdout');
  assert.equal(typeof diagnostics[0].pid, 'number');
  assert.ok(diagnostics[0].elapsedMs >= 0);
});

test('spawnAndTee continues liveness reports after visible output until the child settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const pending = withMockSpawn({
    stdoutChunks: ['ready'],
    stdoutDelayMs: 5,
    status: 0,
    closeDelayMs: 75
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 20,
      intervalMs: 20,
      onNoOutput: event => diagnostics.push(event)
    }
  }));
  // Advance in steps so recursively scheduled watchdog intervals run before close.
  for (let elapsed = 0; elapsed < 100; elapsed += 5) { t.mock.timers.tick(5); }
  const result = await pending;

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'ready');
  assert.deepEqual(diagnostics.map(event => [event.elapsedMs, event.sawOutput]), [
    [20, true], [40, true], [60, true]
  ], 'reports continue after output and stop when the child closes');
});

test('spawnAndTee liveness watchdog never kills, signals, or cancels the child', async (t) => {
  // task-2386 AC #3: the watchdog is purely observational. Even across many
  // liveness reports it must not touch the child's lifecycle — the result may
  // only come from the child's own close event.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const lifecycleCalls: string[][] = [];
  const mocked = mock.method(childProcess, 'spawn', () => {
    const child = createMockChild({ status: 0, closeDelayMs: 90 });
    child.kill = signal => { lifecycleCalls.push(['kill', ...(signal === undefined ? [] : [String(signal)])]); return true; };
    child.disconnect = () => { lifecycleCalls.push(['disconnect'] as const); };
    return child;
  });
  let result;
  try {
    const pending = spawnAndTee('mock-node', [], {
      stdoutSink: noopSink(),
      stderrSink: noopSink(),
      noOutputWatchdog: {
        initialDelayMs: 15,
        intervalMs: 15,
        onNoOutput: event => diagnostics.push(event)
      }
    });
    for (let elapsed = 0; elapsed < 100; elapsed += 5) { t.mock.timers.tick(5); }
    result = await pending;
  } finally {
    mocked.mock.restore();
  }

  assert.ok(diagnostics.length >= 2, 'expected repeated liveness reports while the child ran');
  assert.deepEqual(lifecycleCalls, [], 'watchdog must never kill, signal, or disconnect the child');
  assert.equal(result.status, 0, 'result must come from the child closing on its own');
  assert.equal(result.signal, null);
});

test('spawnAndTee liveness reports carry sawOutput and the age of the last output', async (t) => {
  // task-2386 AC #4 payload contract: callers must be able to word the report
  // truthfully once the agent has already produced visible output.
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const pending = withMockSpawn({
    stdoutChunks: ['ready'],
    stdoutDelayMs: 5,
    status: 0,
    closeDelayMs: 75
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 20,
      intervalMs: 20,
      onNoOutput: event => diagnostics.push(event)
    }
  }));
  // Advance in steps so recursively scheduled watchdog intervals run before close.
  for (let elapsed = 0; elapsed < 100; elapsed += 5) { t.mock.timers.tick(5); }
  const result = await pending;

  assert.equal(result.status, 0);
  const afterOutput = diagnostics.filter(event => event.sawOutput);
  assert.ok(afterOutput.length >= 1, 'expected at least one report flagged as post-output');
  assert.ok(afterOutput[0].msSinceLastOutput != null);
  assert.ok(afterOutput[0].msSinceLastOutput >= 0);
  assert.ok(afterOutput[0].msSinceLastOutput <= afterOutput[0].elapsedMs);
});

test('spawnAndTee treats stdout before the first interval as visible output', async () => {
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const result = await withMockSpawn({
    stdoutChunks: ['hello'],
    status: 0
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 1000,
      intervalMs: 20,
      onNoOutput: event => diagnostics.push(event)
    }
  }));

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'hello');
  assert.deepEqual(diagnostics, []);
});

test('spawnAndTee treats stderr before the first interval as visible output', async () => {
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const result = await withMockSpawn({
    stderrChunks: ['warn'],
    status: 0
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 1000,
      intervalMs: 20,
      onNoOutput: event => diagnostics.push(event)
    }
  }));

  assert.equal(result.status, 0);
  assert.equal(result.stderr, 'warn');
  assert.deepEqual(diagnostics, []);
});

test('spawnAndTee clears no-output watchdog on clean exit before first interval', async () => {
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const result = await withMockSpawn({
    status: 0,
    closeDelayMs: 1
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 25,
      intervalMs: 20,
      onNoOutput: event => diagnostics.push(event)
    }
  }));
  await sleep(50);

  assert.equal(result.status, 0);
  assert.deepEqual(diagnostics, []);
});

test('spawnAndTee clears no-output watchdog on spawn error', async () => {
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const result = await withMockSpawn({
    error: new Error('ENOENT')
  }, async () => spawnAndTee('missing-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 20,
      intervalMs: 20,
      onNoOutput: event => diagnostics.push(event)
    }
  }));
  await sleep(40);

  assert.equal(result.status, null);
  assert.ok(result.error);
  assert.deepEqual(diagnostics, []);
});

test('spawnAndTee clears no-output watchdog on signal exit', async () => {
  const diagnostics: { command: string; args: string[]; pid: number | undefined; elapsedMs: number; sawOutput: boolean; msSinceLastOutput: number | null; }[] = [];
  const result = await withMockSpawn({
    signal: 'SIGTERM',
    status: null,
    closeDelayMs: 1
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 25,
      intervalMs: 30,
      onNoOutput: event => diagnostics.push(event)
    }
  }));
  await sleep(50);

  assert.equal(result.status, null);
  assert.equal(result.signal, 'SIGTERM');
  assert.deepEqual(diagnostics, []);
});

// ---------- Working-directory propagation ----------

test('spawnAndTee rewrites PWD to the spawned cwd so child CLIs see the mission worktree', async () => {
  const tmpRoot = registeredMkdtemp('spawn-tee-pwd-');
  const parentPwd = environment.PWD;
  try {
    environment.PWD = '/tmp/not-the-child-worktree';

    const result = await withMockSpawn({
      stdoutChunks: [JSON.stringify({ cwd: tmpRoot, pwd: tmpRoot })],
      status: 0
    }, async (observed) => spawnAndTee('mock-node', [], {
      cwd: tmpRoot,
      stdoutSink: noopSink(),
      stderrSink: noopSink()
    }).then(res => {
      assert.equal(observed[0].options.cwd, tmpRoot);
      assert.ok(observed[0].options.env);
      assert.equal(observed[0].options.env.PWD, tmpRoot);
      return res;
    }));

    assert.equal(result.status, 0);
    assert.equal(result.signal, null);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.cwd, tmpRoot);
    assert.equal(parsed.pwd, tmpRoot);
  } finally {
    if (parentPwd === undefined) delete environment.PWD;
    else environment.PWD = parentPwd;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('spawnAndTee leaves no-output watchdog intact when no stall cutoff is configured', async () => {
  const result = await withMockSpawn({
    status: 0,
    closeDelayMs: 60
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    noOutputWatchdog: {
      initialDelayMs: 10_000,
      intervalMs: 10_000,
      onNoOutput: () => {}
    }
  }));

  assert.equal(result.status, 0);
});

test('spawnAndTee marks a real no-output deadline as a bounded timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const signals: (string | number | undefined)[] = [];
  const kill = mock.method(process, 'kill', (_pid: Parameters<(typeof process)["kill"]>[0], signal: Parameters<(typeof process)["kill"]>[1]) => { signals.push(signal); return true; });
  const pending = withMockSpawn({ stdoutChunks: ['Interrupted'], stdoutDelayMs: 10, closeDelayMs: 600, status: 1 }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(), stderrSink: noopSink(), noOutputWatchdog: { maxNoOutputMs: 5 },
  }));
  t.mock.timers.tick(5);
  t.mock.timers.tick(250);
  t.mock.timers.tick(250);
  t.mock.timers.tick(95);
  const result = await pending;
  kill.mock.restore();
  assert.equal((result.error as { code?: string }).code, 'NO_OUTPUT_TIMEOUT');
  assert.equal(result.status, null);
  assert.equal(result.signal, null);
  assert.deepEqual(signals, ['SIGINT', 'SIGTERM', 'SIGKILL']);
});

test('spawnAndTee cancels the no-output deadline after visible output', async () => {
  const kill = mock.method(process, 'kill', () => true);
  const result = await withMockSpawn({ stdoutChunks: ['ready'], stdoutDelayMs: 2, closeDelayMs: 20, status: 0 }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(), stderrSink: noopSink(),
    noOutputWatchdog: { maxNoOutputMs: 5 },
  }));
  kill.mock.restore();
  assert.equal(result.error, null);
  assert.equal(result.status, 0);
});

test('spawnAndTee installs parent signal forwarding only for detached deadline launches', async () => {
  const before = process.listenerCount('SIGINT');
  await withMockSpawn({ status: 0, closeDelayMs: 1 }, async () => spawnAndTee('mock-node', [], { stdoutSink: noopSink(), stderrSink: noopSink() }));
  assert.equal(process.listenerCount('SIGINT'), before);
});

test('spawnAndTee hands every chunk to the durable capture before the tail bound (TASK-2643)', async () => {
  const captured: Record<'stdout' | 'stderr', Buffer[]> = { stdout: [], stderr: [] };
  const result = await withMockSpawn({
    stdoutChunks: ['first ', 'x'.repeat(2048), ' last'],
    stderrChunks: ['warn'],
    status: 0
  }, async () => spawnAndTee('mock-node', [], {
    stdoutSink: noopSink(),
    stderrSink: noopSink(),
    maxTailBytes: 64,
    capture: { write: (stream, chunk) => captured[stream].push(Buffer.from(chunk)) }
  }));
  assert.equal(result.stdout.includes('first'), false, 'the in-memory tail is still bounded');
  assert.equal(Buffer.concat(captured.stdout).toString(), `first ${'x'.repeat(2048)} last`);
  assert.equal(Buffer.concat(captured.stderr).toString(), 'warn');
});

test('spawnAndTee spawns the terminal host command and cleans it up once (TASK-2643)', async () => {
  const hosted: { launch: { command: string; args: string[]; }; cwd: string; }[] = [];
  let cleanups = 0;
  const terminalHost = {
    host: (launch, context) => {
      hosted.push({ launch, cwd: context.cwd });
      return { command: 'sh', args: ['/state/host.sh'], cleanup: () => { cleanups += 1; } };
    }
  } satisfies import("../../../../src/adapters/process/spawn-tee.js").TerminalHost;
  await withMockSpawn({ stdoutChunks: ['ok'], status: 3 }, async (observed) => {
    const result = await spawnAndTee('agent-cli', ['--flag'], { stdoutSink: noopSink(), stderrSink: noopSink(), terminalHost });
    assert.equal(result.status, 3, 'the hosted command exit status is the launch status');
    assert.equal(observed[0].command, 'sh');
    assert.deepEqual(observed[0].args, ['/state/host.sh']);
  });
  assert.equal(hosted.length, 1);
  assert.ok(hosted[0].launch.args.includes('--flag') || hosted[0].launch.command === 'agent-cli', 'the host receives the (possibly confined) agent command');
  assert.equal(cleanups, 1);
});

test('wrapped agent exits require explicit child signal evidence (px-0068.03 F8)', async () => {
  for (const [status, signal] of [[130, 'SIGINT'], [143, 'SIGTERM']] as const) {
    for (const observedSignal of [null, signal]) {
      await withMockSpawn({ status }, async observed => {
        const terminalHost = {
          host: (launch: { command: string; args: string[] }) => ({ ...launch, cleanup() {} }),
        };
        for (const boundary of [
          { resourceBoundary: { boundary: 'mission', parent: null } },
          { terminalHost, hostPresentation: 'claude-stream' as const },
        ]) {
          const pending = spawnAndTee('agent-cli', ['--flag'], {
            stdoutSink: noopSink(), stderrSink: noopSink(), ...boundary,
          });
          const args = observed.at(-1)?.args ?? [];
          const reportIndex = args.indexOf('--') + 1;
          assert.ok(reportIndex > 0, 'the wrapped command runs under the exit observer');
          const report = args[reportIndex];
          if (observedSignal) { fs.writeFileSync(report, observedSignal); }
          const result = await pending;
          assert.equal(result.status, status);
          assert.equal(result.signal, observedSignal);
          assert.equal(fs.existsSync(path.dirname(report)), false);
        }
      });
    }
    await withMockSpawn({ status }, async () => {
      const terminalHost = { host: () => ({ command: 'sh', args: ['/state/host.sh'], cleanup() {} }) };
      const result = await spawnAndTee('agent-cli', [], { stdoutSink: noopSink(), stderrSink: noopSink(), terminalHost });
      assert.equal(result.status, status);
      assert.equal(result.signal, null);
    });
    await withMockSpawn({ status: null, signal }, async () => {
      const terminalHost = { host: () => ({ command: 'sh', args: ['/state/host.sh'], cleanup() {} }) };
      const result = await spawnAndTee('agent-cli', [], { stdoutSink: noopSink(), stderrSink: noopSink(), terminalHost });
      assert.equal(result.signal, signal, 'an unpresented host can report the signal directly');
    });
  }
});

test('file stdin reaches terminal hosting as literal arguments without changing exit handling (TASK-2750)', async () => {
  const stdinPath = '/state/prompt $(literal).txt';
  let hosted: { command: string; args: string[] } | undefined;
  await withMockSpawn({ status: 7, stdoutChunks: ['diagnostic'] }, async () => {
    const result = await spawnAndTee('codex', ['exec', '-'], {
      stdinPath, stdoutSink: noopSink(), stderrSink: noopSink(),
      terminalHost: { host: launch => {
        hosted = launch;
        return { ...launch, cleanup() {} };
      } },
    });
    assert.equal(result.status, 7);
    assert.equal(result.stdout, 'diagnostic');
  });
  assert.ok(hosted);
  assert.equal(hosted.command, 'bash');
  assert.deepEqual(hosted.args.slice(0, 3), ['-c', 'exec "$@" < "$0"', stdinPath]);
  assert.deepEqual(hosted.args.slice(-2), ['exec', '-']);
});

test('a launched agent is hosted without decision-provider credentials (TASK-2704)', async () => {
  const names = ['TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'AI_GATEWAY_API_KEY'];
  const hostedEnv: NodeJS.ProcessEnv[] = [];
  const terminalHost = { host: (_launch, context) => { hostedEnv.push(context.env); return { command: 'sh', args: ['/state/host.sh'], cleanup: () => {} }; } } satisfies import("../../../../src/adapters/process/spawn-tee.js").TerminalHost;
  const env = { KEEP_ME: '1', ...Object.fromEntries(names.map(name => [name, 'sentinel'])) };
  await withMockSpawn({ stdoutChunks: [], status: 0 }, async () => spawnAndTee('agent-cli', [], { env, stdoutSink: noopSink(), stderrSink: noopSink(), terminalHost }));
  assert.equal(hostedEnv.length, 1);
  for (const name of names) { assert.equal(name in hostedEnv[0], false, `${name} reaches the agent's terminal pane`); }
  assert.equal(hostedEnv[0].KEEP_ME, '1');
});

test('spawnAndTee reports a terminal host that cannot prepare as a launch error (TASK-2643)', async () => {
  const terminalHost = { host: () => { throw Object.assign(new Error('mkfifo failed'), { code: 'EACCES' }); } } satisfies import("../../../../src/adapters/process/spawn-tee.js").TerminalHost;
  await withMockSpawn({ stdoutChunks: ['never'], status: 0 }, async (observed) => {
    const result = await spawnAndTee('agent-cli', [], { stdoutSink: noopSink(), stderrSink: noopSink(), terminalHost });
    assert.equal(result.status, null);
    assert.ok(result.error instanceof Error);
    assert.equal(result.error.message, 'mkfifo failed');
    assert.equal(observed.length, 0, 'nothing is spawned when the host cannot prepare');
  });
});

test('spawnAndTee never passes decision-provider credentials to a launched child (TASK-2675)', async () => {
  const tmpRoot = registeredMkdtemp('spawn-tee-credentials-');
  const names = ['TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'AI_GATEWAY_API_KEY'];
  const saved = names.map(name => environment[name]);
  try {
    for (const name of names) { environment[name] = 'sentinel'; }
    await withMockSpawn({ stdoutChunks: [], status: 0 }, async (observed) => spawnAndTee('mock-node', [], {
      cwd: tmpRoot, env: { OPENROUTER_API_KEY: 'sentinel', KEEP_ME: '1' }, stdoutSink: noopSink(), stderrSink: noopSink()
    }).then(res => {
      assert.ok(observed[0].options.env);
      for (const name of names) { assert.equal(name in observed[0].options.env, false, `${name} leaked to the child`); }
      assert.equal(observed[0].options.env.KEEP_ME, '1');
      return res;
    }));
  } finally {
    names.forEach((name, i) => { if (saved[i] === undefined) { delete environment[name]; } else { environment[name] = saved[i]; } });
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('spawnAndTee passes the requested host presentation to the terminal host and keeps raw output in the tail (TASK-2735)', async () => {
  const contexts: (string | undefined)[] = [];
  const terminalHost = { host: (_launch, context) => { contexts.push(context.presentation); return { command: 'sh', args: ['/state/host.sh'], cleanup: () => {} }; } } satisfies import("../../../../src/adapters/process/spawn-tee.js").TerminalHost;
  await withMockSpawn({ stdoutChunks: ['{"type":"result"}\n'], status: 0 }, async (observed) => {
    const result = await spawnAndTee('agent-cli', [], { stdoutSink: noopSink(), stderrSink: noopSink(), terminalHost, hostPresentation: 'claude-stream' });
    assert.equal(result.stdout, '{"type":"result"}\n');
    assert.equal('hostPresentation' in observed[0].options, false, 'the option is not forwarded to child_process.spawn');
  });
  assert.deepEqual(contexts, ['claude-stream']);
});

test('spawnAndTee writes supplied input to a piped stdin and ends it; a closed stdin pipe stays the exit status (TASK-2760)', async () => {
  const input = Buffer.from('prompt — réparation 🚀\n'.repeat(3));
  for (const failWrite of [false, true]) {
    const received: Buffer[] = [];
    let ended = false;
    let stdio: childProcess.StdioOptions | undefined;
    const mocked = mock.method(childProcess, 'spawn', (_command: string, _args: readonly string[], options: childProcess.SpawnOptions) => {
      stdio = options.stdio;
      const stdin = new Writable({
        write(chunk, _enc, cb) { received.push(chunk); cb(failWrite ? Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }) : null); },
        final(cb) { ended = true; cb(); },
      });
      return Object.assign(createMockChild({ status: failWrite ? 1 : 0, closeDelayMs: 5 }), { stdin });
    });
    try {
      const result = await spawnAndTee('agent-cli', ['-'], { stdoutSink: noopSink(), stderrSink: noopSink(), input: input.toString('utf8') });
      assert.equal(stdio?.[0], 'pipe');
      assert.ok(Buffer.concat(received).equals(input), 'exact prompt bytes reach stdin');
      assert.equal(result.status, failWrite ? 1 : 0, 'an unread prompt is reported through the exit status, not a launcher crash');
      if (!failWrite) { assert.equal(ended, true, 'stdin ends with EOF after the prompt'); }
    } finally {
      mocked.mock.restore();
    }
  }
});

test('spawnAndTee keeps stdin inherited without input and hands input to the terminal host instead of a pipe (TASK-2760)', async () => {
  const launches: Parameters<import('../../../../src/adapters/process/spawn-tee.js').TerminalHost['host']>[0][] = [];
  const terminalHost = { host: (launch) => { launches.push(launch); return { command: 'sh', args: ['/state/host.sh'], cleanup: () => {} }; } } satisfies import('../../../../src/adapters/process/spawn-tee.js').TerminalHost;
  await withMockSpawn({ status: 0 }, async (observed) => {
    await spawnAndTee('agent-cli', ['-'], { stdoutSink: noopSink(), stderrSink: noopSink() });
    await spawnAndTee('agent-cli', ['-'], { stdoutSink: noopSink(), stderrSink: noopSink(), terminalHost, input: 'hosted prompt' });
    assert.deepEqual(observed.map(call => call.options.stdio?.[0]), ['inherit', 'inherit']);
  });
  assert.equal(launches.length, 1);
  assert.ok(Buffer.isBuffer(launches[0].input) && launches[0].input.toString('utf8') === 'hosted prompt');
});

test('spawnAndTee isolates concurrent reviewer input by honoring an ignored stdin policy (PX-0046.04)', async () => {
  await withMockSpawn({ status: 0 }, async (observed) => {
    await Promise.all([
      spawnAndTee('reviewer-a', [], { stdoutSink: noopSink(), stderrSink: noopSink(), stdinPolicy: 'ignore' }),
      spawnAndTee('reviewer-b', [], { stdoutSink: noopSink(), stderrSink: noopSink(), stdinPolicy: 'ignore' }),
    ]);
    assert.deepEqual(observed.map(call => call.options.stdio?.[0]), ['ignore', 'ignore']);
  });
});

test('a dispatch cancelled during admission cannot spawn (px-0097.10)', async t => {
  const cancellation = new AbortController();
  const enteredAdmission = Promise.withResolvers<void>();
  const admit = Promise.withResolvers<boolean>();
  const spawn = t.mock.method(childProcess, 'spawn', () => assert.fail('Cancelled dispatch must not spawn'));
  const attempt = assert.rejects(spawnAndTee('agent-cli', [], {
    launchSignal: cancellation.signal,
    admitSpawn: () => { enteredAdmission.resolve(); return admit.promise; },
  }), SpawnAdmissionRefusedError);
  try {
    await Promise.race([enteredAdmission.promise, attempt]);
    cancellation.abort();
  } finally { admit.resolve(true); }
  await attempt;
  assert.equal(spawn.mock.callCount(), 0);
});

test('a provider pipe still open at the exit drain limit reports partial output (px-0097.10 F22)', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout, stderr: null });
  t.mock.method(childProcess, 'spawn', () => child);
  const losses: string[] = [];
  const output: string[] = [];
  const result = spawnAndTee('fixture-provider', [], {
    stdoutSink: noopSink(),
    capture: { write: (_stream, chunk) => output.push(chunk.toString()), noteOutputLoss: source => losses.push(source) },
  });
  stdout.write('already received');
  child.emit('exit', 0, null);
  t.mock.timers.tick(500);
  assert.equal((await result).status, 0);
  assert.equal(stdout.destroyed, true);
  assert.deepEqual(output, ['already received']);
  assert.deepEqual(losses, ['provider-pipe']);
});

test('provider start survives a failed filesystem receipt (px-0097.10 F21)', async t => {
  mockProviderDispatchSockets(t.mock);
  const writeFile = fs.writeFileSync;
  const failedWrites: string[] = [];
  t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    const [file] = args;
    if (typeof file === 'string' && path.basename(path.dirname(file)).startsWith('px-process-exit-')) {
      failedWrites.push(path.basename(file));
      throw Object.assign(new Error('Fixture exhausted inodes'), { code: 'ENOSPC' });
    }
    return writeFile(...args);
  });
  let actualStart = false;
  const observed: number[] = [];
  t.mock.method(childProcess, 'spawn', (command: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    const child = Object.assign(new EventEmitter(), { pid: 1234 });
    if (command === 'fixture-provider') {
      assert.equal(options.env.DEEPINFRA_API_KEY, 'fixture-credential');
      queueMicrotask(() => { actualStart = true; child.emit('spawn'); child.emit('close', 0, null); });
    } else {
      assert.equal(options.env.DEEPINFRA_API_KEY, undefined);
      const marker = args.indexOf('--');
      queueMicrotask(async () => {
        const status = await runProcessExitObserver(args[marker + 1], args[marker + 2], args[marker + 3], args.slice(marker + 4));
        child.emit('close', status, null);
      });
    }
    return child;
  });
  const result = await spawnAndTee('fixture-provider', [], {
    deepInfraKey: 'fixture-credential', admitSpawn: async () => true,
    onSpawn: child => { assert.ok(actualStart); observed.push(child.pid!); },
  });
  assert.equal(result.status, 0);
  assert.deepEqual(failedWrites, ['signal.tmp']);
  assert.deepEqual(observed, [1234]);
});

test('failure normalization preserves protocol identity despite rewritten diagnostics (TASK-2829)', async () => {
  const { normalizeProviderFailure, normalizeProcessFailure } = await import('../../../../src/adapters/process/failure-normalization.js');
  for (const message of ['quota exceeded', 'Forgejo authentication failed', 'arbitrary wording']) {
    assert.equal(normalizeProviderFailure({ status: 1, stdout: JSON.stringify({ type: 'error', error: { status: 429, message } }) })?.code, 'agent-quota');
    assert.equal(normalizeProviderFailure({ status: 1, stdout: JSON.stringify({ type: 'error', error: { status: 401, message } }) })?.code, 'provider-auth');
    assert.equal(normalizeProviderFailure({ status: 1, stderr: message })?.code, 'process-failed');
    assert.equal(normalizeProcessFailure({ status: null, error: Object.assign(new Error(message), { code: 'ENOSPC' }) })?.code, 'resource-exhausted');
  }
  assert.equal(normalizeProviderFailure({ status: 0, stdout: JSON.stringify({ type: 'assistant', content: 'quota exceeded' }) }), undefined);
});

test('Claude rejected rate-limit stream preserves its canonical quota reset (TASK-2838)', async () => {
  const { normalizeProviderFailure } = await import('../../../../src/adapters/process/failure-normalization.js');
  const stdout = fs.readFileSync(new URL('../../../fixtures/claude-quota-rejected.jsonl', import.meta.url), 'utf8');

  assert.deepEqual(normalizeProviderFailure({ status: 1, stdout }), {
    version: 1,
    code: 'agent-quota',
    source: 'provider',
    context: { resetAt: '2026-11-03T20:50:00.000Z' },
  });
});

test('Claude API-error quota variants normalize nested reset epochs (TASK-2838)', async () => {
  const { normalizeProviderFailure } = await import('../../../../src/adapters/process/failure-normalization.js');
  const assistant = { type: 'assistant', api_error_status: 429, api_error_params: { rate_limit_info: { resetsAt: 1793739000 } } };
  const result = { type: 'result', is_error: true, api_error_status: 429, api_error: 'usage_limit_reached', api_error_params: { rate_limit_info: { resetsAt: 1893456000 } } };

  assert.deepEqual(normalizeProviderFailure({ status: 1, stdout: JSON.stringify(assistant) }), {
    version: 1, code: 'agent-quota', source: 'provider',
    context: { resetAt: '2026-11-03T20:50:00.000Z', httpStatus: 429 },
  });
  assert.deepEqual(normalizeProviderFailure({ status: 1, stdout: JSON.stringify(result) }), {
    version: 1, code: 'agent-quota', source: 'provider',
    context: { resetAt: '2030-01-01T00:00:00.000Z', httpStatus: 429, providerCode: 'usage_limit_reached' },
  });
});

test('Claude quota event precedence preserves authoritative and first reset metadata (TASK-2838)', async () => {
  const { normalizeProviderFailure } = await import('../../../../src/adapters/process/failure-normalization.js');
  const normalize = (...events: Record<string, unknown>[]) => normalizeProviderFailure({
    status: 1, stdout: events.map(event => JSON.stringify(event)).join('\n'),
  });
  const unknown = { type: 'result', is_error: true, api_error: 'future_error' };
  const first = { type: 'assistant', api_error_status: 429, api_error_params: { rate_limit_info: { resetsAt: 1793739000 } } };
  const duplicate = { type: 'result', is_error: true, api_error: 'usage_limit_reached', api_error_params: { rate_limit_info: { resetsAt: 1793742600 } } };
  const authoritative = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1793746200 } };

  assert.equal(normalize(unknown, first)?.context?.resetAt, '2026-11-03T20:50:00.000Z', 'quota outranks an unknown structured failure');
  assert.equal(normalize(first, duplicate)?.context?.resetAt, '2026-11-03T20:50:00.000Z', 'first quota event wins over a later duplicate');
  assert.equal(normalize(first, authoritative, duplicate)?.context?.resetAt, '2026-11-03T22:50:00.000Z', 'rejected rate-limit reset is authoritative');
});

test('Claude quota normalization rejects non-failures and unstructured diagnostics (TASK-2838)', async () => {
  const { normalizeProviderFailure } = await import('../../../../src/adapters/process/failure-normalization.js');
  const rejected = JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1793739000 } });
  const cases: [string, Parameters<typeof normalizeProviderFailure>[0], string | undefined][] = [
    ['allowed status', { status: 1, stdout: JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1793739000 } }) }, 'process-failed'],
    ['successful process', { status: 0, stdout: rejected }, undefined],
    ['quoted human diagnostic', { status: 1, stdout: JSON.stringify({ type: 'result', is_error: true, result: "You've hit your 5-hour limit" }) }, 'unexpected'],
    ['malformed JSON', { status: 1, stdout: '{"type":' }, 'process-failed'],
    ['unrelated provider failure', { status: 1, stdout: JSON.stringify({ type: 'error', error: { status: 401 } }) }, 'provider-auth'],
    ['unknown structured failure', { status: 1, stdout: JSON.stringify({ type: 'result', is_error: true, api_error: 'future_error' }) }, 'unexpected'],
  ];
  for (const [name, input, expected] of cases) {
    assert.equal(normalizeProviderFailure(input)?.code, expected, name);
  }
});

test('spawnAndTee normalizes retained Claude quota events without using diagnostic wording (TASK-2837)', async () => {
  const retainedEvents: [Record<string, unknown>, string][] = [
    [{
      type: 'rate_limit_event', api_error_status: 429, api_error: 'usage_limit_reached',
      rate_limit_info: { status: 'rejected', resetsAt: '2026-11-04T08:00:00.000Z' },
    }, '2026-11-04T08:00:00.000Z'],
    [{
      type: 'assistant', message: { content: [] }, api_error_status: 429, api_error: 'usage_limit_reached',
      api_error_params: { rate_limit_info: { resetsAt: 1893456000 } },
    }, '2030-01-01T00:00:00.000Z'],
    [{
      type: 'result', subtype: 'error_during_execution', is_error: true,
      api_error_status: 429, api_error: 'usage_limit_reached',
      api_error_params: { rate_limit_info: { resetsAt: 1893456000 } },
    }, '2030-01-01T00:00:00.000Z'],
  ];

  for (const [event, resetAt] of retainedEvents) {
    for (const diagnostic of ['Claude usage limit reached', 'arbitrary rewritten diagnostic']) {
      const result = await withMockSpawn({
        stdoutChunks: [JSON.stringify({ ...event, diagnostic }) + '\n'],
        status: 1,
      }, async () => spawnAndTee('claude', [], { stdoutSink: noopSink(), stderrSink: noopSink() }));
      assert.deepEqual(result.failureReason, {
        version: 1,
        code: 'agent-quota',
        source: 'provider',
        context: { resetAt, httpStatus: 429, providerCode: 'usage_limit_reached' },
      });
    }
  }
});

test('unrecognized structured quota drift keeps generic process classification (TASK-2837)', async () => {
  const events = [
    { type: 'rate_limit_event', quota_error: 'future_usage_limit_shape', rate_limit_info: { resetsAt: '2026-11-04T08:00:00.000Z' } },
    { type: 'rate_limit_event', api_error_status: 429 },
    { type: 'rate_limit_event', api_error: 'usage_limit_reached' },
  ];
  for (const event of events) {
    const result = await withMockSpawn({
      stdoutChunks: [JSON.stringify(event) + '\n'],
      status: 1,
    }, async () => spawnAndTee('claude', [], { stdoutSink: noopSink(), stderrSink: noopSink() }));

    assert.deepEqual(result.failureReason, {
      version: 1,
      code: 'process-failed',
      source: 'process',
      context: { exitCode: 1 },
    });
  }
});

test('provider overload facts normalize to provider-unavailable without reading diagnostics (TASK-2871)', async () => {
  const { normalizeProviderFailure } = await import('../../../../src/adapters/process/failure-normalization.js');
  const cases: [string, unknown, string][] = [
    ['Claude 529 overloaded result', { type: 'result', is_error: true, api_error_status: 529, api_error: 'overloaded_error' }, 'provider-unavailable'],
    ['5xx error event', { type: 'error', error: { status: 503, message: 'x' } }, 'provider-unavailable'],
    ['overloaded_error code without status', { type: 'error', error: { code: 'overloaded_error' } }, 'provider-unavailable'],
    ['rate limit stays quota', { type: 'error', error: { status: 429 } }, 'agent-quota'],
    ['entitlement stays entitlement', { type: 'error', error: { status: 403 } }, 'provider-entitlement'],
    ['overload wording is not a fact', { type: 'error', error: { message: 'Overloaded, 529' } }, 'unexpected'],
  ];
  for (const [name, event, code] of cases) {
    assert.equal(normalizeProviderFailure({ status: 1, stdout: JSON.stringify(event) })?.code, code, name);
  }
  assert.equal(normalizeProviderFailure({ status: 1, stderr: 'API Error: 529 overloaded_error' })?.code, 'process-failed');
});
