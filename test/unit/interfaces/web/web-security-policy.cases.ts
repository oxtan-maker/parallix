import Fastify from 'fastify';
import { makeCard, makeProjection } from '../../../fixtures/board-projection.js';
import { missionId as fixtureMissionId } from '../../../../src/domain/mission.js';
// web-security-policy — hermetic unit tests for the loopback web host policy.
//
// These tests exercise the pure decision functions in
// src/interfaces/web/security.ts without any socket, so the security
// negative cases stay in the fast default suite. The real-socket wiring is
// proven separately by test/web-host.integration.test.ts.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AgentBlockService } from '../../../../src/application/services/agent-block-service.js';
import type { AgentBlockEntry } from '../../../../src/application/ports/agent-blocklist.js';
import type { AgentBlockRoute } from '../../../../src/domain/agents.js';
import { registerCommandRoute } from '../../../../src/interfaces/web/command-route.js';
import { installHostRequestPolicy, WEB_CSRF_HEADER } from '../../../../src/interfaces/web/host-request-policy.js';
import { WEB_AGENT_RUNTIME_BLOCK_PATH, WEB_CODEX_RUNTIME_BLOCK_PATH } from '../../../../src/interfaces/web/transport.js';
import {
  actualOrigin,
  cookieValue,
  evaluateContentLength,
  evaluateContentType,
  evaluateHostHeader,
  evaluateMutationAuthorization,
  expectedHostHeader,
  isLoopbackHost,
  isReadOnlyMethod,
  resolveAssetPath,
  sessionCookieName,
  type AssetManifest,
} from '../../../../src/interfaces/web/security.js';

const BINDING = { host: '127.0.0.1' as const, port: 41723 };
const ORIGIN = 'http://127.0.0.1:41723';
const LAUNCH_VALUE = 'launch-value-0123456789abcdef0123456789abcdef';

function codexClearHost(failDelete = false) {
  const app = Fastify();
  const keyOf = (agent: string, route?: AgentBlockRoute) => route ? JSON.stringify([agent, route.provider, route.model]) : agent;
  const rows = new Map<string, AgentBlockEntry>([
    ['codex', { agent: 'codex', blocked: true }],
    ['claude', { agent: 'claude', blocked: true }],
  ]);
  const deletes: string[] = [];
  const blocks = new AgentBlockService({
    findAll: async () => [...rows.values()],
    findByAgent: async (agent, route) => rows.get(keyOf(agent, route)),
    save: async entry => { rows.set(keyOf(entry.agent, entry.route), entry); },
    deleteByAgent: async (agent, route) => {
      const key = keyOf(agent, route);
      deletes.push(key);
      if (failDelete) { throw new Error('private database diagnostic'); }
      rows.delete(key);
    },
    clear: async () => { assert.fail('must never clear the entire blocklist'); },
  });
  const refreshed: string[][] = [];
  installHostRequestPolicy(app, () => BINDING, 1024, LAUNCH_VALUE);
  registerCommandRoute(app, {
    clearAgentRuntimeBlock: () => async (family, route) => { await blocks.unblock(family, route); },
  }, undefined, async () => { refreshed.push([...rows.keys()]); });
  const headers = {
    host: expectedHostHeader(BINDING),
    origin: ORIGIN,
    cookie: `${sessionCookieName(BINDING)}=${LAUNCH_VALUE}`,
    [WEB_CSRF_HEADER]: LAUNCH_VALUE,
    'content-type': 'application/json',
  };
  const post = (payload: string, overrides: Record<string, string> = {}, url = WEB_CODEX_RUNTIME_BLOCK_PATH) => app.inject({
    method: 'POST', url, headers: { ...headers, ...overrides }, payload,
  });
  return { app, rows, deletes, refreshed, post, blocks, keyOf };
}

