import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { LINUX_O_PATH, linuxDescriptorMountId, parseLinuxMounts, readLinuxMounts } from './bulk-storage.js';
import { compareCodeUnits } from '../../domain/comparators.js';
import type { ProcessIdentity, ProcessLivenessObservation } from '../../application/ports/process-identity.js';
import type { FileUseObservation, ScratchMountObservation } from '../../application/ports/scratch-observation.js';
export type { ProcessIdentity } from '../../application/ports/process-identity.js';

export const readProcessStat = { sync: (pid: number) => fs.readFileSync(`/proc/${pid}/stat`, 'utf8') };
export const readProcessCommand = { sync: (pid: number) => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8') };
export const runNativeStartIdentity = { execFileSync };

/** Current parentage and command metadata are kernel observations, never durable state. */
export function processParentPid(pid: number): number | null {
  try {
    const stat = readProcessStat.sync(pid);
    const parent = Number(stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[1]);
    return Number.isInteger(parent) && parent > 0 ? parent : null;
  } catch { return null; }
}

export function processCommandLine(pid: number): string | null {
  try { return readProcessCommand.sync(pid).replaceAll('\0', ' '); }
  catch { return null; }
}

export function processStartIdentity(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    if (process.platform === 'linux') {
      const stat = readProcessStat.sync(pid);
      return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19] || null;
    }
    const command = process.platform === 'win32' ? 'powershell' : 'ps';
    const args = process.platform === 'win32'
      ? ['-NoProfile', '-Command', `(Get-Process -Id ${pid}).StartTime.ToUniversalTime().ToString('o')`]
      : ['-p', String(pid), '-o', 'lstart='];
    const value = runNativeStartIdentity.execFileSync(command, args, { encoding: 'utf8' }).trim();
    const time = new Date(value);
    return Number.isNaN(time.valueOf()) ? null : time.toISOString();
  } catch { return null; }
}

