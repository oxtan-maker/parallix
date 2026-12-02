import { isWorkflowCommand } from '../../../src/application/workflow-operation-service.js';
import { missionId as fixtureMissionId } from '../../../src/domain/mission.js';
// task-2433-web-mutation — real-socket proof of the guarded mutation route
// (TASK-2433, ADR 0055).
//
// Binds the actual Fastify host from src/interfaces/web/host.ts on loopback
// port 0 and drives POST /api/commands with an injected dispatcher spy and
// an injected projection builder. It proves the full negative matrix
// (malformed JSON, unknown field, unknown action kind, action not enabled,
// unavailable capability, mission absent, stale state, bad
// Origin/session/CSRF, effect failure) plus the happy path: exactly one
// dispatch, a host-generated operation ID, the single-kind capability set,
// and one SSE progress event carrying the dispatched operation ID. Network
// access is loopback-only; nothing launches an agent or contacts Forgejo.

import test from 'node:test';
import assert from 'node:assert/strict';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import {
  WEB_COMMANDS_PATH,
  WEB_SNAPSHOT_PATH,
  type WebHostInfo,
} from '../../../src/interfaces/web/host.js';
import { manualTimers, withHost } from './web-host.integration.fixture.js';
import { sessionCookieName } from '../../../src/interfaces/web/security.js';
import {
  validateWebBoardSnapshot,
  validateWebCommandResult,
  validateWebProgressEvent,
} from '../../../src/interfaces/web/transport.js';
import { completed, failure, type ProgressEvent } from '../../../src/application/contracts.js';
import {
  staleConflict,
  type BoardCommandDispatcher,
  type BoardCommandRequest,
  type BoardCommandResult,
} from '../../../src/application/controller/board-command.js';
import { makeCard, makeProjection } from '../../fixtures/board-projection.js';
import type { CommandAvailability, MissionCard } from '../../../src/application/projections/mission-board.js';
import type { MissionId } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { BoardCommandController } from '../../../src/application/controller/board-controller.js';
import { MissionCreationService } from '../../../src/application/mission-creation-service.js';
import { MissionIntakeService } from '../../../src/application/mission-intake-service.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { loadDefaultMigrations, SqliteMigrationRunner } from '../../../src/adapters/sqlite/migration-runner.js';
import { makeExecutePorts } from '../../fixtures/execute-mission-ports.js';
import { mkdtemp } from '../../helpers/temp-dir.js';

/** The one card this suite drives: task-2433 in the active lane. */
function commandCard(
  commands: readonly CommandAvailability[] = [{ command: 'review', enabled: true, reason: null }],
): MissionCard {
  return makeCard({ id: fixtureMissionId('task-2433') as MissionId, commands });
}

/** A spy dispatcher: records every request, emits like the controller would. */
function makeDispatcherSpy(emit?: (event: ProgressEvent) => void) {
  const requests: BoardCommandRequest[] = [];
  let outcome: BoardCommandResult<unknown> = completed({ dispatched: true });
  const dispatcher: BoardCommandDispatcher = {
    canExecute: () => true,
    // The spy returns a fixed outcome for any requested value type; the cast
    // is the test's, the interface's generic is the production contract.
    dispatch: <T = unknown>(request: BoardCommandRequest): Promise<BoardCommandResult<T>> => {
      requests.push(request);
      emit?.({
        operationId: request.operationId,
        sequence: 0,
        phase: 'dispatch',
        message: `dispatching ${request.kind} for ${request.missionId}`,
        timestamp: '2026-08-28T00:00:00.000Z',
      });
      return Promise.resolve(outcome as BoardCommandResult<T>);
    },
  };
  return {
    requests,
    dispatcher,
    setOutcome(next: BoardCommandResult<unknown>): void { outcome = next; },
  };
}

/** Read the per-launch session value the shell issues (cookie = CSRF meta). */
async function launchValue(info: WebHostInfo): Promise<string> {
  const res = await fetch(`${info.origin}/`);
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie') ?? '';
  const match = cookie.match(new RegExp(`${sessionCookieName(info)}=([^;]+)`));
  assert.ok(match, `expected a ${sessionCookieName(info)} cookie in: ${cookie}`);
  return match[1];
}

/** A valid-credential POST to the command route; `mutate` forgeries a header. */
async function postCommand(
  info: WebHostInfo,
  value: string,
  body: unknown,
  mutate?: (headers: Record<string, string>) => void,
): Promise<Response> {
  const headers: Record<string, string> = {
    origin: info.origin,
    cookie: `${sessionCookieName(info)}=${value}`,
    'x-px-csrf': value,
    'content-type': 'application/json',
  };
  mutate?.(headers);
  const command = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown> : null;
  const payload = command && typeof command.kind === 'string' && isWorkflowCommand(command.kind)
    && !Object.prototype.hasOwnProperty.call(command, 'requestKey')
    ? { ...command, requestKey: crypto.randomUUID() } : body;
  return fetch(`${info.origin}${WEB_COMMANDS_PATH}`, {
    method: 'POST',
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
    headers,
  });
}

