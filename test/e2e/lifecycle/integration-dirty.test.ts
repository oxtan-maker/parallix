import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { integration } from '../../fixtures/integration-journey.js';
import { original, corrected } from '../../fixtures/integration-goldens.js';

test('UC-1.2 a hidden staged collision blocks landing, independent edits in that file survive retry (PX-0122)', async () => {
  await integration('px-0001', 'noCalls', s => {
    const suffix = '# first\n# second\n# third\n# fourth\n# fifth\n# sixth\n# seventh\n# last\n';
    const tip = s.reviewed('passed', suffix);
    const parent = s.head();
    const file = path.join(s.root, 'hello.sh');
    const staged = 'echo Staged greeting\n' + suffix;
    const unstaged = original + suffix + '# local draft\n';
    fs.writeFileSync(file, staged);
    s.git('add', 'hello.sh');
    fs.writeFileSync(file, unstaged);
    assert.match(s.px(s.land, 'fail'), /overlapping paths[\s\S]*hello.sh/);
    assert.equal(s.head(), parent);
    assert.equal(s.git('rev-parse', s.branch), tip);
    assert.equal(s.git('show', ':hello.sh'), staged.trim());
    assert.equal(fs.readFileSync(file, 'utf8'), unstaged);
    assert.equal(s.git('stash', 'list'), '');
    s.assertOpen('review');

    // Keep the colliding version separately, stage the independent footer and keep editing.
    fs.writeFileSync(path.join(s.root, 'saved.sh'), staged);
    s.git('add', 'hello.sh');
    fs.appendFileSync(file, '# later edit\n');
    s.px(s.land);
    s.assertClosed(s.assertSquash(parent, corrected + suffix));
    assert.equal(s.git('show', ':hello.sh'), corrected + suffix + '# local draft');
    assert.equal(fs.readFileSync(file, 'utf8'), corrected + suffix + '# local draft\n# later edit\n');
    assert.equal(fs.readFileSync(path.join(s.root, 'saved.sh'), 'utf8'), staged);
    assert.equal(s.git('stash', 'list'), '');
  });
});

test('UC-1.2 recheck edits made after preflight before stashing or squashing (PX-0122)', async () => {
  await integration('px-0001', 'noCalls', s => {
    const marker = path.join(s.worker.env.PARALLIX_TEST_DATABASE_HOME!, 'edited');
    fs.appendFileSync(path.join(s.root, 'scripts/e2e-pre-commit-hook.sh'), `
if [[ ! -e "${marker}" ]]; then
  printf "echo local\\n" > "$INTEGRATE_HOOK_BASE_WORKTREE/hello.sh"
  : > "${marker}"
fi
`);
    const tip = s.reviewed();
    const base = s.head();
    const file = path.join(s.root, 'hello.sh');
    assert.match(s.px(s.land, 'fail'), /collides with uncommitted changes.*hello.sh/);
    assert.equal(s.head(), base);
    assert.equal(s.git('show', ':hello.sh'), original.trim());
    assert.equal(fs.readFileSync(file, 'utf8'), 'echo local\n');
    assert.equal(s.git('stash', 'list'), '');
    assert.equal(s.candidate('rev-parse', 'HEAD^'), tip);
    assert.equal(s.candidate('diff', '--name-only', tip, 'HEAD'), 'package.json');
    s.assertOpen('review');

    const saved = path.join(s.root, 'local.sh');
    fs.renameSync(file, saved);
    s.git('restore', '--', 'hello.sh');
    s.px(s.land);
    s.assertClosed(s.assertSquash(base));
    assert.equal(fs.readFileSync(saved, 'utf8'), 'echo local\n');
  });
});
