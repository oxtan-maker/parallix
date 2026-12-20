import test from 'node:test';
import assert from 'node:assert/strict';
import { active, approved, handoff, head, land, status, storedHandoff } from '../../fixtures/handoffs.js';
import { answerBoth, corrected, finding, greeting, requestBoth, resolveFinding, task } from '../../fixtures/handoffs-goldens.js';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { duringHandoff, hold } from '../../fixtures/handoffs-live.js';
import type { Scenario } from '../../fixtures/workflow-scenario.js';

function verifyExchange(s: Scenario) {
  const snapshot = approved(s, 2, corrected);
  const [first, second] = snapshot.review.history;
  assert.equal(first.reviewer, 'codex');
  assert.equal(first.implementer, 'custom');
  assert.equal(first.disposition, 'REQUEST_CHANGES');
  assert.deepEqual(first.findings, [{ id: 'F1', summary: finding, location: null }]);
  assert.equal(first.fixes.length, 1);
  assert.match(first.fixes[0], /^F1: CHANGES_MADE/);
  const root = s.worktreePath(task);
  assert.equal(runGit(root, ['show', first.decidedRevision + ':hello.sh']), greeting.trim());
  assert.equal(runGit(root, ['show', second.startRevision + ':hello.sh']), corrected.trim());
  assert.equal(snapshot.latestCheckpoint.nextAction, 'Review punctuation');
  assert.equal(snapshot.latestCheckpoint.goalCheck[0].criterionId, 'sc-1');
  return snapshot;
}

