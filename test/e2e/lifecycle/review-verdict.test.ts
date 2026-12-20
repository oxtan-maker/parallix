import test from 'node:test';
import assert from 'node:assert/strict';
import { approval, slug } from '../../fixtures/review-goldens.js';
import { active, approved, asReviewer, resume, reviewWorkflow, status } from '../../fixtures/review-scenario.js';

test('UC-4 a saved verdict survives a nonzero reviewer exit without a second launch (TASK-2845)', () =>
  reviewWorkflow('verdictBeforeExit', scenario => {
    const { px } = scenario;
    px(active);
    const before = approved(scenario);
    assert.equal(before.history[0].comment, 'Greeting verified');
    px(resume);
    assert.deepEqual(approved(scenario).history, before.history);
  }));

test('UC-16 conflicting and duplicate findings leave the reviewer free to correct the verdict', () =>
  reviewWorkflow('correctedVerdict', scenario => {
    scenario.px(active);
    const review = approved(scenario);
    assert.equal(review.history[0].comment, 'Checked and corrected');
    assert.deepEqual(review.history[0].findingSummaries, []);
    assert.deepEqual(review.history[0].fixes, []);
    assert.equal(review.round, 1);
  }));

test('UC-16 a late approval and a blocked reply cannot close outstanding findings', () =>
  reviewWorkflow('rejected', scenario => {
    const { px } = scenario;
    assert.match(px(active, 'fail'), /Workflow owner exited/);
    const before = status(px).review;
    assert.equal(before.phase, 'fixing');
    assert.match(asReviewer(scenario, approval()), /the round decision already stands/);
    const late = status(px).review;
    assert.equal(late.phase, 'fixing');
    assert.equal(late.disposition, 'REQUEST_CHANGES');
    assert.deepEqual(late.history, before.history);
    const answer = ['resolve', '--slug', slug, '--actor', 'custom'];
    const f1 = ['--finding', 'F1', '--disputed', 'No expansion'];
    const f2 = ['--finding', 'F2', '--disputed', 'Shell is required'];
    assert.match(px([...answer, ...f1, ...f1, ...f2], 'fail'), /exactly one resolution per finding/);
    assert.match(px([...answer, '--blocked', 'Awaiting portability decision']), /Recorded/);
    const blocked = status(px).review;
    assert.deepEqual(blocked.history[0].findings, before.history[0].findings);
    assert.deepEqual(blocked.history[0].fixes, []);
    assert.equal(blocked.approvalCoverage, null);
    assert.match(blocked.recovery.guidance, /px (active|review) task-42/);
    px([...answer, ...f1, ...f2]);
    const answered = status(px).review;
    assert.equal(answered.phase, 'pending-approval');
    assert.deepEqual(answered.history[0].pushbacks, ['F1: pushed_back: No expansion', 'F2: pushed_back: Shell is required']);
  }));

test('UC-4 replaying one approval cannot satisfy the other reviewer’s obligation', () =>
  reviewWorkflow('replay', scenario => {
    const { px } = scenario;
    assert.match(px([...active, '--reviewer', 'codex'], 'fail'), /exhausted/);
    const pending = status(px).review;
    assert.equal(pending.progress.requiredApprovals, 2);
    assert.equal(pending.awaitingApprovals, 1);
    assert.equal(pending.recovery.humanStop, 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
    assert.equal(pending.approvalCoverage, null);
    assert.equal(pending.history[0].decidedRevision, null);
    assert.match(pending.recovery.guidance, /px review task-42/);
    px(resume);
    const saved = approved(scenario, 'claude');
    assert.equal(saved.round, 1);
    assert.equal(saved.progress.requiredApprovals, 2);
    assert.deepEqual(saved.progress.reviewers.map((r: { outcome: string }) => r.outcome), ['approved', 'approved']);
    assert.equal(saved.history[0].decidedRevision, pending.progress.revision);
  }));
