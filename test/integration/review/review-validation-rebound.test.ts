

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedGit } from '../../fixtures/git-repository.js';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
const runDeclaredGatesModule = mockModule<typeof import('../../../src/adapters/cli/commands/review-preparation.js')>('../../../src/adapters/cli/commands/review-preparation.js', import.meta.url);
const reviewCommandsModule = mockModule<typeof import('../../../src/adapters/review/review-commands.js')>('../../../src/adapters/review/review-commands.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
const { runDeclaredGates } = runDeclaredGatesModule;
const { submitForReview } = reviewCommandsModule;
const { mock } = test;
import { createReviewLoopPorts } from '../../../src/adapters/review/review-loop.js';
import { runReviewLoop } from '../../../src/application/review-loop/review-loop.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { fakeReviewLoopPorts } from '../../helpers/review-loop-ports.js';
import { ReviewPreparationFacts } from '../../../src/application/ports/review-round.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { DeclaredGateRunner } from '../../../src/application/review-preparation-declared-gates.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { currentReviewRound, ConfiguredReviewerEligibility } from '../../../src/domain/review.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../fixtures/mission-builders.js';

// Reproduction tests for task-2234 (push-to-reviewer autobounce).
//
// When a reviewer-push attempt fails because a declared verification gate
// is invalid (explanatory dash suffix such as "true — some description"),
// the mission should auto-bounce back to the repairable workflow state
// rather than stranding as a terminal failure.
//
// The auto-bounce lives in the performReviewPreparation failure path and its callers
// (submitForReview, review-loop self-heal), not in pushRound's createPr path.

// ============================================================================
// CP-1: Strict dash-suffix rejection (behavioral, unchanged from round 1)
// ============================================================================

test('task-2234 repro: runDeclaredGates rejects explanatory em-dash suffix before execution', async () => {
  const missionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-2234-gates-dash-'));
  const rootDir = missionDir;

  fs.writeFileSync(
    path.join(missionDir, 'MISSION.md'),
    '# Mission\n\n## Gates\n\n- [ ] true — some description\n'
  );

  try {
    const result = await runDeclaredGates(missionDir, rootDir, {
      log: () => {},
      error: () => {}
    });

    assert.equal(result.ok, false, 'gate with em-dash suffix must be rejected');
    assert.equal(result.reason, 'validation-failed', 'rejection reason must be validation-failed');
    assert.ok(
      result.error && /exact.*runnable.*command/i.test(result.error),
      'error message must explain that gate declaration must be an exact runnable command'
    );
  } finally {
    fs.rmSync(missionDir, { recursive: true, force: true });
  }
});

test('task-2234 repro: runDeclaredGates rejects explanatory en-dash and double-dash suffixes', async () => {
  for (const gateText of ['true – brief note', 'true -– legacy note']) {
    const missionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-2234-gates-dash-'));
    const rootDir = missionDir;

    fs.writeFileSync(
      path.join(missionDir, 'MISSION.md'),
      `# Mission\n\n## Gates\n\n- [ ] ${gateText}\n`
    );

    try {
      const result = await runDeclaredGates(missionDir, rootDir, {
        log: () => {},
        error: () => {}
      });

      assert.equal(result.ok, false, `gate "${gateText}" must be rejected`);
      assert.equal(result.reason, 'validation-failed', `reason for "${gateText}"`);
    } finally {
      fs.rmSync(missionDir, { recursive: true, force: true });
    }
  }
});

// ============================================================================
// CP-2: Auto-bounce behavior (behavioral via the application review loop)
// ============================================================================

async function withTempGitRepo(fn: (_arg0: string) => void | Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-2234-rebound-'));
  try {
    seedGit(root, [['init', '-b', 'master'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      'commit', '--allow-empty', '-m', 'initial']]);
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

// The self-heal handoff (and its auto-bounce) only runs when a review
// provider is enabled and reachable and no open PR exists for the mission
// branch, so the harness binds a reachable provider with no PR. Every test
// asserts on `logs`/`errors` that the self-heal path actually executed, so
// these tests cannot pass by skipping the code under test.
function baseLoopHarness(root: string, reviewPreparation: ReviewPreparationFacts|PromiseLike<ReviewPreparationFacts|null|undefined>|null|undefined, overrides: Record<string, unknown> = {}) {
  const transitions: { slug: string; status: "review" | "active"; }[] = [];
  const fake = fakeReviewLoopPorts({
    slug: 'task-2234',
    worktree: root,
    routing: { eligibleFamilies: () => ['codex', 'claude'] },
    provider: { openPullRequest: () => null },
    reviewPreparation: { reviewPreparation: async () => reviewPreparation },
    task: { mirror: async lane => { transitions.push({ slug: 'task-2234', status: lane }); } },
    ...overrides,
  });
  const run = () => runReviewLoop({ slug: 'task-2234', implementer: 'claude', reviewer: 'codex' }, fake.ports);
  return { fake, run, transitions, logs: fake.logs, errors: fake.errors, exitCodes: fake.exits };
}

function assertSelfHealAttempted(logs: string[]) {
  assert.ok(
    logs.some((m: string) => /attempting automatic review preparation/.test(m)),
    "test harness must reach the self-heal review preparation path (guards against vacuous pass)"
  );
}

test("task-2234 repro: review-loop self-heal auto-bounces to active on validation-failed review preparation", async () => {
  await withTempGitRepo(async (root) => {
    const { run, logs, exitCodes, transitions, fake } = baseLoopHarness(root, {
      ok: false,
      reason: 'validation-failed',
      error: "Declared gate \"true — some description\" failed for task-2234: Gate declaration must contain an exact runnable command only. Blocking review preparation — task remains in active."
    });
    await run();
    const writtenStates = fake.writes.map(state => ({ slug: 'task-2234', state }));

    assertSelfHealAttempted(logs);
    assert.deepEqual(
      transitions,
      [{ slug: 'task-2234', status: 'active' }],
      'self-heal must transition exactly this task to active on validation-failed'
    );
    // `fake.writes` is `Record<string, unknown>[]`, so metadata is unknown until
    // cast; narrow on a literal comparison so the shape resolves without strict mode.
    const metadataOf = (entry: { state: Record<string, unknown> }) => entry.state.metadata as Record<string, unknown> | undefined;
    const bounced = writtenStates.find(
      s => s.slug === 'task-2234' && metadataOf(s)
        && metadataOf(s)?.gateFailureReason === 'validation-failed'
    );
    assert.ok(bounced, 'self-heal must persist gateFailureReason in review-state metadata');
    assert.match(
      String(metadataOf(bounced)!.gateFailureError),
      /true — some description/,
      'persisted gateFailureError must retain the invalid gate text for the follow-up action'
    );
    assert.ok(
      logs.some(m => /Auto-bounced task-2234 to active/.test(m)),
      'self-heal must surface the auto-bounce and repair guidance in output'
    );
    assert.deepEqual(exitCodes, [1], 'loop must stop after bouncing (no reviewer launch)');
    assert.deepEqual(fake.launches, []);
  });
});

test('task-2234 repro: review-loop self-heal fails closed when validation-failure state cannot commit', async () => {
  await withTempGitRepo(async (root) => {
    // The real review-state mechanism reports the write that did not commit.
    const bound = createReviewLoopPorts('task-2234', { executionContext: missionExecutionContext({ missionId: 'task-2234', missionWorktree: root }) }, {
      log: () => {}, error: () => {},
      readReviewState: () => null,
      writeReviewState: (async () => ({ outcome: 'write-failed' as const, stage: 'write', diagnostic: 'simulated database write failure' })),
    });
    const { run, logs, exitCodes } = baseLoopHarness(root, { ok: false, reason: 'validation-failed', error: 'Declared gate is invalid' }, { stateport: bound.state });

    await assert.rejects(
      run,
      /Review-state persistence failed for mission task-2234, phase reviewing, round 1, stage write: simulated database write failure/
    );
    assertSelfHealAttempted(logs);
    assert.deepEqual(exitCodes, [], 'fail-closed persistence must stop before the explicit error exit');
  });
});

test('task-2234 repro: review-loop self-heal does NOT bounce on gate-failed (execution failure)', async () => {
  await withTempGitRepo(async (root) => {
    const { run, logs, errors, exitCodes, transitions, fake } = baseLoopHarness(root, {
      ok: false,
      reason: 'gate-failed',
      error: "Declared gate \"./scripts/verify-local.sh all\" failed for task-2234: Gate exited with status 1. Blocking review preparation — task remains in active."
    });
    await run();

    assertSelfHealAttempted(logs);
    // The self-heal only bounces for validation-failed, not gate-failed:
    // the task stays in review and the loop exits with manual guidance.
    assert.deepEqual(
      transitions,
      [],
      'gate-failed (execution failure) must NOT trigger any task transition'
    );
    assert.ok(
      errors.some(m => /ReviewPreparation failed.*Gate exited with status 1/.test(m)),
      "gate-failed must report the failed review preparation"
    );
    assert.ok(
      errors.some(m => /Run: px review task-2234 after resolving the error/.test(m)),
      'gate-failed must fall through to the manual-guidance failure path'
    );
    assert.deepEqual(exitCodes, [1], 'loop must exit non-zero without bouncing');
    assert.deepEqual(fake.launches, []);
  });
});

test('task-2234 repro: infra/auth errors do NOT bounce (mission risk: narrow classification boundary)', async () => {
  await withTempGitRepo(async (root) => {
    const { run, logs, errors, exitCodes, transitions } = baseLoopHarness(root, {
      ok: false,
      error: 'Forgejo authentication failed: token expired'
    });
    await run();

    assertSelfHealAttempted(logs);
    assert.deepEqual(
      transitions,
      [],
      'infra/auth errors must NOT trigger auto-bounce (mission risk: broad failure matching)'
    );
    assert.ok(
      errors.some(m => /Forgejo authentication failed: token expired/.test(m)),
      'the original infra error must be surfaced in the failure guidance'
    );
    assert.deepEqual(exitCodes, [1], 'loop must exit non-zero without bouncing');
  });
});

// ============================================================================
// CP-2: Auto-bounce in submitForReview (px review --submit path)
// ============================================================================

function submitHarness(root: string, initialCommand: string) {
  const slug = 'task-2234';
  const taskFile = path.join(root, 'task.md');
  fs.writeFileSync(taskFile, '# task');
  const transitions: { slug: string; status: string }[] = [];
  const logs: string[] = [];
  const exitCodes: number[] = [];
  const gateResults: Awaited<ReturnType<typeof runDeclaredGates>>[] = [];
  const executions: string[][] = [];
  const initialReview = pendingReview(slug);
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review: initialReview,
    assignee: agentFamily('codex'), reviewPreparationPending: true }));
  const lifecycle = new MissionLifecycleService(store);
  const reviewerEligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('claude')], strategy: 'random' });
  let command = initialCommand;
  let gateExit = 0;
  const gates = new DeclaredGateRunner({
    ...runDeclaredGatesModule.createReviewPreparationPorts(),
    declaredGateExecution: { run: async commands => {
      executions.push(commands);
      return { ok: gateExit === 0, gate: commands[0], exitCode: gateExit };
    } },
  });
  const options: NonNullable<Parameters<typeof submitForReview>[2]> = {
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: root }),
    missionStore: store,
    lifecycleService: lifecycle,
    readReviewStateFn: () => null,
    resolveTaskFileFn: () => ({ matches: [],  ok: true as const, taskFile }),
    getTaskImplementerFn: () => 'codex',
    isReviewProviderEnabledFn: () => false,
    performReviewPreparationFn: async () => {
      const result = await gates.runDeclaredGates(root, root, { recordedGates: [command], log: message => logs.push(message) });
      gateResults.push(result);
      if (!result.ok) { return result; }
      const round = currentReviewRound(initialReview);
      const submission = await lifecycle.transition({
        operationId: 'fixture-review-submission', missionId: store.mission().id, capabilities: new Set(['mission:transition']),
        command: { type: 'submit-for-review', gatesPassed: true, review: initialReview,
          preparedRevision: round.subject.revision, reviewerEligibility },
        actor: round.reviewer, occurredAt: '2026-08-04T11:00:00Z',
      });
      assert.equal(submission.status, 'completed', submission.error?.message ?? 'verified review submission');
      return { ok: true };
    },
    transitionTaskFn: async (slug, status) => { transitions.push({ slug, status }); return true; },
    log: (m) => logs.push(m),
    exit: (c) => { exitCodes.push(c); },
  };
  const submit = () => submitForReview(slug, false, options);
  const assertReview = async (status: 'active' | 'review', preparationPending: boolean) => {
    const { mission } = await store.load();
    assert.equal(mission.status, status);
    assert.deepEqual(mission.review, initialReview);
    assert.equal(currentReviewRound(mission.review!).decision, null);
    assert.equal(Boolean(mission.reviewPreparationPending), preparationPending);
  };
  return { submit, transitions, logs, exitCodes, gateResults, assertReview, executions, events: store.events,
    correctDeclaration: (corrected: string) => { command = corrected; },
    setGateExit: (code: number) => { gateExit = code; } };
}

