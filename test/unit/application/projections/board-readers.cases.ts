import { webProjection } from '../../../fixtures/web-projection.js';
import { activitySnapshots } from '../../../fixtures/execution-activity.js';
import { projectMissionActivity } from '../../../../src/application/projections/mission-activity.js';
import type { WorkflowOperation } from '../../../../src/domain/workflow-operation.js';
import { makeCard as fixtureCard } from '../../../fixtures/board-projection.js';
import { missionOutcome } from '../../../fixtures/mission-outcome.js';
import { fixtureMission, pendingReview } from '../../../fixtures/mission-builders.js';
import { repositoryId as fixtureRepositoryId } from '../../../../src/domain/repository.js';
import { missionId as fixtureMissionId } from '../../../../src/domain/mission.js';
import { agentFamily as fixtureAgentFamily } from '../../../../src/domain/agents.js';
// Historical regression provenance: TASK-2375.

import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type { GateState } from '../../../../src/application/projections/gate-observation.js';
import type { SourceFact } from '../../../../src/application/contracts.js';
import { BoardProjectionBuilder, checkProjectionStaleness, filterCompletedMissions, type AgentReadAdapter, type GateReadAdapter, type GitReadAdapter, type MissionReadAdapter, type OperationLogReadAdapter, type ReviewReadAdapter } from '../../../../src/application/projections/board-readers.js';
import type { BoardProjectionOptions } from '../../../../src/application/projections/board-readers.js';
import type { ProcessLivenessProbe } from '../../../../src/domain/execution-activity.js';
import type { ExecutionActivityReadPort } from '../../../../src/application/ports/execution-activity.js';
import type { MetricsReadAdapter } from '../../../../src/application/projections/metrics-read-adapter.js';
import { attentionQueue, attentionRank, type MissionCard } from '../../../../src/application/projections/mission-board.js';
import { agentFamily, type AgentFamily } from '../../../../src/domain/agents.js';
import type { AgentAvailability } from '../../../../src/domain/agents.js';
import { missionId, missionLabels, type Mission } from '../../../../src/domain/mission.js';
import type { MissionId, MissionStatus } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { buildBoardMetrics } from '../../../../src/application/projections/board.js';
import type { RepositoryId } from '../../../../src/domain/repository.js';
import { changeRevision, reviewFindingId, type Review, type ReviewRound } from '../../../../src/domain/review.js';

// ── Board readers ──

const repo = repositoryId('parallix');
const id1 = missionId('task-0001');
const id2 = missionId('task-0002');
const id3 = missionId('task-0003');

// ---------------------------------------------------------------------------
// Mock adapters
// ---------------------------------------------------------------------------

function makeMissionAdapter(missions: Mission[] | null = null): MissionReadAdapter {
  const missionList = missions ?? [];
  return {
    async loadAllMissions() { return missionList; },
    async loadMission(id: typeof id1) { return missionList.find((m) => m.id === id) ?? null; },
    getSourceFacts() {
      return [{ source: 'task-markdown', status: 'fresh' as const, value: 'loaded' }];
    },
  };
}

function makeReviewAdapter(review: Review | null = null): ReviewReadAdapter {
  return {
    async loadReviews(ids) { return new Map(ids.map((id) => [id, { review, approval: null }])); },
  };
}

function makeGateAdapter(status: GateState = 'passed'): GateReadAdapter {
  return {
    async observeGate() { return status; },
  };
}

function makeAgentAdapter(): AgentReadAdapter {
  return {
    async loadAgentAvailability() { return [{ family: agentFamily('codex'), launcherAvailable: true, block: { kind: 'none' } }]; },
    async loadAssignedAgent() { return agentFamily('codex'); },
  };
}

function makeGitAdapter(headCommit = 'abc123'): GitReadAdapter {
  return {
    async loadRepositoryId() { return repo; },
    async loadHeadCommit() { return headCommit; },
  };
}

function makeOperationLogAdapter(): OperationLogReadAdapter {
  return {
    async loadOperationLog() { return []; },
  };
}
const skipSeries = () => ({ series: [], missingHistoryFallback: 'skip' as const });
const settle = () => new Promise<void>(resolve => setImmediate(resolve));
function historicalMetrics(throughput?: number) { return buildBoardMetrics({
  cumulativeFlow: skipSeries(), medianStateTimes: skipSeries(), reviewBounceRate: skipSeries(),
  throughput: throughput === undefined ? skipSeries() : { series: [{ at: '2026-11-12T00:00:00Z', value: throughput }], missingHistoryFallback: 'skip' },
}); }

// ---------------------------------------------------------------------------
// BoardProjectionBuilder integration tests
// ---------------------------------------------------------------------------

