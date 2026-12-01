import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { completedRebaseLineageForCheckout, rebasedCommitInCandidate, type RebaseCompletion } from '../../../../src/adapters/git/rebase-completion-recorder.js';

test('checkout lineage skips branch lookup until a completed rebase is recorded (TASK-2878, PX-0068.04)', t => {
  const root = '/fixture/mission';
  const branch = 'mission/repair';
  const from = 'a'.repeat(40);
  const to = 'b'.repeat(40);
  const calls: string[] = [];
  let log: string | undefined;
  let rebasing = false;
  t.mock.method(fs, 'readFileSync', (target: string) => {
    assert.equal(target, `${root}/.git/parallix/rebase-completions.jsonl`);
    if (log === undefined) {
      throw Object.assign(new Error('Missing fixture completion log'), { code: 'ENOENT' });
    }
    return log;
  });
  t.mock.method(fs, 'existsSync', (target: string) => rebasing && target === `${root}/.git/rebase-apply`);
  const git = (args: string[]) => {
    const [, checkout, verb] = args;
    assert.equal(checkout, root);
    calls.push(verb);
    if (verb === 'rev-parse') {
      assert.deepEqual(args, ['-C', root, 'rev-parse', '--absolute-git-dir']);
      return { status: 0, stdout: `${root}/.git` };
    }
    if (verb === 'symbolic-ref') { return { status: 0, stdout: branch }; }
    assert.equal(verb, 'rev-list');
    return { status: 0, stdout: '' };
  };

  assert.equal(completedRebaseLineageForCheckout(root, from, to, git), null);
  assert.deepEqual(calls, ['rev-parse']);
  log = '';
  assert.equal(completedRebaseLineageForCheckout(root, from, to, git), null);
  assert.deepEqual(calls, ['rev-parse', 'rev-parse']);
  log = JSON.stringify({ from, to, branch, mappings: [] } satisfies RebaseCompletion);
  assert.deepEqual(completedRebaseLineageForCheckout(root, from, to, git, { sourceBranch: branch }), [{ from, to }]);
  assert.equal(completedRebaseLineageForCheckout(root, from, to, git, { sourceBranch: 'mission/other' }), null);
  rebasing = true;
  assert.equal(completedRebaseLineageForCheckout(root, from, to, git, { sourceBranch: branch }), null);
});

test('locates the rewritten repair beneath a later candidate commit (TASK-2880)', t => {
  const root = '/fixture/mission';
  const branch = 'mission/repair';
  const original = 'a'.repeat(40);
  const originalTip = 'b'.repeat(40);
  const mapped = 'c'.repeat(40);
  const mappedTip = 'd'.repeat(40);
  const candidate = 'e'.repeat(40);
  const foreign = 'f'.repeat(40);
  let rebasing = false;
  const records: RebaseCompletion[] = [
    { branch: 'mission/other', from: originalTip, to: foreign, mappings: [[original, foreign]] },
    { branch, from: originalTip, to: mappedTip, mappings: [[original, mapped]] },
  ];
  t.mock.method(fs, 'existsSync', (target: string) => rebasing && target === `${root}/.git/rebase-merge`);
  t.mock.method(fs, 'readFileSync', (target: string) => {
    assert.equal(target, `${root}/.git/parallix/rebase-completions.jsonl`);
    return records.map(record => JSON.stringify(record)).join('\n');
  });
  const ancestry = new Map([
    [original, [originalTip]],
    [mapped, [mapped, mappedTip, candidate]],
    [foreign, [foreign, candidate]],
  ]);
  const git = (args: string[]) => {
    const [, checkout, verb, , from, to] = args;
    assert.equal(checkout, root);
    if (verb === 'symbolic-ref') { return { status: 0, stdout: branch }; }
    if (verb === 'rev-parse') { return { status: 0, stdout: `${root}/.git` }; }
    assert.equal(verb, 'merge-base');
    return { status: ancestry.get(from)?.includes(to) ? 0 : 1, stdout: '' };
  };
  assert.equal(rebasedCommitInCandidate(root, original, candidate, git), mapped);
  assert.equal(rebasedCommitInCandidate(root, original, mapped, git), mapped);
  assert.equal(rebasedCommitInCandidate(root, original, foreign, git), null);
  rebasing = true;
  assert.equal(rebasedCommitInCandidate(root, original, candidate, git), null);
});
