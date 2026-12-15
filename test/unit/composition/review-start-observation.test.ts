import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createBoardPolicyPreview, createReviewStartPolicyPorts, createTestsActionPolicyFactory } from '../../../src/composition/review-start-observation.js';
import { DEFAULT_CONFIGURATION } from '../../../src/application/ports/configuration.js';
import type { ReviewStartObservationServices } from '../../../src/composition/review-start-observation.js';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { createPolicyActionPort } from '../../../src/composition/review-policy-actions.js';
import { missionId, type Mission } from '../../../src/domain/mission.js';

test('absent or legacy-off verification policy uses the shipped time policy (TASK-2887.01, TASK-2872.04)', () => {
  for (const configured of [false, true]) {
    const worktree = mkdtemp('review-start-off-');
    if (configured) {
      fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ verificationPolicy: { mode: 'off' } }));
    }
    const services = { db: {}, store: {}, history: {}, lifecycle: {}, repositoryId: 'repository-1' } as unknown as ReviewStartObservationServices;
    const review = createReviewStartPolicyPorts({ missionWorktree: worktree, baseBranch: 'release' },
      'task-2859.09', DEFAULT_CONFIGURATION, services);
    const policy = review.loadPolicy();
    assert.ok(policy.kind === 'artifact');
    assert.equal(policy.artifact.objective, 'time');
    const tests = createTestsActionPolicyFactory(DEFAULT_CONFIGURATION, services)({
      rootDir: worktree, targetBranch: 'release', slug: 'task-2859.10',
    });
    assert.deepEqual(tests.loadPolicy(), policy);
  }
});

test('tests-action policy uses the integration receiving branch and existing writer (TASK-2859.10)', () => {
  const worktree = mkdtemp('tests-action-target-');
  const history = {};
  const services = {
    db: {}, store: {}, history, lifecycle: {}, repositoryId: 'repository-1',
  } as unknown as ReviewStartObservationServices;
  const ports = createTestsActionPolicyFactory(DEFAULT_CONFIGURATION, services)({
    rootDir: worktree, targetBranch: 'release/next', slug: 'task-2859.10',
  });
  assert.equal(ports?.targetBranch, 'release/next');
  assert.equal(ports?.writer, history);
});

test('review-start change identity uses the execution context base branch (TASK-2859.09 review 4202)', () => {
  const worktree = mkdtemp('review-start-target-');
  const services = {
    db: {}, store: {}, history: {}, lifecycle: {}, repositoryId: 'repository-1',
  } as unknown as ReviewStartObservationServices;
  const ports = createReviewStartPolicyPorts({ missionWorktree: worktree, baseBranch: 'release/next' },
    'task-2859.09', DEFAULT_CONFIGURATION, services);
  assert.equal(ports?.targetBranch, 'release/next');
});

test('active policy actions bind selection and rebase state to the review loop (TASK-2859.19, TASK-2859.20, TASK-2874)', async () => {
  const worktree = mkdtemp('policy-actions-');
  const policy = () => ({
    configuration: { artifact: 'policy.json' }, repositoryId: 'repository-1' as never, targetBranch: 'main', operationId: null,
    loadPolicy: () => ({ kind: 'fixed' as const, reason: 'missing' as const }),
    readHistory: async () => ({ ok: true as const, entries: [], record: { passed: [], failed: [] }, tests: 'unobserved' as const }),
    identity: { branchHead: () => null, changeIdentity: () => 'patch-1', onlyBookkeepingSince: () => false },
    writer: { recordReviewStartDecision: async () => true, readReviewEntryPin: async () => null, resolveReviewEntryPin: async () => null, settleReviewStartOutcomes: async () => 0 },
    readOutcomeFacts: async () => ({ review: null, runs: [] }),
  });
  const input = () => ({ slug: 'task-2859.19', executionContext: { missionWorktree: worktree } as never,
    configuration: DEFAULT_CONFIGURATION, policy: policy(), policyFactory: (() => undefined) as never, missionServices: {} as never });
  const port = createPolicyActionPort(input());
  assert.ok(port);
  assert.equal(port.rebaseInProgress(), false);
  assert.equal((await port.select({ missionId: missionId('task-2859.19'), revision: 'abc' })).action, null,
    'an unusable artifact supplies no policy action');
});

test('outcome facts read the stored review and fail loudly when either source is unreadable (TASK-2867.06)', async () => {
  const worktree = mkdtemp('review-outcome-facts-');
  const review = { rounds: [], intervention: null, stageLaunches: [], reviewEvents: [] };
  const portsFor = (loaded: unknown) => createReviewStartPolicyPorts({ missionWorktree: worktree, baseBranch: 'main' },
    'task-2867.06', DEFAULT_CONFIGURATION, { db: {}, store: { load: async () => loaded }, history: {}, lifecycle: {},
      repositoryId: 'repository-1' } as unknown as ReviewStartObservationServices)!;
  const facts = await portsFor({ kind: 'found', mission: { review } }).readOutcomeFacts(missionId('task-2867.06'));
  assert.equal(facts.review, review);
  assert.deepEqual(facts.runs, [], 'a mission with no retained run has an empty run list, read from the run history');
  await assert.rejects(portsFor({ kind: 'missing' }).readOutcomeFacts(missionId('task-2867.06')), /review rounds are unavailable/);
});

test('board policy preview contains an unreadable checkout or policy setup to the affected Mission (TASK-2887.05)', async () => {
  const worktree = mkdtemp('board-preview-failure-');
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ verificationPolicy: { mode: 'active', artifact: 'missing-policy.json' } }));
  const deps = { rootDir: worktree, configuration: DEFAULT_CONFIGURATION, database: {} as never, missionStore: {} as never,
    historyRepo: { appendIdempotent: async () => true } as never, laneEventRepo: {} as never, repositoryId: 'repository-1' as never };
  const mission = { id: missionId('task-board-preview') } as Mission;
  const unreadable = createBoardPolicyPreview(deps, () => null, () => 'head')!;
  assert.match((await unreadable(mission))?.failure?.message ?? '', /checkout head is unreadable/);
  const badSetup = createBoardPolicyPreview(deps, () => worktree, () => 'head')!;
  const selection = await badSetup(mission);
  assert.equal(selection?.action, null, 'a policy setup failure is a typed failure, never a rejection');
  assert.equal(selection?.failure?.kind, 'policy-exception');
});

/** Production sources that can compose the review scheduling port, found by walking src. */
function sourcesComposing(root: string, marker: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const full = path.join(root, entry.name);
    if (entry.isDirectory()) { sourcesComposing(full, marker, found); }
    else if (entry.name.endsWith('.ts') && fs.readFileSync(full, 'utf8').includes(marker)) { found.push(full); }
  }
  return found.sort();
}

test('cli review resume and mission-execute resume bind the one policy scheduling owner (PX-0077)', () => {
  const root = path.resolve(import.meta.dirname, '../../../src');
  const composers = sourcesComposing(root, 'createPolicyActionPort(').map(file => path.relative(root, file));
  assert.deepEqual(composers, [path.join('composition', 'review-persistence.ts'), path.join('composition', 'review-policy-actions.ts')],
    'only the shared composition owner builds the policy scheduling port');
  for (const entry of [path.join('composition', 'cli-lifecycle-commands.ts'), path.join('composition', 'production-capabilities.ts')]) {
    assert.match(fs.readFileSync(path.join(root, entry), 'utf8'), /createPersistentReviewLoopPorts/,
      `${entry} enters review through the shared ports owner`);
  }
  assert.deepEqual(sourcesComposing(root, 'fixedTestsAction'), [], 'composition supplies no separate tests scheduler');
});
