import type { ServingReplica } from '../../application/ports/custom-agent-admission.js';
import type { AgentLauncher } from './agent-process-types.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { KNOWN_AGENT_NAMES, WORKFLOW_AGENT_NAMES } from './agent-family-names.js';
import { commandInPath, probeLauncherHealth, probeLauncherHealthAsync, setCommandPathProbe, setLauncherHealthProbe } from './launcher-probes.js';
import * as fmt from '../../application/presentation/cli-format.js';
import { startCodexDraftAgent, resolveCodexCommand } from './codex.js';
import { startClaudeAgent, resolveClaudeCommand } from './claude.js';
import { startVibeAgent, resolveVibeCommand } from './vibe.js';
import { startOpencodeAgent, resolveOpencodeCommand } from './opencode.js';
import { startPiAgent, resolvePiCommand } from './pi.js';
import { startQwenAgent, resolveQwenCommand } from './qwen.js';
import { CONFIG_PATH, DEEPINFRA_STANDARD_KEY, DEEPINFRA_STANDARD_ROUTE, configuredAgentPolicy, readAgentConfig, type AgentConfig, type ReadAgentConfigOptions } from './agent-config.js';
import { isRegisteredAgentRoute, PROVIDER_QUALIFIED_RUNNERS, resolveAgentModel, resolveCustomRunner } from '../config/product-config.js';
import type { LauncherProbeResult } from './launcher-availability.js';
import { PinnedAgentUnavailableError } from './agent-launch-context.js';
import { originatingCodexStateRoot } from '../config/state-homes.js';
import { isPersistedAgentBlocked, resolvePersistedAgentBlock } from './agent-block-authority.js';
import type { RouteFallbackChoice } from './agent-route-fallback.js';
import { agentBlockOf } from '../../application/services/agent-block-service.js';
import type { AgentBlockEntry } from '../../application/ports/agent-blocklist.js';
import { agentPolicyStep, agentFamily, agentRouteKey, availabilityKey, blockedForMs, parseAgentRoute, selectAgent as selectFromSnapshot, selectionPolicy, splitProviderModel, AgentPoolExhaustedError, AgentSelectionPolicyError, type AgentAvailability, type AgentBlockRoute, type AgentFamily, type AgentRoute, type AgentSelectionSnapshot } from '../../domain/agents.js';

interface LauncherStatus {
  agent: string;
  supported: boolean;
  detail: string;
  health?: string;
  reason?: string;
}

type AgentSelectionOptions = ReadAgentConfigOptions & {
  configuration?: ParallixConfiguration;
  config?: AgentConfig | null;
  /** Once-materialized SQLite rows; when present they are the runtime block authority beneath local overrides. */
  runtimeBlocklist?: Readonly<Record<string, AgentBlockEntry>> | null;
  configPath?: string;
  exclude?: readonly string[] | ReadonlySet<string>;
  /** Launch retries can exclude a default choice without excluding its whole family. */
  excludeFamilies?: ReadonlySet<string>;
  worktree?: string;
  checkAvailability?: boolean;
  checkFamilyAvailability?: boolean;
  mappedRoutes?: ReadonlyMap<string, Omit<RouteFallbackChoice, 'mappedTarget'>>;
  launcherStatus?: (_family: string) => Pick<LauncherStatus, 'supported' | 'detail' | 'reason'>;
};

const LAUNCHERS: Record<string, AgentLauncher> = {
  codex: startCodexDraftAgent,
  claude: startClaudeAgent,
  vibe: startVibeAgent,
  opencode: startOpencodeAgent,
  pi: startPiAgent,
  qwen: startQwenAgent
};

const RESOLVERS: {[key: string]: (_configuration?: ParallixConfiguration) => string} = {
  codex: resolveCodexCommand,
  claude: resolveClaudeCommand,
  vibe: resolveVibeCommand,
  opencode: resolveOpencodeCommand,
  pi: resolvePiCommand,
  qwen: resolveQwenCommand
};

