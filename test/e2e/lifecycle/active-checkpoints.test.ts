import test from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import assert from 'node:assert/strict';
import { active, activeOperation, assertFinished, status } from '../../fixtures/active-scenario.js';
import { complete, correction, invalidCp2, record, repairProof, slug, start } from '../../fixtures/active-goldens.js';
import type { Scenario } from '../../fixtures/workflow-scenario.js';

function assertPlanComplete(scenario: Scenario) {
  const result = assertFinished(scenario, 'codex');
  assert.equal(result.review.history[0].implementer, 'codex');
  assert.equal(result.review.history[0].reviewer, 'claude');
  assert.equal(result.checkpoints.length, 2);
  assert.deepEqual(result.completedSuccessCriteria, [0, 1]);
  assert.deepEqual(result.checkpoints[0].goalCheck, [{ criterion: 'Print Hello World', criterionId: 'sc-1', evidence: 'hello.sh:1' }]);
  assert.deepEqual(result.checkpoints[1].goalCheck, [{ criterion: 'Exit zero', criterionId: 'sc-2', evidence: 'hello.sh:2' }]);
  assert.equal(result.latestCheckpoint.nextAction, 'Review the greeting');
  return result;
}

test('UC-3.1 after interruption the agent repairs invalid CP-2 evidence and reaches approval without losing CP-1', async t => {
  await active('interrupted', async scenario => {
    const { px, worktreePath } = scenario;
    const tree = worktreePath(slug);
    const failure = px(['active', slug, '--implementer', 'custom'], 'fail');
    assert.match(failure, /custom: exit 2/);
    assert.match(failure, /codex: exit 2/);
    const before = status(scenario);
    assert.equal(before.missionStatus, 'active');
    assert.equal(before.assignee, 'codex');
    assert.deepEqual(before.completedSuccessCriteria, []);
    assert.equal(before.review, null);
    assert.equal(before.latestCheckpoint.nextAction, 'Check the exit code');
    assert.equal(before.latestCheckpoint.name, 'CP-1');
    await t.test('invalid operator writes leave the saved plan unchanged', () => {
      const [invalid] = pxSequence(scenario.worker, tree, invalidCp2);
      assert.match(invalid, /absent.sh.*does not exist/);
      const check = JSON.parse(px(['checkpoint', 'check', '--json'], 'ok', tree));
      assert.equal(check.version, before.version);
      assert.equal(check.ready, false);
      assert.equal(check.primaryStopReason, 'missing-checkpoint');
      assert.equal(check.findings[0].checkpoint, 'CP-2');
    });
    await t.test('the fallback agent corrects CP-2 without another operator restart (TASK-2793)', async () => {
      const output = px(['active', slug]);
      assert.match(output, /targeted checkpoint repair/);
      assert.equal((await activeOperation(scenario))?.phase, 'completed');
      const after = assertPlanComplete(scenario);
      assert.deepEqual(after.checkpoints[0], before.checkpoints[0]);
    });
  });
});

