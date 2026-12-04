import { readProcessStat, runNativeStartIdentity } from '../../../../src/adapters/process/process-liveness.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env, PARALLIX_TERMINAL_TRANSCRIPT_DIR: undefined };
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test, { afterEach, beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdtempAt } from '../../../helpers/temp-dir.js';
import { agentRunIdentity as logicalRunIdentity } from '../../../../src/domain/agent-run.js';
import {
  missionSocketPath,
  closeMissionTerminal,
  prepareTmuxLaunch,
  probeTmux,
  reconcileOrphanSessions,
  shellQuote,
  superviseTmuxLaunch,
  tmuxAttachArgs,
  tmuxMissionName,
  type TmuxLaunch,
} from '../../../../src/adapters/process/tmux-host.js';
import { ensurePrivateDir, terminalSocketFallbackRoot, terminalStateRoot, terminalTranscriptRoot } from '../../../../src/adapters/process/terminal-state-root.js';
import { BulkStorageUnavailableError, DISK_TEMP_FALLBACK, bulkStorageProbe, isMemoryBacked } from '../../../../src/adapters/process/bulk-storage.js';
import { TERMINAL_TRANSCRIPT_LIMITS, TRANSCRIPT_FILE_OVERHEAD_BYTES, TRANSCRIPT_RETENTION_INTERVAL_MS, captureTerminalTranscript, enforceTranscriptRetention, transcriptWriterScript } from '../../../../src/adapters/process/terminal-transcript.js';
import { createTmuxMissionTerminalHost } from '../../../../src/adapters/process/tmux-mission-terminal.js';
import { missionTerminalIdentity } from '../../../../src/adapters/process/mission-terminal-identity.js';
import { observeTmuxLaunchExecution, readTmuxLaunchExecution } from '../../../../src/adapters/process/tmux-launch-execution.js';

// Doubles cover terminal policy and launch construction without a real tmux server.
// The fixture state home stands on a disk-backed filesystem whatever backs the
// host's temporary directory; storage selection has its own cases below.
const EXT4 = 0xef53;
beforeEach(() => {
  mock.method(bulkStorageProbe, 'statfs', () => ({ type: EXT4 }));
  mock.method(bulkStorageProbe, 'writable', () => true);
});
afterEach(() => { mock.restoreAll(); });

test('tmux launch identity comes from immutable startup evidence (TASK-2764)', () => {
  const root = mkdtemp('px-tmux-identity-');
  const file = path.join(root, 'command.identity');
  try {
    assert.equal(readTmuxLaunchExecution(file), null);
    fs.writeFileSync(file, '123\n');
    assert.equal(readTmuxLaunchExecution(file), null);
    if (process.platform === 'linux') {
      const stat = (pid: number) => `${pid} (shell with ) parentheses) ${['S', ...Array(18).fill('0'), '456'].join(' ')}`;
      fs.writeFileSync(file, `123\n${stat(124)}\n`);
      assert.equal(readTmuxLaunchExecution(file), null, 'a different process cannot supply the identity');
      fs.writeFileSync(file, `123\n${stat(123)}\n`);
      assert.deepEqual(readTmuxLaunchExecution(file), { pid: 123, processIdentity: '456' });
    } else {
      fs.writeFileSync(file, '123\nThu Oct 15 12:00:00 2026\n');
      assert.deepEqual(readTmuxLaunchExecution(file), { pid: 123, processIdentity: new Date('Thu Oct 15 12:00:00 2026').toISOString() });
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('tmux launch records startup identity once and stops polling on cleanup (TASK-2764)', context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const root = mkdtemp('px-tmux-observe-');
  const file = path.join(root, 'command.identity');
  const launch = { args: [path.join(root, 'host.sh')] } as TmuxLaunch;
  const observed: Array<[number, string]> = [];
  const stop = observeTmuxLaunchExecution(launch, (pid, identity) => observed.push([pid, identity]));
  try {
    context.mock.timers.tick(10);
    assert.deepEqual(observed, [], 'missing evidence stays unknown');
    const evidence = process.platform === 'linux'
      ? `123 (shell) ${['S', ...Array(18).fill('0'), '456'].join(' ')}`
      : 'Thu Oct 15 12:00:00 2026';
    fs.writeFileSync(file, `123\n${evidence}\n`);
    context.mock.timers.tick(10);
    assert.deepEqual(observed, [[123, process.platform === 'linux' ? '456' : new Date(evidence).toISOString()]]);
    context.mock.timers.tick(100);
    assert.equal(observed.length, 1, 'later polling cannot replace the recorded identity');
    const stopPending = observeTmuxLaunchExecution(launch, () => assert.fail('polling survived cleanup'));
    stopPending();
    context.mock.timers.tick(10);
  } finally { stop(); fs.rmSync(root, { recursive: true, force: true }); }
});

function identity(missionId = 'task-1', role = 'execute') {
  return agentRunIdentity({ repositoryKey: 'abc123', missionId, role, family: 'claude', attempt: 1, startedAtMs: 1_790_000_000_000 });
}

function fakeSpawnSync(listing: string) {
  const calls: string[][] = [];
  const fn = ((command: string, args: string[]) => {
    calls.push([command, ...args]);
    if (args.includes('list-sessions') || args.includes('list-windows')) { return { status: 0, stdout: listing, stderr: '' }; }
    return { status: 0, stdout: '', stderr: '' };
  });
  return { fn, calls };
}

test('tmux probe reports an actionable unavailable result (TASK-2643)', () => {
  const missing = probeTmux((() => ({ stdout: '', stderr: '', signal: null,  status: null, error: Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }) })), 'linux');
  assert.equal(missing.available, false);
  assert.match(missing.reason!, /ENOENT.*adapters\.terminal\.host/);
  assert.equal(probeTmux((() => ({ stderr: '', signal: null,  status: 0, stdout: 'tmux 3.7c\n' })), 'linux').version, 'tmux 3.7c');
  assert.match(probeTmux(undefined, 'win32').reason!, /Linux and macOS only/);
});

test('each repository and Mission gets its own socket under the owner-only state root (TASK-2643)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-root-'), 'state') };
  const a = missionSocketPath(identity('task-1'), resolveConfiguration(env));
  const b = missionSocketPath(identity('task-2'), resolveConfiguration(env));
  const otherRepo = missionSocketPath({ ...identity('task-1'), repositoryKey: 'def456' }, resolveConfiguration(env));
  assert.equal(new Set([a, b, otherRepo]).size, 3);
  assert.ok(a.startsWith(terminalStateRoot(resolveConfiguration(env))) || Buffer.byteLength(path.join(terminalStateRoot(resolveConfiguration(env)), 'abc123', 'task-1.sock')) > 100);
  ensurePrivateDir(path.dirname(a));
  assert.equal(fs.statSync(path.dirname(a)).mode & 0o777, 0o700);
});

test('an overlong configured state root uses a stable private compact socket name (TASK-2643)', () => {
  const root = path.join(mkdtemp('px-tmux-long-root-'), 'x'.repeat(120));
  const env = { PARALLIX_TERMINAL_STATE_DIR: root };
  const first = missionSocketPath(identity(), resolveConfiguration(env));
  const same = missionSocketPath(identity(), resolveConfiguration(env));
  const otherMission = missionSocketPath(identity('task-2'), resolveConfiguration(env));
  assert.equal(first, same);
  assert.notEqual(first, otherMission);
  assert.ok(Buffer.byteLength(first) <= 100);
  assert.match(path.basename(first), /^[a-f0-9]{32}\.sock$/);
});

