import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createTask } from '../../fixtures/e2e-lifecycle-fixture.js';
import { seedRefinedMission } from '../../fixtures/active-refined.js';
import { author } from '../../fixtures/workflow-goldens.js';
import { active, configure, draft, quotaBlock, resetHour, rows, runtime, status } from '../../fixtures/runtime-scenario.js';

const primary = { agent: 'custom', provider: 'one', model: 'vendor/model' };
const target = { ...primary, provider: 'two' };
const key = 'custom:one/vendor/model';
const routeFallbacks = { [key]: 'custom:two/vendor/model' };

for (const blocked of [false, true]) {
  const title = blocked ? 'stops until the mapped provider is unblocked' : 'uses only the mapped provider';
  test('UC-3.2 an exhausted route ' + title + ' and preserves partial work (PX-0097.07)', async () => {
    await runtime('mapped', async scenario => {
      const { repoRoot, stateHome, px } = scenario;
      configure(repoRoot, { agents: { routes: [primary, target], routeFallbacks } }, { active: [key] });
      await seedRefinedMission(scenario, 'task-42', author);
      const start = [...active, '--implementer', key];
      if (blocked) {
        const file = path.join(stateHome, 'agents.local.json');
        fs.writeFileSync(file, JSON.stringify({ routeBlocklist: [{ ...target, blocked: true }] }));
        assert.match(px(start, 'fail'), /All eligible agents exhausted/);
        const pending = JSON.parse(px([...status, '--json']));
        assert.equal(pending.missionStatus, 'active');
        assert.equal(pending.checkpoints[0].recorded, true);
        assert.equal(pending.review, null);
        fs.writeFileSync(file, JSON.stringify({ routeBlocklist: [{ ...target, blocked: false }] }));
      }
      px(start);
      const completed = JSON.parse(px([...status, '--json']));
      assert.equal(completed.review.phase, 'approved');
      assert.equal(completed.review.history[0].reviewer, 'codex');
      assert.deepEqual(rows(stateHome, 'SELECT route_family, provider, model, until FROM agent_blocklist WHERE blocked = 1'),
        [{ route_family: 'custom', provider: 'one', model: 'vendor/model', until: resetHour() }]);
      assert.equal(rows(stateHome, 'SELECT * FROM mission_checkpoint_versions').length, 2);
    });
  });
}

test('UC-3.2 rollout quota reroutes, then retry after exhaustion skips blocked Codex (TASK-2841)', async t => {
  await runtime('exhausted', async ({ repoRoot, px, stateHome }) => {
    createTask(repoRoot, 'task-43', 'Second greeting');
    configure(repoRoot, {}, { draft: ['codex', 'custom'] });
    const codex = [...draft, '--agent', 'codex'];
    const refusal = px(codex, 'fail');
    assert.match(refusal, /All eligible agents exhausted/);
    const until = quotaBlock(stateHome);
    assert.ok(refusal.includes('blocked until ' + until));
    assert.match(px(status), /Mission status: backlog/);
    await t.test('an exact operator unblock is temporary and cannot override a family block', () => {
      const file = path.join(stateHome, 'agents.local.json');
      const route = { agent: 'codex', provider: 'openai', model: 'stub-codex', blocked: false };
      fs.writeFileSync(file, JSON.stringify({ blocklist: { codex: true, custom: true }, routeBlocklist: [route] }));
      assert.match(px(codex, 'fail'), /blocked/);
      fs.writeFileSync(file, JSON.stringify({ routeBlocklist: [route] }));
      assert.match(px(['draft', 'task-43', '--agent', 'codex']), /Next: px active/);
      fs.writeFileSync(file, JSON.stringify({ blocklist: {} }));
      assert.match(px(['status', 'task-43']), /Mission status: refined/);
      quotaBlock(stateHome);
    });
    const retry = px(codex);
    assert.match(retry, /blocked/);
    assert.match(retry, /Next: px active/);
    assert.match(px(status), /Mission status: refined/);
    quotaBlock(stateHome);
  });
});
