import { activitySnapshots } from '../../fixtures/execution-activity.js';
import { TerminalStream as Stream } from '../../helpers/terminal-stream.js';
import type { ExecutionActivity } from '../../../src/application/recording/execution-activity-recorder.js';
import type { BoardProjection } from '../../../src/application/projections/board.js';
import { fixtureMission as completeMissionFixture } from '../../fixtures/mission-builders.js';
import { missionId as fixtureMissionId } from '../../../src/domain/mission.js';
/**
 * TASK-2370 reproduction — the board cannot tell live mission work from work
 * that needs an operator, and an open interactive board never notices an
 * externally caused change.
 *
 * Three defects, one per test:
 *
 *  A. `BoardProjectionBuilder` hard-codes `currentWork: null`, so a live
 *     operation is invisible in the shared projection.
 *  B. Liveness is inferred from an OS-process scan, so a live review phase run
 *     by another family is misidentified as "nobody is working" and the mission
 *     is pushed into the human attention queue.
 *  C. An already-open interactive board renders one static projection; a change
 *     made by another `px` process is not observed without a restart.
 *
 * Every test is hermetic: no agent launch, no Git, no database, no process
 * scan. The current-work reader and the projection subscription are supplied as
 * plain in-memory fakes.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { BoardProjectionBuilder } from '../../../src/application/projections/board-readers.js';
import type {
  AgentReadAdapter,
  GateReadAdapter,
  GitReadAdapter,
  MissionReadAdapter,
  OperationLogReadAdapter,
  ReviewReadAdapter,
} from '../../../src/application/projections/board-readers.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionId, missionLabels, type Mission } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { makeCard, makeProjection } from '../../fixtures/board-projection.js';

const repo = repositoryId('parallix');
const liveMission = missionId('task-0001');

function makeMissionAdapter(missions: readonly Mission[]): MissionReadAdapter {
  return {
    async loadAllMissions() { return missions; },
    async loadMission(id) { return missions.find((mission) => mission.id === id) ?? null; },
    getSourceFacts() { return [{ source: 'task-markdown', status: 'fresh' as const, value: 'loaded' }]; },
  };
}

const reviews: ReviewReadAdapter = {
  async loadReviews(ids) { return new Map(ids.map((id) => [id, { review: null, approval: null }])); },
};

const gates: GateReadAdapter = { async observeGate() { return { state: 'passed', note: null }; } };

const git: GitReadAdapter = {
  async loadRepositoryId() { return repo; },
  async loadHeadCommit() { return 'head-commit'; },
};

const operationLog: OperationLogReadAdapter = { async loadOperationLog() { return []; } };

/** Agent adapter whose process scan reports the given running sessions. */
function makeAgentAdapter(
  runningSessions: readonly { missionId: ReturnType<typeof missionId>; family: ReturnType<typeof agentFamily> | null }[] | null,
): AgentReadAdapter {
  return {
    async loadAgentAvailability() {
      return [
        { family: agentFamily('claude'), launcherAvailable: true, block: { kind: 'none' } },
        { family: agentFamily('qwen'), launcherAvailable: true, block: { kind: 'none' } },
      ];
    },
    async loadAssignedAgent() { return agentFamily('claude'); },
    async loadRunningSessions() { return runningSessions; },
  };
}

function mission(overrides: Partial<Mission> = {}): Mission {
  return completeMissionFixture(String(liveMission), {
    id: liveMission,
    repositoryId: repo,
    title: 'Live mission',
    labels: missionLabels(['bug']),
    status: 'active',
    closedAt: null,
    assignee: agentFamily('claude'),
    checkpoints: [],
    review: null,
    netEngineeringLines: null,
    ...overrides,
  });
}

/**
 * An in-memory current-work authority. Production supplies the operational-fact
 * reader; the shape asserted here is the one the board consumes.
 */
function makeCurrentWorkAdapter(records: readonly ExecutionActivity[]) {
  return { async loadCurrentWork() { return activitySnapshots(records); }, async loadMissionCurrentWork(id: import('../../../src/domain/mission.js').MissionId) { return activitySnapshots(records.filter(record => record.missionId === id)); } };
}

// ---------------------------------------------------------------------------
// A. A live operation has no projected current work
// ---------------------------------------------------------------------------

