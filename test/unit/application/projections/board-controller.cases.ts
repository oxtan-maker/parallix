import { fixtureMission } from '../../../fixtures/mission-builders.js';
import type { MissionEditService } from '../../../../src/application/mission-edit-service.js';
import { missionVersion as fixtureVersion } from '../../../../src/application/domain-ports.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const _require = createRequire(import.meta.url);

import { BoardCommandController } from '../../../../src/application/controller/board-controller.js';
import { MissionNelService } from '../../../../src/application/mission-nel-service.js';
import { makeExecutePorts } from '../../../fixtures/execute-mission-ports.js';
import type { BoardCommandRequest } from '../../../../src/application/controller/board-command.js';
import {
  INTEGRATED_CAPABILITIES,
  UNAVAILABLE_CAPABILITIES,
  isIntegratedCapability,
  unavailableReason,
} from '../../../../src/application/controller/board-command.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRequest(overrides: Partial<BoardCommandRequest> = {}): BoardCommandRequest {
  return {
    operationId: 'op-1',
    actor: 'board',
    kind: 'active:execute' as const,
    missionId: 'task-0001',
    missionStatusAtRequest: 'refined',
    agent: 'codex',
    capabilities: new Set(['active:execute']),
    cancellation: { requested: false },
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// SC4: Guarded command controller exposes active:execute, rejects others
// ---------------------------------------------------------------------------

test('controller dispatches active:execute through ExecuteMissionService', async () => {
  const { ports, calls } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest());
  assert.equal(result.status, 'completed');
  assert.deepEqual(calls, ['synchronize', 'validate:task-0001', 'launch:task-0001:codex', 'record:task-0001:codex', 'synchronize', "review-preparation:task-0001:codex"]);
});

test('controller honors attached CLI launches while defaulting board launches to detached', async () => {
  const launchRequests: Array<{ detached?: boolean }> = [];
  const { ports } = makeExecutePorts({
    agentExecution: {
      async prepare() { return { prompt: 'execute prompt', agentConfig: {} }; },
      async launch(request: { detached?: boolean }) {
        launchRequests.push(request);
        return { agent: 'codex', rebaseDeferred: false, errored: false, errorMessage: null, exitStatus: 0, detail: null };
      },
    },
  });
  const controller = new BoardCommandController(ports);

  await controller.dispatch(makeRequest({ detached: false }));
  // Each launch is independent: the first has already entered review.
  const second = makeExecutePorts({ agentExecution: ports.agentExecution });
  await new BoardCommandController(second.ports).dispatch(makeRequest());

  assert.deepEqual(launchRequests.map(request => request.detached), [false, true]);
});

test('controller rejects draft:create with the typed unavailable capability when unwired', async () => {
  const { ports } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({ kind: 'draft:create' }));
  assert.equal(result.status, 'rejected');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'capability');
  assert.ok(result.error.message.includes('draft:create'));
  assert.ok(result.error.message.includes('Mission authority'));
});

// checkpoint:record became an integrated capability in TASK-2322.05. A host
// without a Mission authority still gets a typed rejection rather than a
// filesystem or SQL path, and a payload-less request is a validation rejection.
test('controller rejects checkpoint:record without a payload', async () => {
  const { ports } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({ kind: 'checkpoint:record' }));
  assert.equal(result.status, 'rejected');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'validation');
});

test('controller rejects review:submit with capability kind', async () => {
  const { ports } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({ kind: 'review:submit' }));
  assert.equal(result.status, 'rejected');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'capability');
});

test('controller rejects review:act-on-findings with capability kind', async () => {
  const { ports } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({ kind: 'review:act-on-findings' }));
  assert.equal(result.status, 'rejected');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'capability');
});

test('controller rejects approve:review with capability kind', async () => {
  const { ports } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({ kind: 'approve:review' }));
  assert.equal(result.status, 'rejected');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'capability');
});

test('controller rejects integrate:merge with capability kind', async () => {
  const { ports } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({ kind: 'integrate:merge' }));
  assert.equal(result.status, 'rejected');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'capability');
});

