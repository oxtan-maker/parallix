import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { database, integration } from '../../fixtures/integration-journey.js';

test('UC-5.4 a Task trailer without the approved payload cannot authorize recovery (TASK-2517)', async () => {
  await integration('task-42', 'noCalls', s => {
    const tip = s.reviewed();
    s.git('commit', '--allow-empty', '-m', 'Discuss the greeting', '-m', 'Task: ' + s.slug);
    const base = s.head();
    assert.match(s.px([...s.land, '--recover-landed'], 'fail'), /No landed squash commit found/);
    assert.equal(s.head(), base);
    assert.equal(s.git('rev-parse', s.branch), tip);
    assert.equal(s.candidate('status', '--porcelain'), '');
    assert.equal(s.assertOpen('review').review.phase, 'approved');
    s.px(s.land);
    s.assertClosed(s.assertSquash(base));
  });
});

test('UC-5.4 plain retry after cleanup closes only the recorded delivery (TASK-2688)', async () => {
  await integration('px-0001', 'noCalls', s => {
    s.reviewed();
    const parent = s.head();
    database(s, db => db.exec(`CREATE TRIGGER refuse_closure BEFORE UPDATE OF closed_at ON missions
      WHEN NEW.id='px-0001' AND NEW.closed_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'closure interrupted'); END`), true);
    assert.match(s.px(s.land, 'fail'), /Mission closure failed after landing: closure interrupted/);
    const commit = s.assertSquash(parent);
    const state = s.status();
    assert.equal(state.missionStatus, 'done');
    assert.equal(state.closedAt, null);
    assert.equal(fs.existsSync(s.tree), false);
    assert.equal(s.git('branch', '--list', s.branch), '');
    const rows = () => database(s, db => db.prepare("SELECT * FROM usage_statistics WHERE mission=? AND stage='default'").all(s.slug));
    const recorded = rows();
    assert.equal(recorded.length, 1);
    assert.equal(s.postIntegrateHookLines().length, 1);
    database(s, db => db.exec('DROP TRIGGER refuse_closure'), true);

    // Replacing main must not turn a delivery on another ref into proof on main.
    s.git('branch', '-m', 'delivered');
    s.git('switch', '-c', 'main', parent);
    assert.match(s.px(s.land, 'fail'), /no worktree is checked out/);
    assert.equal(s.status().closedAt, null);
    assert.equal(s.head(), parent);
    assert.equal(s.git('rev-parse', 'delivered'), commit);
    s.git('branch', '-m', 'replacement');
    s.git('switch', 'delivered');
    s.git('branch', '-m', 'main');
    const beforeRetry = Date.now();
    s.px(s.land);
    assert.ok(Date.parse(s.assertClosed(commit)) >= beforeRetry);
    assert.deepEqual(rows(), recorded);
  });
});

for (const undo of ['git revert', 'manual restoration']) {
  test(`UC-5.4 ${undo} invalidates the historical squash before delivery (PX-0099)`, async () => {
    await integration('px-0001', 'noCalls', s => {
      const tip = s.reviewed('passed', '# first\n# second\n# third\n# last\n');
      const parent = s.head();
      s.git('merge', '--squash', s.branch);
      s.git('commit', '-m', 'Correct the greeting', '-m', 'Task: ' + s.slug);
      const landed = s.head();
      if (undo === 'git revert') {
        // Preserve a separate edit so the file is different from the original.
        fs.appendFileSync(path.join(s.root, 'hello.sh'), 'echo Additional\n');
        s.git('commit', '-am', 'Append independent output');
        s.git('revert', '--no-edit', landed);
        assert.match(s.git('show', 'HEAD:hello.sh'), /echo Additional$/);
      } else {
        s.git('restore', '--source', parent, '--', 'hello.sh');
        s.git('commit', '-am', 'Restore previous greeting');
      }
      const undone = s.head();
      assert.match(s.px([...s.land, '--recover-landed'], 'fail'), /No landed squash commit found/);
      assert.equal(s.head(), undone);
      assert.equal(s.git('rev-parse', undo === 'git revert' ? 'HEAD^^' : 'HEAD^'), landed);
      assert.equal(s.git('rev-parse', s.branch), tip);
      assert.equal(s.assertOpen('review').review.phase, 'approved');
    });
  });
}

test('UC-1.2 an already applied change still gets one recoverable empty delivery (px-0114)', async () => {
  await integration('px-0001', 'noCalls', s => {
    fs.writeFileSync(path.join(s.root, 'scripts/e2e-pre-commit-hook.sh'), '#!/usr/bin/env bash\nexit 0\n');
    s.reviewed('passed', '', 'empty');
    const parent = s.head();
    s.worker.env.PARALLIX_TEST_EXIT_AFTER_SQUASH = '1';
    assert.match(s.px(s.land, 'fail'), /Workflow owner exited at generation 1/);
    delete s.worker.env.PARALLIX_TEST_EXIT_AFTER_SQUASH;
    const commit = s.head();
    assert.equal(s.git('rev-parse', 'HEAD^'), parent);
    assert.equal(s.git('diff', '--name-only', parent, commit), '');
    assert.match(s.git('log', '-1', '--format=%B'), /^Task: px-0001$/m);
    s.assertOpen('integration');
    s.px(s.land);
    s.assertClosed(commit, 'main', 'variant-b-resumed');
  });
});
