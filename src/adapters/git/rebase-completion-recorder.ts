import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { git, type GitReader } from './git.js';
import type { RepositoryMetadataWriter } from '../../application/ports/repository-metadata.js';
import type { CompletedRebaseLineage } from '../../domain/integration-validation-policy.js';
import { verificationEquivalentRevision, verificationInputSignature } from './revision-equivalence.js';

type RebaseGitReader = (...args: Parameters<GitReader>) => Pick<ReturnType<GitReader>, 'status' | 'stdout'>;
const COMPLETION_LOG = 'rebase-completions.jsonl';

export interface RebaseCompletion {
  from: string;
  to: string;
  branch: string;
  mappings: Array<[string, string]>;
  /**
   * Identity of the branch update this completion attests: see `movementPin`. A reader re-reads
   * that row, so a later repeat of the same endpoints, a deleted or moved row, or a row that
   * replaced it leaves the record proving nothing.
   */
  movement?: string;
}

/**
 * Identity of one branch reflog row: its one-based position plus a digest of its text (endpoints,
 * committer, time and subject). Removing an older row moves the position, and a replacement row
 * carries other text, so a completion cannot be paired with a different update of the branch.
 */
export function movementPin(row: string, position: number): string {
  return `${position}:${createHash('sha256').update(row).digest('hex')}`;
}

function gitText(root: string, args: string[], gitRunner: RebaseGitReader = git): string {
  const result = gitRunner(['-C', root, ...args]);
  if (result.status !== 0) { throw new Error(`Git metadata unavailable (${args[0]})`); }
  return result.stdout.trim();
}

function stateDirectory(root: string, gitRunner: RebaseGitReader = git): string {
  return path.join(gitText(root, ['rev-parse', '--absolute-git-dir'], gitRunner), 'parallix');
}

export function rebaseInProgress(root: string, gitRunner: RebaseGitReader = git): boolean {
  return hasRebaseInProgress(path.dirname(stateDirectory(root, gitRunner)));
}

function hasRebaseInProgress(gitDirectory: string): boolean {
  return ['rebase-merge', 'rebase-apply'].some(name => fs.existsSync(path.join(gitDirectory, name)));
}

export function readRebaseCompletions(root: string, gitRunner: RebaseGitReader = git): RebaseCompletion[] {
  try { return readCompletionLog(stateDirectory(root, gitRunner)); }
  catch { return []; }
}

/** Each line stands alone: a torn or unreadable one attests nothing and hides no other completion. */
function readCompletionLog(state: string): RebaseCompletion[] {
  let log: string;
  try { log = fs.readFileSync(path.join(state, COMPLETION_LOG), 'utf8'); }
  catch { return []; }
  return log.split('\n').flatMap(line => {
    try {
      const record = JSON.parse(line) as RebaseCompletion | null;
      return record && typeof record === 'object' ? [record] : [];
    } catch { return []; }
  });
}

/**
 * Persist the fast-forward that one managed `git rebase` performed on `branch`,
 * which Git completes without running post-rewrite. The invocation ran under a
 * unique reflog action, so the branch reflog proves what it did: its finish
 * entry contains both the previous tip and the target it landed on.
 * Anything the invocation did not move, or that is not a strict
 * descendant of its start, leaves no edge. Endpoints are real revisions with no
 * rewrite mappings, and hook-written records stay as they are.
 */
export function recordCompletedFastForward(root: string, branch: string, action: string,
  gitRunner: RebaseGitReader = git): boolean {
  try {
    const located = gitRunner(['-C', root, 'rev-parse', '--git-path', `logs/refs/heads/${branch}`]);
    // Without a files reflog (or with logging off) there is no proof, so no edge.
    if (located.status !== 0) { return false; }
    const lines = fs.readFileSync(path.resolve(root, located.stdout.trim()), 'utf8').split('\n');
    const move = provenFastForward(lines, `refs/heads/${branch}`, action);
    if (!move || gitRunner(['-C', root, 'merge-base', '--is-ancestor', move.from, move.to]).status !== 0) { return false; }
    const state = stateDirectory(root, gitRunner);
    const file = path.join(state, COMPLETION_LOG);
    fs.mkdirSync(state, { recursive: true });
    appendCompletion(file, { ...move, branch, mappings: [] });
    return true;
  } catch { return false; }
}

