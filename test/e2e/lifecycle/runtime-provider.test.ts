import test from 'node:test';
import assert from 'node:assert/strict';
import { runtime, draft, status, rows, quotaBlock, resetHour, active, configure } from '../../fixtures/runtime-scenario.js';
import { seedRefinedMission } from '../../fixtures/active-refined.js';
import { createTask } from '../../fixtures/e2e-lifecycle-fixture.js';
import { author } from '../../fixtures/workflow-goldens.js';

const codex = [...draft, '--agent', 'codex'];

test('UC-3.2 null rollout limits require the later exhausted account reset before fallback (TASK-2868)', async () => {
  await runtime('probedQuota', ({ px, stateHome }) => {
    const result = px(codex);
    assert.match(result, /fell back from codex to custom/);
    assert.match(result, /Next: px active/);
    quotaBlock(stateHome);
    assert.match(px(status), /Mission status: refined/);
  });
});

test('UC-3.2 a failed account lookup falls back for one hour and discards the stale rollout reset (TASK-2868)', async () => {
  await runtime('failedProbe', ({ px, stateHome }) => {
    const earliest = resetHour(new Date(Date.now() + 3600000));
    assert.match(px(codex), /fell back from codex to custom/);
    const latest = resetHour(new Date(Date.now() + 3600000));
    const blocks = rows(stateHome, 'SELECT route_family, model, provider, reason, until FROM agent_blocklist WHERE blocked = 1');
    assert.equal(blocks.length, 1);
    const { until, ...block } = blocks[0];
    assert.deepEqual(block, { route_family: 'codex', model: 'stub-codex', provider: 'openai', reason: 'typed: agent-quota' });
    assert.ok(until === earliest || until === latest, 'expected a rounded one-hour fallback, got ' + until);
    assert.match(px(status), /Mission status: refined/);
  });
});

for (const [family, script] of [['codex', 'overload'], ['claude', 'claudeOverload']] as const) {
  const signal = family === 'codex' ? 'server overload skips the account probe' : 'HTTP 529 overrides a success subtype';
  test('UC-3.2 ' + family + ' ' + signal + ' and blocks for five minutes (TASK-2871)', async t => {
    await runtime(script, async ({ repoRoot, px, stateHome }) => {
      createTask(repoRoot, 'task-43', 'Second greeting');
      configure(repoRoot, {}, { draft: [family, 'custom'] });
      const before = Date.now();
      const result = px([...draft, '--agent', family]);
      const after = Date.now();
      assert.ok(result.includes('fell back from ' + family + ' to custom'));
      assert.match(result, /Next: px active/);
      const readBlocks = () => rows(stateHome, 'SELECT COALESCE(route_family, agent) AS family, reason, until FROM agent_blocklist WHERE blocked = 1');
      const blocks = readBlocks();
      assert.equal(blocks.length, 1);
      const [saved] = blocks;
      assert.equal(saved.family, family);
      assert.equal(saved.reason, 'typed: provider-unavailable');
      const until = Date.parse(String(saved.until));
      assert.ok(until >= before + 300000 && until <= after + 300000);
      assert.match(px(status), /Mission status: refined/);
      await t.test('a second mission skips ' + family + ' without extending the block', () => {
        const next = px(['draft', 'task-43', '--agent', family]);
        assert.match(next, /blocked/);
        assert.match(next, /Next: px active/);
        assert.match(px(['status', 'task-43']), /Mission status: refined/);
        assert.deepEqual(readBlocks(), blocks);
      });
    });
  });
}

test('omitted account probe fails the script even when the adapter handles the error', async () => {
  await assert.rejects(runtime('omittedProbe', ({ px }) => {
    px(codex, 'fail');
  }), /Incomplete or unexpected calls.*Unscripted external operation: codex app-server/);
});

test('UC-3.2 Claude quota preserves an independent decision and the five-hour reset (TASK-2838)', async () => {
  await runtime('claudeReview', async scenario => {
    const { repoRoot, px, stateHome } = scenario;
    configure(repoRoot, {}, { review: ['claude', 'codex'] });
    await seedRefinedMission(scenario, 'task-42', author);
    const rejected = px([...active, '--implementer', 'custom', '--reviewer', 'claude'], 'fail');
    assert.match(rejected, /claude.*typed: agent-quota/);
    const pending = JSON.parse(px([...status, '--json'])).review;
    assert.equal(pending.approvalCoverage, null);
    assert.deepEqual(pending.progress.selected, ['codex']);
    px(['review', 'task-42']);
    const saved = JSON.parse(px([...status, '--json']));
    assert.equal(saved.review.phase, 'approved');
    assert.equal(saved.review.history[0].reviewer, 'codex');
    assert.equal(saved.assignee, 'custom');
    assert.deepEqual(rows(stateHome, 'SELECT agent, reason, until FROM agent_blocklist WHERE blocked = 1'),
      [{ agent: 'claude', reason: 'typed: agent-quota', until: resetHour() }]);
  });
});

test('UC-3.2 quota words in an ordinary assistant message cannot block the next mission attempt', async () => {
  await runtime('diagnostic', ({ repoRoot, px, stateHome }) => {
    configure(repoRoot, {}, { draft: ['claude'] });
    assert.match(px(draft, 'fail'), /All eligible agents exhausted/);
    assert.deepEqual(rows(stateHome, 'SELECT * FROM agent_blocklist WHERE blocked = 1'), []);
    assert.match(px(draft), /Next: px active/);
    assert.match(px(status), /Mission status: refined/);
  });
});