export function resolveConfiguredAgentRoute(
  agent: string,
  worktree = process.cwd(),
  configuration = DEFAULT_CONFIGURATION,
  resolveModel = resolveAgentModel,
  exact?: AgentRoute,
) {
  const runner = agent === 'custom' ? resolveCustomRunner(worktree) : agent;
  const providerQualified = PROVIDER_QUALIFIED_RUNNERS.has(runner);
  const model = exact
    ? (providerQualified ? `${exact.provider}/${exact.model}` : exact.model)
    : resolveModel(agent, worktree);
  const qualifiedModel = providerQualified ? splitProviderModel(model) : undefined;
  const blockRoute = resolveAgentBlockRoute(runner, model, qualifiedModel, worktree, configuration);
  if (exact) {
    assertExactAgentRoute(agent, worktree, exact, blockRoute);
  }
  return { runner, launcher: LAUNCHERS[runner], model, provider: exact?.provider ?? qualifiedModel?.provider ?? null, blockRoute };
}

export function assertReplicaLauncher({ runner, launcher }: { runner: string | null; launcher: AgentLauncher },
  pool: readonly ServingReplica[]) {
  if (runner !== 'pi' || launcher !== startPiAgent) {
    throw new Error(`Custom replica pools require the Pi launcher with replica binding (selected: ${runner ?? 'replacement launcher'})`);
  }
  const incompatible = pool.find(replica => replica.provider && replica.provider !== runner);
  if (incompatible) {
    throw new Error(`Custom replica ${incompatible.id} requires runner ${incompatible.provider}; selected runner is ${runner}`);
  }
}

function assertExactAgentRoute(agent: string, worktree: string, exact: AgentRoute, blockRoute: AgentBlockRoute | undefined) {
  const identity = agentRouteKey(exact);
  if (agent !== exact.agent || !isRegisteredAgentRoute(worktree, exact)) {
    throw new PinnedAgentUnavailableError(agent, `route ${identity} is not registered in workflow.config.json`);
  }
  if (blockRoute?.provider !== exact.provider || blockRoute.model !== exact.model) {
    throw new PinnedAgentUnavailableError(agent, `launcher cannot establish provider ${exact.provider} for route ${identity}`);
  }
}

/** Only use route identities established before the provider starts. */
function resolveAgentBlockRoute(
  runner: string,
  model: string | null,
  qualifiedModel: AgentBlockRoute | undefined,
  worktree: string,
  configuration: ParallixConfiguration,
): AgentBlockRoute | undefined {
  if (!model?.trim()) { return undefined; }
  if (PROVIDER_QUALIFIED_RUNNERS.has(runner)) {
    return qualifiedModel?.model.trim() && qualifiedModel.provider.trim() ? qualifiedModel : undefined;
  }
  if (runner === 'codex' && usesDefaultCodexProvider(worktree, configuration)) {
    return { model, provider: 'openai' };
  }
  return undefined;
}

function usesDefaultCodexProvider(worktree: string, configuration: ParallixConfiguration): boolean {
  if (fs.existsSync(path.join(originatingCodexStateRoot(configuration), 'config.toml'))) { return false; }
  for (let dir = path.resolve(worktree); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.codex', 'config.toml'))) { return false; }
    if (path.dirname(dir) === dir) { return true; }
  }
}

const RESUME_CAPABLE = new Set(['claude', 'codex', 'custom', 'opencode', 'pi', 'qwen']);
const HEALTH_PROBE_ARGS: {[key: string]: string[]} = Object.freeze({
  codex: ['--help'],
  claude: ['--help'],
  vibe: ['--help'],
  opencode: ['--help'],
  // Pi's help command initializes its mutable agent state.  Availability is
  // only an executable probe, so use the side-effect-free version command
  // instead; this also works for confined, throwaway PI_CODING_AGENT_DIRs.
  pi: ['--version'],
  qwen: ['--help']
});
const DEFAULT_NO_OUTPUT_INITIAL_DELAY_MS = 60_000;
const DEFAULT_NO_OUTPUT_INTERVAL_MS = 60_000;
const DRAFT_NO_OUTPUT_INITIAL_DELAY_MS = 15_000;
const DRAFT_NO_OUTPUT_INTERVAL_MS = 30_000;

function launcherCommand(runner: string, configuration = DEFAULT_CONFIGURATION): string {
  return RESOLVERS[runner]?.(configuration) ?? runner;
}

function launcherProbeArgs(runner: string): string[] {
  return HEALTH_PROBE_ARGS[runner] ?? ['--help'];
}

export function launcherProbeKey(runner: string, configuration?: ParallixConfiguration): string {
  return JSON.stringify([launcherCommand(runner, configuration), launcherProbeArgs(runner)]);
}

