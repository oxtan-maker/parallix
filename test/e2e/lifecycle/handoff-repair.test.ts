import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { active, approved, handoff, head, land, status, storedHandoff } from '../../fixtures/handoffs.js';
import { answerBoth, corrected, finding, greeting, requestBoth, resolveFinding, task } from '../../fixtures/handoffs-goldens.js';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { duringHandoff, hold } from '../../fixtures/handoffs-live.js';
import { pxSequence } from '../../fixtures/workflow-commands.js';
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

test('UC-5.3/UC-5.4 restart on both sides of a committed repair (PX-0087, PX-0078.02)', async t =>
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

test('UC-5.3/UC-5.4 preserve mixed replies when the reviewer repeats an answered request (PX-0041.02)', () =>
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

test('UC-5.3/UC-5.4 the reviewer who takes over a repair cannot approve it (PX-0068.03, TASK-2872.02)', () =>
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

test('UC-5.3/UC-5.4 inherited refusal returns the selected response to the parent (PX-0125)', () =>
  handoff('selectedHandoff', s => {
    s.px(active());
    const snapshot = approved(s, 2, corrected);
    const [answered, next] = snapshot.review.history;
    assert.deepEqual(answered.fixes, ['F1: CHANGES_MADE — Added bang in hello.sh:1']);
    assert.deepEqual(answered.pushbacks, ['F2: pushed_back: POSIX echo already works']);
    assert.equal(answered.disposition, 'REQUEST_CHANGES');
    assert.equal(next.disposition, 'APPROVED');
    assert.equal(snapshot.review.recovery, null);
    assert.deepEqual(storedHandoff(s).history, snapshot.review.history);

    s.worker.env.PARALLIX_AGENT_LAUNCH = '1';
    const unknown = s.px(['review', task, '--submit'], 'fail', s.worktreePath(task));
    assert.match(unknown, /Follow your assigned prompt and return to the parent workflow. Inspect px status task-42/);
    assert.doesNotMatch(unknown, /px resolve|--actor|--submit-review|recorded stop/);
    delete s.worker.env.PARALLIX_AGENT_LAUNCH;
    assert.deepEqual(status(s).review.history, snapshot.review.history);
  }));

for (const [scenario, entry] of [
  ['selectedBlocker', 'initial'],
  ['resumedBlocker', 'resumed'],
] as const) {
  test(`UC-5.3/UC-5.4 the parent receives BLOCKED and keeps findings open (${entry} repair, PX-0125)`, () => handoff(scenario, async s => {
    let output: string;
    let responseId: string | undefined;
    if (entry === 'resumed') {
      // Re-entry selects a new repair with its own response identity.
      assert.match(s.px(active(), 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
      output = s.px(['review', task], 'fail');
    } else {
      const responses = join(s.worktreePath(task), '.workflow', 'review-responses');
      const pending = await duringHandoff(s, 'agent', () => {
        const files = readdirSync(responses);
        assert.equal(files.length, 1);
        const match = /^task-42-response-([\da-f-]{36})\.json$/.exec(files[0]);
        assert.ok(match, files[0]);
        return match[1];
      });
      output = pending.output;
      responseId = pending.observed;
      assert.deepEqual(readdirSync(responses), []);
    }
    assert.match(output, /implementer reported BLOCKED/i);
    const stopped = status(s).review;
    assert.equal(stopped.round, 1);
    assert.equal(stopped.phase, 'fixing');
    assert.equal(stopped.disposition, 'BLOCKED');
    assert.equal(stopped.approvalCoverage, null);
    const [first] = stopped.history;
    assert.deepEqual(first.findings.map((item: { id: string }) => item.id), ['F1', 'F2']);
    assert.deepEqual(first.fixes, []);
    assert.deepEqual(first.pushbacks, []);
    assert.match(stopped.recovery.guidance, /px (active|review) task-42/);
    if (responseId) {
      // Recheck the same response identity after the parent releases ownership.
      const env = { ...s.worker.env,
        FORGEJO_USER: 'custom',
        PARALLIX_AGENT_LAUNCH: '1',
        PARALLIX_AGENT_MISSION: task,
        PARALLIX_AGENT_STEP: 'act-on-review',
        PARALLIX_REVIEW_RESPONSE_ROUND: String(stopped.round),
        PARALLIX_REVIEW_RESPONSE_ID: responseId,
      };
      const [refusal] = pxSequence({ entry: s.worker.entry, env }, s.worktreePath(task), [{
        args: ['review', task, '--submit'],
        refusal: ['The parent workflow owns execution', 'Your blocker was recorded. Return to the parent workflow for blocker handling.'],
      }]);
      assert.doesNotMatch(refusal, /answer all outstanding findings|including BLOCKED/);
      assert.deepEqual(status(s).review.history, stopped.history);
    }
  }));
}

for (const [scenario, entry] of [
  ['selectedParkedEvent', 'initial'],
  ['resumedParkedEvent', 'resumed'],
] as const) {
  test(`UC-5.3/UC-5.4 a PARKED event alone leaves findings open (${entry} repair, PX-0125)`, () => handoff(scenario, s => {
    const first = s.px(active(), 'fail');
    assert.match(first, /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
    if (entry === 'resumed') {
      assert.match(s.px(['review', task], 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
    }
    // The event guides the agent back to the parent. The selected response
    // still needs to pass the parent’s handoff validation.
    const stopped = status(s).review;
    assert.equal(stopped.round, 1);
    assert.equal(stopped.phase, 'fixing');
    assert.equal(stopped.approvalCoverage, null);
    assert.deepEqual(stopped.history[0].findings.map((item: { id: string }) => item.id), ['F1', 'F2']);
    assert.deepEqual(stopped.history[0].fixes, []);
    assert.deepEqual(stopped.history[0].pushbacks, []);
    assert.match(stopped.recovery.guidance, /Resume review/i);
  }));
}

test('UC-5.3/UC-5.4 a resumed PUSHBACK_ALL reply returns to the parent for reconciliation (PX-0125)', () =>
  handoff('resumedPushback', s => {
    assert.match(s.px(active(), 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
    const root = s.worktreePath(task);
    const receipt = readIntegrationGateResult(root);
    assert.equal(receipt?.status, 'passed');
    const output = s.px(['review', task]);
    assert.match(output, /implementer disposition = PUSHBACK_ALL/);
    assert.match(output, /Continuing to reviewer re-review round 2/);
    const { review } = status(s);
    assert.equal(review.round, 2);
    assert.equal(review.phase, 'approved');
    const [answered, next] = review.history;
    assert.deepEqual(answered.findings.map((item: { id: string }) => item.id), ['F1', 'F2']);
    assert.deepEqual(answered.fixes, []);
    assert.deepEqual(answered.pushbacks, [
      'F1: pushed_back: The existing greeting is required by callers',
      'F2: pushed_back: POSIX echo already works',
    ]);
    assert.equal(next.reviewer, 'codex');
    assert.equal(next.disposition, 'APPROVED');
    assert.deepEqual(review.approvalCoverage, { kind: 'covers', round: 2, approvedRevision: next.decidedRevision });
    assert.equal(runGit(root, ['show', `${next.decidedRevision}:hello.sh`]), greeting.trim());
    assert.deepEqual(readIntegrationGateResult(root), receipt);
  }));

for (const [scenario, entry, disposition] of [
  ['selectedPauseAfterResolution', 'initial', 'BLOCKED'],
  ['resumedPauseAfterResolution', 'resumed', 'PARKED'],
] as const) {
  test(`UC-5.3/UC-5.4 a later ${disposition} takes precedence in refusal guidance (${entry} repair, PX-0125)`, () =>
    handoff(scenario, s => {
      if (entry === 'resumed') {
        assert.match(s.px(active(), 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED/);
        s.px(['review', task]);
      } else {
        s.px(active());
      }
      const { review } = approved(s, 2, corrected);
      assert.equal(review.recovery, null);
      const [answered] = review.history;
      assert.deepEqual(answered.fixes, ['F1: CHANGES_MADE — Added bang in hello.sh:1']);
      assert.deepEqual(answered.pushbacks, ['F2: pushed_back: POSIX echo already works']);
    }));
}
