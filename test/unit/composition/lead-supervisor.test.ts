import test, { mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
import type { ProductionApplicationServices } from '../../../src/composition/application-services.js';
import type { BoardCommandRequest } from '../../../src/application/controller/board-command.js';
import { completed, failure, rejected } from '../../../src/application/contracts.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import * as fmt from '../../../src/application/presentation/cli-format.js';
import { buildBoardProjection } from '../../../src/application/projections/board.js';
import type { MissionCard } from '../../../src/application/projections/mission-board.js';
import { superviseFleet, type SupervisorPort } from '../../../src/application/recovery-supervisor.js';
import { makeCard, emptyMetrics } from '../../fixtures/board-projection.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { createLeadCommand } from '../../../src/interfaces/cli/lead.js';
import { approvedReview, fixtureMission } from '../../fixtures/mission-builders.js';

const worktrees = mockModule<typeof import('../../../src/adapters/git/worktree.js')>(
  '../../../src/adapters/git/worktree.js', import.meta.url);
const gitModule = mockModule<typeof import('../../../src/adapters/git/git.js')>(
  '../../../src/adapters/git/git.js', import.meta.url);
await installModuleMocks();
const { createLeadSupervisorPort } = await import('../../../src/composition/lead-supervisor.js');
type Context = Parameters<typeof createLeadSupervisorPort>[2];

function leadFixture(t: TestContext, initial: MissionCard, options: {
  readonly approval?: boolean;
  readonly wait?: () => Promise<ReturnType<typeof completed> | ReturnType<typeof failure>>;
  readonly refuse?: () => ReturnType<typeof rejected> | ReturnType<typeof failure> | null;
  readonly unavailableController?: boolean;
} = {}) {
  t.after(() => mock.restoreAll());
  mock.method(worktrees, 'resolveWorktree', () => '/target');
  mock.method(gitModule, 'git', () => ({ status: 0, stdout: 'fixture-sha', stderr: '' }));
  mock.method(fmt.log, 'info', () => {});
  const diagnostics: string[] = [];
  mock.method(fmt.log, 'fail', (message: string) => { diagnostics.push(message); });
  let card = { ...initial, missionVersion: missionVersion(1) };
  const events: string[] = [];
  const requests: BoardCommandRequest[] = [];
  const controller = {
    async admit(request: BoardCommandRequest) {
      events.push('admit');
      requests.push(request);
      if (request.missionVersionAtRequest !== card.missionVersion) { return failure('conflict', 'Mission facts changed before admission'); }
      return options.refuse?.() ?? { status: 'accepted', operation: { id: request.operationId } };
    },
    async waitForWorkflow(id: string, request: BoardCommandRequest) {
      assert.equal(id, request.operationId);
      assert.equal(request, requests.at(-1), 'the waiter observes the accepted request');
      events.push('wait');
      return options.wait ? options.wait() : completed({});
    },
  };
  const services = {
    presentationCapabilities: { boardProjection: {
      build: async () => buildBoardProjection(card.repositoryId, [card], [], [], emptyMetrics, []),
      buildMissionCard: async () => card,
    } },
    mission: { store: {
      load: async () => ({ kind: 'found', version: missionVersion(1), mission: fixtureMission(card.id, {
        status: card.status, review: options.approval ? approvedReview(card.id) : null,
      }) }),
      save: async () => assert.fail('Lead does not write a Mission outside workflow admission'),
    } },
    operatorState: { db: {}, repositories: {}, close: async () => assert.fail('Lead must leave the shared graph open') },
  } as unknown as ProductionApplicationServices;
  const forwards = new Set<Promise<unknown>>();
  const port = createLeadSupervisorPort(services, forwards, {
    rootDir: '/lead', configuration: resolveConfiguration({}),
    scope: { openWorkflowServices: async root => {
      assert.equal(root, '/target');
      events.push('open');
      return { presentationCapabilities: options.unavailableController ? {} : { commandController: controller },
        operatorState: { close: async () => { events.push('close'); } } } as unknown as ProductionApplicationServices;
    } } as Context['scope'],
    launchRecovery: async () => assert.fail('this case must leave recovery with the admitted owner'),
  });
  const update = (next: MissionCard, advanceVersion = true) => {
    card = { ...next, missionVersion: advanceVersion ? missionVersion(card.missionVersion + 1) : card.missionVersion };
  };
  return { port, forwards, events, requests, diagnostics, update };
}

const activeCommand = { command: 'active', enabled: true, reason: null } as const;
const reviewCommand = { command: 'review', enabled: true, reason: null } as const;

for (const outcome of ['success', 'cancelled', 'missing-controller', 'exit'] as const) {
  test(`lead active ${outcome} leaves publication and settlement to its admitted command (TASK-2792)`, async t => {
    let finish!: () => void;
    const completion = new Promise<void>(resolve => { finish = resolve; });
    t.after(() => finish());
    const live = leadFixture(t, makeCard({ commands: [activeCommand] }), {
      unavailableController: outcome === 'missing-controller',
      wait: async () => {
        if (outcome === 'success') { await completion; }
        return outcome === 'exit' ? failure('execution', 'command exited with status 130') : completed({});
      },
    });
    const [item] = await live.port.attention();
    const cancellation = new AbortController();
    if (outcome === 'cancelled') { cancellation.abort(); }
    const dispatch = () => live.port.runAction(item.missionId, item.action!, item, cancellation.signal);
    if (outcome === 'missing-controller') { await assert.rejects(dispatch, /Workflow admission unavailable/); }
    else { await dispatch(); }
    if (outcome === 'success') {
      assert.equal(live.forwards.size, 1, 'lead returns to polling while the accepted workflow is running');
      assert.deepEqual(live.events, ['open', 'admit', 'wait']);
      finish();
    }
    await Promise.all(live.forwards);
    assert.equal(live.forwards.size, 0);
    const admitted = outcome === 'success' || outcome === 'exit';
    assert.deepEqual(live.events, ['open', ...(admitted ? ['admit', 'wait'] : []), 'close']);
    assert.deepEqual(live.requests.map(r => [r.kind, r.actor, r.activityActor, r.cancellation?.stopOwnedWorkflow]),
      admitted ? [['active:execute', 'automation', 'lead', true]] : []);
    assert.deepEqual(live.diagnostics, outcome === 'exit'
      ? [`[lead] px active ${item.missionId} stopped: command exited with status 130`] : []);
  });
}

test('lead refuses liveness when the activity authority is unavailable (TASK-2822)', async () => {
  let cardReads = 0;
  const services = {
    operatorState: { repositories: null, db: null },
    presentationCapabilities: { boardProjection: { async buildMissionCard() { cardReads++; return { currentWork: null }; } } },
  } as unknown as ProductionApplicationServices;
  const port = createLeadSupervisorPort(services, new Set(), {
    rootDir: '/lead', configuration: resolveConfiguration({}), scope: {} as Context['scope'],
  } as Context);
  await assert.rejects(() => port.liveness('task-unreadable'), /operator database is unavailable/);
  assert.equal(cardReads, 0, 'missing authority cannot become a successful idle observation');
});

test('lead keeps approved active missions on the admitted review route (TASK-2859.12)', async t => {
  const card = makeCard({ commands: [activeCommand, reviewCommand], reviewPhase: 'approved', reviewApproved: true,
    reviewRecovery: { action: 'acknowledge-and-resume', humanStop: null, guidance: 'Resume review after a recorded repair', evidence: [] } });
  const lead = leadFixture(t, card, { approval: true });
  const [item] = await lead.port.attention();
  await lead.port.runAction(item.missionId, item.action!, item);
  await Promise.all(lead.forwards);
  assert.deepEqual(lead.requests.map(r => [r.kind, r.invocation, r.actor]),
    [['review:submit', { command: 'review', args: [card.id] }, 'automation']]);
});

test('lead carries the board human-review reason without running or inventing a verdict (TASK-2859.15)', async t => {
  const detail = 'Human review is due because agent review approved the current change.';
  const card = makeCard({ lane: 'review', status: 'review', rawStatus: 'review',
    humanReviewDue: { reason: 'agent-review-approved', detail } });
  const lead = leadFixture(t, card);
  const observed = (await lead.port.attention())[0]!;
  assert.deepEqual(observed.reason, { kind: 'human-review', reason: 'agent-review-approved', detail });
  assert.equal(observed.action, null);
  const [result] = await superviseFleet(lead.port, { once: true });
  assert.equal(result.outcome, 'human');
  assert.match(result.summary, /agent review approved the current change/);
  assert.deepEqual(lead.events, []);
});

test('lead leaves a visible policy failure idle without claiming recovery (TASK-2887.05)', async t => {
  const card = makeCard({ lane: 'review', status: 'review', rawStatus: 'review', reviewPhase: 'approved',
    gate: 'failed', commands: [reviewCommand], policySelection: { action: null,
      failure: { kind: 'artifact-hash-mismatch', message: 'verification policy artifact is hash-mismatch' } } });
  const lead = leadFixture(t, card, { approval: true });
  const claimRecovery = mock.fn(async () => null);
  const [result] = await superviseFleet({ ...lead.port, claimRecovery }, { once: true });
  assert.equal(result.outcome, 'human');
  assert.match(result.summary, /artifact-hash-mismatch/);
  assert.equal(claimRecovery.mock.callCount(), 0);
  assert.deepEqual(lead.events, []);
});

for (const diagnostic of ['blocking', 'gate-failed', 'stale-work'] as const) {
  test(`board ${diagnostic} recovery uses the typed review owner (TASK-2814)`, async t => {
    const card = makeCard({ lane: 'review', status: 'review', rawStatus: 'review',
      blockingReason: diagnostic === 'blocking' ? 'Workflow exited with status 1' : null,
      gate: diagnostic === 'gate-failed' ? 'failed' : 'passed',
      currentWork: diagnostic === 'stale-work' ? { operationId: 'old-review', phase: 'review', summary: 'stopped',
        agent: agentFamily('codex'), updatedAt: '2026-08-30T00:00:00.000Z', freshness: 'stale' } : null,
      commands: [reviewCommand],
    });
    const lead = leadFixture(t, card);
    const [observed] = await lead.port.attention();
    assert.equal(observed.reason.kind, diagnostic);
    assert.equal(observed.working, false);
    assert.equal(observed.action?.display, `px review ${card.id}`);
    await lead.port.runAction(observed.missionId, observed.action!, observed);
    await Promise.all(lead.forwards);
    assert.deepEqual(lead.requests.map(r => [r.kind, r.missionStatusAtRequest, r.missionVersionAtRequest, r.actor]),
      [['review:submit', 'review', 1, 'automation']]);
  });
}

test('lead refreshes stale actions and does not retry identical admission refusals (PX-0095.10)', async t => {
  const card = makeCard({ commands: [activeCommand] });
  const lead = leadFixture(t, card, { refuse: () => rejected('validation', 'Action no longer admitted') });
  const [stale] = await lead.port.attention();
  lead.update(makeCard({ status: 'review', lane: 'review', commands: [reviewCommand] }));
  const refused = await lead.port.runAction(stale.missionId, stale.action!, stale);
  assert.match(refused?.detail ?? '', /Mission facts changed before admission.*px review/);
  assert.deepEqual(lead.requests.map(request => request.missionVersionAtRequest), [1]);
  const [result] = await superviseFleet(lead.port, { pollMs: 1 });
  assert.match(result.summary, /px review.*was refused.*Action no longer admitted/);
  assert.doesNotMatch(result.summary, /Current action:/, 'unchanged facts must not re-advertise the refused command');
  assert.equal(result.steps.filter(step => step.includes('board offers px review')).length, 1);
  assert.equal(lead.requests.length, 2, 'the same facts cannot spend a transient retry or a recovery launch');
});

test('watching Lead retries only after observing restored reviewer authority at the same Mission version (TASK-2882.01 F8)', async t => {
  const card = makeCard({ status: 'review', lane: 'review', commands: [reviewCommand] });
  let submissions = 0;
  const guidance = 'Restore the blocked reviewer before resuming';
  const lead = leadFixture(t, card, { refuse: () => ++submissions === 1 ? failure('conflict', guidance) : null });
  const stop = new AbortController();
  const blocked: MissionCard = { ...card, reviewRecovery: { action: 'operator-decision', guidance, evidence: [], humanStop: null } };
  let reads = 0;
  const port: SupervisorPort = { ...lead.port, attention: async () => {
    reads++;
    if (reads === 3) { lead.update(blocked, false); }
    if (reads === 5) { lead.update(card, false); }
    if (reads > 5) { return []; }
    const queue = await lead.port.attention();
    assert.equal(queue[0]?.missionVersion, 1);
    if (reads >= 2 && reads < 5) { assert.equal(submissions, 1); }
    return queue;
  } };
  const [result] = await superviseFleet(port, { keepWatching: true, pollMs: 1, signal: stop.signal,
    onPass: pass => { if (pass === 8) { stop.abort(); } } });
  assert.equal(submissions, 2);
  assert.equal(result.steps.filter(step => step.includes('board offers px review')).length, 2);
  assert.deepEqual(lead.requests.map(request => request.missionVersionAtRequest), [1, 1]);
  assert.equal(lead.events.filter(event => event === 'wait').length, 1);
});

test('watching Lead retries after intervening reviewer ownership leaves the queue and settles (TASK-2882.01 F14)', async t => {
  const card = makeCard({ status: 'review', lane: 'review', commands: [reviewCommand] });
  let submissions = 0;
  const lead = leadFixture(t, card, { refuse: () => {
    if (++submissions !== 1) { return null; }
    return failure('conflict', 'Wait for the competing reviewer to finish');
  } });
  const stop = new AbortController();
  const live: MissionCard = { ...card, liveSession: { missionId: card.id, family: agentFamily('claude') } };
  let reads = 0;
  const port: SupervisorPort = { ...lead.port, attention: async () => {
    reads++;
    if (reads === 3) { lead.update(live, false); }
    if (reads === 5) { lead.update(card, false); }
    if (reads > 5) { return []; }
    const queue = await lead.port.attention();
    if (reads === 3 || reads === 4) {
      assert.deepEqual(queue, []);
      assert.equal(submissions, 1);
    }
    return queue;
  } };
  const [result] = await superviseFleet(port, { keepWatching: true, pollMs: 1, signal: stop.signal,
    onPass: pass => { if (pass === 8) { stop.abort(); } } });
  assert.equal(submissions, 2);
  assert.equal(result.steps.filter(step => step.includes('board offers px review')).length, 2);
  assert.deepEqual(lead.requests.map(request => request.missionVersionAtRequest), [1, 1]);
  assert.equal(lead.events.filter(event => event === 'wait').length, 1);
});

for (const action of ['refuse-unconfirmed', 'stop-and-confirm', 'acknowledge-and-resume'] as const) {
  test(`lead rechecks ${action} before forwarding at the same Mission version (PX-0095.10)`, async t => {
    const card = makeCard({ commands: [activeCommand, reviewCommand] });
    const lead = leadFixture(t, card);
    const guidance = 'Review recovery facts changed after the queue read';
    const port: SupervisorPort = { ...lead.port, attention: async () => {
      const queue = await lead.port.attention();
      assert.equal(queue[0]?.action?.kind, 'active:execute');
      lead.update({ ...card, reviewRecovery: { action, guidance, evidence: [], humanStop: null } }, false);
      return queue;
    } };
    const [result] = await superviseFleet(port, { once: true });
    assert.match(result.summary, action === 'acknowledge-and-resume' ? /Current Board action: px review/ : /Review recovery facts changed/);
    assert.deepEqual(lead.events, [], 'unchanged Mission version cannot authorize a stale action');
    assert.equal((await lead.port.attention())[0]?.missionVersion, 1);
    if (action === 'acknowledge-and-resume') {
      await superviseFleet(lead.port, { once: true });
      await Promise.all(lead.forwards);
      assert.deepEqual(lead.requests.map(request => request.kind), ['review:submit']);
    }
  });
}

test('lead reconsiders changed facts and retains the transient retry bound (PX-0095.10)', async t => {
  const approval = makeCard({ status: 'done', lane: 'done', closed: true });
  let attempts = 0;
  const lead = leadFixture(t, makeCard({ commands: [activeCommand] }), {
    refuse: () => {
      attempts++;
      if (attempts === 1) {
        lead.update(makeCard({ status: 'review', lane: 'review', commands: [reviewCommand] }));
        return failure('conflict', 'Mission facts changed before admission');
      }
      return attempts === 2 ? failure('unavailable', 'Temporary adapter failure') : null;
    },
    wait: async () => { lead.update(approval); return completed({}); },
  });
  const [result] = await superviseFleet(lead.port, { pollMs: 1 });
  await Promise.all(lead.forwards);
  assert.equal(result.outcome, 'cleared');
  assert.deepEqual(lead.requests.map(request => request.kind), ['active:execute', 'review:submit', 'review:submit']);
});

test('lead waits for live ownership and leaves an exhausted approved review with the operator (PX-0095.10)', async t => {
  const card = makeCard({ lane: 'review', status: 'review', reviewPhase: 'approved', reviewApproved: true,
    commands: [reviewCommand], reviewRecovery: { action: 'acknowledge-and-resume', humanStop: 'action limit 40 reached',
      guidance: 'Operator can run px review with bounded headroom', evidence: [] } });
  const lead = leadFixture(t, card);
  const [stopped] = await superviseFleet(lead.port, { once: true });
  assert.equal(stopped.outcome, 'human');
  assert.match(stopped.summary, /operator.*px review/);
  assert.deepEqual(lead.requests, []);
  lead.update({ ...card, workflowOperation: { phase: 'stopping', id: 'pending-stop' } as MissionCard['workflowOperation'],
    reviewRecovery: { action: 'refuse-unconfirmed', humanStop: 'action limit 40 reached',
      guidance: 'Wait for pending-stop settlement', evidence: [] } });
  const [waiting] = await superviseFleet(lead.port, { once: true });
  assert.equal(waiting.outcome, 'open');
  assert.match(waiting.summary, /pending-stop.*settlement/);
  assert.deepEqual(lead.requests, []);
});

test('named Lead reports a live or unconfirmed Review even when the attention queue is empty (PX-0095.10)', async t => {
  const card = makeCard({ lane: 'review', status: 'review', rawStatus: 'review', reviewPhase: 'reviewing',
    commands: [reviewCommand], reviewLiveness: 'live',
    currentWork: { operationId: 'live-review', phase: 'review', summary: 'Reviewer is running',
      agent: agentFamily('codex'), updatedAt: '2026-08-30T00:00:00.000Z', freshness: 'live' } });
  const lead = leadFixture(t, card);
  assert.deepEqual(await lead.port.attention(), []);

  const live: string[] = [];
  assert.equal(await createLeadCommand(lead.port, line => live.push(line))([card.id, '--once']), 0);
  assert.match(live.join('\n'), /waiting on owned work.*Reviewer is running/);

  const unreadable = { ...lead.port, liveness: async () => { throw new Error('Review ownership is unreadable'); } };
  const waiting: string[] = [];
  assert.equal(await createLeadCommand(unreadable, line => waiting.push(line))([card.id, '--dry-run']), 0);
  assert.match(waiting.join('\n'), /waiting on owned work.*the current work could not be confirmed/);
  assert.deepEqual(lead.events, []);
});
