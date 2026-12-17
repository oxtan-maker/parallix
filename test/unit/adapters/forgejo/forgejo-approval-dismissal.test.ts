import { forgejoApiFixture } from '../../../fixtures/forgejo-api.js';
// TASK-2620 AC7: stale approvals are dismissed by the dedicated `parallix`
// Forgejo login through the review dismissal API, and setup provisions that
// login with the repository admin permission dismissal requires. Forgejo HTTP
// is injected; nothing leaves the process.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { dismissStandingApprovals } from '../../../../src/adapters/forgejo/forgejo.js';
import { dismissProviderApproval } from '../../../../src/adapters/review/review-adapter.js';
import { PARALLIX_FORGEJO_USER, suggestedForgejoUsers } from '../../../../src/adapters/review/setup-review-repository.js';
import { resolveConfiguration } from '../../../../src/composition/config.js';
import { mkdtemp } from '../../../helpers/temp-dir.js';

test('operator revocation uses the configured Parallix token and targets the approved revision', t => {
  const rootDir = mkdtemp('forgejo-dismissal-');
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const home = path.join(rootDir, 'credentials');
  fs.mkdirSync(path.join(home, 'tokens'), { recursive: true });
  fs.writeFileSync(path.join(home, 'tokens', PARALLIX_FORGEJO_USER), 'parallix-token');
  fs.writeFileSync(path.join(rootDir, 'workflow.config.json'), JSON.stringify({ adapters: { review: { provider: 'forgejo' } } }));
  const configuration = resolveConfiguration({ FORGEJO_HOME: home, FORGEJO_USER: 'human', FORGEJO_TOKEN: 'human-token' });
  const posted: string[] = [];
  let rejectDismissal = false;
  const apiCall = forgejoApiFixture((method, route, token) => {
    assert.equal(token, 'parallix-token');
    if (route.endsWith('/mission/task-2620')) { return { ok: true as const, data: { number: 7, state: 'open' } }; }
    if (method === 'GET') { return { ok: true as const, data: [
      { id: 1, state: 'APPROVED', commit_id: 'old', submitted_at: '2026-11-25T07:00:00Z' },
      { id: 2, state: 'APPROVED', commit_id: 'new', submitted_at: '2026-11-25T08:00:00Z' },
    ] }; }
    if (rejectDismissal) { return { ok: false as const, statusCode: 403, error: "HTTP 403", data: null }; }
    posted.push(route);
    return { ok: true as const, data: {} };
  });
  dismissProviderApproval('mission/task-2620', '2026-11-25T08:00:00Z', 're-review',
    { rootDir, configuration, apiCall, expectedRevision: 'old' });
  assert.deepEqual(posted, ['/pulls/7/reviews/1/dismissals']);
  const worktree = path.join(rootDir, 'mission-checkout');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { review: { provider: 'none' } } }));
  assert.throws(() => dismissProviderApproval('mission/task-2620', '2026-11-25T08:00:00Z', 're-review',
    { rootDir: worktree, configuration, apiCall, expectedRevision: 'old' }), /provider is disabled/);
  rejectDismissal = true;
  assert.throws(() => dismissProviderApproval('mission/task-2620', '2026-11-25T08:00:00Z', 're-review',
    { rootDir, configuration, apiCall, expectedRevision: 'old' }), /403/);
  assert.equal(posted.length, 1);

});

test('every standing approval is dismissed with the reason; nothing is posted as a review', () => {
  const calls: Array<{ method: string; path: string; token: string; body: unknown }> = [];
  const apiCall = forgejoApiFixture((method: string, path: string, token: string | undefined, body?: unknown) => {
    assert.ok(token);
    calls.push({ method, path, token, body });
    if (method === 'GET' && /^\/pulls\/[^/]+\/mission\/task-2620$/.test(path)) { return { ok: true as const, data: { number: 7, state: 'open' } }; }
    if (method === 'GET' && path === '/pulls/7/reviews') {
      return { ok: true as const, data: [
        { id: 1, state: 'APPROVED', dismissed: false, user: { login: 'codex' } },
        { id: 2, state: 'APPROVED', dismissed: true, user: { login: 'claude' } },
        { id: 3, state: 'REQUEST_CHANGES', dismissed: false, user: { login: 'custom' } },
        { id: 4, state: 'APPROVED', dismissed: false, user: { login: 'human' } },
      ] };
    }
    if (method === 'POST' && /\/dismissals$/.test(path)) { return { ok: true as const, data: {} }; }
    return { ok: false as const, statusCode: 500, data: null };
  });

  const result = dismissStandingApprovals('mission/task-2620', 'parallix-token', 'integration gate failed', { apiCall, forgejoUser: PARALLIX_FORGEJO_USER, rootDir: process.cwd() });

  assert.deepEqual(result, { ok: true, dismissed: ['codex', 'human'], errors: [] });
  const writes = calls.filter((call) => call.method !== 'GET');
  assert.deepEqual(writes.map((call) => call.path), ['/pulls/7/reviews/1/dismissals', '/pulls/7/reviews/4/dismissals']);
  assert.ok(writes.every((call) => call.token === 'parallix-token'), 'every dismissal uses the parallix token');
  assert.ok(writes.every((call) => (call.body as { message: string }).message === 'integration gate failed'));
});

test('a refused dismissal is reported, never skipped', () => {
  const apiCall = forgejoApiFixture((method: string, path: string) => {
    if (method === 'GET' && /^\/pulls\/[^/]+\/mission\/task-2620$/.test(path)) { return { ok: true as const, data: { number: 7, state: 'open' } }; }
    if (method === 'GET') { return { ok: true as const, data: [{ id: 1, state: 'APPROVED', dismissed: false, user: { login: 'codex' } }] }; }
    return { ok: false as const, statusCode: 403, data: null };
  });
  const result = dismissStandingApprovals('mission/task-2620', 'parallix-token', 'reason', { apiCall, rootDir: process.cwd() });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /codex's approval failed \(HTTP 403\)/);
});

test('setup provisions the parallix login alongside the agent logins', () => {
  assert.ok(suggestedForgejoUsers().includes(PARALLIX_FORGEJO_USER));
});

test('repair dismissal targets stale judged code and preserves newer human decisions (TASK-2820)', () => {
  const dismissed: string[] = [];
  const apiCall = forgejoApiFixture((method, route) => {
    if (route.endsWith('/mission/task-2620')) { return { ok: true as const, data: { number: 7, state: 'open' } }; }
    if (method === 'GET') { return { ok: true as const, data: [
      { id: 1, state: 'APPROVED', commit_id: 'judged-A', user: { login: 'human-old' } },
      { id: 2, state: 'APPROVED', commit_id: 'repair-B', user: { login: 'human-new' } },
      { id: 3, state: 'APPROVED', user: { login: 'unknown' } },
    ] }; }
    dismissed.push(route);
    return { ok: true as const, data: {} };
  });
  const result = dismissStandingApprovals('mission/task-2620', 'token', 'repair changed patch', { apiCall, expectedRevision: 'judged-A' });
  assert.deepEqual(dismissed, ['/pulls/7/reviews/1/dismissals']);
  assert.deepEqual(result.dismissed, ['human-old']);
  assert.equal(result.ok, false, 'unknown provider evidence cannot silently authorize landing');
  assert.match(result.errors.join(' '), /unknown/);
});
