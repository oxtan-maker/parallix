import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whether a dirty same-file edit merges cleanly with the payload the mission
 * lands (PX-0122). The probe is a byte-faithful three-way `git merge-file`
 * over copies in a private temporary directory outside the repository: it
 * never reads or writes the operator's checkout and never creates a blob in
 * the receiving object store, so no unreachable probe objects remain. Blob
 * bytes go to disk through redirected `cat-file`, so files above the Git
 * adapter's capture bound probe like any other file.
 *
 * `ancestorSpec` null covers a path the ancestor never had: the probe then
 * requires the dirty copy to be byte-identical to the payload, which the
 * stash-and-restore path preserves exactly. A failed scratch creation is an
 * error the caller treats as a path-specific preservation failure; a conflict,
 * an unreadable copy, a non-regular representation (a symlink type change the
 * merge machinery cannot verify), an entry whose type or exec bit disagrees
 * with the payload the landing writes, or a payload the mission deletes is
 * `false`.
 */
const REGULAR_FILE = 0o100000;
const FILE_TYPE_BITS = 0o170000;
type GitCall = (args: string[]) => string;
type BlobFileWriter = (name: string, spec: string) => string;

/**
 * The payload blob's mode for `filePath`, or null when the mission holds no
 * blob there. The landing writes this mode, so the dirty and staged copies
 * must agree with it on type and exec bit before the overlap is allowed.
 */
function payloadMode(git: GitCall, missionSpec: string, filePath: string): number | null {
  const treeSpec = missionSpec.slice(0, missionSpec.length - filePath.length - 1);
  const listed = git(['ls-tree', '-z', treeSpec, '--', `:(literal)${filePath}`]);
  const entry = listed.split('\0').find(Boolean);
  const match = entry ? /^(\d+) blob ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(entry) : null;
  if (!match || match[3] !== filePath) { return null; }
  return parseInt(match[1], 8);
}

/**
 * The staged blob for `filePath`, or null when the index entry is missing, an
 * unresolved stage above 0, a glob collision, or a type/exec disagreement with
 * the payload. The literal pathspec keeps `a[1].txt` from resolving to `a1.txt`.
 */
function stagedBlobSpec(git: GitCall, filePath: string, payloadExecutable: boolean): string | null {
  const listed = git(['ls-files', '--stage', '-z', '--', `:(literal)${filePath}`]);
  const entry = listed.split('\0').find(Boolean);
  const match = entry ? /^(\d+) ([0-9a-f]{40,64}) (\d+)\t([\s\S]+)$/.exec(entry) : null;
  if (!match || match[4] !== filePath || match[3] !== '0') { return null; }
  const indexMode = parseInt(match[1], 8);
  if ((indexMode & FILE_TYPE_BITS) !== REGULAR_FILE) { return null; }
  if (Boolean(indexMode & 0o111) !== payloadExecutable) { return null; }
  return match[2];
}

/**
 * The checkout's effective attribute state for `filePath`, queried by the actual
 * filename: `git check-attr` takes a filename, not a pathspec, so the
 * `:(literal)` magic would query a different path and miss the attributes
 * entirely (PX-0122 round 5 F14). The scratch merge-file does not read
 * .gitattributes, so a path the receiving checkout would merge through a driver
 * or as binary (`-merge`, `merge=binary`) restores with semantics the proof
 * cannot model and stays a collision. `normalizeEol` marks the text-attribute
 * paths whose working-tree copy git smudges to CRLF while the ancestor and
 * payload blobs stay in the canonical LF form the stash merges (round 5 F17).
 * `filterActive` marks a configured clean or smudge filter: the filter rewrites
 * the bytes between the worktree and the stash (PX-0122 round 7 F21), and the
 * raw-bytes scratch merge cannot verify the transformed representation, so the
 * path stays a collision.
 * `identActive` marks the ident attribute: the worktree copy carries expanded
 * `$Id:` markers the canonical blobs do not (PX-0122 round 8 F25), and the
 * comparison must collapse them to the canonical form git cleans back on
 * check-in. `encoding` marks the configured working-tree-encoding: the
 * worktree copy arrives in that encoding while the stash records canonical
 * UTF-8, so the comparison decodes it first and an undecodable encoding stays
 * a collision (PX-0122 round 10 F32).
 */
