import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { slug } from '../../fixtures/review-goldens.js';
import { active, approved, resume, reviewWorkflow, status } from '../../fixtures/review-scenario.js';

test('UC-5.3 restore missing Git evidence without withdrawing or replacing the verdict (PX-0102)', () =>
  reviewWorkflow('approved', scenario => {
    const { px, repoRoot } = scenario;
    px(active);
    const before = approved(scenario);
    const revision = before.history[0].decidedRevision;
    // Temporarily hide only the judged commit in this fresh fixture repository.
    const object = path.join(repoRoot, '.git', 'objects', revision.slice(0, 2), revision.slice(2));
    const saved = path.join(scenario.stateHome, 'missing-commit');
    fs.renameSync(object, saved);
    try {
      const unknown = status(px).review;
      assert.equal(unknown.approvalCoverage.kind, 'unverifiable');
      assert.match(unknown.approvalCoverage.reason, /not a readable commit/);
      const refusal = px(resume, 'fail');
      assert.match(refusal, /cannot verify approval coverage.*Restore the revision evidence and retry px review task-42/);
      assert.deepEqual(status(px).review.history, before.history);
    } finally { fs.renameSync(saved, object); }
    px(resume);
    assert.deepEqual(approved(scenario).history, before.history);
  }));

test('UC-5.3 plain review recovers missing checkpoint evidence before opening the first round', () =>
  reviewWorkflow('firstReview', scenario => {
    const { px, worktreePath } = scenario;
    assert.match(px(active, 'fail'), /All eligible agents exhausted/);
    const tree = worktreePath(slug);
    const file = path.join(tree, 'hello.sh');
    fs.renameSync(file, file + '.moved');
    const before = status(px);
    assert.equal(before.review, null);
    const output = px(resume);
    assert.match(output, /recorded evidence for CP-1 is not verifiable/);
    const after = status(px, 'hello.sh:1 verified');
    assert.equal(after.checkpoints.length, 3, JSON.stringify(after.checkpoints));
    assert.equal(after.checkpoints[0].name, before.checkpoints[0].name);
    assert.equal(after.checkpoints[0].goalCheck[0].evidence, 'hello.sh:1 restored');
    assert.equal(approved(scenario, 'codex', after).round, 1);
  }));
