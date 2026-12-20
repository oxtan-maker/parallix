import assert from 'node:assert/strict';
import path from 'node:path';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { projectReviewHistory } from '../../src/application/projections/review-history.js';
import { latestEvidencedCheckpoint } from '../../src/domain/checkpoint.js';
import { missionId } from '../../src/domain/mission.js';

// The workflow bundle enforces the same SQLite path and link checks as px.
const home = process.env.PARALLIX_TEST_DATABASE_HOME;
assert.ok(home && home === process.env.PARALLIX_HOME);
const slug = process.argv[2];
const db = new SqliteDatabaseAdapter();
try {
  await db.open({ path: path.join(home, 'parallix.db'), readOnly: true });
  const loaded = await new SqliteMissionStore(db).load(missionId(slug));
  assert.equal(loaded.kind, 'found');
  const { mission, version } = loaded;
  assert.equal(mission.id, slug);
  process.stdout.write(JSON.stringify({
    missionStatus: mission.status,
    closedAt: mission.closedAt,
    version,
    history: projectReviewHistory(mission.review ?? null),
    latestCheckpoint: latestEvidencedCheckpoint(mission.checkpoints),
  }));
} finally {
  await db.close();
}