/** The parsed `check-attr` state for one path: merge driver, text mode, eol, filter, ident, encoding. */
function parseCheckoutAttributes(attrs: string): { mergeLines: number; mergeDefault: boolean; text: string; eolActive: boolean; filterActive: boolean; identActive: boolean; encoding: string } {
  let mergeLines = 0;
  let mergeDefault = true;
  let text = '';
  let eolActive = false;
  let filterActive = false;
  let identActive = false;
  let encoding = '';
  for (const line of attrs.split('\n').filter(Boolean)) {
    // `<path>: <attr>: <value>`; the path may contain ': ', so the attribute
    // and value are the last two segments.
    const parts = line.split(': ');
    if (parts.length < 2) { continue; }
    const value = parts.pop() ?? '';
    const attr = parts.pop() ?? '';
    if (attr === 'merge') { mergeLines++; mergeDefault = value === 'unspecified'; }
    if (attr === 'text') { text = value; }
    // An eol attribute enables text conversion even when text is unspecified
    // (PX-0122 round 9 F28): the working-tree copy is smudged to the configured
    // line ending while the stash records the canonical LF form.
    if (attr === 'eol' && ['crlf', 'lf'].includes(value)) { eolActive = true; }
    if (attr === 'filter' && !['unset', 'unspecified'].includes(value)) { filterActive = true; }
    if (attr === 'ident' && value === 'set') { identActive = true; }
    if (attr === 'working-tree-encoding' && value !== 'unspecified') { encoding = value; }
  }
  return { mergeLines, mergeDefault, text, eolActive, filterActive, identActive, encoding };
}

/**
 * The working-tree-encoding state the probe can model. git stores the canonical
 * UTF-8 form in the stash while the worktree copy carries the configured
 * encoding, so the comparison must decode it first (PX-0122 round 10 F32);
 * UTF-8 is the default and converts nothing, and any other configured encoding
 * stays an unverifiable collision.
 */
function checkoutEncoding(value: string): 'none' | 'utf16le' | 'unsupported' {
  const normalized = value.toLowerCase();
  if (normalized === '' || normalized === 'unspecified' || normalized === 'utf-8') { return 'none'; }
  return normalized === 'utf-16le' ? 'utf16le' : 'unsupported';
}

/**
 * git's working-tree-encoding clean: the worktree copy arrives in the configured
 * encoding while the ancestor and payload blobs are canonical UTF-8, so the
 * probe and the restore proof compare the decoded form. git writes UTF-16LE
 * without a BOM; a BOM-carrying copy cleans back to the same canonical bytes.
 */
export function decodeWorkingTreeEncoding(buffer: Buffer, encoding: string): Buffer {
  if (encoding !== 'utf16le') { return buffer; }
  const decoded = buffer.toString('utf16le');
  return Buffer.from(decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded, 'utf8');
}

