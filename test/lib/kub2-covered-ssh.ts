import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { finished } from 'node:stream/promises';
import { homedir, machine } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import type { CoveredEarlyCiRemote } from './covered-early-ci.js';

export const KUB2_ARTIFACT_DIRECTORY = 'PARALLIX_KUB2_ARTIFACT_DIR';
export const EARLY_CI_REMOTE_HOSTS = 'PARALLIX_EARLY_CI_REMOTE_HOSTS';

export function remoteHostAliases(value: string) {
  const aliases = [...new Set(value.split(',').map(alias => alias.trim()))];
  if (aliases.some(alias => !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(alias) || alias === 'workstation')) {
    throw new Error('Early CI remote workers must be comma-separated SSH host aliases');
  }
  return aliases;
}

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

async function prepareCheckout(root: string, stage: string, signal: AbortSignal) {
  const checkout = path.join(stage, 'checkout');
  const clone = spawn('git', ['clone', '--quiet', '--depth=1', '--no-local', '--no-checkout', root, checkout],
    { stdio: ['ignore', 'ignore', 'inherit'], signal });
  if (await settled(clone) !== 0) { throw new Error('Cannot stage a disposable git checkout'); }
  return archiveInputs(stage, 'checkout', [
    '--transform=flags=rh;s,^build,checkout/build,;s,^NOTICES$,checkout/NOTICES,',
    '-C', stage, 'checkout/.git', '-C', root, 'build', 'NOTICES',
  ], signal);
}

async function prepareToolchain(testNode: string, stage: string, operatorHome: string, signal: AbortSignal) {
  const toolchain = path.join(stage, 'toolchain');
  const nodePrefix = path.dirname(path.dirname(fs.realpathSync(testNode)));
  const version = path.basename(nodePrefix);
  if (/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(version) &&
      path.dirname(nodePrefix) === path.join(operatorHome, '.nvm', 'versions', 'node') &&
      fs.existsSync(path.join(nodePrefix, 'bin', 'npm'))) {
    const seeded = await seededToolchain(version, process.env[KUB2_ARTIFACT_DIRECTORY], signal);
    if (seeded) { return { member: version, ...seeded }; }
    return { member: version, ...await archiveInputs(stage, 'node', ['-C', path.dirname(nodePrefix), version], signal) };
  }
  fs.mkdirSync(path.join(toolchain, 'bin'), { recursive: true });
  fs.copyFileSync(testNode, path.join(toolchain, 'bin', 'node'));
  fs.cpSync(path.join(nodePrefix, 'include'), path.join(toolchain, 'include'), { recursive: true });
  const npm = fs.realpathSync(process.env.npm_execpath || path.join(nodePrefix, 'bin', 'npm'));
  fs.cpSync(path.dirname(path.dirname(npm)), path.join(toolchain, 'lib', 'npm'), { recursive: true });
  fs.symlinkSync('../lib/npm/bin/npm-cli.js', path.join(toolchain, 'bin', 'npm'));
  fs.symlinkSync('../lib/npm/bin/npx-cli.js', path.join(toolchain, 'bin', 'npx'));
  return { member: 'toolchain', ...await archiveInputs(stage, 'node', ['-C', stage, 'toolchain'], signal) };
}

async function seededToolchain(version: string, directory: string | undefined, signal: AbortSignal) {
  if (!directory || !fs.existsSync(directory)) { return null; }
  const arch = machine() === 'x86_64' ? 'x64' : machine();
  const prefix = `node-${version}-linux-${arch}-`;
  const names = fs.readdirSync(directory).filter(name =>
    name.startsWith(prefix) && /^[a-f0-9]{64}\.tar\.zst$/.test(name.slice(prefix.length)));
  if (names.length !== 1) { return null; }
  const candidate = await archiveIdentity(path.join(directory, names[0]), signal);
  if (names[0] !== prefix + candidate.digest + '.tar.zst') {
    throw new Error('Configured kub2 Node archive did not match its digest');
  }
  return candidate;
}

async function archiveInputs(stage: string, kind: string, entries: string[], signal: AbortSignal) {
  const archive = path.join(stage, kind + '.tar.zst');
  const tar = spawn('tar', ['-I', 'zstd -T2 -1', '-cf', archive, ...entries],
  { stdio: ['ignore', 'ignore', 'inherit'], signal });
  if (await settled(tar) !== 0) { throw new Error('Cannot archive the built checkout and dependency inputs'); }
  return archiveIdentity(archive, signal);
}

async function archiveIdentity(archive: string, signal: AbortSignal) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(archive, { signal })) { hash.update(chunk); }
  return { archive, bytes: fs.statSync(archive).size, digest: hash.digest('hex') };
}

