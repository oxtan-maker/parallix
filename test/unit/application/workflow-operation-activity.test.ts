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

  const genericFrame = fixture();
  await genericFrame.service.admit(request());
  await genericFrame.service.run('request-one', async () => {
    await genericFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'preparing workflow', agent: null, processId: 100,
      blockedReason: 'Workflow exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked for task-one: no valid reviewer result approves the current revision', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await genericFrame.service.operation('request-one'))?.reason,
    'Review entry blocked for task-one: no valid reviewer result approves the current revision',
    'a generic process-exit child blocker cannot displace the retained refusal (PX-0109)');

  // The generic form is the executor's whole producer message. A command's own
  // "exited with status N" refusal, including a reason-bearing form, keeps its cause.
  const reasonBearingFrame = fixture();
  await reasonBearingFrame.service.admit(request());
  await reasonBearingFrame.service.run('request-one', async () => {
    await reasonBearingFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'px integrate task-one', agent: null, processId: 100,
      blockedReason: 'px integrate task-one exited with status 1: Gate exited with status 2',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Workflow exited with status 1', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await reasonBearingFrame.service.operation('request-one'))?.reason,
    'px integrate task-one exited with status 1: Gate exited with status 2',
    'a reason-bearing command refusal is retained, not dropped as a generic exit (PX-0109)');

  // A failure translation re-publishes an inner exit status behind the
  // producer prefix: "<summary> exited with status 1: Integration failed:
  // Review verification for task-one exited with status 1." The chain names
  // no cause beyond the status, so it cannot displace the refusal the nested
  // command published on the invocation error channel in either readback
  // (PX-0109 F107).
  const nestedStatusFrame = fixture();
  await nestedStatusFrame.service.admit(request());
  await nestedStatusFrame.service.run('request-one', async () => {
    await nestedStatusFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'px integrate task-one', agent: null, processId: 100,
      blockedReason: 'px integrate task-one exited with status 1: Integration failed: Review verification for task-one exited with status 1.',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review provider not reachable at http://localhost:3300; Bootstrap failed. Please run scripts/bootstrap.sh manually and retry.', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await nestedStatusFrame.service.operation('request-one'))?.reason,
    'Review provider not reachable at http://localhost:3300; Bootstrap failed. Please run scripts/bootstrap.sh manually and retry.',
    'a nested status-translation frame cannot displace the retained refusal (PX-0109)');
  assert.equal(nestedStatusFrame.publications.at(-1)?.blockedReason,
    'Review provider not reachable at http://localhost:3300; Bootstrap failed. Please run scripts/bootstrap.sh manually and retry.',
    'the settlement activity retains the refusal over the status-translation frame (PX-0109)');

  // "Integration failed: " is a catch-all error wrapper, so the connector
  // alone cannot prove a status translation. Only the complete delegated
  // Review status form after it stays cause-free; a wrapped concrete error
  // keeps its attribution and outranks an older blocker in both readbacks
  // (PX-0109 F110).
  const wrappedConcreteError = fixture();
  await wrappedConcreteError.service.admit(request());
  wrappedConcreteError.activity.loadMissionCurrentWork = async () => [{
    missionId: missionId('task-one'), operationId: 'request-one',
    frames: [
      { sourceId: 'reviewer-wait', event: {
        missionId: missionId('task-one'), operationId: 'request-one', phase: 'review' as const,
        state: 'blocked' as const, summary: 'px review task-one', agent: null, processId: 98,
        blockedReason: 'Waiting for reviewer', occurredAt: new Date().toISOString(),
      } },
      { sourceId: 'request-one', event: {
        missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate' as const,
        state: 'blocked' as const, summary: 'px integrate task-one', agent: null, processId: 100,
        blockedReason: 'px integrate task-one exited with status 1: Integration failed: Registry credentials expired. Recovery hook exited with status 2.',
        occurredAt: new Date().toISOString(),
      } },
    ],
    closedSources: [], supersededOperations: [], retainedBlocker: null, terminal: null,
  }];
  await wrappedConcreteError.service.run('request-one', async () => failure('execution', 'Workflow exited with status 1', [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 })));
  assert.equal((await wrappedConcreteError.service.operation('request-one'))?.reason,
    'px integrate task-one exited with status 1: Integration failed: Registry credentials expired. Recovery hook exited with status 2.',
    'a wrapped concrete error behind the catch-all connector stays concrete over an older blocker (PX-0109 F110)');
  assert.equal(wrappedConcreteError.publications.at(-1)?.blockedReason,
    'px integrate task-one exited with status 1: Integration failed: Registry credentials expired. Recovery hook exited with status 2.',
    'the settlement activity retains the wrapped concrete error over the older blocker (PX-0109 F110)');

  // A nested status composition that is not the positively recognised
  // integration-failure translation keeps its concrete attribution whatever
  // its punctuation: the semicolon-separated clause names a diagnostic cause,
  // and the separator itself cannot be provenance, because the executor's
  // "; " join builds the outcome message, not the frame reason (PX-0109 F108, F109).
  const semicolonStatusFrame = fixture();
  await semicolonStatusFrame.service.admit(request());
  semicolonStatusFrame.activity.loadMissionCurrentWork = async () => [{
    missionId: missionId('task-one'), operationId: 'request-one',
    frames: [
      { sourceId: 'reviewer-wait', event: {
        missionId: missionId('task-one'), operationId: 'request-one', phase: 'review' as const,
        state: 'blocked' as const, summary: 'px review task-one', agent: null, processId: 98,
        blockedReason: 'Waiting for reviewer', occurredAt: new Date().toISOString(),
      } },
      { sourceId: 'request-one', event: {
        missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate' as const,
        state: 'blocked' as const, summary: 'px integrate task-one', agent: null, processId: 100,
        blockedReason: 'px integrate task-one exited with status 1: Registry credentials expired; recovery hook exited with status 2.',
        occurredAt: new Date().toISOString(),
      } },
    ],
    closedSources: [], supersededOperations: [], retainedBlocker: null, terminal: null,
  }];
  await semicolonStatusFrame.service.run('request-one', async () => failure('execution', 'Workflow exited with status 1', [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 })));
  assert.equal((await semicolonStatusFrame.service.operation('request-one'))?.reason,
    'px integrate task-one exited with status 1: Registry credentials expired; recovery hook exited with status 2.',
    'a semicolon-separated diagnostic clause keeps the cause-bearing frame concrete over an older blocker (PX-0109 F108)');
  assert.equal(semicolonStatusFrame.publications.at(-1)?.blockedReason,
    'px integrate task-one exited with status 1: Registry credentials expired; recovery hook exited with status 2.',
    'the settlement activity retains the concrete semicolon frame over the older blocker (PX-0109 F108)');

  // A cause separated by a period instead of a semicolon is just as concrete:
  // only the positively recognised "Integration failed: " translation is
  // cause-free, so the cause-bearing frame outranks the older blocker in both
  // readbacks (PX-0109 F109).
  const periodCauseStatusFrame = fixture();
  await periodCauseStatusFrame.service.admit(request());
  periodCauseStatusFrame.activity.loadMissionCurrentWork = async () => [{
    missionId: missionId('task-one'), operationId: 'request-one',
    frames: [
      { sourceId: 'reviewer-wait', event: {
        missionId: missionId('task-one'), operationId: 'request-one', phase: 'review' as const,
        state: 'blocked' as const, summary: 'px review task-one', agent: null, processId: 98,
        blockedReason: 'Waiting for reviewer', occurredAt: new Date().toISOString(),
      } },
      { sourceId: 'request-one', event: {
        missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate' as const,
        state: 'blocked' as const, summary: 'px integrate task-one', agent: null, processId: 100,
        blockedReason: 'px integrate task-one exited with status 1: Registry credentials expired. Recovery hook exited with status 2.',
        occurredAt: new Date().toISOString(),
      } },
    ],
    closedSources: [], supersededOperations: [], retainedBlocker: null, terminal: null,
  }];
  await periodCauseStatusFrame.service.run('request-one', async () => failure('execution', 'Workflow exited with status 1', [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 })));
  assert.equal((await periodCauseStatusFrame.service.operation('request-one'))?.reason,
    'px integrate task-one exited with status 1: Registry credentials expired. Recovery hook exited with status 2.',
    'a period-separated diagnostic clause keeps the cause-bearing frame concrete over an older blocker (PX-0109 F109)');
  assert.equal(periodCauseStatusFrame.publications.at(-1)?.blockedReason,
    'px integrate task-one exited with status 1: Registry credentials expired. Recovery hook exited with status 2.',
    'the settlement activity retains the concrete period-separated frame over the older blocker (PX-0109 F109)');

  // A use-case exit observer without a reason publishes a cause-free
  // "<summary> exited with status N" frame. It names no cause: it can neither
  // displace a concrete executor refusal nor a concrete retained blocker.
  const statusOnlyFrame = fixture();
  await statusOnlyFrame.service.admit(request());
  await statusOnlyFrame.service.run('request-one', async () => {
    await statusOnlyFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'px review task-one --submit', agent: null, processId: 100,
      blockedReason: 'px review task-one --submit exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked for task-one: no valid reviewer result approves the current revision', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await statusOnlyFrame.service.operation('request-one'))?.reason,
    'Review entry blocked for task-one: no valid reviewer result approves the current revision',
    'a cause-free child exit frame cannot displace the retained refusal (PX-0109)');

  // A port's bounded exit may carry -1: the producer emits the complete
  // status-only frame with the signed status, and that frame names no cause
  // any more than its unsigned form (PX-0109).
  const signedFrame = fixture();
  await signedFrame.service.admit(request());
  await signedFrame.service.run('request-one', async () => {
    await signedFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'px integrate task-one', agent: null, processId: 100,
      blockedReason: 'px integrate task-one exited with status -1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked for task-one: no valid reviewer result approves the current revision', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await signedFrame.service.operation('request-one'))?.reason,
    'Review entry blocked for task-one: no valid reviewer result approves the current revision',
    'a signed cause-free exit frame cannot displace the retained refusal (PX-0109)');

  // The public exit observer admits any truthy number: a bounded exit of 1.5
  // publishes the complete status-only frame, and it names no cause either
  // (PX-0109).
  const decimalFrame = fixture();
  await decimalFrame.service.admit(request());
  await decimalFrame.service.run('request-one', async () => {
    await decimalFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'px integrate task-one', agent: null, processId: 100,
      blockedReason: 'px integrate task-one exited with status 1.5',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked for task-one: no valid reviewer result approves the current revision', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await decimalFrame.service.operation('request-one'))?.reason,
    'Review entry blocked for task-one: no valid reviewer result approves the current revision',
    'a decimal cause-free exit frame cannot displace the retained refusal (PX-0109)');

  // The observer's truthy-number representation also includes exponential
  // notation: a bounded exit of 1e-7 publishes the complete status-only frame,
  // and it names no cause either (PX-0109).
  const exponentialFrame = fixture();
  await exponentialFrame.service.admit(request());
  await exponentialFrame.service.run('request-one', async () => {
    await exponentialFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'px integrate task-one', agent: null, processId: 100,
      blockedReason: 'px integrate task-one exited with status 1e-7',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked for task-one: no valid reviewer result approves the current revision', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await exponentialFrame.service.operation('request-one'))?.reason,
    'Review entry blocked for task-one: no valid reviewer result approves the current revision',
    'an exponential cause-free exit frame cannot displace the retained refusal (PX-0109)');

  // Trailing whitespace after the status still completes the producer form:
  // the activity port preserves it and SQLite round-trips it, so the frame
  // stays cause-free instead of displacing the retained refusal (PX-0109).
  const trailingSpaceFrame = fixture();
  await trailingSpaceFrame.service.admit(request());
  await trailingSpaceFrame.service.run('request-one', async () => {
    await trailingSpaceFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'review', agent: null, processId: 100,
      blockedReason: 'review exited with status 1  ',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await trailingSpaceFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'a trailing-space cause-free exit frame cannot displace the retained refusal (PX-0109)');
  assert.equal(trailingSpaceFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal over the trailing-space generic frame (PX-0109)');

  // The activity port permits colons in summaries: a summary-based producer
  // frame is classified by its complete form, not by the presence of a colon.
  const colonSummaryFrame = fixture();
  await colonSummaryFrame.service.admit(request());
  await colonSummaryFrame.service.run('request-one', async () => {
    await colonSummaryFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'review: preparing', agent: null, processId: 100,
      blockedReason: 'review: preparing exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked for task-one: no valid reviewer result approves the current revision', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await colonSummaryFrame.service.operation('request-one'))?.reason,
    'Review entry blocked for task-one: no valid reviewer result approves the current revision',
    'a colon-bearing generic exit frame cannot displace the retained refusal (PX-0109)');

  // The claimed summary can itself contain the producer phrase: the complete
  // producer form is matched against the event summary, not by phrase position.
  const summaryBearingFrame = fixture();
  await summaryBearingFrame.service.admit(request());
  await summaryBearingFrame.service.run('request-one', async () => {
    await summaryBearingFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'review exited with status 2: retry', agent: null, processId: 100,
      blockedReason: 'review exited with status 2: retry exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await summaryBearingFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'a producer frame whose summary contains the exit phrase cannot displace the retained refusal (PX-0109)');
  assert.equal(summaryBearingFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal, not the generic frame (PX-0109)');

  // Whitespace is normalized consistently: a summary with trailing whitespace
  // and the doubled-space producer reason are still the complete cause-free form.
  const paddedSummaryFrame = fixture();
  await paddedSummaryFrame.service.admit(request());
  await paddedSummaryFrame.service.run('request-one', async () => {
    await paddedSummaryFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'review ', agent: null, processId: 100,
      blockedReason: 'review  exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await paddedSummaryFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'a whitespace-padded producer frame cannot displace the retained refusal (PX-0109)');
  assert.equal(paddedSummaryFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal over the padded generic frame (PX-0109)');

  // The producer match spans newlines: a multi-line summary round-trips through
  // SQLite and still classifies its complete cause-free form correctly.
  const multilineSummaryFrame = fixture();
  await multilineSummaryFrame.service.admit(request());
  await multilineSummaryFrame.service.run('request-one', async () => {
    await multilineSummaryFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'review\npreparing', agent: null, processId: 100,
      blockedReason: 'review\npreparing exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await multilineSummaryFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'a multi-line producer frame cannot displace the retained refusal (PX-0109)');
  assert.equal(multilineSummaryFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal over the multi-line generic frame (PX-0109)');

  // An empty summary keeps its separator: " exited with status 1" is the
  // complete cause-free producer form and must not be trimmed into a
  // concrete "exited with status 1" blocker.
  const emptySummaryFrame = fixture();
  await emptySummaryFrame.service.admit(request());
  await emptySummaryFrame.service.run('request-one', async () => {
    await emptySummaryFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: '', agent: null, processId: 100,
      blockedReason: ' exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await emptySummaryFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'an empty-summary producer frame cannot displace the retained refusal (PX-0109)');
  assert.equal(emptySummaryFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal over the empty-summary generic frame (PX-0109)');

  // A whitespace-only reason names nothing: it is excluded before selection,
  // so it cannot become an empty blocker over the retained refusal.
  const blankReasonFrame = fixture();
  await blankReasonFrame.service.admit(request());
  await blankReasonFrame.service.run('request-one', async () => {
    await blankReasonFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'review', agent: null, processId: 100,
      blockedReason: ' ',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await blankReasonFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'a whitespace-only reason cannot become an empty blocker over the refusal (PX-0109)');
  assert.equal(blankReasonFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal over the whitespace-only frame (PX-0109)');

  // The exit observer appends its reason suffix whenever a reason is truthy,
  // so a one-space reason publishes "<summary> exited with status N:  ". The
  // empty suffix names no cause: the frame cannot displace the concrete
  // executor refusal, while a real suffix keeps its attribution (PX-0109).
  const blankSuffixFrame = fixture();
  await blankSuffixFrame.service.admit(request());
  await blankSuffixFrame.service.run('request-one', async () => {
    await blankSuffixFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'px integrate task-one', agent: null, processId: 100,
      blockedReason: 'px integrate task-one exited with status 1:  ',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await blankSuffixFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'a whitespace-only reason suffix cannot displace the retained refusal (PX-0109)');
  assert.equal(blankSuffixFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal over the blank reason suffix (PX-0109)');

  // The standalone generic form carries the same empty reason suffix: a frame
  // whose summary is not "Workflow" but whose reason is the complete
  // standalone producer form with an empty suffix names no cause either, so
  // the empty-suffix rule applies consistently instead of selecting the frame
  // as concrete (PX-0109).
  const standaloneSuffixFrame = fixture();
  await standaloneSuffixFrame.service.admit(request());
  await standaloneSuffixFrame.service.run('request-one', async () => {
    await standaloneSuffixFrame.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'preparing workflow', agent: null, processId: 100,
      blockedReason: 'Workflow exited with status 1: ',
      occurredAt: new Date().toISOString(),
    }, 'request-one');
    return failure('execution', 'Review entry blocked: reviewer unavailable', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await standaloneSuffixFrame.service.operation('request-one'))?.reason,
    'Review entry blocked: reviewer unavailable',
    'a standalone empty-suffix frame cannot displace the retained refusal (PX-0109)');
  assert.equal(standaloneSuffixFrame.publications.at(-1)?.blockedReason, 'Review entry blocked: reviewer unavailable',
    'the settlement activity retains the refusal over the standalone empty-suffix frame (PX-0109)');

  const newerStatusOnly = fixture();
  await newerStatusOnly.service.admit(request());
  await newerStatusOnly.service.run('request-one', async () => {
    await newerStatusOnly.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'running',
      summary: 'repair certification', agent: agentFamily('claude'), processId: 100, blockedReason: null,
      occurredAt: new Date().toISOString(),
    }, 'reviewer');
    await newerStatusOnly.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'review', state: 'blocked',
      summary: 'repair certification blocked', agent: null, processId: 100,
      blockedReason: 'Outstanding repair requires its original authorized verifier before integration',
      occurredAt: new Date().toISOString(),
    }, 'reviewer');
    await newerStatusOnly.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'running',
      summary: 'px integrate task-one', agent: null, processId: 101, blockedReason: null,
      occurredAt: new Date().toISOString(),
    }, 'integrate');
    await newerStatusOnly.service.activity('request-one', 1, {
      missionId: missionId('task-one'), operationId: 'request-one', phase: 'integrate', state: 'blocked',
      summary: 'px integrate task-one', agent: null, processId: 101,
      blockedReason: 'px integrate task-one exited with status 1',
      occurredAt: new Date().toISOString(),
    }, 'integrate');
    return failure('execution', 'Workflow exited with status 1', [],
      failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: 1 }));
  });
  assert.equal((await newerStatusOnly.service.operation('request-one'))?.reason,
    'Outstanding repair requires its original authorized verifier before integration',
    'a newer cause-free child frame cannot displace a concrete retained blocker (PX-0109)');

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