test('BoardProjectionBuilder builds projection with repository identity and stages', async () => {
  const missions = [
    fixtureMission(String(id1), { id: id1, repositoryId: repo, title: 'Mission 1', labels: missionLabels(['user_value']), status: 'active' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
    fixtureMission(String(id2), { id: id2, repositoryId: repo, title: 'Mission 2', labels: missionLabels(['bug']), status: 'backlog' as const, closedAt: null, assignee: null, checkpoints: [], review: null, netEngineeringLines: null }),
  ];
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter(missions),
    makeReviewAdapter(),
    makeGateAdapter(),
    makeAgentAdapter(),
    makeGitAdapter(),
    makeOperationLogAdapter(),
  );
  const projection = await builder.build();

  assert.equal(projection.repositoryId, repo);
  assert.equal(projection.stages.length, 6);
  assert.equal(projection.stages.find((s) => s.lane === 'active')?.count, 1);
  assert.equal(projection.stages.find((s) => s.lane === 'backlog')?.count, 1);
});

test('completed-mission retention keeps inclusive UTC days and preserves missing delivery evidence (TASK-2645)', () => {
  const now = Date.parse('2026-10-04T12:00:00.000Z');
  const done = (id: string, closedAt: string) => (fixtureMission(String(missionId(id)), {
    id: missionId(id), repositoryId: repo, title: id, labels: missionLabels([]),
    status: 'done' as const, closedAt, assignee: null, checkpoints: [], review: null, netEngineeringLines: null,
  }));
  const visible = filterCompletedMissions([
    done('task-recent', '2026-09-28T00:00:00.000Z'),
    done('task-old', '2026-09-27T23:59:59.999Z'),
    done('task-unknown-date', 'not-a-date'),
    fixtureMission(String(missionId('task-active')), { id: missionId('task-active'), repositoryId: repo, title: 'active', labels: missionLabels([]), status: 'active' as const, closedAt: null, assignee: null, checkpoints: [], review: null, netEngineeringLines: null }),
  ], 7, now, new Map([[missionId('task-recent'), '2026-09-28T00:00:00Z'], [missionId('task-old'), '2026-09-27T23:59:59.999Z']]), 'UTC');
  assert.deepEqual(visible.map(mission => mission.id), [missionId('task-recent'), missionId('task-unknown-date'), missionId('task-active')]);
});

test('BoardProjectionBuilder applies its configured completed-mission retention before dependent reads (TASK-2645)', async () => {
  const recent = fixtureMission(String(missionId('task-recent')), { id: missionId('task-recent'), repositoryId: repo, title: 'recent', labels: missionLabels([]), status: 'done' as const, closedAt: '2026-09-28T12:00:00.000Z', assignee: null, checkpoints: [], review: null, netEngineeringLines: null });
  const old = fixtureMission(String(missionId('task-old')), { id: missionId('task-old'), repositoryId: repo, title: 'old', labels: missionLabels([]), status: 'done' as const, closedAt: '2026-09-20T12:00:00.000Z', assignee: null, checkpoints: [], review: null, netEngineeringLines: null });
  let reviewed: readonly string[] = [];
  let metricStates: readonly string[] = [];
  const reviews: ReviewReadAdapter = { async loadReviews(ids) { reviewed = ids; return new Map(); } };
  const projection = await new BoardProjectionBuilder(
    makeMissionAdapter([recent, old]), reviews, makeGateAdapter(), makeAgentAdapter(), makeGitAdapter(), makeOperationLogAdapter(),
    {
      completedMissionRetentionDays: 7,
      now: () => Date.parse('2026-10-04T12:00:00.000Z'),
      metricsAdapter: {
        async readOutcomes() { return [missionOutcome({ missionId: recent.id, closedAt: '2026-09-28T00:00:00Z' }), missionOutcome({ missionId: old.id, closedAt: '2026-09-20T00:00:00Z' })]; },
        async buildMetrics(states) {
          metricStates = [...states.keys()];
          return historicalMetrics();
        },
      },
    },
  ).build();
  assert.deepEqual(projection.stages.find(stage => stage.lane === 'done')?.cards.map(card => card.id), [recent.id]);
  assert.deepEqual(reviewed, [recent.id]);
  await settle();
  assert.deepEqual(metricStates, [recent.id, old.id], 'retention is a presentation filter, not a metrics filter');
});

test('BoardProjectionBuilder projects the review loaded by its review adapter', async () => {
  const missions = [
    fixtureMission(String(id1), { id: id1, repositoryId: repo, title: 'Mission 1', labels: missionLabels(['bug']), status: 'review' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
  ];
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter(missions),
    makeReviewAdapter({
      rounds: [{
        number: 2,
        subject: { change: { kind: 'local-branch', sourceBranch: 'mission/task-0001', targetBranch: 'main' }, revision: changeRevision('reviewed-revision') },
        reviewer: agentFamily('codex'),
        implementer: agentFamily('custom'),
        startedAt: '2026-08-04T12:00:00.000Z',
        decision: null,
        response: null,
        phase: 'reviewing',
        disposition: null,
        reviewerRetryCount: 0,
        implementerRetryCount: 0,
      }],
      intervention: null,
      stageLaunches: [],
      reviewEvents: [],
    }),
    makeGateAdapter(),
    makeAgentAdapter(),
    makeGitAdapter(),
    makeOperationLogAdapter(),
  );

  const projection = await builder.build();

  assert.equal(projection.attentionQueue[0].card.reviewPhase, 'reviewing');
  assert.equal(projection.attentionQueue[0].card.reviewRound, 2);
});

test('BoardProjectionBuilder projects review actions from one stored-record read and keeps unreadable history unknown (TASK-2859.21)', async () => {
  const mission = (missionId: string) => fixtureMission(missionId, { id: id1, repositoryId: repo, title: missionId, labels: missionLabels(['bug']), status: 'review' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null });
  const missions = [mission('task-0001'), { ...mission('task-0002'), id: missionId('task-0002') }];
  const record = (missionId: string, actionSequence: number, limit: number) => ({
    schemaVersion: 1 as const, repositoryId: 'repo-board', missionId: missionId as never,
    changeIdentity: 'rev', action: 'agent' as const, correlation: `c${actionSequence}`,
    actionSequence, configuredLimit: limit, idempotencyKey: `k${missionId}${actionSequence}`, recordedAt: '2026-11-23T10:00:00.000Z',
    failureReason: actionSequence >= limit ? { version: 1, code: 'review-action-limit', source: 'lifecycle' as const } : null,
  });
  const build = (limitForMission?: (_id: typeof id1) => number | null, loadActions?: () => Promise<readonly ReturnType<typeof record>[]>) => new BoardProjectionBuilder(
    makeMissionAdapter(missions), makeReviewAdapter(), makeGateAdapter(), makeAgentAdapter(), makeGitAdapter(), makeOperationLogAdapter(),
    limitForMission && loadActions ? { reviewActions: { limitForMission, loadActions } } : undefined).build();
  let reads = 0;
  const cards = (await build(id => id === id1 ? 3 : 7, async () => {
    reads += 1;
    return [record('task-0001', 1, 3), record('task-0001', 2, 3), record('task-0001', 3, 3)];
  }))
    .stages.flatMap(stage => stage.cards);
  assert.equal(reads, 1, 'one stored-record read serves every card');
  const byId = new Map(cards.map(card => [card.id, card.reviewActions]));
  assert.deepEqual(byId.get(missionId('task-0001')), { used: 3, limit: 3, limitHit: { actionSequence: 3, limit: 3, recordedAt: '2026-11-23T10:00:00.000Z' } });
  assert.deepEqual(byId.get(missionId('task-0002')), { used: 0, limit: 7, limitHit: null }, 'a readable history without actions is zero');
  const atCount = (await build(() => 2, async () => [{ ...record('task-0001', 2, 2), failureReason: null }])).stages.flatMap(stage => stage.cards);
  assert.equal(atCount[0].reviewActions?.limitHit, null, 'a count at the limit is not a recorded hit');
  const unreadable = (await build(() => 3, async () => { throw new Error('history unreadable'); })).stages.flatMap(stage => stage.cards);
  assert.ok(unreadable.every(card => card.reviewActions === null), 'an unreadable history is unknown, never zero');
  assert.ok((await build()).stages.flatMap(stage => stage.cards).every(card => card.reviewActions === null), 'no read adapter leaves actions unknown');
});

test('BoardProjectionBuilder preserves populated reviews and projects a human turn from one batch read (TASK-2859.15)', async () => {
  const ids = ['task-2401-none', 'task-2401-progress', 'task-2401-changes', 'task-2401-approved'].map(missionId);
  const subject = (id: typeof ids[number], revision: string, pullRequest = false) => ({
    change: pullRequest
      ? { kind: 'pull-request' as const, provider: 'forgejo', id: '42', url: 'https://forgejo.test/pulls/42', sourceBranch: `mission/${id}`, targetBranch: 'main' }
      : { kind: 'local-branch' as const, sourceBranch: `mission/${id}`, targetBranch: 'main' },
    revision: changeRevision(revision),
  });
  const round = (id: typeof ids[number], overrides: Partial<ReviewRound> = {}): ReviewRound => ({
    number: 1,
    subject: subject(id, `revision-${id}`),
    reviewer: agentFamily('codex'),
    implementer: agentFamily('custom'),
    startedAt: '2026-08-23T08:00:00.000Z',
    decision: null,
    response: null,
    phase: 'reviewing' as const,
    disposition: null,
    reviewerRetryCount: 0,
    implementerRetryCount: 0,
    ...overrides,
  });
  const findingId = reviewFindingId('task-2401-finding');
  const disputedFindingId = reviewFindingId('task-2401-disputed');
  const changesReview: Review = {
    rounds: [
      round(ids[2], {
        decision: { kind: 'changes-requested', decidedAt: '2026-08-23T08:10:00.000Z', comment: 'Fix it', findings: [{ id: findingId, summary: 'Broken projection', location: null }, { id: disputedFindingId, summary: 'Out of scope', location: null }] },
        response: { kind: 'resolved', respondedAt: '2026-08-23T08:20:00.000Z', resolutions: [{ findingId, kind: 'fixed', evidence: 'Covered by regression' }, { findingId: disputedFindingId, kind: 'disputed', rationale: 'Tracked separately' }], resultingRevision: changeRevision('revision-fixed') },
        phase: 'pending-approval',
        disposition: 'CHANGES_MADE',
      }),
      round(ids[2], { number: 2, subject: subject(ids[2], 'revision-fixed'), phase: 'reviewing' }),
    ],
    intervention: null,
    stageLaunches: [],
    reviewEvents: [
      { position: 1, eventType: 'blocked_publication', roundNumber: 1, phase: 'approved', actor: 'workflow', content: '', disposition: null, verdict: null, itemDispositions: null, blockedReason: 'external-formal-approval-owed', followUpReference: null, createdAt: '2026-08-23T09:01:00.000Z' },
      { position: 2, eventType: 'human_note', roundNumber: 1, phase: 'fixing', actor: 'operator', content: 'Keep the correction.', disposition: null, verdict: null, itemDispositions: null, blockedReason: null, followUpReference: 'forgejo:review:42', createdAt: '2026-08-23T09:02:00.000Z' },
    ],
  };
  const approvedSubject = subject(ids[3], 'approved-revision', true);
  const approvedReview: Review = {
    rounds: [round(ids[3], {
      subject: approvedSubject,
      decision: { kind: 'approved', decidedAt: '2026-08-23T09:00:00.000Z', comment: null, source: { kind: 'provider', provider: 'forgejo' } },
      phase: 'approved',
      disposition: 'APPROVED',
    })],
    intervention: null,
    stageLaunches: [],
    reviewEvents: [],
  };
  const reviews = new Map([
    [ids[0], { review: null, approval: null }],
    [ids[1], { review: { rounds: [round(ids[1])], intervention: null, stageLaunches: [], reviewEvents: [] } as Review, approval: null }],
    [ids[2], { review: changesReview, approval: null }],
    [ids[3], { review: approvedReview, approval: { subject: approvedSubject, approvedAt: '2026-08-23T09:00:00.000Z' } }],
  ]);
  let batchCalls = 0;
  const previewed: string[] = [];
  const missions = ids.map((id) => ({ id, repositoryId: repo, title: id, labels: missionLabels([]), status: 'review' as const, closedAt: null, assignee: agentFamily('custom'), checkpoints: [], review: null, netEngineeringLines: null }));
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter(missions),
    { async loadReviews(requested) { batchCalls += 1; assert.deepEqual(requested, ids); return reviews; } },
    makeGateAdapter(), makeAgentAdapter(), makeGitAdapter(), makeOperationLogAdapter(),
    { policyPreview: async mission => { previewed.push(mission.id); return { action: mission.id === ids[3] ? 'human' : 'agent', failure: null }; } },
  );

  const projection = await builder.build();
  const cards = new Map(projection.stages.flatMap((stage) => stage.cards).map((card) => [card.id, card]));
  assert.equal(batchCalls, 1);
  assert.deepEqual(previewed, ids.slice(1), 'one preview per open reviewed Mission; a Mission without a review is not previewed');
  assert.equal(cards.get(ids[0])?.reviewRound, null);
  assert.equal(cards.get(ids[1])?.reviewPhase, 'reviewing');
  assert.equal(cards.get(ids[1])?.reviewHistory[0].reviewer, agentFamily('codex'));
  assert.equal(cards.get(ids[1])?.reviewHistory[0].implementer, agentFamily('custom'));
  assert.equal(cards.get(ids[2])?.reviewHistory[0].findingSummaries[0], 'Broken projection');
  assert.equal(cards.get(ids[2])?.reviewHistory[0].findingSummaries[2], 'Human feedback from operator: Keep the correction.');
  assert.equal(cards.get(ids[2])?.reviewHistory[0].disposition, 'CHANGES_MADE');
  assert.equal(cards.get(ids[2])?.approvalOwed, true);
  assert.equal(cards.get(ids[2])?.sameAgentReview, false, 'advisory approval debt is not a same-agent round');
  assert.match(cards.get(ids[2])?.reviewHistory[0].fixes[0] ?? '', /Covered by regression/);
  assert.match(cards.get(ids[2])?.reviewHistory[0].pushbacks[0] ?? '', /Tracked separately/);
  assert.equal(cards.get(ids[3])?.pullRequest?.id, '42');
  assert.equal(cards.get(ids[3])?.reviewApproved, true);
  assert.deepEqual(cards.get(ids[3])?.humanReviewDue, {
    reason: 'policy-selected',
    detail: 'Human review is due because the verification policy selected it.',
  });
  const humanAttention = projection.attentionQueue.find(item => item.missionId === ids[3]);
  assert.deepEqual(humanAttention?.reason, {
    kind: 'human-review', reason: 'policy-selected',
    detail: 'Human review is due because the verification policy selected it.',
  });
  assert.equal(humanAttention?.action, null, 'lead and board automation cannot manufacture the human verdict');
  assert.equal(cards.get(ids[3])?.commands.find(({ command }) => command === 'integrate')?.enabled, true);

  reviews.set(ids[3], { review: approvedReview, approval: { subject: subject(ids[3], 'different-revision', true), approvedAt: '2026-08-23T09:00:00.000Z' } });
  const mismatched = await builder.build();
  const approvedCard = mismatched.stages.flatMap((stage) => stage.cards).find(({ id }) => id === ids[3]);
  assert.equal(approvedCard?.reviewApproved, false);
  assert.equal(approvedCard?.commands.find(({ command }) => command === 'integrate')?.enabled, false);
});

test('BoardProjectionBuilder attentionQueue excludes reasonless cards', async () => {
  const missions = [
    fixtureMission(String(id3), { id: id3, repositoryId: repo, title: 'Active', labels: missionLabels(['a']), status: 'active' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
    fixtureMission(String(id1), { id: id1, repositoryId: repo, title: 'Review', labels: missionLabels(['a']), status: 'review' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
    fixtureMission(String(id2), { id: id2, repositoryId: repo, title: 'Backlog', labels: missionLabels(['a']), status: 'backlog' as const, closedAt: null, assignee: null, checkpoints: [], review: null, netEngineeringLines: null }),
  ];
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter(missions),
    makeReviewAdapter(),
    makeGateAdapter(),
    makeAgentAdapter(),
    makeGitAdapter(),
    makeOperationLogAdapter(),
  );
  const projection = await builder.build();

  // The review mission (rank 2) and the stranded active mission (rank 2, no
  // live work) are queued; the reasonless backlog card is excluded.
  const queueIds = projection.attentionQueue.map((item) => item.missionId);
  assert.deepEqual(queueIds, [id1, id3]);
});

test('BoardProjectionBuilder wipCounts reflects all missions', async () => {
  const missions = [
    fixtureMission(String(id1), { id: id1, repositoryId: repo, title: 'Active', labels: missionLabels(['a']), status: 'active' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
    fixtureMission(String(id2), { id: id2, repositoryId: repo, title: 'Active 2', labels: missionLabels(['a']), status: 'active' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
    fixtureMission(String(id3), { id: id3, repositoryId: repo, title: 'Review', labels: missionLabels(['a']), status: 'review' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
  ];
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter(missions),
    makeReviewAdapter(),
    makeGateAdapter(),
    makeAgentAdapter(),
    makeGitAdapter(),
    makeOperationLogAdapter(),
  );
  const projection = await builder.build();

  const counts = Object.fromEntries(projection.wipCounts.map((w) => [w.lane, w.count]));
  assert.equal(counts.active, 2);
  assert.equal(counts.review, 1);
  assert.equal(counts.backlog, 0);
});

test('BoardProjectionBuilder includes source facts from mission adapter', async () => {
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter([]),
    makeReviewAdapter(),
    makeGateAdapter(),
    makeAgentAdapter(),
    makeGitAdapter(),
    makeOperationLogAdapter(),
  );
  const projection = await builder.build();
  assert.equal(projection.sourceFacts.length, 1);
  assert.equal(projection.sourceFacts[0].source, 'task-markdown');
  assert.equal(projection.sourceFacts[0].status, 'fresh');
});

test('BoardProjectionBuilder includes default metrics with skip fallback', async () => {
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter([]),
    makeReviewAdapter(),
    makeGateAdapter(),
    makeAgentAdapter(),
    makeGitAdapter(),
    makeOperationLogAdapter(),
  );
  const projection = await builder.build();
  assert.equal(projection.metrics.cumulativeFlow.missingHistoryFallback, 'skip');
  assert.equal(projection.metrics.medianStateTimes.missingHistoryFallback, 'skip');
  assert.equal(projection.metrics.throughput.missingHistoryFallback, 'skip');
  assert.equal(projection.metrics.reviewBounceRate.missingHistoryFallback, 'skip');
});

// ---------------------------------------------------------------------------
// Gate status integration
// ---------------------------------------------------------------------------

test('BoardProjectionBuilder queues a gate-failed mission behind its runnable resume', async () => {
  const missions = [
    fixtureMission(String(id1), { id: id1, repositoryId: repo, title: 'Active', labels: missionLabels(['a']), status: 'active' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
    fixtureMission(String(id2), { id: id2, repositoryId: repo, title: 'Active 2', labels: missionLabels(['a']), status: 'active' as const, closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null, netEngineeringLines: null }),
  ];
  const gateAdapter: GateReadAdapter = {
    async observeGate(mission) {
      return mission.id === id1 ? 'failed' : 'passed';
    },
  };
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter(missions),
    makeReviewAdapter(),
    gateAdapter,
    makeAgentAdapter(),
    makeGitAdapter(),
    makeOperationLogAdapter(),
  );
  const projection = await builder.build();

  const failed = projection.stages.flatMap((stage) => stage.cards).find((card) => card.id === id1);
  assert.equal(failed?.gate, 'failed');
  assert.equal(attentionRank(failed!), 1);
  // A failed gate is the top attention reason, and `px active` resumes the
  // mission — so it is queued with that runnable action, never with an
  // action the projection marked unavailable. The second active mission has no
  // live work, so it is queued as stranded at rank 2 behind the gate-failed one.
  assert.deepEqual(projection.attentionQueue.map((item) => item.missionId), [id1, id2]);
  assert.equal(projection.attentionQueue[0]?.action?.kind, 'active:execute');
  const stranded = projection.attentionQueue.find((item) => item.missionId === id2);
  assert.deepEqual(stranded?.reason, { kind: 'orphaned-active', detail: 'Active mission has no live work' });
  assert.equal(stranded?.action?.kind, 'active:execute');
  assert.equal(
    failed?.commands.find((command) => command.command === 'active')?.label,
    'resume ▸',
  );
  // The stranded mission resumes through the same `active` command, labelled
  // for the restart rather than the gate-failed resume.
  const passing = projection.stages.flatMap((stage) => stage.cards).find((card) => card.id === id2);
  const passingActive = passing?.commands.find((command) => command.command === 'active');
  assert.equal(passingActive?.enabled, true);
  assert.equal(passingActive?.label, 'restart ▸');
});

// ---------------------------------------------------------------------------
// checkProjectionStaleness (SC8)
// ---------------------------------------------------------------------------

test('checkProjectionStaleness returns fresh when Git HEAD matches', () => {
  const fact = checkProjectionStaleness('abc123', 'abc123');
  assert.equal(fact.status, 'fresh');
  assert.equal(fact.source, 'git');
  assert.equal(fact.value, 'abc123');
});

test('checkProjectionStaleness returns stale when Git HEAD differs', () => {
  const fact = checkProjectionStaleness('abc123', 'def456');
  assert.equal(fact.status, 'stale');
  assert.equal(fact.value, 'def456');
});

test('checkProjectionStaleness returns stale when no cached HEAD', () => {
  const fact = checkProjectionStaleness(null, 'abc123');
  assert.equal(fact.status, 'stale');
  assert.equal(fact.value, 'abc123');
});

// ---------------------------------------------------------------------------
// Attention ranking tie-breaker: proximity to completion, then severity, then missionId
// ---------------------------------------------------------------------------

test('attention ranking tie-breaker: proximity to completion (lower rank = closer to completion)', () => {
  // done (rank 4) is "completed" but not in active lanes
  // integration (rank 3) is closest to completion among active lanes
  // review (rank 2) is next
  // gate-failed (rank 1) needs attention
  // blocking (rank 0) needs most attention
  const { makeCard } = createCardHelpers();

  const blocking = makeCard(id1, 'active', { blockingReason: 'blocked' });
  const gateFailed = makeCard(id2, 'active', { gate: 'failed' });
  const review = makeCard(id3, 'review');
  const integrate = makeCard(id1, 'integration');
  // A working active mission (a live agent holds the turn) stays rank 4.
  const active = makeCard(id2, 'active', {
    currentWork: { operationId: 'op', phase: 'execute', summary: 'working', agent: agentFamily('codex'), updatedAt: new Date().toISOString(), freshness: 'live' },
  });
  // A stranded active mission (no live work at all) is surfaced at rank 2 so a
  // human recovers it instead of it dwelling in the queue forever.
  const stranded = makeCard(id3, 'active');

  assert.equal(attentionRank(blocking), 0);
  assert.equal(attentionRank(gateFailed), 1);
  assert.equal(attentionRank(review), 2);
  assert.equal(attentionRank(integrate), 3);
  assert.equal(attentionRank(active), 4);
  assert.equal(attentionRank(stranded), 2);
});

test('attention ranking tie-breaker: same rank, different missionId', () => {
  const { makeCard } = createCardHelpers();

  const cards = [
    makeCard(missionId('task-0005'), 'active'),
    makeCard(missionId('task-0001'), 'active'),
    makeCard(missionId('task-0003'), 'active'),
  ];
  const queue = attentionQueue(cards);
  assert.deepEqual(queue.map((c) => c.id), [missionId('task-0001'), missionId('task-0003'), missionId('task-0005')]);
});

test('attention ranking tie-breaker: severity within same lane (blocking > gate-failed)', () => {
  const { makeCard } = createCardHelpers();

  const cards = [
    makeCard(missionId('task-0002'), 'active', { gate: 'failed' }),
    makeCard(missionId('task-0001'), 'active', { blockingReason: 'blocked' }),
    makeCard(missionId('task-0003'), 'active'),
  ];
  const queue = attentionQueue(cards);
  // blocking (rank 0) > gate-failed (rank 1) > active (rank 4)
  assert.deepEqual(queue.map((c) => c.id), [missionId('task-0001'), missionId('task-0002'), missionId('task-0003')]);
});

// ---------------------------------------------------------------------------
// Helper for creating test cards
// ---------------------------------------------------------------------------

function createCardHelpers() {
  function makeCard(
    id: typeof id1,
    lane: 'backlog' | 'refined' | 'active' | 'review' | 'integration' | 'done',
    opts: {
      blockingReason?: string | null;
      gate?: GateState;
      currentWork?: MissionCard['currentWork'];
    } = {},
  ) {
    return fixtureCard({
      id,
      repositoryId: repo,
      title: `Mission ${id}`,
      labels: missionLabels(['user_value']),
      lane,
      status: lane,
      closed: lane === 'done',
      agent: agentFamily('codex'),
      checkpoint: null,
      nextActionText: null,
      gate: opts.gate ?? 'passed',
      pullRequest: null,
      reviewApproved: false,
      currentWork: opts.currentWork ?? null,
      blockingReason: opts.blockingReason ?? null,
      flags: [],
      commands: [],
    });
  }
  return { makeCard };
}

// ── Slow metrics cache reuse — TASK-2375 SC4 (was 2375-sc4.ts) ──
/**
 * TASK-2375 CP-3 — metrics-cache identity and unverifiable process liveness.
 *
 * SC4: Volatile `blockedForMs` must not invalidate slow historical metrics
 * cache on every refresh. Agent availability values must still refresh accurately.
 *
 * SC5: PID-only liveness on non-Linux must be `unverified` and age out via TTL;
 * Linux start-identity checks remain authoritative.
 */
describe("Slow metrics cache reuse — SC4", () => {
  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  const REPO: RepositoryId = fixtureRepositoryId('test-repo') as RepositoryId;
  const MISSION_ID = fixtureMissionId('task-9901') as MissionId;

  function emptyAdapters(): {
    missions: MissionReadAdapter;
    reviews: ReviewReadAdapter;
    gates: GateReadAdapter;
    agents: AgentReadAdapter;
    git: GitReadAdapter;
    operationLog: OperationLogReadAdapter;
  } {
    return {
      missions: {
        loadAllMissions: async () => [] as readonly Mission[],
        loadMission: async () => null,
        getSourceFacts: () => [] as readonly SourceFact<string>[],
      },
      reviews: {
        loadReviews: async (ids) => new Map(ids.map((id) => [id, { review: null, approval: null }])),
      },
      gates: {
        observeGate: async () => 'not-run',
      },
      agents: {
        loadAgentAvailability: async () => [] as readonly AgentAvailability[],
        loadAssignedAgent: async () => null,
      },
      git: {
        loadRepositoryId: async () => REPO,
        loadHeadCommit: async () => 'abc123',
      },
      operationLog: {
        loadOperationLog: async () => [],
      },
    };
  }

  // ---------------------------------------------------------------------------
  // SC4 — metrics cache identity
  // ---------------------------------------------------------------------------

  test('TASK-2375 SC4: repeated refreshes during AgentBlock reuse slow metrics cache', async () => {
    // Prove that buildMetrics called multiple times with changing blockedForMs
    // does not recompute slow metrics — the cache key excludes agentAvailability.
    let metricsAdapterCallCount = 0;
    const metricsAdapter: MetricsReadAdapter = {
      buildMetrics: async (_initialStates, _agentAvailability) => {
        metricsAdapterCallCount += 1;
        return {
          health: { state: 'healthy' },
          provenance: {
            repositoryId: REPO,
            evaluatedWindow: { startedAt: null, endedAt: null },
            sampleSize: 1,
            newestEventTimestamp: null,
            rejectedOrMissingIdentityRowCount: 0,
            adapterSucceeded: true,
          },
          cumulativeFlow: { series: [], missingHistoryFallback: 'skip' },
          cumulativeFlowByState: { series: [], missingHistoryFallback: 'skip' },
          medianStateTimes: { series: [], missingHistoryFallback: 'skip' },
          medianAgentRuntime: { series: [], missingHistoryFallback: 'null' },
          medianCycleTimeByState: { series: [], missingHistoryFallback: 'skip' },
          throughput: { series: [], missingHistoryFallback: 'skip' },
          reviewBounceRate: { series: [], missingHistoryFallback: 'skip' },
          medianAgeByLane: { series: [], missingHistoryFallback: 'skip' },
          agentAvailability: _agentAvailability ?? [],
          bottleneck: {
            sentence: 'test',
            inputs: { lane: null, medianAgeMinutes: null, reviewBounceRate: null },
          },
        };
      },
    };

    const agents: AgentAvailability[] = [
      {
        family: fixtureAgentFamily('codex') as AgentFamily,
        launcherAvailable: true,
        block: { kind: 'until', untilMs: Date.now() + 60_000, reason: 'usage limit' },
      },
    ];

    const adapters = emptyAdapters();
    adapters.missions = {
      ...adapters.missions,
      loadAllMissions: async () => [fixtureMission(MISSION_ID, {
        id: MISSION_ID,
        status: 'active' as MissionStatus,
        title: 'Test',
        labels: [],
        assignee: null,
        checkpoints: [],
        review: null,
        repositoryId: REPO,
      })],
    };
    adapters.agents = {
      ...adapters.agents,
      loadAgentAvailability: async () => agents,
    };

    let tick = 0;
    const options: BoardProjectionOptions = {
      metricsAdapter,
      now: () => Date.now() + (tick += 2_000), // simulate 2s refresh interval
      currentWork: { loadCurrentWork: async () => [], loadMissionCurrentWork: async () => [] } satisfies ExecutionActivityReadPort,
    };

    const builder = new BoardProjectionBuilder(
      adapters.missions,
      adapters.reviews,
      adapters.gates,
      adapters.agents,
      adapters.git,
      adapters.operationLog,
      options,
    );

    // Three refreshes — blockedForMs changes each time but missions unchanged
    await builder.build();
    await builder.build();
    await builder.build();
    await settle();

    assert.equal(
      metricsAdapterCallCount,
      1,
      'slow metrics computed once despite three refreshes with changing blockedForMs',
    );
  });

  test('TASK-2375 SC4: fresh agent availability delivered on cache hit', async () => {
    let metricsAdapterCallCount = 0;
    let callIndex = 0;
    const metricsAdapter: MetricsReadAdapter = {
      buildMetrics: async (_initialStates, agentAvailability) => {
        metricsAdapterCallCount += 1;
        callIndex += 1;
        return {
          health: { state: 'healthy' },
          provenance: {
            repositoryId: REPO,
            evaluatedWindow: { startedAt: null, endedAt: null },
            sampleSize: 1,
            newestEventTimestamp: null,
            rejectedOrMissingIdentityRowCount: 0,
            adapterSucceeded: true,
          },
          cumulativeFlow: { series: [], missingHistoryFallback: 'skip' },
          cumulativeFlowByState: { series: [], missingHistoryFallback: 'skip' },
          medianStateTimes: { series: [], missingHistoryFallback: 'skip' },
          medianAgentRuntime: { series: [], missingHistoryFallback: 'null' },
          medianCycleTimeByState: { series: [], missingHistoryFallback: 'skip' },
          throughput: { series: [], missingHistoryFallback: 'skip' },
          reviewBounceRate: { series: [], missingHistoryFallback: 'skip' },
          medianAgeByLane: { series: [], missingHistoryFallback: 'skip' },
          agentAvailability: agentAvailability ?? [],
          bottleneck: {
            sentence: 'test',
            inputs: { lane: null, medianAgeMinutes: null, reviewBounceRate: null },
          },
        };
      },
    };

    const adapters = emptyAdapters();
    adapters.missions = {
      ...adapters.missions,
      loadAllMissions: async () => [fixtureMission(MISSION_ID, {
        id: MISSION_ID,
        status: 'active' as MissionStatus,
        title: 'Test',
        labels: [],
        assignee: null,
        checkpoints: [],
        review: null,
        repositoryId: REPO,
      })],
    };

    // Agent availability changes between calls (different block untilMs)
    // to prove fresh data is delivered even on cache hit.
    let currentUntilMs = Date.now() + 100_000;
    adapters.agents = {
      ...adapters.agents,
      loadAgentAvailability: async () => [{
        family: fixtureAgentFamily('codex') as AgentFamily,
        launcherAvailable: true,
        block: { kind: 'until', untilMs: currentUntilMs, reason: 'usage limit' },
      }],
    };

    const options: BoardProjectionOptions = {
      metricsAdapter,
      currentWork: { loadCurrentWork: async () => [], loadMissionCurrentWork: async () => [] } satisfies ExecutionActivityReadPort,
    };

    const builder = new BoardProjectionBuilder(
      adapters.missions,
      adapters.reviews,
      adapters.gates,
      adapters.agents,
      adapters.git,
      adapters.operationLog,
      options,
    );

    const projection1 = await builder.build();
    const blockedFor1 = projection1.metrics.agentAvailability[0]?.blockedForMs;
    await settle();

    // Change agent availability (simulate time passing)
    currentUntilMs = Date.now() + 50_000;
    const projection2 = await builder.build();
    const blockedFor2 = projection2.metrics.agentAvailability[0]?.blockedForMs;

    assert.equal(metricsAdapterCallCount, 1, 'slow metrics computed only once (cache hit)');
    assert.ok(
      blockedFor2 < blockedFor1,
      `blockedForMs updated (${blockedFor2} < ${blockedFor1}) — fresh availability on cache hit`,
    );
  });
});

test('DONE retention uses delivery calendar days despite delayed administrative closure (TASK-2685)', () => {
  const done = (id: string, closedAt: string | null) => (fixtureMission(String(missionId(id)), { id: missionId(id), repositoryId: repo, title: id, labels: missionLabels([]), status: 'done', closedAt, assignee: null, checkpoints: [], review: null, netEngineeringLines: null }));
  const missions = [done('task-first', '2026-10-09T12:00:00Z'), done('task-old', '2026-10-08T12:00:00Z'), done('task-unclosed', null), done('task-unknown', '2026-01-01'), done('task-invalid', '2026-01-01')];
  const deliveries = new Map([[missionId('task-first'), '2026-10-02T00:00:00Z'], [missionId('task-old'), '2026-10-01T23:59:59Z'], [missionId('task-unclosed'), '2026-01-01'], [missionId('task-invalid'), 'task-invalid']]);
  for (const instant of ['2026-10-08T00:00:00Z', '2026-10-08T23:59:59Z']) {
    assert.deepEqual(filterCompletedMissions(missions, 7, Date.parse(instant), deliveries, 'UTC').map(m => m.id), ['task-first', 'task-unclosed', 'task-unknown', 'task-invalid']);
  }
  assert.deepEqual(filterCompletedMissions(missions, 8, Date.parse('2026-10-08'), deliveries, 'UTC').map(m => m.id), missions.map(m => m.id));
});

test('DONE cards remain visible when canonical delivery history is unavailable (TASK-2685)', async () => {
  const mission = fixtureMission(String(missionId('task-unknown-delivery')), { id: missionId('task-unknown-delivery'), repositoryId: repo, title: 'unknown', labels: missionLabels([]), status: 'done', closedAt: '2025-01-01T00:00:00Z', assignee: null, checkpoints: [], review: null, netEngineeringLines: null });
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter([mission]), makeReviewAdapter(), makeGateAdapter(), makeAgentAdapter(), makeGitAdapter(), makeOperationLogAdapter(),
    {
      now: () => Date.parse('2026-10-08'), completedMissionRetentionDays: 0,
      metricsAdapter: { readOutcomes: async () => { throw new Error('history unavailable'); }, buildMetrics: async () => { throw new Error('history unavailable'); } },
    },
  );
  const board = await builder.build();
  assert.deepEqual(board.stages.find(stage => stage.lane === 'done')?.cards.map(card => card.id), [mission.id]);
  assert.equal(board.metrics.health.state, 'unavailable');
});

test('current cards do not wait for historical reconstruction and declare freshness (PX-0058.03)', async () => {
  const mission = fixtureMission(String(id1), { id: id1, repositoryId: repo, title: 'Current delivery', labels: missionLabels([]), status: 'active', closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: null });
  let nowMs = Date.parse('2026-11-12T12:00:00Z'); let revision = 'history-v1'; let reconstructions = 0; let aborted = 0;
  const finishes: Array<(metrics: ReturnType<typeof buildBoardMetrics>) => void> = [];
  const metricsAdapter = { async readDeliveryIdentity() { return { deliveries: [], revision }; },
    async buildMetrics(_states: unknown, _availability: unknown, options?: { readonly signal?: AbortSignal }) {
      reconstructions += 1;
      return new Promise<ReturnType<typeof buildBoardMetrics>>((resolve, reject) => { finishes.push(resolve);
        options?.signal?.addEventListener('abort', () => { aborted += 1; reject(options.signal?.reason); }, { once: true }); });
    }
  } as MetricsReadAdapter;
  const builder = new BoardProjectionBuilder(makeMissionAdapter([mission]), makeReviewAdapter(), makeGateAdapter(), makeAgentAdapter(),
    makeGitAdapter(), makeOperationLogAdapter(), { metricsAdapter, now: () => nowMs });
  const result = await Promise.race([builder.build(), new Promise<'historical-timeout'>(resolve => setTimeout(() => resolve('historical-timeout'), 25))]);
  assert.notEqual(result, 'historical-timeout', 'current delivery must not wait for cohort or review-history reconstruction');
  if (result === 'historical-timeout') { return; }
  assert.deepEqual(result.stages.find(stage => stage.lane === 'active')?.cards.map(card => card.id), [id1]);
  assert.equal(result.metrics.analytics?.freshness, 'unavailable'); assert.equal((await builder.build()).metrics.analytics?.freshness, 'unavailable');
  assert.equal(reconstructions, 0, 'the current board response settles before historical reconstruction starts');
  await settle();
  assert.equal(reconstructions, 1, 'an in-budget refresh owns one reconstruction');
  revision = 'history-v2'; await builder.build(); revision = 'history-v3'; await builder.build();
  assert.equal(reconstructions, 1, 'moving evidence queues only the newest revision behind one reconstruction');
  const metrics = historicalMetrics();
  finishes[0](metrics); await settle(); await settle();
  assert.equal(reconstructions, 2, 'completion starts only the newest queued evidence revision');
  finishes[1](metrics); await settle();
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'fresh');

  revision = 'history-v4'; assert.equal((await builder.build()).metrics.analytics?.freshness, 'stale');
  assert.equal(reconstructions, 2); await settle(); assert.equal(reconstructions, 3);
  nowMs += 120_000;
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'stale'); await settle(); await settle();
  assert.equal(reconstructions, 4, 'a hung refresh is cancelled and the newest revision starts after its finite deadline'); assert.equal(aborted, 1);
  nowMs += 300_000; finishes[3](metrics); await settle();
  const fresh = await builder.build(); assert.equal(fresh.metrics.analytics?.freshness, 'fresh');
  assert.equal(fresh.metrics.analytics?.refreshedAt, new Date(nowMs).toISOString(), 'freshness uses completion time');

  revision = 'history-v5';
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'stale');
  assert.equal(reconstructions, 4); await settle();
  assert.equal(reconstructions, 5, 'changed evidence starts one owned background reconstruction');
  builder.cancelPendingBuilds(); await settle();
  assert.equal(aborted, 2, 'closing the projection owner cancels its outstanding historical reconstruction');
});

test('settled one-shot analytics retain stale cache and bound failed retries (PX-0058.03)', async () => {
  const mission = fixtureMission(String(id1), { id: id1, repositoryId: repo, status: 'active' });
  let nowMs = Date.parse('2026-11-12T12:00:00Z'); let revision = 'history-v1'; let identityFails = false; let metricsFail = false; let metricsHang = false; let reconstructions = 0;
  const metricsAdapter = { async readDeliveryIdentity() { if (identityFails) { throw new Error('identity locked'); } return { deliveries: [], revision }; },
    async buildMetrics(_states: unknown, _availability: unknown, options?: { readonly signal?: AbortSignal }) { reconstructions += 1;
      if (metricsHang) { return new Promise<never>((_resolve, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true })); }
      if (metricsFail) { throw new Error('history locked'); } return historicalMetrics(reconstructions); } } as MetricsReadAdapter;
  const builder = new BoardProjectionBuilder(makeMissionAdapter([mission]), makeReviewAdapter(), makeGateAdapter(), makeAgentAdapter(),
    makeGitAdapter(), makeOperationLogAdapter(), { metricsAdapter, now: () => nowMs, historicalRefreshTimeoutMs: 2 });
  const settled = await builder.build({ settleHistoricalAnalytics: true });
  assert.equal(settled.metrics.analytics?.freshness, 'fresh'); assert.equal(settled.metrics.throughput.series[0]?.value, 1);
  identityFails = true; const stale = await builder.build();
  assert.equal(stale.metrics.analytics?.freshness, 'stale'); assert.equal(stale.metrics.throughput.series[0]?.value, 1); assert.match(stale.metrics.analytics?.reason ?? '', /identity/i);
  identityFails = false; revision = 'history-v2'; metricsFail = true; await builder.build(); await settle();
  await builder.build(); await builder.build(); assert.equal(reconstructions, 2, 'one failed evidence key waits for its retry window');
  nowMs += 30_000; await builder.build(); await settle(); assert.equal(reconstructions, 3, 'the failed key retries after the bounded interval');
  metricsFail = false; metricsHang = true; revision = 'history-v3'; const timed = await builder.build({ settleHistoricalAnalytics: true });
  assert.equal(timed.metrics.analytics?.freshness, 'stale'); assert.match(timed.metrics.analytics?.reason ?? '', /deadline/);
});

test('historical cache invalidates on durable revisions, reviews and checkpoints while warm cards stay independent (PX-0058.03)', async () => {
  let current = fixtureMission(String(id1), { id: id1, repositoryId: repo, status: 'active', checkpoints: [], review: null });
  let revision = 'evidence-v1';
  let reconstructions = 0;
  const missions: MissionReadAdapter = { async loadAllMissions() { return [current]; },
    async loadMission(id) { return id === current.id ? current : null; },
    getSourceFacts() { return []; },
  };
  const metricsAdapter: MetricsReadAdapter = {
    async readDeliveryIdentity() { return { deliveries: [], revision }; },
    async buildMetrics() { reconstructions += 1; return historicalMetrics(reconstructions); },
  };
  const builder = new BoardProjectionBuilder(missions, makeReviewAdapter(), makeGateAdapter(), makeAgentAdapter(),
    makeGitAdapter(), makeOperationLogAdapter(), { metricsAdapter, now: () => Date.parse('2026-11-12T12:00:00Z') });
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'unavailable');
  await settle();
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'fresh');
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'fresh');
  assert.equal(reconstructions, 1, 'unchanged warm reads reuse the historical summary');

  current = { ...current, checkpoints: fixtureMission(String(id1)).checkpoints };
  const checkpointChanged = await builder.build();
  assert.equal(checkpointChanged.metrics.analytics?.freshness, 'stale');
  assert.deepEqual(checkpointChanged.stages.find(stage => stage.lane === 'active')?.cards.map(card => card.id), [id1]);
  assert.equal(reconstructions, 1, 'checkpoint reconstruction starts after the current board response');
  await settle(); assert.equal(reconstructions, 2, 'checkpoint evidence invalidates history without changing mission status');
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'fresh');

  current = { ...current, review: pendingReview(String(id1)) };
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'stale');
  assert.equal(reconstructions, 2);
  await settle(); assert.equal(reconstructions, 3, 'review evidence invalidates history without changing mission status');
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'fresh');

  revision = 'evidence-v2';
  assert.equal((await builder.build()).metrics.analytics?.freshness, 'stale');
  assert.equal(reconstructions, 3);
  await settle(); assert.equal(reconstructions, 4, 'the application-port evidence revision invalidates history');
});

