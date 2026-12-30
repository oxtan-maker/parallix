import test from 'node:test';
import assert from 'node:assert/strict';
import { readIntegrationGateResult } from '../../fixtures/e2e-lifecycle-fixture.js';
import { configureAgents } from '../../fixtures/active-scenario.js';
import { storedHandoff } from '../../fixtures/handoffs.js';
import { record } from '../../fixtures/active-goldens.js';
import { approval, findings, slug } from '../../fixtures/review-goldens.js';
import { active, approved, asReviewer, resume, quoteGreeting, reviewWorkflow, status } from '../../fixtures/review-scenario.js';

const resolve = ['resolve', '--slug', slug, '--actor', 'custom'];
const disputed = ['--finding', 'F2', '--disputed', 'Changing the shell is excluded'];

test('UC-5.3/UC-5.4 a human correction revokes approval and a stale verdict cannot erase the new round', async () => {
  await reviewWorkflow('stale', scenario => {
    const { px, worktreePath } = scenario;
    px(active);
    const first = approved(scenario).history[0];
    const newHead = quoteGreeting(worktreePath(slug));
    assert.match(px(['status', slug]), /Approval no longer covers the branch[\s\S]*Run px review task-42 directly/);
    px(resume);
    const initial = status(px);
    const review = approved(scenario, 'codex', initial);
    assert.equal(review.round, 2);
    const [original, renewed] = review.history;
    assert.equal(original.decidedRevision, first.decidedRevision);
    assert.equal(original.comment, 'Greeting verified');
    assert.equal(original.supersession.revision, newHead);
    assert.equal(renewed.startRevision, newHead);
    assert.notEqual(renewed.decidedRevision, first.decidedRevision);
    assert.equal(renewed.comment, 'New revision checked');

    const receipt = readIntegrationGateResult(worktreePath(slug));
    assert.equal(receipt?.status, 'passed');
    assert.equal(receipt.revision, renewed.decidedRevision);
    const correction = findings.map(value => value === 'codex' ? 'operator' : value);
    assert.match(px(correction), /Recorded request-changes/);
    const changed = status(px);
    assert.equal(changed.review.round, 3);
    const [, prior, current] = changed.review.history;
    assert.equal(prior.revocation.by, 'operator');
    assert.equal(prior.decidedRevision, renewed.decidedRevision);
    assert.equal(current.disposition, 'REQUEST_CHANGES');
    assert.deepEqual(current.findingSummaries, ['Quote the greeting', 'Replace the shell']);
    assert.match(asReviewer(scenario, approval(), 'fail'), /stale reviewer verdict from round 1, current round is 3/);
    px(record('CP-1', 'hello.sh:1', 'Review the disputes'), 'ok', worktreePath(slug));
    px([...resolve, '--finding', 'F1', '--disputed', 'Literal words', ...disputed]);
    const saved = status(px).review;
    assert.deepEqual(saved.history.slice(0, 2), changed.review.history.slice(0, 2));
    assert.deepEqual(saved.history[2].findings, current.findings);
    assert.equal(saved.history[2].disposition, 'REQUEST_CHANGES');
    assert.deepEqual(saved.history[2].pushbacks, ['F1: pushed_back: Literal words', 'F2: pushed_back: Changing the shell is excluded']);
    assert.equal(saved.phase, 'pending-approval');
    // wr-fresh-round-not-opened. All replies dispute the request, so the
    // reviewer must decide a new round even without a new code commit.
    const completed = px(resume);
    assert.ok((completed.match(/Policy-selected integration tests passed/g) ?? []).length <= 1, completed);
    const settled = status(px).review;
    assert.equal(settled.phase, 'approved');
    assert.equal(settled.approvalCoverage.kind, 'covers');
    assert.equal(settled.recovery, null);
    assert.equal(settled.round, 4);
    assert.deepEqual(settled.history.slice(0, 3), saved.history);
    assert.equal(settled.history[3].comment, 'Disputes accepted');
    assert.notEqual(settled.history[3].decidedRevision, receipt.revision);
    assert.deepEqual(readIntegrationGateResult(worktreePath(slug)), receipt);
    px(['integrate', slug, '--dry-run']);
  });
});

test('UC-5.3/UC-5.4 two reviewers can both name F1 and receive separate answers (PX-0046.04)', () =>
  reviewWorkflow('colliding', scenario => {
    const { px } = scenario;
    assert.match(px([...active, '--reviewer', 'codex'], 'fail'), /Workflow owner exited/);
    const before = status(px).review;
    assert.equal(before.disposition, 'REQUEST_CHANGES');
    assert.deepEqual(before.history[0].findings, [
      { id: 'claude:F1', summary: 'Document usage', location: 'README.md:1' },
      { id: 'codex:F1', summary: 'Quote the greeting', location: 'hello.sh:1' },
      { id: 'F2', summary: 'Replace the shell', location: null },
    ]);
    const reply = (id: string, reason: string) => ['--finding', id, '--disputed', reason];
    assert.match(px([...resolve, ...reply('F1', 'Ambiguous'), ...disputed], 'fail'), /Missing resolutions for claude:F1, codex:F1/);
    assert.deepEqual(status(px).review.history, before.history);
    px([...resolve, ...reply('codex:F1', 'No expansion'), ...disputed, ...reply('claude:F1', 'Covered by README')]);
    const answered = status(px).review;
    assert.equal(answered.phase, 'pending-approval');
    assert.deepEqual(answered.history[0].pushbacks, [
      'claude:F1: pushed_back: Covered by README', 'codex:F1: pushed_back: No expansion',
      'F2: pushed_back: Changing the shell is excluded',
    ]);
    assert.deepEqual(answered.history[0].findings, before.history[0].findings);
    assert.equal(answered.approvalCoverage, null);
    assert.match(answered.recovery.guidance, /px review task-42/);
  }));