function launcherCheck(agent: string, worktree: string | undefined, configuration: ParallixConfiguration) {
  // For custom agent, resolve to the actual runner. resolveCustomRunner
  // defaults to process.cwd() when worktree is undefined, so this must not
  // be gated behind worktree truthiness — callers like review-loop.ts and
  // active.ts select agents without a worktree, and previously left
  // "custom" unresolvable (RESOLVERS has no "custom" key), permanently
  // excluding it from availability and biasing selection toward claude.
  const effectiveAgent = agent === 'custom'
    ? resolveCustomRunner(worktree)
    : agent;
  // Agent eligibility is configuration-driven.  A configured family without
  // a built-in adapter can still be a usable reviewer when its CLI is on PATH;
  // probe its family name rather than silently removing it from the pool.
  const command = launcherCommand(effectiveAgent, configuration);
  const args = launcherProbeArgs(effectiveAgent);
  return { agent: effectiveAgent, command, args, exists: command.includes('/') ? fs.existsSync(command) : commandInPath(command, configuration) };
}

function launcherStatusFromHealth(check: ReturnType<typeof launcherCheck>, health?: ReturnType<typeof probeLauncherHealth>): LauncherStatus {
  const { agent, command, args } = check;
  if (!health) { return { agent, supported: false, detail: command, health: 'missing' }; }
  const detail = `${command} ${args.join(' ')}`.trim();
  // A loaded workstation can delay even --help. The executable is present;
  // let the actual launch report failures rather than exhausting the pool on
  // an inconclusive startup probe.
  if (!health.ok && health.reason === 'ETIMEDOUT') {
    return { agent, supported: true, detail, health: 'probe-timeout', reason: health.reason };
  }
  if (!health.ok) {
    return {
      agent,
      supported: false,
      detail,
      health: 'probe-failed',
      reason: health.reason
    };
  }

  return { agent, supported: true, detail, health: 'ok' };
}

function workflowLauncherStatus(agent: string, worktree?: string, configuration = DEFAULT_CONFIGURATION): LauncherStatus {
  const check = launcherCheck(agent, worktree, configuration);
  return launcherStatusFromHealth(check, check.exists ? probeLauncherHealth(check.command, check.args, configuration) : undefined);
}

export async function workflowLauncherStatusAsync(agent: string, worktree?: string, configuration = DEFAULT_CONFIGURATION): Promise<LauncherStatus> {
  const check = launcherCheck(agent, worktree, configuration);
  return launcherStatusFromHealth(check, check.exists ? await probeLauncherHealthAsync(check.command, check.args, configuration) : undefined);
}

function eligibleAgentsForStep(step: string, options: AgentSelectionOptions = {}) {
  const config = options.config !== undefined
    ? options.config
    : readAgentConfig(options.configPath || CONFIG_PATH, options);
  if (agentPolicyStep(step) === 'review' && !config?.steps?.review?.eligible?.length) {
    throw new AgentSelectionPolicyError(step, 'review requires explicit nonempty eligible families');
  }
  const { eligible } = configuredAgentPolicy(config, step, WORKFLOW_AGENT_NAMES);
  const nowMs = Date.now();
  return eligible.filter(agent => !parseAgentRoute(agent) && (options.mappedRoutes?.has(agent)
    ? Boolean(options.mappedRoutes.get(agent)?.target) : !isPersistedAgentBlocked(agent, options.runtimeBlocklist ?? {}, config, nowMs))) as string[];
}

function probeLaunchers(pool: readonly AgentAvailability[], options: AgentSelectionOptions): AgentAvailability[] {
  if (options.checkAvailability === false) { return [...pool]; }
  const probe = (family: AgentFamily) => {
    const status = options.launcherStatus?.(family) ?? workflowLauncherStatus(family, options.worktree, options.configuration);
    return { available: status.supported, detail: `${status.detail}${status.reason ? `; ${status.reason}` : ''}` };
  };
  return probeAgentAvailability(pool, probe, options.checkFamilyAvailability,
    agent => Boolean(options.mappedRoutes?.get(availabilityKey(agent))?.target));
}

export function isDeepInfraStandardRoute(runner: string, route: AgentBlockRoute | undefined): boolean {
  return runner === 'opencode' && route?.provider === DEEPINFRA_STANDARD_ROUTE.provider
    && route.model === DEEPINFRA_STANDARD_ROUTE.model;
}

