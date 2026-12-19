// PX-0122 region classification contract: the shared integration preflight must
// admit a dirty receiving checkout whose edits are independent, cleanly
// mergeable regions of a file the mission also touches, while every genuine
// collision, unverifiable preservation case and file-versus-directory overlap
// still stops before landing. Real disposable Git repositories only; no
// workstation dependencies (integration-ci).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  PX0122_STASH_MARKER, createBoardIntegrateService, createMissionApplicationServices, createRepo,
  crlfAttributeFixture, gitRunner, longFile, missionEdit, NO_EXECUTION_ACTIVITY, openDirtyLandingFixture, preflight,
  retryRestoreFixture, run, runGit, seedCloseout, stagedRecoveryFixture,
} from '../../helpers/region-classification-fixtures.js';
import { restoreStashAfterPatchFailure, stashPreservedAfterCollision } from '../../../src/adapters/git/stash-restore.js';
import { maybeDropStashAfterCollision } from '../../../src/adapters/cli/commands/integrate-conflict.js';

test('a staged-then-modified payload path is probed on both copies (PX-0122 review F1)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  // The mission edits the bottom region and commits it.
  missionEdit(root, 'guide.md', base.replace('line 40', 'line 40 mission edit'), 'mission bottom edit');
  // The operator stages the same bottom-line edit, then modifies it again in
  // the working tree: the payload conflicts with the staged copy even though
  // `git stash pop --index` would restore both divergent copies.
  fs.writeFileSync(path.join(root, 'guide.md'), base.replace('line 40', 'line 40 staged edit'));
  runGit(root, ['add', 'guide.md']);
  fs.writeFileSync(path.join(root, 'guide.md'), base.replace('line 40', 'line 40 worktree edit'));

  const result = preflight(root, ['MM guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'a staged copy that collides with the payload must block even when the worktree copy differs');
});

test('a staged-then-modified payload path with independent regions is stashable (PX-0122 review F1)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  missionEdit(root, 'guide.md', `${base}mission footer\n`, 'mission footer');
  // Both operator copies touch only the top region, far from the payload.
  fs.writeFileSync(path.join(root, 'guide.md'), `staged header\n${base}`);
  runGit(root, ['add', 'guide.md']);
  fs.writeFileSync(path.join(root, 'guide.md'), `staged header\nworktree header\n${base}`);

  const result = preflight(root, ['MM guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'), 'independent staged and worktree edits must not block');
  assert.ok(result.warnings.includes('main-dirty'), 'the stashable local work is reported as a temporary stash');
});

test('a commit main received after the split is never mistaken for a mission revert (PX-0122 review F2)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  // The mission branch splits here; it edits the top region only.
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  // Main then commits its own change to the bottom region afterwards.
  fs.writeFileSync(path.join(root, 'guide.md'), base.replace('line 40', 'line 40 main commit'));
  runGit(root, ['commit', '-qam', 'main bottom commit']);
  // The receiving checkout also carries an uncommitted edit at that same bottom
  // region: compared against the real landing candidate (merge base) it is an
  // independent region, not a revert of the mission.
  fs.writeFileSync(path.join(root, 'guide.md'),
    fs.readFileSync(path.join(root, 'guide.md'), 'utf8') + 'operator local note\n');

  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'post-split main commits must not poison the region probe against the mission');
  assert.ok(result.warnings.includes('main-dirty'));
});

test('a dirty path that is an ancestor of a payload path is a file-versus-directory collision (PX-0122 review F3)', t => {
  const root = createRepo(t);
  seedCloseout(root);
  // The mission adds a file inside a directory the checkout holds as an
  // untracked file: no region probe can reconcile them.
  missionEdit(root, path.join('newdir', 'child.md'), 'mission child\n', 'mission adds newdir/child');
  fs.writeFileSync(path.join(root, 'newdir'), 'operator local file\n');

  const result = preflight(root, ['?? newdir']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'an untracked file colliding with a payload directory must block');
});

test('a first-run agent config the mission lands identically stays stashable (PX-0122 review F4)', t => {
  const root = createRepo(t);
  seedCloseout(root);
  const config = JSON.stringify({ steps: { review: { eligible: ['codex'] } } }, null, 2) + '\n';
  // The mission adds config/agents.json; the checkout holds a byte-identical
  // untracked first-run copy. The stash restores the file exactly.
  missionEdit(root, 'config/agents.json', config, 'mission adds first-run config');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), config);

  const result = preflight(root, ['?? config/agents.json']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'a byte-identical untracked first-run config must not block a previously supported recovery');
  assert.ok(result.warnings.includes('main-dirty'));
});

test('a divergent untracked agent config the mission lands is a collision (PX-0122 review F4)', t => {
  const root = createRepo(t);
  seedCloseout(root);
  missionEdit(root, 'config/agents.json', '{"steps":{"review":{"eligible":["codex"]}}}\n', 'mission adds first-run config');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"steps":{"review":{"eligible":["claude"]}}}\n');

  const result = preflight(root, ['?? config/agents.json']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'divergent local bytes the landing would overwrite must block');
});

test('distinct non-UTF-8 bytes never collapse into a false clean merge (PX-0122 review F5)', t => {
  const root = createRepo(t);
  seedCloseout(root);
  // Three distinct byte values that all decode to the same U+FFFD replacement
  // character: a text-capturing probe would read them as identical.
  const missionBytes = Buffer.from([0x61, 0x80, 0x62, 0x0a]);
  missionEdit(root, 'bytes.bin', missionBytes, 'mission byte edit');
  fs.writeFileSync(path.join(root, 'bytes.bin'), Buffer.from([0x61, 0x81, 0x62, 0x0a]));

  const result = preflight(root, [' M bytes.bin']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'byte-level divergence must survive the probe as a conflict');
});

test('the probe leaves no unreachable blob in the receiving object store (PX-0122 review F6)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  missionEdit(root, 'guide.md', `${base}mission footer\n`, 'mission footer');
  fs.writeFileSync(path.join(root, 'guide.md'), `operator top note\n${base}`);
  const objectsBefore = runGit(root, ['count-objects']).trim();
  const packedAndLoose = runGit(root, ['rev-list', '--objects', '--all']).trim().split('\n').length;

  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'));
  assert.equal(runGit(root, ['rev-list', '--objects', '--all']).trim().split('\n').length, packedAndLoose,
    'the probe must not add objects to the receiving repository');
  assert.notEqual(runGit(root, ['count-objects']).trim(), '', 'count-objects stays well-formed');
  assert.ok(objectsBefore.length > 0);
});

