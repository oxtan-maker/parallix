import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import * as fs from 'node:fs';
import path from 'node:path';
import { loadAdapterConfig, isStandaloneWorkflowLayout } from '../config/product-config.js';
import { bindRepositoryRoot } from '../config/repository-binding.js';
import * as gitModule from './git.js';
import {
  resolveMissionAdapter,
  missionBaseDir,
  missionBranchPrefix,
  missionBranchName,
  missionBranchRef,
  findMissionDir,
  getMissionYear,
} from '../filesystem/mission-paths.js';
export type { GitReader } from './git.js';
import type { GitReader } from './git.js';
import type { MissionId } from '../../domain/mission.js';

/** @param {string|GitReader} rootDirOrGitFn @param {GitReader|null} [maybeGitFn] */
function configuredPrimaryBranch(rootDir: string, listLocalBranches: () => string[]): string | null {
    const config = loadAdapterConfig(rootDir);
    const missions = (config.missions as Record<string, unknown>) || {};
    if (typeof missions.primaryBranch === 'string' && missions.primaryBranch.trim()) {
      const configured = missions.primaryBranch.trim();
      const branches = listLocalBranches();
      if (branches.includes(configured)) {
        return configured;
      }
      if (configured !== 'main' && configured !== 'master') {
        return configured;
      }
    }
  return null;
}

export function getPrimaryBranch(rootDirOrGitFn: string | GitReader = process.cwd(), maybeGitFn: GitReader | null = null): string {
  const rootDir = typeof rootDirOrGitFn === 'function' ? process.cwd() : rootDirOrGitFn;
  /** @type {GitReader} */
  const runner = typeof rootDirOrGitFn === 'function' ? rootDirOrGitFn : (maybeGitFn || gitModule.git);
  const listLocalBranches = () => {
    const result = runner(['-C', rootDir, 'branch', '--list', '--format=%(refname:short)', 'main', 'master']);
    return (result.stdout || '').split('\n').map((b: string) => b.trim()).filter(Boolean);
  };

  try {
    const configured = configuredPrimaryBranch(rootDir, listLocalBranches);
    if (configured) { return configured; }
  } catch (_) {
    // fall through to git-based detection
  }
  try {
    const branches = listLocalBranches();
    if (branches.includes('main')) {return 'main';}
    if (branches.includes('master')) {return 'master';}
  } catch (_) {
    // fall through
  }
  throw new Error(
    "Could not detect primary branch. Neither 'main' nor 'master' exists as a local branch."
  );
}

export function resolveMainRepo(configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): string {
  if (configuration.runtime.primaryWorktree) {return configuration.runtime.primaryWorktree;}

  const cwd = process.cwd();
  const primaryBranch = getPrimaryBranch(process.cwd(), gitModule.git);
  try {
    const lines = gitModule.git(['worktree', 'list', '--porcelain']).stdout.split('\n');
    const primaryWorktree = primaryWorktreeFromPorcelain(lines, primaryBranch);
    if (primaryWorktree) {return primaryWorktree;}
  } catch (_) {
    // ignore git errors, fall through to error
  }

  try {
    const currentBranch = gitModule.getCurrentBranch(cwd);
    const toplevel = gitModule.git(['-C', cwd, 'rev-parse', '--show-toplevel']);
    const repoRoot = (toplevel.stdout || '').trim();
    if (toplevel.status === 0 && repoRoot) {
      if (currentBranch === primaryBranch) {
        return repoRoot;
      }

      if (
        path.resolve(repoRoot) === path.resolve(cwd) &&
        isStandaloneWorkflowLayout(repoRoot) &&
        !currentBranch
      ) {
        return repoRoot;
      }
    }
  } catch (_) {
    // ignore git errors, fall through to error
  }

  throw new Error(
    `Could not resolve primary repository. No worktree on '${primaryBranch}' branch found and PRIMARY_WORKTREE is not set. ` +
    "Verify your worktree setup or set the PRIMARY_WORKTREE environment variable."
  );
}

function primaryWorktreeFromPorcelain(lines: string[], primaryBranch: string): string | null {
    const primaryWorktree = parseWorktreeTopology(lines.join('\n'))
      .find(wt => !wt.bare && wt.branch === `refs/heads/${primaryBranch}`);
    return primaryWorktree?.path ?? null;
}

export function getPrimaryWorktree(configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): string {
  return resolveMainRepo(configuration);
}

