import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { duringCommand, hold } from '../../fixtures/handoffs-live.js';
import { integration } from '../../fixtures/integration-journey.js';

test('UC-1.2 two different approved missions serialize on the same receiving checkout (PX-0095.11)', async () => {
  await integration('task-42', 'noCalls', async s => {
    const peerId = 'px-0001';
    fs.appendFileSync(path.join(s.root, 'scripts/e2e-post-integrate-hook.sh'),
      'if [[ "$INTEGRATE_HOOK_SLUG" = px-0001 ]]; then\n' + hold('peer') + '\nfi\n');
    s.reviewed();
    const peer = s.reviewedPeer(peerId);
    const base = s.head();
    const { observed } = await duringCommand(s, 'peer', ['integrate', peerId], 0, async () => {
      const first = s.head();
      assert.equal(s.git('rev-parse', first + '^'), base);
      assert.equal(s.git('show', 'HEAD:README.md'), 'Peer delivery');
      const client = spawn(process.execPath, [s.worker.entry, ...s.land], {
        cwd: s.root, env: s.worker.env, timeout: 20000,
      });
      let output = '';
      const closed = once(client, 'close');
      const waiting = new Promise<void>(resolve => {
        for (const stream of [client.stdout, client.stderr]) {
          stream.on('data', chunk => {
            output += chunk;
            if (/Waiting for integration process \d+ to release the receiving checkout for main/.test(output)) { resolve(); }
          });
        }
      });
      await Promise.race([waiting, closed]);
      assert.match(output, /Waiting for integration process/);
      assert.equal(s.head(), first);
      assert.ok(fs.existsSync(peer));
      return { first, closed, log: () => output };
    });
    assert.deepEqual(await observed.closed, [0, null], observed.log());
    const second = s.assertSquash(observed.first);
    assert.equal(s.git('show', second + ':README.md'), 'Peer delivery');
    assert.equal(fs.existsSync(peer), false);
    assert.equal(fs.existsSync(s.tree), false);
    for (const id of [peerId, s.slug]) {
      const state = JSON.parse(s.px(['status', id, '--json']));
      assert.ok(state.closedAt);
      assert.equal(state.missionStatus, 'done');
    }
    assert.deepEqual(s.postIntegrateHookLines().map(line => line.split(' ')[0]), ['slug=' + peerId, 'slug=' + s.slug]);
  });
});