test('UC-3.1 only the operator can clear a locked repair contract while earlier evidence is missing (TASK-2887.04)', async t => {
  await active('lockedContract', async scenario => {
    const { px, worktreePath } = scenario;
    const tree = worktreePath(slug);
    const reason = 'The greeting is an operator decision';
    const failure = px(start, 'fail');
    assert.ok(failure.includes(reason), failure);
    const before = status(scenario);
    const repair = before.checkpoints[2].repair;
    assert.equal(before.review, null);
    assert.equal(repair.blocker.authorityReason, reason);
    assert.equal(repair.blocker.proposedCorrection, 'Confirm the intended greeting');
    assert.equal(repair.attemptsUsed, 1);
    await t.test('an agent launched without an operation ID still cannot make an operator decision', () => {
      const { env } = scenario.worker;
      assert.equal(env.PARALLIX_WORKFLOW_OPERATION, undefined);
      assert.equal(env.PARALLIX_AGENT_LAUNCH, undefined);
      env.PARALLIX_AGENT_LAUNCH = '1';
      try {
        assert.match(px(correction, 'fail', tree), /direct operator/);
      } finally { delete env.PARALLIX_AGENT_LAUNCH; }
    });
    await t.test('the blocker outranks missing checkpoints and survives unverified corrections', () => {
      const check = JSON.parse(px(['checkpoint', 'check', '--json'], 'ok', tree));
      assert.equal(check.primaryStopReason, 'human-only-contract-blocker');
      assert.ok(check.findings.some((f: { checkpoint?: string }) => f.checkpoint === 'CP-2'));
      pxSequence(scenario.worker, tree, [
        { args: repairProof, refusal: 'awaits operator decision' },
        { args: [...correction.slice(0, -1), 'absent.sh:1'], refusal: 'absent.sh' },
      ]);
      const unchanged = status(scenario);
      assert.equal(unchanged.version, before.version);
      assert.deepEqual(unchanged.checkpoints, before.checkpoints);
    });
    await t.test('operator correction retains the incident and grants no completion or verification', () => {
      pxSequence(scenario.worker, tree, [
        correction,
        { args: correction, refusal: 'already current' },
      ]);
      const after = status(scenario);
      assert.equal(after.version, before.version + 1);
      assert.deepEqual(after.completedSuccessCriteria, []);
      assert.deepEqual(after.checkpoints.slice(0, 2), before.checkpoints.slice(0, 2));
      const corrected = after.checkpoints[2].repair;
      assert.equal(corrected.incidentId, repair.incidentId);
      assert.equal(corrected.blocker, undefined);
      assert.equal(corrected.evidenceRecorded, false);
      assert.equal(corrected.verified, false);
      assert.equal(corrected.corrections.length, 1);
      const [decision] = corrected.corrections;
      assert.deepEqual(decision.blocker, repair.blocker);
      assert.equal(decision.operator, 'Morgan');
      assert.equal(decision.decision, 'Keep the greeting');
      assert.equal(decision.evidence, 'hello.sh:1');
    });
    await t.test('completing the outstanding plan resumes review without relaunching the implementer', () => {
      pxSequence(scenario.worker, tree, [record('CP-2', 'hello.sh:1 fixed'), repairProof, complete]);
      px(['review', slug]);
      const final = assertFinished(scenario);
      assert.equal(final.checkpoints.length, 3);
      assert.equal(final.checkpoints[2].repair.evidenceRecorded, true);
      assert.deepEqual(final.checkpoints[2].repair.acknowledgedBlocker, repair.blocker);
    });
  });
});

