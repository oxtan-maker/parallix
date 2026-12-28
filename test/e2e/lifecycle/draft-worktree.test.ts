import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { workflow } from '../../fixtures/workflow-scenario.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';

for (const [file, script, refusal] of [
  ['backlog/tasks/task-42 - correct-the-greeting.md', 'deleteTask', /deletion of the mission backlog task/],
  ['MISSION.md', 'obsoleteContract', /refuses to commit MISSION.md/],
] as const) {
  test('UC-5.0 refuse unsafe agent changes to ' + file, async () => {
    await workflow(script, ({ px, repoRoot }) => {
      const before = runGit(repoRoot, ['rev-parse', 'HEAD']);
      assert.match(px(['draft', 'task-42', '--agent', 'custom'], 'fail'), refusal);
      assert.match(px(['status', 'task-42']), /Mission status: backlog/);
      assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']), before);
    });
  });
}

test('UC-1.2 draft and start a mission from work that exists only on the feature branch', async t => {
  await workflow('featureGreeting', async ({ repoRoot, px, worktreePath }) => {
    const main = runGit(repoRoot, ['rev-parse', 'main']);
    runGit(repoRoot, ['checkout', '-b', 'feature/greeting']);
    fs.writeFileSync(path.join(repoRoot, 'hello.sh'), 'echo Helo World\n');
    runGit(repoRoot, ['add', 'hello.sh']);
    runGit(repoRoot, ['commit', '-m', 'Introduce a greeting on the feature branch']);
    const feature = runGit(repoRoot, ['rev-parse', 'HEAD']);
    const worktree = worktreePath('task-42');
    const base = () => runGit(worktree, ['config', '--get', 'branch.mission/task-42.parallixBase']);

    const drafted = px(['draft', 'task-42', '--agent', 'custom']);
    assert.match(drafted, /Next: px active/);
    assert.doesNotMatch(drafted, /unexpected dirty files/);
    assert.equal(base(), 'feature/greeting');
    assert.equal(runGit(worktree, ['merge-base', 'HEAD', 'feature/greeting']), feature);
    assert.equal(runGit(worktree, ['status', '--porcelain']), '');
    assert.match(px(['status', 'task-42']), /Mission status: refined/);

    await t.test('the implementer retains the feature base after the operator switches to main', () => {
      runGit(repoRoot, ['checkout', 'main']);
      px(['active', 'task-42', '--implementer', 'custom', '--reviewer', 'codex']);
      assert.equal(base(), 'feature/greeting');
      assert.equal(runGit(worktree, ['show', 'HEAD:hello.sh']), 'echo Hello World');
      assert.equal(runGit(repoRoot, ['rev-parse', 'feature/greeting']), feature);
      assert.equal(runGit(repoRoot, ['rev-parse', 'main']), main);
    });
  });
});

test('UC-1.2 a draft starts on the feature base and reports unexpected agent files (TASK-1218)', async () => {
  const file = 'röst (one).txt';
  await workflow('extraFile', ({ repoRoot, px, worktreePath }) => {
    runGit(repoRoot, ['checkout', '-b', 'feature/greeting']);
    fs.writeFileSync(path.join(repoRoot, 'README.md'), 'feature');
    runGit(repoRoot, ['commit', '-am', 'Change feature only']);
    const result = px(['draft', 'task-42', '--agent', 'custom']);
    assert.match(result, /unexpected dirty files/);
    const worktree = worktreePath('task-42');
    assert.equal(runGit(worktree, ['config', '--get', 'branch.mission/task-42.parallixBase']), 'feature/greeting');
    assert.equal(runGit(worktree, ['show', 'HEAD:README.md']), 'feature');
    assert.equal(runGit(worktree, ['show', 'HEAD:' + file]), 'agent notes');
    assert.equal(fs.existsSync(path.join(repoRoot, file)), false);
  });
});
