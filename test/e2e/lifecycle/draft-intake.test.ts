import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { author } from '../../fixtures/workflow-goldens.js';
import { workflow, changeTask } from '../../fixtures/workflow-scenario.js';

test('UC-2.1/UC-7.2/UC-5.0 draft a Backlog.md task and read its contract after only the branch mirror advances (TASK-2612)', async () => {
  await workflow('backlog', ({ px, repoRoot, worktreePath }) => {
    const file = changeTask(repoRoot, 'title: Correct the greeting', 'title: >-\n  Correct the\n  greeting');
    const before = runGit(repoRoot, ['rev-parse', 'HEAD']);
    const output = px(['draft', 'task-42', '--agent', 'custom']);
    const worktree = worktreePath('task-42');
    assert.ok(output.includes(worktree));
    assert.match(output, /Drafted task-42 in .*Correct the greeting/);
    assert.match(output, /1 success criterion .* 1 checkpoint .* 1 gate/);
    assert.match(output, /Next: px active/);
    assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']), before);
    assert.equal(runGit(worktree, ['branch', '--show-current']), 'mission/task-42');
    assert.equal(runGit(worktree, ['config', '--get', 'branch.mission/task-42.parallixBase']), 'main');
    assert.equal(runGit(worktree, ['status', '--porcelain']), '');
    assert.match(fs.readFileSync(path.join(repoRoot, file), 'utf8'), /status: backlog/);
    assert.match(fs.readFileSync(path.join(worktree, file), 'utf8'), /status: refined/);
    assert.equal(fs.existsSync(path.join(worktree, 'missions')), false);
    const status = px(['status', 'task-42']);
    for (const fact of [
      'Title: Correct the greeting', 'Mission status: refined', 'Classification: ai_sdlc',
      'Goal: Fix the greeting', 'Why: The greeting has a typo', 'Scope: Correct hello.sh',
      'Out of scope: Changing the shell', '[ ] Print Hello World', 'CP-1: Check the greeting',
      'Declared gates: bash hello.sh', 'Last checkpoint: none', 'Review: not started',
    ]) { assert.ok(status.includes(fact), fact + '\n' + status); }
  });
});

test('UC-2.1 draft a custom prompt without a Backlog.md project and reopen it by its assigned ID (TASK-2468)', async () => {
  await workflow('newIdentity', ({ repoRoot, px, worktreePath }) => {
    runGit(repoRoot, ['rm', '-r', 'backlog']);
    runGit(repoRoot, ['commit', '-m', 'Start without a Backlog.md project']);
    const request = 'Fix the typo in the greeting';
    const output = px(['draft', request, '--agent', 'custom']);
    assert.match(output, /Drafted px-0001/);
    assert.match(output, /Next: px active/);
    assert.equal(runGit(worktreePath('px-0001'), ['branch', '--show-current']), 'mission/px-0001');
    const status = px(['status', 'px-0001']);
    assert.ok(status.includes('Title: ' + request));
    assert.match(status, /Mission status: refined/);
    assert.match(status, /Goal: Fix the greeting/);
  });
});

test('UC-2.1 a classification restart records the decision in Mission state (TASK-2731)', async () => {
  await workflow('classify', ({ repoRoot, px }) => {
    // Classification repair selects afresh from a random pool. Keep this
    // scenario deterministic. The recovery journeys exercise both families.
    const file = path.join(repoRoot, 'config/agents.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.steps.draft.eligible = ['custom'];
    fs.writeFileSync(file, JSON.stringify(config));
    runGit(repoRoot, ['commit', '-am', 'Use one eligible drafter for classification repair']);
    changeTask(repoRoot, 'labels: [ai_sdlc]', 'labels: [unknown]');
    const output = px(['draft', 'task-42', '--agent', 'custom']);
    assert.match(output, /Next: px active/);
    assert.match(px(['status', 'task-42']), /Mission status: refined\s+Assignee: .*\s+Classification: ai_sdlc/);
  });
});

test('UC-5.0 the drafter must record the reproduction test path and root cause evidence to complete bug refinement', async () => {
  await workflow('bug', ({ repoRoot, px }) => {
    changeTask(repoRoot, 'labels: [ai_sdlc]', 'labels: [ai_sdlc, bug]');
    assert.match(px(['draft', 'task-42', '--agent', 'custom']), /attempt 2\/2/);
    const status = px(['status', 'task-42']);
    assert.match(status, /Mission status: refined/);
    assert.match(status, /test\/greeting.test.ts/);
    assert.match(status, /A typo in hello.sh/);
  });
});

test('UC-5.0 reject invalid contract writes without changing the saved plan (TASK-2731)', async t => {
  await workflow('greeting', async ({ px }) => {
    px(['draft', 'task-42', '--agent', 'custom']);
    const status = () => px(['status', 'task-42']);
    const original = status();
    assert.doesNotMatch(original, /^Version:|--expected-version/m);
    await t.test('a duplicate criterion cannot replace the goal or any list', () => {
      const proposed = author.map(value => value === 'Fix the greeting' ? 'Unwanted change' : value);
      const command = [...proposed, '--slug', 'task-42'];
      assert.match(px([...command, '--criterion', 'Print Hello World'], 'fail'), /success criterion is already declared/);
      const saved = status();
      assert.equal(saved, original);
      assert.match(saved, /Goal: Fix the greeting/);
      assert.match(saved, /CP-1: Check the greeting/);
      assert.doesNotMatch(saved, /Unwanted change/);
    });
  });
});
