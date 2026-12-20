// Layout and registration validation contract for test/lib/test-layout-validation.ts.
// Every case validates a synthetic repository listing, so it proves the rule
// rather than today's inventory; the final case checks the real tree.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { collectLayoutInput, validateTestLayout, type LayoutInput, type LayoutRegistry } from '../../lib/test-layout-validation.js';

const REPO_ROOT = path.join(import.meta.dirname, '..', '..', '..');

const VALID_FILES = [
  'src/domain/mission.ts',
  'test/lib/test-tier-selection.ts',
  'test/run-default-tests.ts',
  'test/bootstrap-parallix-home.ts',
  'test/fixtures/mission-builders.ts',
  'test/repository/file-size-cap.test.ts',
  'test/repository/scripts/release.test.ts',
  'test/repository/scripts/release.cases.ts',
  'test/e2e/lifecycle/mission-lifecycle.test.ts',
  'test/e2e/agents/real-agent-smoke.test.ts',
  'tools/coverage-comparison/bundle-attribution-probe/test/mod.test.ts',
];

const VALID_REGISTRY: LayoutRegistry = {
  workflow: ['e2e/lifecycle/mission-lifecycle.test.ts'],
  live: ['e2e/agents/real-agent-smoke.test.ts'],
};

function input(overrides: Partial<LayoutInput> & { extraFiles?: string[] } = {}): LayoutInput {
  const { extraFiles = [], ...rest } = overrides;
  return {
    repoFiles: [...VALID_FILES, ...extraFiles],
    registry: VALID_REGISTRY,
    cpuBudgetFiles: ['e2e/lifecycle/mission-lifecycle.test.ts'],
    ...rest,
  };
}

function errorsFor(overrides: Parameters<typeof input>[0]): string[] {
  return validateTestLayout(input(overrides));
}

test('a layout with registered journeys and repository suites validates', () => {
  assert.deepEqual(validateTestLayout(input()), []);
});

test('runnable test sources outside the level roots fail with the offending path', () => {
  const errors = errorsFor({ extraFiles: ['test/flat.test.ts', 'test/misc/helper.test.ts', 'test/lib/stray.test.ts', 'src/domain/inline.test.ts', 'test/unit/domain/old.test.ts'] });
  for (const file of ['test/flat.test.ts', 'test/misc/helper.test.ts', 'test/lib/stray.test.ts', 'src/domain/inline.test.ts', 'test/unit/domain/old.test.ts']) {
    assert.ok(errors.some(error => error.startsWith(`${file}:`)), `${file} must be rejected: ${errors.join('\n')}`);
  }
});

test('level roots hold suites and explicitly suffixed support files only', () => {
  const errors = errorsFor({ extraFiles: ['test/repository/helper.ts', 'test/e2e/lifecycle/notes.md'] }).sort();
  assert.equal(errors.length, 2);
  assert.match(errors[0], /^test\/e2e\/lifecycle\/notes\.md: level roots hold/);
  assert.match(errors[1], /^test\/repository\/helper\.ts: level roots hold/);
});

test('an unregistered e2e suite fails instead of vanishing from the run', () => {
  assert.deepEqual(errorsFor({ extraFiles: ['test/e2e/lifecycle/new-journey.test.ts'] }), [
    'e2e/lifecycle/new-journey.test.ts: unregistered e2e suite; register it in WORKFLOW_E2E_TESTS or LIVE_E2E_TESTS',
  ]);
});

test('dangling, duplicate, conflicting, unnormalized and misplaced registrations fail', () => {
  const errors = errorsFor({
    registry: {
      workflow: [...VALID_REGISTRY.workflow, 'e2e/lifecycle/mission-lifecycle.test.ts', 'e2e/lifecycle/renamed.test.ts',
        './e2e/lifecycle/mission-lifecycle.test.ts', 'repository/file-size-cap.test.ts', 'e2e/agents/real-agent-smoke.test.ts'],
      live: VALID_REGISTRY.live,
    },
  });
  assert.ok(errors.includes('e2e/lifecycle/mission-lifecycle.test.ts: registered twice'), errors.join('\n'));
  assert.ok(errors.includes('WORKFLOW_E2E_TESTS: e2e/lifecycle/renamed.test.ts matches no discovered suite'));
  assert.ok(errors.includes('WORKFLOW_E2E_TESTS: ./e2e/lifecycle/mission-lifecycle.test.ts is not a normalized test-root-relative path'));
  assert.ok(errors.includes('WORKFLOW_E2E_TESTS: repository/file-size-cap.test.ts must live below test/e2e/'));
  assert.ok(errors.includes('e2e/agents/real-agent-smoke.test.ts: registered in both WORKFLOW_E2E_TESTS and LIVE_E2E_TESTS'));
});

test('an empty required population fails', () => {
  const errors = errorsFor({
    repoFiles: VALID_FILES.filter(file => !file.startsWith('test/repository/') && file !== 'test/e2e/agents/real-agent-smoke.test.ts'),
    registry: { workflow: VALID_REGISTRY.workflow, live: [] },
  });
  assert.ok(errors.includes('repository: required population is empty'), errors.join('\n'));
  assert.ok(errors.includes('LIVE_E2E_TESTS: required population is empty'));
});

test('per-case CPU limits must name registered journeys', () => {
  assert.deepEqual(errorsFor({ cpuBudgetFiles: ['e2e/lifecycle/mission-lifecycle.test.ts', 'e2e/lifecycle/renamed.test.ts'] }), [
    'test-cpu-budgets.json: e2e/lifecycle/renamed.test.ts is not a registered e2e suite',
  ]);
});

test('the repository tree, registries, and execution policies are consistent', () => {
  assert.deepEqual(validateTestLayout(collectLayoutInput(REPO_ROOT)), []);
});
