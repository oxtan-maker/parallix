import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { caseRoot } from '../../fixtures/case-root.js';
import { readIntegrationGateResult } from '../../fixtures/e2e-lifecycle-fixture.js';
import { integration } from '../../fixtures/integration-journey.js';
import { corrected, repaired } from '../../fixtures/integration-goldens.js';
import { workflow } from '../../fixtures/workflow-scenario.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

function findExecutable(name: string): string {
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (!directory) { continue; }
    const candidate = path.join(directory, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* keep looking */ }
  }
  throw new Error(`Could not resolve ${name} on PATH`);
}

function writeExecutable(file: string, source: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source, 'utf8');
  fs.chmodSync(file, 0o755);
}

function cleanCheckout(destination: string) {
  const listing = spawnSync('git', ['-C', REPO_ROOT, 'ls-files', '-z'], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000,
  });
  assert.equal(listing.status, 0, listing.stderr);
  for (const relative of listing.stdout.split('\0').filter(Boolean)) {
    const source = path.join(REPO_ROOT, relative);
    const target = path.join(destination, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    fs.chmodSync(target, fs.statSync(source).mode & 0o777);
  }
}

function hostedStaticEnvironment(root: string, bin: string, log: string, tmpdir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of [
    'PARALLIX_EXECUTION_ROOT', 'PARALLIX_NODE', 'PARALLIX_TEST_MANIFEST_DIR',
    'PARALLIX_TEST_FIXTURE_TMPDIR', 'PARALLIX_CHILD_CPU_USAGE_MODULE', 'PARALLIX_TEST_CPU_PROFILE_DIR',
    'NODE_TEST_CONTEXT', 'NODE_V8_COVERAGE', 'NODE_OPTIONS', 'BASH_ENV',
  ]) { delete env[key]; }
  return {
    ...env,
    CI: 'true',
    GITHUB_ACTIONS: 'true',
    PARALLIX_NO_BUBBLEWRAP: '1',
    HOME: path.join(root, 'home'),
    TMPDIR: tmpdir,
    NPM_CONFIG_CACHE: path.join(root, 'npm-cache'),
    NO_UPDATE_NOTIFIER: '1',
    PARALLIX_SCRIPTED_GATE_LOG: log,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
  };
}

test('UC-5.1 blocked dependents wait for a committed repair, new review and passing run', async () => {
  await integration('task-42', 'gateRepair', s => {
    const { land, slug } = s;
    const gates = [
      { key: 'format', order: 1, command: 'git rev-parse HEAD >> ../format; [[ $(< hello.sh) == printf* ]] || { echo first-defect >&2; exit 7; }' },
      { key: 'newline', order: 4, command: 'git rev-parse HEAD >> ../newline; [[ $(< hello.sh) == *\\\\n* ]] || { echo second-defect >&2; exit 3; }' },
      { key: 'syntax', order: 2, command: 'git rev-parse HEAD >> ../syntax && bash -n hello.sh' },
      { key: 'output', order: 3, command: 'git rev-parse HEAD >> ../output && [[ $(bash hello.sh) == "Hello World" ]]', after: ['format'] },
    ];
    s.setGates(gates);
    function runs(key: string) {
      const file = path.join(s.root, '..', key);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n') : [];
    }
    s.reviewed('missing');
    const base = s.head();
    const failure = s.px(['review', slug], 'fail');
    assert.match(failure, /first-defect/);
    assert.match(failure, /second-defect/);
    assert.match(failure, /2 failed, 1 blocked, 0 cancelled/);
    assert.match(failure, /output blocked by format/);
    const failed = readIntegrationGateResult(s.tree);
    assert.equal(failed?.status, 'failed');
    assert.ok(failed.gateRunId);
    assert.equal(s.candidate('show', failed.revision + ':hello.sh'), corrected.trim());
    const candidate = s.candidate('rev-parse', 'HEAD');
    assert.match(s.px(land, 'fail'), /IMPLEMENTER_ARTIFACT_RETRY_EXHAUSTED.*px review task-42/);
    s.assertOpen('review');
    assert.equal(s.head(), base);
    assert.equal(s.candidate('rev-parse', 'HEAD'), candidate);
    assert.deepEqual(readIntegrationGateResult(s.tree), failed);
    assert.deepEqual(runs('newline'), [failed.revision]);
    assert.deepEqual(runs('format'), [failed.revision]);
    assert.deepEqual(runs('syntax'), [failed.revision]);
    assert.deepEqual(runs('output'), []);

    s.px(['review', slug]);
    s.assertApproved(2);
    const passed = readIntegrationGateResult(s.tree);
    assert.equal(passed?.status, 'passed');
    assert.ok(passed.gateRunId && passed.gateRunId !== failed.gateRunId);
    assert.notEqual(passed.revision, failed.revision);
    assert.equal(s.candidate('show', passed.revision + ':hello.sh'), repaired.trim());
    assert.ok(s.px(land).includes('recorded run ' + passed.gateRunId));
    assert.deepEqual(runs('newline'), [failed.revision, passed.revision]);
    assert.deepEqual(runs('format'), [failed.revision, passed.revision]);
    assert.deepEqual(runs('syntax'), [failed.revision, passed.revision]);
    assert.deepEqual(runs('output'), [passed.revision]);
    s.assertClosed(s.assertSquash(base, repaired));
  });
});

