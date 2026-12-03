import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import path from 'node:path';
import { mkdtemp } from '../../../helpers/temp-dir.js';
import { VerificationReadSnapshot } from '../../../../src/adapters/verification/verification-read-snapshot.js';
import { verificationInputSignature } from '../../../../src/adapters/git/revision-equivalence.js';
import { movementPin, completedRebaseLineage, completedRebaseLineageForCheckout, rebasedCommitInCandidate, recordCompletedFastForward, readRebaseCompletions, type RebaseCompletion } from '../../../../src/adapters/git/rebase-completion-recorder.js';

test('checkout lineage skips branch lookup until a completed rebase is recorded (TASK-2878, PX-0068.04)', t => {
  const root = '/fixture/mission';
  const branch = 'mission/repair';
  const reflog = `${root}/.git/logs/refs/heads/mission/repair`;
  const from = 'a'.repeat(40);
  const to = 'b'.repeat(40);
  const calls: string[] = [];
  let log: string | undefined;
  let rebasing = false;
  t.mock.method(fs, 'readFileSync', (target: string) => {
    if (target === reflog) return `${from} ${to} Fixture <fixture@example.invalid> 1700000000 +0000\tpx-rebase-1 (finish): refs/heads/mission/repair\n`;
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
    if (verb === 'rev-parse' && args[3] === '--absolute-git-dir') {
      assert.deepEqual(args, ['-C', root, 'rev-parse', '--absolute-git-dir']);
      return { status: 0, stdout: `${root}/.git` };
    }
    if (verb === 'rev-parse') {
      assert.deepEqual(args, ['-C', root, 'rev-parse', '--git-path', `logs/refs/heads/${branch}`]);
      return { status: 0, stdout: reflog };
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
  const movement = movementPin(`${from} ${to} Fixture <fixture@example.invalid> 1700000000 +0000\tpx-rebase-1 (finish): refs/heads/mission/repair`, 1);
  log = JSON.stringify({ from, to, branch, mappings: [], movement } satisfies RebaseCompletion);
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

const rev = (letter: string) => letter.repeat(40);
const update = (old: string, next: string, subject: string) => `${old} ${next} Fixture <fixture@example.invalid> 1700000000 +0000\t${subject}`;
/** The movement identity of the one-based reflog row `position`. */
const pinAt = (rows: readonly string[], position: number) => movementPin(rows[position - 1], position);

/** A repository whose branch reflog and completion log are real files and whose other Git answers are scripted. */
function fastForwardFixture(reflog: string[], ancestor = true) {
  const root = mkdtemp('px-fast-forward-record-');
  const state = path.join(root, '.git');
  const log = path.join(state, 'parallix', 'rebase-completions.jsonl');
  const reflogFile = path.join(state, 'logs', 'refs', 'heads', 'mission', 'x');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.mkdirSync(path.dirname(reflogFile), { recursive: true });
  fs.writeFileSync(reflogFile, reflog.map(line => `${line}\n`).join(''));
  const git = (args: string[]) => {
    if (args.includes('--absolute-git-dir')) { return { status: 0, stdout: state }; }
    if (args.includes('--git-path')) { return { status: 0, stdout: path.relative(root, reflogFile) }; }
    if (args.includes('--is-ancestor')) { return { status: ancestor ? 0 : 1, stdout: '' }; }
    return { status: 0, stdout: '' };
  };
  return { root, log, git, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('records the fast-forward its reflog action proves, framed after an unterminated record (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  const hookRecord: RebaseCompletion = { from: a, to: b, branch: 'mission/x', mappings: [[a, b]] };
  const reflog = [update(a, b, 'commit: earlier'), update(b, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${c}`)];
  const fixture = fastForwardFixture(reflog);
  try {
    fs.writeFileSync(fixture.log, JSON.stringify(hookRecord));
    assert.equal(recordCompletedFastForward(fixture.root, 'mission/x', 'px-rebase-1', fixture.git), true);
    assert.deepEqual(readRebaseCompletions(fixture.root, fixture.git), [hookRecord, { from: b, to: c, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 2) }]);
  } finally { fixture.close(); }
});

test('both endpoints come from the tagged update, even when its predecessor was pruned or deleted (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  // Only the finish update remains, then an unrelated commit on the mission replaced the older rows.
  const finish = update(b, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${c}`);
  for (const [reflog, movement] of [[[finish], 1], [[update(a, a, 'commit: unrelated'), finish], 2]] as [string[], number][]) {
    const fixture = fastForwardFixture(reflog);
    try {
      assert.equal(recordCompletedFastForward(fixture.root, 'mission/x', 'px-rebase-1', fixture.git), true);
      assert.deepEqual(readRebaseCompletions(fixture.root, fixture.git), [{ from: b, to: c, branch: 'mission/x', mappings: [], movement: pinAt(reflog, movement) }]);
    } finally { fixture.close(); }
  }
});

test('a reflog without this invocation proof, or with a rewrite, adds no edge (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  const proof = update(b, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${c}`);
  const cases: Array<[string, string[], string, boolean]> = [
    ['up to date, another process moved the branch', [update(b, c, 'merge main: Fast-forward')], 'px-rebase-1', true],
    ['another invocation action', [proof], 'px-rebase-2', true],
    ['rewrite not landing on its target', [update(b, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${a}`)], 'px-rebase-1', true],
    ['no movement', [update(c, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${c}`)], 'px-rebase-1', true],
    ['non-descendant', [proof], 'px-rebase-1', false],
    ['empty reflog', [], 'px-rebase-1', true],
  ];
  for (const [name, reflog, action, ancestor] of cases) {
    const fixture = fastForwardFixture(reflog, ancestor);
    try {
      assert.equal(recordCompletedFastForward(fixture.root, 'mission/x', action, fixture.git), false, name);
      assert.deepEqual(readRebaseCompletions(fixture.root, fixture.git), [], name);
    } finally { fixture.close(); }
  }
});

test('a later occurrence of an earlier movement is recorded in log order (PX-0087)', () => {
  const [a, b, x] = ['a', 'b', '9'].map(rev);
  const reflog = [
    update(x, a, 'commit: first'),
    update(a, b, `px-rebase-3 (finish): refs/heads/mission/x onto ${b}`),
  ];
  const fixture = fastForwardFixture(reflog);
  const records: RebaseCompletion[] = [
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 2) },
    { from: x, to: a, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 1) },
  ];
  try {
    fs.writeFileSync(fixture.log, records.map(record => `${JSON.stringify(record)}\n`).join(''));
    assert.equal(recordCompletedFastForward(fixture.root, 'mission/x', 'px-rebase-3', fixture.git), true);
    assert.equal(readRebaseCompletions(fixture.root, fixture.git).length, 3);
    const differing = (args: string[]) => args.includes('diff') ? { status: 0, stdout: 'src/a.ts\0' } : fixture.git(args);
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', x, b, differing), [{ from: x, to: a }, { from: a, to: b }]);
    // The appended record pins the same update, so it cannot claim a later one.
    assert.deepEqual(readRebaseCompletions(fixture.root, fixture.git).at(-1), { from: a, to: b, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 2) });
  } finally { fixture.close(); }
});

test('an alternate recorded step from the same revision still carries a receipt to the candidate (PX-0087)', () => {
  const root = mkdtemp('px-alternate-lineage-');
  const state = path.join(root, '.git');
  const log = path.join(state, 'parallix', 'rebase-completions.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const reflogFile = path.join(state, 'logs', 'refs', 'heads', 'mission', 'x');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.mkdirSync(path.dirname(reflogFile), { recursive: true });
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(letter => letter.repeat(40));
  const reflog = [[a, b], [a, c], [c, d]].map(([old, next]) => update(old, next, 'rebase (finish)'));
  const records: RebaseCompletion[] = [
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 1) },
    { from: a, to: c, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 2) },
    { from: c, to: d, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 3) },
  ];
  fs.writeFileSync(log, records.map(record => JSON.stringify(record)).join('\n'));
  fs.writeFileSync(reflogFile, reflog.join('\n'));
  // Different revisions differ in source, so only an exact start matches a step.
  const git = (args: string[]) => args.includes('--absolute-git-dir') ? { status: 0, stdout: state }
    : args.includes('--git-path') ? { status: 0, stdout: path.relative(root, reflogFile) }
    : args.includes('diff') ? { status: 0, stdout: 'src/a.ts\0' } : { status: 0, stdout: '' };
  try {
    assert.deepEqual(completedRebaseLineage(root, 'mission/x', a, c, git), [{ from: a, to: c }]);
    assert.deepEqual(completedRebaseLineage(root, 'mission/x', a, d, git), [{ from: a, to: c }, { from: c, to: d }]);
    assert.equal(completedRebaseLineage(root, 'mission/x', b, d, git), null);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('a stale chain of recorded fast-forwards costs bounded Git work and still refuses (PX-0087)', () => {
  const root = mkdtemp('px-stale-lineage-');
  const state = path.join(root, '.git');
  const log = path.join(state, 'parallix', 'rebase-completions.jsonl');
  fs.mkdirSync(path.dirname(log), { recursive: true });
  const revisions = Array.from({ length: 101 }, (_, index) => index.toString(16).padStart(40, '0'));
  const records: RebaseCompletion[] = revisions.slice(1).map((to, index) => ({ from: revisions[index], to, branch: 'mission/x', mappings: [] }));
  fs.writeFileSync(log, records.map(record => `${JSON.stringify(record)}\n`).join(''));
  const unrecorded = 'f'.repeat(40);
  let calls = 0;
  const git = (args: string[]) => {
    if (args.includes('--absolute-git-dir')) { return { status: 0, stdout: state }; }
    calls += 1;
    return args.includes('diff') ? { status: 0, stdout: 'src/edit.ts\0' } : { status: 0, stdout: '' };
  };
  try {
    assert.equal(completedRebaseLineage(root, 'mission/x', revisions[0], unrecorded, git), null);
    assert.ok(calls <= records.length * 6 + 40, `bounded synchronous Git reads, saw ${calls}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/**
 * A fixture whose branch reflog lists `moves` in the order Git performed them. Revisions differ in source
 * unless they belong to `equivalent` (bookkeeping-only movement); `manifestOnly` revisions also differ in a
 * release manifest, so their trees match no other revision's.
 */
type FixtureRecord = Omit<RebaseCompletion, 'movement'> & { movement?: number | string };
function lineageFixture(records: FixtureRecord[], options: { moves?: Array<[string, string]>; equivalent?: string[]; manifestOnly?: string[]; largeListing?: boolean } = {}) {
  const { moves, equivalent = [], manifestOnly = [], largeListing = false } = options;
  const root = mkdtemp('px-lineage-order-');
  const state = path.join(root, '.git');
  const reflogFile = path.join(state, 'logs', 'refs', 'heads', 'mission', 'x');
  fs.mkdirSync(path.join(state, 'parallix'), { recursive: true });
  fs.mkdirSync(path.dirname(reflogFile), { recursive: true });
  const rows = (moves ?? []).map(([old, next]) => update(old, next, 'rebase (finish)'));
  // Records name a reflog row by its one-based position here; the log stores that row's identity.
  const stored = records.map(record => {
    const position: unknown = record.movement;
    return typeof position === 'number' && Number.isInteger(position) && position >= 1 && position <= rows.length
      ? { ...record, movement: pinAt(rows, position) } : record;
  });
  fs.writeFileSync(path.join(state, 'parallix', 'rebase-completions.jsonl'), stored.map(record => `${JSON.stringify(record)}\n`).join(''));
  if (moves) { fs.writeFileSync(reflogFile, rows.join('\n')); }
  const counts = { calls: 0, diffs: 0, trees: 0 };
  const git = (args: string[], limits?: { maxBuffer?: number }) => {
    if (args.includes('--absolute-git-dir')) { return { status: 0, stdout: state }; }
    if (args.includes('--git-path')) { return { status: moves ? 0 : 1, stdout: path.relative(root, reflogFile) }; }
    counts.calls += 1;
    if (args.includes('ls-tree')) {
      counts.trees += 1;
      if (largeListing && (limits?.maxBuffer ?? 0) <= 1024 * 1024) { return { status: 1, stdout: '' }; }
      const revisionId = args[args.length - 1];
      const shared = equivalent.includes(revisionId) || manifestOnly.includes(revisionId);
      const manifest = manifestOnly.includes(revisionId) ? `100644 blob ${revisionId}\tpackage.json\0` : '';
      return { status: 0, stdout: `100644 blob 1\t${shared ? 'shared' : revisionId}.ts\0${manifest}` };
    }
    if (!args.includes('diff')) { return { status: 0, stdout: '' }; }
    counts.diffs += 1;
    const pair = args.slice(args.indexOf('-z') + 1).filter(value => /^[0-9a-f]{40}$/.test(value));
    return { status: 0, stdout: pair.every(value => equivalent.includes(value)) ? '' : 'src/edit.ts\0' };
  };
  return { root, git, counts, close: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('a late append and same-second movements still order by the branch updates (PX-0087)', () => {
  const [a, b, m, d] = ['a', 'b', 'c', 'd'].map(rev);
  // A hook finished M to D before the managed process appended A to B, though A to B happened first.
  const fixture = lineageFixture([
    { from: m, to: d, branch: 'mission/x', mappings: [], movement: 3 },
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: 1 },
  ], { moves: [[a, b], [b, m], [m, d]], equivalent: [b, m] });
  try { assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, d, fixture.git), [{ from: a, to: b }, { from: m, to: d }]); }
  finally { fixture.close(); }
});

test('an older identical movement cannot stand in for a later unrecorded one, even in the same second (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  // B to C was recorded by a hook before the mission was reset to A; the later B to C move is plain Git and unrecorded.
  const fixture = lineageFixture([
    { from: b, to: c, branch: 'mission/x', mappings: [], movement: 1 },
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: 3 },
  ], { moves: [[b, c], [c, a], [a, b], [b, c]] });
  try {
    assert.equal(completedRebaseLineage(fixture.root, 'mission/x', a, c, fixture.git), null);
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, b, fixture.git), [{ from: a, to: b }]);
  } finally { fixture.close(); }
});

test('a completion keeps its update when an older identical reflog row is removed (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  const original = [[b, c], [c, a], [a, b], [b, c]].map(([old, next]) => update(old, next, 'rebase (finish)'));
  const records: RebaseCompletion[] = [
    { from: b, to: c, branch: 'mission/x', mappings: [], movement: pinAt(original, 1) },
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: pinAt(original, 3) },
  ];
  // `git reflog delete` (or expire) removed the first B to C row, so every later row shifted up.
  const pruned = lineageFixture(records, { moves: [[c, a], [a, b], [b, c]] });
  try {
    assert.equal(completedRebaseLineage(pruned.root, 'mission/x', a, c, pruned.git), null,
      'a completion whose update is gone proves nothing');
    assert.equal(completedRebaseLineage(pruned.root, 'mission/x', a, b, pruned.git), null);
  } finally { pruned.close(); }
});

test('a row that replaced the recorded update in its slot proves nothing (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  // B to C was recorded by a managed rebase; the log was then truncated and plain Git later moved B to C in the same slot.
  const recorded = [update(a, b, 'branch: Created from a'), update(b, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${c}`)];
  const replaced = lineageFixture([{ from: b, to: c, branch: 'mission/x', mappings: [], movement: pinAt(recorded, 2) }], { moves: [[a, b], [b, c]] });
  const intact = lineageFixture([{ from: b, to: c, branch: 'mission/x', mappings: [], movement: pinAt(recorded, 2) }], { moves: [] });
  fs.writeFileSync(path.join(intact.root, '.git', 'logs', 'refs', 'heads', 'mission', 'x'), `${recorded.join('\n')}\n`);
  try {
    assert.equal(completedRebaseLineage(replaced.root, 'mission/x', b, c, replaced.git), null, 'same endpoints and slot, other row');
    assert.deepEqual(completedRebaseLineage(intact.root, 'mission/x', b, c, intact.git), [{ from: b, to: c }]);
  } finally { replaced.close(); intact.close(); }
});

test('a malformed movement pin proves no update (PX-0087)', () => {
  const [a, b] = ['a', 'b'].map(rev);
  for (const movement of [0, -1, 1.5, 2 ** 40, null, '1']) {
    const fixture = lineageFixture([{ from: a, to: b, branch: 'mission/x', mappings: [], movement } as RebaseCompletion],
      { moves: [[a, b]] });
    try {
      assert.equal(completedRebaseLineage(fixture.root, 'mission/x', a, b, fixture.git), null, `movement ${String(movement)}`);
    } finally { fixture.close(); }
  }
});

test('a completion written without a movement pin stays only while its endpoints name one update (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  const once = lineageFixture([{ from: a, to: b, branch: 'mission/x', mappings: [] }], { moves: [[a, b]] });
  const twice = lineageFixture([{ from: a, to: b, branch: 'mission/x', mappings: [] }], { moves: [[a, b], [b, c], [a, b]] });
  const doubled = lineageFixture([
    { from: a, to: b, branch: 'mission/x', mappings: [] },
    { from: a, to: b, branch: 'mission/x', mappings: [] },
  ], { moves: [[a, b]] });
  try {
    assert.deepEqual(completedRebaseLineage(once.root, 'mission/x', a, b, once.git), [{ from: a, to: b }]);
    assert.equal(completedRebaseLineage(twice.root, 'mission/x', a, b, twice.git), null, 'two updates leave no identity');
    assert.equal(completedRebaseLineage(doubled.root, 'mission/x', a, b, doubled.git), null, 'two completions leave no identity');
  } finally { once.close(); twice.close(); doubled.close(); }
});

test('alternate steps from one revision and repeated occurrences all stay available (PX-0087)', () => {
  const [a, b, c, d, x] = ['a', 'b', 'c', 'd', '9'].map(rev);
  const alternate = lineageFixture([
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: 1 },
    { from: a, to: c, branch: 'mission/x', mappings: [], movement: 3 },
    { from: c, to: d, branch: 'mission/x', mappings: [], movement: 4 },
  ], { moves: [[a, b], [b, a], [a, c], [c, d]] });
  const repeated = lineageFixture([
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: 1 },
    { from: x, to: a, branch: 'mission/x', mappings: [], movement: 3 },
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: 4 },
  ], { moves: [[a, b], [b, x], [x, a], [a, b]] });
  try {
    assert.deepEqual(completedRebaseLineage(alternate.root, 'mission/x', a, d, alternate.git), [{ from: a, to: c }, { from: c, to: d }]);
    assert.deepEqual(completedRebaseLineage(repeated.root, 'mission/x', x, b, repeated.git), [{ from: x, to: a }, { from: a, to: b }]);
  } finally { alternate.close(); repeated.close(); }
});