/**
 * Append one record on its own line, even after a torn one. Only the last byte is read,
 * so the cost does not grow with the log. The post-rewrite hook does the same.
 */
function appendCompletion(file: string, record: RebaseCompletion): void {
  const log = fs.openSync(file, 'a+', 0o600);
  try {
    const { size } = fs.fstatSync(log);
    const last = Buffer.alloc(1);
    const torn = size > 0 && fs.readSync(log, last, 0, 1, size - 1) === 1 && last[0] !== 10;
    fs.writeFileSync(log, `${torn ? '\n' : ''}${JSON.stringify(record)}\n`);
  } finally { fs.closeSync(log); }
}

/**
 * Both endpoints come from the one tagged reflog update, `<old> <new> <ident>\t<subject>`:
 * the tip the ref held when Git replaced it, and the target it landed on. The
 * newest matching update wins; neighbouring entries are never consulted. The row
 * identity travels with the record as the pin for the update it attests.
 */
function provenFastForward(lines: readonly string[], ref: string, action: string): { from: string; to: string; movement: string } | null {
  const finish = `${action} (finish): ${ref} onto `;
  for (let i = lines.length - 1; i >= 0; i--) {
    const [head, subject = ''] = lines[i].split('\t');
    const [from, to] = head.split(' ');
    if (subject.startsWith(finish) && subject.slice(finish.length) === to) {
      return revision(from) && revision(to) && from !== to ? { from, to, movement: movementPin(lines[i], i + 1) } : null;
    }
  }
  return null;
}

const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value);

function recordedStep(branch: string, record: RebaseCompletion): boolean {
  return Boolean(record) && revision(record.from) && revision(record.to) && record.from !== record.to
    && record.branch === branch && Array.isArray(record.mappings);
}

/**
 * The completed rebases of `branch` that carry `from` to `to`, or null. Each
 * step must start where the previous coverage ended, up to bookkeeping, so an
 * implementation edit outside a rebase breaks the lineage. Rebase content is
 * not compared: upstream changes and resolved conflicts are carried.
 */
export function completedRebaseLineage(root: string, branch: string, from: string, to: string,
  gitRunner: RebaseGitReader = git, through?: string): CompletedRebaseLineage | null {
  return readCompletedLineage(root, branch, from, to, readRebaseCompletions(root, gitRunner), gitRunner, through);
}

interface BranchLog {
  /** `old new` per reflog row in the order Git performed them; null for an unreadable row. */
  readonly keys: readonly (string | null)[];
  /** The reflog rows as written. */
  readonly rows: readonly string[];
  /** The branch has no reflog file at all, as with `core.logAllRefUpdates=false`. */
  readonly absent?: boolean;
}

function branchLog(root: string, branch: string, gitRunner: RebaseGitReader): BranchLog {
  try {
    const located = gitRunner(['-C', root, 'rev-parse', '--git-path', `logs/refs/heads/${branch}`]);
    if (located.status !== 0) { return { keys: [], rows: [] }; }
    const rows = fs.readFileSync(path.resolve(root, located.stdout.trim()), 'utf8').split('\n');
    const keys = rows.map(line => {
      const [old, next] = line.split('\t')[0].split(' ');
      return revision(old) && revision(next) ? `${old} ${next}` : null;
    });
    return { keys, rows };
  } catch (error) { return { keys: [], rows: [], absent: (error as NodeJS.ErrnoException).code === 'ENOENT' }; }
}

const stepKey = (record: RebaseCompletion): string => `${record?.from} ${record?.to}`;

