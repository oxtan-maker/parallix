// After npm run build, run with node --import tsx test/fixtures/deepinfra-fallback-manual.ts.
// Uses the installed OpenCode runner, loopback providers, and disposable Git and SQLite state.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { isSameLiveProcess } from '../../src/adapters/process/process-liveness.js';
import { liveProcessesWithEnvironment } from '../../src/adapters/process/process-group-liveness.js';
import { SqliteBlocklistRepository } from '../../src/adapters/sqlite/blocklist-repository.js';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../src/adapters/sqlite/migration-runner.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { SqliteOperationalHistoryRepository } from '../../src/adapters/sqlite/operational-history-repository.js';
import { SqliteWorkflowOperationStore } from '../../src/adapters/sqlite/workflow-operation-store.js';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { agentRouteKey } from '../../src/domain/agents.js';
import { missionId, missionLabels } from '../../src/domain/mission.js';
import { planCheckpoint } from '../../src/domain/checkpoint.js';
import type { RunSummary } from '../../src/application/run-history.js';
import { FLOW_LAUNCH_EVENT_TYPES, recordedLaunches } from '../../src/application/run-launch-history.js';
import { fixtureMission } from './mission-builders.js';
import { initCommittedRepository } from './git-repository.js';

const cli = path.resolve('build/px.mjs');
assert.equal(process.platform, 'linux', 'The fixture needs Linux /proc to settle detached provider processes');
assert.ok(fs.existsSync(cli), 'run npm run build first');
const opencode = execFileSync('which', ['opencode'], { encoding: 'utf8' }).trim();
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'px-deepinfra-fallback-'));
const base = path.join(root, 'repo');
const operator = path.join(root, 'operator');
const primary = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
const fallback = { agent: 'opencode', provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017' };
const local = { agent: 'custom', provider: 'local', model: 'fixture-local' };
const criterion = 'Keep the pre-existing edit';
const dummyKey = randomUUID();
const database = new SqliteDatabaseAdapter();
const blocklist = new SqliteBlocklistRepository(database);
const blockPrimary = () => blocklist.save({
  agent: primary.agent, route: primary, blocked: true, reason: 'controlled free capacity block',
  until: new Date(Date.now() + 300_000).toISOString(),
});
const failures: unknown[] = [];
let repair: 'verification' | 'checkpoint' | null = null;
let blockedDuringImplementation = false;
let observedRepairTool = false;
const requests: string[] = [];
const server = http.createServer(async (req, res) => {
  try {
    const paid = req.url === '/standard/chat/completions';
    const custom = req.url === '/local/chat/completions';
    assert.ok(paid || custom || req.url === '/free/chat/completions', req.url ?? 'No request URL');
    let json = '';
    for await (const chunk of req) { json += chunk.toString(); }
    const body = JSON.parse(json);
    const route = paid ? fallback : custom ? local : primary;
    assert.equal(body.model, route.model);
    assert.ok(req.headers.authorization === `Bearer ${paid ? dummyKey : 'fixture-free'}`);
    assert.equal(body.service_tier, undefined);
    requests.push(route.provider);

    const hasBash = body.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'bash');
    const hasResult = body.messages.some((message: { role: string }) => message.role === 'tool');
    if (repair === 'verification' && !paid && hasBash && !blockedDuringImplementation) {
      blockedDuringImplementation = true;
      await blockPrimary();
    }
    if (repair === 'checkpoint' && paid && hasBash) { await blocklist.deleteByAgent(local.agent); }
    const repairRoute = repair === 'verification' ? paid : repair === 'checkpoint' && custom;
    const shouldRepair = repairRoute && hasBash && !hasResult;
    if (repairRoute && hasBash && hasResult) { observedRepairTool = true; }
    const delta = shouldRepair ? { role: 'assistant', tool_calls: [{
      index: 0, id: 'call_fixture_repair', type: 'function', function: {
        name: 'bash',
        arguments: JSON.stringify({
          command: [
            'test "$(cat work.txt)" = "pre-existing edit"',
            'printf "repaired\\n" > repair.txt',
            'git add repair.txt',
            'git commit -m "Commit controlled repair"',
            `px checkpoint record --name CP-2 --criterion '${criterion}' --evidence 'work.txt preserved and repair.txt added' --next 'Rerun the failed verification'`,
            ...(repair === 'checkpoint' ? [
              `px checkpoint record --name CP-3 --criterion '${criterion}' --evidence 'work.txt preserved and repair.txt added' --next 'Resume review preparation'`,
            ] : []),
          ].join(' && '),
          description: 'Verify the existing work and write the gate repair',
        }),
      },
    }] } : { role: 'assistant', content: 'Controlled provider response.' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    for (const [part, finish] of [[delta, null], [{}, shouldRepair ? 'tool_calls' : 'stop']]) {
      res.write('data: ' + JSON.stringify({
        id: 'chatcmpl-fixture', object: 'chat.completion.chunk', created: 1, model: route.model,
        choices: [{ index: 0, delta: part, finish_reason: finish }],
      }) + '\n\n');
    }
    res.end('data: [DONE]\n\n');
  } catch (error) {
    failures.push(error);
    res.writeHead(500).end('fixture assertion failed');
  }
});

const cancellation = new AbortController();
function cancel(signal: 'SIGINT' | 'SIGTERM') {
  process.exitCode = 128 + os.constants.signals[signal];
  cancellation.abort(new Error(`Fixture cancelled by ${signal}`));
}
const sigint = () => cancel('SIGINT');
const sigterm = () => cancel('SIGTERM');
process.on('SIGINT', sigint);
process.on('SIGTERM', sigterm);

async function runPx(cwd: string, env: NodeJS.ProcessEnv, args: string[]): Promise<string> {
  const { signal } = cancellation;
  signal.throwIfAborted();
  const owner = randomUUID();
  const ownerVariable = 'PX_DEEPINFRA_FIXTURE_OWNER';
  const child = spawn(process.execPath, [cli, ...args], {
    cwd, env: { ...env, [ownerVariable]: owner }, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });

  let failure: Error | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const owned = () => liveProcessesWithEnvironment(ownerVariable, owner);
  const killOwned = (children: ReturnType<typeof owned>) => {
    for (const { pid, startId } of children) {
      if (!isSameLiveProcess(pid, startId)) { continue; }
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') { throw error; } }
    }
  };
  const send = (signum: NodeJS.Signals) => {
    if (!child.pid) { return; }
    try { process.kill(-child.pid, signum); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') { throw error; } }
  };
  const stop = (error: Error) => {
    if (failure) { return; }
    failure = error;
    send('SIGTERM');
    escalation = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) { send('SIGKILL'); }
      // The inherited token also owns the measured provider in its own group.
      killOwned(owned());
    }, 2_000);
  };
  const abort = () => stop(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => stop(new Error('px exceeded the fixture deadline')), 30_000);
  try {
    // Close follows process exit and drained stdio, including on spawn errors.
    const code = await new Promise<number | null>(resolve => {
      child.once('error', error => { failure ??= error; });
      child.once('close', resolve);
    });
    if (failure || code !== 0) {
      throw new Error(`px ${args.join(' ')} failed\n${stdout}\n${stderr}`, { cause: failure });
    }
    return stdout;
  } finally {
    clearTimeout(timeout);
    clearTimeout(escalation);
    signal.removeEventListener('abort', abort);
    // px can close before the provider, so its close alone cannot release
    // the checkout. Include any descendants reparented during escalation.
    let remaining = owned();
    while (remaining.length > 0) {
      killOwned(remaining);
      await pause(20);
      remaining = owned();
    }
  }
}

