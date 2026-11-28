// TASK-2620 AC11: an approval of revision A covers A plus recognised Parallix
// bookkeeping commits only. Real Git, so this is an integration-ci test.
import { after, before, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { createGitChangeIdentity } from '../../../src/adapters/git/change-identity.js';
import { missionApprovalCoverage } from '../../../src/application/approval-coverage.js';
import { bookkeepingCommitMessage } from '../../../src/domain/approval-coverage.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, startReview } from '../../../src/domain/review.js';
import { seedGit } from '../../fixtures/git-repository.js';
import { mkdtemp } from '../../helpers/temp-dir.js';

const branch = 'mission/task-2620';

function git(root: string, ...args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

// Copy the immutable starting repository. Each case owns the only writable
// checkout it uses, including its Git refs, index and rebase state.
let template: string;
let approved: string;
before(() => {
  template = mkdtemp('approval-bookkeeping-template-');
  fs.writeFileSync(path.join(template, 'feature.ts'), 'export const v = 1;\n');
  seedGit(template, [
    ['init', '-q', '-b', 'main'],
    ['config', 'user.email', 'test@example.invalid'],
    ['config', 'user.name', 'Test'],
    ['config', 'commit.gpgsign', 'false'],
    ['add', '.'],
    ['commit', '-qm', 'base'],
    ['checkout', '-qb', branch],
  ]);
  fs.writeFileSync(path.join(template, 'feature.ts'), 'export const v = 2;\n');
  approved = seedGit(template, [['commit', '-qam', 'mission change'], ['rev-parse', 'HEAD']]);
});
after(() => { if (template) fs.rmSync(template, { recursive: true, force: true }); });

function approvedBranch(t: TestContext): { root: string; approved: string } {
  const root = mkdtemp('approval-bookkeeping-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(template, root, { recursive: true });
  return { root, approved };
}

function approval(revision: string) {
  return applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: branch, targetBranch: 'main' }, revision: changeRevision(revision) },
    agentFamily('codex'), agentFamily('custom'), '2026-09-30T00:00:00Z',
    ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('codex')], strategy: 'random' }),
  ), { type: 'approve', revision: changeRevision(revision), decidedAt: '2026-09-30T00:01:00Z', comment: null, source: { kind: 'local' } });
}

test('an approval of A covers A plus a recognised pre-commit-hook bookkeeping commit', t => {
  const { root, approved } = approvedBranch(t);
  // The integrate pre-commit hook reformats code: a real diff, but Parallix bookkeeping.
  fs.writeFileSync(path.join(root, 'feature.ts'), 'export const v = 2; // formatted\n');
  git(root, 'commit', '-qam', bookkeepingCommitMessage('chore(task-2620): integrate pre-commit hook', 'pre-commit-hook'));
  assert.equal(missionApprovalCoverage(approval(approved), createGitChangeIdentity(root))?.kind, 'covers');
});

test('an unrecognised commit after A makes the approval stale, even after bookkeeping', t => {
  const { root, approved } = approvedBranch(t);
  fs.writeFileSync(path.join(root, 'feature.ts'), 'export const v = 2; // formatted\n');
  git(root, 'commit', '-qam', bookkeepingCommitMessage('chore(task-2620): integrate pre-commit hook', 'pre-commit-hook'));
  fs.writeFileSync(path.join(root, 'feature.ts'), 'export const v = 3;\n');
  git(root, 'commit', '-qam', 'repair');
  assert.equal(missionApprovalCoverage(approval(approved), createGitChangeIdentity(root))?.kind, 'stale');
});

test('an unknown bookkeeping kind is not whitelisted', t => {
  const { root, approved } = approvedBranch(t);
  fs.writeFileSync(path.join(root, 'feature.ts'), 'export const v = 4;\n');
  git(root, 'commit', '-qam', 'sneaky\n\nParallix-Bookkeeping: anything');
  assert.equal(missionApprovalCoverage(approval(approved), createGitChangeIdentity(root))?.kind, 'stale');
});

function equivalentRebase(t: TestContext, order: 'before' | 'after') {
  const { root, approved } = approvedBranch(t);
  const bookkeeping = () => {
    fs.writeFileSync(path.join(root, 'feature.ts'), 'export const v = 2; // formatted by hook\n');
    return ['commit', '-qam', bookkeepingCommitMessage('integration hook', 'pre-commit-hook')];
  };
  fs.writeFileSync(path.join(root, 'unrelated.txt'), 'advance main\n');
  seedGit(root, [
    ...(order === 'before' ? [bookkeeping()] : []),
    ['checkout', '-q', 'main'],
    ['add', 'unrelated.txt'],
    ['commit', '-qm', 'unrelated main change'],
    ['rebase', '-q', 'main', branch],
  ]);
  fs.mkdirSync(path.join(root, 'backlog'));
  fs.writeFileSync(path.join(root, 'backlog', 'task.md'), 'status: integration\n');
  seedGit(root, [
    ...(order === 'after' ? [bookkeeping()] : []),
    ['add', 'backlog'],
    ['commit', '-qm', 'legacy backlog transition'],
  ]);
  return { root, review: approval(approved) };
}

