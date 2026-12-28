import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setupHook, failedHook } from '../../fixtures/workflow-goldens.js';
import { workflow } from '../../fixtures/workflow-scenario.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';

test('UC-2.1 bad child references never consume an identity or draft the parent (PX-0045)', async () => {
  await workflow('newIdentity', ({ px, worktreePath }) => {
    for (const id of ['task-42.01', 'px-0001.02']) {
      const result = px(['draft', id], 'fail');
      assert.match(result, /refused before launch/);
      assert.ok(result.includes('px status ' + id));
      assert.equal(fs.existsSync(worktreePath(id)), false);
    }
    for (const malformed of ['px-0001.00', 'px-41.01', 'px-0001.1', 'px-0001.01.02']) {
      assert.match(px(['draft', malformed], 'fail'), /not a Mission identity/);
    }
    assert.equal(fs.existsSync(worktreePath('task-42')), false);
    const result = px(['draft', 'px-0041.01 fix the greeting', '--agent', 'custom']);
    assert.match(result, /Drafted px-0001 .*px-0041.01 fix the greeting/);
  });
});

test('UC-1 dirty layout config stops before worktree creation', async () => {
  await workflow('noCalls', ({ repoRoot, px, worktreePath }) => {
    fs.appendFileSync(path.join(repoRoot, 'workflow.config.json'), '\n');
    const result = px(['draft', 'task-42', '--agent', 'custom'], 'fail');
    assert.match(result, /uncommitted/);
    assert.match(result, /workflow.config.json/);
    assert.equal(fs.existsSync(worktreePath('task-42')), false);
  });
});

function hook(repo: string, command: string) {
  const file = path.join(repo, 'workflow.config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.adapters.draft = { preDraftCommand: command };
  fs.writeFileSync(file, JSON.stringify(config));
  runGit(repo, ['commit', '-am', 'Configure worktree setup']);
}

test('UC-1 the setup hook runs in the isolated checkout with its own query state (TASK-2714)', async () => {
  await workflow('greeting', ({ repoRoot, px, worktreePath }) => {
    hook(repoRoot, setupHook);
    const graph = path.join(repoRoot, 'graphify-out');
    fs.mkdirSync(graph);
    fs.writeFileSync(path.join(graph, 'graph.json'), '{}');
    fs.writeFileSync(path.join(graph, 'snapshot.html'), 'archive');
    const result = px(['draft', 'task-42', '--agent', 'custom']);
    assert.match(result, /Worktree checkout \d+ms; install hook \d+ms \(store warm\)/);
    const copy = path.join(worktreePath('task-42'), 'graphify-out');
    assert.equal(fs.existsSync(path.join(copy, 'snapshot.html')), false);
    assert.equal(fs.readFileSync(path.join(copy, 'graph.json'), 'utf8'), '{}');
    fs.writeFileSync(path.join(copy, 'graph.json'), '{"changed":true}');
    assert.equal(fs.readFileSync(path.join(graph, 'graph.json'), 'utf8'), '{}');
  });
});

test('UC-1 failed setup names the environment problem before any agent runs (TASK-2707)', async () => {
  await workflow('noCalls', ({ repoRoot, px }) => {
    hook(repoRoot, failedHook);
    const result = px(['draft', 'task-42', '--agent', 'custom'], 'fail');
    assert.match(result, /Environment failure: the pre-draft hook .*status 7/);
    assert.match(result, /missing-lockfile/);
    assert.doesNotMatch(result, /Next: px active/);
  });
});
