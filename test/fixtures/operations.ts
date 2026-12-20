import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { runGit } from './e2e-lifecycle-fixture.js';
import { author, goldens } from './workflow-goldens.js';
import { scriptedWorkflow, type Scenario } from './workflow-scenario.js';
import { until } from './workflow-wait.js';
import { operations } from './operations-goldens.js';
import { pxSequence } from './workflow-commands.js';

const scripts = { ...operations, greeting: goldens.greeting, noCalls: goldens.noCalls };

export function workflow(script: keyof typeof scripts, exercise: (scenario: Scenario) => Promise<void> | void) {
  return scriptedWorkflow(script, scripts[script], scenario => {
    const { worker, repoRoot, worktreePath } = scenario;
    worker.env.PARALLIX_TEST_SCOPE_PROCESS_TABLE = '1';
    worker.env.PARALLIX_TEST_GIT_READ_ROOTS = JSON.stringify([
      repoRoot, ...[42, 43, 44].map(id => worktreePath('task-' + id)),
    ]);
    return exercise(scenario);
  }, { timeoutMs: 30000 });
}

export function configureAgents(repoRoot: string) {
  const file = path.join(repoRoot, 'config/agents.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.steps.draft.eligible = ['custom'];
  config.steps.active.eligible = ['custom'];
  config.steps.review.eligible = ['codex'];
  fs.writeFileSync(file, JSON.stringify(config));
  runGit(repoRoot, ['commit', '-am', 'Select one implementer and independent reviewer']);
}

// Enter from existing refined work. Import creates the identities and the
// normal author command supplies the contract without replaying draft.
export function prepareAssignments({ repoRoot, worktreePath, worker }: Scenario, ids = [42]) {
  const tasks = path.join(repoRoot, 'backlog/tasks');
  const first = path.join(tasks, 'task-42 - correct-the-greeting.md');
  const template = fs.readFileSync(first, 'utf8').replace('status: backlog', 'status: refined');
  for (const id of ids) {
    const file = id === 42 ? first : path.join(tasks, 'task-' + id + ' - greeting.md');
    fs.writeFileSync(file, id === 42 ? template : template.replace('TASK-42', 'TASK-' + id)
      .replace('Correct the greeting', 'Greeting ' + id));
  }
  runGit(repoRoot, ['add', 'backlog']);
  configureAgents(repoRoot);
  for (const id of ids) {
    const slug = 'task-' + id;
    runGit(repoRoot, ['worktree', 'add', '-b', 'mission/' + slug, worktreePath(slug)]);
  }
  const [report, ...records] = pxSequence(worker, repoRoot, [
    ['import-legacy'], ...ids.map(id => [...author, '--slug', 'task-' + id]),
  ]);
  assert.ok(report.includes('importable ' + ids.length + ','), report);
  records.forEach((record, index) => {
    const { mission } = JSON.parse(record);
    assert.equal(mission.id, 'task-' + ids[index]);
    assert.equal(mission.status, 'refined');
  });
}

// Keep a real executor inside its scripted launch while a different client acts.
export async function duringAssignment({ worker, repoRoot }: Scenario, slug: string, observe: () => Promise<void>) {
  const live = spawn(process.execPath, [worker.entry, 'active', slug], {
    cwd: repoRoot, env: worker.env, timeout: 30000, killSignal: 'SIGKILL',
  });
  let output = '';
  live.stdout.on('data', chunk => { output += chunk; });
  live.stderr.on('data', chunk => { output += chunk; });
  const closed = once(live, 'close');
  const marker = path.join(worker.env.PARALLIX_HOME!, 'agent');
  try {
    await until(() => fs.existsSync(marker + '.entered') || live.exitCode !== null, 'active launch');
    assert.equal(live.exitCode, null, output);
    await observe();
    assert.equal(live.exitCode, null, output);
  } finally {
    fs.writeFileSync(marker + '.release', '');
    await closed;
  }
  assert.equal(live.exitCode, 1, output);
}
