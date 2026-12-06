import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DISK_TEMP_FALLBACK, LINUX_O_PATH, linuxDescriptorMountId } from '../../src/adapters/process/bulk-storage.js';
import { observeFileUse, probeProcessLiveness, scratchMountObservation } from '../../src/adapters/process/process-liveness.js';
import { readFilesystemCapacity, RUNNER_HEALTH_MIN_BYTES } from '../../src/adapters/process/test-memory-cgroup.js';
import { checkoutCacheIdentity, retireCheckoutCache } from '../../src/adapters/verification/checkout-cache.js';
import { assessScratchPressure, type TempRootRecoveryReport } from '../../src/adapters/verification/temp-root-registry.js';
import { formatScratchPressureReport, reclaimLowCapacityScratch } from '../../src/adapters/verification/scratch-pressure-reclaim.js';
import { scratchFilesystem } from '../../src/adapters/verification/scratch-filesystem.js';
import { retireFixtureCheckoutTmpdir } from './test-tmpdir.js';

function cleanupRunnerTempRoots(manifestDir: string, checkout?: {
  readonly executionRoot: string;
  readonly checkoutCacheBases: readonly string[];
}) {
  try {
    if (fs.existsSync(manifestDir)) {
      const roots = new Set<string>();
      for (const entry of fs.readdirSync(manifestDir)) {
        if (!entry.endsWith('.json')) { continue; }
        try {
          const recorded = JSON.parse(fs.readFileSync(path.join(manifestDir, entry), 'utf8'));
          if (Array.isArray(recorded)) { recorded.forEach(root => roots.add(root)); }
        } catch (_) {}
      }
      for (const root of roots) {
        try {
          retireFixtureCheckoutTmpdir(root);
          fs.rmSync(root, { recursive: true, force: true });
        } catch (_) {}
      }
      fs.rmSync(manifestDir, { recursive: true, force: true });
    }
  } catch (_) {}
  if (checkout === undefined) { return; }
  // A no-Git execution root is a disposable runner stand-in. Real checkouts,
  // including linked worktrees, keep their isolated cache until checkout
  // retirement owns it.
  const identity = checkoutCacheIdentity(checkout.executionRoot);
  if (identity.checkoutGitDir !== null || identity.repositoryGitDir !== null) { return; }
  for (const base of checkout.checkoutCacheBases) { retireCheckoutCache(identity.checkoutPath, base); }
}

/**
 * Temporary bases where covered runners keep (or kept) their coverage scratch:
 * the system temporary directory and the disk-backed fallback (TASK-2816).
 */
function legacyCoverageBases(): string[] {
  return [...new Set([os.tmpdir(), ...(process.platform === 'win32' ? [] : [DISK_TEMP_FALLBACK])])];
}

/** Report what recovery kept instead of silently leaving it behind. */
function reportUnresolvedTempRoots(report: TempRootRecoveryReport, write: (_line: string) => void = line => { console.error(line); }): void {
  if (report.reclaimed.length > 0) { write(`[temp-root-recovery] reclaimed ${report.reclaimed.length} abandoned temporary root(s)`); }
  if (report.unresolved.length === 0) { return; }
  const examples = report.unresolved.slice(0, 3).map(({ root, reason }) => `${root} (${reason})`);
  const omitted = report.unresolved.length - examples.length;
  const preview = examples.join('; ');
  const details = preview.length <= 800 ? preview : `${preview.slice(0, 799)}…`;
  write(`[temp-root-recovery] kept ${report.unresolved.length} unresolved temporary root(s): ${details}${omitted > 0 ? `; ${omitted} more` : ''}`);
}

/** Tie the low-capacity reading to the mount that will be assessed. */
export function readScratchCapacity(directory: string): ReturnType<typeof readFilesystemCapacity> {
  if (process.platform !== 'linux') { return readFilesystemCapacity(directory); }
  try {
    const fd = fs.openSync(directory, LINUX_O_PATH);
    try {
      const reading = readFilesystemCapacity(`/proc/self/fd/${fd}`);
      if (reading.availableBytes < RUNNER_HEALTH_MIN_BYTES || reading.freeInodes === 0) {
        reading.mountId = linuxDescriptorMountId(fd);
      }
      return reading;
    } finally { fs.closeSync(fd); }
  } catch { return readFilesystemCapacity(directory); }
}

export function reportScratchPressure(executionRoot: string, directory: string, mountId?: string): string {
  const pkg: { name?: unknown } = JSON.parse(fs.readFileSync(path.join(executionRoot, 'package.json'), 'utf8'));
  if (pkg.name !== '@magnusekdahl/parallix') { return ''; }
  const { mount, findings } = assessScratchPressure(directory, {
    bases: legacyCoverageBases(),
    ownerLiveness: (pid, start) => probeProcessLiveness(pid, start, true),
    observe: observeFileUse,
    filesystem: (dir, now) => {
      if (mountId === undefined) { throw new Error('capacity mount identity unavailable'); }
      const disk = scratchFilesystem(dir, now, scratchMountObservation);
      if (disk.mount.id !== mountId) { throw new Error('capacity mount changed'); }
      return disk;
    },
    disposableRoots: process.env.PARALLIX_TEST_DISPOSABLE_ROOTS?.split(path.delimiter).filter(Boolean),
    protectedPaths: [executionRoot, ...[
      process.env.XDG_RUNTIME_DIR, process.env.PARALLIX_HOME,
      process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'),
      process.env.XDG_DATA_HOME ?? path.join(os.homedir(), '.local', 'share'),
      process.env.XDG_STATE_HOME ?? path.join(os.homedir(), '.local', 'state'),
    ].filter((dir): dir is string => Boolean(dir))],
  });
  const lines = [`[temp-root-recovery] pressure mount=${mount === null ? 'unknown' : JSON.stringify(mount)}`];
  for (const status of ['stale', 'active', 'unresolved'] as const) {
    const matches = findings.filter(finding => finding.status === status);
    lines.push(`[temp-root-recovery] ${status}=${matches.length}`);
    for (const { path: file, ageHours, reason } of matches.slice(0, 5)) {
      const age = ageHours === undefined ? '' : `, age=${ageHours.toFixed(2)}h`;
      lines.push(`  ${JSON.stringify(file)} (${reason.replace(/[\r\n]/g, ' ')}${age})`);
    }
  }
  return lines.join('\n');
}

/**
 * Reclaim verified stale scratch on confirmed low-capacity admission mounts and
 * report it. Returns the retained paths so later startup recovery in the same
 * invocation keeps them.
 */
function reclaimAdmissionScratch(directories: readonly string[], bases: readonly string[], write: (_line: string) => void = line => { console.error(line); }): Set<string> {
  const retained = new Set<string>();
  try {
    for (const report of reclaimLowCapacityScratch({ directories, bases, ownerLiveness: probeProcessLiveness, capacity: readFilesystemCapacity, shortfall: reading => reading.availableBytes >= RUNNER_HEALTH_MIN_BYTES && reading.freeInodes > 0 ? null : 'below admission minimum' })) {
      formatScratchPressureReport(report).forEach(write);
      report.retained.forEach(entry => retained.add(path.resolve(entry.path)));
    }
  } catch (_) { /* admission still decides */ }
  return retained;
}

function signalExitCode(signal: NodeJS.Signals) {
  return 128 + (os.constants.signals[signal] || 0);
}

export { cleanupRunnerTempRoots, legacyCoverageBases, reclaimAdmissionScratch, reportUnresolvedTempRoots, signalExitCode };
