import { setTimeout as delay } from 'node:timers/promises';
import { duringHandoff } from '../../fixtures/handoffs-live.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { active, approved, handoff, status, storedHandoff } from '../../fixtures/handoffs.js';
import { corrected, finding, greeting, task } from '../../fixtures/handoffs-goldens.js';
import { activeOperation } from '../../fixtures/active-scenario.js';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import type { Scenario } from '../../fixtures/workflow-scenario.js';

async function orphan(s: Scenario) {
  const output = s.px(active(), 'fail');
  assert.match(output, /Workflow owner exited at generation 1/);
  const operation = await activeOperation(s);
  assert.equal(operation?.phase, 'interrupted');
  assert.equal(operation.command, 'active:execute');
  const pending = status(s);
  assert.equal(pending.review.recovery.action, 'acknowledge-and-resume');
  assert.match(pending.review.recovery.guidance, /orphaned.*Resume with px review task-42/);
  assert.equal(pending.review.approvalCoverage, null);
  assert.equal(pending.review.round, 1);
  return pending;
}

test('UC-8.3 recover the orphaned automatic reviewer in its original round (wr-round-orphan-no-recovery)', () =>
  handoff('lostReviewer', async s => {
    const pending = await orphan(s);
    assert.equal(pending.review.phase, 'reviewing');
    const original = pending.review.history[0];
    assert.equal(original.decidedRevision, null);
    // wr-detached-review-client-fences-verdict. The client goes away
    // before the reviewer submits. The replacement executor still owns it.
    const { observed: live } = await duringHandoff(s, 'verdict', async clientPid => {
      const current = await activeOperation(s);
      assert.equal(current?.command, 'review:submit');
      assert.equal(current.phase, 'executing');
      assert.equal(current.invocation, undefined);
      assert.equal(current.reviewOperatorResume?.actor, 'operator');
      assert.ok(current.launcher && current.owner);
      assert.notEqual(current.launcher.pid, clientPid);
      assert.notEqual(current.launcher.pid, current.owner.pid);
      assert.match(s.px(['review', task], 'fail'), /Workflow .* owns this mission/);
      assert.equal((await activeOperation(s))?.id, current.id);
      assert.equal(storedHandoff(s).history[0].decidedRevision, null);
      return current;
    });
    const deadline = Date.now() + 12000;
    let settled = await activeOperation(s);
    while (settled?.phase === 'executing' && Date.now() < deadline) {
      await delay(50);
      settled = await activeOperation(s);
    }
    assert.equal(settled?.phase, 'completed');
    assert.equal(settled.id, live.id);
    assert.equal(settled.generation, live.generation);
    const resumed = approved(s, 1, greeting);
    assert.equal(resumed.review.recovery, null);
    assert.equal(resumed.review.history[0].startRevision, original.startRevision);
    assert.deepEqual(resumed.checkpoints, pending.checkpoints);
  }));

test('UC-5.3/UC-5.4 the repair executor exits after commit but before the round accepts the answer (PX-0087)', () =>
  handoff('lostRepair', async s => {
    const pending = await orphan(s);
    assert.equal(pending.review.phase, 'fixing');
    const [rejected] = pending.review.history;
    assert.deepEqual(rejected.findingSummaries, [finding]);
    assert.deepEqual(rejected.fixes, []);
    const root = s.worktreePath(task);
    const commits = () => runGit(root, ['log', '--format=%H', rejected.decidedRevision + '..HEAD', '--', 'hello.sh']);
    const repair = commits();
    assert.match(repair, /^[0-9a-f]{40}$/);
    assert.equal(runGit(root, ['show', repair + ':hello.sh']), corrected.trim());
    // Resume authorizes continuation only: the policy selects no repair for the stale fixing phase, so no
    // implementer relaunches and the committed repair stays exactly as it was until the response is recorded.
    s.px(['review', task]);
    const after = status(s).review;
    assert.equal(after.phase, 'fixing');
    assert.equal(after.history.length, 1);
    assert.deepEqual(after.history[0].fixes, []);
    assert.equal(commits(), repair);
  }));

test('UC-3.2 one quota failure and one accepted review require operator resume without self-review', () =>
  handoff('reviewerQuota', s => {
    const output = s.px(active(), 'fail');
    assert.match(output, /selected codex, claude.*approvals required 2/);
    assert.match(output, /codex.*typed: agent-quota/);
    const pending = status(s).review;
    assert.equal(pending.recovery.humanStop, 'REVIEWER_NON_APPROVAL');
    assert.equal(pending.approvalCoverage, null);
    assert.equal(pending.history[0].decidedRevision, null);
    assert.deepEqual(pending.progress.selected, ['claude']);
    const receipt = readIntegrationGateResult(s.worktreePath(task));
    assert.equal(receipt?.status, 'passed');
    s.px(['review', task]);
    const resumed = approved(s, 1, greeting, task, 'claude').review;
    assert.equal(resumed.sameAgentReview, false);
    assert.equal(resumed.recovery, null);
    assert.equal(resumed.history[0].decidedRevision, receipt.revision);
    assert.equal(readIntegrationGateResult(s.worktreePath(task))?.gateRunId, receipt.gateRunId);
  }));
