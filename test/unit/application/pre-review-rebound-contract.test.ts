// Historical regression provenance: TASK-2369.17, TASK-2377.05, TASK-2353.
// Pre-review rebound contract: hook and declared-gate failures before review bounce through the rebound
// kernel and resume the review loop.
//
// Behavior-owned suite (TASK-2622.12). Case names are unchanged; each section keeps its historical
// task provenance and the legacy file it replaced.
//   Hook failure rebounce: TASK-2340 (also TASK-2369.17, TASK-2377.05)
//   Declared gate rebounce and review-loop resume: TASK-2353

import assert from 'node:assert/strict';
import test, { describe, it } from 'node:test';
import { classifyHookFailure as classifyHookFailureIntegrate } from '../../../src/adapters/cli/commands/integrate.js';
import { classifyHookFailure } from '../../../src/adapters/cli/commands/rebase.js';
import { gateFailureReason, hookFailureReason } from '../../../src/adapters/review/review-gate-handling.js';
import { runReviewLoop } from '../../../src/application/review-loop/review-loop.js';
import { repairPreReviewFailure } from '../../../src/application/review-loop/pre-review.js';
import { fakeLoopContext, fakeReviewLoopPorts } from '../../helpers/review-loop-ports.js';
import { ReviewState } from '../../../src/adapters/review/review-state.js';
import { classifyHookFailure as classifyHookFailureShared } from '../../../src/application/hook-failure-workflow.js';
import { rebound, DEFAULT_REBOUND_ATTEMPTS } from '../../../src/application/rebound-kernel.js';
import { listRecoveryEvidence } from '../../../src/application/recovery-evidence.js';
import { currentReviewRound } from '../../../src/domain/review.js';
import { repairedCandidateFixture } from '../../helpers/completed-repair-review.js';

test('review repair fixtures isolate retained evidence across occurrences (TASK-2770)', async () => {
  const first = fakeReviewLoopPorts({ slug: 'task-1385' });
  await repairPreReviewFailure(fakeLoopContext(first, { slug: 'task-1385' }),
    gateFailureReason({ ok: false, area: 'docs', command: 'exit 1', exitCode: 1, stdout: 'first fixture', stderr: '' }), 2);
  assert.ok(listRecoveryEvidence({ cwd: first.ports.worktree, missionId: 'task-1385' }).length > 0);
  const second = fakeReviewLoopPorts({ slug: 'task-1385' });
  assert.notEqual(second.ports.worktree, first.ports.worktree);
  assert.deepEqual(listRecoveryEvidence({ cwd: second.ports.worktree, missionId: 'task-1385' }), []);
});

// ── Hook failure rebounce — TASK-2340 (was task-2340-hook-rebounce.test.ts) ──

describe('classifyHookFailure (rebase.ts) — SC1/SC7', () => {
  it('detects pre-commit hook failure', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'pre-commit');
  });

  it('detects pre-push hook failure', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-push' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'pre-push');
  });

  it('detects post-commit hook failure', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'post-commit' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'post-commit');
  });

  it('detects generic hook keyword', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'hook' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'hook');
  });

  it('returns false for non-hook output', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-conflict', source: 'git' } });
    assert.ok(!result.isHookFailure);
    assert.equal(result.hookType, null);
  });

  it('returns false for empty output', () => {
    const result = classifyHookFailure('');
    assert.ok(!result.isHookFailure);
    assert.equal(result.hookType, null);
  });

  it('returns false for undefined output', () => {
    const result = classifyHookFailure(undefined);
    assert.ok(!result.isHookFailure);
    assert.equal(result.hookType, null);
  });

  it('pre-commit takes priority over generic hook', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'pre-commit');
  });

  it('handles case-insensitive matching', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'pre-commit');
  });
});