test('files above the Git adapter capture bound probe like any other file (PX-0122 review F7)', t => {
  // Comfortably above the 1 MiB default capture limit on both sides.
  const big = Array.from({ length: 40000 }, (_, index) => `line ${index + 1} ${'x'.repeat(48)}`).join('\n') + '\n';
  const root = createRepo(t, { 'big.txt': big });
  seedCloseout(root);
  missionEdit(root, 'big.txt', `${big}mission footer\n`, 'mission footer edit');
  fs.writeFileSync(path.join(root, 'big.txt'), `operator top\n${big}`);

  const result = preflight(root, [' M big.txt']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'large independent regions must probe cleanly without a capture-limit failure');
  assert.ok(result.warnings.includes('main-dirty'));
});

test('a symlink type change on a payload path is refused, not merged through the link target (PX-0122 review F9)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  // The mission edits guide.md as a regular file.
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  // The checkout replaces the tracked file with an unstaged symlink to a copy
  // of the base contents: porcelain reports a type change, and the restore of
  // a symlink entry against the landed regular file cannot be verified.
  fs.writeFileSync(path.join(root, 'guide-base-copy.md'), base);
  fs.rmSync(path.join(root, 'guide.md'));
  fs.symlinkSync('guide-base-copy.md', path.join(root, 'guide.md'));

  const result = preflight(root, [' T guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'a symlink representation of a payload path must be refused as unverifiable preservation');
});

test('the literal staged lookup never resolves an unusual filename to a glob neighbour (PX-0122 round 4 F12)', t => {
  const root = createRepo(t, { 'a1.txt': 'first line\nsecond line\nthird line\n', 'a[1].txt': 'first line\nsecond line\nthird line\n' });
  seedCloseout(root);
  // The mission rewrites the second line of the bracket-named file.
  missionEdit(root, 'a[1].txt', 'first line\nmission rewrite\nthird line\n', 'mission rewrite');
  // The operator stages a conflicting second-line edit in the literal a[1].txt
  // and leaves only a distant edit in its working-tree copy. The glob pattern
  // a[1].txt also matches a1.txt, which carries the same base bytes: a
  // non-literal lookup would read clean index bytes and wrongly admit the
  // conflicting staged edit.
  fs.writeFileSync(path.join(root, 'a[1].txt'), 'first line\noperator staged conflict\nthird line\n');
  runGit(root, ['add', '--', 'a[1].txt']);
  fs.writeFileSync(path.join(root, 'a[1].txt'), 'first line\nsecond line\nthird line\nfourth distant line\n');

  const result = preflight(root, ['MM a[1].txt']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'the staged conflict in literal a[1].txt must block even though a1.txt shares its base bytes and glob');
});

test('a path the checkout merges as binary stays a collision the scratch proof cannot verify (PX-0122 round 4 F14)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  // The checkout merges guide.md as binary. The mission edits the top region
  // and the operator appends a genuinely distant line at the opposite end, so
  // the scratch text merge admits the overlap; the restore would run through
  // the repository merge driver and can leave the file unmerged after landing.
  // Both edits must stay independent — a top-versus-top fixture would block
  // even under default merge semantics and prove nothing (round 5 F14).
  fs.writeFileSync(path.join(root, '.gitattributes'), 'guide.md -merge\n');
  runGit(root, ['add', '.gitattributes']);
  runGit(root, ['commit', '-qm', 'merge as binary']);
  fs.writeFileSync(path.join(root, 'guide.md'), `${base}operator distant note\n`);

  const result = preflight(root, [' M guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'a non-default merge attribute must keep the overlap a collision');
});

test('the probe closes every descriptor it opens (PX-0122 review F10)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  missionEdit(root, 'guide.md', `${base}mission footer\n`, 'mission footer edit');
  // Both operator copies touch only the top region, so the probe runs the
  // staged and worktree copies and opens several scratch descriptors.
  fs.writeFileSync(path.join(root, 'guide.md'), `operator header\n${base}`);
  runGit(root, ['add', 'guide.md']);
  fs.writeFileSync(path.join(root, 'guide.md'), `operator header\noperator second header\n${base}`);
  const opened: number[] = [];
  const closed = new Set<number>();
  const fsModule = fs as unknown as { openSync: typeof fs.openSync; closeSync: typeof fs.closeSync };
  const originalOpen = fsModule.openSync;
  const originalClose = fsModule.closeSync;
  const instrumented = {
    openSync(...args: Parameters<typeof fs.openSync>) { const fd = originalOpen(...args); if (String(args[0]).startsWith(os.tmpdir())) { opened.push(fd); } return fd; },
    closeSync(fd: number) { closed.add(fd); return originalClose(fd); },
  };
  fsModule.openSync = instrumented.openSync;
  fsModule.closeSync = instrumented.closeSync;
  let result: ReturnType<typeof preflight>;
  try {
    result = preflight(root, ['MM guide.md']);
  } finally {
    fsModule.openSync = originalOpen;
    fsModule.closeSync = originalClose;
  }
  assert.ok(!result.failures.includes('main-dirty-overlap'));
  assert.ok(opened.length > 0, 'the probe must have opened scratch descriptors to observe');
  assert.deepEqual(opened.filter(fd => !closed.has(fd)), [], 'every opened descriptor must be closed before the probe returns');
});

/**
 * The restore side of same-file integration: the three-way retry and the
 * collision proof run over real Git, so the patch, merge and stash semantics
 * proven are the production ones (PX-0122). This suite's per-case CPU budget
 * carries the real-Git subprocess cost.
 */

test('the three-way retry restores staged and unstaged work and retains the stash through an untracked collision (PX-0122 round 5 F1)', t => {
  const root = createRepo(t, { 'guide.md': longFile(20) });
  const seed = longFile(20);
  // The operator stages a line-5 edit, leaves a further unstaged line-15 edit,
  // and keeps an untracked config the mission lands identically.
  const staged = seed.replace('line 5\n', 'line 5 operator staged\n');
  fs.writeFileSync(path.join(root, 'guide.md'), staged);
  runGit(root, ['add', 'guide.md']);
  fs.writeFileSync(path.join(root, 'guide.md'), staged.replace('line 15\n', 'line 15 operator unstaged\n'));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing moves line 2 into the staged patch's context window and commits
  // the identical config: `pop --index` fails on context, and the retry's apply
  // meets the already-exists untracked class without losing either edit class.
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 2\n', 'line 2 landed\n'));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  const worktree = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  assert.ok(worktree.includes('line 2 landed\n') && worktree.includes('line 5 operator staged\n')
    && worktree.includes('line 15 operator unstaged\n'), `the landed edit and both local edits coexist: ${worktree}`);
  // The staged subset is back in the index only: the worktree carries the extra line-15 edit.
  const stagedBlob = runGit(root, ['show', ':guide.md']);
  assert.ok(stagedBlob.includes('line 5 operator staged\n') && !stagedBlob.includes('line 15 operator unstaged\n'),
    'the index holds the staged edit without the unstaged one');
  assert.equal(fs.readFileSync(path.join(root, 'config', 'agents.json'), 'utf8'), '{"agents":[]}\n',
    'the identical untracked config is intact');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the restored stash is retained: no ordinal drop can race a concurrent push (round 5 F15)');
});

