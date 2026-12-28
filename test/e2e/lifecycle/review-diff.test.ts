import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { independentReviews, slug } from '../../fixtures/review-goldens.js';
import { configureAgents } from '../../fixtures/active-scenario.js';
import { active, approved, draft, reviewWorkflow } from '../../fixtures/review-scenario.js';

test('UC-8.2 review only the mission diff when the recorded base is a feature branch', async () => {
  await reviewWorkflow('prepare', scenario => {
    const { repoRoot, px, expectCalls } = scenario;
    configureAgents(repoRoot, ['custom'], ['codex', 'claude', 'custom']);
    runGit(repoRoot, ['checkout', '-b', 'feature/greeting']);
    fs.writeFileSync(path.join(repoRoot, 'README.md'), 'Unrelated feature work\n');
    runGit(repoRoot, ['commit', '-am', 'Existing feature work']);
    const base = runGit(repoRoot, ['rev-parse', 'HEAD']);
    px(draft);
    runGit(repoRoot, ['checkout', 'main']);
    expectCalls(independentReviews(base));
    px([...active, '--reviewer', 'codex']);
    assert.match(px(['diff', slug], 'fail'), /No specialized local diff tool/);
    runGit(repoRoot, ['config', 'pager.diff', 'delta']);
    const diff = px(['diff', slug]);
    assert.match(diff, /\+echo Hello World/);
    assert.doesNotMatch(diff, /Unrelated feature work|README\.md/);
    assert.match(diff, /backlog\/tasks\/task-42/);
    const { progress } = approved(scenario);
    assert.equal(progress.mode, 'two-independent', JSON.stringify(progress));
    assert.equal(progress.requiredApprovals, 2);
    assert.deepEqual(progress.selected.toSorted(), ['claude', 'codex']);
    assert.equal(progress.reviewers.length, 2);
    for (const result of progress.reviewers) {
      assert.equal(result.outcome, 'approved');
      assert.equal(result.state, 'completed');
    }
    assert.equal(runGit(repoRoot, ['rev-parse', 'feature/greeting']), base);
  });
});
