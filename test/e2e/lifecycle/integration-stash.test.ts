import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { duringCommand, hold } from '../../fixtures/handoffs-live.js';
import { readIntegrationGateResult } from '../../fixtures/e2e-lifecycle-fixture.js';
import { integration } from '../../fixtures/integration-journey.js';

test('1.2/5.4 one landing retains the conflicting stash and a competing operator’s work (wr-stash-restore-after-squash)', async () => {
  await integration('px-0001', 'noCalls', async s => {
    const { land } = s;
    const home = s.worker.env.PARALLIX_TEST_DATABASE_HOME!;
    fs.appendFileSync(path.join(s.root, 'scripts/e2e-pre-commit-hook.sh'), hold('precommit') + '\n');
    // After preflight and squash, the repository hook produces a different file at the
    // stashed path. A separate stash must not be popped in place of the integration one.
    fs.appendFileSync(path.join(s.root, 'scripts/e2e-post-integrate-hook.sh'), `
git rev-parse refs/stash > "${home}/stashed"
printf 'peer work' > README.md
git stash push -m peer -- README.md
printf 'hook report' > report.txt
`);
    // px-0119: an empty plan must still admit operator approval.
    s.setGates([]);
    s.reviewed('missing');
    assert.equal(readIntegrationGateResult(s.tree), null);
    const parent = s.head();
    const report = path.join(s.root, 'report.txt');
    fs.writeFileSync(report, 'operator notes');
    const { output } = await duringCommand(s, 'precommit', land, 1, () => {
      assert.match(s.px(land, 'fail'), /refused before launch[\s\S]*owns this mission/);
      assert.equal(s.head(), parent);
    });
    assert.match(output, /Could not restore the temporarily stashed/);
    const landed = s.assertSquash(parent);
    const closed = s.assertClosed(landed);
    const stashed = fs.readFileSync(path.join(home, 'stashed'), 'utf8').trim();
    const peer = s.git('rev-parse', 'stash@{0}');
    assert.equal(s.git('rev-parse', 'stash@{1}'), stashed);
    assert.equal(s.git('show', peer + ':README.md'), 'peer work');
    assert.equal(s.git('show', stashed + '^3:report.txt'), 'operator notes');
    assert.equal(fs.readFileSync(report, 'utf8'), 'hook report');
    fs.renameSync(report, path.join(s.root, 'hook-report.txt'));
    s.git('stash', 'apply', stashed);
    assert.equal(fs.readFileSync(report, 'utf8'), 'operator notes');
    s.git('stash', 'drop', 'stash@{1}');
    assert.match(s.px(land), /already integrated/);
    assert.equal(s.assertClosed(landed), closed);
    assert.equal(s.git('stash', 'list', '--format=%H'), peer);
  });
});
