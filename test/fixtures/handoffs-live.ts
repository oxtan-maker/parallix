import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Scenario } from './workflow-scenario.js';
import { active } from './handoffs.js';
import { resolveFinding, task } from './handoffs-goldens.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Hold one real command while another client observes or advances the mission.
type Point = 'preparation' | 'agent' | 'resolution' | 'implementer-persist' | 'gate' | 'cleanup' | 'verdict';
type HandoffPoint = Exclude<Point, 'implementer-persist'>;
type Observer<T> = (_clientPid: number) => T | Promise<T>;

export function duringHandoff<T>(s: Scenario, point: HandoffPoint, observe: Observer<T>) {
  const args = { preparation: ['review', task], resolution: resolveFinding, cleanup: ['integrate', task], verdict: ['review', task],
    agent: active(), gate: active() }[point];
  return duringCommand(s, point, args, point === 'preparation' ? 0 : 1, observe);
}

export async function duringCommand<T>(s: Scenario, point: Point | 'precommit' | 'peer' | 'review-policy',
  args: string[], expectedExit: number, observe: Observer<T>, cwd = s.repoRoot) {
  const env = point === 'resolution' ? { ...s.worker.env, PARALLIX_TEST_PAUSE_RESOLUTION: '1' }
    : point === 'implementer-persist' ? { ...s.worker.env, PARALLIX_TEST_PAUSE_IMPLEMENTER_PERSIST: '1' }
    : point === 'review-policy' ? { ...s.worker.env, PARALLIX_TEST_PAUSE_REVIEW_POLICY: '1' } : s.worker.env;
  const owner = spawn(process.execPath, [s.worker.entry, ...args], {
    cwd, env, timeout: 30000,
  });
  const closed = once(owner, 'close');
  let observed: T;
  let output = '';
  owner.stdout.on('data', chunk => { output += chunk; });
  owner.stderr.on('data', chunk => { output += chunk; });
  try {
    const deadline = Date.now() + 18000;
    while (!fs.existsSync(path.join(s.stateHome, point + '.entered'))) {
      assert.ok(owner.exitCode === null && Date.now() < deadline, output);
      await delay(20);
    }
    if (point === 'verdict') {
      assert.ok(owner.kill('SIGTERM'));
      await closed;
      assert.match(output, /workflow continues independently/);
    }
    assert.ok(owner.pid);
    observed = await observe(owner.pid);
  } finally {
    fs.writeFileSync(path.join(s.stateHome, point + '.release'), '');
    await closed;
  }
  assert.equal(owner.exitCode, expectedExit, output);
  return { output, observed };
}

// A real gate or hook stays in its own child process until the observing CLI
// finishes. Both worktrees are siblings of the private state directory.
export function hold(point: 'preparation' | 'gate' | 'precommit' | 'peer' | 'cleanup') {
  return `node -e 'const fs=require("node:fs"), base="../parallix-home/${point}";
    fs.writeFileSync(base+".entered",String(process.pid));
    const timer=setInterval(()=>{if(fs.existsSync(base+".release")) clearInterval(timer)},20);
    setTimeout(()=>process.exit(2),20000).unref()'`;
}
