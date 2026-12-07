import type { SessionMarkerPort } from '../../../../src/application/domain-ports.js';
import { missionId as fixtureMissionId } from '../../../../src/domain/mission.js';

// ---------- resolveClaudeCommand ----------

import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import type { HostPresentation } from '../../../../src/adapters/process/terminal-command-handoff.js';
import { mockModule, installModuleMocks } from '../../../lib/module-mock.js';
const resolveClaudeCommandModule = mockModule<typeof import('../../../../src/adapters/agents/claude.js')>('../../../../src/adapters/agents/claude.js', import.meta.url);
const extractClaudeSessionIdModule = mockModule<typeof import('../../../../src/adapters/agents/claude.js')>('../../../../src/adapters/agents/claude.js', import.meta.url);
const buildClaudeInvocationModule = mockModule<typeof import('../../../../src/adapters/agents/claude.js')>('../../../../src/adapters/agents/claude.js', import.meta.url);
const extractClaudeTelemetryFromStdoutModule = mockModule<typeof import('../../../../src/adapters/agents/claude-telemetry.js')>('../../../../src/adapters/agents/claude-telemetry.js', import.meta.url);
const claude = mockModule<typeof import('../../../../src/adapters/agents/claude.js')>('../../../../src/adapters/agents/claude.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
const { resolveClaudeCommand } = resolveClaudeCommandModule;
const { extractClaudeSessionId } = extractClaudeSessionIdModule;
const { buildClaudeInvocation } = buildClaudeInvocationModule;
const { extractClaudeTelemetryFromStdout } = extractClaudeTelemetryFromStdoutModule;

test('resolveClaudeCommand returns bare "claude"', () => {
  assert.equal(resolveClaudeCommand(), 'claude');
});

// ---------- extractClaudeSessionId ----------

test('extractClaudeSessionId matches claude --resume pattern', () => {
  const id = extractClaudeSessionId('Some text\nclaude --resume abc123-def456\nend');
  assert.equal(id, 'abc123-def456');
});

test('extractClaudeSessionId returns null for no match', () => {
  assert.equal(extractClaudeSessionId('no session here'), null);
  // @ts-expect-error Intentional non-string parser input from an unchecked caller.
  assert.equal(extractClaudeSessionId(null), null);
  assert.equal(extractClaudeSessionId(''), null);
});

test('extractClaudeSessionId extracts session_id from stream-json result event', () => {
  const jsonl = '{"type":"result","session_id":"sess-abc123","content":"done"}\n{"type":"ping"}\n';
  assert.equal(extractClaudeSessionId(jsonl), 'sess-abc123');
});

test('extractClaudeSessionId falls back to regex when no stream-json result', () => {
  const jsonl = '{"type":"tool_use","name":"read_file"}\n{"type":"assistant_text","text":"checking"}\nclaude --resume def789-abc012\n';
  assert.equal(extractClaudeSessionId(jsonl), 'def789-abc012');
});

test('extractClaudeSessionId prefers stream-json result over regex fallback', () => {
  const jsonl = '{"type":"result","session_id":"sess-preferred"}\nclaude --resume sess-regex\n';
  assert.equal(extractClaudeSessionId(jsonl), 'sess-preferred');
});

// ---------- buildClaudeInvocation ----------

test('buildClaudeInvocation includes --resume when resume and sessionId provided', () => {
  const inv = buildClaudeInvocation({ prompt: 'test', worktree: '/tmp', resume: true, sessionId: 'abc123' });
  assert.equal(inv.command, 'claude');
  assert.ok(inv.args.includes('--resume'));
  assert.ok(inv.args.includes('abc123'));
});

test('buildClaudeInvocation includes --continue when resume but no sessionId', () => {
  const inv = buildClaudeInvocation({ prompt: 'test', worktree: '/tmp', resume: true });
  assert.equal(inv.command, 'claude');
  assert.ok(inv.args.includes('--continue'));
  assert.ok(!inv.args.includes('--resume'));
});

test('buildClaudeInvocation omits resume flags when resume is false', () => {
  const inv = buildClaudeInvocation({ prompt: 'test', worktree: '/tmp', resume: false });
  assert.equal(inv.command, 'claude');
  assert.ok(!inv.args.includes('--resume'));
  assert.ok(!inv.args.includes('--continue'));
});

test('buildClaudeInvocation passes prompt via stdin with -p (TASK-2761)', () => {
  const inv = buildClaudeInvocation({ prompt: 'hello world', worktree: '/tmp' });
  assert.equal(inv.command, 'claude');
  assert.ok(inv.args.includes('-p'));
  assert.equal(inv.options.input, 'hello world');
  assert.ok(!inv.args.includes('hello world'));
});

test('buildClaudeInvocation includes --output-format stream-json --verbose --include-partial-messages for streaming progress', () => {
  const inv = buildClaudeInvocation({ prompt: 'test', worktree: '/tmp' });
  assert.ok(inv.args.includes('--output-format'));
  assert.ok(inv.args.includes('stream-json'));
  assert.ok(inv.args.includes('--verbose'));
  assert.ok(inv.args.includes('--include-partial-messages'));
});

test('buildClaudeInvocation places streaming flags before -p', () => {
  const inv = buildClaudeInvocation({ prompt: 'test', worktree: '/tmp' });
  const fmtIdx = inv.args.indexOf('--output-format');
  const verboseIdx = inv.args.indexOf('--verbose');
  const partialIdx = inv.args.indexOf('--include-partial-messages');
  const pIdx = inv.args.indexOf('-p');
  assert.ok(fmtIdx !== -1 && verboseIdx !== -1 && partialIdx !== -1 && pIdx !== -1);
  assert.ok(fmtIdx < verboseIdx && verboseIdx < partialIdx && partialIdx < pIdx);
});

test('buildClaudeInvocation sets cwd to worktree', () => {
  const inv = buildClaudeInvocation({ prompt: 'test', worktree: '/custom/worktree' });
  assert.equal(inv.command, 'claude');
  assert.equal(inv.options.cwd, '/custom/worktree');
});

// ---------- model override ----------

test('buildClaudeInvocation adds --model flag when model is provided', () => {
  const inv = buildClaudeInvocation({ prompt: 'test', worktree: '/tmp', model: 'sonnet-4-20250514' });
  const i = inv.args.indexOf('--model');
  assert.ok(i !== -1);
  assert.equal(inv.args[i + 1], 'sonnet-4-20250514');
});

test('buildClaudeInvocation omits --model flag when model is null/undefined', () => {
  assert.ok(!buildClaudeInvocation({ prompt: 't', worktree: '/tmp' }).args.includes('--model'));
  assert.ok(!buildClaudeInvocation({ prompt: 't', worktree: '/tmp', model: null }).args.includes('--model'));
});

// ---------- extractClaudeTelemetryFromStdout (task-1318) ----------

test('extractClaudeTelemetryFromStdout returns null for empty content', () => {
  assert.equal(extractClaudeTelemetryFromStdout(''), null);
  // @ts-expect-error Intentional non-string parser input from an unchecked caller.
  assert.equal(extractClaudeTelemetryFromStdout(null), null);
  // @ts-expect-error Intentional non-string parser input from an unchecked caller.
  assert.equal(extractClaudeTelemetryFromStdout(undefined), null);
});

test('extractClaudeTelemetryFromStdout handles normal multi-turn stream correctly', () => {
  const jsonl = [
    '{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":5000,"cache_read_input_tokens":4000,"cache_creation_input_tokens":0}}}}',
    '{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"tool_use","name":"read_file"}}}',
    '{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":300}}}',
    '{"type":"result","session_id":"sess-normal","usage":{"input_tokens":5000,"output_tokens":300,"cache_read_input_tokens":4000}}',
  ].join('\n');
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 5000);
  assert.equal(tel.outputTokens, 300);
  assert.equal(tel.cachedTokens, 4000);
  assert.equal(tel.totalTokens, 5300);
});

