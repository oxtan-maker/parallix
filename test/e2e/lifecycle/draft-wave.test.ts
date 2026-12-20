import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { workflow } from '../../fixtures/workflow-scenario.js';

import { child, split, large, exception } from '../../fixtures/workflow-goldens.js';
import { database } from '../../fixtures/integration-journey.js';
import { withBoardHost } from '../../fixtures/workflow-browser.js';

for (const parent of ['task-42', 'px-0001']) {
  test(`UC-15A split ${parent} and draft the exact child without a Backlog mirror (TASK-2876, PX-0045)`, async t => {
    const first = parent + '.01';
    const intake = parent === 'task-42' ? parent : 'Fix the greeting';
    await workflow(parent === 'task-42' ? 'splitTask' : 'splitAdhoc', async scenario => {
      const { px, worktreePath } = scenario;
      const split = px(['draft', intake, '--agent', 'custom']);
      // The advertised action is a child draft; the parent never reaches active.
      assert.ok(split.includes('Next: px draft ' + first), split);
      assert.doesNotMatch(split, /px active/);
      assert.doesNotMatch(split, /Working directory:/);
      const plan = px(['status', parent]);
      assert.match(plan, /Mission wave: non-executable parent/);
      assert.ok(plan.includes(first + ' (no prerequisites; draft with: px draft ' + first + ')'));
      assert.ok(plan.includes(parent + '.02 (depends on: ' + first));
      await t.test('resume from the child contract', () => {
        assert.match(px([...large, '--slug', first], 'fail'), /split the child again/);
        assert.match(px(['draft', first, '--agent', 'custom']), /Next: px active/);
        const status = px(['status', first]);
        assert.ok(status.includes('Mission wave child of: ' + parent));
        assert.match(status, /Mission status: refined/);
        assert.match(status, /Goal: Print Hello/);
        assert.match(status, /CP-1: Print Hello/);
        assert.match(status, /Declared gates: bash hello.sh/);
        const files = fs.readdirSync(path.join(worktreePath(first), 'backlog', 'tasks'));
        assert.ok(!files.some(name => name.startsWith(first)));
      });
      await t.test('guide the wave from the parent without another draft agent', async () => {
        // Parent redraft is refused before any launch (the script allows one parent call).
        const again = px(['draft', parent, '--agent', 'custom'], 'fail');
        assert.match(again, /split into a Mission wave/);
        assert.ok(again.includes('Next: px active ' + first), again);
        assert.ok(px(['status', parent]).includes(first + ' (refined; start with: px active ' + first + ')'));
        assert.ok(px(['status', parent]).includes(parent + '.02 (depends on: ' + first + '; blocked until ' + first + ' lands)'));
        assert.match(px(['active', parent], 'fail'), /not eligible in backlog/);
        // The board offers the same guidance: the parent's Draft is disabled, its child's is not.
        await withBoardHost(scenario, async url => {
          const board = await (await fetch(url + 'api/board')).json() as { stages: { cards: { id: string; actions: { kind: string; state: string; reason: string | null }[] }[] }[] };
          const card = (id: string) => board.stages.flatMap(stage => stage.cards).find(entry => entry.id === id)!;
          const draftAction = (id: string) => card(id).actions.find(action => action.kind === 'draft:create')!;
          assert.equal(draftAction(parent).state, 'ineligible');
          assert.match(draftAction(parent).reason!, /split: draft one of its children/);
          assert.equal(draftAction(parent + '.02').state, 'enabled');
        });
      });
      await t.test('a landed prerequisite releases its dependent; a fully landed wave offers no draft', () => {
        // Landing is owned by the integration journeys; record its result directly.
        const land = (...ids: string[]) => database(scenario, db => {
          for (const id of ids) { db.prepare("UPDATE missions SET status='done', closed_at='2026-12-20T00:00:00.000Z' WHERE id=?").run(id); }
        }, true);
        land(first);
        const released = px(['draft', parent, '--agent', 'custom'], 'fail');
        assert.ok(released.includes(first + ' (landed)'), released);
        assert.ok(released.includes(parent + '.02 (prerequisites landed; draft with: px draft ' + parent + '.02)'), released);
        assert.ok(released.includes('Next: px draft ' + parent + '.02'), released);
        land(parent + '.02');
        const finished = px(['draft', parent, '--agent', 'custom'], 'fail');
        assert.match(finished, /Every child of .* has landed; nothing is left to draft/);
        assert.doesNotMatch(finished, /Next: px/);
        assert.match(px(['status', parent]), /Mission status: backlog/);
      });
    });
  });
}

test('UC-15A an invalid split cannot leave partial children or consume the parent (PX-0030)', async t => {
  await workflow('invalidSplit', async ({ px }) => {
    assert.match(px(['draft', 'task-42', '--agent', 'custom'], 'fail'), /px split/);
    await t.test('correct the graph and retry the same split', () => {
      const second = child('Two');
      const prefix = ['split', '--slug', 'task-42', ...child('One')];
      assert.match(px(prefix, 'fail'), /at least two/);
      assert.match(px([...prefix, ...second.map(value => value === 'Small' ? 'Large' : value)], 'fail'), /Small or Medium/);
      const cycle = ['split', '--slug', 'task-42', ...child('One'), '--child-depends-on', '2',
        ...child('Two'), '--child-depends-on', '1'];
      assert.match(px(cycle, 'fail'), /acyclic/);
      assert.doesNotMatch(px(['status', 'task-42']), /Mission wave:|task-42\.01/);
      px(['split', '--slug', 'task-42', ...split.slice(1)]);
      assert.match(px(['status', 'task-42']), /Mission wave: non-executable parent/);
    });
  });
});

test('UC-15A only a direct operator can keep an unsplit Large mission (PX-0030)', async t => {
  await workflow('operatorOnly', async ({ px }) => {
    const command = ['draft', 'task-42', '--agent', 'custom'];
    assert.match(px(command, 'fail'), /px risk-exception/);
    await t.test('reject an agent override and resume after the operator decision', () => {
      assert.doesNotMatch(px(['status', 'task-42']), /approved by Fixture maintainer/);
      px(exception);
      assert.match(px(command), /Next: px active/);
      const status = px(['status', 'task-42']);
      assert.match(status, /Mission status: refined/);
      assert.match(status, /approved by Fixture maintainer .*One atomic shell change/);
    });
  });
});
