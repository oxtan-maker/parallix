import fs from 'node:fs';
import path from 'node:path';
import type { FileUseObservation, ObserveFileUse, ScratchMountObservation } from '../../application/ports/scratch-observation.js';

const STALE_AGE_NS = 24n * 60n * 60n * 1_000_000_000n;
const IDENTITY_FILESYSTEMS = new Set(['ext4', 'xfs', 'tmpfs']);
const PROTECTED_PATHS = ['/boot', '/etc', '/proc', '/sys', '/run', '/var/lib', '/var/log', '/usr'];
const SERVICE_ENTRIES = new Set(['.git', '.ssh', 'bus', 'dbus', 'gnupg', 'keyring', 'parallix-terminal', 'pulse', 'systemd', 'wayland-0', 'pipewire-0']);

export function withinPath(parent: string, child: string): boolean {
  return child === parent || child.startsWith(parent.endsWith('/') ? parent : `${parent}/`);
}

export function scratchPathProtection(protectedPaths: readonly string[]): (_file: string) => boolean {
  const paths = [...PROTECTED_PATHS, ...protectedPaths].map(dir => path.resolve(dir));
  return file => paths.some(dir => withinPath(dir, file) || withinPath(file, dir))
    || file.split('/').some(part => SERVICE_ENTRIES.has(part));
}

const fdPath = (fd: number) => `/proc/self/fd/${fd}`;

function withDescriptor<T>(file: string, flags: number, visit: (_fd: number) => T): T {
  const fd = fs.openSync(file, flags);
  try { return visit(fd); } finally { fs.closeSync(fd); }
}

const statFd = (fd: number) => fs.fstatSync(fd, { bigint: true });
const owned = (stat: fs.BigIntStats) => Number(stat.uid) === process.getuid?.();
const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

export interface OldScratchFile {
  path: string;
  identity: string;
  fingerprint: string;
  ageHours: number;
  links: bigint;
}

export interface ScratchFinding { path: string; status: 'active' | 'stale' | 'unresolved'; reason: string; ageHours?: number }
export type PressureOwnership = 'active' | 'disposable' | 'unresolved';

function classifyScratchFile(file: OldScratchFile, use: FileUseObservation, knownActive: boolean,
  comparableMappings: boolean, problem?: string): ScratchFinding {
  const active = knownActive ? 'live or retained Parallix owner' : use.active.get(file.identity);
  if (!problem && active) { return { path: file.path, ageHours: file.ageHours, status: 'active', reason: active }; }
  problem ??= !comparableMappings ? 'file mapping identity cannot be verified on this filesystem'
    : !use.complete ? 'process visibility is incomplete (stale requires the host PID namespace and full proc access, typically root or CAP_SYS_PTRACE)'
    : file.links > 1n ? 'file has other hard links' : undefined;
  return { path: file.path, ageHours: file.ageHours, status: problem ? 'unresolved' : 'stale',
    reason: problem ?? 'verified disposable, with no observed process use' };
}

