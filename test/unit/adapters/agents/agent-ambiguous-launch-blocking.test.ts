//
// Regression for the 2026-09-18 06:13 CEST incident: a single ambiguous Codex
// launch (`exit 1`, generic stderr) was widened into a three-hour family-wide
// `agent_blocklist` row while the Codex family was demonstrably live, so a later
// selection rerouted away from a usable family. This test drives that conflict
// end to end through the startAgent retry path with every external boundary
// injected (no real `px`, CLI, or SQLite launch):
//
//   - launchAgentFn           -> scripted ambiguous Codex exit, then a clean Claude run
//   - detectLimitHitFn        -> declines the failure so the canonical detector
//                                makes the decision from the observed outcome
//   - updateAgentBlockFn      -> records the families that get blocked
//   - isAgentBlockedFn        -> reads the block record back as "family selectable"
//   - selectAgentFn           -> codex first, then claude as the fallback
//
// The mission Goal's "check whether the family still has live work before writing
// any block" clause is not modelled here by design: the ambiguous case is
// resolved by NOT persisting a block at all (so there is no block whose
// live-work state could suppress), and the genuine-quota case is
// intentionally exempt — a provider-wide availability/quota outage is, by
// definition, a condition under which the family cannot complete live work.
// See /tmp/task-2536-round-resolution.md (F3).
//
// At the parent commit this fails: `blockCalls` contains `codex` (a global block
// was written) and the codex family is no longer selectable. After the fix it
// passes: no block is written and the codex family stays eligible.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mockModule, installModuleMocks } from '../../../lib/module-mock.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { AgentPoolExhaustedError, type AgentBlockRoute } from '../../../../src/domain/agents.js';
import { resolveBlockContext } from '../../../../src/adapters/agents/agent-block-selection.js';
import { normalizeProviderFailure } from '../../../../src/adapters/process/failure-normalization.js';

const agentsModule = mockModule<typeof import('../../../../src/adapters/agents/agents.js')>(
  '../../../../src/adapters/agents/agents.js',
  import.meta.url
);
await installModuleMocks();
const { startAgent } = agentsModule;

for (const injected of [false, true]) {
test(`checked launches write and preflight the prepared route with ${injected ? 'a declining detector' : 'the default detector'} (px-0097.03)`, async t => {
  const worktree = registeredMkdtemp('px-exact-launch-block-');
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const blocks: Array<{ until: string; reason?: string; route?: AgentBlockRoute }> = [];
  const recorded: Array<{ agent: string; status: number | null | undefined }> = [];
  let launches = 0;
  const run = (model: string, code?: 'agent-quota' | 'provider-unavailable', plainFailure = false) => startAgent('conflict-resolution', {
    prompt: 'resolve',
    worktree,
    agent: 'custom',
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['custom'], tried, new Set()),
    selectAgentFn: step => { throw new AgentPoolExhaustedError(step, 'fixture exhausted'); },
    ...(injected ? { detectLimitHitFn: () => null } : {}),
    recordLimitedAttempt: ({ agent, result }) => { recorded.push({ agent, status: result.status }); },
    resolveAgentModelFn: () => model,
    isAgentBlockedFn: (_agent, route) => route !== undefined && blocks.some(block =>
      block.route?.provider === route.provider && block.route?.model === route.model),
    updateAgentBlockFn: (agent, until, options) => {
      assert.equal(agent, 'custom');
      blocks.push({ until, ...options });
      return { reason: options?.reason };
    },
    launchAgentFn: (input) => {
      assert.equal(input.model, model);
      launches += 1;
      return {
        invocation: { command: 'fake', args: [], options: { cwd: worktree, env: {} } },
        resultPromise: Promise.resolve({
          status: code || plainFailure ? 1 : 0, stdout: '', stderr: 'unavailable',
          ...(code ? { failureReason: { version: 1 as const, code, source: 'provider', context: { resetAt: '2099-01-01T10:00:00Z' } } } : {}),
          provider: 'reported-provider', model: 'reported-model',
        }),
      };
    },
    assertAgentSupportedFn: () => {},
    log: () => {},
  });

  const before = Date.now();
  await assert.rejects(run('console/vendor/model', 'provider-unavailable'), AgentPoolExhaustedError);
  assert.deepEqual(blocks[0].route, { provider: 'console', model: 'vendor/model' });
  assert.equal(blocks[0].reason, 'typed: provider-unavailable');
  assert.ok(Date.parse(blocks[0].until) >= before + 300_000 && Date.parse(blocks[0].until) <= Date.now() + 300_000);
  await assert.rejects(run('console/vendor/model'), /route console\/vendor\/model blocked by the block authority/);
  assert.equal(launches, 1);
  assert.equal((await run('deepinfra/vendor/model')).result.status, 0);
  await assert.rejects(run('console/vendor/other', undefined, true), /custom: exit 1/);
  assert.equal(blocks.length, 1);
  await assert.rejects(run('deepinfra/vendor/model', 'agent-quota'), AgentPoolExhaustedError);
  assert.deepEqual(blocks[1].route, { provider: 'deepinfra', model: 'vendor/model' });
  assert.equal(blocks[1].reason, 'typed: agent-quota');
  assert.match(blocks[1].until, /^2099-01-01 \d{2}$/);
  assert.deepEqual(recorded, [{ agent: 'custom', status: 1 }, { agent: 'custom', status: 1 }]);
});
}