test('controller hands off and starts review from mission identity alone', async () => {
  const { ports } = makeExecutePorts();
  const calls: string[] = [];
  const work: string[] = [];
  const controller = new BoardCommandController(ports, undefined, {
    reviewPreparationWorkflow: { async executeForSlug(slug: string) { calls.push(slug); } },
  }, {
    async running(publication) { work.push(`running:${publication.phase}`); },
    async ended(publication) { work.push(`ended:${publication.phase}`); },
    async blocked() { work.push('blocked'); },
  }, {
    async load() { return { kind: 'found', mission: fixtureMission('task-0001', { status: 'active' }), version: fixtureVersion(1) }; },
  });

  const result = await controller.dispatch(makeRequest({
    kind: 'review:submit',
    missionStatusAtRequest: 'active',
    capabilities: new Set(['review:submit']),
  }));

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.value, { slug: 'task-0001' });
  assert.deepEqual(calls, ['task-0001']);
  assert.deepEqual(work, ["running:review", "ended:review"]);
});

// ---------------------------------------------------------------------------
// SC6: Progress events with stable operationId, cancellation
// ---------------------------------------------------------------------------

test('progress events carry stable operationId', async () => {
  const { ports } = makeExecutePorts();
  const events: unknown[] = [];
  const controller = new BoardCommandController(ports, (event) => events.push(event));
  await controller.dispatch(makeRequest({ operationId: 'stable-op-id' }));
  assert.ok(events.length > 0);
  for (const event of events as Array<{ operationId: string }>) {
    assert.equal(event.operationId, 'stable-op-id');
  }
});

test('progress events have monotonically increasing sequence numbers', async () => {
  const { ports } = makeExecutePorts();
  const events: unknown[] = [];
  const controller = new BoardCommandController(ports, (event) => events.push(event));
  await controller.dispatch(makeRequest());
  const sequences = (events as Array<{ sequence: number }>).map((e) => e.sequence);
  for (let i = 1; i < sequences.length; i++) {
    assert.ok(sequences[i] > sequences[i - 1], `sequence ${i} not increasing: ${sequences}`);
  }
});

test('cancellation before launch returns cancelled outcome', async () => {
  const { ports, calls } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({
    cancellation: { requested: true },
  }));
  assert.equal(result.status, 'cancelled');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'cancelled');
  assert.deepEqual(calls, []);
});

test('controller passes cancellation to ExecuteMissionService for post-boundary cancellation', async () => {
  const cancellation: { requested: boolean } = { requested: false };
  const { ports } = makeExecutePorts({
    telemetry: {
      async recordLaunchTelemetry() { cancellation.requested = true; },
    },
  });
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({
    cancellation,
  }));
  assert.equal(result.status, 'cancelled');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'cancelled');
  assert.ok(result.durableEvidence.length >= 2);
});

// ---------------------------------------------------------------------------
// SC7: Stale command rejection
// ---------------------------------------------------------------------------

test('authoritative status rejects stale command with conflict kind', async () => {
  const { ports } = makeExecutePorts();
  const controller = new BoardCommandController(ports, undefined, {}, undefined, {
    async load() { return { kind: 'found', mission: fixtureMission('task-0001', { status: 'active' }), version: fixtureVersion(1) }; },
  });
  const result = await controller.dispatch(makeRequest({ missionStatusAtRequest: 'refined' }));
  assert.equal(result.status, 'failed');
  assert.ok(result.error != null);
  assert.equal(result.error.kind, 'conflict');
  assert.ok(result.error.message.includes('refined'));
  assert.ok(result.error.message.includes('active'));
});

test('authoritative matching status proceeds to dispatch once', async () => {
  const { ports, calls } = makeExecutePorts();
  const controller = new BoardCommandController(ports);
  const result = await controller.dispatch(makeRequest({ missionStatusAtRequest: 'refined' }));
  assert.equal(result.status, 'completed');
  assert.equal(calls.length, 6);
});

test('authoritative read failure fails closed before the effect is called', async () => {
  const { ports, calls } = makeExecutePorts();
  const controller = new BoardCommandController(ports, undefined, {}, undefined, {
    async load() { throw new Error('store offline'); },
  });

  const result = await controller.dispatch(makeRequest());

  assert.equal(result.status, 'failed');
  assert.equal(result.error?.kind, 'unavailable');
  assert.equal(calls.length, 0);
});

