import fs from 'node:fs';
import path from 'node:path';
import type { LeadDecision } from './operations-goldens.js';
import type { GoldenCall, ForgejoCall } from './workflow-goldens.js';

type LimitWindow = { usedPercent: number; resetsAt: number };
export type WorkflowCall = GoldenCall | ForgejoCall | LeadDecision | {
  codexProbe: { primary: LimitWindow | null; secondary?: LimitWindow | null } | { error: { code: number; message: string } };
};

// One ordered script per isolated mission. A caught provider error must still
// fail the parent test, even when px converts it into an ordinary refusal.
function file(name: string) { return path.join(process.env.PARALLIX_HOME!, name); }

function record(value: number | string) {
  fs.appendFileSync(file('observed.jsonl'), JSON.stringify(value) + '\n');
}

export function undeclared(operation: string): never {
  const message = 'Unscripted external operation: ' + operation;
  record(message);
  throw new Error(message);
}

export function consume<T>(operation: string, run: (call: WorkflowCall) => T, agent?: string): T {
  const log = file('observed.jsonl');
  const index = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trimEnd().split('\n').length : 0;
  if (!fs.existsSync(file('calls.json'))) { return undeclared(operation); }
  const calls: WorkflowCall[] = JSON.parse(fs.readFileSync(file('calls.json'), 'utf8'));
  // A parallel reviewer batch has no launch order. Match only within that
  // explicit group. The parent still requires each script index exactly once.
  const next = calls[index];
  const group = next && 'agent' in next && next.parallelGroup;
  const selected = group ? calls.findIndex(row => 'agent' in row && row.parallelGroup === group && row.agent === agent) : index;
  const call = calls[selected];
  if (!call) { return undeclared(operation); }
  try {
    // A provider script can nest Forgejo calls inside an agent command.
    const nested = process.env.PARALLIX_TEST_PUBLICATION === '1' && 'agent' in call;
    if (nested) { record(selected); }
    const result = run(call);
    if (!nested) { record(selected); }
    if ('agent' in call && call.exitExecutor) {
      // The scripted launcher runs in the executor. Exit before it can
      // return an agent result or settle its claimed operation.
      if (process.argv[2] !== '--workflow-execute') { throw new Error('Expected an isolated workflow executor'); }
      process.exit(86);
    }
    if ('agent' in call && call.waitForStop) {
      // The scripted agent has written its evidence and remains inside the
      // executor until the real stop command terminates that process.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
      throw new Error('Timed out waiting for px stop');
    }
    return result;
  } catch (error) {
    record(`Call ${index + 1} (${operation}): ${error}`);
    throw error;
  }
}
