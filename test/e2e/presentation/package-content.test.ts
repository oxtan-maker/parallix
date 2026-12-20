import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { assertBundleShell, useWebArtifactFixture } from '../../fixtures/web-bundle.fixture.js';
import { checksumViolations, packageFiles, violationsFor } from '../../../scripts/package-content-audit.js';

// PX-0054.02: a checkout can retain prompts/repair.md while its published
// payload omits build/prompts/repair.md. Exercise npm's real file selection,
// not just violationsFor() with a hand-written list.
const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
const BUILD = path.join(ROOT, 'build');

test.before(() => {
  if (fs.existsSync(path.join(BUILD, 'px.mjs'))) { return; }
  const result = spawnSync('npm', ['run', 'build'], {
    cwd: ROOT, encoding: 'utf8', timeout: 300_000,
  });
  if (result.error) { throw result.error; }
  assert.equal(result.status, 0, result.stdout + result.stderr);
}, { timeout: 300_000 });

// Reuse the existing source-free host contract. Its old integration suite
// remains in place until the operator-owned verification cutover.
useWebArtifactFixture();

function disposablePackage(t: test.TestContext): string {
  const root = mkdtemp('parallix-cutover-package-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const entry of ['LICENSE', 'NOTICES', 'README.md', 'package.json']) {
    fs.cpSync(path.join(ROOT, entry), path.join(root, entry), { recursive: true });
  }
  const sea = path.join(BUILD, 'sea');
  fs.cpSync(BUILD, path.join(root, 'build'), {
    recursive: true,
    filter: source => source !== sea && !source.startsWith(sea + path.sep),
  });
  return root;
}

function auditViolations(root: string): string[] {
  const previous = process.env.PARALLIX_PREBUILT_PACK;
  process.env.PARALLIX_PREBUILT_PACK = '1';
  try {
    const files = packageFiles(root);
    return [...violationsFor(files), ...checksumViolations(root, files)];
  } finally {
    if (previous === undefined) { delete process.env.PARALLIX_PREBUILT_PACK; }
    else { process.env.PARALLIX_PREBUILT_PACK = previous; }
  }
}

function runBuiltCli(packageRoot: string) {
  const home = path.join(packageRoot, 'home');
  fs.mkdirSync(home, { recursive: true });
  const result = spawnSync(process.execPath, [path.join(packageRoot, 'build', 'px.mjs'), '--version'], {
    cwd: packageRoot,
    env: { ...process.env, HOME: home, PARALLIX_HOME: home, FORCE_COLOR: '0' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (result.error) { throw result.error; }
  return { status: result.status, output: result.stdout + result.stderr };
}

test('built CLI runs from a source-free payload (PX-0054.02)', t => {
  const packageRoot = disposablePackage(t);
  assert.equal(fs.existsSync(path.join(packageRoot, 'src')), false);
  assert.equal(fs.existsSync(path.join(packageRoot, 'node_modules')), false);
  for (const asset of ['build/prompts/repair.md', 'build/web/index.html', 'build/web/manifest.json']) {
    assert.ok(fs.existsSync(path.join(packageRoot, asset)), `${asset} must survive packaging`);
  }
  const cli = runBuiltCli(packageRoot);
  assert.equal(cli.status, 0, cli.output);
  assert.match(cli.output, /build[\\/]px\.mjs/);
});

test('package audit rejects an omitted repair prompt in a disposable npm payload (PX-0054.02)', t => {
  assert.ok(fs.existsSync(path.join(ROOT, 'prompts', 'repair.md')),
    'the checkout prompt must remain present while only the packaged copy is removed');
  const packageRoot = disposablePackage(t);
  fs.rmSync(path.join(packageRoot, 'build', 'prompts', 'repair.md'));
  const violations = auditViolations(packageRoot);
  assert.ok(violations.includes('missing required package file: build/prompts/repair.md'),
    violations.join('\n'));
});

test('checksum guard rejects corruption in a disposable payload', t => {
  const packageRoot = disposablePackage(t);
  fs.appendFileSync(path.join(packageRoot, 'build', 'px.mjs'), '\n// disposable corruption\n');
  const violations = checksumViolations(packageRoot, ['build/px.mjs']);
  assert.ok(violations.some(violation => violation.startsWith('checksum mismatch for build/px.mjs')),
    violations.join('\n'));
});

test('packaged web host serves its shell, local assets and font subsets', { timeout: 120_000 }, async t => {
  await assertBundleShell(t);
});
