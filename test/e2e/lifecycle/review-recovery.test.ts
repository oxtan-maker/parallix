import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readIntegrationGateResult, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { checkWorkflowDatabasePath } from '../../fixtures/workflow-database.js';
import { activeOperation, configureAgents } from '../../fixtures/active-scenario.js';
import { record } from '../../fixtures/active-goldens.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { missionId } from '../../../src/domain/mission.js';
import { currentReviewRound } from '../../../src/domain/review.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';
import { OperationalHistoryService } from '../../../src/application/services/operational-history-service.js';
import { resolveCanonicalRepositoryId } from '../../../src/adapters/git/repository-identity.js';
import { duringHandoff, duringCommand } from '../../fixtures/handoffs-live.js';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import { approval, slug } from '../../fixtures/review-goldens.js';
import { active, approved, asReviewer, exhaustReviewActions, prepareRound, quoteGreeting, resume, reviewWorkflow, status } from '../../fixtures/review-scenario.js';
import { active as activeHandoff, approved as approvedHandoff, handoff, head, status as handoffStatus, storedHandoff } from '../../fixtures/handoffs.js';
import { answerBoth, corrected, requestChange } from '../../fixtures/handoffs-goldens.js';
import { reviewJoinPolicyArtifact } from '../../fixtures/policy-artifact.fixture.js';
import type { Scenario } from '../../fixtures/workflow-scenario.js';

async function reviewActionCount(s: Scenario) {
  const file = path.join(s.stateHome, 'parallix.db');
  checkWorkflowDatabasePath(s.stateHome, file);
  const db = new SqliteDatabaseAdapter();
  try {
    await db.open({ path: file, readOnly: true });
    const history = new OperationalHistoryService(new SqliteOperationalHistoryRepository(db));
    return await history.countReviewActions(slug, resolveCanonicalRepositoryId(s.repoRoot));
  } finally { await db.close(); }
}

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

    const preview = s.px([...resume, '--dry-run']);
    assert.match(preview, /has a recorded repair answer; no implementer was launched/);
    assert.doesNotMatch(preview, /DRY-RUN: implementer/);
    assert.deepEqual(handoffStatus(s).review, answeredRound.review);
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
    const persisted = storedHandoff(s);
    assert.deepEqual(persisted.history[0].pushbacks, response.pushbacks);
    assert.match(handoffStatus(s).review.progress.nextAction, /Human review is due; px integrate/);
  }, 'git rev-parse HEAD >> ../runs'));

test('UC-16 completed response survives an explicit implementer override (TASK-2907)', () =>
  handoff('stoppedRepair', async s => {
    const policy = reviewJoinPolicyArtifact({ allowMerge: true });
    policy.vectors.find((vector: { action: string }) => vector.action === 'tests').values.fill(12.5);
    pinPolicy(s, policy);
    const tree = s.worktreePath(slug);
    await duringCommand(s, 'agent', activeHandoff(), 1, () => {
      assert.match(s.px(['stop', slug]), /owned-work shutdown confirmed/);
    });
    assert.match(s.px(['resolve', '--actor', 'custom', ...answerBoth], 'ok', tree), /Recorded 2 resolution/);
    const answered = handoffStatus(s);
    assert.equal(answered.review.phase, 'pending-approval');
    const beforeOperation = await activeOperation(s);
    const preview = s.px([...resume, '--dry-run', '--implementer', 'codex']);
    assert.match(preview, /has a recorded repair answer; no implementer was launched/);
    assert.doesNotMatch(preview, /DRY-RUN: implementer/);
    assert.deepEqual(handoffStatus(s).review, answered.review);
    assert.deepEqual(await activeOperation(s), beforeOperation);
    const output = s.px([...resume, '--implementer', 'codex']);
    assert.doesNotMatch(output, /launching implementer/i);
    const after = approvedHandoff(s, 2, corrected);
    assert.deepEqual(after.review.history[0].pushbacks, answered.review.history[0].pushbacks);
  }));

