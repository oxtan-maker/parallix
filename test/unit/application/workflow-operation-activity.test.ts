import test from 'node:test';
import assert from 'node:assert/strict';
import { completed, failure } from '../../../src/application/contracts.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { failureReason } from '../../../src/domain/failure-reason.js';
import { missionId } from '../../../src/domain/mission.js';
import { activeWorkflowRequest as request, workflowOperationFixture as fixture } from '../../helpers/workflow-operation-service.js';

test('typed nested activity restores its parent and waiting never becomes provider execution (TASK-2822)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    const event = { missionId: missionId('task-one'), operationId: 'request-one', phase: 'review-response' as const,
      state: 'running' as const, summary: 'answering findings', agent: agentFamily('codex'), processId: 200,
      blockedReason: null, occurredAt: new Date().toISOString() };
    await f.service.activity('request-one', 1, event, 'child');
    assert.equal((await f.operations.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event.summary, 'answering findings');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'child');
    assert.equal((await f.operations.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event.summary, 'preparing workflow');
    await f.service.providerStarted('request-one', 1, 'codex');
    await f.service.activity('request-one', 1, { ...event, phase: 'waiting', summary: 'waiting for capacity', agent: null }, 'request-one');
    const current = (await f.service.operation('request-one'))!;
    assert.equal(current.phase, 'executing');
    assert.equal(current.providerStarted, true);
    assert.equal((await f.operations.activity.loadMissionCurrentWork(missionId('task-one')))[0]?.frames.at(-1)?.event.phase, 'waiting');
    return completed({});
  });
});

test('a same-parent child ending out of order cannot clear a later live child (TASK-2822)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    const event = { missionId: missionId('task-one'), operationId: 'request-one', phase: 'review' as const,
      state: 'running' as const, summary: 'first child', agent: agentFamily('claude'), processId: 200,
      blockedReason: null, occurredAt: new Date().toISOString() };
    await f.service.activity('request-one', 1, event, 'first');
    await f.service.activity('request-one', 1, { ...event, summary: 'later child', agent: agentFamily('codex') }, 'later');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'first');
    const current = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(current.frames.at(-1)?.event.summary, 'later child');
    assert.equal(current.frames.at(-1)?.event.agent, 'codex');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'later');
    const resumed = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(resumed.frames.length, 1);
    assert.equal(resumed.frames[0].event.summary, 'preparing workflow');
    return completed({});
  });
});

test('failed nested work survives bracket cleanup until supported parent continuation (TASK-2822)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    const event = { missionId: missionId('task-one'), operationId: 'request-one', phase: 'review' as const,
      state: 'running' as const, summary: 'reviewer running', agent: agentFamily('claude'), processId: 200,
      blockedReason: null, occurredAt: new Date().toISOString() };
    await f.service.activity('request-one', 1, event, 'reviewer');
    await f.service.activity('request-one', 1, { ...event, state: 'blocked', blockedReason: 'Review needs a reserved decision' }, 'reviewer');
    await f.service.activity('request-one', 1, { ...event, state: 'ended' }, 'reviewer');
    const failed = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(failed.frames.at(-1)?.event.blockedReason, 'Review needs a reserved decision');
    await f.service.activity('request-one', 1, { ...event, summary: 'supported continuation', agent: null }, 'request-one');
    await f.service.activity('request-one', 1, { ...event, state: 'blocked', blockedReason: 'late child failure' }, 'reviewer');
    const continued = (await f.operations.activity.loadMissionCurrentWork(event.missionId))[0];
    assert.equal(continued.frames.length, 1);
    assert.equal(continued.frames[0].event.summary, 'supported continuation');
    return completed({});
  });
});