test('task-2234 repro: submitForReview rebounds a rejected declaration and resumes after correction', async () => {
  await withTempGitRepo(async (root) => {
    const fixture = submitHarness(root, 'true — some description');
    const { transitions, logs, exitCodes, gateResults, events, executions } = fixture;
    await fixture.submit();

    assert.equal(gateResults[0].reason, 'validation-failed');
    assert.deepEqual(executions, [], 'the invalid command never starts');
    await fixture.assertReview('active', true);
    assert.deepEqual(
      transitions,
      [{ slug: 'task-2234', status: 'active' }],
      'submitForReview must transition the task to active on validation-failed'
    );
    assert.ok(
      logs.some(m => /Auto-bounced task-2234 to active/.test(m)),
      'submitForReview must surface the auto-bounce and repair guidance'
    );
    assert.deepEqual(exitCodes, [1], "submitForReview must still report the failed review preparation");
    assert.deepEqual(events.map(event => [event.from, event.to, event.trigger, event.returnIdentity?.stage]), [
      ['review', 'active', 'rebound-to-active', 'declared-gates'],
    ]);

    fixture.correctDeclaration('true');
    await fixture.submit();
    assert.equal(gateResults[1].reason, 'all-gates-passed');
    await fixture.assertReview('review', false);
    assert.deepEqual(executions, [['true']]);
    assert.deepEqual(exitCodes, [1]);
    assert.deepEqual(events.map(event => [event.from, event.to, event.trigger]), [
      ['review', 'active', 'rebound-to-active'], ['active', 'review', 'submit-for-review'],
    ]);
  });
});