test('a long stale chain does one read per record, bounded in time and retained state (PX-0087)', () => {
  const count = 1000;
  const revisions = Array.from({ length: count + 1 }, (_, index) => (index + 1).toString(16).padStart(40, '0'));
  const records: FixtureRecord[] = revisions.slice(1).map((to, index) => ({ from: revisions[index], to, branch: 'mission/x', mappings: [], movement: index + 1 }));
  const fixture = lineageFixture(records, { moves: records.map(record => [record.from, record.to] as [string, string]) });
  const unrecorded = 'f'.repeat(40);
  try {
    const started = process.hrtime.bigint();
    assert.equal(completedRebaseLineage(fixture.root, 'mission/x', revisions[0], unrecorded, fixture.git), null);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(fixture.counts.calls <= count * 5 + 64, `bounded Git reads, saw ${fixture.counts.calls}`);
    assert.ok(fixture.counts.trees <= count + 4, `one digest per covered revision, saw ${fixture.counts.trees}`);
    assert.equal(fixture.counts.diffs, 0, 'exact steps need no content comparison');
    assert.ok(elapsedMs < 400, `in-process work stays linear, took ${elapsedMs} ms`);
  } finally { fixture.close(); }
});

test('an exact chain followed by unrelated starts costs work per record, not per pair (PX-0087)', () => {
  const count = 1000;
  const hex = (value: number) => (value + 1).toString(16).padStart(40, '0');
  const steps: Array<[string, string]> = [
    ...Array.from({ length: count }, (_, index) => [hex(index), hex(index + 1)] as [string, string]),
    ...Array.from({ length: count }, (_, index) => [hex(0x10000 + index), hex(0x20000 + index)] as [string, string]),
  ];
  const records: FixtureRecord[] = steps.map(([from, to], index) => ({ from, to, branch: 'mission/x', mappings: [], movement: index + 1 }));
  const fixture = lineageFixture(records, { moves: steps });
  try {
    const started = process.hrtime.bigint();
    assert.equal(completedRebaseLineage(fixture.root, 'mission/x', hex(0), 'f'.repeat(40), fixture.git), null);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(fixture.counts.diffs <= records.length, `at most one comparison per unrecorded movement, saw ${fixture.counts.diffs} diffs`);
    assert.ok(fixture.counts.calls <= records.length * 5 + 64, `bounded Git reads, saw ${fixture.counts.calls}`);
    assert.ok(fixture.counts.trees <= records.length * 2 + 4, `one tree read per revision, saw ${fixture.counts.trees}`);
    assert.ok(elapsedMs < 400, `in-process work stays linear, took ${elapsedMs} ms`);
  } finally { fixture.close(); }
});

