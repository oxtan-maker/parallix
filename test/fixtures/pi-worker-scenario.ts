import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runGit } from './e2e-lifecycle-fixture.js';
import type { Scenario } from './workflow-scenario.js';

const PROVIDER = fileURLToPath(new URL('./pi-loopback-provider.mjs', import.meta.url));
const PROVIDER_STARTUP_TIMEOUT_MS = 5000;
const PROVIDER_STOP_TIMEOUT_MS = 1000;

/** Run the custom family through the real Pi worker; its configured model is stub/custom. */
export function routeCustomThroughPi({ repoRoot }: Scenario, replicas: readonly string[] = []) {
  const config = path.join(repoRoot, 'workflow.config.json');
  const parsed = JSON.parse(fs.readFileSync(config, 'utf8'));
  if (!replicas.length && parsed.adapters.agents.runners?.custom === 'pi') { return; }
  parsed.adapters.agents.runners = { custom: 'pi' };
  if (replicas.length) {
    parsed.adapters.agents.replicaPools = { 'stub/custom': replicas.map(id => ({ id, model: `${id}/model`, capacity: 1, provider: 'pi' })) };
  }
  fs.writeFileSync(config, JSON.stringify(parsed));
  runGit(repoRoot, ['commit', '-am', 'Run the custom family through Pi']);
}

/**
 * Route the worker's Pi SDK import to an isolated external package, so the
 * checkout's SDK can never answer. The legacy peer records any session it is
 * asked to open.
 */
export function installPiPeer(scenario: Scenario, version: string, { stall = false }: { stall?: boolean } = {}) {
  const dir = path.join(path.dirname(scenario.repoRoot), 'pi-peer');
  scenario.worker.env.PARALLIX_TEST_PI_PEER = dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: '@earendil-works/pi-coding-agent', version, type: 'module', main: 'index.js',
    exports: { '.': './index.js', './package.json': './package.json' },
  }));
  const source = stall ? [
    `export const VERSION = ${JSON.stringify(version)};`,
    'const later = () => new Promise(() => {});',
    'export const SessionManager = { list: later, create: () => ({}), open: () => ({}), continueRecent: () => ({}) };',
    'export const AuthStorage = { create: () => ({}) };',
    "export const ModelRegistry = { create: () => ({ find: () => ({ id: 'custom', provider: 'stub' }), getAll: () => [{ id: 'custom', provider: 'stub' }] }) };",
    'export const getAgentDir = () => ".";',
    'export const SettingsManager = { create: () => ({}) };',
    'export class DefaultResourceLoader {',
    '  constructor({ extensionFactories }) { this.extensions = extensionFactories.map(({ name }) => ({ path: `<inline:${name}>` })); }',
    '  async reload() {}',
    '  getExtensions() { return { extensions: this.extensions, errors: [] }; }',
    '}',
    'export const createAgentSession = later;',
  ].join('\n') : [
    "import fs from 'node:fs';",
    "const reached = () => fs.writeFileSync(new URL('./session-api-reached', import.meta.url), '');",
    `export const VERSION = ${JSON.stringify(version)};`,
    'export const SessionManager = { list: async () => { reached(); return []; }, create: () => { reached(); return {}; },',
    '  open: () => { reached(); return {}; }, continueRecent: () => { reached(); return {}; } };',
    "export const createAgentSession = async () => { reached(); throw new Error('session opened'); };", ''].join('\n');
  fs.writeFileSync(path.join(dir, 'index.js'), source);
  routeCustomThroughPi(scenario);
  return { reached: path.join(dir, 'session-api-reached') };
}

export interface LoopbackStep {
  label: string;
  requires?: string[];
  forbids?: string[];
  reply: { tool: { name: string; args: unknown } } | { text: string; finish?: 'stop' | 'length' };
}