test('web Codex clear rejects unauthorized or invalid requests before touching operator state (px-0080)', async (t) => {
  const { app, rows, deletes, refreshed, post } = codexClearHost();
  t.after(() => app.close());
  const confirmed = '{"confirm":true}';
  const deniedHeaders: ReadonlyArray<Record<string, string>> = [
    { origin: 'http://127.0.0.1:9999' },
    { cookie: `${sessionCookieName(BINDING)}=wrong` },
    { [WEB_CSRF_HEADER]: 'wrong' },
  ];
  for (const headers of deniedHeaders) {
    assert.equal((await post(confirmed, headers)).statusCode, 403);
  }
  for (const body of ['{', 'null', '[]', '{}', '{"confirm":false}', '{"confirm":"true"}', '{"confirm":true,"agent":"claude"}']) {
    assert.equal((await post(body)).statusCode, 400, body);
  }
  assert.deepEqual([...rows.keys()], ['codex', 'claude']);
  assert.deepEqual(deletes, []);
  assert.deepEqual(refreshed, []);
});

test('web Codex clear deletes only Codex, refreshes after persistence and can repeat (px-0080)', async (t) => {
  const { app, rows, deletes, refreshed, post } = codexClearHost();
  t.after(() => app.close());
  for (const _ of [1, 2]) {
    const response = await post('{"confirm":true}');
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().status, 'completed');
    assert.deepEqual([...rows.keys()], ['claude']);
  }
  assert.deepEqual(deletes, ['codex', 'codex']);
  assert.deepEqual(refreshed, [['claude'], ['claude']]);
});

test('web Codex clear reports a persistence failure without refreshing as success (px-0080)', async (t) => {
  const { app, rows, refreshed, post } = codexClearHost(true);
  t.after(() => app.close());
  const response = await post('{"confirm":true}');
  assert.equal(response.statusCode, 500);
  assert.equal(response.json().status, 'failed');
  assert.equal(response.json().error.message, 'Could not clear the Codex runtime block');
  assert.deepEqual([...rows.keys()], ['codex', 'claude']);
  assert.deepEqual(refreshed, []);
});

test('scoped web clear rejects missing confirmation and malformed targets before mutation (px-0097.04)', async (t) => {
  const { app, deletes, refreshed, post } = codexClearHost();
  t.after(() => app.close());
  for (const body of [
    { family: 'codex' },
    { confirm: false, family: 'codex' },
    { confirm: true, family: ' codex' },
    { confirm: true, family: 'codex/alternate' },
    { confirm: true, model: 'gpt', provider: 'openai' },
    { confirm: true, family: 'codex', model: 'gpt', provider: 'openai' },
    ...[null, [], {}, { model: 'gpt' }, { provider: 'openai' }, { model: ' ', provider: 'openai' },
      { model: 'gpt', provider: 8 }, { model: 'gpt', provider: 'openai', family: 'claude' }].map(route => ({ confirm: true, family: 'codex', route })),
  ]) {
    const response = await post(JSON.stringify(body), {}, WEB_AGENT_RUNTIME_BLOCK_PATH);
    assert.equal(response.statusCode, 400, JSON.stringify(body));
    assert.equal(response.json().status, 'rejected');
  }
  assert.deepEqual(deletes, []);
  assert.deepEqual(refreshed, []);
});

test('scoped web clear deletes only the selected tuple and preserves the family-wide block (px-0097.04)', async (t) => {
  const { app, deletes, refreshed, post, blocks, keyOf } = codexClearHost();
  t.after(() => app.close());
  const route = { provider: 'openai', model: 'models/gpt' };
  const sameModel = { ...route, provider: 'other-provider' };
  const sameProvider = { ...route, model: 'another-model' };
  for (const target of [route, sameModel, sameProvider]) {
    await blocks.block('codex', 'indefinite', 'quota', target);
  }
  const request = (target: object) => post(JSON.stringify({ confirm: true, family: 'codex', ...target }), {}, WEB_AGENT_RUNTIME_BLOCK_PATH);
  const exact = await request({ route });
  assert.equal(exact.statusCode, 200);
  assert.equal(exact.json().status, 'completed');
  assert.deepEqual(deletes, [keyOf('codex', route)]);
  const survivors = [keyOf('codex'), keyOf('claude'), keyOf('codex', sameModel), keyOf('codex', sameProvider)];
  assert.deepEqual(refreshed, [survivors]);
  assert.equal((await blocks.query('codex', Date.now(), route)).blocked, false);
  assert.equal((await blocks.query('codex')).blocked, true);

  const family = await request({});
  assert.equal(family.statusCode, 200);
  assert.deepEqual(deletes, [keyOf('codex', route), 'codex']);
  assert.deepEqual(refreshed, [survivors, survivors.slice(1)]);
});

