import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { SCRATCH_OWNER_FILE, legacyScratchRoots, ownedDirectory, scratchOwner, scratchOwnerAlive, type OwnerLiveness } from './temp-root-registry.js';

/** Scratch files must be strictly older than this (by mtime) to be removed. */
export const SCRATCH_RECLAIM_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const CUSTODY_NAME = /^\.parallix-reclaim-custody-[a-f0-9]{12}$/;

/** Reads a directory's filesystem capacity; supplied by the admission owner. */
export type FilesystemCapacity = (_directory: string) => { availableBytes: number; freeInodes: number };

export type CapacityReading =
  | { readonly available: true; readonly availableBytes: number; readonly freeInodes: number }
  | { readonly available: false; readonly reason: string };

export interface RetainedCandidate { readonly path: string; readonly reason: string }

/** One confirmed low-capacity mount and what the pressure pass did on it. */
export interface MountReclaimReport {
  readonly mount: string;
  readonly before: CapacityReading;
  readonly after: CapacityReading;
  readonly removedFiles: string[];
  readonly retained: RetainedCandidate[];
}

export interface ScratchPressureOptions {
  /** Filesystems admission examines; paths on one mount are examined once. */
  readonly directories: readonly string[];
  /** Temporary bases that may hold registered `px-tmp-<id>/coverage-scratch-*` roots. */
  readonly bases: readonly string[];
  readonly ownerLiveness: OwnerLiveness;
  readonly capacity: FilesystemCapacity;
  /** The admission threshold's failure detail for a reading, or null when it passes. */
  readonly shortfall: (_reading: { availableBytes: number; freeInodes: number }) => string | null;
  readonly now?: () => number;
}

/** Admission probes the nearest existing ancestor of a scratch path that is not created yet. */
function nearestExisting(directory: string): string {
  let current = path.resolve(directory);
  while (!fs.existsSync(current) && path.dirname(current) !== current) { current = path.dirname(current); }
  return current;
}

function reading(directory: string, capacity: FilesystemCapacity): CapacityReading {
  try { return { available: true, ...capacity(directory) }; }
  catch (error) { return { available: false, reason: error instanceof Error ? error.message : String(error) }; }
}

function isLow(value: CapacityReading, options: ScratchPressureOptions): boolean {
  return value.available && options.shortfall(value) !== null;
}

type Walk = { dev: number; removed: string[]; retained: RetainedCandidate[]; now: () => number; custody: string; originalRoot: string; liveness: OwnerLiveness };

/** The owner must still be a verified-ended registered worker; checked again at every removal. */
function ownerStillEnded(walk: Walk): boolean {
  const owner = scratchOwner(walk.custody, undefined, walk.originalRoot);
  return owner !== null && scratchOwnerAlive(owner, walk.liveness) === false;
}

function removeIfStillStale(file: string, before: fs.Stats, walk: Walk): void {
  const current = fs.lstatSync(file);
  if (!current.isFile() || current.ino !== before.ino || current.dev !== before.dev || current.mtimeMs !== before.mtimeMs) {
    walk.retained.push({ path: file, reason: 'file was replaced or touched during reclamation' });
    return;
  }
  if (!ownerStillEnded(walk)) { walk.retained.push({ path: file, reason: 'owner identity could not be revalidated' }); return; }
  if (walk.now() - current.mtimeMs <= SCRATCH_RECLAIM_MIN_AGE_MS) {
    walk.retained.push({ path: file, reason: 'not strictly older than 24 hours' });
    return;
  }
  fs.unlinkSync(file);
  walk.removed.push(file);
}

