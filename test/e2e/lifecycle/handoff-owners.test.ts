import { setTimeout as delay } from 'node:timers/promises';
import { duringHandoff } from '../../fixtures/handoffs-live.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { active, approved, handoff, status, storedHandoff } from '../../fixtures/handoffs.js';
import { corrected, finding, greeting, resolveFinding, task } from '../../fixtures/handoffs-goldens.js';
import { activeOperation } from '../../fixtures/active-scenario.js';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import type { GoldenCall } from '../../fixtures/workflow-goldens.js';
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

/** The agent committed its fix and died before it submitted an answer. */
function loseSubmittedAnswer(root: string) {
  fs.rmSync(path.join(root, '.workflow', 'review-responses'), { recursive: true });
}

test('UC-16 an answer submitted before the executor exits is settled without a launch (TASK-2907)', () =>
  handoff('lostRepair', async s => {
    await orphan(s);
    s.expectCalls(Array.from({ length: 3 }, (): GoldenCall => ({
      slug: task, agent: 'codex', role: 'review', owned: true, expect: ['Mode: review.', 'Mission: task-42'],
      launchError: 'inherited agent CLI cannot start or resume',
    })));
    const output = s.px(['review', task], 'fail');
    assert.match(output, /Checking the repair answer already submitted for round 1/);
    assert.doesNotMatch(output, /launching implementer/i);
    const after = status(s).review;
    assert.equal(after.round, 2);
    assert.equal(after.approvalCoverage, null);
    assert.deepEqual(after.history[0].fixes, ['F1: CHANGES_MADE — Added bang in hello.sh:1']);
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
    loseSubmittedAnswer(root);
    // Explicit operator resume retries the original unanswered repair once. A launch impediment must
    // remain actionable without changing the round, findings, or committed repair.
    s.expectCalls([{
      slug: task, agent: 'custom', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      launchError: 'inherited agent CLI cannot start or resume',
    }]);
    const output = s.px(['review', task], 'fail');
    assert.match(output, /inherited agent CLI cannot start or resume/);
    const after = status(s).review;
    assert.equal(after.phase, 'fixing');
    assert.equal(after.history.length, 1);
    assert.deepEqual(after.history[0].fixes, []);
    assert.equal(commits(), repair);
  }));

test('UC-16 direct resume rejects an equivalent rebase as a fix (TASK-2907)', () =>
  handoff('lostRepair', async s => {
    const pending = await orphan(s);
    const [rejected] = pending.review.history;
    const root = s.worktreePath(task);
    runGit(root, ['reset', '--hard', rejected.decidedRevision]);
    fs.writeFileSync(path.join(s.repoRoot, 'upstream.txt'), 'Substantive upstream change\n');
    runGit(s.repoRoot, ['add', 'upstream.txt']);
    runGit(s.repoRoot, ['commit', '-m', 'Advance the target branch']);
    runGit(root, ['rebase', 'main']);
    const rebased = runGit(root, ['rev-parse', 'HEAD']);
    assert.notEqual(rebased, rejected.decidedRevision);
    assert.equal(runGit(root, ['show', 'HEAD:hello.sh']), greeting.trim());
    s.expectCalls([{
      slug: task, agent: 'custom', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      px: [resolveFinding],
    }, ...Array.from({ length: 2 }, (): GoldenCall => ({
      slug: task, agent: 'custom', role: 'execute',
      expect: ['The selected act-on-review handoff was rejected', 'did not change the reviewed content'],
      px: [resolveFinding],
    }))]);
    const refused = s.px(['review', task], 'fail');
    assert.match(refused, /did not change the reviewed content.*Commit the fix.*dispute the finding/);
    const unanswered = status(s).review;
    assert.equal(unanswered.phase, 'fixing');
    assert.equal(unanswered.round, 1);
    assert.equal(unanswered.approvalCoverage, null);
    assert.deepEqual(unanswered.history[0].findingSummaries, rejected.findingSummaries);
    assert.deepEqual(unanswered.history[0].fixes, []);
    assert.match(unanswered.progress.nextAction, /(?:[Ii]mplementer|[Rr]epair)/);

  }));

test('UC-16 completed fix at interrupted HEAD is accepted on direct resume (TASK-2907)', () =>
  handoff('lostRepair', async s => {
    const pending = await orphan(s);
    const [rejected] = pending.review.history;
    const root = s.worktreePath(task);
    const repair = runGit(root, ['log', '--format=%H', rejected.decidedRevision + '..HEAD', '--', 'hello.sh']);
    assert.match(repair, /^[0-9a-f]{40}$/);
    loseSubmittedAnswer(root);
    s.expectCalls([{
      slug: task, agent: 'custom', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      px: [resolveFinding],
    }, {
      slug: task, agent: 'codex', role: 'review', owned: true, expect: ['Mode: review.', 'Mission: task-42'],
      launchError: 'inherited agent CLI cannot start or resume',
    }, {
      slug: task, agent: 'codex', role: 'review', owned: true, expect: ['Mode: review.', 'Mission: task-42'],
      launchError: 'inherited agent CLI cannot start or resume',
    }, {
      slug: task, agent: 'codex', role: 'review', owned: true, expect: ['Mode: review.', 'Mission: task-42'],
      launchError: 'inherited agent CLI cannot start or resume',
    }]);
    const output = s.px(['review', task], 'fail');
    assert.doesNotMatch(output, /A claimed code fix needs a new committed revision/);
    const after = status(s);
    assert.deepEqual(after.review.history[0].fixes, ['F1: CHANGES_MADE — Added bang in hello.sh:1']);
    assert.deepEqual(storedHandoff(s).history[0].fixes, after.review.history[0].fixes);
    assert.equal(runGit(root, ['log', '--format=%H', rejected.decidedRevision + '..HEAD', '--', 'hello.sh']), repair);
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