test('web security: isLoopbackHost accepts only explicit loopback literals', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('::1'), true);
  for (const nonLoopback of ['0.0.0.0', '::', 'localhost', '192.168.1.5', '10.0.0.1', 'example.com', '127.0.0.2', '']) {
    assert.equal(isLoopbackHost(nonLoopback), false, `${nonLoopback} must not be treated as loopback`);
  }
});

test('web security: expected Host header matches only actual loopback host and bound port', () => {
  assert.equal(expectedHostHeader(BINDING), '127.0.0.1:41723');
  assert.equal(actualOrigin(BINDING), ORIGIN);
  assert.equal(expectedHostHeader({ host: '::1', port: 5000 }), '[::1]:5000');
  assert.equal(actualOrigin({ host: '::1', port: 5000 }), 'http://[::1]:5000');

  assert.equal(evaluateHostHeader('127.0.0.1:41723', BINDING), 'ok');
  assert.equal(evaluateHostHeader('127.0.0.1:9999', BINDING), 'reject', 'a different port must not match');
  assert.equal(evaluateHostHeader('127.0.0.2:41723', BINDING), 'reject', 'a different loopback address must not match');
  assert.equal(evaluateHostHeader('localhost:41723', BINDING), 'reject', 'localhost is not the explicit bind literal');
  assert.equal(evaluateHostHeader('attacker.example', BINDING), 'reject');
  assert.equal(evaluateHostHeader('127.0.0.1', BINDING), 'reject', 'a missing port must not match');
  assert.equal(evaluateHostHeader(undefined, BINDING), 'reject');
  assert.equal(evaluateHostHeader('', BINDING), 'reject');
});

test('web security: mutation authorization rejects an absent or wrong Origin', () => {
  const base = { sessionCookie: LAUNCH_VALUE, csrfHeader: LAUNCH_VALUE } satisfies Partial<NonNullable<Parameters<typeof evaluateMutationAuthorization>[0]>>;
  assert.deepEqual(evaluateMutationAuthorization({ ...base, origin: undefined }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'absent-origin' });
  assert.deepEqual(evaluateMutationAuthorization({ ...base, origin: '' }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'absent-origin' });
  assert.deepEqual(evaluateMutationAuthorization({ ...base, origin: 'http://evil.example' }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'wrong-origin' });
  assert.deepEqual(evaluateMutationAuthorization({ ...base, origin: 'http://127.0.0.1:9999' }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'wrong-origin' });
});

test('web security: mutation authorization rejects an absent or wrong session cookie', () => {
  const base = { origin: ORIGIN, csrfHeader: LAUNCH_VALUE } satisfies Partial<NonNullable<Parameters<typeof evaluateMutationAuthorization>[0]>>;
  assert.deepEqual(evaluateMutationAuthorization({ ...base, sessionCookie: undefined }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'absent-session' });
  assert.deepEqual(evaluateMutationAuthorization({ ...base, sessionCookie: '' }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'absent-session' });
  assert.deepEqual(evaluateMutationAuthorization({ ...base, sessionCookie: 'stale-or-forged' }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'wrong-session' });
});

test('web security: mutation authorization rejects an absent or wrong CSRF header', () => {
  const base = { origin: ORIGIN, sessionCookie: LAUNCH_VALUE } satisfies Partial<NonNullable<Parameters<typeof evaluateMutationAuthorization>[0]>>;
  assert.deepEqual(evaluateMutationAuthorization({ ...base, csrfHeader: undefined }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'absent-csrf' });
  assert.deepEqual(evaluateMutationAuthorization({ ...base, csrfHeader: '' }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'absent-csrf' });
  assert.deepEqual(evaluateMutationAuthorization({ ...base, csrfHeader: 'stale-or-forged' }, ORIGIN, LAUNCH_VALUE), { result: 'reject', reason: 'wrong-csrf' });
});

