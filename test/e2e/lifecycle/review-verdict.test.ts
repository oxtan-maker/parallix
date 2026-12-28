import test from 'node:test';
import assert from 'node:assert/strict';
import type { Scenario } from '../../fixtures/workflow-scenario.js';
import { approval, slug } from '../../fixtures/review-goldens.js';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { installPiPeer, routeCustomThroughPi, startLoopbackPi, type LoopbackStep } from '../../fixtures/pi-worker-scenario.js';
import { active, approved, asReviewer, prepareRound, resume, reviewWorkflow, status } from '../../fixtures/review-scenario.js';
import { configureAgents } from '../../fixtures/active-scenario.js';
import { shellQuote } from '../../../src/adapters/process/tmux-launch-scripts.js';
import { startPiWorker } from '../../../src/adapters/agents/pi-worker-client.js';

test('UC-5.3 a saved verdict survives a nonzero reviewer exit without a second launch (TASK-2845)', () =>
  reviewWorkflow('verdictBeforeExit', scenario => {
    const { px } = scenario;
    px(active);
    const before = approved(scenario);
    assert.equal(before.history[0].comment, 'Greeting verified');
    px(resume);
    assert.deepEqual(approved(scenario).history, before.history);
  }));

test('UC-5.3/UC-5.4 conflicting and duplicate findings leave the reviewer free to correct the verdict', () =>
  reviewWorkflow('correctedVerdict', scenario => {
    scenario.px(active);
    const review = approved(scenario);
    assert.equal(review.history[0].comment, 'Checked and corrected');
    assert.deepEqual(review.history[0].findingSummaries, []);
    assert.deepEqual(review.history[0].fixes, []);
    assert.equal(review.round, 1);
  }));

test('UC-5.3/UC-5.4 a late approval and a blocked reply cannot close outstanding findings', () =>
  reviewWorkflow('rejected', scenario => {
    const { px } = scenario;
    assert.match(px(active, 'fail'), /Workflow owner exited/);
    const before = status(px).review;
    assert.equal(before.phase, 'fixing');
    assert.match(asReviewer(scenario, approval()), /the round decision already stands/);
    const late = status(px).review;
    assert.equal(late.phase, 'fixing');
    assert.equal(late.disposition, 'REQUEST_CHANGES');
    assert.deepEqual(late.history, before.history);
    const answer = ['resolve', '--slug', slug, '--actor', 'custom'];
    const f1 = ['--finding', 'F1', '--disputed', 'No expansion'];
    const f2 = ['--finding', 'F2', '--disputed', 'Shell is required'];
    assert.match(px([...answer, ...f1, ...f1, ...f2], 'fail'), /exactly one resolution per finding/);
    assert.match(px([...answer, '--blocked', 'Awaiting portability decision']), /Recorded/);
    const blocked = status(px).review;
    assert.deepEqual(blocked.history[0].findings, before.history[0].findings);
    assert.deepEqual(blocked.history[0].fixes, []);
    assert.equal(blocked.approvalCoverage, null);
    assert.match(blocked.recovery.guidance, /px (active|review) task-42/);
    px([...answer, ...f1, ...f2]);
    const answered = status(px).review;
    assert.equal(answered.phase, 'pending-approval');
    assert.deepEqual(answered.history[0].pushbacks, ['F1: pushed_back: No expansion', 'F2: pushed_back: Shell is required']);
  }));