export function materializeNormalAgentAvailability(keys: readonly string[], config: AgentConfig | null, options: AgentSelectionOptions,
  nowMs: number, includeDefaultRouteBlocks = false): AgentAvailability[] {
  return materializeAgentAvailability(keys, config, options, nowMs, includeDefaultRouteBlocks).filter(({ family, route }) => {
    const runner = family === 'custom' ? resolveCustomRunner(options.worktree) : family;
    return runner !== 'opencode' || !isDeepInfraStandardRoute(runner, route ?? splitProviderModel(resolveAgentModel(family, options.worktree)));
  });
}

export function probeAgentAvailability(agents: readonly AgentAvailability[], probe: (_family: AgentFamily) => LauncherProbeResult,
  checkFamilies = true, skip?: (_agent: AgentAvailability) => boolean): AgentAvailability[] {
  const statuses = new Map<AgentFamily, LauncherProbeResult>();
  return agents.map(agent => {
    if (!agent.launcherAvailable || (!agent.route && !checkFamilies) || skip?.(agent)) { return agent; }
    const status = statuses.get(agent.family) ?? probe(agent.family);
    statuses.set(agent.family, status);
    return { ...agent, launcherAvailable: status.available, launcherDetail: status.detail };
  });
}

/** Resolve registered choices through the same route and block authorities as launch. */
export function materializeAgentAvailability(keys: readonly string[], config: AgentConfig | null, options: AgentSelectionOptions,
  nowMs: number, includeDefaultRouteBlocks = false): AgentAvailability[] {
  const blocks = options.runtimeBlocklist ?? {};
  return [...new Set(keys)].map(key => {
    const exact = parseAgentRoute(key);
    const family = agentFamily(exact?.agent ?? key);
    const route = exact && { model: exact.model, provider: exact.provider };
    const defaultRoute = !exact && includeDefaultRouteBlocks
      && (Object.values(blocks).some(entry => entry.agent.toLowerCase() === family && entry.route)
        || (Array.isArray(config?.routeBlocklist) && config.routeBlocklist.some(entry => entry?.agent === family)))
      ? resolveConfiguredAgentRoute(family, options.worktree, options.configuration).blockRoute : undefined;
    const state = resolvePersistedAgentBlock(family, blocks, config, nowMs, route ?? defaultRoute);
    let launcherDetail: string | null = null;
    if (exact) {
      try {
        resolveConfiguredAgentRoute(family, options.worktree, options.configuration, resolveAgentModel, exact);
      } catch (error) {
        if (!(error instanceof PinnedAgentUnavailableError)) { throw error; }
        launcherDetail = error.detail;
      }
    }
    return { family, route, launcherAvailable: launcherDetail === null, launcherDetail, block: agentBlockOf(state),
      blockRoute: state.route, runtimeBlocked: state.runtimeBlocked || undefined };
  });
}

function findOverride(pool: readonly AgentAvailability[], override: string | undefined) {
  if (!override) { return undefined; }
  const choices = pool.filter(agent => agent.launcherAvailable);
  return choices.find(agent => availabilityKey(agent) === override)
    ?? choices.find(agent => agent.family === override);
}

const FREE_DEEPSEEK_ROUTE = { agent: 'opencode', provider: 'opencode', model: 'deepseek-v4.1-flash-free' } as const;
const FREE_DEEPSEEK_KEY = agentRouteKey(FREE_DEEPSEEK_ROUTE);

function selectionConfig(options: AgentSelectionOptions): AgentConfig | null {
  return options.config !== undefined ? options.config : readAgentConfig(options.configPath || CONFIG_PATH, options);
}

/** Recovery can use Standard only while the free route has an effective exact block. */
export function selectDeepInfraFallback(step: string, options: AgentSelectionOptions): string | undefined {
  if (!options.configuration?.agents.readDeepInfraKey || !options.runtimeBlocklist) { return; }
  const { agent } = FREE_DEEPSEEK_ROUTE;
  const excluded = new Set(options.exclude);
  if (excluded.has(DEEPINFRA_STANDARD_KEY) || (options.excludeFamilies ?? excluded).has(agent)) { return; }
  return hasDeepInfraRecoveryBlock(step, options, () => options.runtimeBlocklist) ? DEEPINFRA_STANDARD_KEY : undefined;
}

