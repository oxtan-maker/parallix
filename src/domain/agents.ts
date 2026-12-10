/** Recovery keeps its launch identity but shares the implementation policy. */
export function agentPolicyStep(step: string): string {
  return step === 'act-on-review' || step === 'conflict-resolution' ? 'active' : step;
}

export type AgentFamily = string & { readonly __brand: 'AgentFamily' };

/** A selector exhausted the eligible pool after applying its exclusions. */
export class AgentPoolExhaustedError extends Error {
  readonly kind = 'agent-pool-exhausted';
  readonly step: string;

  constructor(step: string, message: string, readonly terminationSignal?: string | null) {
    super(message);
    this.step = step;
    this.name = 'AgentPoolExhaustedError';
  }
}

export function agentFamily(value: string): AgentFamily {
  const normalized = value.trim();
  if (!/^[a-z][a-z0-9-]*$/.test(normalized)) {
    throw new Error(`Invalid agent family: ${JSON.stringify(value)}`);
  }
  return normalized as AgentFamily;
}

export type AgentBlock =
  | { readonly kind: 'none' }
  | { readonly kind: 'indefinite'; readonly reason: string | null }
  | { readonly kind: 'until'; readonly untilMs: number; readonly reason: string | null };

export interface AgentBlockRoute {
  readonly model: string;
  readonly provider: string;
}

export interface AgentRoute extends AgentBlockRoute {
  readonly agent: string;
}

export type AgentRouteKey = `${string}:${string}/${string}`;
export type AgentSelection = AgentFamily | AgentRouteKey;

export function agentRouteKey(route: AgentRoute): AgentRouteKey {
  return `${route.agent}:${route.provider}/${route.model}`;
}

export function parseAgentRoute(value: string): AgentRoute | undefined {
  const separator = value.indexOf(':');
  if (separator <= 0) { return undefined; }
  const agent = value.slice(0, separator);
  const route = splitProviderModel(value.slice(separator + 1));
  if (!/^[a-z][a-z0-9-]*$/.test(agent) || !route || !/^[\w.-]+$/.test(route.provider)
    || !/^[^\s\x00-\x1f\x7f]+$/.test(route.model)) { return undefined; }
  return { agent, ...route };
}

/** Split at the first slash so model IDs can themselves contain slashes. */
export function splitProviderModel(model: string | null): AgentBlockRoute | undefined {
  if (model === null) { return undefined; }
  const separator = model.indexOf('/');
  if (separator <= 0) { return undefined; }
  return { provider: model.slice(0, separator), model: model.slice(separator + 1) };
}

export interface AgentAvailability {
  readonly family: AgentFamily;
  readonly route?: AgentBlockRoute;
  readonly launcherAvailable: boolean;
  readonly block: AgentBlock;
  /** The effective block applies only to this route when present. */
  readonly blockRoute?: AgentBlockRoute;
  /** The effective block is persisted at its route or family scope. */
  readonly runtimeBlocked?: true;
  /**
   * Why the launcher is unavailable (`launcher missing`, `launcher
   * probe-failed: exit 1`, …), when the probe reported a cause. Read-only
   * explanation for operators; selection never branches on it.
   */
  readonly launcherDetail?: string | null;
}

export interface StepSelectionPolicy {
  readonly eligible: readonly AgentSelection[];
  readonly strategy: string;
  readonly weights?: Readonly<Partial<Record<AgentSelection, number>>>;
}

/** All effectful eligibility inputs, resolved before the hot selection path. */
export interface AgentSelectionSnapshot {
  readonly capturedAtMs: number;
  readonly defaultPolicy: StepSelectionPolicy;
  readonly steps: Readonly<Record<string, StepSelectionPolicy>>;
  readonly agents: readonly AgentAvailability[];
}

export interface SelectionRequest {
  readonly preferred?: AgentSelection | null;
  /** Explicit operator override precedes launcher probing, but never blocks or exclusions. */
  readonly override?: AgentSelection | null;
  readonly excluded?: ReadonlySet<string>;
  readonly random?: () => number;
}

export function blockedForMs(block: AgentBlock, nowMs: number): number {
  if (block.kind === 'none') { return 0; }
  if (block.kind === 'indefinite') { return Infinity; }
  return Math.max(0, block.untilMs - nowMs);
}

export function selectableAgents(
  snapshot: AgentSelectionSnapshot,
  step: string,
  excluded: ReadonlySet<string> = new Set(),
): AgentSelection[] {
  const policy = selectionPolicy(snapshot, step);
  const available = new Map(snapshot.agents.map((agent) => [availabilityKey(agent), agent]));
  return [...new Set(policy.eligible)].filter((key) => {
    const candidate = available.get(key);
    return candidate !== undefined
      && !excluded.has(key)
      && !excluded.has(candidate.family)
      && candidate.launcherAvailable
      && blockedForMs(candidate.block, snapshot.capturedAtMs) === 0;
  });
}

export function availabilityKey(candidate: Pick<AgentAvailability, 'family' | 'route'>): AgentSelection {
  return candidate.route ? agentRouteKey({ agent: candidate.family, ...candidate.route }) : candidate.family;
}

/** Invalid operator policy must never be treated as recoverable pool exhaustion. */
export class AgentSelectionPolicyError extends Error {
  readonly code = 'WORKFLOW_AGENT_POLICY_INVALID';
  constructor(step: string, detail: string) {
    super(`Invalid agent policy for step "${step}": ${detail}. Fix config/agents.json before retrying.`);
    this.name = 'AgentSelectionPolicyError';
  }
}