test('UC-5.3 replaying one approval cannot satisfy the other reviewer’s obligation', () =>
  reviewWorkflow('replay', scenario => {
    const { px } = scenario;
    assert.match(px([...active, '--reviewer', 'codex'], 'fail'), /exhausted/);
    const pending = status(px).review;
    assert.equal(pending.progress.requiredApprovals, 2);
    assert.equal(pending.awaitingApprovals, 1);
    assert.equal(pending.recovery.humanStop, 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
    assert.equal(pending.approvalCoverage, null);
    assert.equal(pending.history[0].decidedRevision, null);
    assert.match(pending.recovery.guidance, /px review task-42/);
    px(resume);
    const saved = approved(scenario, 'claude');
    assert.equal(saved.round, 1);
    assert.equal(saved.progress.requiredApprovals, 2);
    assert.deepEqual(saved.progress.reviewers.map((r: { outcome: string }) => r.outcome), ['approved', 'approved']);
    assert.equal(saved.history[0].decidedRevision, pending.progress.revision);
  }));

test('UC-5.3 a legacy Pi SDK is refused with upgrade guidance before any session opens', () =>
  reviewWorkflow('legacyPi', scenario => {
    const { reached } = installPiPeer(scenario, '0.80.6');
    const output = scenario.px(active, 'fail');
    assert.match(output, /Pi SDK 0\.80\.6 is not supported/);
    assert.match(output, /npm install .*@earendil-works\/pi-coding-agent/);
    assert.equal(fs.existsSync(reached), false, 'the legacy SDK opened a session');
  }));

test('UC-5.3 a prerelease Pi SDK is refused with upgrade guidance before any session opens', () =>
  reviewWorkflow('legacyPi', scenario => {
    const { reached } = installPiPeer(scenario, '1.10.0-rc.1');
    const output = scenario.px(active, 'fail');
    assert.match(output, /Pi SDK 1\.10\.0-rc\.1 is not supported/);
    assert.match(output, /npm install .*@earendil-works\/pi-coding-agent/);
    assert.equal(fs.existsSync(reached), false, 'the prerelease SDK opened a session');
  }));

test('UC-5.3 the Pi SDK version comes from the resolved package, not an exported VERSION that follows PI_PACKAGE_DIR', () =>
  reviewWorkflow('legacyPi', scenario => {
    const { reached } = installPiPeer(scenario, '0.80.6');
    const entry = path.join(path.dirname(scenario.repoRoot), 'pi-peer', 'index.js');
    fs.writeFileSync(entry, fs.readFileSync(entry, 'utf8').replace('export const VERSION = "0.80.6";', 'export const VERSION = "1.10.0";'));
    const output = scenario.px(active, 'fail');
    assert.match(output, /Pi SDK 0\.80\.6 is not supported/);
    assert.equal(fs.existsSync(reached), false, 'a legacy package with a newer exported VERSION opened a session');
  }));

test('UC-5.3 a tool result that crosses the context reserve is compacted before the reviewer answers and the verdict is saved', () =>
  reviewWorkflow('compactedPi', async scenario => {
    const { px, repoRoot, worker } = scenario;
    const input = path.join(path.dirname(repoRoot), 'review-input.txt');
    fs.writeFileSync(input, Array.from({ length: 400 }, (_, index) => 'BIGLINE-' + String(index).padStart(4, '0') + ' filler text for the reviewed change').join('\n'));
    const submit = `node ${shellQuote(worker.entry)} ${approval('custom').join(' ').replace('Greeting verified', '"Greeting verified"')}`;
    const contextWindow = 20000;
    const reserveTokens = 12000;
    const maxTokens = 2000;
    const provider = await startLoopbackPi(scenario, [
      { label: 'read', requires: ['Mode: review.'], forbids: ['BIGLINE-0000', 'compacted into the following summary'],
        reply: { tool: { name: 'read', args: { path: input } } } },
      { label: 'summary', requires: ['context summarization assistant', 'Mode: review.'], forbids: ['compacted into the following summary'],
        reply: { text: '## Goal\nReview a greeting change.' } },
      { label: 'submit', requires: ['compacted into the following summary', 'BIGLINE-0000'], forbids: ['Mode: review.'],
        reply: { tool: { name: 'bash', args: { command: submit } } } },
      { label: 'done', requires: ['Greeting verified'], reply: { text: 'Verdict submitted.' } },
    ], { contextWindow, reserveTokens, keepRecentTokens: 1500, maxTokens });
    try {
      const output = px(active);
      assert.match(output, /Pi SDK 1\.10\.0/);
      assert.match(output, /context compacted/);
      // The verdict ends the review, which may stop the worker before its closing reply.
      const seen = provider.requests();
      assert.ok(seen.length >= 3, 'the provider saw ' + seen.length + ' requests');
      assert.deepEqual(seen.map(request => [request.label, request.mismatch]),
        ['read', 'summary', 'submit', 'done'].slice(0, seen.length).map(label => [label, null]));
      const threshold = contextWindow - reserveTokens;
      assert.ok(seen[0].usage.total_tokens < threshold,
        `initial request used ${seen[0].usage.total_tokens} tokens, threshold ${threshold}`);
      const toolResultTokens = Math.ceil(fs.readFileSync(input, 'utf8').length / 4);
      const projectedTokens = seen[0].usage.prompt_tokens + toolResultTokens;
      assert.ok(projectedTokens > threshold,
        `initial request plus tool result projected ${projectedTokens} tokens, threshold ${threshold}`);
      for (const request of seen.slice(1)) {
        assert.ok(request.usage.prompt_tokens + maxTokens <= contextWindow,
          `${request.label} needs ${request.usage.prompt_tokens + maxTokens} tokens, window ${contextWindow}`);
      }
      const review = approved(scenario, 'custom');
      assert.equal(review.round, 1);
      assert.equal(review.history[0].comment, 'Greeting verified');
    } finally { await provider.stop(); }
  }));

const submitVerdict = (scenario: Scenario) => `node ${shellQuote(scenario.worker.entry)} ${approval('custom').join(' ').replace('Greeting verified', '"Greeting verified"')}`;
const quiet = { contextWindow: 16000, reserveTokens: 2000, keepRecentTokens: 1500 };

test('UC-5.3 a looping Pi reviewer is stopped and leaves a pending verdict (PX-0127.01)', () =>
  reviewWorkflow('loopingPi', async scenario => {
    const count = path.join(path.dirname(scenario.repoRoot), 'grep-executions');
    const command = `echo ran >> ${shellQuote(count)} && grep 'Hello World' hello.sh`;
    const warning = 'with identical arguments 3 times and the result is unchanged';
    const block = 'the first 4 produced identical results';
    const steps: LoopbackStep[] = Array.from({ length: 7 }, (_, index) => ({
      label: `grep-${index + 1}`,
      requires: ['Mode: review.', ...(index >= 3 ? [warning] : []), ...(index >= 5 ? [block] : [])],
      forbids: [...(index < 3 ? [warning] : []), ...(index < 5 ? [block] : [])],
      reply: { tool: { name: 'bash', args: { command } } },
    }));
    for (const label of ['relaunch-1', 'relaunch-2']) {
      steps.push({ label, requires: ['Mode: review.'], forbids: [warning, block], reply: { text: 'APPROVED. The change looks good.' } });
    }
    const options = { ...quiet, contextWindow: 32000, maxTokens: 2000 };
    const provider = await startLoopbackPi(scenario, steps, options);
    try {
      const output = scenario.px(active, 'fail');
      assert.equal(fs.readFileSync(count, 'utf8').trim().split('\n').length, 4, 'real grep executions');
      const seen = provider.requests();
      assert.deepEqual(seen.map(request => [request.label, request.mismatch]), steps.map(step => [step.label, null]));
      for (const request of seen) {
        assert.ok(request.bytes <= 1024 * 1024);
        assert.ok(request.usage.prompt_tokens + options.maxTokens <= options.contextWindow);
      }
      const events = [...output.matchAll(/\{"type":"pi\.loop-guard\.[^\n]+?\}/g)].map(([line]) => JSON.parse(line));
      assert.deepEqual(events.map(event => event.type), ['detected', 'warning', 'block', 'block', 'block', 'abort']
        .map(type => `pi.loop-guard.${type}`));
      assert.ok(events[0].sessionId);
      assert.ok(events.every(event => event.sessionId === events[0].sessionId));
      assert.match(output, /exited without a recorded verdict or consumable review artifacts \(tool-loop-abort\)/);
      const pending = status(scenario.px).review;
      assert.equal(pending.phase, 'reviewing');
      assert.equal(pending.awaitingApprovals, 1);
      assert.equal(pending.history[0].decidedRevision, null);
      assert.equal(pending.approvalCoverage, null);
      assert.equal(pending.recovery.humanStop, 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
      assert.match(pending.recovery.guidance, /px review task-42/);
    } finally { await provider.stop(); }
  }));

test('UC-5.3 a pooled custom reviewer runs on its allocated replica and saves its verdict', () =>
  reviewWorkflow('replicaPi', async scenario => {
    prepareRound(scenario);
    const provider = await startLoopbackPi(scenario, [
      { label: 'submit', requires: ['/replica-a/v1/', '"model":"model"', 'Mode: review.'], reply: { tool: { name: 'bash', args: { command: submitVerdict(scenario) } } } },
      { label: 'done', requires: ['/replica-a/v1/', 'Greeting verified'], reply: { text: 'Verdict submitted.' } },
    ], { ...quiet, replicas: ['replica-a', 'replica-b'] });
    try {
      // The pool is the requesting checkout's declaration; the scripted implementer already ran without it.
      // The pooled reviewer runs on the production Pi launcher, not a scripted port.
      Object.assign(scenario.worker.env, { PARALLIX_TEST_REAL_PI: '1', PARALLIX_CUSTOM_ADMISSION_REPOSITORY: scenario.repoRoot });
      assert.match(scenario.px(resume), /Assigned custom replica replica-a for stub\/custom \(serving model replica-a\/model\)/);
      const seen = provider.requests();
      assert.deepEqual(seen.map(request => [request.label, request.mismatch]), ['submit', 'done'].slice(0, seen.length).map(label => [label, null]));
      assert.ok(seen.length >= 1);
      assert.equal(approved(scenario, 'custom').history[0].comment, 'Greeting verified');
    } finally { await provider.stop(); }
  }, scenario => routeCustomThroughPi(scenario)));

test('UC-5.3 a repair launch resumes the implementer’s stored Pi session', () =>
  reviewWorkflow('resumePi', async scenario => {
    const { px, worker } = scenario;
    const entry = (...args: string[]) => `node ${shellQuote(worker.entry)} ${args.join(' ')}`;
    const repairCommands = [
      entry('checkpoint', 'record', '--name', 'CP-1', '--criterion', '"Print Hello World"', '--evidence', 'hello.sh:1', '--next', '"Review the greeting"'),
      entry('resolve', '--slug', slug, '--actor', 'custom', '--finding', 'F1', '--disputed', '"No expansion"',
        '--finding', 'F2', '--disputed', '"Shell is required"'),
    ];
    const provider = await startLoopbackPi(scenario, [
      { label: 'implement', requires: ['Mode: execute after lock.'], forbids: ['Mode: act-on-review.'], reply: { tool: { name: 'bash', args: { command: [
        "printf 'echo Hello World\\n' > hello.sh",
        entry('checkpoint', 'record', '--name', 'CP-1', '--criterion', '"Print Hello World"', '--evidence', 'hello.sh:1', '--next', '"Review the greeting"'),
        entry('mission', 'mark-complete', '--all')].join(' && ') } } } },
      { label: 'implemented', requires: ['Print Hello World'], reply: { text: 'Implementation recorded.' } },
      { label: 'repair', requires: ['Mode: act-on-review.', 'Implementation recorded.', 'Mode: execute after lock.'],
        reply: { tool: { name: 'bash', args: { command: repairCommands.join(' && ') } } } },
      { label: 'repaired', requires: ['Recorded'], reply: { text: 'Findings answered.' } },
    ], quiet);
    try {
      const output = px([...active, '--reviewer', 'codex']);
      assert.match(output, /Resuming custom session for task-42 \(implementer\)/);
      assert.deepEqual(provider.requests().map(request => [request.label, request.mismatch]),
        ['implement', 'implemented', 'repair', 'repaired'].map(label => [label, null]));
    } finally { await provider.stop(); }
  }, scenario => {
    routeCustomThroughPi(scenario);
    // Launch and save key the repository by origin name here; match the checkout name so both agree.
    runGit(scenario.repoRoot, ['remote', 'add', 'origin', `team/${path.basename(scenario.repoRoot)}.git`]);
  }));

test('UC-5.3 SDK version output does not defeat worker liveness deadlines', () =>
  reviewWorkflow('markerRepairs', async scenario => {
    scenario.px(active, 'fail');
    installPiPeer(scenario, '1.10.0', { stall: true });
    const worktree = scenario.worktreePath(slug);
    const invocation = { command: process.execPath, args: [], options: { env: scenario.worker.env } };
    const run = (previousModelOnly: boolean) => startPiWorker({
      prompt: previousModelOnly ? '' : 'review',
      worktree,
      resume: previousModelOnly,
      sessionId: previousModelOnly ? 'P' : null,
      previousModelOnly,
      model: null,
      teeOptions: {
        stdoutSink: { write() {} }, stderrSink: { write() {} },
        noOutputWatchdog: { maxNoOutputMs: 2000 },
      },
    }, invocation, async () => {}, { command: process.execPath, args: [scenario.worker.entry] });
    const fresh = await run(false);
    const previous = await run(true);
    assert.equal((fresh.error as { code?: string } | null)?.code, 'NO_OUTPUT_TIMEOUT');
    assert.equal((previous.error as { code?: string } | null)?.code, 'NO_OUTPUT_TIMEOUT');
  }));

test('UC-5.3 loopback provider bounds oversized and unexpected requests', () =>
  reviewWorkflow('markerRepairs', async scenario => {
    scenario.px(active, 'fail');
    const provider = await startLoopbackPi(scenario, [
      { label: 'ok', requires: ['ok'], reply: { text: 'done' } },
    ], quiet);
    const send = (body: string | Buffer) => new Promise<number>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: provider.port, path: '/v1/chat/completions', method: 'POST' }, res => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end(body);
    });
    try {
      assert.equal(await send('{"ok":true}'), 200);
      assert.equal(await send(Buffer.alloc(1024 * 1024 + 1)), 413);
      const oversized = provider.requests().at(-1);
      assert.equal(oversized?.oversized, true);
      assert.match(oversized?.mismatch ?? '', /oversized request/);
      for (let index = 0; index < 70; index += 1) { await send('{}'); }
      assert.ok(provider.requests().length <= 64, 'request log exceeded its retained-row bound');
      assert.match(provider.requests().at(-1)?.mismatch ?? '', /unexpected request/);
    } finally { await provider.stop(); }
  }));

test('UC-5.3 loopback provider is cleaned up when post-spawn setup fails', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0124-provider-'));
  const scenario = { repoRoot: path.join(root, 'missing-repo'), worker: { env: {} } } as unknown as Scenario;
  let provider: ChildProcess | undefined;
  try {
    await assert.rejects(startLoopbackPi(scenario, [], {
      ...quiet,
      onSpawn: child => { provider = child; },
    }));
    assert.ok(provider);
    assert.ok(provider.exitCode !== null || provider.signalCode !== null, 'provider is still running after setup failure');
  } finally {
    if (provider && provider.exitCode === null && provider.signalCode === null) { provider.kill('SIGKILL'); }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('UC-5.3 a reviewer stopped by the output-token limit without a verdict is still reported as such', () =>
  reviewWorkflow('lengthPi', async scenario => {
    const provider = await startLoopbackPi(scenario, Array.from({ length: 6 }, (_, index) => (
      { label: 'length-' + index, requires: ['Mode: review.'], reply: { text: 'Partial answer', finish: 'length' as const } })), quiet);
    try {
      const output = scenario.px(active, 'fail');
      assert.match(output, /output-token-limit/);
      assert.ok(provider.requests().length > 0);
      assert.deepEqual(provider.requests().filter(request => request.mismatch), []);
    } finally { await provider.stop(); }
  }));
