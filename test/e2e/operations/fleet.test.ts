import assert from 'node:assert/strict';
import test from 'node:test';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { duringAssignment, prepareAssignments, workflow } from '../../fixtures/operations.js';

test('UC-8.3 recover only the orphaned review alongside a live assignment and a human handoff (TASK-2814)', async () => {
  await workflow('fleet', async scenario => {
    const { repoRoot, worktreePath, px } = scenario;
    prepareAssignments(scenario, [42, 43, 44]);
    assert.match(px(['active', 'task-42'], 'fail'), /orphaned.*px review task-42/);
    const status = px(['status', 'task-42']);
    assert.match(status, /Mission status: review[\s\S]*Print Hello World: hello.sh:1/);
    assert.match(status, /Next action: .*Resume with px review task-42/);
    const revision = runGit(worktreePath('task-42'), ['rev-parse', 'HEAD']);
    assert.ok(status.includes('Review progress: round 1, revision ' + revision));

    assert.match(px(['active', 'task-43']), /Run px integrate task-43/);
    const approved = runGit(worktreePath('task-43'), ['rev-parse', 'HEAD']);
    const main = runGit(repoRoot, ['rev-parse', 'HEAD']);
    await duringAssignment(scenario, 'task-44', async () => {
      assert.match(px(['cancel', 'task-44', '--yes'], 'fail'), /px stop task-44/);
      const queue = px(['lead', '--dry-run']);
      assert.match(queue, /task-42 .*lane review.*owner exited.*board offers px review task-42/);
      assert.match(queue, /task-43 .*Human review is due/);
      assert.doesNotMatch(queue, /task-44|px active task-42/);
      const pass = px(['lead', '--once']);
      assert.match(pass, /Started px review task-42/);
      assert.match(pass, /human +task-43/);
      const next = px(['lead', '--dry-run']);
      for (const id of [42, 43]) { assert.match(next, new RegExp('task-' + id + ' .*Human review is due')); }
      assert.doesNotMatch(next, /board offers px review|task-44/);
      const recovered = px(['status', 'task-42']);
      assert.match(recovered, /Review: round 1, phase approved, disposition APPROVED/);
      assert.ok(recovered.includes('decided revision: ' + revision));
      assert.equal(runGit(worktreePath('task-43'), ['rev-parse', 'HEAD']), approved);
      assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']), main);
    });
    assert.match(px(['lead', 'task-44', '--dry-run']), /Worker unavailable.*board offers px active task-44/);
  });
});