interface SseFrame { id: number; event: string; data: Record<string, unknown> }

/** A raw-socket EventSource: reads frames as they arrive, before the response ends. */
function openSse(info: WebHostInfo) {
  const frames: SseFrame[] = [];
  let headerText = '';
  let body = '';
  let headersDone = false;
  const waiters: (() => void)[] = [];
  let signalReady = (): void => {};
  const ready = new Promise<void>(resolve => { signalReady = resolve; });
  const socket = net.connect(info.port, '127.0.0.1', () => {
    socket.write([
      `GET /api/events HTTP/1.1`,
      `Host: 127.0.0.1:${info.port}`,
      'Accept: text/event-stream',
      '',
      '',
    ].join('\r\n'));
  });
  socket.on('data', chunk => {
    body += String(chunk);
    if (!headersDone) {
      const split = body.indexOf('\r\n\r\n');
      if (split < 0) { return; }
      headerText = body.slice(0, split);
      body = body.slice(split + 4);
      headersDone = true;
      signalReady();
    }
    let boundary = body.indexOf('\n\n');
    while (boundary >= 0) {
      const block = body.slice(0, boundary);
      body = body.slice(boundary + 2);
      const fields = new Map(block.split('\n').map(line => {
        const at = line.indexOf(': ');
        return [line.slice(0, at), line.slice(at + 2)] as const;
      }));
      frames.push({
        id: Number(fields.get('id')),
        event: fields.get('event') ?? '',
        data: JSON.parse(fields.get('data') ?? '{}') as Record<string, unknown>,
      });
      boundary = body.indexOf('\n\n');
    }
    while (waiters.length > 0) { waiters.pop()?.(); }
  });
  return {
    frames,
    ready,
    async waitFor(count: number): Promise<void> {
      while (frames.length < count) { await new Promise<void>(resolve => waiters.push(resolve)); }
    },
    async close(): Promise<void> {
      socket.destroy();
      await new Promise(resolve => socket.once('close', resolve));
      for (let i = 0; i < 8; i += 1) { await new Promise(resolve => setImmediate(resolve)); }
    },
  };
}

test('web mutation: an enabled action dispatches exactly once with a host-generated operation ID and a matching SSE progress event', async () => {
  // The spy is created once the host exists so its emit is the host's SSE
  // sink, exactly where the production controller's progressPort lands.
  let spy: { value: ReturnType<typeof makeDispatcherSpy> | null } = { value: null };
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => (spy.value === null ? null : spy.value.dispatcher),
  }, async (info, host) => {
    spy.value = makeDispatcherSpy((event) => host.progress(event));
    const value = await launchValue(info);
    const client = openSse(info);
    await client.ready;
    const res = await postCommand(info, value, {
      missionId: 'task-2433',
      kind: 'review:submit',
      missionStatusAtRequest: 'active',
      requestKey: 'review-delivery',
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    const validation = validateWebCommandResult(JSON.parse(bodyText));
    assert.ok(validation.ok, `result rejected: ${bodyText}`);
    assert.equal(validation.value.status, 'completed');
    assert.equal(validation.value.error, null);

    assert.equal(spy.value.requests.length, 1, 'exactly one dispatch');
    const dispatched = spy.value.requests[0];
    assert.ok(dispatched, 'the dispatch must have been recorded');
    assert.ok(dispatched.operationId.length > 0, 'the host must generate a non-empty operation ID');
    assert.match(dispatched.operationId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
      'the operation ID must be a fresh UUID');
    assert.notEqual(dispatched.operationId, 'client-supplied-operation-id',
      'a client candidate can never become the operation ID');
    assert.deepEqual([...dispatched.capabilities], ['review:submit'],
      'the capability set is exactly the requested kind');
    assert.equal(dispatched.missionId, 'task-2433');
    assert.equal(dispatched.missionStatusAtRequest, 'active');
    assert.equal(dispatched.agent, undefined, "review preparation does not select an agent");
    assert.equal(dispatched.payload, undefined, 'review derives evidence through its owning workflow');

    // The controller's progress sink is the host's SSE sink: the dispatched
    // operation ID reaches the stream, not a second identity.
    await client.waitFor(1);
    const frame = client.frames[0];
    assert.ok(frame, 'one progress event must arrive on the SSE stream');
    assert.equal(frame.event, 'progress');
    assert.equal(frame.data.operationId, dispatched.operationId,
      'the SSE progress event carries the dispatched operation ID');
    const progressValidation = validateWebProgressEvent(frame.data);
    assert.ok(progressValidation.ok, `progress frame rejected: ${JSON.stringify(progressValidation)}`);
    assert.equal(client.frames.length, 1, 'exactly one progress event for the one dispatch');
    await client.close();
  });
});

