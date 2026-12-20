import test from 'node:test';
import assert from 'node:assert/strict';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { activeOperation } from '../../fixtures/active-scenario.js';
import { duringHandoff } from '../../fixtures/handoffs-live.js';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import { approval, slug } from '../../fixtures/review-goldens.js';
import { active, approved, asReviewer, resume, reviewWorkflow, status } from '../../fixtures/review-scenario.js';

test('UC-4 only the operator can resume a same-family review after two retries without a verdict', () =>
  reviewWorkflow('noVerdict', scenario => {
    const { px, worktreePath } = scenario;
    const stop = px(active, 'fail');
    assert.match(stop, /falling back to self-review/);
    assert.match(stop, /reviewer custom exited without a recorded verdict/);
    assert.match(stop, /exhausted its 2-attempt budget.*Retry with px review task-42/);
    const before = status(px);
    const recovery = before.review.recovery;
    assert.equal(recovery.humanStop, 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
    assert.equal(recovery.action, 'acknowledge-and-resume');
    assert.match(recovery.guidance, /px review task-42/);
    assert.equal(before.review.history[0].decidedRevision, null);
    const candidate = runGit(worktreePath(slug), ['rev-parse', 'HEAD']);
    assert.match(asReviewer(scenario, resume, 'fail', 'custom'), /inherited agent CLI cannot start or resume/);
    assert.match(px([...resume, '--dry-run'], 'fail'), /Review entry blocked.*Operator recovery: px review task-42/);
    const retained = status(px);
    assert.equal(retained.version, before.version);
    assert.deepEqual(retained.review.recovery, recovery);

    const continued = px(resume);
    assert.match(continued, /intervention cleared/);
    assert.match(continued, /the same agent reviews in a fresh context/);
    const review = approved(scenario, 'custom');
    assert.match(px(['status', slug]), /Optional human inspection: the same agent reviewed in a fresh context/);
    assert.equal(review.sameAgentReview, true);
    assert.equal(review.progress.mode, 'same-agent');
    assert.equal(review.progress.requiredApprovals, 1);
    assert.deepEqual(review.progress.selected, ['custom']);
    assert.equal(review.approvalOwed, false);
    assert.equal(review.round, 1);
    assert.equal(review.recovery, null);
    assert.equal(review.history[0].decidedRevision, candidate);
  }));

test('UC-4 withdrawing an approval requires a fresh verdict even on unchanged code', () =>
  reviewWorkflow('revoked', scenario => {
    const { px } = scenario;
    px(active);
    const original = approved(scenario).history[0];
    const revoke = ['revoke-review', '--slug', slug, '--operator', 'Sam', '--reason', 'Missed the exit path', '--decision', '1'];
    assert.match(px(revoke), /Review decision 1 revoked/);
    const pending = status(px).review;
    assert.equal(pending.round, 2);
    assert.equal(pending.history[0].decidedRevision, original.decidedRevision);
    assert.equal(pending.history[0].revocation.by, 'Sam');
    assert.equal(pending.history[0].revocation.reason, 'Missed the exit path');
    assert.equal(pending.history[1].decidedRevision, null);
    assert.equal(pending.approvalCoverage, null);
    assert.match(asReviewer(scenario, approval(), 'fail'), /stale reviewer verdict from round 1, current round is 2/);
    px(resume);
    const fresh = approved(scenario);
    assert.equal(fresh.round, 2);
    assert.deepEqual(fresh.history[0], pending.history[0]);
    assert.equal(fresh.history[1].comment, 'Fresh review after withdrawal');
    assert.match(px(revoke, 'fail'), /not the current effective decision/);
    assert.deepEqual(status(px).review.history, fresh.history);
  }));

test('UC-4 stop during review fences the old reviewer and resumes the same candidate', () =>
  reviewWorkflow('stopped', async scenario => {
    const { px, worker, worktreePath } = scenario;
    const { observed } = await duringHandoff(scenario, 'agent', async () => {
      const owner = await activeOperation(scenario);
      assert.ok(owner && owner.phase === 'executing');
      const pending = status(px);
      assert.equal(pending.review.phase, 'reviewing');
      assert.match(px(['stop', slug]), /owned-work shutdown confirmed/);
      return { owner, pending };
    });
    const stopped = status(px);
    assert.deepEqual(stopped.review.history, observed.pending.review.history);
    assert.equal(stopped.review.approvalCoverage, null);
    const env = { ...worker.env, PARALLIX_AGENT_LAUNCH: '1', FORGEJO_USER: 'codex', PARALLIX_REVIEW_SOURCE_ROUND: '1',
      PARALLIX_WORKFLOW_OPERATION: observed.owner.id, PARALLIX_WORKFLOW_GENERATION: String(observed.owner.generation) };
    pxSequence({ entry: worker.entry, env }, worktreePath(slug), [{ args: approval(), refusal: 'fenced or stopped' }]);
    assert.equal(status(px).version, stopped.version);
    px(resume);
    const saved = approved(scenario);
    assert.equal(saved.round, 1);
    assert.equal(saved.history[0].decidedRevision, stopped.review.progress.revision);
  }));