test('compact socket fallback refuses an unusable configured terminal state directory (PX-0095.11)', t => {
  const root = mkdtemp('px-tmux-blocked-root-');
  const blocked = path.join(root, 'x'.repeat(120));
  fs.writeFileSync(blocked, 'this is a file');
  const configuration = resolveConfiguration({ PARALLIX_TERMINAL_STATE_DIR: blocked,
    PARALLIX_TERMINAL_TRANSCRIPT_DIR: path.join(root, 'transcripts') });
  let launch: TmuxLaunch | undefined;
  t.after(() => {
    launch?.cleanup();
    fs.rmSync(terminalSocketFallbackRoot(configuration), { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  assert.throws(() => {
    launch = prepareTmuxLaunch({ identity: identity(), spawnIndex: 0, command: 'sh', args: [], cwd: root, env: {} },
      { configuration, spawnSyncFn: fakeSpawnSync('').fn });
  }, /not a directory|EEXIST|ENOTDIR/i);
  assert.equal(fs.existsSync(terminalSocketFallbackRoot(configuration)), false);
});

test('a symlinked state directory is refused (TASK-2643)', () => {
  const root = mkdtemp('px-tmux-link-');
  fs.mkdirSync(path.join(root, 'elsewhere'));
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'planted'));
  assert.throws(() => ensurePrivateDir(path.join(root, 'planted')), /not a directory/);
});

test('prepared host runs the confined command in the pane and keeps credentials out of argv (TASK-2643)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-prep-'), 'state') } satisfies Partial<NonNullable<Parameters<typeof resolveConfiguration>[0]>>;
  const { fn, calls } = fakeSpawnSync('');
  const launch = prepareTmuxLaunch({
    identity: identity(), spawnIndex: 1, command: 'bwrap', args: ['--ro-bind', '/', '/', '--', 'claude', "it's"],
    cwd: '/work tree', env: { SECRET_TOKEN: 'hunter2', 'bad-name': 'x' },
  }, { configuration: resolveConfiguration({ ...environment, ...env }), spawnSyncFn: fn });
  assert.equal(launch.command, 'sh');
  assert.equal(launch.sessionName, 'task-1');
  assert.match(launch.windowName, /^execute-claude-a1-[a-z0-9]+-s1-/);
  const scratch = path.dirname(launch.args[0]);
  const host = fs.readFileSync(launch.args[0], 'utf8');
  const pane = fs.readFileSync(path.join(scratch, 'command.sh'), 'utf8');
  const paneEnv = fs.readFileSync(path.join(scratch, 'pane.env'), 'utf8');
  assert.ok(pane.includes(`${shellQuote('bwrap')} ${shellQuote('--ro-bind')}`), 'the pane runs the already-confined command');
  assert.ok(pane.includes(shellQuote("it's")));
  assert.ok(pane.includes("printf '%s\\n'"), 'startup PID and identity use separate lines');
  assert.ok(pane.indexOf('command.identity.tmp') < pane.indexOf('exec '), 'identity is recorded before command execution');
  assert.match(host, /trap 'terminate TERM' TERM/);
  assert.match(host, /remain-on-exit on/, 'tmux retains the dead pane long enough to read its native status or signal');
  assert.match(host, /pipe-pane/);
  const creation = host.split('\n').find(line => line.includes(' new-window '))!;
  assert.ok(creation.includes('\\; set-option -w'), 'creation and ownership share one tmux command queue');
  assert.ok(creation.includes('@px_host_pid "$$"'), 'ownership is published before another client can inspect the window');
  assert.ok(creation.includes('@px_supervisor_pid'), 'reconciliation sees the supervisor with the new window');
  assert.ok(host.includes('exec "${SHELL:-/bin/sh}" -i'), 'the retained console is the operator\'s interactive shell so their rc environment returns (TASK-2675)');
  assert.equal(host.includes('exec /bin/sh -i'), false);
  assert.match(host, /env -i /, 'the tmux server itself stays credential-free');
  assert.equal(host.includes('hunter2') || launch.args.join(' ').includes('hunter2'), false, 'credentials never reach argv or the host script');
  assert.match(paneEnv, /export SECRET_TOKEN='hunter2'/);
  assert.doesNotMatch(paneEnv, /bad-name/);
  assert.equal(fs.statSync(path.join(scratch, 'pane.env')).mode & 0o777, 0o600);
  launch.cleanup();
  assert.equal(fs.existsSync(scratch), false);
  assert.ok(calls.some(call => call.includes('kill-window') && call.includes(`=${launch.sessionName}:${launch.windowName}`)));
});

test('a hosted prompt rides in an owner-only stdin file the pane opens, unlinks and redirects, never in argv (TASK-2760)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-stdin-'), 'state') };
  const { fn } = fakeSpawnSync('');
  const prompt = Buffer.from('recover — réparation\n');
  const launch = prepareTmuxLaunch({ identity: identity(), spawnIndex: 0, command: 'codex', args: ['exec', '-'], cwd: '/w', env: {}, input: prompt }, { configuration: resolveConfiguration({ ...environment, ...env }), spawnSyncFn: fn });
  const scratch = path.dirname(launch.args[0]);
  const stdinFile = path.join(scratch, 'stdin');
  assert.ok(fs.readFileSync(stdinFile).equals(prompt));
  assert.equal(fs.statSync(stdinFile).mode & 0o777, 0o600);
  const pane = fs.readFileSync(path.join(scratch, 'command.sh'), 'utf8');
  assert.ok(pane.includes(`exec 3< ${shellQuote(stdinFile)} || exit 66\nrm -f ${shellQuote(stdinFile)}\n`));
  assert.ok(pane.includes(`exec ${shellQuote('codex')} ${shellQuote('exec')} ${shellQuote('-')} <&3 3<&-`));
  assert.equal(pane.includes('réparation'), false, 'the prompt is not interpolated into the command script');
  launch.cleanup();
  assert.equal(fs.existsSync(scratch), false, 'cleanup removes an unread prompt file');
  const plain = prepareTmuxLaunch({ identity: identity(), spawnIndex: 1, command: 'codex', args: ['exec'], cwd: '/w', env: {} }, { configuration: resolveConfiguration({ ...environment, ...env }), spawnSyncFn: fn });
  assert.equal(fs.readFileSync(path.join(path.dirname(plain.args[0]), 'command.sh'), 'utf8').includes('<&3'), false, 'without input the pane terminal stays stdin');
  plain.cleanup();
});

// TASK-2704 launch-path measurement: a whole `px` command hosted in the mission terminal is the owning
// process and keeps the operator's decision keys; the tmux server and every argv stay credential-free.
test('a hosted px command keeps decision keys in its private pane environment only (TASK-2704)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-keys-'), 'state') } satisfies Partial<NonNullable<Parameters<typeof resolveConfiguration>[0]>>;
  const keys = { TYPESAFE_API_KEY: 'sentinel-typesafe', OPENROUTER_API_KEY: 'sentinel-openrouter', AI_GATEWAY_API_KEY: 'sentinel-gateway' };
  const { fn } = fakeSpawnSync('');
  const launch = prepareTmuxLaunch({ identity: identity('task-1', 'review'), spawnIndex: 0, command: 'px', args: ['review', 'task-1'], cwd: '/work',
    env: { ...keys, PARALLIX_MISSION_TERMINAL: 'task-1' } }, { configuration: resolveConfiguration({ ...environment, ...env }), spawnSyncFn: fn });
  const scratch = path.dirname(launch.args[0]);
  const paneEnv = fs.readFileSync(path.join(scratch, 'pane.env'), 'utf8');
  for (const [name, value] of Object.entries(keys)) {
    assert.ok(paneEnv.includes(`export ${name}='${value}'`), `${name} reaches the owning px process`);
    for (const file of ['host.sh', 'pane.sh', 'command.sh']) {
      assert.equal(fs.readFileSync(path.join(scratch, file), 'utf8').includes(value), false, `${file} must not embed ${name}`);
    }
    assert.equal(launch.args.join(' ').includes(value), false);
  }
  launch.cleanup();
});

