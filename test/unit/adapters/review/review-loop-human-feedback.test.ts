import test from 'node:test';
import assert from 'node:assert/strict';
import type { getComments } from '../../../../src/adapters/forgejo/forgejo.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';

// Read-only provider corrections, independent of prompt rendering.
import { composeHumanFeedback } from '../../../../src/adapters/review/review-loop-human-feedback.js';

test('read-only feedback sees shared human corrections without consuming them and fails closed when unreadable (TASK-2820)', async () => {
  let writes = 0, token: string | null = 'token';
  const configuration = resolveConfiguration({ FORGEJO_HOME: '/isolated/forgejo' });
  let comments: NonNullable<Awaited<ReturnType<typeof getComments>>> | null = [
    { kind: 'review', id: 'new-human-decision', user: 'operator', isBot: false, state: 'REQUEST_CHANGES', body: 'Keep the validation.', created: '2026-10-25T10:00:00Z', updated: '2026-10-25T10:00:00Z' },
  ];
  const feedback = composeHumanFeedback({ slug: 'task-retention', branch: 'mission/task-retention', worktree: '/fixture',
    providerEnabled: true, strict: true, readOnly: true, missionStore: null, configuration, log() {}, error() {},
    fetchComments: async (_branch, _token, options) => { assert.strictEqual(options?.configuration, configuration); return comments; },
    tokenFor: (_identity, options) => { assert.strictEqual(options?.configuration, configuration); return token; },
    recordHumanNote: async () => { writes++; return { ok: true, path: null }; } });
  const state = new ReviewState('task-retention', { reviewer: 'claude', implementer: 'codex', phase: 'approved', round: 1 });
  assert.equal((await feedback.reconcile(state))?.disposition, 'REQUEST_CHANGES');
  assert.equal((await feedback.reconcile(state))?.disposition, 'REQUEST_CHANGES', 'a retry still sees the correction');
  comments = [{ kind: 'review', id: 'human-approval', user: 'operator', isBot: false, state: 'APPROVED', dismissed: true, body: '', created: '2026-10-25T10:00:00Z', updated: '2026-10-25T10:00:00Z' }];
  assert.equal((await feedback.reconcile(state))?.state, 'dismissed');
  comments = null;
  await assert.rejects(feedback.reconcile(state), /unavailable/);
  token = null;
  await assert.rejects(feedback.reconcile(state), /unavailable/);
  assert.equal(writes, 0);
});


import { getComments as readProviderComments } from '../../../../src/adapters/forgejo/forgejo.js';
import { forgejoApiFixture } from '../../../fixtures/forgejo-api.js';

test('a concurrent check reads inline changes for the tested revision (PX-0077)', async () => {
  const state = new ReviewState('task-retention', { reviewer: 'claude', implementer: 'codex', round: 3 });
  const submitted = '2026-11-26T09:55:10Z';
  let inlineAvailable = true;
  const feedback = composeHumanFeedback({ slug: 'task-retention', branch: 'mission/task-retention', worktree: '/fixture',
    providerEnabled: true, readOnly: true, missionStore: null, log() {}, error() {},
    tokenFor: () => 'token', recordHumanNote: async () => assert.fail('the check only reads provider feedback'),
    fetchComments: (branch, token, options) => readProviderComments(branch, token, {
      expectedRevision: typeof options?.expectedRevision === 'string' ? options.expectedRevision : undefined,
      apiCall: forgejoApiFixture((_method, route) => {
        if (route.includes('/mission/task-retention')) { return { ok: true, data: { number: 7, state: 'open' } }; }
        if (route === '/pulls/7/reviews?limit=50&page=1') {
          return { ok: true, data: ['tested', 'other'].map((commit, index) => ({
            id: index + 1, user: { login: 'operator' }, state: 'REQUEST_CHANGES', commit_id: commit, submitted_at: submitted,
          })) };
        }
        if (route === '/pulls/7/reviews/1/comments') {
          if (!inlineAvailable) { return { ok: false, error: 'inline comments unavailable' }; }
          return { ok: true, data: [{ id: 5, user: { login: 'operator' }, body: 'Shorten the guide.', path: 'docs/config.md',
            created_at: submitted }] };
        }
        return { ok: true, data: [] };
      }),
    }),
  });
  const result = await feedback.reconcile(state, 'tested');
  assert.equal(result?.disposition, 'REQUEST_CHANGES');
  assert.equal(result?.reason, 'Shorten the guide.');
  assert.deepEqual(result?.findings.map(finding => finding.summary), ['Shorten the guide.']);
  assert.equal(await feedback.reconcile(state, 'unreviewed'), null);
  inlineAvailable = false;
  await assert.rejects(feedback.reconcile(state, 'tested'), /feedback is unavailable/);
});
