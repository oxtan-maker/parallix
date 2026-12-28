import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { active, approved, handoff, head, land, status, storedHandoff } from '../../fixtures/handoffs.js';
import { corrected, finding, greeting, task } from '../../fixtures/handoffs-goldens.js';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import type { Scenario } from '../../fixtures/workflow-scenario.js';
import { duringCommand, hold } from '../../fixtures/handoffs-live.js';

const record = 'git rev-parse HEAD >> ../runs';
const fail = 'echo missing-bang >&2; exit 1';
const gate = record + "; [[ $(bash hello.sh) == 'Hello World!' ]] || { " + fail + '; }';
const runs = (s: Scenario) => fs.readFileSync(path.join(s.tmpRoot, 'runs'), 'utf8').trim().split('\n');

function revised(s: Scenario) {
  const [original, next] = approved(s, 2, corrected).review.history;
  assert.deepEqual(runs(s), [original.decidedRevision, next.decidedRevision]);
  assert.notEqual(original.decidedRevision, next.decidedRevision);
  assert.equal(original.revocation.by, 'workflow');
  assert.equal(original.supersession.revision, next.startRevision);
  assert.deepEqual(original.fixes, ['TESTS']);
}

test('UC-5.1/UC-5.2 retry the retained failed check through review after repair exhaustion (wr-approved-repair-sent-to-active)', () =>
  handoff('retained', s => {
    // wr-approved-red-repair-before-verdict. The first approval arrives
    // before the tests action has settled, and cannot authorize landing.
    const output = s.px(active(), 'fail');
    assert.match(output, /Reviewer approval recorded[\s\S]*lifecycle-gate failed/);
    assert.match(output, /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
    const root = s.worktreePath(task);
    const before = head(s.repoRoot);
    const failed = readIntegrationGateResult(root);
    assert.equal(failed?.status, 'failed');
    assert.equal(storedHandoff(s).latestCheckpoint.name, 'CP-2');
    assert.match(s.px(['integrate', task], 'fail'), /Run px review task-42 to resume verification/);
    assert.deepEqual(readIntegrationGateResult(root), failed);
    assert.deepEqual(runs(s), [failed.revision]);
    assert.equal(head(s.repoRoot), before);
    s.px(['review', task]);
    revised(s);
  }, gate));

test('UC-5.1/UC-5.2 one repair settles simultaneous agent and gate failures (wr-mixed-repair-evidence-wrong-reader)', () =>
  handoff('joint', async s => {
    const checkout = path.join(s.tmpRoot, 'relocated');
    runGit(s.repoRoot, ['worktree', 'move', s.worktreePath(task), checkout]);
    const { observed: candidate } = await duringCommand(s, 'gate', active(), 0, async () => {
      const deadline = Date.now() + 10000;
      try {
        while (!fs.existsSync(path.join(s.stateHome, 'verdict.entered'))) {
          assert.ok(Date.now() < deadline, 'Reviewer did not start while tests were held');
          await delay(20);
        }
        const [pinned] = runs(s);
        const pending = status(s).review;
        assert.equal(head(checkout), pinned);
        assert.equal(pending.progress.revision, pinned);
        assert.equal(pending.history[0].decidedRevision, null);
        assert.ok(pending.progress.reviewers.every((reviewer: { outcome: string | null }) => reviewer.outcome === null));
        const running = readIntegrationGateResult(checkout);
        assert.equal(running?.status, 'running');
        assert.equal(running.revision, pinned);
        return pinned;
      } finally {
        fs.writeFileSync(path.join(s.stateHome, 'verdict.release'), '');
      }
    }, checkout);
    const [first, next] = approved({ ...s, worktreePath: () => checkout }, 2, corrected).review.history;
    assert.equal(first.decidedRevision, candidate);
    assert.equal(fs.existsSync(path.join(s.repoRoot, 'hello.sh')), false);
    assert.deepEqual(first.findingSummaries, [finding]);
    assert.match(first.fixes[0], /^F1: CHANGES_MADE/);
    assert.deepEqual(runs(s), [first.decidedRevision, next.decidedRevision]);
  }, record + "; if [[ $(bash hello.sh) != 'Hello World!' ]]; then " + hold('gate') + '; ' + fail + '; fi'));

test('UC-5.1/UC-5.2 a recheck without a payload change retains the original approval only after green tests (PX-0079)', () =>
  handoff('recheck', s => {
    s.px(active());
    const [original] = approved(s, 1, greeting).review.history;
    assert.deepEqual(original.fixes, ['TESTS']);
    assert.deepEqual(runs(s), [original.decidedRevision, original.decidedRevision]);
    // wr-proof-lost-on-landing-rebase. Carry the fresh receipt through
    // a real clean rebase and the version hook, with no third run.
    fs.writeFileSync(path.join(s.repoRoot, 'upstream.txt'), 'base advanced\n');
    runGit(s.repoRoot, ['add', 'upstream.txt']);
    runGit(s.repoRoot, ['commit', '-m', 'Advance main']);
    land(s, greeting);
    assert.equal(runGit(s.repoRoot, ['show', 'HEAD:upstream.txt']), 'base advanced');
    assert.equal(runs(s).length, 2);
  }, 'if [[ -f ../runs ]]; then ' + record + '; else ' + record + '; ' + fail + '; fi'));

test('UC-5.1/UC-5.2 missing failed receipt requires fresh diagnostics and evidence for both failures', () =>
  handoff('missingReceipt', s => {
    assert.match(s.px(active(), 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
    const root = s.worktreePath(task);
    const failed = readIntegrationGateResult(root);
    assert.equal(failed?.status, 'failed');
    const pending = status(s);
    assert.equal(pending.latestCheckpoint.name, 'CP-2');
    assert.equal(pending.checkpoints[1].repair.verified, false);
    assert.match(pending.review.recovery.guidance, /px review task-42/);
    fs.unlinkSync(path.resolve(root, runGit(root, ['rev-parse', '--git-path', 'integration-verification-proof.json'])));
    s.px(['review', task]);
    const resumed = approved(s, 2, corrected);
    const [original, next] = resumed.review.history;
    assert.equal(original.decidedRevision, failed.revision);
    assert.deepEqual(runs(s), [failed.revision, failed.revision, next.decidedRevision]);
    const [, first, second] = resumed.checkpoints;
    assert.equal(first.repair.incidentId, failed.gateRunId);
    assert.notEqual(first.repair.incidentId, second.repair.incidentId);
    const passed = readIntegrationGateResult(root);
    assert.equal(passed?.status, 'passed');
    for (const checkpoint of [first, second]) {
      const repair = checkpoint.repair;
      assert.equal(repair.evidenceRecorded, true);
      assert.equal(repair.verified, true);
      const proof = repair.exactSuccessCoverage;
      assert.equal(proof.command, gate);
      assert.equal(proof.verifiedOccurrence.checkpoint, checkpoint.name);
      assert.equal(proof.verifiedOccurrence.failureEvidenceId, repair.incidentId);
      assert.equal(proof.verifiedOccurrence.failureRevision, failed.revision);
      assert.equal(proof.executionRevision, next.decidedRevision);
      assert.equal(proof.execution.id, passed.gateRunId);
    }
  }, gate));