test('workflow settlement retains an actionable child blocker over a generic exit status (PX-0063)', async () => {
  const f = fixture();
  await f.service.admit(request());
  await f.service.run('request-one', async () => {
    await f.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'execute', state: 'blocked',
      summary: 'repair certification blocked', agent: null, processId: 100,
      blockedReason: 'Outstanding repair requires its original authorized verifier before integration',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Child workflow returned a nonzero status', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  const operation = await f.service.operation('request-one');
  assert.equal(operation?.phase, 'blocked');
  assert.equal(operation?.reason, 'Outstanding repair requires its original authorized verifier before integration');

  const unavailable = fixture();
  await unavailable.service.admit(request());
  unavailable.activity.loadMissionCurrentWork = async () => { throw new Error('activity unavailable'); };
  await unavailable.service.run('request-one', async () => failure('execution', 'Workflow exited with status 1', [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 })));
  assert.equal((await unavailable.service.operation('request-one'))?.reason, 'Workflow exited with status 1');

  const stale = fixture();
  await stale.service.admit(request());
  const older = {
    missionId: missionId('task-one'), operationId: 'older-operation', phase: 'recovery' as const,
    state: 'blocked' as const, summary: 'older blocker', agent: null, processId: 99,
    blockedReason: 'An older operation was blocked', occurredAt: new Date().toISOString(),
  };
  stale.activity.loadMissionCurrentWork = async () => [{
    missionId: missionId('task-one'), operationId: 'request-one', frames: [], closedSources: [],
    supersededOperations: [], retainedBlocker: older, terminal: null,
  }];
  await stale.service.run('request-one', async () => failure('execution', 'Workflow exited with status 1', [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 })));
  assert.equal((await stale.service.operation('request-one'))?.reason, 'Workflow exited with status 1',
    'an older recovery blocker cannot replace this operation response');

  const unmarked = fixture();
  await unmarked.service.admit(request());
  await unmarked.service.run('request-one', async () => {
    await unmarked.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'current blocker', agent: null, processId: 100,
      blockedReason: 'A current operation blocker', occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Workflow exited with status 1');
  });
  assert.equal((await unmarked.service.operation('request-one'))?.reason, 'Workflow exited with status 1',
    'diagnostic wording without the structured wrapper marker cannot substitute a blocker');
});

test('every retained workflow activity joins its operation, including admission, stop and a completion after the checkout is gone (TASK-2867.07)', async () => {
  const { workflowObservationAuthorization } = await import('../../../src/domain/workflow-operation.js');
  let checkout: string | null = 'abc123';
  const f = fixture(false, undefined, { revision: () => checkout });
  await f.service.admit(request());
  const admitted = (await f.service.operation('request-one'))!;
  assert.equal(workflowObservationAuthorization(admitted, { ...admitted, operationId: admitted.id, generation: 0 }, f.publications[0]), 'authorized');
  assert.equal(f.publications[0]?.workflowBoundary, 'admission');
  await f.service.run('request-one', async () => { checkout = null; return completed({}); });
  const finished = await f.service.operation('request-one');
  const join = (event: typeof f.publications[number]) => workflowObservationAuthorization(finished, {
    repositoryId: finished!.repositoryId, missionId: finished!.missionId, operationId: finished!.id, generation: event.operationGeneration }, event);
  const completion = f.publications.at(-1)!;
  assert.equal(completion.summary, 'workflow completed');
  assert.equal(completion.revision, 'abc123', 'a completion published after the checkout is gone keeps the last revision the workflow observed');
  assert.equal(join(completion), 'authorized');
  assert.equal(join(f.publications[0]!), 'authorized', 'the admission activity precedes the claim and stays joinable');

  const g = fixture();
  await g.service.admit(request());
  const release = Promise.withResolvers<void>();
  const run = g.service.run('request-one', async () => { await release.promise; return completed({}); });
  try {
    await g.operations.transaction(async () => {});
    assert.equal((await g.service.stop('task-one')).status, 'completed');
    const stoppedOperation = await g.service.operation('request-one');
    const stop = g.publications.at(-1)!;
    assert.equal(stop.summary, 'workflow stopped; mission retained');
    assert.equal(workflowObservationAuthorization(stoppedOperation, { repositoryId: stoppedOperation!.repositoryId, missionId: stoppedOperation!.missionId,
      operationId: stoppedOperation!.id, generation: stop.operationGeneration }, stop), 'authorized', 'the stop retains the fence it revoked');
  } finally {
    release.resolve(); await run;
  }
});
