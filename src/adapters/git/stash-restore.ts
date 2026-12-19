import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, isOutputLimitFailure, type GitReader } from './git.js';
import { bufferLooksBinary, checkoutAttributes, collapseIdKeywords, decodeWorkingTreeEncoding } from './region-merge-probe.js';
import { findResponsibleStash, type ResponsibleStash } from '../../application/integrate/checkout-recovery-guidance.js';
import type { IntegrationStash } from '../../application/ports/integration-records.js';
import type { IntegrateCommandResult } from '../../application/ports/integrate-workflow.js';

/**
 * The pop must leave the checkout untouched to be eligible for the fallback: a
 * genuine merge conflict (unresolved entries) or a partially applied pop both
 * fall through to the collision proof instead of being applied twice. Returns
 * the refusal reason, or null when the checkout is clean and mergeable.
 */
function checkoutUntouchedByPop(run: (args: string[]) => ReturnType<GitReader>): string | null {
  const unmerged = run(['ls-files', '-u', '-z']);
  if (unmerged.status !== 0 || unmerged.stdout !== '') {
    return 'The checkout holds unresolved entries; no three-way restore was attempted.';
  }
  const dirty = run(['status', '--porcelain=v1', '-z', '--untracked-files=no']);
  if (dirty.status !== 0 || dirty.stdout !== '') {
    return 'The working tree changed while the pop ran; no three-way restore was attempted.';
  }
  return null;
}

/** The stash entry in the live list whose object and marker are the recorded ones. */
function ownedStash(run: (args: string[]) => ReturnType<GitReader>, objectId: string, marker: string): ResponsibleStash | null {
  const list = run(['stash', 'list', '--format=%gd%x00%H%x00%gs']);
  return list.status === 0 ? findResponsibleStash(list.stdout, { objectId, marker }) : null;
}

/**
 * Streams one git command's stdout to `target` through a redirected descriptor.
 * Every raw byte reaches the file: the Git reader would throw above its 1 MiB
 * capture limit, and a decoded stdout would corrupt binary hunks (PX-0122
 * round 4 F1, round 6 F18). Stderr stays captured: it carries the collision
 * diagnostics of mutating recovery commands, whose verbose stdout can also
 * exceed the capture bound — a throw there would bypass the recovery report
 * entirely (round 8 F27).
 */