test('board and focused reads pass the current owner into execution while done history stays complete (TASK-2769 F1)', async () => {
  const { workflowOperation } = await import('../../../../src/domain/workflow-operation.js');
  const owner = workflowOperation({ id: 'current-owner', repositoryId: repo, missionId: id1, requestKey: 'request', command: 'active:execute',
    generation: 0, phase: 'accepted', providerStarted: false, agent: 'codex', reviewer: null, originalStatus: 'active', previousAssignee: null,
    owner: null, createdAt: '2026-10-16T10:00:00Z', updatedAt: '2026-10-16T10:00:00Z', reason: null });
  const calls: string[] = [];
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter([fixtureMission(id1, { repositoryId: repo, status: 'active' }), fixtureMission(id2, { repositoryId: repo, status: 'done' })]),
    makeReviewAdapter(), makeGateAdapter(), makeAgentAdapter(), makeGitAdapter(), makeOperationLogAdapter(), {
      workflowOperations: {
        async latestByMission() { calls.push('owners'); return [owner]; },
        async latest() { calls.push('owner'); return owner; },
      },
      providerExecution: { observe(scope, currentOperationId) {
        calls.push(`observe:${scope.missionId}`);
        assert.equal(currentOperationId, scope.missionId === id1 ? owner.id : undefined);
        return { observedAt: new Date().toISOString(), limitations: [], recordedOperationIds: [owner.id],
          invocations: scope.missionId === id1 ? [{ runId: 'execute-codex-a1-current', family: agentFamily('codex'), operationId: owner.id }] : [] };
      } },
    },
  );
  const board = await builder.build();
  assert.equal(board.metrics.agentAvailability[0].runningSessions, 1);
  assert.equal(board.stages.flatMap(stage => stage.cards).find(card => card.id === id2)?.execution?.limitations.length, 0);
  assert.equal(calls[0], 'owners');
  calls.length = 0;
  assert.equal((await builder.buildMissionCard(id1))?.execution?.invocations.length, 1);
  assert.deepEqual(calls, ['owner', `observe:${id1}`]);
});