// ---------------------------------------------------------------------------
// Capability registry
// ---------------------------------------------------------------------------

test('isIntegratedCapability covers the Mission commands extracted so far', () => {
  assert.equal(isIntegratedCapability('active:execute'), true);
  assert.equal(isIntegratedCapability('mission:intake'), true);
  assert.equal(isIntegratedCapability('draft:create'), true);
  assert.equal(isIntegratedCapability('checkpoint:record'), true);
  assert.equal(isIntegratedCapability('review:submit'), true);
  assert.equal(isIntegratedCapability('review:act-on-findings'), false);
  assert.equal(isIntegratedCapability('approve:review'), false);
  assert.equal(isIntegratedCapability('integrate:merge'), true);
});

test('INTEGRATED_CAPABILITIES contains active:execute and the Mission commands', () => {
  assert.equal(INTEGRATED_CAPABILITIES.size, 12);
  for (const kind of ['active:execute', 'mission:intake', 'mission:create', 'mission:edit-read', 'mission:edit', 'draft:create', 'checkpoint:record', 'integrate:merge', 'rebase:run', 'mission:cancel', 'review:submit', 'workflow:stop'] as const) {
    assert.ok(INTEGRATED_CAPABILITIES.has(kind), `${kind} should be integrated`);
  }
});

test('UNAVAILABLE_CAPABILITIES has reasons for all unextracted commands', () => {
  assert.equal(UNAVAILABLE_CAPABILITIES.size, 2);
  for (const kind of ['review:act-on-findings', 'approve:review'] as const) {
    const reason = unavailableReason(kind);
    assert.ok(reason, `Missing reason for ${kind}`);
    assert.ok(reason.length > 0);
  }
  assert.equal(unavailableReason('draft:create'), null);
});

// ---------------------------------------------------------------------------
// SC5: No UI module imports
// ---------------------------------------------------------------------------

test('controller does not import ink, react, or node:react', () => {
  const fs = _require('node:fs');
  const path = _require('node:path');
  const controllerPath = path.join(process.cwd(), 'src', 'application', 'controller', 'board-controller.ts');
  const commandPath = path.join(process.cwd(), 'src', 'application', 'controller', 'board-command.ts');
  const boardPath = path.join(process.cwd(), 'src', 'application', 'projections', 'board.ts');

  for (const filePath of [controllerPath, commandPath, boardPath]) {
    const source = fs.readFileSync(filePath, 'utf8');
    for (const forbidden of ['ink', 'react', 'node:react']) {
      assert.ok(
        !source.includes(`from '${forbidden}'`) && !source.includes(`import '${forbidden}'`) && !source.includes(`from "${forbidden}"`),
        `${filePath} must not import ${forbidden}`,
      );
    }
  }
});

test('mission:create dispatches the creation payload without a stored mission and returns only the identity (TASK-2693)', async () => {
  const { ports } = makeExecutePorts();
  const requests: unknown[] = [];
  const creation = {
    async execute(request: unknown) {
      requests.push(request);
      return { status: 'completed' as const, value: { mission: fixtureMission('px-0001', { title: 'secret' }), version: fixtureVersion(1) }, durableEvidence: [] };
    },
  };
  const controller = new BoardCommandController(ports, undefined, { creation: creation }, undefined, { load: async () => ({ kind: 'missing' as const }) });
  const result = await controller.dispatch(makeRequest({
    kind: 'mission:create', missionId: '', missionStatusAtRequest: undefined, capabilities: new Set(['mission:intake']),
    payload: { kind: 'mission:create', requestKey: 'k', title: 'Idea', labels: ['ux'] },
  }));
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.value, { missionId: 'px-0001' });
  assert.equal((requests[0] as { requestKey: string }).requestKey, 'k');
});

