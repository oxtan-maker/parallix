/**
 * Pinned child CLI contract: the wrapper a parent px process hands to child
 * agents so they invoke the CLI that launched them. A native binary is exec'd
 * directly with the caller's arguments and never repeated; a script-launched px
 * keeps its node runtime and node arguments ahead of the entrypoint.
 *
 * Category: integration-ci. The suite execs the written wrapper as a real
 * subprocess to prove the emitted /bin/sh script is executable and forwards
 * argv; a clean hosted runner supplies /bin/sh, so no local-only dependency.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pinChildCli } from '../../../src/adapters/storage/child-cli.js';

test('native child CLI wrapper forwards commands without repeating the executable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-child-cli-'));
  try {
    const binary = path.join(root, 'native-px');
    fs.writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    const wrapper = pinChildCli(binary, { node: binary, native: true, stateHome: root, env: {} });
    const result = spawnSync(wrapper, ['review', '--submit-review', 'approve', '--actor', 'reviewer'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.stdout.trim().split('\n'), ['review', '--submit-review', 'approve', '--actor', 'reviewer']);
    const scriptWrapper = pinChildCli(binary, { node: '/node', nodeArgs: ['--import', 'tsx'], native: false, stateHome: root, env: {} });
    assert.ok(fs.readFileSync(scriptWrapper, 'utf8').includes(`'/node' '--import' 'tsx' '${binary}'`));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
