// Pure gate disposition; orchestration stays in the adapter contract suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { integrationGateDisposition } from '../../../src/domain/integration-gate-policy.js';

test('integration gate precedence  are pure (TASK-2668.07)', () => {
  const facts = { skipped: false, required: true, ok: false, cancelled: false } satisfies Partial<NonNullable<Parameters<typeof integrationGateDisposition>[0]>>;
  assert.equal(integrationGateDisposition({ ...facts, skipped: true, ok: true }), 'mandatory-missing');
  assert.equal(integrationGateDisposition({ ...facts, skipped: true, required: false }), 'unconfigured');
  assert.equal(integrationGateDisposition({ ...facts, ok: true, cancelled: true }), 'passed');
  assert.equal(integrationGateDisposition({ ...facts, cancelled: true }), 'cancelled');
  assert.equal(integrationGateDisposition(facts), 'failed');
});