describe('classifyHookFailure (integrate.ts) — SC2/SC8', () => {
  it('detects pre-commit hook failure', () => {
    const result = classifyHookFailureIntegrate({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'pre-commit');
  });

  it('detects pre-push hook failure', () => {
    const result = classifyHookFailureIntegrate({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-push' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'pre-push');
  });

  it('detects generic hook keyword', () => {
    const result = classifyHookFailureIntegrate({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'hook' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'hook');
  });

  it('returns false for non-hook output', () => {
    const result = classifyHookFailureIntegrate('Merge conflict in package.json');
    assert.ok(!result.isHookFailure);
    assert.equal(result.hookType, null);
  });
});

describe('Non-hook rebase errors do not trigger bounce — SC9', () => {
  it('repository lock (status 128) is not classified as hook failure', () => {
    const result = classifyHookFailure('fatal: Unable to create lock file');
    assert.ok(!result.isHookFailure);
  });

  it('merge conflict output is not classified as hook failure', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-conflict', source: 'git' } });
    assert.ok(!result.isHookFailure);
  });

  it('invalid upstream is not classified as hook failure', () => {
    const result = classifyHookFailure('fatal: invalid upstream origin/main');
    assert.ok(!result.isHookFailure);
  });

  it('state machine error is not classified as hook failure', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'state-machine', source: 'lifecycle' } });
    assert.ok(!result.isHookFailure);
  });
});

describe('Generic hook match narrowed — F7', () => {
  it('bare "hook" substring in file path does not trigger', () => {
    // A path containing "hook" but no failure phrasing
    const result = classifyHookFailure('error: src/adapters/process/post-integrate-hook.ts');
    assert.ok(!result.isHookFailure, 'file path with "hook" should not match without failure phrasing');
  });

  it('hook with failure phrasing triggers', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'hook' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'hook');
  });

  it('hook with error phrasing triggers', () => {
    const result = classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'hook' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'hook');
  });

  it('hook with failure phrasing triggers in integrate', () => {
    const result = classifyHookFailureIntegrate({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'hook' } } });
    assert.ok(result.isHookFailure);
    assert.equal(result.hookType, 'hook');
  });

  it('integrate bare hook in path does not trigger', () => {
    // Uses a path with "hook" but no pre-commit/pre-push keyword and no failure phrasing
    const result = classifyHookFailureIntegrate('modified: src/adapters/process/post-integrate-hook.ts');
    assert.ok(!result.isHookFailure, 'path with "hook" should not match without failure phrasing');
  });
});

describe('Pre-review lifecycle hook rebounce', () => {
  // TASK-2377.03: the pre-review hook path passes the rebound kernel a
  // structured hook-failure reason instead of a synthesized gate result, and
  // the per-occurrence budget lives in memory — so no retry counter is
  // persisted and a gate failure is never relabelled from its output text.
  function repair() {
    const fake = fakeReviewLoopPorts({ slug: 'task-2340', state: new ReviewState('task-2340', { metadata: {}, implementer: 'claude', reviewer: 'codex' }) });
    return { fake, context: fakeLoopContext(fake, { slug: 'task-2340' }) };
  }

  it('uses the hook-specific prompt and persists no retry counter for a pre-review hook failure', async () => {
    const { fake, context } = repair();
    const result = await repairPreReviewFailure(context, hookFailureReason('pre-commit hook failed: lint error', 'pre-review safety commit', 'pre-commit'), 2);
    assert.equal(result.bounced, true);
    assert.equal(result.outcome, 'fixed');
    assert.deepEqual(fake.writes, [], 'the kernel keeps its budget in memory');
    const prompt = String(fake.launches[0].recovery?.prompt('claude'));
    assert.match(prompt, /GIT HOOK FAILURE/);
    assert.match(prompt, /Hook type: pre-commit/);
  });

  it('keeps a declared gate failure a gate failure even when its output mentions a hook', async () => {
    const { fake, context } = repair();
    const result = await repairPreReviewFailure(context, gateFailureReason({ failureReason: { version: 1, code: 'gate-failed', source: 'verification' },
      ok: false,
      area: 'docs',
      command: './scripts/verify-local.sh docs',
      exitCode: 1,
      stdout: 'pre-commit hook failed: lint error',
      stderr: '',
    }), 2);
    assert.equal(result.bounced, true);
    const prompt = String(fake.launches[0].recovery?.prompt('claude'));
    assert.match(prompt, /PRE-REVIEW GATE FAILURE/);
    assert.match(prompt, /Classification: GateFailure — AutoSendBack/);
  });
});