test('web mutation: command refresh starts after an in-flight detection build (PX-0058.04)', async () => {
  let stopped = false;
  let builds = 0;
  const releases: Array<() => void> = [];
  let scheduled: (() => void) | null = null;
  const dispatcher: BoardCommandDispatcher = {
    canExecute: () => true,
    dispatch: async <T = unknown>(): Promise<BoardCommandResult<T>> => {
      stopped = true;
      return completed({ stopped: true }) as BoardCommandResult<T>;
    },
  };
  const waitForBuild = async (count: number) => {
    for (let turn = 0; turn < 100 && builds < count; turn += 1) {
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(builds, count, `projection build ${count} must start`);
  };
  await withHost({
    commandDispatcher: () => dispatcher,
    buildProjection: async () => {
      const observedStopped = stopped;
      builds += 1;
      if (builds > 1) { await new Promise<void>(resolve => { releases.push(resolve); }); }
      return makeProjection({ active: [makeCard({ id: fixtureMissionId('task-2433') as MissionId,
        title: observedStopped ? 'stopped after command' : 'running before command' })] });
    },
    subscription: {
      intervalMs: 1,
      setTimer: (callback) => { scheduled = callback; return callback; },
      clearTimer: (handle) => { if (scheduled === handle) { scheduled = null; } },
    },
  }, async (info) => {
    const initial = await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`);
    assert.equal(initial.status, 200);
    const value = await launchValue(info);
    const client = openSse(info);
    try {
      await client.ready;
      assert.ok(scheduled, 'the detection tick is scheduled');
      scheduled();
      await waitForBuild(2);

      const commandResponse = postCommand(info, value, {
        missionId: 'task-2433',
        kind: 'workflow:stop',
        missionStatusAtRequest: 'active',
      });
      for (let turn = 0; turn < 100 && !stopped; turn += 1) { await new Promise(resolve => setImmediate(resolve)); }
      assert.equal(stopped, true, 'the command effect lands while the older detection build is in flight');

      releases.shift()?.();
      await waitForBuild(3);
      releases.shift()?.();
      const command = await commandResponse;
      assert.equal(command.status, 200);
      await client.waitFor(1);
      assert.deepEqual(client.frames.map(frame => frame.event), ['invalidate'],
        'the shared source publishes one invalidation for the changed post-command projection');

      const refreshed = await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`);
      const validation = validateWebBoardSnapshot(await refreshed.json());
      assert.ok(validation.ok);
      const card = validation.value.stages.flatMap(stage => stage.cards).find(candidate => candidate.id === 'task-2433');
      assert.equal(card?.title, 'stopped after command',
        'the retained projection is built after the command rather than reusing the pre-command detection result');
    } finally {
      await client.close();
    }
  });
});

test('web mutation: every production-shaped synchronous command refreshes the retained projection before reply (PX-0058.04)', async () => {
  const commands = [
    ['active:execute', 'active'],
    ['review:submit', 'review'],
    ['integrate:merge', 'integrate'],
    ['draft:create', 'draft'],
    ['mission:cancel', 'cancel'],
  ] as const;
  const completedKinds = new Set<string>();
  let builds = 0;
  const dispatcher: BoardCommandDispatcher = {
    canExecute: () => true,
    dispatch: async <T = unknown>(request: BoardCommandRequest): Promise<BoardCommandResult<T>> => {
      completedKinds.add(request.kind);
      return completed({ kind: request.kind }) as BoardCommandResult<T>;
    },
  };
  await withHost({
    commandDispatcher: () => dispatcher,
    buildProjection: async () => {
      builds += 1;
      return makeProjection({ active: commands.map(([kind, command], index) => makeCard({
        id: fixtureMissionId(`task-command-${index}`) as MissionId,
        title: completedKinds.has(kind) ? `completed ${kind}` : `pending ${kind}`,
        commands: [{ command, enabled: true, reason: null }],
      })) });
    },
  }, async info => {
    const initial = await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`);
    assert.equal(initial.status, 200);
    const value = await launchValue(info);
    for (const [kind, _command, index] of commands.map((entry, index) => [...entry, index] as const)) {
      const before = builds;
      const response = await postCommand(info, value, {
        missionId: `task-command-${index}`,
        kind,
        missionStatusAtRequest: 'active',
        requestKey: `request-${index}`,
      });
      assert.equal(response.status, 200, kind);
      assert.equal(builds, before + 1, `${kind} uses one post-command refresh and no separate command build`);
      const refreshed = await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`);
      const validation = validateWebBoardSnapshot(await refreshed.json());
      assert.ok(validation.ok);
      const card = validation.value.stages.flatMap(stage => stage.cards)
        .find(candidate => candidate.id === `task-command-${index}`);
      assert.equal(card?.title, `completed ${kind}`, `${kind} reply waits until the retained projection carries its effect`);
      assert.equal(validation.value.freshness.state, 'fresh');
      assert.equal(builds, before + 1, 'the browser read reuses the completed refresh');
    }
  });
});

