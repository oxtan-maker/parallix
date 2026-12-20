import test from 'node:test';
import assert from 'node:assert/strict';
import { configureAgents } from '../../fixtures/operations.js';
import { withBoard } from '../../fixtures/workflow-browser.js';
import { workflow } from '../../fixtures/workflow-scenario.js';

test('UC-19/18 create, draft, reload and start on the board, then verify review from the CLI (TASK-2717)', { timeout: 40000 }, async () => {
  await workflow('webGreeting', async scenario => {
    const { repoRoot, px } = scenario;
    configureAgents(repoRoot);
    await withBoard(scenario, async page => {
      await page.getByRole('button', { name: /Create new mission/ }).click();
      await page.getByLabel('Title (required)').fill('Fix web greeting');
      await page.getByRole('button', { name: 'Create mission' }).click();
      const card = page.locator('[data-board-card]').filter({ hasText: 'Fix web greeting' });
      await card.locator('[data-action-kind="draft:create"]').click();
      const start = card.locator('[data-action-kind="active:execute"]');
      await start.waitFor();
      await page.reload();
      await start.waitFor();
      assert.match(px(['status', 'px-0001']), /Mission status: refined[\s\S]*Goal: Fix the greeting/);
      await start.click();
      await card.locator('[data-action-kind="integrate:merge"]').waitFor({ timeout: 15000 });
      const status = px(['status', 'px-0001']);
      assert.match(status, /Title: Fix web greeting/);
      assert.match(status, /Mission status: review/);
      assert.match(status, /Print Hello World: hello.sh:1/);
      assert.match(status, /Review: round 1, phase approved, disposition APPROVED/);
    });
  });
});
