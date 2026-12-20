import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import os from 'node:os';
import { checkoutTestTmpdir, createTestTranscriptRoot, planTestScratch, restoreFixtureTmpdir } from '../../lib/test-tmpdir.js';
import { DISK_TEMP_FALLBACK, bulkStorageProbe } from '../../../src/adapters/process/bulk-storage.js';
import { CHECKOUT_CACHE_OWNER_FILE, ensureCheckoutCache, readCheckoutCacheOwner, retireCheckoutCache } from '../../../src/adapters/verification/checkout-cache.js';
import { mkdtemp, mkdtempAt } from '../../helpers/temp-dir.js';

test('each checkout gets one stable private temporary directory outside the repository', () => {
  const base = mkdtemp('test-tmpdir-');
  try {
    const first = checkoutTestTmpdir('/work/repo-a', base);
    assert.equal(checkoutTestTmpdir('/work/repo-a/', base), first, 'the same checkout reuses its directory, keeping the tsx cache warm');
    const compileCache = path.join(first, 'node-compile-cache');
    fs.mkdirSync(compileCache);
    fs.writeFileSync(path.join(compileCache, 'warm-entry'), 'warm');
    assert.equal(path.join(checkoutTestTmpdir('/work/repo-a', base), 'node-compile-cache'), compileCache,
      'the same checkout reuses its Node compile-cache path');
    assert.equal(fs.readFileSync(path.join(compileCache, 'warm-entry'), 'utf8'), 'warm');
    const other = checkoutTestTmpdir('/work/repo-b', base);
    assert.notEqual(other, first, 'another checkout never shares it');
    assert.notEqual(path.join(other, 'node-compile-cache'), compileCache, 'distinct checkouts isolate Node compile caches');
    assert.equal(path.dirname(first), base);
    assert.ok(fs.statSync(first).isDirectory());
    assert.equal(fs.statSync(path.join(first, CHECKOUT_CACHE_OWNER_FILE)).mode & 0o777, 0o600);
    assert.deepEqual(readCheckoutCacheOwner(first), {
      kind: 'parallix-checkout-cache', version: 1, cacheRoot: first,
      checkoutPath: '/work/repo-a', checkoutGitDir: null, repositoryGitDir: null,
      owner: { pid: process.pid, startId: readCheckoutCacheOwner(first)?.owner.startId ?? null },
    }, 'cache creation durably records checkout, repository, and process identity');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('runner scratch plans name each directory before allocation (px-0091.01)', t => {
  const root = mkdtemp('runner-scratch-plan-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tmp = path.join(root, 'tmpfs');
  const checkout = path.join(root, 'checkout');
  fs.mkdirSync(tmp);
  fs.mkdirSync(checkout, { recursive: true });
  t.mock.method(os, 'tmpdir', () => tmp);

  const stableRoot = checkoutTestTmpdir(checkout, tmp, { create: false });
  assert.deepEqual(new Set(planTestScratch(checkout).scratchDirs), new Set([stableRoot, path.join(tmp, 'parallix-temp-root-manifests')]));

  const fixtureBase = path.join(root, 'fixtures');
  const fixtureRoot = checkoutTestTmpdir(checkout, fixtureBase, { create: false });
  assert.deepEqual(planTestScratch(checkout, { fixtureBase }).scratchDirs, [
    fixtureRoot, stableRoot, path.join(tmp, 'parallix-temp-root-manifests'),
  ]);
  assert.deepEqual(fs.readdirSync(tmp), []);
  assert.equal(fs.existsSync(fixtureBase), false);
});

test('a planted link at the checkout directory on a shared base is refused (TASK-2816)', () => {
  const base = mkdtemp('test-tmpdir-planted-');
  try {
    const expected = checkoutTestTmpdir('/work/repo-a', base);
    fs.rmSync(expected, { recursive: true });
    fs.mkdirSync(path.join(base, 'elsewhere'));
    fs.symlinkSync(path.join(base, 'elsewhere'), expected);
    assert.throws(() => checkoutTestTmpdir('/work/repo-a', base), /Unsafe checkout temporary directory/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('checkout cache retirement accepts a symlinked temporary base (TASK-2843 F1)', () => {
  const fixture = mkdtemp('test-tmpdir-symlink-base-');
  try {
    const realBase = path.join(fixture, 'real'), linkedBase = path.join(fixture, 'linked');
    fs.mkdirSync(realBase); fs.symlinkSync(realBase, linkedBase);
    const cache = ensureCheckoutCache('/work/repo-a', linkedBase);
    assert.equal(retireCheckoutCache('/work/repo-a', linkedBase), true);
    assert.equal(fs.existsSync(cache), false);
  } finally { fs.rmSync(fixture, { recursive: true, force: true }); }
});


test('test bootstraps restore fixture TMPDIR and register private disk-backed transcript storage (TASK-2816)', t => {
  const base = mkdtemp('test-transcript-isolation-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  t.mock.method(os, 'tmpdir', () => base);
  t.mock.method(bulkStorageProbe, 'statfs', () => ({ type: 0xef53 }));
  t.mock.method(bulkStorageProbe, 'writable', () => true);
  const registered: string[] = [];
  const root = createTestTranscriptRoot(dir => registered.push(dir));
  assert.deepEqual(registered, [root]);
  assert.equal(path.dirname(root), base);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  const before = { TMPDIR: process.env.TMPDIR, fixture: process.env.PARALLIX_TEST_FIXTURE_TMPDIR };
  try {
    process.env.PARALLIX_TEST_FIXTURE_TMPDIR = base;
    process.env.TMPDIR = '/disk/raw-coverage';
    restoreFixtureTmpdir();
    assert.equal(process.env.TMPDIR, base, 'fixtures return to the original filesystem after native coverage initialization');
  } finally {
    for (const [key, value] of Object.entries({ TMPDIR: before.TMPDIR, PARALLIX_TEST_FIXTURE_TMPDIR: before.fixture })) {
      if (value === undefined) { delete process.env[key]; } else { process.env[key] = value; }
    }
  }
});

test('nested test bootstraps retain private disk storage when their checkout is on tmpfs (TASK-2816)', t => {
  const base = mkdtemp('nested-test-transcripts-');
  const inherited = path.join(base, 'parent-transcripts');
  fs.mkdirSync(inherited, { mode: 0o700 });
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const previous = process.env.PARALLIX_TEST_TRANSCRIPT_TMPDIR;
  t.after(() => {
    if (previous === undefined) { delete process.env.PARALLIX_TEST_TRANSCRIPT_TMPDIR; }
    else { process.env.PARALLIX_TEST_TRANSCRIPT_TMPDIR = previous; }
  });
  process.env.PARALLIX_TEST_TRANSCRIPT_TMPDIR = inherited;
  t.mock.method(bulkStorageProbe, 'statfs', (dir: string) => ({ type: dir === inherited ? 0xef53 : 0x01021994 }));
  t.mock.method(bulkStorageProbe, 'writable', (dir: string) => dir === inherited);
  const registered: string[] = [];
  const root = createTestTranscriptRoot(dir => registered.push(dir));
  assert.equal(path.dirname(root), inherited);
  assert.deepEqual(registered, [root]);
  assert.equal(fs.statSync(root).mode & 0o777, 0o700);
  fs.rmSync(root, { recursive: true });
  assert.ok(fs.existsSync(inherited), 'child cleanup preserves its live parent');
  t.mock.method(bulkStorageProbe, 'statfs', () => ({ type: 0x01021994 }));
  assert.throws(() => createTestTranscriptRoot(() => {}), /Isolated test transcripts need disk-backed storage/,
    'an inherited path is still checked, never silently accepted on tmpfs');
});