test('board and focused reads observe the gate with the owning workflow (TASK-2775)', async () => {
  const { VerificationGateObserver } = await import('../../../../src/application/projections/gate-observation.js');
  const checking = { id: 'checking-owner', repositoryId: repo, missionId: id1, requestKey: 'request', command: 'active:execute' as const,
    generation: 1, phase: 'executing' as const, providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'active' as const, previousAssignee: null,
    owner: { pid: 1, identity: 'owner' }, createdAt: '2026-10-18T10:00:00Z', updatedAt: '2026-10-18T10:00:00Z', reason: "review preparation checks" };
  const foreign = { ...checking, id: 'foreign-owner', repositoryId: repositoryId('task-2775-foreign'), missionId: id2 };
  const reads: string[] = [];
  const gates = new VerificationGateObserver({
    async readDeclaredGates(scope) { reads.push(scope.missionId); return { checkout: { kind: 'present', revision: 'a'.repeat(40), clean: true }, gates: [] }; },
    async readIntegrationGates() {
      return { checkout: { kind: 'present', revision: 'a'.repeat(40), clean: true }, configured: [], gates: [], running: null, receipt: null };
    },
  });
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter([fixtureMission(id1, { repositoryId: repo, status: 'active', declaredGates: ['npm test'] }), fixtureMission(id2, { repositoryId: repo, status: 'active', declaredGates: ['npm test'] })]),
    makeReviewAdapter(), gates, makeAgentAdapter(), makeGitAdapter(), makeOperationLogAdapter(), {
      workflowOperations: { async latestByMission() { return [checking, foreign]; }, async latest(id) { return id === id1 ? checking : null; } },
    },
  );
  const cards = (await builder.build()).stages.flatMap(stage => stage.cards);
  assert.deepEqual(cards.map(card => [card.id, card.gate]).sort(), [[id1, 'not-run'], [id2, 'not-run']]);
  assert.deepEqual(reads.sort(), [id1, id2].sort(), 'checking alone never replaces evidence reads');
  assert.equal((await builder.buildMissionCard(id1))?.gate, 'not-run');
  assert.equal((await builder.buildMissionCard(id2))?.gate, 'not-run');
});


