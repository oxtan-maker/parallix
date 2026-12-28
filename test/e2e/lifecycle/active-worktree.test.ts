import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { active, assertForegroundOwner, configureAgents, status } from '../../fixtures/active-scenario.js';
import { greeting, punctuated, record, resolveFinding, slug, start } from '../../fixtures/active-goldens.js';
import { enableForgejo, workflow } from '../../fixtures/workflow-scenario.js';
import { createTask, runGit } from '../../fixtures/e2e-lifecycle-fixture.js';

test('UC-1 two interrupted implementations keep separate contracts, branches and staged edits', async t => {
  await active('separateIndexes', async scenario => {
    const { repoRoot, worktreePath, px } = scenario;
    await assertForegroundOwner(scenario, slug, 'draft:create');
    const base = runGit(repoRoot, ['rev-parse', 'main']);
    assert.match(px(start, 'fail'), /custom: exit 2/);
    await assertForegroundOwner(scenario, slug, 'active:execute');
    const first = status(scenario);
    runGit(worktreePath(slug), ['add', 'first.txt']);
    runGit(repoRoot, ['checkout', '-b', 'feature/docs']);
    createTask(repoRoot, 'task-43', 'Document the greeting');
    runGit(repoRoot, ['add', 'backlog']);
    configureAgents(repoRoot, ['codex']);
    const feature = runGit(repoRoot, ['rev-parse', 'HEAD']);
    await t.test('another mission can start while the first index is dirty', async () => {
      assert.match(px(['draft', '--agent', 'custom', 'task-43']), /Next: px active/);
      await assertForegroundOwner(scenario, 'task-43', 'draft:create');
      assert.match(px(['active', 'task-43', '--implementer', 'codex'], 'fail'), /codex: exit 2/);
      runGit(worktreePath('task-43'), ['add', 'second.txt']);
    });
    for (const [id, file, goal, agent, branch, revision] of [
      [slug, 'first.txt', 'Fix the greeting', 'custom', 'main', base],
      ['task-43', 'second.txt', 'Document the greeting', 'codex', 'feature/docs', feature],
    ]) {
      const tree = worktreePath(id);
      const snapshot = status(scenario, id);
      assert.equal(snapshot.missionStatus, 'active');
      assert.equal(snapshot.assignee, agent);
      assert.equal(snapshot.checkpoints[0].recorded, false);
      if (id === slug) { assert.equal(snapshot.version, first.version); }
      assert.equal(snapshot.brief.goal, goal);
      assert.deepEqual(snapshot.declaredGates, ['bash hello.sh']);
      assert.equal(runGit(tree, ['config', '--get', 'branch.mission/' + id + '.parallixBase']), branch);
      assert.equal(runGit(tree, ['merge-base', 'HEAD', branch]), revision);
      assert.equal(runGit(tree, ['status', '--porcelain']), 'A  ' + file);
    }
    assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']), feature);
    assert.equal(runGit(repoRoot, ['status', '--porcelain']), '');
    await t.test('UC-8.2 the other checkout reads the requested PR and a failed refresh preserves mission state (TASK-2419)', () => {
      const other = worktreePath('task-43');
      enableForgejo(other);
      const read = () => JSON.parse(px(['status', slug, '--json'], 'ok', other));
      const found = read();
      assert.equal(found.branch, 'mission/task-43');
      assert.equal(found.slug, slug);
      assert.equal(found.pullRequest.number, 17);
      assert.equal(found.pullRequest.state, 'open');
      const failed = read();
      assert.equal(failed.pullRequest.error, 'api-failed');
      assert.match(failed.pullRequest.raw, /HTTP 503/);
      assert.equal(failed.version, first.version);
      assert.deepEqual(failed.brief, first.brief);
    });
  });
});

test('the workflow fixture rejects an undeclared Forgejo read even when px status recovers', async () => {
  await assert.rejects(workflow('noCalls', ({ repoRoot, px }) => {
    enableForgejo(repoRoot);
    px(['status', 'task-42']);
  }), /Unscripted external operation: Forgejo GET/);
});