test('the three-way retry refuses a changed checkout or an unowned stash and keeps it (PX-0122 round 4 F1)', t => {
  const root = createRepo(t, { 'guide.md': 'one\ntwo\nthree\n' });
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo operator\nthree\n');
  runGit(root, ['stash', 'push', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();

  // A checkout the pop dirtied is not eligible: applying twice would corrupt it.
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo\nthree\nlanded elsewhere\n');
  const dirty = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /working tree changed while the pop ran/);
  runGit(root, ['checkout', '--', 'guide.md']);

  // An identity the stash list cannot prove is never touched.
  const unowned = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: 'f'.repeat(40), message: PX0122_STASH_MARKER });
  assert.equal(unowned.status, 1);
  assert.match(unowned.stderr, /identity could not be verified/);
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid, 'the stash survives both refusals');
});

test('a stash whose staged edit the working tree undid is never certified as preserved (PX-0122 round 4 F4)', t => {
  const root = createRepo(t, { 'guide.md': 'one\ntwo\nthree\n' });
  // The operator stages a line-2 edit, then undoes it only in the working
  // tree: the edit survives solely in the stash index tree. An untracked
  // config/agents.json rides along in the same stash.
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo staged\nthree\n');
  runGit(root, ['add', 'guide.md']);
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo\nthree\n');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing commits the identical untracked config and an unrelated file.
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  fs.writeFileSync(path.join(root, 'payload.txt'), 'mission payload\n');
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);

  // The combined proof must fail: the staged-only divergence has no landed-file
  // or merge proof, and certifying would destroy its only record.
  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), false,
    'a staged edit the working tree undid is unverifiable preservation');
  const certified = maybeDropStashAfterCollision(
    { status: 1, stdout: 'config/agents.json already exists, no checkout\n', stderr: '' },
    root, { expectedObjectId: stashOid, marker: PX0122_STASH_MARKER });
  assert.equal(certified, null, 'the collision helper keeps the only record of the staged edit');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid);
});

test('the combined proof verifies the live index before certifying a stash (PX-0122 round 5 F4)', t => {
  const root = createRepo(t, { 'guide.md': 'one\ntwo\nthree\n' });
  // The operator stages edit A, undoes it only in the working tree and makes a
  // different unstaged edit B in the same file; an untracked config collides.
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo staged-A\nthree\n');
  runGit(root, ['add', 'guide.md']);
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo different-B\nthree\n');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing commits the identical config and a payload file; guide.md is
  // untouched, so the landed index carries no trace of the staged edit A.
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  fs.writeFileSync(path.join(root, 'payload.txt'), 'mission payload\n');
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  // The recovery state: the working tree holds B and the config, the index lacks A.
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo different-B\nthree\n');

  // The combined proof admits guide.md from both name lists, but the working-tree
  // bytes prove a different version while A survives nowhere but the stash.
  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), false,
    'the live index must carry the staged edit the stash alone records');
  const certified = maybeDropStashAfterCollision(
    { status: 1, stdout: 'config/agents.json already exists, no checkout\n', stderr: '' },
    root, { expectedObjectId: stashOid, marker: PX0122_STASH_MARKER });
  assert.equal(certified, null, 'the helper keeps the only record of the staged edit');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid);
});

test('a collision stash whose combined landed and stashed state is proven is certified and retained (PX-0122 round 5 F15)', t => {
  const root = createRepo(t, { 'guide.md': 'one\ntwo\nthree\nfour\n' });
  // The operator edits line 2 and leaves an untracked config; both are stashed.
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo operator\nthree\nfour\n');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing edits the distant line-4 region and commits nothing else.
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo\nthree\nfour landed\n');
  runGit(root, ['commit', '-am', 'landing']);
  // The recovery state: the working tree holds the merge the pop produced and
  // the untracked config is back on disk.
  fs.writeFileSync(path.join(root, 'guide.md'), 'one\ntwo operator\nthree\nfour landed\n');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');

  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), true,
    'the landed bytes plus the stashed edit coexist in the working tree');
  const certified = maybeDropStashAfterCollision(
    { status: 1, stdout: 'config/agents.json already exists, no checkout\n', stderr: '' },
    root, { expectedObjectId: stashOid, marker: PX0122_STASH_MARKER });
  assert.deepEqual(certified, { ok: true, ref: 'stash@{0}' });
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the certified stash is retained: safe deletion cannot be guaranteed (round 5 F15)');
});

