import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { approval, findings, slug } from '../../fixtures/review-goldens.js';
import { authorChangeRequest, formalVerdict, repairPublication } from '../../fixtures/review-publication-goldens.js';
import { record } from '../../fixtures/active-goldens.js';
import { requestChange, resolveFinding, task } from '../../fixtures/handoffs-goldens.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { asReviewer, prepareRound, quoteGreeting, resume, reviewWorkflow, status } from '../../fixtures/review-scenario.js';
import { configureAgents } from '../../fixtures/active-scenario.js';
import type { ReviewFinding } from '../../../src/domain/review.js';

function enablePublication(repoRoot: string, tree: string) {
  const config = path.join(tree, 'workflow.config.json');
  const settings = JSON.parse(fs.readFileSync(config, 'utf8'));
  settings.adapters.review.provider = 'forgejo';
  fs.writeFileSync(config, JSON.stringify(settings));
  const tokens = path.join(repoRoot, '.forgejo-local', 'tokens');
  fs.mkdirSync(tokens, { recursive: true });
  return tokens;
}

function providerRound(scenario: Parameters<typeof prepareRound>[0]) {
  const { tree, revision } = prepareRound(scenario);
  const tokens = enablePublication(scenario.repoRoot, tree);
  fs.writeFileSync(path.join(tokens, 'codex'), 'fixture-token');
  return { tree, revision };
}

test('UC-5.3/UC-5.4 dry-run resume leaves an unrecorded provider repair unapplied (PX-0123.02)', () =>
  reviewWorkflow('manual', scenario => {
    const { px, repoRoot, worker, expectPublication } = scenario;
    const { tree } = prepareRound(scenario);
    asReviewer(scenario, requestChange);
    const before = status(px);
    assert.equal(before.review.phase, 'fixing');
    assert.deepEqual(before.review.history[0].fixes, []);
    const candidate = runGit(tree, ['rev-parse', 'HEAD']);
    const tokens = enablePublication(repoRoot, tree);
    fs.writeFileSync(path.join(tokens, 'custom'), 'fixture-token');
    fs.writeFileSync(path.join(tokens, 'codex'), 'fixture-token');
    delete worker.env.PARALLIX_TEST_NO_FORGEJO;
    const disposition = { id: 21, user: { login: 'custom' },
      body: 'Autonomous review disposition: CHANGES_MADE', created_at: new Date().toISOString() };
    const correction = { id: 22, user: { login: 'operator' }, state: 'REQUEST_CHANGES',
      body: 'Keep the greeting portable', commit_id: candidate, submitted_at: disposition.created_at };
    for (const withCorrection of [false, true]) {
      expectPublication([
        { forgejo: 'GET /pulls/main/mission/task-42', status: 200, reply: { number: 17, state: 'open' } },
        { forgejo: 'GET /issues/17/comments?limit=50&page=1', status: 200, reply: [disposition] },
        { forgejo: 'GET /issues/17/comments?limit=50&page=2', status: 200, reply: [] },
        { forgejo: 'GET /pulls/17/reviews?limit=50&page=1', status: 200, reply: withCorrection ? [correction] : [] },
        ...(withCorrection ? [
          { forgejo: 'GET /pulls/17/reviews?limit=50&page=2', status: 200, reply: [] },
          { forgejo: 'GET /pulls/17/reviews/22/comments', status: 200, reply: [] },
        ] : [
          { forgejo: 'GET /pulls/null/reviews', status: 200, reply: [] },
        ]),
        { forgejo: 'GET /issues/null/comments', status: 200, reply: [disposition] },
      ]);
      const output = px([...resume, '--dry-run']);
      assert.match(output, withCorrection ? /DRY-RUN: implementer .* act-on-review prompt/ :
        /the policy did not select a repair; no implementer was launched/);
    }
    const after = status(px);
    assert.equal(after.version, before.version);
    assert.deepEqual(after.review, before.review);
    assert.equal(runGit(tree, ['rev-parse', 'HEAD']), candidate);
  }));

