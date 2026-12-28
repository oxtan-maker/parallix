import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { initCommittedRepository } from '../../fixtures/git-repository.js';
import { prepareAssignments, workflow } from '../../fixtures/operations.js';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import { changeTask } from '../../fixtures/workflow-scenario.js';

test('UC-4.1 a measured draft has a stage owner but cannot supply a completed cohort', async () => {
  await workflow('greeting', ({ px, worker, repoRoot }) => {
    px(['draft', 'task-42', '--agent', 'custom']);
    const [telemetry, cohort] = pxSequence(worker, repoRoot, [
      ['stats', '--mission', 'task-42'], ['stats', 'cohorts', '--by', 'implementer'],
    ]);
    assert.match(telemetry, /^draft +— +— +custom +(— +){6}—/m);
    assert.match(telemetry, /retained history · 0 completed missions/);
    assert.match(cohort, /No completed missions in this repository/);
  });
});

test('UC-4.1 imported closure without a delivery event or agent measurements earns no delivery credit', async () => {
  await workflow('noCalls', ({ repoRoot, px, worker }) => {
    changeTask(repoRoot, 'status: backlog\nassignee: []', 'status: done\nassignee: [codex]');
    px(['import-legacy']);
    const [status, telemetry, cohort] = pxSequence(worker, repoRoot, [
      ['status', 'task-42'], ['stats', '--mission', 'task-42'], ['stats', 'cohorts', '--by', 'implementer'],
    ]);
    assert.match(status, /Mission status: done\nClosed at: .*\nAssignee: codex/);
    assert.match(telemetry, /No telemetry rows recorded for mission "task-42"/);
    assert.match(cohort, /No completed missions in this repository/);
  });
});

test('UC-4.3 recover from an inverted range and read adjacent local weeks over the spring clock change', async () => {
  await workflow('noCalls', ({ px, worker }) => {
    worker.env.TZ = 'Europe/Stockholm';
    assert.match(px(['stats', '--from', '2026-04-04', '--to', '2026-03-29'], 'fail'), /start date .* after end date/);
    const weekly = px(['stats', '--today', '2026-03-30']);
    assert.match(weekly, /Reporting timezone: Europe\/Stockholm/);
    assert.match(weekly, /Current rolling 7 days +2026-03-24 → 2026-03-30 +0 +0 +— \(no completions\)/);
    assert.match(weekly, /Previous rolling 7 days +2026-03-17 → 2026-03-23 +0 +0 +— \(no completions\)/);
  });
});

test('UC-4.3 credit the implementer once on delivery day after landing retry and isolate a second repository (TASK-1415)', async () => {
  await workflow('delivery', scenario => {
    const { repoRoot, px, worker } = scenario;
    worker.env.TZ = 'UTC';
    prepareAssignments(scenario, [42, 43]);
    px(['active', 'task-42']);
    const from = new Date().toISOString().slice(0, 10);
    px(['integrate', 'task-42']);
    const to = new Date().toISOString().slice(0, 10);
    const landed = runGit(repoRoot, ['rev-parse', 'HEAD']);
    assert.match(px(['integrate', 'task-42']), /already integrated/);
    assert.equal(runGit(repoRoot, ['rev-parse', 'HEAD']), landed);
    const done = JSON.parse(px(['status', 'task-42', '--json']));
    assert.equal(done.missionStatus, 'done');
    assert.ok(done.closedAt);
    assert.match(px(['cancel', 'task-42', '--yes'], 'fail'), /integrated Mission closeout/);
    assert.deepEqual(JSON.parse(px(['status', 'task-42', '--json'])), done);
    const range = ['stats', '--from', from, '--to', to];
    const previous = new Date(Date.parse(from) - 86_400_000).toISOString().slice(0, 10);
    const nextWeek = new Date(Date.parse(to) + 8 * 86_400_000).toISOString().slice(0, 10);
    const [report, cohort, priorDay, rolling] = pxSequence(worker, repoRoot, [
      range, ['stats', 'cohorts', '--by', 'implementer'],
      ['stats', '--from', previous, '--to', previous], ['stats', '--today', nextWeek],
    ]);
    assert.ok(report.includes('Mission flow (' + from + ' → ' + to + ')'));
    assert.match(report, /# completed missions .*\n1 +0 +1 +0 /);
    assert.match(report, /Selected range .* +0 +1 +0\.0%/);
    assert.match(report, /retained history · 1 completed missions/);
    assert.match(cohort, /^custom \(low-sample\) +1 .*n\/a +n\/a +n\/a/m);
    assert.doesNotMatch(cohort, /^codex /m);
    assert.match(priorDay, /Selected range .* +0 +0 +— \(no completions\)/);
    assert.match(rolling, /Current rolling 7 days .* +0 +0 +— \(no completions\)/);
    assert.match(rolling, /Previous rolling 7 days .* +0 +1 +0\.0%/);
    const other = path.join(repoRoot, '..', 'other');
    fs.mkdirSync(other);
    initCommittedRepository(other, { 'README.md': 'Independent checkout' });
    worker.env.PRIMARY_WORKTREE = other;
    assert.match(px(range, 'ok', other), /Selected range .* +0 +0 +— \(no completions\)/);
  });
});
