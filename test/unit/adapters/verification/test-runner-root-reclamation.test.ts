import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assessScratchPressure, createTempRootRegistry, recoverRecordedTempRoots, registerRunnerOwner } from '../../../../src/adapters/verification/temp-root-registry.js';
import { fileIdentity, probeProcessLiveness, processStartIdentity, scratchMountObservation } from '../../../../src/adapters/process/process-liveness.js';
import { scratchFilesystem } from '../../../../src/adapters/verification/scratch-filesystem.js';
import { cleanupRunnerTempRoots, reportUnresolvedTempRoots, signalExitCode } from '../../../lib/test-runner-temp-roots.js';
import { mkdtemp as registeredMkdtemp, mkdtempAt } from '../../../helpers/temp-dir.js';
import { formatScratchPressureReport, reclaimLowCapacityScratch } from '../../../../src/adapters/verification/scratch-pressure-reclaim.js';
import { CHECKOUT_CACHE_OWNER_FILE, ensureCheckoutCache, readCheckoutCacheOwner } from '../../../../src/adapters/verification/checkout-cache.js';

test('recorded dead roots are reclaimed while live and unrecorded roots survive', () => {
  const fixture = registeredMkdtemp('task-2365-');
  const manifests = path.join(fixture, 'manifests');
  fs.mkdirSync(manifests);
  const recordedRoots = [
    'parallix-real-agent-',
    'node-coverage-',
    'coverage-gate-tmp-',
    'codex-home-',
    'task-2339-aggregate-',
  ].map(prefix => mkdtempAt(fixture, prefix));
  const liveRoot = mkdtempAt(fixture, 'parallix-real-agent-');
  const unrecordedRoot = mkdtempAt(fixture, 'node-coverage-');
  const runnerRoot = mkdtempAt(fixture, 'task-2339-aggregate-');

  try {
    fs.writeFileSync(path.join(manifests, '111.json'), JSON.stringify({ pid: 111, roots: recordedRoots }));
    fs.writeFileSync(path.join(manifests, '222.json'), JSON.stringify({ pid: 222, roots: [liveRoot] }));
    fs.mkdirSync(path.join(manifests, 'test-run-333'));
    fs.writeFileSync(path.join(manifests, 'test-run-333', '444.json'), JSON.stringify([runnerRoot]));

    recoverRecordedTempRoots({ manifestDir: manifests, isProcessAlive: pid => pid === 222 });

    for (const root of recordedRoots) {
      assert.equal(fs.existsSync(root), false, `dead recorded root must be reclaimed: ${root}`);
    }
    assert.equal(fs.existsSync(path.join(manifests, '111.json')), false, 'dead owner record must be removed');
    assert.equal(fs.existsSync(liveRoot), true, 'live owner root must survive');
    assert.equal(fs.existsSync(path.join(manifests, '222.json')), true, 'live owner record must survive');
    assert.equal(fs.existsSync(unrecordedRoot), true, 'unrecorded root must survive');
    assert.equal(fs.existsSync(runnerRoot), false, 'dead runner worker root must be reclaimed');
    assert.equal(fs.existsSync(path.join(manifests, 'test-run-333')), false, 'dead runner manifest must be removed');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
test('runner cleanup removes worker roots before forwarding child failure or a handled signal', () => {
  const fixture = registeredMkdtemp('task-2365-');
  const manifests = path.join(fixture, 'test-run-333');
  const root = mkdtempAt(fixture, 'codex-home-');
  try {
    fs.mkdirSync(manifests);
    fs.writeFileSync(path.join(manifests, '444.json'), JSON.stringify([root]));
    cleanupRunnerTempRoots(manifests);
    cleanupRunnerTempRoots(manifests);
    assert.equal(fs.existsSync(root), false, 'runner cleanup removes registered worker root');
    assert.equal(fs.existsSync(manifests), false, 'runner cleanup removes its worker manifest');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('runner lifetime retires its unmarked no-Git checkout cache (TASK-2865.02)', () => {
  const fixture = registeredMkdtemp('task-2865-runner-cache-');
  const checkout = path.join(fixture, 'checkout');
  const cacheBase = path.join(fixture, 'cache');
  const manifests = path.join(fixture, 'test-run-333');
  fs.mkdirSync(checkout);
  fs.mkdirSync(cacheBase);
  fs.mkdirSync(manifests);
  try {
    const cache = ensureCheckoutCache(checkout, cacheBase);
    fs.writeFileSync(path.join(cache, 'warm-entry'), 'warm');
    assert.deepEqual(readCheckoutCacheOwner(cache)?.owner, {
      pid: process.pid,
      startId: null,
    }, 'ordinary no-Git runner caches need no disposable-stand-in marker');

    cleanupRunnerTempRoots(manifests, { executionRoot: checkout, checkoutCacheBases: [cacheBase] });

    assert.equal(fs.existsSync(cache), false,
      'the runner lifetime retires its cache without delegating it to abandoned-root recovery');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('runner preserves each child signal exit code after cleanup', () => {
  assert.equal(signalExitCode('SIGINT'), 130);
  assert.equal(signalExitCode('SIGTERM'), 143);
  assert.equal(signalExitCode('SIGKILL'), 137);
});

test('recovery ignores raced entries and roots outside the temporary directory', () => {
  const fixture = registeredMkdtemp('task-2365-');
  const manifests = path.join(fixture, 'manifests');
  const outside = path.join(process.cwd(), `.task-2365-outside-${process.pid}`);
  fs.mkdirSync(manifests);
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(manifests, '111.json'), JSON.stringify([outside]));
  fs.symlinkSync(path.join(manifests, 'missing'), path.join(manifests, 'test-run-222'));
  try {
    assert.doesNotThrow(() => recoverRecordedTempRoots({ manifestDir: manifests, isProcessAlive: () => false }));
    assert.equal(fs.existsSync(outside), true, 'recorded root outside the temporary directory must survive');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a SIGKILLed runner\'s registered scratch is reclaimed at the next recovery while live and uncertain owners keep theirs (TASK-2816)', () => {
  const fixture = registeredMkdtemp('task-2816-');
  const manifests = path.join(fixture, 'manifests');
  // Runner scratch on a disk-backed base outside the system temp dir is
  // trusted by its exact layout, not by its location.
  const outside = path.join(process.cwd(), `.task-2816-outside-${process.pid}`);
  const scratch = (...parts: string[]) => { const dir = path.join(outside, ...parts); fs.mkdirSync(dir, { recursive: true }); return dir; };
  const killedCoverage = scratch('px-tmp-0123456789ab', 'coverage-scratch-AbC123');
  const killedFastUnit = scratch('repo', 'tmp', 'fast-unit-scratch-XyZ789');
  const killedForeign = scratch('not-a-runner-scratch');
  const reusedPid = scratch('px-tmp-0123456789ab', 'coverage-scratch-Reused');
  const live = scratch('px-tmp-0123456789ab', 'coverage-scratch-Live01');
  const uncertain = scratch('px-tmp-0123456789ab', 'coverage-scratch-Unsure');
  const sharedCache = scratch('px-tmp-0123456789ab', 'tsx-1000');
  const runner = (pid: number, startId: string | null, roots: string[]) => {
    const dir = path.join(manifests, `test-run-${pid}`);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid, startId }));
    fs.writeFileSync(path.join(dir, 'runner.json'), JSON.stringify(roots));
    return dir;
  };
  try {
    runner(111, 'killed', [killedCoverage, killedFastUnit]);
    const unresolvedRecord = runner(112, 'killed', [killedForeign]);
    runner(333, 'before-reuse', [reusedPid]);
    const liveRecord = runner(222, 'live', [live]);
    const uncertainRecord = runner(444, null, [uncertain]);
    const ownerLiveness = (pid: number, startId: string | null) => pid === 222 && startId === 'live' ? true : pid === 444 ? null : false;
    const report = recoverRecordedTempRoots({ manifestDir: manifests, isProcessAlive: pid => pid === 333, ownerLiveness });
    for (const root of [killedCoverage, killedFastUnit, reusedPid]) { assert.equal(fs.existsSync(root), false, `abandoned runner scratch is reclaimed without exit handlers: ${root}`); }
    for (const root of [live, uncertain, sharedCache, killedForeign]) { assert.equal(fs.existsSync(root), true, `must survive: ${root}`); }
    assert.equal(fs.existsSync(path.join(manifests, 'test-run-111')), false, 'a fully reclaimed record is removed');
    for (const record of [liveRecord, uncertainRecord, unresolvedRecord]) { assert.equal(fs.existsSync(record), true, `record kept: ${record}`); }
    assert.deepEqual(report.unresolved, [{ root: killedForeign, reason: 'recorded outside the trusted temporary roots' }], 'what recovery cannot prove safe is reported');
    const again = recoverRecordedTempRoots({ manifestDir: manifests, isProcessAlive: () => false, ownerLiveness });
    assert.deepEqual({ reclaimed: again.reclaimed, unresolved: again.unresolved }, { reclaimed: [], unresolved: report.unresolved }, 'repeated recovery is idempotent');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('a runner records its start identity before its scratch so a reused PID cannot keep it alive (TASK-2816)', () => {
  const fixture = registeredMkdtemp('task-2816-');
  const manifests = path.join(fixture, 'manifests');
  const record = path.join(manifests, `test-run-${process.pid}`);
  fs.mkdirSync(record, { recursive: true, mode: 0o700 });
  try {
    const roots = registerRunnerOwner(record, { pid: process.pid, startId: processStartIdentity(process.pid) });
    const scratch = roots.register(mkdtempAt(fixture, 'coverage-scratch-'));
    const owner = JSON.parse(fs.readFileSync(path.join(record, 'owner.json'), 'utf8'));
    assert.equal(owner.pid, process.pid); assert.equal(owner.startId, processStartIdentity(process.pid));
    assert.ok(owner.bootId === null || typeof owner.bootId === 'string', 'boot identity is retained with the manifest');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(record, 'runner.json'), 'utf8')), [scratch], 'the root is recorded before the runner depends on it');
    recoverRecordedTempRoots({ manifestDir: manifests, ownerLiveness: probeProcessLiveness });
    assert.equal(fs.existsSync(scratch), true, 'the running owner keeps its scratch');
    recoverRecordedTempRoots({ manifestDir: manifests });
    assert.equal(fs.existsSync(scratch), true, 'without an identity probe a live PID is uncertain and keeps its scratch');
    recoverRecordedTempRoots({ manifestDir: manifests, ownerLiveness: () => false });
    assert.equal(fs.existsSync(scratch), false, 'a dead owner identity releases it at the next recovery');
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});
test('legacy coverage scratch is reclaimed only with trusted ownership and confirmed owner absence; the rest is reported (TASK-2816)', () => {
  const fixture = registeredMkdtemp('task-2816-');
  const manifests = path.join(fixture, 'manifests');
  const base = path.join(fixture, 'base');
  const checkout = path.join(base, 'px-tmp-0123456789ab');
  const nowMs = Date.now();
  const scratch = (name: string, ageMinutes = 60) => {
    const dir = path.join(checkout, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o775 });
    fs.writeFileSync(path.join(dir, 'payload'), 'raw coverage');
    const at = (nowMs - ageMinutes * 60_000) / 1000;
    fs.utimesSync(dir, at, at);
    return dir;
  };
  fs.mkdirSync(manifests, { mode: 0o700 });
  try {
    const abandoned = scratch('coverage-scratch-old111');
    const unproven = scratch('coverage-scratch-noproo');
    const used = scratch('coverage-scratch-used22');
    const unknown = scratch('coverage-scratch-unkn33');
    const young = scratch('coverage-scratch-young4', 1);
    const registered = scratch('coverage-scratch-reg555');
    const cache = scratch('tsx-1000');
    const unrelated = path.join(base, 'elsewhere', 'coverage-scratch-other6');
    fs.mkdirSync(unrelated, { recursive: true });
    const link = path.join(checkout, 'coverage-scratch-link77');
    fs.symlinkSync(cache, link);
    fs.writeFileSync(path.join(manifests, `${process.pid}.json`), JSON.stringify([registered]));
    const ownership = (root: string, pid: number) => {
      const record = path.join(fixture, `test-run-${pid}`); fs.mkdirSync(record);
      registerRunnerOwner(record, { pid, startId: 'recorded' }).register(root);
      fs.rmSync(record, { recursive: true });
    };
    ownership(abandoned, 111); ownership(used, 222); ownership(unknown, 333);
    const ownerLiveness = (pid: number) => pid === 222 ? true : pid === 333 ? null : false;
    const report = recoverRecordedTempRoots({ manifestDir: manifests, legacyCoverageBases: [base, base], ownerLiveness, nowMs });
    assert.deepEqual(report.reclaimed, [abandoned]);
    for (const root of [used, unknown, young, registered, cache, unrelated, link, unproven]) { assert.equal(fs.existsSync(root), true, `must survive: ${root}`); }
    assert.deepEqual(report.unresolved.map(entry => [path.basename(entry.root), entry.reason]).sort(), [
      ['coverage-scratch-link77', 'coverage scratch is not a directory owned by this user'],
      ['coverage-scratch-noproo', 'no trusted ownership record; owner absence cannot be confirmed'],
      ['coverage-scratch-unkn33', 'owner absence cannot be confirmed'],
    ]);
    const lines: string[] = [];
    reportUnresolvedTempRoots(report, line => lines.push(line));
    assert.deepEqual(lines.map(line => line.replace(/: .*/, '')), ['[temp-root-recovery] reclaimed 1 abandoned temporary root(s)', '[temp-root-recovery] kept 3 unresolved temporary root(s)']);
    const overflow: string[] = [];
    reportUnresolvedTempRoots({ reclaimed: [], unresolved: Array.from({ length: 3000 }, (_, index) => ({
      root: `/tmp/unresolved-${index}`, reason: 'ownership is uncertain',
    })) }, line => overflow.push(line));
    assert.equal(overflow.length, 1);
    assert.match(overflow[0], /kept 3000 unresolved temporary root\(s\).*2997 more$/);
    assert.ok(overflow[0].length < 1000);
    const again = recoverRecordedTempRoots({ manifestDir: manifests, legacyCoverageBases: [base], ownerLiveness, nowMs });
    assert.deepEqual(again.reclaimed, [], 'repeated recovery is idempotent');
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('disk ownership survives missing manifests and reboot; live children and uncertain identities remain protected (TASK-2816)', () => {
  const fixture = registeredMkdtemp('scratch-durable-owner-');
  const base = path.join(fixture, 'disk');
  const manifests = path.join(fixture, 'volatile');
  const checkout = path.join(base, 'px-tmp-0123456789ab');
  fs.mkdirSync(checkout, { recursive: true });
  fs.mkdirSync(manifests);
  const root = (name: string) => { const dir = path.join(checkout, `coverage-scratch-${name}`); fs.mkdirSync(dir); return dir; };
  try {
    const dead = root('Dead01'), liveChild = root('Child1'), uncertain = root('Unsure'), rebooted = root('Reboot'), launching = root('Launch');
    const register = (directory: string, pid: number, bootId?: string) => {
      const manifest = path.join(manifests, `test-run-${pid}`); fs.mkdirSync(manifest);
      const registry = registerRunnerOwner(manifest, { pid, startId: 'recorded', bootId });
      registry.register(directory); return registry;
    };
    register(dead, 111);
    register(liveChild, 112).recordChild({ pid: 222, startId: 'child' });
    register(uncertain, 333);
    const pendingLaunch = register(launching, 555); pendingLaunch.prepareChild();
    register(rebooted, 444, 'a-different-boot');
    const worker = mkdtempAt(fixture, 'live-worker-');
    fs.writeFileSync(path.join(manifests, 'test-run-112', '222.json'), JSON.stringify([worker]));
    recoverRecordedTempRoots({ manifestDir: manifests, ownerLiveness: pid => pid === 222 || pid === 444 ? true : pid === 333 ? null : false });
    assert.equal(fs.existsSync(worker), true, 'a surviving suite also protects its worker fixtures after the runner dies');
    fs.rmSync(manifests, { recursive: true });
    const report = recoverRecordedTempRoots({ manifestDir: manifests, legacyCoverageBases: [base], ownerLiveness: pid => pid === 222 || pid === 444 ? true : pid === 333 ? null : false });
    assert.equal(fs.existsSync(dead), false, 'no volatile manifest is needed to reclaim a confirmed dead owner');
    if (process.platform === 'linux') { assert.equal(fs.existsSync(rebooted), false, 'an identity from a previous boot is dead even if the PID exists'); }
    assert.equal(fs.existsSync(liveChild), true, 'a surviving suite protects the dead runner scratch');
    assert.equal(fs.existsSync(uncertain), true);
    assert.equal(fs.existsSync(launching), true, 'a kill between spawn and identity publication cannot authorize deletion');
    assert.deepEqual(report.unresolved.map(entry => entry.root).sort(), [launching, uncertain].sort());
    pendingLaunch.recordChild({ pid: 666, startId: 'published' });
    const again = recoverRecordedTempRoots({ manifestDir: manifests, legacyCoverageBases: [base], ownerLiveness: () => false });
    assert.ok(again.reclaimed.includes(liveChild) && again.reclaimed.includes(uncertain));
    assert.deepEqual(recoverRecordedTempRoots({ manifestDir: manifests, legacyCoverageBases: [base], ownerLiveness: () => false }).reclaimed, []);
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('abandoned checkout caches require retired checkout and dead durable owner proof (TASK-2843)', () => {
  const fixture = registeredMkdtemp('task-2843-recovery-');
  const base = path.join(fixture, 'cache');
  const repository = path.join(fixture, 'repo');
  const commonGit = path.join(repository, '.git');
  fs.mkdirSync(base);
  fs.mkdirSync(commonGit, { recursive: true });
  const linkedCheckout = (name: string) => {
    const checkout = path.join(fixture, name);
    const gitDir = path.join(commonGit, 'worktrees', name);
    fs.mkdirSync(checkout);
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(checkout, '.git'), `gitdir: ${gitDir}\n`);
    fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
    return { checkout, gitDir, cache: ensureCheckoutCache(checkout, base) };
  };
  const retire = ({ checkout, gitDir }: { checkout: string; gitDir: string }) => {
    fs.rmSync(checkout, { recursive: true, force: true });
    fs.rmSync(gitDir, { recursive: true, force: true });
  };
  try {
    const abandoned = linkedCheckout('abandoned');
    const active = linkedCheckout('active');
    const uncertain = linkedCheckout('uncertain');
    const stillRegistered = linkedCheckout('registered');
    const noGitCheckout = path.join(fixture, 'no-git');
    fs.mkdirSync(noGitCheckout);
    const noGitCache = ensureCheckoutCache(noGitCheckout, base, { pid: 777, startId: 'dead-no-git' });
    retire(abandoned);
    retire(uncertain);
    fs.rmSync(stillRegistered.checkout, { recursive: true, force: true });
    fs.rmSync(noGitCheckout, { recursive: true, force: true });

    const unowned = path.join(base, 'px-tmp-aaaaaaaaaaaa');
    fs.mkdirSync(unowned);
    const plantedTarget = path.join(fixture, 'planted-target');
    fs.mkdirSync(plantedTarget);
    fs.copyFileSync(path.join(active.cache, CHECKOUT_CACHE_OWNER_FILE), path.join(plantedTarget, CHECKOUT_CACHE_OWNER_FILE));
    const planted = path.join(base, 'px-tmp-bbbbbbbbbbbb');
    fs.symlinkSync(plantedTarget, planted);
    const mismatched = linkedCheckout('mismatched');
    const ownerFile = path.join(mismatched.cache, CHECKOUT_CACHE_OWNER_FILE);
    const owner = JSON.parse(fs.readFileSync(ownerFile, 'utf8'));
    fs.writeFileSync(ownerFile, JSON.stringify({ ...owner, checkoutPath: `${owner.checkoutPath}-other` }));
    retire(mismatched);

    const liveness = (_pid: number, startId: string | null) => startId === uncertain.cache ? null : false;
    const uncertainOwner = JSON.parse(fs.readFileSync(path.join(uncertain.cache, CHECKOUT_CACHE_OWNER_FILE), 'utf8'));
    fs.writeFileSync(path.join(uncertain.cache, CHECKOUT_CACHE_OWNER_FILE), JSON.stringify({
      ...uncertainOwner, owner: { ...uncertainOwner.owner, startId: uncertain.cache },
    }));
    const report = recoverRecordedTempRoots({ manifestDir: path.join(fixture, 'manifests'), legacyCoverageBases: [base], ownerLiveness: liveness });

    assert.equal(fs.existsSync(abandoned.cache), false, 'retired checkout plus dead exact owner authorizes reclamation');
    for (const candidate of [active.cache, uncertain.cache, stillRegistered.cache, noGitCache, unowned, planted, mismatched.cache]) {
      assert.equal(fs.existsSync(candidate), true, `uncertain or active cache survives: ${candidate}`);
    }
    assert.deepEqual(report.reclaimed, [abandoned.cache]);
    assert.deepEqual(report.unresolved.map(entry => [path.basename(entry.root), entry.reason]).sort(), [
      [path.basename(mismatched.cache), 'checkout-cache path does not match its durable checkout identity'],
      [path.basename(noGitCache), 'durable linked-checkout identity is incomplete'],
      [path.basename(planted), 'checkout cache is not a non-symlink directory owned by this user'],
      [path.basename(stillRegistered.cache), 'checkout retirement cannot be confirmed'],
      [path.basename(uncertain.cache), 'owner absence cannot be confirmed'],
    ].sort());
    const again = recoverRecordedTempRoots({ manifestDir: path.join(fixture, 'manifests'), legacyCoverageBases: [base], ownerLiveness: liveness });
    assert.equal(again.reclaimed.length, 0, 'recovery is idempotent');
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});

test('pressure assessment protects live, retained, linked and mapped files and observes the strict age boundary (px-0091.02)',
  { skip: process.platform !== 'linux' && 'Linux mount and file identity observations' }, t => {
  const fixture = registeredMkdtemp('scratch-pressure-');
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const base = mkdtempAt(fixture, 'base-');
  const disposable = mkdtempAt(base, 'disposable-');
  const checkout = mkdtempAt(fixture, 'checkout-');
  fs.mkdirSync(path.join(checkout, '.git'));
  const retained = ensureCheckoutCache(checkout, base, { pid: 321, startId: 'exited' });
  const manifests = mkdtempAt(base, 'manifests-');
  const record = path.join(manifests, 'test-run-123');
  fs.mkdirSync(record);
  const live = registerRunnerOwner(record, { pid: 123, startId: 'live' }).register(mkdtempAt(base, 'live-'));
  const manifestOnly = mkdtempAt(base, 'worker-');
  fs.writeFileSync(path.join(record, '123.json'), JSON.stringify([manifestOnly]));
  const ambiguous = path.join(base, 'px-tmp-0123456789ab', 'coverage-scratch-Legacy');
  fs.mkdirSync(ambiguous, { recursive: true });
  const protectedService = path.join(disposable, 'systemd');
  const otherMount = path.join(disposable, 'other-mount');
  for (const dir of [protectedService, otherMount]) { fs.mkdirSync(dir); }
  const nowMs = 1_800_000_000_000;
  const old = nowMs - 24 * 60 * 60 * 1000;
  const write = (dir: string, name: string, mtimeMs = old - 1000) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, name);
    fs.utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
    return file;
  };
  const stale = write(disposable, 'stale');
  const oldLive = write(live, 'active-runner');
  const oldWorker = write(manifestOnly, 'active-worker');
  const oldRetained = write(retained, 'retained-checkout');
  const oldAmbiguous = write(ambiguous, 'no-trusted-owner');
  const boundary = write(disposable, 'exactly-24-hours', old);
  const recent = write(disposable, 'younger', old + 1000);
  const protectedFile = write(protectedService, 'secret');
  const offMount = write(otherMount, 'off-mount');
  const symlink = path.join(disposable, 'symlink');
  fs.symlinkSync(offMount, symlink);
  const descriptor = write(disposable, 'descriptor');
  const alias = path.join(base, 'alias');
  fs.linkSync(descriptor, alias);
  const mapping = write(disposable, 'mapping');
  const readFile = fs.readFileSync.bind(fs);
  const readDescriptor = (file: unknown) => typeof file === 'string' && /^\/proc\/self\/fdinfo\/(\d+)$/.exec(file);
  t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    const [file] = args;
    const contents = readFile(...args);
    const fd = readDescriptor(file);
    if (fd && fs.readlinkSync(`/proc/self/fd/${fd[1]}`) === otherMount) {
      // Model a second mount with the same device, as with a bind mount.
      return String(contents).replace(/^mnt_id:\s+\d+$/m, 'mnt_id: 999999');
    }
    return contents;
  });
  const active = new Map([
    [fileIdentity(fs.statSync(alias, { bigint: true })), 'open descriptor in PID 11'],
    [fileIdentity(fs.statSync(mapping, { bigint: true })), 'file mapping in PID 12'],
  ]);
  const inputs = {
    bases: [base], disposableRoots: [disposable], manifestDir: manifests, nowMs,
    ownerLiveness: (pid: number) => pid === 123,
    filesystem: (dir: string, now: number) => ({ ...scratchFilesystem(dir, now, scratchMountObservation), comparableMappings: true }),
  };
  const result = assessScratchPressure(stale, { ...inputs, observe: identities => {
    assert.ok(identities.has(fileIdentity(fs.statSync(stale, { bigint: true }))));
    return { complete: true, active };
  } });
  assert.ok(result.mount);
  const findings = new Map(result.findings.map(finding => [finding.path, finding]));
  const staleFinding = findings.get(stale);
  assert.ok(staleFinding, 'missing scratch finding');
  assert.equal(staleFinding.status, 'stale', staleFinding.reason);
  for (const file of [oldLive, oldWorker, oldRetained, descriptor, mapping]) {
    assert.equal(findings.get(file)?.status, 'active', file);
  }
  assert.match(findings.get(descriptor)!.reason, /open descriptor/);
  assert.match(findings.get(mapping)!.reason, /file mapping/);
  assert.match(findings.get(ambiguous)!.reason, /ownership/);
  assert.match(findings.get(protectedService)!.reason, /protected/);
  assert.match(findings.get(otherMount)!.reason, /mount boundary/);
  assert.match(findings.get(symlink)!.reason, /symlink/);
  for (const file of [boundary, recent, protectedFile, offMount, oldAmbiguous]) { assert.ok(!findings.has(file), file); }

  const before = fs.readdirSync(disposable, { recursive: true });
  const contents = new Map([stale, recent, protectedFile, offMount].map(file => [file, readFile(file, 'utf8')]));
  const partial = assessScratchPressure(base, { ...inputs, observe: () => ({ complete: false, active }) });
  assert.match(partial.findings.find(finding => finding.path === stale)!.reason, /visibility is incomplete/);
  assert.equal(partial.findings.find(finding => finding.path === mapping)?.status, 'active');
  assert.equal(partial.findings.find(finding => finding.path === oldLive)?.status, 'active');
  const unsupported = assessScratchPressure(base, { ...inputs, filesystem: (dir, now) => ({
    ...inputs.filesystem(dir, now), comparableMappings: false,
  }), observe: () => ({ complete: true, active }) });
  assert.match(unsupported.findings.find(finding => finding.path === stale)!.reason, /mapping identity/);
  assert.equal(unsupported.findings.find(finding => finding.path === oldLive)?.status, 'active');
  const unknown = assessScratchPressure(base, {
    ...inputs, filesystem: (dir, now) => scratchFilesystem(dir, now, { ...scratchMountObservation, readMounts: () => [] }),
    observe: () => assert.fail('unknown mount must not trigger a process scan') });
  assert.equal(unknown.mount, null);
  assert.deepEqual(unknown.findings.map(finding => finding.status), ['unresolved']);

  assert.deepEqual(fs.readdirSync(disposable, { recursive: true }), before);
  for (const [file, expected] of contents) { assert.equal(readFile(file, 'utf8'), expected); }
  assert.equal(fs.readlinkSync(symlink), offMount);
});

test('pressure assessment leaves files unresolved when their observation changes (px-0091.02)',
  { skip: process.platform !== 'linux' && 'Linux mount and file identity observations' }, t => {
  const fixture = registeredMkdtemp('scratch-pressure-race-');
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));
  const disposable = mkdtempAt(fixture, 'disposable-');
  const file = path.join(disposable, 'raced');
  fs.writeFileSync(file, 'old');
  fs.utimesSync(file, 1, 1);
  const result = assessScratchPressure(fixture, {
    bases: [fixture], disposableRoots: [disposable], manifestDir: path.join(fixture, 'manifests'),
    ownerLiveness: () => null,
    filesystem: (dir, now) => scratchFilesystem(dir, now, scratchMountObservation),
    observe: () => {
      fs.renameSync(file, file + '.moved');
      fs.writeFileSync(file, 'replacement');
      return { complete: true, active: new Map() };
    },
  });
  assert.deepEqual(result.findings.map(({ path, status }) => [path, status]), [[file, 'unresolved']]);
});

// Pressure pass (px-0091.03): custody boundary before any removal.
function pressureFixture() {
  const fixture = registeredMkdtemp('px-0091-03-');
  const base = path.join(fixture, 'base');
  const checkout = path.join(base, 'px-tmp-0123456789ab');
  fs.mkdirSync(checkout, { recursive: true });
  const nowMs = Date.now();
  const HOUR = 3_600_000;
  const root = (name: string, pid: number | null) => {
    const dir = path.join(checkout, name);
    fs.mkdirSync(dir);
    if (pid !== null) {
      const record = path.join(fixture, `test-run-${pid}`); fs.mkdirSync(record, { recursive: true });
      registerRunnerOwner(record, { pid, startId: 'recorded' }).register(dir);
    }
    return dir;
  };
  const file = (dir: string, name: string, ageMs: number) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, 'x');
    const at = (nowMs - ageMs) / 1000;
    fs.utimesSync(target, at, at);
    return target;
  };
  const low = { availableBytes: 1, freeInodes: 1 };
  const options = (liveness: (_pid: number) => boolean | null, capacity: () => { availableBytes: number; freeInodes: number } = () => low) =>
    ({ directories: [base], bases: [base], ownerLiveness: liveness, capacity, shortfall: (c: { availableBytes: number; freeInodes: number }) => c.availableBytes >= 64 * 1048576 && c.freeInodes > 0 ? null : 'low', now: () => nowMs });
  return { fixture, base, checkout, root, file, nowMs, HOUR, options };
}

test('pressure pass removes only strictly-old files from ended-owner roots taken into custody and retains the rest with reasons (px-0091.03)', () => {
  const f = pressureFixture();
  try {
    const ended = f.root('coverage-scratch-ended1', 111);
    const old = f.file(ended, 'old', 25 * f.HOUR);
    const boundary = f.file(ended, 'boundary', 24 * f.HOUR);
    const fresh = f.file(ended, 'fresh', f.HOUR);
    fs.mkdirSync(path.join(ended, 'sub'));
    const nested = f.file(path.join(ended, 'sub'), 'nested-old', 48 * f.HOUR);
    const outside = path.join(f.fixture, 'outside'); fs.mkdirSync(outside);
    const guarded = f.file(outside, 'guarded', 48 * f.HOUR);
    fs.symlinkSync(outside, path.join(ended, 'link'));
    const live = f.root('coverage-scratch-live22', 222); const liveOld = f.file(live, 'old', 48 * f.HOUR);
    const unknown = f.root('coverage-scratch-unkn33', 333); const unknownOld = f.file(unknown, 'old', 48 * f.HOUR);
    const legacy = f.root('coverage-scratch-legacy', null); const legacyOld = f.file(legacy, 'old', 48 * f.HOUR);
    const unregistered = path.join(f.base, 'elsewhere', 'coverage-scratch-other6'); fs.mkdirSync(unregistered, { recursive: true });
    const unregisteredOld = f.file(unregistered, 'old', 48 * f.HOUR);
    const [report] = reclaimLowCapacityScratch(f.options(pid => pid === 222 ? true : pid === 333 ? null : false));
    void boundary; void fresh;
    assert.deepEqual(report.removedFiles.map(entry => path.basename(entry)).sort(), ['nested-old', 'old']);
    const custody = path.join(f.checkout, fs.readdirSync(f.checkout).find(name => name.startsWith('.parallix-reclaim-custody-')) ?? 'missing');
    for (const kept of [path.join(custody, 'boundary'), path.join(custody, 'fresh'), path.join(custody, '.parallix-scratch-owner.json'), guarded, liveOld, unknownOld, legacyOld, unregisteredOld]) { assert.equal(fs.existsSync(kept), true, `must survive: ${kept}`); }
    for (const gone of [old, nested]) { assert.equal(fs.existsSync(gone), false); }
    assert.equal(fs.existsSync(ended), false, 'ended root left original path by atomic rename');
    assert.equal(fs.readdirSync(custody).includes('sub'), false, 'emptied directories are removed');
    const reasons = new Map(report.retained.map(entry => [path.basename(entry.path), entry.reason]));
    assert.match(reasons.get('boundary') ?? '', /boundary/);
    assert.match(reasons.get('fresh') ?? '', /newer than 24 hours/);
    assert.match(reasons.get('link') ?? '', /symlink/);
    assert.match(reasons.get('coverage-scratch-live22') ?? '', /owner is live/);
    assert.match(reasons.get('coverage-scratch-unkn33') ?? '', /cannot be confirmed/);
    assert.match(reasons.get('coverage-scratch-legacy') ?? '', /legacy or unregistered/);
    assert.equal(report.before.available && report.before.availableBytes, 1);
  } finally { fs.rmSync(f.fixture, { recursive: true, force: true }); }
});

test('pressure pass never touches healthy or unreadable mounts, and a revived owner or reused root name keeps its data (px-0091.03)', () => {
  const f = pressureFixture();
  try {
    const ended = f.root('coverage-scratch-ended1', 111); const oldFile = f.file(ended, 'old', 48 * f.HOUR);
    const healthy = reclaimLowCapacityScratch(f.options(() => false, () => ({ availableBytes: 10 ** 12, freeInodes: 10 ** 6 })));
    assert.deepEqual(healthy, []);
    assert.equal(fs.existsSync(oldFile), true);
    const failed = reclaimLowCapacityScratch(f.options(() => false, () => { throw new Error('statfs EIO'); }));
    assert.equal(failed[0].before.available, false);
    assert.match((failed[0].before as { reason: string }).reason, /statfs EIO/);
    assert.equal(fs.existsSync(oldFile), true);
    // Owner appears live once custody is taken (replaced or revived before custody): restored, untouched.
    let calls = 0;
    const [revived] = reclaimLowCapacityScratch(f.options(() => ++calls <= 1 ? false : true));
    assert.equal(fs.existsSync(oldFile), true, 'revived root restored with data');
    assert.match(revived.retained[0].reason, /restored/);
    assert.deepEqual(revived.removedFiles, []);
  } finally { fs.rmSync(f.fixture, { recursive: true, force: true }); }
});

test('interrupted custody is resumed on retry without touching a worker that reused the root name (px-0091.03)', () => {
  const f = pressureFixture();
  try {
    const ended = f.root('coverage-scratch-ended1', 111);
    f.file(ended, 'old', 48 * f.HOUR); { const at = (f.nowMs - 48 * f.HOUR) / 1000; fs.utimesSync(path.join(ended, '.parallix-scratch-owner.json'), at, at); }
    const custody = path.join(f.checkout, '.parallix-reclaim-custody-0123456789ab');
    fs.renameSync(ended, custody);
    const reused = f.root('coverage-scratch-ended1', 222); const mine = f.file(reused, 'old', 48 * f.HOUR);
    const [report] = reclaimLowCapacityScratch(f.options(pid => pid === 222));
    assert.equal(fs.existsSync(custody), false, 'interrupted custody finished');
    assert.equal(fs.existsSync(mine), true, 'reused root name keeps its live data');
    assert.equal(report.removedFiles.length, 2, 'payload and aged owner record');
  } finally { fs.rmSync(f.fixture, { recursive: true, force: true }); }
});

test('pressure pass retains a file touched, an owner revived or an age changed between selection and removal, and reports removal failures (px-0091.03)', (t) => {
  const f = pressureFixture();
  try {
    const touched = f.root('coverage-scratch-touch1', 111); const touchedFile = f.file(touched, 'old', 48 * f.HOUR);
    let first = true;
    const touching = { ...f.options(() => false), now: () => { if (first) { first = false; fs.utimesSync(path.join(f.checkout, fs.readdirSync(f.checkout).find(n => n.startsWith('.parallix-reclaim-custody-')) ?? '', 'old'), f.nowMs / 1000, f.nowMs / 1000); } return f.nowMs; } };
    const [touchedReport] = reclaimLowCapacityScratch(touching);
    assert.deepEqual(touchedReport.removedFiles, []);
    assert.ok(touchedReport.retained.some(entry => /replaced or touched/.test(entry.reason)));
    void touchedFile;
  } finally { fs.rmSync(f.fixture, { recursive: true, force: true }); }
  const g = pressureFixture();
  try {
    g.file(g.root('coverage-scratch-reviv1', 111), 'old', 48 * g.HOUR);
    let calls = 0;
    const [revived] = reclaimLowCapacityScratch(g.options(() => ++calls <= 2 ? false : true));
    assert.deepEqual(revived.removedFiles, []);
    assert.ok(revived.retained.some(entry => /owner identity could not be revalidated/.test(entry.reason)));
  } finally { fs.rmSync(g.fixture, { recursive: true, force: true }); }
  const h = pressureFixture();
  try {
    h.file(h.root('coverage-scratch-young1', 111), 'old', 48 * h.HOUR);
    let nowCalls = 0;
    const [young] = reclaimLowCapacityScratch({ ...h.options(() => false), now: () => ++nowCalls === 2 ? h.nowMs - 48 * h.HOUR : h.nowMs });
    assert.deepEqual(young.removedFiles, []);
    assert.ok(young.retained.some(entry => /not strictly older than 24 hours/.test(entry.reason)));
  } finally { fs.rmSync(h.fixture, { recursive: true, force: true }); }
  if (process.getuid?.() === 0) { return; }
  const k = pressureFixture();
  const lockedDir = () => path.join(k.checkout, fs.readdirSync(k.checkout).find(n => n.startsWith('.parallix-reclaim-custody-')) ?? '', 'sub');
  try {
    const root = k.root('coverage-scratch-locked', 111);
    fs.mkdirSync(path.join(root, 'sub')); k.file(path.join(root, 'sub'), 'old', 48 * k.HOUR);
    fs.chmodSync(path.join(root, 'sub'), 0o500);
    const [locked] = reclaimLowCapacityScratch(k.options(() => false));
    assert.ok(locked.retained.some(entry => /removal failed/.test(entry.reason)));
  } finally { try { fs.chmodSync(lockedDir(), 0o700); } catch (_) { /* gone */ } fs.rmSync(k.fixture, { recursive: true, force: true }); }
  t.diagnostic('removal-failure case ran');
});

test('pressure report lists the mount, capacity before and after, removals and retained reasons, or an unavailable reading (px-0091.03)', () => {
  const lines = formatScratchPressureReport({
    mount: '/m', before: { available: true, availableBytes: 1, freeInodes: 2 }, after: { available: false, reason: 'statfs EIO' },
    removedFiles: ['/m/a'], retained: [{ path: '/m/b', reason: 'newer than 24 hours' }],
  });
  assert.deepEqual(lines, [
    '[scratch-pressure] mount=/m; before=1 bytes, 2 inodes; after=unavailable (statfs EIO); removedFiles=1; retained=1',
    '[scratch-pressure] removed /m/a',
    '[scratch-pressure] retained /m/b (newer than 24 hours)',
  ]);
});
