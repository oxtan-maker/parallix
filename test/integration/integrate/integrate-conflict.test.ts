import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as ic from '../../../src/adapters/cli/commands/integrate-conflict.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';

function tempDir(prefix = 'integrate-conflict-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function cleanup(dir: fs.PathLike) { fs.rmSync(dir, { recursive: true, force: true }); }

// The real-Git restore-side cases for PX-0122 (the three-way retry and the
// collision proof) live in the dirty-region classification contract suite,
// whose per-case CPU budget carries them; this file keeps the cheap
// decision-logic cases with scripted runners.
const PX0122_MARKER = 'integrate:task-px-0122: temporary integration checkout stash';

function initRepo(dir: string, files: Record<string, string>) {
  const git = (args: string[]) => {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    if (result.status !== 0) { throw new Error(`git ${args.join(' ')}: ${result.stderr}`); }
    return result.stdout;
  };
  git(['init', '-q']);
  git(['config', 'user.email', 'px-0122@test.com']);
  git(['config', 'user.name', 'PX 0122']);
  for (const [file, text] of Object.entries(files)) { fs.writeFileSync(path.join(dir, file), text); }
  git(['add', '-A']);
  git(['commit', '-qm', 'seed']);
  return git;
}

test('areAllBacklogOnlyConflicts treats an empty list as backlog-only', () => {
  assert.equal(ic.areAllBacklogOnlyConflicts([]), true);
});

test('areAllBacklogOnlyConflicts classifies backlog vs shared files', () => {
  assert.equal(ic.areAllBacklogOnlyConflicts(['backlog/tasks/task-1 - X.md']), true);
  assert.equal(ic.areAllBacklogOnlyConflicts(['src/app.ts', 'backlog/tasks/task-1 - X.md']), false);
});

test('parseStashPopCollisionFiles extracts colliding file paths', () => {
  const output = [
    'error: could not create dir at backlog/tasks: Already exists, no checkout',
    'error: while checking file src/app.ts: Already exists, no checkout',
    'Everything up to date',
  ].join('\n');
  assert.deepEqual(ic.parseStashPopCollisionFiles(output), [
    'error: could not create dir at backlog/tasks:',
    'error: while checking file src/app.ts:',
  ]);
});

test('parseStashPopCollisionFiles returns an empty list when there are no collisions', () => {
  assert.deepEqual(ic.parseStashPopCollisionFiles('Everything up to date\n'), []);
});

test('prepareNoisePatchForSquash captures a staged diff and resets the checkout', () => {
  const dir = tempDir();
  try {
    const calls: string[] = [];
    const result = ic.prepareNoisePatchForSquash(dir, {
      gitRunner: (args) => {
        calls.push(args.join(' '));
        if (args.includes('diff')) { return { status: 0, stdout: 'PATCHDATA', stderr: '' }; }
        return { status: 0, stdout: '', stderr: '' }; // reset --hard
      },
    });
    assert.equal(result.ok, true);
    assert.ok(result.patchPath && result.patchPath.endsWith('backlog-noise.patch'));
    assert.ok(fs.existsSync(result.patchPath));
    assert.match(calls.join('\n'), /diff --cached --binary/);
    assert.match(calls.join('\n'), /reset --hard HEAD/);
    result.cleanup();
    assert.equal(fs.existsSync(result.patchPath), false);
  } finally { cleanup(dir); }
});

test('prepareNoisePatchForSquash returns null patchPath when the staged diff is empty', () => {
  const dir = tempDir();
  try {
    const result = ic.prepareNoisePatchForSquash(dir, {
      gitRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    assert.equal(result.ok, true);
    assert.equal(result.patchPath, null);
    assert.equal(typeof result.cleanup, 'function');
  } finally { cleanup(dir); }
});

test('prepareNoisePatchForSquash reports a diff failure', () => {
  const result = ic.prepareNoisePatchForSquash('/repo', {
    gitRunner: () => ({ status: 1, stdout: '', stderr: 'diff failed' }),
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /diff failed/);
});

test('restoreNoisePatchAfterSquash is a no-op without a patch path', () => {
  assert.deepEqual(ic.restoreNoisePatchAfterSquash('/repo', null), { ok: true });
});

test('restoreNoisePatchAfterSquash applies the patch or reports failure', () => {
  const applied = ic.restoreNoisePatchAfterSquash('/repo', '/tmp/x.patch', {
    gitRunner: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.deepEqual(applied, { ok: true });

  const failed = ic.restoreNoisePatchAfterSquash('/repo', '/tmp/x.patch', {
    gitRunner: () => ({ status: 1, stdout: '', stderr: 'apply failed' }),
  });
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? '', /apply failed/);
});

test('getUnresolvedIndexConflicts parses unmerged index entries', () => {
  const result = ic.getUnresolvedIndexConflicts('/repo', {
    gitRunner: () => ({ status: 0, stdout: '100644 1 1\tbacklog/tasks/task-1 - X.md\n', stderr: '' }),
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.files, ['backlog/tasks/task-1 - X.md']);
});

test('getUnresolvedIndexConflicts reports a git failure', () => {
  const result = ic.getUnresolvedIndexConflicts('/repo', {
    gitRunner: () => ({ status: 1, stdout: '', stderr: 'ls-files failed' }),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.files, []);
});

test('maybeDropStashAfterCollision returns null when unmerged conflicts remain', () => {
  const result = ic.maybeDropStashAfterCollision(
    { stdout: '', stderr: '', status: 1 },
    '/repo',
    {
      // The real getUnresolvedIndexConflicts runs against this runner.
      gitRunner: () => ({ status: 0, stdout: '100644 1 1\tbacklog/x\n', stderr: '' }),
    },
  );
  assert.equal(result, null);
});

test('maybeDropStashAfterCollision returns null when a collision file is missing', () => {
  const dir = tempDir();
  try {
    const result = ic.maybeDropStashAfterCollision(
      { stdout: 'error: while checking file missing.txt: Already exists, no checkout\n', stderr: '', status: 1 },
      dir,
      {
        gitRunner: () => ({ status: 0, stdout: '', stderr: '' }),
      },
    );
    assert.equal(result, null);
  } finally { cleanup(dir); }
});

test('maybeDropStashAfterCollision keeps the stash unless identity and a benign collision are both proven (TASK-2862)', () => {
  const dir = tempDir();
  try {
    fs.writeFileSync(path.join(dir, 'kept.txt'), 'landed');
    const calls: string[][] = [];
    const marker = 'integrate:task-1: temporary integration checkout stash';
    const gitRunner = (args: string[]) => {
      calls.push(args);
      if (args.includes('list')) { return { status: 0, stdout: `stash@{0}\0recordedobject\0On main: ${marker}\n`, stderr: '' }; }
      if (args.includes('ls-tree')) { return { status: 0, stdout: `100644 blob ${'a'.repeat(40)}\tkept.txt\0`, stderr: '' }; }
      if (args.includes('hash-object')) { return { status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' }; }
      return { status: 0, stdout: args.includes('rev-parse') ? 'recordedobject\n' : '', stderr: '' };
    };
    const collision = { stdout: 'kept.txt already exists, no checkout', stderr: '', status: 1 };
    // Unidentified stash, and a failure with no parsed collision, both retain the stash.
    assert.equal(ic.maybeDropStashAfterCollision(collision, dir, { gitRunner }), null);
    assert.equal(ic.maybeDropStashAfterCollision({ stdout: 'nothing to restore', stderr: '', status: 1 }, dir, { gitRunner, expectedObjectId: 'recordedobject' }), null);
    // An index that cannot be scanned is not proof of a benign collision.
    assert.equal(ic.maybeDropStashAfterCollision(collision, dir, { gitRunner: () => ({ status: 128, stdout: '', stderr: 'fatal' }), expectedObjectId: 'recordedobject' }), null);
    assert.ok(!calls.some(args => args.includes('drop')), 'nothing was dropped');
    assert.deepEqual(ic.maybeDropStashAfterCollision(collision, dir, { gitRunner, expectedObjectId: 'recordedobject', marker }), { ok: true, ref: 'stash@{0}' });
  } finally { cleanup(dir); }
});

test('maybeDropStashAfterCollision keeps a stash whose object is not the recorded integration stash (TASK-2862)', () => {
  const dir = tempDir();
  try {
    const calls: string[][] = [];
    const gitRunner = (args: string[]) => {
      calls.push(args);
      return { status: 0, stdout: args.includes('rev-parse') ? 'unrelatedobject\n' : '', stderr: '' };
    };
    assert.equal(ic.maybeDropStashAfterCollision({ stdout: '', stderr: '', status: 1 }, dir, { gitRunner, expectedObjectId: 'integrationobject' }), null);
    assert.ok(!calls.some(args => args.includes('drop')), 'unrelated top stash must not be dropped');
  } finally { cleanup(dir); }
});

// F38: the workflow now hands the failed three-way retry to the recovery report;
// the report must surface the retry failure and the path it could not restore
// while keeping the original pop diagnostics.
test('reportStashPopFailure surfaces the three-way retry failure and its path (PX-0122 round 12 F38)', () => {
  const lines: string[] = [];
  const previous = setLogger({
    log: (message: unknown) => { lines.push(String(message)); },
    error: (message: unknown) => { lines.push(String(message)); },
  });
  try {
    ic.reportStashPopFailure('task-px-0122', { stdout: 'error: could not apply patch', stderr: '' }, {
      rootDir: '/fixture',
      retryResult: { stdout: '', stderr: 'An untracked stashed file did not survive the restore: locked/note.txt; the stash was retained.' },
      getUnresolvedIndexConflictsFn: () => ({ ok: true as const, files: [] }),
      gitRunner: (args) => {
        if (args.includes('stash')) { return { status: 0, stdout: '', stderr: '' }; }
        if (args.includes('symbolic-ref')) { return { status: 0, stdout: 'main\n', stderr: '' }; }
        return { status: 0, stdout: '', stderr: '' };
      },
    });
  } finally { setLogger(previous); }
  const output = lines.join('\n');
  assert.ok(output.includes('The three-way restore retry also failed'), `the report names the retry failure: ${output}`);
  assert.ok(output.includes('locked/note.txt'), `the retry failure surfaces the missing path: ${output}`);
  assert.ok(output.includes('error: could not apply patch'), `the original pop diagnostics stay intact: ${output}`);
});

test('resolveConflictsForMission reports a missing worktree', () => {
  const missing = path.join(tempDir(), 'nope');
  const result = ic.resolveConflictsForMission('task-1', 'docs', {
    resolveWorktreeFn: () => missing,
    getConflictFilesFn: () => [],
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'worktree-missing');
});

test('resolveConflictsForMission reports no conflicts when the worktree check is empty', () => {
  const dir = tempDir();
  try {
    const result = ic.resolveConflictsForMission('task-1', 'docs', {
      resolveWorktreeFn: () => dir,
      getConflictFilesFn: () => [],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.conflictFiles, []);
    assert.deepEqual(result.sharedFiles, []);
  } finally { cleanup(dir); }
});

test('resolveConflictsForMission flags shared-file conflicts requiring manual resolution', () => {
  const dir = tempDir();
  try {
    const result = ic.resolveConflictsForMission('task-1', 'docs', {
      resolveWorktreeFn: () => dir,
      getConflictFilesFn: () => ['src/app.ts', 'README.md'],
    });
    assert.equal(result.ok, false);
    assert.equal(result.error, 'shared-file-conflicts');
    assert.deepEqual(result.sharedFiles, ['src/app.ts', 'README.md']);
    assert.deepEqual(result.missionSpecificFiles, []);
  } finally { cleanup(dir); }
});

test('buildConflictResolutionPrompt targets the provided base branch', () => {
  const prompt = ic.buildConflictResolutionPrompt('task-1', 'docs', { baseBranch: 'main' });
  const text = prompt.join('\n');
  assert.match(text, /git rebase main/);
  assert.match(text, /px integrate task-1 --dry-run/);
});

test('buildConflictResolutionPrompt falls back to the primary branch when none is provided', () => {
  const prompt = ic.buildConflictResolutionPrompt('task-1', 'docs', {});
  assert.ok(prompt.join('\n').length > 0);
});