test('extractClaudeTelemetryFromStdout falls back to resultUsage when partial events are truncated (zero input/output)', () => {
  // Only a result event survives — no message_start or message_delta
  const jsonl = '{"type":"result","session_id":"sess-truncated","usage":{"input_tokens":6000,"output_tokens":1200,"cache_read_input_tokens":5000}}\n';
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 6000);
  assert.equal(tel.outputTokens, 1200);
  assert.equal(tel.cachedTokens, 5000);
});

test('extractClaudeTelemetryFromStdout keeps result usage and cost when a later result event omits them (task-2525.05)', () => {
  // A relayed sub-agent `result` carries neither usage nor cost. It must not
  // blank the numbers the terminal result already reported, or the whole run
  // records as zero-cost.
  const jsonl = [
    '{"type":"result","session_id":"sess-main","total_cost_usd":0.42,"usage":{"input_tokens":6000,"output_tokens":1200,"cache_read_input_tokens":5000}}',
    '{"type":"result","session_id":"sess-subagent","subtype":"success"}',
  ].join('\n');
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 6000);
  assert.equal(tel.outputTokens, 1200);
  assert.equal(tel.cachedTokens, 5000);
  assert.equal(tel.cost_usd, 0.42);
});

test('extractClaudeTelemetryFromStdout preserves a tiny input alongside a large cache read (prompt caching, not an artifact) (task-1318)', () => {
  // Reproduces the real "1 input token" row: input_tokens=1 is the UNCACHED
  // prompt delta; the bulk of the re-sent context (462739) is billed under
  // cache_read_input_tokens. This is legitimate prompt caching, so the parser
  // must keep the values truthful and must NOT overwrite them from resultUsage.
  const jsonl = [
    '{"type":"system","model":"claude-opus-4-8"}',
    '{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":1,"cache_read_input_tokens":462739,"cache_creation_input_tokens":0}}}}',
    '{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":4010}}}',
    '{"type":"result","session_id":"sess-cache","usage":{"input_tokens":1,"output_tokens":4010,"cache_read_input_tokens":462739}}',
  ].join('\n');
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 1, 'tiny uncached input is preserved, not clobbered');
  assert.equal(tel.outputTokens, 4010);
  assert.equal(tel.cachedTokens, 462739, 'cache reads are recorded honestly');
});