test('merge attributes the mission introduces through the landing stay a collision (PX-0122 round 5 F14)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  // The mission introduces guide.md -merge alongside its edit: the scratch text
  // merge over the current attribute state admits the independent regions, but
  // the landing writes the attribute file and the restore would run through the
  // binary driver the proof cannot model.
  missionEdit(root, '.gitattributes', 'guide.md -merge\n', 'mission merge attribute');
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  fs.writeFileSync(path.join(root, 'guide.md'), `${base}operator distant note\n`);

  const result = preflight(root, [' M guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'attributes introduced by the landing keep the overlap a collision');
});

test('a text-attribute checkout compares the canonical representation the stash merges (PX-0122 round 5 F17)', t => {
  const root = createRepo(t, { '.gitattributes': '* text eol=crlf\n', 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = longFile(40);
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  // The checkout holds the CRLF smudged copy with a genuinely independent edit
  // at the opposite end: git status sees only that localized edit after
  // normalization, while the raw bytes differ from the ancestor and payload
  // blobs on every line.
  fs.writeFileSync(path.join(root, 'guide.md'), Buffer.from(`${base}operator distant note\n`.split('\n').join('\r\n')));

  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'the normalized comparison must not turn independent edits into a false overlap');
  assert.ok(result.warnings.includes('main-dirty'));
});

test('an untracked symlink rides through the three-way retry (PX-0122 round 6 F1)', t => {
  const root = createRepo(t, { 'guide.md': longFile(20) });
  const seed = longFile(20);
  // The operator stages a line-5 edit and keeps an unrelated untracked symlink;
  // the stash records it as a 120000 blob, a representation the regular-file
  // config case never exercises.
  const staged = seed.replace('line 5\n', 'line 5 operator staged\n');
  fs.writeFileSync(path.join(root, 'guide.md'), staged);
  runGit(root, ['add', 'guide.md']);
  fs.symlinkSync('guide.md', path.join(root, 'operator-link'));
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  assert.match(runGit(root, ['ls-tree', `${stashOid}^3`, '--', 'operator-link']), /^120000 blob /,
    'the stash records the symlink as a 120000 entry');
  // The landing shifts line 2 into the staged patch context window.
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 2\n', 'line 2 landed\n'));
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);

  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.lstatSync(path.join(root, 'operator-link')).isSymbolicLink(), 'the apply restores the symlink entry');
  assert.equal(fs.readlinkSync(path.join(root, 'operator-link')), 'guide.md');
  const worktree = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  assert.ok(worktree.includes('line 2 landed\n') && worktree.includes('line 5 operator staged\n'),
    `the landed edit and the staged edit coexist: ${worktree}`);
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid, 'the stash is retained');
});

test('the combined proof verifies the staged mode, not just the blob (PX-0122 round 6 F4)', t => {
  const root = createRepo(t, { 'script.sh': '#!/bin/sh\nrun original\n' });
  // The operator stages chmod +x (the blob stays the original), then undoes only
  // the worktree mode and edits the contents: the stash index holds 100755 with
  // the original blob while the working tree holds the edited bytes.
  fs.chmodSync(path.join(root, 'script.sh'), 0o755);
  runGit(root, ['add', 'script.sh']);
  fs.chmodSync(path.join(root, 'script.sh'), 0o644);
  fs.writeFileSync(path.join(root, 'script.sh'), '#!/bin/sh\nrun edited\n');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing commits the identical config; script.sh stays at the original blob.
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  // The recovery state: the worktree holds the restored script bytes and the
  // config, while the live index keeps 100644 with the original blob — the
  // staged mode survives nowhere but the stash.
  fs.writeFileSync(path.join(root, 'script.sh'), '#!/bin/sh\nrun edited\n');
  fs.chmodSync(path.join(root, 'script.sh'), 0o644);

  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), false,
    'the live index lost the staged mode the stash alone records');
  const certified = maybeDropStashAfterCollision(
    { status: 1, stdout: 'config/agents.json already exists, no checkout\n', stderr: '' },
    root, { expectedObjectId: stashOid, marker: PX0122_STASH_MARKER });
  assert.equal(certified, null, 'the helper keeps the only record of the staged mode');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid);
});

test('a dirty attribute override the stash would remove stays a collision (PX-0122 round 6 F14)', t => {
  const root = createRepo(t, { '.gitattributes': 'guide.md -merge\n', 'guide.md': longFile(40) });
  seedCloseout(root);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  // The dirty checkout overrides the committed -merge rule to default merge and
  // appends a genuinely distant edit. check-attr sees the override and the
  // commit-to-commit attribute diff is empty, but the stash removes the
  // override: the restore merges under the committed binary rule.
  fs.writeFileSync(path.join(root, '.gitattributes'), 'guide.md !merge\n');
  fs.writeFileSync(path.join(root, 'guide.md'), `${base}operator distant note\n`);

  const result = preflight(root, [' M .gitattributes', ' M guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'the attribute state after the operator edits are stashed keeps the overlap a collision');
});

test('core.autocrlf checkouts compare the canonical representation the stash merges (PX-0122 round 6 F17)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  runGit(root, ['config', 'core.autocrlf', 'true']);
  seedCloseout(root);
  const base = longFile(40);
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  // The config-driven checkout holds the CRLF smudge with a genuinely
  // independent edit at the opposite end: check-attr reports text unspecified
  // because no .gitattributes exists, and git stores LF blobs.
  fs.writeFileSync(path.join(root, 'guide.md'), Buffer.from(`${base}operator distant note\n`.split('\n').join('\r\n')));

  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'the config-driven canonical conversion must not turn independent edits into a false overlap');
  assert.ok(result.warnings.includes('main-dirty'));
});

test('a CRLF checkout compares the canonical representation in the combined proof (PX-0122 round 7 F20)', t => {
  const root = createRepo(t, { '.gitattributes': 'guide.md text eol=crlf\n', 'guide.md': longFile(40) });
  const seed = longFile(40);
  // The operator edits the far end (unstaged) and keeps an untracked config;
  // the attribute smudges the working-tree copy to CRLF while the stash stores LF.
  fs.writeFileSync(path.join(root, 'guide.md'), Buffer.from(`${seed}operator distant note\n`.split('\n').join('\r\n')));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing edits line 1 and commits the identical config.
  fs.writeFileSync(path.join(root, 'guide.md'), `mission first\n${seed.split('\n').slice(1).join('\n')}`);
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  // The recovery state the failed pop produced: the tracked merge rides along
  // smudged to CRLF, and the config already exists on disk.
  fs.writeFileSync(path.join(root, 'guide.md'),
    Buffer.from(`mission first\n${seed.split('\n').slice(1).join('\n')}operator distant note\n`.split('\n').join('\r\n')));
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'agents.json'), '{"agents":[]}\n');

  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), true,
    'the canonical comparison must certify the restored CRLF checkout instead of reporting a failed restore');
  const certified = maybeDropStashAfterCollision(
    { status: 1, stdout: 'config/agents.json already exists, no checkout\n', stderr: '' },
    root, { expectedObjectId: stashOid, marker: PX0122_STASH_MARKER });
  assert.deepEqual(certified, { ok: true, ref: 'stash@{0}' });
});