function visit(entry: string, walk: Walk, deferred: string[], top: boolean): void {
  const stat = fs.lstatSync(entry);
  if (stat.isSymbolicLink()) { walk.retained.push({ path: entry, reason: 'symlink is never followed' }); return; }
  if (stat.isDirectory()) {
    if (stat.dev !== walk.dev) { walk.retained.push({ path: entry, reason: 'crosses a mount boundary' }); return; }
    for (const name of fs.readdirSync(entry)) { visit(path.join(entry, name), walk, deferred, false); }
    try { fs.rmdirSync(entry); } catch { /* not empty or raced: kept */ }
    return;
  }
  if (!stat.isFile()) { walk.retained.push({ path: entry, reason: 'not a regular file' }); return; }
  if (top && path.basename(entry) === SCRATCH_OWNER_FILE) { deferred.push(entry); return; }
  const age = walk.now() - stat.mtimeMs;
  if (age <= SCRATCH_RECLAIM_MIN_AGE_MS) {
    walk.retained.push({ path: entry, reason: age < SCRATCH_RECLAIM_MIN_AGE_MS ? 'newer than 24 hours' : 'exactly 24 hours old (boundary)' });
    return;
  }
  try { removeIfStillStale(entry, stat, walk); }
  catch (error) { walk.retained.push({ path: entry, reason: `removal failed: ${(error as NodeJS.ErrnoException).code ?? 'error'}` }); }
}

/** Walk a root already in cleaner custody. The owner record goes last so each removal can recheck it. */
function reclaimCustody(custody: string, originalRoot: string, dev: number, options: ScratchPressureOptions, report: MountReclaimReport): void {
  const walk: Walk = { dev, removed: report.removedFiles, retained: report.retained, now: options.now ?? Date.now, custody, originalRoot, liveness: options.ownerLiveness };
  const deferred: string[] = [];
  for (const name of fs.readdirSync(custody)) { visit(path.join(custody, name), walk, deferred, true); }
  const remaining = fs.readdirSync(custody).filter(name => name !== SCRATCH_OWNER_FILE);
  for (const file of deferred) {
    const stat = fs.lstatSync(file);
    if (remaining.length === 0 && walk.now() - stat.mtimeMs > SCRATCH_RECLAIM_MIN_AGE_MS) { removeIfStillStale(file, stat, walk); }
    else { report.retained.push({ path: file, reason: remaining.length > 0 ? 'owner record kept while scratch files remain' : 'not strictly older than 24 hours' }); }
  }
  try { fs.rmdirSync(custody); } catch { /* retained files keep the custody root */ }
}

/** Atomic same-mount rename into cleaner custody; null with the reason when it cannot be proven. */
function takeCustody(root: string, dev: number, options: ScratchPressureOptions): { custody: string } | string {
  let before: fs.Stats;
  try { before = fs.lstatSync(root); } catch { return 'root disappeared before custody'; }
  if (!ownedDirectory(root) || fs.realpathSync(root) !== path.resolve(root)) { return 'not a directory owned by this user'; }
  if (before.dev !== dev) { return 'on a different mount'; }
  const owner = scratchOwner(root);
  if (owner === null) { return 'no registered ownership record (legacy or unregistered scratch)'; }
  const alive = scratchOwnerAlive(owner, options.ownerLiveness);
  if (alive !== false) { return alive === true ? 'owner is live' : 'owner absence cannot be confirmed'; }
  const custody = path.join(path.dirname(root), `.parallix-reclaim-custody-${randomBytes(6).toString('hex')}`);
  try { fs.renameSync(root, custody); } catch (error) { return `cannot be taken into custody: ${(error as NodeJS.ErrnoException).code ?? 'error'}`; }
  const taken = fs.lstatSync(custody);
  const recheck = scratchOwner(custody, undefined, root);
  if (taken.ino === before.ino && taken.dev === before.dev && recheck !== null && scratchOwnerAlive(recheck, options.ownerLiveness) === false) { return { custody }; }
  try { fs.renameSync(custody, root); return 'replaced or revived before custody; restored'; }
  catch { return 'replaced before custody and could not be restored'; }
}

