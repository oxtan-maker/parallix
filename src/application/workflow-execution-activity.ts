import { agentFamily } from '../domain/agents.js';
import type { ExecutionActivity } from '../domain/execution-activity.js';
import type { WorkflowOperationRecord as WorkflowOperation } from './ports/workflow-operation.js';

/** Attribute activity to the durable workflow and distinguish ownership boundaries from work. */
export function executionActivity(operation: WorkflowOperation, state: ExecutionActivity['state'], summary: string,
  publisher = operation.owner, revision: string | null = null): ExecutionActivity {
  return { missionId: operation.missionId, operationId: operation.id, operationGeneration: operation.generation,
    workflowBoundary: activityBoundary(operation, state),
    revision,
    phase: operationPhase(operation.command),
    state, summary, actor: operation.activityActor ?? activityActor(state), model: null,
    timeState: operationTimeState(state, publisher, summary),
    agent: operation.agent ? agentFamily(operation.agent) : null, processId: publisher?.pid ?? null, processIdentity: publisher?.identity ?? null,
    blockedReason: state === 'blocked' ? summary : null, occurredAt: new Date().toISOString() };
}

function activityBoundary(operation: WorkflowOperation, state: ExecutionActivity['state']): ExecutionActivity['workflowBoundary'] {
  if (operation.phase === 'accepted') { return 'admission'; }
  if (operation.phase === 'stopped' || operation.phase === 'interrupted') { return 'settlement'; }
  if (operation.phase === 'stopping') { return state === 'blocked' ? 'ownership-uncertain' : 'stop-request'; }
  return undefined;
}

function operationPhase(command: WorkflowOperation['command']): ExecutionActivity['phase'] {
  const phases: Record<WorkflowOperation['command'], ExecutionActivity['phase']> = {
    'active:execute': 'execute', 'draft:create': 'draft', 'rebase:run': 'rebase',
    'integrate:merge': 'integrate', 'review:submit': 'review',
  };
  return phases[command];
}

function activityActor(state: ExecutionActivity['state']): ExecutionActivity['actor'] {
  return state === 'blocked' ? 'unattributed' : 'parallix';
}

function operationTimeState(state: ExecutionActivity['state'], publisher: WorkflowOperation['owner'], summary: string): ExecutionActivity['timeState'] {
  return state === 'blocked' || !publisher || summary.includes('waiting') ? 'waiting' : 'working';
}