function streamTo(rootDir: string, args: string[], target: string): { status: number; stderr: string } {
  const descriptor = fs.openSync(target, 'w');
  try {
    execFileSync('git', ['-C', rootDir, ...args], { stdio: ['ignore', descriptor, 'pipe'] });
    return { status: 0, stderr: '' };
  } catch (error) {
    const failure = error as { status?: number | null; stderr?: Buffer | string };
    return {
      status: typeof failure.status === 'number' ? failure.status : 1,
      stderr: failure.stderr ? failure.stderr.toString() : '',
    };
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Captures the stash's index delta as a full binary patch file: the redirected
 * descriptor writes every raw byte above the reader's capture limit (round 4
 * F1), the a/ b/ prefixes are pinned against diff.noprefix (round 8 F26), and
 * --no-textconv keeps a textconv driver from projecting the old and staged
 * copies onto identical bytes and dropping the path (round 10 F31).
 */
function writeIndexPatch(rootDir: string, objectId: string, patchPath: string): boolean {
  return streamTo(rootDir, ['diff', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `${objectId}^1`, `${objectId}^2`, '--'], patchPath).status === 0;
}

/**
 * Whether a failed `stash apply` is the benign untracked class: the tracked
 * merge rides along (no unresolved entry) and every untracked entry is present
 * and canonically equivalent afterwards (rounds 5 F1, 11 F37 — a write failure
 * can otherwise report full restoration over a note surviving only in the
 * stash). Returns false outside the class, null when every entry survived, or the lost path.
 */
function applyFailedBenignOnUntracked(apply: { stdout: string; stderr: string }, run: (args: string[]) => ReturnType<GitReader>, rootDir: string, objectId: string): false | string | null {
  if (!/already exists, no checkout/.test(`${apply.stdout}\n${apply.stderr}`)) { return false; }
  const unmerged = run(['ls-files', '-u', '-z']);
  if (unmerged.status !== 0 || unmerged.stdout !== '') { return false; }
  const tree = run(['rev-parse', '-q', '--verify', `${objectId}^3`]);
  if (tree.status !== 0) { return null; } // No untracked tree: nothing can collide.
  const entries = untrackedTreeEntries(run, rootDir, objectId);
  if (entries === null) { return false; } // An unreadable tree is never a pass.
  const lost = entries.find(entry => untrackedEntryState(run, rootDir, entry) !== 'preserved');
  return lost === undefined ? null : (lost.slice(lost.indexOf('\t') + 1) || lost);
}

/**
 * Whether the live index carries every path the raw stash index delta changed
 * (round 10 F31). The index-versus-stash-parent baseline also lists the landed
 * paths, so large fixtures push the name lists past the capture bound; both
 * lists ride through descriptors and an unreadable verification stays a
 * structured false instead of escaping the recovery report (round 11 F36).
 */
function reinstatedIndexCarriesStagedDelta(rootDir: string, objectId: string, scratchDir: string): boolean {
  try {
    const expected = streamTo(rootDir, ['diff', '--name-only', '--no-renames', '-z', '--no-textconv', `${objectId}^1`, `${objectId}^2`, '--'], path.join(scratchDir, 'expected'));
    const reinstated = streamTo(rootDir, ['diff', '--cached', '--name-only', '--no-renames', '-z', '--no-textconv', `${objectId}^1`, '--'], path.join(scratchDir, 'reinstated'));
    if (expected.status !== 0 || reinstated.status !== 0) { return false; }
    const reinstatedPaths = new Set(fs.readFileSync(path.join(scratchDir, 'reinstated'), 'utf8').split('\0'));
    return !fs.readFileSync(path.join(scratchDir, 'expected'), 'utf8').split('\0').some(entry => entry !== '' && !reinstatedPaths.has(entry));
  } catch {
    return false; // An unreadable verification never passes; the stash stays retained.
  }
}

/**
 * Three-way retry for the stash pop that failed on patch context (PX-0122 F1).
 * `stash pop --index` re-applies the staged diff with `git apply`, so once the
 * landing shifted lines inside the patch's context window it can fail even
 * though the staged region and the payload region are independent. The verified
 * index and worktree state can instead be restored through three-way merges:
 * apply the working-tree changes, then reinstate the staged subset with a
 * `--3way` index patch. Only a clean checkout holding no unresolved entry is
 * eligible — a partially applied pop or a genuine conflict keeps the stash for
 * the collision report instead of being applied twice or overwritten. An
 * untracked entry the landing already wrote byte-identically blocks only the
 * untracked restore, never the tracked merge; the post-apply proof requires every
 * entry present and equivalent (rounds 5 F1, 11 F37). The stash is retained on
 * success — Git offers no atomic ownership-checked deletion (round 5 F15); the
 * operator drops the marker entry after verifying the restore (round 6 F15).
 */
export function restoreStashAfterPatchFailure(stash: IntegrationStash, gitRunner: GitReader = git): IntegrateCommandResult {
  const rootDir = stash.rootDir;
  const fail = (stderr: string): IntegrateCommandResult => ({ status: 1, stdout: '', stderr });
  if (!rootDir || !stash.objectId || !stash.message) {
    return fail('The integration stash identity is incomplete; no three-way restore was attempted.');
  }
  const run = (args: string[]) => gitRunner(['-C', rootDir, ...args]);
  // Re-resolve the responsible stash exactly as the pop did; an unowned stash is never touched.
  const owned = ownedStash(run, stash.objectId, stash.message);
  if (!owned) {
    return fail('Integration stash identity could not be verified; no three-way restore was attempted.');
  }
  const untouched = checkoutUntouchedByPop(run);
  if (untouched !== null) {
    return fail(untouched);
  }
  // Every untracked entry must be absent (the apply restores it) or already
  // byte-identical on disk, so the pre-mutation state cannot turn the apply
  // into a destructive overwrite (PX-0122 round 5 F1).
  if (!untrackedEntriesRestorable(run, rootDir, owned.objectId)) {
    return fail('An untracked stashed file collides with different local content; the stash was retained.');
  }
  // 1. Three-way working-tree restore, addressed by object identity: the
  // mutable stash@{n} ordinal can shift under a concurrent push. The verbose
  // status the apply prints can exceed the reader's capture bound, so its
  // stdout rides through a descriptor instead (PX-0122 round 8 F27).
  const applyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-apply-'));
  let applyStderr = '';
  try {
    const applyStdout = path.join(applyDir, 'apply-stdout');
    const apply = streamTo(rootDir, ['stash', 'apply', owned.objectId], applyStdout);
    applyStderr = apply.stderr;
    if (apply.status !== 0) {
      // The tracked merge rides along unless the checkout itself conflicts; an
      // already-committed untracked file produces the already-exists diagnostic
      // the post-apply proof below clears (rounds 5 F1, 11 F37).
      const benign = applyFailedBenignOnUntracked({ stdout: fs.readFileSync(applyStdout, 'utf8'), stderr: apply.stderr }, run, rootDir, owned.objectId);
      if (benign === false) { return fail('The three-way working-tree restore failed; the stash was retained.'); }
      if (benign !== null) { return fail(`An untracked stashed file did not survive the restore: ${benign}; the stash was retained.`); }
    }
  } finally {
    fs.rmSync(applyDir, { recursive: true, force: true });
  }
  // 2. Reinstate the staged subset through a --3way index patch captured
  // byte-faithfully to disk: binary files and large diffs ride along.
  const patchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-restore-'));
  try {
    const patchPath = path.join(patchDir, 'index.patch');
    if (!writeIndexPatch(rootDir, owned.objectId, patchPath)) {
      return fail('The stash index diff could not be read; the stash was retained.');
    }
    if (fs.statSync(patchPath).size > 0) {
      // --whitespace=nowarn keeps the reinstatement byte-preserving under any
      // operator apply.whitespace policy: the patch carries the operator's own
      // staged bytes (PX-0122 round 9 F30).
      const applied = run(['apply', '--cached', '--3way', '--whitespace=nowarn', patchPath]);
      if (applied.status !== 0) {
        return fail('The staged subset could not be reinstated; the stash was retained.');
      }
    }
    if (!reinstatedIndexCarriesStagedDelta(rootDir, owned.objectId, patchDir)) {
      return fail('The reinstated index could not be verified to carry every staged path; the stash was retained.');
    }
  } finally {
    fs.rmSync(patchDir, { recursive: true, force: true });
  }
  // 3. The full index and worktree state is on disk; the redirected apply stdout
  // is not part of the result, the workflow reports through status and stderr
  // (round 8 F27). The stash is retained, not dropped: a verify-then-drop pair is
  // two commands and a linked worktree can push between them (round 5 F15); the
  // operator drops the marker entry after verifying the restore (round 6 F15).
  return { status: 0, stdout: '', stderr: applyStderr };
}

/** Prove the stashed index, tracked changes and untracked files survived a failed pop. */
export function stashContentsRestored(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string): boolean {
  const tracked = [objectId, `${objectId}^2`].map(revision => run(['diff', '--name-only', '--no-renames', '-z', `${objectId}^1`, revision, '--']));
  if (tracked.some(result => result.status !== 0)) { return false; }
  const paths = [...new Set(tracked.flatMap(result => result.stdout.split('\0')).filter(Boolean))];
  if (paths.length > 0 && (run(['--literal-pathspecs', 'diff', '--quiet', '--no-ext-diff', objectId, '--', ...paths]).status !== 0
    || run(['--literal-pathspecs', 'diff', '--cached', '--quiet', '--no-ext-diff', `${objectId}^2`, '--', ...paths]).status !== 0)) { return false; }
  const entries = untrackedTreeEntries(run, root, objectId);
  if (entries === null) { return false; }
  if (!entries.length) { return false; }
  return untrackedEntriesPreserved(run, root, entries);
}

/** Whether a pop collision on this path loses nothing: the landed file carries the stash's edit unchanged, or a staged addition (no base blob) is certified by the diff comparison below. */
export function stashEditPreservedInLandedFile(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string, file: string): boolean {
  const baseOid = run(['rev-parse', '-q', '--verify', `${objectId}^1:${file}`]).stdout.trim();
  const headOid = run(['rev-parse', '-q', '--verify', `HEAD:${file}`]).stdout.trim();
  if (baseOid !== headOid) { return false; }
  // Both patches stream to disk through redirected descriptors: the reader's
  // capture bound would compare truncated tails and certify a preservation the
  // full patches do not show (PX-0122 round 6 F18).
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-edit-proof-'));
  try {
    const stashDiff = path.join(scratch, 'stash.diff');
    const liveDiff = path.join(scratch, 'live.diff');
    if (streamTo(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-color', `${objectId}^1`, objectId, '--', file], stashDiff).status !== 0) { return false; }
    if (streamTo(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-color', 'HEAD', '--', file], liveDiff).status !== 0) { return false; }
    const stashBytes = fs.readFileSync(stashDiff);
    return stashBytes.length > 0 && stashBytes.equals(fs.readFileSync(liveDiff));
  } catch {
    return false;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * The stash's untracked-tree entries. The injected runner reads them first; a
 * set past its capture bound is re-read through a redirected descriptor, because
 * the capture-limit throw would otherwise escape the restore result before the
 * stash is applied (PX-0122 round 7 F23). A non-zero exit is never a pass.
 */
function untrackedTreeEntries(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string): string[] | null {
  let listed;
  try {
    listed = run(['ls-tree', '-rz', `${objectId}^3`]);
  } catch (error) {
    if (!isOutputLimitFailure(error)) { throw error; }
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-untracked-tree-'));
    try {
      const target = path.join(scratch, 'ls-tree');
      if (streamTo(root, ['ls-tree', '-rz', `${objectId}^3`], target).status !== 0) { return null; }
      return fs.readFileSync(target, 'utf8').split('\0').filter(Boolean);
    } catch {
      return null;
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  }
  if (listed.status !== 0) { return null; }
  return listed.stdout.split('\0').filter(Boolean);
}

type UntrackedState = 'absent' | 'diverged' | 'preserved';

/**
 * The on-disk state of one untracked stash entry. The comparison hash is the
 * filtered `hash-object`: the stash records the canonical form git would commit
 * while the checkout holds the smudged form, so a CRLF copy of a `text eol=crlf`
 * file matches its stash blob only through the clean filter (round 5 F17). A
 * symlink entry (120000) compares the link target (round 6 F1).
 */
function untrackedEntryState(run: (args: string[]) => ReturnType<GitReader>, root: string, entry: string): UntrackedState {
  const match = /^(100644|100755|120000) blob ([a-f\d]{40,64})\t([^]+)$/.exec(entry);
  if (!match) { return 'diverged'; }
  const [, mode, oid, file] = match;
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(path.resolve(root, file));
  } catch (error) {
    return (error as { code?: string }).code === 'ENOENT' ? 'absent' : 'diverged';
  }
  const filePath = path.resolve(root, file);
  if (mode === '120000') {
    if (!stat.isSymbolicLink()) { return 'diverged'; }
    let target: string;
    try {
      target = fs.readlinkSync(filePath);
    } catch {
      return 'diverged';
    }
    const blob = run(['cat-file', 'blob', oid]);
    return blob.status === 0 && blob.stdout === target ? 'preserved' : 'diverged';
  }
  try {
    if (!stat.isFile() || !fs.realpathSync(filePath).startsWith(fs.realpathSync(root) + path.sep)
      || Boolean(stat.mode & 0o100) !== (mode === '100755')) { return 'diverged'; }
    const actual = run(['hash-object', '--', file]);
    return actual.status === 0 && actual.stdout.trim() === oid ? 'preserved' : 'diverged';
  } catch { return 'diverged'; }
}

/** Every untracked stash entry is present on disk in the preserved canonical form. */
function untrackedEntriesPreserved(run: (args: string[]) => ReturnType<GitReader>, root: string, entries: string[]): boolean {
  return entries.every(entry => untrackedEntryState(run, root, entry) === 'preserved');
}

/**
 * Whether every untracked entry of the stash can ride through a `stash apply`
 * without overwriting local work: absent entries are restored by the apply,
 * present ones must already be byte-identical (round 5 F1). An unreadable tree fails.
 */
function untrackedEntriesRestorable(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string): boolean {
  const tree = run(['rev-parse', '-q', '--verify', `${objectId}^3`]);
  if (tree.status !== 0) { return true; } // No untracked tree: nothing can collide.
  const entries = untrackedTreeEntries(run, root, objectId);
  if (entries === null) { return false; } // An unreadable tree is never a pass.
  return entries.every(entry => untrackedEntryState(run, root, entry) !== 'diverged');
}

/**
 * The landed bytes and the stashed edit coexist in the working tree (PX-0122 F4): the
 * working-tree file equals the three-way merge of the landed version, the stash base and
 * the stashed version — the merge the pop itself produced, reproduced here as a proof.
 */
function stashTrackedEditPreservedInMerge(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string, file: string): boolean {
  const baseOid = run(['rev-parse', '-q', '--verify', `${objectId}^1:${file}`]).stdout.trim();
  const stashOid = run(['rev-parse', '-q', '--verify', `${objectId}:${file}`]).stdout.trim();
  if (!baseOid || !stashOid) { return false; }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-drop-proof-'));
  try {
    const current = path.join(scratch, 'current');
    const baseFile = path.join(scratch, 'base');
    const other = path.join(scratch, 'other');
    // Blob bytes stream to scratch files through redirected descriptors: the
    // capture bound would flip preservation to false for a file above it even
    // when the full state is restored (PX-0122 round 6 F18).
    if (streamTo(root, ['cat-file', 'blob', `HEAD:${file}`], current).status !== 0) { return false; }
    if (streamTo(root, ['cat-file', 'blob', baseOid], baseFile).status !== 0) { return false; }
    if (streamTo(root, ['cat-file', 'blob', stashOid], other).status !== 0) { return false; }
    try {
      execFileSync('git', ['merge-file', '-q', '--', current, baseFile, other], { stdio: 'ignore' });
    } catch {
      return false; // The landed bytes and the stashed edit conflict; not a clean preservation.
    }
    // The working-tree copy carries the smudges the stash and the scratch
    // merge do not: the configured working-tree encoding, expanded $Id markers
    // and CRLF line endings are cleaned back to the canonical form git stores,
    // so the restored copy is not reported as a failed restore (rounds 7 F20,
    // 8 F25, 10 F32). Binary-looking copies stay raw for the line-ending smudge.
    const gitCall = (args: string[]): string => {
      const result = run(args);
      if (result.status !== 0) { throw new Error(result.stderr || `git ${args[0]} failed`); }
      return result.stdout;
    };
    const { normalizeEol, identActive, encoding } = checkoutAttributes(gitCall, file);
    const decoded = decodeWorkingTreeEncoding(fs.readFileSync(path.join(root, file)), encoding);
    const collapsed = identActive ? collapseIdKeywords(decoded) : decoded;
    const canonical = normalizeEol && !bufferLooksBinary(collapsed)
      ? Buffer.from(collapsed.toString('binary').split('\r\n').join('\n'), 'binary')
      : collapsed;
    return canonical.equals(fs.readFileSync(current));
  } catch {
    return false;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Whether the live index carries every path the stash index tree changed: the
 * stash's mode (rounds 5 and 6 F4), the landed-plus-staged blob (round 7 F22),
 * or a staged deletion's removal (round 12 F39). A missing path fails closed.
 */
function liveIndexCarriesStashIndex(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string, indexPaths: string[]): boolean {
  for (const file of indexPaths) {
    const stashedTree = run(['--literal-pathspecs', 'ls-tree', '-z', `${objectId}^2`, '--', file]);
    const liveIndex = run(['--literal-pathspecs', 'ls-files', '-s', '-z', '--', file]);
    if (stashedTree.status !== 0 || liveIndex.status !== 0) { return false; }
    const stashed = stashedIndexEntry(stashedTree.stdout, file);
    const live = liveIndexEntry(liveIndex.stdout, file);
    if (stashed === null) {
      // A staged deletion: the restore removes the entry; a surviving or unresolved entry is not the deletion (round 12 F39).
      if (liveIndex.stdout.split('\0').some(record => record.length > 0 && record.slice(record.indexOf('\t') + 1) === file)) { return false; }
      continue;
    }
    if (live === null) { return false; }
    const stashedParts = stashed.split(' ');
    const liveParts = live.split(' ');
    // The mode check stays: a staged chmod carries no blob change (round 6 F4).
    if (stashedParts[0] !== liveParts[0]) { return false; }
    // The blob is the landed-plus-staged entry, not the raw stash blob: the
    // --3way restore re-applies the staged edit over the landed state, so a
    // landing that moved the path shifts the blob (PX-0122 round 7 F22).
    if (!liveBlobIsLandedPlusStashed(run, root, objectId, file, liveParts[1])) { return false; }
  }
  return true;
}

/**
 * Whether the live blob for `file` is the entry a correct `--3way` restore
 * produces. A conflicting merge or an unreadable input is never a pass.
 */
function liveBlobIsLandedPlusStashed(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string, file: string, liveOid: string): boolean {
  const baseOid = run(['rev-parse', '-q', '--verify', `${objectId}^1:${file}`]).stdout.trim();
  const headOid = run(['rev-parse', '-q', '--verify', `HEAD:${file}`]).stdout.trim();
  if (!baseOid || headOid === baseOid) {
    // A staged addition has no stash-parent blob and an unchanged landed entry
    // has no edit to merge over: compare the tree entries directly — merge-file
    // rejects binary input and would fail a restored binary (rounds 12 F39, 13 F42).
    const stashedOid = run(['rev-parse', '-q', '--verify', `${objectId}^2:${file}`]).stdout.trim();
    return stashedOid !== '' && stashedOid === liveOid;
  }
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-index-proof-'));
  try {
    const head = path.join(scratch, 'head');
    const base = path.join(scratch, 'base');
    const stashed = path.join(scratch, 'stashed');
    const live = path.join(scratch, 'live');
    if (streamTo(root, ['cat-file', 'blob', `HEAD:${file}`], head).status !== 0) { return false; }
    if (streamTo(root, ['cat-file', 'blob', baseOid], base).status !== 0) { return false; }
    if (streamTo(root, ['cat-file', 'blob', `${objectId}^2:${file}`], stashed).status !== 0) { return false; }
    if (streamTo(root, ['cat-file', 'blob', liveOid], live).status !== 0) { return false; }
    try {
      execFileSync('git', ['merge-file', '-q', '--', head, base, stashed], { stdio: 'ignore' });
    } catch {
      return false; // The staged edit conflicts with the landed state; not a clean preservation.
    }
    return fs.readFileSync(live).equals(fs.readFileSync(head));
  } catch {
    return false;
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** The stash index tree's entry for `file` as `mode oid`, or null when absent. */
function stashedIndexEntry(stdout: string, file: string): string | null {
  for (const record of stdout.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    if (tab < 0 || record.slice(tab + 1) !== file) { continue; }
    const match = /^(\d+) blob ([0-9a-f]{40,64})$/.exec(record.slice(0, tab));
    return match === null ? null : `${match[1]} ${match[2]}`;
  }
  return null;
}

/** The live index's stage-zero entry for `file` as `mode oid`, or null when absent or unresolved. */
function liveIndexEntry(stdout: string, file: string): string | null {
  for (const record of stdout.split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t');
    if (tab < 0 || record.slice(tab + 1) !== file) { continue; }
    const match = /^(\d+) ([0-9a-f]{40,64}) (\d+)$/.exec(record.slice(0, tab));
    if (match === null || match[3] !== '0') { return null; }
    return `${match[1]} ${match[2]}`;
  }
  return null;
}

/**
 * Whether a failed pop's stash counts as preserved because its full combined state —
 * tracked edits, index and untracked files — is on disk (PX-0122 F4): the proof accepts
 * the three-way merge the pop produced for every tracked path and byte-identity for every
 * untracked file before the stash is retired. A staged edit the working tree later undid
 * exists only in the stash index tree and no proof models it, and an unreadable untracked
 * tree is never a pass, so both fail closed (round 4 F4); every path the index tree changed
 * is additionally verified against the live index (round 5 F4).
 */
export function stashPreservedAfterCollision(run: (args: string[]) => ReturnType<GitReader>, root: string, objectId: string): boolean {
  if (stashContentsRestored(run, root, objectId)) { return true; }
  // The untracked tree exists exactly when the stash commit carries a third
  // parent; a failed read of it is not a pass. The raw commit header counts
  // parents without pretty-format quirks and stays locale-independent.
  const commit = run(['cat-file', 'commit', objectId]);
  if (commit.status !== 0) { return false; }
  const header = commit.stdout.split('\n\n')[0] ?? '';
  const parentCount = header.split('\n').filter(line => line.startsWith('parent ')).length;
  if (parentCount === 3) {
    const entries = untrackedTreeEntries(run, root, objectId);
    if (entries === null || !untrackedEntriesPreserved(run, root, entries)) {
      return false;
    }
  } else if (parentCount !== 2) {
    return false;
  }
  const indexTracked = run(['diff', '--name-only', '--no-renames', '-z', `${objectId}^1`, `${objectId}^2`, '--']);
  const workTracked = run(['diff', '--name-only', '--no-renames', '-z', `${objectId}^1`, objectId, '--']);
  if (indexTracked.status !== 0 || workTracked.status !== 0) { return false; }
  const paths = workTracked.stdout.split('\0').filter(Boolean);
  const indexPaths = indexTracked.stdout.split('\0').filter(Boolean);
  // Every path the index tree changed must also appear in the working-tree
  // proof below; a staged-only divergence has no landed-file or merge proof
  // and dropping would destroy its only record.
  if (indexPaths.some(file => !paths.includes(file))) { return false; }
  // And the live index must carry each staged path's landed-plus-staged entry:
  // the working-tree bytes alone prove a different version of the same path
  // (PX-0122 round 5 F4).
  if (!liveIndexCarriesStashIndex(run, root, objectId, indexPaths)) { return false; }
  return paths.every(file => stashEditPreservedInLandedFile(run, root, objectId, file)
    || stashTrackedEditPreservedInMerge(run, root, objectId, file));
}