test('extractClaudeTelemetryFromStdout still falls back to resultUsage only when partial events are entirely absent (task-1318)', () => {
  // No message_start/message_delta survived; the genuine truncation fallback to
  // the result event's aggregate usage still applies (this is the ONLY rewrite).
  const jsonl = [
    '{"type":"result","session_id":"sess-trunc","usage":{"input_tokens":6000,"output_tokens":1200,"cache_read_input_tokens":5000}}',
  ].join('\n');
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 6000);
  assert.equal(tel.outputTokens, 1200);
  assert.equal(tel.cachedTokens, 5000);
});

test('extractClaudeTelemetryFromStdout records input/output verbatim for a normal turn (input=15, output=2000) (task-1318)', () => {
  // Parsed token counts are reported as-is — no ratio-based rewriting.
  const jsonl = [
    '{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":15,"cache_read_input_tokens":10,"cache_creation_input_tokens":0}}}}',
    '{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":2000}}}',
    '{"type":"result","session_id":"sess-plausible","usage":{"input_tokens":15,"output_tokens":2000,"cache_read_input_tokens":10}}',
  ].join('\n');
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 15);
  assert.equal(tel.outputTokens, 2000);
});

test('extractClaudeTelemetryFromStdout records input/output verbatim for a small turn (task-1318)', () => {
  // Small uncached input + small output is recorded as-is.
  const jsonl = [
    '{"type":"stream_event","event":{"type":"message_start","message":{"usage":{"input_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}',
    '{"type":"stream_event","event":{"type":"message_delta","usage":{"output_tokens":500}}}',
    '{"type":"result","session_id":"sess-small","usage":{"input_tokens":5,"output_tokens":500,"cache_read_input_tokens":0}}',
  ].join('\n');
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 5);
  assert.equal(tel.outputTokens, 500);
});