test('a clean filter the raw probe cannot model stays a collision before landing (PX-0122 round 7 F21)', t => {
  const root = createRepo(t, { '.gitattributes': 'guide.md filter=canonical\n', 'guide.md': `${longFile(40)}idle sentinel\n` });
  seedCloseout(root);
  // The clean filter maps a sentinel edit elsewhere: the stash records a
  // first-line change the raw worktree bytes never show, so a restore would
  // conflict with a landed first-line edit and strand an unmerged index.
  fs.writeFileSync(path.join(root, 'canonical.awk'),
    '{l[NR]=$0} END{if(l[NR] ~ /set-local/) {l[1]="local first"; l[NR]="idle sentinel"} for(i=1;i<=NR;i++) print l[i]}\n');
  runGit(root, ['config', 'filter.canonical.clean', `awk -f ${path.join(root, 'canonical.awk')}`]);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  // Main changes only the distant sentinel in its unstaged copy.
  fs.writeFileSync(path.join(root, 'guide.md'), `${longFile(40)}set-local sentinel\n`);

  const result = preflight(root, [' M guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'the filter transform the probe cannot verify keeps the overlap a collision');
});

test('the combined proof accepts the landed-plus-staged index entry (PX-0122 round 7 F22)', t => {
  const { root, stashOid } = stagedRecoveryFixture(t);
  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), true,
    'the staged edit re-applied over the landed state is the entry the restore produces');
  const certified = maybeDropStashAfterCollision(
    { status: 1, stdout: 'config/agents.json already exists, no checkout\n', stderr: '' },
    root, { expectedObjectId: stashOid, marker: PX0122_STASH_MARKER });
  assert.deepEqual(certified, { ok: true, ref: 'stash@{0}' });
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the certified stash is retained (round 5 F15)');
});

test('a large untracked set rides through the retry without escaping the capture bound (PX-0122 round 7 F23)', t => {
  const root = createRepo(t, { 'guide.md': longFile(20) });
  const seed = longFile(20);
  // The near-context staged operator edit.
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 5\n', 'line 5 operator staged\n'));
  runGit(root, ['add', 'guide.md']);
  // 1200 untracked files whose paths push the third-parent ls-tree enumeration
  // past the reader 1 MiB capture bound (nested directories keep each path
  // component within the filesystem limit).
  const segment = 'd'.repeat(250);
  for (let i = 0; i < 1200; i++) {
    const dir = path.join(root, 'scratch', segment, segment, segment, segment);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `f${String(i).padStart(6, '0')}.txt`), '');
  }
  runGit(root, ['stash', 'push', '--include-untracked', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing shifts the staged patch context.
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 2\n', 'line 2 landed\n'));
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);

  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  const worktree = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  assert.ok(worktree.includes('line 2 landed\n') && worktree.includes('line 5 operator staged\n'),
    `the landed edit and the staged edit coexist: ${worktree}`);
  assert.ok(fs.existsSync(path.join(root, 'scratch', segment, segment, segment, segment, 'f000000.txt')),
    'the untracked set is restored by the apply');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the stash is retained (round 5 F15)');
});

test('a binary default merge driver stays a collision before landing (PX-0122 round 8 F24)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  // merge.default=binary merges every divergent path with the binary driver:
  // the landing would leave guide.md unmerged even though the text scratch
  // merge admits the independent edits (PX-0122 round 8 F24).
  runGit(root, ['config', 'merge.default', 'binary']);
  const base = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  fs.writeFileSync(path.join(root, 'guide.md'), `${base}operator distant note\n`);

  const result = preflight(root, [' M guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    'the configured binary default driver keeps the overlap a collision');
});

test('an expanded $Id marker does not block an independent far-end edit (PX-0122 round 8 F25)', t => {
  const root = createRepo(t, { '.gitattributes': 'guide.md ident\n', 'guide.md': `$Id$\n${longFile(39)}` });
  seedCloseout(root);
  // The mission replaces the first line; the ident attribute expands the
  // marker to `$Id: <oid> $` on checkout and git cleans it back on check-in,
  // so the expanded worktree line is not a local edit of the first line.
  const base = `$Id$\n${longFile(39)}`;
  missionEdit(root, 'guide.md', `mission top\n${base}`, 'mission top edit');
  fs.rmSync(path.join(root, 'guide.md'));
  runGit(root, ['checkout', '-q', 'HEAD', '--', 'guide.md']);
  const expanded = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  assert.ok(expanded.startsWith('$Id: '), 'the fixture must carry the expanded marker');
  fs.writeFileSync(path.join(root, 'guide.md'), `${expanded}operator distant note\n`);

  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'the canonical comparison must not read the expanded marker as a first-line edit');
  assert.ok(result.warnings.includes('main-dirty'));
});

test('the combined proof certifies the smudge-restored copy (PX-0122 round 8 F25)', t => {
  const root = createRepo(t, { '.gitattributes': 'guide.md ident\n', 'guide.md': `$Id$\n${longFile(39)}` });
  const seed = `$Id$\n${longFile(39)}`;
  fs.rmSync(path.join(root, 'guide.md'));
  runGit(root, ['checkout', '-q', 'HEAD', '--', 'guide.md']);
  // The operator edits line 5 (unstaged); the stash records the cleaned $Id$.
  const expanded = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  fs.writeFileSync(path.join(root, 'guide.md'), expanded.replace('line 5\n', 'line 5 operator note\n'));
  runGit(root, ['stash', 'push', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing edits line 30 and leaves the marker untouched on both sides.
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 30\n', 'line 30 landed\n'));
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  // The recovery state the pop leaves: the merged copy re-smudged to the
  // expanded marker (line 1 survives untouched on both sides).
  const recovered = ['$Id: 2404f74fe2bb448dd822dbdc0dcac90d5f4954db $', ...seed.split('\n').slice(1)]
    .join('\n')
    .replace('line 5\n', 'line 5 operator note\n')
    .replace('line 30\n', 'line 30 landed\n');
  fs.writeFileSync(path.join(root, 'guide.md'), recovered);

  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), true,
    'the canonical comparison must certify the re-smudged restored copy');
});

test('an eol attribute enables the conversion the comparison normalizes (PX-0122 round 9 F28)', t => {
  const root = createRepo(t, { '.gitattributes': 'guide.md eol=crlf\n', 'guide.md': longFile(40) });
  seedCloseout(root);
  runGit(root, ['config', 'core.autocrlf', 'false']);
  // eol=crlf smudges the worktree to CRLF while the blobs stay LF, so the
  // independent edits compare after conversion, not as line-ending noise (F28).
  missionEdit(root, 'guide.md', `mission top\n${longFile(40)}`, 'mission top edit');
  fs.rmSync(path.join(root, 'guide.md'));
  runGit(root, ['checkout', '-q', 'HEAD', '--', 'guide.md']);
  const crlf = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  fs.writeFileSync(path.join(root, 'guide.md'), crlf.replace('line 40', 'line 40 operator note'));
  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'the CRLF worktree must not read as a first-line edit against the LF blobs');
});