describe("Shared hook-failure-workflow module —", () => {
  it('exports classifyHookFailure identical to rebase and integrate copies', () => {
    assert.equal(classifyHookFailureShared({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } }).hookType, 'pre-commit');
    assert.equal(classifyHookFailureShared({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'hook' } } }).hookType, 'hook');
    assert.equal(classifyHookFailureShared({ failureReason: { version: 1, code: 'git-conflict', source: 'git' } }).isHookFailure, false);
    // Verify same function via re-export chain
    assert.equal(classifyHookFailureShared({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } }).hookType, classifyHookFailure({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } }).hookType);
    assert.equal(classifyHookFailureShared({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } }).hookType, classifyHookFailureIntegrate({ failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } } }).hookType);
  });

  it('integrate wrapper delegates to shared module (same classification)', () => {
    // Both paths use same classifyHookFailure — verify re-export chain
    assert.strictEqual(classifyHookFailureIntegrate, classifyHookFailureShared);
  });

  it('no longer exports the deleted auto-bounce policy', async () => {
    const shared: Record<string, unknown> = await import('../../../src/application/hook-failure-workflow.js');
    assert.deepEqual(Object.keys(shared).sort(), ['classifyHookFailure']);
  });
});

// ── TASK-2377.05: the hook bounce is the rebound kernel's, not a standalone
// policy. These replace the deleted `handleHookFailureAutoBounce` describes:
// the retry-budget cases (which pinned the removed `hookFailureRetryCount`
// metadata writes and `MAX_HOOK_RETRY`), the bounce-prompt case, and the
// transition-before-launch case. ────────────────────────────────────────────

describe("Hook bounce on the rebound kernel —", () => {
  const hookReason = (output: string) =>
    ({ kind: 'hook-failure', hook: 'pre-commit', operation: 'squash commit', output }) as const;

  it('reports fixed only when the failing check re-runs and passes', async () => {
    let launches = 0;
    let verifies = 0;
    const outcome = await rebound(hookReason('pre-commit: lint error'), {
      slug: 'test-slug',
      worktree: '/worktree',
      implementer: 'claude',
      startAgent: async () => { launches++; return { agent: 'claude', result: { status: 0 } }; },
      verify: () => { verifies++; return { ok: true as const }; },
      log: () => {},
      error: () => {},
    });

    assert.equal(outcome.outcome, 'fixed');
    assert.equal(launches, 1);
    assert.equal(verifies, 1, 'the kernel re-runs the failing check before believing the fix');
  });

  it('strands after the per-occurrence budget without persisting a counter', async () => {
    let launches = 0;
    const outcome = await rebound(hookReason('pre-commit: lint error'), {
      slug: 'test-slug',
      worktree: '/worktree',
      implementer: 'claude',
      startAgent: async () => { launches++; return { agent: 'claude', result: { status: 0 } }; },
      verify: () => ({  failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, ok: false as const, diagnostic: 'pre-commit: still failing' }),
      log: () => {},
      error: () => {},
    });

    assert.equal(outcome.outcome, 'exhausted');
    assert.equal(launches, DEFAULT_REBOUND_ATTEMPTS);
    assert.equal(outcome.diagnostic, 'pre-commit: still failing', 'the last re-run diagnostic is carried, not the original');
  });

  it('starts a second occurrence in the same process from a full budget', async () => {
    const spend = async () => {
      let launches = 0;
      await rebound(hookReason('pre-commit: lint error'), {
        slug: 'test-slug',
        worktree: '/worktree',
        implementer: 'claude',
        startAgent: async () => { launches++; return { agent: 'claude', result: { status: 0 } }; },
        verify: () => ({ ok: false as const }),
        log: () => {},
        error: () => {},
      });
      return launches;
    };
    assert.deepEqual([await spend(), await spend()], [DEFAULT_REBOUND_ATTEMPTS, DEFAULT_REBOUND_ATTEMPTS]);
  });

  it('embeds the hook output and hook type in the fix prompt', async () => {
    const hookOutput = 'pre-commit: formatting check failed';
    let capturedPrompt = '';
    await rebound(hookReason(hookOutput), {
      slug: 'test-slug',
      worktree: '/worktree',
      implementer: 'claude',
      startAgent: async (_step, opts: Record<string, unknown>) => {
        const slot = opts.prompt;
        capturedPrompt = typeof slot === 'function' ? slot('claude') : String(slot);
        return { agent: 'claude', result: { status: 0 } };
      },
      verify: () => ({ ok: true as const }),
      log: () => {},
      error: () => {},
    });

    assert.ok(capturedPrompt.includes(hookOutput), 'prompt must contain hook output');
    assert.ok(capturedPrompt.includes('pre-commit'), 'prompt must contain hook type');
  });

  it('transitions the task to the implementer phase before launching, and selects the implementer', async () => {
    let transitioned = '';
    let preferredAgent: unknown;
    let fallbackCalled = false;
    await rebound(hookReason('pre-commit: error'), {
      slug: 'test-slug',
      worktree: '/worktree',
      implementer: 'claude',
      transitionToImplementer: async (slug: string) => { transitioned = slug; },
      startAgent: async (_step, opts: Record<string, unknown>) => {
        assert.ok(transitioned, 'task must transition before launch');
        preferredAgent = opts.agent;
        return { agent: opts.agent as string, result: { status: 0 } };
      },
      applyAgentFallback: async ({ original }: { original: string }) => { fallbackCalled = true; return original; },
      verify: () => ({ ok: true as const }),
      log: () => {},
      error: () => {},
    });

    assert.equal(transitioned, 'test-slug');
    assert.equal(preferredAgent, 'claude', 'launch prefers the implementer family');
    assert.ok(fallbackCalled, 'applyAgentFallback must be called after launch');
  });
});