test('UC-16 provider-only disposition cannot answer an unanswered direct retry (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', scenario => {
    const { px, repoRoot, worker, expectPublication, expectCalls, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const tree = worktreePath(slug);
    const before = status(px).review;
    assert.deepEqual(before.history[0].findings.map((finding: ReviewFinding) => finding.id), ['codex:F47', 'custom:F47']);
    quoteGreeting(tree);
    const tokens = enablePublication(repoRoot, tree);
    fs.writeFileSync(path.join(tokens, 'custom'), 'custom-fixture');
    for (const user of ['codex', 'claude']) { fs.writeFileSync(path.join(tokens, user), 'fixture-token'); }
    delete worker.env.PARALLIX_TEST_NO_FORGEJO;
    worker.env.FORGEJO_URL = 'http://forgejo.invalid';
    const disposition = { id: 21, user: { login: 'claude' },
      body: 'Autonomous review disposition: CHANGES_MADE', created_at: new Date().toISOString() };
    expectPublication([
      { forgejo: 'GET http://forgejo.invalid/', status: 200, reply: null },
      { forgejo: 'GET /pulls/main/mission/task-42', status: 200, reply: { number: 17, state: 'open' } },
      { forgejo: 'GET /pulls/17', status: 200, reply: { number: 17, state: 'open' } },
      { forgejo: 'GET /pulls/main/mission/task-42', status: 200, reply: { number: 17, state: 'open' } },
      { forgejo: 'GET /issues/17/comments?limit=50&page=1', status: 200, reply: [disposition] },
      { forgejo: 'GET /issues/17/comments?limit=50&page=2', status: 200, reply: [] },
      { forgejo: 'GET /pulls/17/reviews?limit=50&page=1', status: 200, reply: [] },
      { forgejo: 'GET /issues/17/comments', status: 200, reply: [disposition] },
    ]);
    expectCalls([{
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      launchError: 'inherited agent CLI cannot start or resume',
    }]);
    const output = px(resume, 'fail');
    assert.match(output, /inherited agent CLI cannot start or resume/);
    assert.doesNotMatch(output, /Skipping implementer launch/);
    const after = status(px).review;
    assert.deepEqual(after.history[0].fixes, []);
    assert.deepEqual(after.history[0].pushbacks, []);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-8.2 keep a completed fix and publish only missing comments after Forgejo access returns (TASK-2905, PX-0121)', () =>
  reviewWorkflow('manual', scenario => {
    const { px, repoRoot, worker, expectCalls, expectPublication } = scenario;
    const { tree, revision: reviewedRevision } = prepareRound(scenario);
    asReviewer(scenario, requestChange);
    const revision = quoteGreeting(tree);
    px(record('CP-1', 'hello.sh:1'), 'ok', tree);
    const tokens = enablePublication(repoRoot, tree);
    const retry = ['review', task, '--dry-run'];
    const missing = /No Forgejo token found.*custom.*fixture.*px setup-review/;
    assert.match(px([...resolveFinding, '--revision', reviewedRevision], 'fail'), missing);
    assert.match(px(retry, 'fail'), missing);
    const pending = status(px).review;
    assert.equal(pending.phase, 'pending-approval');
    assert.equal(pending.disposition, 'CHANGES_MADE');
    assert.deepEqual(pending.history[0].fixes, ['F1: CHANGES_MADE — Added bang in hello.sh:1']);
    assert.equal(pending.publicationGaps.length, 2);
    assert.equal(pending.publicationGaps[0].revision, revision);

    const calls = repairPublication(revision);
    fs.writeFileSync(path.join(tokens, 'fixture'), 'fallback-token');
    expectCalls(calls.lost);
    assert.match(px(retry, 'fail'), /Connection closed after acceptance/);
    fs.unlinkSync(path.join(tokens, 'fixture'));
    fs.writeFileSync(path.join(tokens, 'custom'), 'custom-fixture');
    expectCalls(calls.unknownAuthor);
    assert.match(px(retry, 'fail'), /verify the author/);
    expectCalls(calls.denied);
    assert.match(px(retry, 'fail'), /403 permission denied.*Check PR access/);
    const remaining = status(px).review.publicationGaps;
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0].eventType, 'implementer_disposition');

    runGit(repoRoot, ['update-ref', 'refs/remotes/review/main', 'main']);
    runGit(repoRoot, ['update-ref', 'refs/remotes/review/mission/task-42', 'main']);
    delete worker.env.PARALLIX_TEST_NO_FORGEJO;
    worker.env.FORGEJO_URL = 'http://forgejo.invalid';
    expectPublication(calls.retry);
    const resumed = px(['review', task], 'fail');
    const saved = JSON.parse(px(['status', task, '--json'])).review;
    assert.deepEqual(saved.publicationGaps, []);
    assert.deepEqual(saved.history, pending.history);
    assert.match(resumed, /Rebase completed cleanly/);
    assert.match(resumed, /Cause: .*failed to create PR.*permission denied/);
    assert.doesNotMatch(resumed, /Rebase failed|Run: px review task-42 after resolving the error/);
  }));