export function checkoutAttributes(git: GitCall, filePath: string): { mergeDefault: boolean; normalizeEol: boolean; filterActive: boolean; identActive: boolean; encoding: 'none' | 'utf16le' | 'unsupported' } {
  let attrs: string;
  try {
    attrs = git(['check-attr', 'merge', 'text', 'eol', 'filter', 'ident', 'working-tree-encoding', '--', filePath]);
  } catch {
    return { mergeDefault: false, normalizeEol: false, filterActive: false, identActive: false, encoding: 'unsupported' }; // An unreadable attribute state is unverifiable.
  }
  const parsed = parseCheckoutAttributes(attrs);
  // core.autocrlf converts without any .gitattributes. Git reads the boolean
  // aliases `yes`, `on` and `1` as enabled, case-insensitively, and `input`
  // converts on commit; the canonical form the stash records is LF in every
  // case, and an explicit text attribute wins over the config fallback
  // (PX-0122 rounds 6 F17 and 11 F35).
  let autocrlf = false;
  try {
    autocrlf = ['true', 'yes', 'on', '1', 'input'].includes(git(['config', '--get', 'core.autocrlf']).trim().toLowerCase());
  } catch {
    // Unset or unreadable: no config-driven conversion.
  }
  // The effective default merge driver must be the text merge the scratch
  // models: merge.default=binary or a custom driver changes how a divergent
  // path merges when the stash pops, which the raw scratch merge cannot verify
  // (PX-0122 round 8 F24).
  let defaultDriverVerifiable = true;
  try {
    const driver = git(['config', '--get', 'merge.default']).trim();
    defaultDriverVerifiable = driver === '' || driver === 'text';
  } catch {
    // Unset or unreadable: the built-in text driver applies.
  }
  return {
    mergeDefault: parsed.mergeDefault && parsed.mergeLines > 0 && defaultDriverVerifiable,
    // The text attribute, core.autocrlf, or an eol attribute each put the
    // working-tree copy into a smudged line ending the canonical blobs do not
    // carry, so the comparison must normalize it (rounds 5/6 F17, round 9 F28).
    normalizeEol: parsed.text === 'set' || parsed.text === 'auto' || (parsed.text === 'unspecified' && (autocrlf || parsed.eolActive)),
    filterActive: parsed.filterActive,
    identActive: parsed.identActive,
    encoding: checkoutEncoding(parsed.encoding),
  };
}

/**
 * Git's ident clean (gitattributes): on each worktree line, every byte sequence
 * that starts with `$Id:` and ends with the next `$` collapses to `$Id$` in the
 * canonical blob. A proof that compares the worktree copy against canonical
 * blobs must collapse the expanded markers first (PX-0122 round 8 F25).
 */
export function collapseIdKeywords(buffer: Buffer): Buffer {
  return Buffer.from(
    buffer.toString('binary').split('\n').map(line => line.replace(/\$Id:[^$]*\$/g, '$Id$')).join('\n'),
    'binary',
  );
}

/** Git's text heuristic for conversion: a NUL byte in the first 8000 bytes marks binary. */
export function bufferLooksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8000).includes(0);
}

/**
 * Whether the .gitattributes files governing `filePath` are stable between the
 * worktree and HEAD. The restore merges under the committed attribute state:
 * the stash removes the dirty attribute override, so a worktree-only rule
 * change (a committed `-merge` overridden to `!merge`, an added or deleted
 * attribute file) makes the proof's merge semantics unverifiable and the path
 * stays a collision (PX-0122 round 6 F14). Unversioned attribute sources
 * ($GIT_DIR/info/attributes, core.attributesFile) are identical for the stash
 * and the restore, so they carry no such drift.
 */
function governingAttributeFilesAreStable(git: GitCall, filePath: string): boolean {
  let dir = path.posix.dirname(filePath);
  for (;;) {
    const attrFile = dir === '.' ? '.gitattributes' : `${dir}/.gitattributes`;
    let status: string;
    try {
      status = git(['status', '--porcelain=v1', '-z', '--', attrFile]);
    } catch {
      return false; // An unreadable attribute state is unverifiable.
    }
    if (status.split('\0').some(Boolean)) { return false; } // Dirty or untracked governing file.
    if (dir === '.') { return true; }
    dir = path.posix.dirname(dir);
  }
}

/**
 * Whether the mission introduces .gitattributes changes through the landing.
 * The landing writes the payload's attribute files over the checkout's, so a
 * changed .gitattributes can give the path merge semantics the scratch proof
 * never saw; such a path stays a collision (PX-0122 round 5 F14). The byte
 * identity branch merges nothing, so it carries no such risk.
 */
function landingIntroducesAttributeChanges(git: GitCall, missionSpec: string, ancestorSpec: string | null): boolean {
  if (ancestorSpec === null) { return false; }
  const missionRev = missionSpec.slice(0, missionSpec.indexOf(':'));
  const baseRev = ancestorSpec.slice(0, ancestorSpec.indexOf(':'));
  let changed: string;
  try {
    changed = git(['diff', '--name-only', '-z', baseRev, missionRev, '--', '.gitattributes', ':(glob)**/.gitattributes']);
  } catch {
    return true; // An unreadable attribute diff is unverifiable.
  }
  return changed.split('\0').some(Boolean);
}

