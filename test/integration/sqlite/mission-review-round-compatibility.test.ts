import { afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { fixedVerificationNextAction } from '../../../src/application/verification-policy/fixed-next-action.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionLabels } from '../../../src/domain/mission.js';
import { approvedReview, fixtureMission } from '../../fixtures/mission-builders.js';
import { copyMigratedSchema, prepareMigratedSchema } from '../../fixtures/migrated-database.js';
import { mkdtemp } from '../../helpers/temp-dir.js';

const temporaryDirectories: string[] = [];

before(prepareMigratedSchema);
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

async function openMigratedDatabase(): Promise<SqliteDatabaseAdapter> {
  const directory = mkdtemp('parallix-review-round-compatibility-');
  temporaryDirectories.push(directory);
  const databasePath = path.join(directory, 'operator.db');
  copyMigratedSchema(databasePath);
  const database = new SqliteDatabaseAdapter();
  await database.open({ path: databasePath });
  return database;
}

test('ignores legacy repair assessment rows and routes from current facts (TASK-2872.03)', async () => {
  const database = await openMigratedDatabase();
  try {
    const store = new SqliteMissionStore(database);
    const review = approvedReview('task-review-round-compatibility');
    const recorded = fixtureMission('task-review-round-compatibility', {
      status: 'integration',
      rawStatus: 'integration',
      review,
      assignee: agentFamily('codex'),
    });
    await store.save(recorded, null);
    const savedAssessment = JSON.stringify({
      assessedAt: '2026-09-25T00:02:00Z',
      approvedRevision: 'fixture-revision',
      candidateRevision: 'repaired-candidate',
      failedGate: 'agent-smoke',
      outcome: 'pending',
    });
    await database.execute(
      `UPDATE mission_review_rounds
       SET integration_repair_assessment = ?
       WHERE mission_id = ? AND position = 0`,
      [savedAssessment, recorded.id],
    );

    const loaded = await store.load(recorded.id);
    assert.equal(loaded.kind, 'found');
    assert.deepEqual({
      assessment: Object.hasOwn(loaded.mission.review?.rounds[0] ?? {}, 'integrationRepairAssessment'),
      action: fixedVerificationNextAction({
        mission: loaded.mission,
        agentReviewCurrent: false,
        testsConfigured: true,
        testsCurrent: false,
      }),
    }, {
      assessment: false,
      action: { kind: 'agent-review', reason: 'review-unfinished' },
    });
    // PX-0083: saving unrelated Mission labels must preserve the retained opaque assessment.
    await store.save({ ...loaded.mission, labels: missionLabels(['bug']) }, loaded.version);
    const [persisted] = await database.query<{ integration_repair_assessment: string | null }>(
      'SELECT integration_repair_assessment FROM mission_review_rounds WHERE mission_id = ? AND position = 0',
      [recorded.id],
    );
    assert.equal(persisted?.integration_repair_assessment, savedAssessment);
  } finally {
    await database.close();
  }
});