test('UC-1 refuse a dirty checkout on the wrong branch and resume on the mission branch', async t => {
  await active('wrongBranch', async scenario => {
    const { px, worktreePath } = scenario;
    const tree = worktreePath(slug);
    const before = status(scenario);
    const branch = 'mission/' + slug;
    const head = runGit(tree, ['rev-parse', 'HEAD']);
    await t.test('refusal preserves the other branch, index and unstaged work', () => {
      runGit(tree, ['checkout', '-b', 'other']);
      const file = path.join(tree, 'other.txt');
      fs.writeFileSync(file, 'staged\n');
      runGit(tree, ['add', 'other.txt']);
      fs.writeFileSync(file, 'unfinished\n');
      const index = runGit(tree, ['write-tree']);
      assert.match(px(start, 'fail', tree), /is on other, expected mission\/task-42/);
      assert.equal(runGit(tree, ['branch', '--show-current']), 'other');
      assert.equal(runGit(tree, ['rev-parse', 'HEAD']), head);
      assert.equal(runGit(tree, ['rev-parse', branch]), head);
      assert.equal(runGit(tree, ['write-tree']), index);
      assert.equal(fs.readFileSync(file, 'utf8'), 'unfinished\n');
      const refused = JSON.parse(px(['status', slug, '--json'], 'ok', tree));
      assert.equal(refused.missionStatus, 'refined');
      assert.equal(refused.assignee, null);
      assert.deepEqual(refused.checkpoints, before.checkpoints);
      assert.equal(refused.review, null);
    });
    let version: number;
    await t.test('after restoring the checkout a failed agent retains its completion evidence without starting review', () => {
      runGit(tree, ['commit', '-am', 'Save other work']);
      runGit(tree, ['checkout', branch]);
      assert.match(px(start, 'fail'), /custom: exit 2/);
      const after = status(scenario);
      version = after.version;
      assert.equal(after.missionStatus, 'active');
      assert.equal(after.assignee, 'custom');
      assert.equal(after.review, null);
      assert.deepEqual(after.completedSuccessCriteria, [0]);
      assert.equal(after.latestCheckpoint.nextAction, 'Review the greeting');
      assert.equal(after.checkpoints[0].goalCheck[0].evidence, 'hello.sh:1');
      assert.equal(fs.readFileSync(path.join(tree, 'hello.sh'), 'utf8'), greeting['hello.sh']);
      assert.equal(runGit(tree, ['branch', '--show-current']), branch);
      assert.equal(runGit(tree, ['show', 'other:other.txt']), 'unfinished');
      assert.equal(runGit(tree, ['merge-base', 'HEAD', 'other']), head);
      assert.equal(fs.existsSync(path.join(tree, 'other.txt')), false);
    });
    await t.test('UC-3.1 checking from main detects a vanished reference in the linked checkout without changing evidence', () => {
      const file = path.join(tree, 'hello.sh');
      const check = () => JSON.parse(px(['checkpoint', 'check', '--slug', slug, '--json']));
      const onMain = path.join(scenario.repoRoot, 'hello.sh');
      fs.renameSync(file, onMain);
      let missing;
      try { missing = check(); }
      finally { fs.renameSync(onMain, file); }
      assert.equal(missing.version, version);
      assert.equal(missing.ready, false);
      assert.equal(missing.primaryStopReason, 'unverifiable-reference');
      assert.equal(missing.findings[0].checkpoint, 'CP-1');
      assert.match(missing.findings[0].nextCommands[0], /px checkpoint record --name CP-1/);
      const restored = check();
      assert.equal(restored.ready, true);
      assert.equal(restored.version, missing.version);
      assert.deepEqual(restored.findings, []);
    });
    await t.test('UC-3.1 concurrent checkpoint writes preserve each accepted change exactly once', async () => {
      const attempts = await Promise.all(['first', 'second'].map(async writer => {
        const evidence = 'hello.sh:1 checked by ' + writer;
        const args = record('CP-1', evidence);
        const child = spawn(process.execPath, [scenario.worker.entry, ...args], {
          cwd: tree, env: scenario.worker.env, timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'],
        });
        let output = '';
        child.stdout.on('data', chunk => { output += chunk; });
        child.stderr.on('data', chunk => { output += chunk; });
        const [code] = await once(child, 'close');
        return { code, evidence, output };
      }));
      const accepted = attempts.filter(attempt => attempt.code === 0);
      assert.ok(accepted.length, JSON.stringify(attempts));
      for (const attempt of attempts) {
        if (attempt.code === 0) { continue; }
        assert.equal(attempt.code, 1, attempt.output);
        assert.ok(attempt.output.includes(`expected version ${version}, found ${version + 1}`), attempt.output);
      }
      // A process that loads after the first commit can also succeed.
      const current = status(scenario);
      assert.equal(current.version, version + accepted.length);
      const history = JSON.parse(px(['checkpoint', 'history', '--name', 'CP-1'], 'ok', tree));
      const evidence = history.map((row: { checkpoint: { goalCheck: { evidence: string }[] } }) => row.checkpoint.goalCheck[0].evidence);
      assert.equal(evidence[0], 'hello.sh:1');
      assert.deepEqual(evidence.slice(1).sort(), accepted.map(write => write.evidence).sort());
      assert.equal(current.checkpoints[0].goalCheck[0].evidence, evidence.at(-1));
    });
    await t.test('UC-5.2 adding a gate cannot erase a second gate saved during the edit', () => {
      const add = ['gate', 'add', '--command', 'bash check.sh'];
      scenario.worker.env.PARALLIX_TEST_COMPETING_GATE = 'bash second.sh';
      try {
        assert.match(px(add, 'fail', tree), /changed since it was read/);
      } finally { delete scenario.worker.env.PARALLIX_TEST_COMPETING_GATE; }
      assert.deepEqual(status(scenario).declaredGates, ['bash hello.sh', 'bash second.sh']);
      px(add, 'ok', tree);
      assert.deepEqual(status(scenario).declaredGates, ['bash hello.sh', 'bash second.sh', 'bash check.sh']);
    });
  });
});