test('web security: mutation authorization passes with matching Origin, session, and CSRF', () => {
  assert.deepEqual(
    evaluateMutationAuthorization({ origin: ORIGIN, sessionCookie: LAUNCH_VALUE, csrfHeader: LAUNCH_VALUE }, ORIGIN, LAUNCH_VALUE),
    { result: 'ok' },
  );
});

test('web security: only GET and HEAD are read-only methods', () => {
  assert.equal(isReadOnlyMethod('GET'), true);
  assert.equal(isReadOnlyMethod('HEAD'), true);
  assert.equal(isReadOnlyMethod('get'), true);
  for (const mutating of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'TRACE', 'CONNECT']) {
    assert.equal(isReadOnlyMethod(mutating), false, `${mutating} must be treated as state-changing`);
  }
});

test('web security: a content length over the configured limit is rejected', () => {
  const limit = 1024;
  assert.deepEqual(evaluateContentLength('1024', limit), { result: 'ok' });
  assert.deepEqual(evaluateContentLength('0', limit), { result: 'ok' });
  assert.deepEqual(evaluateContentLength('1025', limit), { result: 'reject', status: 413 });
  assert.deepEqual(evaluateContentLength('99999999', limit), { result: 'reject', status: 413 });
  assert.deepEqual(evaluateContentLength(undefined, limit), { result: 'reject', status: 411 }, 'absent length (chunked) must not queue an unbounded body');
  assert.deepEqual(evaluateContentLength('abc', limit), { result: 'reject', status: 400 });
  assert.deepEqual(evaluateContentLength('-1', limit), { result: 'reject', status: 400 });
  assert.deepEqual(evaluateContentLength(['1025'], limit), { result: 'reject', status: 413 });
});

test('web security: a non-JSON content type is rejected for state-changing requests', () => {
  assert.deepEqual(evaluateContentType('POST', 'application/json'), { result: 'ok' });
  assert.deepEqual(evaluateContentType('POST', 'application/json; charset=utf-8'), { result: 'ok' });
  assert.deepEqual(evaluateContentType('POST', 'application/json;charset=utf-8'), { result: 'ok' });
  assert.deepEqual(evaluateContentType('POST', 'text/plain'), { result: 'reject', status: 415 });
  assert.deepEqual(evaluateContentType('POST', 'multipart/form-data; boundary=x'), { result: 'reject', status: 415 });
  assert.deepEqual(evaluateContentType('POST', undefined), { result: 'reject', status: 415 }, 'a mutation without a declared JSON type is rejected');
  // Read-only methods carry no body semantics here.
  assert.deepEqual(evaluateContentType('GET', 'text/html'), { result: 'ok' });
});

test('web security: cookie extraction reads the session cookie from a raw header', () => {
  assert.equal(cookieValue('px_session=abc', 'px_session'), 'abc');
  assert.equal(cookieValue('other=1; px_session=abc; x=2', 'px_session'), 'abc');
  assert.equal(cookieValue('  px_session = abc  ', 'px_session'), 'abc');
  assert.equal(cookieValue('px_session=', 'px_session'), undefined, 'an empty value is treated as absent');
  assert.equal(cookieValue('other=1', 'px_session'), undefined);
  assert.equal(cookieValue(undefined, 'px_session'), undefined);
  assert.equal(cookieValue('', 'px_session'), undefined);
});

test('web security: session cookie identity is a deterministic safe namespace for each actual loopback endpoint (TASK-2656)', () => {
  assert.equal(sessionCookieName({ host: '127.0.0.1', port: 41723 }), 'px_session_v4_41723');
  assert.equal(sessionCookieName({ host: '127.0.0.1', port: 41724 }), 'px_session_v4_41724',
    'different actual ports must never share a browser cookie name');
  assert.equal(sessionCookieName({ host: '::1', port: 41723 }), 'px_session_v6_41723',
    'the supported IPv6 endpoint has its own token-safe namespace');
});