test('extractClaudeTelemetryFromStdout handles raw (non-wrapped) stream-json events', () => {
  const jsonl = [
    '{"type":"message_start","message":{"usage":{"input_tokens":3000,"cache_read_input_tokens":2000,"cache_creation_input_tokens":0}}}',
    '{"type":"message_delta","usage":{"output_tokens":500}}',
    '{"type":"result","session_id":"sess-raw","usage":{"input_tokens":3000,"output_tokens":500,"cache_read_input_tokens":2000}}',
  ].join('\n');
  const tel = extractClaudeTelemetryFromStdout(jsonl);
  assert.ok(tel);
  assert.equal(tel.inputTokens, 3000);
  assert.equal(tel.outputTokens, 500);
  assert.equal(tel.cachedTokens, 2000);
});

test('startClaudeAgent forwards configured confinement to the spawn seam (TASK-2668.08)', async () => {
  const configuration = resolveConfiguration({ PARALLIX_NO_BUBBLEWRAP: '1' });
  claude.__setSpawnAndTeeForTest((_command, _args, options) => {
    assert.ok(options != null);
    assert.equal(options.configuration, configuration);
    assert.equal(options.configuration.agents.bubblewrapDisabled, true);
    return Promise.resolve({ status: 0, stdout: '', stderr: '' });
  });
  try {
    await claude.startClaudeAgent({ configuration, prompt: 'fixture', worktree: '/tmp' }).resultPromise;
  } finally {
    claude.__setSpawnAndTeeForTest(null);
  }
});

// ---------- startClaudeAgent stale session detection (task-1322) ----------

test('startClaudeAgent retries without --resume when spawn returns "Session not found"', async () => {
  const deletion: { value: Parameters<SessionMarkerPort['delete']> | null } = { value: null };
  const mockSessionPort: SessionMarkerPort = { findResumable: async () => null, find: async () => null, save: async () => { throw new Error('Unexpected session save'); }, delete: async (...args) => { deletion.value = args; } };
  let spawnCount = 0;
  const mockSpawn: NonNullable<Parameters<typeof claude.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
    spawnCount++;
    if (spawnCount === 1) {
      return Promise.resolve({ failureReason: { version: 1, code: 'provider-session-missing', source: 'provider' }, status: 1, signal: null, stdout: '', stderr: 'Error: Session not found', error: null });
    }
    return Promise.resolve({ status: 0, signal: null, stdout: 'claude --resume sess_fresh\n', stderr: '', error: null });
  };
  const mockExport = () => Promise.resolve(null);

  claude.__setSpawnAndTeeForTest(mockSpawn);
  claude.__setSessionPortForTest(mockSessionPort);

  const { invocation, resultPromise } = claude.startClaudeAgent({
    prompt: 'review task', worktree: '/tmp/wt', env: {}, resume: true, sessionId: 'ses_stale', slug: fixtureMissionId('task-1322'), role: 'review'
  });
  const result = await resultPromise;

  assert.equal(spawnCount, 2, 'must spawn twice: stale session then fresh');
  assert.ok(invocation.args.includes('--resume'), 'original invocation must include --resume');
  assert.deepEqual(deletion.value, ['task-1322', 'review'], 'marker must be cleared through the port');
  assert.equal(result.status, 0, 'final result must show success');

  claude.__setSpawnAndTeeForTest(null);
  claude.__setSessionPortForTest(null);
});

// Reproduction for task-2380: the real Claude missing-session message is
// "No conversation found with session ID: <id>", not "Session not found".
// At the parent commit this is red: the marker is not deleted and the same
// agent is not relaunched fresh without --resume. Preserved as the green
// regression test after the fix.
test('startClaudeAgent retries without --resume when spawn reports No conversation found with session ID', async () => {
  const deletion: { value: Parameters<SessionMarkerPort['delete']> | null } = { value: null };
  const mockSessionPort: SessionMarkerPort = { findResumable: async () => null, find: async () => null, save: async () => { throw new Error('Unexpected session save'); }, delete: async (...args) => { deletion.value = args; } };
  let spawnCount = 0;
  const mockSpawn: NonNullable<Parameters<typeof claude.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
    spawnCount++;
    if (spawnCount === 1) {
      return Promise.resolve({ failureReason: { version: 1, code: 'provider-session-missing', source: 'provider' }, status: 1, signal: null, stdout: '', stderr: 'No conversation found with session ID: 51a78e8c-e8bf-450f-bcdf-efe8381a670a', error: null });
    }
    return Promise.resolve({ status: 0, signal: null, stdout: 'claude --resume sess_fresh\n', stderr: '', error: null });
  };

  claude.__setSpawnAndTeeForTest(mockSpawn);
  claude.__setSessionPortForTest(mockSessionPort);

  const { invocation, resultPromise } = claude.startClaudeAgent({
    prompt: 'review task', worktree: '/tmp/wt', env: {}, resume: true, sessionId: 'ses_stale', slug: fixtureMissionId('task-2380'), role: 'review'
  });
  const result = await resultPromise;

  assert.equal(spawnCount, 2, 'must spawn twice: stale session then fresh');
  assert.ok(invocation.args.includes('--resume'), 'original invocation must include --resume');
  assert.deepEqual(deletion.value, ['task-2380', 'review'], 'marker must be cleared through the port');
  assert.equal(result.status, 0, 'final result must show success');

  claude.__setSpawnAndTeeForTest(null);
  claude.__setSessionPortForTest(null);
});