test('a release commit on a revision the branch was reset to continues its coverage (PX-0087)', () => {
  const [a, c, b1, b2, m, d] = ['a', 'c', 'b', '8', 'e', 'd'].map(rev);
  // C is substantive; B1 and B2 differ from C only by untagged manifest edits; M is the tagged version commit on C.
  const recorded = (from: string, to: string, movement: number) => ({ from, to, branch: 'mission/x', mappings: [], movement });
  const records = (landing: number) => [recorded(a, c, 1), recorded(c, b1, 2), recorded(b1, b2, 3), recorded(m, d, landing)];
  const options = { equivalent: [c, m], manifestOnly: [b1, b2, m] };
  const fixture = lineageFixture(records(6), { ...options, moves: [[a, c], [c, b1], [b1, b2], [b2, c], [c, m], [m, d]] });
  const stacked = lineageFixture(records(5), { ...options, moves: [[a, c], [c, b1], [b1, b2], [b2, m], [m, d]] });
  try {
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, d, fixture.git), [{ from: a, to: c }, { from: m, to: d }]);
    assert.equal(completedRebaseLineage(stacked.root, 'mission/x', a, d, stacked.git), null, 'M on top of B2 repeats no covered revision');
  } finally { fixture.close(); stacked.close(); }
});

test('completions written before pins existed are matched to the log in one pass (PX-0087)', () => {
  const count = 5000;
  const hex = (value: number) => (value + 1).toString(16).padStart(40, '0');
  const steps = Array.from({ length: count }, (_, index) => [hex(index), hex(index + 1)] as [string, string]);
  const fixture = lineageFixture(steps.map(([from, to]) => ({ from, to, branch: 'mission/x', mappings: [] })), { moves: steps });
  try {
    const started = process.hrtime.bigint();
    assert.equal(completedRebaseLineage(fixture.root, 'mission/x', hex(0), 'f'.repeat(40), fixture.git), null);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(elapsedMs < 250, `endpoint rows are indexed once, took ${elapsedMs} ms`);
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', hex(0), hex(3), fixture.git), steps.slice(0, 3).map(([from, to]) => ({ from, to })));
  } finally { fixture.close(); }
});