export function scratchFilesystem(pressuredPath: string, nowMs: number, kernel: ScratchMountObservation) {
  const openFlags = kernel.pathOpenFlag | fs.constants.O_NOFOLLOW;
  const fileIdentity = (stat: fs.BigIntStats) => `${kernel.device(stat.dev)}:${stat.ino}`;
  const fingerprint = (stat: fs.BigIntStats) => `${fileIdentity(stat)}:${stat.ctimeNs}:${stat.mtimeNs}`;

  // Pin every ancestor instead of checking a path and later following it.
  function withPath<T>(absolute: string, visit: (_fd: number) => T): T {
    let fd = fs.openSync('/', openFlags | fs.constants.O_DIRECTORY);
    try {
      const parts = path.resolve(absolute).split('/').filter(Boolean);
      for (const [index, part] of parts.entries()) {
        const flags = index === parts.length - 1 ? openFlags : openFlags | fs.constants.O_DIRECTORY;
        const next = fs.openSync(`${fdPath(fd)}/${part}`, flags);
        fs.closeSync(fd);
        fd = next;
      }
      return visit(fd);
    } finally { fs.closeSync(fd); }
  }

  const mounts = kernel.readMounts();
  const mount = withPath(pressuredPath, fd => {
    const stat = statFd(fd);
    const id = kernel.descriptorMountId(fd);
    return (stat.isDirectory() || stat.isFile()) ? mounts.find(row => row.id === id && row.device === kernel.device(stat.dev)
      && withinPath(row.target, path.resolve(pressuredPath))) : undefined;
  });
  if (!mount) { throw new Error('unknown pressured mount'); }
  const submounts = new Set(mounts.filter(row => row.target !== mount.target && withinPath(mount.target, row.target)).map(row => row.target));

  function onMount(fd: number): fs.BigIntStats {
    const stat = statFd(fd);
    if (stat.isSymbolicLink()) { throw new Error('symlink not inspected'); }
    if (kernel.descriptorMountId(fd) !== mount!.id || kernel.device(stat.dev) !== mount!.device) { throw new Error('mount boundary not crossed'); }
    return stat;
  }

  return {
    mount,
    comparableMappings: IDENTITY_FILESYSTEMS.has(mount.type),
    directory(directory: string, privateOnly = false) {
      return withPath(directory, fd => {
        const stat = onMount(fd);
        return stat.isDirectory() && owned(stat) && (!privateOnly || (stat.mode & 0o077n) === 0n);
      });
    },
    entries(directory: string) {
      return withPath(directory, fd => {
        onMount(fd);
        return fs.readdirSync(fdPath(fd));
      });
    },
    readJson(file: string): unknown {
      try {
        return withPath(file, fd => {
          const stat = onMount(fd);
          if (!stat.isFile() || !owned(stat)) { throw new Error('untrusted ownership record'); }
          const data: unknown = JSON.parse(fs.readFileSync(fdPath(fd), 'utf8'));
          if (data === null || fingerprint(statFd(fd)) !== fingerprint(stat)) { throw new Error('ownership record is invalid or changed'); }
          return data;
        });
      } catch (error) {
        if (errorCode(error) === 'ENOENT') { return null; }
        throw error;
      }
    },
    collect(root: string, unresolved: (_path: string, _reason: string) => void, protectedPath: (_path: string) => boolean,
      otherRoots: ReadonlySet<string>): OldScratchFile[] {
      const files: OldScratchFile[] = [];
      const nowNs = BigInt(Math.trunc(nowMs)) * 1_000_000n;
      function visit(fd: number, entry: string): void {
        const stat = onMount(fd);
        if (!owned(stat)) { throw new Error('ownership does not match the scratch owner'); }
        if (stat.isDirectory()) {
          for (const name of fs.readdirSync(fdPath(fd))) {
            const child = path.join(entry, name);
            if (protectedPath(child)) { unresolved(child, 'protected service path'); continue; }
            if (submounts.has(child)) { unresolved(child, 'mount boundary not crossed'); continue; }
            if (otherRoots.has(child)) { continue; }
            try { withDescriptor(`${fdPath(fd)}/${name}`, openFlags, childFd => visit(childFd, child)); }
            catch (error) { unresolved(child, (error as Error).message); }
          }
        } else if (stat.isFile() && nowNs - stat.mtimeNs > STALE_AGE_NS) {
          files.push({ path: entry, identity: fileIdentity(stat), fingerprint: fingerprint(stat),
            ageHours: Number(nowNs - stat.mtimeNs) / 3_600_000_000_000, links: stat.nlink });
        }
      }
      withPath(root, fd => visit(fd, root));
      return files;
    },
    unchanged(file: OldScratchFile): boolean {
      try { return withPath(file.path, fd => file.fingerprint === fingerprint(onMount(fd))); }
      catch { return false; }
    },
    sameMount(): boolean {
      try {
        const current = kernel.readMounts().find(row => row.id === mount.id);
        return JSON.stringify(current) === JSON.stringify(mount) && withPath(pressuredPath, fd => {
          const stat = onMount(fd);
          return stat.isDirectory() || stat.isFile();
        });
      } catch { return false; }
    },
  };
}

export type ScratchFilesystem = ReturnType<typeof scratchFilesystem>;

export function inspectScratchFiles(disk: ScratchFilesystem, roots: ReadonlySet<string>, options: {
  ownerOf: (_root: string) => PressureOwnership;
  observe: ObserveFileUse;
  protectedPath: (_path: string) => boolean;
  unresolved: (_path: string, _reason: string) => void;
  stableManifests: () => boolean;
}): ScratchFinding[] {
  const { ownerOf, protectedPath, unresolved } = options;
  const old = new Map<string, { file: OldScratchFile; root: string; owner: PressureOwnership }>();
  for (const root of roots) {
    if (protectedPath(root)) { unresolved(root, 'protected path'); continue; }
    try {
      const owner = disk.directory(root) ? ownerOf(root) : 'unresolved';
      if (owner === 'unresolved') { unresolved(root, 'disposable ownership or owner liveness cannot be confirmed'); continue; }
      for (const file of disk.collect(root, unresolved, protectedPath, roots)) { old.set(file.path, { file, root, owner }); }
    } catch (error) { unresolved(root, (error as Error).message); }
  }
  const use = options.observe(new Set([...old.values()].map(({ file }) => file.identity)));
  const stableManifests = options.stableManifests();
  const sameMount = disk.sameMount();
  return [...old.values()].map(({ file, root, owner }) => {
    let reason: string | undefined;
    try {
      if (!sameMount || !disk.unchanged(file) || ownerOf(root) !== owner) { reason = 'mount, file or owner observation changed'; }
      else if (!stableManifests && owner !== 'active' && !use.active.has(file.identity)) { reason = 'manifest visibility is incomplete or changed'; }
    } catch { reason = 'file or owner observation failed'; }
    return classifyScratchFile(file, use, owner === 'active', disk.comparableMappings, reason);
  });
}

/** Enumerate the existing flat worker records and PID-scoped runner records. */
export function* scratchManifestRecords(disk: ScratchFilesystem, directories: string[]) {
  for (const directory of directories) {
    try {
      if (!disk.directory(directory)) { throw new Error('untrusted manifest directory'); }
    } catch (error) {
      if (errorCode(error) === 'ENOENT') { continue; }
      throw error;
    }
    for (const entry of disk.entries(directory)) {
      const match = /^(?:test-run-(\d+)|(\d+)\.json)$/.exec(entry);
      if (!match) { continue; }
      const record = path.join(directory, entry);
      const pid = Number(match[1] ?? match[2]);
      if (!match[1]) { yield { pid, ownerDirectory: null, files: [record] }; continue; }
      if (!disk.directory(record)) { throw new Error('untrusted runner manifest directory'); }
      const files = disk.entries(record).filter(name => /^(?:runner|\d+)\.json$/.test(name)).map(name => path.join(record, name));
      yield { pid, ownerDirectory: record, files };
    }
  }
}