/** @param {string} slug @param {string} [mainRepo] */
export function conventionalWorktreePath(slug: string, mainRepo: string = getPrimaryWorktree()): string {
  const projectName = path.basename(mainRepo);
  const pattern = resolveMissionAdapter(mainRepo).worktreePattern;
  const rendered = pattern
    .replaceAll('<repo>', projectName)
    .replaceAll('<slug>', slug);
  return path.resolve(mainRepo, rendered);
}

/**
 * Conventional path for an auto-created *base* feature-branch worktree.
 *
 * Reuses the same mission `worktreePattern` so the path is discoverable and
 * removable with the existing tooling. The base branch name is slug-sanitised
 * (`/` → `-`) and prefixed with `base-` so it never collides with a mission
 * worktree (`mission/<slug>` → `<repo>-<slug>`).
 */
/** @param {string} baseBranch @param {string} [mainRepo] */
export function conventionalBaseWorktreePath(baseBranch: string, mainRepo: string = getPrimaryWorktree()): string {
  const safeName = String(baseBranch).replace(/[\\/]+/g, '-');
  return conventionalWorktreePath(`base-${safeName}`, mainRepo);
}

/**
 * Detect the branch HEAD is on at draft time, to be used as the mission base.
 *
 * Returns the current branch name. Returns `null` when HEAD is detached so the
 * caller falls back to `getPrimaryBranch()`. Throws when the current branch is
 * itself a mission branch (the `mission/*` prefix is reserved; nesting a mission
 * on a mission is refused).
 *
 * @param {string} [cwd]
 * @param {{ gitFn?: GitReader }} [options]
 * @returns {string|null}
 */
/** @param {string} [cwd] @param {{gitFn?: GitReader}} [options] */
export function detectLaunchBaseBranch(cwd: string = process.cwd(), options: { gitFn?: GitReader } = {}): string | null {
  /** @type {GitReader} */
  const runner = options.gitFn || gitModule.git;
  const result = runner(['-C', cwd, 'branch', '--show-current']);
  const branch = ((result && result.stdout) || '').trim();
  if (!branch) {
    return null;
  }
  const prefix = missionBranchPrefix(cwd);
  if (branch.startsWith(prefix)) {
    throw new Error(
      `Cannot launch a mission from mission branch '${branch}': the '${prefix}' prefix is reserved. ` +
      'Check out the feature branch or primary branch you want as the base before running draft.'
    );
  }
  return branch;
}

/** @param {string} content */
export function parseBaseBranchLine(content: string): string | null {
  if (!content) {return null;}
  const match = content.match(/^Base-Branch:\s*(\S+)\s*$/m);
  return match ? match[1].trim() : null;
}

/**
 * Read the `Base-Branch:` line recorded in the mission's MISSION.md.
 *
 * Reads the on-disk MISSION.md first (present in the mission worktree); when it
 * is not on disk, falls back to reading it from the mission branch via
 * `git show <branch>:<path>`. Returns `null` when no `Base-Branch:` line exists
 * (every pre-existing mission), so callers fall back to the primary branch.
 */
/** @param {string} slug @param {string} [rootDir] @param {{gitFn?: GitReader}} [options] */
export function readRecordedBaseBranch(slug: string, rootDir: string = process.cwd(), options: { gitFn?: GitReader | null } = {}): string | null {
  /** @type {GitReader | null} */
  const gitFn = options.gitFn ?? null;
  if (!slug) {return null;}

  const runner = gitFn || gitModule.git;
  const branch = missionBranchName(slug, rootDir);
  const localBase = runner(['-C', rootDir, 'config', '--get', `branch.${branch}.parallixBase`]);
  if (localBase?.status === 0 && localBase.stdout?.trim()) { return localBase.stdout.trim(); }

  const missionDir = findMissionDir(slug, rootDir);
  if (missionDir) {
    const missionPath = path.join(missionDir, 'MISSION.md');
    if (fs.existsSync(missionPath)) {
      return parseBaseBranchLine(fs.readFileSync(missionPath, 'utf8'));
    }
  }

  return readMissionBaseFromBranch(slug, rootDir, branch, runner);
}