test('a lineage counts only the steps after the review-pinned waypoint (PX-0087)', () => {
  const [a, w, c, x] = ['a', 'b', 'c', '9'].map(rev);
  const steps: Array<[string, string]> = [[a, w], [w, c], [a, x], [x, c]];
  const records = steps.map(([from, to], index) => ({ from, to, branch: 'mission/x', mappings: [], movement: index + 1 }));
  const fixture = lineageFixture(records.slice(0, 2), { moves: steps.slice(0, 2) });
  const bypass = lineageFixture(records.slice(2).map((record, index) => ({ ...record, movement: index + 1 })), { moves: steps.slice(2) });
  const left = lineageFixture(records, { moves: steps });
  try {
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, c, fixture.git, w), [{ from: a, to: w }, { from: w, to: c }],
      'coverage crosses the waypoint, then reaches the candidate');
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, w, fixture.git, w), [{ from: a, to: w }], 'the waypoint itself is a candidate');
    assert.equal(completedRebaseLineage(bypass.root, 'mission/x', a, c, bypass.git, w), null, 'a chain that never reaches the waypoint is refused');
    assert.equal(completedRebaseLineage(left.root, 'mission/x', a, c, left.git, w), null, 'the latest arrival at C did not pass the waypoint');
  } finally { fixture.close(); bypass.close(); left.close(); }
});

