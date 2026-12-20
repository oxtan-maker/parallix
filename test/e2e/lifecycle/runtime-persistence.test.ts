import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runtime, configure, rows, draft, active, status, quotaBlock,
  mutate, restorePreReplicaSchema, createPeerRepository } from '../../fixtures/runtime-scenario.js';
import { during, operations, writeAs } from '../../fixtures/runtime-process.js';
import { runGit } from '../../fixtures/e2e-lifecycle-fixture.js';

const record = ['checkpoint', 'record', '--name', 'CP-1', '--criterion', 'Print Hello World', '--evidence', 'README.md:1', '--next', 'Update the script'];

test('UC-17 recover a newer checkpoint and resume with repository defaults after preparation fails (TASK-2822)', async t => {
  await runtime('defaults', async scenario => {
    const { stateHome, repoRoot, px, worktreePath } = scenario;
    configure(repoRoot, {
      missions: { branchPrefix: undefined, worktreePattern: undefined },
      tasks: { storage: undefined }, verification: { defaultArea: undefined },
    }, { active: ['codex', 'custom'], review: ['claude'] });
    assert.match(px(draft), /Next: px active/);
    const checkout = worktreePath('task-42');
    assert.equal(runGit(checkout, ['branch', '--show-current']), 'mission/task-42');

    // A broken opinion in the mission checkout interrupts preparation.
    const file = path.join(checkout, 'workflow.config.json');
    const original = fs.readFileSync(file, 'utf8');
    const broken = JSON.parse(original);
    broken.adapters.prompts = { override: 'missing.md' };
    fs.writeFileSync(file, JSON.stringify(broken));
    const execute = [...active, '--implementer', 'codex'];
    const activations = () => rows(stateHome, "SELECT id FROM board_lane_events WHERE to_status = 'active'");
    await t.test('a failure before launch restores the original lane and assignee when no newer writer intervenes', () => {
      const [before] = rows(stateHome, 'SELECT assignee FROM missions');
      assert.notEqual(before.assignee, 'codex');
      assert.match(px(execute, 'fail'), /prompt override for "execute".*missing/);
      const aborted = operations(stateHome).at(-1)!;
      assert.equal(aborted.phase, 'blocked');
      assert.equal(aborted.agent, 'codex');
      assert.equal(aborted.providerStarted, false);
      const saved = JSON.parse(px([...status, '--json']));
      assert.equal(saved.missionStatus, 'refined');
      assert.equal(saved.assignee, before.assignee);
      assert.equal(activations().length, 1);
      assert.deepEqual(rows(stateHome, 'SELECT * FROM mission_checkpoint_versions'), []);
    });
    fs.writeFileSync(path.join(stateHome, 'pause-execute'), '');
    await during(scenario, execute, 'pause-execute', async running => {
      const owner = operations(stateHome).at(-1)!;
      assert.equal(owner.phase, 'executing');
      assert.equal(owner.providerStarted, false);
      assert.equal(owner.activationVersion, rows(stateHome, 'SELECT version FROM missions')[0].version);
      await t.test('failure while appending history rolls back the aggregate and its version', () => {
        mutate(stateHome, `CREATE TRIGGER interrupt_checkpoint AFTER INSERT ON mission_checkpoint_versions
          BEGIN SELECT RAISE(ABORT, 'interrupted checkpoint write'); END;`);
        assert.match(writeAs(scenario, owner, record, 1), /interrupted checkpoint write/);
        assert.equal(rows(stateHome, 'SELECT version FROM missions')[0].version, owner.activationVersion);
        assert.deepEqual(rows(stateHome, 'SELECT * FROM mission_checkpoint_versions'), []);
        assert.doesNotMatch(px(status), /README.md:1|Update the script/);
        mutate(stateHome, 'DROP TRIGGER interrupt_checkpoint');
        writeAs(scenario, owner, record);
      });
      running.release();
      assert.match(await running.finish(1), /prompt override for "execute".*missing/);
    });
    const blocked = operations(stateHome).at(-1)!;
    assert.equal(blocked.phase, 'blocked');
    assert.equal(fs.readFileSync(path.join(stateHome, 'observed.jsonl'), 'utf8'), '0\n', 'only draft was launched');
    assert.equal(blocked.providerStarted, false);
    assert.ok(blocked.activationVersion && Number(rows(stateHome, 'SELECT version FROM missions')[0].version) > blocked.activationVersion);
    await t.test('the CLI upgrades a pre-replica store and excludes the same slug in another repository', () => {
      const history = () => rows(stateHome, 'SELECT * FROM mission_checkpoint_versions ORDER BY version');
      const [first] = history();
      assert.equal(first.mission_id, 'task-42');
      assert.match(String(first.checkpoint_json), /README.md:1/);
      const identity = () => rows(stateHome, 'SELECT id, repository_id, assignee, version FROM missions');
      const before = identity();
      assert.equal(before[0].repository_id, 'repo');
      restorePreReplicaSchema(stateHome);
      const saved = px(status, 'ok', checkout);
      assert.match(saved, /Mission status: active/);
      assert.match(saved, /README.md:1/);
      const other = createPeerRepository(repoRoot);
      assert.match(px(active, 'fail', other), /Mission authority could not find this mission/);
      assert.equal(rows(stateHome, "SELECT id FROM schema_migrations WHERE id IN ('0052-replica-pools', '0053-replica-lease-capacity')").length, 2);
      assert.deepEqual(identity(), before);
      assert.deepEqual(history(), [first]);
      assert.deepEqual(operations(stateHome).map(op => op.phase), ['completed', 'blocked', 'blocked']);
    });
    fs.writeFileSync(file, original);
    // TASK-2834. The first implementer on resume hits quota before it writes.
    const result = px(execute, 'ok', checkout);
    quotaBlock(stateHome);
    assert.match(result, /Repository verification \(docs\): bash -c ":"/);
    assert.match(result, /lifecycle-gate passed/);
    assert.match(px(status), /phase approved/);
    const history = rows(stateHome, 'SELECT checkpoint_json FROM mission_checkpoint_versions ORDER BY version');
    assert.equal(history.length, 2);
    assert.match(String(history[0].checkpoint_json), /README.md:1/);
    assert.match(String(history[1].checkpoint_json), /hello.sh:1/);
    assert.equal(activations().length, 2, 'resume must not activate the mission a third time');
  });
});
