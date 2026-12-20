import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readIntegrationGateResult, runGit, withLifecycleFixture } from '../../fixtures/e2e-lifecycle-fixture.js';
import { adhoc, task } from '../../fixtures/handoffs-goldens.js';
import { handoffWorkflow } from '../../fixtures/handoffs.js';
import { seedGit } from '../../fixtures/git-repository.js';

/**
 * px-0050.01: two independent failures, one passing gate and one dependent of a failed prerequisite,
 * committed in the mission worktree so the tests action reads them from the reviewed head.
 */
const gates = [
  { key: 'failing-gate', command: 'git rev-parse HEAD >> ../gate-markers/failing && printf first-defect >&2 && exit 7', order: 1 },
  { key: 'second-failing-gate', command: 'printf x >> ../gate-markers/second; printf second-defect >&2; exit 3', order: 2 },
  { key: 'passing-gate', command: 'printf x >> ../gate-markers/passing', order: 3 },
  { key: 'dependent-gate', command: 'printf x >> ../gate-markers/dependent', order: 4, after: ['failing-gate'] },
];

function taskFileIn(rootDir: string, slug: string) {
  const candidateDirs = [
    path.join(rootDir, 'backlog', 'tasks'),
    path.join(rootDir, 'backlog', 'completed'),
    path.join(rootDir, 'backlog', 'archive')
  ];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    const match = fs.readdirSync(dir)
      .map(name => path.join(dir, name))
      .find(filePath => path.basename(filePath).startsWith(slug));
    if (match) {
      return match;
    }
  }
  return null;
}

function taskStatus(taskPath: fs.PathOrFileDescriptor) {
  const content = fs.readFileSync(taskPath, 'utf8');
  const match = content.match(/^status:\s*([^\r\n]+)/m);
  return match ? match[1].trim().toLowerCase() : null;
}

function missionPath(rootDir: string, slug: string) {
  return path.join(rootDir, 'missions', slug, 'MISSION.md');
}

function missionDir(rootDir: string, slug: string) {
  return path.join(rootDir, 'missions', slug);
}

function checkpointFiles(rootDir: string, slug: string) {
  return fs.readdirSync(missionDir(rootDir, slug))
    .filter(name => /^CP-\d+\.md$/.test(name))
    .sort();
}

