import { guardAvailabilityProbe, remoteGit } from './handoffs-transport.js';
// Both CLI entry points use the same external operation policy.
// Record denials outside the application's error handling so retries, fallback
// and best-effort probes cannot make an undeclared operation pass.
import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { gitSubcommand } from '../../src/adapters/git/git-lock-resources.js';
import { leadDecision } from './operations-decision.js';
import { consume, undeclared } from './workflow-calls.js';
import { setupHook, failedHook } from './workflow-goldens.js';

function localCommand(file: string, args: string[], gates: readonly string[]): void {
  if (file === process.execPath && args[0] === process.argv[1]) { return; }
  if (file.endsWith('/git') && args.length === 1 && args[0] === '--version') { return; }
  if (file === 'ps' || file === 'id') { return; }
  if (file === 'tmux' && args.length === 1 && args[0] === '-V') { return; } // absent in fixture PATH
  if (file === 'flock' && args[8] === 'px-git' && args[10] === 'git') {
    return localCommand('git', args.slice(11), gates);
  }
  if (file === 'git') {
    const command = gitSubcommand(args)?.command;
    if (command && ['clone', 'fetch', 'pull', 'push', 'ls-remote'].includes(command)) {
      undeclared('git ' + command);
    }
    return;
  }
  // The Pi worker runs the reviewer's scripted bash tool call.
  if (process.argv[2] === '--pi-session-worker' && (file === 'bash' || file === '/bin/bash') && args[0] === '-c') { return; }
  if (file === 'bash') {
    const [option, script, name, gate] = args;
    if (option === '-lc' && [':', setupHook, failedHook, 'bash hello.sh', './scripts/e2e-pre-commit-hook.sh', './scripts/e2e-post-integrate-hook.sh'].includes(script)) { return; }
    if (option === '-c' && [':', 'true', 'bash hello.sh'].includes(script)) { return; }
    // The real Pi launcher measures its worker's CPU through this wrapper.
    if (option === '-c' && name === 'px-run-cpu' && args[4] === process.execPath && args[5] === process.argv[1]) { return; }
    const timer = `TIMEFORMAT='%U %S'; { time bash -c "$1" 3>&- 4>&- 2>&5 5>&-; } 5>&2 2>&4`;
    const timedGate = script === timer || script === 'read -r admission <&3 || exit 125; ' + timer;
    if (option === '-c' && name === 'gate' && timedGate && (gate === ':' || gates.includes(gate))) { return; }
  }
  undeclared('command ' + file);
}