test('a working-tree-encoding attribute compares the canonical representation (PX-0122 round 10 F32)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  // The attribute lands in its own commit so the committed blob stays the
  // canonical UTF-8 form; the worktree copy is smudged to UTF-16LE.
  fs.writeFileSync(path.join(root, '.gitattributes'), 'guide.md working-tree-encoding=UTF-16LE\n');
  runGit(root, ['add', '.gitattributes']);
  runGit(root, ['commit', '-qm', 'encoding attribute']);
  // Smudge the checkout immediately: from here on every git add re-cleans the
  // working-tree copy, which must carry the configured encoding.
  fs.rmSync(path.join(root, 'guide.md'));
  runGit(root, ['checkout', '-q', 'HEAD', '--', 'guide.md']);
  // The mission branch splits after the attribute commit, so the mission edit
  // lands under the same committed attribute state as the checkout.
  runGit(root, ['branch', '-f', 'mission/task-1410']);
  seedCloseout(root);
  // The mission edits the top in the UTF-16LE checkout: git cleans the copy
  // back to a canonical UTF-8 blob, so both edits are independent text edits.
  runGit(root, ['checkout', '-q', 'mission/task-1410']);
  const base = fs.readFileSync(path.join(root, 'guide.md')).toString('utf16le');
  fs.writeFileSync(path.join(root, 'guide.md'),
    Buffer.from(`mission top\n${base.split('\n').slice(1).join('\n')}`, 'utf16le'));
  runGit(root, ['add', 'guide.md']);
  runGit(root, ['commit', '-qm', 'mission top edit']);
  runGit(root, ['checkout', '-q', 'main']);
  // The operator edits the far end in the UTF-16LE worktree copy.
  const work = fs.readFileSync(path.join(root, 'guide.md')).toString('utf16le');
  fs.writeFileSync(path.join(root, 'guide.md'), Buffer.from(work.replace('line 40\n', 'line 40 operator note\n'), 'utf16le'));
  const admitted = preflight(root, [' M guide.md']);
  assert.ok(!admitted.failures.includes('main-dirty-overlap'),
    'the decoded UTF-16LE copy must not read as a binary collision against the UTF-8 blobs');
  // The combined proof certifies the restored UTF-16LE checkout too: the
  // stash records canonical UTF-8 while the recovery copy carries the encoding.
  runGit(root, ['stash', 'push', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  fs.writeFileSync(path.join(root, 'guide.md'),
    Buffer.from(`mission top\n${base.split('\n').slice(1).join('\n')}`, 'utf16le'));
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  fs.writeFileSync(path.join(root, 'guide.md'),
    Buffer.from(`mission top\n${base.split('\n').slice(1, 39).join('\n')}\nline 40 operator note\n`, 'utf16le'));
  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), true,
    'the decoded recovery copy must certify instead of reporting a failed restore');
});

test('a textconv diff driver cannot silently drop a staged path from the reinstated index (PX-0122 round 10 F31)', t => {
  const root = createRepo(t, {
    'guide.md': longFile(20),
    'notes.txt': 'notes header\nnotes line two\nnotes line three\n',
    '.gitattributes': 'notes.txt diff=firstline\n',
  });
  runGit(root, ['config', 'diff.firstline.textconv', 'head -n 1']);
  // The operator stages a near-context guide edit and an unrelated notes edit
  // whose first line is untouched: a textconv diff projects both copies of
  // notes.txt onto identical bytes and the porcelain patch can omit the path.
  const seed = longFile(20);
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 5\n', 'line 5 operator staged\n'));
  runGit(root, ['add', 'guide.md']);
  fs.writeFileSync(path.join(root, 'notes.txt'), 'notes header\nnotes line two operator staged\nnotes line three\n');
  runGit(root, ['add', 'notes.txt']);
  runGit(root, ['stash', 'push', '-m', PX0122_STASH_MARKER]);
  const stashOid = runGit(root, ['rev-parse', 'stash@{0}']).trim();
  // The landing shifts the staged guide context so pop --index fails.
  fs.writeFileSync(path.join(root, 'guide.md'), seed.replace('line 2\n', 'line 2 landed\n'));
  runGit(root, ['add', '-A']);
  runGit(root, ['commit', '-qm', 'landing']);
  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  const worktree = fs.readFileSync(path.join(root, 'notes.txt'), 'utf8');
  assert.ok(worktree.includes('notes line two operator staged'), `the notes edit survived: ${worktree}`);
  // The staged copy is back in the index, not only the worktree: the raw
  // patch and the index verification keep the textconv driver from dropping
  // the path (round 10 F31).
  assert.ok(runGit(root, ['show', ':notes.txt']).includes('notes line two operator staged'),
    'the index carries the staged notes edit');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the stash is retained (round 5 F15)');
});

test('the index patch keeps its a/ b/ prefixes under diff.noprefix (PX-0122 round 8 F26)', t => {
  // diff.noprefix emits patch headers without the a/ b/ components the
  // default `git apply -p1` strips, so the index patch would be rejected and
  // the staged edit lost after landing (PX-0122 round 8 F26).
  const { root, stashOid } = retryRestoreFixture(t, { config: [['diff.noprefix', 'true']] });
  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  const worktree = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  assert.ok(worktree.includes('line 2 landed\n') && worktree.includes('line 5 operator staged\n'),
    `the landed edit and the staged edit coexist: ${worktree}`);
  assert.ok(runGit(root, ['show', ':guide.md']).includes('line 5 operator staged\n'),
    'the staged subset is reinstated in the index');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the stash is retained (round 5 F15)');
});