test('mission:create is unavailable without Mission authority and rejects a mismatched payload (TASK-2693)', async () => {
  const { ports } = makeExecutePorts();
  const bare = new BoardCommandController(ports);
  assert.equal(bare.canExecute('mission:create'), false);
  const request = makeRequest({
    kind: 'mission:create', missionId: '', capabilities: new Set(['mission:intake']),
    payload: { kind: 'mission:create', requestKey: 'k', title: 'Idea' },
  });
  assert.equal((await bare.dispatch(request)).status, 'rejected');
  const wired = new BoardCommandController(ports, undefined, { creation: { execute: async () => ({ durableEvidence: [],  status: 'completed' as const }) } }, undefined, { load: async () => ({ kind: 'missing' as const }) });
  assert.equal((await wired.dispatch({ ...request, payload: undefined })).status, 'rejected');
});


test('controller routes edit read and versioned save through the typed planning service (TASK-2702)', async () => {
  const { ports } = makeExecutePorts();
  const calls: unknown[] = [];
  const editing: Pick<MissionEditService, 'read' | 'save'> = { read: async (request: unknown) => { calls.push(request); return { status: 'completed', value: { missionId: 'task-0001', version: fixtureVersion(1), title: 'Read', description: '', context: '', labels: [], successCriteria: [], dependencies: [] }, durableEvidence: [] }; },
    save: async (request: unknown) => { calls.push(request); return { status: 'completed', value: { missionId: 'task-0001', version: fixtureVersion(2) }, durableEvidence: [] }; } };
  const controller = new BoardCommandController(ports, undefined, { editing });
  const base = { capabilities: new Set(['mission:context'] as const) };
  assert.equal((await controller.dispatch(makeRequest({ ...base, kind: 'mission:edit-read', payload: { kind: 'mission:edit-read' } }))).status, 'completed');
  const payload = { kind: 'mission:edit', expectedVersion: fixtureVersion(1), title: 'Revised', description: '', context: '', labels: [], successCriteria: [], dependencies: [] } as const;
  assert.equal((await controller.dispatch(makeRequest({ ...base, kind: 'mission:edit', payload: payload }))).status, 'completed');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], { operationId: 'op-1', missionId: 'task-0001', capabilities: base.capabilities, ...payload });
});


test('controller forwards an explicit review family and rejects stale requests before launch', async () => {
  const { ports } = makeExecutePorts();
  const calls: unknown[] = [];
  const controller = new BoardCommandController(ports, undefined, {
    reviewPreparationWorkflow: { async executeForSlug(slug, agent) { calls.push({ slug, agent }); } },
  }, undefined, { async load() { return { kind: 'found', mission: fixtureMission('task-0001', { status: 'active' }), version: fixtureVersion(1) }; } });
  const selected = makeRequest({ kind: 'review:submit', agent: 'custom-family', pinnedAgent: true, missionStatusAtRequest: 'active', capabilities: new Set(['review:submit']) });
  assert.equal((await controller.dispatch(selected)).status, 'completed');
  assert.deepEqual(calls, [{ slug: 'task-0001', agent: 'custom-family' }]);
  assert.equal((await controller.dispatch({ ...selected, missionStatusAtRequest: 'review' })).error?.kind, 'conflict');
  assert.equal(calls.length, 1);
  assert.equal((await controller.dispatch({ ...selected, pinnedAgent: undefined })).status, 'completed');
  assert.deepEqual(calls[1], { slug: 'task-0001', agent: undefined });
  const agentRoute = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' };
  assert.equal((await controller.dispatch({ ...selected, agent: 'opencode', agentRoute })).status, 'completed');
  assert.deepEqual(calls[2], { slug: 'task-0001', agent: agentRoute }, 'an exact reviewer route reaches review (TASK-2892.02)');
});

test('controller carries the selected execution family and pin to the launch port', async () => {
  const launches: { preselectedAgent: string | null; pinnedAgent?: boolean }[] = [];
  const { ports } = makeExecutePorts({ agentExecution: { async launch(request) {
    launches.push(request);
    return { agent: request.preselectedAgent!, rebaseDeferred: false, errored: false, errorMessage: null, exitStatus: 0, detail: null };
  } } });
  const controller = new BoardCommandController(ports);
  assert.equal((await controller.dispatch(makeRequest({ agent: 'custom', pinnedAgent: true }))).status, 'completed');
  assert.equal(launches[0].preselectedAgent, 'custom');
  assert.equal(launches[0].pinnedAgent, true);
});