test('UC-16/17 restart on both sides of a committed repair (PX-0087, PX-0078.02)', async t =>
  handoff('successor', async s => {
    // px-0082.09-minimumStops-08. F1 still needs an answer after the failed turn.
    assert.match(s.px(active(), 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
    const rejected = status(s);
    assert.equal(rejected.missionStatus, 'active');
    assert.equal(rejected.review.phase, 'fixing');
    assert.equal(rejected.review.recovery.humanStop, 'IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED');
    assert.match(rejected.review.recovery.guidance, /implementer.*valid response.*retries.*Resume review/i);
    assert.deepEqual(rejected.review.history[0].fixes, []);
    assert.deepEqual(rejected.review.history[0].findingSummaries, [finding]);
    const original = readIntegrationGateResult(s.worktreePath(task));
    assert.equal(original?.status, 'passed');
    assert.equal(original.revision, rejected.review.history[0].decidedRevision);

    await t.test('recover unanswered findings and reject a late resolution (wr-stale-round-repair-write)', async () => {
      const { output: late, observed: pending } = await duringHandoff(s, 'resolution', () => {
        const stopped = s.px(['review', task, '--verbose'], 'fail');
        assert.match(stopped, /REVIEWER_ARTIFACT_RETRY_EXHAUSTED/);
        assert.doesNotMatch(stopped, /Implementation complete/);
        assert.match(stopped, /Command: px review task-42 --verbose /);
        return status(s);
      });
      assert.match(late, /stale write/);
      assert.ok(late.includes(`expected version ${rejected.version}, found ${pending.version}`), late);
      const [answered, next] = pending.review.history;
      assert.equal(pending.review.round, 2);
      assert.equal(pending.review.recovery.humanStop, 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
      assert.match(pending.review.recovery.guidance, /reviewer.*valid verdict.*retries.*Resume review/i);
      assert.equal(answered.decidedRevision, original.revision);
      assert.match(answered.fixes[0], /^F1: CHANGES_MADE/);
      assert.equal(next.decidedRevision, null);
      assert.equal(next.disposition, null);
      assert.deepEqual(next.findingSummaries, []);
      assert.equal(pending.review.approvalCoverage, null);
      assert.equal(runGit(s.worktreePath(task), ['show', next.startRevision + ':hello.sh']), corrected.trim());
      assert.deepEqual(storedHandoff(s).history, pending.review.history);

      // wr-recover-fixing-from-pending. Resume the successor without another fix.
      s.px(['review', task]);
      const resumed = verifyExchange(s);
      assert.equal(resumed.review.recovery, null);
      assert.deepEqual(resumed.review.history[0], answered);
      assert.equal(resumed.review.history[1].startRevision, next.startRevision);
    });

    await t.test('land once without reopening approval on retry (wr-integ-bookkeeping-tries-approve)', () => {
      const { done } = land(s, corrected);
      const squash = runGit(s.repoRoot, ['rev-parse', 'HEAD']);
      assert.match(s.px(['integrate', task]), /already integrated/);
      assert.equal(runGit(s.repoRoot, ['rev-parse', 'HEAD']), squash);
      assert.equal(storedHandoff(s).closedAt, done.closedAt);
      assert.equal(s.postIntegrateHookLines().length, 1);
    });
  }));

test('UC-16/17 preserve mixed replies when the reviewer repeats an answered request (PX-0041.02)', () =>
  handoff('mixedAnswers', async s => {
    assert.match(s.px(active(), 'fail'), /Workflow owner exited/);
    const root = s.worktreePath(task);
    const revision = head(root);
    const interrupted = status(s);
    assert.equal(interrupted.review.phase, 'fixing');
    assert.deepEqual(interrupted.review.history[0].findings, [
      { id: 'F1', summary: finding, location: null },
      { id: 'F2', summary: 'Keep the greeting portable', location: 'hello.sh:1' },
    ]);
    assert.match(s.px(resolveFinding, 'fail'), /Missing resolutions for F2/);
    assert.equal(storedHandoff(s).version, interrupted.version);
    assert.match(s.px(['resolve', '--actor', 'custom', ...answerBoth], 'ok', root), /Recorded 2 resolution/);
    const answered = status(s).review;
    assert.equal(answered.phase, 'pending-approval');
    const [first] = answered.history;
    assert.deepEqual(first.fixes, ['F1: CHANGES_MADE — Added bang in hello.sh:1']);
    assert.deepEqual(first.pushbacks, ['F2: pushed_back: POSIX echo already works']);

    assert.match(answered.recovery.guidance, /px review task-42/);

    // Replay the agent verdict after admission returns the mission to review,
    // before preparation opens round 2. A direct operator submission is a correction.
    await duringHandoff(s, 'preparation', () => {
      const admitted = status(s);
      assert.equal(admitted.missionStatus, 'review');
      assert.deepEqual(admitted.review.history, answered.history);
      assert.match(s.px(['--fixture-automatic', ...requestBoth]), /implementer has already answered this request/);
      const replay = storedHandoff(s);
      assert.equal(replay.version, admitted.version);
      assert.equal(replay.missionStatus, 'review');
      assert.deepEqual(replay.history, answered.history);
      assert.equal(head(root), revision);
    });
    const [prior, next] = approved(s, 2, corrected).review.history;
    assert.deepEqual(prior, first);
    assert.deepEqual(next.findingSummaries, []);
    assert.deepEqual(next.fixes, []);
    assert.deepEqual(next.pushbacks, []);
  }, "if [[ $(bash hello.sh) == 'Hello World!' ]]; then " + hold('preparation') + '; fi'));

test('UC-16/17 the reviewer who takes over a repair cannot approve it (PX-0068.03, TASK-2872.02)', () =>
  handoff('repairQuota', s => {
    const output = s.px(active());
    assert.match(output, /implementer fell back from custom to codex/);
    const snapshot = approved(s, 2, corrected, task, 'claude', 'codex');
    assert.equal(snapshot.assignee, 'codex');
    const [repaired, independent] = snapshot.review.history;
    assert.equal(repaired.reviewer, 'codex');
    assert.equal(repaired.implementer, 'codex');
    assert.equal(repaired.disposition, 'CHANGES_MADE');
    assert.deepEqual(repaired.findings, [{ id: 'F1', summary: finding, location: null }]);
    assert.equal(repaired.fixes.length, 1);
    assert.match(repaired.fixes[0], /^F1: CHANGES_MADE/);
    assert.notEqual(repaired.decidedRevision, independent.decidedRevision);
    assert.deepEqual(snapshot.review.progress.selected, ['claude']);
    assert.equal(snapshot.review.sameAgentReview, false);
    assert.equal(snapshot.review.recovery, null);
  }));
