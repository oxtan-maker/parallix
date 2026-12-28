import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readIntegrationGateResult } from '../../fixtures/e2e-lifecycle-fixture.js';
import { integration } from '../../fixtures/integration-journey.js';

test('UC-1.2 and UC-5.1 clean feature rebase carries the recorded gate run to landing without touching main', async () => {
  await integration('px-0001', 'noCalls', s => {
    const { branch, land, slug } = s;
    const main = s.head();
    const base = 'feature/greeting';
    s.git('checkout', '-b', base);
    const original = s.reviewed();
    const proof = readIntegrationGateResult(s.tree);
    assert.equal(proof?.status, 'passed');
    assert.ok(proof.gateRunId);
    assert.equal(proof.revision, original);
    assert.deepEqual(proof.outcomes.map(g => [g.key, g.exitCode]), [['lifecycle-gate', 0]]);
    fs.writeFileSync(path.join(s.root, 'README.md'), 'another delivery\n');
    s.git('commit', '-am', 'Advance feature branch');
    const parent = s.head();
    const local = path.join(s.tree, 'hello.sh');
    fs.appendFileSync(local, '# in progress\n');
    s.candidate('stash', 'push', '-m', 'unfinished');
    const stash = s.git('rev-parse', 'stash');
    assert.match(s.px(['rebase', slug]), /Rebase completed cleanly/);
    assert.equal(s.candidate('merge-base', 'HEAD', base), parent);
    assert.notEqual(s.candidate('rev-parse', 'HEAD'), original);
    assert.equal(readIntegrationGateResult(s.tree)?.gateRunId, proof.gateRunId);
    assert.ok(s.px(land).includes('recorded run ' + proof.gateRunId));
    s.assertClosed(s.assertSquash(parent), base);
    assert.equal(s.git('rev-parse', 'main'), main);
    assert.equal(s.git('show', 'HEAD:README.md'), 'another delivery');
    assert.equal(s.git('rev-parse', 'stash'), stash);
    assert.match(s.git('show', 'stash:hello.sh'), /# in progress/);
  });
});
