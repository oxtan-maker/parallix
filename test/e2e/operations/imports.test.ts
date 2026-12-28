import { workflow } from '../../fixtures/operations.js';
import test from 'node:test';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';

const task = 'backlog/tasks/task-42 - correct-the-greeting.md';
const predecessor = 'backlog/tasks/task-43 - before.md';

function commit(repo: string) {
  runGit(repo, ['add', 'backlog']);
  runGit(repo, ['commit', '-m', 'Update migration inputs']);
  return runGit(repo, ['rev-parse', 'HEAD']);
}

function addPredecessor(repo: string, source: string) {
  fs.writeFileSync(path.join(repo, predecessor), source.replace('TASK-42', 'TASK-43').replace('Correct the greeting', 'Before'));
}

test('UC-2.1 import pins the body and resolves a later predecessor before both files disappear', async () => {
  await workflow('noCalls', ({ repoRoot, px }) => {
    const file = path.join(repoRoot, task);
    const original = fs.readFileSync(file, 'utf8');
    const body = original.replace('status: backlog', 'status: refined').replace('assignee: []', 'assignee: [codex]')
      .replace('dependencies: []', 'dependencies: [TASK-43, TASK-43]');
    fs.writeFileSync(file, body);
    addPredecessor(repoRoot, original);
    const revision = commit(repoRoot);
    assert.match(px(['import-legacy', '--dry-run']), /dry run.*importable 2/);
    const read = () => JSON.parse(px(['status', 'task-42', '--json']));
    assert.equal(read().version, null);
    assert.match(px(['import-legacy']), /importable 2.*conflicting 0/);
    assert.equal(JSON.parse(px(['audit-legacy', '--json'])).verdict, 'GO');
    runGit(repoRoot, ['rm', task, predecessor]);
    commit(repoRoot);
    const saved = read();
    assert.deepEqual(saved.externalTaskRef, { source: 'backlog-md', id: 'TASK-42', url: task + '@' + revision });
    assert.equal(saved.legacyTaskContent, body);
    assert.equal(saved.slug, 'task-42');
    assert.equal(saved.missionStatus, 'refined');
    assert.equal(saved.assignee, 'codex');
    assert.deepEqual(saved.dependencies, ['task-43']);
    assert.equal(saved.brief, null);
    assert.equal(saved.review, null);
    assert.match(px(['status', 'task-43']), /Title: Before/);
    assert.match(px(['depends', 'add', '--slug', 'task-42', '--on', 'task-43'], 'fail'), /already declared/);
    assert.equal(read().version, saved.version);
  });
});

test('UC-2.1 conflicting task IDs fail the command, correction and replay leave one authoritative assignment', async () => {
  await workflow('noCalls', ({ repoRoot, px }) => {
    const duplicate = 'backlog/tasks/task-42 - collision.md';
    fs.writeFileSync(path.join(repoRoot, duplicate), fs.readFileSync(path.join(repoRoot, task), 'utf8')
      .replace('Correct the greeting', 'Other task'));
    commit(repoRoot);
    assert.match(px(['import-legacy'], 'fail'), /TASK-42: 2 historical copies disagree/);
    const read = () => JSON.parse(px(['status', 'task-42', '--json']));
    assert.equal(read().version, null);
    runGit(repoRoot, ['rm', duplicate]);
    commit(repoRoot);
    assert.match(px(['import-legacy']), /importable 1.*conflicting 0/);
    px(['assign', '--slug', 'task-42', '--agent', 'custom']);
    const before = read();
    assert.equal(before.title, 'Correct the greeting');
    assert.equal(before.assignee, 'custom');
    assert.match(px(['import-legacy']), /importable 0, already materialized 1/);
    assert.deepEqual(read(), before);
  });
});

test('UC-2.1 retry links a missing predecessor once, then respects operator removal', async () => {
  await workflow('noCalls', ({ repoRoot, px }) => {
    const file = path.join(repoRoot, task);
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original.replace('dependencies: []', 'dependencies: [TASK-43]'));
    commit(repoRoot);
    assert.match(px(['import-legacy'], 'fail'), /unresolved dependency: TASK-42: dependency TASK-43/);
    const dependencies = () => JSON.parse(px(['status', 'task-42', '--json'])).dependencies;
    assert.deepEqual(dependencies(), []);
    addPredecessor(repoRoot, original);
    commit(repoRoot);
    assert.match(px(['import-legacy']), /importable 1, already materialized 1/);
    assert.deepEqual(dependencies(), ['task-43']);
    px(['depends', 'remove', '--slug', 'task-42', '--on', 'task-43']);
    assert.match(px(['import-legacy']), /already materialized 2/);
    assert.deepEqual(dependencies(), []);
  });
});

test('UC-2.1 a refresh pins only committed corrections and leaves new tasks and live assignments alone', async () => {
  await workflow('noCalls', ({ repoRoot, px, worker }) => {
    const file = path.join(repoRoot, task);
    const original = fs.readFileSync(file, 'utf8').replace('status: backlog', 'status: refined');
    fs.writeFileSync(file, original);
    const first = commit(repoRoot);
    pxSequence(worker, repoRoot, [['import-legacy'], ['assign', '--slug', 'task-42', '--agent', 'custom']]);
    const refresh = ['import-legacy', '--existing-only'];
    const query = ['status', 'task-42', '--json'];
    const correction = original.replace('assignee: []', 'assignee: [codex]') + '\nCorrected instructions.\n';
    fs.writeFileSync(file, correction);
    assert.match(px(refresh, 'fail'), /source differs from pinned Git commit/);
    const unchanged = JSON.parse(px(query));
    assert.equal(unchanged.legacyTaskContent, original);
    assert.equal(unchanged.externalTaskRef.url, task + '@' + first);

    addPredecessor(repoRoot, original);
    const revision = commit(repoRoot);
    assert.match(px(refresh), /importable 1, already materialized 0/);
    assert.equal(JSON.parse(px(['status', 'task-43', '--json'])).version, null);
    const updated = JSON.parse(px(query));
    assert.equal(updated.externalTaskRef.url, task + '@' + revision);
    assert.equal(updated.legacyTaskContent, correction);
    assert.equal(updated.assignee, 'custom');
    assert.equal(updated.version, unchanged.version + 1);
  });
});
