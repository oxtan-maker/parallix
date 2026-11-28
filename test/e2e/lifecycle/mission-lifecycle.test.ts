import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readIntegrationGateResult, runGit, withLifecycleFixture } from '../../fixtures/e2e-lifecycle-fixture.js';
import { seedGit } from '../../fixtures/git-repository.js';

/**
 * px-0050.01: two independent failures, one passing gate and one dependent of a failed prerequisite,
 * committed in the mission worktree so the tests action reads them from the reviewed head.
 */
function installFailingIntegrationGates(worktree: string, slug: string, markers: string) {
  const worktreeConfigPath = path.join(worktree, 'workflow.config.json');
  const worktreeConfig = JSON.parse(fs.readFileSync(worktreeConfigPath, 'utf8'));
  fs.mkdirSync(markers, { recursive: true });
  worktreeConfig.adapters.gates = { preIntegration: [
    { key: 'failing-gate', command: `git rev-parse HEAD >> ${markers}/failing && printf first-defect >&2 && exit 7`, order: 1 },
    { key: 'second-failing-gate', command: `printf x >> ${markers}/second; printf second-defect >&2; exit 3`, order: 2 },
    { key: 'passing-gate', command: `printf x >> ${markers}/passing`, order: 3 },
    { key: 'dependent-gate', command: `printf x >> ${markers}/dependent`, order: 4, after: ['failing-gate'] },
  ] };
  fs.writeFileSync(worktreeConfigPath, JSON.stringify(worktreeConfig, null, 2));
  seedGit(worktree, [
    ['add', '--', 'workflow.config.json'],
    ['commit', '-m', `test(${slug}): install failing integration gate`],
  ]);
}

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
test('the tests action records the gate run and integrate refuses it without starting a gate (px-0050.01, TASK-2872.02)', async t => {
  const slug = 'task-2003';
  // This case owns the integration verdict. The feature case exercises reusable repository verification.
  await withLifecycleFixture({ slug, title: 'Recorded Gate Failure Refusal', reusableVerification: false }, async fixture => {
    const { tmpRoot, repoRoot, cli, postIntegrateHookLines } = fixture;
    const worktree = fixture.worktreePath(slug);
    const markers = path.join(tmpRoot, 'gate-markers');
    const independentMarkers = ['failing', 'passing', 'second'];
    await t.test('draft prepares the revision with failing integration gates', async () => {
      await cli(['draft', slug, '--agent', 'custom']);
      installFailingIntegrationGates(worktree, slug, markers);
      assert.ok(fs.existsSync(worktree));
    });

    await t.test('tests action records every independent gate and blocks dependents (px-0050.01)', async () => {
      const activation = await cli(['active', slug, '--implementer', 'custom'], { cwd: worktree, allowFailure: true });
      const activationOutput = `${activation.stdout}\n${activation.stderr}`;
      // POMDP owns the schedule for the owned turn, so the tests action runs in the same
      // invocation that produced the verdict instead of in a later fixed step.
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

    await t.test('integrate preserves the red run and fresh review owns retained repair (TASK-2872.02, PX-0077)', async () => {
      const recorded = readIntegrationGateResult(worktree);
      assert.equal(recorded?.status, 'failed');
      const gateCalls = independentMarkers.map(marker => fs.readFileSync(path.join(markers, marker), 'utf8'));
      const mainHeadBefore = runGit(repoRoot, ['rev-parse', 'main']);
      const candidateBefore = runGit(worktree, ['rev-parse', 'HEAD']);
      // Refuse the landing before a direct review can stand down the approved round and resume repair.
      const integrate = await cli(['integrate', slug], { cwd: worktree, allowFailure: true, invokeFromTarget: true });
      const integrateOutput = `${integrate.stdout}\n${integrate.stderr}`;
      assert.notEqual(integrate.status, 0, 'a red recorded run must not admit integration');
      assert.match(integrateOutput, /Retained verification.*waiting for a direct operator review/);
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

      const testsRun = await cli(['review', slug], { cwd: worktree, allowFailure: true });
      const testsOutput = `${testsRun.stdout}\n${testsRun.stderr}`;
      assert.match(testsOutput, /stood down the approval.*continuing in the fresh review round/,
        'px review must automatically replace the approved round');
      assert.match(testsOutput, /Retained verification repair failed/);
      assert.match(testsOutput, /second-defect/);
      assert.deepEqual(readIntegrationGateResult(worktree), recorded, 'retained repair does not replace the recorded tests verdict');
      assert.deepEqual(fs.readdirSync(markers).sort(), independentMarkers,
        'retained repair leaves the original gate membership visible');
    });
  });
});

test('feature-branch lifecycle drafts, activates, reviews and integrates through the public CLI', async t => {
  const backlogSlug = 'task-2001';
  await withLifecycleFixture({ slug: backlogSlug, title: 'Completed Backlog Intake' }, async fixture => {
    const { repoRoot, stateHome, cli, worktreePath, discoverAdhocSlug, pauseAfterWorktree, postIntegrateHookLines, readReview } = fixture;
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

      await cli(['draft', 'fix hello world greeting', '--agent', 'custom']);
      slug = discoverAdhocSlug() ?? '';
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
      await cli(['active', slug, '--implementer', 'custom'], { cwd: worktree });
      const status = await cli(['status', slug, '--json'], { cwd: worktree });
      const state = JSON.parse(status.stdout);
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

    await t.test('fresh approval keeps the passing run for the same revision (PX-0079)', async () => {
      const run = readIntegrationGateResult(worktree);
      assert.equal(run?.status, 'passed');
      assert.equal(run.revision, runGit(worktree, ['rev-parse', 'HEAD']));
      assert.deepEqual(run.outcomes.map(({ key, exitCode }) => ({ key, exitCode })), [
        { key: 'lifecycle-gate', exitCode: 0 },
      ]);
      const review = await cli(['review', slug], { cwd: worktree });
      assert.match(review.stdout, /stood down the approval.*continuing in the fresh review round/);
      assert.match(review.stdout, /Reviewer approval recorded/);
      assert.equal((await readReview(slug, worktree))?.phase, 'approved');
      assert.deepEqual(readIntegrationGateResult(worktree), run);
    });

    await t.test('integration dry-run preserves the checkout', async () => {
      // A dry run only reads policy evidence, so submit the human pass first.
      await cli(['review', slug, '--submit-review', 'approve'], { cwd: worktree });
      const refs = ['rev-parse', 'main', 'feature/e2e-base'];
      const headsBeforeDryRun = runGit(repoRoot, refs);
      await cli(['integrate', slug, '--dry-run'], { cwd: worktree, invokeFromTarget: true });
      assert.ok(fs.existsSync(worktree), 'passing dry-run must preserve the mission worktree');
      assert.equal(runGit(repoRoot, refs), headsBeforeDryRun, 'passing dry-run must not advance main or the feature base');
      assert.deepEqual(postIntegrateHookLines(), [], 'passing dry-run must not run the post-integrate hook');
    });

    await t.test('integrate lands hook output inside the feature-base squash and closes out', async () => {
      const result = await cli(['integrate', slug], { cwd: worktree, invokeFromTarget: true });

      const backlogTask = taskFileIn(repoRoot, backlogSlug);
      assert.ok(backlogTask, 'integration must preserve the completed Backlog intake');
      assert.equal(taskStatus(backlogTask), 'done');
      assert.ok(!fs.existsSync(worktree), `integration must clean up the adhoc worktree\n${result.stdout}\n${result.stderr}`);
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
