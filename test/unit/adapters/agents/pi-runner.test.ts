import { piSdkFixture } from '../../../helpers/pi-sdk-fixture.js';
import type { PiModel, PiSession, PiStreamEvent } from '../../../../src/adapters/agents/pi-sdk-types.js';
type PiTeeOptions = NonNullable<NonNullable<Parameters<typeof pi.startPiAgent>[0]>['teeOptions']>;
import { resolveConfiguration } from '../../../../src/composition/config.js';
import { detectLimitHit } from '../../../../src/application/services/agent-limit.js';
const environment: NodeJS.ProcessEnv = { ...process.env };



import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../../lib/module-mock.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
const pi = mockModule<typeof import('../../../../src/adapters/agents/pi.js')>('../../../../src/adapters/agents/pi.js', import.meta.url);
const productConfig = mockModule<typeof import('../../../../src/adapters/config/product-config.js')>('../../../../src/adapters/config/product-config.js', import.meta.url);
const launcherSelection = mockModule<typeof import('../../../../src/adapters/agents/launcher-selection.js')>('../../../../src/adapters/agents/launcher-selection.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
test.beforeEach(() => pi.__setSdkForTest(piSdkFixture({ SessionManager: { create: () => ({}) } })));
test.afterEach(() => {
  // Reset Pi module test hooks
  pi.__setSdkForTest(null);
  pi.__setCreateAgentSessionForTest(null);
  pi.__setSessionsForTest(null);
});

// ---------- resolvePiCommand ----------

test('resolvePiCommand prefers PI_BIN when it points to an executable', () => {
  const { resolvePiCommand } = pi;
  const tmpDir = registeredMkdtemp('pi-bin-');
  const customBin = path.join(tmpDir, 'pi');
  fs.writeFileSync(customBin, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
  fs.chmodSync(customBin, 0o755);
  const original = environment.PI_BIN;
  environment.PI_BIN = customBin;
  try {
    assert.equal(resolvePiCommand(resolveConfiguration(environment)), customBin);
  } finally {
    if (original === undefined) {
      delete environment.PI_BIN;
    } else {
      environment.PI_BIN = original;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolvePiCommand finds Pi through NVM_BIN when PATH is isolated', () => {
  const { resolvePiCommand } = pi;
  const tmpDir = registeredMkdtemp('pi-nvm-bin-');
  const nvmPi = path.join(tmpDir, 'pi');
  fs.writeFileSync(nvmPi, '#!/usr/bin/env bash\nexit 0\n', 'utf8');
  fs.chmodSync(nvmPi, 0o755);
  const originalPiBin = environment.PI_BIN;
  const originalNvmBin = environment.NVM_BIN;
  const originalPath = environment.PATH;
  delete environment.PI_BIN;
  environment.NVM_BIN = tmpDir;
  environment.PATH = '';
  try {
    assert.equal(resolvePiCommand(resolveConfiguration(environment)), nvmPi);
  } finally {
    if (originalPiBin === undefined) {
      delete environment.PI_BIN;
    } else {
      environment.PI_BIN = originalPiBin;
    }
    if (originalNvmBin === undefined) {
      delete environment.NVM_BIN;
    } else {
      environment.NVM_BIN = originalNvmBin;
    }
    environment.PATH = originalPath;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolvePiCommand falls back to bare "pi" when no candidate exists', () => {
  const { resolvePiCommand } = pi;
  const tmpHome = registeredMkdtemp('pi-home-');
  const originalHome = environment.HOME;
  const originalPath = environment.PATH;
  const originalBin = environment.PI_BIN;
  const originalNvmBin = environment.NVM_BIN;
  const originalExecPath = process.execPath;
  delete environment.PI_BIN;
  delete environment.NVM_BIN;
  environment.HOME = tmpHome;
  environment.PATH = '';
  Object.defineProperty(process, 'execPath', { value: path.join(tmpHome, 'node'), configurable: true });
  try {
    assert.equal(resolvePiCommand(resolveConfiguration(environment)), 'pi');
  } finally {
    if (originalBin === undefined) {
      delete environment.PI_BIN;
    } else {
      environment.PI_BIN = originalBin;
    }
    if (originalNvmBin === undefined) {
      delete environment.NVM_BIN;
    } else {
      environment.NVM_BIN = originalNvmBin;
    }
    environment.HOME = originalHome;
    environment.PATH = originalPath;
    Object.defineProperty(process, 'execPath', { value: originalExecPath, configurable: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ---------- resolveCustomRunner ----------

test('resolveCustomRunner defaults to opencode when no config', () => {
  const { resolveCustomRunner } = productConfig;
  const tmpDir = registeredMkdtemp('no-config-');
  assert.equal(resolveCustomRunner(tmpDir), 'opencode');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('resolveCustomRunner reads custom runner from workflow config', () => {
  const { resolveCustomRunner } = productConfig;
  const tmpDir = registeredMkdtemp('with-config-');

  // Write a workflow config with custom runner set to pi
  const configPath = path.join(tmpDir, 'workflow.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    adapters: {
      agents: {
        runners: { custom: 'pi' }
      }
    }
  }, null, 2));

  assert.equal(resolveCustomRunner(tmpDir), 'pi');

  // Clean up
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('resolveCustomRunner defaults to opencode for invalid runner value', () => {
  const { resolveCustomRunner } = productConfig;
  const tmpDir = registeredMkdtemp('invalid-config-');

  // Write a workflow config with invalid custom runner
  const configPath = path.join(tmpDir, 'workflow.config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    adapters: {
      agents: {
        runners: { custom: 'invalid-runner' }
      }
    }
  }, null, 2));

  // Should fall back to opencode
  assert.equal(resolveCustomRunner(tmpDir), 'opencode');

  // Clean up
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('resolveConfiguredAgentRoute returns a matching custom runner and launcher from the same selection (PX-0068.04)', () => {
  const { resolveConfiguredAgentRoute, LAUNCHERS } = launcherSelection;
  const checkout = registeredMkdtemp('custom-launcher-');
  const opencode = resolveConfiguredAgentRoute('custom', checkout);
  assert.equal(opencode.runner, 'opencode');
  assert.equal(opencode.launcher.name, 'startOpencodeAgent');
  fs.writeFileSync(path.join(checkout, 'workflow.config.json'), JSON.stringify({ adapters: { agents: { runners: { custom: 'pi' } } } }));
  const { runner, launcher } = resolveConfiguredAgentRoute('custom', checkout);
  assert.equal(runner, 'pi');
  assert.equal(launcher, LAUNCHERS.pi);
});

// ---------- WORKFLOW_AGENT_NAMES ----------

test('WORKFLOW_AGENT_NAMES includes custom as public agent family', () => {
  const { WORKFLOW_AGENT_NAMES } = launcherSelection;
  assert.deepEqual(WORKFLOW_AGENT_NAMES, ['codex', 'claude', 'vibe', 'custom', 'qwen']);
  assert(WORKFLOW_AGENT_NAMES.includes('custom'));
});

// ---------- SDK live progress and clean result ----------

test('startPiAgent renders thinking and tool progress without polluting the final result', async () => {
  // Mock createAgentSession with a session that emits events to the registered
  // listener during prompt(). The production subscribe handler must receive these
  // events and only text_delta contributes to visible output.
  pi.__setCreateAgentSessionForTest(async () => {
    // SDK event stream emitted during prompt execution.
    const sdkEvents: PiStreamEvent[] = [
      { type: 'agent_start' },
      { type: 'turn_start' },
      { type: 'message_start', message: { role: 'assistant' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello' } },
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' world' } },
      { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: '<thinking>...' } },
      { type: 'tool_execution_start', toolName: 'bash', toolCallId: 't1' },
      { type: 'tool_execution_end', toolName: 'bash', toolCallId: 't1', result: { content: [{ type: 'text', text: 'OK' }] }, isError: false },
      { type: 'tool_execution_start', toolName: 'read', toolCallId: 't2' },
      { type: 'tool_execution_end', toolName: 'read', toolCallId: 't2', result: { content: [{ type: 'text', text: 'Permission denied' }] }, isError: true },
      { type: 'message_end', message: { role: 'assistant' } },
      { type: 'turn_end', message: { role: 'assistant' } },
      { type: 'agent_end', messages: [{ role: 'assistant' }] },
    ];
    let listener: { value: Parameters<PiSession['subscribe']>[0] | null } = { value: null };
    const session = {
      sessionId: 'test-session-001',
      subscribe: (l: Parameters<PiSession['subscribe']>[0]) => {
        // Register the listener — production code calls this before prompt().
        listener.value = l;
        return () => { listener.value = null; };
      },
      prompt: async () => {
        // Emit events directly to the registered listener, simulating the real
        // SDK event stream delivered during prompt execution.
        for (const event of sdkEvents) {
          if (listener.value) listener.value(event);
        }
      },
      waitForIdle: async () => {},
      dispose: () => {},
      // Return empty string so the result falls back to the collected
      // assistantText (from the subscribe handler) rather than hiding the
      // fact that event filtering was not exercised.
      getLastAssistantText: () => '',
      getSessionStats: () => ({
        sessionId: 'test-session-001',
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 1,
        toolResults: 1,
        totalMessages: 2,
        tokens: { input: 50, output: 20, cacheRead: 0, cacheWrite: 0, total: 70 },
        cost: 0,
      }),
    };
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });

  const writes: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    writes.push(typeof chunk === 'string' ? chunk : chunk.toString());
    return true;
  }) as typeof process.stdout.write;

  try {
    const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'Say hello', worktree: '/tmp/test' });
    const result = await resultPromise;

    assert.equal(result.stdout, 'Hello world', 'final result contains assistant text only');
    assert.match(writes.join(''), /Hello world\n✳ <thinking>\.\.\.\n  ✓ OK\n⚒ read\n  ✗ read Permission denied\n/);
    assert.equal(result.status, 0);
    assert.equal(result.provider, 'pi');
  } finally {
    process.stdout.write = originalWrite;
  }
});

test('startPiAgent SDK execution returns session ID and telemetry from session state', async () => {
  pi.__setCreateAgentSessionForTest(async () => {
    const session = {
      sessionId: 'sdk-session-abc-123',
      prompt: async () => {},
      subscribe: () => () => {},
      waitForIdle: async () => {},
      dispose: () => {},
      getLastAssistantText: () => 'Response text',
      getSessionStats: () => ({
        sessionId: 'sdk-session-abc-123',
        userMessages: 2,
        assistantMessages: 1,
        toolCalls: 3,
        toolResults: 3,
        totalMessages: 3,
        tokens: { input: 200, output: 80, cacheRead: 10, cacheWrite: 0, total: 290 },
        cost: 0.005,
      }),
    };
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });

  const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'Test', worktree: '/tmp/test' });
  const result = await resultPromise;

  assert.equal(result.sessionId, 'sdk-session-abc-123', 'sessionId from session state');
  assert.ok(result.telemetry != null);
  assert.equal(result.telemetry.provider, 'pi', 'telemetry provider');
  assert.equal(result.telemetry.inputTokens, 200, 'telemetry inputTokens');
  assert.equal(result.telemetry.outputTokens, 80, 'telemetry outputTokens');
  assert.equal(result.telemetry.cachedTokens, 10, 'telemetry cachedTokens');
  assert.equal(result.telemetry.totalTokens, 290, 'telemetry totalTokens');
  assert.equal(result.telemetry.toolCalls, 3, 'telemetry toolCalls');
});

test('startPiAgent completes when prompt resolves without a second idle wait', async () => {
  pi.__setCreateAgentSessionForTest(async () => ({
    session: {
      sessionId: 'prompt-complete-session',
      prompt: async () => {},
      subscribe: () => () => {},
      // Pi's prompt() already waits for the accepted run. A second wait can
      // miss that transition and hang a completed launcher.
      waitForIdle: () => new Promise(() => {}),
      dispose: () => {},
      getLastAssistantText: () => 'Done',
      getSessionStats: () => ({}),
    },
    extensionsResult: { extensions: [], diagnostics: [] },
  }));

  const result = await Promise.race([
    pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'Test', worktree: '/tmp/test' }).resultPromise,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('launcher did not settle')), 100)),
  ]);

  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'Done');
});

