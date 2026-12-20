import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { findTaskFile, getTaskFrontmatterValue, getTaskLabels, setTaskAssignee, setTaskStatus } from '../../src/adapters/backlog/backlog.js';
import { ensureWorkflowGitignore } from '../../src/adapters/filesystem/gitignore.js';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { MissionAuthoringService } from '../../src/application/mission-authoring-service.js';
import { MissionIntakeService } from '../../src/application/mission-intake-service.js';
import { MissionLifecycleService } from '../../src/application/mission-lifecycle-service.js';
import { createMissionStore } from '../../src/composition/mission-persistence.js';
import { missionId, missionLabels } from '../../src/domain/mission.js';
import { parseMissionAuthoring } from '../../src/interfaces/cli/mission-authoring.js';
import { unwrap } from '../../src/interfaces/cli/mission-write-support.js';
import { checkWorkflowDatabasePath } from './workflow-database.js';
import { seedGit } from './git-repository.js';
import { copyMigratedSchema, prepareMigratedSchema } from './migrated-database.js';
import type { Scenario } from './workflow-scenario.js';

// Recovery starts after refinement. Use the same mission writes and lane events
// as draft, without fabricating a prior workflow owner, transcript or usage.
export async function seedRefinedMission({ repoRoot, worktreePath, worker }: Scenario, slug: string, author: string[]) {
  assert.deepEqual(author.slice(0, 2), ['mission', 'author']);
  const tree = worktreePath(slug);
  const branch = 'mission/' + slug;
  seedGit(repoRoot, [['worktree', 'add', '-b', branch, tree, 'main'], ['config', 'branch.' + branch + '.parallixBase', 'main']]);
  const task = findTaskFile(slug, tree);
  assert.ok(task);
  const title = getTaskFrontmatterValue(task, 'title');
  assert.ok(title);

  const home = worker.env.PARALLIX_TEST_DATABASE_HOME;
  assert.ok(home && home === worker.env.PARALLIX_HOME);
  assert.equal(fs.realpathSync(home), path.join(fs.realpathSync(path.dirname(repoRoot)), 'parallix-home'));
  const file = path.join(home, 'parallix.db');
  await prepareMigratedSchema();
  copyMigratedSchema(file);
  checkWorkflowDatabasePath(home, file);
  const db = new SqliteDatabaseAdapter();
  try {
    await db.open({ path: file });
    const store = createMissionStore(db);
    const id = missionId(slug);
    const intake = unwrap(await new MissionIntakeService(store).execute({
      missionId: id, operationId: 'intake', capabilities: new Set(['mission:intake']),
      repositoryId: resolveCanonicalRepositoryId(repoRoot), title, labels: missionLabels(getTaskLabels(task)), rawStatus: 'backlog',
    }), 'intake');
    const authored = unwrap(await new MissionAuthoringService(store).author({
      missionId: id, operationId: 'author', capabilities: new Set(['mission:context']), expectedVersion: intake.version,
      ...parseMissionAuthoring(author.slice(1), gate => gate === 'bash hello.sh' ? null : 'Unexpected fixture gate: ' + gate),
    }), 'author');
    const refined = unwrap(await new MissionLifecycleService(store).transition({
      missionId: id, operationId: 'refine', capabilities: new Set(['mission:transition']), expectedVersion: authored.version,
      command: { type: 'refine' }, actor: 'draft', occurredAt: new Date().toISOString(), idempotencyKey: slug + ':refine',
    }), 'refine');
    assert.equal(refined.to, 'refined');
  } finally { await db.close(); }

  assert.ok(ensureWorkflowGitignore(tree).ok);
  assert.ok(setTaskStatus(task, 'refined'));
  assert.ok(setTaskAssignee(task, 'custom'));
  seedGit(tree, [['commit', '-am', 'Refine ' + slug]]);
}