test('tmux relays provider output and privately carries coordinator credentials (px-0097.10)', () => {
  const { fn } = fakeSpawnSync('');
  const value = randomUUID();
  const configuration = resolveConfiguration({ ...environment, DEEPINFRA_API_KEY: value,
    PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-credential-'), 'state') });
  for (const streamInput of [undefined, 'output', 'coordinator'] as const) {
    const launch = prepareTmuxLaunch({ identity: identity(), spawnIndex: 0, command: 'fixture', args: [], cwd: '/w',
      streamInput, env: { DEEPINFRA_API_KEY: value, OTHER: 'preserved' } }, { configuration, spawnSyncFn: fn });
    try {
      const scratch = path.dirname(launch.args[0]);
      const read = (file: string) => fs.readFileSync(path.join(scratch, file), 'utf8');
      assert.equal(launch.args.some(arg => arg.includes(value)), false);
      for (const file of fs.readdirSync(scratch)) { assert.equal(read(file).includes(value), false); }
      assert.doesNotMatch(read('pane.env'), /DEEPINFRA/);
      assert.match(read('pane.env'), /OTHER='preserved'/);
      assert.match(read('pane.sh'), /unset DEEPINFRA_API_KEY/);
      assert.equal(read('host.sh').includes('mkfifo -m 600'), streamInput !== undefined);
      assert.doesNotMatch(read('command.sh'), /DEEPINFRA_API_KEY/);
      assert.equal(read('command.sh').includes('export PARALLIX_DEEPINFRA_CREDENTIAL_FD'), streamInput === 'coordinator');
      assert.equal(read('command.sh').includes("exec 'fixture'"), streamInput !== 'output');
      assert.equal(Boolean(launch.handoff), streamInput === 'output');
      if (launch.handoff) {
        assert.ok(read('host.sh').includes(`list-panes -t ${shellQuote(`=${launch.sessionName}:=${launch.windowName}`)}`), 'the pane probe must fail once the exact agent window closes (F28)');
        assert.match(read('host.sh'), /wait "\$completion"\n\[ -z "\$input_writer" \] \|\| kill "\$input_writer" 2>\/dev\/null\nwait "\$input_writer"/, 'pane completion must stop a writer waiting on idle supervisor stdin (F28)');
        assert.match(read('command.sh'), /@px_relay_pid "\$\$"/);
        assert.doesNotMatch(read('command.sh'), /@px_command_pid/);
        assert.match(read('command.sh'), /cat <&4 4<&- \|\| exit 70\n: > '[^']*\/output\.drained'/);
        launch.handoff.complete(0);
        assert.equal(launch.handoff.drained(), false);
        fs.writeFileSync(path.join(scratch, 'output.drained'), '');
        assert.equal(launch.handoff.drained(), true);
      }
    } finally { launch.cleanup(); }
  }
});

test('the console px wrapper cannot re-enter itself from an operator rc file (TASK-2675)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-wrap-'), 'state') } satisfies Partial<NonNullable<Parameters<typeof resolveConfiguration>[0]>>;
  const bin = mkdtemp('px-tmux-bin-');
  fs.writeFileSync(path.join(bin, 'px'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const previousPath = environment.PATH;
  environment.PATH = `${bin}${path.delimiter}${previousPath}`;
  try {
    const { fn } = fakeSpawnSync('');
    const launch = prepareTmuxLaunch({ identity: identity(), spawnIndex: 1, command: 'sh', args: [], cwd: '/work', env: {} }, { configuration: resolveConfiguration({ ...environment, ...env }), spawnSyncFn: fn });
    const wrapper = fs.readFileSync(path.join(path.dirname(missionSocketPath(identity(), resolveConfiguration(env))), 'task-1', 'console-bin', 'px'), 'utf8');
    assert.match(wrapper, /export PARALLIX_MISSION_TERMINAL='task-1'/);
    // `eval "$(px shell-init bash)"` in an rc file runs this wrapper again from inside its own Bash child.
    assert.match(wrapper, /if \[ -n "\$PARALLIX_CONSOLE_PX" \]; then exec '[^']*px' "\$@"; fi/);
    assert.match(wrapper, /PARALLIX_CONSOLE_PX=1 exec \/bin\/bash -ic 'unset PARALLIX_CONSOLE_PX; exec "\$@"'/);
    launch.cleanup();
  } finally { environment.PATH = previousPath; }
});

test('restart adoption kills sessions whose host or harness died, only for the same role (TASK-2643)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-adopt-'), 'state') } satisfies Partial<NonNullable<Parameters<typeof resolveConfiguration>[0]>>;
  const socket = missionSocketPath(identity(), resolveConfiguration(env));
  ensurePrivateDir(path.dirname(socket));
  fs.writeFileSync(socket, '');
  const { fn, calls } = fakeSpawnSync([
    'execute-claude-a1-old\t111\t900\t0',
    'execute-codex-a2-live\t222\t900\t1',
    'execute-codex-a3-harness_gone\t222\t901\t0',
    'review-codex-a1-other\t333\t901\t0',
    'execute-claude-a1-idle\t\t',
    'console\t\t',
  ].join('\n'));
  const killed = reconcileOrphanSessions(identity(), { configuration: resolveConfiguration({ ...environment, ...env }), spawnSyncFn: fn, isAlive: (pid) => pid === 222 || pid === 900 });
  assert.deepEqual(killed, ['execute-claude-a1-old', 'execute-codex-a3-harness_gone']);
  assert.equal(calls.some(call => call.includes('review-codex-a1-other')), false, 'another role is never touched');
});

test('attach targets one exact session and supports read-only watching (TASK-2643)', () => {
  assert.deepEqual(tmuxAttachArgs('/s.sock', 'execute-claude-a1-x', false), ['-S', '/s.sock', 'attach-session', '-t', '=execute-claude-a1-x']);
  assert.deepEqual(tmuxAttachArgs('/s.sock', 'execute-claude-a1-x', true), ['-S', '/s.sock', 'attach-session', '-r', '-t', '=execute-claude-a1-x']);
});

test('headless supervision preserves a numeric 143 and an actual SIGTERM as distinct outcomes (TASK-2861.03)', async context => {
  const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: false });
  Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
  const first = Object.assign(new childProcess.ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  const second = Object.assign(new childProcess.ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  const children = [first, second];
  context.mock.method(childProcess, 'spawn', () => children.shift()!);
  const launch = { command: 'px', args: [], socketPath: '/tmp/task.sock', sessionName: 'task', windowName: 'active', started: () => true, cleanup: () => {} };
  try {
    const numeric = superviseTmuxLaunch(launch);
    first.emit('close', 143, null);
    assert.deepEqual(await numeric, { exitCode: 143, signal: null });
    const signalled = superviseTmuxLaunch(launch);
    second.emit('close', null, 'SIGTERM');
    assert.deepEqual(await signalled, { exitCode: null, signal: 'SIGTERM' });
  } finally {
    if (stdinTTY) { Object.defineProperty(process.stdin, 'isTTY', stdinTTY); } else { delete (process.stdin as { isTTY?: boolean }).isTTY; }
    if (stdoutTTY) { Object.defineProperty(process.stdout, 'isTTY', stdoutTTY); } else { delete (process.stdout as { isTTY?: boolean }).isTTY; }
  }
});

