import { admitWebWorkflow } from './workflow-route.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { BoardProjection } from '../../application/projections/board.js';
import { completed, failure, rejected } from '../../application/contracts.js';
import type { WebHostOptions } from './host.js';
import { isEditMissionBody } from './transport-edit-mission.js';
import { toWebBoardSnapshot, isCreateMissionBody, isInvalidWebCommandRequest, validateWebCommandRequest, WEB_AGENT_RUNTIME_BLOCK_PATH, WEB_CODEX_RUNTIME_BLOCK_PATH } from './transport.js';
import { dispatchProjectedCommand, dispatchEditMission, dispatchCreateMission, readFreshProjection, sendCommandResult } from './host-support.js';
import type { SharedProjectionRead } from './shared-build.js';
import { agentFamily, agentRouteKey, parseAgentRoute, type AgentBlockRoute, type AgentFamily } from '../../domain/agents.js';
import { isPlainObject } from './transport-validation-primitives.js';

export const WEB_COMMANDS_PATH = '/api/commands';

export function registerCommandRoute(app: FastifyInstance, options: Pick<WebHostOptions, 'commandDispatcher' | 'clearAgentRuntimeBlock'>,
  readProjection?: () => Promise<SharedProjectionRead<BoardProjection>>, afterDispatch: () => Promise<void> = async () => {}) {
  async function clearBlock(reply: FastifyReply, family: AgentFamily, route?: AgentBlockRoute, label = 'agent runtime block') {
    const clear = options.clearAgentRuntimeBlock?.();
    if (clear === undefined) {
      return sendCommandResult(reply, 503, failure('unavailable', `Clearing the ${label} is unavailable`));
    }
    try {
      await clear(family, route);
    } catch {
      return sendCommandResult(reply, 500, failure('execution', `Could not clear the ${label}`));
    }
    await afterDispatch();
    return sendCommandResult(reply, 200, completed(null));
  }

  app.post(WEB_CODEX_RUNTIME_BLOCK_PATH, async (request, reply) => {
    const body = request.body;
    if (!isPlainObject(body) || Object.keys(body).length !== 1 || body.confirm !== true) {
      return sendCommandResult(reply, 400, rejected('validation', 'Explicit confirmation is required to clear the Codex runtime block'));
    }
    return clearBlock(reply, agentFamily('codex'), undefined, 'Codex runtime block');
  });

  app.post(WEB_AGENT_RUNTIME_BLOCK_PATH, async (request, reply) => {
    const body = request.body;
    if (!isPlainObject(body) || body.confirm !== true) {
      return sendCommandResult(reply, 400, rejected('validation', 'Explicit confirmation is required to clear an agent runtime block'));
    }
    const target = parseBlockTarget(body);
    if (!target) {
      return sendCommandResult(reply, 400, rejected('validation', 'Supply an agent family and, for a route block, both model and provider'));
    }
    return clearBlock(reply, target.family, target.route);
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

function parseBlockTarget(body: Record<string, unknown>): { family: AgentFamily; route?: AgentBlockRoute } | null {
  if (Object.keys(body).some(key => key !== 'confirm' && key !== 'family' && key !== 'route')
    || typeof body.family !== 'string') { return null; }
  let family: AgentFamily;
  try { family = agentFamily(body.family); } catch { return null; }
  if (family !== body.family) { return null; }
  if (!Object.hasOwn(body, 'route')) { return { family }; }
  const { route } = body;
  if (!isPlainObject(route) || Object.keys(route).length !== 2
    || typeof route.model !== 'string' || !route.model.trim()
    || typeof route.provider !== 'string' || !route.provider.trim()) { return null; }
  return { family, route: { model: route.model, provider: route.provider } };
}

function validateFamily(reply: FastifyReply, agent: string | undefined,
  read: SharedProjectionRead<BoardProjection>): boolean {
  if (agent === undefined) { return true; }
  if (read.freshness.state !== 'fresh') {
    sendCommandResult(reply, 503, failure('unavailable', read.freshness.reason ?? 'Agent availability cannot be checked; refresh and retry'));
    return false;
  }
  const snapshot = toWebBoardSnapshot(read.projection, read.families.workflow);
  const route = parseAgentRoute(agent);
  const family = route
    ? snapshot.agentAvailability.find(candidate => candidate.family === route.agent)?.implementationRoutes
      ?.find(candidate => candidate.route && agentRouteKey({ agent: candidate.family, ...candidate.route }) === agentRouteKey(route))
    : snapshot.agentAvailability.find(candidate => candidate.family === agent);
  if (family?.available && family.blockedFor.kind === 'finite' && family.blockedFor.ms === 0) { return true; }
  sendCommandResult(reply, 409, rejected('validation', `Agent ${agent} is unknown or unavailable. Refresh and choose an available family.`));
  return false;
}