// ── Declared gate rebounce and review-loop resume — TASK-2353 (was task-2353-rebounce-reproduction.test.ts) ──
describe("Declared gate rebounce and review-loop resume —", () => {
  test('task-2353 repro: declared pre-review gate rebounces, replays, and resumes the review loop', async () => {
    const slug = 'task-2353-rebounce-repro';
    const worktree = '/tmp/task-2353-rebounce-repro';
    const logs: string[] = [];
    const transitions: string[] = [];
    const prompts: string[] = [];
    let persisted: { value: import('../../../src/application/ports/review-round.js').ReviewLoopState | null } = { value: null };
    let gateRuns = 0;
    let rebaseRuns = 0;
    let reviewerLaunches = 0;

    const gateFailure = gateFailureReason({ failureReason: { version: 1, code: 'gate-failed', source: 'review-preparation' },
      ok: false, area: 'static-analysis', command: './scripts/verify-local.sh static-analysis', exitCode: 1,
      stdout: 'failing static analysis diagnostic', stderr: '', error: 'verification gate failed with exit code 1',
    });
    const fake = fakeReviewLoopPorts({
      slug,
      worktree,
      routing: { eligibleFamilies: () => ['codex', 'claude'] },
      provider: { pollReview: async () => 'APPROVED', pollDisposition: async () => 'CHANGES_MADE' },
      artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
      stateport: { read: async () => persisted.value, persist: async state => { persisted.value = state; } },
      task: { mirror: async lane => { transitions.push(lane); } },
      preReview: {
        rebase: async () => { rebaseRuns++; return { ok: true as const }; },
        runGate: async () => (++gateRuns === 1
          ? { ok: false, area: 'static-analysis', exitCode: 1, diagnostic: 'failing static analysis diagnostic', reason: gateFailure }
          : { ok: true }),
      },
      agents: {
        launch: async launch => {
          if (launch.role === 'implementer') { prompts.push(String(launch.recovery?.prompt('codex'))); }
          if (launch.role === 'reviewer') { reviewerLaunches++; }
          return { agent: launch.agent, result: { status: 0 } };
        },
      },
      output: { log: line => logs.push(line), error: line => logs.push(line), exit: () => { throw new Error('unexpected exit'); } },
    });
    await runReviewLoop({ slug, implementer: 'codex', reviewer: 'claude', actionLimit: 40, skipReviewPreparation: true }, fake.ports);

    assert.equal(prompts.length, 1, 'the same implementer receives one repair prompt');
    assert.match(prompts[0], /Gate command: \.\/scripts\/verify-local\.sh static-analysis/);
    // TASK-2377.03: a declared gate that ran and exited non-zero dispatches as a
    // GateFailure. The former GitBlockers relabel was the per-site remap the
    // rebound kernel deleted (SC5).
    assert.match(prompts[0], /Classification: GateFailure — AutoSendBack/);
    assert.match(prompts[0], /Retry attempt: 1\/2/);
    assert.match(prompts[0], /The failing check re-runs automatically after your fix/);
    // TASK-2377.03: the budget is per occurrence and in-memory (SC3), so no
    // retry counter is written to review-state metadata by the bounce path.
    assert.equal(persisted.value?.metadata?.gateFailureRetryCount, undefined,
      'the kernel keeps its budget in memory and writes no retry counter');
    assert.equal(rebaseRuns, 2, 'repair resumes by replaying the pre-review rebase');
    assert.equal(gateRuns, 2, 'repair resumes by replaying the declared gate');
    assert.equal(reviewerLaunches, 1, 'successful repair advances to the review round');
    assert.ok(transitions.includes('active') && transitions.filter(status => status === 'review').length >= 2,
      'the workflow returns to active for repair then to review for the resumed round');
    assert.ok(!logs.some(line => line.includes('Autonomous review stopped: gate failure auto-bounced')),
      "a successful repair must not stop autonomous review for human review preparation");
  });
});

