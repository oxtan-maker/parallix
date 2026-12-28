import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { prepareAssignments, workflow } from '../../fixtures/operations.js';

test('UC-8.3 lead retries once and escalates the same active failure with evidence despite assignment writes', async () => {
  await workflow('repeatedFailure', async scenario => {
    const { repoRoot, worker, px } = scenario;
    prepareAssignments(scenario);
    assert.match(px(['active', 'task-42'], 'fail'), /Worker unavailable/);
    assert.match(px(['lead', '--dry-run']), /Worker unavailable.*board offers px active task-42/);
    const lead = spawn(process.execPath, [worker.entry, 'lead', '--poll', '0.2'], {
      cwd: repoRoot, env: { ...worker.env, TYPESAFE_API_KEY: 'scripted' }, timeout: 24000, killSignal: 'SIGKILL',
    });
    let log = '';
    function observe(chunk: Buffer) {
      log += chunk;
      if (!lead.killed && /escalated +task-42|Started px active task-42[\s\S]*Started px active task-42/.test(log)) {
        lead.kill('SIGINT');
      }
    }
    lead.stdout.on('data', observe);
    lead.stderr.on('data', observe);
    const [exit] = await once(lead, 'close');
    assert.equal(log.match(/Started px active task-42/g)?.length, 1, log);
    assert.match(log, /operator judgment escalate: .*Selected escalate by typesafe\/fixture.*evidence mission:task-42@\d+, progress:.*consultations 1/);
    assert.match(log, /escalated +task-42/);
    assert.equal(exit, 130, log);
    assert.match(px(['lead', '--dry-run']), /Worker unavailable.*board offers px active task-42/);
  });
});

test('UC-7.2 a carried row cannot satisfy an unverified repair or bypass an operator decision (TASK-2799, TASK-2858)', async () => {
  await workflow('contractStop', scenario => {
    const { px } = scenario;
    prepareAssignments(scenario);
    assert.match(px(['active', 'task-42'], 'fail'), /Missing design decision/);
    const check = () => JSON.parse(px(['checkpoint', 'check', '--slug', 'task-42', '--json']));
    const before = check();
    assert.equal(before.ready, false);
    assert.equal(before.primaryStopReason, 'human-only-contract-blocker');
    const status = px(['status', 'task-42']);
    assert.match(status, /\[x\] CP-1:[\s\S]*\[ \] CP-2: Repair incident .*bash hello.sh/);
    assert.match(status, /harness verified: false[\s\S]*carried from CP-1/);
    const repair = JSON.parse(px(['status', 'task-42', '--json'])).checkpoints.at(-1);
    assert.equal(repair.name, 'CP-2');
    assert.equal(repair.recorded, true);
    assert.equal(repair.repairCompleted, false);
    assert.match(px(['lead', '--once']), /human +task-42 .*Needs operator.*px checkpoint correct-invalid-contract --name CP-2/);
    assert.deepEqual(check(), before);
    px(['checkpoint', 'correct-invalid-contract', '--slug', 'task-42', '--name', 'CP-2',
      '--operator', 'Maintainer', '--decision', 'Keep the declared shell check', '--evidence', 'hello.sh:1']);
    assert.equal(check().primaryStopReason, 'missing-checkpoint');
    assert.match(px(['lead', '--dry-run']), /board offers px review task-42/);
  });
});