test('web mutation: an explicitly stale retained projection rejects command gates with 503 and zero dispatch (PX-0058.04)', async () => {
  const spy = makeDispatcherSpy();
  const timers = manualTimers();
  let failRefresh = false;
  let builds = 0;
  await withHost({
    commandDispatcher: () => spy.dispatcher,
    buildProjection: async () => {
      builds += 1;
      if (failRefresh) { throw new Error('simulated projection failure'); }
      return makeProjection({ active: [commandCard([
        { command: 'active', enabled: true, reason: null },
        { command: 'review', enabled: true, reason: null },
      ])] });
    },
    subscription: timers.options,
  }, async info => {
    const initial = await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`);
    assert.equal(initial.status, 200);
    assert.equal(builds, 1);
    const value = await launchValue(info);

    failRefresh = true;
    await timers.tick();
    assert.equal(builds, 2, 'the detector attempted the failed refresh');
    const stale = validateWebBoardSnapshot(await (await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`)).json());
    assert.ok(stale.ok);
    assert.equal(stale.value.freshness.state, 'stale');
    assert.equal(stale.value.freshness.reason, 'simulated projection failure');

    const commands = [
      { missionId: 'task-2433', kind: 'active:execute', missionStatusAtRequest: 'active', agent: 'codex' },
      { missionId: 'task-2433', kind: 'review:submit', missionStatusAtRequest: 'active', requestKey: 'review-delivery' },
      { missionId: 'task-2433', kind: 'workflow:stop', missionStatusAtRequest: 'active' },
    ] as const;
    for (const command of commands) {
      const response = await postCommand(info, value, command);
      assert.equal(response.status, 503, command.kind);
      const result = validateWebCommandResult(await response.json());
      assert.ok(result.ok, `${command.kind}: rejection must be a command-result body`);
      assert.equal(result.value.error?.kind, 'unavailable');
      assert.match(result.value.error?.message ?? '', /simulated projection failure/);
    }
    assert.equal(spy.requests.length, 0, 'neither stale command gate may dispatch');
    assert.equal(builds, 2, 'command gating reads the retained stale state without creating another authority');
  });
});

test('NEL HTTP requests are refused before projection or statistics writes in every lane (TASK-2822)', async () => {
  const spy = makeDispatcherSpy();
  let projections = 0;
  await withHost({
    buildProjection: async () => { projections++; return makeProjection({ active: [commandCard()] }); },
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const baselineReads = projections;
    for (const status of ['backlog', 'refined', 'active', 'review', 'integration', 'done']) {
      const res = await postCommand(info, value, { missionId: 'task-2433', kind: 'nel:record',
        missionStatusAtRequest: status, payload: { netEngineeringLines: 999, capturedAt: '2026-11-01T00:00:00Z' } });
      assert.equal(res.status, 400);
      const result = validateWebCommandResult(await res.json());
      assert.equal(result.ok && result.value.error?.kind, 'validation');
    }
    assert.equal(spy.requests.length, 0, 'no NEL mutation can reach the controller');
    assert.equal(projections, baselineReads, 'invalid mutations do not reach the board');
  });
});

test('web mutation: a malformed JSON body is 400 with a command-result body and zero dispatch', async () => {
  const spy = makeDispatcherSpy();
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, 'not-json');
    assert.equal(res.status, 400);
    const bodyText = await res.text();
    const validation = validateWebCommandResult(JSON.parse(bodyText));
    assert.ok(validation.ok, `result rejected: ${bodyText}`);
    assert.equal(validation.value.status, 'rejected');
    assert.equal(validation.value.error?.kind, 'validation');
    assert.equal(spy.requests.length, 0, 'a schema violation must dispatch nothing');
  });
});

