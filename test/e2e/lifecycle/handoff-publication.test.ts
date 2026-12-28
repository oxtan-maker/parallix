import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { activeOperation, configureAgents } from '../../fixtures/active-scenario.js';
import { approved, handoffWorkflow, head, status, storedHandoff } from '../../fixtures/handoffs.js';
import { enableForgejo } from '../../fixtures/workflow-scenario.js';
import { greeting, task } from '../../fixtures/handoffs-goldens.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { seedRefinedMission } from '../../fixtures/active-refined.js';
import { author } from '../../fixtures/workflow-goldens.js';
import { checkWorkflowDatabasePath } from '../../fixtures/workflow-database.js';

test('UC-8.2 stale lease and lost verdict response on the author’s PR (wr-publication-pending-replay, PX-0054.02)', () =>
  handoffWorkflow('publication', async s => {
    const { repoRoot, worker } = s;
    configureAgents(repoRoot, ['custom'], ['custom']);
    enableForgejo(repoRoot);
    fs.mkdirSync(path.join(repoRoot, '.forgejo-local/tokens'));
    fs.writeFileSync(path.join(repoRoot, '.forgejo-local/tokens/custom'), 'custom-fixture');
    fs.appendFileSync(path.join(repoRoot, '.gitignore'), '.forgejo-local/\n');
    runGit(repoRoot, ['commit', '-am', 'Configure Forgejo']);
    runGit(repoRoot, ['update-ref', 'refs/remotes/review/main', 'main']);
    const remote = 'refs/remotes/review/mission/task-42';
    runGit(repoRoot, ['update-ref', remote, 'main']);
    await seedRefinedMission(s, task, author);
    delete worker.env.PARALLIX_TEST_NO_FORGEJO;
    worker.env.FORGEJO_URL = 'http://forgejo.invalid';
    worker.env.PARALLIX_TEST_PUBLICATION = '1';
    const before = head(repoRoot);
    const output = s.px(['active', task, '--implementer', 'custom'], 'fail');
    assert.match(output, /Stale push rejection for mission\/task-42; fetching and retrying/);
    const pending = status(s);
    assert.equal(pending.pullRequest.number, 17, output);
    assert.equal(pending.review.recovery.humanStop, 'REVIEWER_NON_APPROVAL');
    assert.equal(pending.review.approvalCoverage, null);
    const published = runGit(repoRoot, ['rev-parse', remote]);
    assert.equal(pending.review.progress.revision, published);
    const refused = s.px(['review', task], 'fail');
    assert.match(refused, /bound to PR #17; the provider returned PR #23/);
    assert.equal((await activeOperation(s))?.providerStarted, false);
    const { findingSummaries, ...unchangedRound } = storedHandoff(s).history[0];
    assert.deepEqual({ ...unchangedRound, findingSummaries: [] }, pending.review.history[0]);
    assert.equal(findingSummaries.length, 1);
    assert.match(findingSummaries[0], /cleared a human-intervention stop/);
    // Resume an open round whose review preparation still needs to finish.
    const candidate = head(s.worktreePath(task));
    const database = path.join(s.stateHome, 'parallix.db');
    checkWorkflowDatabasePath(s.stateHome, database);
    const db = new DatabaseSync(database);
    try {
      assert.equal(db.prepare('UPDATE missions SET review_preparation_pending = 1 WHERE id = ?').run(task).changes, 1);
    } finally { db.close(); }
    const changedDuringPreparation = s.px(['review', task], 'fail');
    assert.match(changedDuringPreparation, /Implementation is ready for independent review/);
    assert.match(changedDuringPreparation, /bound to PR #17; the provider returned PR #23/);
    assert.equal((await activeOperation(s))?.providerStarted, false);
    const recorded = new DatabaseSync(database, { readOnly: true });
    try {
      assert.equal(recorded.prepare('SELECT provider_change_id FROM mission_review_rounds WHERE mission_id = ? AND position = 0')
        .get(task)?.provider_change_id, '17');
    } finally { recorded.close(); }
    assert.deepEqual(storedHandoff(s).history, [{ ...unchangedRound, startRevision: candidate, findingSummaries }]);
    s.px(['review', task]);
    const resumed = approved(s, 1, greeting, task, 'custom');
    assert.equal(resumed.pullRequest.number, 17);
    assert.equal(resumed.review.sameAgentReview, true);
    assert.equal(resumed.review.history[0].decidedRevision, published);
    assert.deepEqual(resumed.review.publicationGaps, []);
    assert.deepEqual(resumed.checkpoints, pending.checkpoints);
    assert.equal(head(repoRoot), before);
  }));