test('UC-16 completed response survives an equivalent-candidate override (TASK-2907)', () =>
  handoff('stoppedRepair', async s => {
    const policy = reviewJoinPolicyArtifact({ allowMerge: true });
    policy.vectors.find((vector: { action: string }) => vector.action === 'tests').values.fill(12.5);
    pinPolicy(s, policy);
    const tree = s.worktreePath(slug);
    await duringCommand(s, 'agent', activeHandoff(), 1, () => {
      assert.match(s.px(['stop', slug]), /owned-work shutdown confirmed/);
    });
    assert.match(s.px(['resolve', '--actor', 'custom', ...answerBoth], 'ok', tree), /Recorded 2 resolution/);
    const answered = handoffStatus(s);
    const [taskFile] = runGit(tree, ['ls-files', 'backlog/tasks']).split('\n');
    fs.appendFileSync(path.join(tree, taskFile), '<!-- verification-neutral bookkeeping -->\n');
    runGit(tree, ['commit', '-am', 'Bookkeeping only']);
    const beforeOperation = await activeOperation(s);
    const preview = s.px([...resume, '--dry-run', '--implementer', 'codex']);
    assert.match(preview, /has a recorded repair answer; no implementer was launched/);
    assert.doesNotMatch(preview, /DRY-RUN: implementer/);
    assert.deepEqual(handoffStatus(s).review, answered.review);
    assert.deepEqual(await activeOperation(s), beforeOperation);
    const output = s.px([...resume, '--implementer', 'codex']);
    assert.doesNotMatch(output, /launching implementer/i);
    const after = approvedHandoff(s, 2, corrected);
    assert.deepEqual(after.review.history[0].pushbacks, answered.review.history[0].pushbacks);
  }));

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