/**
 * Whether one dirty copy merges cleanly against the payload: byte-identity when
 * the ancestor had no blob, otherwise a three-way `git merge-file` over scratch
 * copies whose conflict count must be zero.
 */
function copyMergesCleanly(git: GitCall, blobFile: BlobFileWriter, copyFile: string, theirs: string, ancestorSpec: string | null, probeDir: string, normalizeEol: boolean, identActive: boolean, encoding: string): boolean {
  let ours: Buffer;
  try {
    ours = fs.readFileSync(copyFile);
  } catch {
    // A payload path missing from the working tree cannot be preserved.
    return false;
  }
  // The working-tree copy arrives in the configured working-tree encoding
  // while the ancestor and payload blobs are canonical UTF-8: merge-file would
  // see UTF-16 bytes with embedded NULs beside UTF-8 blobs and report a
  // collision over clean text edits (PX-0122 round 10 F32). The staged index
  // blob is already canonical and carries no encoding.
  ours = decodeWorkingTreeEncoding(ours, encoding);
  if (identActive) {
    // The worktree copy carries the expanded $Id markers the canonical blobs
    // do not: git cleans them back on check-in, so both the byte-identity and
    // the scratch-merge comparison must see the canonical form (round 8 F25).
    ours = collapseIdKeywords(ours);
  }
  const canonicalizeEol = (buffer: Buffer): Buffer =>
    Buffer.from(buffer.toString('binary').split('\r\n').join('\n'), 'binary');
  const normalizeCopy = normalizeEol && !bufferLooksBinary(ours);
  if (normalizeCopy) {
    // Compare the same canonical representation git stashes and merges: the
    // working-tree copy carries the CRLF smudge (text attributes or
    // core.autocrlf), while git stores binary-looking files raw and the copy
    // must not be touched (round 5 F17, round 6 F17).
    ours = canonicalizeEol(ours);
  }
  if (!ancestorSpec) {
    // Nothing to three-way merge against: only byte-identical local work
    // survives the landing unchanged.
    return ours.equals(fs.readFileSync(theirs));
  }
  const base = blobFile(`base-${path.basename(copyFile)}`, ancestorSpec);
  const oursFile = path.join(probeDir, `ours-${path.basename(copyFile)}`);
  fs.writeFileSync(oursFile, ours);
  const merged = path.join(probeDir, `merged-${path.basename(copyFile)}`);
  fs.writeFileSync(merged, ours);
  // git stashes the working copy in the existing blob's representation, so a
  // CRLF blob committed before a text attribute stays CRLF beside the CRLF
  // working copy (round 12 F40). Materialize the ancestor and payload in the
  // same canonical LF form as the working copy so the scratch merge sees the
  // region edits instead of a whole-file line-ending change.
  let baseArg = base;
  let theirsArg = theirs;
  if (normalizeCopy) {
    const baseRaw = fs.readFileSync(base);
    const theirsRaw = fs.readFileSync(theirs);
    // The stash merges against the ancestor blob's representation while the
    // landing writes the payload: a mission that renormalizes the line endings
    // lands bytes differing from the stash base on every raw line, and the pop
    // can leave the path unmerged. The canonical-LF comparison erases exactly
    // that whole-file change, so mismatched representations stay a collision
    // instead of landing an unprovable restore (PX-0122 round 13 F41).
    const baseHasCrlf = !canonicalizeEol(baseRaw).equals(baseRaw);
    const theirsHasCrlf = !canonicalizeEol(theirsRaw).equals(theirsRaw);
    if (baseHasCrlf !== theirsHasCrlf) { return false; }
    baseArg = path.join(probeDir, `base-lf-${path.basename(copyFile)}`);
    fs.writeFileSync(baseArg, canonicalizeEol(baseRaw));
    theirsArg = path.join(probeDir, 'theirs-lf');
    fs.writeFileSync(theirsArg, canonicalizeEol(theirsRaw));
  }
  let status = 0;
  try {
    git(['merge-file', '--', merged, baseArg, theirsArg]);
  } catch (error) {
    // merge-file exits with the conflict count; anything else is a probe failure.
    const code = (error as { status?: number | null }).status;
    status = typeof code === 'number' ? code : -1;
  }
  return status === 0;
}