test('an unrecorded return to a destination voids the completion that reached it earlier (PX-0087)', () => {
  const [a, b] = ['a', 'b'].map(rev);
  const record = { from: a, to: b, branch: 'mission/x', mappings: [], movement: 1 };
  const reset = lineageFixture([record], { moves: [[a, b], [b, a]] });
  // The same A to B movement again, through plain Git this time.
  const repeated = lineageFixture([record], { moves: [[a, b], [b, a], [a, b]] });
  const recordedAgain = lineageFixture([record, { ...record, movement: 3 }], { moves: [[a, b], [b, a], [a, b]] });
  try {
    assert.deepEqual(completedRebaseLineage(reset.root, 'mission/x', a, b, reset.git), [{ from: a, to: b }]);
    assert.equal(completedRebaseLineage(repeated.root, 'mission/x', a, b, repeated.git), null, 'the branch stands at B through an unrecorded move');
    assert.deepEqual(completedRebaseLineage(recordedAgain.root, 'mission/x', a, b, recordedAgain.git), [{ from: a, to: b }]);
  } finally { reset.close(); repeated.close(); recordedAgain.close(); }
});

test('a rewind to a covered tip discards a later completion on the path it left (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  const records = [
    { from: a, to: b, branch: 'mission/x', mappings: [], movement: 1 },
    { from: b, to: c, branch: 'mission/x', mappings: [], movement: 2 },
  ];
  const fixture = lineageFixture(records, { moves: [[a, b], [b, c], [c, b], [b, c]] });
  try {
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, b, fixture.git), [{ from: a, to: b }]);
    assert.equal(completedRebaseLineage(fixture.root, 'mission/x', a, c, fixture.git), null);
  } finally { fixture.close(); }
});

