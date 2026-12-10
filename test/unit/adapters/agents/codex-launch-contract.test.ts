import type { SessionMarkerPort } from '../../../../src/application/domain-ports.js';
import { missionId as fixtureMissionId } from '../../../../src/domain/mission.js';
import { AgentPoolExhaustedError } from '../../../../src/domain/agents.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env };
// Historical regression provenance: TASK-1322, TASK-2328, TASK-2209, TASK-2211, TASK-2266.
// Codex launcher contract: command/session parsing, draft invocation, CODEX_HOME isolation
// and operator config/auth/MCP linking.
//
// Behavior-owned suite (TASK-2622.11). Legacy case names are unchanged; each section keeps its
// historical task provenance.
//   Codex launcher basics: task-1322, TASK-2328
//   MCP config linked not copied: task-2209
//   Operator state isolation: task-2211, TASK-2328
//   Operator HOME retention: task-2266

import test, { describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { mockModule, installModuleMocks } from '../../../lib/module-mock.js';
import { detectLimitHit, formatBlockUntil, ceilToNextHour } from '../../../../src/application/services/agent-limit.js';
import { startAgent } from '../../../../src/adapters/agents/agents.js';
import { resolveBlockContext } from '../../../../src/adapters/agents/agent-block-selection.js';
import { setBubblewrapProbeForTest, withSandboxProfile } from '../../../../src/adapters/process/bubblewrap.js';
const codexModule = mockModule<typeof import('../../../../src/adapters/agents/codex.js')>('../../../../src/adapters/agents/codex.js', import.meta.url);
await installModuleMocks();

describe("Codex launcher basics ,", () => {
  test.afterEach(() => mock.restoreAll());

  const codex = codexModule;

  // ---------- resolveCodexCommand ----------

  const { resolveCodexCommand } = codexModule;
  const { extractCodexSessionId } = codexModule;
  const { buildCodexDraftInvocation, codexStateRoot } = codexModule;
  const { codexHomeRoot } = codexModule;
  const { codexConfigPath } = codexModule;
  const { codexAuthPath } = codexModule;
  const { ensureCodexHome } = codexModule;

  test('resolveCodexCommand returns bare "codex"', () => {
    assert.equal(resolveCodexCommand(), 'codex');
  });

  // ---------- extractCodexSessionId ----------

  test('extractCodexSessionId matches codex resume pattern', () => {
    const id = extractCodexSessionId('Some text\ncodex resume abc123-def456\nend');
    assert.equal(id, 'abc123-def456');
  });

  test('extractCodexSessionId matches Session ID alt pattern', () => {
    const id = extractCodexSessionId('Session ID: abc123de-f456');
    assert.equal(id, 'abc123de-f456');
  });

  test('extractCodexSessionId alt pattern is case-insensitive', () => {
    const id = extractCodexSessionId('session id: abc123');
    assert.equal(id, 'abc123');
  });

  test('extractCodexSessionId returns null for no match', () => {
    // @ts-expect-error Intentional non-string session-parser input.
    assert.equal(extractCodexSessionId(null), null);
    assert.equal(extractCodexSessionId(''), null);
  });

  // ---------- buildCodexDraftInvocation ----------

  test('Codex template keeps approval policy at top level and project trust intact (TASK-2570)', () => {
    const template = fs.readFileSync(new URL('../../../../templates/codex/config.toml', import.meta.url), 'utf8');
    const operatorHome = registeredMkdtemp('codex-policy-home-');
    const worktree = registeredMkdtemp('codex-policy-worktree-');
    try {
      fs.writeFileSync(path.join(operatorHome, 'config.toml'), template);
      ensureCodexHome(worktree, resolveConfiguration({ CODEX_HOME: operatorHome }));
      assert.equal(fs.readlinkSync(codexConfigPath(worktree)), path.join(operatorHome, 'config.toml'));
      const linked = fs.readFileSync(codexConfigPath(worktree), 'utf8');
      assert.equal(linked, template);
      const firstTable = linked.indexOf('[');
      assert.ok(firstTable >= 0);
      assert.match(linked.slice(0, firstTable), /^approval_policy = "never"$/m);
      assert.match(linked.slice(firstTable), /^\[projects\."\.\."\]\s*\ntrust_level = "trusted"$/m);
      assert.doesNotMatch(linked.slice(firstTable), /approval_policy/);
    } finally {
      fs.rmSync(operatorHome, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });

  test('headless Codex launches and resumes use top-level approval and project trust overrides', () => {
    // Dots in both parent and worktree: Codex 0.175 splits dotted override keys at them (PX-0108).
    const worktree = '/tmp/codex.config-regression/mission.15';
    for (const options of [{}, { resume: true }, { resume: true, sessionId: 'session-1' }]) {
      const invocation = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'config check', worktree, interactive: false, ...options });
      const overrides = invocation.args.filter((_, index) => invocation.args[index - 1] === '--config');
      assert.equal(overrides.filter(arg => arg === 'approval_policy="never"').length, 1);
      assert.deepEqual(overrides.filter(arg => arg.startsWith('projects')), [
        'projects={"/tmp/codex.config-regression"={trust_level="trusted"},"/tmp/codex.config-regression/mission.15"={trust_level="trusted"}}',
      ]);
      assert.equal(overrides.some(arg => arg.includes('.approval_policy=')), false);
    }
  });

  test('project trust stays one valid TOML table for the root worktree and control characters in paths (PX-0108)', () => {
    const cases: [string, string][] = [
      ['/', 'projects={"/"={trust_level="trusted"}}'],
      ['/tmp/mission.15\n\u007f', 'projects={"/tmp"={trust_level="trusted"},"/tmp/mission.15\\n\\u007F"={trust_level="trusted"}}'],
      // A lone surrogate reaches the filesystem and cwd as U+FFFD; TOML rejects its escape.
      ['/tmp/mission\uD800', 'projects={"/tmp"={trust_level="trusted"},"/tmp/mission\uFFFD"={trust_level="trusted"}}'],
    ];
    for (const [worktree, expected] of cases) {
      for (const options of [{}, { resume: true }, { resume: true, sessionId: 'session-1' }]) {
        const { args } = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'p', worktree, interactive: false, ...options });
        assert.deepEqual(args.filter(arg => arg.startsWith('projects')), [expected]);
      }
    }
  });

  test('buildCodexDraftInvocation leaves native sandboxing to Bubblewrap by default', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp', interactive: false });
    assert.equal(inv.command, 'codex');
    assert.ok(inv.args.includes('exec'));
    assert.equal(inv.args.includes('--sandbox'), false);
  });

  test('buildCodexDraftInvocation enables the native sandbox only as a fallback', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp', interactive: false, sandbox: true });
    assert.ok(inv.args.includes('--sandbox'));
    assert.ok(inv.args.includes('workspace-write'));
  });

  test('buildCodexDraftInvocation uses full-auto path when interactive is true', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp', interactive: true });
    assert.equal(inv.command, 'codex');
    assert.ok(inv.args.includes('--full-auto'));
    assert.ok(inv.args.includes('--cd'));
  });

  test('buildCodexDraftInvocation uses resume with sessionId', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp', resume: true, sessionId: 'abc123' });
    assert.ok(inv.args.includes('resume'));
    assert.ok(inv.args.includes('abc123'));
  });

  test('buildCodexDraftInvocation uses --last when resume is true but no sessionId', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp', resume: true, sessionId: null });
    assert.ok(inv.args.includes('--last'));
  });

  test('buildCodexDraftInvocation isolates CODEX_HOME for non-interactive launches', () => {
    const originalCodexHome = environment.CODEX_HOME;
    try {
      environment.CODEX_HOME = '/tmp/originating-codex-home';
      const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp', interactive: false });
      assert.equal(inv.options.env.CODEX_HOME, codexStateRoot('/tmp'));
    } finally {
      if (originalCodexHome === undefined) delete environment.CODEX_HOME;
      else environment.CODEX_HOME = originalCodexHome;
    }
  });

  // ---------- codex home helpers ----------

  test('codexHomeRoot returns the expected path', () => {
    assert.equal(codexHomeRoot('/tmp/worktree'), '/tmp/worktree/.workflow/codex-home');
  });

  test('codexConfigPath returns the expected path', () => {
    assert.ok(codexConfigPath('/tmp/worktree').includes('.codex/config.toml'));
  });

  test('codexAuthPath returns the expected path', () => {
    assert.ok(codexAuthPath('/tmp/worktree').includes('.codex/auth.json'));
  });

  test('buildCodexDraftInvocation applies headless multi-agent and trust overrides', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp/work"tree', interactive: false });
    assert.ok(inv.args.includes('features.multi_agent=true'));
    assert.ok(inv.args.includes('approval_policy="never"'));
    assert.ok(inv.args.some(arg => arg.includes('trust_level="trusted"')));
    assert.ok(inv.args.some(arg => arg.includes('\\"')));
  });

  test('ensureCodexHome completes without optional source config', () => {
    const fakeHome = registeredMkdtemp('codex-nohome-');
    const worktree = registeredMkdtemp('codex-wt2-');
    const origHome = environment.HOME;
    try {
      environment.HOME = fakeHome;
      ensureCodexHome(worktree, resolveConfiguration({ HOME: fakeHome }));
      assert.ok(!fs.existsSync(codexConfigPath(worktree)), 'mission setup must not write a Codex config');
    } finally {
      environment.HOME = origHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });

  // ---------- model override ----------

  test('buildCodexDraftInvocation adds -m flag when model is provided', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp', interactive: false, model: 'gpt-5.4-mini' });
    const i = inv.args.indexOf('-m');
    assert.ok(i !== -1);
    assert.equal(inv.args[i + 1], 'gpt-5.4-mini');
  });

  test('buildCodexDraftInvocation omits -m flag when model is null/undefined', () => {
    assert.ok(!buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 't', worktree: '/tmp', interactive: false }).args.includes('-m'));
    assert.ok(!buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 't', worktree: '/tmp', interactive: false, model: null }).args.includes('-m'));
  });

  test('buildCodexDraftInvocation adds -m flag on the resume path too', () => {
    const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 't', worktree: '/tmp', resume: true, sessionId: 'abc', model: 'gpt-5.4-mini' });
    assert.ok(inv.args.includes('-m'));
    assert.ok(inv.args.includes('gpt-5.4-mini'));
  });

  test('scoped Codex effort reaches fresh and resumed draft, implementation, and review launches (PX-0049)', async () => {
    const launches: string[][] = [];
    codex.__setSpawnAndTeeForTest((_command, args) => {
      launches.push([...args]);
      return Promise.resolve({ status: 0, signal: null, stdout: 'codex resume abc12345\n', stderr: '', error: null });
    });
    const configuration = resolveConfiguration({
      ...environment,
      PARALLIX_CODEX_REASONING_EFFORT: 'low',
    });
    try {
      for (const launch of [
        { role: 'draft' as const, resume: false, sessionId: null },
        { role: 'execute' as const, resume: true, sessionId: 'execute-session' },
        { role: 'review' as const, resume: true, sessionId: 'review-session' },
      ]) {
        const worktree = registeredMkdtemp(`codex-effort-${launch.role}-`);
        await codex.startCodexDraftAgent({
          configuration, prompt: `${launch.role} prompt`, worktree,
          role: launch.role, resume: launch.resume, sessionId: launch.sessionId,
          model: 'gpt-6-luna',
        }).resultPromise;
      }
      assert.equal(launches.length, 3);
      for (const args of launches) {
        assert.ok(args.includes('gpt-6-luna'));
        assert.ok(args.includes('model_reasoning_effort="low"'));
      }
      assert.equal(launches[0].includes('resume'), false);
      assert.equal(launches[1].includes('resume'), true);
      assert.equal(launches[2].includes('resume'), true);
    } finally {
      codex.__setSpawnAndTeeForTest(null);
    }
  });

  // ---------- startCodexDraftAgent stale session detection (task-1322) ----------

  test('startCodexDraftAgent retries without exec resume when spawn returns "Session not found"', async () => {
    const deletion: { value: Parameters<SessionMarkerPort['delete']> | null } = { value: null };
    const mockSessionPort: SessionMarkerPort = { find: async () => null, save: async () => { throw new Error('Unexpected session save'); }, findResumable: async () => null, delete: async (...args) => { deletion.value = args; } };
    let spawnCount = 0;
    const mockSpawn: NonNullable<Parameters<typeof codex.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
      spawnCount++;
      if (spawnCount === 1) {
        return Promise.resolve({ failureReason: { version: 1, code: 'provider-session-missing', source: 'provider' }, status: 1, signal: null, stdout: '', stderr: 'Error: Session not found', error: null });
      }
      return Promise.resolve({ status: 0, signal: null, stdout: 'codex resume sess_fresh\n', stderr: '', error: null });
    };

    codex.__setSpawnAndTeeForTest(mockSpawn);
    codex.__setSessionPortForTest(mockSessionPort);

    const { invocation, resultPromise } = codex.startCodexDraftAgent({ configuration: resolveConfiguration(environment),
      prompt: 'review task', worktree: '/tmp/wt', env: {}, resume: true, sessionId: 'ses_stale', slug: fixtureMissionId('task-1322'), role: 'review'
    });
    const result = await resultPromise;

    assert.equal(spawnCount, 2, 'must spawn twice: stale session then fresh');
    assert.ok(invocation.args.includes('resume'), 'original invocation must include resume');
    assert.deepEqual(deletion.value, ['task-1322', 'review'], 'marker must be cleared through the port');
    assert.equal(result.status, 0, 'final result must show success');

    codex.__setSpawnAndTeeForTest(null);
    codex.__setSessionPortForTest(null);
  });

  test('headless fresh, resumed and --last launches pass the prompt on stdin, never as argv (TASK-2760)', () => {
    const prompt = 'repair — réparation\n'.repeat(4);
    for (const options of [{}, { resume: true, sessionId: 'abc123' }, { resume: true, sessionId: null }]) {
      const inv = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt, worktree: '/tmp', interactive: false, model: 'gpt-5.4-mini', ...options });
      assert.equal(inv.args.at(-1), '-', 'codex exec and exec resume read `-` from stdin');
      assert.equal(inv.args.includes(prompt), false);
      assert.equal(inv.options.input, prompt);
    }
    const last = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt, worktree: '/tmp', resume: true, sessionId: null });
    assert.deepEqual(last.args.slice(-2), ['--last', '-']);
    const interactive = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt, worktree: '/tmp', interactive: true });
    assert.equal(interactive.options.input, undefined, 'the interactive TUI keeps the terminal on stdin');
  });

  test('a codex 0.162 unknown-session error falls back to a fresh stdin launch with the same prompt (TASK-2760)', async () => {
    let deleted: { missionId: string; role: string } | null = null;
    const mockSessionPort = { async find() { return null; }, async save() {}, async findResumable() { return null; }, async delete(missionId, role) { deleted = { missionId, role }; } } satisfies SessionMarkerPort;
    const spawns: { args: readonly string[]; input: unknown; configuration: unknown; capture: unknown }[] = [];
    codex.__setSpawnAndTeeForTest((cmd, args, opts) => {
      spawns.push({ args, input: opts?.input, configuration: opts?.configuration, capture: opts?.capture });
      return Promise.resolve(spawns.length === 1
        ? { failureReason: { version: 1, code: 'provider-session-missing', source: 'provider' }, status: 1, signal: null, stdout: '', stderr: 'Error: thread/resume: thread/resume failed: no rollout found for thread id abc (code -32600)', error: null }
        : { status: 0, signal: null, stdout: 'codex resume 1234abcd\n', stderr: '', error: null });
    });
    codex.__setSessionPortForTest(mockSessionPort);
    const capture = { write() {} };
    try {
      const { resultPromise } = codex.startCodexDraftAgent({ configuration: resolveConfiguration({ ...environment, PARALLIX_CODEX_REASONING_EFFORT: 'low' }),
        prompt: 'resume prompt', worktree: registeredMkdtemp('codex-stale-'), resume: true, sessionId: 'abc', slug: fixtureMissionId('task-2760'), role: 'execute', model: 'gpt-6-luna', teeOptions: { capture } });
      const result = await resultPromise;
      assert.equal(spawns.length, 2);
      assert.ok(spawns[0].args.includes('resume'));
      assert.equal(spawns[1].args.includes('resume'), false);
      assert.deepEqual(spawns.map(spawn => [spawn.args.at(-1), spawn.input]), [['-', 'resume prompt'], ['-', 'resume prompt']]);
      assert.ok(spawns.every(spawn => spawn.args.includes('gpt-6-luna') && spawn.args.includes('model_reasoning_effort="low"')),
        'resume and stale-session fresh fallback retain the scoped model and effort');
      assert.ok(spawns.every(spawn => spawn.capture === capture && spawn.configuration), 'tee capture and confinement configuration reach both spawns');
      assert.deepEqual(deleted, { missionId: 'task-2760', role: 'execute' });
      assert.equal(result.sessionId, '1234abcd');
    } finally {
      codex.__setSpawnAndTeeForTest(null);
      codex.__setSessionPortForTest(null);
    }
  });

  test('startCodexDraftAgent does NOT retry when resume is false', async () => {
    let spawnCount = 0;
    const mockSpawn: NonNullable<Parameters<typeof codex.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
      spawnCount++;
      return Promise.resolve({ failureReason: { version: 1, code: 'provider-session-missing', source: 'provider' }, status: 1, signal: null, stdout: '', stderr: 'Session not found', error: null });
    };

    codex.__setSpawnAndTeeForTest(mockSpawn);

    const { resultPromise } = codex.startCodexDraftAgent({ configuration: resolveConfiguration(environment),
      prompt: 'test', worktree: '/tmp/wt', env: {}, resume: false, sessionId: null
    });
    const result = await resultPromise;

    assert.equal(spawnCount, 1, 'must NOT retry when resume=false');
    assert.equal(result.status, 1, 'must return the original failure');

    codex.__setSpawnAndTeeForTest(null);
  });

  test('startCodexDraftAgent places the fallback sandbox on exec before resume', async () => {
    let spawnCount = 0;
    const mockSpawn: NonNullable<Parameters<typeof codex.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
      spawnCount++;
      assert.deepEqual(args.slice(args.indexOf('exec'), args.indexOf('ses_valid') + 1), ['exec', '--sandbox', 'workspace-write', 'resume', 'ses_valid']);
      assert.ok(args.includes('ses_valid'), 'must include the session ID');
      return Promise.resolve({ status: 0, signal: null, stdout: 'codex resume ses_valid\n', stderr: '', error: null });
    };

    codex.__setSpawnAndTeeForTest(mockSpawn);

    const { invocation, resultPromise } = codex.startCodexDraftAgent({ configuration: resolveConfiguration(environment),
      prompt: 'test', worktree: '/tmp/wt', env: {}, resume: true, sessionId: 'ses_valid', sandbox: true
    });
    const result = await resultPromise;

    assert.equal(spawnCount, 1, 'must only spawn once for healthy resume');
    assert.equal(result.status, 0, 'must succeed');

    codex.__setSpawnAndTeeForTest(null);
  });
});