export async function admitKub2(options: {
  root: string;
  scratch: string;
  testNode: string;
  invocation: string;
  suites: readonly string[];
  host?: string;
  operatorHome?: string;
  waitForSlot?: boolean;
  signal: AbortSignal;
  receive: (result: unknown) => void;
}): Promise<CoveredEarlyCiRemote | null> {
  const { root, scratch, testNode, invocation, suites, signal, receive } = options;
  const host = remoteHostAliases(options.host ?? 'kub2')[0];
  if (options.host && host !== options.host) { throw new Error('Expected one SSH worker alias'); }
  // Explicit user config preserves host aliases but avoids machine-wide SSH
  // defaults. Host key verification and batch authentication are mandatory.
  const operatorHome = options.operatorHome ?? homedir();
  const userConfig = path.join(operatorHome, '.ssh', 'config');
  const script = fs.readFileSync(path.join(root, 'test/lib/kub2-covered-worker.sh'), 'utf8');
  const child = spawn('ssh', ['-F', fs.existsSync(userConfig) ? userConfig : '/dev/null',
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=2', '-T', host,
    'bash -c ' + "'" + script.replaceAll("'", "'\\''") + "' -- " + host], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, HOME: operatorHome },
  });
  const closed = settled(child);
  child.stdin.on('error', () => { /* Session termination is read from the close status. */ });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const close = async () => {
    child.stdin.end();
    try { await until(closed, 25_000, `${host} session did not settle`); }
    catch {
      child.kill('SIGKILL');
      await closed;
      throw new Error(`${host} session did not settle after cancellation`);
    } finally { signal.removeEventListener('abort', abort); }
  };
  const abort = () => child.stdin.destroy();
  signal.addEventListener('abort', abort, { once: true });
  const setupStarted = Date.now();
  try {
    signal.throwIfAborted();
    const first = await until(lines.next(), 8_000, `${host} did not answer admission`, signal);
    if (first.value !== `READY ${machine()}`) {
      throw new Error(first.value === 'BUSY' ? `${host} slot is busy` : `${host} is unavailable or uses a different architecture`);
    }
    const staging = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
    const checkout = await prepareCheckout(root, scratch, staging);
    const dependencies = await archiveInputs(scratch, 'dependencies', ['-C', root, 'node_modules'], staging);
    const toolchain = await prepareToolchain(testNode, scratch, operatorHome, staging);
    for (const [member, artifact] of [['checkout', checkout], ['node_modules', dependencies], [toolchain.member, toolchain]] as const) {
      child.stdin.write(`${member} ${artifact.bytes} ${artifact.digest}\n`);
      const request = await until(lines.next(), 20_000, `${host} did not request or verify ${member}`, staging);
      if (request.value === 'CACHED') {
        console.error(`[covered early CI] ${host} cache hit: ${member}`);
        continue;
      }
      if (request.value !== 'SEND') { throw new Error(`${host} rejected ${member}`); }
      const input = fs.createReadStream(artifact.archive, { signal: staging });
      input.pipe(child.stdin, { end: false });
      await finished(input);
    }
    const staged = await until(lines.next(), 20_000, `${host} did not verify the staged checkout`, staging);
    if (staged.value !== 'STAGED') { throw new Error(`${host} did not verify the staged checkout`); }
    console.error(`[covered early CI] ${host} staging elapsedMs=${Date.now() - setupStarted}`);
  } catch (error) {
    await close();
    signal.throwIfAborted();
    console.error(`[covered early CI] running locally: ${error instanceof Error ? error.message : error}`);
    return null;
  }

  try {
    child.stdin.write(`${invocation}${options.waitForSlot ? ' wait' : ''}\n${suites.map(suite => path.relative(root, suite)).join(' ')}\n`);
    const admission = await until(lines.next(), options.waitForSlot ? 630_000 : 45_000, `${host} shard did not finish admission`, signal);
    if (admission.value === 'BUSY') {
      await close();
      console.error(`[covered early CI] running locally: ${host} slot is busy`);
      return null;
    }
    if (admission.value !== 'ADMITTED') {
      const status = await until(closed, 25_000, `${host} shard did not settle`, signal);
      throw new Error(`${host} shard setup failed (status ${status})`);
    }
  } catch (error) {
    await close();
    signal.throwIfAborted();
    console.error(`[covered early CI] running locally: ${error instanceof Error ? error.message : error}`);
    return null;
  }

  return {
    close,
    async run(assignment, beforeTests) {
      signal.throwIfAborted();
      if (assignment.length !== suites.length || assignment.some((suite, index) => suite !== suites[index])) {
        throw new Error(`${host} shard assignment changed after setup`);
      }
      await beforeTests?.();
      signal.throwIfAborted();
      child.stdin.write('START\n');
      const marker = await until(lines.next(), 750_000, `${host} shard did not return a result`, signal);
      if (marker.value !== 'RESULT') {
        const status = await until(closed, 25_000, `${host} shard did not settle`, signal);
        throw Object.assign(new Error(`${host} shard exited without a result (status ${status})`), { status });
      }
      const result = await until(lines.next(), 15_000, `${host} result was interrupted`, signal);
      if (result.done || await until(closed, 25_000, `${host} did not release its slot`, signal) !== 0) {
        throw new Error(`${host} result was interrupted`);
      }
      receive(JSON.parse(result.value));
    },
  };
}