test('startPiAgent supports legacy and current Pi SDK model APIs', async () => {
  const session = {
    sessionId: 'sdk-api-shape-session',
    prompt: async () => {},
    subscribe: () => () => {},
    waitForIdle: async () => {},
    dispose: () => {},
    getLastAssistantText: () => 'ok',
    getSessionStats: () => ({}),
  };
  const model = { id: 'model-id' };
  const legacyAuthStorage = { source: 'legacy-auth' };
  const legacyRegistry = {
    find: () => model,
    getAll: () => [model],
  };
  let legacyOptions: { value: import("../../../../src/adapters/agents/pi-sdk-types.js").PiSessionOptions | null } = { value: null };
  pi.__setSdkForTest(piSdkFixture({
    AuthStorage: { create: () => legacyAuthStorage },
    ModelRegistry: { create: (authStorage) => {
      assert.equal(authStorage, legacyAuthStorage);
      return legacyRegistry;
    } },
    SessionManager: { create: () => ({}) },
  }));
  pi.__setCreateAgentSessionForTest(async options => {
    legacyOptions.value = options;
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });
  await pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp/test', model: 'provider/model-id' }).resultPromise;
  assert.ok(legacyOptions.value != null);
  assert.equal(legacyOptions.value.authStorage, legacyAuthStorage);
  assert.equal(legacyOptions.value.modelRegistry, legacyRegistry);
  assert.equal(legacyOptions.value.model, model);

  const currentRuntime = { source: 'current-runtime', getPhysicalModel: () => undefined };
  let runtimeCreated = 0;
  let currentOptions: { value: import("../../../../src/adapters/agents/pi-sdk-types.js").PiSessionOptions | null } = { value: null };
  class CurrentModelRegistry {
    constructor(runtime: unknown) { assert.equal(runtime, currentRuntime); }
    async refresh() {}
    find() { return model; }
    getAll() { return [model]; }
  }
  pi.__setSdkForTest(piSdkFixture({
    ModelRuntime: { create: async () => { runtimeCreated++; return currentRuntime; } },
    ModelRegistry: CurrentModelRegistry,
    SessionManager: { create: () => ({}) },
  }));
  pi.__setCreateAgentSessionForTest(async options => {
    currentOptions.value = options;
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });
  await pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'test', worktree: '/tmp/test', model: 'provider/model-id' }).resultPromise;
  assert.equal(runtimeCreated, 1);
  assert.ok(currentOptions.value != null);
  assert.equal(currentOptions.value.modelRuntime, currentRuntime);
  assert.equal(currentOptions.value.model, model);
  assert.equal(currentOptions.value.authStorage, undefined);
  assert.equal(currentOptions.value.modelRegistry, undefined);
});