function custodyLeftovers(bases: readonly string[]): { custody: string; root: string }[] {
  const parents = new Set<string>();
  for (const root of legacyScratchRoots(bases)) { parents.add(path.dirname(root)); }
  for (const base of bases) {
    try { for (const name of fs.readdirSync(base)) { if (/^px-tmp-[a-f0-9]{12}$/.test(name)) { parents.add(path.join(base, name)); } } } catch { /* absent base */ }
  }
  const found: { custody: string; root: string }[] = [];
  for (const parent of parents) {
    let names: string[] = [];
    try { names = fs.readdirSync(parent).filter(name => CUSTODY_NAME.test(name)); } catch { continue; }
    for (const name of names) {
      const custody = path.join(parent, name);
      try {
        const owner = JSON.parse(fs.readFileSync(path.join(custody, SCRATCH_OWNER_FILE), 'utf8')) as { root?: unknown };
        if (typeof owner.root === 'string' && path.dirname(owner.root) === parent) { found.push({ custody, root: owner.root }); }
      } catch { /* no owner record: unattributable, left alone */ }
    }
  }
  return found;
}

function reclaimMount(directory: string, dev: number, before: CapacityReading, options: ScratchPressureOptions, capacity: FilesystemCapacity): MountReclaimReport {
    const report: MountReclaimReport = { mount: directory, before, after: before, removedFiles: [], retained: [] };
    for (const { custody, root } of custodyLeftovers(options.bases)) {
      try { if (fs.lstatSync(custody).dev === dev) { reclaimCustody(custody, root, dev, options, report); } }
      catch { report.retained.push({ path: custody, reason: 'interrupted custody could not be resumed' }); }
    }
    for (const root of legacyScratchRoots(options.bases)) {
      try {
        const taken = takeCustody(root, dev, options);
        if (typeof taken === 'string') { if (!/on a different mount|disappeared/.test(taken)) { report.retained.push({ path: root, reason: taken }); } continue; }
        reclaimCustody(taken.custody, root, dev, options, report);
      } catch (error) { report.retained.push({ path: root, reason: `inspection failed: ${(error as NodeJS.ErrnoException).code ?? 'error'}` }); }
    }
  return { ...report, after: reading(directory, capacity) };
}

/**
 * Pressure pass for confirmed low-capacity mounts only. Deletion is limited to
 * registered scratch roots whose owner is verified ended and which this
 * cleaner first moves into its own custody by same-mount atomic rename;
 * anything else is retained with a reason.
 */
export function reclaimLowCapacityScratch(options: ScratchPressureOptions): MountReclaimReport[] {
  const capacity = options.capacity;
  const mounts = new Map<number | string, { directory: string; before: CapacityReading }>();
  for (const requested of options.directories) {
    const directory = nearestExisting(requested);
    let key: number | string = directory;
    try { key = fs.statSync(directory).dev; } catch { /* unreadable: its own entry reports unavailable */ }
    if (!mounts.has(key)) { mounts.set(key, { directory, before: reading(directory, capacity) }); }
  }
  const reports: MountReclaimReport[] = [];
  for (const [key, { directory, before }] of mounts) {
    if (!isLow(before, options) || typeof key !== 'number') {
      if (!before.available) { reports.push({ mount: directory, before, after: before, removedFiles: [], retained: [] }); }
      continue;
    }
    reports.push(reclaimMount(directory, key, before, options, capacity));
  }
  return reports;
}

function describe(value: CapacityReading): string {
  return value.available ? `${value.availableBytes} bytes, ${value.freeInodes} inodes` : `unavailable (${value.reason})`;
}

export function formatScratchPressureReport(report: MountReclaimReport): string[] {
  const lines = [`[scratch-pressure] mount=${report.mount}; before=${describe(report.before)}; after=${describe(report.after)}; removedFiles=${report.removedFiles.length}; retained=${report.retained.length}`];
  for (const file of report.removedFiles) { lines.push(`[scratch-pressure] removed ${file}`); }
  for (const kept of report.retained) { lines.push(`[scratch-pressure] retained ${kept.path} (${kept.reason})`); }
  return lines;
}