test('web mutation: an unknown top-level field is 400 with zero dispatch', async () => {
  const spy = makeDispatcherSpy();
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, {
      missionId: 'task-2433',
      kind: 'active:execute',
      missionStatusAtRequest: 'active',
      operationId: 'client-op',
      capabilities: ['active:execute'],
      unsupportedField: 'custom',
    });
    assert.equal(res.status, 400);
    const bodyText = await res.text();
    const validation = validateWebCommandResult(JSON.parse(bodyText));
    assert.ok(validation.ok, `result rejected: ${bodyText}`);
    assert.equal(validation.value.error?.kind, 'validation');
    assert.ok(['operationId', 'capabilities', 'unsupportedField'].every(key => bodyText.includes(key)),
      'the rejection must name the unknown keys');
    assert.equal(spy.requests.length, 0, 'a schema violation must dispatch nothing');
  });
});

test('web mutation: a kind that is not card-advertised is 400 with zero dispatch', async () => {
  const spy = makeDispatcherSpy();
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    for (const kind of ['mission:intake', 'checkpoint:record', 'approve:review', 'review:act-on-findings', 'board:nuke']) {
      const res = await postCommand(info, value, {
        missionId: 'task-2433',
        kind,
        missionStatusAtRequest: 'active',
      });
      assert.equal(res.status, 400, `${kind} must be rejected`);
      const validation = validateWebCommandResult(await res.json());
      assert.ok(validation.ok, `${kind}: the rejection must be a command-result body`);
      assert.equal(validation.value.error?.kind, 'validation');
    }
    assert.equal(spy.requests.length, 0, 'an unsupported kind must dispatch nothing');
  });
});

test('web mutation: rejects an action not currently enabled for the mission with 409 and zero dispatch', async () => {
  const spy = makeDispatcherSpy();
  const card = commandCard([{ command: 'review', enabled: false, reason: "mission is not in a review preparation lane" }]);
  await withHost({
    buildProjection: async () => makeProjection({ active: [card] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, {
      missionId: 'task-2433',
      kind: 'review:submit',
      missionStatusAtRequest: 'active',
      requestKey: 'review-delivery',
    });
    assert.equal(res.status, 409);
    const bodyText = await res.text();
    const validation = validateWebCommandResult(JSON.parse(bodyText));
    assert.ok(validation.ok, `result rejected: ${bodyText}`);
    assert.equal(validation.value.status, 'failed');
    assert.equal(validation.value.error?.kind, 'conflict');
    assert.match(validation.value.error?.message ?? '', /not in a review preparation lane/);
    assert.equal(spy.requests.length, 0, 'a non-enabled action must dispatch nothing');
  });
});

test('web mutation: rejects an unavailable capability with 409 even when the domain availability is enabled', async () => {
  const spy = makeDispatcherSpy();
  spy.dispatcher.canExecute = () => false;
  const card = commandCard([{ command: 'review', enabled: true, reason: null }]);
  await withHost({
    buildProjection: async () => makeProjection({ active: [card] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, {
      missionId: 'task-2433',
      kind: 'review:submit',
      missionStatusAtRequest: 'active',
    });
    assert.equal(res.status, 409, 'unavailable outranks domain eligibility');
    const validation = validateWebCommandResult(await res.json());
    assert.ok(validation.ok, 'the rejection must be a command-result body');
    assert.equal(validation.value.error?.kind, 'conflict');
    assert.equal(spy.requests.length, 0, 'an unavailable capability must dispatch nothing');
  });
});

test('web mutation: rejects a mission absent from the projection with 409 and zero dispatch', async () => {
  const spy = makeDispatcherSpy();
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, {
      missionId: 'task-9999',
      kind: 'active:execute',
      missionStatusAtRequest: 'active',
    });
    assert.equal(res.status, 409);
    const validation = validateWebCommandResult(await res.json());
    assert.ok(validation.ok, 'the rejection must be a command-result body');
    assert.equal(validation.value.error?.kind, 'conflict');
    assert.match(validation.value.error?.message ?? '', /not on the board/);
    assert.equal(spy.requests.length, 0, 'an absent mission must dispatch nothing');
  });
});

test('web mutation: a stale status after the snapshot is a wire conflict with exactly one attempt', async () => {
  const spy = makeDispatcherSpy();
  // The controller's authoritative stale guard (TASK-2425) produced this
  // outcome; the wire must carry it verbatim and never retry.
  spy.setOutcome(staleConflict('active', 'review'));
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, {
      missionId: 'task-2433',
      kind: 'review:submit',
      missionStatusAtRequest: 'active',
      requestKey: 'review-delivery',
    });
    assert.equal(res.status, 200, 'a dispatched outcome answers 200; the wire status carries the meaning');
    const validation = validateWebCommandResult(await res.json());
    assert.ok(validation.ok, 'the conflict must be a command-result body');
    assert.equal(validation.value.status, 'failed');
    assert.equal(validation.value.error?.kind, 'conflict');
    assert.match(validation.value.error?.message ?? '', /expected active/);
    assert.match(validation.value.error?.message ?? '', /got review/);
    assert.equal(spy.requests.length, 1, 'no server-side retry, no auto-re-dispatch');
  });
});

