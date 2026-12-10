import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { hostname } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { mergeLcov } from '../../src/adapters/verification/coverage-gate.js';
import type { FileTimingRecord, FileTimingSummary } from './file-timing-reporter.js';
import { COVERAGE_EXCLUDES, COVERAGE_INCLUDES } from './test-run-plan.js';

export const SHARD_RESULT_DIR = 'PARALLIX_COVERED_CI_SHARD';
export const SHARD_WAIT_FOR_START = 'PARALLIX_COVERED_CI_WAIT_FOR_START';
export const SHARD_QUEUED_START_TIMEOUT_MS = 620_000;
export const SHARD_ARG = '--covered-ci-shard';
export const SHARD_MANIFEST = 'manifest.json';
export const SHARD_PROFILE = 'suites.jsonl';
export const SHARD_NATIVE_LCOV = 'native.lcov';

export async function waitForShardFile(file: string, signal?: AbortSignal, timeoutMs = 45_000): Promise<void> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  while (!fs.existsSync(file)) { await pause(50, undefined, { signal: deadline }); }
  deadline.throwIfAborted();
}

const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const relative = (root: string, file: string) => path.relative(root, path.resolve(root, file));

export function gitText(root: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', timeout: 15_000 }).trimEnd();
}

export function shardIdentity(root: string, testNode: string) {
  const inputs = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'node_modules/.modules.yaml', 'build/manifest.sha256', 'NOTICES'];
  return {
    revision: gitText(root, 'rev-parse', 'HEAD'),
    dependencies: hash(inputs.map(file => hash(fs.readFileSync(path.join(root, file)))).join('\n')),
    testNode: execFileSync(testNode, ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim(),
  };
}

export interface ShardManifest {
  invocation: string;
  identity: ReturnType<typeof shardIdentity>;
  host: string;
  startedAt: number;
  settledAt: number;
  suites: string[];
  coveredSuites: string[];
  lcov: string;
}

export function validateShardManifest(
  value: unknown, expected: {
    invocation: string;
    identity: ShardManifest['identity'];
    suites: readonly string[];
    sources: ReadonlySet<string>;
  },
): ShardManifest {
  const manifest = value as Partial<ShardManifest> | null;
  if (!manifest || manifest.invocation !== expected.invocation ||
    manifest.identity?.revision !== expected.identity.revision ||
    manifest.identity.dependencies !== expected.identity.dependencies ||
    manifest.identity.testNode !== expected.identity.testNode) {
    throw new Error('Shard result revision, dependencies, runtime or invocation does not match');
  }
  if (typeof manifest.host !== 'string' || !manifest.host || !Number.isSafeInteger(manifest.startedAt) ||
    !Number.isSafeInteger(manifest.settledAt) || manifest.settledAt! < manifest.startedAt!) {
    throw new Error('Shard result is missing its execution interval');
  }
  const assignment = JSON.stringify(expected.suites.toSorted());
  for (const suites of [manifest.suites, manifest.coveredSuites]) {
    if (!Array.isArray(suites) || JSON.stringify(suites.toSorted()) !== assignment) {
      throw new Error('Shard suite completions or raw coverage do not match the exact assignment');
    }
  }
  if (typeof manifest.lcov !== 'string') { throw new Error('Shard result has no LCOV fragment'); }
  const records = manifest.lcov.split('end_of_record\n');
  if (records.pop() !== '') { throw new Error('Shard coverage ended with an incomplete record'); }
  const seen = new Set<string>();
  for (const record of records) {
    const [file, ...lines] = record.trimEnd().split('\n');
    const source = /^SF:(.+)$/.exec(file)?.[1];
    if (!source || !expected.sources.has(source) || seen.has(source)) {
      throw new Error(`Invalid, empty, outside-checkout or repeated LCOV source: ${source ?? '<missing>'}`);
    }
    const lineIds = new Set<string>();
    let hits = 0;
    for (const line of lines.slice(0, -2)) {
      const data = /^DA:([1-9]\d*),(\d+)$/.exec(line);
      if (!data || lineIds.has(data[1])) { throw new Error(`Invalid LCOV line in ${source}`); }
      lineIds.add(data[1]);
      if (Number(data[2]) > 0) { hits++; }
    }
    if (lines.at(-2) !== `LF:${lineIds.size}` || lines.at(-1) !== `LH:${hits}`) {
      throw new Error(`Invalid LCOV totals for ${source}`);
    }
    seen.add(source);
  }
  if (!seen.size) { throw new Error('Shard coverage contains no sources'); }
  return manifest as ShardManifest;
}

export function finishCoveredShard(options: {
  root: string;
  dir: string;
  suites: readonly string[];
  testNode: string;
  startedAt: number;
}): void {
  const { root, dir, suites, testNode } = options;
  const settledAt = Date.now();
  const profile: Array<FileTimingRecord | FileTimingSummary> = fs.readFileSync(path.join(dir, SHARD_PROFILE), 'utf8')
    .trimEnd().split('\n').map(line => JSON.parse(line));
  const files = profile.filter(row => row.type === 'file');
  const summary = profile.filter(row => row.type === 'summary');
  if (summary.length !== 1 || summary[0].fileCount !== files.length || files.some(row => !row.passed)) {
    throw new Error('Shard test reporter did not settle successfully');
  }
  const assigned = suites.map(suite => relative(root, suite));
  const raw = spawnSync(testNode, ['--expose-internals', 'test/lib/covered-shard-lines.cjs',
    path.join(dir, 'raw'), JSON.stringify({ includes: COVERAGE_INCLUDES, excludes: COVERAGE_EXCLUDES }), ...assigned],
  { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 120_000 });
  if (raw.status !== 0) { throw new Error(raw.error?.message || raw.stderr || 'Shard raw coverage collection failed'); }
  const payload = JSON.parse(raw.stdout) as Pick<ShardManifest, 'coveredSuites' | 'lcov'>;
  // Native include-all supplies the denominator. Attribute hits per process
  // before union so overlapping fragment ranges can't hide covered lines.
  const denominator = fs.readFileSync(path.join(dir, SHARD_NATIVE_LCOV), 'utf8').replace(/^DA:(\d+),\d+.*$/gm, 'DA:$1,0');
  const manifest: ShardManifest = {
    invocation: fs.readFileSync(path.join(dir, 'invocation'), 'utf8'),
    identity: shardIdentity(root, testNode),
    host: hostname(), startedAt: options.startedAt, settledAt,
    suites: files.map(row => row.file), coveredSuites: payload.coveredSuites,
    lcov: mergeLcov([denominator, payload.lcov]),
  };
  fs.writeFileSync(path.join(dir, SHARD_MANIFEST), JSON.stringify(manifest), { flag: 'wx' });
}
