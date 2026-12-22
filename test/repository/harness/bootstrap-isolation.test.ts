


import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { setCommandPathProbe, setLauncherHealthProbe } from '../../../src/adapters/agents/launcher-probes.js';

test('bootstrap probe doubles reach launcher selection loaded afterwards (TASK-2622.18)', async () => {
  const observed: { command: string; args: string[]; }[] = [];
  setCommandPathProbe(name => name === 'bootstrap-probe-fixture' ? name : null);
  setLauncherHealthProbe((command, args) => {
    observed.push({ command, args });
    return { ok: false as const, reason: 'fixture rejection' as const };
  });
  try {
    const { workflowLauncherStatus } = await import('../../../src/adapters/agents/launcher-selection.js');
    const status = workflowLauncherStatus('bootstrap-probe-fixture');
    assert.equal(status.supported, false);
    assert.equal(status.health, 'probe-failed');
    assert.equal(status.reason, 'fixture rejection');
    assert.deepEqual(observed, [{ command: 'bootstrap-probe-fixture', args: ['--help'] }]);
  } finally {
    setCommandPathProbe(name => name);
    setLauncherHealthProbe(() => ({ ok: true as const }));
  }
});

test('bootstrap forces a temp PARALLIX_HOME with an isolated agents.local.json', () => {
  assert.match(process.env.PARALLIX_HOME || '', new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.match(process.env.NPM_CONFIG_CACHE || '', /parallix-test-npm-cache-/);
  assert.ok(process.env.PARALLIX_HOME);
  assert.ok(fs.existsSync(path.join(process.env.PARALLIX_HOME, 'agents.local.json')));
});

test('bootstrap removes invoking workflow authority and live terminal identity (TASK-2750)', () => {
  const keys = ['PARALLIX_WORKFLOW_OPERATION', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_MISSION_TERMINAL', 'PARALLIX_MISSION_SOCKET', 'PARALLIX_OPERATION_CAPTURE'];
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', path.resolve('test/bootstrap-parallix-home.ts'),
    '-e', `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.filter(key => process.env[key] !== undefined)))`,
  ], {
    encoding: 'utf8',
    env: { ...process.env, ...Object.fromEntries(keys.map(key => [key, 'operator-owned'])) },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
});

test('bootstrap pins dummy agent launchers so tests do not hit real workstation CLIs', () => {
  assert.match(process.env.PATH || '', /parallix-test-launchers-/);
  assert.match(process.env.PI_BIN || '', /parallix-test-launchers-/);

  for (const agent of ['codex', 'claude', 'opencode', 'vibe', 'pi']) {
    const helpResult = spawnSync(agent, ['--help'], { encoding: 'utf8', env: process.env });
    assert.equal(helpResult.status, 0, `${agent} dummy launcher should exit 0 for --help`);
  }

  assert.ok(process.env.PI_BIN);
  const piHelp = spawnSync(process.env.PI_BIN, ['--help'], { encoding: 'utf8', env: process.env });
  assert.equal(piHelp.status, 0, 'PI_BIN dummy launcher should exit 0 for --help');
});

test('bootstrap provides a portable git init -b compatibility shim', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-git-init-'));
  try {
    const result = spawnSync('git', ['init', '-b', 'main', root], { encoding: 'utf8', env: process.env });
    assert.equal(result.status, 0, result.stderr);
    const branch = spawnSync('git', ['-C', root, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf8', env: process.env });
    assert.equal(branch.stdout.trim(), 'main');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bootstrap avoids the compatibility shell when Git supports init -b (TASK-2737)', () => {
  const realGit = process.env.PARALLIX_TEST_REAL_GIT;
  assert.ok(realGit);
  const version = spawnSync(realGit, ['--version'], { encoding: 'utf8' });
  assert.equal(version.status, 0);
  const parsed = /^git version (\d+)\.(\d+)/.exec(version.stdout);
  const modern = parsed && (Number(parsed[1]) > 2 || (Number(parsed[1]) === 2 && Number(parsed[2]) >= 28));
  const gitDir = (process.env.PATH || '').split(path.delimiter)
    .find(dir => dir.includes('parallix-test-git-'));
  assert.ok(gitDir);
  const executable = path.join(gitDir, 'git');
  assert.equal(fs.lstatSync(executable).isSymbolicLink(), Boolean(modern));
  if (modern) assert.equal(fs.realpathSync(executable), fs.realpathSync(realGit));
});

test('bootstrap keeps the real Git selected by verify-local when its compatibility shim leads PATH', () => {
  const { PARALLIX_TEST_REAL_GIT: realGit, ...env } = process.env;
  assert.ok(realGit);
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', path.resolve('test/bootstrap-parallix-home.ts'),
    '-e', 'process.stdout.write(process.env.PARALLIX_TEST_REAL_GIT)',
  ], {
    encoding: 'utf8',
    env: { ...env, PARALLIX_REAL_GIT: realGit, PATH: path.resolve('scripts') + path.delimiter + env.PATH },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, realGit);
});
