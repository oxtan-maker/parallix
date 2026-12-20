import type { FastifyInstance, FastifyReply } from 'fastify';
import { boardCommandRequest, type BoardCommandDispatcher } from '../../application/controller/board-command.js';
import { isWorkflowCommand, type WorkflowAdmission } from '../../application/workflow-operation-service.js';
import { isOpenWorkflow, type WorkflowOperation } from '../../domain/workflow-operation.js';
import { completed, failure } from '../../application/contracts.js';
import type { WebCommandRequest } from './transport-types.js';
import { WEB_TRANSPORT_VERSION } from './transport-types.js';
import { sendCommandResult, selectedFamilyFields } from './host-support.js';

const ADMISSION_ERROR_STATUSES: Readonly<Record<string, number>> = { conflict: 409, validation: 400, capability: 403 };

function settledWorkflowOutcome(operation: WorkflowOperation) {
  const value = { operationId: operation.id, phase: operation.phase };
  return operation.phase === 'completed' ? completed(value)
    : { ...failure(operation.phase === 'stopped' ? 'cancelled' : 'execution', operation.reason ?? operation.phase), value };
}

/** Returns false only for commands that are not workflow commands. */
export async function admitWebWorkflow(reply: FastifyReply, dispatcher: BoardCommandDispatcher, command: WebCommandRequest,
  afterDispatch: () => void | Promise<void>): Promise<boolean> {
  if (!isWorkflowCommand(command.kind) && command.kind !== 'workflow:stop') { return false; }
  if (command.kind !== 'workflow:stop' && !dispatcher.admit) {
    // A workflow command must pass shared admission; never dispatch it directly as the board.
    sendCommandResult(reply, 503, failure('unavailable', 'Workflow admission is unavailable'));
    return true;
  }
  const request = boardCommandRequest({
    actor: command.kind === 'review:submit' ? 'operator' : 'board',
    requestKey: command.requestKey, kind: command.kind, missionId: command.missionId,
    reviewInput: command.kind === 'review:submit' ? { mode: 'enter', reset: false, verbose: false, noGate: false } : undefined,
    missionStatusAtRequest: command.missionStatusAtRequest,
    ...selectedFamilyFields(command.agent),
  });
  try {
    if (command.kind === 'workflow:stop') {
      const result = await dispatcher.dispatch(request);
      await afterDispatch(); sendCommandResult(reply, result.error?.kind === 'conflict' ? 409 : 200, result); return true;
    }
    await sendWorkflowAdmission(reply, await dispatcher.admit!(request), afterDispatch);
  } catch (error) { sendCommandResult(reply, 503, failure('unavailable', error instanceof Error ? error.message : String(error))); }
  return true;
}

async function sendWorkflowAdmission(reply: FastifyReply, outcome: WorkflowAdmission, afterDispatch: () => void | Promise<void>) {
  if (outcome.status !== 'accepted') {
    const errorKind = outcome.error?.kind ?? 'unavailable';
    if (errorKind === 'conflict' || errorKind === 'validation') { await afterDispatch(); }
    sendCommandResult(reply, ADMISSION_ERROR_STATUSES[errorKind] ?? 503, outcome);
    return;
  }
  await afterDispatch();
  const operation = outcome.operation;
  if (!isOpenWorkflow(operation)) {
    sendCommandResult(reply, 200, settledWorkflowOutcome(operation));
    return;
  }
  reply.code(202).type('application/json; charset=utf-8').send({
    kind: 'command-result', transportVersion: WEB_TRANSPORT_VERSION, status: 'accepted', error: null, durableEvidence: [],
    value: { operationId: operation.id, phase: operation.phase, statusUrl: `/api/operations/${encodeURIComponent(operation.id)}` },
  });
}

export function registerWorkflowReads(app: FastifyInstance, dispatcher: () => BoardCommandDispatcher | null): void {
  app.get('/api/operations/:id', async (request, reply) => {
    const id = (request.params as { id: string }).id;
    if (id.length > 128) { return reply.code(400).send({ error: 'Invalid operation identity' }); }
    const operation = await dispatcher()?.operation?.(id);
    if (!operation) { return reply.code(404).send({ error: 'Operation not found' }); }
    return reply.send({ operation: { id: operation.id, missionId: operation.missionId, command: operation.command, phase: operation.phase,
      owner: operation.owner, generation: operation.generation, agent: operation.agent, reviewer: operation.reviewer,
      createdAt: operation.createdAt, updatedAt: operation.updatedAt, reason: operation.reason } });
  });
}
