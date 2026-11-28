import { admitWebWorkflow } from './workflow-route.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BoardProjection } from '../../application/projections/board.js';
import { completed, failure, rejected } from '../../application/contracts.js';
import type { WebHostOptions } from './host.js';
import { isEditMissionBody } from './transport-edit-mission.js';
import { toWebBoardSnapshot, isCreateMissionBody, isInvalidWebCommandRequest, validateWebCommandRequest, WEB_CODEX_RUNTIME_BLOCK_PATH } from './transport.js';
import { dispatchProjectedCommand, dispatchEditMission, dispatchCreateMission, readFreshProjection, sendCommandResult } from './host-support.js';
import type { SharedProjectionRead } from './shared-build.js';

export const WEB_COMMANDS_PATH = '/api/commands';

export function registerCommandRoute(app: FastifyInstance, options: Pick<WebHostOptions, 'commandDispatcher' | 'clearCodexRuntimeBlock'>,
  readProjection?: () => Promise<SharedProjectionRead<BoardProjection>>, afterDispatch: () => Promise<void> = async () => {}) {
  app.post(WEB_CODEX_RUNTIME_BLOCK_PATH, async (request, reply) => {
    const body = request.body;
    if (typeof body !== 'object' || body === null || Object.keys(body).length !== 1
      || !('confirm' in body) || body.confirm !== true) {
      return sendCommandResult(reply, 400, rejected('validation', 'Explicit confirmation is required to clear the Codex runtime block'));
    }
    const clear = options.clearCodexRuntimeBlock?.();
    if (clear === undefined) {
      return sendCommandResult(reply, 503, failure('unavailable', 'Clearing the Codex runtime block is unavailable'));
    }
    try {
      await clear();
    } catch {
      return sendCommandResult(reply, 500, failure('execution', 'Could not clear the Codex runtime block'));
    }
    await afterDispatch();
    return sendCommandResult(reply, 200, completed(null));
  });

  app.post(WEB_COMMANDS_PATH, async (request, reply) => {
    const dispatcher = options.commandDispatcher?.();
    if (dispatcher === undefined || dispatcher === null) {
      return sendCommandResult(reply, 503, failure('unavailable', 'command dispatcher port is not wired'));
    }
    if (isEditMissionBody(request.body)) { return dispatchEditMission(reply, dispatcher, request.body, afterDispatch); }
    if (isCreateMissionBody(request.body)) { return dispatchCreateMission(reply, dispatcher, request.body, afterDispatch); }
    const validation = validateWebCommandRequest(request.body);
    if (isInvalidWebCommandRequest(validation)) {
      return sendCommandResult(reply, 400, rejected('validation', validation.problems.join('; ')));
    }
    if (!dispatcher.canExecute(validation.value.kind)) {
      return sendCommandResult(reply, 409, failure('conflict', 'This workflow capability is unavailable'));
    }
    const read = await readFreshProjection(reply, readProjection);
    if (read === null) { return; }
    if (!validateFamily(reply, validation.value.agent, read)) { return; }
    if (await admitWebWorkflow(reply, dispatcher, validation.value, afterDispatch)) { return; }
    return dispatchProjectedCommand(reply, dispatcher, validation.value, read, afterDispatch);
  });
}


function validateFamily(reply: FastifyReply, agent: string | undefined,
  read: SharedProjectionRead<BoardProjection>): boolean {
  if (agent === undefined) { return true; }
  if (read.freshness.state !== 'fresh') {
    sendCommandResult(reply, 503, failure('unavailable', read.freshness.reason ?? 'Agent availability cannot be checked; refresh and retry'));
    return false;
  }
  const snapshot = toWebBoardSnapshot(read.projection, read.families.workflow);
  const family = snapshot.agentAvailability.find(candidate => candidate.family === agent);
  if (family?.available && family.blockedFor.kind === 'finite' && family.blockedFor.ms === 0) { return true; }
  sendCommandResult(reply, 409, rejected('validation', `Agent ${agent} is unknown or unavailable. Refresh and choose an available family.`));
  return false;
}
