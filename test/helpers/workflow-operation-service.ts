import assert from 'node:assert/strict';
import { completed } from '../../src/application/contracts.js';
import type { BoardCommandRequest } from '../../src/application/controller/board-command.js';
import { missionVersion, type MissionTransitionStore } from '../../src/application/domain-ports.js';
import type { WorkflowOperationStore, WorkflowProcessPort } from '../../src/application/ports/workflow-operation.js';
import { WorkflowOperationService } from '../../src/application/workflow-operation-service.js';
import type { LaneTransitionEvent } from '../../src/domain/board-event.js';
import { repositoryId } from '../../src/domain/repository.js';
import type { WorkflowOperation } from '../../src/domain/workflow-operation.js';
import { memoryExecutionActivity } from '../fixtures/execution-activity.js';
import { fixtureMission } from '../fixtures/mission-builders.js';

export function activeWorkflowRequest(id = 'request-one', mission = 'task-one'): BoardCommandRequest {
  return { operationId: id, requestKey: id, actor: 'board', kind: 'active:execute', missionId: mission, missionStatusAtRequest: 'refined', capabilities: new Set(['active:execute']) };
}

export function workflowOperationFixture(draftInput = false, wait?: { now(): number; timeoutMs: number }, preparation: {
  select?: ConstructorParameters<typeof WorkflowOperationService>[5];
  draft?: ConstructorParameters<typeof WorkflowOperationService>[7];
  eligible?: (_agent: string) => Promise<boolean>;
  reviewExecution?: ConstructorParameters<typeof WorkflowOperationService>[12];
  revision?: () => string | null;
  landedSquash?: (_mission: string) => string | null;
} = {}) {
  const rows = new Map<string, WorkflowOperation>();
  let tail: Promise<unknown> = Promise.resolve();
  let writing = false;
  const activity = memoryExecutionActivity();
  const operations: WorkflowOperationStore = {
    activity,
    readOnly: work => tail.then(work),
    transaction<T>(work: () => Promise<T>): Promise<T> {
      const next = tail.then(async () => {
        writing = true;
        try { return await work(); } finally { writing = false; }
      });
      tail = next.catch(() => {}); return next;
    },
    async get(id) { return rows.get(id) ?? null; },
    async byRequest(mission, key) { return [...rows.values()].find(row => row.missionId === mission && row.requestKey === key) ?? null; },
    async current(mission) { return [...rows.values()].find(row => row.missionId === mission && ['accepted', 'executing', 'stopping'].includes(row.phase)) ?? null; },
    async open() { return [...rows.values()].filter(row => ['accepted', 'executing', 'stopping'].includes(row.phase)); },
    async latest(mission) { return [...rows.values()].filter(row => row.missionId === mission).at(-1) ?? null; },
    async latestByMission() { return [...rows.values()]; },
    async insert(row) { rows.set(row.id, row); },
    async replace(row, generation) { assert.equal(rows.get(row.id)?.generation, generation); rows.set(row.id, row); },
  };
  const missions = new Map(['task-one', 'task-two'].map(slug => [slug, fixtureMission(slug, { status: 'refined' })]));
  const events: string[] = [];
  const laneEvents: LaneTransitionEvent[] = [];
  const versions = new Map<string, number>();
  const store: MissionTransitionStore = {
    async load(id) { const mission = missions.get(id); return mission ? { kind: 'found', mission, version: missionVersion(versions.get(id) ?? 1) } : { kind: 'missing' }; },
    async save(mission) { missions.set(mission.id, mission); const version = (versions.get(mission.id) ?? 1) + 1; versions.set(mission.id, version); return missionVersion(version); },
    async saveWithTransition(mission, _version, event) { const version = await store.save(mission, _version); events.push(`${event.from}:${event.to}`); laneEvents.push(event); return version; },
  };
  let live: boolean | null = true;
  let stopped = true;
  let failLaunch = false;
  let effectsSettled = true;
  const launches: string[] = [];
  const processes: WorkflowProcessPort = {
    identity() { return { pid: 100, identity: 'owner-start' }; },
    async launch(id) { launches.push(id); if (failLaunch) { throw new Error('spawn failed'); } },
    async alive() { return live; }, async effectsSettled() { return effectsSettled; }, async stop() { return stopped; },
  };
  const publications: Array<Parameters<typeof activity.publish>[0] & { sourceId: string }> = [];
  const publish = activity.publish;
  activity.publish = async (event, sourceId) => { publications.push({ ...event, sourceId }); await publish(event, sourceId); };
  const openService = () => new WorkflowOperationService(operations, store, { canExecute: () => true, async dispatch<T>() { return completed({} as T); } }, processes,
    repositoryId('parallix'), preparation.select ?? (async () => 'codex'), async () => {}, preparation.draft ?? (draftInput ? async () => ({ title: 'Backlog source', labels: [], status: 'backlog' }) : undefined), undefined, wait, preparation.eligible ?? (async () => true), preparation.revision,
    preparation.reviewExecution ?? confirmedAbsence, preparation.landedSquash);
  return { service: openService(), openService, store, operations, activity, missions, events, laneEvents, launches, publications, processes, isWriting: () => writing, setLaunchFailure: (value: boolean) => { failLaunch = value; }, setEffectsSettled: (value: boolean) => { effectsSettled = value; }, setLive: (value: boolean | null) => { live = value; }, setStopped: (value: boolean) => { stopped = value; } };
}

export const confirmedAbsence = async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } });
