// web-command-request — pure unit coverage of the browser-to-host mutation
// envelope (TASK-2433, ADR 0055). No sockets, no adapters, no clock: the
// validator is a pure fail-closed function in the transport contract module.

import test from 'node:test';
import assert from 'node:assert/strict';
import { isCreateMissionBody, validateWebCommandRequest, validateWebCreateMissionRequest } from '../../../../src/interfaces/web/transport.js';
import type { WebCommandRequest } from '../../../../src/interfaces/web/transport.js';

function identityRequest(kind: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    requestKey: 'delivery',
    missionId: 'task-2433',
    kind,
    missionStatusAtRequest: 'active',
    ...overrides,
  };
}

function reviewPreparationPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    netEngineeringLines: 120,
    capturedAt: '2026-08-28T00:00:00.000Z',
    ...overrides,
  };
}

function problems(result: ReturnType<typeof validateWebCommandRequest>): string[] {
  assert.equal(result.ok, false, `expected a rejection, got ${JSON.stringify(result)}`);
  return result.ok ? [] : [...result.problems];
}

test('web command request: accepts a well-formed identity-only request for each execution action', () => {
  for (const kind of ['active:execute', 'draft:create', 'integrate:merge', 'review:submit']) {
    const result = validateWebCommandRequest(identityRequest(kind));
    assert.equal(result.ok, true, `${kind} must be accepted: ${JSON.stringify(result)}`);
    assert.ok(result.ok);
    assert.deepEqual(result.value, {
      requestKey: 'delivery',
    missionId: 'task-2433',
      kind,
      missionStatusAtRequest: 'active',
    });
  }
});

test('NEL has no HTTP mutation contract in any lifecycle state (TASK-2822)', () => {
  for (const status of ['backlog', 'refined', 'active', 'review', 'integration', 'done']) {
    const result = validateWebCommandRequest(identityRequest('nel:record', {
      missionStatusAtRequest: status, payload: reviewPreparationPayload(),
    }));
    assert.equal(result.ok, false);
    assert.ok(problems(result).some(problem => problem.includes('request.kind')));
  }
});

test('web command request: rejects every unknown top-level key, including the forbidden client-side controls', () => {
  for (const key of ['operationId', 'capabilities', 'command', 'args', 'env', 'path', 'file', 'sql', 'ref', 'currentStatus', 'expectedVersion']) {
    const result = validateWebCommandRequest(identityRequest('active:execute', { [key]: 'forged' }));
    assert.ok(!result.ok, `${key} must be rejected as an unknown top-level key`);
    assert.ok(problems(result).some(problem => problem.includes(key)), `${key} rejection must name the key`);
  }
});

test('web command request: rejects each kind that is not card-advertised, and any unknown kind', () => {
  for (const kind of ['nel:record', 'mission:intake', 'checkpoint:record', 'approve:review', 'review:act-on-findings', 'review:resume', 'board:nuke', '']) {
    const result = validateWebCommandRequest(identityRequest(kind));
    assert.ok(!result.ok, `${kind} must be rejected as an unsupported kind`);
    assert.ok(problems(result).some(problem => problem.includes('kind')), `${kind} rejection must name the kind`);
  }
});

test('web command request: rejects missing or mistyped required fields', () => {
  const missing = { kind: 'active:execute', missionStatusAtRequest: 'active' };
  assert.ok(!validateWebCommandRequest(missing).ok, 'a missing missionId must be rejected');
  for (const [key, value] of [['missionId', 42], ['kind', 42], ['missionStatusAtRequest', null]] as const) {
    const result = validateWebCommandRequest(identityRequest('active:execute', { [key]: value }));
    assert.ok(!result.ok, `${key} of the wrong type must be rejected`);
  }
  const emptyId = validateWebCommandRequest(identityRequest('active:execute', { missionId: '' }));
  assert.ok(!emptyId.ok, 'an empty missionId must be rejected');
  for (const body of [null, 5, 'active:execute', [], [1, 2]]) {
    assert.ok(!validateWebCommandRequest(body).ok, `a non-object body must be rejected: ${String(body)}`);
  }
});

test('web command request: rejects a payload key on every identity-only kind', () => {
  for (const kind of ['active:execute', 'draft:create', 'integrate:merge', 'review:submit']) {
    const result = validateWebCommandRequest(identityRequest(kind, { payload: reviewPreparationPayload() }));
    assert.ok(!result.ok, `payload on ${kind} must be rejected`);
    assert.ok(problems(result).some(problem => problem.includes('payload')), `${kind} rejection must name the payload key`);
  }
});

test('web create-mission request: accepts the planning fields only and recognises its own kind (TASK-2693)', () => {
  const body = { kind: 'mission:create', requestKey: 'k', title: 'T', description: 'D', context: 'C', labels: [], successCriteria: ['x'], dependencies: ['task-1'] };
  assert.equal(isCreateMissionBody(body), true);
  assert.equal(isCreateMissionBody(identityRequest('active:execute')), false);
  const accepted = validateWebCreateMissionRequest(body);
  assert.ok(accepted.ok);
  assert.deepEqual(accepted.value, body);
  const { description: _d, context: _c, ...minimal } = body;
  assert.ok(validateWebCreateMissionRequest(minimal).ok);
});

test('web create-mission request: rejects identity, repository and status keys and mistyped fields (TASK-2693)', () => {
  const base = { kind: 'mission:create', requestKey: 'k', title: 'T', labels: [], successCriteria: [], dependencies: [] };
  for (const extra of [{ missionId: 'x' }, { repositoryId: 'r' }, { status: 'active' }, { capabilities: [] }, { title: 3 }, { labels: 'ux' }, { dependencies: [1] }, { requestKey: 'k'.repeat(129) }]) {
    assert.equal(validateWebCreateMissionRequest({ ...base, ...extra }).ok, false, JSON.stringify(extra));
  }
  assert.equal(validateWebCreateMissionRequest([]).ok, false);
  const { title: _t, ...untitled } = base;
  assert.equal(validateWebCreateMissionRequest(untitled).ok, false);
});

// Complete planning replacement is a separate typed envelope from lifecycle commands.
import { validateWebEditMissionRequest } from '../../../../src/interfaces/web/transport-edit-mission.js';
test('web edit request accepts opaque identity and complete removals, rejects lifecycle keys and missing version (TASK-2702)', () => {
  const body = { kind: 'mission:edit', missionId: 'supplied-identity-1', expectedVersion: 2,
    title: 'Revised', description: '', context: '', labels: [], successCriteria: [], dependencies: [] };
  assert.equal(validateWebEditMissionRequest(body).ok, true);
  assert.equal(validateWebEditMissionRequest({ ...body, successCriteria: ['edited', 'new'], successCriterionIds: ['sc-1', null] }).ok, true);
  for (const successCriterionIds of [[1], [''], 'sc-1']) { assert.equal(validateWebEditMissionRequest({ ...body, successCriterionIds }).ok, false); }
  assert.equal(validateWebEditMissionRequest({ kind: 'mission:edit-read', missionId: 'px-1234' }).ok, true);
  for (const patch of [{ expectedVersion: undefined }, { expectedVersion: 0 }, { expectedVersion: 1.5 }, { status: 'active' }, { assignee: 'codex' }, { dependencies: 'x' }, { description: null }]) {
    assert.equal(validateWebEditMissionRequest({ ...body, ...patch }).ok, false);
  }
});

test('workflow command requests require a nonblank retry key (TASK-2750)', () => {
  for (const kind of ['active:execute', 'draft:create', 'integrate:merge', 'review:submit']) {
    for (const requestKey of [undefined, '', '   ', '\t']) {
      assert.equal(validateWebCommandRequest(identityRequest(kind, { requestKey })).ok, false, `${kind}: ${String(requestKey)}`);
    }
  }
  for (const kind of ['workflow:stop', 'mission:cancel']) {
    assert.equal(validateWebCommandRequest(identityRequest(kind, { requestKey: undefined })).ok, true);
  }
});


test('web command request: explicit launch families are accepted only on eligible action kinds', () => {
  for (const kind of ['draft:create', 'active:execute', 'review:submit']) {
    const result = validateWebCommandRequest(identityRequest(kind, { agent: 'custom-family' }));
    assert.ok(result.ok);
    assert.equal(result.value.agent, 'custom-family');
    assert.equal(validateWebCommandRequest(identityRequest(kind)).ok, true);
    for (const agent of [null, 5, '', 'Codex', 'codex --unsafe', ' codex']) {
      assert.equal(validateWebCommandRequest(identityRequest(kind, { agent })).ok, false);
    }
  }
  for (const kind of ['workflow:stop', 'mission:cancel', 'integrate:merge']) {
    assert.equal(validateWebCommandRequest(identityRequest(kind, { agent: 'codex' })).ok, false);
  }
});


test('web launch route checks server family availability before admitting explicit requests', async () => {
  const { registerCommandRoute } = await import('../../../../src/interfaces/web/command-route.js');
  const { makeProjection } = await import('../../../fixtures/board-projection.js');
  const { webProjection } = await import('../../../fixtures/web-projection.js');
  const { agentFamily } = await import('../../../../src/domain/agents.js');
  type Handler = (request: { body: unknown }, reply: unknown) => Promise<unknown>;
  let handler: Handler;
  let available = true;
  const admitted: import('../../../../src/application/controller/board-command.js').BoardCommandRequest[] = [];
  const app = { post(_path: string, callback: Handler) { handler = callback; } };
  const dispatcher = { canExecute: () => true, async dispatch() { throw new Error('unexpected synchronous dispatch'); },
    async admit(request: typeof admitted[number]) { admitted.push(request); return { status: 'failed' as const, error: { kind: 'unavailable' as const, message: 'fixture accepted input' }, durableEvidence: [] }; } };
  registerCommandRoute(app as unknown as import('fastify').FastifyInstance, { commandDispatcher: () => dispatcher }, async () => {
    const projection = makeProjection();
    const availableProjection = { ...projection, metrics: { ...projection.metrics,
      agentAvailability: [{ family: agentFamily('custom-family'), available, blockedForMs: 0 }] } };
    return webProjection.read(availableProjection);
  });
  const reply = { status: 0, body: undefined as unknown, code(status: number) { this.status = status; return this; }, type() { return this; }, send(body: unknown) { this.body = body; return this; } };
  for (const kind of ['draft:create', 'active:execute', 'review:submit']) {
    await handler!({ body: identityRequest(kind, { agent: 'custom-family' }) }, reply);
    assert.equal(admitted.at(-1)?.agent, 'custom-family');
    assert.equal(admitted.at(-1)?.preferredAgent, true);
  }
  assert.equal(admitted.length, 3);
  available = false;
  for (const agent of ['custom-family', 'unknown']) {
    await handler!({ body: identityRequest('active:execute', { agent }) }, reply);
    assert.equal(reply.status, 409);
    assert.match(JSON.stringify(reply.body), /unknown or unavailable/);
  }
  assert.equal(admitted.length, 3);
  await handler!({ body: identityRequest('active:execute') }, reply);
  assert.equal(admitted.length, 4);
  assert.equal(admitted.at(-1)?.agent, undefined);
  assert.equal(admitted.at(-1)?.preferredAgent, undefined);
});

test('web command request: exact routes are accepted for draft, execution and review (px-0097.11, TASK-2892.01)', () => {
  const agent = 'codex:openai/vendor/two';
  for (const kind of ['draft:create', 'active:execute', 'review:submit']) {
    const result = validateWebCommandRequest(identityRequest(kind, { agent }));
    assert.ok(result.ok, kind);
    assert.equal(result.value.agent, agent);
    const refused = validateWebCommandRequest(identityRequest(kind, { agent: 'codex:openai' }));
    assert.ok(!refused.ok);
    assert.match(refused.problems.join('\n'),
      /request\.agent is accepted only for draft:create, active:execute and review:submit, as an agent family \(for example codex\) or an exact agent:provider\/model route/);
  }
  assert.equal(validateWebCommandRequest(identityRequest('integrate:merge', { agent })).ok, false);
});

test('web launch route admits only an available exact route and passes its identity on (px-0097.11)', async () => {
  const { registerCommandRoute } = await import('../../../../src/interfaces/web/command-route.js');
  const { makeProjection } = await import('../../../fixtures/board-projection.js');
  const { webProjection } = await import('../../../fixtures/web-projection.js');
  const { agentFamily } = await import('../../../../src/domain/agents.js');
  type Handler = (request: { body: unknown }, reply: unknown) => Promise<unknown>;
  let handler: Handler;
  const admitted: import('../../../../src/application/controller/board-command.js').BoardCommandRequest[] = [];
  const app = { post(_path: string, callback: Handler) { handler = callback; } };
  const dispatcher = { canExecute: () => true, async dispatch() { throw new Error('unexpected synchronous dispatch'); },
    async admit(request: typeof admitted[number]) { admitted.push(request); return { status: 'failed' as const, error: { kind: 'unavailable' as const, message: 'fixture accepted input' }, durableEvidence: [] }; } };
  registerCommandRoute(app as unknown as import('fastify').FastifyInstance, { commandDispatcher: () => dispatcher }, async () => {
    const projection = makeProjection();
    const family = agentFamily('codex');
    return webProjection.read({ ...projection, metrics: { ...projection.metrics, agentAvailability: [{
      family, available: true, blockedForMs: 0,
      implementationRoutes: [
        { family, available: false, blockedForMs: 60_000, route: { provider: 'openai', model: 'one' } },
        { family, available: true, blockedForMs: 0, route: { provider: 'openai', model: 'two' } },
      ],
    }] } });
  });
  const reply = { status: 0, body: undefined as unknown, code(status: number) { this.status = status; return this; }, type() { return this; }, send(body: unknown) { this.body = body; return this; } };
  await handler!({ body: identityRequest('active:execute', { agent: 'codex:openai/one' }) }, reply);
  assert.equal(reply.status, 409);
  assert.equal(admitted.length, 0);
  await handler!({ body: identityRequest('active:execute', { agent: 'codex:openai/two' }) }, reply);
  assert.equal(admitted.length, 1);
  assert.deepEqual(admitted[0].agentRoute, { agent: 'codex', provider: 'openai', model: 'two' });
  assert.equal(admitted[0].agent, 'codex');
  assert.equal(admitted[0].preferredAgent, true);
});
