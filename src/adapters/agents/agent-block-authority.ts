import { agentBlockState, type AgentBlockState } from '../../application/services/agent-block-service.js';
import type { AgentBlockEntry } from '../../application/ports/agent-blocklist.js';
import { agentRouteKey, type AgentBlockRoute } from '../../domain/agents.js';
import { parseBlockUntil, type AgentConfig } from './agent-config.js';

function localOverride(agent: string, entry: unknown, nowMs: number): AgentBlockState | null {
  if (entry === undefined) { return null; }
  const block = entry && typeof entry === 'object' ? entry as { blocked?: unknown; until?: unknown; reason?: string | null } : null;
  const unblocked = entry === false || block?.blocked === false;
  if (unblocked) {
    return { agent, eligible: true, blocked: false, until: null, reason: null, limit: null };
  }
  const indefinitelyBlocked = entry === true || block?.blocked === true;
  if (indefinitelyBlocked) {
    return { agent, eligible: false, blocked: true, until: null, reason: block?.reason ?? null, limit: null };
  }
  return timedOverride(agent, block, nowMs);
}

function timedOverride(agent: string, block: { until?: unknown; reason?: string | null } | null, nowMs: number): AgentBlockState | null {
  if (block && typeof block.until === 'string') {
    const until = block.until;
    if (parseBlockUntil(until) > nowMs) {
      return { agent, eligible: false, blocked: true, until, reason: block.reason ?? null, limit: null };
    }
  }

  return null;
}

/**
 * A local override replaces persistence at its own scope. An effective
 * family block covers every route even when a route has a local unblock.
 */
export function resolveAgentBlockAuthority(
  agent: string,
  runtimeState: AgentBlockState,
  config: AgentConfig | null | undefined,
  nowMs = Date.now(),
  routeState?: AgentBlockState,
  route?: AgentBlockRoute,
): AgentBlockState & { readonly runtimeBlocked?: true } {
  const family = localOverride(agent, config?.blocklist?.[agent], nowMs)
    ?? (runtimeState.blocked ? { ...runtimeState, runtimeBlocked: true } as const : runtimeState);
  if (family.blocked || !route) { return family; }
  const override = localOverride(agent, findRouteOverride(config, agent, route), nowMs);
  if (override) { return override.blocked ? { ...override, route } : family; }
  return routeState?.blocked ? { ...routeState, runtimeBlocked: true } : family;
}

function findRouteOverride(config: AgentConfig | null | undefined, agent: string, route: AgentBlockRoute) {
  if (!Array.isArray(config?.routeBlocklist)) { return undefined; }
  return config.routeBlocklist.find(entry => entry?.agent === agent
    && entry.model === route.model && entry.provider === route.provider);
}

/**
 * Synchronous selection decision over once-materialized persisted rows: the
 * rows are interpreted at the current instant by the same rule as
 * AgentBlockService, then the explicit local config entry takes precedence.
 */
export function resolvePersistedAgentBlock(
  agent: string,
  persisted: Readonly<Record<string, AgentBlockEntry>>,
  config: AgentConfig | null | undefined,
  nowMs = Date.now(),
  route?: AgentBlockRoute,
) {
  const family = agent.toLowerCase();
  const routeState = route && agentBlockState(agent, persisted[agentRouteKey({ agent: family, ...route })], nowMs);
  return resolveAgentBlockAuthority(agent, agentBlockState(agent, persisted[family], nowMs), config, nowMs, routeState, route);
}

export function isPersistedAgentBlocked(
  agent: string, persisted: Readonly<Record<string, AgentBlockEntry>>, config: AgentConfig | null, nowMs: number,
): boolean {
  return resolvePersistedAgentBlock(agent, persisted, config, nowMs).blocked;
}
