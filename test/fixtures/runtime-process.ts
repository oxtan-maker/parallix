import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import type { WorkflowOperation } from '../../src/domain/workflow-operation.js';
import type { Scenario } from './workflow-scenario.js';
import { rows } from './runtime-scenario.js';

export function operations(home: string): WorkflowOperation[] {
  return rows(home, 'SELECT record_json FROM workflow_operations ORDER BY rowid')
    .map(row => JSON.parse(String(row.record_json)));
}

export function inherited(operation: WorkflowOperation) {
  return {
    PARALLIX_AGENT_LAUNCH: '1', PARALLIX_WORKFLOW_OPERATION: operation.id,
    PARALLIX_WORKFLOW_GENERATION: String(operation.generation),
  };
}

export function writeAs(scenario: Scenario, operation: WorkflowOperation, args: string[], expected = 0) {
  const { worker, worktreePath } = scenario;
  const result = spawnSync(process.execPath, [worker.entry, ...args], {
    cwd: worktreePath(operation.missionId), env: { ...worker.env, ...inherited(operation) }, encoding: 'utf8', timeout: 8000,
  });
  if (result.error) { throw result.error; }
  const output = result.stdout + result.stderr;
  assert.equal(result.status, expected, output);
  return output;
}

interface Running {
  finish(expected: number): Promise<string>;
  release(): void;
}

// Keep each CLI alive while another process acts on the same operator state.
// Wait on explicit preparation/launch signals, never sleeps as evidence.
export async function during(scenario: Scenario, args: string[], marker: string | (() => boolean), exercise: (running: Running) => Promise<void>) {
  const { repoRoot, worker, stateHome } = scenario;
  const entered = typeof marker === 'string' ? () => fs.existsSync(path.join(stateHome, marker + '.entered')) : marker;
  const child = spawn(process.execPath, [worker.entry, ...args], { cwd: repoRoot, env: worker.env, stdio: 'pipe', timeout: 30000 });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) { stream.on('data', data => { output += data; }); }
  const done = new Promise<number | null>(resolve => {
    child.once('error', error => { output += error.message; });
    child.once('close', resolve);
  });
  const release = () => {
    if (typeof marker === 'string') { fs.writeFileSync(path.join(stateHome, marker + '.release'), ''); }
  };
  try {
    const deadline = Date.now() + 12000;
    while (!entered()) {
      assert.ok(child.exitCode === null && child.signalCode === null && Date.now() < deadline, marker + ': ' + output);
      await pause(25);
    }
    await exercise({ release, async finish(expected) {
      assert.equal(await done, expected, output);
      return output;
    } });
  } finally {
    release();
    await done;
  }
}