function countTaskIds(rootDir: string, id: string) {
  let count = 0;
  for (const dir of ['tasks', 'completed', 'archive']) {
    const fullDir = path.join(rootDir, 'backlog', dir);
    if (!fs.existsSync(fullDir)) {
      continue;
    }
    for (const name of fs.readdirSync(fullDir)) {
      const content = fs.readFileSync(path.join(fullDir, name), 'utf8');
      if (new RegExp(`^id:\\s*${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(content)) {
        count += 1;
      }
    }
  }
  return count;
}

// TASK-2872.02: The tests action owns gate execution. Integration consumes its
// recorded result and leaves the candidate intact when admission fails.
test('a workflow worker refuses a redirected database before opening it', async () => {
  await withLifecycleFixture({ slug: 'task-42', title: 'Private state' }, async ({ tmpRoot, repoRoot, worker }) => {
    const other = path.join(tmpRoot, 'other-home');
    fs.mkdirSync(other);
    const result = spawnSync(process.execPath, [worker.entry, 'status', 'task-42'], {
      cwd: repoRoot, env: { ...worker.env, PARALLIX_HOME: other }, encoding: 'utf8', timeout: 8000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout + result.stderr, /changed workflow database home/);
    assert.ok(!fs.existsSync(path.join(other, 'parallix.db')));
  });
});

test('workflow teardown detects broken references in secondary stores', async () => {
  await assert.rejects(withLifecycleFixture({ slug: 'task-42', title: 'Broken reference' }, async ({ stateHome }) => {
    const db = new DatabaseSync(path.join(stateHome, 'secondary.db'));
    try {
      db.exec(`PRAGMA foreign_keys=OFF;
        CREATE TABLE mission(id INTEGER PRIMARY KEY);
        CREATE TABLE checkpoint(owner INTEGER REFERENCES mission(id));
        INSERT INTO checkpoint VALUES(7);`);
    } finally { db.close(); }
  }), /secondary\.db has broken references/);
});

test('the tests action records the gate run and integrate refuses it without starting a gate (px-0050.01, TASK-2872.02)', async t => {
  const slug = task;
  // This case owns the integration verdict. The feature case exercises reusable repository verification.
  await handoffWorkflow('exhausted', async fixture => {
    const { tmpRoot, repoRoot, stateHome, px, postIntegrateHookLines } = fixture;
    const worktree = fixture.worktreePath(slug);
    const markers = path.join(tmpRoot, 'gate-markers');

    const independentMarkers = ['failing', 'passing', 'second'];
    await t.test('draft prepares the revision with failing integration gates', async () => {
      fs.mkdirSync(markers);
      px(['draft', slug, '--agent', 'custom']);
      assert.ok(fs.existsSync(worktree));
      const file = path.join(worktree, 'workflow.config.json');
      const config = JSON.parse(fs.readFileSync(file, 'utf8'));
      config.adapters.gates.preIntegration = gates;
      fs.writeFileSync(file, JSON.stringify(config));
      seedGit(worktree, [['commit', '-m', 'Configure independent checks', '--', 'workflow.config.json']]);
    });

    await t.test('tests action records every independent gate and blocks dependents (px-0050.01)', async () => {
      const activationOutput = px(['active', slug, '--implementer', 'custom', '--reviewer', 'codex'], 'fail', worktree);
      assert.match(activationOutput, /first-defect/);
      assert.match(activationOutput, /second-defect/);
      assert.match(activationOutput, /2 failed, 1 blocked, 0 cancelled/);
      assert.match(activationOutput, /dependent-gate blocked by failing-gate/);
      assert.deepEqual(fs.readdirSync(markers).sort(), independentMarkers, 'the tests action ran every independent gate and blocked the dependent one');
      const recorded = readIntegrationGateResult(worktree);
      assert.equal(recorded?.status, 'failed');
      assert.ok(recorded.gateRunId);
      // The repair handoff can commit a Backlog status change after the gate settles.
      const testedRevision = fs.readFileSync(path.join(markers, 'failing'), 'utf8').trim();
      assert.equal(recorded.revision, testedRevision, 'the failed receipt identifies the revision seen by the gate');
    });

    await t.test('integrate gives a stopped red run back to operator review and preserves its evidence (TASK-2872.02, TASK-2877.01)', async () => {
      const recorded = readIntegrationGateResult(worktree);
      assert.equal(recorded?.status, 'failed');
      const gateCalls = independentMarkers.map(marker => fs.readFileSync(path.join(markers, marker), 'utf8'));
      const mainHeadBefore = runGit(repoRoot, ['rev-parse', 'main']);
      const candidateBefore = runGit(worktree, ['rev-parse', 'HEAD']);
      const integrateOutput = px(['integrate', slug], 'fail', worktree);
      assert.match(integrateOutput, /Review stopped for task-42: IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED\. Run .* review task-42 to resume verification/);
      const authority = new DatabaseSync(path.join(stateHome, 'parallix.db'), { readOnly: true });
      try {
        const stop = authority.prepare('SELECT intervention_reason FROM mission_reviews WHERE mission_id = ?').get(slug);
        assert.equal(stop?.intervention_reason, 'IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED');
      } finally {
        authority.close();
      }
      assert.doesNotMatch(integrateOutput, /Repository gate \(integration\): /, 'px integrate must not start an integration gate');
      assert.deepEqual(fs.readdirSync(markers).sort(), independentMarkers, 'px integrate started no additional gate');
      assert.deepEqual(independentMarkers.map(marker => fs.readFileSync(path.join(markers, marker), 'utf8')), gateCalls,
        'px integrate must not rerun any recorded gate');
      assert.equal(readIntegrationGateResult(worktree)?.gateRunId, recorded.gateRunId);
      assert.deepEqual(postIntegrateHookLines(), [], 'the post-integrate hook must not run after the recorded gate failure');
      assert.ok(fs.existsSync(worktree), 'a refused integration must preserve the mission worktree');
      assert.equal(runGit(worktree, ['rev-parse', 'HEAD']), candidateBefore, 'a refused integration must preserve the candidate revision');
      assert.equal(JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8')).version, '1.0.0',
        'the pre-commit hook must not run after the recorded gate failure');
      assert.equal(runGit(repoRoot, ['rev-parse', 'main']), mainHeadBefore, 'a refused integration must not advance main');

      const testsOutput = px(['review', slug], 'fail', worktree);
      assert.doesNotMatch(testsOutput, /Repository gate \(integration\): .* started/);
      assert.deepEqual(readIntegrationGateResult(worktree), recorded, 'retained repair does not replace the recorded tests verdict');
      assert.deepEqual(fs.readdirSync(markers).sort(), independentMarkers,
        'retained repair leaves the original gate membership visible');
    });
  }, gates.map(gate => gate.command));
});

test('feature-branch lifecycle drafts, activates, reviews and integrates through the public CLI', async t => {
  const backlogSlug = task;
  await handoffWorkflow('feature', async fixture => {
    const { repoRoot, stateHome, px, worktreePath, discoverAdhocSlug, pauseAfterWorktree, postIntegrateHookLines } = fixture;
    let slug = '';
    let worktree = '';
    let mainHeadBefore = '';
    let adhocMirror: string | null = null;
    let mirrorId: string | undefined;

    await t.test('free-text draft records a feature-base contract beside completed Backlog intake', async () => {
      const backlogTask = taskFileIn(repoRoot, backlogSlug);
      assert.ok(backlogTask);
      const completedTask = path.join(repoRoot, 'backlog', 'completed', path.basename(backlogTask));
      fs.writeFileSync(backlogTask, fs.readFileSync(backlogTask, 'utf8').replace('status: backlog', 'status: done'));
      fs.renameSync(backlogTask, completedTask);
      mainHeadBefore = seedGit(repoRoot, [
        ['add', '-A'],
        ['commit', '--quiet', '-m', 'test: seed completed Backlog intake'],
        ['rev-parse', 'HEAD'],
        ['checkout', '-b', 'feature/e2e-base'],
      ]);

      px(['draft', 'fix hello world greeting', '--agent', 'custom']);
      slug = discoverAdhocSlug() ?? '';
      assert.equal(slug, adhoc);
      assert.match(slug, /^px-\d+$/, 'free-text intake must allocate a DB-owned identity');
      worktree = worktreePath(slug);
      assert.ok(fs.existsSync(worktree), `expected mission worktree at ${worktree}`);
      pauseAfterWorktree(worktree);
      adhocMirror = taskFileIn(worktree, slug);
      assert.ok(adhocMirror, 'draft should create a best-effort Backlog mirror in the adhoc worktree');
      assert.equal(taskStatus(adhocMirror), 'refined');
      assert.notEqual(worktree, worktreePath(backlogSlug), 'Backlog and adhoc identities have distinct conventional worktree paths');
      assert.equal(taskStatus(completedTask), 'done', 'adhoc draft must not clobber the completed Backlog intake');
      assert.equal(fs.existsSync(missionPath(worktree, slug)), false, 'typed draft must not generate MISSION.md');
      const recordedBase = runGit(repoRoot, ['config', '--get', `branch.mission/${slug}.parallixBase`]);
      assert.equal(recordedBase, 'feature/e2e-base');
      mirrorId = /^id:\s*([^\r\n]+)/m.exec(fs.readFileSync(adhocMirror, 'utf8'))?.[1]?.trim();
      assert.equal(mirrorId?.toLowerCase(), slug, 'adhoc mirror must retain the DB-owned identity');
    });

    await t.test('DB-owned active and review stay authoritative after mirror deletion', async () => {
      assert.ok(adhocMirror);
      fs.rmSync(adhocMirror);
      assert.equal(fs.existsSync(adhocMirror), false, 'active must not depend on the best-effort Backlog mirror');
      px(['active', slug, '--implementer', 'custom', '--reviewer', 'codex'], 'ok', worktree);
      const state = JSON.parse(px(['status', slug, '--json'], 'ok', worktree));
      assert.equal(state.latestCheckpoint.name, 'CP-2');
      assert.equal(state.slug, slug, 'status must resolve the DB-owned identity after mirror deletion');
      assert.equal(state.review.phase, 'approved', 'status must report the DB-owned review phase');
      assert.equal(state.review.disposition, 'APPROVED');
      assert.ok(mirrorId);
      assert.equal(countTaskIds(worktree, mirrorId), 0, 'the deleted adhoc mirror must not be recreated');
      const milestones = fs.readdirSync(missionDir(worktree, slug))
        .filter(name => name.startsWith('milestone-') && name.endsWith('.md')).sort();
      assert.deepEqual(milestones, ['milestone-1.md']);
      assert.deepEqual(checkpointFiles(worktree, slug), []);
    });

    await t.test('approval keeps the passing run for the same revision (PX-0079)', () => {
      const run = readIntegrationGateResult(worktree);
      assert.equal(run?.status, 'passed');
      assert.equal(run.revision, runGit(worktree, ['rev-parse', 'HEAD']));
      assert.deepEqual(run.outcomes.map(({ key, exitCode }) => ({ key, exitCode })), [
        { key: 'lifecycle-gate', exitCode: 0 },
      ]);
    });

    await t.test('integrate lands hook output inside the feature-base squash and closes out', async () => {
      const result = px(['integrate', slug], 'ok', worktree);

      const backlogTask = taskFileIn(repoRoot, backlogSlug);
      assert.ok(backlogTask, 'integration must preserve the completed Backlog intake');
      assert.equal(taskStatus(backlogTask), 'done');
      assert.ok(!fs.existsSync(worktree), `integration must clean up the adhoc worktree\n${result}`);
      const authority = new DatabaseSync(path.join(stateHome, 'parallix.db'), { readOnly: true });
      try {
        const mission = authority.prepare('SELECT status, closed_at FROM missions WHERE id = ?').get(slug);
        const measurements = authority.prepare("SELECT COUNT(*) AS total FROM usage_statistics WHERE mission = ? AND stage = 'default'").get(slug);
        assert.equal(mission?.status, 'done');
        assert.ok(mission?.closed_at);
        assert.equal(measurements?.total, 1);
      } finally {
        authority.close();
      }
      const [mainHeadAfter, featureHeadAfter] = runGit(repoRoot, ['rev-parse', 'main', 'feature/e2e-base']).split('\n');
      assert.equal(mainHeadAfter, mainHeadBefore, 'main must remain unchanged for feature-branch missions');
      assert.notEqual(featureHeadAfter, mainHeadBefore, 'feature base branch should receive the landed squash commit');
      const hookLines = postIntegrateHookLines();
      assert.equal(hookLines.length, 1, 'post-integrate hook must run exactly once');
      assert.match(hookLines[0], new RegExp(`^slug=${slug} base_worktree=\\S+ base_branch=feature/e2e-base variant=variant-b$`));
      const [landedSubject, landedBody] = runGit(repoRoot, ['log', '-1', '--format=%s%x00%b', 'feature/e2e-base']).split('\0');
      const landedFiles = runGit(repoRoot, ['show', '--name-only', '--format=', 'feature/e2e-base']).split('\n').filter(Boolean);
      const versionAtFeature = JSON.parse(runGit(repoRoot, ['show', 'feature/e2e-base:package.json'])).version;
      assert.match(landedSubject, /fix hello world greeting/i);
      assert.ok(landedBody.split('\n').includes(`Task: ${slug}`));
      assert.ok(landedFiles.includes('package.json'), 'pre-commit hook output must land inside the squash commit');
      assert.equal(versionAtFeature, '1.0.1');
    });
  });
});
