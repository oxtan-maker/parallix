import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { withLifecycleFixture, type LifecycleFixture } from './e2e-lifecycle-fixture.js';
import { seedGit } from './git-repository.js';
import type { WorkflowCall } from './workflow-calls.js';
import { goldens, type ForgejoCall } from './workflow-goldens.js';

export interface Scenario extends LifecycleFixture {
  expectPublication(calls: readonly ForgejoCall[]): void;
  expectCalls(calls: readonly WorkflowCall[]): void;
  readonly lastCliPid: number;
  px(args: string[], expected?: 'ok' | 'fail', cwd?: string): string;
}

export async function workflow(script: keyof typeof goldens, exercise: (scenario: Scenario) => Promise<void> | void) {
  await scriptedWorkflow(script, goldens[script], exercise);
}

export async function scriptedWorkflow(script: string, initial: readonly WorkflowCall[],
  exercise: (scenario: Scenario) => Promise<void> | void,
  { reusableVerification, localGates, timeoutMs = 15000 }: {
    reusableVerification?: boolean; localGates?: readonly string[]; timeoutMs?: number;
  } = {}) {
  await withLifecycleFixture({ slug: 'task-42', title: 'Correct the greeting', reusableVerification }, async fixture => {
    const { stateHome, repoRoot, worker } = fixture;
    if (localGates) { worker.env.PARALLIX_TEST_LOCAL_GATES = JSON.stringify(localGates); }
    const calls: WorkflowCall[] = [];
    // Later stages can bind expected prompts and provider bodies to real Git
    // revisions. Never derive expectations from observed external calls.
    function expectCalls(stage: readonly WorkflowCall[]) {
      assert.ok(Array.isArray(stage), 'Unknown workflow script ' + script);
      for (const call of stage) {
        if ('agent' in call) {
          assert.ok(call.expect.length && call.expect.every((text: string) => text.trim()), 'Empty prompt matcher in ' + script);
        }
      }
      calls.push(...stage);
      fs.writeFileSync(path.join(stateHome, 'calls.json'), JSON.stringify(calls));
    }
    expectCalls(initial);
    function expectPublication(publication: readonly ForgejoCall[]) {
      worker.env.PARALLIX_TEST_PUBLICATION = '1';
      expectCalls(publication);
    }
    const log = path.join(stateHome, 'observed.jsonl');
    const observed = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)) : [];
    let lastCliPid = 0;
    function px(args: string[], expected: 'ok' | 'fail' = 'ok', cwd = repoRoot) {
      const result = spawnSync(process.execPath, [worker.entry, ...args], {
        cwd, env: worker.env, encoding: 'utf8', timeout: timeoutMs,
      });
      if (result.error) { throw result.error; }
      lastCliPid = result.pid;
      const output = result.stdout + result.stderr;
      assert.equal(result.status, expected === 'ok' ? 0 : 1, output + '\n' + observed().join('\n'));
      return output;
    }
    await exercise({ ...fixture, px, expectCalls, expectPublication, get lastCliPid() { return lastCliPid; } });
    const actual = observed();
    assert.deepEqual(actual.toSorted((a, b) => a - b), calls.map((_, index) => index),
      'Incomplete or unexpected calls in ' + script + ': ' + JSON.stringify(actual));
  });
}

export function enableForgejo(repoRoot: string) {
  const file = path.join(repoRoot, 'workflow.config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.adapters.review.provider = 'forgejo';
  fs.writeFileSync(file, JSON.stringify(config));
  const home = path.join(repoRoot, '.forgejo-local');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'token'), 'fixture-token');
}

export function changeTask(repo: string, before: string, after: string) {
  const tasks = path.join('backlog', 'tasks');
  const [name] = fs.readdirSync(path.join(repo, tasks));
  const file = path.join(tasks, name);
  const target = path.join(repo, file);
  const input = fs.readFileSync(target, 'utf8');
  assert.ok(input.includes(before));
  fs.writeFileSync(target, input.replace(before, after));
  seedGit(repo, [['commit', '-am', 'Set up backlog input']]);
  return file;
}
