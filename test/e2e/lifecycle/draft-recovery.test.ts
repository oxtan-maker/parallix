import test from 'node:test';
import assert from 'node:assert/strict';
import { workflow } from '../../fixtures/workflow-scenario.js';

const command = ['draft', 'task-42', '--agent', 'custom'];

test('UC-5.0 a missing contract goes back to the drafter with the missing commands (TASK-2561)', async () => {
  await workflow('repairContract', ({ px }) => {
    const result = px(command);
    assert.match(result, /attempt 1\/2/);
    assert.match(result, /Next: px active/);
    assert.match(px(['status', 'task-42']), /Mission status: refined/);
  });
});

test('UC-5.0 two empty repairs stop with an actionable refusal and leave the mission in backlog (TASK-2846)', async () => {
  await workflow('incomplete', ({ px }) => {
    const result = px(command, 'fail');
    assert.match(result, /attempt 2\/2/);
    assert.match(result, /px gate add/);
    assert.match(result, /px status task-42/);
    assert.doesNotMatch(result, /Next: px active|Workflow owner exited/);
    const status = px(['status', 'task-42']);
    assert.match(status, /Mission status: backlog/);
    assert.match(status, /Declared gates: none/);
  });
});

test('UC-3.2 failed drafter falls back to the other family on the same mission', async () => {
  await workflow('fallback', ({ px }) => {
    const result = px(command);
    assert.match(result, /custom failed.*Could not draft/);
    assert.match(result, /agent\s+codex/);
    assert.match(result, /Next: px active/);
  });
});

test('UC-3.1 exhausted agents leave a retryable mission and release ownership', async t => {
  await workflow('retry', async ({ px }) => {
    const failure = px(command, 'fail');
    assert.match(failure, /All eligible agents exhausted/);
    assert.match(px(['status', 'task-42']), /Mission status: backlog/);
    await t.test('a fresh invocation resumes the same worktree', () => {
      assert.match(px(command), /Next: px active/);
      assert.match(px(['status', 'task-42']), /Mission status: refined/);
    });
  });
});
