import fs from 'node:fs';
import path from 'node:path';
import { git, type GitReader } from './git.js';
import type { RepositoryMetadataWriter } from '../../application/ports/repository-metadata.js';
import type { CompletedRebaseLineage } from '../../domain/integration-validation-policy.js';
import { verificationEquivalentRevision } from './revision-equivalence.js';

type RebaseGitReader = (...args: Parameters<GitReader>) => Pick<ReturnType<GitReader>, 'status' | 'stdout'>;

export interface RebaseCompletion {
  from: string;
  to: string;
  branch: string;
  mappings: Array<[string, string]>;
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
  const gitDirectory = path.dirname(stateDirectory(root, gitRunner));
  return ['rebase-merge', 'rebase-apply'].some(name => fs.existsSync(path.join(gitDirectory, name)));
}

export function readRebaseCompletions(root: string, gitRunner: RebaseGitReader = git): RebaseCompletion[] {
  try {
    return fs.readFileSync(path.join(stateDirectory(root, gitRunner), 'rebase-completions.jsonl'), 'utf8')
      .split('\n').filter(Boolean).map(line => JSON.parse(line) as RebaseCompletion);
  } catch { return []; }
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
  let covered = from;
  let reachedWaypoint = through === undefined;
  const steps: { from: string; to: string }[] = [];
  for (const record of readRebaseCompletions(root, gitRunner)) {
    if (!recordedStep(branch, record) || !verificationEquivalentRevision(root, covered, record.from, gitRunner)
      || gitRunner(['-C', root, 'rev-list', '--no-walk', `${record.from}^{commit}`, `${record.to}^{commit}`]).status !== 0) { continue; }
    // Git invokes post-rewrite only after completion. It may drop already
    // upstream commits, so the covered HEAD need not occur in its mapping list.
    covered = record.to;
    steps.push({ from: record.from, to: record.to });
    if (!reachedWaypoint && through && verificationEquivalentRevision(root, covered, through, gitRunner)) {
      reachedWaypoint = true;
      covered = through;
    }
    if (reachedWaypoint && verificationEquivalentRevision(root, covered, to, gitRunner)) { return steps; }
  }
  return null;
}

/** Lineage on the checked-out branch, with the optional source branch pinned by the review. */
export function completedRebaseLineageForCheckout(root: string, from: string, to: string,
  gitRunner: RebaseGitReader = git, options: { sourceBranch?: string; through?: string } = {}): CompletedRebaseLineage | null {
  try {
    const branch = gitRunner(['-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD']);
    const checkedOut = branch.stdout.trim();
    if (branch.status !== 0 || !checkedOut || (options.sourceBranch !== undefined && checkedOut !== options.sourceBranch)
      || !revision(from) || !revision(to) || rebaseInProgress(root, gitRunner)) { return null; }
    return completedRebaseLineage(root, checkedOut, from, to, gitRunner, options.through);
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
import cp from 'node:child_process';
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
    fs.appendFileSync(${JSON.stringify(path.join(state, 'rebase-completions.jsonl'))}, JSON.stringify(record) + '\\n', { mode: 0o600 });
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