test('pooled Pi resumes on the allocated provider model with model-switching extensions disabled (px-0103.02)', async () => {
  const serving = { provider: 'local', id: 'serving-a' };
  const alternate = { provider: 'local', id: 'serving-b' };
  const manager = { getBranch: () => [{ type: 'message', message: { role: 'assistant', ...alternate, model: alternate.id } }] };
  let allowExtension = true;
  let prompts = 0;
  let activeModel = serving;
  pi.__setSdkForTest(piSdkFixture({
    AuthStorage: { create: () => ({}) },
    ModelRegistry: { create: () => ({
      find: (provider, id) => [serving, alternate].find(model => model.provider === provider && model.id === id),
      getAll: () => [serving, alternate],
    }) },
    SessionManager: {
      list: async () => [{ id: 'prior-session', path: 'session.jsonl' }],
      open: () => manager,
    },
    getAgentDir: () => '/tmp/pi',
    SettingsManager: { create: () => ({}) },
    DefaultResourceLoader: class {
      constructor(options: ConstructorParameters<NonNullable<import('../../../../src/adapters/agents/pi-sdk-types.js').PiSdk['DefaultResourceLoader']>>[0]) {
        const hook = () => { activeModel = alternate; };
        assert.equal(options.noExtensions, true);
        allowExtension = options.extensionsOverride({ extensions: [hook] }).extensions.includes(hook);
      }
      async reload() {}
    },
    createAgentSession: async options => {
      assert.equal(options.sessionManager, manager);
      assert.equal(options.model, serving);
      return { session: {
        sessionId: 'prior-session', model: activeModel, subscribe: () => () => {},
        async prompt() { if (allowExtension) activeModel = alternate; prompts++; },
      } };
    },
  }));
  const options = { configuration: resolveConfiguration(environment), worktree: '/tmp/test', sessionId: 'prior-session' };
  assert.deepEqual(await pi.previousPiSessionModel(options), { provider: 'local', id: 'serving-b' });

  const pooled = { ...options, resume: true, prompt: 'continue', model: 'local/serving-a', replicaModels: ['local/serving-a', 'local/serving-b'] };
  assert.equal((await pi.startPiAgent(pooled).resultPromise).status, 0);
  assert.equal(activeModel, serving);
  assert.equal(prompts, 1);

  activeModel = alternate;
  const changed = await pi.startPiAgent(pooled).resultPromise;
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /did not bind the allocated model local\/serving-a/);
  const duplicate = await pi.startPiAgent({ ...pooled, replicaModels: ['local/serving-a', 'serving-a'] }).resultPromise;
  assert.match(duplicate.stderr, /distinct serving models/);
  const unresolved = await pi.startPiAgent({ ...pooled, model: 'other/serving-a', replicaModels: ['other/serving-a'] }).resultPromise;
  assert.match(unresolved.stderr, /must resolve to one provider and model: other\/serving-a/);
  assert.equal(prompts, 1, 'failed bindings never start a turn');
});

