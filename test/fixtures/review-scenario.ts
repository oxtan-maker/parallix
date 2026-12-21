import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteOperationalHistoryRepository } from '../../src/adapters/sqlite/operational-history-repository.js';
import { OperationalHistoryService } from '../../src/application/services/operational-history-service.js';
import { missionId } from '../../src/domain/mission.js';
import { checkWorkflowDatabasePath } from './workflow-database.js';
import { configureAgents } from './active-scenario.js';
import { seedRefinedMission } from './active-refined.js';
import { author } from './workflow-goldens.js';
import { runGit } from './e2e-lifecycle-fixture.js';
import { reviewGoldens, slug } from './review-goldens.js';
import { scriptedWorkflow, type Scenario } from './workflow-scenario.js';

export function reviewWorkflow(script: keyof typeof reviewGoldens, exercise: (scenario: Scenario) => void | Promise<void>,
  // Runs before the Mission worktree exists, so repository configuration reaches it.
  configure?: (scenario: Scenario) => void | Promise<void>) {
  return scriptedWorkflow(script, reviewGoldens[script], async scenario => {
    scenario.worker.env.PARALLIX_TEST_SCOPE_PROCESS_TABLE = '1';
    scenario.worker.env.PARALLIX_TEST_GIT_READ_ROOTS = JSON.stringify([scenario.repoRoot, scenario.worktreePath(slug)]);
    if (script !== 'prepare') {
      const reviewers = ['noVerdict', 'legacyPi', 'compactedPi', 'replicaPi', 'lengthPi'].includes(script) ? ['custom'] : ['codex', 'custom'];
      if (['colliding', 'splitDecision', 'replay'].includes(script)) { reviewers.push('claude'); }
      configureAgents(scenario.repoRoot, ['custom'], reviewers);
      await configure?.(scenario);
      await seedRefinedMission(scenario, slug, author);
    }
    await exercise(scenario);
  }, { reusableVerification: true, timeoutMs: 60000 });
}

export const draft = ['draft', slug, '--agent', 'custom'];
export const active = ['active', slug, '--implementer', 'custom'];
export const resume = ['review', slug];

// Reproduce a lifetime action count beyond the default 40 without launching
// dozens of agents. Leave the live round, human stop and owner state intact.
export async function exhaustReviewActions({ repoRoot, stateHome }: Scenario, revision: string) {
  const file = path.join(stateHome, 'parallix.db');
  checkWorkflowDatabasePath(stateHome, file);
  const db = new SqliteDatabaseAdapter();
  try {
    await db.open({ path: file });
    const history = new OperationalHistoryService(new SqliteOperationalHistoryRepository(db));
    const repositoryId = resolveCanonicalRepositoryId(repoRoot);
    const used = await history.countReviewActions(slug, repositoryId);
    for (let count = used; count < 46; count++) {
      await history.recordReviewAction({ repositoryId, missionId: missionId(slug), changeIdentity: revision,
        action: 'agent', correlation: 'prior-action-' + count, configuredLimit: 40 });
    }
  } finally { await db.close(); }
}

export function status(px: Scenario['px'], evidence = 'hello.sh:1') {
  const snapshot = JSON.parse(px(['status', slug, '--json']));
  assert.equal(snapshot.slug, slug);
  assert.deepEqual(snapshot.latestCheckpoint.goalCheck, [{ criterion: 'Print Hello World', criterionId: 'sc-1', evidence }]);
  return snapshot;
}

export function approved({ px, worktreePath }: Scenario, reviewer = 'codex', snapshot = status(px)) {
  const { review } = snapshot;
  // The final backlog transition is a separate commit after the verdict.
  const tree = worktreePath(slug);
  const revision = runGit(tree, ['rev-parse', 'HEAD^']);
  assert.equal(review.phase, 'approved');
  assert.equal(review.disposition, 'APPROVED');
  assert.equal(review.awaitingApprovals, 0);
  assert.equal(review.progress.revision, revision);
  assert.deepEqual(review.approvalCoverage, { kind: 'covers', round: review.round, approvedRevision: revision });
  assert.equal(review.history.length, review.round);
  const last = review.history.at(-1);
  assert.equal(last.implementer, 'custom');
  assert.equal(last.reviewer, reviewer);
  assert.equal(last.decidedRevision, revision);
  assert.equal(last.disposition, 'APPROVED');
  assert.deepEqual(review.publicationGaps, []);
  return review;
}

// Simulate a terminal failure after recording complete evidence. Preserve the
// agent's actual edits and use the public preparation command to open a round
// without asking the autonomous loop to run through it.
export function prepareRound({ px, worktreePath }: Scenario) {
  assert.match(px(active, 'fail'), /All eligible agents exhausted for step "active"/);
  const tree = worktreePath(slug);
  runGit(tree, ['add', 'hello.sh']);
  runGit(tree, ['commit', '-m', 'Preserve completed implementation']);
  const revision = runGit(tree, ['rev-parse', 'HEAD']);
  assert.match(px([...resume, '--submit']), /Recorded checkpoint evidence verified/);
  return { tree, revision };
}

export function asReviewer({ worker, px }: Scenario, args: string[], expected: 'ok' | 'fail' = 'ok', agent = 'codex') {
  const prior = worker.env;
  worker.env = { ...prior, FORGEJO_USER: agent, PARALLIX_AGENT_LAUNCH: '1', PARALLIX_REVIEW_SOURCE_ROUND: '1' };
  try { return px(args, expected); }
  finally { worker.env = prior; }
}

export function quoteGreeting(tree: string) {
  fs.writeFileSync(path.join(tree, 'hello.sh'), 'echo "Hello World"\n');
  runGit(tree, ['commit', '-am', 'Quote the greeting']);
  return runGit(tree, ['rev-parse', 'HEAD']);
}