test('UC-1 reattach the mission checkout and keep unanswered findings on the original round (PX-0087)', async t => {
  await active('unanswered', async scenario => {
    const { repoRoot, worktreePath, px } = scenario;
    const tree = worktreePath(slug);
    const base = runGit(repoRoot, ['rev-parse', 'HEAD']);
    const mission = runGit(tree, ['rev-parse', 'HEAD']);
    await t.test('a missing worktree cannot divert implementation into main', () => {
      runGit(repoRoot, ['worktree', 'remove', tree]);
      assert.match(px(start, 'fail'), /no worktree is checked out on mission\/task-42/);
      assert.match(px(['status', slug]), /Mission status: refined\nAssignee: none/);
      assert.equal(runGit(repoRoot, ['rev-parse', 'mission/' + slug]), mission);
      runGit(repoRoot, ['worktree', 'add', tree, 'mission/' + slug]);
    });
    const head = () => runGit(worktreePath(slug), ['rev-parse', 'HEAD']);
    await t.test('the first repair exits after the reviewer records F1', () => {
      const output = px(start, 'fail');
      assert.match(output, /safety harness committed remaining changes/);
      assert.match(output, /Round 1: launching implementer/);
      assert.equal(runGit(tree, ['show', 'HEAD:hello.sh']), 'echo Hello World');
      assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']), base);
      assert.equal(runGit(repoRoot, ['status', '--porcelain']), '');
    });
    const before = status(scenario);
    const revision = head();
    assert.equal(before.review.recovery.restartCommand, 'active:execute');
    assert.equal(before.review.phase, 'fixing');
    assert.deepEqual(before.review.history[0].findings, [{ id: 'F1', summary: 'Missing exclamation mark', location: 'hello.sh:1' }]);
    await t.test('an execute exit without a resolution sends the original finding back to the implementer', () => {
      const output = px(['active', slug], 'fail');
      assert.match(output, /Round 1: launching implementer .* for act-on-review/);
      assert.doesNotMatch(output, /Running mission-declared gates|launching reviewer|Round 2/);
      const after = status(scenario);
      assert.equal(after.review.round, 1);
      assert.deepEqual(after.review.history, before.review.history);
      assert.deepEqual(after.checkpoints, before.checkpoints);
      assert.equal(after.review.progress.revision, before.review.progress.revision);
      assert.equal(head(), revision);
      assert.equal(after.review.recovery.restartCommand, 'active:execute');
    });
    await t.test('a Backlog status commit cannot count as a fix or unlock a successor (TASK-2478)', () => {
      const judged = before.review.history[0].decidedRevision;
      assert.notEqual(revision, judged);
      assert.equal(runGit(tree, ['diff', '--name-only', judged, revision]), 'backlog/tasks/task-42 - correct-the-greeting.md');
      assert.match(px(resolveFinding, 'fail', tree), /revision did not change/);
      const refused = status(scenario);
      assert.deepEqual(refused.review.history, before.review.history);
      assert.deepEqual(refused.checkpoints, before.checkpoints);
      assert.equal(refused.review.phase, 'fixing');
      assert.equal(head(), revision);
    });
    await t.test('an execute agent answering F1 advances only the repaired revision (PX-0036.01, PX-0059.01)', () => {
      fs.writeFileSync(path.join(tree, 'hello.sh'), punctuated['hello.sh']);
      runGit(tree, ['commit', '-am', 'Restore the exclamation mark']);
      const fixed = head();
      px(['active', slug]);
      const after = status(scenario);
      assert.equal(after.review.phase, 'approved');
      assert.equal(after.review.round, 2);
      assert.equal(after.review.history.length, 2);
      const [first, second] = after.review.history;
      assert.deepEqual(first.findings, before.review.history[0].findings);
      assert.equal(first.decidedRevision, before.review.history[0].decidedRevision);
      assert.equal(first.disposition, 'REQUEST_CHANGES');
      assert.equal(first.fixes.length, 1);
      assert.match(first.fixes[0], /^F1: CHANGES_MADE/);
      assert.equal(second.disposition, 'APPROVED');
      assert.equal(second.reviewer, 'codex');
      assert.equal(second.implementer, 'custom');
      assert.equal(after.review.approvalCoverage.approvedRevision, second.decidedRevision);
      assert.equal(runGit(tree, ['merge-base', fixed, second.decidedRevision]), fixed);
      assert.equal(runGit(tree, ['show', second.decidedRevision + ':hello.sh']), 'echo Hello World!');
      assert.equal(after.checkpoints[0].goalCheck[0].evidence, 'hello.sh:1 punctuation');
      assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']), base);
    });
  });
});