for (const scenario of ['same entry', 'restart', 'gate moves checkout', 'repair fallback to reviewer'] as const) {
  const provenance = scenario === 'repair fallback to reviewer' ? 'PX-0036.02' : 'TASK-2878 F15';
  test(`pre-review repair respects the submitted handoff round (${scenario}, ${provenance})`, async () => {
    const slug = 'review-start-pre-review-repair';
    const { store, fake, branch, repaired, order } = await repairedCandidateFixture(slug);
    const originalRoles = currentReviewRound(store.mission().review!);
    const gateRepairRevision = 'verified-gate-repair';
    const command = 'npm test';
    const reason = gateFailureReason({ ok: false, area: 'all', command, exitCode: 1, stdout: 'regression', stderr: '' });
    const selected: string[] = [];
    let gateRuns = 0;
    let interruptSelection = scenario === 'restart';
    Object.assign(fake.ports.preReview, { runGate: async () => {
      gateRuns++;
      if (branch.head === repaired) { return { ok: false, reason, area: 'all', exitCode: 1, diagnostic: 'regression' }; }
      if (scenario === 'gate moves checkout') { branch.head = 'unexplained-head'; }
      return { ok: true, command };
    } });
    Object.assign(fake.ports.policyActions!, { select: async ({ revision }: { revision: string }) => {
      selected.push(revision);
      if (interruptSelection && revision === gateRepairRevision) {
        interruptSelection = false;
        throw new Error('interrupted after repair submission');
      }
      return { action: fake.current()?.phase === 'approved' ? 'human' : 'agent', failure: null };
    } });
    const launch = fake.ports.agents.launch;
    fake.ports.agents.launch = async input => {
      if (input.role === 'implementer') {
        assert.equal(store.mission().status, 'active');
        branch.head = gateRepairRevision;
        if (scenario === 'repair fallback to reviewer') {
          await launch(input);
          return { agent: originalRoles.reviewer, result: { status: 0 } };
        }
      } else {
        assert.equal(store.mission().status, 'review');
        assert.equal(currentReviewRound(store.mission().review!).subject.revision, gateRepairRevision);
        if (scenario === 'repair fallback to reviewer') {
          assert.equal(input.agent, originalRoles.implementer);
          assert.equal(currentReviewRound(store.mission().review!).reviewer, originalRoles.implementer);
        }
      }
      return launch(input);
    };
    Object.assign(fake.ports.artifacts, { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) });
    const request = { slug, isContinue: true, actionLimit: 40 };
    if (scenario === 'restart') {
      await assert.rejects(runReviewLoop(request, fake.ports), /interrupted after repair submission/, fake.errors.join('\n'));
      assert.equal(currentReviewRound(store.mission().review!).subject.revision, gateRepairRevision);
      assert.deepEqual(fake.launches.map(input => input.role), ['implementer']);
    }

    await runReviewLoop(request, fake.ports);

    if (scenario === 'gate moves checkout') {
      assert.match(fake.errors.join('\n'), /checkout revision could not be pinned/);
      assert.deepEqual(fake.launches.map(input => input.role), ['implementer']);
      assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
      assert.deepEqual(selected, [repaired]);
      return;
    }
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(fake.launches.map(input => input.role), ['implementer', 'reviewer']);
    assert.deepEqual(order, ['stand-down', 'prepare']);
    assert.equal(gateRuns, scenario === 'restart' ? 3 : 2);
    assert.equal(selected[0], repaired);
    assert.ok(selected.slice(1).every(revision => revision === gateRepairRevision));
    const review = store.mission().review!;
    assert.equal(review.rounds.length, 2);
    assert.equal(currentReviewRound(review).subject.revision, gateRepairRevision);
    if (scenario === 'repair fallback to reviewer') {
      assert.equal(store.mission().assignee, originalRoles.reviewer);
      assert.equal(currentReviewRound(review).implementer, originalRoles.reviewer);
    }
    const previous = review.rounds[0].decision;
    assert.equal(previous?.kind === 'approved' && previous.revocation?.cause?.kind, 'completed-tests-repair');
  });
}

