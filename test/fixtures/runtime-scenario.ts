import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initCommittedRepository } from './git-repository.js';
import { runGit } from './e2e-lifecycle-fixture.js';
import { scriptedWorkflow, type Scenario } from './workflow-scenario.js';
import { gates, reset, runtimeGoldens } from './runtime-goldens.js';

export function runtime(name: keyof typeof runtimeGoldens, exercise: (scenario: Scenario) => void | Promise<void>) {
  const calls = runtimeGoldens[name];
  return scriptedWorkflow(name, calls, async scenario => {
    // Default admission shares the operator file but must own its transaction.
    delete scenario.worker.env.PARALLIX_CUSTOM_ADMISSION_HOME;
    const { worker, repoRoot, worktreePath } = scenario;
    worker.env.NODE_OPTIONS = '--v8-pool-size=1';
    worker.env.PARALLIX_TEST_GIT_READ_ROOTS = JSON.stringify([repoRoot, worktreePath('task-42'), worktreePath('task-43')]);
    // The attribution case must still see reparented processes outside the fixture registry.
    if (name !== 'capacity' && name !== 'queue' && name !== 'crash') {
      worker.env.PARALLIX_TEST_SCOPE_PROCESS_TABLE = '1';
    }
    const probesAccount = calls.some(call => 'codexProbe' in call);
    if (probesAccount) {
      Object.assign(worker.env, {
        DEEPINFRA_API_KEY: 'fixture-only', TYPESAFE_API_KEY: 'fixture-only',
        OPENROUTER_API_KEY: 'fixture-only', AI_GATEWAY_API_KEY: 'fixture-only',
      });
    }
    await exercise(scenario);
    if (probesAccount) {
      const probe = fs.readFileSync(path.join(scenario.stateHome, 'probe.jsonl'), 'utf8');
      const [launch, ...requests] = probe.trim().split('\n').map(line => JSON.parse(line));
      const tree = worktreePath('task-42');
      assert.equal(launch.cwd, tree);
      assert.equal(launch.home, path.join(tree, '.workflow', 'codex-home', '.codex'));
      assert.deepEqual(launch.inherited, []);
      assert.throws(() => process.kill(launch.pid, 0), { code: 'ESRCH' }, 'the account probe must be reaped');
      assert.deepEqual(requests, [
        ['initialize', 1], ['initialized', null], ['account/rateLimits/read', 2],
      ]);
    }
  }, { localGates: name === 'configured' ? gates : undefined });
}

export function configure(repo: string, adapters: Record<string, unknown>, {
  draft = ['custom'], active = ['custom'], review = ['codex'], files = {},
}: { draft?: string[]; active?: string[]; review?: string[]; files?: Record<string, string> } = {}) {
  const config = path.join(repo, 'workflow.config.json');
  const value = JSON.parse(fs.readFileSync(config, 'utf8'));
  for (const [section, settings] of Object.entries(adapters)) {
    value.adapters[section] = Object.assign(value.adapters[section] ?? {}, settings);
  }
  fs.writeFileSync(config, JSON.stringify(value));
  const agents = path.join(repo, 'config', 'agents.json');
  const policy = JSON.parse(fs.readFileSync(agents, 'utf8'));
  policy.steps.draft.eligible = draft;
  policy.steps.active.eligible = active;
  policy.steps.review.eligible = review;
  fs.writeFileSync(agents, JSON.stringify(policy));
  for (const [name, text] of Object.entries(files)) { fs.writeFileSync(path.join(repo, name), text); }
  runGit(repo, ['add', '.']);
  runGit(repo, ['commit', '-m', 'Set repository policy']);
}

export function mutate(home: string, sql: string) {
  const db = new DatabaseSync(path.join(home, 'parallix.db'));
  try { db.exec(sql); } finally { db.close(); }
}

export function restorePreReplicaSchema(stateHome: string) {
  // Reverse only the two additive lease migrations in the disposable
  // CLI-created store. Keep all mission rows and checksums intact.
  mutate(stateHome, `BEGIN;
    ALTER TABLE custom_agent_leases DROP COLUMN replica_capacity;
    DROP INDEX custom_agent_leases_replica;
    ALTER TABLE custom_agent_leases DROP COLUMN replica_id;
    DELETE FROM schema_migrations WHERE id IN ('0052-replica-pools', '0053-replica-lease-capacity');
    COMMIT;`);
}

export function createPeerRepository(repoRoot: string) {
  const other = path.resolve(repoRoot, '../other');
  fs.mkdirSync(other);
  const files = ['workflow.config.json', 'config/agents.json', 'config/state-map.json', 'config/time-policy.json'];
  initCommittedRepository(other, Object.fromEntries(files.map(name => [name, fs.readFileSync(path.join(repoRoot, name), 'utf8')])));
  return other;
}

export function rows(home: string, query: string) {
  const db = new DatabaseSync(path.join(home, 'parallix.db'), { readOnly: true });
  try { return db.prepare(query).all().map(row => ({ ...row })); }
  finally { db.close(); }
}

const block = 'SELECT route_family, model, provider, reason, until FROM agent_blocklist WHERE blocked = 1';

export function resetHour(target = reset) {
  const hour = new Date(target);
  if (hour.getMinutes() || hour.getSeconds() || hour.getMilliseconds()) {
    hour.setHours(hour.getHours() + 1, 0, 0, 0);
  }
  const two = (n: number) => String(n).padStart(2, '0');
  return hour.getFullYear() + '-' + two(hour.getMonth() + 1) + '-' + two(hour.getDate()) + ' ' + two(hour.getHours());
}

export function quotaBlock(home: string) {
  const until = resetHour();
  assert.deepEqual(rows(home, block), [
    { route_family: 'codex', model: 'stub-codex', provider: 'openai', reason: 'typed: agent-quota', until },
  ]);
  return until;
}

export const draft = ['draft', 'task-42'];
export const active = ['active', 'task-42'];
export const status = ['status', 'task-42'];