for (const order of ['before', 'after'] as const) {
  test(`tagged bookkeeping ${order} an equivalent rebase preserves approval`, t => {
    const { root, review } = equivalentRebase(t, order);
    assert.equal(missionApprovalCoverage(review, createGitChangeIdentity(root))?.kind, 'covers');
  });

  test(`tagged bookkeeping ${order} a rebase cannot hide a later unreviewed change`, t => {
    const { root, review } = equivalentRebase(t, order);
    fs.writeFileSync(path.join(root, 'unrelated.txt'), 'unreviewed patch\n');
    fs.writeFileSync(path.join(root, 'feature.ts'), 'export const v = 2; // reformatted by hook\n');
    seedGit(root, [
      ['commit', '-qm', 'unreviewed change', '--', 'unrelated.txt'],
      ['commit', '-qam', bookkeepingCommitMessage('integration hook', 'pre-commit-hook')],
    ]);
    assert.equal(missionApprovalCoverage(review, createGitChangeIdentity(root))?.kind, 'stale');
  });
}

test('repeated change-identity reads spawn no git for immutable commit answers and track a moved branch head per read (TASK-2681)', t => {
  const { root, approved } = approvedBranch(t);
  const calls: string[][] = [];
  const countingGit = (args: string[], options?: Record<string, unknown>) => {
    calls.push(args.slice(2));
    return spawnSync('git', args, { encoding: 'utf8', ...options }) as { status: number | null; stdout: string };
  };
  const identity = createGitChangeIdentity(root, countingGit, { snapshotBranchHeads: true });
  assert.ok(identity.onlyBookkeepingSince);
  const first = identity.changeIdentity(approved, 'main');
  assert.ok(first);
  assert.equal(identity.onlyBookkeepingSince(approved, approved), true);
  identity.beginRead();
  assert.equal(identity.branchHead(branch), approved);
  const spawnedAfterFirstRead = calls.length;

  identity.beginRead();
  assert.equal(identity.changeIdentity(approved, 'main'), first);
  assert.equal(identity.onlyBookkeepingSince(approved, approved), true);
  assert.equal(identity.branchHead(branch), approved);
  const secondRead = calls.slice(spawnedAfterFirstRead).map((args) => args[0]);
  assert.deepEqual(secondRead, ['for-each-ref'], 'only the one branch-head listing is read again');

  fs.writeFileSync(path.join(root, 'feature.ts'), 'export const v = 3;\n');
  git(root, 'commit', '-qam', 'later change');
  const moved = git(root, 'rev-parse', 'HEAD');
  assert.equal(identity.branchHead(branch), approved, 'a read keeps answering from its own snapshot');
  identity.beginRead();
  assert.equal(identity.branchHead(branch), moved, 'the next read sees the moved head');
  assert.notEqual(identity.changeIdentity(moved, 'main'), first, 'a different change is a different identity');
});

test('policy history can identify a change whose historical diff exceeds the default Git capture (PX-0077)', () => {
  const revision = 'a'.repeat(40), base = 'b'.repeat(40);
  const largeDiff = `diff --git a/large b/large\n${'x'.repeat(3 * 1024 * 1024)}`;
  const gitWithBoundedCapture = (args: string[], options: Record<string, unknown> = {}) => {
    const command = args[2];
    if (command === 'rev-parse') { return { status: 0, stdout: `${revision}\n` }; }
    if (command === 'merge-base') { return { status: 0, stdout: `${base}\n` }; }
    if (command === 'diff') {
      assert.ok(Number(options.maxBuffer) > Buffer.byteLength(largeDiff),
        'the identity owner must explicitly admit the complete historical diff');
      return { status: 0, stdout: largeDiff };
    }
    if (command === 'patch-id') {
      assert.equal(options.input, `${largeDiff}\n`);
      return { status: 0, stdout: `${'c'.repeat(40)} ${revision}\n` };
    }
    return assert.fail(`unexpected git command ${command}`);
  };

  assert.equal(createGitChangeIdentity('/fixture', gitWithBoundedCapture).changeIdentity(revision, 'main'), 'c'.repeat(40));
});