test('startClaudeAgent recognizes No conversation found on stdout too', async () => {
  const deletion: { value: Parameters<SessionMarkerPort['delete']> | null } = { value: null };
  const mockSessionPort: SessionMarkerPort = { findResumable: async () => null, find: async () => null, save: async () => { throw new Error('Unexpected session save'); }, delete: async (...args) => { deletion.value = args; } };
  let spawnCount = 0;
  const mockSpawn: NonNullable<Parameters<typeof claude.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
    spawnCount++;
    if (spawnCount === 1) {
      return Promise.resolve({ failureReason: { version: 1, code: 'provider-session-missing', source: 'provider' }, status: 1, signal: null, stdout: 'No conversation found with session ID: abc-123', stderr: '', error: null });
    }
    return Promise.resolve({ status: 0, signal: null, stdout: 'claude --resume sess_fresh\n', stderr: '', error: null });
  };

  claude.__setSpawnAndTeeForTest(mockSpawn);
  claude.__setSessionPortForTest(mockSessionPort);

  const { resultPromise } = claude.startClaudeAgent({
    prompt: 'test', worktree: '/tmp/wt', env: {}, resume: true, sessionId: 'ses_stale', slug: fixtureMissionId('task-2380'), role: 'review'
  });
  const result = await resultPromise;

  assert.equal(spawnCount, 2, 'must spawn twice when the missing-session message arrives on stdout');
  assert.equal(result.status, 0, 'final result must show success');

  claude.__setSpawnAndTeeForTest(null);
  claude.__setSessionPortForTest(null);
});

test('startClaudeAgent does NOT retry when resume is false', async () => {
  let spawnCount = 0;
  const mockSpawn: NonNullable<Parameters<typeof claude.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
    spawnCount++;
    return Promise.resolve({ failureReason: { version: 1, code: 'provider-session-missing', source: 'provider' }, status: 1, signal: null, stdout: '', stderr: 'Session not found', error: null });
  };

  claude.__setSpawnAndTeeForTest(mockSpawn);

  const { resultPromise } = claude.startClaudeAgent({
    prompt: 'test', worktree: '/tmp/wt', env: {}, resume: false, sessionId: null
  });
  const result = await resultPromise;

  assert.equal(spawnCount, 1, 'must NOT retry when resume=false');
  assert.equal(result.status, 1, 'must return the original failure');

  claude.__setSpawnAndTeeForTest(null);
});

test('startClaudeAgent healthy resume still uses --resume flag', async () => {
  let spawnCount = 0;
  const mockSpawn: NonNullable<Parameters<typeof claude.__setSpawnAndTeeForTest>[0]> = (_cmd, args, _opts) => {
    spawnCount++;
    assert.ok(args.includes('--resume'), 'must include --resume flag for healthy resume');
    assert.ok(args.includes('ses_valid'), 'must include the session ID');
    return Promise.resolve({ status: 0, signal: null, stdout: 'claude --resume ses_valid\n', stderr: '', error: null });
  };

  claude.__setSpawnAndTeeForTest(mockSpawn);

  const { invocation, resultPromise } = claude.startClaudeAgent({
    prompt: 'test', worktree: '/tmp/wt', env: {}, resume: true, sessionId: 'ses_valid'
  });
  const result = await resultPromise;

  assert.equal(spawnCount, 1, 'must only spawn once for healthy resume');
  assert.equal(result.status, 0, 'must succeed');

  claude.__setSpawnAndTeeForTest(null);
});


