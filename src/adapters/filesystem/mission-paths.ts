import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import * as fs from 'node:fs';
import path from 'node:path';
import { loadAdapterConfig } from '../config/product-config.js';
import * as gitModule from '../git/git.js';

/** @param {string} prefix */
function normalizeBranchPrefix(prefix: string): string {
  if (typeof prefix !== 'string' || !prefix.trim()) {
    return 'mission/';
  }
  return prefix.endsWith('/') ? prefix : prefix + '/';
}

export function missionAdapterDefaults() {
  return {
    baseDir: 'missions',
    branchPrefix: 'mission/',
    worktreePattern: '../<repo>-<slug>',
  };
}

export function resolveMissionAdapter(rootDir: string = process.cwd()) {
  const adapters = loadAdapterConfig(rootDir);
  const missions = (adapters.missions as Record<string, unknown>) || {};
  const defaults = missionAdapterDefaults();
  return {
    baseDir: typeof missions.baseDir === 'string' && missions.baseDir.trim()
      ? missions.baseDir
      : defaults.baseDir,
    branchPrefix: normalizeBranchPrefix(missions.branchPrefix as string || defaults.branchPrefix),
    worktreePattern: typeof missions.worktreePattern === 'string' && missions.worktreePattern.trim()
      ? missions.worktreePattern
      : defaults.worktreePattern,
  };
}

export function missionBaseDir(rootDir: string = process.cwd()): string {
  return path.resolve(rootDir, resolveMissionAdapter(rootDir).baseDir);
}

export function missionUsesYearTier(rootDir: string = process.cwd()): boolean {
  return resolveMissionAdapter(rootDir).baseDir !== missionAdapterDefaults().baseDir;
}

export function missionBranchPrefix(rootDir: string = process.cwd()): string {
  return resolveMissionAdapter(rootDir).branchPrefix;
}

/** @param {string} slug @param {string} [rootDir] */
export function missionBranchName(slug: string, rootDir: string = process.cwd()): string {
  return missionBranchPrefix(rootDir) + slug;
}

/** @param {string} slug @param {string} [rootDir] */
export function missionBranchRef(slug: string, rootDir: string = process.cwd()): string {
  return 'refs/heads/' + missionBranchName(slug, rootDir);
}

/**
 * Re-export of the single shared mission-slug validator, now owned by
 * `src/domain/mission.ts` (task-2468, F7). This file keeps the re-export so
 * existing `import … from mission-paths` callers resolve unchanged, but the
 * definition lives in the domain layer — a pure predicate over a slug string
 * with no filesystem dependency — so `execute-mission-service` imports it from
 * the domain without an application→adapter boundary edge.
 */
import { isMissionSlugCandidate, isNamespacedSlugCandidate, isPxIdentityReference } from '../../domain/mission.js';
export { isMissionSlugCandidate };

/** @param {string} branch @param {string} [rootDir] */
export function extractSlugFromBranch(branch: string, rootDir: string = process.cwd()): string | null {
  const prefix = missionBranchPrefix(rootDir);
  if (!branch || !branch.startsWith(prefix)) {return null;}
  return branch.slice(prefix.length).toLowerCase();
}

// Read both facts together so a command from a subdirectory uses the
// checkout's own branch prefix. A detached HEAD has no branch to infer.
export function currentMissionCheckout(cwd: string, allowPausedRebase = false) {
  const result = gitModule.git(['-C', cwd, 'rev-parse', '--show-toplevel', '--symbolic-full-name', 'HEAD']);
  const [root, ref] = result.stdout.trimEnd().split('\n');
  if (!root || !ref) { return null; }
  // An unborn branch has a name even though rev-parse cannot resolve HEAD.
  let branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '';
  if (result.status !== 0) {
    if (ref !== 'HEAD') { return null; }
    branch = gitModule.getCurrentBranch(root);
  } else if (ref === 'HEAD' && allowPausedRebase) {
    const paused = gitModule.detectRebaseState(root);
    if (paused.inProgress && paused.branch) { branch = paused.branch; }
  }
  const slug = extractSlugFromBranch(branch, root);
  return slug && isMissionSlugCandidate(slug) ? { root, branch, slug } : null;
}

/** Never infer a write target from a directory name or a sibling checkout. */
export function missionWriteSlug(explicit?: string): string | null {
  if (explicit !== undefined) { return isMissionSlugCandidate(explicit) ? explicit.toLowerCase() : null; }
  return currentMissionCheckout(process.cwd())?.slug ?? null;
}

/** @param {string|undefined} [slug] @param {string} [rootDir] */
export function getMissionYear(slug: string | undefined = undefined, rootDir: string = process.cwd(), configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): string {
  if (configuration.runtime.missionYearOverride) {
    return configuration.runtime.missionYearOverride;
  }

  return findMissionYear(slug, rootDir) || new Date().getFullYear().toString();
}