test('UC-5.1 GitHub static gate builds a clean checkout before repository rules and the first scripted journey starts', async t => {
  const checkout = caseRoot('integration-gates-hosted-static-');
  t.after(() => checkout.dispose());
  // tsx creates a Unix-domain IPC pipe under TMPDIR. Use a short,
  // manifest-tracked case root so forced runner cleanup also reclaims it.
  const tmp = caseRoot('pxg-');
  t.after(() => tmp.dispose());
  const realNpm = findExecutable('npm');
  const realNode = process.execPath;
  const bin = path.join(checkout.root, 'bin');
  const log = path.join(checkout.root, 'external-calls.log');
  const repo = path.join(checkout.root, 'checkout');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(path.join(checkout.root, 'home'));
  fs.mkdirSync(path.join(checkout.root, 'npm-cache'));
  cleanCheckout(repo);

  assert.equal(fs.existsSync(path.join(repo, 'build')), false, 'clean checkout starts without ignored build output');
  assert.equal(fs.existsSync(path.join(repo, 'NOTICES')), false, 'clean checkout starts without ignored NOTICES');
  // The lockfile-installed dependency tree is the frozen dependency input; no
  // install or registry resolution is scripted. Keep npm/npx ahead of the
  // runtime directory verify-local prepends by placing node beside them.
  fs.symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(repo, 'node_modules'), 'dir');
  fs.symlinkSync(realNode, path.join(bin, 'node'));
  const lockfile = fs.readFileSync(path.join(repo, 'pnpm-lock.yaml'));
  fs.writeFileSync(log, '');

  writeExecutable(path.join(bin, 'npm'), `#!${realNode}
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.PARALLIX_SCRIPTED_GATE_LOG, 'npm ' + args.join(' ') + '\\n');
const realNpm = ${JSON.stringify(realNpm)};
function run(execArgs) {
  const result = spawnSync(realNpm, execArgs, { stdio: 'inherit' });
  if (result.error) { throw result.error; }
  process.exit(result.status ?? 1);
}
function isStagedWebCall(args) {
  if (args.length !== 5 || args[0] !== 'run' || args[1] !== 'build:web' || args[2] !== '--' || args[3] !== '--outDir') return false;
  const stagedWeb = args[4];
  const stagingName = path.basename(path.dirname(stagedWeb));
  const stagingId = stagingName.startsWith('.build-staging.') ? stagingName.slice('.build-staging.'.length) : '';
  return /^[0-9]+$/.test(stagingId) && stagedWeb === path.join(process.cwd(), stagingName, 'web');
}
if (args.length === 2 && args[0] === 'run' && ['build', 'bundle'].includes(args[1])) { run(args); }
if (isStagedWebCall(args)) { run(args); }
if (args.length === 2 && args[0] === 'run' && args[1] === 'test:repository') {
  run(['run', 'test:repository', '--', 'test/repository/scripts/npm-package-bundle-and-release-contract.test.ts']);
}
if (args.length === 2 && args[0] === 'run' && args[1] === 'typecheck') {
  console.log('PASS: scripted typecheck');
  process.exit(0);
}
console.error('unexpected npm call: ' + args.join(' '));
process.exit(97);
`);
  writeExecutable(path.join(bin, 'npx'), `#!${realNode}
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const args = process.argv.slice(2);
const line = JSON.stringify(args);
fs.appendFileSync(process.env.PARALLIX_SCRIPTED_GATE_LOG, 'npx ' + line + '\\n');
if (line === JSON.stringify(['--yes', 'eslint', 'src/', 'web/', '--max-warnings', '0'])) {
  console.log('PASS: scripted ESLint clean');
  process.exit(0);
}
if (line === JSON.stringify(['tsx', 'test/lib/test-layout-validation.ts'])) {
  const result = spawnSync(${JSON.stringify(realNode)}, ['--import', 'tsx', 'test/lib/test-layout-validation.ts'], { stdio: 'inherit' });
  if (result.error) { throw result.error; }
  process.exit(result.status ?? 1);
}
if (line === JSON.stringify(['tsc', '--noEmit', '--project', 'tsconfig.test.json'])) {
  console.log('PASS: scripted test typecheck');
  process.exit(0);
}
console.error('unexpected npx call: ' + line);
process.exit(97);
`);
  writeExecutable(path.join(bin, 'pnpm'), `#!${realNode}
const fs = require('node:fs');
fs.appendFileSync(process.env.PARALLIX_SCRIPTED_GATE_LOG, 'pnpm ' + process.argv.slice(2).join(' ') + '\\n');
console.error('unexpected dependency install call');
process.exit(97);
`);

  const result = spawnSync('./scripts/verify-local.sh', ['static-analysis'], {
    cwd: repo,
    env: hostedStaticEnvironment(checkout.root, bin, log, tmp.root),
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) { throw result.error; }
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  const detail = `status=${result.status}\\nstandard output:\\n${result.stdout}\\nstandard error:\\n${result.stderr}\\nscripted external calls:\\n${calls.join('\\n')}`;
  assert.equal(result.status, 0, detail);
  assert.ok(fs.existsSync(path.join(repo, 'build', 'px.mjs')), 'static gate built the clean checkout payload');
  assert.equal(calls.length, 8, `static gate must run exactly eight declared calls:\\n${calls.join('\\n')}`);
  const stagedWebCall = calls[5];
  const stagedWebPrefix = `npm run build:web -- --outDir ${path.join(repo, '.build-staging.')}`;
  assert.ok(stagedWebCall.startsWith(stagedWebPrefix), `staged web output must be inside the clean checkout:\\n${stagedWebCall}`);
  assert.match(stagedWebCall.slice(stagedWebPrefix.length), /^[0-9]+[\\/]web$/);
  // The staging directory contains the build PID; validate its shape separately,
  // then compare the complete ordered call list without ignoring any entries.
  assert.deepEqual(calls, [
    `npx ${JSON.stringify(['--yes', 'eslint', 'src/', 'web/', '--max-warnings', '0'])}`,
    'npm run typecheck',
    `npx ${JSON.stringify(['tsx', 'test/lib/test-layout-validation.ts'])}`,
    'npm run build',
    'npm run bundle',
    stagedWebCall,
    'npm run test:repository',
    `npx ${JSON.stringify(['tsc', '--noEmit', '--project', 'tsconfig.test.json'])}`,
  ], `static gate must run exactly the declared calls:\\n${calls.join('\\n')}`);
  assert.ok(!calls.some(call => call.startsWith('pnpm ')), 'frozen dependencies never install');
  assert.deepEqual(fs.readFileSync(path.join(repo, 'pnpm-lock.yaml')), lockfile, 'frozen lockfile stays unchanged');
  assert.equal(fs.lstatSync(path.join(repo, 'node_modules')).isSymbolicLink(), true);

  // The static step no longer blocks the next workflow step: the first
  // scripted CLI journey starts and consumes its declared agent call.
  await workflow('backlog', ({ px }) => {
    const output = px(['draft', 'task-42', '--agent', 'custom']);
    assert.match(output, /Drafted task-42 in /);
    assert.match(output, /Next: px active/);
  });
});
