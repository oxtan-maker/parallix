import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { approved, handoff, head, status, storedHandoff } from '../../fixtures/handoffs.js';
import { corrected, greeting, task } from '../../fixtures/handoffs-goldens.js';
import { activeOperation } from '../../fixtures/active-scenario.js';
import { duringHandoff, hold } from '../../fixtures/handoffs-live.js';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import type { Scenario } from '../../fixtures/workflow-scenario.js';

const gate = 'git rev-parse HEAD >> ../runs; if [[ ! -f ../parallix-home/gate.release ]]; then ' + hold('gate') + '; fi';

async function waitForApproval(s: Scenario) {
  const deadline = Date.now() + 10000;
  while (storedHandoff(s).history.at(-1)?.phase !== 'approved') {
    assert.ok(Date.now() < deadline, 'Reviewer did not finish during the gate');
    await delay(50);
  }
}

test('UC-5.1/UC-5.2 a passing check cannot authorize edits committed while it was running', () =>
  handoff('changed', async s => {
    const root = s.worktreePath(task);
    const base = head(s.repoRoot);
    const { output, observed: revision } = await duringHandoff(s, 'gate', async () => {
      await waitForApproval(s);
      fs.writeFileSync(path.join(root, 'hello.sh'), corrected);
      runGit(root, ['commit', '-am', 'Change the greeting during verification']);
      return head(root);
    });
    assert.match(output, /CONCURRENT_REVIEW_REVISION_DRIFT/);
    const receipt = readIntegrationGateResult(root);
    assert.equal(receipt?.status, 'passed');
    assert.notEqual(receipt.revision, revision);
    const stale = status(s).review;
    assert.equal(stale.recovery.humanStop, 'CONCURRENT_REVIEW_REVISION_DRIFT');
    assert.match(stale.recovery.guidance, /px review task-42/);
    assert.equal(stale.history[0].decidedRevision, receipt.revision);
    assert.deepEqual(stale.approvalCoverage, {
      kind: 'stale', round: 1, approvedRevision: receipt.revision, landedRevision: revision, recorded: null,
    });
    s.px(['integrate', task], 'fail');
    assert.equal(head(s.repoRoot), base);
    s.px(['review', task]);
    const [old, fresh] = approved(s, 2, corrected).review.history;
    assert.equal(old.supersession.revision, revision);
    assert.equal(fresh.decidedRevision, revision);
    assert.deepEqual(fs.readFileSync(path.join(s.tmpRoot, 'runs'), 'utf8').trim().split('\n'), [receipt.revision, revision]);
  }, gate));

test('UC-5.1/UC-5.2/UC-8.3 stop verification after approval and restart only the cancelled tests (wr-stop-leaves-test-worker)', () =>
  handoff('stoppedGate', async s => {
    const before = head(s.repoRoot);
    const root = s.worktreePath(task);
    await duringHandoff(s, 'gate', async () => {
      await waitForApproval(s);
      assert.match(s.px(['stop', task]), /owned-work shutdown confirmed/);
    });
    const stopped = await activeOperation(s);
    assert.equal(stopped?.phase, 'stopped');
    const receipt = readIntegrationGateResult(root);
    assert.equal(receipt?.status, 'cancelled');
    assert.equal(receipt.outcomes[0].result, 'cancelled');
    const pending = status(s).review;
    assert.equal(pending.recovery.restartCommand, 'review:submit');
    assert.equal(pending.history[0].decidedRevision, receipt.revision);
    assert.equal(head(s.repoRoot), before);
    s.px(['review', task]);
    const resumed = approved(s, 1, greeting).review;
    assert.equal(resumed.recovery, null);
    assert.equal(resumed.history[0].decidedRevision, receipt.revision);
    assert.notEqual(readIntegrationGateResult(root)?.gateRunId, receipt.gateRunId);
    assert.deepEqual(fs.readFileSync(path.join(s.tmpRoot, 'runs'), 'utf8').trim().split('\n'), [receipt.revision, receipt.revision]);
  }, gate));