test('TASK-2370 repro A: a live operation is projected as current work on the board card', async () => {
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter([mission()]),
    reviews,
    gates,
    makeAgentAdapter([{ missionId: liveMission, family: agentFamily('claude') }]),
    git,
    operationLog,
    {
      currentWork: makeCurrentWorkAdapter([{
        missionId: liveMission,
        operationId: 'op-active-1',
        phase: 'execute',
        state: 'running',
        summary: 'running execute agent',
        agent: agentFamily('claude'),
        processId: process.pid,
        occurredAt: new Date().toISOString(),
        blockedReason: null,
      }]),
    },
  );

  const projection = await builder.build();
  const card = projection.stages.flatMap((stage) => stage.cards).find((entry) => entry.id === liveMission);

  assert.ok(card, 'the live mission must appear on the board');
  assert.ok(card.currentWork, 'a live operation must project current work rather than null');
  assert.equal(card.currentWork.phase, 'execute');
  assert.equal(card.currentWork.agent, agentFamily('claude'));
  assert.equal(card.currentWork.summary, 'running execute agent');
});

// ---------------------------------------------------------------------------
// B. Process inference misidentifies a live non-active phase
// ---------------------------------------------------------------------------

test('TASK-2370 repro B: a live review phase is not misidentified as needing a human when the process scan sees nothing', async () => {
  const builder = new BoardProjectionBuilder(
    makeMissionAdapter([mission({ status: 'review' })]),
    reviews,
    gates,
    // The process scan cannot attribute `px review` to a mission, so it reports
    // no running session at all. That must not conclude "nobody is working".
    makeAgentAdapter([]),
    git,
    operationLog,
    {
      currentWork: makeCurrentWorkAdapter([{
        missionId: liveMission,
        operationId: 'op-review-1',
        phase: 'review',
        state: 'running',
        summary: 'reviewer round 1',
        agent: agentFamily('qwen'),
        processId: process.pid,
        occurredAt: new Date().toISOString(),
        blockedReason: null,
      }]),
    },
  );

  const projection = await builder.build();
  const card = projection.stages.flatMap((stage) => stage.cards).find((entry) => entry.id === liveMission);
  const attention = projection.attentionQueue.find((item) => item.missionId === liveMission);

  assert.ok(card?.currentWork, 'a live review operation must project current work');
  assert.equal(card.currentWork.phase, 'review');
  assert.equal(card.currentWork.agent, agentFamily('qwen'), 'the authoritative family must win over the process scan');
  // TASK-2444: a mission with nothing to say is not queued at all —
  // absence from the queue is the "not NEEDS YOU" answer.
  assert.equal(attention, undefined, 'a mission with live work is WORKING, not NEEDS YOU, and never queued without a reason');
});

// ---------------------------------------------------------------------------
// C. An open interactive board does not observe an external change
// ---------------------------------------------------------------------------


test('TASK-2370 repro C: an already-open interactive board rebuilds after an external board-relevant change', async () => {
  const ink = await import('ink');
  const React = await import('react');
  const { BoardShell } = await import('../../../src/interfaces/tui/shell.js');

  const before = makeProjection({ refined: [makeCard({ id: fixtureMissionId('task-before'), lane: 'refined', status: 'refined', rawStatus: 'refined' })] });
  const after = makeProjection(
    { active: [makeCard({ id: fixtureMissionId('task-after'), lane: 'active', status: 'active', rawStatus: 'active' })] },
    'after-repository',
  );

  // Stands in for another `px` process changing shared state: the application
  // boundary hands the shell a new projection; the shell must re-render it.
  let publish: { value: ((_projection: BoardProjection) => void) | null } = { value: null };
  const subscribeProjection = (onChange: (_projection: BoardProjection) => void) => {
    publish.value = onChange;
    return () => { publish.value = null; };
  };

  const stdin = new Stream();
  const stdout = new Stream();
  const instance = ink.render(
    React.createElement(BoardShell, { projection: before, subscribeProjection }),
    { stdin, stdout, patchConsole: false, exitOnCtrlC: false },
  );

  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.ok(publish.value, 'the shell must subscribe to shared projection changes while it is open');
  publish.value(after);
  await new Promise((resolve) => setTimeout(resolve, 60));
  instance.unmount();

  const rendered = stdout.writes.join('');
  assert.match(rendered, /after-repository/, 'the open board must show the externally changed projection without a restart');
});