/** Re-read the same route policy in the process about to spawn OpenCode. */
export function hasDeepInfraRecoveryBlock(step: string, options: AgentSelectionOptions,
  readBlocks: () => AgentSelectionOptions['runtimeBlocklist']): boolean {
  if (agentPolicyStep(step) !== 'active') { return false; }
  const worktree = options.worktree ?? process.cwd();
  if (!isRegisteredAgentRoute(worktree, FREE_DEEPSEEK_ROUTE) || !isRegisteredAgentRoute(worktree, DEEPINFRA_STANDARD_ROUTE)) { return false; }
  const { agent } = FREE_DEEPSEEK_ROUTE;
  if (options.checkAvailability !== false && !workflowLauncherStatus(agent, worktree, options.configuration).supported) { return false; }
  const blocks = readBlocks();
  if (!blocks) { return false; }
  // Read local overrides after the runtime snapshot and refuse admission if the rows changed during the policy read.
  const config = selectionConfig(options);
  if (!configuredAgentPolicy(config, step, WORKFLOW_AGENT_NAMES).eligible.includes(FREE_DEEPSEEK_KEY)) { return false; }
  if (!isDeepStrictEqual(blocks, readBlocks())) { return false; }
  const nowMs = Date.now();
  const primary = resolvePersistedAgentBlock(agent, blocks, config, nowMs, FREE_DEEPSEEK_ROUTE);
  const target = resolvePersistedAgentBlock(agent, blocks, config, nowMs, DEEPINFRA_STANDARD_ROUTE);
  return primary.blocked && Boolean(primary.route) && !target.blocked;
}

function selectAgent(step: string, options: AgentSelectionOptions = {}): string {
  const config = selectionConfig(options);
  const capturedAtMs = Date.now();
  const recover = (error: Error): string => {
    const fallback = selectDeepInfraFallback(step, { ...options, config });
    if (fallback) { return fallback; }
    throw error;
  };
  return selectNormalAgent(step, options, config, capturedAtMs, recover);
}

function selectNormalAgent(step: string, options: AgentSelectionOptions, config: AgentConfig | null, capturedAtMs: number,
  recover: (_error: Error) => string): string {
  const policy = configuredAgentPolicy(config, step, WORKFLOW_AGENT_NAMES);
  const snapshot: AgentSelectionSnapshot = { capturedAtMs, defaultPolicy: policy, steps: { [agentPolicyStep(step)]: policy }, agents: [] };
  // Validate the complete configured policy before availability or exclusions can hide an entry.
  selectionPolicy(snapshot, step);
  const excluded = new Set(options.exclude);
  const agents = materializeNormalAgentAvailability(policy.eligible, config, options, capturedAtMs).map((agent): AgentAvailability => {
    const mapping = options.mappedRoutes?.get(availabilityKey(agent));
    if (!mapping) { return agent; }
    return mapping.target
      ? { ...agent, launcherAvailable: true, block: { kind: 'none' } }
      : { ...agent, block: { kind: 'indefinite', reason: null } };
  });
  const eligible = agents.filter(agent => blockedForMs(agent.block, capturedAtMs) === 0);
  if (eligible.length === 0 && policy.strategy !== 'weighted') {
    return recover(new Error(`No agents are eligible for workflow step: ${step}`));
  }
  const excludedFamilies = options.excludeFamilies ?? excluded;
  const pool = eligible.filter(agent => !excludedFamilies.has(agent.family) && !excluded.has(availabilityKey(agent)));
  const override = findOverride(pool, options.configuration?.agents.override);
  if (override) {
    return selectFromSnapshot({ ...snapshot, agents: pool }, step, { override: availabilityKey(override) });
  }
  if (pool.length === 0 && policy.strategy !== 'weighted') {
    return recover(new AgentPoolExhaustedError(step, `All eligible agents for step "${step}" are exhausted (limit-hit or excluded). Tried: ${[...excluded].join(', ')}.`));
  }
  const available = probeLaunchers(pool, options);
  if (policy.strategy !== 'weighted' && pool.every(agent => agent.launcherAvailable)
    && available.every(agent => !agent.launcherAvailable)) {
    const blockers = available.map(agent => `${availabilityKey(agent)} (looked for: ${agent.launcherDetail})`);
    const message = `No eligible agents have a working launcher for step "${step}". ` +
      `Eligible but blocked: ${blockers.join(', ')}. ` +
      `Set WORKFLOW_AGENT=<name> to override or install a supported agent.`;
    return recover(agentPolicyStep(step) === 'review' ? new AgentPoolExhaustedError(step, message) : new Error(message));
  }
  try {
    return selectFromSnapshot({ ...snapshot, agents: available }, step);
  } catch (error) {
    if (error instanceof AgentPoolExhaustedError) { return recover(error); }
    throw error;
  }
}