function readMissionBaseFromBranch(slug: string, rootDir: string, branch: string, runner: GitReader): string | null {
  const baseSlugMatch = slug.match(/^(task-\d+)/i);
  const baseSlug = baseSlugMatch ? baseSlugMatch[1].toLowerCase() : slug;
  const year = getMissionYear(slug, rootDir);
  const adapterBaseDir = (path.relative(rootDir, missionBaseDir(rootDir)) || '.').split(path.sep).join('/');
  const files = Array.from(new Set([
    path.posix.join(adapterBaseDir, year, slug, 'MISSION.md'),
    path.posix.join(adapterBaseDir, year, baseSlug, 'MISSION.md')
  ]));

  for (const f of files) {
    try {
      const res = runner(['-C', rootDir, 'show', `${branch}:${f}`]);
      if (res && res.status === 0) {
        const parsed = parseBaseBranchLine(res.stdout);
        if (parsed) {return parsed;}
      }
    } catch (_) {
      // ignore and try the next candidate
    }
  }

  return null;
}

/**
 * Resolve the base branch a mission was drafted from.
 *
 * Returns the recorded `Base-Branch:` when present, otherwise `getPrimaryBranch()`
 * (the byte-identical legacy behaviour for every pre-existing mission).
 */
/** @param {string} slug @param {string} [rootDir] @param {{gitFn?: GitReader}} [options] */
export function resolveMissionBaseBranch(slug: string, rootDir: string = process.cwd(), options: { gitFn?: GitReader | null } = {}): string {
  /** @type {GitReader | null} */
  const gitFn = options.gitFn ?? null;
  const recorded = readRecordedBaseBranch(slug, rootDir, { gitFn });
  if (recorded) {return recorded;}
  return gitFn ? getPrimaryBranch(rootDir, gitFn) : getPrimaryBranch(rootDir);
}

/** @param {string} branchRef @param {GitReader} runner @param {string} mainRepo */
function findWorktreeForBranch(branchRef: string, runner: GitReader, mainRepo: string): string | null {
  const result = runner(['-C', mainRepo, 'worktree', 'list', '--porcelain']);
  return parseWorktreeTopology((result && result.stdout) || '')
    .find(entry => entry.branch === branchRef && !entry.prunable)?.path ?? null;
}

/**
 * Resolve the worktree the mission integrates back into.
 *
 * When the resolved base equals the primary branch, delegates to
 * `getPrimaryWorktree()` (untouched legacy behaviour). Otherwise returns the
 * live worktree checked out on the base branch, auto-creating one at the
 * conventional pattern path when none exists. Throws a `base branch`-bearing
 * error when the recorded base does not exist locally.
 */
/** @param {string} slug @param {{rootDir?: string, gitFn?: GitReader}} [options] */
export function resolveBaseWorktree(slug: string, options: { rootDir?: string; gitFn?: GitReader | null; configuration?: ParallixConfiguration } = {}): string {
  const rootDir = options.rootDir || process.cwd();
  /** @type {GitReader | null} */
  const gitFn = options.gitFn ?? null;
  const runner = gitFn || gitModule.git;
  const base = resolveMissionBaseBranch(slug, rootDir, { gitFn });
  const primary = gitFn ? getPrimaryBranch(rootDir, gitFn) : getPrimaryBranch(rootDir);
  if (base === primary) {
    return getPrimaryWorktree(options.configuration);
  }

  const mainRepo = getPrimaryWorktree(options.configuration);
  const baseRef = `refs/heads/${base}`;

  const existing = findWorktreeForBranch(baseRef, runner, mainRepo);
  if (existing) {return existing;}
  return checkOutBaseWorktree(slug, base, mainRepo, runner);
}

/** Read-only: throws the `base branch`-bearing error when the recorded base does not exist locally. */
export function assertLocalBaseBranch(slug: string, base: string, mainRepo: string, runner: GitReader = gitModule.git): void {
  const branchExists = runner(['-C', mainRepo, 'show-ref', '--verify', '--quiet', `refs/heads/${base}`]);
  if (!branchExists || branchExists.status !== 0) {
    throw new Error(
      `Mission ${slug} records base branch '${base}' but it does not exist locally. ` +
      `Create or fetch the '${base}' base branch before integrating.`
    );
  }
}

/**
 * Check out an existing local base branch at its conventional base worktree
 * path beside `mainRepo` — the auto-creation step of feature-branch mode.
 * Throws a `base branch`-bearing error when the branch does not exist locally.
 */
export function checkOutBaseWorktree(slug: string, base: string, mainRepo: string, runner: GitReader = gitModule.git): string {
  assertLocalBaseBranch(slug, base, mainRepo, runner);
  const worktreePath = conventionalBaseWorktreePath(base, mainRepo);
  const addResult = runner(['-C', mainRepo, 'worktree', 'add', worktreePath, base]);
  if (!addResult || addResult.status !== 0) {
    const detail = addResult ? [addResult.stdout, addResult.stderr].filter(Boolean).join('\n').trim() : '';
    throw new Error(
      `Could not create base worktree for base branch '${base}' at ${worktreePath}${detail ? ': ' + detail : '.'}`
    );
  }
  return worktreePath;
}

