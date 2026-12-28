import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { enableForgejo } from '../../fixtures/workflow-scenario.js';
import { createMissionPr, publishLanded } from '../../fixtures/integration-goldens.js';
import { database, integration } from '../../fixtures/integration-journey.js';

test('UC-1.2 default main resumes the actual squash after a refused completion write (wr-landed-closeout-fenced)', async () => {
  await integration('task-42', 'noCalls', s => {
    const { land } = s;
    s.reviewed();
    s.git('config', '--unset', 'branch.' + s.branch + '.parallixBase');
    const parent = s.head();
    const sibling = s.worktreePath('task-43');
    s.git('worktree', 'add', '-b', 'mission/task-43', sibling);
    const notes = [path.join(s.root, 'README.md'), path.join(sibling, 'private.txt')];
    for (const file of notes) { fs.writeFileSync(file, 'unfinished work'); }

    // Reject only the delivery transition. Git, rollback and restart all run for real.
    database(s, db => db.exec(`CREATE TRIGGER refuse_completion BEFORE UPDATE OF status ON missions
      WHEN NEW.id='task-42' AND NEW.status='done'
      BEGIN SELECT RAISE(ABORT, 'owner fence refused completion'); END`), true);
    assert.match(s.px(land, 'fail'), /Mission completion failed after landing: owner fence refused completion/);
    const landed = s.assertSquash(parent);
    s.assertOpen('integration');
    assert.equal(s.git('show', 'HEAD:README.md'), '# E2E Probe');
    for (const file of notes) { assert.equal(fs.readFileSync(file, 'utf8'), 'unfinished work'); }

    database(s, db => db.exec('DROP TRIGGER refuse_completion'), true);
    // The operator enables a review mirror before resuming the interrupted landing.
    const config = path.join(s.root, 'workflow.config.json');
    const before = fs.readFileSync(config, 'utf8');
    enableForgejo(s.root);
    fs.appendFileSync(path.join(s.root, '.git/info/exclude'), '.forgejo-local/\n');
    const tip = s.candidate('rev-parse', 'HEAD');
    s.git('update-ref', 'refs/remotes/review/main', landed);
    s.git('update-ref', 'refs/remotes/review/mission/task-42', tip);
    s.expectPublication(publishLanded(s.root, landed, tip));
    assert.match(s.px(land), /resumed from partial state/);
    fs.writeFileSync(config, before);
    const closed = s.assertClosed(landed, 'main', 'variant-b-resumed');
    s.px([...land, '--recover-landed']);
    assert.equal(s.assertClosed(landed, 'main', 'variant-b-resumed'), closed);
    assert.equal(s.git('rev-parse', 'mission/task-43'), parent);
    for (const file of notes) { assert.equal(fs.readFileSync(file, 'utf8'), 'unfinished work'); }
  });
});

test('UC-5.4 plain retry recognizes a stranded landing after another delivery advances main (PX-0099)', async () => {
  await integration('px-0001', 'noCalls', s => {
    // The operator completed the squash outside px. No tests or lane event exist.
    const tip = s.reviewed('missing');
    const base = s.head();
    s.git('merge', '--squash', s.branch);
    s.git('commit', '-m', 'Correct the greeting', '-m', 'Task: ' + s.slug);
    const delivered = s.head();
    assert.equal(s.git('rev-parse', delivered + '^'), base);
    assert.equal(s.git('diff', '--name-only', tip, delivered), '');
    fs.appendFileSync(path.join(s.root, 'hello.sh'), 'echo Later\n');
    s.git('commit', '-am', 'Extend the greeting');
    const next = s.head();
    s.assertOpen('review');

    s.px(s.land);
    assert.equal(s.head(), next);
    assert.equal(s.git('rev-parse', 'HEAD^'), delivered);
    assert.equal(s.git('show', 'HEAD:hello.sh'), 'echo Hello World\necho Later');
    s.assertClosed(delivered, 'main', 'variant-b-resumed', next);
  });
});

