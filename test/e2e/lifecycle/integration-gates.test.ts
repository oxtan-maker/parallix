import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readIntegrationGateResult } from '../../fixtures/e2e-lifecycle-fixture.js';
import { integration } from '../../fixtures/integration-journey.js';
import { corrected, repaired } from '../../fixtures/integration-goldens.js';

test('UC-5.1 blocked dependents wait for a committed repair, new review and passing run', async () => {
  await integration('task-42', 'gateRepair', s => {
    const { land, slug } = s;
    const gates = [
      { key: 'format', order: 1, command: 'git rev-parse HEAD >> ../format; [[ $(< hello.sh) == printf* ]] || { echo first-defect >&2; exit 7; }' },
      { key: 'newline', order: 4, command: 'git rev-parse HEAD >> ../newline; [[ $(< hello.sh) == *\\\\n* ]] || { echo second-defect >&2; exit 3; }' },
      { key: 'syntax', order: 2, command: 'git rev-parse HEAD >> ../syntax && bash -n hello.sh' },
      { key: 'output', order: 3, command: 'git rev-parse HEAD >> ../output && [[ $(bash hello.sh) == "Hello World" ]]', after: ['format'] },
    ];
    s.setGates(gates);
    function runs(key: string) {
      const file = path.join(s.root, '..', key);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
    }
    s.reviewed('missing');
    const base = s.head();
    const failure = s.px(['review', slug], 'fail');
    assert.match(failure, /first-defect/);
    assert.match(failure, /second-defect/);
    assert.match(failure, /2 failed, 1 blocked, 0 cancelled/);
    assert.match(failure, /output blocked by format/);
    const failed = readIntegrationGateResult(s.tree);
    assert.equal(failed?.status, 'failed');
    assert.ok(failed.gateRunId);
    assert.equal(s.candidate('show', failed.revision + ':hello.sh'), corrected.trim());
    const candidate = s.candidate('rev-parse', 'HEAD');
    assert.match(s.px(land, 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED.*px review task-42/);
    s.assertOpen('review');
    assert.equal(s.head(), base);
    assert.equal(s.candidate('rev-parse', 'HEAD'), candidate);
    assert.deepEqual(readIntegrationGateResult(s.tree), failed);
    assert.deepEqual(runs('newline'), [failed.revision]);
    assert.deepEqual(runs('format'), [failed.revision]);
    assert.deepEqual(runs('syntax'), [failed.revision]);
    assert.deepEqual(runs('output'), []);

    s.px(['review', slug]);
    s.assertApproved(2);
    const passed = readIntegrationGateResult(s.tree);
    assert.equal(passed?.status, 'passed');
    assert.ok(passed.gateRunId && passed.gateRunId !== failed.gateRunId);
    assert.notEqual(passed.revision, failed.revision);
    assert.equal(s.candidate('show', passed.revision + ':hello.sh'), repaired.trim());
    assert.ok(s.px(land).includes('recorded run ' + passed.gateRunId));
    assert.deepEqual(runs('newline'), [failed.revision, passed.revision]);
    assert.deepEqual(runs('format'), [failed.revision, passed.revision]);
    assert.deepEqual(runs('syntax'), [failed.revision, passed.revision]);
    assert.deepEqual(runs('output'), [passed.revision]);
    s.assertClosed(s.assertSquash(base, repaired));
  });
});