test('first and later fresh repair ignore historical session IDs (TASK-2700)', () => {
  for (const attempt of [1, 2]) {
    const invocation = buildClaudeInvocation({
      prompt: `repair ${attempt}`, worktree: '/tmp/fresh-repair',
      resume: false, sessionId: 'prior-conversation-marker',
    });
    assert.ok(!invocation.args.includes('prior-conversation-marker'));
    for (const flag of ['resume', '--resume', '--continue', '--last', '-r', '-c', '-s']) {
      assert.ok(!invocation.args.includes(flag), `unexpected history flag ${flag}`);
    }
  }
});

test('startClaudeAgent asks the terminal host for readable presentation unless raw output is requested (TASK-2735)', async () => {
  const seen: (HostPresentation | undefined)[] = [];
  claude.__setSpawnAndTeeForTest((_command, _args, options) => {
    seen.push(options?.hostPresentation);
    return Promise.resolve({ status: 0, stdout: '', stderr: '' });
  });
  try {
    await claude.startClaudeAgent({ configuration: resolveConfiguration({}), prompt: 'fixture', worktree: '/tmp' }).resultPromise;
    await claude.startClaudeAgent({ configuration: resolveConfiguration({ PARALLIX_CLAUDE_RAW_STREAM: '1' }), prompt: 'fixture', worktree: '/tmp' }).resultPromise;
  } finally {
    claude.__setSpawnAndTeeForTest(null);
  }
  assert.deepEqual(seen, ['claude-stream', undefined]);
});


test('oversized stdin survives every Claude session policy and stale fallback (TASK-2761)', async () => {
  const prompt = 'café contract 🌍\n'.repeat(12000);
  const calls: string[][] = [];
  const port: SessionMarkerPort = { find: async () => null, save: async () => {}, findResumable: async () => null, async delete() {} };
  claude.__setSpawnAndTeeForTest(async (command, args, options) => {
    assert.ok(options);
    assert.equal(options.input, prompt);
    assert.ok(!JSON.stringify({ args, env: options.env }).includes(prompt));
    calls.push(args);
    return { failureReason: calls.length % 2 ? { version: 1, code: 'provider-session-missing' } : undefined, status: calls.length % 2 ? 1 : 0, stdout: '', stderr: calls.length % 2 ? 'Session not found' : '' };
  });
  try {
    for (const sessionId of [null, 'old-session']) {
      await claude.startClaudeAgent({ prompt, worktree: '/tmp', resume: true, sessionId,
        slug: fixtureMissionId('task-2761'), role: 'review', sessionMarkerPort: port }).resultPromise;
    }
    assert.equal(calls.length, 4);
    assert.ok(calls[0].includes('--continue'));
    assert.ok(calls[2].includes('--resume'));
    for (const index of [1, 3]) { assert.ok(!calls[index].includes('--resume') && !calls[index].includes('--continue')); }
    const fresh = claude.buildClaudeInvocation({ prompt, worktree: '/tmp', resume: false, sessionId: 'ignored' });
    assert.equal(fresh.options.input, prompt);
    assert.ok(!fresh.args.includes('ignored'));
  } finally { claude.__setSpawnAndTeeForTest(null); }
});

test('Claude stream-json 529 overloaded_error reaches provider-unavailable and the shared five-minute block (TASK-2871)', async () => {
  const { normalizeProviderFailure } = await import('../../../../src/adapters/process/failure-normalization.js');
  const { detectLimitHit } = await import('../../../../src/application/services/agent-limit.js');
  const stdout = JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 529, api_error: 'overloaded_error', result: 'API Error: 529' });
  const failureReason = normalizeProviderFailure({ status: 1, stdout });
  assert.equal(failureReason?.code, 'provider-unavailable');
  const now = new Date('2026-11-23T09:43:00Z');
  const hit = detectLimitHit({ agent: 'claude', status: 1, failureReason, now });
  assert.equal(hit?.until, '2026-11-23T09:48:00.000Z');
});
