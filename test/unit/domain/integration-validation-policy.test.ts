/** Pure validation-marker value and commit coverage; real Git/history stays in the existing integration skip suite. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIntegrationValidationMarker, isBookkeepingPath, passingIntegrationReceiptApplies } from '../../../src/domain/integration-validation-policy.js';

test('validation markers keep distinct hooks and only Backlog task records are bookkeeping (TASK-2668.07)', () => {
  const marker = buildIntegrationValidationMarker('mission', 'sha-a', ['unit', 'unit', 'integration']);
  assert.deepEqual(marker.hooks, ['unit', 'integration']);
  assert.throws(() => buildIntegrationValidationMarker('', 'sha', ['unit']));
  assert.throws(() => buildIntegrationValidationMarker('mission', '', ['unit']));
  assert.throws(() => buildIntegrationValidationMarker('mission', 'sha', []));
  for (const path of ['backlog/tasks/task-x.md', 'backlog/completed/task-y.md']) {
    assert.equal(isBookkeepingPath(path), true);
  }
  for (const path of ['src/policy.ts', 'backlog/tasks/nested/task.md', 'backlog/tasks/task.json', 'workflow.config.json']) {
    assert.equal(isBookkeepingPath(path), false);
  }
});

test('a partial run cannot satisfy a smaller plan after a completed rebase (px-0082.08)', () => {
  const unit = { key: 'unit', command: 'npm test' };
  const run = {
    gateRunId: 'partial-run', revision: 'tested', status: 'passed' as const, current: false,
    carried: [{ from: 'tested', to: 'rebased' }],
    configured: [unit, { key: 'build', command: 'npm run build' }],
    gates: [unit], outcomes: [{ ...unit, exitCode: 0 }],
  };
  assert.equal(passingIntegrationReceiptApplies(run, 'rebased', [unit], 'equivalent'), false);
});
