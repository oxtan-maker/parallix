import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { agentPolicyStep, agentRouteKey, parseAgentRoute, type AgentRoute } from '../../domain/agents.js';
import { resolveAgentRouteFallbacks, type resolveAgentModel } from '../config/product-config.js';
import { readAgentBlockSnapshot } from './agent-block-selection.js';
import { PinnedAgentUnavailableError, type StartAgentOptions } from './agent-launch-context.js';
import { assertAgentSupported, isDeepInfraStandardRoute, launcherProbeKey, resolveConfiguredAgentRoute } from './launcher-selection.js';

export type RouteFallbackChoice = { primary: AgentRoute; mappedTarget: AgentRoute; blocked: boolean; target?: AgentRoute };

type RouteFallbackChecks = {
  worktree?: string;
  configuration?: ParallixConfiguration;
  resolveAgentModelFn?: typeof resolveAgentModel;
  isAgentBlockedFn?: StartAgentOptions['isAgentBlockedFn'];
  readAgentBlockSnapshot?: StartAgentOptions['readAgentBlockSnapshot'];
  assertAgentSupportedFn?: typeof assertAgentSupported;
  exclude?: readonly string[] | ReadonlySet<string>;
};

function mappedPrimaryRoute(key: string, mappings: Readonly<Record<string, string>>, checks: RouteFallbackChecks): AgentRoute | undefined {
  const exact = parseAgentRoute(key);
  if (exact) { return Object.hasOwn(mappings, key) ? exact : undefined; }
  if (!Object.keys(mappings).some(pin => pin.startsWith(`${key}:`))) { return undefined; }
  const { worktree, configuration, resolveAgentModelFn } = checks;
  const { blockRoute } = resolveConfiguredAgentRoute(key, worktree, configuration, resolveAgentModelFn);
  return blockRoute ? { ...blockRoute, agent: key } : undefined;
}

function isFallbackLaunchable(target: AgentRoute, checks: RouteFallbackChecks, probeCache?: Map<string, boolean>): boolean {
  const { worktree, configuration, resolveAgentModelFn } = checks;
  const assertSupported = checks.assertAgentSupportedFn ?? assertAgentSupported;
  try {
    const { runner, blockRoute } = resolveConfiguredAgentRoute(target.agent, worktree, configuration, resolveAgentModelFn, target);
    if (isDeepInfraStandardRoute(runner, blockRoute)) { return false; }
    const probeKey = assertSupported === assertAgentSupported
      ? launcherProbeKey(runner, configuration) : target.agent;
    const cached = probeCache?.get(probeKey);
    if (cached !== undefined) { return cached; }
    let supported = false;
    try {
      assertSupported(target.agent, worktree, configuration);
      supported = true;
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== 'LAUNCHER_UNAVAILABLE' && code !== 'UNKNOWN_AGENT') { throw error; }
    }
    probeCache?.set(probeKey, supported);
    return supported;
  } catch (error) {
    if (error instanceof PinnedAgentUnavailableError) { return false; }
    throw error;
  }
}

/** Resolve a mapping only against the block on this exact primary. */
export async function resolveBlockedRouteFallback(key: string, mappings: Readonly<Record<string, string>>,
  checks: RouteFallbackChecks, attempted?: ReadonlySet<string>, probeCache?: Map<string, boolean>): Promise<RouteFallbackChoice | undefined> {
  const primary = mappedPrimaryRoute(key, mappings, checks);
  if (!primary) { return undefined; }
  const targetKey = mappings[agentRouteKey(primary)];
  const target = targetKey && parseAgentRoute(targetKey);
  if (!target) { return undefined; }
  const excluded = new Set(checks.exclude);
  const allowed = ![primary.agent, key, target.agent, targetKey].some(candidate => excluded.has(candidate))
    && !attempted?.has(targetKey);
  return checkFallbackBlocks(primary, target, allowed, checks, probeCache);
}

async function checkFallbackBlocks(primary: AgentRoute, target: AgentRoute, allowed: boolean, checks: RouteFallbackChecks,
  probeCache?: Map<string, boolean>): Promise<RouteFallbackChoice> {
  const { isAgentBlockedFn } = checks;
  const readBlocks = checks.readAgentBlockSnapshot ?? (isAgentBlockedFn ? async () => isAgentBlockedFn
    : () => readAgentBlockSnapshot(checks.configuration, checks.worktree));
  const initiallyBlocked = await (await readBlocks())(primary.agent, primary);
  if (!initiallyBlocked || !allowed) {
    return { primary, mappedTarget: target, blocked: initiallyBlocked };
  }
  const launchable = isFallbackLaunchable(target, checks, probeCache);
  // Use one fresh authority snapshot for both routes after checking the launcher.
  const blockedNow = await readBlocks();
  const blocked = await blockedNow(primary.agent, primary);
  const targetAvailable = blocked && launchable && !await blockedNow(target.agent, target);
  return { primary, mappedTarget: target, blocked, ...(targetAvailable ? { target } : {}) };
}

export async function mappedRouteChoices(step: string, eligible: readonly string[], checks: RouteFallbackChecks,
  attempted?: ReadonlySet<string>): Promise<Map<string, RouteFallbackChoice>> {
  const choices = new Map<string, RouteFallbackChoice>();
  if (agentPolicyStep(step) !== 'active') { return choices; }
  const mappings = resolveAgentRouteFallbacks(checks.worktree);
  const probeCache = new Map<string, boolean>();
  for (const key of eligible) {
    const choice = await resolveBlockedRouteFallback(key, mappings, checks, attempted, probeCache);
    if (choice?.blocked) { choices.set(key, choice); }
  }
  return choices;
}