function findMissionYear(slug: string | undefined, rootDir: string): string | null {
  const hasExplicitConfig = fs.existsSync(path.join(rootDir, 'workflow.config.json'));
  if (!slug || (!missionUsesYearTier(rootDir) && (hasExplicitConfig || !fs.existsSync(path.join(rootDir, 'docs', 'missions'))))) { return null; }
  const baseDir = missionUsesYearTier(rootDir) ? missionBaseDir(rootDir) : path.join(rootDir, 'docs', 'missions');
  try {
    if (!fs.statSync(baseDir).isDirectory()) { return null; }
    const slugs = [slug.toLowerCase(), slug.match(/^(task-\d+)/i)?.[1]?.toLowerCase()].filter(Boolean);
    return fs.readdirSync(baseDir).filter((year) => /^\d{4}$/.test(year)).sort((a, b) => b.localeCompare(a))
      .find((year) => slugs.some((candidate) => fs.existsSync(path.join(baseDir, year, candidate!))) ) || null;
  } catch (_) { return null; }
}

/** @param {string} rootDir @param {string} slug */
export function missionDirForSlug(rootDir: string, slug: string): string {
  const parts: string[] = [missionBaseDir(rootDir)];
  if (missionUsesYearTier(rootDir)) {
    parts.push(getMissionYear(slug, rootDir));
  }
  parts.push(slug);
  return path.join(...parts);
}

/** @param {string} rootDir @param {string} slug */
export function missionPathForSlug(rootDir: string, slug: string): string {
  return path.join(missionDirForSlug(rootDir, slug), 'MISSION.md');
}

/** @param {string} slug @param {string} [rootDir] @param {{missionPath?: string}} options */
export function findMissionDir(slug: string | null | undefined, rootDir: string = process.cwd(), options: { missionPath?: string } = {}): string | null {
  const override = existingMissionPath(options.missionPath);
  if (override) { return override; }
  if (!slug) {return null;}
  const missionDir = missionDirForSlug(rootDir, slug);
  if (fs.existsSync(missionDir)) {return missionDir;}

  const baseSlug = slug.match(/^(task-\d+)/i)?.[1]?.toLowerCase();
  const baseMissionDir = baseSlug && missionDirForSlug(rootDir, baseSlug);
  if (baseMissionDir && fs.existsSync(baseMissionDir)) {return baseMissionDir;}

  return findLegacyMissionDir(slug, rootDir, baseSlug);
}

function existingMissionPath(missionPath?: string): string | null {
  if (!missionPath || !fs.existsSync(missionPath)) { return null; }
  return fs.statSync(missionPath).isDirectory() ? missionPath : path.dirname(missionPath);
}

function findLegacyMissionDir(slug: string, rootDir: string, baseSlug?: string): string | null {
  const legacyBaseDir = path.join(rootDir, 'docs', 'missions');
  if (missionUsesYearTier(rootDir) || fs.existsSync(path.join(rootDir, 'workflow.config.json')) || !fs.existsSync(legacyBaseDir)) { return null; }
  const year = getMissionYear(slug, rootDir);
  const candidates = [slug, baseSlug].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.map((candidate) => path.join(legacyBaseDir, year, candidate)).find((candidate) => fs.existsSync(candidate)) ?? null;
}

/**
 * Derive the Mission identity from a worktree directory name by testing each
 * trailing name segment against the namespace-backed domain validator, so this
 * adapter keeps no grammar of its own (PX-0045). The earlier local
 * `px-\d{4,}` branch recognized only an undotted identity, so a
 * `px-<NNNN>.<NN>` wave child worktree inferred no slug at all. The namespace
 * owner (task-2890) keeps the widened any-prefix candidate grammar out of this
 * inference: an arbitrary hyphenated directory name is not a Mission id here;
 * explicit slugs, branches and the worktree registry carry arbitrary
 * `task_prefix` ids.
 *
 * @param {string} dirName
 */
function missionSlugFromDirectoryName(dirName: string): string | null {
  for (const boundary of ['-', '.']) {
    const parts = dirName.split(boundary);
    for (let start = 0; start < parts.length; start += 1) {
      const candidate = parts.slice(start).join(boundary);
      if (isNamespacedSlugCandidate(candidate)) { return candidate.toLowerCase(); }
    }
  }
  return null;
}

/**
 * Infer mission slug from current context:
 * 1. Explicit slugCandidate (task-NNN)
 * 2. Current branch (mission/slug)
 * 3. Current directory name (mission-task-slug)
 * 4. Registered worktree branch for current directory
 *
 * An explicit candidate that the shared owner recognizes as a malformed `px-`
 * child reference resolves to null instead of falling through to the contextual
 * steps, so it never retargets the ambient Mission.
 *
 * @param {string} [slugCandidate]
 * @returns {string|null}
 */