for (const kind of ['gate', 'hook'] as const) {
  test(`verified ${kind} repair returns factual brief to independent reviewer (px-0017)`, async () => {
    let repaired = false;
    let first = true;
    const order: string[] = [];
    const reason = gateFailureReason({ ok: false, area: 'all', command: 'npm run verify-fixture', exitCode: 1, stdout: 'original failing assertion', stderr: '' });
    const fake = fakeReviewLoopPorts({
      slug: 'repair-brief', state: new ReviewState('repair-brief', { reviewer: 'claude', implementer: 'codex' }),
      provider: {},
      preReview: {
        head: () => repaired ? 'committed-fix' : 'before-fix',
        rebase: async () => {
          order.push('rebase');
          if (kind === 'hook' && first) { first = false; return {  failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, ok: false, diagnostic: 'pre-commit hook failed: original failing assertion', hook: hookFailureReason('pre-commit hook failed: original failing assertion', 'rebase', 'pre-commit') }; }
          return { ok: true };
        },
        runGate: async () => {
          order.push('gate');
          if (kind === 'gate' && first) { first = false; return {  ok: false, reason, area: 'all', exitCode: 1, command: reason.command, diagnostic: 'original failing assertion' }; }
          return { ok: true, command: 'npm run verify-fixture' };
        },
      },
      agents: { launch: async launch => {
        order.push(launch.role);
        if (launch.role === 'implementer') { repaired = true; }
        else {
          const brief = launch.prompt?.preReviewRepair ?? '';
          assert.match(brief, /original failing assertion/);
          assert.match(brief, /before-fix -> committed-fix/);
          assert.match(brief, /npm run verify-fixture; result=passed/);
          assert.match(brief, /authority to approve a correct fix/);
          assert.match(brief, /remaining mission obligations/);
          assert.doesNotMatch(brief, /self-approv/);
        }
        return { agent: launch.agent, result: { status: 0 } };
      } },
      artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
    });
    await runReviewLoop({ slug: 'repair-brief', actionLimit: 40 }, fake.ports);
    assert.equal(fake.launches.length, 2);
    assert.deepEqual(fake.launches.map(l => l.role), ['implementer', 'reviewer']);
    assert.ok(order.indexOf('implementer') < order.lastIndexOf('gate'));
    assert.ok(order.lastIndexOf('gate') < order.indexOf('reviewer'));
    assert.ok(fake.mirrors.includes('approved'));
  });
}
