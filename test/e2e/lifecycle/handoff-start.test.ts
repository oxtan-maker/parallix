import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { duringHandoff } from '../../fixtures/handoffs-live.js';
import { active, approved, draft, handoff, head, land, status, storedHandoff } from '../../fixtures/handoffs.js';
import { child, corrected, greeting, task } from '../../fixtures/handoffs-goldens.js';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';

test('UC-8.3 automatic reviewer startup failure leaves accepted evidence on the review queue (wr-retry-review-no-owner)', () =>
  handoff('unavailable', s => {
    const misleading = path.join(s.repoRoot, task);
    fs.mkdirSync(misleading);
    assert.match(s.px(['active'], 'fail', misleading), /not on a mission branch/i);
    assert.match(s.px(['draft'], 'fail', s.worktreePath(task)), /Usage: px draft/);
    assert.match(s.px(active(), 'fail'), /REVIEWER_LAUNCH_FAILURE/);
    const stopped = status(s);
    assert.equal(stopped.missionStatus, 'review');
    assert.equal(stopped.review.recovery.humanStop, 'REVIEWER_LAUNCH_FAILURE');
    assert.equal(stopped.review.history[0].decidedRevision, null);
    assert.equal(stopped.latestCheckpoint.goalCheck[0].evidence, 'hello.sh:1');
    assert.match(s.px(['lead', task, '--once', '--dry-run']), /lane review.*board offers px review task-42/);
    const gate = readIntegrationGateResult(s.worktreePath(task));
    s.px(['review'], 'ok', s.worktreePath(task));
    const resumed = approved(s, 1, greeting, task, 'custom');
    assert.equal(resumed.review.sameAgentReview, true);
    assert.equal(resumed.review.recovery, null);
    assert.deepEqual(resumed.checkpoints, stopped.checkpoints);
    assert.equal(readIntegrationGateResult(s.worktreePath(task))?.gateRunId, gate?.gateRunId);
  }));

test('UC-8.1 review and land a dotted child with no task file (wr-task-wave-child-mirror-required)', () =>
  handoff('wave', s => {
    draft(s, child);
    const childFiles = (root: string) => runGit(root, ['ls-files', 'backlog']).split('\n').filter(file => file.includes(child));
    const root = s.worktreePath(child);
    assert.deepEqual(childFiles(root), []);
    s.px(active(child));
    assert.equal(approved(s, 1, greeting, child).brief.goal, 'Print Hello');
    assert.deepEqual(childFiles(root), []);
    land(s, greeting, child);
    assert.deepEqual(childFiles(s.repoRoot), []);
    // The landed child releases its dependent: the next advertised draft is task-42.02.
    const wave = s.px(['status', task]);
    assert.match(wave, /Mission wave: non-executable parent[\s\S]*task-42\.02/);
    assert.ok(wave.includes(`${child} (landed)`), wave);
    assert.ok(wave.includes('task-42.02 (prerequisites landed; draft with: px draft task-42.02)'), wave);
    assert.notEqual(storedHandoff(s, 'task-42.02').missionStatus, 'done');
  }));

test('UC-5.3 a live review fences a second start and detects a competing commit (wr-agent-nested-review-no-fence, TASK-2888)', async t =>
  handoff('backlog', async s => {
    const file = 'task-42 - correct-the-greeting.md';
    const mirror = path.join(s.worktreePath(task), 'backlog/tasks', file);
    assert.match(fs.readFileSync(mirror, 'utf8'), /^status: refined$/m);
    const baseTask = path.join(s.repoRoot, 'backlog/tasks', file);
    const original = fs.readFileSync(baseTask, 'utf8');
    const before = head(s.repoRoot);
    const root = s.worktreePath(task);
    const { output: result } = await duringHandoff(s, 'agent', () => {
      assert.equal(storedHandoff(s).missionStatus, 'review');
      assert.match(fs.readFileSync(mirror, 'utf8'), /^status: review$/m);
      assert.match(s.px(active(), 'fail'), /executing.*owns this mission/);
      assert.doesNotMatch(s.px(['lead', task, '--once', '--dry-run']), /board offers px/);
      fs.writeFileSync(path.join(root, 'hello.sh'), corrected);
      runGit(root, ['commit', '-am', 'Change payload while review is running']);
    });
    assert.match(result, /CONCURRENT_REVIEW_REVISION_DRIFT/);
    const pending = status(s);
    const changed = head(root);
    assert.equal(pending.review.approvalCoverage.kind, 'stale');
    assert.equal(pending.review.approvalCoverage.approvedRevision, pending.review.history[0].decidedRevision);
    assert.equal(pending.review.approvalCoverage.landedRevision, changed);
    assert.notEqual(pending.review.progress.revision, changed);
    assert.equal(head(s.repoRoot), before);

    await t.test('review the changed revision and close the task after fresh tests', () => {
      s.px(['review', task]);
      const current = approved(s, 2, corrected);
      assert.equal(current.review.history[1].startRevision, changed);
      const late = s.px(['--fixture-automatic', 'review', '--submit-review', 'request-changes', '--slug', task, '--actor', 'codex',
        '--finding', 'F1', '--summary', 'Obsolete finding'], 'fail');
      assert.match(late, /standing approval remains authoritative/);
      assert.deepEqual(storedHandoff(s).history, current.review.history);
      assert.match(fs.readFileSync(mirror, 'utf8'), /^status: ready-for-integration$/m);
      assert.equal(head(s.repoRoot), before);
      assert.equal(fs.readFileSync(baseTask, 'utf8'), original);
      // wr-green-approval-no-test-record. Loss of the per-worktree receipt
      // must lead to a new run before operator approval can be accepted.
      fs.unlinkSync(path.resolve(root, runGit(root, ['rev-parse', '--git-path', 'integration-verification-proof.json'])));
      const { output } = land(s, corrected);
      assert.match(output, /lifecycle-gate passed[\s\S]*recording the operator approval[\s\S]*integrated into main/);
      assert.match(fs.readFileSync(path.join(s.repoRoot, 'backlog/completed', file), 'utf8'), /^status: done$/m);
      assert.ok(!fs.existsSync(path.join(s.repoRoot, 'backlog/tasks', file)));
    });
  }));