test('a Backlog-only sibling is found behind later tips that share its content digest (PX-0087)', () => {
  const [a, b, p, q, x, d] = ['a', 'b', '1', '2', '9', 'd'].map(rev);
  const steps: Array<[string, string]> = [[a, b], [b, p], [p, q], [x, d]];
  const records = steps.map(([from, to], index) => ({ from, to, branch: 'mission/x', mappings: [], movement: index + 1 }));
  // P and Q differ from B in an untagged manifest edit; X differs from B only in a Backlog record.
  const moves: Array<[string, string]> = [...steps.slice(0, 3), [q, x], [x, d]];
  const fixture = lineageFixture([...records.slice(0, 3), { ...records[3], movement: 5 }],
    { moves, equivalent: [b, x], manifestOnly: [p, q], largeListing: true });
  const gap = lineageFixture(records, { moves: steps, equivalent: [b, x], manifestOnly: [p, q] });
  try {
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, d, fixture.git), [{ from: a, to: b }, { from: x, to: d }]);
    assert.equal(fixture.counts.diffs, 2, 'one movement check and one lookup even when the listing is large');
    assert.equal(completedRebaseLineage(gap.root, 'mission/x', a, d, gap.git), null, 'a missing row cannot supply continuity');
  } finally { fixture.close(); gap.close(); }
});

