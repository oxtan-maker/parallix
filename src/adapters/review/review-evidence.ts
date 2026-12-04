import { isUtf8 } from 'node:buffer';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gitHeaderPath, gitHeaderSide, gitPatchSections } from '../../domain/git-path.js';
import { EvidenceReadError, type ReadOptions, type MainCommitEvidence, type MissionInterdiff, type MissionRevision, type ReviewEvidencePort } from '../../application/ports/review-evidence.js';

const execute = promisify(execFile);
type Execute = (_file: string, _args: readonly string[], _options: { encoding: 'utf8' | 'latin1'; timeout: number; maxBuffer: number }) => Promise<{ stdout: string }>;
const OVERSIZE = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';

/**
 * Hunk positions move with every rebase and context follows main, so only the changed lines
 * identify a mission change. Each carries its file (`path<TAB>line`), which keeps the
 * interdiff attributable however far a hunk is from its file header. Sections are keyed by
 * file so each file is compared, and later budget-fitted, on its own. A pure rename has no
 * changed line, so its section is keyed by the destination named in the rename header.
 * Only Git's own headers, which precede a section's first hunk, name a file: a changed line
 * may itself read like a path header.
 */
function stablePatch(patch: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const section of gitPatchSections(patch)) {
    let file = '';
    let inHunk = false;
    const text = section.split('\n').flatMap(line => {
      if (!inHunk) { file = gitHeaderPath(line) ?? file; }
      if (line.startsWith('@@')) { inHunk = true; return []; }
      // Similarity follows main-side content, like blob ids and hunk positions.
      if (!inHunk && (line.startsWith('index ') || line.startsWith('similarity index '))) { return []; }
      return [inHunk && /^[+-]/.test(line) ? `${file}\t${line}` : line];
    }).join('\n');
    // A section without an exact file would be merged with another and fitted away unnamed.
    if (!file) { throw new EvidenceReadError('mission interdiff section has no exact path'); }
    sections.set(file, (sections.get(file) ?? '') + (text.endsWith('\n') ? text : `${text}\n`));
  }
  return sections;
}

/**
 * With core.quotePath=false, Git keeps high bytes verbatim in both names on each `diff --git`
 * line, even when it quotes ASCII escapes. Check those lines before decoding so a lossy name
 * cannot select a sibling file. Hunk content may contain invalid UTF-8 without affecting the names.
 */
function decodePatch(latin1: string): string {
  const bytes = Buffer.from(latin1, 'latin1');
  if (!isUtf8(bytes)) {
    for (const section of gitPatchSections(latin1)) {
      const [header] = section.split('\n', 1);
      if (header.startsWith('diff --git ') && !isUtf8(Buffer.from(header, 'latin1'))) {
        throw new EvidenceReadError('git patch names a file which is not valid UTF-8');
      }
    }
  }
  return bytes.toString('utf8');
}

/** Scratch files are numbered; this names each resulting section after the repository file it compares. */
// Anchored on LF only: a CR inside a changed line is content, not a line end.
const SCRATCH_HEADER = /(?<![^\n])diff --git a\/approved\/(\d+) b\/candidate\/\d+\n(?:index .*\n)?--- a\/approved\/\d+\n\+\+\+ b\/candidate\/\d+(?![^\n])/g;

/** Patch headers must not depend on the operator's diff configuration: a/ and b/ sides, whatever the global or checkout settings say. */
const DIFF_FORMAT = ['-c', 'diff.noprefix=false', '-c', 'diff.mnemonicPrefix=false', '-c', 'diff.srcPrefix=a/', '-c', 'diff.dstPrefix=b/'] as const;
// Archive requests retain blob IDs, so avoid Git's object-store-dependent default abbreviation.
const ARCHIVED_BLOB_ABBREV = ['-c', 'core.abbrev=9'] as const;

const SCRATCH_WRITES = 64;
/** Few files are open at once; every started write settles before an error leaves, so cleanup never races one. */
async function writeBounded(entries: readonly (readonly [string, string])[]): Promise<void> {
  for (let start = 0; start < entries.length; start += SCRATCH_WRITES) {
    const settled = await Promise.allSettled(entries.slice(start, start + SCRATCH_WRITES).map(([path, text]) => writeFile(path, text)));
    const failed = settled.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failed) { throw failed.reason; }
  }
}

