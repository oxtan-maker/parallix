import { memoryExecutionActivity } from '../../../fixtures/execution-activity.js';
import { emptyBoardRepositories } from '../../../helpers/empty-board-repositories.js';
import { missionVersion as fixtureVersion } from '../../../../src/application/domain-ports.js';
// Historical regression provenance: TASK-2444.
// Attention queue contract: which missions the board asks a human (or the supervisor) to look at, how
// they rank, and what source facts back each reason.
//
// Behavior-owned suite (TASK-2622.12). Case names are unchanged; each section keeps its legacy file.
//   Orphaned active mission attention: no task ID in the legacy file
//   Attention queue ranking and sources: TASK-2444

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { describe } from 'node:test';
import type { MissionStore } from '../../../../src/application/domain-ports.js';
import type { BoardProjection } from '../../../../src/application/projections/board.js';
import { buildBoardMetrics, buildBoardProjection } from '../../../../src/application/projections/board.js';
import { projectReviewRecoveryCard, projectWorkflowCard, reviewNextAction } from '../../../../src/application/projections/workflow-board.js';
import type { WorkflowPhase } from '../../../../src/domain/workflow-operation.js';
import { projectMissionCard, type BoardLane, type MissionCard } from '../../../../src/application/projections/mission-board.js';
import type { ExecutionActivity } from '../../../../src/application/recording/execution-activity-recorder.js';
import { composeBoardProjection } from '../../../../src/composition/board-projection.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { Mission, MissionId, MissionStatus } from '../../../../src/domain/mission.js';
import { missionId, missionLabels } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { applyImplementerCommand, changeRevision, requestReviewIntervention, reviewFindingId } from '../../../../src/domain/review.js';
import { workflowEligible, workflowRecoveryRefusal, workflowStopRefusal } from '../../../../src/domain/workflow-command-policy.js';
import type { WorkflowOperation } from '../../../../src/domain/workflow-operation.js';
import { approvedReview, pendingReview, requestedChangesReview } from '../../../fixtures/mission-builders.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

// ── Orphaned active mission attention (was attention-orphaned-active-observable.test.ts) ──


/**
 * Regression for the stranded-active observation boundary: a mission whose
 * aggregate is `active` but whose board carries no live work (no published
 * `current-work` fact and no live session) must surface an `orphaned-active`
 * attention item that dispatches to `px active`. Previously the attention
 * projection emitted `kind: 'none'` for such a card, so an abandoned `active`
 * mission dwelt in the queue forever with no human handoff.
 *
 * Hermetic doubles only — no shimmed git CLI, launcher probe, or OS process
 * scan. `historyRepo.findByType` returns no current-work events, so the
 * stranded mission has no standing work fact.
 */
const repository = repositoryId('orphaned-active-observation-repo');

interface BoardHarness {
  readonly root: string;
  readonly projection: BoardProjection;
}

function mission(id: string, status: MissionStatus): Mission {
  return {
    id: missionId(id), repositoryId: repository, title: id, labels: [], assignee: null,
    checkpoints: [], review: null, netEngineeringLines: null, status, closedAt: null,
  };
}

function storeFor(persisted: readonly Mission[]): MissionStore {
  return {
    async load(id: MissionId) {
      const found = persisted.find((candidate) => candidate.id === id);
      return found
        ? { kind: 'found' as const, mission: found, version: fixtureVersion(1) }
        : { kind: 'missing' as const };
    },
    async save() { return fixtureVersion(1); },
    async loadByRepository() { return persisted; },
  };
}

// Hermetic doubles: no shimmed git CLI, launcher probe, or OS process scan.
const gitDouble: NonNullable<NonNullable<Parameters<typeof composeBoardProjection>[0]>["gitFn"]> = () => ({ status: 0, stdout: '', stderr: '' });

async function board(store: MissionStore, currentWork: readonly ExecutionActivity[] = []): Promise<BoardHarness> {
  const root = registeredMkdtemp('orphaned-active-');
  const repositories = emptyBoardRepositories();
  const activity = memoryExecutionActivity();
  for (const event of currentWork) { await activity.publish(event, event.operationId); }
  const projection = await composeBoardProjection({
    rootDir: root,
    missionStore: store,
    repositoryId: repository,
    ...repositories,
    executionActivity: activity,
    knownAgentFamilies: [],
    launcherProbe: () => ({ available: true, detail: null }),
    readAgentConfig: () => null,
    detectRunningSessions: () => null,
    gitFn: gitDouble,
  }).builder.build();
  return { root, projection };
}