test('UC-8.2 recover a formal Forgejo verdict once without approving a newer commit', async () => {
  await reviewWorkflow('manual', scenario => {
    const { px, expectCalls } = scenario;
    const { tree, revision } = providerRound(scenario);
    expectCalls(formalVerdict(revision, 'lost-response'));
    assert.match(asReviewer(scenario, approval(), 'fail'), /Connection closed after acceptance/);
    const pending = status(px).review;
    assert.equal(pending.history[0].startRevision, revision);
    assert.equal(pending.history[0].reviewer, 'codex');
    assert.equal(pending.history[0].decidedRevision, null);
    assert.notEqual(pending.phase, 'approved');
    assert.deepEqual(pending.publicationGaps, [{
      eventType: 'reviewer_outcome', actor: 'codex', round: 1, revision,
      status: 'failed', error: 'Connection closed after acceptance',
    }]);
    // A late acknowledgement must never approve code added since the POST.
    quoteGreeting(tree);
    assert.match(asReviewer(scenario, approval()), /Recorded approve for task-42 \(round 1\)/);
    const saved = status(px).review;
    assert.deepEqual(saved.publicationGaps, []);
    assert.equal(saved.history.length, 1);
    assert.equal(saved.history[0].implementer, 'custom');
    assert.equal(saved.history[0].reviewer, 'codex');
    assert.equal(saved.history[0].decidedRevision, revision);
    assert.equal(saved.history[0].disposition, 'APPROVED');
    assert.equal(saved.approvalCoverage.kind, 'stale');
  });
});

test('UC-5.3/UC-5.4 the PR author’s change request survives a lost comment response (wr-reviewer-picked-pr-author)', () =>
  reviewWorkflow('manual', scenario => {
    const { px, expectCalls } = scenario;
    const { revision } = providerRound(scenario);
    expectCalls(authorChangeRequest(revision));
    assert.match(asReviewer(scenario, findings, 'fail'), /Connection closed after acceptance/);
    const pending = status(px).review;
    assert.equal(pending.history[0].decidedRevision, revision);
    assert.deepEqual(pending.history[0].findingSummaries, ['Quote the greeting', 'Replace the shell']);
    assert.equal(pending.disposition, 'REQUEST_CHANGES');
    assert.equal(pending.publicationGaps.length, 1);
    assert.equal(pending.publicationGaps[0].eventType, 'reviewer_outcome');
    assert.match(asReviewer(scenario, findings), /Recorded request-changes/);
    const saved = status(px).review;
    assert.deepEqual(saved.publicationGaps, []);
    assert.deepEqual(saved.history, pending.history);
    assert.equal(saved.approvalCoverage, null);
  }));

test('UC-8.2 retry only the rejected verdict when Forgejo has an approval for another round', () =>
  reviewWorkflow('manual', scenario => {
    const { px, expectCalls } = scenario;
    const { revision } = providerRound(scenario);
    expectCalls(formalVerdict(revision, 'rejected'));
    assert.match(asReviewer(scenario, approval(), 'fail'), /503|Review unavailable/);
    const pending = status(px).review;
    assert.equal(pending.approvalCoverage, null);
    assert.equal(pending.history[0].decidedRevision, null);
    assert.equal(pending.publicationGaps.length, 1);
    assert.equal(pending.publicationGaps[0].eventType, 'reviewer_outcome');
    assert.match(asReviewer(scenario, approval()), /Recorded approve for task-42 \(round 1\)/);
    const saved = status(px).review;
    assert.deepEqual(saved.publicationGaps, []);
    assert.equal(saved.history.length, 1);
    assert.equal(saved.history[0].decidedRevision, revision);
    assert.deepEqual(saved.approvalCoverage, { kind: 'covers', round: 1, approvedRevision: revision });
  }));