test('interactive supervision retries an attach that loses the server/window race (TASK-2643)', async context => {
  const originalStdinTty = process.stdin.isTTY;
  const originalStdoutTty = process.stdout.isTTY;
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
  context.after(() => {
    Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinTty, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: originalStdoutTty, configurable: true });
  });
  const child = Object.assign(new childProcess.ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
  const firstAttach = Object.assign(new childProcess.ChildProcess(), { kill: () => true });
  const secondAttach = Object.assign(new childProcess.ChildProcess(), { kill: () => true });
  const spawned: string[] = [];
  context.mock.method(childProcess, 'spawn', ((command: string) => {
    spawned.push(command);
    return spawned.length === 1 ? child : spawned.length === 2 ? firstAttach : secondAttach;
  }));
  context.mock.method(childProcess, 'execFile', ((_command: string, _args: string[], _options: object, callback: (error: Error | null) => void) => {
    callback(null);
    return Object.assign(new PassThrough(), { kill: () => true });
  }));
  const result = superviseTmuxLaunch({ command: 'px', args: [], socketPath: '/tmp/task.sock', sessionName: 'task-1', windowName: 'active', started: () => true, cleanup: () => {} });
  await new Promise(resolve => setTimeout(resolve, 60));
  firstAttach.emit('exit', 1);
  await new Promise(resolve => setTimeout(resolve, 60));
  secondAttach.emit('exit', 0);
  child.emit('close', 6);
  assert.deepEqual(await result, { exitCode: 6, signal: null });
  assert.deepEqual(spawned, ['px', 'tmux', 'tmux']);
});

for (const clientEvent of ['exit', 'error', 'early-exit', 'early-detach']) {
  test(`supervisor settles after retained interactive client ${clientEvent} (TASK-2670)`, async context => {
    const host = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true });
    const clientKills: string[] = [];
    const client = Object.assign(new EventEmitter(), { kill: (signal?: string) => { clientKills.push(signal || ''); return true; } });
    const readiness = Object.assign(new EventEmitter(), { kill: () => true });
    let spawnedClient = false;
    const spawn = context.mock.method(childProcess, 'spawn', (command: string) => {
      if (command === 'tmux') { spawnedClient = true; return client; }
      return host;
    });
    const execFile = context.mock.method(childProcess, 'execFile', (_command: string, _args: readonly string[], _options: object, callback: (error: Error | null) => void) => {
      setImmediate(() => callback(null));
      return readiness;
    });
    const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { configurable: true, value: true });
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    let cleaned = 0;
    try {
      const result = superviseTmuxLaunch({ command: 'px', args: [], socketPath: '/tmp/task.sock', sessionName: 'task', windowName: 'console', started: () => true, cleanup: () => { cleaned += 1; } });
      if (clientEvent === 'early-exit') { host.emit('close', 0); }
      await new Promise<void>(resolve => {
        const wait = () => { if (spawnedClient) { resolve(); } else { setImmediate(wait); } };
        wait();
      });
      if (clientEvent === 'early-detach') { client.emit('exit', 0); }
      if (clientEvent !== 'early-exit') { host.emit('close', 0); }
      if (clientEvent !== 'early-detach') { client.emit(clientEvent === 'early-exit' ? 'exit' : clientEvent, clientEvent === 'error' ? new Error('attach failed') : 0); }
      assert.equal(spawn.mock.callCount(), 2, 'an explicit detach must not attach again at command completion');
      assert.deepEqual(await result, { exitCode: 0, signal: null });
      assert.equal(cleaned, 1);
      assert.deepEqual(clientKills, []);
    } finally {
      spawn.mock.restore();
      execFile.mock.restore();
      if (stdinTTY) { Object.defineProperty(process.stdin, 'isTTY', stdinTTY); } else { delete (process.stdin as { isTTY?: boolean }).isTTY; }
      if (stdoutTTY) { Object.defineProperty(process.stdout, 'isTTY', stdoutTTY); } else { delete (process.stdout as { isTTY?: boolean }).isTTY; }
    }
  });
}

test('retired-session cleanup tolerates a concurrent closer and removes transport (TASK-2643)', context => {
  const warnings: string[] = [];
  context.mock.method(console, 'error', (warning: string) => { warnings.push(warning); });
  let inspections = 0;
  const spawnSyncFn = ((_command: string, args: string[]) => {
    if (args.includes('show-option')) { return { status: 0, stdout: '1\n' }; }
    if (args.includes('list-windows')) { return { status: inspections++ === 0 ? 0 : 1, stdout: '' }; }
    return { status: 0, stdout: '' };
  });
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-race-'), 'state') };
  const launch = prepareTmuxLaunch({ identity: identity(), spawnIndex: 0, command: 'sh', args: [], cwd: '/tmp', env: {} }, { configuration: resolveConfiguration(env), spawnSyncFn });
  const scratch = path.dirname(launch.args[0]);
  assert.doesNotThrow(() => launch.cleanup());
  assert.equal(fs.existsSync(scratch), false);
  assert.match(warnings.join('\n'), /cleanup warning.*Cannot inspect/);
});


test('explicit cleanup refuses an owned operation and closes only an idle mission (TASK-2643)', () => {
  const running = fakeSpawnSync('123\n');
  assert.throws(() => closeMissionTerminal('/s.sock', 'task-1', running.fn), /owned operation/);
  assert.equal(running.calls.some(call => call.includes('kill-session')), false);
  const idle = fakeSpawnSync('');
  closeMissionTerminal('/s.sock', 'task-1', idle.fn);
  assert.ok(idle.calls.some(call => call.includes('kill-session') && call.includes('=task-1')));
});


test('mission restart sweeps dead operations across roles and preserves live work and idle shells (TASK-2643)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-mission-sweep-'), 'state') } satisfies Partial<NonNullable<Parameters<typeof resolveConfiguration>[0]>>;
  const socket = missionSocketPath(identity(), resolveConfiguration(env));
  ensurePrivateDir(path.dirname(socket));
  fs.writeFileSync(socket, '');
  const { fn, calls } = fakeSpawnSync('active-parallix-a1-dead\t111\t900\nreview-codex-a1-live\t222\t900\nconsole\t\t');
  assert.deepEqual(reconcileOrphanSessions(identity(), { configuration: resolveConfiguration({ ...environment, ...env }), spawnSyncFn: fn, allRoles: true, isAlive: pid => pid === 222 || pid === 900 }), ['active-parallix-a1-dead']);
  assert.equal(calls.some(call => call.includes('=task-1:review-codex-a1-live')), false);
});