/** Git object reads only, with bounded output and a finite child deadline; a failed read is a typed error. */
export class GitReviewEvidence implements ReviewEvidencePort {
  constructor(private readonly _worktree: string, private readonly _execute: Execute = execute as Execute) {}
  private async read(args: readonly string[], options?: ReadOptions, encoding: 'utf8' | 'latin1' = 'utf8'): Promise<string> {
    try {
      // Keep high bytes in patch headers so decodePatch can validate them before decoding.
      return (await this._execute('git', ['-C', this._worktree, '-c', 'core.quotePath=false', ...DIFF_FORMAT, ...args], { encoding, timeout: 10_000, maxBuffer: options?.unbounded ? Number.POSITIVE_INFINITY : 2_000_000 })).stdout;
    } catch (error) {
      const oversize = (error as { code?: string }).code === OVERSIZE;
      throw new EvidenceReadError(oversize ? `git ${args[0]} output exceeds the read limit` : `git ${args[0]} failed`, oversize);
    }
  }
  async tree(revision: string): Promise<readonly string[]> {
    return (await this.read(['ls-tree', '-r', '--name-only', '-z', revision])).split('\0').filter(Boolean);
  }
  async source(revision: string, path: string): Promise<string> {
    return await this.read(['show', `${revision}:${path}`]);
  }
  async diff(prior: string, candidate: string, paths: readonly string[], options?: ReadOptions): Promise<string> {
    return decodePatch(await this.read([...ARCHIVED_BLOB_ABBREV, 'diff', '--no-ext-diff', '--no-textconv', '--unified=0', prior, candidate, '--', ...paths], options, 'latin1'));
  }
  async mainCommits(beforeBaseline: string, afterBaseline: string, paths: readonly string[]): Promise<readonly MainCommitEvidence[]> {
    if (beforeBaseline === afterBaseline || !paths.length) { return []; }
    const commits = (await this.read(['log', '--format=%H', '--reverse', `${beforeBaseline}..${afterBaseline}`, '--', ...paths])).trim().split('\n').filter(Boolean);
    return await Promise.all(commits.map(async revision => ({
      revision,
      paths: (await this.read(['diff-tree', '--no-commit-id', '--name-only', '-z', '-r', revision, '--', ...paths])).split('\0').filter(Boolean),
      diff: await this.read([...ARCHIVED_BLOB_ABBREV, 'show', '--format=', '--no-ext-diff', '--no-textconv', '--unified=0', revision, '--', ...paths]),
    })));
  }
  async changedPaths(from: string, to: string): Promise<readonly string[]> {
    return (await this.read(['diff', '--name-only', '--no-renames', '-z', from, to])).split('\0').filter(Boolean);
  }
  async subjects(from: string, to: string, options?: ReadOptions): Promise<readonly string[]> {
    return (await this.read(['log', '--reverse', '--format=%h %s', `${from}..${to}`], options)).split('\n').filter(Boolean);
  }
  async mergeBase(revision: string, ref: string): Promise<string> {
    return (await this.read(['merge-base', revision, ref])).trim();
  }
  async missionInterdiff(before: MissionRevision, after: MissionRevision, options?: ReadOptions): Promise<MissionInterdiff> {
    const patch = async (side: MissionRevision) => decodePatch(await this.read(['diff', '--no-ext-diff', '--no-textconv', '--unified=0', side.baseline, side.revision], options, 'latin1'));
    const [left, right] = await Promise.all([patch(before), patch(after)]);
    const sides = { approved: stablePatch(left), candidate: stablePatch(right) };
    const files = [...new Set([...sides.approved.keys(), ...sides.candidate.keys()])].sort((a, b) => a.localeCompare(b));
    const scratch = await mkdtemp(join(tmpdir(), 'px-interdiff-'));
    try {
      for (const [side, sections] of Object.entries(sides)) {
        await mkdir(join(scratch, side));
        await writeBounded(files.map((file, index) => [join(scratch, side, String(index).padStart(6, '0')), sections.get(file) ?? ''] as const));
      }
      // --no-index exits 1 when the patches differ, which is the answer rather than a failure.
      const raw = await execute('git', [...DIFF_FORMAT, 'diff', '--no-index', '--no-renames', '--no-ext-diff', '--unified=3', 'approved', 'candidate'],
        { cwd: scratch, encoding: 'utf8', timeout: 10_000, maxBuffer: options?.unbounded ? Number.POSITIVE_INFINITY : 2_000_000 }).then(result => result.stdout, (error: { code?: unknown; stdout?: string }) => {
        if (error.code === 1 && typeof error.stdout === 'string') { return error.stdout; }
        throw new EvidenceReadError('mission interdiff failed', error.code === OVERSIZE);
      });
      const paths: string[] = [];
      const diff = raw.replace(SCRATCH_HEADER, (_header, index: string) => {
        const file = files[Number(index)];
        paths.push(file);
        // One header line per file: every further line is spent from the decision budget.
        return `diff --git ${gitHeaderSide('a', file)} ${gitHeaderSide('b', file)}`;
      });
      // A section the header rewrite did not name would carry a scratch number instead of a file: never send it on.
      if (gitPatchSections(raw).length !== paths.length) { throw new EvidenceReadError('mission interdiff has a section without an exact path'); }
      return { diff, paths };
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }
}
