import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteBlocklistRepository } from '../../src/adapters/sqlite/blocklist-repository.js';
import { SqliteWorkflowOperationStore } from '../../src/adapters/sqlite/workflow-operation-store.js';
import { checkWorkflowDatabasePath } from './workflow-database.js';
import { seedRefinedMission } from './active-refined.js';
import { activeContracts, activeGoldens, draft, slug } from './active-goldens.js';
import { runGit } from './e2e-lifecycle-fixture.js';
import { scriptedWorkflow, type Scenario } from './workflow-scenario.js';

export function configureAgents(repoRoot: string, implementers: string[], reviewers = ['codex', 'custom']) {
  const file = path.join(repoRoot, 'config', 'agents.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.steps.active.eligible = implementers;
  config.steps.review.eligible = reviewers;
  fs.writeFileSync(file, JSON.stringify(config));
  runGit(repoRoot, ['commit', '-am', 'Configure implementation and review families']);
}

export function active(script: keyof typeof activeGoldens, exercise: (scenario: Scenario) => Promise<void> | void) {
  return scriptedWorkflow(script, activeGoldens[script], async scenario => {
    const { repoRoot, px, worker, worktreePath } = scenario;
    worker.env.PARALLIX_TEST_SCOPE_PROCESS_TABLE = '1';
    worker.env.PARALLIX_TEST_GIT_READ_ROOTS = JSON.stringify([repoRoot, worktreePath(slug), worktreePath('task-43')]);
    // Keep retries deterministic and leave one independent reviewer after a quota block.
    if (script === 'interrupted' || script === 'operatorResume') {
      configureAgents(repoRoot, ['custom', 'codex'], ['claude']);
    } else if (script === 'quotaFallback' || script === 'repairFallback' || script === 'exhausted') {
      configureAgents(repoRoot, ['codex', 'custom'], script === 'exhausted' ? undefined : ['custom', 'claude']);
    } else {
      configureAgents(repoRoot, ['custom']);
    }
    // Keep both real drafts where the branch and worktree handoff is under test.
    if (script === 'separateIndexes') { assert.match(px(draft), /Next: px active/); }
    else { await seedRefinedMission(scenario, slug, activeContracts[script]); }
    return exercise(scenario);
  });
}

export function status({ px, worktreePath }: Scenario, id = slug) {
  const snapshot = JSON.parse(px(['status', id, '--json'], 'ok', worktreePath(id)));
  assert.equal(snapshot.slug, id);
  assert.equal(snapshot.branch, 'mission/' + id);
  return snapshot;
}

export function assertFinished(scenario: Scenario, implementer = 'custom') {
  const snapshot = status(scenario);
  assert.equal(snapshot.assignee, implementer);
  assert.equal(snapshot.missionStatus, 'review');
  assert.equal(snapshot.review.phase, 'approved');
  assert.deepEqual(snapshot.declaredGates, ['bash hello.sh']);
  const worktree = scenario.worktreePath(slug);
  assert.equal(runGit(worktree, ['status', '--porcelain']), '');
  const file = runGit(worktree, ['show', 'HEAD:hello.sh']);
  assert.match(file, /^echo Hello World(\nexit 0)?$/);
  assert.equal(runGit(worktree, ['show', snapshot.review.progress.revision + ':hello.sh']), file);
  return snapshot;
}

async function readActiveState<T>(scenario: Scenario, read: (db: SqliteDatabaseAdapter) => Promise<T>) {
  const home = scenario.worker.env.PARALLIX_TEST_DATABASE_HOME;
  assert.ok(home && home === scenario.worker.env.PARALLIX_HOME);
  const file = path.join(home, 'parallix.db');
  checkWorkflowDatabasePath(home, file);
  const db = new SqliteDatabaseAdapter();
  try {
    await db.open({ path: file, readOnly: true });
    return await read(db);
  } finally { await db.close(); }
}

export function activeOperation(scenario: Scenario, id = slug) {
  return readActiveState(scenario, db => new SqliteWorkflowOperationStore(db, resolveCanonicalRepositoryId(scenario.repoRoot)).latest(id));
}

export function activeBlocks(scenario: Scenario) {
  return readActiveState(scenario, db => new SqliteBlocklistRepository(db).findAll());
}

// Read after the client exits. A typed operation goes through the same
// controller as the board, with one independent executor holding the claim.
export async function assertForegroundOwner(scenario: Scenario, id: string, command: 'draft:create' | 'active:execute') {
  const operation = await activeOperation(scenario, id);
  assert.ok(operation?.owner && operation.launcher);
  assert.equal(operation.command, command);
  assert.equal(operation.invocation, undefined, 'the executor must not re-enter CLI dispatch');
  assert.equal(operation.launcher.pid, scenario.lastCliPid);
  assert.notEqual(operation.owner.pid, operation.launcher.pid);
  assert.equal(operation.generation, 1);
}