function assertAgentSupported(agent: string, worktree?: string, configuration: ParallixConfiguration = DEFAULT_CONFIGURATION) {
  if (!Object.hasOwn(LAUNCHERS, agent)) {
    // Special case: custom is valid but dispatches to a real runner
    if (agent === 'custom') {
      const runner = resolveCustomRunner(worktree);
      if (!LAUNCHERS[runner]) {
        const error = new Error(
          `Unknown custom runner: "${runner}". Supported custom runners: ${['opencode', 'pi'].join(', ')}.`
        );
        throw Object.assign(error, { code: 'UNKNOWN_AGENT' });
      }
    } else {
      const error = new Error(
        `Unknown agent: "${fmt.agent(agent)}". Supported agents: ${[...Object.keys(LAUNCHERS), 'custom'].join(', ')}.`
      );
      throw Object.assign(error, { code: 'UNKNOWN_AGENT' });
    }
  }

  const status = workflowLauncherStatus(agent, worktree, configuration);
  if (!status.supported) {
    const health = status.health ? ` (${status.health})` : '';
    const reason = status.reason ? `; reason: ${status.reason}` : '';
    const displayAgent = agent === 'custom' ? `custom (${status.agent})` : agent;
    const error = new Error(
      `Agent "${fmt.agent(displayAgent)}" launcher is not available on this workstation${health}. ` +
      `Looked for: ${fmt.path(status.detail)}${reason}. ` +
      `Ensure ${fmt.agent(displayAgent)} is on your PATH and retry.`
    );
    throw Object.assign(error, { code: 'LAUNCHER_UNAVAILABLE' });
  }
}

function watchdogTiming(explicit: { initialDelayMs?: number; intervalMs?: number }, step: string | null, configuration: ParallixConfiguration) {
  let initialDelayMs;
  let intervalMs;
  if (step === 'draft') {
    initialDelayMs = explicit.initialDelayMs ??
      configuration.agents.draftNoOutputInitialMs ??
      DRAFT_NO_OUTPUT_INITIAL_DELAY_MS;
    intervalMs = explicit.intervalMs ??
      configuration.agents.draftNoOutputIntervalMs ??
      DRAFT_NO_OUTPUT_INTERVAL_MS;
  } else {
    initialDelayMs = explicit.initialDelayMs ??
      configuration.agents.noOutputInitialMs ??
      DEFAULT_NO_OUTPUT_INITIAL_DELAY_MS;
    intervalMs = explicit.intervalMs ??
      configuration.agents.noOutputIntervalMs ??
      DEFAULT_NO_OUTPUT_INTERVAL_MS;
  }
  return { initialDelayMs, intervalMs };
}

function resolveNoOutputWatchdogConfig(config: {initialDelayMs?: number, intervalMs?: number, maxNoOutputMs?: number} | boolean, step: string | null = null, configuration: ParallixConfiguration = DEFAULT_CONFIGURATION) {
  if (config === false || !configuration.agents.watchdogEnabled) {
    return null;
  }
  const explicit: {initialDelayMs?: number, intervalMs?: number, maxNoOutputMs?: number} = config && typeof config === 'object' ? config : {};
  const { initialDelayMs, intervalMs } = watchdogTiming(explicit, step, configuration);
  const maxNoOutputMs = step === 'review'
    ? explicit.maxNoOutputMs ?? configuration.agents.reviewNoOutputMaxMs
    : explicit.maxNoOutputMs;
  return { initialDelayMs, intervalMs, maxNoOutputMs };
}


export {
  KNOWN_AGENT_NAMES,
  WORKFLOW_AGENT_NAMES,
  RESUME_CAPABLE,
  LAUNCHERS,
  DEFAULT_NO_OUTPUT_INITIAL_DELAY_MS,
  DRAFT_NO_OUTPUT_INITIAL_DELAY_MS,
  workflowLauncherStatus,
  setCommandPathProbe,
  setLauncherHealthProbe,
  eligibleAgentsForStep,
  selectAgent,
  assertAgentSupported,
  resolveNoOutputWatchdogConfig
};