test('the mission host port reads owned sessions, encodes dotted ids and types every probe failure (TASK-2661, TASK-2749)', t => {
  // Covered runs lengthen TMPDIR; this case owns the short-path legacy contract.
  // The overlong-root case above owns compact socket fallback behavior.
  const root = mkdtempAt('/tmp', 'px-tmux-port-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(root, 'state') };
  const configuration = resolveConfiguration(env);
  const dotted = { ...identity('task-2622.18'), ...missionTerminalIdentity({ repositoryKey: 'abc123', missionId: 'task-2622.18' }) };
  const calls: string[][] = [];
  let reply: Record<string, unknown> = {};
  let windows = 'console\t\t\nexecute-codex-a1-x-s0-1\t11\t42\nreview-claude-a1-y-s0-2\t12\t\nexecute-codex-a1-z-s0-3\t\t\n';
  const host = createTmuxMissionTerminalHost({ configuration, repositoryKey: 'abc123', spawnSyncFn: ((_command: string, args: string[]) => {
    calls.push(args);
    if (Object.keys(reply).length > 0) { return { status: 1, stdout: '', stderr: '', ...reply }; }
    if (args.includes('list-sessions')) { return { status: 0, stdout: 'task-2622_18\nlegacy-run\n' }; }
    if (args.includes('list-windows')) { return { status: 0, stdout: windows }; }
    return { status: 0, stdout: 'pane marker\n' };
  }) as never });
  assert.deepEqual(host.sessions(dotted), { ok: true, sessions: null }, 'no socket file: definitively absent, without running tmux');
  assert.equal(calls.length, 0);
  const socket = missionSocketPath(dotted, configuration);
  assert.equal(path.basename(socket), 'task-2622_18.sock', 'dotted ids use the injective native name earlier releases created');
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, '');
  assert.deepEqual(host.sessions(dotted), { ok: true, sessions: { owned: 'task-2622_18', others: ['legacy-run'], operations: [
    { name: 'execute-codex-a1-x-s0-1', started: true, runId: null }, { name: 'review-claude-a1-y-s0-2', started: false, runId: null },
  ] } }, 'finished windows that cleared both PIDs are not operations');
  assert.deepEqual(calls.at(-1)?.slice(0, 5), ['-S', socket, 'list-windows', '-t', '=task-2622_18']);
  assert.deepEqual(host.capture(dotted, 'task-2622_18', 'execute-codex-a1-x-s0-1'), { ok: true, output: 'pane marker\n' });
  assert.equal(calls.at(-1)?.at(-1), '=task-2622_18:execute-codex-a1-x-s0-1');
  host.capture(dotted, 'task-2622_18', null);
  assert.equal(calls.at(-1)?.at(-1), '=task-2622_18:console');
  windows = '';
  reply = { error: Object.assign(new Error('spawnSync tmux ETIMEDOUT'), { code: 'ETIMEDOUT' }) };
  assert.deepEqual(host.sessions(dotted), { ok: false, reason: 'timeout', detail: 'tmux did not answer within 1000 ms' });
  assert.equal(host.capture(dotted, 'task-2622_18', null).ok, false);
  reply = { error: Object.assign(new Error('spawnSync tmux ENOENT'), { code: 'ENOENT' }), status: null };
  assert.equal((host.sessions(dotted) as { reason: string }).reason, 'host-missing', 'missing tmux is not reported as absence');
  reply = { stderr: 'no server running on /tmp/x' };
  assert.equal(host.sessions(dotted).ok, false, 'a tmux diagnostic alone cannot prove a stale socket is absent');
  reply = { stderr: 'unexpected' };
  assert.equal((host.sessions(dotted) as { reason: string }).reason, 'failed');
  assert.ok(calls.every(args => ['list-sessions', 'list-windows', 'capture-pane'].includes(args[2])), 'the reader never mutates the server');
});

