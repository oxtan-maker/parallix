import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { prepareAssignments, workflow } from '../../fixtures/operations.js';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import { author } from '../../fixtures/workflow-goldens.js';
import { changeTask } from '../../fixtures/workflow-scenario.js';

test('UC-7.2 discover status and checkpoint inspection, then distinguish a task from an authored Mission', async () => {
  await workflow('noCalls', ({ px, worker, repoRoot }) => {
    const [help, statusHelp, checkpointHelp] = pxSequence(worker, repoRoot, [
      ['--help'], ['status', '--help'], ['checkpoint', '--help'],
    ]);
    assert.match(help, /status \[<slug>\] \[--json\]/);
    assert.match(help, /checkpoint plan\|unplan\|record[\s\S]*check \[--json\]/);
    assert.match(statusHelp, /px status \[<slug>\] \[--json\]/);
    const query = ['status', 'task-42', '--json'];
    assert.equal(JSON.parse(px(query)).version, null);
    assert.match(help, /mission author/);
    pxSequence(worker, repoRoot, [['import-legacy'], [...author, '--slug', 'task-42']]);
    const plan = JSON.parse(px(query));
    assert.equal(plan.brief.goal, 'Fix the greeting');
    assert.match(checkpointHelp, /check +\[--slug <slug>\] \[--json\]/);
    const check = JSON.parse(px(['checkpoint', 'check', '--slug', 'task-42', '--json']));
    assert.equal(check.ready, false);
    assert.equal(check.version, plan.version);
    assert.equal(check.primaryStopReason, 'missing-checkpoint');
    assert.deepEqual(JSON.parse(px(query)), plan);
  });
});

test('UC-7.2 discover migration, assignment and supervision without mistaking help for a write', async () => {
  await workflow('noCalls', ({ px, worker, repoRoot }) => {
    const [help, leadHelp, importHelp, assignHelp] = pxSequence(worker, repoRoot, [
      ['--help'], ['lead', '--help'], ['import-legacy', '--help'], ['assign', '--help'],
    ]);
    assert.match(help, /import-legacy \[--dry-run\]/);
    assert.match(help, /assign --agent/);
    assert.match(help, /lead .*--once.*--dry-run/);
    assert.match(leadHelp, /px lead .*--once.*--dry-run/);
    assert.match(importHelp, /px import-legacy .*--dry-run.*--existing-only/);
    assert.match(px(['import-legacy']), /importable 1/);
    assert.match(assignHelp, /px assign +\[--slug <slug>\] --agent <family>/);
    px(['assign', '--slug', 'task-42', '--agent', 'codex']);
    assert.match(px(['status', 'task-42']), /Assignee: codex/);
    px(['unassign', '--slug', 'task-42']);
    assert.equal(JSON.parse(px(['status', 'task-42', '--json'])).assignee, null);
    assert.match(px(['lead', '--dry-run']), /no missions to supervise/);
  });
});

test('UC-7.2 a historical refined task has no invented contract, approval or checkpoint', async () => {
  await workflow('noCalls', ({ repoRoot, px }) => {
    changeTask(repoRoot, 'status: backlog', 'status: refined');
    px(['import-legacy']);
    const status = px(['status', 'task-42']);
    assert.match(status, /Mission status: refined/);
    assert.match(status, /Brief: none recorded[\s\S]*Declared gates: none/);
    assert.match(status, /Last checkpoint: none\nReview: not started/);
    assert.match(status, /integration tests unobserved/);
  });
});

test('UC-7.2 a stale unassign cannot erase another operator’s assignment, a refreshed write succeeds', async () => {
  await workflow('noCalls', ({ px, worker, repoRoot }) => {
    const query = ['status', 'task-42', '--json'];
    const unassign = ['unassign', '--slug', 'task-42'];
    pxSequence(worker, repoRoot, [['import-legacy'], ['assign', '--slug', 'task-42', '--agent', 'custom']]);
    const initial = JSON.parse(px(query));
    assert.match(px([...unassign, '--expected-version', String(initial.version)], 'fail'), /Unsupported option.*px status/);
    worker.env.PARALLIX_TEST_COMPETING_ASSIGNMENT = '1';
    try {
      assert.match(px(unassign, 'fail'), /stale write.*task-42/i);
    } finally { delete worker.env.PARALLIX_TEST_COMPETING_ASSIGNMENT; }
    const current = JSON.parse(px(query));
    assert.equal(current.assignee, 'codex');
    assert.equal(current.version, initial.version + 1);
    px(unassign);
    const reopened = JSON.parse(px(query));
    assert.equal(reopened.assignee, null);
    assert.equal(reopened.version, current.version + 1);
  });
});

test('UC-7.2 a missing explicit target cannot silently redirect a write to the current branch', async () => {
  await workflow('noCalls', scenario => {
    prepareAssignments(scenario, [42, 43]);
    const { px, worker, worktreePath } = scenario;
    const tree = worktreePath('task-42');
    const nested = path.join(tree, 'task-43');
    fs.mkdirSync(nested);
    const read = (id: string) => JSON.parse(px(['status', id, '--json']));
    px(['assign', '--agent', 'custom'], 'ok', nested);
    const current = read('task-42');
    assert.equal(current.assignee, 'custom');
    pxSequence(worker, nested, [
      { args: ['unassign', '--slug'], refusal: '--slug needs a value' },
      { args: ['unassign', '--slug=task-43'], refusal: '--slug <slug>' },
      { args: ['unassign', '--slug', 'task-43', '--slug', 'task-42'], refusal: '--slug <slug>' },
    ]);
    assert.deepEqual(read('task-42'), current);
    px(['assign', '--agent', 'codex', '--slug', 'task-43'], 'ok', nested);
    assert.equal(read('task-43').assignee, 'codex');
    runGit(tree, ['checkout', '--detach']);
    assert.match(px(['unassign'], 'fail', nested), /no mission slug/);
    assert.equal(read('task-42').assignee, 'custom');
    assert.equal(read('task-43').assignee, 'codex');
  });
});
