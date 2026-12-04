import { ActivityRecorderFixture } from '../../fixtures/execution-activity.js';
// TASK-2620 AC8: the board keeps showing live work for the whole `px integrate`
// run, including the repair agent and the nested re-review, with the family
// that is actually running; a stop reason appears only when automation cannot
// continue; a review failure surfaces as a failure, not as `ended`.
//
// In-memory operational history only: no agent, no database, no Git.
import test from 'node:test';
import assert from 'node:assert/strict';

import { IntegrateCommandUseCase } from '../../../src/application/integrate-command-use-case.js';
import { ReviewCommandUseCase } from '../../../src/application/review-command-use-case.js';
import { commandInvocation } from '../../../src/composition/command-invocation.js';
import {
  parseExecutionActivityEntry,
  publishedAgentLaunch,
  type NestedWorkPublisher,
} from '../../../src/application/recording/execution-activity-recorder.js';
import type { OperationalHistoryEntry } from '../../../src/application/ports/operation-history.js';
import type { ReviewWorkflowContext } from '../../../src/application/ports/review-workflow.js';
import { missionId } from '../../../src/domain/mission.js';
import { projectExecutionActivity } from '../../../src/domain/execution-activity.js';
import { configureMissionWriteAuthorization } from '../../../src/application/ports/mission-write-authorization.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';

const SLUG = 'task-2620';

function recorder() {
  const appended: OperationalHistoryEntry[] = [];
  let id = 0;
  const port = new ActivityRecorderFixture({
    async findAll() { return appended; },
    async findByType(type: string) { return appended.filter((entry) => entry.eventType === type); },
    async append(entry: OperationalHistoryEntry) { appended.push({ ...entry, id: ++id } as OperationalHistoryEntry); },
    async clear() { appended.length = 0; },
  }, { processId: 4242 });
  /** What the board would show right now. */
  const board = () => projectExecutionActivity(port.activity.snapshots(), {
    nowMs: Date.now(), ttlMs: 60_000, isProcessAlive: () => true,
  }).get(missionId(SLUG)) ?? null;
  return { port, board, appended };
}

test('inherited child completion cannot settle parent activity (TASK-2822)', async t => {
  t.after(() => configureMissionWriteAuthorization(null));
  const { port, board } = recorder();
  const parent = { missionId: missionId(SLUG), operationId: 'parent', phase: 'review' as const, summary: 'parent review' };
  await port.running(parent);
  configureMissionWriteAuthorization({ operationId: 'parent', inherited: true, assert: async () => {} });
  await port.running({ ...parent, operationId: 'child', summary: 'recording verdict' });
  await port.ended({ ...parent, operationId: 'child', summary: 'verdict recorded' });
  assert.equal(board()?.currentWork?.summary, 'parent review');
});

function reviewWorkflow(onContinue: (_context: ReviewWorkflowContext) => Promise<void>) {
  const unused = () => { throw new Error('Unexpected review workflow operation'); };
  return {
    verify: unused, submit: unused, push: unused, comment: unused, readComments: unused, submitReview: unused, close: unused, status: unused, reconcileReview: unused,
    async preflight(args: string[], options: Record<string, unknown> = {}) { return { kind: 'mutation' as const, executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: '/worktree' }), slug: SLUG, args, options }; },
    enter: onContinue,
  };
}

test('integration, its repair agent and its nested re-review keep the mission live with the running family', async () => {
  const { port, board, appended } = recorder();
  const seen: Array<{ phase: string | undefined; agent: string | null | undefined } | null> = [];
  const snapshot = () => { const work = board()?.currentWork ?? null; seen.push(work ? { phase: work.phase, agent: work.agent } : null); };

  const review = new ReviewCommandUseCase(reviewWorkflow(async (context) => {
    snapshot();
    await (context.options.onAgentLaunched as (_a: string, _p: string) => Promise<void>)('codex', 'review');
    snapshot();
  }), port);

  const integrate = new IntegrateCommandUseCase({
    async execute(_args: string[], options: Record<string, unknown>) {
      snapshot();
      const nested = options.nestedWork as NestedWorkPublisher;
      const launch = publishedAgentLaunch(async (_step, launchOptions) => {
        snapshot();
        await (launchOptions.onLaunch as (_info: { agent: string }) => Promise<void>)({ agent: 'custom' });
        snapshot();
        return { agent: 'custom', result: { status: 0 } };
      }, nested, 'execute', (agent) => `integration repair: implementer ${agent}`, 'repair');
      await launch('act-on-review', { agent: 'claude' });
      snapshot();
      await review.execute([SLUG], { nestedWork: nested });
      snapshot();
      return 0;
    },
  }, port);

  await integrate.execute([SLUG]);

  assert.deepEqual(seen, [
    { phase: 'integrate', agent: null },
    { phase: 'execute', agent: 'claude' },
    { phase: 'execute', agent: 'custom' },
    { phase: 'integrate', agent: null },
    { phase: 'review', agent: null },
    { phase: 'review', agent: 'codex' },
    { phase: 'integrate', agent: null },
  ], 'no gap in live work from integrate start to integrate end, and the actual family is shown');
  assert.equal(board()?.currentWork ?? null, null, 'a finished integrate ends its live work');
  assert.equal(board()?.blockingReason ?? null, null, 'a clean stop in the integration lane shows no stop reason');
  assert.ok(appended.some(entry => parseExecutionActivityEntry(entry)?.purpose === 'repair'),
    'repair purpose survives publication without parsing the display summary');
});