test('native mission names are injective, lossless for canonical ids and refuse invalid ids (TASK-2749)', () => {
  const configuration = resolveConfiguration({ PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-names-'), 'state') });
  const ids = ['task-1.2', 'task-1-2', 'task-12', 'px-0012', 'adhoc-a.b-c'];
  assert.equal(new Set(ids.map(id => tmuxMissionName(id))).size, ids.length);
  assert.equal(new Set(ids.map(id => missionSocketPath({ repositoryKey: 'abc123', missionId: id }, configuration))).size, ids.length);
  assert.equal(tmuxMissionName('task-2622.18'), 'task-2622_18');
  for (const invalid of ['TASK-1', 'task-1_2', 'task-1:2', '../task-1', 'task-1.']) {
    assert.throws(() => missionSocketPath({ repositoryKey: 'abc123', missionId: invalid }, configuration), /Invalid mission slug/);
  }
  assert.throws(() => missionSocketPath({ repositoryKey: '../x', missionId: 'task-1' }, configuration), /Invalid repository key/);
  assert.throws(() => prepareTmuxLaunch({ identity: identity(), runId: '../../foreign', spawnIndex: 0, command: 'sh', args: [], cwd: '/tmp', env: {} }, { configuration }), /valid retained capture id/);
});

test('a presented launch draws the readable view on the pane and relays raw bytes to the host separately (TASK-2735)', () => {
  const env = { PARALLIX_TERMINAL_STATE_DIR: path.join(mkdtemp('px-tmux-pres-'), 'state') } satisfies Partial<NonNullable<Parameters<typeof resolveConfiguration>[0]>>;
  const { fn } = fakeSpawnSync('');
  const configuration = resolveConfiguration({ ...environment, ...env });
  const plain = prepareTmuxLaunch({ identity: identity(), spawnIndex: 0, command: 'claude', args: [], cwd: '/work', env: {} }, { configuration, spawnSyncFn: fn });
  const presented = prepareTmuxLaunch({ identity: identity(), spawnIndex: 1, command: 'claude', args: [], cwd: '/work', env: {}, presenter: { command: 'px', args: ['--claude-stream-presenter'] } }, { configuration, spawnSyncFn: fn });
  const files = (launch: TmuxLaunch) => { const scratch = path.dirname(launch.args[0]); return { host: fs.readFileSync(launch.args[0], 'utf8'), pane: fs.readFileSync(path.join(scratch, 'pane.sh'), 'utf8') }; };
  const [before, after] = [files(plain), files(presented)];
  assert.doesNotMatch(before.pane, /presenter/, 'unpresented launches keep the verbatim pane');
  assert.match(before.pane, /exec sh .*command\.sh/, 'tmux directly observes the command exit instead of a lossy shell status');
  assert.match(before.host, /pane-died/, 'the native pane status or signal is captured before cleanup');
  assert.match(before.host, /\| tee '[^']*\/transcript' &/, 'an unpresented pane is relayed and teed into the bounded transcript writer');
  assert.match(after.pane, /tee .*raw.* < .*agent\.out.* \| 'px' '--claude-stream-presenter' &/);
  assert.match(after.pane, /wait "\$presenter"/, 'the pane drains the presenter before reporting the exit status');
  assert.match(after.pane, /status=\$\?\nwait/, 'the command status is captured before waiting');
  assert.match(after.host, /cat '[^']*\/raw' &/, 'the host relays the raw stream to the supervisor');
  assert.doesNotMatch(after.host, /\| tee /, 'the transcript receives only the rendered pane');
  assert.match(after.host, /transcript-writer\.sh' '[^']*' '[^']+' < '[^']*\/out' &/, 'the rendered pane goes straight to the bounded writer');
  plain.cleanup();
  presented.cleanup();
});

function agentRunIdentity(input: Omit<Parameters<typeof logicalRunIdentity>[0], 'repositoryId'> & { repositoryKey: string }) {
  return { ...logicalRunIdentity({ ...input, repositoryId: input.repositoryKey }), repositoryKey: input.repositoryKey };
}


test('terminal observation compares recorded execution identity and keeps missing evidence unknown (TASK-2749, TASK-2764)', t => {
  const root = mkdtemp('px-native-run-observation-');
  const configuration = resolveConfiguration({ PARALLIX_TERMINAL_STATE_DIR: root });
  const owned = identity();
  const socket = missionSocketPath(owned, configuration);
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, '');
  let current: string | null = '123';
  t.mock.method(process, 'kill', () => true);
  t.mock.method(readProcessStat, 'sync', () => {
    if (current === null) { throw new Error('unreadable'); }
    return `12 (command) ${Array(19).fill('0').join(' ')} ${current}`;
  });
  t.mock.method(runNativeStartIdentity, 'execFileSync', () => {
    if (current === null) { throw new Error('unreadable'); }
    return current === '123' ? '2026-01-01T00:00:00.000Z' : '2026-01-02T00:00:00.000Z';
  });
  const startIdentity = process.platform === 'linux' ? '123' : '2026-01-01T00:00:00.000Z';
  let recorded: { pid: number; processIdentity: string | null } | null = { pid: 12, processIdentity: startIdentity };
  let window = 'native-window\t11\t12\texecute-claude-a1-abc\t\n';
  const host = createTmuxMissionTerminalHost({ configuration, repositoryKey: 'abc123', recordedExecution: (scope, runId) => {
    assert.equal(scope.missionId, owned.missionId);
    assert.equal(runId, 'execute-claude-a1-abc');
    return recorded;
  }, spawnSyncFn: ((_command: string, args: string[]) => ({ status: 0,
    stdout: args.includes('list-sessions') ? 'task-1\n' : window,
  })) as never });
  const observation = () => { const result = host.sessions(owned); assert.ok(result.ok && result.sessions); return result.sessions.operations[0]; };
  assert.equal(observation().runId, 'execute-claude-a1-abc');
  assert.equal(observation().execution, true);
  current = '456';
  assert.equal(observation().execution, false, 'a reused PID cannot match the original execution');
  current = null;
  assert.equal(observation().execution, null, 'unreadable current identity cannot prove liveness');
  recorded = { pid: 13, processIdentity: startIdentity };
  assert.equal(observation().execution, false, 'another recorded PID is not this execution');
  recorded = { pid: 12, processIdentity: null };
  assert.equal(observation().execution, null);
  recorded = null;
  assert.equal(observation().execution, null, 'unknown liveness remains unknown');
  window = 'native-window\t11\t\texecute-claude-a1-abc\t13\n';
  assert.equal(observation().started, false, 'a relay alone is still starting (F29)');
  recorded = { pid: 12, processIdentity: startIdentity };
  current = '123';
  assert.equal(observation().started, true);
  assert.equal(observation().execution, true, 'the relayed window follows the recorded provider rather than the relay PID (F29)');
  current = '456';
  assert.equal(observation().execution, false, 'a reused relayed provider PID still fails the identity check');
});

test('probe failures remain unavailable at session and window boundaries (TASK-2764)', () => {
  const configuration = resolveConfiguration({ PARALLIX_TERMINAL_STATE_DIR: mkdtemp('px-probe-failure-') });
  const scope = identity();
  const socket = missionSocketPath(scope, configuration);
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, '');
  for (const boundary of ['list-sessions', 'list-windows']) {
    for (const stderr of ['error connecting to /tmp/x (Permission denied)', 'error connecting to /tmp/x (Connection refused)', 'server exited unexpectedly', 'unrelated No such file or directory']) {
      const host = createTmuxMissionTerminalHost({ configuration, repositoryKey: 'abc123', spawnSyncFn: ((_cmd: string, args: string[]) =>
        args.includes(boundary) ? { status: 1, stderr } : { status: 0, stdout: 'task-1\n' }) as never });
      const result = host.sessions(scope);
      assert.equal(result.ok, false, `${boundary}: ${stderr}`);
      if (!result.ok) { assert.equal(result.reason, 'failed'); }
    }
  }
});

test('a reused PID without recorded identity is unknown rather than alive (TASK-2764)', t => {
  const configuration = resolveConfiguration({ PARALLIX_TERMINAL_STATE_DIR: mkdtemp('px-probe-identity-') });
  const scope = identity();
  const socket = missionSocketPath(scope, configuration);
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, '');
  t.mock.method(process, 'kill', () => true);
  const host = createTmuxMissionTerminalHost({ configuration, repositoryKey: 'abc123', spawnSyncFn: ((_cmd: string, args: string[]) => ({ status: 0,
    stdout: args.includes('list-sessions') ? 'task-1\n' : `window\t11\t${process.pid}\texecute-claude-a1-abc\n`,
  })) as never });
  const result = host.sessions(scope);
  assert.ok(result.ok && result.sessions);
  assert.equal(result.sessions.operations[0].execution, null);
});

test('session and window probes distinguish confirmed absence from unavailable failures (TASK-2764)', t => {
  const configuration = resolveConfiguration({ PARALLIX_TERMINAL_STATE_DIR: mkdtemp('px-probe-matrix-') });
  const scope = identity();
  const socket = missionSocketPath(scope, configuration);
  fs.mkdirSync(path.dirname(socket), { recursive: true });
  fs.writeFileSync(socket, '');
  const cases = [
    { reply: { status: 1, stderr: 'no server running on /tmp/x\n' }, reason: 'failed' },
    { reply: { status: 1, stderr: 'error connecting to /tmp/x (No such file or directory)\n' }, reason: 'failed' },
    { reply: { status: 1, stderr: 'unexpected failure' }, reason: 'failed' },
    { reply: { status: null, error: Object.assign(new Error('missing'), { code: 'ENOENT' }) }, reason: 'host-missing' },
    { reply: { status: null, error: Object.assign(new Error('slow'), { code: 'ETIMEDOUT' }) }, reason: 'timeout' },
    { reply: { status: null, signal: 'SIGTERM' }, reason: 'timeout' },
    { reply: { status: 1, stderr: 'no server running on /tmp/x\npermission denied' }, reason: 'failed' },
    { reply: { status: 2, stderr: 'no server running on /tmp/x' }, reason: 'failed' },
    { reply: { status: 1, error: new Error('probe failed'), stderr: 'no server running on /tmp/x' }, reason: 'failed' },
  ];
  for (const boundary of ['list-sessions', 'list-windows']) {
    for (const { reply, reason } of cases) {
      const host = createTmuxMissionTerminalHost({ configuration, repositoryKey: 'abc123', spawnSyncFn: ((_cmd: string, args: string[]) =>
        args.includes(boundary) ? reply : { status: 0, stdout: 'task-1\n' }) as never });
      const result = host.sessions(scope);
      if (reason === null) { assert.deepEqual(result, { ok: true, sessions: null }); }
      else { assert.ok(!result.ok); assert.equal(result.reason, reason); }
    }
  }
  const host = createTmuxMissionTerminalHost({ configuration, repositoryKey: 'abc123', spawnSyncFn: (() => { throw new Error('unexpected probe'); }) as never });
  t.mock.method(fs, 'statSync', () => { throw Object.assign(new Error('permission denied'), { code: 'EACCES' }); });
  assert.equal(host.sessions(scope).ok, false, 'an inaccessible socket is not a missing socket');
});