test('a free-route limit blocks that exact route with the recorded reset (TASK-2891)', async t => {
  const worktree = registeredMkdtemp('px-free-route-limit-');
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const freeRoute = { provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
  const failure = normalizeProviderFailure({
    status: 1,
    stdout: fs.readFileSync(new URL('../../../fixtures/opencode-free-usage-limit-2.4.4.jsonl', import.meta.url), 'utf8'),
  });
  const blocks: Array<{ agent: string; until: string; reason?: string; route?: AgentBlockRoute }> = [];
  let launches = 0;
  const run = (model: string) => startAgent('conflict-resolution', {
    prompt: 'resolve', worktree, agent: 'opencode',
    runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['opencode'], tried, new Set()),
    selectAgentFn: step => { throw new AgentPoolExhaustedError(step, 'fixture exhausted'); },
    resolveAgentModelFn: () => model,
    isAgentBlockedFn: (_agent, route) => route !== undefined && blocks.some(block =>
      block.route?.provider === route.provider && block.route?.model === route.model),
    updateAgentBlockFn: (agent, until, options) => {
      blocks.push({ agent, until, ...options });
      return { reason: options?.reason };
    },
    launchAgentFn: () => {
      launches += 1;
      return {
        invocation: { command: 'fake', args: [], options: { cwd: worktree, env: {} } },
        resultPromise: Promise.resolve({
          status: 1, stdout: '', stderr: '', failureReason: failure,
          provider: freeRoute.provider, model: freeRoute.model,
        }),
      };
    },
    assertAgentSupportedFn: () => {}, log: () => {},
  });

  await assert.rejects(run('opencode/deepseek-v4.1-flash-free'), {
    kind: 'agent-pool-exhausted', message: /agent-quota; blocked until/,
  });
  assert.equal(launches, 1);
  assert.deepEqual(blocks.map(({ agent, route, reason }) => ({ agent, route, reason })),
    [{ agent: 'opencode', route: freeRoute, reason: 'typed: agent-quota' }]);
  assert.match(blocks[0].until, /^\d{4}-\d{2}-\d{2} \d{2}$/);
  await assert.rejects(run('opencode/deepseek-v4.1-flash-free'), /route opencode\/deepseek-v4\.1-flash-free blocked by the block authority/);
  assert.equal(launches, 1);
});

test('pool exhaustion carries the signal from the last launched child (px-0068.03 F12)', async t => {
  const worktree = registeredMkdtemp('px-launch-termination-');
  t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
  const { normalizeProcessFailure } = await import('../../../../src/domain/failure-reason.js');
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    const facts = { status: null, signal, stdout: '', stderr: '' };
    const result = { ...facts, failureReason: normalizeProcessFailure(facts) };
    const blocks: string[] = [];
    await assert.rejects(startAgent('conflict-resolution', {
      prompt: 'resolve',
      worktree,
      agent: 'codex',
      runtimeBlockContextFn: async (_step, tried) => resolveBlockContext(['codex'], tried, new Set()),
      isAgentBlockedFn: () => false,
      updateAgentBlockFn: agent => { blocks.push(agent); return { reason: 'recorded' }; },
      selectAgentFn: () => { throw new AgentPoolExhaustedError('conflict-resolution', 'No eligible family'); },
      launchAgentFn: () => ({
        invocation: { command: 'fake', args: [], options: { cwd: worktree, env: {} } },
        resultPromise: Promise.resolve(result),
      }),
      assertAgentSupportedFn: () => {},
      log: () => {},
    }), {
      kind: 'agent-pool-exhausted',
      terminationSignal: signal,
    });
    assert.deepEqual(blocks, signal === 'SIGINT' ? ['codex'] : []);
  }
});