test('web mutation: a wrong Origin, session, or CSRF is 403 with a command-result body and zero dispatch', async () => {
  const spy = makeDispatcherSpy();
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const body = {
      missionId: 'task-2433',
      kind: 'active:execute',
      missionStatusAtRequest: 'active',
    };
    const forgeries: { name: string; mutate: (headers: Record<string, string>) => void }[] = [
      { name: 'absent origin', mutate: (h) => { delete h.origin; } },
      { name: 'wrong origin', mutate: (h) => { h.origin = 'http://evil.example'; } },
      { name: 'absent session', mutate: (h) => { delete h.cookie; } },
      { name: 'wrong session', mutate: (h) => { h.cookie = `${sessionCookieName(info)}=forged-0123456789abcdef`; } },
      { name: 'absent csrf', mutate: (h) => { delete h['x-px-csrf']; } },
      { name: 'wrong csrf', mutate: (h) => { h['x-px-csrf'] = 'forged-0123456789abcdef'; } },
    ];
    for (const { name, mutate } of forgeries) {
      const res = await postCommand(info, value, body, mutate);
      assert.equal(res.status, 403, `${name} must be rejected`);
      const validation = validateWebCommandResult(await res.json());
      assert.ok(validation.ok, `${name}: the rejection must be a command-result body`);
      assert.equal(validation.value.status, 'rejected');
      assert.equal(validation.value.error?.kind, 'capability');
    }
    assert.equal(spy.requests.length, 0, 'a security rejection must dispatch nothing');
  });
});

test('web mutation: an effect failure never sends a stack trace or filesystem path', async () => {
  const spy = makeDispatcherSpy();
  const effectError = new Error("review preparation effect failed");
  effectError.stack = "Error: review preparation effect failed\n    at recordNel (/abs/path/fixture.js:12:34)";
  // The controller converts a thrown effect into its message only; the stack
  // and the path live on the Error object, which never crosses the wire.
  spy.setOutcome(failure('execution', effectError.message));
  await withHost({
    buildProjection: async () => makeProjection({ active: [commandCard()] }),
    commandDispatcher: () => spy.dispatcher,
  }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, {
      missionId: 'task-2433',
      kind: 'review:submit',
      missionStatusAtRequest: 'active',
      requestKey: 'review-delivery',
    });
    assert.equal(res.status, 200);
    const bodyText = await res.text();
    const validation = validateWebCommandResult(JSON.parse(bodyText));
    assert.ok(validation.ok, `result rejected: ${bodyText}`);
    assert.equal(validation.value.status, 'failed');
    assert.equal(validation.value.error?.kind, 'execution');
    assert.equal(validation.value.error?.message, "review preparation effect failed");
    assert.doesNotMatch(bodyText, /\/abs\/path\/fixture\.js/, 'the body must not contain the filesystem path');
    assert.doesNotMatch(bodyText, /at recordNel/, 'the body must not contain the stack trace');
    assert.equal(spy.requests.length, 1);
  });
});

