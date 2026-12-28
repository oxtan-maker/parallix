import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { integration } from '../../fixtures/integration-journey.js';

test('UC-1.2 unresolved receiving index and the original stash survive preview and landing (TASK-2862)', async () => {
  await integration('px-0001', 'noCalls', s => {
    const tip = s.reviewed();
    const notes = path.join(s.root, 'README.md');
    fs.writeFileSync(notes, 'private draft\n');
    s.git('stash', 'push', '-m', 'private');
    const stash = s.git('rev-parse', 'stash');
    fs.writeFileSync(notes, 'new base\n');
    s.git('commit', '-am', 'Change the same line');
    const parent = s.head();
    assert.throws(() => s.git('stash', 'apply', stash));
    const index = s.git('ls-files', '-u');
    assert.equal(index.split('\n').length, 3);
    const conflict = fs.readFileSync(notes, 'utf8');
    for (const args of [[...s.land, '--dry-run'], s.land]) {
      const output = s.px(args, 'fail');
      assert.match(output, /unresolved merge entries detected/i);
      assert.match(output, /--literal-pathspecs add -- README.md/);
      assert.doesNotMatch(output, /stash drop/);
      assert.equal(s.head(), parent);
      assert.equal(s.candidate('rev-parse', 'HEAD'), tip);
      assert.equal(s.git('ls-files', '-u'), index);
      assert.equal(fs.readFileSync(notes, 'utf8'), conflict);
      assert.equal(s.git('rev-parse', 'stash'), stash);
      s.assertOpen('review');
    }
    fs.writeFileSync(notes, 'new base\nprivate draft\n');
    s.git('add', 'README.md');
    s.px(s.land);
    s.assertClosed(s.assertSquash(parent));
    assert.equal(s.git('show', 'HEAD:README.md'), 'new base');
    assert.equal(s.git('show', ':README.md'), 'new base\nprivate draft');
    assert.equal(s.git('rev-parse', 'stash'), stash);
  });
});

test('UC-1.2 retry a failed pre-commit hook while another delivery advances main (PX-0095.11)', async () => {
  await integration('px-0001', 'noCalls', s => {
    const hook = path.join(s.root, 'scripts/e2e-pre-commit-hook.sh');
    const fixed = path.join(s.stateHome, 'fixed');
    const peer = path.join(s.stateHome, 'peer');
    fs.writeFileSync(hook, `#!/usr/bin/env bash
set -euo pipefail
[[ -f "${fixed}" ]] || exit 23
${fs.readFileSync(hook, 'utf8')}
if [[ ! -e "${peer}" ]]; then
  cd "$INTEGRATE_HOOK_BASE_WORKTREE"
  printf 'delivered concurrently\\n' > upstream.txt
  git add upstream.txt
  git commit -qm 'Peer delivery' -- upstream.txt
  git rev-parse HEAD > "${peer}"
fi
`);
    const tip = s.reviewed();
    const parent = s.head();
    const notes = path.join(s.root, 'README.md');
    fs.writeFileSync(notes, 'operator draft');
    assert.match(s.px(s.land, 'fail'), /Pre-commit hook failed \(exit code 23\)/);
    assert.equal(s.head(), parent);
    assert.equal(s.candidate('rev-parse', 'HEAD'), tip);
    assert.equal(s.candidate('status', '--porcelain'), '');
    assert.equal(s.git('stash', 'list'), '');
    assert.equal(fs.readFileSync(notes, 'utf8'), 'operator draft');
    assert.equal(s.assertOpen('review').review.phase, 'approved');
    fs.writeFileSync(fixed, '');

    const output = s.px(s.land);
    assert.match(output, /advanced.*rebas/i);
    const advanced = fs.readFileSync(peer, 'utf8').trim();
    assert.equal(s.git('rev-parse', advanced + '^'), parent);
    s.assertClosed(s.assertSquash(advanced));
    assert.equal(s.git('show', 'HEAD:upstream.txt'), 'delivered concurrently');
    assert.equal(s.git('show', 'HEAD:README.md'), '# E2E Probe');
    assert.equal(fs.readFileSync(notes, 'utf8'), 'operator draft');
  });
});