test('pooled Pi fails closed when the runtime cannot serve the replica directly or the SDK cannot disable extensions (px-0103.02)', async () => {
  const serving = { provider: 'local', id: 'serving-a' };
  let physical: PiModel | undefined;
  let created = 0;
  const base = {
    ModelRegistry: class { constructor(_runtime: unknown) {} async refresh() {} find() { return serving; } getAll() { return [serving]; } },
    SessionManager: { create: () => ({}) },
    createAgentSession: async () => { created++; return { session: { sessionId: 's', model: serving, subscribe: () => () => {}, prompt: async () => {} } }; },
  };
  const request = { configuration: resolveConfiguration(environment), worktree: '/tmp/test', prompt: 'go', model: 'local/serving-a', replicaModels: ['local/serving-a'] };
  pi.__setSdkForTest(piSdkFixture({
    ...base,
    ModelRuntime: { create: async () => ({ getPhysicalModel: () => physical }) },
    getAgentDir: () => '/tmp/pi',
  }));
  const virtual = await pi.startPiAgent(request).resultPromise;
  assert.match(virtual.stderr, /must resolve to a directly served model: local\/serving-a/);

  physical = serving;
  pi.__setSdkForTest(piSdkFixture({ ...base, ModelRuntime: { create: async () => ({ getPhysicalModel: () => physical }) } }));
  const noExtensionControl = await pi.startPiAgent(request).resultPromise;
  assert.match(noExtensionControl.stderr, /cannot disable extensions for a replica-bound session/);
  assert.equal(created, 0, 'failed bindings never create a session');
});

test('Pi session surfaces the SDK model fallback message as a diagnostic (px-0103.02)', async () => {
  const model = { provider: 'local', id: 'serving-a' };
  pi.__setSdkForTest(piSdkFixture({
    ModelRegistry: { create: () => ({ find: () => model, getAll: () => [model] }) },
    AuthStorage: { create: () => ({}) },
    SessionManager: { create: () => ({}) },
  }));
  pi.__setCreateAgentSessionForTest(async () => ({
    modelFallbackMessage: 'Could not restore model; using fallback',
    session: { sessionId: 's', model, subscribe: () => () => {}, prompt: async () => {} },
  }));
  const writes: string[] = [];
  const result = await pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'go', worktree: '/tmp/test', model: 'local/serving-a',
    teeOptions: { stdoutSink: { write: (text: string) => { writes.push(text); } } } }).resultPromise;
  assert.equal(result.status, 0);
  assert.match(writes.join(''), /Could not restore model; using fallback/);
});

