import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { homedir, machine } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import type { CoveredEarlyCiRemote } from './covered-early-ci.js';

function settled(child: ChildProcess): Promise<number> {
  return new Promise(resolve => {
    child.once('error', () => resolve(1));
    child.once('close', (code) => resolve(code ?? 1));
  });
}

async function until<T>(operation: Promise<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
  const stop = new AbortController();
  const combined = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
  try {
    return await Promise.race([operation, pause(ms, undefined, { signal: combined }).then(() => { throw new Error(message); })]);
  } finally {
    stop.abort();
  }
}

async function prepareArchive(root: string, testNode: string, stage: string, signal: AbortSignal) {
  const checkout = path.join(stage, 'checkout');
  const clone = spawn('git', ['clone', '--quiet', '--depth=1', '--no-local', '--no-checkout', root, checkout],
    { stdio: ['ignore', 'ignore', 'inherit'], signal });
  if (await settled(clone) !== 0) { throw new Error('Cannot stage a disposable git checkout'); }
  const toolchain = path.join(stage, 'toolchain');
  const nodePrefix = path.dirname(path.dirname(fs.realpathSync(testNode)));
  fs.mkdirSync(path.join(toolchain, 'bin'), { recursive: true });
  fs.copyFileSync(testNode, path.join(toolchain, 'bin', 'node'));
  fs.cpSync(path.join(nodePrefix, 'include'), path.join(toolchain, 'include'), { recursive: true });
  const npm = fs.realpathSync(process.env.npm_execpath || path.join(nodePrefix, 'bin', 'npm'));
  fs.cpSync(path.dirname(path.dirname(npm)), path.join(toolchain, 'lib', 'npm'), { recursive: true });
  fs.symlinkSync('../lib/npm/bin/npm-cli.js', path.join(toolchain, 'bin', 'npm'));
  fs.symlinkSync('../lib/npm/bin/npx-cli.js', path.join(toolchain, 'bin', 'npx'));
  const archive = path.join(stage, 'input.tar.zst');
  const tar = spawn('tar', ['--use-compress-program=zstd -T2 -1', '-cf', archive,
    '--transform=flags=rh;s,^node_modules,checkout/node_modules,;s,^build,checkout/build,;s,^NOTICES$,checkout/NOTICES,',
    '-C', stage, 'checkout/.git', 'toolchain', '-C', root, 'node_modules', 'build', 'NOTICES'],
  { stdio: ['ignore', 'ignore', 'inherit'], signal });
  if (await settled(tar) !== 0) { throw new Error('Cannot archive the built checkout and dependency inputs'); }
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(archive, { signal })) { hash.update(chunk); }
  return { archive, bytes: fs.statSync(archive).size, digest: hash.digest('hex') };
}

export async function admitKub2(options: {
  root: string;
  scratch: string;
  testNode: string;
  invocation: string;
  signal: AbortSignal;
  receive: (result: unknown) => void;
}): Promise<CoveredEarlyCiRemote | null> {
  const { root, scratch, testNode, invocation, signal, receive } = options;
  // Explicit user config preserves host aliases but avoids machine-wide SSH
  // defaults. Host key verification and batch authentication are mandatory.
  const userConfig = path.join(homedir(), '.ssh', 'config');
  const script = fs.readFileSync(path.join(root, 'test/lib/kub2-covered-worker.sh'), 'utf8');
  const child = spawn('ssh', ['-F', fs.existsSync(userConfig) ? userConfig : '/dev/null',
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-T', 'kub2',
    'bash -c ' + "'" + script.replaceAll("'", "'\\''") + "'"], { stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = settled(child);
  child.stdin.on('error', () => { /* Session termination is read from the close status. */ });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const close = async () => {
    child.stdin.end();
    try { await until(closed, 25_000, 'kub2 session did not settle'); }
    catch {
      child.kill('SIGKILL');
      await closed;
      throw new Error('kub2 session did not settle after cancellation');
    } finally { signal.removeEventListener('abort', abort); }
  };
  const abort = () => child.stdin.destroy();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const first = await until(lines.next(), 8_000, 'kub2 did not answer admission', signal);
    if (first.value !== `READY ${machine()}`) {
      throw new Error(first.value === 'BUSY' ? 'kub2 slot is busy' : 'kub2 is unavailable or uses a different architecture');
    }
    const staging = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    const { archive, bytes, digest } = await prepareArchive(root, testNode, scratch, staging);
    child.stdin.write(`${bytes} ${digest}\n`);
    const input = fs.createReadStream(archive, { signal: staging });
    input.pipe(child.stdin, { end: false });
    await finished(input);
    const staged = await until(lines.next(), 20_000, 'kub2 did not verify the staged checkout', staging);
    if (staged.value !== 'STAGED') { throw new Error('kub2 did not verify the staged checkout'); }
  } catch (error) {
    await close();
    signal.throwIfAborted();
    console.error(`[covered early CI] running locally: ${error instanceof Error ? error.message : error}`);
    return null;
  }

  return {
    close,
    async run(suites, beforeTests) {
      signal.throwIfAborted();
      child.stdin.write(`${invocation}${beforeTests ? ' admit' : ''}\n${suites.map(suite => path.relative(root, suite)).join(' ')}\n`);
      let marker = await until(lines.next(), beforeTests ? 45_000 : 750_000, 'kub2 shard did not respond', signal);
      if (beforeTests && marker.value === 'ADMITTED') {
        await beforeTests();
        signal.throwIfAborted();
        child.stdin.write('START\n');
        marker = await until(lines.next(), 750_000, 'kub2 shard did not return a result', signal);
      }
      if (marker.value !== 'RESULT') {
        const status = await until(closed, 25_000, 'kub2 shard did not settle', signal);
        throw Object.assign(new Error(`kub2 shard exited without a result (status ${status})`), { status });
      }
      const result = await until(lines.next(), 15_000, 'kub2 result was interrupted', signal);
      if (result.done || await until(closed, 25_000, 'kub2 did not release its slot', signal) !== 0) {
        throw new Error('kub2 result was interrupted');
      }
      receive(JSON.parse(result.value));
    },
  };
}
