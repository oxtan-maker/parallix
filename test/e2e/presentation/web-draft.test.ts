import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { RunSummary } from '../../../src/application/run-history.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';
import { configureAgents } from '../../fixtures/operations.js';
import { withBoard, withBoardHost } from '../../fixtures/workflow-browser.js';
import { goldens } from '../../fixtures/workflow-goldens.js';
import { scriptedWorkflow, workflow } from '../../fixtures/workflow-scenario.js';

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

async function boardCreation(url: string) {
  const shell = await fetch(url);
  assert.equal(shell.status, 200);
  const cookie = shell.headers.get('set-cookie')?.split(';')[0];
  const token = (await shell.text()).match(/<meta name="px-csrf" content="([^"]+)">/)?.[1];
  assert.ok(cookie && token);

  return async (requestKey: string, title: string) => {
    const response = await fetch(new URL('/api/commands', url), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: new URL(url).origin,
        cookie,
        'x-px-csrf': token,
      },
      body: JSON.stringify({ kind: 'mission:create', requestKey, title, labels: [], successCriteria: [], dependencies: [] }),
    });
    const outcome = await response.json();
    assert.equal(response.status, 200, JSON.stringify(outcome));
    assert.equal(outcome.status, 'completed', outcome.error?.message);
    return outcome.value.missionId;
  };
}

test('UC-19 two boards sharing a database create distinct missions on the first attempt (PX-0117)', { timeout: 25000 }, async () => {
  await scriptedWorkflow('sharedBoardCreation', goldens.webGreeting.slice(0, 1), async scenario => {
    const { repoRoot, tmpRoot, worker, px, worktreePath } = scenario;
    configureAgents(repoRoot);
    const other = path.join(tmpRoot, 'other');
    runGit(repoRoot, ['clone', '--no-hardlinks', repoRoot, other]);
    const otherBoard = { ...scenario, repoRoot: other, worker: {
      ...worker, env: { ...worker.env, PRIMARY_WORKTREE: other },
    } };
    await withBoardHost(scenario, async firstUrl => {
      const createFirst = await boardCreation(firstUrl);
      assert.equal(await createFirst('existing', 'Existing mission'), 'px-0001');
      px(['draft', 'px-0001', '--agent', 'custom']);
      const originalWorktree = worktreePath('px-0001');
      const draftRun = () => {
        const history: RunSummary[] = JSON.parse(px(['history', 'px-0001', 'list', '--json'], 'ok', originalWorktree));
        return history.find(({ record }) => record.role === 'draft')?.record.runId;
      };
      const originalRun = draftRun();
      assert.ok(originalRun);
      await withBoardHost(otherBoard, async secondUrl => {
        const createSecond = await boardCreation(secondUrl);
        const [first, second] = await Promise.all([
          createFirst('same-key', 'First repository'),
          createSecond('same-key', 'Second repository'),
        ]);
        assert.deepEqual([first, second].sort(), ['px-0002', 'px-0003']);
        assert.equal(await createSecond('same-key', 'Second repository'), second);
        const original = JSON.parse(px(['status', '--json'], 'ok', originalWorktree));
        assert.equal(original.slug, 'px-0001');
        assert.equal(original.branch, 'mission/px-0001');
        assert.equal(original.title, 'Existing mission');
        assert.equal(draftRun(), originalRun);
        assert.match(px(['status', first]), /Title: First repository/);
        assert.match(px(['status', second], 'ok', other), /Title: Second repository/);
      });
    });
  });
});