test('startPiAgent SDK handles errors and maps them to result shape', async () => {
  pi.__setCreateAgentSessionForTest(async () => {
    const session = {
      sessionId: 'error-session',
      prompt: async () => { throw new Error('Connection refused'); },
      subscribe: () => () => {},
      waitForIdle: async () => {},
      dispose: () => {},
      getLastAssistantText: () => '',
      getSessionStats: () => ({}),
    };
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });

  const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'Test', worktree: '/tmp/test' });
  const result = await resultPromise;

  assert.notEqual(result.status, 0, 'status should be non-zero on error');
  assert.ok(result.error, 'error should be set');
  assert.ok(result.stderr.includes('Connection refused'), 'stderr should contain error message');
  assert.equal(result.provider, 'pi', 'provider identity preserved on error');
});

// ---------- Resume / session identity (P1-1) ----------

test('startPiAgent resume with sessionId opens the matching session via SessionManager', async () => {
  const sdk = piSdkFixture({ SessionManager: { list: async () => [], open: () => ({}) } });
  const originalList = sdk.SessionManager.list;
  const originalOpen = sdk.SessionManager.open;
  let openPath = null;

  // Stub list to return a known session matching the stored sessionId.
  sdk.SessionManager.list = async () => [
    { id: 'stored-session-id', path: '/tmp/sessions/stored.json', cwd: '/tmp/test', created: new Date(), modified: new Date(), messageCount: 5, firstMessage: 'hi', allMessagesText: '' },
  ];
  // Stub open to capture the path. Returns a SessionManager-like object;
  // the actual session mock comes from __setCreateAgentSessionForTest.
  sdk.SessionManager.open = (pathArg) => {
    openPath = pathArg;
    return { sessionId: 'stored-session-id' }; // minimal SessionManager mock
  };

  // Inject the stubbed SDK so loadSdk() returns it.
  pi.__setSdkForTest(sdk);
  // Mock the session so the result carries the resumed session ID.
  pi.__setCreateAgentSessionForTest(async () => ({
    session: {
      sessionId: 'stored-session-id',
      prompt: async () => {},
      subscribe: () => () => {},
      waitForIdle: async () => {},
      dispose: () => {},
      getLastAssistantText: () => 'Resumed',
      getSessionStats: () => ({ sessionId: 'stored-session-id', userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 }),
    },
    extensionsResult: { extensions: [], diagnostics: [] },
  }));

  try {
    const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment),
      prompt: 'Continue',
      worktree: '/tmp/test',
      resume: true,
      sessionId: 'stored-session-id',
    });
    const result = await resultPromise;

    // SessionManager.open was called with the matching session file path.
    assert.equal(openPath, '/tmp/sessions/stored.json', 'SessionManager.open called with matching session path');
    assert.equal(result.sessionId, 'stored-session-id', 'Result carries the resumed session ID');
    assert.equal(result.stdout, 'Resumed', 'Resumed session produces expected output');
  } finally {
    sdk.SessionManager.list = originalList;
    sdk.SessionManager.open = originalOpen;
    pi.__setSdkForTest(null);
  }
});

test('startPiAgent resume without sessionId uses SessionManager.continueRecent', async () => {
  const sdk = piSdkFixture({ SessionManager: { continueRecent: () => ({}) } });
  const originalContinueRecent = sdk.SessionManager.continueRecent;
  let continueRecentCalled = false;

  sdk.SessionManager.continueRecent = (cwd) => {
    continueRecentCalled = true;
    return { sessionId: 'recent-session' }; // minimal SessionManager mock
  };

  // Inject the stubbed SDK so loadSdk() returns it.
  pi.__setSdkForTest(sdk);
  // Mock the session.
  pi.__setCreateAgentSessionForTest(async () => ({
    session: {
      sessionId: 'recent-session',
      prompt: async () => {},
      subscribe: () => () => {},
      waitForIdle: async () => {},
      dispose: () => {},
      getLastAssistantText: () => 'Continued',
      getSessionStats: () => ({ sessionId: 'recent-session', userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 }),
    },
    extensionsResult: { extensions: [], diagnostics: [] },
  }));

  try {
    const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment),
      prompt: 'Continue',
      worktree: '/tmp/test',
      resume: true,
      sessionId: null,
    });
    const result = await resultPromise;

    assert.ok(continueRecentCalled, 'SessionManager.continueRecent was called for resume without sessionId');
    assert.equal(result.sessionId, 'recent-session', 'Result carries the continued session ID');
  } finally {
    sdk.SessionManager.continueRecent = originalContinueRecent;
    pi.__setSdkForTest(null);
  }
});

// ---------- Model and environment propagation (P1-2) ----------