export function probeProcessLiveness(pid: number, identity: string | null, requireIdentity = false): boolean | null {
  try { process.kill(pid, 0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' ? false : null; }
  if (process.platform === 'linux') {
    try {
      const stat = readProcessStat.sync(pid);
      const state = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[0];
      // An unreaped process has exited and cannot still write scratch data.
      if (state === 'Z' || state === 'X') { return false; }
    } catch { /* Unreadable state cannot establish that the process exited. */ }
  }
  if (identity === null) {
    return null;
  }
  const current = processStartIdentity(pid);
  return current === null ? (requireIdentity ? null : true) : current === identity;
}

export const processLivenessProbe = probeProcessLiveness;
export function processIdentity(pid: number): ProcessIdentity | null {
  const startId = processStartIdentity(pid);
  return startId === null ? null : { pid, startId };
}
/** Observation records the PID even when the host cannot supply its start token. */
export function processIdentityForObservation(pid: number): ProcessIdentity {
  return { pid, startId: processStartIdentity(pid) };
}
export const processLivenessObservation: ProcessLivenessObservation = {
  identity: processIdentityForObservation,
  alive: ({ pid, startId }) => probeProcessLiveness(pid, startId, true),
};
export function isSameLiveProcess(pid: number, startId: string | null): boolean {
  return probeProcessLiveness(pid, startId) === true;
}

export function fileDevice(dev: bigint): string {
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & ~0xfffn);
  const minor = (dev & 0xffn) | ((dev >> 12n) & ~0xffn);
  return `${major}:${minor}`;
}

export function fileIdentity(stat: { dev: bigint; ino: bigint }): string {
  return `${fileDevice(stat.dev)}:${stat.ino}`;
}

export const scratchMountObservation: ScratchMountObservation = {
  pathOpenFlag: LINUX_O_PATH,
  descriptorMountId: linuxDescriptorMountId,
  readMounts: readLinuxMounts,
  device: fileDevice,
};

const INITIAL_PID_NAMESPACE = 'pid:[4026531836]';
const PROC_SUPER_MAGIC = 0x9fa0;

interface ProcFileUseReader {
  readText: (_file: string) => string;
  readLink: (_file: string) => string;
  entries: (_directory: string) => string[];
  descriptorNames: (_directory: string) => Iterable<string>;
  descriptorStat: (_file: string) => { dev: bigint; ino: bigint; isFile(): boolean; isDirectory(): boolean };
  procMount: () => { id: string | undefined; type: number };
  now: () => number;
}

const linuxProc: ProcFileUseReader = {
  readText: file => fs.readFileSync(file, 'utf8'),
  readLink: file => fs.readlinkSync(file),
  entries: directory => fs.readdirSync(directory),
  *descriptorNames(directory) {
    // Keep the iterator's own fd open while its entry is inspected.
    const handle = fs.opendirSync(directory);
    try {
      let entry: fs.Dirent | null;
      while ((entry = handle.readSync()) !== null) { yield entry.name; }
    } finally { handle.closeSync(); }
  },
  descriptorStat: file => fs.statSync(file, { bigint: true }),
  procMount: () => {
    const fd = fs.openSync('/proc', fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    try { return { id: linuxDescriptorMountId(fd), type: fs.statfsSync(`/proc/self/fd/${fd}`).type }; }
    finally { fs.closeSync(fd); }
  },
  now: () => performance.now(),
};

function numericEntries(reader: ProcFileUseReader, directory: string): string[] {
  return reader.entries(directory).filter(name => /^\d+$/.test(name)).sort(compareCodeUnits);
}

function hasHostProcessView(reader: ProcFileUseReader): boolean {
  const mounts = parseLinuxMounts(reader.readText('/proc/self/mountinfo'));
  const { id, type } = reader.procMount();
  const proc = mounts.find(mount => mount.id === id && mount.target === '/proc');
  return proc?.root === '/' && proc.type === 'proc' && type === PROC_SUPER_MAGIC
    && !proc.options.some(option => option.startsWith('hidepid=') && option !== 'hidepid=0' && option !== 'hidepid=off')
    && !mounts.some(mount => /^\/proc\/(?:\d+(?:\/|$)|self(?:\/|$)|thread-self(?:\/|$))/.test(mount.target))
    && reader.readLink('/proc/1/ns/pid') === INITIAL_PID_NAMESPACE
    && reader.readLink('/proc/self/ns/pid') === INITIAL_PID_NAMESPACE;
}

function taskState(reader: ProcFileUseReader, task: string): { state: string; start: string } {
  const stat = reader.readText(`${task}/stat`);
  const commEnd = stat.lastIndexOf(') ');
  const fields = stat.slice(commEnd + 2).trim().split(/\s+/);
  if (commEnd < 0 || !/^[A-Za-z]$/.test(fields[0]) || !/^\d+$/.test(fields[19])) {
    throw new Error('missing process identity');
  }
  return { state: fields[0], start: fields[19] };
}

function readTaskMappings(maps: string, match: (_identity: string, _kind: string) => void): string[] {
  const mapped = new Set<string>();
  for (const line of maps.trimEnd().split('\n')) {
    if (!line) { continue; }
    const matchLine = /^[a-f0-9]+-[a-f0-9]+\s+[r-][w-][x-][ps]\s+[a-f0-9]+\s+([a-f0-9]+):([a-f0-9]+)\s+(\d+)(?:\s|$)/i.exec(line);
    if (!matchLine) { throw new Error('incomplete process mappings'); }
    const [, major, minor, inode] = matchLine;
    if (BigInt(inode) !== 0n) {
      const identity = `${BigInt(`0x${major}`)}:${BigInt(`0x${minor}`)}:${BigInt(inode)}`;
      mapped.add(identity);
      match(identity, 'file mapping');
    }
  }
  return [...mapped].sort(compareCodeUnits);
}

function readTaskFiles(reader: ProcFileUseReader, task: string, match: (_identity: string, _kind: string) => void): string {
  const { state, start } = taskState(reader, task);
  if (state === 'Z' || state === 'X') { return `exited:${start}`; }
  const descriptors: string[] = [];
  let descriptorsReadable = true;
  try {
    for (const name of reader.descriptorNames(`${task}/fd`)) {
      try {
        const stat = reader.descriptorStat(`${task}/fd/${name}`);
        const identity = fileIdentity(stat);
        if (stat.isFile()) { match(identity, 'open descriptor'); }
        // Exclude the transient directory handle from comparisons between sweeps.
        if (!stat.isDirectory()) { descriptors.push(`${name}=${identity}`); }
      } catch { descriptorsReadable = false; }
    }
  } catch { descriptorsReadable = false; }
  const mapped = readTaskMappings(reader.readText(`${task}/maps`), match);
  const after = taskState(reader, task);
  if (!descriptorsReadable || after.start !== start || after.state === 'Z' || after.state === 'X') {
    throw new Error('process observation changed');
  }
  return JSON.stringify([start, descriptors.sort(compareCodeUnits), mapped]);
}

/** A partial proc view can supply positive evidence only. */
export function observeFileUse(identities: ReadonlySet<string>,
  reader = process.platform === 'linux' ? linuxProc : undefined): FileUseObservation {
  const active = new Map<string, string>();
  if (!reader || identities.size === 0) { return { active, complete: false }; }
  let complete = false;
  try { complete = hasHostProcessView(reader); } catch { /* Restricted proc view. */ }
  // Both sweeps share one deadline. Partial scans can still protect known matches.
  const deadline = reader.now() + 2000;
  const checkDeadline = () => {
    if (reader.now() > deadline) { throw new Error('process observation timed out'); }
  };
  const sweep = () => {
    const observations = new Map<string, string>();
    checkDeadline();
    const pids = numericEntries(reader, '/proc');
    if (!pids.includes('1')) { complete = false; }
    for (const pid of pids) {
      checkDeadline();
      const tasks = `/proc/${pid}/task`;
      try {
        const tids = numericEntries(reader, tasks);
        if (!tids.includes(pid)) { complete = false; }
        for (const tid of tids) {
          checkDeadline();
          observations.set(`${pid}/${tid}`, readTaskFiles(reader, `${tasks}/${tid}`, (identity, kind) => {
            if (identities.has(identity)) { active.set(identity, `${kind} in PID ${pid}`); }
          }));
        }
      } catch { complete = false; }
    }
    checkDeadline();
    return observations;
  };
  try {
    const first = sweep();
    if (complete) {
      const second = sweep();
      complete = complete && first.size === second.size && [...first].every(([tid, sample]) => second.get(tid) === sample)
        && hasHostProcessView(reader);
    }
  } catch { complete = false; }
  return { active, complete };
}