async function stopAfterEvidence(scenario: Scenario, checkContention = false) {
  const { worker, repoRoot, px } = scenario;
  const client = spawn(process.execPath, [worker.entry, ...start], {
    cwd: repoRoot, env: worker.env, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  client.stdout.on('data', chunk => { output += chunk; });
  client.stderr.on('data', chunk => { output += chunk; });
  const closed = once(client, 'close');
  const log = path.join(worker.env.PARALLIX_HOME!, 'observed.jsonl');
  try {
    const deadline = Date.now() + 8000;
    while (!fs.statSync(log, { throwIfNoEntry: false })?.size) {
      assert.ok(client.exitCode === null && client.signalCode === null && Date.now() < deadline,
        'Agent never finished recording its evidence: ' + output);
      await delay(20);
    }
    assert.equal(fs.readFileSync(log, 'utf8'), '0\n', output);
    const owner = await activeOperation(scenario);
    assert.equal(owner?.phase, 'executing');
    if (checkContention) {
      const competing = px(['active', slug, '--implementer', 'codex'], 'fail');
      assert.ok(competing.includes(`Workflow ${owner.id} (executing) owns this mission`), competing);
      assert.deepEqual(await activeOperation(scenario), owner);
    }
    assert.match(px(['stop', slug]), /owned-work shutdown confirmed/);
    const [code, signal] = await closed;
    assert.equal(signal, null, 'stop killed the waiting client');
    assert.equal(code, 1, output);
    assert.match(output, /stopped|interrupted/i);
  } finally {
    if (client.exitCode === null && client.signalCode === null) { client.kill('SIGINT'); }
    await closed;
  }
}

test('UC-3.1 px active after px stop reviews completed implementation without launching another implementer', async () => {
  await active('stoppedAfterCompletion', async scenario => {
    await stopAfterEvidence(scenario);
    const stopped = await activeOperation(scenario);
    assert.equal(stopped?.phase, 'stopped');
    const before = status(scenario);
    assert.equal(before.missionStatus, 'active');
    assert.equal(before.assignee, 'custom');
    assert.equal(before.review, null);
    assert.deepEqual(before.completedSuccessCriteria, [0]);
    assert.equal(before.latestCheckpoint.goalCheck[0].evidence, 'hello.sh:1');

    const resumed = scenario.px(['active', slug]);
    assert.match(resumed, /Recorded checkpoint evidence verified/);
    assert.match(resumed, /Gate passed: bash hello\.sh/);
    const after = assertFinished(scenario);
    assert.deepEqual(after.checkpoints, before.checkpoints);
    assert.deepEqual(after.completedSuccessCriteria, before.completedSuccessCriteria);
    assert.equal(after.review.history.length, 1);
    assert.equal(after.review.history[0].implementer, 'custom');
    assert.equal(after.review.history[0].reviewer, 'codex');
    assert.equal(after.review.history[0].decidedRevision, after.review.progress.revision);
  });
});

test('UC-3.1 recover CP-1 after operator stop and CP-2 after executor loss (TASK-2750, TASK-2792)', async t => {
  await active('stopped', async scenario => {
    const { worker, px } = scenario;
    await stopAfterEvidence(scenario, true);
    const retained = status(scenario);
    assert.equal(retained.missionStatus, 'active');
    assert.equal(retained.latestCheckpoint.name, 'CP-1');
    assert.equal(retained.latestCheckpoint.nextAction, 'Check the exit code');
    const stopped = await activeOperation(scenario);
    assert.equal(stopped?.phase, 'stopped');
    assert.equal(stopped.generation, 2);
    const tree = scenario.worktreePath(slug);
    await t.test('the replacement records CP-2 and dies before returning its result', () => {
      const output = px(['active', slug], 'fail');
      assert.match(output, /Workflow owner exited at generation 1/);
      assert.match(output, /reconcile external effects before explicitly resuming/);
    });
    const lost = await activeOperation(scenario);
    assert.equal(lost?.phase, 'interrupted');
    assert.notEqual(lost.id, stopped.id);
    assert.equal(lost.generation, 1);
    const before = status(scenario);
    assert.equal(before.missionStatus, 'active');
    assert.deepEqual(before.checkpoints[0], retained.checkpoints[0]);
    assert.equal(before.latestCheckpoint.name, 'CP-2');
    assert.equal(before.review, null);
    await t.test('a delayed child cannot replace CP-1 or mark the mission complete (TASK-2762)', () => {
      const env = { ...worker.env, PARALLIX_AGENT_LAUNCH: '1',
        PARALLIX_WORKFLOW_OPERATION: lost.id, PARALLIX_WORKFLOW_GENERATION: String(lost.generation) };
      pxSequence({ entry: worker.entry, env }, tree, [
        { args: record('CP-1', 'README.md:1'), refusal: 'fenced or stopped' },
        { args: complete, refusal: 'fenced or stopped' },
      ]);
      const unchanged = status(scenario);
      assert.equal(unchanged.version, before.version);
      assert.deepEqual(unchanged.checkpoints, before.checkpoints);
      assert.deepEqual(unchanged.completedSuccessCriteria, []);
    });
    await t.test('a fresh owner completes the plan without rewriting either checkpoint', async () => {
      px(['active', slug]);
      const next = await activeOperation(scenario);
      assert.equal(next?.phase, 'completed');
      assert.notEqual(next.id, lost.id);
      const after = assertFinished(scenario);
      assert.deepEqual(after.checkpoints, before.checkpoints);
      assert.deepEqual(after.completedSuccessCriteria, [0, 1]);
      assert.equal(after.checkpoints[1].goalCheck[0].evidence, 'hello.sh:2');
    });
  });
});

test('UC-3.1 retry a failed implementer launch and preserve CP-1 when the final CP-2 repair fails', async t => {
  await active('failedLaunch', async scenario => {
    const { px } = scenario;
    await t.test('a launch error leaves the assigned plan untouched for retry (PX-0077)', async () => {
      const failure = px(start, 'fail');
      const operation = await activeOperation(scenario);
      assert.equal(operation?.phase, 'blocked');
      assert.match(operation.reason ?? '', /Could not start execute agent \(custom\): the engine stopped unexpectedly/);
      assert.ok(failure.includes(operation.reason!));
      const before = status(scenario);
      assert.equal(before.missionStatus, 'active');
      assert.equal(before.assignee, 'custom');
      assert.equal(before.review, null);
      assert.deepEqual(before.completedSuccessCriteria, []);
      assert.deepEqual(before.checkpoints.map((cp: { recorded: boolean }) => cp.recorded), [false, false]);
    });
    await t.test('the implementer uses both repair attempts and only CP-2 remains outstanding (TASK-2835, TASK-2653)', async () => {
      const failure = px(['active', slug], 'fail');
      const operation = await activeOperation(scenario);
      assert.equal(operation?.phase, 'blocked');
      assert.match(operation.reason ?? '', /^Planned checkpoint evidence is missing before review preparation: CP-2\./);
      const after = status(scenario);
      assert.equal(after.missionStatus, 'active');
      assert.equal(after.assignee, 'custom');
      assert.equal(after.review, null);
      assert.equal(after.checkpoints.length, 2);
      assert.equal(after.checkpoints[0].goalCheck[0].evidence, 'hello.sh:1');
      assert.equal(after.checkpoints[1].recorded, false);
      assert.equal(after.latestCheckpoint.nextAction, 'Check the exit code');
      assert.match(failure, /implementer repair budget \(2\): attempt budget spent \(2\)/);
      assert.doesNotMatch(failure, /launcher budget spent/);
    });
  });
});