/**
 * The completion attesting each branch update, by reflog row. The pin is the position and
 * digest of the row recorded with the completion, so a later repeat of the same endpoints
 * cannot borrow an older record, and a deleted, replaced or rewritten row leaves the record
 * proving nothing. A completion written before pins existed counts only while its endpoints
 * name one update. Rows and claims are indexed once, so the work stays linear in the log.
 */
function pinnedUpdates(completions: readonly RebaseCompletion[], log: BranchLog): Map<number, RebaseCompletion> {
  const claims = new Map<string, number>();
  for (const record of completions) { claims.set(stepKey(record), (claims.get(stepKey(record)) ?? 0) + 1); }
  const rowsByKey = new Map<string, number[]>();
  log.keys.forEach((key, row) => {
    if (key === null) { return; }
    const rows = rowsByKey.get(key);
    if (rows) { rows.push(row); } else { rowsByKey.set(key, [row]); }
  });
  const pinned = new Map<number, RebaseCompletion>();
  for (const record of completions) {
    const key = stepKey(record);
    if (record.movement !== undefined) {
      const row = typeof record.movement === 'string' ? /^([1-9]\d{0,8}):/.exec(record.movement)?.[1] : undefined;
      const position = row === undefined ? -1 : Number(row) - 1;
      if (log.keys[position] === key && movementPin(log.rows[position], position + 1) === record.movement) { pinned.set(position, record); }
      continue;
    }
    const rows = rowsByKey.get(key);
    if (claims.get(key) === 1 && rows?.length === 1) { pinned.set(rows[0], record); }
  }
  return pinned;
}

/** One movement of the mission branch, attested when a completed rebase made it. */
interface Movement {
  readonly from: string;
  readonly to: string;
  readonly record?: RebaseCompletion;
}

/**
 * The branch's movements oldest first, from its reflog. A branch without one offers only its
 * hook-written rewrites in log order, between the two revisions asked about; a managed
 * fast-forward is never recorded there.
 */
function branchMovements(completions: readonly RebaseCompletion[], log: BranchLog, from: string, to: string): (Movement | null)[] {
  if (log.absent) {
    const movements: Movement[] = [];
    let tip = from;
    for (const record of completions) {
      if (record.movement !== undefined || !record.mappings.length) { continue; }
      movements.push({ from: tip, to: record.from }, { from: record.from, to: record.to, record });
      tip = record.to;
    }
    return [...movements, { from: tip, to }];
  }
  const pinned = pinnedUpdates(completions, log);
  return log.keys.slice(0, log.rows.at(-1) === '' ? -1 : undefined).map((key, row) => {
    if (key === null) { return null; }
    const [old, next] = key.split(' ');
    return { from: old, to: next, record: pinned.get(row) };
  });
}

/** The completed rebases behind a covered revision, newest first. */
interface Trail { readonly record: RebaseCompletion; readonly previous: Trail | null }
interface Covered { readonly revision: string; readonly trail: Trail | null; readonly passed: boolean }

function trailSteps(root: string, trail: Trail, gitRunner: RebaseGitReader): CompletedRebaseLineage | null {
  const steps: { from: string; to: string }[] = [];
  for (let current: Trail | null = trail; current; current = current.previous) {
    const { from, to } = current.record;
    if (gitRunner(['-C', root, 'rev-list', '--no-walk', `${from}^{commit}`, `${to}^{commit}`]).status !== 0) { return null; }
    steps.push({ from, to });
  }
  return steps.reverse();
}

/**
 * Follow the actual branch updates through the latest arrival at the candidate. A completion
 * carries the evidence only if its own source was covered. A return to a covered tip or its
 * Backlog-only sibling discards coverage of the path the branch left.
 */