test('UC-5.4 interrupted hook resumes on the delivered SHA after cleanup was deferred', async () => {
  await integration('px-0001', 'noCalls', s => {
    const hook = path.join(s.root, 'scripts/e2e-post-integrate-hook.sh');
    const marker = path.join(s.worker.env.PARALLIX_TEST_DATABASE_HOME!, 'attempts');
    fs.writeFileSync(hook, `#!/usr/bin/env bash
git rev-parse HEAD >> "${marker}"
if [[ "$INTEGRATE_HOOK_VARIANT" = variant-b ]]; then exit 19; fi
` + fs.readFileSync(hook, 'utf8'));
    s.reviewed();
    const parent = s.head();
    assert.match(s.px(s.land, 'fail'), /Post-integrate hook failed \(exit code 19\)/);
    const commit = s.assertSquash(parent);
    const state = s.status();
    assert.equal(state.missionStatus, 'done');
    assert.equal(state.closedAt, null);
    assert.ok(fs.existsSync(s.tree));
    assert.deepEqual(s.postIntegrateHookLines(), []);
    assert.equal(fs.readFileSync(marker, 'utf8'), commit + '\n');

    s.px([...s.land, '--recover-landed']);
    s.assertClosed(commit, 'main', 'variant-b-resumed');
    assert.equal(fs.readFileSync(marker, 'utf8'), commit + '\n' + commit + '\n');
  });
});

test('UC-5.4 lost statistics write after delivery leaves hook and cleanup pending until retry', async () => {
  await integration('px-0001', 'noCalls', s => {
    s.reviewed();
    const parent = s.head();
    database(s, db => db.exec(`CREATE TRIGGER refuse_stats BEFORE INSERT ON usage_statistics
      WHEN NEW.mission='px-0001' AND NEW.stage='default'
      BEGIN SELECT RAISE(ABORT, 'measurement unavailable'); END`), true);
    assert.match(s.px(s.land, 'fail'), /workflow stats failed.*measurement unavailable/);
    const commit = s.assertSquash(parent);
    const state = s.status();
    assert.equal(state.missionStatus, 'done');
    assert.equal(state.closedAt, null);
    assert.deepEqual(s.postIntegrateHookLines(), []);
    assert.ok(fs.existsSync(s.tree));
    const delivery = () => database(s, db => db.prepare(
      "SELECT * FROM board_lane_events WHERE mission_id=? AND to_status='done'"
    ).all(s.slug));
    const recorded = delivery();
    assert.equal(recorded.length, 1);
    database(s, db => db.exec('DROP TRIGGER refuse_stats'), true);
    s.px(s.land);
    s.assertClosed(commit, 'main', 'variant-b-resumed');
    assert.deepEqual(delivery(), recorded);
  });
});

test('UC-1.2/UC-5.4 corrects a px child PR base before landing and names a conflicting base on 409 (TASK-2911)', async () => {
  await integration('px-0101.01', 'noCalls', s => {
    const base = 'rust-refactoring';
    const main = s.head();
    s.git('switch', '-c', base);
    const tip = s.reviewed();
    const parent = s.head();
    database(s, db => db.exec(`CREATE TRIGGER refuse_completion BEFORE UPDATE OF status ON missions
      WHEN NEW.id='px-0101.01' AND NEW.status='done'
      BEGIN SELECT RAISE(ABORT, 'owner fence refused completion'); END`), true);
    assert.match(s.px(s.land, 'fail'), /Mission completion failed after landing: owner fence refused completion/);
    const landed = s.assertSquash(parent);
    database(s, db => db.exec('DROP TRIGGER refuse_completion'), true);

    enableForgejo(s.root);
    fs.appendFileSync(path.join(s.root, '.git/info/exclude'), '.forgejo-local/\n');
    s.git('update-ref', 'refs/remotes/review/' + base, landed);
    s.git('update-ref', 'refs/remotes/review/' + s.branch, tip);
    s.expectPublication(publishLanded(s.root, landed, tip, {
      branch: s.branch, user: 'human', base, currentBase: 'main', conflictBase: 'main', conflictSha: main,
    }));
    assert.match(s.px(s.land, 'fail'), /PR base mismatch.*actual.*main.*expected.*rust-refactoring/i);
    assert.equal(s.head(), landed);
    assert.equal(s.git('rev-parse', 'main'), main);
  });
});

test('UC-1.2 Review pushes a px child PR against its recorded feature base (TASK-2911)', async () => {
  await integration('px-0101.01', 'noCalls', s => {
    const base = 'rust-refactoring';
    s.git('switch', '-c', base);
    enableForgejo(s.root);
    fs.appendFileSync(path.join(s.root, '.git/info/exclude'), '.forgejo-local/\n');
    const tip = s.reviewed('missing');
    for (const ref of ['main', base, s.branch]) {
      s.git('update-ref', 'refs/remotes/review/' + ref, ref);
    }
    s.expectPublication(createMissionPr(s.tree, s.branch, base, tip));
    const output = s.px(['review', s.slug, '--push'], 'ok', s.tree);
    assert.match(output, /PR created: https:\/\/forgejo.invalid\/fixture\/repo\/pulls\/17/);
  });
});