/** @param {string} slug @param {{cwd?: string, gitFn?: GitReader}} [options] */
/**
 * Normalize a path reported by `git worktree list --porcelain` to the checkout
 * it belongs to.
 *
 * Git derives the main worktree path from the common git dir by stripping a
 * literal `/.git` suffix, so a repository whose git dir is named anything else
 * (`.git-worktree`, for example) is reported as the git dir itself. Handing
 * that path to `git -C <path> rebase` fails with "this operation must be run in
 * a work tree", so walk up one level when the reported path is not one.
 */
function workTreeRootFor(candidate: string, runGit: GitReader): string {
  const isWorkTree = (dir: string) => {
    try {
      // A directory holding `.git` (a directory, or the file a linked worktree
      // has) is a work tree root; only the unusual layouts need git to answer.
      if (fs.existsSync(path.join(dir, '.git'))) { return true; }
      const result = runGit(['-C', dir, 'rev-parse', '--is-inside-work-tree']);
      return result.status === 0 && String(result.stdout || '').trim() === 'true';
    } catch (_) {
      return false;
    }
  };
  if (isWorkTree(candidate)) {return candidate;}
  const parent = path.dirname(candidate);
  if (parent !== candidate && isWorkTree(parent)) {return parent;}
  return candidate;
}

export interface WorktreeTopologySnapshot {
  resolveWorktree(_slug: string, _options?: { cwd?: string }): string | null;
  headForWorktree(_path: string): string | null;
  repositoryWorktrees(): readonly RepositoryWorktree[];
  /**
   * Every mission worktree path of this repository mapped to its mission id, read
   * from the same topology listing. A consumer that wants the whole map takes it
   * here instead of spawning a second `git worktree list`. Null means that the
   * shared listing failed; a successful repository with no mission worktrees is
   * represented by an empty map.
   */
  missionWorktrees(): ReadonlyMap<string, MissionId> | null;
}

export interface RepositoryWorktree {
  readonly path: string;
  readonly head: string | null;
  readonly branch: string | null;
  readonly bare: boolean;
  readonly prunable: boolean;
}

/** Parse the repository worktree topology once; all worktree consumers share this owner. */
export function parseWorktreeTopology(output: string): RepositoryWorktree[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | null = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) { entries.push(current); }
      current = { path: line.slice('worktree '.length), head: null, branch: null, bare: false, prunable: false };
    } else if (current && line === '') {
      entries.push(current);
      current = null;
    } else if (current) {
      applyWorktreeField(current, line);
    }
  }
  if (current) { entries.push(current); }
  return entries;
}

function applyWorktreeField(entry: WorktreeEntry, line: string): void {
  if (line.startsWith('HEAD ')) { entry.head = line.slice('HEAD '.length).trim() || null; }
  else if (line.startsWith('branch ')) { entry.branch = line.slice('branch '.length).trim(); }
  else if (line === 'bare') { entry.bare = true; }
  else if (line.startsWith('prunable ')) { entry.prunable = true; }
}

/** Read only the worktrees registered by the repository that owns `root`. */
export function readRepositoryWorktrees(root: string, runner: GitReader = gitModule.git): RepositoryWorktree[] {
  const listed = runner(['-C', root, 'worktree', 'list', '--porcelain']);
  if (!listed || listed.status !== 0) {
    throw new Error(String(listed?.stderr || 'git worktree list failed').split('\n')[0]);
  }
  const entries = parseWorktreeTopology(String(listed.stdout || ''));
  if (runner === gitModule.git) { bindRepositoryRoot(entries); }
  return entries;
}

export function worktreeForBranch(entries: readonly RepositoryWorktree[], branch: string): RepositoryWorktree | null {
  return entries.find(entry => entry.branch === `refs/heads/${branch}`) ?? null;
}

export function registeredWorktreeAt(entries: readonly RepositoryWorktree[], candidate: string): RepositoryWorktree | null {
  const resolved = path.resolve(candidate);
  return entries.find(entry => path.resolve(entry.path) === resolved) ?? null;
}

/** Git reports the repository's primary checkout first in porcelain topology. */
export function primaryRepositoryWorktree(entries: readonly RepositoryWorktree[]): RepositoryWorktree | null {
  return entries.find(entry => !entry.bare && !entry.prunable) ?? null;
}