test('UC-16 explicit resume retries the same unanswered repair and counts each launch (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', async scenario => {
    const { px, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const before = status(px).review;
    quoteGreeting(worktreePath(slug));
    let count = await reviewActionCount(scenario);
    const attempts = [
      { args: resume, implementer: 'claude', answer: false },
      { args: [...resume, '--implementer', 'codex'], implementer: 'codex', answer: false },
      { args: [...resume, '--implementer', 'claude'], implementer: 'claude', answer: true },
    ] as const;
    for (const { args, implementer, answer } of attempts) {
      scenario.expectCalls([{
        slug, agent: implementer, role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
        launchError: 'inherited agent CLI cannot start or resume',
        ...(answer ? { px: [record('CP-1', 'hello.sh:1'), ['resolve', '--slug', slug, '--actor', implementer,
          '--finding', 'codex:F47', '--fixed', 'Codex concern fixed',
          '--finding', 'custom:F47', '--fixed', 'Custom concern fixed']] } : {}),
      }]);
      assert.match(px([...args], 'fail'), /inherited agent CLI cannot start or resume/);
      const next = await reviewActionCount(scenario);
      assert.equal(next, count + 1);
      count = next;
      const after = status(px).review;
      assert.equal(after.round, before.round);
      assert.deepEqual(after.history[0].findings, before.history[0].findings);
      assert.equal(after.history[0].implementer, implementer);
    }
    const answered = status(px).review;
    assert.equal(answered.round, 1);
    assert.equal(answered.phase, 'pending-approval');
    assert.equal(answered.approvalCoverage, null);
    assert.deepEqual(answered.history[0].fixes, [
      'codex:F47: CHANGES_MADE — Codex concern fixed',
      'custom:F47: CHANGES_MADE — Custom concern fixed',
    ]);
    assert.match(answered.progress.nextAction, /px review task-42/);
    scenario.expectCalls((['codex', 'custom'] as const).map(agent => ({
      slug, agent, role: 'review', owned: true, parallelGroup: 'round-2',
      expect: ['Mode: review.'], px: [approval(agent)],
    })));
    assert.doesNotMatch(px(resume), /launching implementer/i);
    const resumed = status(px).review;
    assert.equal(resumed.round, 2);
    assert.equal(resumed.phase, 'approved');
    assert.deepEqual(resumed.history[0].fixes, answered.history[0].fixes);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 direct retry binds stale revisions to the selected response handoff (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', scenario => {
    const { px, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const before = status(px);
    quoteGreeting(worktreePath(slug));
    scenario.expectCalls([{
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      px: [['resolve', '--slug', slug, '--actor', 'claude', '--revision', 'deadbeef',
        '--finding', 'codex:F47', '--disputed', 'Codex concern answered',
        '--finding', 'custom:F47', '--disputed', 'Custom concern answered']],
    }, {
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      launchError: 'inherited agent CLI cannot start or resume',
    }, {
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      launchError: 'inherited agent CLI cannot start or resume',
    }]);
    const output = px(resume, 'fail');
    assert.match(output, /current committed revision|selected implementer/);
    const after = status(px);
    assert.deepEqual(after.review.history[0].findings, before.review.history[0].findings);
    assert.deepEqual(storedHandoff(scenario).history[0].pushbacks, []);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 direct retry needs the exact revision of the rejection (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', async scenario => {
    const { px, stateHome, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    quoteGreeting(worktreePath(slug));
    const file = path.join(stateHome, 'parallix.db');
    checkWorkflowDatabasePath(stateHome, file);
    const count = await reviewActionCount(scenario);
    const before = status(px).review;
    const { output } = await duringCommand(scenario, 'review-policy', resume, 1, async () => {
      const db = new SqliteDatabaseAdapter();
      try {
        await db.open({ path: file });
        const store = new SqliteMissionStore(db);
        const loaded = await store.load(missionId(slug));
        assert.equal(loaded.kind, 'found');
        const { mission } = loaded;
        assert.ok(mission.review);
        const round = currentReviewRound(mission.review);
        assert.equal(round.decision?.kind, 'changes-requested');
        // Model a provider verdict with an unknown revision arriving after policy selection.
        const rejection = { ...round, decision: { ...round.decision, revision: null } };
        await store.save({ ...mission, review: { ...mission.review, rounds: [rejection] } }, loaded.version);
      } finally { await db.close(); }
    });
    assert.match(output, /rejection has no exact reviewed revision/);
    const after = status(px).review;
    assert.equal(after.history[0].decidedRevision, null);
    assert.deepEqual(after.history[0].findings, before.history[0].findings);
    assert.deepEqual(after.history[0].fixes, []);
    assert.equal(await reviewActionCount(scenario), count);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 a superseded decision stops invalid contract escalation (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', async scenario => {
    const { px, stateHome, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    quoteGreeting(worktreePath(slug));
    scenario.expectCalls([{
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.'], pauseAfter: true,
      launchError: 'scripted provider failure',
      invalidContract: { command: 'true', diagnostic: 'scripted invalid contract',
        authorityReason: 'operator owns locked checks', proposedCorrection: 'correct the locked check reference' },
    }]);
    const file = path.join(stateHome, 'parallix.db');
    checkWorkflowDatabasePath(stateHome, file);
    const { output } = await duringCommand(scenario, 'agent', resume, 1, async () => {
      const db = new SqliteDatabaseAdapter();
      try {
        await db.open({ path: file });
        const store = new SqliteMissionStore(db);
        const loaded = await store.load(missionId(slug));
        assert.equal(loaded.kind, 'found');
        const { mission } = loaded;
        assert.ok(mission.review);
        const round = currentReviewRound(mission.review);
        assert.equal(round.decision?.kind, 'changes-requested');
        // Model a provider verdict with an unknown revision arriving after policy selection.
        const rejection = { ...round, decision: { ...round.decision, revision: null } };
        await store.save({ ...mission, review: { ...mission.review, rounds: [rejection] } }, loaded.version);
      } finally { await db.close(); }
    });
    assert.match(output, /superseded before implementer response/);
    assert.doesNotMatch(output, /IMPLEMENTER_ARTIFACT_INFRA_FAILURE/);
    assert.equal(status(px).review.history[0].decidedRevision, null);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 a failed launch reconciles the selected handoff and reports rejection (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', async scenario => {
    const { px, stateHome, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    quoteGreeting(worktreePath(slug));
    const preload = path.join(stateHome, 'fail-authority.cjs');
    fs.writeFileSync(preload, `
      const { StatementSync } = require('node:sqlite');
      const readAll = StatementSync.prototype.all;
      const write = process.stdout.write;
      process.stdout.write = function(chunk, ...args) {
        if (String(chunk).includes('launching implementer')) { failNextRead = true; }
        return write.call(this, chunk, ...args);
      };
      let failNextRead = false;
      StatementSync.prototype.all = function(...args) {
        if (failNextRead) {

          throw new Error('scripted authority read failure');
        }
        return readAll.apply(this, args);
      };
    `);
    const prior = scenario.worker.env;
    scenario.worker.env = { ...prior, NODE_OPTIONS: [prior.NODE_OPTIONS, "--require=" + preload].filter(Boolean).join(" ") };
    try {
      const failure = px(resume, 'fail');
      assert.match(failure, /Could not launch implementer agent.*scripted authority read failure/);
      assert.match(failure, /Could not reconcile.*scripted authority read failure/);
    } finally { scenario.worker.env = prior; }
    const interrupted = status(px).review;
    assert.equal(interrupted.phase, 'fixing');
    assert.equal(interrupted.approvalCoverage, null);
    assert.deepEqual(interrupted.history[0].fixes, []);

    scenario.expectCalls([{
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      px: [['resolve', '--slug', slug, '--actor', 'claude', '--revision', 'deadbeef',
        '--finding', 'codex:F47', '--fixed', 'Codex concern fixed',
        '--finding', 'custom:F47', '--fixed', 'Custom concern fixed']],
      launchError: 'scripted provider failure',
    }]);
    const rejected = px(resume, 'fail');
    assert.equal(rejected.match(/^\[FAIL\] Could not launch implementer agent/gm)?.length, 1);
    assert.match(rejected, /scripted provider failure/);
    assert.match(rejected, /current committed revision/);
    assert.deepEqual(status(px).review.history[0].fixes, []);

    const file = path.join(stateHome, 'parallix.db');
    checkWorkflowDatabasePath(stateHome, file);
    const db = new SqliteDatabaseAdapter();
    try {
      await db.open({ path: file });
      await db.execute(`CREATE TRIGGER reject_fixture_session_marker BEFORE INSERT ON session_markers
        WHEN NEW.agent = 'claude' BEGIN SELECT RAISE(ABORT, 'scripted session marker failure'); END`);
    } finally { await db.close(); }
    scenario.expectCalls([{
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      px: [record('CP-1', 'hello.sh:1'), ['resolve', '--slug', slug, '--actor', 'claude',
        '--finding', 'codex:F47', '--fixed', 'Codex concern fixed',
        '--finding', 'custom:F47', '--fixed', 'Custom concern fixed']],
    }]);
    assert.match(px(resume, 'fail'), /Could not persist session marker.*scripted session marker failure/);
    const answered = status(px).review;
    assert.equal(answered.round, 1);
    assert.equal(answered.phase, 'pending-approval');
    assert.equal(answered.approvalCoverage, null);
    assert.deepEqual(answered.history[0].fixes, [
      'codex:F47: CHANGES_MADE — Codex concern fixed',
      'custom:F47: CHANGES_MADE — Custom concern fixed',
    ]);
    assert.match(answered.progress.nextAction, /px review task-42/);
    scenario.expectCalls((['codex', 'custom'] as const).map(agent => ({
      slug, agent, role: 'review', owned: true, parallelGroup: 'round-2',
      expect: ['Mode: review.'], px: [approval(agent)],
    })));
    assert.doesNotMatch(px(resume), /launching implementer/i);
    const resumed = status(px).review;
    assert.equal(resumed.round, 2);
    assert.deepEqual(resumed.history[0].fixes, answered.history[0].fixes);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 an answer that storage refused is settled by the next resume without a launch (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', async scenario => {
    const { px, stateHome, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const tree = worktreePath(slug);
    quoteGreeting(tree);
    const responses = path.join(tree, '.workflow', 'review-responses');
    const preload = path.join(stateHome, 'fail-after-answer.cjs');
    // Storage fails in the parent workflow once the agent's answer is on disk.
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      const { StatementSync } = require('node:sqlite');
      const readAll = StatementSync.prototype.all;
      const write = process.stdout.write;
      let launched = false;
      process.stdout.write = function(chunk, ...args) {
        if (String(chunk).includes('launching implementer')) { launched = true; }
        return write.call(this, chunk, ...args);
      };
      StatementSync.prototype.all = function(...args) {
        if (launched && fs.existsSync(${JSON.stringify(responses)}) && fs.readdirSync(${JSON.stringify(responses)}).length) {
          throw new Error('scripted storage failure');
        }
        return readAll.apply(this, args);
      };
    `);
    const answerThenLoseStorage = () => {
      scenario.expectCalls([{
        slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
        px: [record('CP-1', 'hello.sh:1'), ['resolve', '--slug', slug, '--actor', 'claude',
          '--finding', 'codex:F47', '--fixed', 'Codex concern fixed',
          '--finding', 'custom:F47', '--fixed', 'Custom concern fixed']],
      }]);
      const prior = scenario.worker.env;
      scenario.worker.env = { ...prior, NODE_OPTIONS: [prior.NODE_OPTIONS, '--require=' + preload].filter(Boolean).join(' ') };
      try { return px(resume, 'fail'); } finally { scenario.worker.env = prior; }
    };
    assert.match(answerThenLoseStorage(), /Could not reconcile implementer response .*scripted storage failure.*answer is kept/);
    assert.deepEqual(status(px).review.history[0].fixes, []);
    assert.equal(fs.readdirSync(responses).length, 1);
    assert.match(px([...resume, '--implementer', 'codex', '--dry-run']), /submitted repair answer that is not recorded yet/);
    assert.equal(fs.readdirSync(responses).length, 1);

    // The saved answer names the old candidate, so the repair is launched again.
    fs.writeFileSync(path.join(tree, 'hello.sh'), 'echo "Hello World!"\n');
    runGit(tree, ['commit', '-am', 'Move the candidate past the saved answer']);
    const retried = answerThenLoseStorage();
    assert.match(retried, /submitted repair answer cannot be used: .*current committed revision/);
    assert.match(retried, /launching implementer/i);
    assert.equal(fs.readdirSync(responses).length, 1);

    scenario.expectCalls((['codex', 'custom'] as const).map(agent => ({
      slug, agent, role: 'review', owned: true, parallelGroup: 'round-2',
      expect: ['Mode: review.'], px: [approval(agent)],
    })));
    assert.doesNotMatch(px(resume), /launching implementer/i);
    const settled = status(px).review;
    assert.equal(settled.round, 2);
    assert.equal(settled.phase, 'approved');
    assert.deepEqual(settled.history[0].fixes, [
      'codex:F47: CHANGES_MADE — Codex concern fixed',
      'custom:F47: CHANGES_MADE — Custom concern fixed',
    ]);
    assert.deepEqual(fs.readdirSync(responses), []);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 a failed launch with an invalid contract retains the answer and escalates (TASK-2907)', () =>
  reviewWorkflow('unansweredResume', async scenario => {
    const { px, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const before = status(px).review;
    quoteGreeting(worktreePath(slug));
    const actions = await reviewActionCount(scenario);
    scenario.expectCalls([{
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      px: [['resolve', '--slug', slug, '--actor', 'claude',
        '--finding', 'codex:F47', '--fixed', 'Codex concern fixed',
        '--finding', 'custom:F47', '--fixed', 'Custom concern fixed']],
      launchError: 'scripted provider failure',
      invalidContract: { command: 'true', diagnostic: 'scripted invalid contract',
        authorityReason: 'operator owns locked checks', proposedCorrection: 'correct the locked check reference' },
    }]);
    const output = px(resume, 'fail');
    assert.match(output, /IMPLEMENTER_ARTIFACT_INFRA_FAILURE/);
    assert.match(output, /correct the locked check reference/);
    const after = status(px).review;
    assert.equal(after.round, before.round);
    assert.equal(after.approvalCoverage, null);
    assert.deepEqual(after.history[0].findings, before.history[0].findings);
    assert.deepEqual(after.history[0].fixes, [
      'codex:F47: CHANGES_MADE — Codex concern fixed',
      'custom:F47: CHANGES_MADE — Custom concern fixed',
    ]);
    assert.equal(after.recovery.humanStop, 'IMPLEMENTER_ARTIFACT_INFRA_FAILURE');
    assert.match(after.progress.nextAction, /human|operator/i);
    assert.equal(await reviewActionCount(scenario), actions + 1);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 direct retry refuses HEAD drift before durable persistence (TASK-2907)', async () =>
  reviewWorkflow('unansweredResume', async scenario => {
    const { px, worktreePath } = scenario;
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const tree = worktreePath(slug);
    const repaired = quoteGreeting(tree);
    scenario.expectCalls([{
      slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
      px: [['resolve', '--slug', slug, '--actor', 'claude',
        '--finding', 'codex:F47', '--fixed', 'Codex concern fixed',
        '--finding', 'custom:F47', '--fixed', 'Custom concern fixed']],
    }]);
    const { output, observed } = await duringCommand(scenario, 'implementer-persist', resume, 1, () => {
      const before = runGit(tree, ['rev-parse', 'HEAD']);
      fs.writeFileSync(path.join(tree, 'hello.sh'), 'echo "Hello World!"\n');
      runGit(tree, ['commit', '-am', 'Move HEAD during selected response persistence']);
      return { before, after: runGit(tree, ['rev-parse', 'HEAD']) };
    });
    assert.equal(observed.before, repaired);
    assert.notEqual(observed.after, repaired);
    assert.match(output, /checkout changed after the implementer submitted/);
    assert.match(output, /Run px review task-42/);
    const after = status(px).review;
    assert.deepEqual(after.history[0].fixes, []);
    assert.deepEqual(after.history[0].pushbacks, []);
    assert.equal(runGit(tree, ['rev-parse', 'HEAD']), observed.after);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  }));

test('UC-16 direct resume retains action budget and independent review (TASK-2907)', async () => {
  await reviewWorkflow('unansweredResume', async scenario => {
    const { px, worktreePath } = scenario;
    const tree = worktreePath(slug);
    px(['active', slug, '--implementer', 'claude', '--reviewer', 'custom'], 'fail');
    const before = JSON.parse(px(['status', slug, '--json'])).review;
    await exhaustReviewActions(scenario, head(tree), 40);
    const output = px(['--fixture-automatic', 'review', slug], 'fail');
    assert.match(output, /autonomous Review budget is exhausted \(40 used, configured limit 40\)/);
    const after = JSON.parse(px(['status', slug, '--json'])).review;
    assert.match(after.recovery.guidance, /budget is exhausted|px review/);
    assert.equal(after.approvalCoverage, null);
    assert.equal(after.progress.requiredApprovals, 2);
    assert.equal(after.progress.mode, 'two-independent');
    assert.deepEqual(after.history[0].findings, before.history[0].findings);
  }, scenario => {
    configureAgents(scenario.repoRoot, ['claude', 'codex'], ['codex', 'custom']);
  });
});

test('UC-16 automatic and nested resume retain policy and ownership guards (TASK-2907)', () =>
  reviewWorkflow('manual', scenario => {
    const { tree } = prepareRound(scenario);
    asReviewer(scenario, requestChange);
    const policy = reviewJoinPolicyArtifact();
    policy.vectors = policy.vectors.filter((vector: { action: string }) => vector.action === 'agent');
    pinPolicy(scenario, policy);
    const before = status(scenario.px);
    const automatic = scenario.px(['--fixture-automatic', 'review', slug]);
    assert.match(automatic, /policy did not select a repair; no implementer was launched/);
    assert.deepEqual(status(scenario.px).review, before.review);

    quoteGreeting(tree);
    assert.match(asReviewer(scenario, resume, 'fail', 'custom'), /parent workflow owns execution|direct operator/);
    assert.deepEqual(status(scenario.px).review, before.review);
  }));

test('UC-5.3 only the operator can resume a same-family review after two retries without a verdict', () =>
  reviewWorkflow('noVerdict', async scenario => {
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
    const beforeOperation = await activeOperation(scenario);
    assert.match(px([...resume, '--dry-run'], 'fail'), /Review entry blocked.*Operator recovery: px review task-42/);
    assert.deepEqual(await activeOperation(scenario), beforeOperation);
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