function awaitProviderPort(child: ChildProcess): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let output = '';
    let settled = false;
    const timer = setTimeout(() => fail(new Error(`Pi loopback provider did not announce a port within ${PROVIDER_STARTUP_TIMEOUT_MS}ms`)), PROVIDER_STARTUP_TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout!.removeListener('data', onData);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
    };
    function succeed(port: number) {
      if (settled) { return; }
      settled = true;
      cleanup();
      resolve(port);
    }
    function fail(error: Error) {
      if (settled) { return; }
      settled = true;
      cleanup();
      reject(error);
    }
    function onData(data: Buffer) {
      output += data.toString();
      const match = /port (\d+)/.exec(output);
      if (match) { succeed(Number(match[1])); }
    }
    function onError(error: Error) { fail(error); }
    function onExit(code: number | null, signal: NodeJS.Signals | null) {
      fail(new Error(`Pi loopback provider exited before announcing a port (code ${code ?? 'unknown'}, signal ${signal ?? 'none'})`));
    }
    child.stdout!.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

async function stopProvider(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) { return; }
  const exited = new Promise<void>(resolve => { child.once('exit', () => resolve()); });
  child.kill();
  const force = setTimeout(() => { child.kill('SIGKILL'); }, PROVIDER_STOP_TIMEOUT_MS);
  let deadline: NodeJS.Timeout | undefined;
  const timeout = new Promise<void>(resolve => {
    deadline = setTimeout(resolve, PROVIDER_STOP_TIMEOUT_MS * 2);
  });
  await Promise.race([exited, timeout]);
  clearTimeout(force);
  if (deadline) { clearTimeout(deadline); }
}

/**
 * Serve an ordered script from a separate process, since the journey blocks
 * its own event loop while px runs. The checkout's real SDK serves the worker;
 * the model and compaction settings are the isolated Pi agent directory's.
 */
export async function startLoopbackPi(scenario: Scenario, steps: LoopbackStep[],
  { contextWindow, reserveTokens, keepRecentTokens, replicas = [], maxTokens = 2000, onSpawn }: {
    contextWindow: number; reserveTokens: number; keepRecentTokens: number; replicas?: string[]; maxTokens?: number;
    onSpawn?: (_child: ChildProcess) => void;
  }) {
  const root = path.dirname(scenario.repoRoot);
  const script = path.join(root, 'loopback-script.json');
  const log = path.join(root, 'loopback-requests.jsonl');
  fs.writeFileSync(script, JSON.stringify(steps));
  // The parent-owned stdin pipe closes on worker death, including SIGKILL.
  const child = spawn(process.execPath, [PROVIDER, script, log], { stdio: ['pipe', 'pipe', 'inherit'] });
  try {
    onSpawn?.(child);
    const port = await awaitProviderPort(child);
    const agentDir = path.join(root, 'pi-agent');
    fs.mkdirSync(agentDir, { recursive: true });
    const served = (prefix: string, id: string) => ({ baseUrl: `http://127.0.0.1:${port}${prefix}/v1`, api: 'openai-completions', apiKey: 'loopback',
      models: [{ id, contextWindow, maxTokens, input: ['text'], reasoning: false,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] });
    // A replica pool binds one provider per serving target; otherwise stub/custom is served directly.
    fs.writeFileSync(path.join(agentDir, 'models.json'), JSON.stringify({ providers: replicas.length
      ? Object.fromEntries(replicas.map(id => [id, served('/' + id, 'model')])) : { stub: served('', 'custom') } }));
    fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
      packages: [], skills: [], defaultProvider: 'stub', defaultModel: 'custom',
      compaction: { enabled: true, reserveTokens, keepRecentTokens },
    }));
    Object.assign(scenario.worker.env, { PARALLIX_TEST_PI_LOOPBACK: String(port), PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1' });
    routeCustomThroughPi(scenario, replicas);
    return {
      port,
      requests: () => {
        const contents = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd() : '';
        return contents ? contents.split('\n').map(line => JSON.parse(line)) : [];
      },
      stop: () => stopProvider(child),
    };
  } catch (error) {
    await stopProvider(child);
    throw error;
  }
}
