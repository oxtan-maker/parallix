import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { integration } from '../../fixtures/integration-journey.js';
import { corrected, resolved } from '../../fixtures/integration-goldens.js';

test('1/5.4 unresolved rebase keeps both sides until operator resolution and fresh approval (wr-rebase-conflict-with-stale-approval)', async () => {
  await integration('task-42', 'conflict', s => {
    const { branch, land, slug } = s;
    const tip = s.reviewed();
    fs.writeFileSync(path.join(s.root, 'hello.sh'), 'echo Other Work\n');
    s.git('commit', '-am', 'Change the same greeting on main');
    const parent = s.head();
    assert.match(s.px([...land, '--dry-run']), /Rebase onto main would conflict/);
    assert.equal(s.candidate('rev-parse', 'HEAD'), tip);
    assert.equal(s.candidate('status', '--porcelain'), '');

    // All three resolver exits are zero. The unresolved index must still stop landing.
    assert.match(s.px(land, 'fail'), /Rebase completion recovery exhausted/);
    assert.equal(s.assertOpen('review').review.phase, 'approved');
    assert.equal(s.head(), parent);
    assert.equal(s.git('rev-parse', branch), tip);
    assert.equal(s.candidate('show', ':2:hello.sh'), 'echo Other Work');
    assert.equal(s.candidate('show', ':3:hello.sh'), corrected.trim());
    fs.writeFileSync(path.join(s.tree, 'hello.sh'), resolved);
    s.candidate('add', 'hello.sh');
    s.candidate('-c', 'core.editor=true', 'rebase', '--continue');
    assert.equal(s.candidate('branch', '--show-current'), branch);
    // Completed rebase lineage can carry approval. A later payload edit cannot.
    fs.appendFileSync(path.join(s.tree, 'hello.sh'), '# manual correction\n');
    s.candidate('commit', '-am', 'Correct the resolved script after rebase');
    const merged = s.candidate('rev-parse', 'HEAD');
    assert.match(s.px(land, 'fail'), /Approval from round 1 covers revision .*needs a fresh review/);
    assert.equal(s.candidate('rev-parse', 'HEAD'), merged);
    assert.equal(s.head(), parent);
    const coverage = s.assertOpen('review').review.approvalCoverage;
    assert.equal(coverage.kind, 'stale');
    assert.equal(coverage.landedRevision, merged);
    // Follow the advertised recovery. Review must stand down the obsolete approval.
    s.px(['review', slug]);
    s.assertApproved(2);
    s.px(land);
    s.assertClosed(s.assertSquash(parent, resolved + '# manual correction\n'));
  });
});
