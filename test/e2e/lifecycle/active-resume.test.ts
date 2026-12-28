import test from 'node:test';
import { parseBlockUntil } from '../../../src/adapters/agents/agent-config.js';
import { pxSequence } from '../../fixtures/workflow-commands.js';
import assert from 'node:assert/strict';
import { active, activeBlocks, activeOperation, assertFinished, status } from '../../fixtures/active-scenario.js';
import { record, slug } from '../../fixtures/active-goldens.js';

test('UC-5.3/UC-3.1 the workflow starts independent review and later checkpoint edits preserve the approved round', async t => {
  await active('parentControl', async scenario => {
    const { px, worktreePath } = scenario;
    const tree = worktreePath(slug);
    await t.test('the implementer cannot start nested workflows or bypass an available independent reviewer (TASK-2860)', () => {
      px(['active', slug, '--implementer', 'custom', '--reviewer', 'custom']);
    });
    const before = assertFinished(scenario);
    assert.equal(before.review.history.length, 1);
    assert.equal(before.review.history[0].implementer, 'custom');
    assert.equal(before.review.history[0].reviewer, 'codex');
    await t.test('after agent approval, px active preserves the reviewed evidence and reports that human review is due', () => {
      const round = ['checkpoint', 'round', '--round', '1'];
      const original = JSON.parse(px(round, 'ok', tree));
      assert.deepEqual(original.versions, [1]);
      assert.deepEqual(original.successCriteria, [{ id: 'sc-1', text: 'Print Hello World' }]);
      assert.equal(original.checkpoints[0].goalCheck[0].evidence, 'hello.sh:1');
      px(record('CP-1', 'hello.sh:1 replacement'), 'ok', tree);
      const [versions, replay] = pxSequence(scenario.worker, tree, [['checkpoint', 'history', '--name', 'CP-1'], round]);
      const history = JSON.parse(versions);
      assert.equal(history.length, 2);
      assert.equal(history[0].version, 1);
      assert.deepEqual(history[0].checkpoint, original.checkpoints[0]);
      assert.equal(history[1].version, 2);
      assert.equal(history[1].recordedRound, 1);
      assert.deepEqual(JSON.parse(replay), original);
      assert.match(px(['active', slug], 'fail'), /active:execute is not eligible in review.*Human review is due/);
      const after = assertFinished(scenario);
      assert.equal(after.version, before.version + 1);
      assert.equal(after.checkpoints[0].goalCheck[0].evidence, 'hello.sh:1 replacement');
      assert.deepEqual(after.review.history, before.review.history);
      assert.equal(after.review.progress.revision, before.review.progress.revision);
    });
  });
});

test('UC-3.1 explicit operator resume acknowledges only the prior blocker (TASK-2756)', async t => {
  await active('operatorResume', async scenario => {
    const { px, worktreePath } = scenario;
    const first = px(['active', slug, '--implementer', 'custom'], 'fail');
    await t.test('a checkpoint blocker survives a failed repair exit without fallback (TASK-2887.04)', async () => {
      const stopped = await activeOperation(scenario);
      assert.equal(stopped?.phase, 'blocked');
      assert.match(stopped.reason ?? '', /The greeting is an operator decision/);
      assert.match(stopped.reason ?? '', /Confirm the intended greeting/);
      assert.match(first, /Confirm the intended greeting/);
      assert.doesNotMatch(first, /launcher budget spent|All eligible agents exhausted/);
    });
    const before = status(scenario);
    const prior = before.checkpoints[2].repair;
    assert.equal(before.assignee, 'custom');
    assert.equal(prior.blocker.proposedCorrection, 'Confirm the intended greeting');
    assert.equal(prior.acknowledgedBlocker, undefined);
    await t.test('an automatic retry cannot acknowledge a decision or launch a replacement (PX-0041.03)', () => {
      const refusal = px(['--fixture-automatic', 'active', slug], 'fail');
      assert.match(refusal, /The greeting is an operator decision/);
      const retained = status(scenario);
      assert.equal(retained.version, before.version);
      assert.deepEqual(retained.checkpoints, before.checkpoints);
      assert.equal(retained.assignee, before.assignee);
    });
    await t.test('a new implementer can stop again without losing earlier work or claiming success', () => {
      const resumed = px(['active', slug, '--implementer', 'codex'], 'fail');
      assert.match(resumed, /Choose the default locale/);
      assert.doesNotMatch(resumed, /Implementation complete/);
      const after = status(scenario);
      assert.equal(after.assignee, 'codex');
      assert.equal(after.missionStatus, 'active');
      assert.equal(after.review, null);
      assert.deepEqual(after.completedSuccessCriteria, []);
      assert.equal(after.checkpoints.length, 3);
      assert.deepEqual(after.checkpoints.slice(0, 2), before.checkpoints.slice(0, 2));
      const next = after.checkpoints[2].repair;
      assert.equal(next.incidentId, prior.incidentId);
      assert.deepEqual(next.acknowledgedBlocker, prior.blocker);
      assert.equal(next.acknowledgedBy, 'px active operator');
      assert.ok(Number.isFinite(Date.parse(next.acknowledgedAt)));
      assert.equal(next.blocker.diagnostic, 'Two locales require different greetings');
      assert.equal(next.blocker.proposedCorrection, 'Choose the default locale');
      assert.equal(next.evidenceRecorded, false);
      assert.equal(next.verified, false);
      const check = JSON.parse(px(['checkpoint', 'check', '--json'], 'ok', worktreePath(slug)));
      assert.equal(check.primaryStopReason, 'human-only-contract-blocker');
      assert.equal(check.findings[0].checkpoint, 'CP-3');
      assert.ok(check.findings[0].nextCommands.some((cmd: string) => cmd.startsWith('px checkpoint correct-invalid-contract --name CP-3 ')));
    });
  });
});