for (const state of ['running', 'blocked', 'ended'] as const) {
  test(`closed missions ignore ${state} activity and lifecycle attention on board and web (px-0024)`, async () => {
    const now = '2026-11-02T12:00:00Z';
    const closed = fixtureMission('px-0008', { repositoryId: repo, status: 'done', closedAt: now });
    const unclosed = fixtureMission('task-closeout', { repositoryId: repo, status: 'done', closedAt: null });
    const snapshots = activitySnapshots([closed, unclosed].map(mission => ({
      missionId: mission.id, operationId: `owner:${mission.id}`, state, phase: 'integrate',
      summary: 'integration', agent: null, processId: null,
      blockedReason: state === 'blocked' ? 'integration cannot continue autonomously' : null,
      occurredAt: '2026-11-01T10:00:00Z',
    })));
    const owners: WorkflowOperation[] = [closed, unclosed].map(mission => ({
      id: `owner:${mission.id}`, missionId: mission.id, repositoryId: repo,
      requestKey: mission.id, command: 'integrate:merge', generation: 1, phase: 'blocked',
      owner: { pid: 100, identity: 'fixture' }, providerStarted: false, agent: null, reviewer: null,
      originalStatus: 'integration', previousAssignee: null, reason: 'closeout failed',
      createdAt: now, updatedAt: now,
    }));
    const before = JSON.stringify({ snapshots, owners, closed, unclosed });
    const builder = new BoardProjectionBuilder(makeMissionAdapter([closed, unclosed]), makeReviewAdapter(),
      makeGateAdapter('failed'), makeAgentAdapter(), makeGitAdapter(), makeOperationLogAdapter(), {
        now: () => Date.parse(now), currentWork: { loadCurrentWork: async () => snapshots,
          loadMissionCurrentWork: async id => snapshots.filter(snapshot => snapshot.missionId === id) },
        workflowOperations: { latestByMission: async () => owners, latest: async id => owners.find(owner => owner.missionId === id) ?? null },
      });
    for (let read = 0; read < 2; read++) {
      const board = await builder.build();
      const card = board.stages.flatMap(stage => stage.cards).find(card => card.id === closed.id)!;
      assert.equal(card.blockingReason, null);
      assert.equal(card.currentWork, null);
      assert.equal(projectMissionActivity(card).work.kind, 'idle');
      assert.ok(card.commands.every(command => !command.enabled));
      assert.deepEqual(await builder.buildMissionCard(closed.id), card);
      assert.ok(!board.attentionQueue.some(item => item.missionId === closed.id));
      const closeout = await builder.buildMissionCard(unclosed.id);
      assert.equal(closeout?.closed, false);
      assert.ok(closeout?.blockingReason, 'unclosed done retains closeout failure');
      assert.ok(board.attentionQueue.some(item => item.missionId === unclosed.id));
      const web = webProjection.snapshot(board);
      const wire = web.stages.flatMap(stage => stage.cards).find(card => card.id === closed.id)!;
      assert.equal(wire.activity.work.kind, 'idle');
      assert.equal(wire.blockingReason, null);
      assert.ok(wire.actions.every(action => action.state !== 'enabled'));
      assert.ok(!web.attentionQueue.some(item => item.missionId === closed.id));
    }
    assert.equal(JSON.stringify({ snapshots, owners, closed, unclosed }), before, 'readback preserves authority facts');
  });
}