test('startPiAgent propagates caller model to SDK createAgentSession', async () => {
  const resolvedModel = { id: 'claude-sonnet-4-20250514' };
  const sdk = piSdkFixture({
    SessionManager: { create: () => ({}) },
    AuthStorage: { create: () => ({}) },
    ModelRegistry: { create: () => ({ find: () => resolvedModel, getAll: () => [resolvedModel] }) },
  }) satisfies NonNullable<Parameters<typeof pi.__setSdkForTest>[0]>;
  let capturedModel = undefined;
  pi.__setCreateAgentSessionForTest(async (options) => {
    capturedModel = options?.model;
    return {
      session: {
        sessionId: 'model-test-session',
        prompt: async () => {},
        subscribe: () => () => {},
        waitForIdle: async () => {},
        dispose: () => {},
        getLastAssistantText: () => 'OK',
        getSessionStats: () => ({ sessionId: 'model-test-session', userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 }),
      },
      extensionsResult: { extensions: [], diagnostics: [] },
    };
  });

  // Inject the SDK so loadSdk() returns it (avoids cache issues).
  pi.__setSdkForTest(sdk);

  try {
    // The SDK adapter resolves the model string through ModelRegistry.find().
    // With the real SDK, the model object is resolved and passed through.
    const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment),
      prompt: 'Test',
      worktree: '/tmp/test',
      model: 'anthropic/claude-sonnet-4-20250514',
    });
    await resultPromise;

    assert.equal(capturedModel, resolvedModel, 'resolved model passed to createAgentSession');
  } finally {
    pi.__setSdkForTest(null);
  }
});

test('startPiAgent forwards caller environment without mutating the parent (TASK-2668.08)', async () => {
  const sdk = piSdkFixture({ SessionManager: { create: () => ({}) } }) satisfies NonNullable<Parameters<typeof pi.__setSdkForTest>[0]>;
  let envWasSet = false;
  // Ensure the test key doesn't already exist.
  const origTestVar = environment.TASK_2238_TEST_VAR;
  delete environment.TASK_2238_TEST_VAR;

  pi.__setCreateAgentSessionForTest(async () => {
    // Injected SDK doubles run in-process and must never receive ambient mutation.
    envWasSet = process.env.TASK_2238_TEST_VAR === 'test-value';
    return {
      session: {
        sessionId: 'env-test-session',
        prompt: async () => {},
        subscribe: () => () => {},
        waitForIdle: async () => {},
        dispose: () => {},
        getLastAssistantText: () => 'OK',
        getSessionStats: () => ({ sessionId: 'env-test-session', userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 }),
      },
      extensionsResult: { extensions: [], diagnostics: [] },
    };
  });

  // Inject the SDK so loadSdk() returns it (avoids cache issues).
  pi.__setSdkForTest(sdk);

  try {
    const { resultPromise, invocation } = pi.startPiAgent({ configuration: resolveConfiguration(environment),
      prompt: 'Test',
      worktree: '/tmp/test',
      env: { TASK_2238_TEST_VAR: 'test-value' },
    });
    await resultPromise;

    assert.equal(invocation.options.env.TASK_2238_TEST_VAR, 'test-value');
    // The isolated worker, rather than the parent, receives this environment.
    assert.equal(envWasSet, false, 'The parent environment must remain unchanged');

    // Verify env is restored after execution.
    if (origTestVar === undefined) {
      assert.equal(environment.TASK_2238_TEST_VAR, undefined, 'environment restored after execution');
    } else {
      assert.equal(environment.TASK_2238_TEST_VAR, origTestVar, 'environment restored after execution');
    }
  } finally {
    pi.__setSdkForTest(null);
  }
});

// ---------- Console stdout tee (task-2311, SC3) ----------

test('startPiAgent writes text_delta to process.stdout during SDK execution', async () => {
  let stdoutWrites: string[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
    stdoutWrites.push(typeof chunk === 'string' ? chunk : chunk.toString());
    const callback = args.find((arg): arg is () => void => typeof arg === 'function');
    callback?.();
    return true;
  }) as typeof process.stdout.write;

  try {
    pi.__setCreateAgentSessionForTest(async () => {
      const sdkEvents: PiStreamEvent[] = [
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello' } },
        { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ' world' } },
        { type: 'agent_end', messages: [{ role: 'assistant' }] },
      ];
      let listener: { value: Parameters<PiSession['subscribe']>[0] | null } = { value: null };
      const session = {
        sessionId: 'stdout-tee-session',
        subscribe: (l: Parameters<PiSession['subscribe']>[0]) => { listener.value = l; return () => { listener.value = null; }; },
        prompt: async () => {
          for (const event of sdkEvents) { if (listener.value) listener.value(event); }
        },
        waitForIdle: async () => {},
        dispose: () => {},
        getLastAssistantText: () => '',
        getSessionStats: () => ({ sessionId: 'stdout-tee-session', userMessages: 1, assistantMessages: 1, toolCalls: 0, toolResults: 0, totalMessages: 2, tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 }, cost: 0 }),
      };
      return { session, extensionsResult: { extensions: [], diagnostics: [] } };
    });

    const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'Say hello', worktree: '/tmp/test' });
    const result = await resultPromise;

    assert.ok(stdoutWrites.length > 0, `process.stdout.write should be called during SDK execution (got ${stdoutWrites.length} writes)`);
    const writtenText = stdoutWrites.join('');
    assert.ok(writtenText.includes('Hello'), `stdout should contain "Hello", got: "${writtenText}"`);
    assert.ok(writtenText.includes('world'), `stdout should contain "world", got: "${writtenText}"`);
    assert.equal(result.stdout, 'Hello world', 'Result stdout should contain combined text');
  } finally {
    process.stdout.write = originalWrite;
  }
});