/** Models and routes the workflow configuration makes runnable. */
export interface AgentRegistry {
  readonly models: Readonly<Record<string, string>>;
  readonly routes: readonly AgentRoute[];
}

/** An agent family or an exact agent:provider/model route; anything else is undefined. */
export function parseAgentSelection(value: unknown): AgentSelection | undefined {
  if (typeof value !== 'string') { return undefined; }
  const route = parseAgentRoute(value);
  if (route) { return agentRouteKey(route); }
  return /^[a-z][a-z0-9-]*$/.test(value) ? value as AgentFamily : undefined;
}

/** One eligible entry is an agent family or an exact agent:provider/model route at every step. */
export function parseEligibleEntry(step: string, entry: unknown): AgentSelection {
  const selection = parseAgentSelection(typeof entry === 'string' ? entry.trim() : entry);
  if (selection) { return selection; }
  throw new AgentSelectionPolicyError(step,
    `agent ${JSON.stringify(entry)} is unparsable; expected an agent family or an agent:provider/model route`);
}

/**
 * Configured entries that cannot run: unparsable, an unregistered route, or a
 * family without a model. Without a registry only the syntax is checked.
 */
export function eligibilityProblems(step: string, eligible: readonly unknown[], registry: AgentRegistry | null): string[] {
  return eligible.flatMap(entry => {
    let key: AgentSelection;
    try { key = parseEligibleEntry(step, entry); } catch (error) { return [(error as Error).message]; }
    if (!registry) { return []; }
    const route = parseAgentRoute(key);
    if (route) {
      return registry.routes.some(known => agentRouteKey(known) === key) ? [] : [
        `Invalid agent policy for step "${step}": agent ${route.agent} route ${route.provider}/${route.model} is not registered in adapters.agents.routes`];
    }
    return registry.models[key] ? [] : [
      `Invalid agent policy for step "${step}": agent ${key} has no configured model in adapters.agents.models.${key}`];
  });
}

export function selectionPolicy(snapshot: AgentSelectionSnapshot, step: string): StepSelectionPolicy {
  const policyStep = agentPolicyStep(step);
  const configured = snapshot.steps[policyStep];
  if (policyStep === 'review' && (!configured || configured.eligible.length === 0)) {
    throw new AgentSelectionPolicyError(step, 'review requires explicit nonempty eligible families');
  }
  const policy = configured ?? snapshot.defaultPolicy;
  for (const entry of policy.eligible) { parseEligibleEntry(step, entry); }
  if (policy.strategy !== 'random' && policy.strategy !== 'weighted') {
    throw new AgentSelectionPolicyError(step, `unknown selection strategy ${JSON.stringify(policy.strategy)}`);
  }
  if (policy.strategy === 'weighted') { validateWeights(policy, step); }
  return policy;
}

function validateWeights(policy: StepSelectionPolicy, step: string): void {
  const weights = policy.weights ?? {};
  for (const key of policy.eligible) {
    const weight = weights[key];
    if (!Object.hasOwn(weights, key) || !Number.isFinite(weight) || weight! < 0) {
      throw new AgentSelectionPolicyError(step, `weight for ${key} must be an explicit finite nonnegative number`);
    }
  }
  if (!policy.eligible.some(key => weights[key]! > 0)) {
    throw new AgentSelectionPolicyError(step, 'weighted policy requires at least one positive weight');
  }
}

function weightedPick(
  pool: readonly AgentSelection[],
  weights: Readonly<Partial<Record<AgentSelection, number>>>,
  random: () => number,
  step: string,
): AgentSelection {
  const positive = pool.filter(family => weights[family]! > 0);
  if (positive.length === 0) {
    throw new AgentPoolExhaustedError(step, `No available positive weight remains for step ${step} after blocks, availability and exclusions; zero-weight families cannot be drawn.`);
  }
  // Scale before summing: even multiple MAX_VALUE weights cannot overflow.
  const scale = Math.max(...positive.map(family => weights[family]!));
  if (positive.some(family => weights[family]! / scale === 0)) {
    throw new AgentSelectionPolicyError(step, 'positive weight range exceeds numeric sampling precision; reduce the weight range');
  }
  const total = positive.reduce((sum, family) => sum + weights[family]! / scale, 0);
  let cursor = random() * total;
  for (const family of positive) {
    cursor -= weights[family]! / scale;
    if (cursor < 0) { return family; }
  }
  return positive[positive.length - 1];
}

/** Pure and synchronous: no config, process, filesystem, or launcher probe access. */
export function selectAgent(
  snapshot: AgentSelectionSnapshot,
  step: string,
  request: SelectionRequest = {},
): AgentSelection {
  const policy = selectionPolicy(snapshot, step);
  if (request.override && policy.eligible.includes(request.override) && !request.excluded?.has(request.override)) {
    const candidate = snapshot.agents.find(agent => availabilityKey(agent) === request.override);
    if (candidate && !request.excluded?.has(candidate.family) && blockedForMs(candidate.block, snapshot.capturedAtMs) === 0) { return request.override; }
  }
  const pool = selectableAgents(snapshot, step, request.excluded);
  if (request.preferred && pool.includes(request.preferred)) { return request.preferred; }
  const random = request.random ?? Math.random;
  if (policy.strategy === 'weighted') {
    return weightedPick(pool, policy.weights!, random, step);
  }
  if (pool.length === 0) { throw new AgentPoolExhaustedError(step, `No available agent for step ${step}`); }
  return pool[Math.floor(random() * pool.length)];
}