test('terminal transcripts go to disk-backed private storage apart from the socket and launch transport (TASK-2816)', () => {
  const base = mkdtemp('px-tmux-store-');
  const configuration = resolveConfiguration({ ...environment, PARALLIX_TERMINAL_STATE_DIR: path.join(base, 'state'), PARALLIX_HOME: path.join(base, 'home') });
  const { fn } = fakeSpawnSync('');
  const launch = prepareTmuxLaunch({ identity: identity(), spawnIndex: 0, command: 'sh', args: [], cwd: '/work', env: {} }, { configuration, spawnSyncFn: fn });
  const host = fs.readFileSync(launch.args[0], 'utf8');
  const transcripts = path.join(base, 'home', 'terminal-transcripts');
  const missionDir = path.join(transcripts, 'abc123', 'task-1');
  assert.equal(terminalTranscriptRoot(configuration), transcripts);
  const socketRoots = [terminalStateRoot(configuration), terminalSocketFallbackRoot(configuration)];
  assert.ok(socketRoots.some(root => launch.socketPath.startsWith(`${root}${path.sep}`)), 'the socket stays in a private runtime root, compacted when needed');
  assert.equal(host.includes('.sock.log'), false, 'no transcript is written beside the socket');
  assert.ok(host.includes(`${shellQuote(missionDir)} ${shellQuote(launch.windowName)} < `), 'the operation writer targets the mission transcript directory');
  for (const dir of [transcripts, missionDir]) { assert.equal(fs.statSync(dir).mode & 0o777, 0o700); }
  for (const script of ['transcript-writer.sh', 'transcript-replay.sh']) {
    assert.equal(fs.statSync(path.join(path.dirname(launch.socketPath), 'task-1', script)).mode & 0o777, 0o700, `${script} is private launch transport`);
  }
  assert.match(host, /pipe-pane -t '=task-1:console'\n/, 'console logging from earlier releases is disabled');
  assert.doesNotMatch(host, /@px_transcript|console-\$\(date/, 'no unused console capture or branch-only version marker');
  assert.match(host, /send-keys -t '=task-1:console' -l 'sh .*transcript-replay\.sh.*'"\$result"/, 'the console replays the operation from its retained transcript');
  launch.cleanup();
  assert.equal(fs.existsSync(missionDir), true, 'cleanup removes launch transport, not the retained transcript');
});

test('memory-backed transcript homes fall back to disk-backed temporary storage or fail actionably (TASK-2816)', { skip: process.platform !== 'linux' && 'statfs filesystem types are Linux-specific' }, t => {
  const base = mkdtemp('px-tmux-tmpfs-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const runtime = path.join(base, 'run');
  const fallback = path.join(DISK_TEMP_FALLBACK, `parallix-terminal-transcripts-${process.getuid!()}`);
  let fallbackExists = false;
  const existsSync = fs.existsSync;
  t.mock.method(fs, 'existsSync', (dir: fs.PathLike) => dir === fallback ? fallbackExists : existsSync(dir));
  let diskTemp = true;
  let writableTemp = true;
  // The simulated tmpfs home may itself be below /var/tmp in a covered run.
  // Probe /var/tmp before creation, and the fallback itself on subsequent runs.
  const isFallback = (dir: string) => dir === DISK_TEMP_FALLBACK || dir === fallback;
  t.mock.method(bulkStorageProbe, 'statfs', (dir: string) => ({ type: diskTemp && isFallback(dir) ? EXT4 : 0x01021994 }));
  t.mock.method(bulkStorageProbe, 'writable', (dir: string) => writableTemp || !isFallback(dir));
  const configuration = resolveConfiguration({ ...environment, PARALLIX_HOME: path.join(base, 'home'), XDG_RUNTIME_DIR: runtime, PARALLIX_TERMINAL_STATE_DIR: path.join(base, 'state') });
  const { fn } = fakeSpawnSync('');
  for (const existing of [false, true]) {
    fallbackExists = existing;
    diskTemp = true;
    assert.equal(terminalTranscriptRoot(configuration), fallback, `fallback exists: ${existing}`);
    writableTemp = false;
    assert.throws(() => terminalTranscriptRoot(configuration), /not writable/, 'a read-only disk-backed candidate is not chosen');
    writableTemp = true;
    diskTemp = false;
    assert.throws(() => terminalTranscriptRoot(configuration), /Mission terminal transcripts need disk-backed storage.*PARALLIX_HOME.*adapters\.terminal\.host/);
    assert.throws(() => prepareTmuxLaunch({ identity: identity(), spawnIndex: 0, command: 'sh', args: [], cwd: '/work', env: {} }, { configuration, spawnSyncFn: fn }), BulkStorageUnavailableError);
  }
  diskTemp = true;
  assert.equal(isMemoryBacked(path.join(runtime, 'parallix-terminal'), runtime), true, 'the runtime directory never holds bulk data, whatever statfs reports');
});

test('a transcript writer rotates continuous output within its segment budget and replay reports rotation and expiry (TASK-2816)', async context => {
  const base = mkdtemp('px-transcript-stream-');
  context.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, 'abc123', 'task-1');
  const stream = new PassThrough();
  const limits = { ...TERMINAL_TRANSCRIPT_LIMITS, segmentBytes: 64, segmentsPerWriter: 3 };
  const capture = captureTerminalTranscript({ stream, root: base, dir, name: 'operation', limits });
  stream.end(Buffer.from('a'.repeat(64) + 'b'.repeat(64) + 'c'.repeat(64) + 'd'.repeat(64) + 'end'));
  await capture;
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, ['operation.000000000002', 'operation.000000000003', 'operation.000000000004']);
  assert.equal(files.map(name => fs.readFileSync(path.join(dir, name), 'utf8')).join(''), 'c'.repeat(64) + 'd'.repeat(64) + 'end');
  for (const name of files) { assert.equal(fs.statSync(path.join(dir, name)).mode & 0o777, 0o600); }
  assert.match(transcriptWriterScript('/private/px'), /'\/private\/px' --terminal-transcript-writer.*\|\| cat >\/dev\/null/);

});

test('live writers reserve whole segments and enforce aggregate retention while idle (TASK-2816)', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const root = mkdtemp('px-transcript-live-');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'abc123', 'task-1');
  const stream = new PassThrough();
  const limits = { ...TERMINAL_TRANSCRIPT_LIMITS, segmentBytes: 64, missionBytes: 32800, aggregateBytes: 32800 };
  const capture = captureTerminalTranscript({ stream, root, dir, name: 'active', limits });
  context.after(async () => { stream.destroy(); await capture; });
  stream.write('partial');
  await new Promise<void>(resolve => setImmediate(resolve));
  const old = path.join(root, 'abc123', 'task-old', 'old.000000000000');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, 'old');
  fs.utimesSync(old, Date.now() / 1000 - 60, Date.now() / 1000 - 60);
  context.mock.timers.tick(TRANSCRIPT_RETENTION_INTERVAL_MS);
  assert.equal(fs.existsSync(old), false, 'idle pipe enforces the root budget at one second');
  assert.equal(fs.existsSync(path.join(dir, 'active.000000000000')), true);
  stream.end(' end');
  await capture;
  assert.equal(fs.readFileSync(path.join(dir, 'active.000000000000'), 'utf8'), 'partial end');
});

test('an evicted live segment is closed and later output continues in order (TASK-2816)', async context => {
  context.mock.timers.enable({ apis: ['setInterval'] });
  const root = mkdtemp('px-transcript-evicted-');
  const dir = path.join(root, 'abc123', 'task-1');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stream = new PassThrough();
  const capture = captureTerminalTranscript({ stream, root, dir, name: 'active', limits: { ...TERMINAL_TRANSCRIPT_LIMITS, segmentBytes: 8 } });
  context.after(async () => { stream.destroy(); await capture; });
  stream.write('1234');
  await new Promise<void>(resolve => setImmediate(resolve));
  fs.rmSync(path.join(dir, 'active.000000000000'));
  context.mock.timers.tick(TRANSCRIPT_RETENTION_INTERVAL_MS);
  stream.end('5678retained');
  await capture;
  assert.deepEqual(fs.readdirSync(dir), ['active.000000000001']);
  assert.equal(fs.readFileSync(path.join(dir, 'active.000000000001'), 'utf8'), 'retained');
});