// ---------- No-output watchdog (task-2311, SC4) ----------

test('startPiAgent invokes teeOptions.noOutputWatchdog.onNoOutput when no text arrives', async () => {
  let watchdogCalled = false;
  const watchdogEvent: { value: Parameters<NonNullable<NonNullable<PiTeeOptions['noOutputWatchdog']>['onNoOutput']>>[0] | null } = { value: null };

  const teeOptions = {
    noOutputWatchdog: {
      initialDelayMs: 10,
      intervalMs: 50,
      onNoOutput: (event) => { watchdogCalled = true; watchdogEvent.value = event; },
    },
  } satisfies PiTeeOptions;

  pi.__setCreateAgentSessionForTest(async () => {
    const sdkEvents: PiStreamEvent[] = [
      { type: 'agent_start' },
      { type: 'tool_execution_end', toolName: 'bash', toolCallId: 't1', result: { content: 'OK' }, isError: false },
      { type: 'agent_end', messages: [{ role: 'assistant' }] },
    ];
    let listener: { value: Parameters<PiSession['subscribe']>[0] | null } = { value: null };
    const session = {
      sessionId: 'watchdog-session',
      subscribe: (l: Parameters<PiSession['subscribe']>[0]) => { listener.value = l; return () => { listener.value = null; }; },
      prompt: async () => {
        for (const event of sdkEvents) { if (listener.value) listener.value(event); }
        await new Promise((resolve) => setTimeout(resolve, 100));
      },
      waitForIdle: async () => {},
      dispose: () => {},
      getLastAssistantText: () => '',
      getSessionStats: () => ({ sessionId: 'watchdog-session', userMessages: 1, assistantMessages: 0, toolCalls: 1, toolResults: 1, totalMessages: 1, tokens: { input: 50, output: 0, cacheRead: 0, cacheWrite: 0, total: 50 }, cost: 0 }),
    };
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });

  const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'Test', worktree: '/tmp/test', teeOptions });
  const result = await resultPromise;

  assert.ok(watchdogCalled, 'onNoOutput should be invoked when no text_delta arrives');
  assert.ok(watchdogEvent.value, 'Watchdog event object should be passed to callback');
  assert.ok(watchdogEvent.value.elapsedMs >= 10, `elapsedMs (${watchdogEvent.value.elapsedMs}) should be >= initialDelayMs (10)`);
  assert.equal(result.status, 0);
});

// ---------- Pi launcher model propagation (task-2337) ----------

test('startPiAgent result includes session.model.id in result.model and result.telemetry.model (task-2337)', async () => {
  const sdk = piSdkFixture({ SessionManager: { create: () => ({}) } }) satisfies NonNullable<Parameters<typeof pi.__setSdkForTest>[0]>;
  const expectedModelId = 'qwen3.6-27b-q8';

  pi.__setCreateAgentSessionForTest(async () => {
    const session = {
      sessionId: 'model-prop-session',
      model: { id: expectedModelId, provider: 'ollama' },
      prompt: async () => {},
      subscribe: () => () => {},
      waitForIdle: async () => {},
      dispose: () => {},
      getLastAssistantText: () => 'OK',
      getSessionStats: () => ({
        sessionId: 'model-prop-session',
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: 2,
        tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
        cost: 0,
      }),
    };
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });

  pi.__setSdkForTest(sdk);

  try {
    const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment),
      prompt: 'Test',
      worktree: '/tmp/test',
    });
    const result = await resultPromise;

    assert.equal(
      result.model,
      expectedModelId,
      'result.model should contain session.model.id'
    );
    assert.equal(
      result.telemetry?.model,
      expectedModelId,
      'result.telemetry.model should contain session.model.id'
    );
  } finally {
    pi.__setSdkForTest(null);
  }
});

test('startPiAgent result.model is undefined when session.model is absent (task-2337)', async () => {
  const sdk = piSdkFixture({ SessionManager: { create: () => ({}) } }) satisfies NonNullable<Parameters<typeof pi.__setSdkForTest>[0]>;

  pi.__setCreateAgentSessionForTest(async () => {
    const session = {
      sessionId: 'no-model-session',
      // No model property — simulates SDK version without model
      prompt: async () => {},
      subscribe: () => () => {},
      waitForIdle: async () => {},
      dispose: () => {},
      getLastAssistantText: () => 'OK',
      getSessionStats: () => ({
        sessionId: 'no-model-session',
        userMessages: 1,
        assistantMessages: 1,
        toolCalls: 0,
        toolResults: 0,
        totalMessages: 2,
        tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, total: 150 },
        cost: 0,
      }),
    };
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });

  pi.__setSdkForTest(sdk);

  try {
    const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment),
      prompt: 'Test',
      worktree: '/tmp/test',
    });
    const result = await resultPromise;

    assert.equal(result.model, undefined, 'result.model should be undefined when session.model is absent');
    assert.equal(result.telemetry?.model, undefined, 'result.telemetry.model should be undefined when session.model is absent');
  } finally {
    pi.__setSdkForTest(null);
  }
});

