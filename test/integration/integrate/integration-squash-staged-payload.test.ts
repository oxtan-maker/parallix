import { missionVersion as fixtureVersion } from '../../../src/application/domain-ports.js';
import { fixtureMission } from '../../fixtures/mission-builders.js';
import { integrationBounceSeams } from '../../helpers/integration-bounce-seams.js';
import { integrationServices } from '../../helpers/stub-integration-services.js';
import { integrationContext } from '../../fixtures/integration-context.js';
import { stubIntegrateWorkflowPorts } from '../../helpers/stub-integrate-workflow-ports.js';
// TASK-2627: `git commit --only` must name both sides of squash-staged renames.
// This drives production squashAndLand over a throwaway Git repository.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { createSquashLanding } from '../../../src/application/integrate/squash.js';
import * as fmt from '../../../src/application/presentation/cli-format.js';

function git(root: string, args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${result.stderr}`);
  return String(result.stdout);
}

function gitRun(args: string[]) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  return { status: result.status ?? 1, stdout: String(result.stdout), stderr: String(result.stderr) };
}

function fixture(withEdit: boolean, empty = false): { root: string, oldPath: string, newPath: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'task-2627-'));
  const oldPath = 'test/old-name.test.ts';
  const newPath = 'test/new-name.test.ts';
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.email', 'test@parallix.test']);
  git(root, ['config', 'user.name', 'Test']);
  git(root, ['config', 'core.hooksPath', '/dev/null']);
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, oldPath), 'original\n');
  fs.writeFileSync(path.join(root, '.gitignore'), '/build/\n');
  git(root, ['add', '.']);
  git(root, ['commit', '-qm', 'base']);
  git(root, ['checkout', '-q', '-b', 'mission/task-2627']);
  if (!empty) {
    fs.renameSync(path.join(root, oldPath), path.join(root, newPath));
    if (withEdit) { fs.appendFileSync(path.join(root, newPath), 'edited\n'); }
  }
  git(root, ['add', '-A']);
  git(root, ['commit', '--allow-empty', '-qm', empty ? 'empty review repair' : 'rename payload']);
  git(root, ['checkout', '-q', 'main']);
  return { root, oldPath, newPath };
}

async function land(
  root: string,
  beforeStagedTreeRead?: () => void,
  tierGuards: { ok: boolean, error?: string } = { ok: true },
  failCleanup = false,
  duringGuard?: () => void,
  observeGit?: (args: string[]) => void,
): Promise<void> {
  let stagedTreeRead = false;
  let hookRuns = 0;
  const { squashAndLand } = createSquashLanding(stubIntegrateWorkflowPorts({
    git: {
      git: (args: string[]) => {
        observeGit?.(args);
        if (!stagedTreeRead && args.includes('ls-files') && args.includes('-s')) {
          stagedTreeRead = true;
          beforeStagedTreeRead?.();
        }
        if (failCleanup && args.includes('reset') && args.includes('--merge')) {
          return { signal: null,  status: 1, stdout: '', stderr: 'simulated cleanup failure' };
        }
        return gitRun(args);
      },
    },
    fileSystem: { existsSync: (target: string) => fs.existsSync(target) },
    backlog: { checkBacklogIntegrity: () => [] },
    missionPaths: { softResetTrailingBacklogNoise: () => false },
    productConfig: { isForgejoReviewEnabled: () => false },
    checkout: {},
    gates: { isIntendedPayloadAtHead: () => false, runStagedTierGuards: () => { duringGuard?.(); return tierGuards; } },
    landing: {
      createAbort: () => new Error('abort'),
      classifyHookFailure: () => ({ isHookFailure: false, hookType: null }),
      persistLandedIntegrationOrAbort: async () => {},
      closeLandedIntegrationOrAbort: async () => {},
      recordPostIntegrationStatsOrAbort: async () => {},
      cleanupMissionWorktree: () => true,
      updateGraphifyRepository: () => {},
      runPostIntegrateHookOrAbort: () => { hookRuns++; },
    },
    verification: { formatVerificationCommand: () => 'verify' },
  }), { promoteTaskForIntegrationIfNeeded: async () => {} });
  await squashAndLand({
    slug: 'task-2627', context: integrationContext({ area: 'all' }),
    missionServices: integrationServices({ store: { load: async () => ({ kind: 'found' as const, mission: fixtureMission('task-2627', { status: 'integration' }), version: fixtureVersion(1) }) } }),
    baseWorktree: root, baseBranch: 'main', seams: integrationBounceSeams(), state: { temporaryStash: null, nextActionMessage: null },
  }, { branch: 'mission/task-2627', summary: 'land', landedFromSha: git(root, ['rev-parse', 'main']).trim(), mainTaskFile: path.join(root, 'absent-task.md') });
  assert.equal(hookRuns, 1, 'the configured post-squash hook still runs exactly once (TASK-2715)');
}

for (const withEdit of [false, true]) {
  test(`TASK-2627: squash landing removes the old path for a rename${withEdit ? ' with edits' : ''}`, async (t) => {
    for (const method of ['debug', 'pass', 'plain', 'fail', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
    const { root, oldPath, newPath } = fixture(withEdit);
    try {
      await land(root);
      assert.notEqual(spawnSync('git', ['-C', root, 'cat-file', '-e', `HEAD:${oldPath}`]).status, 0, 'old path is absent from HEAD');
      assert.equal(git(root, ['show', `HEAD:${newPath}`]), withEdit ? 'original\nedited\n' : 'original\n', 'new path has the mission content');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('TASK-2627: landing aborts and names a staged payload path changed after the gated tip', async (t) => {
  for (const method of ['debug', 'pass', 'plain', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
  const failures: string[] = [];
  t.mock.method(fmt.log, 'fail', (message: string) => { failures.push(String(message)); });
  const { root, newPath } = fixture(false);
  try {
    fs.writeFileSync(path.join(root, 'operator-note.txt'), 'retain exactly\n');
    await assert.rejects(
      () => land(root, () => { git(root, ['rm', '--cached', '--', newPath]); }),
      /abort/,
    );
    assert.ok(failures.some(message => message.includes(newPath)), `failure must name ${newPath}: ${JSON.stringify(failures)}`);
    assert.equal(git(root, ['rev-list', '--count', 'main']).trim(), '1', 'the mismatch aborts before a squash commit lands');
    assert.equal(fs.readFileSync(path.join(root, 'operator-note.txt'), 'utf8'), 'retain exactly\n', 'unrelated local edit is preserved byte-for-byte');
    assert.equal(git(root, ['status', '--porcelain']).trim(), '?? operator-note.txt', 'rejected squash leaves no abandoned tracked payload');
    await land(root);
    assert.equal(git(root, ['rev-list', '--count', 'main']).trim(), '2', 'the cleaned checkout permits retry');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('TASK-2627: a failed staged fast-tier guard aborts before the squash commit', async (t) => {
  for (const method of ['debug', 'pass', 'plain', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
  const failures: string[] = [];
  t.mock.method(fmt.log, 'fail', (message: string) => { failures.push(String(message)); });
  const { root } = fixture(false);
  try {
    await assert.rejects(() => land(root, undefined, { ok: false, error: 'test-categories red' }), /abort/);
    assert.ok(failures.some(message => message.includes('test-categories red')), 'the fast-tier failure is reported');
    assert.equal(git(root, ['rev-list', '--count', 'main']).trim(), '1', 'the failed guard prevents a landed commit');
    assert.equal(git(root, ['status', '--porcelain']).trim(), '', 'failed guard removes the abandoned squash payload');
    await land(root);
    assert.equal(git(root, ['rev-list', '--count', 'main']).trim(), '2', 'the cleaned checkout permits retry');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('TASK-2630: rejected squash reports cleanup failure with retry guidance', async (t) => {
  for (const method of ['debug', 'pass', 'plain', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
  const failures: string[] = [];
  t.mock.method(fmt.log, 'fail', (message: string) => { failures.push(String(message)); });
  const { root } = fixture(false);
  try {
    await assert.rejects(() => land(root, undefined, { ok: false, error: 'tier failed' }, true), /abort/);
    assert.ok(failures.some(message => message.includes('Could not clean up the rejected squash payload')),
      `cleanup failure gives actionable recovery: ${JSON.stringify(failures)}`);
    assert.ok(failures.some(message => message.includes(root)), 'recovery identifies the affected checkout');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});


test('a payload path resurrected during final guards cannot land (TASK-2712)', async (t) => {
  for (const method of ['debug', 'pass', 'plain', 'fail', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
  const { root, oldPath } = fixture(false);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const before = git(root, ['rev-parse', 'HEAD']);
  await assert.rejects(() => land(root, undefined, { ok: true }, false, () => {
    fs.writeFileSync(path.join(root, oldPath), 'resurrected\n');
  }), /abort/);
  assert.equal(git(root, ['rev-parse', 'HEAD']), before);
});

for (const checkout of ['clean', 'one unrelated path', 'ignored output'] as const) {
  test(`an empty review repair lands with ${checkout} (px-0114)`, async (t) => {
    for (const method of ['debug', 'pass', 'plain', 'fail', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
    const { root } = fixture(false, true);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    if (checkout === 'clean') {
      git(root, ['config', '--unset', 'core.hooksPath']);
      fs.writeFileSync(path.join(root, '.git/hooks/pre-commit'), '#!/bin/sh\nprintf ran > .git/pre-commit-ran\n', { mode: 0o755 });
    }
    let generatedPath: string | undefined;
    if (checkout === 'one unrelated path') {
      fs.writeFileSync(path.join(root, 'operator-note.txt'), 'retain exactly\n');
    }
    if (checkout === 'ignored output') {
      const prefix = 'build/' + ('nested-directory-for-ignored-output/'.repeat(70));
      fs.mkdirSync(path.join(root, prefix), { recursive: true });
      const count = 430;
      assert.ok(count * (prefix.length + 5) > 1024 * 1024);
      for (let index = 0; index < count; index++) {
        generatedPath = path.join(root, prefix, String(index).padStart(4, '0'));
        fs.writeFileSync(generatedPath, 'generated\n');
      }
    }
    const base = git(root, ['rev-parse', 'HEAD']).trim();
    await land(root, undefined, { ok: true }, false, undefined, args => {
      if (args.includes('ls-files') && args.includes('--others')) {
        assert.ok(args.indexOf('--') >= 0 && args.indexOf('--') < args.length - 1,
          'landing must never list untracked paths without a pathspec');
      }
    });
    assert.equal(git(root, ['rev-parse', 'HEAD^']).trim(), base);
    assert.equal(git(root, ['rev-parse', 'HEAD^{tree}']), git(root, ['rev-parse', `${base}^{tree}`]));
    assert.match(git(root, ['log', '-1', '--format=%B']), /^Task: task-2627$/m);
    if (generatedPath) {
      assert.equal(fs.readFileSync(generatedPath, 'utf8'), 'generated\n');
      assert.equal(fs.readdirSync(path.dirname(generatedPath)).length, 430);
    }
    if (checkout === 'clean') {
      assert.equal(fs.readFileSync(path.join(root, '.git/pre-commit-ran'), 'utf8'), 'ran');
    }
    if (checkout === 'one unrelated path') {
      assert.equal(fs.readFileSync(path.join(root, 'operator-note.txt'), 'utf8'), 'retain exactly\n');
      assert.equal(git(root, ['status', '--porcelain']).trim(), '?? operator-note.txt');
    }
  });
}

test('an empty squash rejects staged interference during final guards (px-0114)', async (t) => {
  for (const method of ['debug', 'pass', 'plain', 'fail', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
  const { root } = fixture(false, true);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = git(root, ['rev-parse', 'HEAD']);
  await assert.rejects(() => land(root, undefined, { ok: true }, false, () => {
    fs.writeFileSync(path.join(root, 'operator-note.txt'), 'retain exactly\n');
    git(root, ['add', '--', 'operator-note.txt']);
  }), /abort/);
  assert.equal(git(root, ['rev-parse', 'HEAD']), base);
  assert.equal(git(root, ['show', ':operator-note.txt']), 'retain exactly\n');
});

test('missing staged paths cannot make a nonempty candidate land empty (px-0114)', async (t) => {
  for (const method of ['debug', 'pass', 'plain', 'fail', 'info'] as const) { t.mock.method(fmt.log, method, () => {}); }
  const { root } = fixture(false);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = git(root, ['rev-parse', 'HEAD']);
  await assert.rejects(() => land(root, undefined, { ok: true }, false, undefined, args => {
    if (args.includes('--cached') && args.includes('--name-only')) {
      git(root, ['reset', '-q', '--hard', 'HEAD']);
    }
  }), /abort/);
  assert.equal(git(root, ['rev-parse', 'HEAD']), base);
});
