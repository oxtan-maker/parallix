import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { VerificationMeasurement } from '../../../src/application/ports/verification-observation.js';
import { runtime, configure, draft, active, status, rows } from '../../fixtures/runtime-scenario.js';
import { gates, opinions } from '../../fixtures/runtime-goldens.js';
import { enableForgejo } from '../../fixtures/workflow-scenario.js';
import { runGit, readIntegrationGateResult } from '../../fixtures/e2e-lifecycle-fixture.js';

test('UC-1/UC-5.1/UC-1.2 configured branch, model, stage opinions and gates survive linked checkout and review', async () => {
  await runtime('configured', ({ repoRoot, px, stateHome, postIntegrateHookLines }) => {
    configure(repoRoot, {
      missions: { worktreePattern: '../workspace-<slug>', branchPrefix: 'feature' },
      agents: { models: { codex: 'repository-model', custom: 'stub/custom' } },
      prompts: { override: 'opinion.md', reviewOverride: 'review.md' },
      gates: {
        resources: { test: 1 }, parallel: { preIntegration: 2 },
        preIntegration: gates.map((command, order) => ({ key: ['unit', 'integration-ci'][order], command, order, resource: 'test' })),
      },
    }, { draft: ['codex'], files: opinions });
    const checkout = path.resolve(repoRoot, '../workspace-task-42');
    assert.match(px(draft), /Next: px active/);
    assert.equal(runGit(checkout, ['branch', '--show-current']), 'feature/task-42');
    fs.writeFileSync(path.join(repoRoot, 'review.md'), 'Primary checkout only');
    fs.mkdirSync(path.join(checkout, '.workflow'), { recursive: true });
    const result = px(active, 'ok', checkout);
    assert.match(result, /All integration gates passed/);
    const reopened = px(status);
    assert.match(reopened, /Review: round 1, phase approved/);
    assert.match(reopened, /integrate-shortcut-eligible/);
    assert.equal(runGit(checkout, ['show', 'HEAD:hello.sh']), 'echo Hello World');
    assert.ok(!fs.existsSync(path.join(repoRoot, 'hello.sh')));
    checkAdmission(stateHome, reopened);
    for (const file of ['unit-ran', 'ci-ran']) {
      assert.equal(fs.readFileSync(path.join(checkout, '.workflow', file), 'utf8'), 'integration task-42 ' + checkout + '\n');
    }
    assert.deepEqual(rows(stateHome, 'SELECT * FROM custom_agent_leases'), []);
    assert.deepEqual(rows(stateHome, 'SELECT * FROM admission_process_groups'), []);
    const run = readIntegrationGateResult(checkout)?.gateRunId;
    assert.ok(run);
    fs.writeFileSync(path.join(repoRoot, 'review.md'), opinions['review.md']);
    assert.ok(px(['integrate', 'task-42']).includes('recorded run ' + run));
    assert.equal(runGit(repoRoot, ['show', 'HEAD:hello.sh']), 'echo Hello World');
    assert.equal(runGit(repoRoot, ['branch', '--list', 'feature/task-42']), '');
    assert.equal(fs.existsSync(checkout), false);
    assert.equal(JSON.parse(px([...status, '--json'])).missionStatus, 'done');
    assert.equal(postIntegrateHookLines().length, 1);
  });
});

// TASK-2840. Two gates compete for one resource on the operator database
// while the workflow records progress on the same file.
function checkAdmission(home: string, statusText: string) {
  const attempts = rows(home, "SELECT event_data FROM operational_history WHERE event_type = 'verification.attempt' ORDER BY id")
    .map(row => JSON.parse(String(row.event_data)) as VerificationMeasurement)
    .filter(event => event.phase === 'integration');
  const terminal = attempts.filter(event => event.finishedAt);
  assert.deepEqual(terminal.map(event => event.gate).sort(), ['integration-ci', 'unit']);
  const [operation] = rows(home, "SELECT id, generation FROM workflow_operations WHERE phase = 'completed' AND mission_id = 'task-42' ORDER BY rowid DESC");
  for (const event of terminal) {
    assert.equal(event.operationId, operation.id);
    assert.equal(event.operationGeneration, operation.generation);
    assert.equal(event.missionId, 'task-42');
    assert.ok(event.revision && statusText.includes('decided revision: ' + event.revision));
    assert.equal(event.result, 'passed');
    assert.deepEqual(attempts.filter(row => row.id === event.id).map(row => [!!row.startedAt, !!row.finishedAt]),
      [[false, false], [true, false], [true, true]]);
  }
  assert.ok(terminal[0].finishedAt! <= terminal[1].startedAt!, 'shared test slots must be serialized');
}

test('UC-8.2 startup and status look up the same PR on a configured branch', async () => {
  await runtime('forgejoBranch', ({ repoRoot, px, worktreePath }) => {
    configure(repoRoot, { missions: { branchPrefix: 'change' } });
    px(draft);
    const tree = worktreePath('task-42');
    enableForgejo(tree);
    assert.match(px(active, 'fail', tree), /custom: exit 2/);
    const state = JSON.parse(px([...status, '--json'], 'ok', tree));
    assert.equal(state.branch, 'change/task-42');
    assert.equal(state.pullRequest.number, 31);
    assert.equal(state.missionStatus, 'active');
  });
});