export function snapshotWorktreeTopology(options: { cwd?: string; gitFn?: GitReader | null; currentBranch?: (_cwd: string) => string } = {}): WorktreeTopologySnapshot {
  const cwd = options.cwd || process.cwd();
  const runGit = options.gitFn || gitModule.git;
  const currentBranch = options.currentBranch || gitModule.getCurrentBranch;
  const normalizedRoots = new Map<string, string>();
  let branchAtCwd: string | null | undefined;
  let missionPaths: ReadonlyMap<string, MissionId> | null = null;
  let branchPrefix: string | undefined;
  const missionRefPrefix = () => branchPrefix ??= `refs/heads/${missionBranchPrefix(cwd)}`;
  let topologyAvailable = false;
  const entries: RepositoryWorktree[] = [];
  try {
    entries.push(...readRepositoryWorktrees(cwd, runGit));
    topologyAvailable = true;
  } catch { /* The branch-based cwd fallback still applies. */ }
  const heads = new Map(entries.filter(entry => !entry.prunable).map(entry => [entry.path, entry.head]));
  const currentCheckout = options.currentBranch ? null : registeredWorktreeAt(entries, cwd);

  return Object.freeze({
    repositoryWorktrees: () => entries,
    headForWorktree: (worktree: string) => heads.get(worktree) ?? null,
    missionWorktrees(): ReadonlyMap<string, MissionId> | null {
      if (!topologyAvailable) { return null; }
      if (missionPaths === null) {
        const prefix = missionRefPrefix();
        missionPaths = new Map(entries.flatMap(entry => entry.branch?.startsWith(prefix) === true
          ? [[entry.path, entry.branch.slice(prefix.length) as MissionId] as [string, MissionId]] : []));
      }
      return missionPaths;
    },
    resolveWorktree(slug: string, resolveOptions: { cwd?: string } = {}): string | null {
      const lookupCwd = resolveOptions.cwd || cwd;
      const branchRef = lookupCwd === cwd ? missionRefPrefix() + slug : missionBranchRef(slug, lookupCwd);
      const liveMatches = entries
        .filter(entry => entry.branch === branchRef && !entry.prunable)
        .map(entry => ({ ...entry, path: normalizedRoots.get(entry.path) ?? (() => {
          const root = workTreeRootFor(entry.path, runGit);
          normalizedRoots.set(entry.path, root);
          return root;
        })() }));
      const cwdMatch = liveMatches.find(entry => lookupCwd === entry.path || lookupCwd.startsWith(entry.path + '/'));
      if (cwdMatch) { return cwdMatch.path; }
      if (liveMatches[0]) { return liveMatches[0].path; }
      // The listing already ruled out this branch for the known checkout.
      if (lookupCwd === cwd && currentCheckout && !currentCheckout.bare && !currentCheckout.prunable) {
        return null;
      }
      try {
        branchAtCwd ??= currentBranch(lookupCwd);
        return branchAtCwd === branchRef.slice('refs/heads/'.length) ? lookupCwd : null;
      } catch {
        return null;
      }
    },
  });
}

export function resolveWorktree(slug: string, options: { cwd?: string; gitFn?: GitReader | null } = {}): string | null {
  const cwd = options.cwd || process.cwd();
  const runGit = options.gitFn || gitModule.git;
  const branchRef = missionBranchRef(slug, cwd);

  try {
    const liveMatches = matchingWorktrees(readRepositoryWorktrees(cwd, runGit), branchRef, runGit);
    if (liveMatches.length > 0) {
      const cwdMatch = liveMatches.find(m => cwd === m.path || cwd.startsWith(m.path + '/'));
      if (cwdMatch) {return cwdMatch.path;}
      return liveMatches[0].path;
    }
  } catch (_) {
    // fall through to branch-based cwd fallback
  }

  try {
    return gitModule.getCurrentBranch(cwd) === missionBranchName(slug, cwd) ? cwd : null;
  } catch {
    return null;
  }
}

type WorktreeEntry = { -readonly [Key in keyof RepositoryWorktree]: RepositoryWorktree[Key] };

function matchingWorktrees(entries: readonly RepositoryWorktree[], branchRef: string, runGit: GitReader): WorktreeEntry[] {
  return entries.filter(entry => entry.branch === branchRef && !entry.prunable)
    .map(entry => ({ ...entry, path: workTreeRootFor(entry.path, runGit) }));
}