const MANIFEST: AssetManifest = {
  'index.html': { size: 10, contentType: 'text/html; charset=utf-8' },
  'assets/app.js': { size: 20, contentType: 'text/javascript' },
};

test('web security: asset path resolution serves exact manifest entries with the manifest content type', () => {
  const shell = resolveAssetPath('/index.html', MANIFEST);
  assert.equal(shell.result, 'ok');
  if (shell.result === 'ok') {
    assert.equal(shell.relativePath, 'index.html');
    assert.equal(shell.contentType, 'text/html; charset=utf-8');
    assert.equal(shell.size, 10);
  }
  const app = resolveAssetPath('/assets/app.js', MANIFEST);
  assert.equal(app.result, 'ok');
  if (app.result === 'ok') {
    assert.equal(app.relativePath, 'assets/app.js');
    assert.equal(app.contentType, 'text/javascript');
  }
});

test('web security: asset path resolution rejects traversal and non-allowlisted paths', () => {
  const traversal: Array<[string, 400 | 404]> = [
    ['/', 404],
    ['/..', 400],
    ['/../package.json', 400],
    ['/assets/../../package.json', 400],
    ['/assets/..%2f..%2fpackage.json', 400],
    ['/%2e%2e/%2e%2e/package.json', 400],
    ['/%252e%252e%252fpackage.json', 404],
    ['/assets/..\\..\\secret', 400],
    ['/%00', 400],
    ['/a%00b', 400],
    ['//assets/app.js', 400],
    ['/./assets/app.js', 400],
    ['/assets//app.js', 400],
    ['/assets', 404],
    ['/assets/app.js.map', 404],
    ['/nope.txt', 404],
  ];
  for (const [rawPath, expected] of traversal) {
    const result = resolveAssetPath(rawPath, MANIFEST);
    assert.equal(result.result, 'reject', `${rawPath} must not resolve`);
    if (result.result === 'reject') {
      assert.equal(result.status, expected, `${rawPath} must be ${expected}`);
    }
  }
  // Not a path at all.
  assert.equal(resolveAssetPath('assets/app.js', MANIFEST).result, 'reject');
});

test('mission history routes fail closed when projection or capability is unavailable (TASK-2661, TASK-2749)', async () => {
  const { registerTerminalRoute } = await import('../../../../src/interfaces/web/terminal-route.js');
  async function invoke(options: Parameters<typeof registerTerminalRoute>[1], params: { missionId?: string } = { missionId: 'task-1' }) {
    const app = Fastify();
    app.addHook('preHandler', async request => { request.params = params; });
    registerTerminalRoute(app, options);
    try {
      const response = await app.inject({ method: 'GET', url: '/api/terminal/task-1' });
      return { status: response.statusCode, body: response.json<unknown>() };
    } finally { await app.close(); }
  }
  const body = { missionId: 'task-1', state: 'missing', probe: { kind: 'absent' }, operations: [], notices: [], unattributed: [] };
  const terminal = { overview: () => body } as never;
  assert.equal((await invoke({})).status, 503);
  assert.equal((await invoke({ missionTerminal: () => terminal, buildProjection: async () => { throw new Error('offline'); } })).status, 503);
  const buildProjection = async () => ({ stages: [{ cards: [{ id: 'task-1' }] }] }) as never;
  assert.equal((await invoke({ buildProjection, missionTerminal: () => null })).status, 503, 'an unwired capability is unavailable, not absent');
  assert.equal((await invoke({ buildProjection, missionTerminal: () => terminal }, { missionId: 'task-2' })).status, 404);
  assert.deepEqual(await invoke({ buildProjection, missionTerminal: () => terminal }), { status: 200, body });
  assert.equal((await invoke({ buildProjection, missionTerminal: () => terminal }, {} as never)).status, 503);
});
