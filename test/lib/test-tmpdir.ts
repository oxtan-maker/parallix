/**
 * The temporary directory a test run gives its workers.
 *
 * tsx keeps its transpile cache in `<tmpdir>/tsx-<uid>` and, at every process
 * start, lists that whole directory and scans it linearly per module lookup.
 * Shared by every checkout on a machine, the cache grows with each edited
 * version of every file across all worktrees; at 130k entries each test worker
 * spent more CPU listing it than running its tests. A stable directory per
 * checkout keeps the cache to that checkout's own modules while staying warm
 * between runs. It lives under the system temporary directory, outside any
 * repository, so fixture Git repositories created beneath it never nest.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { diskBackedTempBase, selectDiskBackedDirectory, DISK_TEMP_FALLBACK } from '../../src/adapters/process/bulk-storage.js';
import { checkoutCacheIdentity, checkoutCacheRoot, ensureCheckoutCache, retireCheckoutCache } from '../../src/adapters/verification/checkout-cache.js';
import { defaultManifestDir } from '../../src/adapters/verification/temp-root-registry.js';
import { processStartIdentity } from '../../src/adapters/process/process-liveness.js';

export function checkoutTestTmpdir(
  executionRoot: string,
  base: string = os.tmpdir(),
  options: { create?: boolean } = {},
): string {
  if (options.create === false) { return checkoutCacheRoot(executionRoot, base); }
  return ensureCheckoutCache(executionRoot, base, {
    pid: process.pid,
    startId: processStartIdentity(process.pid),
  });
}

export function selectCoverageTempBase(executionRoot: string): string {
  const transcriptBase = process.env.PARALLIX_TEST_TRANSCRIPT_TMPDIR;
  return diskBackedTempBase(process.env.XDG_RUNTIME_DIR, [
    path.join(executionRoot, 'tmp'),
    ...(transcriptBase ? [transcriptBase] : []),
  ]);
}

export function planTestScratch(executionRoot: string, options: {
  fixtureBase?: string;
  coverageDestination?: string;
  rawCoverageDir?: string;
  fastUnit: boolean;
}): { scratchDirs: string[]; coverageTempBase?: string } {
  const stableTmpdir = checkoutTestTmpdir(executionRoot, undefined, { create: false });
  const fixtureTmpdir = checkoutTestTmpdir(executionRoot, options.fixtureBase, { create: false });
  const scratchDirs = [fixtureTmpdir, stableTmpdir];
  let coverageTempBase: string | undefined;
  if (options.coverageDestination) {
    coverageTempBase = selectCoverageTempBase(executionRoot);
    const coverageTmpdir = checkoutTestTmpdir(executionRoot, coverageTempBase, { create: false });
    scratchDirs.push(coverageTmpdir, path.join(coverageTmpdir, 'manifests'), options.coverageDestination);
    if (options.fastUnit) { scratchDirs.push(path.join(executionRoot, 'tmp')); }
  } else {
    scratchDirs.push(defaultManifestDir());
  }
  if (options.rawCoverageDir) { scratchDirs.push(path.resolve(executionRoot, options.rawCoverageDir)); }
  return { scratchDirs, coverageTempBase };
}

/**
 * Retire a cache owned by a direct disposable fixture checkout.
 *
 * Linked worktrees have an independent checkout Git directory and a shared
 * repository Git directory. Their caches belong to the real checkout
 * lifecycle and must stay warm until production worktree cleanup retires
 * them. Fixture owners call this before removing the checkout so the durable
 * identity is still available for the cache adapter's safety check.
 */
export function retireFixtureCheckoutTmpdir(executionRoot: string, base: string = os.tmpdir()): boolean {
  const identity = checkoutCacheIdentity(executionRoot);
  if (identity.checkoutGitDir !== null && identity.checkoutGitDir !== identity.repositoryGitDir) { return false; }
  return retireCheckoutCache(executionRoot, base);
}

/**
 * Keep tsx's transpile cache warm across covered invocations.
 *
 * A covered run points TMPDIR at a fresh per-invocation coverage scratch, which
 * also throws away `<tmpdir>/tsx-<uid>`: every tsx-loaded child then re-transforms
 * the whole module graph with esbuild. Measured on the pre-integration gate, one
 * CLI case's child spent 682 ms of its 1,385 ms CPU in esbuild, and the case's
 * accounted CPU fell from 1,884 ms to 873 ms once the cache was reused.
 *
 * Linking that one directory back to the checkout's stable tmp root keeps the
 * cache (and tsx's per-process build socket, which lives beside it) between
 * runs while the raw V8 coverage payloads stay per-invocation. The link, not
 * the cache, is removed with the scratch.
 */
export function linkSharedTsxCache(scratchDir: string, stableTmpdir: string): void {
  const uid = process.getuid?.();
  if (uid === undefined) { return; }
  const name = `tsx-${uid}`;
  const target = path.join(stableTmpdir, name);
  fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  try {
    fs.symlinkSync(target, path.join(scratchDir, name), 'dir');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
  }
}

/** Fixture-owned bulk storage, never the operator's shared transcript fallback. */
export function createTestTranscriptRoot(register: (_root: string) => void): string {
  const base = selectDiskBackedDirectory({
    purpose: 'Isolated test transcripts',
    candidates: [os.tmpdir(), path.join(process.env.PARALLIX_EXECUTION_ROOT || process.cwd(), 'tmp'),
      ...(process.env.PARALLIX_TEST_TRANSCRIPT_TMPDIR ? [process.env.PARALLIX_TEST_TRANSCRIPT_TMPDIR] : []), DISK_TEMP_FALLBACK],
    remedy: 'Provide a writable disk-backed checkout temporary directory.',
    runtimeDir: process.env.XDG_RUNTIME_DIR,
  });
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(base, 'parallix-test-transcripts-'));
  fs.chmodSync(root, 0o700);
  register(root);
  return root;
}

/** Native coverage is already allocated when Node loads the test bootstrap. */
export function restoreFixtureTmpdir(): void {
  if (process.env.PARALLIX_TEST_FIXTURE_TMPDIR) { process.env.TMPDIR = process.env.PARALLIX_TEST_FIXTURE_TMPDIR; }
}