export function regionMergeIsClean(rootDir: string, ancestorSpec: string | null, missionSpec: string, filePath: string, staged: boolean): boolean {
  const git = (args: string[], options: { stdio?: Parameters<typeof execFileSync>[2] extends infer O ? O extends { stdio?: infer S } ? S : never : never } = {}) =>
    execFileSync('git', ['-C', rootDir, ...args], { encoding: 'utf8', stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'] });
  const probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-0122-region-'));
  const openDescriptors: number[] = [];
  try {
    const blobFile = (name: string, spec: string) => {
      const target = path.join(probeDir, name);
      // The descriptor stays open until the probe ends: execFileSync writes
      // through it and no capture bound applies, but the long-lived Web process
      // must not accumulate descriptors across repeated probes.
      const descriptor = fs.openSync(target, 'w');
      openDescriptors.push(descriptor);
      git(['cat-file', 'blob', spec], { stdio: ['ignore', descriptor, 'pipe'] });
      return target;
    };
    const theirs = blobFile('theirs', missionSpec);
    // The operator's edited side: the working tree copy, plus the staged copy
    // when the entry is staged-then-modified, because the stash restores both.
    const workFile = path.join(rootDir, filePath);
    let workStat: fs.Stats;
    try {
      // lstat refuses a symlink or special representation: merging the link
      // target's bytes would verify a regular file the checkout does not hold,
      // and the restore of a type change against the landed file can strand an
      // unmerged checkout.
      workStat = fs.lstatSync(workFile);
    } catch {
      return false;
    }
    if (!workStat.isFile()) { return false; }
    // The landing writes the payload's mode. A type or exec-bit disagreement
    // between the dirty copy and the payload strands the restore even when the
    // bytes match (an executable local script against a non-executable payload).
    const payload = payloadMode(git, missionSpec, filePath);
    if (payload === null || (payload & FILE_TYPE_BITS) !== REGULAR_FILE) { return false; }
    const payloadExecutable = Boolean(payload & 0o111);
    if (Boolean(workStat.mode & 0o111) !== payloadExecutable) { return false; }
    // The restore runs through the checkout's merge drivers under the
    // committed attribute state; a non-default merge attribute, a dirty
    // attribute override the stash would remove, or attribute files the
    // landing introduces makes the scratch proof unverifiable.
    const attributes = checkoutAttributes(git, filePath);
    if (!attributes.mergeDefault) { return false; }
    // A configured filter rewrites the bytes between the worktree and the
    // stash, so the raw scratch merge never sees the representation git stores;
    // the path stays a collision instead of landing an unverifiable restore
    // (PX-0122 round 7 F21).
    if (attributes.filterActive) { return false; }
    // A configured encoding the probe cannot decode leaves the comparison
    // unverifiable, so the path stays a collision (PX-0122 round 10 F32).
    if (attributes.encoding === 'unsupported') { return false; }
    if (!governingAttributeFilesAreStable(git, filePath)) { return false; }
    if (landingIntroducesAttributeChanges(git, missionSpec, ancestorSpec)) { return false; }
    // Each copy carries its own encoding: the worktree copy arrives smudged
    // into the configured encoding, while the staged index blob is already the
    // canonical form git stores.
    const copies: Array<[string, string]> = [[workFile, attributes.encoding]];
    if (staged) {
      const stagedSpec = stagedBlobSpec(git, filePath, payloadExecutable);
      if (stagedSpec === null) { return false; }
      copies.push([blobFile('ours-index', stagedSpec), 'none']);
    }
    return copies.every(([copy, encoding]) => copyMergesCleanly(git, blobFile, copy, theirs, ancestorSpec, probeDir, attributes.normalizeEol, attributes.identActive, encoding));
  } finally {
    for (const descriptor of openDescriptors) {
      try { fs.closeSync(descriptor); } catch { /* already closed */ }
    }
    fs.rmSync(probeDir, { recursive: true, force: true });
  }
}