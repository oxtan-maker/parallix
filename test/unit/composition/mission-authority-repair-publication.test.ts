import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import type { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../fixtures/mission-builders.js';
import { forgejoAsyncApiFixture } from '../../fixtures/forgejo-api.js';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { moduleMockOptions } from '../../lib/module-mock.js';

test('a committed Mission authority save refreshes the PR repair summary exactly once between gate runs (PX-0093)', async t => {
  const root = mkdtemp('px-repair-refresh-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: { review: { provider: 'forgejo' } } }));
  const configuration = resolveConfiguration({ PARALLIX_HOME: root, FORGEJO_USER: 'parallix', FORGEJO_TOKEN: 'fixture-token' });
  const initial = fixtureMission('task-repair-refresh');
  const next = fixtureMission(initial.id, { status: 'review', review: pendingReview(initial.id) });
  const persisted = inMemoryTransitionStore(initial);
  const writes: unknown[] = [];

  t.mock.module(new URL('../../../src/adapters/sqlite/adapter-factory.js', import.meta.url).href, moduleMockOptions({
    initOperatorState: async () => ({ db: {} as SqliteDatabaseAdapter }),
    clearOperatorStateCache: async () => {},
    clearOperatorStateCacheSync: () => {},
  }));
  t.mock.module(new URL('../../../src/composition/mission-persistence.js', import.meta.url).href,
    moduleMockOptions({ createMissionStore: () => persisted }));
  const originalApi = await import('../../../src/adapters/forgejo/forgejo-api.js');
  t.mock.module(new URL('../../../src/adapters/forgejo/forgejo-api.js', import.meta.url).href, moduleMockOptions({
    ...originalApi,
    forgejoApiAsync: forgejoAsyncApiFixture(async (method, endpoint, token, body) => {
      assert.equal(token, 'fixture-token');
      assert.equal((await persisted.load()).mission, next, 'publication sees the committed aggregate');
      if (method === 'GET' && endpoint.startsWith('/pulls?')) {
        return { ok: true, data: [{ number: 7, head: { ref: `mission/${initial.id}`, sha: 'candidate' } }] };
      }
      if (method === 'GET' && endpoint.startsWith('/issues/7/comments?')) { return { ok: true, data: [] }; }
      assert.equal(method, 'POST');
      assert.equal(endpoint, '/issues/7/comments');
      writes.push(body);
      return { ok: true, data: { id: 8 } };
    }),
  }));
  const { createMissionAuthority } = await import('../../../src/composition/mission-authority.js');
  const { store } = await createMissionAuthority(root, {
    configuration, repositoryId: initial.repositoryId, inheritWorkflowAuthorization: false,
  });

  assert.equal(await store.save(next, missionVersion(1)), missionVersion(2));
  assert.equal(writes.length, 1);
  assert.match((writes[0] as { body: string }).body, /<!-- mission-version:2 -->[\s\S]+PR head at update `candidate`[\s\S]+review pending/);
});