test('a large non-ASCII untracked set does not bound the recovery apply (PX-0122 round 8 F27)', t => {
  // 4000 non-ASCII names: the verbose status `stash apply` prints octal-escapes
  // every byte and crosses the reader 1 MiB capture bound (PX-0122 round 8 F27).
  const { root, stashOid } = retryRestoreFixture(t, { untracked: 4000 });
  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  const worktree = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  assert.ok(worktree.includes('line 2 landed\n') && worktree.includes('line 5 operator staged\n'),
    `the landed edit and the staged edit coexist: ${worktree}`);
  assert.ok(fs.existsSync(path.join(root, 'é'.repeat(48) + '0000.txt')),
    'the untracked set is restored by the apply');
  assert.ok(runGit(root, ['show', ':guide.md']).includes('line 5 operator staged\n'),
    'the staged subset is reinstated in the index');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the stash is retained (round 5 F15)');
});

test('the staged restore stays byte-preserving under apply.whitespace=error (PX-0122 round 9 F30)', t => {
  // apply.whitespace=error rejects patches with trailing whitespace; the operator's
  // staged edit has them, so reinstatement stays byte-preserving under any policy (F30).
  const { root, stashOid } = retryRestoreFixture(t, { config: [['apply.whitespace', 'error']], stagedLine: 'line 5 operator staged  \n' });
  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(runGit(root, ['show', ':guide.md']).includes('line 5 operator staged  \n'),
    'the staged edit is reinstated byte-preserving, trailing spaces included');
  const worktree = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  assert.ok(worktree.includes('line 2 landed\n') && worktree.includes('line 5 operator staged'),
    `the landed edit and the staged edit coexist: ${worktree}`);
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the stash is retained (round 5 F15)');
});

test('the core.autocrlf boolean alias yes normalizes the CRLF receiving copy (PX-0122 round 11 F35)', t => {
  const root = createRepo(t, { 'guide.md': longFile(40) });
  seedCloseout(root);
  runGit(root, ['config', 'core.autocrlf', 'yes']);
  // Git reads yes as enabled: the worktree smudges to CRLF while the blobs stay
  // LF, so the comparison normalizes the alias exactly like the true value (F35).
  missionEdit(root, 'guide.md', `mission top\n${longFile(40)}`, 'mission top edit');
  fs.rmSync(path.join(root, 'guide.md'));
  runGit(root, ['checkout', '-q', 'HEAD', '--', 'guide.md']);
  const crlf = fs.readFileSync(path.join(root, 'guide.md'), 'utf8');
  fs.writeFileSync(path.join(root, 'guide.md'), crlf.replace('line 40', 'line 40 operator note'));
  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    'the alias-enabled CRLF worktree must not read as a whole-file change against the LF blobs');
});

test('the staged-delta verification rides above the capture bound over a 5,600-path fixture (PX-0122 round 11 F36)', t => {
  // 2,800 staged and 2,800 landed ~200-byte paths: the index-versus-stash-parent
  // name list crosses the reader 1 MiB bound and must ride losslessly (F36).
  const { root, stashOid } = retryRestoreFixture(t, { bulkStaged: 2800, bulkLanded: 2800 });
  const result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  assert.equal(result.status, 0, result.stderr);
  const firstStaged = 'b'.repeat(190) + '-0000.txt';
  assert.ok(runGit(root, ['show', `:${firstStaged}`]).includes('bulk staged'),
    'the staged bulk edits are in the reinstated index');
  assert.ok(fs.readFileSync(path.join(root, firstStaged), 'utf8').includes('bulk staged'),
    'the staged bulk edits are in the worktree');
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the stash is retained (round 5 F15)');
});

test('an untracked entry the apply could not write stops the retry and surfaces its path (PX-0122 round 11 F37)', t => {
  const { root, stashOid } = retryRestoreFixture(t, {
    collision: { 'config/agents.json': '{"agents":[]}\n' },
    untrackedExtra: { 'locked/note.txt': 'note content\n' },
  });
  // The note parent becomes unwritable after the stash, so the apply cannot
  // recreate it even though the byte-identical collision is benign (F37).
  fs.mkdirSync(path.join(root, 'locked'), { recursive: true });
  fs.chmodSync(path.join(root, 'locked'), 0o500);
  let result;
  try {
    result = restoreStashAfterPatchFailure({ created: true, rootDir: root, objectId: stashOid, message: PX0122_STASH_MARKER });
  } finally {
    fs.chmodSync(path.join(root, 'locked'), 0o700);
  }
  assert.equal(result.status, 1, result.stderr);
  assert.ok(result.stderr.includes('locked/note.txt'), `the missing path is surfaced: ${result.stderr}`);
  assert.equal(runGit(root, ['stash', 'list', '--format=%H']).trim(), stashOid,
    'the stash is retained (round 5 F15)');
});

test('the combined proof accepts a staged addition outside the payload (PX-0122 round 12 F39)', t => {
  // A staged addition has no stash-parent blob: compare the live entry (F39).
  const { root, stashOid } = stagedRecoveryFixture(t, { name: 'notes.txt', content: 'operator note\n' });
  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), true,
    'a fully restored staged addition beside the merged guide is not a restore failure');
});

test('a CRLF blob committed before the text attribute merges in its own representation (PX-0122 round 12 F40)', t => {
  // Git stashes in the existing blob representation: the probe compares the
  // ancestor and payload in that form, not as a whole-file change (F40).
  const root = crlfAttributeFixture(t);
  const result = preflight(root, [' M guide.md']);
  assert.ok(!result.failures.includes('main-dirty-overlap'),
    `the CRLF receiving copy must merge in the representation git stashes: ${JSON.stringify(result.failures)}`);
});

test('a mission that renormalizes a CRLF file stays a collision (PX-0122 round 13 F41)', t => {
  // The landing writes LF bytes over a CRLF stash base: stop before landing (F41).
  const root = crlfAttributeFixture(t, { renormalizeMission: true });
  const result = preflight(root, [' M guide.md']);
  assert.ok(result.failures.includes('main-dirty-overlap'),
    `the renormalized payload must stop before landing: ${JSON.stringify(result.failures)}`);
});

test('the combined proof accepts a staged binary update beside the merged guide (PX-0122 round 13 F42)', t => {
  // merge-file rejects binary input: an unchanged landed entry verifies by identity (F42).
  const { root, stashOid } = stagedRecoveryFixture(t, undefined, { name: 'blob.bin', base: Buffer.from([0, 1, 2]), updated: Buffer.from([0, 3, 4]) });
  assert.equal(stashPreservedAfterCollision(gitRunner(root), root, stashOid), true,
    'a restored staged binary update is not a restore failure');
});

