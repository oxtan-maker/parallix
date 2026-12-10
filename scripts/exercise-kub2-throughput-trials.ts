/**
 * Compare pinned early CI runners under their configured named admission.
 * Supply clean, installed and built canonical checkouts at
 * <workspace>/{baseline,candidate}/batch-{1,2,3,4}. Each arm shares one
 * disposable admission home. Every concurrent batch has its own checkout.
 *
 * PARALLIX_TEST_NODE must name the Node binary used for covered execution.
 * trials --workspace <dir> --baseline-revision <sha> --candidate-revision <sha>
 * scale --workspace <dir> --candidate-revision <sha> --hosts <alias,alias> [--batches <count>]
 * verify --run <record-directory printed by trials>
 * kub2-batch --checkout <dir> --out <new-directory> [--host <alias>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { pathToFileURL } from 'node:url';
import { normalizeLcov } from '../src/adapters/verification/coverage-gate.js';
import type { GateCommandRunner, PhaseGateOptions } from '../src/adapters/config/repository-gates.js';
import type { FileTimingRecord, FileTimingSummary } from '../test/lib/file-timing-reporter.js';
import type { ShardManifest } from '../test/lib/covered-shard-result.js';
import { EARLY_CI_REMOTE_HOSTS, remoteHostAliases } from '../test/lib/kub2-covered-ssh.js';

type GateModule = typeof import('../src/adapters/config/repository-gates.js');
type ShardModule = typeof import('../test/lib/covered-shard-result.js');
type ShardIdentity = ReturnType<ShardModule['shardIdentity']>;
type Arm = 'baseline' | 'candidate';
interface WorkloadInterval { host: string; start: number; end: number }

const COVERAGE = 'coverage/.lcov-integration-ci.info';
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const rosterKey = (files: readonly string[]) => files.toSorted().join('\n');

function fromCheckout<T>(root: string, file: string): Promise<T> {
  return import(pathToFileURL(path.join(root, file + '.ts')).href);
}

function importFromCheckout(root: string, module: 'covered-shard-result'): Promise<ShardModule>;
function importFromCheckout(root: string, module: 'kub2-covered-ssh'): Promise<typeof import('../test/lib/kub2-covered-ssh.js')>;
function importFromCheckout(root: string, module: string): Promise<unknown> {
  return fromCheckout(root, 'test/lib/' + module);
}

async function laneRoster(root: string): Promise<string[]> {
  const selector = await fromCheckout<typeof import('../test/lib/test-tier-selection.js')>(root, 'test/lib/test-tier-selection');
  return selector.selectTierFiles(root).integrationCiEarly.map(suite => path.relative(root, suite)).sort();
}

async function pinCheckout(root: string, revision: string, testNode: string) {
  const shard = await importFromCheckout(root, 'covered-shard-result');
  if (shard.gitText(root, 'rev-parse', '--show-toplevel') !== fs.realpathSync(root)) {
    throw new Error(`${root} must be the root of a disposable checkout`);
  }
  if (shard.gitText(root, 'status', '--porcelain', '--untracked-files=normal')) {
    throw new Error(`${root} must be a clean checkout`);
  }
  const identity = shard.shardIdentity(root, testNode);
  if (identity.revision !== shard.gitText(root, 'rev-parse', '--verify', `${revision}^{commit}`)) {
    throw new Error(`${root} is not at the pinned revision ${revision}`);
  }
  const roster = await laneRoster(root);
  const suiteDigest = hash(roster.map(suite => hash(fs.readFileSync(path.join(root, suite)))).join('\n'));
  return { root, identity, roster, suiteDigest };
}

function coverageFingerprint(file: string) {
  if (!fs.existsSync(file)) { return null; }
  const raw = fs.readFileSync(file, 'utf8');
  // Compare the normalized source-line hit set, independent of record order and hit counts.
  const lines = normalizeLcov(raw).split('end_of_record\n').flatMap(record => {
    const [source, ...data] = record.trim().split('\n');
    return data.filter(line => /^DA:[1-9]\d*,[1-9]\d*$/.test(line))
      .map(line => source + ':' + line.slice(3).split(',')[0]);
  }).sort();
  return lines.length ? { digest: hash(raw), hitSet: hash(lines.join('\n')), hitLines: lines.length,
    mtime: fs.statSync(file).mtimeMs, sources: new Set(raw.match(/^SF:.+$/gm)).size } : null;
}

function profileRoster(file: string): string[] {
  if (!fs.existsSync(file)) { return []; }
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as FileTimingRecord | FileTimingSummary);
  const summary = rows.pop();
  if (summary?.type !== 'summary' || summary.fileCount !== rows.length ||
      rows.some(row => row.type !== 'file' || row.passed !== true || row.tier !== 'integration-ci')) { return []; }
  const files = (rows as FileTimingRecord[]).map(row => row.file);
  return summary.files.every(row => row.passed === true) &&
      rosterKey(files) === rosterKey(summary.files.map(row => row.file)) ? files : [];
}
async function standaloneKub2Batch(checkout: string, out: string, host: string, testNode = process.env.PARALLIX_TEST_NODE): Promise<number> {
  const ssh = await importFromCheckout(checkout, 'kub2-covered-ssh');
  const shard = await importFromCheckout(checkout, 'covered-shard-result');
  fs.mkdirSync(out);
  const start = Date.now();
  const scratch = fs.mkdtempSync(path.join(out, 'stage-'));
  const record: Record<string, unknown> = { start: new Date(start).toISOString(), root: checkout, worker: host };
  let status = 1;
  try {
    if (!testNode) { throw new Error('Set PARALLIX_TEST_NODE to the Node binary used for coverage runs'); }
    if (shard.gitText(checkout, 'status', '--porcelain', '--untracked-files=normal')) { throw new Error('dirty checkout'); }
    const identity: ShardIdentity = shard.shardIdentity(checkout, testNode);
    const remote = (await laneRoster(checkout)).map(suite => path.join(checkout, suite));
    record.identity = identity; record.assigned = remote.length;
    const invocation = randomUUID();
    let result: unknown;
    const remoteWorker = await ssh.admitKub2({ root: checkout, scratch, testNode, invocation, suites: remote, host,
      signal: new AbortController().signal, receive: (value: unknown) => { result = value; } });
    if (!remoteWorker) { record.outcome = 'not-admitted'; status = 75; }
    else {
      record.stagedMs = Date.now() - start;
      try { await remoteWorker.run(remote); } finally { await remoteWorker.close(); }
      const sources = new Set(shard.gitText(checkout, 'ls-files', '-z', 'src').split('\0'));
      // The worker reports checkout-relative suite identities; validate the same shape.
      const manifest = shard.validateShardManifest(result, { invocation, identity, sources,
        suites: remote.map(suite => path.relative(checkout, suite)) }) as ShardManifest;
      fs.writeFileSync(path.join(out, 'lcov.info'), manifest.lcov);
      fs.writeFileSync(path.join(out, 'suites.txt'), [...manifest.suites].sort().join('\n') + '\n');
      Object.assign(record, { outcome: 'passed', host: manifest.host, completed: manifest.suites.length,
        covered: manifest.coveredSuites.length, remoteExecMs: manifest.settledAt - manifest.startedAt,
        lcovSources: coverageFingerprint(path.join(out, 'lcov.info'))?.sources ?? 0 });
      status = 0;
    }
  } catch (error) {
    record.outcome ??= 'failed'; record.error = String(error);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
    record.elapsedMs = Date.now() - start; record.finish = new Date().toISOString(); record.exit = status;
    fs.writeFileSync(path.join(out, 'record.json'), JSON.stringify(record) + '\n');
    console.log(JSON.stringify(record));
  }
  return status;
}

interface Attempt {
  slot: string;
  start: number;
  end: number;
  status: number | null;
  cpu: Awaited<ReturnType<GateCommandRunner>>['cpu'];
}

interface Batch {
  id: string;
  expected: ShardIdentity;
  after: ShardIdentity | null;
  roster: string[];
  suiteDigest: string;
  exit: number | null;
  start: number;
  end: number;
  attempts: Attempt[];
  coverageDigest: string | null;
}

interface ArmRecord {
  trial: number;
  arm: Arm;
  start: number;
  load: Record<string, string>;
  remoteHosts?: string[];
  batches: Batch[];
}

function loadSnapshot(hosts: string[]) {
  const load: Record<string, string> = { workstation: fs.readFileSync('/proc/loadavg', 'utf8').trim() };
  for (const host of hosts) {
    load[host] = execFileSync('ssh', ['-F', path.join(homedir(), '.ssh/config'), '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5', host, 'cat /proc/loadavg'],
    { encoding: 'utf8', timeout: 10_000 }).trim();
  }
  return load;
}

async function runArm(
  trial: number, arm: Arm, checkouts: Awaited<ReturnType<typeof pinCheckout>>[], directory: string,
  { testNode, artifactDirectory, signal, remoteHosts }: {
    testNode: string; artifactDirectory?: string; signal: AbortSignal; remoteHosts?: string[];
  },
): Promise<ArmRecord> {
  const root = checkouts[0].root;
  const gates = await fromCheckout<GateModule>(root, 'src/adapters/config/repository-gates');
  const { resolveConfiguration } = await fromCheckout<typeof import('../src/composition/config.js')>(root, 'src/composition/config');
  const { createGateAdmission } = await fromCheckout<typeof import('../src/composition/gate-admission.js')>(root, 'src/composition/gate-admission');
  const { resolveCanonicalGateResources } = await fromCheckout<typeof import('../src/adapters/config/product-config.js')>(
    root, 'src/adapters/config/product-config');
  const configured = gates.loadPhaseGates(root, 'preIntegration').find(gate => gate.key === 'integration-ci');
  const resources = resolveCanonicalGateResources(root);
  const workloadAdmission = 'PARALLIX_LOCAL_TEST_WORKLOAD=1 ';
  if (!configured || configured.reuse !== 'never' || resources.test !== 1 ||
      (arm === 'candidate' && (configured.resource || !configured.command.includes(workloadAdmission))) ||
      (arm === 'baseline' && configured.resource !== 'test' && !configured.command.includes(workloadAdmission)) ||
      !configured.command.includes('npm run test:integration:ci:prebuilt')) {
    throw new Error(`${arm} lacks the configured integration-ci route`);
  }
  const gate = arm === 'baseline'
    ? { ...configured, resource: 'test', command: configured.command.replace(workloadAdmission, '') }
    : configured;
  const admissionHome = path.join(directory, `t${trial}-${arm}-admission`);
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: admissionHome,
    PARALLIX_CUSTOM_ADMISSION_HOME: admissionHome });
  const admission = createGateAdmission(configuration);
  const load = loadSnapshot(remoteHosts ?? ['kub2']);
  const start = Date.now();
  const batches = await Promise.all(checkouts.map(async (checkout, index): Promise<Batch> => {
    const id = `t${trial}-${arm}-b${index + 1}`;
    const out = path.join(directory, id);
    fs.mkdirSync(out);
    const coverage = path.join(checkout.root, COVERAGE);
    fs.rmSync(coverage, { force: true });
    const attempts: Attempt[] = [];
    const commandRunner: GateCommandRunner = async (command, args, options) => {
      const current = attempts.length;
      const log = path.join(out, `attempt-${current}.log`);
      const began = Date.now();
      const result = await gates.runGateCommand(command, args, {
        ...options,
        env: { ...options.env, PARALLIX_TEST_COVERAGE: '1', PARALLIX_TEST_NODE: testNode,
          PARALLIX_HOME: path.join(out, 'home'),
          PARALLIX_CUSTOM_ADMISSION_HOME: admissionHome,
          PARALLIX_KUB2_ARTIFACT_DIR: artifactDirectory,
          PARALLIX_KUB2_EARLY_CI: '1',
          PARALLIX_KUB2_WHOLE_BATCH: arm === 'candidate' ? '1' : '',
          [EARLY_CI_REMOTE_HOSTS]: remoteHosts?.join(','),
          PARALLIX_TEST_PROFILE: path.join(out, `attempt-${current}.jsonl`) },
        onOutput: chunk => fs.appendFileSync(log, chunk),
      });
      const placement = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
      const selected = /^\[early CI\] selected host=(\S+)$/m.exec(placement)?.[1];
      const slot = arm === 'candidate' && selected && selected !== 'workstation' ? `test-${selected}`
        : arm === 'candidate' && !selected && /\[covered early CI\] host=\S+ completed=/.test(placement) ? 'test-kub2'
          : 'test';
      attempts.push({ slot, start: began, end: Date.now(), status: result.status, cpu: result.cpu });
      return result;
    };
    const options: PhaseGateOptions = { slug: id, checkoutPath: checkout.root, configuration, admission, commandRunner, signal,
      gates: [{ ...gate, after: [] }] };
    const result = await gates.runPhaseGates('integration', options);
    const fingerprint = coverageFingerprint(coverage);
    if (fingerprint) { fs.cpSync(coverage, path.join(out, 'coverage.info'), { preserveTimestamps: true }); }
    let inputError: string | undefined;
    const after = await pinCheckout(checkout.root, checkout.identity.revision, testNode).catch((error: unknown) => {
      inputError = String(error);
      return null;
    });
    const record = { id, expected: checkout.identity, after: after?.identity ?? null, roster: checkout.roster,
      suiteDigest: checkout.suiteDigest,
      exit: result.outcomes?.[0]?.exitCode ?? null, start, end: Date.now(), attempts, coverageDigest: fingerprint?.digest ?? null };
    fs.writeFileSync(path.join(out, 'batch.json'), JSON.stringify({ ...record, error: result.error, inputError }) + '\n');
    console.log(JSON.stringify({ ...record, roster: undefined, queueWaitMs: queueWait(record) }));
    return record;
  }));
  return { trial, arm, start, load, remoteHosts, batches };
}

function queueWait(batch: Batch): number {
  return batch.attempts.reduce((wait, attempt, index) =>
    wait + attempt.start - (batch.attempts[index - 1]?.end ?? batch.start), 0);
}

const sameIdentity = (left: ShardIdentity, right: ShardIdentity | null) => right !== null &&
  left.revision === right.revision && left.dependencies === right.dependencies && left.testNode === right.testNode;

function checkBatch(directory: string, arm: Arm, batch: Batch) {
  const index = (batch.attempts?.length ?? 0) - 1;
  const attempt = batch.attempts?.[index];
  const out = path.join(directory, batch.id);
  const log = path.join(out, `attempt-${index}.log`);
  const coverage = coverageFingerprint(path.join(out, 'coverage.info'));
  if (!attempt || !fs.existsSync(log) || !Array.isArray(batch.roster) || !batch.roster.length ||
      !batch.expected?.revision || !batch.expected.dependencies || !batch.expected.testNode || !batch.suiteDigest || !batch.after) {
    return { valid: false, placement: [], coverage, workload: null };
  }
  const output = fs.readFileSync(log, 'utf8');
  const placement = [...output.matchAll(/\[covered early CI\] host=(\S+) completed=(\d+) raw=(\d+) started=(\d+) settled=(\d+)/g)]
    .map(([, host, completed, raw, start, end]) => ({ host, completed: Number(completed), raw: Number(raw), start: Number(start), end: Number(end) }));
  const proof = [...output.matchAll(/\[covered early CI\] revision=(\S+) dependencies=(\S+) node=(\S+) exact-once=(\d+)/g)];
  const [, revision, dependencies, testNode, completed] = proof[0] ?? [];
  const remote = attempt.slot.startsWith('test-');
  const remoteHosts = arm === 'baseline' ? 2 : remote ? 1 : 0;
  const host = remote ? attempt.slot.slice('test-'.length) : arm === 'baseline' ? 'kub2' : 'workstation';
  const scoped = (event: 'admitted' | 'released') =>
    [...output.matchAll(/^\[early CI\] (\S+) workload (admitted|released) at=(\d+)/gm)]
      .filter(match => match[1] === host && match[2] === event);
  const admissions = scoped('admitted');
  const releases = scoped('released');
  const workload: WorkloadInterval | null = admissions.length === 1 && releases.length === 1
    ? { host, start: Number(admissions[0][3]), end: Number(releases[0][3]) } : null;
  // This receipt comes from the covered runner after validating both exact
  // assignments and raw manifests and atomically publishing their coverage.
  const exact = remoteHosts ? proof.length === 1 && Number(completed) === batch.roster.length &&
    sameIdentity({ revision, dependencies, testNode }, batch.expected) && placement.length === remoteHosts &&
    new Set(placement.map(shard => shard.host)).size === remoteHosts &&
    placement.every(shard => shard.completed > 0 && shard.completed === shard.raw && shard.end >= shard.start) &&
    placement.reduce((total, shard) => total + shard.completed, 0) === batch.roster.length
    : proof.length === 0 && rosterKey(profileRoster(path.join(out, `attempt-${index}.jsonl`))) === rosterKey(batch.roster);
  const valid = batch.exit === 0 && attempt.status === 0 && attempt.start >= batch.start && attempt.end <= batch.end &&
    sameIdentity(batch.expected, batch.after) && exact && coverage !== null &&
    coverage.digest === batch.coverageDigest && coverage.mtime >= attempt.start && coverage.mtime <= batch.end &&
    (arm === 'baseline' || (workload !== null && workload.start < workload.end));
  return { valid: Boolean(valid), placement: remoteHosts ? placement : [{ host: hostname(), start: attempt.start, end: attempt.end }], coverage, workload };
}

function summarizeArm(directory: string, arm: ArmRecord) {
  const checks = arm.batches.map(batch => checkBatch(directory, arm.arm, batch));
  const valid = checks.filter(check => check.valid).length;
  const completionMs = arm.batches.map(batch => batch.end - arm.start).sort((a, b) => a - b);
  const elapsedMs = completionMs.at(-1) ?? 0;
  const perMinute = valid * 60_000 / elapsedMs;
  const inputs = new Set(arm.batches.map(batch => JSON.stringify([batch.expected?.dependencies,
    batch.expected?.testNode, batch.roster, batch.expected?.revision, batch.suiteDigest])));
  const coverage = new Set(checks.map(check => check.coverage?.hitSet));
  const workloads = checks.flatMap(check => check.workload ? [check.workload] : []);
  const crossedHosts = workloads.some((a, index) => workloads.slice(index + 1).some(b =>
    a.host !== b.host && Math.max(a.start, b.start) < Math.min(a.end, b.end)));
  const expectedHosts = ['workstation', ...(arm.remoteHosts ?? ['kub2'])];
  const concurrentHosts = Math.max(0, ...workloads.map(({ start }) =>
    new Set(workloads.filter(workload => workload.start <= start && start < workload.end).map(workload => workload.host)).size));
  const batch = arm.batches[0];
  const sameInputs = inputs.size === 1;
  const coverageParity = coverage.size === 1;
  const minimumBatches = arm.remoteHosts ? expectedHosts.length : 4;
  const complete = arm.batches.length >= minimumBatches && valid === arm.batches.length && elapsedMs > 0 &&
    new Set(arm.batches.map(batch => batch.id)).size === arm.batches.length && sameInputs && coverageParity &&
    (arm.arm === 'baseline' || crossedHosts) &&
    (!arm.remoteHosts || (concurrentHosts === expectedHosts.length &&
      expectedHosts.every(host => workloads.some(workload => workload.host === host))));
  const { batches: _, ...context } = arm;
  console.log(JSON.stringify({ ...context, valid, complete, completionMs, elapsedMs, perMinute, sameInputs, coverageParity, concurrentHosts,
    checks: checks.map((check, index) => ({ id: arm.batches[index].id, ...check })) }));
  return { ...arm, complete, perMinute, coverage: checks[0]?.coverage?.hitSet, batch };
}

function verifyRecorded(directory: string): number {
  const arms = fs.readFileSync(path.join(directory, 'arms.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line) as ArmRecord);
  const summary = arms.map(arm => summarizeArm(directory, arm));
  if (summary.length === 1 && summary[0].remoteHosts) { return summary[0].complete ? 0 : 1; }
  const trials = [...new Set(arms.map(arm => arm.trial))];
  const changes = trials.flatMap(trial => {
    const pair = summary.filter(arm => arm.trial === trial);
    const baseline = pair.find(arm => arm.arm === 'baseline');
    const candidate = pair.find(arm => arm.arm === 'candidate');
    const valid = pair.length === 2 && baseline?.complete && candidate?.complete &&
      baseline.batches.length === candidate.batches.length && baseline.coverage === candidate.coverage &&
      baseline.batch.expected.dependencies === candidate.batch.expected.dependencies &&
      baseline.batch.expected.testNode === candidate.batch.expected.testNode &&
      baseline.batch.suiteDigest === candidate.batch.suiteDigest &&
      rosterKey(baseline.batch.roster) === rosterKey(candidate.batch.roster) &&
      candidate.batches.some(batch => batch.attempts.at(-1)?.slot === 'test-kub2');
    const change = valid ? candidate.perMinute - baseline.perMinute : null;
    console.log(JSON.stringify({ trial, pairValid: Boolean(valid), batchesPerMinuteChange: change }));
    return change === null ? [] : [change];
  });
  changes.sort((a, b) => a - b);
  const median = changes.length >= 3 && changes.length === trials.length ?
    (changes[Math.floor((changes.length - 1) / 2)] + changes[Math.ceil((changes.length - 1) / 2)]) / 2 : null;
  console.log(JSON.stringify({ qualifyingPairs: changes.length, medianBatchesPerMinuteChange: median, qualified: median !== null && median > 0 }));
  return median !== null && median > 0 ? 0 : 1;
}

const [mode, ...rest] = process.argv.slice(2);
const flag = (name: string) => {
  const value = rest[rest.indexOf(`--${name}`) + 1];
  if (!rest.includes(`--${name}`) || !value || value.startsWith('--')) { throw new Error(`Missing --${name}`); }
  return value;
};

if (mode === 'kub2-batch') {
  const host = rest.includes('--host') ? flag('host') : 'kub2';
  process.exitCode = await standaloneKub2Batch(path.resolve(flag('checkout')), path.resolve(flag('out')), host);
} else if (mode === 'verify') {
  process.exitCode = verifyRecorded(path.resolve(flag('run')));
} else if (mode === 'trials' || mode === 'scale') {
  const workspace = path.resolve(flag('workspace'));
  const testNode = process.env.PARALLIX_TEST_NODE;
  const artifactDirectory = process.env.PARALLIX_KUB2_ARTIFACT_DIR;
  const remoteHosts = mode === 'scale' ? remoteHostAliases(flag('hosts')) : undefined;
  const batchCount = remoteHosts && rest.includes('--batches') ? Number(flag('batches')) : 4;
  if (!Number.isSafeInteger(batchCount) || batchCount < 1 + (remoteHosts?.length ?? 0)) {
    throw new Error('Queue must have at least one batch for each host');
  }
  if (!testNode) { throw new Error('Set PARALLIX_TEST_NODE to the coverage runtime'); }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('PARALLIX_') || key === 'GITHUB_ACTIONS') { delete process.env[key]; }
  }
  const armInputs = async (arm: Arm) => Promise.all(Array.from({ length: batchCount }, (_, index) =>
    pinCheckout(path.join(workspace, arm, `batch-${index + 1}`), flag(`${arm}-revision`), testNode)));
  const checkouts = { baseline: mode === 'scale' ? [] : await armInputs('baseline'), candidate: await armInputs('candidate') };
  const all = Object.values(checkouts).flat();
  if (new Set(all.map(({ root }) => fs.realpathSync(root))).size !== all.length) {
    throw new Error('Each batch must have its own checkout');
  }
  if (new Set(all.map(checkout => rosterKey(checkout.roster))).size !== 1) {
    throw new Error('Pinned checkouts select different early CI suite rosters');
  }
  if (new Set(all.map(({ identity }) =>
    JSON.stringify([identity.dependencies, identity.testNode]))).size !== 1) {
    throw new Error('Pinned checkouts have different build, dependency or runtime inputs');
  }
  if (new Set(all.map(({ suiteDigest }) => suiteDigest)).size !== 1) {
    throw new Error('Pinned checkouts have different early CI suite contents');
  }
  const run = fs.mkdtempSync(path.join(workspace, 'trial-run-'));
  console.log(JSON.stringify({ run }));
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on('SIGINT', cancel);
  process.on('SIGTERM', cancel);
  try {
    trials: for (const trial of mode === 'scale' ? [1] : [1, 2, 3]) {
      const order: Arm[] = mode === 'scale' ? ['candidate'] : trial % 2 ? ['candidate', 'baseline'] : ['baseline', 'candidate'];
      for (const arm of order) {
        if (controller.signal.aborted) { break trials; }
        const record = await runArm(trial, arm, checkouts[arm], run, { testNode, artifactDirectory, signal: controller.signal, remoteHosts });
        fs.appendFileSync(path.join(run, 'arms.jsonl'), JSON.stringify(record) + '\n');
      }
    }
  } finally {
    process.off('SIGINT', cancel);
    process.off('SIGTERM', cancel);
  }
  process.exitCode = controller.signal.aborted ? 130 : verifyRecorded(run);
} else {
  throw new Error('Use trials, scale, verify, or kub2-batch');
}