test('attention orphaned-active mission surfaces active resume item', async () => {
  const { root, projection } = await board(storeFor([mission('task-stranded', 'active')]));
  try {
    const card = projection.stages
      .flatMap((stage) => stage.cards)
      .find((c) => c.id === missionId('task-stranded'));

    // The stranded mission projects to the active lane.
    assert.ok(card, 'mission must be present on the board');
    assert.equal(card?.lane, 'active');

    // The active command is enabled on the card so the attention item is not
    // filtered out by the enabled-command gate.
    const activeCmd = card?.commands.find((c) => c.command === 'active');
    assert.ok(activeCmd?.enabled, 'active command must be enabled for a stranded active mission');

    // The attention queue carries the mission with the orphaned-active reason
    // and dispatches it to `px active <id>`.
    const item = projection.attentionQueue.find((i) => i.missionId === missionId('task-stranded'));
    assert.ok(item, 'attention queue must enqueue the stranded active mission');
    assert.deepEqual(item?.reason, { kind: 'orphaned-active', detail: 'Active mission has no live work' });
    assert.equal(item?.action?.kind, 'active:execute');
    assert.equal(item?.action?.display, `px active ${card!.id}`);
    // The stranded verdict rests on the DB-backed Mission lane, not the task
    // file (ADR 0053 / SC3): this item must declare the mission-store authority.
    assert.deepEqual(item?.dependsOnSources, ['mission-store']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Negative control: a stranded mission is only an attention item when no agent
// actually holds the turn. A fresh published current-work fact means the
// mission is being worked on and must NOT surface the stranded item.
test('attention active mission with live work stays quiet', async () => {
  const liveWork: ExecutionActivity = {
    missionId: missionId('task-live'),
    operationId: 'active:task-live:run',
    phase: 'execute',
    state: 'running',
    summary: 'execute run in progress',
    agent: agentFamily('codex'),
    // A null processId makes `runningFreshness` fall back to the age check,
    // which is fresh here, so the fact is `unverified` — counted as in
    // progress by `isWorkInProgress`. This keeps the negative control free of
    // any real OS process dependency.
    processId: null,
    blockedReason: null,
    occurredAt: new Date().toISOString(),
  };
  const { root, projection } = await board(storeFor([mission('task-live', 'active')]), [liveWork]);
  try {
    const card = projection.stages
      .flatMap((stage) => stage.cards)
      .find((c) => c.id === missionId('task-live'));

    assert.ok(card, 'mission must be present on the board');
    const item = projection.attentionQueue.find((i) => i.missionId === missionId('task-live'));
    assert.equal(item, undefined, 'an actively worked mission must not enqueue an orphaned-active item');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a delivered Mission stays out of automatic attention and admits an explicit closeout retry (px-0095.07)', async () => {
  const delivered = mission('task-done', 'done');
  for (const closedAt of [null, '2026-12-02T10:00:00Z']) {
    const candidate = { ...delivered, status: 'done' as const, closedAt };
    assert.equal(workflowEligible('integrate:merge', candidate), false);
    assert.equal(workflowEligible('integrate:merge', candidate, 'status', true), true);
  }
  const { projection } = await board(storeFor([delivered]));
  const item = projection.attentionQueue.find((i) => i.missionId === missionId('task-done'));
  assert.equal(item, undefined, 'a done mission must never surface an orphaned-active item');
});

test('workflow recovery permits only the named lifecycle control (PX-0095.10)', () => {
  const cases = [
    { action: 'stop-and-confirm', allowed: null },
    { action: 'refuse-unconfirmed', allowed: null },
    { action: 'operator-decision', allowed: null },
    { action: 'operator-decision', restartCommand: 'active:execute', allowed: 'active' },
    { action: 'operator-decision', restartCommand: 'review:submit', allowed: 'review' },
    { action: 'operator-decision', restartCommand: 'integrate:merge', allowed: 'integrate' },
    { action: 'acknowledge-and-resume', allowed: 'review' },
    { action: 'acknowledge-and-resume', restartCommand: 'active:execute', allowed: 'active' },
  ] as const;
  for (const { allowed, ...recovery } of cases) {
    const guidance = `Recovery requires ${recovery.action}`;
    for (const control of ['active', 'review', 'integrate'] as const) {
      assert.equal(workflowRecoveryRefusal(control, { ...recovery, guidance }), control === allowed ? null : guidance,
        `${JSON.stringify(recovery)} for ${control}`);
    }
  }
});

test('automatic execution and review honor durable operator stops (PX-0095.10)', () => {
  const active = mission('task-operator-stop', 'active');
  const review = requestReviewIntervention(pendingReview(active.id), {
    requestedAt: '2026-10-23T10:00:00Z', requestedBy: 'workflow', reason: 'MAX_ATTEMPTS',
  });
  const intervention = { ...active, review };
  for (const command of ['active:execute', 'review:submit'] as const) {
    assert.equal(workflowStopRefusal(command, active, false), null);
    const stopped = workflowStopRefusal(command, active, true);
    assert.equal(stopped?.kind, 'workflow-stopped');
    assert.match(stopped.message, /requires an explicit restart/);
    const operatorDecision = workflowStopRefusal(command, intervention, false);
    assert.equal(operatorDecision?.kind, 'review-intervention');
    assert.match(operatorDecision.message, /Review stopped for the operator \(MAX_ATTEMPTS\)/);
    assert.deepEqual(workflowStopRefusal(command, intervention, true), operatorDecision);
  }
  assert.equal(workflowStopRefusal('integrate:merge', intervention, true), null, 'integration has separate eligibility');
});

test('planned active checkpoint awaiting operator decision is manual attention (TASK-2799)', async () => {
  const blocked: Mission = {
    ...mission('task-design-decision', 'active'),
    checkpoints: [{
      missionId: missionId('task-design-decision'), name: 'CP-1', goalCheck: [],
      nextActionText: 'Await operator design decision',
      repair: {
        incidentId: 'design-stop', command: 'npm test', authorizedGates: [],
        authorizedCriteria: [], attempt: 0, evidenceRecorded: false, verified: false,
        blocker: { command: 'npm test', diagnostic: 'Required design decision is unresolved',
          authorityReason: 'Operator owns the design decision', proposedCorrection: 'Operator must decide the contract' },
      },
    }],
  };
  const before = JSON.stringify(blocked);
  const { root, projection } = await board(storeFor([blocked]));
  try {
    const item = projection.attentionQueue.find(item => item.missionId === blocked.id);
    assert.ok(item);
    assert.equal(item.action?.kind, 'manual');
    assert.match(item.reason.kind === 'none' ? '' : item.reason.detail, /Required design decision is unresolved/);
    assert.equal(item.card.checkpointEvidence[0]?.goalCheck.length, 0);
    assert.equal(item.card.commands.find(command => command.command === 'active')?.enabled, false);
    assert.equal(workflowEligible('active:execute', blocked, 'enter', true), true, 'explicit operator resume remains eligible');
    assert.equal(JSON.stringify(blocked), before, 'projection does not mutate durable Mission evidence');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('missing planned checkpoint evidence alone retains ordinary active recovery (TASK-2799)', async () => {
  const planned: Mission = { ...mission('task-planned-evidence', 'active'),
    checkpoints: [{ missionId: missionId('task-planned-evidence'), name: 'CP-7', goalCheck: [],
      firstLine: 'Finish the remaining implementation and record evidence', nextActionText: 'Record implementation evidence before handoff' }] };
  const { root, projection } = await board(storeFor([planned]));
  try {
    const item = projection.attentionQueue.find(item => item.missionId === planned.id);
    assert.equal(item?.action?.kind, 'active:execute');
    assert.equal(item?.card.blockerRequiresOperator, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// ── Attention queue ranking and sources — TASK-2444 (was task-2444-attention-queue-repro.test.ts) ──
describe("Attention queue ranking and sources —", () => {
  const repo = repositoryId('task-2444');

  function makeCard(
    id: string,
    lane: BoardLane,
    opts: Partial<Pick<MissionCard, 'blockingReason' | 'gate' | 'currentWork' | 'commands' | 'policySelection'>> = {},
  ): MissionCard {
    return {
      id: missionId(id), repositoryId: repo, title: id, labels: missionLabels(['user_value']),
      lane, status: lane, rawStatus: lane, closed: lane === 'done', agent: agentFamily('codex'),
      checkpoint: null, checkpointDescription: null, checkpointEvidence: [], nextActionText: null,
      gate: opts.gate ?? 'passed', pullRequest: null, reviewApproved: false,
      reviewRound: null, reviewPhase: null, reviewDisposition: null, reviewHistory: [],
      currentWork: opts.currentWork ?? null, blockingReason: opts.blockingReason ?? null,
      humanReviewDue: null, policySelection: opts.policySelection ?? null,
      verificationFacts: { status: lane, reviewPhase: null, checkpointRepairPending: false,
        humanIntervention: false, ownedAction: false, humanOnlyReason: null },
      flags: [], commands: opts.commands ?? [{ command: lane === 'integration' ? 'integrate' : lane === 'review' ? 'review' : 'active', enabled: true, reason: null }],
    };
  }

  function project(cards: readonly MissionCard[], sourceFacts: Parameters<typeof buildBoardProjection>[5] = []) {
    return buildBoardProjection(
      repo, cards, [], [],
      buildBoardMetrics({ cumulativeFlow: { series: [], missingHistoryFallback: 'null' }, medianStateTimes: { series: [], missingHistoryFallback: 'null' }, throughput: { series: [], missingHistoryFallback: 'skip' }, reviewBounceRate: { series: [], missingHistoryFallback: 'estimate' } }),
      sourceFacts,
    );
  }

  test('idle approved integration retains manual durable blocker attention (TASK-2799)', () => {
    const card = { ...makeCard('task-human-integration', 'integration', {
      commands: [
        { command: 'active', enabled: false, reason: 'integration lane' },
        { command: 'integrate', enabled: true, reason: null },
      ],
    }), reviewApproved: true };
    assert.equal(card.currentWork, null);
    assert.equal(project([card]).attentionQueue[0]?.action?.kind, 'integrate:merge');
    const detail = 'Review authority is stale; operator must decide whether to stand down approval';
    const blocked = project([{ ...card, blockingReason: detail }]).attentionQueue;
    assert.equal(blocked.length, 1);
    assert.equal(blocked[0]?.action?.kind, 'manual');
    assert.equal(blocked[0]?.reason.kind === 'none' ? null : blocked[0]?.reason.detail, detail);
    assert.equal(blocked[0]?.action.display, 'px lead task-human-integration --once');
  });

  test('task-2444: all-backlog cards produce no attention items', () => {
    assert.equal(project([makeCard('task-2444-a', 'backlog'), makeCard('task-2444-b', 'backlog')]).attentionQueue.length, 0);
  });

  test('task-2444: mixed-lane attention ranks are contiguous ordinals', () => {
    const mixed = project([
      makeCard('task-2444-blocking', 'active', { blockingReason: 'decision required' }),
      makeCard('task-2444-gate', 'active', { gate: 'failed' }),
      makeCard('task-2444-review', 'review'),
      makeCard('task-2444-integrate', 'integration'),
      makeCard('task-2444-stale', 'active', { currentWork: { operationId: 'op', phase: 'execute', summary: 'stale', agent: agentFamily('codex'), updatedAt: '2026-08-30T00:00:00.000Z', freshness: 'stale' } }),
      makeCard('task-2444-backlog', 'backlog'),
    ]);
    assert.deepEqual(mixed.attentionQueue.map((item) => item.rank), [1, 2, 3, 4, 5]);
    assert.deepEqual(mixed.attentionQueue.map((item) => [item.reason.kind, item.dependsOnSources]), [
      ['blocking', ['current-work', 'mission-store']],
      ['gate-failed', ['gate']],
      ['review-lane', ['task-markdown']],
      ['integrate-lane', ['task-markdown']],
      ['stale-work', ['current-work']],
    ]);
  });

  test('task-2444: queued executable action is enabled on its card', () => {
    const nonRunnable = project([makeCard('task-2337', 'active', {
      blockingReason: 'decision required',
      commands: [{ command: 'active', enabled: false, reason: 'ineligible' }],
    })]);
    assert.equal(nonRunnable.attentionQueue[0]?.action?.kind, 'manual');
    assert.ok(nonRunnable.attentionQueue.every(item => item.action?.kind === 'manual'));
    const failedGate = project([makeCard('task-disabled-gate', 'active', {
      gate: 'failed', commands: [{ command: 'active', enabled: false, reason: 'ineligible' }],
    })]);
    assert.equal(failedGate.attentionQueue.length, 0);
  });

  test('manual attention preserves disabled authority and ordinary integration handoff (TASK-2799)', () => {
    for (const reviewApproved of [false, true]) {
      const card = { ...makeCard('task-authority', 'integration', {
        commands: [
          { command: 'active', enabled: false, reason: 'integration lane' },
          { command: 'review', enabled: false, reason: 'integration lane' },
          { command: 'integrate', enabled: false, reason: reviewApproved ? 'stale approval' : 'missing approval' },
        ],
      }), reviewApproved };
      const before = JSON.stringify(card);
      assert.equal(project([card]).attentionQueue.length, 0);
      const blocked = { ...card, blockingReason: 'Operator review authority decision required' };
      const item = project([blocked]).attentionQueue[0];
      assert.equal(item?.action?.kind, 'manual');
      assert.deepEqual(item?.card.commands, card.commands);
      assert.equal(JSON.stringify(card), before);
      assert.deepEqual(item?.card.reviewHistory, []);
    }
    const ordinary = project([makeCard('task-ordinary', 'integration')]).attentionQueue[0];
    assert.equal(ordinary?.action?.kind, 'integrate:merge');
    assert.ok(ordinary?.card.commands.some(command => command.command === 'integrate' && command.enabled));
  });

  test('ordinary blocked active run keeps its executable retry (TASK-2799)', () => {
    const card = makeCard('task-agent-failed', 'active', { blockingReason: 'agent exited with status 1' });
    const item = project([card]).attentionQueue[0];
    assert.equal(item?.reason.kind, 'blocking');
    assert.deepEqual(item?.action, { kind: 'active:execute', display: 'px active task-agent-failed' });
    assert.ok(item?.card.commands.some(command => command.command === 'active' && command.enabled));
    const contractStop = project([{ ...card, blockerRequiresOperator: true }]).attentionQueue[0];
    assert.equal(contractStop?.action?.kind, 'manual');
  });

  test('admitted workflow ownership suppresses manual blocker attention (TASK-2799)', async () => {
    const { projectWorkflowBoard } = await import('../../../../src/application/projections/workflow-board.js');
    const card = { ...makeCard('task-owned', 'active', { blockingReason: 'Operator decision required' }), blockerRequiresOperator: true };
    const operation: import('../../../../src/domain/workflow-operation.js').WorkflowOperation = { id: 'owned-workflow', repositoryId: card.repositoryId, missionId: card.id,
      command: 'active:execute', requestKey: 'delivery', generation: 0, phase: 'executing', providerStarted: true,
      agent: 'codex', reviewer: null, originalStatus: 'active', previousAssignee: null,
      owner: { pid: 123, identity: 'verified-owner' }, createdAt: '2026-10-23T10:00:00Z',
      updatedAt: '2026-10-23T10:00:00Z', reason: null };
    assert.equal(project([card]).attentionQueue[0]?.action?.kind, 'manual');
    const owned = projectWorkflowBoard(project([card]), [operation]);
    assert.ok(owned.attentionQueue.every(item => item.action === null), 'owned work cannot advertise a lifecycle or investigation command');
    assert.ok(owned.stages.flatMap(stage => stage.cards).find(candidate => candidate.id === card.id)
      ?.commands.every(command => !command.enabled));
  });

  test('settled workflow history leaves the next verification action dispatchable (TASK-2883.03)', () => {
    const card = makeCard('task-settled-review', 'review');
    const operation: WorkflowOperation = {
      id: 'review-workflow', repositoryId: card.repositoryId, missionId: card.id, requestKey: 'review',
      command: 'review:submit', generation: 1, phase: 'executing', providerStarted: true,
      agent: 'codex', reviewer: 'custom', originalStatus: 'review', previousAssignee: null,
      owner: { pid: 123, identity: 'review-owner' }, createdAt: '2026-10-23T10:00:00Z',
      updatedAt: '2026-10-23T10:01:00Z', reason: null,
    };
    for (const phase of ['accepted', 'executing', 'stopping'] as const) {
      const current = project([{ ...card, workflowOperation: { ...operation, phase } }]);
      assert.equal(current.attentionQueue[0]?.action, null, phase);
    }
    for (const phase of ['completed', 'blocked', 'interrupted', 'stopped'] as const) {
      const settled = project([{ ...card, workflowOperation: { ...operation, phase, owner: null } }]);
      assert.deepEqual(settled.attentionQueue[0]?.action, { kind: 'review:submit', display: 'px review task-settled-review' }, phase);
    }
    const settled = { ...card, workflowOperation: { ...operation, phase: 'completed' as const, owner: null } };
    assert.deepEqual(project([{ ...settled, commands: [] }]).attentionQueue, []);
    const liveSession: MissionCard['liveSession'] = { missionId: card.id, family: agentFamily('codex') };
    assert.deepEqual(project([{ ...settled, liveSession }]).attentionQueue, []);
  });

  test('retains failed idle review recovery when active is disabled (TASK-2814)', () => {
    const projection = project([makeCard('task-review-failed', 'review', {
      blockingReason: 'Workflow exited with status 1',
      commands: [
        { command: 'active', enabled: false, reason: 'review lane' },
        { command: 'review', enabled: true, reason: null },
      ],
    })]);
    assert.equal(projection.attentionQueue.length, 1);
    assert.equal(projection.attentionQueue[0]?.action?.kind, 'review:submit');
  });

  test('ownerless review preparation in active selects review instead of starting execute (PX-0095.10)', async () => {
    const card = { ...makeCard('task-settled-review', 'active', {
      blockingReason: 'Review preparation must submit the current round before reviewer setup',
      commands: [{ command: 'active', enabled: true, reason: null }, { command: 'review', enabled: true, reason: null }],
    }), reviewPhase: 'reviewing' as const, reviewPreparationPending: true };
    const observed = await projectReviewRecoveryCard(card, async () => ({
      workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
    }));
    assert.deepEqual(project([observed]).attentionQueue[0]?.action,
      { kind: 'review:submit', display: 'px review task-settled-review' });
    assert.equal(observed.commands.find(command => command.command === 'active')?.enabled, false);
  });

  test('status attention resumes recorded review preparation without relaunching execute (PX-0095.11)', () => {
    const aggregate: Mission = { ...mission('px-settled-preparation', 'active'), reviewPreparationPending: true };
    const card = projectMissionCard(aggregate, { latestGate: 'not-run', reviewApproval: null, currentWork: null, blockingReason: null, flags: [] });
    assert.deepEqual(project([card]).attentionQueue[0]?.action,
      { kind: 'review:submit', display: 'px review px-settled-preparation' });
  });

  test('an exhausted approved review still offers an operator continuation once ownership settles (PX-0095.10)', async () => {
    const card = { ...makeCard('task-approved-stop', 'review', {
      commands: [{ command: 'review', enabled: true, reason: null }, { command: 'integrate', enabled: true, reason: null }],
    }), reviewPhase: 'approved' as const, reviewApproved: true, reviewHumanStop: 'action limit 40 reached' };
    const observed = await projectReviewRecoveryCard(card, async () => ({
      workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
    }));
    assert.deepEqual(project([observed]).attentionQueue[0]?.action,
      { kind: 'review:submit', display: 'px review task-approved-stop', operatorOnly: true });
    assert.match(observed.reviewRecovery?.guidance ?? '', /bounded headroom.*retains prior approval/);
    assert.equal(observed.reviewApproved, true);
    assert.equal(observed.commands.find(command => command.command === 'integrate')?.enabled, false);
  });

  test('an exhausted counter or outstanding verification requires direct operator review (PX-0095.10)', async () => {
    const card = { ...makeCard('task-approved-recovery', 'review', {
      commands: [{ command: 'review', enabled: true, reason: null }, { command: 'integrate', enabled: true, reason: null }],
    }), reviewPhase: 'approved' as const, reviewApproved: true, reviewRound: 4 };
    const cases = [
      { facts: { reviewPhase: 'reviewing' as const, reviewApproved: false,
        verificationFacts: { ...card.verificationFacts, reviewPhase: 'reviewing' as const },
        reviewActions: { used: 40, limit: 40, limitHit: null } },
        detail: 'The autonomous Review budget is exhausted (40 used, configured limit 40).' },
      { facts: { reviewApproved: true, verificationFacts: { ...card.verificationFacts, reviewPhase: 'approved' as const, checkpointRepairPending: true } },
        detail: 'Retained verification requires an operator decision on the approval.' },
    ];
    for (const { facts, detail } of cases) {
      const observed = await projectReviewRecoveryCard({ ...card, ...facts }, async () => ({
        workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
      }));
      const [item] = project([observed]).attentionQueue;
      assert.equal(item.action, null);
      assert.deepEqual(item.reason, { kind: 'blocking', detail: `${detail} Run px review ${card.id} directly as the operator.` });
      assert.equal(observed.reviewRecovery?.humanStop, null);
      assert.equal(observed.reviewApproved, facts.reviewApproved);
      assert.ok(observed.commands.every(command => !command.enabled));
    }
  });

  test('a manual stop requires an explicit restart and an unconfirmed stop offers no launch (PX-0095.10)', async () => {
    const card = makeCard('task-manual-stop', 'active');
    const operation = { id: 'operator-stop', repositoryId: card.repositoryId, missionId: card.id,
      command: 'active:execute' as const, requestKey: 'stop', generation: 2, phase: 'stopped' as const,
      providerStarted: false, agent: null, reviewer: null, originalStatus: 'active' as const, previousAssignee: null,
      owner: null, createdAt: '2026-10-23T10:00:00Z', updatedAt: '2026-10-23T10:01:00Z', reason: 'Stopped by operator' };
    const stopped = await projectReviewRecoveryCard(projectWorkflowCard(card, operation), async () => ({
      workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
    }));
    assert.equal(project([stopped]).attentionQueue[0]?.action, null);
    assert.match(stopped.reviewRecovery?.guidance ?? '', /explicitly restart with px active task-manual-stop/);
    assert.equal(stopped.commands[0].enabled, true);

    const pending = { ...operation, phase: 'stopping' as const, reason: 'Termination unconfirmed' };
    const waiting = await projectReviewRecoveryCard(projectWorkflowCard(card, pending), async () => ({
      workflow: pending, liveness: { workflow: null, coordinator: null, execution: null, reviewer: null },
    }));
    assert.equal(project([waiting]).attentionQueue[0]?.action, null);
    assert.match(waiting.reviewRecovery?.guidance ?? '', /Stop is pending.*Termination unconfirmed/);
    assert.ok(waiting.commands.every(command => !command.enabled));
  });

  test('a settled stop names an eligible operator restart after the lane changed (PX-0095.10)', async () => {
    const slug = 'task-stopped-after-handoff';
    const cases = [
      { stopped: 'active:execute', lane: 'review', control: 'review', restart: 'review:submit' },
      { stopped: 'rebase:run', lane: 'review', control: 'review', restart: 'review:submit' },
      { stopped: 'review:submit', lane: 'integration', control: 'integrate', restart: 'integrate:merge' },
    ] as const;
    for (const row of cases) {
      const aggregate = { ...mission(slug, row.lane), review: row.lane === 'review' ? pendingReview(slug) : approvedReview(slug) };
      const card = projectMissionCard(aggregate, {
        latestGate: 'passed', reviewApproval: null, currentWork: null, activityOperationId: 'review-dry-run', blockingReason: null, flags: [],
      });
      const stopped = await projectReviewRecoveryCard(projectWorkflowCard(card, {
        id: 'stopped-workflow', missionId: card.id, repositoryId: card.repositoryId, command: row.stopped, phase: 'stopped',
        requestKey: 'stop', generation: 2, originalStatus: 'active', providerStarted: true, agent: null, reviewer: null,
        previousAssignee: null, owner: null, createdAt: '2026-10-23T10:00:00Z', updatedAt: '2026-10-23T10:01:00Z', reason: 'Stopped by operator',
      }), async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }));
      assert.equal(stopped.reviewRecovery?.restartCommand, row.restart, row.stopped);
      assert.match(stopped.reviewRecovery?.guidance ?? '', new RegExp(`explicitly restart with px ${row.control} ${slug}`));
      assert.equal(stopped.commands.find(command => command.command === row.control)?.enabled, true);
      assert.deepEqual(stopped.commands.filter(command => command.enabled && command.command !== 'cancel').map(command => command.command), [row.control]);
      assert.equal(project([stopped]).attentionQueue[0]?.action, null, 'the restart stays with the operator');
    }
  });

  test('a settled workflow stop preserves the pending contract decision (PX-0095.10)', async () => {
    const blockingReason = 'Authorized required checks changed during repair; operator decision required before review preparation.';
    const card = { ...makeCard('task-stopped-contract', 'review', { blockingReason }), blockerRequiresOperator: true };
    const stopped = await projectReviewRecoveryCard(projectWorkflowCard(card, {
      id: 'stopped-workflow', missionId: card.id, repositoryId: card.repositoryId,
      command: 'review:submit', phase: 'stopped', requestKey: 'stop', generation: 2,
      originalStatus: 'review', providerStarted: false, agent: null, reviewer: null,
      previousAssignee: null, owner: null, createdAt: '2026-10-23T10:00:00Z', updatedAt: '2026-10-23T10:01:00Z', reason: 'Stopped by operator',
    }), async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }));
    assert.equal(stopped.blockingReason, blockingReason);
    assert.equal(stopped.stoppedWorkflow, 'review:submit');
    assert.equal(stopped.reviewRecovery?.action, 'operator-decision');
    assert.equal(stopped.reviewRecovery?.guidance, blockingReason);
    assert.deepEqual(stopped.commands, [{ command: 'review', enabled: false, reason: blockingReason }]);
    assert.equal(project([stopped]).attentionQueue[0]?.action, null);
  });

  test('settled review recovery names the admitted action or the workflow release for each operation phase (TASK-2882.01)', async () => {
    const operationPhases = {
      accepted: 'wait', executing: 'wait', stopping: 'stop',
      completed: 'review', blocked: 'review', interrupted: 'review', stopped: 'operator',
    } satisfies Record<WorkflowPhase, 'wait' | 'stop' | 'review' | 'operator'>;
    const slug = 'task-settled-review';
    const requested = requestedChangesReview(slug, { startedAt: '2026-10-23T10:00:00Z', decidedAt: '2026-10-23T10:01:00Z' });
    const review = applyImplementerCommand(requested, { type: 'submit-resolution', respondedAt: '2026-10-23T10:02:00Z',
      resolutions: [{ findingId: reviewFindingId('fixture-finding'), kind: 'fixed', evidence: 'committed fix' }], resultingRevision: changeRevision('moved-head') });
    for (const lane of ['active', 'review'] as const) {
      const card = projectMissionCard({ ...mission(slug, lane), review }, {
        latestGate: 'stale', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
      });
      for (const phase of Object.keys(operationPhases) as WorkflowPhase[]) {
        const owner = { id: 'review-owner', missionId: card.id, repositoryId: card.repositoryId, phase,
          command: 'review:submit' as const, requestKey: 'prior-review', generation: 1,
          originalStatus: lane, providerStarted: false, agent: null, reviewer: null, previousAssignee: null,
          owner: null, createdAt: '2026-10-23T10:00:00Z', updatedAt: '2026-10-23T10:01:00Z',
          reason: phase === 'stopping' ? 'waiting for reviewer exit' : null };
        const finalized = await projectReviewRecoveryCard(projectWorkflowCard(card, owner), async () => ({ workflow: null,
          liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }));
        const queued = project([finalized]).attentionQueue[0]?.action;
        const guidance = reviewNextAction(finalized);
        switch (operationPhases[phase]) {
          case 'wait': assert.equal(queued, null); assert.match(guidance ?? '', /review-owner.*finish.*confirm.*stop/); break;
          case 'stop': assert.equal(queued, null); assert.match(guidance ?? '', /review-owner.*settled.*reviewer exit/); break;
          case 'review': assert.equal(queued?.kind, 'review:submit'); assert.match(guidance ?? '', /px review task-settled-review/); break;
          case 'operator': assert.equal(queued, null); assert.match(guidance ?? '', /operator stopped.*explicitly restart/); break;
        }
      }
    }
  });

  test('a fixing round retains its active repair even when a prior response exists (PX-0095.10)', async () => {
    const slug = 'task-findings-recovery';
    const requested = requestedChangesReview(slug, { startedAt: '2026-10-23T10:00:00Z', decidedAt: '2026-10-23T10:01:00Z' });
    const resolved = applyImplementerCommand(requested, { type: 'submit-resolution', respondedAt: '2026-10-23T10:02:00Z',
      resolutions: [{ findingId: reviewFindingId('fixture-finding'), kind: 'fixed', evidence: 'previous response' }], resultingRevision: changeRevision('fixture-repair') });
    const reopened: typeof resolved = { ...resolved, rounds: [{ ...resolved.rounds[0], phase: 'fixing' }] };
    for (const review of [requested, reopened, resolved]) {
      const card = projectMissionCard({ ...mission(slug, 'review'), review }, {
        latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
        policySelection: { action: review === resolved ? 'agent' : 'repair-agent', failure: null },
      });
      assert.equal(card.reviewPreparationPending, review !== requested, 'the retained response is a preparation fact in either phase');
      const observed = await projectReviewRecoveryCard(card, async () => ({
        workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
      }));
      const repair = review !== resolved;
      assert.equal(project([observed]).attentionQueue[0]?.action?.kind, repair ? 'active:execute' : 'review:submit');
      assert.equal(observed.commands.find(command => command.command === 'active')?.enabled, repair);
      assert.match(observed.reviewRecovery?.guidance ?? '', new RegExp(`px ${repair ? 'active' : 'review'} ${slug}`));
    }
  });

  const diagnostics = [
    { blockingReason: 'Workflow exited with status 1', reason: { kind: 'blocking', detail: 'Workflow exited with status 1' }, sources: ['current-work', 'mission-store'] },
    { gate: 'failed' as const, reason: { kind: 'gate-failed', detail: 'Gate failed' }, sources: ['gate'] },
    { currentWork: { operationId: 'review-old', phase: 'review' as const, summary: 'stopped', agent: agentFamily('codex'), updatedAt: '2026-08-30T00:00:00Z', freshness: 'stale' as const }, reason: { kind: 'stale-work', detail: 'review work is no longer verifiable' }, sources: ['current-work'] },
  ];

  test('review diagnostics retain reasons, ordering and sources (TASK-2814)', () => {
    const cards = diagnostics.map((diagnostic, index) => makeCard(`review-${index}`, 'review', diagnostic));
    const queue = project([...cards].reverse()).attentionQueue;
    assert.deepEqual(queue.map(item => item.missionId), cards.map(card => card.id));
    assert.deepEqual(queue.map(item => item.rank), [1, 2, 3]);
    queue.forEach((item, index) => {
      assert.deepEqual(item.reason, diagnostics[index]!.reason);
      assert.deepEqual(item.dependsOnSources, diagnostics[index]!.sources);
      assert.deepEqual(item.action, { kind: 'review:submit', display: `px review ${item.missionId}` });
    });
  });

  test('a reviewed policy selection stays visible when its shared command is disabled (TASK-2887.05)', () => {
    for (const [lane, gate] of [['integration', 'passed'], ['review', 'failed']] as const) {
      for (const action of ['tests', 'agent'] as const) {
        const card = makeCard(`task-selected-${lane}`, lane, {
          gate,
          commands: [
            { command: 'review', enabled: false, reason: 'review unavailable' },
            { command: 'integrate', enabled: false, reason: 'integration unavailable' },
          ],
          policySelection: { action, failure: null },
        });
        const [item] = project([card]).attentionQueue;
        assert.ok(item, `${lane} ${action} selection stays in attention`);
        assert.equal(item.action, null, `${lane} offers no command when review is disabled`);
        assert.notEqual(item.reason.kind, 'none');
        assert.equal(item.reason.kind === 'none' ? null : item.reason.detail, `Policy selected ${action}.`);
      }
    }
  });

  test('diagnostic recovery respects lane availability and live review work (TASK-2814)', () => {
    for (const diagnostic of diagnostics) {
      const active = project([makeCard('task-implementer', 'active', diagnostic)]).attentionQueue;
      assert.equal(active[0]?.action?.kind, 'active:execute');
      for (const commands of [
        [{ command: 'active' as const, enabled: false, reason: 'ineligible' }],
        [{ command: 'active' as const, enabled: true, reason: null }, { command: 'review' as const, enabled: false, reason: 'unavailable' }],
      ]) {
        assert.deepEqual(project([makeCard('task-unavailable', 'review', { ...diagnostic, commands })]).attentionQueue, []);
      }
      for (const freshness of ['live', 'unverified'] as const) {
        const currentWork = { operationId: 'live-review', phase: 'review' as const, summary: 'review running', agent: agentFamily('codex'), updatedAt: new Date().toISOString(), freshness };
        assert.deepEqual(project([makeCard('live-review', 'review', { ...diagnostic, currentWork })]).attentionQueue, []);
      }
      const liveSessionCard: MissionCard = { ...makeCard('live-session', 'review', diagnostic), currentWork: null, liveSession: { missionId: missionId('live-session'), family: agentFamily('codex') } };
      assert.deepEqual(project([liveSessionCard]).attentionQueue, []);
    }
    const operatorCard = { ...makeCard('review-operator-stop', 'review', {
      blockingReason: 'Operator review authority decision required',
    }), blockerRequiresOperator: true };
    assert.deepEqual(project([operatorCard]).attentionQueue[0]?.action,
      { kind: 'manual', display: 'px lead review-operator-stop --once' });
  });

  test('task-2444: every queued reason carries source dependencies', () => {
    const queue = project([makeCard('task-2444-blocking', 'active', { blockingReason: 'decision required' })]).attentionQueue;
    assert.equal(queue.length, 1);
    assert.ok(queue.every((item) => item.dependsOnSources.length >= 1));
  });

  test('task-2444: source facts are deduplicated by source status and value', () => {
    const duplicateFacts = project([], [
      { source: 'task-markdown', status: 'fresh', value: 'missions/task-2444/MISSION.md' },
      { source: 'task-markdown', status: 'fresh', value: 'missions/task-2444/MISSION.md' },
    ]);
    assert.equal(duplicateFacts.sourceFacts.length, 1);
  });
});

test('locked-contract attention retains existing operator paperwork and review continuation (TASK-2822)', async () => {
  const blocked = mission('task-operator-path', 'active');
  const checkpoint = { missionId: blocked.id, name: 'CP-2', firstLine: 'Repair', goalCheck: [], nextActionText: 'repair',
    repair: { incidentId: 'existing-incident', command: 'npm test', authorizedGates: ['npm test'], authorizedCriteria: ['actual requirement'],
      attempt: 1, evidenceRecorded: false, verified: false,
      blocker: { command: 'npm test', diagnostic: 'Locked criterion contradicts the required behavior', authorityReason: 'Operator owns the requirement', proposedCorrection: 'Clarify the criterion' } } };
  const result = await board(storeFor([{ ...blocked, checkpoints: [checkpoint] }]));
  try {
    const item = result.projection.attentionQueue[0]!;
    assert.equal(item.action?.kind, 'manual', 'investigation must not acknowledge the operator boundary');
    assert.equal(item.card.commands.find(command => command.command === 'active')?.enabled, false);
    assert.match(item.reason.kind === 'blocking' ? item.reason.detail : '', /Operator owns the requirement/);
    assert.match(item.card.nextActionText ?? '', /px checkpoint record --name CP-2/);
    assert.match(item.card.nextActionText ?? '', /px checkpoint correct-invalid-contract --name CP-2/);
    assert.match(item.card.nextActionText ?? '', /Then px review task-operator-path/);
  } finally { fs.rmSync(result.root, { recursive: true, force: true }); }
});
