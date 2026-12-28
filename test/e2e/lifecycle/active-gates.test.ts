import test from 'node:test';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { active, assertFinished, status } from '../../fixtures/active-scenario.js';
import { complete, fixed, greeting, record, slug, start } from '../../fixtures/active-goldens.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';

// wr-mixed-repair-evidence-wrong-reader (PX-0074.02): review once stalled
// looking for test output for a step that never ran a gate.
test('UC-3.1 resume review after completing the plan and reach approval without repeating a gate fix', async t => {
  await active('workflowRepair', async scenario => {
    const { px, worktreePath } = scenario;
    const tree = worktreePath(slug);
    await t.test('an unfinished success criterion blocks review and shows how to resume', () => {
      const result = px(start, 'fail');
      assert.match(result, /Success criteria 1 are incomplete/);
      assert.match(result, /Run px review task-42/);
    });
    const interrupted = status(scenario);
    const workflow = interrupted.checkpoints[2].repair;
    assert.deepEqual(interrupted.completedSuccessCriteria, []);
    assert.equal(workflow.command, 'review-preparation');
    assert.equal(workflow.verified, false);
    await t.test('the operator can finish the plan without output from a gate that never ran', () => {
      const captures = path.join(tree, '.workflow', 'recovery-evidence');
      fs.renameSync(captures, captures + '.backup');
      pxSequence(scenario.worker, tree, [
        record('CP-2', 'hello.sh:1 implemented', 'Complete the repair'),
        record('CP-3', 'hello.sh:1 checked', 'Run the greeting gate'),
        complete,
      ]);
    });
    const head = () => runGit(tree, ['rev-parse', 'HEAD']);
    const captures = path.join(tree, '.workflow', 'recovery-evidence', slug);
    await t.test('review reports the failed gate even when the implementer exits successfully on both repair attempts', () => {
      const result = px(['review', slug], 'fail');
      assert.match(result, /Declared gate "bash hello.sh" failed for task-42: wrong-greeting/);
      assert.match(result, /attempt budget spent \(2\)/);
      assert.ok(result.includes('worked from: ' + tree));
      assert.ok(result.includes('captured revision: ' + head()));
      assert.match(result, /exit code: 4/);
      assert.match(result, /Run: px review task-42/);
    });
    const before = status(scenario);
    assert.equal(before.review, null);
    assert.equal(before.checkpoints.length, 4);
    const marker = before.checkpoints[2];
    assert.equal(marker.repair.incidentId, workflow.incidentId);
    assert.equal(marker.goalCheck[0].evidence, 'hello.sh:1 checked');
    const pending = before.checkpoints[3].repair;
    assert.notEqual(pending.incidentId, workflow.incidentId);
    assert.equal(pending.command, 'bash hello.sh');
    assert.equal(pending.occurrence.failureRevision, head());
    assert.equal(pending.verified, false);
    assert.equal(pending.evidenceRecorded, false);
    await t.test('if the failed gate’s output is missing, review asks for it and preserves the checkpoints', () => {
      const revision = head();
      fs.renameSync(captures, captures + '.backup');
      const refusal = px(['review', slug], 'fail');
      assert.match(refusal, /Retained evidence unavailable/);
      assert.match(refusal, /Restore the checkpoint and its original capture/);
      assert.equal(head(), revision);
      assert.deepEqual(status(scenario).checkpoints, before.checkpoints);
      fs.renameSync(captures + '.backup', captures);
    });
    await t.test('recording the fix leaves the gate unverified until it runs again', () => {
      fs.writeFileSync(path.join(tree, 'hello.sh'), greeting['hello.sh']);
      runGit(tree, ['commit', '-am', 'Correct the greeting']);
      px(fixed, 'ok', tree);
      const recorded = status(scenario).checkpoints[3].repair;
      assert.equal(recorded.incidentId, pending.incidentId);
      assert.equal(recorded.evidenceRecorded, true);
      assert.equal(recorded.verified, false);
    });
    // wr-same-gate-evidence-replayed (PX-0070)
    await t.test('review reruns the failed gate on the fixed commit and reaches approval without relaunching the implementer', () => {
      const result = px(['review', slug]);
      assert.match(result, /bash -lc "bash hello.sh"/);
      assert.match(result, /recorded evidence was certified by the exact check/);
      const after = assertFinished(scenario);
      assert.equal(after.checkpoints.length, 4);
      const repaired = after.checkpoints[3];
      assert.equal(repaired.repair.incidentId, pending.incidentId);
      assert.equal(repaired.repair.verified, true);
      const proof = repaired.repair.exactSuccessCoverage;
      assert.equal(proof.missionId, slug);
      assert.equal(proof.worktree, tree);
      assert.equal(runGit(tree, ['show', proof.executionRevision + ':hello.sh']), 'echo Hello World');
      assert.notEqual(proof.executionRevision, pending.occurrence.failureRevision);
      assert.equal(proof.command, 'bash hello.sh');
      assert.equal(proof.execution.producer, 'rebound-exact-verifier');
      assert.equal(proof.execution.exitCode, 0);
      assert.equal(proof.verifiedOccurrence.failureEvidenceId, pending.occurrence.failureEvidenceId);
      assert.equal(repaired.goalCheck[0].evidence, 'hello.sh:1 corrected greeting');
      assert.deepEqual(after.checkpoints[0], interrupted.checkpoints[0]);
      assert.deepEqual(after.checkpoints[2], marker);
    });
  });
});

test('UC-3.1 repair two missing checkpoints in order and switch family on the final attempt (TASK-2835, TASK-2778)', async t => {
  await active('repairFallback', async scenario => {
    await t.test('marking every criterion complete still requires both planned checkpoints', () => {
      const result = scenario.px(['active', slug, '--implementer', 'codex', '--reviewer', 'claude']);
      assert.match(result, /targeted checkpoint repair/);
      assert.match(result, /All 2 planned checkpoint/);
      assert.match(result, /Wrote checked AgentBlock for codex/);
    });
    await t.test('review receives the actual repair implementer and only the original plan', () => {
      const after = assertFinished(scenario, 'custom');
      assert.deepEqual(after.completedSuccessCriteria, [0, 1]);
      assert.equal(after.review.history.length, 1);
      assert.equal(after.review.history[0].implementer, 'custom');
      assert.equal(after.review.history[0].reviewer, 'claude');
      assert.equal(after.checkpoints.length, 2);
      for (const [i, cp] of after.checkpoints.entries()) {
        assert.equal(cp.name, 'CP-' + (i + 1));
        assert.equal(cp.repair, undefined);
        assert.equal(cp.goalCheck.length, 1);
        assert.equal(cp.goalCheck[0].criterionId, 'sc-' + (i + 1));
        assert.equal(cp.goalCheck[0].evidence, 'hello.sh:' + (i + 1));
      }
      const round = JSON.parse(scenario.px(['checkpoint', 'round', '--round', '1'], 'ok', scenario.worktreePath(slug)));
      assert.deepEqual(round.versions, [1, 2]);
      assert.deepEqual(round.checkpoints[0].goalCheck, after.checkpoints[0].goalCheck);
      assert.deepEqual(round.checkpoints[1].goalCheck, after.checkpoints[1].goalCheck);
    });
  });
});