test('a release bridge onto the candidate continues from the covered branch occurrence (PX-0087)', () => {
  const [a, b, m] = ['a', 'b', 'e'].map(rev);
  const records = [{ from: a, to: b, branch: 'mission/x', mappings: [], movement: 1 }];
  const options = { equivalent: [b, m], manifestOnly: [m] };
  const committed = lineageFixture(records, { ...options, moves: [[a, b], [b, m]] });
  // Back to A, then plain Git straight to M.
  const replayed = lineageFixture(records, { ...options, moves: [[a, b], [b, m], [m, a], [a, m]] });
  try {
    assert.deepEqual(completedRebaseLineage(committed.root, 'mission/x', a, m, committed.git), [{ from: a, to: b }]);
    assert.equal(completedRebaseLineage(replayed.root, 'mission/x', a, m, replayed.git), null, 'the branch did not reach M from the recorded tip');
  } finally { committed.close(); replayed.close(); }
});

test('without a branch reflog, hook-written rewrites stand and fast-forward edges do not (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  const fixture = fastForwardFixture([]);
  fs.rmSync(path.join(fixture.root, '.git', 'logs', 'refs', 'heads', 'mission', 'x'));
  const hooked: RebaseCompletion = { from: a, to: b, branch: 'mission/x', mappings: [[a, b]] };
  try {
    assert.equal(recordCompletedFastForward(fixture.root, 'mission/x', 'px-rebase-1', fixture.git), false);
    fs.writeFileSync(fixture.log, [hooked, { from: b, to: c, branch: 'mission/x', mappings: [] }].map(record => `${JSON.stringify(record)}\n`).join(''));
    const differing = (args: string[]) => args.includes('diff') ? { status: 0, stdout: 'src/a.ts\0' } : fixture.git(args);
    assert.deepEqual(completedRebaseLineage(fixture.root, 'mission/x', a, b, differing), [{ from: a, to: b }]);
    assert.equal(completedRebaseLineage(fixture.root, 'mission/x', b, c, differing), null);
  } finally { fixture.close(); }
});