test('UC-16 qualified F47 answers survive an interrupted selected repair (TASK-2907)', () =>
  reviewWorkflow('qualifiedCollision', scenario => {
    const { px } = scenario;
    const output = px(['active', slug, '--implementer', 'claude', '--reviewer', 'codex'], 'fail');
    const snapshot = JSON.parse(px(['status', slug, '--json']));
    const before = snapshot.review;
    assert.deepEqual(before.history[0].findings, [
      { id: 'codex:F47', summary: 'codex qualified concern', location: 'hello.sh:1' },
      { id: 'custom:F47', summary: 'custom qualified concern', location: 'hello.sh:1' },
    ]);
    assert.match(output, /inherited agent CLI cannot start or resume/);
    assert.doesNotMatch(output, /Missing resolutions for F47/);
    assert.deepEqual(before.history[0].pushbacks, [
      'codex:F47: pushed_back: Codex concern answered',
      'custom:F47: pushed_back: Custom concern answered',
    ]);
    assert.equal(before.history[0].fixes.length, 0);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude'], ['codex', 'custom']);
  }));

test('UC-16 F47 answers must match the stored qualified IDs (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', scenario => {
    const { px } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const before = JSON.parse(px(['status', slug, '--json'])).review;
    const storedBefore = storedHandoff(scenario);
    const reply = (id: string, reason: string) => ['--finding', id, '--disputed', reason];
    const missing = px(['resolve', '--slug', slug, '--actor', 'claude',
      ...reply('codex:F47', 'Codex concern answered')], 'fail');
    assert.match(missing, /Missing resolutions for custom:F47/);
    assert.doesNotMatch(missing, /Missing resolutions for F47/);
    assert.deepEqual(JSON.parse(px(['status', slug, '--json'])).review.history, before.history);

    const complete = ['resolve', '--slug', slug, '--actor', 'claude',
      ...reply('codex:F47', 'Codex concern answered'),
      ...reply('custom:F47', 'Custom concern answered')];
    const extra = px([...complete, ...reply('F47', 'Unqualified duplicate')], 'fail');
    assert.match(extra, /Unexpected resolutions for F47\./);
    assert.deepEqual(storedHandoff(scenario), storedBefore);

    px(complete);
    const persisted = storedHandoff(scenario);
    assert.deepEqual(persisted.history[0].pushbacks, [
      'codex:F47: pushed_back: Codex concern answered',
      'custom:F47: pushed_back: Custom concern answered',
    ]);
    assert.match(JSON.parse(px(['status', slug, '--json'])).review.progress.nextAction, /px review task-42|px integrate/);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 retry exhaustion retains the selected handoff rejection (TASK-2907)', () =>
  reviewWorkflow('qualifiedRetryExhaustion', scenario => {
    const { px } = scenario;
    const output = px(['active', slug, '--implementer', 'claude', '--reviewer', 'codex'], 'fail');
    assert.match(output, /The response must name the selected implementer and the current committed revision/);
    assert.match(output, /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED|retry.*exhausted/i);
    assert.doesNotMatch(output, /Missing resolutions for F47/);
    const snapshot = JSON.parse(px(['status', slug, '--json']));
    assert.deepEqual(snapshot.review.history[0].findings, [
      { id: 'codex:F47', summary: 'codex qualified concern', location: 'hello.sh:1' },
      { id: 'custom:F47', summary: 'custom qualified concern', location: 'hello.sh:1' },
    ]);
    assert.deepEqual(snapshot.review.history[0].pushbacks, []);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude'], ['codex', 'custom']);
  }));

test('UC-5.3 one approval cannot cancel the other independent reviewer’s rejection', () =>
  reviewWorkflow('splitDecision', scenario => {
    const { px } = scenario;
    assert.match(px([...active, '--reviewer', 'codex'], 'fail'), /Workflow owner exited/);
    const review = status(px).review;
    assert.equal(review.phase, 'fixing');
    assert.equal(review.disposition, 'REQUEST_CHANGES');
    assert.equal(review.approvalCoverage, null);
    assert.equal(review.progress.requiredApprovals, 2);
    assert.deepEqual(review.progress.reviewers.map((r: { outcome: string }) => r.outcome).sort(), ['approved', 'changes-requested']);
    assert.deepEqual(review.history[0].findings, [{ id: 'F1', summary: 'Document usage', location: 'README.md:1' }]);
    assert.match(review.recovery.guidance, /px active task-42/);
  }));