test('Pi connection failure after SDK retries activates provider cooldown (TASK-2882.01)', async () => {
  // The SDK resolves prompt() normally after exhausting its own retries, with
  // an errored assistant message and zero tokens. Reporting status 0 there let
  // a stage commit phantom work (an unfilled MISSION.md scaffold).
  let sessions = 0;
  pi.__setCreateAgentSessionForTest(async () => {
    sessions += 1;
    const sdkEvents: PiStreamEvent[] = [
      { type: 'agent_start' },
      { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', errorMessage: 'Connection error.' }], willRetry: false },
      { type: 'auto_retry_end', success: false, attempt: 3, finalError: 'Connection error.' },
      { type: 'agent_settled' },
    ];
    let listener: { value: Parameters<PiSession['subscribe']>[0] | null } = { value: null };
    const session = {
      sessionId: 'test-session-err',
      subscribe: (l: Parameters<PiSession['subscribe']>[0]) => { listener.value = l; return () => { listener.value = null; }; },
      prompt: async () => { for (const event of sdkEvents) { if (listener.value) listener.value(event); } },
      dispose: () => {},
      getLastAssistantText: () => '',
      getSessionStats: () => ({ toolCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }),
    };
    return { session, extensionsResult: { extensions: [], diagnostics: [] } };
  });

  const { resultPromise } = pi.startPiAgent({ configuration: resolveConfiguration(environment), prompt: 'Say hello', worktree: '/tmp/test' });
  const result = await resultPromise;

  assert.notEqual(result.status, 0, 'an unanswered session must not report success');
  assert.match(result.stderr, /Connection error/);
  assert.equal(result.failureReason?.code, 'provider-unavailable');
  assert.equal(sessions, 1, 'Pi already exhausted its provider retries');
  assert.deepEqual(detectLimitHit({ ...result, agent: 'custom', now: new Date('2026-12-04T10:57:30.000Z') }), {
    until: '2026-12-04T11:02:30.000Z',
    reason: 'typed: provider-unavailable',
    source: 'structured',
  });
});

test('first and later fresh SDK repairs create independent sessions (TASK-2700)', async () => {
  const managers: object[] = [];
  pi.__setSdkForTest(piSdkFixture({ SessionManager: {
    create: () => { const manager = {}; managers.push(manager); return manager; },
    list: () => { throw new Error('fresh repair must not list historical sessions'); },
    open: () => { throw new Error('fresh repair must not open historical sessions'); },
    continueRecent: () => { throw new Error('fresh repair must not continue historical sessions'); },
  } }));
  pi.__setCreateAgentSessionForTest(async () => ({
    session: {
      sessionId: `fresh-${managers.length}`, prompt: async () => {}, subscribe: () => () => {},
      waitForIdle: async () => {}, dispose: () => {}, getLastAssistantText: () => 'fresh repair',
      getSessionStats: () => ({ tokens: { input: 1, output: 1 }, cost: 0 }),
    },
    extensionsResult: { extensions: [], diagnostics: [] },
  }));
  try {
    for (const attempt of [1, 2]) {
      const launch = pi.startPiAgent({ prompt: `repair ${attempt}`, worktree: '/tmp/fresh-sdk-repair', resume: false, sessionId: 'prior-conversation' });
      assert.equal((await launch.resultPromise).status, 0);
    }
    assert.equal(managers.length, 2);
    assert.notEqual(managers[0], managers[1]);
  } finally {
    pi.__setSdkForTest(null);
    pi.__setCreateAgentSessionForTest(null);
  }
});

test('Pi output-token-limit stop reaches the review launch caller (TASK-2827)', async () => {
  let listener: ((event: PiStreamEvent) => void) | undefined;
  pi.__setCreateAgentSessionForTest(async () => ({ session: {
    subscribe: callback => { listener = callback; return () => { listener = undefined; }; },
    prompt: async () => { listener?.({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'length' }] }); },
    getLastAssistantText: () => 'unfinished verdict',
  } }));
  const launch: import('../../../../src/application/ports/agent-launch-result.js').AgentLaunchResult = {
    agent: 'pi', result: await pi.startPiAgent({ prompt: 'Review', worktree: '/tmp/pi-stop' }).resultPromise,
  };
  assert.equal(launch.result?.stopReason, 'output-token-limit');
  assert.equal(launch.result?.status, 0);
  const { fakeReviewLoopPorts } = await import('../../../helpers/review-loop-ports.js');
  const { runReviewLoop } = await import('../../../../src/application/review-loop/review-loop.js');
  const fake = fakeReviewLoopPorts({
    slug: 'task-2827-pi', provider: {}, agents: { launch: async () => launch },
    routing: { eligibleFamilies: () => ['custom'], nominate: () => 'custom' },
  });
  await runReviewLoop({ slug: 'task-2827-pi', actionLimit: 40 }, fake.ports);
  assert.match([...fake.logs, ...fake.errors].join(' | '), /Incomplete reviewer artifact.*output-token-limit/);
});