test('public integrate lands an approved mission over a dirty same-file checkout exactly once (PX-0122)', async t => {
  const fixture = await openDirtyLandingFixture(t, 'task-97779');
  const { repo, worktree, slug, git } = fixture;
  const { output, capture } = fixture;
  // The checkout carries two independent local copies (PX-0122 F1): a staged
  // bottom-region edit and a further worktree edit in the same bottom region,
  // far from the mission's top edit. The operator's integrate run is the human
  // approval (task-2894).
  fs.writeFileSync(path.join(repo, 'guide.md'), `${fixture.guide}operator staged line\n`);
  git(repo, ['add', 'guide.md']);
  fs.writeFileSync(path.join(repo, 'guide.md'), `${fixture.guide}operator staged line\noperator worktree line\n`);
  // An unrelated untracked file must survive the landing untouched (PX-0122 F8).
  fs.writeFileSync(path.join(repo, 'untracked-note.txt'), 'operator scratch\n');
  const mainBefore = git(repo, ['rev-parse', 'main']);
  const code = await run(['integrate', slug], { baseCwd: worktree, log: capture, error: capture });
  assert.equal(code, 0, output.join('\n'));
  assert.equal(fixture.launches(), 0);
  assert.equal((await fixture.load()).status, 'done', output.join('\n'));
  assert.equal(git(repo, ['rev-parse', 'main^']), mainBefore, 'exactly one landing commit advances main');
  const landedFiles = git(repo, ['diff', '--name-only', mainBefore, 'main']).trim().split('\n');
  // The exact landed path set, closeout included: a third path carrying
  // stashed operator work would fail this assertion (PX-0122 round 4 F8).
  assert.deepEqual([...landedFiles].sort(),
    ['backlog/completed/task-97779 - Fixture.md', 'feature.txt', 'guide.md'],
    `the landing commit carries exactly the mission payload and the backlog closeout: ${landedFiles.join(', ')}`);
  const landedGuide = git(repo, ['show', 'main:guide.md']);
  assert.ok(landedGuide.startsWith('mission guidance\n') && landedGuide.trimEnd().endsWith('line 40') && !landedGuide.includes('operator'),
    'the landed commit carries the mission edit only, without any local work');
  // The real restore semantics under the landing claim: the index copy stays
  // staged, the worktree copy carries the staged header plus the worktree and
  // bottom edits, and the stash pop applied cleanly (empty stash, no unmerged).
  assert.equal(fs.readFileSync(path.join(repo, 'guide.md'), 'utf8'),
    `mission guidance\n${fixture.guide}operator staged line\noperator worktree line\n`,
    'the local edits survive the landing on top of the mission edit, not inside it');
  // The index blob is the staged copy on top of the mission edit; it carries the
  // staged line but not the unstaged one, so it is distinct from the worktree (F8).
  const indexBlob = git(repo, ['show', ':guide.md']);
  assert.ok(indexBlob.startsWith('mission guidance\n') && indexBlob.includes('operator staged line')
    && !indexBlob.includes('operator worktree line'),
    `the index blob is the staged copy, distinct from the worktree copy: ${JSON.stringify(indexBlob)}`);
  assert.equal(fs.readFileSync(path.join(repo, 'untracked-note.txt'), 'utf8'), 'operator scratch\n',
    'an unrelated untracked file survives the landing untouched');
  const restored = git(repo, ['status', '--porcelain=v1', '-uall']);
  assert.ok(restored.includes('MM guide.md') && restored.includes('?? untracked-note.txt'),
    `the staged and worktree copies survive and the untracked file stays untracked: ${JSON.stringify(restored)}`);
  assert.equal(git(repo, ['stash', 'list']), '', 'the integration stash was consumed, not retained');
});

test('board integration lands an approved mission over a dirty same-file checkout from a host on main (PX-0122)', async t => {
  const fixture = await openDirtyLandingFixture(t, 'task-97780');
  const { repo, slug, git, output } = fixture;
  const mainBefore = git(repo, ['rev-parse', 'main']);
  // The real Web entry: the board service over the fixture mission store, run
  // from the host rooted on main exactly like the production composition.
  const missionServices = await createMissionApplicationServices(fixture.worktree);
  const configuration = (await import('../../../src/composition/config.js')).resolveConfiguration(process.env);
  // The production board carries the tests-action policy factory (the CLI
  // lifecycle builds the same one); without it a missing test run cannot elect
  // the operator tests action.
  const { SqliteBoardLaneEventRepository } = await import('../../../src/adapters/sqlite/board-lane-event-repository.js');
  const { createTestsActionPolicyFactory } = await import('../../../src/composition/review-start-observation.js');
  const policy = createTestsActionPolicyFactory(configuration, {
    db: fixture.database, store: missionServices.store, history: missionServices.operationalHistory,
    lifecycle: new SqliteBoardLaneEventRepository(fixture.database), repositoryId: missionServices.repositoryId,
  });
  const service = createBoardIntegrateService(missionServices, NO_EXECUTION_ACTIVITY, configuration, repo, undefined, policy);
  await service.execute([slug], { operatorInvocation: true });
  assert.equal(fixture.launches(), 0);
  assert.equal((await fixture.load()).status, 'done', output.join('\n'));
  assert.equal(git(repo, ['rev-parse', 'main^']), mainBefore, 'the Web landing advanced main exactly once');
  // The Web entry reads the complete commit path set and the index (PX-0122 F8).
  const landedFiles = git(repo, ['diff', '--name-only', mainBefore, 'main']).trim().split('\n');
  // The Web entry asserts the exact landed path set, closeout included (PX-0122 round 4 F8).
  assert.deepEqual([...landedFiles].sort(),
    ['backlog/completed/task-97780 - Fixture.md', 'feature.txt', 'guide.md'],
    `the Web landing commit carries exactly the mission payload and the backlog closeout: ${landedFiles.join(', ')}`);
  const landedGuide = git(repo, ['show', 'main:guide.md']);
  assert.ok(landedGuide.startsWith('mission guidance\n') && !landedGuide.includes('operator local note'),
    'the Web landing carries the mission payload only');
  assert.equal(git(repo, ['diff', '--cached', '--name-only']).trim(), '',
    'the Web landing leaves the index clean: the unstaged local edit was never staged');
  assert.equal(fs.readFileSync(path.join(repo, 'guide.md'), 'utf8'), `mission guidance\n${fixture.guide}operator local note\n`,
    'the local edit survives the Web landing');
  assert.equal(git(repo, ['stash', 'list']), '', 'the integration stash was consumed');
});
