// The same entry is re-executed by px web, its workers and the agent's px commands.
import { failureReason } from '../../src/domain/failure-reason.js';
import { guardWorkflowCalls } from './workflow-external.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { flushCompileCache, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import childProcess from 'node:child_process';
import { startPiAgent } from '../../src/adapters/agents/pi.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { __setSpawnAndTeeForTest, codexHomeRoot, startCodexDraftAgent } from '../../src/adapters/agents/codex.js';
import { fixtureGitReader } from './git-repository.js';
import { pxSequence, runCommandSequence } from './workflow-commands.js';
import { holdLaunch, pausePreparation, replayClaude } from './runtime-launch.js';
import { barrier } from './workflow-provider.js';
import { consume, undeclared } from './workflow-calls.js';

const checkouts = process.env.PARALLIX_TEST_GIT_READ_ROOTS;
if (checkouts) {
  childProcess.spawnSync = fixtureGitReader(JSON.parse(checkouts)) as typeof childProcess.spawnSync;
}
// Every CLI, worker and executor enters here. Limit the expensive host-wide
// session scan to this case's real processes, including competing clients.
const scoped = process.env.PARALLIX_TEST_SCOPE_PROCESS_TABLE;
const registry = scoped ? path.join(process.env.PARALLIX_HOME!, 'workflow-pids') : undefined;
if (registry) { fs.appendFileSync(registry, process.pid + '\n'); }
guardWorkflowCalls(JSON.parse(process.env.PARALLIX_TEST_LOCAL_GATES ?? '[]'), registry);
pausePreparation();
// An isolated external SDK stands in for the one an installed worker resolves,
// so the worker's real import and version admission run against it.
const piPeer = process.env.PARALLIX_TEST_PI_PEER;
if (piPeer) {
  registerHooks({ resolve: (specifier, context, next) => next(specifier === '@earendil-works/pi-coding-agent'
    ? pathToFileURL(path.join(piPeer, 'index.js')).href : specifier, context) });
}
setCommandPathProbe(() => '/scripted-agent');
setLauncherHealthProbe(() => ({ ok: true }));
setWorkflowLaunchPort(input => {
  const { prompt, worktree, env, slug, role, configuration } = input;
  return consume(`agent ${env?.FORGEJO_USER} ${role ?? 'draft'} ${slug}`, call => {
    assert.ok('agent' in call, 'Expected an agent script');
    if (call.model) { assert.equal(input.model, call.model); }
    for (const fragment of call.rejectPrompt ?? []) {
      assert.ok(!prompt.includes(fragment), 'Unexpected prompt fragment: ' + fragment);
    }
    assert.equal(env?.FORGEJO_USER, call.agent);
    assert.equal(slug, call.slug);
    assert.equal(role ?? 'draft', call.role);
    for (const fragment of call.expect) {
      assert.ok(prompt.includes(fragment), 'Missing prompt fragment: ' + fragment);
    }
    assert.equal(env?.PARALLIX_AGENT_LAUNCH, '1');
    if (call.owned) {
      assert.ok(env?.PARALLIX_WORKFLOW_OPERATION && env.PARALLIX_WORKFLOW_GENERATION, 'missing parent operation');
    }
    function worktreeFile(file: string) {
      const target = path.resolve(worktree, file);
      assert.ok(target.startsWith(worktree + path.sep));
      return target;
    }
    for (const [file, expected] of Object.entries(call.expectFiles ?? {})) {
      assert.equal(fs.readFileSync(worktreeFile(file), 'utf8'), expected, `${call.role} started with unexpected ${file}`);
    }
    for (const [file, contents] of Object.entries(call.files ?? {})) {
      const target = worktreeFile(file);
      if (contents === null) { fs.unlinkSync(target); }
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, contents);
      }
    }
    if (call.commit || call.continueRebase) {
      const finish = call.continueRebase ? ['-c', 'core.editor=:', 'rebase', '--continue'] : ['commit', '-m', call.commit!];
      for (const args of [['add', '--', ...Object.keys(call.files ?? {})], finish]) {
        const git = childProcess.spawnSync('git', args, { cwd: worktree, encoding: 'utf8' });
        assert.equal(git.status, 0, git.stdout + git.stderr);
      }
    }
    // Match the provider launchers. The forwarded configuration carries the
    // source round and the selected response ID for a retained repair.
    const launchEnv = { ...configuration?.forwardedEnvironment, ...env };
    const result = { status: call.exit ?? 0, stdout: '', stderr: call.stderr ?? '',
      failureReason: call.quotaReset ? failureReason('agent-quota', 'provider', { resetAt: call.quotaReset }) : undefined };
    if (call.parallelGroup) {
      // Keep the coordinator free to settle SQLite writes while both real
      // verdict processes contend for the same mission version.
      const submit = async () => {
        for (const args of call.px ?? []) {
          assert.ok(Array.isArray(args), 'Parallel verdicts must succeed');
          await promisify(childProcess.execFile)(process.execPath, [process.argv[1], ...args], {
            cwd: worktree, env: launchEnv, timeout: 8000,
          });
        }
        return result;
      };
      return { resultPromise: submit().catch(error => undeclared('failed parallel verdict: ' + error)) };
    }
    const commands = call.px ?? [];
    function runCommands() {
      if (commands.some(cmd => !Array.isArray(cmd) && 'sourceRound' in cmd)) {
        for (const cmd of commands) {
          const childEnv = { ...launchEnv };
          if (!Array.isArray(cmd) && 'sourceRound' in cmd && cmd.sourceRound !== undefined) {
            assert.ok(Number(launchEnv.PARALLIX_REVIEW_SOURCE_ROUND) > cmd.sourceRound, 'Missing newer reviewer launch round');
            childEnv.PARALLIX_REVIEW_SOURCE_ROUND = String(cmd.sourceRound);
          }
          pxSequence({ entry: process.argv[1], env: childEnv }, worktree, [cmd]);
        }
      } else {
        pxSequence({ entry: process.argv[1], env: launchEnv }, worktree, commands);
      }
    }
    if (!call.pauseBeforeCommands) { runCommands(); }
    if (call.pi) { return startPiAgent(input); }
    if (call.launchError) {
      const failure = { status: null, error: new Error(call.launchError), invalidContract: call.invalidContract };
      if (call.pauseAfter === true) { return { resultPromise: holdLaunch('agent').then(() => failure) }; }
      return { result: failure };
    }
    if (call.claudeStream) {
      assert.equal(call.agent, 'claude');
      return replayClaude(input, call.claudeStream);
    }
    if (call.codexRollout) {
      assert.equal(call.agent, 'codex');
      const events = call.codexRollout;
      __setSpawnAndTeeForTest(async (command, args, options) => {
        if (command !== 'codex' || !args.includes('exec') || options?.input !== prompt) {
          return undeclared('unexpected Codex invocation');
        }
        const sessions = path.join(codexHomeRoot(worktree), '.codex', 'sessions');
        fs.mkdirSync(sessions, { recursive: true });
        fs.writeFileSync(path.join(sessions, 'rollout-scripted.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
        return { status: 1, signal: null, stdout: '', stderr: '', error: null,
          failureReason: failureReason('process-failed', 'process', { exitCode: 1 }) };
      });
      try {
        return startCodexDraftAgent(input);
      } finally { __setSpawnAndTeeForTest(null); }
    }
    if (call.pauseBeforeCommands) {
      return { resultPromise: barrier(process.env.PARALLIX_TEST_DATABASE_HOME!, 'verdict').then(() => {
        runCommands();
        return result;
      }).catch(error => undeclared('delayed agent commands: ' + error)) };
    }
    if (call.pauseAfter) {
      const marker = call.pauseAfter === true ? 'agent' : call.pauseAfter;
      return { resultPromise: holdLaunch(marker).then(() => result) };
    }
    return { result };
  }, env?.FORGEJO_USER);
});