test('appending a completion never reads the whole log back (PX-0087)', t => {
  const [b, c] = ['b', 'c'].map(rev);
  const fixture = fastForwardFixture([update(b, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${c}`)]);
  const read = fs.readFileSync;
  try {
    fs.writeFileSync(fixture.log, 'torn');
    const reads: unknown[] = [];
    t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof read>) => { reads.push(args[0]); return read(...args); });
    assert.equal(recordCompletedFastForward(fixture.root, 'mission/x', 'px-rebase-1', fixture.git), true);
    assert.ok(!reads.includes(fixture.log), 'framing looks at the last byte only');
    t.mock.restoreAll();
    assert.match(read(fixture.log, 'utf8'), /^torn\n\{.*\}\n$/);
  } finally { fixture.close(); }
});

test('repeated endpoints and look-alike trees cost linear in-process work (PX-0087)', () => {
  const [a, b] = ['a', 'b'].map(rev);
  const moves = Array.from({ length: 2000 }, (_, index) => (index % 2 ? [b, a] : [a, b]) as [string, string]);
  const repeated = lineageFixture(moves.flatMap(([from, to], index) => (index % 2 ? [] : [{ from, to, branch: 'mission/x', mappings: [], movement: index + 1 }])), { moves });
  const hex = (value: number) => (value + 1).toString(16).padStart(40, '0');
  const steps: Array<[string, string]> = [
    ...Array.from({ length: 500 }, (_, index) => [hex(index), hex(index + 1)] as [string, string]),
    ...Array.from({ length: 500 }, (_, index) => [hex(0x10000 + index), hex(0x20000 + index)] as [string, string]),
  ];
  const shared = lineageFixture(steps.map(([from, to], index) => ({ from, to, branch: 'mission/x', mappings: [], movement: index + 1 })),
    { moves: steps, manifestOnly: steps.flat() });
  try {
    const started = process.hrtime.bigint();
    assert.deepEqual(completedRebaseLineage(repeated.root, 'mission/x', a, b, repeated.git), [{ from: a, to: b }]);
    assert.equal(completedRebaseLineage(shared.root, 'mission/x', hex(0), 'f'.repeat(40), shared.git), null);
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(shared.counts.diffs <= 2 * steps.length, `no coverage scan per unrelated start, saw ${shared.counts.diffs} diffs`);
    assert.ok(elapsedMs < 400, `in-process work stays linear, took ${elapsedMs} ms`);
    assert.equal(completedRebaseLineage(shared.root, 'mission/x', hex(0), hex(500), shared.git)?.length, 500, 'a long accepted path is rebuilt in order');
  } finally { repeated.close(); shared.close(); }
});

test('a torn final record hides no completed one, before or after the next append (PX-0087)', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(rev);
  const reflog = [update(a, b, 'rebase (finish)'), update(b, c, `px-rebase-1 (finish): refs/heads/mission/x onto ${c}`)];
  const fixture = fastForwardFixture(reflog);
  const hookRecord: RebaseCompletion = { from: a, to: b, branch: 'mission/x', mappings: [[a, b]] };
  try {
    fs.writeFileSync(fixture.log, `${JSON.stringify(hookRecord)}\n{"from":"${b}","to":`);
    assert.deepEqual(readRebaseCompletions(fixture.root, fixture.git), [hookRecord], 'the incomplete movement attests nothing');
    assert.equal(recordCompletedFastForward(fixture.root, 'mission/x', 'px-rebase-1', fixture.git), true);
    assert.deepEqual(readRebaseCompletions(fixture.root, fixture.git),
      [hookRecord, { from: b, to: c, branch: 'mission/x', mappings: [], movement: pinAt(reflog, 2) }]);
  } finally { fixture.close(); }
});

test('a read snapshot passes whole-tree listings through instead of retaining one per revision (PX-0087)', () => {
  const calls: string[] = [];
  const snapshot = new VerificationReadSnapshot(args => { calls.push(args[2]); return { status: 0, stdout: '100644 blob 1\tsrc/a.ts\0', stderr: '' }; });
  const first = verificationInputSignature('/fixture', rev('a'), snapshot.git);
  assert.deepEqual(verificationInputSignature('/fixture', rev('a'), snapshot.git), first);
  snapshot.git(['-C', '/fixture', 'rev-parse', 'HEAD']);
  snapshot.git(['-C', '/fixture', 'rev-parse', 'HEAD']);
  assert.deepEqual(calls, ['ls-tree', 'ls-tree', 'rev-parse'], 'only the large listing is read again');
});