test('ambiguous preferred reviewer failure falls back in-run without a global block (TASK-2837)', async () => {
  const tmpRoot = registeredMkdtemp('task-2536-ambiguous-');
  try {
    const blockCalls: string[] = [];
    let attempt = 0;
    // [0] codex: ambiguous non-zero exit, generic stderr, no quota signal.
    // [1] claude: clean success so the retry cycle terminates.
    const scripted = [
      { status: 1, stdout: '', stderr: 'generic crash\n' },
      { status: 0, stdout: 'ok', stderr: '' }
    ];
    const launchAgentFn = () => {
      const result = scripted[Math.min(attempt, scripted.length - 1)];
      attempt += 1;
      return {
        invocation: { command: 'fake', args: [], options: { cwd: tmpRoot, env: {} } },
        resultPromise: Promise.resolve(result)
      };
    };

    const selectAgentFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["selectAgentFn"]> = (_step, opts = {}) => {
      const exclude = opts.exclude instanceof Set ? opts.exclude : new Set();
      assert.ok(exclude.has('codex'), 'the failed preferred reviewer is bounded out of this run');
      assert.ok(exclude.has('custom'), 'the implementer remains excluded from fallback');
      return 'claude';
    };

    let launches = 0;
    const result = await startAgent('review', {
      prompt: 'repro',
      worktree: tmpRoot,
      agent: 'codex',
      exclude: ['custom'],
      isAgentBlockedFn: (agent: string) => blockCalls.includes(agent),
      detectLimitHitFn: () => null,
      updateAgentBlockFn: (agent: string) => { blockCalls.push(agent); return { reason: 'block' as const }; },
      selectAgentFn,
      launchAgentFn: () => { launches += 1; return launchAgentFn(); },
      assertAgentSupportedFn: () => {},
      log: () => {}
    });

    // The retry still completes: claude runs after the ambiguous codex failure.
    assert.equal(result.agent, 'claude', 'fallback must run after an ambiguous failure');
    // Both families were attempted: the ambiguous codex launch retried onto claude.
    assert.equal(launches, 2, 'ambiguous failure retries onto the next eligible family');
    // No family is globally blocked for an ambiguous per-invocation exit.
    assert.deepEqual(blockCalls, [], 'no agent_blocklist row for an ambiguous launch');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// TASK-2729: an unexpected SIGTERM (startup or execution) is a per-invocation
// failure, not provider unavailability. The session falls back to the next
// eligible agent, the terminated agent is excluded only for this session, and no
// block is written, so a later run can select it again.
for (const phase of ['startup', 'execution']) {
  test(`SIGTERM during ${phase} falls back in-session without a block and stays eligible next run (TASK-2729)`, async () => {
    const tmpRoot = registeredMkdtemp('task-2729-sigterm-');
    try {
      const blockCalls: string[] = [];
      const launched: string[] = [];
      const prompts: string[] = [];
      const sigterm = phase === 'startup'
        ? { status: null, signal: 'SIGTERM', stdout: '', stderr: '' }
        : { status: null, signal: 'SIGTERM', stdout: 'partial work\n', stderr: 'working...\n' };
      const selectAgentFn: NonNullable<NonNullable<Parameters<typeof startAgent>[1]>["selectAgentFn"]> = (_step, opts = {}) => {
        const exclude = opts.exclude instanceof Set ? opts.exclude : new Set(opts.exclude ?? []);
        // Next-run eligibility: only a block (or this session's exclusion) hides custom.
        if (!exclude.has('custom') && !blockCalls.includes('custom')) { return 'custom'; }
        return 'claude';
      };
      const run = (script: Array<Record<string, unknown>>) => {
        let attempt = 0;
        return startAgent('review', {
          prompt: (agent: string) => { launched.push(agent); return 'repro'; },
          worktree: tmpRoot,
          isAgentBlockedFn: (agent: string) => blockCalls.includes(agent),
          updateAgentBlockFn: (agent: string) => { blockCalls.push(agent); return { reason: 'block' as const }; },
          selectAgentFn,
          launchAgentFn: (params: { prompt?: string }) => {
            prompts.push(params.prompt ?? '');
            const result = script[Math.min(attempt, script.length - 1)];
            attempt += 1;
            return {
              invocation: { command: 'fake', args: [], options: { cwd: tmpRoot, env: {} } },
              resultPromise: Promise.resolve(result)
            };
          },
          assertAgentSupportedFn: () => {},
          log: () => {}
        });
      };

      const first = await run([sigterm, { status: 0, stdout: 'ok', stderr: '' }]);
      assert.equal(first.agent, 'claude', 'SIGTERM falls back to the next eligible agent');
      assert.deepEqual(launched, ['custom', 'claude'], 'terminated agent is not relaunched within the session');
      assert.equal(prompts[0], prompts[1], 'fallback continues with the same prompt/context');
      assert.deepEqual(blockCalls, [], 'SIGTERM alone writes no persistent block');

      launched.length = 0;
      const second = await run([{ status: 0, stdout: 'ok', stderr: '' }]);
      assert.equal(second.agent, 'custom', 'next run may select the previously terminated agent');
      assert.deepEqual(blockCalls, []);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
}