test('an integrate that cannot continue shows why, not a silent end', async () => {
  const { port, board } = recorder();
  const integrate = new IntegrateCommandUseCase({
    async execute() { throw new Error('Integration gate unit still fails after 2 repair(s)'); },
  }, port);
  await assert.rejects(integrate.execute([SLUG]));
  assert.equal(board()?.blockingReason, 'Integration gate unit still fails after 2 repair(s)');
});

test('a nested review failure makes its specific blocker available to the integration owner (PX-0068.05)', async () => {
  const { port, board } = recorder();
  const blocker = 'Review entry blocked: the approved revision has no retained test result.';
  const review = new ReviewCommandUseCase(reviewWorkflow(async context => {
    await (context.options.onAutonomousStop as (_reason: string) => Promise<void>)(blocker);
    (context.options.exit as (_code: number) => never)(1);
  }), port);
  const integrate = new IntegrateCommandUseCase({
    async execute(_args, options) {
      const status = await commandInvocation(exit => review.execute([SLUG], { exit, nestedWork: options?.nestedWork }));
      if (status !== 0) { throw new Error(`Review verification for ${SLUG} exited with status ${status}.`); }
      assert.fail('blocked review cannot proceed to landing');
    },
  }, port);
  await assert.rejects(integrate.execute([SLUG]), new Error(blocker));
  assert.equal(board()?.blockingReason, blocker);
  assert.equal(board()?.currentWork, null);
});

test('a review whose injected exit reports failure is published as blocked, not ended', async () => {
  const { port, board } = recorder();
  const review = new ReviewCommandUseCase(reviewWorkflow(async (context) => {
    (context.options.exit as (_code: number) => void)(1);
  }), port);
  await review.execute([SLUG], { exit: () => {} });
  assert.match(board()?.blockingReason ?? '', /px review task-2620 exited with status 1/);
});

test('a failed review exit keeps the specific autonomous blocker (PX-0095.11)', async () => {
  const { port, board } = recorder();
  const blocker = 'Review entry blocked: action limit 47 reached. Operator recovery: px review task-2620.';
  const review = new ReviewCommandUseCase(reviewWorkflow(async context => {
    await (context.options.onAutonomousStop as (_reason: string) => Promise<void>)(blocker);
    (context.options.exit as (_code: number) => void)(1);
  }), port);
  await review.execute([SLUG], { exit: () => {} });
  assert.equal(board()?.blockingReason, blocker);
});

test('exhausted reviewer recovery returns a blocked outcome instead of completing the command (PX-0095.11)', async () => {
  const { port, board } = recorder();
  const review = new ReviewCommandUseCase(reviewWorkflow(async context => {
    await (context.options.onAutonomousStop as (_reason: string) => Promise<void>)('REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
  }), port);
  await assert.rejects(review.execute([SLUG]), /REVIEWER_ARTIFACT_RETRY_EXHAUSTED/);
  assert.equal(board()?.blockingReason, 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
});

test('direct operator review exhausts its action allowance without reporting completion (PX-0078.02)', async () => {
  const { port, board } = recorder();
  const blocker = 'action limit 59 reached';
  const review = new ReviewCommandUseCase(reviewWorkflow(async context => {
    assert.equal(context.options.operatorInvocation, true);
    await (context.options.onAutonomousStop as (_reason: string) => Promise<void>)(blocker);
  }), port);

  await assert.rejects(review.execute([SLUG], { operatorInvocation: true }), new Error(blocker));
  assert.equal(board()?.blockingReason, blocker);
});

for (const status of [0, 23]) {
  test(`terminating review exit ${status} publishes its outcome and preserves owner termination (TASK-2696)`, async () => {
    const { port, board } = recorder();
    const stopped = Object.freeze({});
    const review = new ReviewCommandUseCase(reviewWorkflow(async context => {
      (context.options.exit as (_code: number) => never)(status);
      return assert.fail('exit must terminate workflow execution');
    }), port);
    await assert.rejects(review.execute([SLUG], { exit: () => { throw stopped; } }), error => error === stopped);
    assert.equal(board()?.currentWork ?? null, null);
    assert.equal(board()?.blockingReason ?? null, status === 0 ? null : `px review ${SLUG} exited with status ${status}`);
  });
}