test('capture drains failed storage without breaking output and rejects unrelated destinations (TASK-2816)', async context => {
  const root = mkdtemp('px-transcript-failure-');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'abc123', 'task-1');
  fs.mkdirSync(path.dirname(dir));
  fs.writeFileSync(dir, 'unrelated');
  const stream = new PassThrough();
  const capture = captureTerminalTranscript({ stream, root, dir, name: 'active' });
  stream.end(Buffer.alloc(65536));
  await capture;
  assert.equal(fs.readFileSync(dir, 'utf8'), 'unrelated');
  await assert.rejects(captureTerminalTranscript({ stream: new PassThrough(), root, dir: path.dirname(root), name: 'active' }), /Invalid private terminal/);
});

test('launch retention keeps per-mission, aggregate and age limits and reclaims earlier release socket logs (TASK-2816)', () => {
  const base = mkdtemp('px-transcript-retention-');
  const [root, legacy] = [path.join(base, 'transcripts'), path.join(base, 'state', 'abc123')];
  const nowMs = Date.now();
  const segment = (mission: string, name: string, ageSeconds: number) => {
    const file = path.join(root, 'abc123', mission, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.alloc(4096));
    fs.utimesSync(file, (nowMs - ageSeconds * 1000) / 1000, (nowMs - ageSeconds * 1000) / 1000);
    return file;
  };
  const accounted = (file: string) => { const stat = fs.statSync(file); return Math.max(stat.size, stat.blocks * 512) + TRANSCRIPT_FILE_OVERHEAD_BYTES; };
  const unit = accounted(segment('probe', 'probe.000000000000', 0));
  fs.rmSync(path.join(root, 'abc123', 'probe'), { recursive: true });
  const limits = { ...TERMINAL_TRANSCRIPT_LIMITS, segmentBytes: 4096, missionBytes: 3 * unit, aggregateBytes: 4 * unit, retentionMs: 60_000 };
  const a = [10, 9, 8, 7, 6, 5].map((age, index) => segment('task-a', `op.${String(index).padStart(12, '0')}`, age));
  const b = [20, 19].map((age, index) => segment('task-b', `op.${String(index).padStart(12, '0')}`, age));
  const expired = segment('task-c', 'operation-old.000000000000', 120);
  const empty = path.join(root, 'abc123', 'empty-launch');
  fs.mkdirSync(empty, { recursive: true });
  const foreign = path.join(root, 'abc123', 'task-a', 'notes.txt');
  fs.writeFileSync(foreign, 'not a segment');
  fs.symlinkSync(foreign, path.join(root, 'abc123', 'task-a', 'link.000000000009'));
  fs.mkdirSync(legacy, { recursive: true });
  for (const name of ['task-1.sock', 'task-1.sock.log', 'task-2.sock.log', 'other.log']) { fs.writeFileSync(path.join(legacy, name), 'legacy transcript'); }
  const report = enforceTranscriptRetention({ root, legacyRoots: [path.dirname(legacy)], nowMs, limits });
  assert.deepEqual([...a, ...b, expired].map(file => fs.existsSync(file)), [false, false, false, true, true, true, false, true, false],
    'each mission keeps its newest segments, the aggregate drops the oldest remaining and expired segments go');
  assert.equal(fs.existsSync(path.dirname(expired)), false, 'an emptied mission directory is removed');
  assert.equal(fs.existsSync(empty), false, 'launches producing no bytes do not accumulate directories');
  assert.ok(fs.existsSync(foreign) && fs.lstatSync(path.join(root, 'abc123', 'task-a', 'link.000000000009')).isSymbolicLink(), 'foreign files and links survive');
  assert.deepEqual({ removed: report.removedSegments, legacyRemoved: report.legacyRemoved, legacyTruncated: report.legacyTruncated }, { removed: 5, legacyRemoved: 1, legacyTruncated: 1 });
  assert.equal(fs.statSync(path.join(legacy, 'task-1.sock.log')).size, 0, 'a live earlier-release log is truncated in place');
  assert.deepEqual(fs.readdirSync(legacy).sort(), ['other.log', 'task-1.sock', 'task-1.sock.log']);
  assert.equal(enforceTranscriptRetention({ root, legacyRoots: [path.dirname(legacy)], nowMs, limits }).removedSegments, 0, 'repeated enforcement is idempotent');
  for (let mission = 0; mission < 6; mission++) {
    [3, 2, 1].forEach((age, index) => segment(`done-${mission}`, `op.${String(index).padStart(12, '0')}`, age));
    enforceTranscriptRetention({ root, legacyRoots: [], nowMs, limits });
    const kept = fs.readdirSync(path.join(root, 'abc123'), { recursive: true }).map(String).filter(name => /\.\d{12}$/.test(name) && !name.includes('link'));
    assert.ok(kept.reduce((sum, name) => sum + accounted(path.join(root, 'abc123', name)), 0) <= limits.aggregateBytes, `completed mission ${mission} keeps the aggregate bound`);
  }
});

test('a raced directory and a failed segment recover without permanently disabling capture (TASK-2816)', async context => {
  const root = mkdtemp('transcript-retry-');
  const dir = path.join(root, 'abc123', 'task-1');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const open = fs.openSync;
  let raced = false;
  context.mock.method(fs, 'openSync', ((file: fs.PathLike, flags: string, mode: number) => {
    if (!raced && flags === 'wx') {
      raced = true; fs.rmdirSync(dir);
      throw Object.assign(new Error('retention raced'), { code: 'ENOENT' });
    }
    return open(file, flags, mode);
  }) as typeof fs.openSync);
  const write = fs.writeSync;
  let failed = false;
  context.mock.method(fs, 'writeSync', ((...args: Parameters<typeof fs.writeSync>) => {
    if (!failed) { failed = true; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }
    return Reflect.apply(write, fs, args);
  }) as typeof fs.writeSync);
  const stream = new PassThrough();
  const capture = captureTerminalTranscript({ stream, root, dir, name: 'operation', limits: { ...TERMINAL_TRANSCRIPT_LIMITS, segmentBytes: 8 } });
  stream.end('dropped!retained'); await capture;
  assert.equal(raced, true);
  assert.equal(fs.readFileSync(path.join(dir, 'operation.000000000001'), 'utf8'), 'retained', 'the next segment retries after storage recovers');
});

test('an explicit transcript root is isolated even with a tmpfs home and refuses unsafe storage (TASK-2816)', t => {
  const base = mkdtemp('explicit-transcript-');
  const home = path.join(base, 'home');
  const bulk = path.join(base, 'bulk'); fs.mkdirSync(bulk);
  const configuration = resolveConfiguration({ ...environment, PARALLIX_HOME: home, PARALLIX_TERMINAL_TRANSCRIPT_DIR: bulk });
  t.mock.method(bulkStorageProbe, 'statfs', (dir: string) => ({ type: dir === bulk ? EXT4 : 0x01021994 }));
  assert.equal(terminalTranscriptRoot(configuration), bulk, 'no shared host fallback is selected');
  t.mock.method(bulkStorageProbe, 'writable', () => false);
  assert.throws(() => terminalTranscriptRoot(configuration), /disk-backed storage.*PARALLIX_TERMINAL_TRANSCRIPT_DIR/);
});
