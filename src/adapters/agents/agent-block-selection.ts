import { agentPolicyStep, parseAgentRoute } from '../../domain/agents.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
/**
 * Cohesive runtime-block selection logic for the workflow launch loop.
 *
 * The loop must never launch a family the authoritative runtime blocklist
 * currently blocks, and must report a clear all-blocked failure when every
 * eligible family for a step is blocked. This module owns that logic plus its
 * default SQLite/config data sources so the launch loop stays small and the
 * block rules have one home.
 */
import { CONFIG_PATH, configuredAgentPolicy, readAgentConfig } from './agent-config.js';
import { resolvePersistedAgentBlock } from './agent-block-authority.js';
import { WORKFLOW_AGENT_NAMES } from './agent-family-names.js';
import { materializeBlocklistSnapshot, type OperatorBlocklistOverlay } from '../sqlite/blocklist-snapshot.js';

export interface BlockContext {
  /** Families to exclude from selection: already-tried plus runtime-blocked. */
  readonly exclude: ReadonlySet<string>;
  /** True only when the runtime blocklist blocks every eligible family for the step. */
  readonly allEligibleBlocked: boolean;
  /** Runtime-blocked families that are actually eligible for this step. */
  readonly blockedEligible: readonly string[];
  readonly blockDetails?: ReadonlyMap<string, string>;
  /** Families the step policy allows, intersected with the blocked set. */
  readonly eligible: readonly string[];
  /** The full runtime-blocked set, used to gate the last-resort fallback. */
  readonly blocked: ReadonlySet<string>;
  /** null means the authoritative read failed. An empty object is a successful read. */
  readonly runtimeBlocklist?: OperatorBlocklistOverlay | null;
}

/**
 * Combine the tried set with the runtime-blocked set into one selection exclude
 * set, and report whether every eligible family is blocked. Intersecting the
 * blocked set with the step-eligible set keeps the all-blocked message honest
 * — it only names families the step would have considered.
 */
export function resolveBlockContext(
  eligible: readonly string[],
  tried: ReadonlySet<string>,
  blocked: ReadonlySet<string>,
): BlockContext {
  const blockedEligible = eligible.filter((family) => blocked.has(family));
  return {
    exclude: new Set<string>([...tried, ...blocked]),
    allEligibleBlocked: eligible.length > 0 && blockedEligible.length === eligible.length,
    blockedEligible,
    eligible,
    blocked,
  };
}

/**
 * Filter last-resort fallback candidates by the runtime-blocked set so the
 * single-family escape hatch never selects a blocked family (SC 2/SC 3).
 */
export function filterBlockedFallback(
  candidates: readonly string[],
  blocked: ReadonlySet<string>,
): string[] {
  return candidates.filter((family) => !blocked.has(family));
}

/**
 * Default runtime-block context for a step: the SQLite authoritative blocklist
 * intersected with the config-driven step-eligible set. Reads fail soft so a
 * missing database never poisons selection — the per-agent `isAgentBlockedFn`
 * remains the launch-time backstop. The tried set is threaded through so the
 * exclude set accumulates across loop iterations.
 */
export async function defaultBlockContext(
  step: string,
  tried: ReadonlySet<string>,
  configuration?: ParallixConfiguration,
  worktree?: string,
): Promise<BlockContext> {
  const config = readAgentConfig(CONFIG_PATH, { configuration, worktree });
  const policyStep = agentPolicyStep(step);
  const eligible = policyStep === 'active' ? configuredAgentPolicy(config, step, WORKFLOW_AGENT_NAMES).eligible
    : config?.steps?.[policyStep]?.eligible ?? WORKFLOW_AGENT_NAMES;
  const runtimeBlocklist = await readRuntimeBlocklist(configuration).catch(() => null);
  const nowMs = Date.now();
  const blockDetails = new Map<string, string>();
  for (const key of new Set([...WORKFLOW_AGENT_NAMES, ...eligible, ...tried])) {
    const route = parseAgentRoute(key);
    const block = resolvePersistedAgentBlock(route?.agent ?? key, runtimeBlocklist ?? {}, config, nowMs, route);
    if (!block.blocked) { continue; }
    const reason = block.reason ?? 'blocked by the block authority';
    blockDetails.set(key, block.until ? `${reason} until ${block.until}` : reason);
  }
  return { ...resolveBlockContext(eligible, tried, new Set(blockDetails.keys())), blockDetails, runtimeBlocklist };
}

/**
 * Families the step policy allows, independent of the config blocklist. Used
 * to decide whether the runtime blocklist covers every eligible family for the
 * step. Reads the config blocklist; a missing config yields the full workflow
 * family set so selection degrades rather than crashing.
 */
export function defaultStepEligibleFamilies(step: string, configuration?: ParallixConfiguration): readonly string[] {
  const config = readAgentConfig(CONFIG_PATH, { configuration });
  if (!config || !config.steps || !config.steps[agentPolicyStep(step)]) { return [...WORKFLOW_AGENT_NAMES]; }
  return config.steps[agentPolicyStep(step)].eligible ?? [...WORKFLOW_AGENT_NAMES];
}

/**
 * Read the authoritative SQLite blocklist in one query so related route
 * decisions can use the same snapshot.
 */
async function readRuntimeBlocklist(configuration?: ParallixConfiguration): Promise<OperatorBlocklistOverlay> {
  const { initOperatorState } = await import('../sqlite/adapter-factory.js');
  const { SqliteBlocklistRepository } = await import('../sqlite/blocklist-repository.js');
  const state = await initOperatorState({ configuration });
  return materializeBlocklistSnapshot(await new SqliteBlocklistRepository(state.db).findAll());
}

export async function readAgentBlockSnapshot(configuration?: ParallixConfiguration, worktree?: string) {
  const persisted = await readRuntimeBlocklist(configuration);
  const config = readAgentConfig(CONFIG_PATH, { configuration, worktree });
  const nowMs = Date.now();
  return (agent: string, route?: import('../../domain/agents.js').AgentBlockRoute) =>
    resolvePersistedAgentBlock(agent, persisted, config, nowMs, route).blocked;
}