function followBranch(root: string, movements: readonly (Movement | null)[], from: string, to: string,
  through: string | undefined, gitRunner: RebaseGitReader): CompletedRebaseLineage | null {
  const equivalent = (left: string, right: string) => verificationEquivalentRevision(root, left, right, gitRunner);
  const history: Covered[] = [];
  const covered = new Map<string, number>();
  const signatures = new Map<string, string | null>();
  const siblings = new Map<string, number[]>();
  let indexed = 0;
  const signature = (revisionId: string): string | null => {
    if (!signatures.has(revisionId)) {
      signatures.set(revisionId, verificationInputSignature(root, revisionId, gitRunner)?.exact ?? null);
    }
    return signatures.get(revisionId) ?? null;
  };
  // Build the sibling index only when adjacent revisions fail the ordinary bookkeeping check.
  const siblingOf = (next: string): number | undefined => {
    const target = signature(next);
    if (target === null) { return undefined; }
    while (indexed < history.length) {
      const key = signature(history[indexed].revision);
      if (key !== null) {
        const matches = siblings.get(key);
        if (matches) { matches.push(indexed); } else { siblings.set(key, [indexed]); }
      }
      indexed += 1;
    }
    const sibling = siblings.get(target)?.at(-1);
    return sibling !== undefined && equivalent(history[sibling].revision, next) ? sibling : undefined;
  };
  const rewind = (length: number): void => {
    while (history.length > length) {
      const { revision: departed } = history.pop()!;
      covered.delete(departed);
      if (indexed > history.length) {
        indexed = history.length;
        const key = signatures.get(departed) ?? null;
        const matches = key === null ? undefined : siblings.get(key);
        matches?.pop();
      }
    }
  };
  const cover = (next: string, trail: Trail | null, passed: boolean): void => {
    covered.set(next, history.length);
    history.push({ revision: next, trail, passed: passed || (through !== undefined && equivalent(next, through)) });
  };
  let position: string | undefined;
  let carried: Trail | null = null;
  const arrive = (next: string, record?: RebaseCompletion): void => {
    const standing = history.at(-1);
    if (next === from) {
      rewind(0);
      cover(next, null, through === undefined);
    } else if (standing) {
      const prior = covered.get(next);
      if (record) {
        if (prior !== undefined) { rewind(prior); }
        cover(next, { record, previous: standing.trail }, standing.passed);
      } else if (prior !== undefined) {
        rewind(prior + 1);
      } else if (equivalent(standing.revision, next)) {
        cover(next, standing.trail, standing.passed);
      } else {
        const sibling = siblingOf(next);
        const earlier = sibling === undefined ? undefined : history[sibling];
        rewind(sibling === undefined ? 0 : sibling + 1);
        if (earlier) { cover(next, earlier.trail, earlier.passed); }
      }
    }
    position = next;
    const arrival = history.at(-1);
    if (next === to) { carried = arrival?.passed ? arrival.trail : null; }
  };
  for (const movement of movements) {
    if (!movement) { rewind(0); position = undefined; carried = null; continue; }
    // Missing rows cannot supply continuity, but a later update can start at the tested revision.
    if (movement.from !== position) { rewind(0); arrive(movement.from); }
    if (movement.to !== position) { arrive(movement.to, movement.record); }
  }
  return carried ? trailSteps(root, carried, gitRunner) : null;
}

/** Lineage over the branch's own movements and the completions that attest them. */
function readCompletedLineage(root: string, branch: string, from: string, to: string,
  completions: readonly RebaseCompletion[], gitRunner: RebaseGitReader, through?: string): CompletedRebaseLineage | null {
  const recorded = completions.filter(record => recordedStep(branch, record));
  if (!recorded.length) { return null; }
  return followBranch(root, branchMovements(recorded, branchLog(root, branch, gitRunner), from, to),
    from, to, through, gitRunner);
}