test('UC-3.1 Codex quota after CP-1 transfers the work and durable assignment to another family (TASK-2834)', async t => {
  await active('quotaFallback', async scenario => {
    await t.test('custom reads the original checkpoint and finishes the same implementation', () => {
      const output = scenario.px(['active', slug, '--implementer', 'codex', '--reviewer', 'claude']);
      assert.match(output, /targeted checkpoint repair/);
      assert.match(output, /All 2 planned checkpoint/);
      assert.match(output, /Wrote checked AgentBlock for codex \(typed: agent-quota\)/);
      assert.match(output, /Implementer: custom \(selected codex; fallback\)/);
    });
    const result = assertFinished(scenario);
    assert.equal(result.review.history[0].implementer, 'custom');
    assert.equal(result.review.history[0].reviewer, 'claude');
    assert.equal(result.checkpoints[0].goalCheck[0].evidence, 'hello.sh:1');
    assert.equal(result.checkpoints.length, 2);
    assert.equal(result.checkpoints[1].goalCheck[0].evidence, 'hello.sh:2');
    assert.equal(result.latestCheckpoint.name, 'CP-2');
  });
});

test('UC-3.1 quota exhaustion retains CP-1 and a retry skips both blocked routes', async t => {
  await active('exhausted', async scenario => {
    const { px } = scenario;
    const output = px(['active', slug, '--implementer', 'codex'], 'fail');
    assert.match(output, /All eligible agents exhausted.*codex: typed: agent-quota.*custom: typed: agent-quota/);
    const before = status(scenario);
    assert.equal(before.missionStatus, 'active');
    assert.equal(before.assignee, 'custom');
    assert.equal(before.latestCheckpoint.nextAction, 'Check the exit code');
    await t.test('a new owner sees the blocks before attempting another launch', async () => {
      const retry = px(['active', slug], 'fail');
      assert.match(retry, /route stub\/custom blocked/);
      assert.match(retry, /route openai\/stub-codex blocked/);
      const blocks = await activeBlocks(scenario);
      assert.deepEqual(blocks.map(block => [block.agent, block.route?.provider, block.route?.model]), [
        ['codex', 'openai', 'stub-codex'], ['custom', 'stub', 'custom'],
      ]);
      for (const block of blocks) {
        assert.equal(block.blocked, true);
        assert.equal(block.reason, 'typed: agent-quota');
        assert.equal(parseBlockUntil(block.until), Date.parse('2099-12-01T11:00:00Z'));
      }
      const result = px(['status', slug]);
      assert.doesNotMatch(result, /Mission work:|Coordinator evidence:|Agents:|blocked until|WORKFLOW_AGENT override|Last 3 commits:|Uncommitted files:/);
      assert.match(result, /Last checkpoint: CP-1[^]*Print Hello World: hello.sh:1/);
      assert.match(result, /Next action: Check the exit code/);
      assert.match(result, /Review: not started/);
    });
  });
});