test('task-2234 repro: submitForReview preserves the review on gate execution failure and retries the same command', async () => {
  await withTempGitRepo(async (root) => {
    const command = 'test -f gate-ready';
    const fixture = submitHarness(root, command);
    const { transitions, exitCodes, gateResults, events, executions } = fixture;
    fixture.setGateExit(1);
    await fixture.submit();

    const failed = gateResults[0];
    assert.equal(failed.reason, 'gate-failed');
    assert.ok(!failed.ok && 'exitCode' in failed);
    assert.equal(failed.exitCode, 1);
    assert.equal(failed.gate, command);
    await fixture.assertReview('review', true);
    assert.deepEqual(executions, [[command]]);
    assert.deepEqual(events, []);
    assert.deepEqual(
      transitions,
      [],
      'gate-failed (execution failure) must NOT trigger auto-bounce in submitForReview'
    );
    assert.deepEqual(exitCodes, [1], 'submitForReview must exit non-zero without bouncing');

    fixture.setGateExit(0);
    await fixture.submit();
    assert.equal(gateResults[1].reason, 'all-gates-passed');
    await fixture.assertReview('review', false);
    assert.deepEqual(executions, [[command], [command]]);
    assert.deepEqual(exitCodes, [1]);
    assert.deepEqual(events, []);
    assert.deepEqual(transitions, []);
  });
});