try {
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const provider = (model: string, endpoint: string, apiKey: string) => ({
    npm: '@ai-sdk/openai-compatible',
    options: { baseURL: `http://127.0.0.1:${address.port}/${endpoint}`, apiKey },
    models: { [model]: { name: model, tool_call: true } },
  });
  const repoFiles = {
    '.gitignore': '.workflow/\n',
    'work.txt': 'base\n',
    'verify.sh': 'case "$PWD" in *-px-4022) test -s repair.txt || { echo "repair.txt missing" >&2; exit 1; } ;; esac\n',
    'workflow.config.json': JSON.stringify({ adapters: {
      agents: { routes: [primary, fallback], runners: { custom: 'opencode' }, models: { custom: `${local.provider}/${local.model}`, codex: 'fixture-codex' } },
      terminal: { host: 'pipe' },
      verification: { command: 'sh ./verify.sh', defaultArea: 'all' },
      gates: { preIntegration: [{ key: 'worktree', command: 'test -s work.txt', order: 1 }] },
      review: { provider: 'none' },
    } }),
    'config/agents.json': JSON.stringify({ steps: {
      active: { eligible: [agentRouteKey(primary), local.agent] }, review: { eligible: ['codex'] },
    } }),
  };
  fs.mkdirSync(base);
  fs.mkdirSync(operator);
  const repo = initCommittedRepository(base, repoFiles);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.symlinkSync(cli, path.join(bin, 'px'));
  const opencodeConfig = path.join(root, 'opencode.json');
  fs.writeFileSync(opencodeConfig, JSON.stringify({
    $schema: 'https://opencode.ai/config.json', enabled_providers: ['opencode', 'deepinfra', 'local'],
    agent: { title: { disable: true }, summary: { disable: true } },
    provider: {
      opencode: provider(primary.model, 'free', 'fixture-free'),
      deepinfra: provider(fallback.model, 'standard', '{env:DEEPINFRA_API_KEY}'),
      local: provider(local.model, 'local', 'fixture-free'),
    },
  }));
  fs.writeFileSync(path.join(bin, 'codex'), `#!/bin/sh
case "$1" in --help|--version) exit 0 ;; esac
exec "${process.execPath}" "${cli}" review --submit-review approve --actor codex --message 'Disposable reviewer approval'
`, { mode: 0o755 });

  await database.open({ path: path.join(operator, 'parallix.db') });
  await new SqliteMigrationRunner(database).applyPending(loadDefaultMigrations());
  const missions = new SqliteMissionStore(database);
  const repositoryId = resolveCanonicalRepositoryId(base);
  const operations = new SqliteWorkflowOperationStore(database, repositoryId);
  const operationalHistory = new SqliteOperationalHistoryRepository(database);
  const env = {
    PATH: bin + path.delimiter + process.env.PATH, HOME: root, TMPDIR: root, PARALLIX_HOME: operator, PRIMARY_WORKTREE: base,
    PARALLIX_NO_TUI: '1', PARALLIX_NO_BUBBLEWRAP: '1', NO_COLOR: '1',
    OPENCODE_BIN: opencode, OPENCODE_CONFIG: opencodeConfig, OPENCODE_DISABLE_MODELS_FETCH: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', PARALLIX_ENABLE_DEEPINFRA: '1', DEEPINFRA_API_KEY: dummyKey,
  };
  for (const [slug, routes] of [
    ['px-4021', [fallback]], ['px-4022', [primary, fallback]], ['px-4023', [primary]], ['px-4024', [fallback, local]],
  ] as const) {
    cancellation.signal.throwIfAborted();
    const worktree = `${base}-${slug}`;
    repo.git('worktree', 'add', '-b', `mission/${slug}`, worktree);
    fs.writeFileSync(path.join(worktree, 'work.txt'), 'pre-existing edit\n');
    repair = slug === 'px-4022' ? 'verification' : slug === 'px-4024' ? 'checkpoint' : null;
    observedRepairTool = false;
    const checkpoints = [{ missionId: missionId(slug), name: 'CP-1',
      goalCheck: [{ criterion, evidence: 'work.txt' }], nextActionText: 'Exercise the controlled launch' }];
    await missions.save(fixtureMission(slug, {
      repositoryId, status: 'refined', predictedNelBucket: 'Small', labels: missionLabels(['ai_sdlc']),
      brief: { goal: criterion, why: 'Exercise fallback', scope: 'work.txt and repair.txt', outOfScope: [] },
      successCriteria: [criterion], completedSuccessCriteria: [0], declaredGates: ['test -s work.txt'],
      checkpoints: repair === 'checkpoint'
        ? planCheckpoint(checkpoints, { missionId: missionId(slug), name: 'CP-2', description: 'Exercise checkpoint repair' })
        : checkpoints,
    }), null);
    await blocklist.save({ agent: local.agent, blocked: true, reason: 'controlled local capacity block' });
    if (slug === 'px-4021') {
      await blockPrimary();
      const requestStart = requests.length;
      await assert.rejects(runPx(worktree, { ...env, DEEPINFRA_API_KEY: undefined }, ['active', slug]), /Missing DEEPINFRA_API_KEY/);
      assert.equal(requests.length, requestStart);
      assert.equal((await operations.latest(slug))?.providerStarted, false);
      const compensated = await missions.load(missionId(slug));
      assert.equal(compensated.kind, 'found');
      assert.equal(compensated.mission.status, 'refined');
      console.log(JSON.stringify({ slug, missingVariable: 'DEEPINFRA_API_KEY', providerStarted: false, status: 'refined' }));
    } else if (repair === 'checkpoint') { await blockPrimary(); }
    else { await blocklist.deleteByAgent(primary.agent, primary); }
    const requestStart = requests.length;
    const px = (...args: string[]) => runPx(worktree, env, args);
    const activeOutput = await px('active', slug);
    assert.deepEqual(failures, []);
    assert.ok(!fs.readFileSync(opencodeConfig, 'utf8').includes(dummyKey));
    assert.ok(!activeOutput.includes(dummyKey));
    assert.equal(fs.readFileSync(path.join(worktree, 'work.txt'), 'utf8'), 'pre-existing edit\n');
    if (repair) {
      assert.equal(fs.readFileSync(path.join(worktree, 'repair.txt'), 'utf8'), 'repaired\n');
      assert.ok(observedRepairTool);
      assert.match(activeOutput, repair === 'verification' ? /Repository verification passed/ : /Bouncing to the implementer for a targeted checkpoint repair/);
      const sessionIds = new Set([...activeOutput.matchAll(/"sessionID":"(ses_[^"]+)"/g)].map(match => match[1]));
      assert.equal(sessionIds.size, 2, 'repair must start a separate OpenCode session');
    }
    const historyJson = await px('history', 'list', '--json');
    assert.ok(!historyJson.includes(dummyKey));
    const history = JSON.parse(historyJson) as RunSummary[];
    const runs = history.map(run => run.record).filter(run => run.family === 'opencode' || run.family === local.agent).reverse();
    assert.deepEqual(runs.map(run => [run.configuredProvider, run.configuredModel, run.exitCode]),
      routes.map(route => [route.agent === local.agent ? undefined : route.provider, `${route.provider}/${route.model}`, 0]));
    const flowEvents = await operationalHistory.findByTypesForMissions(FLOW_LAUNCH_EVENT_TYPES, [slug], repositoryId);
    const flow = recordedLaunches(flowEvents, repositoryId).get(slug);
    assert.equal(flow?.incomplete, false);
    assert.deepEqual(flow?.launches.filter(launch => launch.role === 'execute').map(launch => launch.sourceId), runs.map(run => run.sourceId));
    assert.deepEqual([...new Set(requests.slice(requestStart))], routes.map(route => route.provider));
    console.log(JSON.stringify({ slug, repair, runs: runs.map(run => ({
      role: run.role, provider: run.configuredProvider, model: run.configuredModel, exit: run.exitCode,
    })), preservedEdit: true }));
  }
} catch (error) {
  if (!cancellation.signal.aborted) { throw error; }
  console.error(cancellation.signal.reason.message);
} finally {
  try {
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
    await database.close();
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    process.off('SIGINT', sigint);
    process.off('SIGTERM', sigterm);
  }
}