/** Lineage on the checked-out branch, with the optional source branch pinned by the review. */
export function completedRebaseLineageForCheckout(root: string, from: string, to: string,
  gitRunner: RebaseGitReader = git, options: { sourceBranch?: string; through?: string } = {}): CompletedRebaseLineage | null {
  if (!revision(from) || !revision(to)) { return null; }
  try {
    const state = stateDirectory(root, gitRunner);
    const completions = readCompletionLog(state);
    // Without a completed rebase there is no lineage to check against HEAD.
    if (!completions.length) { return null; }
    const branch = gitRunner(['-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    const checkedOut = branch.stdout.trim();
    if (branch.status !== 0 || !checkedOut || (options.sourceBranch !== undefined && checkedOut !== options.sourceBranch)
      || hasRebaseInProgress(path.dirname(state))) { return null; }
    return readCompletedLineage(root, checkedOut, from, to, completions, gitRunner, options.through);
  } catch { return null; }
}

/** Track a particular rewritten commit within a candidate, even if it was below the old tip. */
export function rebasedCommitInCandidate(root: string, original: string, candidate: string, gitRunner: RebaseGitReader = git): string | null {
  try {
    const branch = gitText(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], gitRunner);
    if (!revision(original) || !revision(candidate) || rebaseInProgress(root, gitRunner)) { return null; }
    const ancestor = (from: string, to: string) => gitRunner(['-C', root, 'merge-base', '--is-ancestor', from, to]).status === 0;
    let included = original;
    for (const record of readRebaseCompletions(root, gitRunner)) {
      if (!recordedStep(branch, record)) { continue; }
      const mapped = record.mappings.find(pair => Array.isArray(pair) && pair[0] === included)?.[1];
      if (!revision(mapped) || !ancestor(included, record.from) || !ancestor(mapped, record.to)) { continue; }
      included = mapped;
      if (ancestor(included, candidate)) { return included; }
    }
    return null;
  } catch { return null; }
}

const GIT_HOOKS = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit', 'pre-merge-commit',
  'prepare-commit-msg', 'commit-msg', 'post-commit', 'pre-rebase', 'post-checkout',
  'post-merge', 'pre-push', 'pre-receive', 'update', 'proc-receive', 'post-receive',
  'post-update', 'reference-transaction', 'push-to-checkout', 'pre-auto-gc',
  'sendemail-validate', 'fsmonitor-watchman', 'p4-changelist', 'p4-prepare-changelist',
  'p4-post-changelist', 'p4-pre-submit', 'post-index-change',
];

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

function linkOriginalHooks(hooks: string, previous: string): void {
  fs.mkdirSync(hooks, { recursive: true });
  const names = new Set(GIT_HOOKS);
  try { for (const name of fs.readdirSync(previous)) { if (name !== 'post-rewrite') { names.add(name); } } }
  catch { /* A new repository may not have a hooks directory. */ }
  for (const name of names) {
    const target = path.join(hooks, name);
    const source = path.join(previous, name);
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink() && fs.readlinkSync(target) !== source) { fs.unlinkSync(target); }
    if (!fs.lstatSync(target, { throwIfNoEntry: false })) { fs.symlinkSync(source, target); }
  }
}

/** Install a worktree-local hook overlay; original hook files stay in place.
 * The generated recorder is plain Node ESM, so npm installations need no tsx
 * loader, source checkout, globally installed px, or human-readable Git output.
 */