test('web mutation: the 405 catch-all and the read routes are unchanged around the new path', async () => {
  await withHost({ buildProjection: async () => makeProjection({ active: [commandCard()] }) }, async info => {
    const value = await launchValue(info);
    const headers = {
      origin: info.origin,
      cookie: `${sessionCookieName(info)}=${value}`,
      'x-px-csrf': value,
      'content-type': 'application/json',
    } satisfies HeadersInit;
    for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS'] as const) {
      const res = await fetch(`${info.origin}${WEB_COMMANDS_PATH}`, { method, body: '{}', headers });
      assert.equal(res.status, 405, `${method} on the command path must be 405`);
      assert.equal(res.headers.get('allow'), 'GET, HEAD');
    }
    const otherPost = await fetch(`${info.origin}/api/other`, { method: 'POST', body: '{}', headers });
    assert.equal(otherPost.status, 405, 'a POST to any other path must be 405');
    assert.equal(otherPost.headers.get('allow'), 'GET, HEAD');
    const getCommand = await fetch(`${info.origin}${WEB_COMMANDS_PATH}`);
    assert.equal(getCommand.status, 404, 'GET on the command path is not an asset and stays 404');
    const snapshot = await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`);
    assert.equal(snapshot.status, 200, 'the read-only snapshot route is unchanged');
  });
});

test('web mutation: a read-only host without a dispatcher answers 503 and dispatches nothing', async () => {
  await withHost({ buildProjection: async () => makeProjection({ active: [commandCard()] }) }, async info => {
    const value = await launchValue(info);
    const res = await postCommand(info, value, {
      missionId: 'task-2433',
      kind: 'active:execute',
      missionStatusAtRequest: 'active',
    });
    assert.equal(res.status, 503, 'without a dispatcher the host stays read-only');
    const validation = validateWebCommandResult(await res.json());
    assert.ok(validation.ok, 'the rejection must be a command-result body');
    assert.equal(validation.value.error?.kind, 'unavailable');
  });
});

function createBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'mission:create' as const,
    requestKey: 'form-1',
    title: 'Capture the idea',
    labels: ['ux'],
    successCriteria: ['It works'],
    dependencies: ['task-2433'],
    ...overrides,
  };
}

test('web mutation: Create new mission acknowledges durable intake and replay before a held board refresh (PX-0089, TASK-2693)', async () => {
  const directory = mkdtemp('px-web-create-');
  const pathToDb = path.join(directory, 'operator.db');
  const db = new SqliteDatabaseAdapter();
  const reader = new SqliteDatabaseAdapter();
  const release = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const repository = repositoryId('repository');
  const missionId = fixtureMissionId('px-0001');
  const dependency = fixtureMissionId('task-2433');
  const timers = manualTimers();
  try {
    await db.open({ path: pathToDb });
    await new SqliteMigrationRunner(db).applyPending(loadDefaultMigrations());
    await reader.open({ path: pathToDb });
    const stored = new SqliteMissionStore(reader);
    const store = new SqliteMissionStore(db);
    await new MissionIntakeService(store).execute({
      operationId: 'seed', missionId: dependency, repositoryId: repository,
      title: 'Unfinished dependency', capabilities: new Set(['mission:intake']),
    });
    let allocations = 0;
    const creation = () => new MissionCreationService(new MissionIntakeService(store),
      { loadAllMissions: () => store.loadByRepository(repository) },
      { allocate: () => { allocations++; return missionId; } }, repository, store);
    const dispatch = () => new BoardCommandController(makeExecutePorts().ports, undefined, { creation: creation() });
    let controller = dispatch();
    const requests: BoardCommandRequest[] = [];
    let builds = 0;
    await withHost({
      subscription: timers.options,
      buildProjection: async () => {
        const build = ++builds;
        const row = await stored.load(missionId);
        if (build === 2) { held.resolve(); await release.promise; }
        return makeProjection(row.kind === 'found'
          ? { backlog: [makeCard({ id: row.mission.id, title: row.mission.title, lane: 'backlog', status: 'backlog' })] } : {});
      },
      commandDispatcher: () => ({
        canExecute: kind => controller.canExecute(kind),
        dispatch: request => { requests.push(request); return controller.dispatch(request); },
      }),
    }, async info => {
      const readBacklog = async () => {
        const snapshot = validateWebBoardSnapshot(await (await fetch(`${info.origin}${WEB_SNAPSHOT_PATH}`)).json());
        assert.ok(snapshot.ok);
        return snapshot.value.stages.find(stage => stage.lane === 'backlog')?.cards ?? [];
      };
      const launch = await launchValue(info);
      assert.deepEqual(await readBacklog(), [], 'the card is absent before intake');
      const client = openSse(info);
      const deadline = Promise.withResolvers<never>();
      const timeout = setTimeout(() => deadline.reject(new Error('Create acknowledgement or publication blocked')), 800);
      try {
        await Promise.race([client.ready, deadline.promise]);
        await timers.tick();
        await Promise.race([held.promise, deadline.promise]);
        const body = createBody({ description: 'Why', context: 'Because' });
        const submit = async () => {
          const response = await Promise.race([postCommand(info, launch, body), deadline.promise]);
          assert.equal(response.status, 200);
          const validation = validateWebCommandResult(await response.json());
          assert.ok(validation.ok);
          assert.equal(validation.value.status, 'completed');
          assert.deepEqual(validation.value.value, { missionId });
        };
        await submit();
        assert.equal(requests.length, 1);
        const [request] = requests;
        assert.equal(request.kind, 'mission:create');
        assert.match(request.operationId, /^[0-9a-f-]{36}$/);
        assert.deepEqual([...request.capabilities], ['mission:intake']);
        assert.deepEqual(request.payload, body);
        // Use a fresh creation service so replay resolves its key from durable intake evidence.
        controller = dispatch();
        await submit();
        assert.equal(allocations, 1);
        assert.deepEqual((await stored.loadByRepository(repository)).filter(mission => mission.id !== dependency)
          .map(mission => [mission.id, mission.status]), [[missionId, 'backlog']]);
        assert.equal(builds, 2, 'both acknowledgements arrived with the pre-create refresh still held');
        assert.deepEqual(await readBacklog(), []);
        release.resolve();
        await Promise.race([client.waitFor(1), deadline.promise]);
        assert.equal(client.frames[0].event, 'invalidate');
        assert.deepEqual((await readBacklog()).map(card => card.id), [missionId]);
        assert.equal(builds, 3, 'one shared post-commit refresh publishes the committed card');
      } finally {
        clearTimeout(timeout);
        release.resolve();
        await client.close();
      }
    });
  } finally {
    await reader.close();
    await db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('web mutation: Create new mission keeps the Origin, session and CSRF boundary (TASK-2693)', async () => {
  const spy = makeDispatcherSpy();
  await withHost({ buildProjection: async () => makeProjection({}), commandDispatcher: () => spy.dispatcher }, async info => {
    const value = await launchValue(info);
    for (const mutate of [
      (h: Record<string, string>) => { delete h.origin; },
      (h: Record<string, string>) => { h.origin = 'http://evil.example'; },
      (h: Record<string, string>) => { delete h.cookie; },
      (h: Record<string, string>) => { h['x-px-csrf'] = 'forged-0123456789abcdef'; },
    ]) {
      assert.equal((await postCommand(info, value, createBody(), mutate)).status, 403);
    }
    assert.equal(spy.requests.length, 0);
  });
});

test('web mutation: Create new mission rejects forged fields with 400 and zero dispatch (TASK-2693)', async () => {
  const spy = makeDispatcherSpy();
  await withHost({ buildProjection: async () => makeProjection({}), commandDispatcher: () => spy.dispatcher }, async info => {
    const value = await launchValue(info);
    const forged = [
      createBody({ missionId: 'task-1' }),
      createBody({ repositoryId: 'other' }),
      createBody({ status: 'active' }),
      createBody({ title: 7 }),
      createBody({ dependencies: 'task-1' }),
      createBody({ labels: [1] }),
      createBody({ requestKey: '' }),
      createBody({ description: null }),
    ];
    for (const body of forged) {
      const res = await postCommand(info, value, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      const validation = validateWebCommandResult(await res.json());
      assert.ok(validation.ok);
      assert.equal(validation.value.error?.kind, 'validation');
    }
    assert.equal(spy.requests.length, 0);
  });
});

test('web mutation: Create new mission surfaces a dispatcher failure as a safe envelope (TASK-2693)', async () => {
  const spy = makeDispatcherSpy();
  spy.setOutcome(failure('validation', 'Title is required.'));
  await withHost({ buildProjection: async () => makeProjection({}), commandDispatcher: () => spy.dispatcher }, async info => {
    const res = await postCommand(info, await launchValue(info), createBody({ title: '   ' }));
    const validation = validateWebCommandResult(await res.json());
    assert.ok(validation.ok);
    assert.equal(validation.value.status, 'failed');
    assert.equal(validation.value.error?.message, 'Title is required.');
  });
});

test('web mutation: Create new mission on a read-only host answers 503 (TASK-2693)', async () => {
  await withHost({ buildProjection: async () => makeProjection({}) }, async info => {
    assert.equal((await postCommand(info, await launchValue(info), createBody())).status, 503);
  });
});

test('web mutation: edit read and replacement dispatch host capability and version, refusing untyped lifecycle fields (TASK-2702)', async () => {
  const spy = makeDispatcherSpy();
  await withHost({ commandDispatcher: () => spy.dispatcher }, async info => {
    const launch = await launchValue(info);
    const body = { kind: 'mission:edit', missionId: 'supplied-id-1', expectedVersion: 3, title: 'Revised', description: '', context: '', labels: [], successCriteria: ['edited', 'new'], successCriterionIds: ['sc-1', null], dependencies: [] };
    for (const request of [{ kind: 'mission:edit-read', missionId: 'supplied-id-1' }, body]) {
      const response = await postCommand(info, launch, request);
      assert.equal(response.status, 200);
    }
    assert.equal(spy.requests.length, 2);
    assert.deepEqual([...spy.requests[1].capabilities], ['mission:context']);
    assert.equal(spy.requests[1].missionId, 'supplied-id-1');
    assert.deepEqual((spy.requests[1].payload as { successCriterionIds: unknown }).successCriterionIds, ['sc-1', null]);
    assert.equal((spy.requests[1].payload as { expectedVersion: number }).expectedVersion, 3);
    assert.equal((await postCommand(info, launch, { ...body, status: 'done' })).status, 400);
    assert.equal(spy.requests.length, 2);
  });
});