/** @param {string} [slugCandidate] */
export function inferSlug(slugCandidate?: string): string | null {
  if (slugCandidate && isMissionSlugCandidate(slugCandidate)) {
    return slugCandidate.toLowerCase();
  }
  if (slugCandidate && isPxIdentityReference(slugCandidate)) {
    // An explicit `px-<digits>.<…>` token that the shared owner rejects is a
    // malformed child reference, not a candidate to reinterpret. Falling back
    // to branch, directory or worktree inference here would silently retarget
    // the ambient Mission, so `px depends add --slug px-0041.1` would write to
    // the wrong Mission instead of refusing (PX-0045).
    return null;
  }

  // 1. Check branch
  try {
    const branch = gitModule.getCurrentBranch();
    const fromBranch = extractSlugFromBranch(branch);
    if (fromBranch) {return fromBranch;}
  } catch (_) {
    // ignore
  }

  // 3. Check directory name
  const cwd = process.cwd();
  const fromDirectory = missionSlugFromDirectoryName(path.basename(cwd));
  if (fromDirectory) {
    return fromDirectory;
  }


  // 3. Check worktree registry
  try {
    const lines = gitModule.git(['worktree', 'list', '--porcelain']).stdout.split('\n');
    let currentPath: string | null = null;
    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        currentPath = line.slice('worktree '.length).trim();
      } else if (line.startsWith('branch ') && currentPath === cwd) {
        const branch = line.slice('branch '.length).trim();
        const shortBranch = branch.replace(/^refs\/heads\//, '');
        const fromBranch = extractSlugFromBranch(shortBranch, cwd);
        if (fromBranch) {return fromBranch;}
      } else if (line === '') {
        currentPath = null;
      }
    }
  } catch (_) {
    // ignore
  }

  return null;
}

/** @param {string} missionDir */
export function findCheckpoints(missionDir: string): string[] {
  const files = fs.readdirSync(missionDir);
  return files
    .filter(f => /^(CHECKPOINT_|CP-\d+).*\.md$/i.test(f))
    .sort(compareCheckpointFiles)
    .map(f => path.join(missionDir, f));
}

/** @param {string} a @param {string} b */
export function compareCheckpointFiles(a: string, b: string): number {
  const aOrder = checkpointOrder(a);
  const bOrder = checkpointOrder(b);

  if (aOrder !== bOrder) {
    return aOrder - bOrder;
  }

  return a.localeCompare(b);
}

/** @param {string} filename */
export function checkpointOrder(filename: string): number {
  const numericMatch = filename.match(/(?:CP-|CHECKPOINT_)(\d+)/i);
  if (numericMatch) {
    return Number(numericMatch[1]);
  }

  return Number.MAX_SAFE_INTEGER;
}

/** @param {string} filePath */
export function getFirstLine(filePath: string): string {
  const content = fs.readFileSync(filePath, 'utf8');
  return content.split('\n')[0].replace(/^#+\s*/, '').trim();
}

/** @param {string} missionDir */
export function readMissionFile(missionDir: string): string {
  return fs.readFileSync(path.join(missionDir, 'MISSION.md'), 'utf8');
}

/** @param {string} [slug] */
export function missionTitle(slug?: string | null): string | null {
  if (!slug) {return null;}
  const missionDir = findMissionDir(slug);
  if (!missionDir) {return null;}

  const missionPath = path.join(missionDir, 'MISSION.md');
  if (!fs.existsSync(missionPath)) {return null;}

  const firstLine = fs.readFileSync(missionPath, 'utf8').split('\n')[0] || '';
  return firstLine.replace(/^#\s*Mission:\s*/i, '').trim() || null;
}

export const SUPPORTED_VERIFY_AREAS = new Set(['docs', 'workflow', 'web', 'server', 'auth', 'android', 'k8s', 'deps', 'all']);

/** @param {string} [area] */
export function normalizeVerifyArea(area: string | undefined): string {
  if (!area) {return 'docs';}
  if (area === 'auth-server') {return 'auth';}
  return area;
}

/** @param {string} content */
export function detectMissionAreaFromContent(content: string): string {
  const gateMatch = content.match(
    /(?:^|\s)(?:\.{1,2}\/[\w.\/-]+\.(?:sh|bash|py|rb)|\.{1,2}\/[a-z][\w-]*)\s+([a-zA-Z0-9_-]+)\s*(?:$|\n)/m
  );
  return normalizeVerifyArea(gateMatch ? gateMatch[1] : 'docs');
}

export function findMissionArea(missionDir: string): string {
  const missionPath = path.join(missionDir, 'MISSION.md');
  if (!fs.existsSync(missionPath)) {return 'docs';}

  const content = fs.readFileSync(missionPath, 'utf8');
  return detectMissionAreaFromContent(content);
}