export function ensureRebaseCompletionRecorder(root: string, metadata: RepositoryMetadataWriter): void {
  const state = stateDirectory(root);
  const hooks = path.join(state, 'hooks');
  const metadataPath = path.join(state, 'hook-overlay.json');
  let previous: string;
  const configured = git(['-C', root, 'config', '--path', '--get', 'core.hooksPath']);
  const current = configured.status === 0 ? path.resolve(root, configured.stdout.trim()) : null;
  if (current === hooks) {
    previous = (JSON.parse(fs.readFileSync(metadataPath, 'utf8')) as { previous: string }).previous;
  } else {
    previous = current ?? path.resolve(root, gitText(root, ['rev-parse', '--git-common-dir']), 'hooks');
  }
  if (previous === hooks) { throw new Error('Original Git hook path unavailable'); }
  // Enabling per-worktree configuration must not reinterpret a shared explicit
  // core.worktree setting. Such unusual layouts retain ordinary cache misses.
  if (git(['-C', root, 'config', '--local', '--get', 'core.worktree']).status === 0) {
    throw new Error('Cannot install worktree hooks over shared core.worktree');
  }
  const extension = git(['-C', root, 'config', '--local', '--type=bool', '--get-all', 'extensions.worktreeConfig']);
  const worktreeConfigEnabled = extension.status === 0 && extension.stdout.trim() === 'true';
  const installedHooks = worktreeConfigEnabled && current === hooks
    ? git(['-C', root, 'config', '--worktree', '--path', '--get-all', 'core.hooksPath']) : null;
  linkOriginalHooks(hooks, previous);
  const recorder = path.join(state, 'record-rewrite.mjs');
  const source = `
import fs from 'node:fs';
import path from 'node:path';
import cp from 'node:child_process';
import { createHash } from 'node:crypto';
const input = fs.readFileSync(0);
const original = ${JSON.stringify(path.join(previous, 'post-rewrite'))};
let status = 0;
try {
  fs.accessSync(original, fs.constants.X_OK);
  status = cp.spawnSync(original, process.argv.slice(2), { input, stdio: ['pipe', 'inherit', 'inherit'] }).status || 0;
} catch {}
if (process.argv[2] === 'rebase') {
  try {
    const read = args => cp.execFileSync('git', args, { encoding: 'utf8', env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } }).trim();
    const mappings = input.toString('utf8').trim().split('\\n').filter(Boolean).map(line => line.trim().split(/\\s+/).slice(0, 2));
    const record = { from: read(['rev-parse', 'ORIG_HEAD']), to: read(['rev-parse', 'HEAD']),
      branch: read(['symbolic-ref', '--quiet', '--short', 'HEAD']), mappings };
    // Pin the record to the branch update this rebase just performed, so a later reader cannot pair it
    // with a different movement of the same branch. With no matching row the record stays unambiguous only.
    try {
      // Git prints this path relative to the hook's working directory, so resolve it against that.
      const rows = fs.readFileSync(path.resolve(read(['rev-parse', '--git-path', 'logs/refs/heads/' + record.branch])), 'utf8').split('\\n');
      for (let i = rows.length - 1; i >= 0; i--) {
        const [was, now] = rows[i].split('\\t')[0].split(' ');
        if (was === record.from && now === record.to) {
          record.movement = (i + 1) + ':' + createHash('sha256').update(rows[i]).digest('hex');
          break;
        }
      }
    } catch {}
    // A torn final line must not be joined by this record.
    const log = ${JSON.stringify(path.join(state, COMPLETION_LOG))};
    const file = fs.openSync(log, 'a+', 0o600);
    try {
      const size = fs.fstatSync(file).size;
      const last = Buffer.alloc(1);
      const torn = size > 0 && fs.readSync(file, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      fs.writeFileSync(file, (torn ? '\\n' : '') + JSON.stringify(record) + '\\n');
    } finally { fs.closeSync(file); }
  } catch { process.stderr.write('Parallix: could not record completed rebase; verification and integration gates will run again.\\n'); }
}
process.exitCode = status;
`;
  fs.writeFileSync(recorder, source, { mode: 0o600 });
  fs.writeFileSync(path.join(hooks, 'post-rewrite'), `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(recorder)} "$@"\n`, { mode: 0o700 });
  // Preserve the original hook path across interrupted overlay refreshes.
  metadata.writeJson(metadataPath, { previous }, { mode: 0o600 });
  if (!worktreeConfigEnabled) { gitText(root, ['config', '--local', 'extensions.worktreeConfig', 'true']); }
  if (installedHooks?.status !== 0 || path.resolve(root, installedHooks.stdout.trim()) !== hooks) {
    gitText(root, ['config', '--worktree', 'core.hooksPath', hooks]);
  }
}
