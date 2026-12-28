import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { initCommittedRepository } from '../../fixtures/git-repository.js';
import { prepareAssignments, workflow } from '../../fixtures/operations.js';

test('UC-2.1 cancel requires confirmation and preserves the abandoned branch and measured draft (TASK-2466)', async () => {
  await workflow('greeting', ({ px, worktreePath }) => {
    px(['draft', 'task-42', '--agent', 'custom']);
    const read = () => JSON.parse(px(['status', 'task-42', '--json']));
    const before = read();
    const tree = worktreePath('task-42');
    const head = runGit(tree, ['rev-parse', 'HEAD']);
    assert.match(px(['cancel', 'task-42'], 'fail'), /Re-run with: px cancel task-42 --yes/);
    assert.deepEqual(read(), before);
    const result = px(['cancel', 'task-42', '--yes']);
    assert.match(result, /Cancelled task-42.*lifecycle rows are gone/);
    assert.ok(result.includes('git worktree remove ' + tree));
    assert.equal(read().version, null);
    assert.equal(runGit(tree, ['rev-parse', 'HEAD']), head);
    assert.equal(runGit(tree, ['branch', '--show-current']), 'mission/task-42');
    assert.match(px(['stats', '--mission', 'task-42']), /^draft +— +— +custom /m);
  });
});

test('UC-2.1 a second repository sharing the operator home cannot cancel the first repository’s mission', async () => {
  await workflow('noCalls', ({ px, tmpRoot, repoRoot, worker }) => {
    px(['import-legacy']);
    const query = ['status', 'task-42', '--json'];
    const before = JSON.parse(px(query));
    const other = path.join(tmpRoot, 'other');
    fs.mkdirSync(other);
    initCommittedRepository(other, { 'backlog/tasks/task-42 - local.md': '---\nid: TASK-42\n---\n# Local' });
    worker.env.PRIMARY_WORKTREE = other;
    assert.match(px(['cancel', 'task-42', '--yes'], 'fail', other), /belongs to another repository/);
    assert.ok(fs.existsSync(path.join(other, 'backlog/tasks/task-42 - local.md')));
    worker.env.PRIMARY_WORKTREE = repoRoot;
    assert.deepEqual(JSON.parse(px(query)), before);
  });
});

test('UC-8.3 a launched agent cannot confirm cancellation of another mission', async () => {
  await workflow('cancelSibling', scenario => {
    prepareAssignments(scenario, [42, 43]);
    const { px } = scenario;
    const query = ['status', 'task-43', '--json'];
    const before = JSON.parse(px(query));
    assert.match(px(['active', 'task-42'], 'fail'), /Worker unavailable/);
    assert.deepEqual(JSON.parse(px(query)), before);
  });
});