describe("Codex MCP config linked into worktree CODEX_HOME", () => {
  test.afterEach(() => mock.restoreAll());

  // Reproduction test for task-2209: codex fails on mcp
  //
  // The launcher must retain MCP configuration through a link rather than copy
  // its contents into the worktree-local Codex state directory.

  const { ensureCodexHome, codexConfigPath } = codexModule;

  test('MCP config is linked, not copied, into worktree codex-home (reproduction)', () => {

    const fakeHome = registeredMkdtemp('codex-mcp-repro-');
    const worktree = registeredMkdtemp('codex-mcp-wt-');
    const origHome = environment.HOME;

    try {
      // Simulate an operator's config without placing it in the worktree.
      const codexDir = path.join(fakeHome, '.codex');
      fs.mkdirSync(codexDir, { recursive: true });
      fs.writeFileSync(
        path.join(codexDir, 'config.toml'),
        [
          '[mcp]',
          'enabled = true',
          '',
          '[mcp.servers.slack]',
          'command = "npx"',
          'args = ["-y", "@slack/mcp-server"]',
          '',
          '[mcp.servers.datadog]',
          'command = "npx"',
          'args = ["-y", "@datadog/mcp"]',
          '',
        ].join('\n'),
        'utf8'
      );

      environment.HOME = fakeHome;
      ensureCodexHome(worktree, resolveConfiguration({ HOME: fakeHome }));

      assert.ok(fs.lstatSync(codexConfigPath(worktree)).isSymbolicLink(), 'mission setup must link, not copy, Codex config');
      assert.equal(fs.readlinkSync(codexConfigPath(worktree)), path.join(codexDir, 'config.toml'));
    } finally {
      environment.HOME = origHome;
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });
});

describe("Codex operator-state isolation", () => {
  test.afterEach(() => mock.restoreAll());

  const { buildCodexDraftInvocation, codexStateRoot } = codexModule;
  const codex = codexModule;

  test('codex launcher keeps operator-home nested tool resolution while isolating Codex state', () => {
    const operatorHome = registeredMkdtemp('task-2211-operator-home-');
    const worktree = registeredMkdtemp('task-2211-worktree-');
    const originalHome = environment.HOME;

    try {
      const nestedTool = path.join(operatorHome, '.local', 'bin', 'opencode');
      fs.mkdirSync(path.dirname(nestedTool), { recursive: true });
      fs.writeFileSync(nestedTool, '#!/bin/sh\n', { mode: 0o755 });
      environment.HOME = operatorHome;

      const invocation = buildCodexDraftInvocation({ configuration: resolveConfiguration(environment), prompt: 'Execute.', worktree, interactive: false });
      assert.ok(typeof invocation.options.env.HOME === 'string');
      const resolvedNestedTool = path.join(invocation.options.env.HOME, '.local', 'bin', 'opencode');

      assert.ok(fs.existsSync(resolvedNestedTool), 'a nested command must retain the operator HOME used to resolve its installation');
      assert.equal(invocation.options.env.CODEX_HOME, codexStateRoot(worktree), 'Codex-owned state must use the worktree-local Codex state directory');
    } finally {
      if (originalHome === undefined) delete environment.HOME;
      else environment.HOME = originalHome;
      fs.rmSync(operatorHome, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });

  test('Codex setup links operator config and auth without copying their contents', () => {
    const operatorHome = registeredMkdtemp('task-2211-state-operator-home-');
    const worktree = registeredMkdtemp('task-2211-state-worktree-');
    const originalHome = environment.HOME;
    const originalCodexHome = environment.CODEX_HOME;

    try {
      environment.HOME = operatorHome;
      const operatorCodexHome = path.join(operatorHome, '.codex');
      fs.mkdirSync(operatorCodexHome, { recursive: true });
      fs.writeFileSync(path.join(operatorCodexHome, 'config.toml'), '[mcp_servers.slack]\n');
      fs.writeFileSync(path.join(operatorCodexHome, 'auth.json'), '{"token":"test"}\n');
      environment.CODEX_HOME = operatorCodexHome;

      codex.ensureCodexHome(worktree, resolveConfiguration(environment));
      codex.ensureCodexHome(worktree, resolveConfiguration(environment)); // repeat setup keeps the links

      assert.ok(fs.lstatSync(codex.codexConfigPath(worktree)).isSymbolicLink(), 'config must be linked, not copied into the worktree');
      assert.ok(fs.lstatSync(codex.codexAuthPath(worktree)).isSymbolicLink(), 'auth must be linked, not copied into the worktree');
      assert.equal(fs.readlinkSync(codex.codexConfigPath(worktree)), path.join(operatorCodexHome, 'config.toml'));
      assert.equal(fs.readlinkSync(codex.codexAuthPath(worktree)), path.join(operatorCodexHome, 'auth.json'));
    } finally {
      if (originalHome === undefined) delete environment.HOME;
      else environment.HOME = originalHome;
      if (originalCodexHome === undefined) delete environment.CODEX_HOME;
      else environment.CODEX_HOME = originalCodexHome;
      fs.rmSync(operatorHome, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });
});

describe("Codex operator HOME retention", () => {
  test.afterEach(() => mock.restoreAll());

  test('codex launch keeps the operator HOME when caller env supplies a worktree HOME', () => {
    const operatorHome = registeredMkdtemp('task-2266-operator-home-');
    const callerHome = registeredMkdtemp('task-2266-caller-home-');
    const worktree = registeredMkdtemp('task-2266-worktree-');
    const originalHome = environment.HOME;

    try {
      const nestedTool = path.join(operatorHome, '.local', 'bin', 'opencode');
      fs.mkdirSync(path.dirname(nestedTool), { recursive: true });
      fs.writeFileSync(nestedTool, '#!/bin/sh\n', { mode: 0o755 });
      environment.HOME = operatorHome;

      for (const resume of [false, true]) {
        const invocation = codexModule.buildCodexDraftInvocation({ configuration: resolveConfiguration(environment),
          prompt: 'Execute.',
          worktree,
          interactive: false,
          env: { HOME: callerHome },
          resume
        });

        const launchEnv = invocation.options.env as NodeJS.ProcessEnv;
        assert.equal(launchEnv.HOME, operatorHome, 'caller env.HOME must not replace the operator HOME');
        assert.ok(
          fs.existsSync(path.join(launchEnv.HOME!, '.local', 'bin', 'opencode')),
          'the launched process must resolve an operator-installed nested tool'
        );
        assert.equal(invocation.options.env.CODEX_HOME, codexModule.codexStateRoot(worktree));
      }
    } finally {
      if (originalHome === undefined) delete environment.HOME;
      else environment.HOME = originalHome;
      fs.rmSync(operatorHome, { recursive: true, force: true });
      fs.rmSync(callerHome, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });

  test('Codex bootstrap reads operator state from process HOME when caller env supplies HOME', () => {
    const operatorHome = registeredMkdtemp('task-2266-bootstrap-operator-home-');
    const callerHome = registeredMkdtemp('task-2266-bootstrap-caller-home-');
    const worktree = registeredMkdtemp('task-2266-bootstrap-worktree-');
    const originalHome = environment.HOME;
    const originalCodexHome = environment.CODEX_HOME;

    try {
      const operatorConfig = path.join(operatorHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(operatorConfig), { recursive: true });
      fs.writeFileSync(operatorConfig, '[features]\nmulti_agent = true\n', 'utf8');
      environment.HOME = operatorHome;
      delete environment.CODEX_HOME;

      codexModule.ensureCodexHome(worktree, resolveConfiguration(environment));

      assert.equal(fs.readlinkSync(codexModule.codexConfigPath(worktree)), operatorConfig);
    } finally {
      if (originalHome === undefined) delete environment.HOME;
      else environment.HOME = originalHome;
      if (originalCodexHome === undefined) delete environment.CODEX_HOME;
      else environment.CODEX_HOME = originalCodexHome;
      fs.rmSync(operatorHome, { recursive: true, force: true });
      fs.rmSync(callerHome, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });
});


test('first and later fresh repair ignore historical session IDs (TASK-2700)', () => {
  for (const attempt of [1, 2]) {
    const invocation = codexModule.buildCodexDraftInvocation({
      prompt: `repair ${attempt}`, worktree: '/tmp/fresh-repair',
      resume: false, sessionId: 'prior-conversation-marker', interactive: false,
    });
    assert.ok(!invocation.args.includes('prior-conversation-marker'));
    for (const flag of ['resume', '--resume', '--continue', '--last', '-r', '-c', '-s']) {
      assert.ok(!invocation.args.includes(flag), `unexpected history flag ${flag}`);
    }
  }
});

test('large repair prompts use retained stdin without exceeding argv limits and clean up after failure (TASK-2750)', async () => {
  const worktree = registeredMkdtemp('codex-large-prompt-');
  const prompt = 'repair evidence\n'.repeat(15000);
  let inputPath: string | undefined;
  try {
    codexModule.__setSpawnAndTeeForTest(async (command, args, options) => {
      assert.equal(command, 'codex');
      assert.equal(args.at(-1), '-');
      assert.ok(args.every(arg => Buffer.byteLength(arg) < 65536));
      assert.ok(options?.stdinPath);
      inputPath = options.stdinPath;
      assert.equal(fs.readFileSync(inputPath, 'utf8'), prompt);
      assert.equal(fs.statSync(inputPath).mode & 0o777, 0o600);
      throw new Error('injected launch failure');
    });
    const launch = codexModule.startCodexDraftAgent({ configuration: resolveConfiguration(environment), prompt, worktree });
    await assert.rejects(launch.resultPromise, /injected launch failure/);
    assert.ok(inputPath);
    assert.equal(fs.existsSync(inputPath), false);
  } finally {
    codexModule.__setSpawnAndTeeForTest(null);
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

describe('Codex rollout quota identity', () => {
  // TASK-2841: the Codex launcher supplies its own typed quota identity from the rollout.
  // Retained TASK-2834 run execute-codex-a1-mw1yv2xc: Codex 0.166 records the terminal
  // usage-limit identity and the advertised reset in the rollout it writes, not in stdout.
  const quotaStopped = new Date('2026-11-04T10:30:45.289Z');
  const retainedTokenCount = { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 3990000, output_tokens: 14977, total_tokens: 4004977 } }, rate_limits: { limit_id: 'codex', primary: { used_percent: 100.0, window_minutes: 10080, resets_at: 1793804950 }, secondary: null } } };
  const usageLimitComplete = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2834', last_agent_message: null, error: { message: 'You’ve hit your usage limit. Try again at 4:09 PM.', codex_error_info: 'usage_limit_exceeded' } } };
  const processFailed = { version: 1, code: 'process-failed', source: 'process', context: { exitCode: 1 } } as const;

  test.afterEach(() => {
    codexModule.__setRateLimitProbeTimeoutForTest(null);
    setBubblewrapProbeForTest(null);
  });

  async function launchWritingRollout(events: unknown[], extraEnvironment: NodeJS.ProcessEnv | ((worktree: string) => NodeJS.ProcessEnv) = {}, confineProbe = false) {
    const worktree = registeredMkdtemp('task-2841-codex-');
    const operatorHome = registeredMkdtemp('task-2841-operator-');
    const resolvedEnvironment = typeof extraEnvironment === 'function' ? extraEnvironment(worktree) : extraEnvironment;
    codexModule.__setSpawnAndTeeForTest(async () => {
      const sessions = path.join(codexHomeRoot(worktree), '.codex', 'sessions', '2026', '11', '04');
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, 'rollout-2834.jsonl'), events.map(event => JSON.stringify(event)).join('\n') + '\n');
      return { status: 1, signal: null, stdout: '', stderr: 'ERROR: usage limit\n', error: null, failureReason: processFailed };
    });
    try {
      const launch = () => codexModule.startCodexDraftAgent({ configuration: resolveConfiguration({ HOME: operatorHome, PATH: '/missing-codex-binary', ...resolvedEnvironment }), prompt: 'Execute.', worktree });
      const handle = confineProbe
        ? withSandboxProfile({ terminalStateRoots: [], worktree, worktreeWritable: true, writable: [] }, launch)
        : launch();
      return await handle.resultPromise;
    } finally {
      codexModule.__setSpawnAndTeeForTest(null);
      fs.rmSync(worktree, { recursive: true, force: true });
      fs.rmSync(operatorHome, { recursive: true, force: true });
    }
  }
  const { codexHomeRoot } = codexModule;
  const blockAt = (result: { failureReason?: unknown; status?: number | null }) => detectLimitHit({ agent: 'codex', status: result.status, failureReason: result.failureReason, now: quotaStopped });
  const fallbackBlock = formatBlockUntil(ceilToNextHour(new Date(quotaStopped.getTime() + 3600000)));
  const noRolloutWindows = [
    { type: 'event_msg', payload: { type: 'token_count', info: retainedTokenCount.payload.info, rate_limits: { primary: null, secondary: null } } }, usageLimitComplete,
  ];

  function fakeAppServer(rateLimits: unknown, mode: 'success' | 'init-error' | 'response-error' | 'malformed' | 'non-object' = 'success') {
    const bin = registeredMkdtemp('task-2868-app-server-');
    const logPath = path.join(bin, 'probe.jsonl');
    const executable = path.join(bin, 'codex');
    fs.writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
const logPath = ${JSON.stringify(logPath)};
const mode = ${JSON.stringify(mode)};
const rateLimits = ${JSON.stringify(rateLimits)};
const log = event => fs.appendFileSync(logPath, JSON.stringify(event) + '\\n');
const decisionCredentials = ['TYPESAFE_API_KEY', 'OPENROUTER_API_KEY', 'AI_GATEWAY_API_KEY'].filter(name => Object.hasOwn(process.env, name));
log({ event: 'start', pid: process.pid, codexHome: process.env.CODEX_HOME, args: process.argv.slice(2), decisionCredentials, confinement: process.env.TASK_2868_BWRAP });
process.on('SIGTERM', () => { log({ event: 'terminated' }); process.exit(0); });
const input = readline.createInterface({ input: process.stdin });
input.on('line', line => {
  const request = JSON.parse(line);
  log({ event: 'request', method: request.method });
  if (request.method === 'initialize') {
    const response = mode === 'init-error' ? { id: request.id, error: { code: -1 } } : { id: request.id, result: {} };
    process.stdout.write(JSON.stringify(response) + '\\n');
  } else if (request.method === 'account/rateLimits/read') {
    if (mode === 'malformed') { process.stdout.write('not-json\\n'); return; }
    if (mode === 'non-object') { process.stdout.write('null\\n'); return; }
    const response = mode === 'response-error'
      ? { id: request.id, error: { code: -1 } }
      : { id: request.id, result: { ordinaryUsageAllowed: false, rateLimits } };
    process.stdout.write(JSON.stringify(response) + '\\n');
  }
});
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'bwrap'), `#!/bin/sh
marker=missing
while [ "$1" != "--" ]; do
  if [ "$1" = "--die-with-parent" ]; then marker=die-with-parent; fi
  shift
done
shift
export TASK_2868_BWRAP="$marker"
exec "$@"
`, { mode: 0o755 });
    return {
      bin,
      logPath,
      readLog: () => fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { event: string; pid?: number; codexHome?: string; args?: string[]; method?: string; decisionCredentials?: string[]; confinement?: string }) : [],
    };
  }

  function assertFallback(result: Awaited<ReturnType<typeof launchWritingRollout>>, label: string) {
    assert.deepEqual(result.failureReason, { version: 1, code: 'agent-quota', source: 'provider', context: { providerCode: 'usage_limit_exceeded' } }, label);
    assert.deepEqual(blockAt(result), { until: fallbackBlock, source: 'fallback', reason: 'typed: agent-quota' }, label);
  }

  function assertStopped(server: ReturnType<typeof fakeAppServer>, label: string) {
    const log = server.readLog();
    const pid = log.find(entry => entry.event === 'start')?.pid;
    assert.ok(pid);
    assert.throws(() => process.kill(pid, 0), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ESRCH', `${label}: probe must be reaped`);
  }

  test('retained TASK-2834 usage-limit rollout yields a provider agent-quota reason that blocks until the advertised reset', async () => {
    const result = await launchWritingRollout([
      { type: 'session_meta', payload: { id: 'sess-2834', model_provider: 'openai' } }, retainedTokenCount, usageLimitComplete,
    ]);
    const until = formatBlockUntil(ceilToNextHour(new Date(1793804950 * 1000)));
    assert.deepEqual(result.failureReason, { version: 1, code: 'agent-quota', source: 'provider', context: { providerCode: 'usage_limit_exceeded', resetAt: '2026-11-04T15:09:10.000Z' } });
    assert.deepEqual(blockAt(result), { until, source: 'structured', reason: 'typed: agent-quota' });
    const launched: string[] = [];
    const blocks: Array<{ agent: string; until: string }> = [];
    const fallback = await startAgent('review', {
      configuration: resolveConfiguration(environment), prompt: 'Review.', agent: 'codex',
      isAgentBlockedFn: agent => blocks.some(block => block.agent === agent),
      assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null, log: () => {},
      detectLimitHitFn: input => detectLimitHit({ ...input, agent: input?.agent ?? 'codex', now: quotaStopped }),
      updateAgentBlockFn: (agent, reset, options) => {
        blocks.push({ agent, until: reset });
        return { reason: options?.reason };
      },
      selectAgentFn: (_step, options) => {
        assert.ok(new Set(options?.exclude).has('codex'));
        assert.deepEqual(blocks, [{ agent: 'codex', until }]);
        return 'claude';
      },
      launchAgentFn: ({ env }) => {
        const family = env!.FORGEJO_USER!;
        launched.push(family);
        return { invocation: { command: family, args: [] }, result: family === 'codex' ? result : { status: 0, stdout: '', stderr: '' } };
      },
    });
    assert.equal(fallback.agent, 'claude');
    assert.deepEqual(launched, ['codex', 'claude']);
  });

  test('rollout reset selection uses the latest exhausted primary or secondary window (TASK-2868)', async () => {
    const snapshots = [
      { rate_limits: { primary: { used_percent: 100, resets_at: 1794326400 }, secondary: { used_percent: 100, resets_at: 1794412800 } }, expected: 1794412800 },
      { rate_limits: { primary: { used_percent: 99, resets_at: 1794500000 }, secondary: { used_percent: 125, resets_at: 1794412800 } }, expected: 1794412800 },
    ];
    for (const snapshot of snapshots) {
      const result = await launchWritingRollout([
        { type: 'event_msg', payload: { type: 'token_count', info: retainedTokenCount.payload.info, ...snapshot } }, usageLimitComplete,
      ]);
      assert.equal((result.failureReason as { context?: { resetAt?: string } }).context?.resetAt, new Date(snapshot.expected * 1000).toISOString());
    }
  });

  test('start-of-turn usage rejection recovers the exhausted app-server reset (TASK-2868)', async () => {
    const server = fakeAppServer({
      primary: { usedPercent: 101, resetsAt: 1794326400 },
      secondary: { usedPercent: 100, resetsAt: 1794412800 },
    });
    setBubblewrapProbeForTest(() => true);
    let expectedCodexHome = '';
    try {
      const result = await launchWritingRollout([
        { type: 'event_msg', payload: { type: 'token_count', info: retainedTokenCount.payload.info, rate_limits: { primary: null, secondary: null } } },
        usageLimitComplete,
      ], worktree => {
        expectedCodexHome = codexModule.codexStateRoot(worktree);
        return {
          PATH: `${server.bin}${path.delimiter}${process.env.PATH || ''}`,
          TYPESAFE_API_KEY: 'must-not-reach-codex', OPENROUTER_API_KEY: 'must-not-reach-codex', AI_GATEWAY_API_KEY: 'must-not-reach-codex',
        };
      }, true);
      assert.deepEqual(result.failureReason, { version: 1, code: 'agent-quota', source: 'provider', context: { providerCode: 'usage_limit_exceeded', resetAt: '2026-11-11T16:00:00.000Z' } });
      assert.deepEqual(blockAt(result), { until: formatBlockUntil(ceilToNextHour(new Date(1794412800 * 1000))), source: 'structured', reason: 'typed: agent-quota' });
      let checkedBlock: { agent: string; until: string; reason?: string } | null = null;
      await assert.rejects(startAgent('execute', {
        prompt: 'Execute.', agent: 'codex', allowUnsandboxedMutation: true,
        runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['codex'], tried, new Set()),
        selectAgentFn: step => { throw new AgentPoolExhaustedError(step, 'fixture exhausted'); },
        isAgentBlockedFn: () => false, assertAgentSupportedFn: () => {}, resolveAgentModelFn: () => null, log: () => {},
        detectLimitHitFn: input => detectLimitHit({ ...input, agent: input?.agent ?? 'codex', now: quotaStopped }),
        updateAgentBlockFn: (agent, until, options) => {
          checkedBlock = { agent, until, reason: options?.reason };
          return { reason: options?.reason };
        },
        launchAgentFn: () => ({ invocation: { command: 'scripted-codex', args: [] }, resultPromise: Promise.resolve(result) }),
      }), { kind: 'agent-pool-exhausted', message: /codex: typed: agent-quota; blocked until/ });
      assert.deepEqual(checkedBlock, { agent: 'codex', until: formatBlockUntil(ceilToNextHour(new Date(1794412800 * 1000))), reason: 'typed: agent-quota' });
      const log = server.readLog();
      assert.equal(log.find(entry => entry.event === 'start')?.codexHome, expectedCodexHome);
      assert.deepEqual(log.find(entry => entry.event === 'start')?.args, ['app-server']);
      assert.deepEqual(log.find(entry => entry.event === 'start')?.decisionCredentials, [], 'decision-provider credentials must not reach app-server');
      assert.equal(log.find(entry => entry.event === 'start')?.confinement, 'die-with-parent', 'the app-server probe must retain Bubblewrap parent-death confinement');
      assert.deepEqual(log.filter(entry => entry.event === 'request').map(entry => entry.method), ['initialize', 'initialized', 'account/rateLimits/read']);
      assertStopped(server, 'successful confined probe');
    } finally {
      fs.rmSync(server.bin, { recursive: true, force: true });
    }
  });

  test('non-exhausted, missing and malformed rollout windows keep the one hour fallback block', async () => {
    const fallback = formatBlockUntil(ceilToNextHour(new Date(quotaStopped.getTime() + 3600000)));
    const snapshots = [undefined, null, { primary: null, secondary: null },
      { primary: { used_percent: 99, resets_at: 1794412800 } },
      { primary: { used_percent: 100 } },
      { primary: { used_percent: 100, resets_at: '4:09 PM' } },
      { primary: { used_percent: Number.NaN, resets_at: 1794412800 }, secondary: { used_percent: '100', resets_at: 1794412800 } },
      { primary: { used_percent: 100, resets_at: 0 }, secondary: { used_percent: 100, resets_at: Number.POSITIVE_INFINITY } },
    ];
    for (const rateLimits of snapshots) {
      const tokenCount = { type: 'event_msg', payload: { type: 'token_count', info: retainedTokenCount.payload.info, ...(rateLimits === undefined ? {} : { rate_limits: rateLimits }) } };
      // The newest token_count is the rate-limit snapshot: an earlier advertised reset is stale once it is gone.
      for (const earlier of [[], [retainedTokenCount]]) {
        const result = await launchWritingRollout([...earlier, tokenCount, usageLimitComplete]);
        const label = JSON.stringify({ rateLimits, afterEarlierReset: earlier.length > 0 });
        assert.deepEqual(result.failureReason, { version: 1, code: 'agent-quota', source: 'provider', context: { providerCode: 'usage_limit_exceeded' } }, label);
        assert.deepEqual(blockAt(result), { until: fallback, source: 'fallback', reason: 'typed: agent-quota' }, label);
      }
    }
  });

  test('missing and unspawnable app-server preserve the one hour fallback (TASK-2868)', async () => {
    assertFallback(await launchWritingRollout(noRolloutWindows), 'missing app-server');
    const notExecutable = registeredMkdtemp('task-2868-not-executable-');
    fs.writeFileSync(path.join(notExecutable, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    try {
      assertFallback(await launchWritingRollout(noRolloutWindows, { PATH: `${notExecutable}${path.delimiter}${process.env.PATH || ''}` }), 'spawn failure');
    } finally { fs.rmSync(notExecutable, { recursive: true, force: true }); }
  });

  test('app-server protocol failures preserve fallback and reap the probe (TASK-2868)', async () => {
    const cases = [
      { label: 'initialize protocol failure', server: fakeAppServer(null, 'init-error') },
      { label: 'response protocol failure', server: fakeAppServer(null, 'response-error') },
      { label: 'malformed protocol response', server: fakeAppServer(null, 'malformed') },
      { label: 'valid JSON non-object response', server: fakeAppServer(null, 'non-object') },
    ];
    for (const { label, server } of cases) {
      try {
        const result = await launchWritingRollout(noRolloutWindows, { PATH: `${server.bin}${path.delimiter}${process.env.PATH || ''}` });
        assertFallback(result, label);
        assertStopped(server, label);
      } finally { fs.rmSync(server.bin, { recursive: true, force: true }); }
    }
  });

  test('unusable app-server windows preserve fallback and reap the probe (TASK-2868)', async () => {
    const cases = [
      { label: 'no exhausted window', server: fakeAppServer({ primary: { usedPercent: 99, resetsAt: 1794412800 }, secondary: null }) },
      { label: 'malformed windows', server: fakeAppServer({ primary: { usedPercent: '100', resetsAt: 1794412800 }, secondary: { usedPercent: 100, resetsAt: 'later' } }) },
    ];
    for (const { label, server } of cases) {
      try {
        const result = await launchWritingRollout(noRolloutWindows, { PATH: `${server.bin}${path.delimiter}${process.env.PATH || ''}` });
        assertFallback(result, label);
        assertStopped(server, label);
      } finally { fs.rmSync(server.bin, { recursive: true, force: true }); }
    }
  });

  test('initialization and response timeouts preserve fallback and reap the probe (TASK-2868)', async (t) => {
    const deadlineMs = 100;
    codexModule.__setRateLimitProbeTimeoutForTest(deadlineMs);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const probeProcess: {
      spawn: (...args: Parameters<typeof childProcess.spawn>) => childProcess.ChildProcess;
    } = childProcess;
    const spawn = t.mock.method(probeProcess, 'spawn', () => { throw new Error('probe child not configured'); });
    syncBuiltinESMExports();
    try {
      for (const phase of ['initialization', 'response'] as const) {
        const child = Object.assign(new childProcess.ChildProcess(), { stdin: new PassThrough(), stdout: new PassThrough() });
        const kill = t.mock.method(child, 'kill', () => true);
        const methods: string[] = [];
        child.stdin.on('data', chunk => methods.push(JSON.parse(String(chunk)).method));
        spawn.mock.mockImplementation(() => child);
        const result = launchWritingRollout(noRolloutWindows);
        try {
          await new Promise<void>(resolve => setImmediate(resolve));
          assert.deepEqual(methods, ['initialize']);
          if (phase === 'response') {
            t.mock.timers.tick(deadlineMs - 1);
            child.stdout.write('{"id":1,"result":{}}\n');
            assert.deepEqual(methods, ['initialize', 'initialized', 'account/rateLimits/read']);
          }

          t.mock.timers.tick(deadlineMs - 1);
          assert.equal(kill.mock.callCount(), 0, phase);
          t.mock.timers.tick(1);
          assert.deepEqual(kill.mock.calls.map(call => call.arguments), [['SIGTERM']], phase);
          assert.equal(child.stdin.writableEnded, true, phase);
          const completedBeforeClose = await Promise.race([
            result.then(() => true),
            new Promise<false>(resolve => setImmediate(() => resolve(false))),
          ]);
          assert.equal(completedBeforeClose, false, phase);
        } finally {
          child.emit('close', null, 'SIGTERM');
          child.stdin.destroy();
          child.stdout.destroy();
          await result;
        }
        assertFallback(await result, phase);
      }
    } finally {
      spawn.mock.restore();
      syncBuiltinESMExports();
    }
  });

  test('the app-server probe is skipped for non-usage failures and an already-qualified rollout reset', async () => {
    const server = fakeAppServer({ primary: { usedPercent: 100, resetsAt: 1794412800 } });
    const probeEnvironment = { PATH: `${server.bin}${path.delimiter}${process.env.PATH || ''}` };
    try {
      const withReset = await launchWritingRollout([retainedTokenCount, usageLimitComplete], probeEnvironment);
      assert.equal((withReset.failureReason as { context?: { resetAt?: string } }).context?.resetAt, '2026-11-04T15:09:10.000Z');
      const messageOnly = await launchWritingRollout([
        { type: 'event_msg', payload: { type: 'token_count', info: retainedTokenCount.payload.info, rate_limits: null } },
        { type: 'event_msg', payload: { type: 'task_complete', error: { message: 'usage_limit_exceeded; reset at 2026-11-11T16:00:00Z' } } },
      ], probeEnvironment);
      assert.deepEqual(messageOnly.failureReason, processFailed);
      assert.deepEqual(server.readLog(), [], 'neither provider message text nor an existing rollout reset may trigger the probe');
    } finally { fs.rmSync(server.bin, { recursive: true, force: true }); }
  });

  test('rollout server_overloaded identity reaches provider-unavailable and the five-minute block (TASK-2871)', async () => {
    const overloadedComplete = { type: 'event_msg', payload: { type: 'task_complete', error: { message: 'wording is not evidence', codex_error_info: 'server_overloaded' } } };
    const result = await launchWritingRollout([retainedTokenCount, overloadedComplete]);
    assert.deepEqual(result.failureReason, { version: 1, code: 'provider-unavailable', source: 'provider', context: { providerCode: 'server_overloaded' } });
    assert.deepEqual(blockAt(result), { until: new Date(quotaStopped.getTime() + 300000).toISOString(), source: 'structured', reason: 'typed: provider-unavailable' });
  });

  test('unknown or malformed rollout terminal errors keep the fail-closed process-failed reason', async () => {
    for (const error of [{ codex_error_info: 'future_overload' }, { codex_error_info: 42 }, { message: 'usage limit' }, 'usage_limit_exceeded']) {
      const result = await launchWritingRollout([retainedTokenCount, { type: 'event_msg', payload: { type: 'task_complete', error } }]);
      assert.deepEqual(result.failureReason, processFailed, JSON.stringify(error));
      assert.equal(blockAt(result), null);
    }
    const recovered = await launchWritingRollout([retainedTokenCount, usageLimitComplete, { type: 'event_msg', payload: { type: 'task_complete', error: null } }]);
    assert.deepEqual(recovered.failureReason, processFailed, 'a later successful turn supersedes the earlier terminal error');
  });
});
