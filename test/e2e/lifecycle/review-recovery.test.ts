import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { activeOperation } from '../../fixtures/active-scenario.js';
import { duringHandoff, duringCommand } from '../../fixtures/handoffs-live.js';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import { approval, slug } from '../../fixtures/review-goldens.js';
import { active, approved, asReviewer, prepareRound, resume, reviewWorkflow, status } from '../../fixtures/review-scenario.js';
import { active as activeHandoff, approved as approvedHandoff, handoff, head, status as handoffStatus } from '../../fixtures/handoffs.js';
import { answerBoth, corrected, requestChange } from '../../fixtures/handoffs-goldens.js';
import { reviewJoinPolicyArtifact } from '../../fixtures/policy-artifact.fixture.js';
import type { Scenario } from '../../fixtures/workflow-scenario.js';

function pinPolicy(s: Scenario, policy: ReturnType<typeof reviewJoinPolicyArtifact>) {
  fs.writeFileSync(path.join(s.repoRoot, 'config', 'time-policy.json'), JSON.stringify(policy));
  runGit(s.repoRoot, ['commit', '-am', 'Configure the fixture policy']);
  runGit(s.worktreePath(slug), ['rebase', 'main']);
}

test('UC-5.3/UC-5.4 plain review selects tests on the completed repair of a stopped round (PX-0123.02)', () =>
  handoff('stoppedRepair', async s => {
    const policy = reviewJoinPolicyArtifact({ allowMerge: true });
    policy.vectors.find((vector: { action: string }) => vector.action === 'tests').values.fill(12.5);
    pinPolicy(s, policy);
    const tree = s.worktreePath(slug);
    const runs = () => fs.readFileSync(path.join(s.tmpRoot, 'runs'), 'utf8').trim().split('\n');
    await duringCommand(s, 'agent', activeHandoff(), 1, () => {
      assert.match(s.px(['stop', slug]), /owned-work shutdown confirmed/);
    });
    const stopped = handoffStatus(s);
    const candidate = head(tree);
    assert.equal(stopped.review.round, 1);
    assert.equal(stopped.review.phase, 'fixing');
    assert.deepEqual(stopped.review.history[0].fixes, []);
    assert.match(s.px(['resolve', '--actor', 'custom', ...answerBoth], 'ok', tree), /Recorded 2 resolution/);
    const answeredRound = handoffStatus(s);
    assert.equal(answeredRound.review.round, 1);
    assert.equal(answeredRound.review.phase, 'pending-approval');
    const [response] = answeredRound.review.history;
    assert.notEqual(response.decidedRevision, candidate);
    assert.deepEqual(response.fixes, ['F1: CHANGES_MADE — Added bang in hello.sh:1']);
    assert.deepEqual(response.pushbacks, ['F2: pushed_back: POSIX echo already works']);
    assert.match(answeredRound.review.recovery.guidance, /operator stopped/);
    assert.deepEqual(runs(), [response.decidedRevision]);

    const output = s.px(resume);
    assert.match(output, /Policy-selected integration tests passed for task-42/);
    assert.doesNotMatch(output, /launching implementer/i);
    const after = approvedHandoff(s, 2, corrected);
    const [answered, next] = after.review.history;
    assert.deepEqual(answered.fixes, response.fixes);
    assert.deepEqual(answered.pushbacks, response.pushbacks);
    assert.equal(answered.decidedRevision, response.decidedRevision);
    assert.equal(next.startRevision, candidate);
    // Review preparation can commit a lane change. The gate and reviewer must share the prepared repair.
    assert.equal(runGit(tree, ['show', candidate + ':hello.sh']), corrected.trim());
    assert.deepEqual(runs(), [response.decidedRevision, next.decidedRevision]);
    assert.match(after.review.progress.nextAction, /Human review is due; px integrate/);
  }, 'git rev-parse HEAD >> ../runs'));

test('UC-5.3/UC-5.4 a typed policy refusal on a rejected round launches no work (PX-0123.02)', () =>
  reviewWorkflow('manual', s => {
    const policy = reviewJoinPolicyArtifact();
    policy.vectors = policy.vectors.filter((vector: { action: string }) => vector.action === 'tests');
    pinPolicy(s, policy);
    const { tree, revision } = prepareRound(s);
    asReviewer(s, requestChange);
    const before = status(s.px);
    const receipt = readIntegrationGateResult(tree);
    const candidate = head(tree);
    assert.equal(before.review.phase, 'fixing');
    assert.equal(before.review.history[0].decidedRevision, revision);
    assert.match(s.px(resume, 'fail'), /POMDP could not select verification.*\(no-recommendation\)/);
    const after = status(s.px);
    assert.equal(after.review.round, 1);
    assert.equal(after.review.phase, 'fixing');
    assert.deepEqual(after.review.history, before.review.history);
    assert.equal(head(tree), candidate);
    assert.deepEqual(readIntegrationGateResult(tree), receipt);
    assert.match(after.review.recovery.guidance, /Resume with px review task-42/);
    assert.match(s.px(['status', slug]), /Mission blocked: .*\(no-recommendation\). policy has no permitted recommendation/);
  }));

test('UC-5.3 only the operator can resume a same-family review after two retries without a verdict', () =>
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

test('UC-5.3 withdrawing an approval requires a fresh verdict even on unchanged code', () =>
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

test('UC-5.3 stop during review fences the old reviewer and resumes the same candidate', () =>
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