// Async spawn, exec, execFile and fork converge here. Sync launches go through
// their own bindings. Install before loading the production CLI module graph.
export function guardWorkflowCalls(gates: readonly string[] = [], registry?: string) {
  // Only the Pi worker may reach the scripted loopback provider, on its one declared port.
  const piLoopback = process.argv[2] === '--pi-session-worker' ? process.env.PARALLIX_TEST_PI_LOOPBACK : undefined;
  function scopedPs(file: string, args: string[]): string[] {
    if (!registry || file !== 'ps' || args.length !== 2 || args[0] !== '-eo' || args[1] !== 'pid=,etimes=,args=') { return args; }
    if (fs.existsSync(registry + '.unavailable')) { return ['--invalid-process-table-probe']; }
    const pids = fs.readFileSync(registry, 'utf8').trim().split('\n');
    return ['-p', pids.join(','), '-o', args[1]];
  }

  const { connect } = Socket.prototype;
  const prototype = childProcess.ChildProcess.prototype as unknown as {
    spawn(options: { file: string; args: string[] }): number;
  };
  const spawn = prototype.spawn;
  prototype.spawn = function (options) {
    if (options.file === 'codex' && options.args.length === 2 && options.args[1] === 'app-server') {
      const limits = consume('codex app-server', call => {
        if (!('codexProbe' in call)) { throw new Error('Expected rate-limit probe response'); }
        return call.codexProbe;
      });
      return spawn.call(this, { ...options, file: process.execPath,
        args: [process.execPath, '-e', probe, JSON.stringify(limits)] });
    }
    const args = scopedPs(options.file, options.args.slice(1));
    localCommand(options.file, args, gates);
    if (options.file === 'ps') { options.args = [options.args[0], ...args]; }
    return spawn.call(this, options);
  };
  const scriptedRemote = process.env.PARALLIX_TEST_PUBLICATION === '1';
  if (scriptedRemote) { guardAvailabilityProbe(); }
  childProcess.spawnSync = new Proxy(childProcess.spawnSync, {
    apply(target, receiver, args) {
      if (Array.isArray(args[1])) { args[1] = scopedPs(args[0], args[1]); }
      if (scriptedRemote && Array.isArray(args[1])) {
        const response = remoteGit(args[0], args[1]);
        if (response) { return response; }
      }
      localCommand(args[0], Array.isArray(args[1]) ? args[1] : [], gates);
      return Reflect.apply(target, receiver, args);
    },
  });
  childProcess.execSync = () => undeclared('execSync');
  // The integration overlap probe reads both Git blobs and merges temporary
  // files. A refused probe would itself be classified as a collision.
  childProcess.execFileSync = new Proxy(childProcess.execFileSync, {
    apply(target, receiver, args) {
      const [file, argv, options] = args;
      if (file !== 'git' || !Array.isArray(argv) || argv[0] !== '-C' || argv[1] !== process.env.PRIMARY_WORKTREE
        || !['cat-file', 'merge-file', 'ls-tree', 'ls-files', 'check-attr', 'config', 'status', 'diff'].includes(argv[2])
        || options?.shell) {
        return undeclared('execFileSync ' + file + ' ' + JSON.stringify(argv));
      }
      return Reflect.apply(target, receiver, args);
    },
  });
  syncBuiltinESMExports();

  // Preserve local Unix sockets used by workflow supervision. The browser
  // connects *to* the local web host. px itself needs no outgoing TCP.
  Socket.prototype.connect = new Proxy(Socket.prototype.connect, {
    apply(target, receiver, args) {
      const endpoint = Array.isArray(args[0]) ? args[0][0] : args[0];
      const loopback = typeof endpoint === 'object' && endpoint !== null && piLoopback !== undefined
        && String(endpoint.port) === piLoopback && endpoint.host === '127.0.0.1';
      if (!loopback && (typeof endpoint === 'string' ? !endpoint.startsWith('/') : !endpoint?.path || endpoint.port !== undefined)) { undeclared('outbound TCP'); }
      return Reflect.apply(target, receiver, args);
    },
  });
  const providerFetch = globalThis.fetch;
  globalThis.fetch = (endpoint, init) => piLoopback !== undefined && String(endpoint instanceof Request ? endpoint.url : endpoint).startsWith(`http://127.0.0.1:${piLoopback}/`)
    ? providerFetch(endpoint, init) : leadDecision(endpoint, init);
}

// Use real pipes and process termination. No provider executable is on PATH.
const probe = `
  const log = require('node:path').join(process.env.PARALLIX_HOME, 'probe.jsonl');
  const keys = ['DEEPINFRA_API_KEY', 'TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'AI_GATEWAY_API_KEY'];
  require('node:fs').appendFileSync(log, JSON.stringify({
    pid: process.pid, cwd: process.cwd(), home: process.env.CODEX_HOME,
    inherited: keys.filter(key => key in process.env),
  }) + '\\n');
  const reply = JSON.parse(process.argv[1]);
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id } = JSON.parse(line);
    require('node:fs').appendFileSync(log, JSON.stringify([method, id]) + '\\n');
    if (method === 'initialized') return;
    if (id === 2 && reply.error) {
      console.log(JSON.stringify({ id, error: reply.error }));
      return;
    }
    const result = id === 1 ? {} : { rateLimits: reply };
    console.log(JSON.stringify({ id, result }));
  });
`;
