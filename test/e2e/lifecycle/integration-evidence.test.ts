import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readIntegrationGateResult } from '../../fixtures/e2e-lifecycle-fixture.js';
import { database, integration, type IntegrationJourney } from '../../fixtures/integration-journey.js';

function humanApprovals(s: IntegrationJourney) {
  return database(s, db => db.prepare(
    "SELECT event_data FROM operational_history WHERE event_type = 'verification.human-review-pass' ORDER BY id"
  ).all().map(row => {
    const { missionId, round, revision } = JSON.parse(String(row.event_data));
    return { missionId, round, revision };
  }));
}

// The operator approves the final candidate after the version hook. The
// independently reviewed payload must be its parent and only the version may differ.
function assertOperatorPass(s: IntegrationJourney, tip: string) {
  const passes = humanApprovals(s);
  assert.equal(passes.length, 1);
  const [{ missionId, round, revision }] = passes;
  assert.equal(missionId, s.slug);
  assert.equal(round, 1);
  assert.equal(s.git('rev-parse', revision + '^'), tip);
  assert.equal(s.git('diff', '--name-only', tip, revision), 'package.json');
  assert.equal(s.git('show', revision + ':package.json'), s.git('show', 'HEAD:package.json'));
}

test('UC-5.1 dry-run leaves missing proof missing, operator integrate runs it once (TASK-2894)', async () => {
  await integration('px-0001', 'noCalls', s => {
    s.setGates([{ key: 'output', order: 1, command: 'git rev-parse HEAD >> ../tested && bash hello.sh' }]);
    const tip = s.reviewed('missing');
    const base = s.head();
    const log = path.join(s.root, '..', 'tested');
    assert.match(s.px([...s.land, '--dry-run'], 'fail'), /needs current passing tests.*px integrate will run the integration tests/);
    assert.equal(s.head(), base);
    assert.equal(s.git('rev-parse', s.branch), tip);
    assert.equal(readIntegrationGateResult(s.tree), null);
    assert.equal(fs.existsSync(log), false);
    assert.deepEqual(humanApprovals(s), []);
    assert.equal(s.assertOpen('review').review.phase, 'approved');

    s.px(s.land);
    assert.equal(fs.readFileSync(log, 'utf8'), tip + '\n');
    s.assertClosed(s.assertSquash(base));
    assertOperatorPass(s, tip);
  });
});

test('UC-5.1 historic repair debt cannot veto a current pass (wr-approval-retention-shadow-authority)', async () => {
  await integration('task-42', 'noCalls', s => {
    const tip = s.reviewed();
    const base = s.head();
    const proof = readIntegrationGateResult(s.tree);
    assert.ok(proof?.gateRunId && proof.revision === tip);
    // Older databases can retain an assessment from the retired certification step.
    const debt = { assessedAt: '2026-11-23T23:43:27.666Z', approvedRevision: tip, candidateRevision: tip, failedGate: 'lifecycle-gate', outcome: 'pending' };
    const write = database(s, db => db.prepare(
      'UPDATE mission_review_rounds SET integration_repair_assessment = ? WHERE mission_id = ? AND position = 0'
    ).run(JSON.stringify(debt), s.slug), true);
    assert.equal(write.changes, 1);
    assert.ok(s.px(s.land).includes('recorded run ' + proof.gateRunId));
    s.assertClosed(s.assertSquash(base));
    assertOperatorPass(s, tip);
    const lanes = database(s, db => db.prepare(
      'SELECT from_status, to_status FROM board_lane_events WHERE mission_id = ? ORDER BY id'
    ).all(s.slug).map(r => [r.from_status, r.to_status]));
    assert.deepEqual(lanes, [['review', 'integration'], ['integration', 'done']]);
  });
});

test('UC-5.1 a substantive hook edit cannot inherit proof from the reviewed version (TASK-2872.02)', async () => {
  await integration('px-0001', 'noCalls', s => {
    s.setGates([{ key: 'output', order: 1, command: 'git rev-parse HEAD >> ../tested && [[ $(bash hello.sh) == "Hello World" ]]' }]);
    fs.appendFileSync(path.join(s.root, 'scripts/e2e-pre-commit-hook.sh'), "printf 'echo Untested\\n' > hello.sh\n");
    const tip = s.reviewed();
    const base = s.head();
    const original = readIntegrationGateResult(s.tree);
    assert.equal(original?.revision, tip);
    const refusal = s.px(s.land, 'fail');
    assert.match(refusal, /The integration tests failed/);
    assert.equal(s.head(), base);
    assert.equal(s.candidate('rev-parse', 'HEAD^'), tip);
    assert.equal(s.candidate('show', 'HEAD:hello.sh'), 'echo Untested');
    const changed = s.candidate('rev-parse', 'HEAD');
    const rejected = readIntegrationGateResult(s.tree);
    assert.equal(rejected?.status, 'failed');
    assert.equal(rejected.revision, changed);
    assert.notEqual(rejected.gateRunId, original.gateRunId);
    assert.equal(fs.readFileSync(path.join(s.root, '..', 'tested'), 'utf8'), tip + '\n' + changed + '\n');
    assert.deepEqual(humanApprovals(s), []);
    s.assertOpen('review');
  });
});

test('UC-5.1 an upstream change to the same gate key invalidates passing evidence (TASK-2867.09)', async () => {
  await integration('px-0001', 'noCalls', s => {
    const log = path.join(s.root, '..', 'tested');
    const before = 'echo old >> ../tested';
    s.setGates([{ key: 'output', order: 1, command: before }]);
    const tip = s.reviewed();
    const pass = readIntegrationGateResult(s.tree);
    assert.equal(pass?.revision, tip);
    const after = 'git rev-parse HEAD >> ../tested; exit 9';
    s.setGates([{ key: 'output', order: 1, command: after }]);
    s.git('commit', '-am', 'Require the new output check');
    const parent = s.head();
    assert.match(s.px(s.land, 'fail'), /integration tests failed/i);
    assert.equal(s.head(), parent);
    const rejected = readIntegrationGateResult(s.tree);
    assert.equal(rejected?.status, 'failed');
    assert.notEqual(rejected.gateRunId, pass.gateRunId);
    assert.equal(rejected.revision, s.candidate('rev-parse', 'HEAD'));
    assert.equal(s.candidate('merge-base', 'HEAD', 'main'), parent);
    assert.equal(fs.readFileSync(log, 'utf8'), 'old\n' + rejected.revision + '\n');
    assert.deepEqual(humanApprovals(s), []);
    s.assertOpen('review');
  });
});