// A pooled custom review needs the production launcher, which a scripted port replaces.
if (process.env.PARALLIX_TEST_REAL_PI === '1') { setWorkflowLaunchPort(null); }

// In this disposable CLI only, let a second real writer finish between the
// list read and the edit. Preserve the actual snapshot, validation and save.
const competingGate = process.env.PARALLIX_TEST_COMPETING_GATE;
if (competingGate) {
  delete process.env.PARALLIX_TEST_COMPETING_GATE;
  const { MissionBriefService } = await import('../../src/application/mission-brief-service.js');
  const read = MissionBriefService.prototype.readGates;
  MissionBriefService.prototype.readGates = async function (request) {
    MissionBriefService.prototype.readGates = read;
    const snapshot = await read.call(this, request);
    pxSequence({ entry: process.argv[1], env: process.env }, process.cwd(), [
      ['gate', 'add', '--command', competingGate],
    ]);
    return snapshot;
  };
}

// Let a second CLI commit its assignment after the first has read the
// Mission. The first writer still uses its actual version and SQLite save.
if (process.env.PARALLIX_TEST_COMPETING_ASSIGNMENT === '1') {
  delete process.env.PARALLIX_TEST_COMPETING_ASSIGNMENT;
  const { SqliteMissionStore } = await import('../../src/adapters/sqlite/mission-store.js');
  const save = SqliteMissionStore.prototype.save;
  SqliteMissionStore.prototype.save = async function (mission, version) {
    SqliteMissionStore.prototype.save = save;
    pxSequence({ entry: process.argv[1], env: process.env }, process.cwd(), [
      ['assign', '--slug', mission.id, '--agent', 'codex'],
    ]);
    return save.call(this, mission, version);
  };
}

if (process.connected) { process.once('disconnect', () => process.kill(process.pid, 'SIGTERM')); }
// The parent waits for its workers. Publish the compiled entry before they
// start so the first draft, worker, executor and agent can share it.
flushCompileCache();
if (process.argv[2] === '--fixture-claude') {
  let bytes = 0;
  for await (const chunk of process.stdin) { bytes += chunk.length; }
  assert.ok(bytes > 0);
  process.stdout.write(process.argv[3]);
  process.exitCode = 1;
} else if (process.argv[2] === '--workflow-observe' && process.env.PARALLIX_TEST_HOLD_BOARD_OBSERVER === '1') {
  // Keep the child alive without announcing readiness. Release queued reads
  // with an explicit failure after the test has reached the loopback host.
  let firstRead = true;
  process.on('message', async ({ id }: { id: number }) => {
    const marker = firstRead ? 'board-observer' : 'board-observer-retry';
    firstRead = false;
    await barrier(process.env.PARALLIX_TEST_DATABASE_HOME!, marker);
    process.send?.({ id, error: 'Scripted board observer failure' });
  });
} else if (process.argv[2] === '--fixture-commands') { await runCommandSequence(); }
else if (process.argv[2] === '--fixture-automatic') {
  process.argv.splice(2, 1);
  const { withinCliInvocation } = await import('../../src/composition/review-operator-resume.js');
  await withinCliInvocation(false, () => import('../../src/entry/px.js'));
} else { await import('../../src/entry/px.js'); }
