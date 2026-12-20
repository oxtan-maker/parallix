import test from 'node:test';
import assert from 'node:assert/strict';
import { duringAssignment, prepareAssignments, workflow } from '../../fixtures/operations.js';
import { submitBoardCommand, withBoard } from '../../fixtures/workflow-browser.js';

test('UC-11 pending gate repair stays current on reload and Resume review reruns the gate (TASK-2858)', { timeout: 40000 }, async () => {
  await workflow('retainedGate', async scenario => {
    const { px } = scenario;
    prepareAssignments(scenario);
    assert.match(px(['active', 'task-42'], 'fail'), /Declared gate "bash hello.sh" failed/);
    const pending = px(['status', 'task-42']);
    assert.match(pending, /harness verified: false[\s\S]*carried from CP-1/);
    assert.match(px(['lead', '--dry-run']), /board offers px review task-42/);
    await withBoard(scenario, async page => {
      const card = page.getByRole('article', { name: /^task-42:/ });
      const plan = card.getByRole('button', { name: /1\/2 completed · Current: CP-2/ });
      await plan.waitFor();
      await page.reload();
      await plan.click();
      const dialog = page.getByRole('dialog', { name: /Checkpoint evidence/ });
      assert.match(await dialog.innerText(), /CP-2 · current/);
      assert.match(await dialog.innerText(), /bash hello.sh/);
      await page.keyboard.press('Escape');
      const attention = page.getByRole('region', { name: /NEEDS YOU NEXT/ })
        .locator('[data-board-card="task-42"]').filter({ hasText: 'px review task-42' });
      const stale = { kind: 'review:submit', missionId: 'task-42', missionStatusAtRequest: 'refined', requestKey: 'stale-resume' };
      assert.equal((await submitBoardCommand(page, stale, false)).code, 403);
      assert.equal((await submitBoardCommand(page, { ...stale, actor: 'operator' })).code, 400);
      const refusal = await submitBoardCommand(page, stale);
      assert.equal(refusal.code, 409);
      assert.match(refusal.result.error.message, /Mission status changed/);
      await attention.locator('[data-action-kind="review:submit"]').click();
      await card.getByRole('button', { name: /2\/2 completed/ }).waitFor({ timeout: 15000 });
      await card.locator('[data-action-kind="integrate:merge"]').waitFor({ timeout: 15000 });
    });
    const status = px(['status', 'task-42']);
    assert.match(status, /\[x\] CP-2: Repair incident .*bash hello.sh[\s\S]*harness verified: true/);
    assert.match(status, /Review: round 1, phase approved, disposition APPROVED/);
    const repair = JSON.parse(px(['status', 'task-42', '--json'])).checkpoints.at(-1);
    assert.equal(repair.repairCompleted, true);
    assert.match(px(['lead', '--dry-run']), /task-42 .*Human review is due/);
  });
});

test('UC-18 a stale cancellation dialog protects newly started work and deletes only the confirmed neighbor', { timeout: 35000 }, async () => {
  await workflow('cancelDuringLaunch', async scenario => {
    prepareAssignments(scenario, [42, 43]);
    const { px } = scenario;
    await withBoard(scenario, async page => {
      const first = page.getByRole('article', { name: /^task-42:/ });
      const second = page.getByRole('article', { name: /^task-43:/ });
      const open = first.locator('[data-action-kind="mission:cancel"]');
      const dialog = page.getByRole('dialog', { name: 'Confirm cancelling task-42' });
      await open.click();
      await dialog.locator('[data-cancel-keep]:focus').waitFor();
      await page.keyboard.press('Enter');
      await dialog.waitFor({ state: 'hidden' });
      await open.click();
      await dialog.waitFor();
      await duringAssignment(scenario, 'task-42', async () => {
        await first.locator('[data-action-kind="workflow:stop"]').waitFor({ timeout: 10000 });
        await dialog.getByRole('button', { name: 'delete task-42 lifecycle rows' }).click();
        await dialog.getByText(/Cancellation was not sent/).waitFor();
        await page.keyboard.press('Escape');
      });
      await second.locator('[data-action-kind="mission:cancel"]').click();
      await page.getByRole('button', { name: 'delete task-43 lifecycle rows' }).click();
      await second.waitFor({ state: 'detached' });
      await page.reload();
      await first.waitFor();
      assert.equal(await second.count(), 0);
    });
    assert.equal(JSON.parse(px(['status', 'task-43', '--json'])).version, null);
    assert.match(px(['lead', '--dry-run']), /Worker unavailable.*board offers px active task-42/);
  });
});
