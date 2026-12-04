


import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mockModule, installModuleMocks } from '../../../../lib/module-mock.js';
import { mkdtemp as registeredMkdtemp } from '../../../../helpers/temp-dir.js';
import { syntheticPolicyArtifactV2 } from '../../../application/verification-policy/policy-artifact.fixture.js';
const config = mockModule<typeof import('../../../../../src/adapters/cli/commands/config.js')>('../../../../../src/adapters/cli/commands/config.js', import.meta.url);
await installModuleMocks();
test.afterEach(() => mock.restoreAll());
async function withTempDir(fn: (_arg0: string) => void | Promise<void>) {
  const root = registeredMkdtemp('workflow-config-command-');
  try {
    await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runConfig(root: string, args: string[] = []) {
  const logs: string[] = [];
  const errors: string[] = [];
  let exitCode: { value: number | null } = { value: null };
  return config.default(args, {
    rootDir: root,
    logFn: message => logs.push(message),
    errorFn: message => errors.push(message),
    exitFn: code => { exitCode.value = code; },
  }).then(() => ({ logs, errors, exitCode: exitCode.value }));
}

test('config reports malformed JSON as fallback defaults and exits non-zero', async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), '{ invalid');
    const result = await runConfig(root);
    assert.equal(result.exitCode, 1);
    assert.match(result.errors.join('\n'), /invalid JSON/);
    assert.match(result.errors.join('\n'), /fallback built-in defaults/);
  });
});

test('config rejects a missing configured artifact (TASK-2887.01)', async () => {
  await withTempDir(async root => {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Preserved' }, verificationPolicy: { artifact: 'missing.json' },
    }));
    await assert.rejects(runConfig(root), /verificationPolicy\.artifact \(missing\.json\) is missing/);
  });
});

test('config reports a usable policy artifact with the pinned hash and no policy mode (TASK-2872.04)', async () => {
  await withTempDir(async root => {
    const artifact = syntheticPolicyArtifactV2();
    fs.writeFileSync(path.join(root, 'policy.json'), JSON.stringify(artifact));
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      product: { name: 'Preserved' }, verificationPolicy: { mode: 'off', artifact: 'policy.json' },
    }));
    const result = await runConfig(root);
    const output = result.logs.join('\n');
    assert.match(output, /Verification policy artifact: usable \([0-9a-f]{64}\)/);
    assert.doesNotMatch(output, /"verificationPolicy"\s*:\s*\{[^}]*"mode"/s);
  });
});

test('config identifies the shipped time policy when no artifact is configured (TASK-2887.01)', async () => {
  await withTempDir(async root => {
    const result = await runConfig(root);
    assert.equal(result.exitCode, null);
    assert.deepEqual(result.errors, []);
    assert.match(result.logs.join('\n'), /Verification policy artifact: shipped time policy, usable \([0-9a-f]{64}\)/);
  });
});

test('config reports structurally invalid overrides as fallback defaults and exits non-zero', async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: [] }));
    const result = await runConfig(root);
    assert.equal(result.exitCode, 1);
    assert.match(result.errors.join('\n'), /structurally invalid/);
    assert.match(result.errors.join('\n'), /adapters must be an object/);
    assert.doesNotMatch(result.logs.join('\n'), /built-in defaults \+/);
  });
});

test('config rejects an unsupported review provider enum value as fallback defaults and exits non-zero', async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { review: { provider: 'unsupported' } } }));
    const result = await runConfig(root);
    assert.equal(result.exitCode, 1);
    assert.match(result.errors.join('\n'), /structurally invalid/);
    assert.match(result.errors.join('\n'), /provider/);
    assert.doesNotMatch(result.logs.join('\n'), /built-in defaults \+/);
  });
});

test('config --write exits non-zero when the working directory is not a repository root', async () => {
  await withTempDir(async root => {
    const result = await runConfig(root, ['--write']);
    assert.equal(result.exitCode, 1);
    assert.match(result.errors.join('\n'), /repository root/);
    // read-only mode still prints the effective config as before
    const readOnly = await runConfig(root, []);
    assert.equal(readOnly.exitCode, null);
    assert.match(readOnly.logs.join('\n'), /adapters/);
  });
});

test('config leaves a non-git standalone directory unchanged', () => {
  return withTempDir(async (root) => {
    fs.mkdirSync(path.join(root, 'workflow'));
    fs.writeFileSync(path.join(root, 'workflow', 'index.js'), '// standalone marker\n');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), '{}\n');
    fs.writeFileSync(path.join(root, 'existing.txt'), 'unrelated adopter content\n');

    const result = await config.default([], {
      rootDir: root,
      logFn: () => {},
      errorFn: () => {},
      exitFn: () => {},
    });

    assert.equal(fs.existsSync(path.join(root, '.git')), false);
    assert.equal(fs.readFileSync(path.join(root, 'existing.txt'), 'utf8'), 'unrelated adopter content\n');
    assert.equal(result, undefined);
  });
});

// task-2500.01: `integration.mode` is the repository's merge authority, so an
// unknown value must fail closed on the config surface rather than default away.
test('config prints local integration and rejects external integration settings (PX-0095.11)', async () => {
  await withTempDir(async (root) => {
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ integration: { mode: 'local' } }));
    const configured = await runConfig(root);
    assert.equal(configured.exitCode, null);
    assert.match(configured.logs.join('\n'), /"mode": "local"/);

    for (const mode of ['github-pr', 'github-publish', 'gitlab-mr']) {
      fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ integration: { mode } }));
      const invalid = await runConfig(root);
      assert.equal(invalid.exitCode, 1, mode);
      assert.ok(invalid.errors.join('\n').includes(`integration.mode "${mode}" is not a supported integration mode`));
      assert.match(invalid.errors.join('\n'), /\{ local \}/);
    }

    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { githubPublish: { enabled: true } } }));
    const invalid = await runConfig(root);
    assert.equal(invalid.exitCode, 1);
    assert.match(invalid.errors.join('\n'), /Remove adapters\.githubPublish/);
  });
});
