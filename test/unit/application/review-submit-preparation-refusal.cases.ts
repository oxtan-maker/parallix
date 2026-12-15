// PX-0109: the review-submit preparation refusal must reach the executor's
// error capture, so settlement retains the cause instead of the bare exit.
import assert from 'node:assert/strict';
import test from 'node:test';
import { submitForReview } from '../../../src/adapters/review/review-commands.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';

const refusalOptions = {
  executionContext: missionExecutionContext({ missionId: 'task-2439', missionWorktree: '/worktree' }),
  readReviewStateFn: () => null,
  resolveTaskFileFn: () => ({ ok: true as const, taskFile: '/worktree/task.md', matches: [] }),
  getTaskImplementerFn: () => 'codex',
  isReviewProviderEnabledFn: () => true,
};

// A paused rebase publishes its diagnostic through the forwarded error
// channel and returns the same refusal; the invocation error callback must
// see it exactly once.
test('review submit forwards the invocation error channel to preparation (PX-0109)', async () => {
  const captured: string[] = [];
  let preparationOptions: Parameters<NonNullable<NonNullable<Parameters<typeof submitForReview>[2]>["performReviewPreparationFn"]>>[1] | undefined;
  await submitForReview('task-2439', false, {
    ...refusalOptions,
    errorFn: (message: string) => { captured.push(message); },
    exit: () => undefined,
    performReviewPreparationFn: async (_slug, options) => {
      preparationOptions = options;
      options.error?.('Review preparation for task-2439 is waiting for its rebase.');
      return { ok: false as const, error: 'Review preparation for task-2439 is waiting for its rebase.' };
    },
  });
  assert.ok(typeof preparationOptions?.error === 'function', 'the invocation error channel reaches review preparation');
  assert.equal(captured.filter(message => /waiting for its rebase/.test(message)).length, 1,
    'the preparation refusal is published once through the invocation error callback');
});

// A preparation that only returns its refusal (no emission) still has to
// publish it, so the executor capture retains the cause.
test('review submit retains a preparation refusal that is only returned (PX-0109)', async () => {
  const captured: string[] = [];
  await submitForReview('task-2439', false, {
    ...refusalOptions,
    errorFn: (message: string) => { captured.push(message); },
    exit: () => undefined,
    performReviewPreparationFn: async () => ({ ok: false as const, error: 'mission services are not configured. Review preparation fails closed.' }),
  });
  assert.ok(captured.includes('mission services are not configured. Review preparation fails closed.'),
    'a returned-only refusal reaches the invocation error callback');
});