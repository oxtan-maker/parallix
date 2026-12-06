import { reportAuthorizedActivity, authorizedOperationGeneration, authorizedOperationId } from '../../application/ports/mission-write-authorization.js';
import { git } from '../git/git.js';
import * as fmt from "../../application/presentation/cli-format.js";
import { resolveAgentRouteFallbacks, resolveReviewArtifactDir } from "../config/product-config.js";
import { withoutDeepInfraCredential } from '../config/deepinfra-environment.js';
import { RESUME_CAPABLE, assertReplicaLauncher, resolveNoOutputWatchdogConfig, resolveConfiguredAgentRoute, isDeepInfraStandardRoute, selectDeepInfraFallback, workflowLauncherStatus } from "./launcher-selection.js";
import { mappedRouteChoices, resolveBlockedRouteFallback } from './agent-route-fallback.js';
import { DEEPINFRA_STANDARD_KEY, DEEPINFRA_STANDARD_ROUTE } from './agent-config.js';
import { filterBlockedFallback, type BlockContext } from "./agent-block-selection.js";
import { resolveSandboxProfile, withSandboxProfile } from "../process/bubblewrap.js";
import { selectConfinement, supportsNativeSandbox, ConfinementBlockedError, isBubblewrapDisabled, isBubblewrapAvailable, BUBBLEWRAP_COMMAND } from "../process/confinement.js";
import { customReplicaPool, tryAcquireCustomCapacity, waitForCustomCapacity, type CustomCapacityReservation } from "./custom-capacity.js";
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { PinnedAgentUnavailableError, type StartAgentLoopState, type StartAgentLoopDeps, type PreparedLaunch } from './agent-launch-context.js';
import { isAgentPoolExhaustionError, agentPoolExhaustedError } from './agent-launch-outcome.js';
import { normalizeSessionRole, defaultSessionMarkerPort, sessionMissionId, sessionAgentFamily, fingerprintSessionRoute } from './agent-launch-authority.js';
import { agentPolicyStep, agentRouteKey, parseAgentRoute, splitProviderModel, type AgentRoute } from '../../domain/agents.js';
import { deepInfraDispatchObserver } from './deepinfra-dispatch.js';
import { previousPiSessionModel } from './pi.js';
import { FRESH_SESSION_MARKER_PORT } from '../../application/fresh-session-marker-port.js';
import type { SessionMarkerPort } from '../../application/domain-ports.js';
import type { ServingReplica } from '../../application/ports/custom-agent-admission.js';
import type { SessionRole, SessionRouteKey } from '../../domain/session.js';
import { failureReason } from '../../domain/failure-reason.js';

function recoveryFallback(candidates: string[], eligible: readonly string[], step: string): string[] {
  return step === 'act-on-review' ? candidates.filter(family => eligible.includes(family)) : candidates;
}

function refuseBlockedLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps, scope: string): void {
  const chosen = state.chosen!;
  deps.refuseFallbackWhenPinned(`${scope} currently blocked by the block authority`, failureReason('agent-blocked', 'lifecycle'));
  deps.log(fmt.status('WARN', `Agent "${fmt.agent(chosen)}" ${scope} is currently blocked; rerouting via selectAgent for step "${deps.step}".`));
  state.blocked.add(chosen);
  state.tried.add(chosen);
  state.chosen = undefined;
}

async function checkChosenRepairPolicy(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string): Promise<void> {
  const policy = await deps.runtimeBlockContext(deps.step, state.tried);
  if (policy.eligible.includes(chosen)) { return; }
  const route = parseAgentRoute(chosen);
  if (route && policy.eligible.includes(route.agent)
    && (deps.pinnedAgent || Object.hasOwn(resolveAgentRouteFallbacks(deps.worktree), chosen))) {
    return;
  }
  deps.refuseFallbackWhenPinned('excluded by active agent policy');
  state.chosen = undefined;
}

function selectExcludedFallback(state: StartAgentLoopState, deps: StartAgentLoopDeps, pool: BlockContext, mappedTargets: AgentRoute[]): string | undefined {
  if (deps.opts.allowExcludedFallback === false) { return undefined; }
  const candidates = recoveryFallback(filterBlockedFallback([...deps.exclude], pool.blocked), pool.eligible, deps.step);
  const targetKeys = new Set([...state.rejectedMappedTargets, ...mappedTargets.map(agentRouteKey)]);
  return candidates.find(candidate => {
    if (candidate === DEEPINFRA_STANDARD_KEY || state.launched.has(candidate) || state.blocked.has(candidate) || state.agentErrors.has(candidate)) { return false; }
    const exact = parseAgentRoute(candidate);
    const family = exact?.agent ?? candidate;
    if (![...targetKeys].some(target => target.startsWith(`${family}:`))) { return true; }
    const route = exact ?? resolveConfiguredAgentRoute(family, deps.worktree, deps.configuration, deps.resolveAgentModelFn).blockRoute;
    return !route || !targetKeys.has(agentRouteKey({ agent: family, ...route }));
  });
}

function drawExclusions(blockedPool: BlockContext, deps: StartAgentLoopDeps,
  mappedRoutes: Awaited<ReturnType<typeof mappedRouteChoices>>, skipCustom: boolean) {
  const exclude = new Set(blockedPool.exclude);
  const excludedFamilies = new Set(blockedPool.blocked);
  for (const [key, choice] of mappedRoutes) {
    if (choice.target) {
      exclude.delete(key);
      excludedFamilies.delete(choice.primary.agent);
    }
  }
  if (skipCustom) {
    for (const key of ['custom', ...blockedPool.eligible]) {
      const family = mappedRoutes.get(key)?.target?.agent ?? parseAgentRoute(key)?.agent ?? key;
      if (family === 'custom') { exclude.add(key); }
    }
  }
  return { exclude, excludeFamilies: new Set([...deps.exclude, ...excludedFamilies]) };
}

async function selectNextAgent(state: StartAgentLoopState, deps: StartAgentLoopDeps, skipCustom: boolean): Promise<string | null> {
  if (deps.step === 'act-on-review' && state.chosen && state.chosen !== DEEPINFRA_STANDARD_KEY) { await checkChosenRepairPolicy(state, deps, state.chosen); }
  if (state.chosen) { return state.chosen; }
  // Refresh blocks on each selection so writes from the previous attempt take effect.
  const blockedPool = await deps.runtimeBlockContext(deps.step, state.tried);
  const mappedRoutes = await mappedRouteChoices(deps.step, blockedPool.eligible, deps, state.attemptedRoutes);
  try {
    state.chosen = deps.selectAgentFn(deps.step, {
      ...drawExclusions(blockedPool, deps, mappedRoutes, skipCustom),
      runtimeBlocklist: blockedPool.runtimeBlocklist, worktree: deps.worktree, configuration: deps.configuration, mappedRoutes,
    });
  } catch (err) {
    if (!isAgentPoolExhaustionError(err)) {
      throw err;
    }
    // Keep the existing last-resort escape hatch for an unblocked excluded reviewer.
    const fallbackAgent = selectExcludedFallback(state, deps, blockedPool, [...mappedRoutes.values()].map(choice => choice.mappedTarget));
    if (fallbackAgent !== undefined) {
      state.chosen = fallbackAgent;
      return null;
    }
    if (blockedPool.allEligibleBlocked && state.launched.size === 0 && state.agentErrors.size === 0) {
      throw Object.assign(new Error(
        `All eligible agents for step "${deps.step}" are blocked by the runtime blocklist: ${blockedPool.blockedEligible.join(', ')}. No agent started.`
      ), { terminationSignal: state.lastLaunchSignal });
    }
    throw agentPoolExhaustedError(deps.step, state);
  }
  return state.chosen;
}

export interface GatedAgent {
  readonly key: string;
  readonly family: string;
  readonly route?: AgentRoute;
  readonly mappedPrimary?: AgentRoute;
  readonly directMappedPrimary?: AgentRoute;
  readonly configured: ReturnType<typeof resolveConfiguredAgentRoute>;
}

export function chosenRouteFallback(key: string, state: StartAgentLoopState, deps: StartAgentLoopDeps) {
  if (agentPolicyStep(deps.step) !== 'active') { return undefined; }
  return resolveBlockedRouteFallback(key, resolveAgentRouteFallbacks(deps.worktree), deps, state.attemptedRoutes);
}

async function gateBlockedChoice(state: StartAgentLoopState, deps: StartAgentLoopDeps, key: string, scope: string,
  mapping: Awaited<ReturnType<typeof chosenRouteFallback>>): Promise<GatedAgent | null> {
  if (mapping && !mapping.blocked) {
    // The family check or primary health probe can outlast the mapping snapshot.
    mapping = await chosenRouteFallback(key, state, deps);
    if (mapping && !mapping.blocked) {
      state.chosen = key;
      return null;
    }
  }
  if (mapping?.target) {
    const target = mapping.target;
    const configured = resolveConfiguredAgentRoute(target.agent, deps.worktree, deps.configuration, deps.resolveAgentModelFn, target);
    return { key, family: target.agent, route: target, configured, mappedPrimary: mapping.primary };
  }
  if (mapping?.blocked) { state.rejectedMappedTargets.add(agentRouteKey(mapping.mappedTarget)); }
  refuseBlockedLaunch(state, deps, scope);
  return null;
}

/** Resolve and gate one choice before preparing a launch or switching capacity. */
export async function selectAndGateAgent(state: StartAgentLoopState, deps: StartAgentLoopDeps, skipCustom = false): Promise<GatedAgent | null> {
  const checkFamily = skipCustom || state.chosen !== undefined;
  const key = await selectNextAgent(state, deps, skipCustom);
  if (!key) { return null; }
  const route = parseAgentRoute(key);
  const family = route?.agent ?? key;
  const mapping = await chosenRouteFallback(key, state, deps);
  if (mapping?.blocked) {
    return gateBlockedChoice(state, deps, key, 'primary route', mapping);
  }
  if (mapping && state.attemptedRoutes.has(agentRouteKey(mapping.primary))) {
    const detail = 'primary launcher was already attempted';
    deps.refuseFallbackWhenPinned(detail);
    state.tried.add(key);
    if (!state.agentErrors.has(key)) { state.agentErrors.set(key, { exitInfo: detail }); }
    state.chosen = undefined;
    return null;
  }
  if (checkFamily && await deps.isAgentBlockedFn(family)) {
    return gateBlockedChoice(state, deps, key, 'family', mapping);
  }
  return resolveLaunchableRoute(state, deps, key, family, route, mapping);
}

async function resolveLaunchableRoute(state: StartAgentLoopState, deps: StartAgentLoopDeps, key: string, family: string,
  route: AgentRoute | undefined, mapping: Awaited<ReturnType<typeof chosenRouteFallback>>): Promise<GatedAgent | null> {
  let configured: GatedAgent['configured'];
  try {
    deps.assertAgentSupportedFn(family, deps.worktree, deps.configuration);
    configured = resolveConfiguredAgentRoute(family, deps.worktree, deps.configuration, deps.resolveAgentModelFn, route);
  } catch (error) {
    const failure = error as Error & { code?: string; detail?: string };
    if (!(error instanceof PinnedAgentUnavailableError) && failure.code !== 'LAUNCHER_UNAVAILABLE') { throw error; }
    const current = mapping && await chosenRouteFallback(key, state, deps);
    if (current?.blocked) { return gateBlockedChoice(state, deps, key, 'primary route', current); }
    const detail = failure.detail ?? failure.message;
    deps.refuseFallbackWhenPinned(detail);
    deps.log(fmt.status('WARN', detail));
    state.tried.add(key);
    state.chosen = undefined;
    return null;
  }
  const { blockRoute } = configured;
  if (isDeepInfraStandardRoute(configured.runner, blockRoute) && key !== DEEPINFRA_STANDARD_KEY) {
    const detail = 'DeepInfra Standard is reserved for recovery through its registered exact route';
    deps.refuseFallbackWhenPinned(detail);
    deps.log(fmt.status('WARN', detail));
    state.tried.add(key);
    state.blocked.add(key);
    state.chosen = undefined;
    return null;
  }
  if (blockRoute && await deps.isAgentBlockedFn(family, blockRoute)) {
    return gateBlockedChoice(state, deps, key, `route ${blockRoute.provider}/${blockRoute.model}`, mapping);
  }
  return { key, family, route, configured, directMappedPrimary: mapping?.primary };
}

async function admitDeepInfraSpawn(state: StartAgentLoopState, deps: StartAgentLoopDeps): Promise<boolean> {
  const { worktree, configuration } = deps;
  // Read blocks after the launcher probe so time spent checking the binary
  // cannot carry an expired or cleared block into a new paid process.
  if (workflowLauncherStatus(DEEPINFRA_STANDARD_ROUTE.agent, worktree, configuration).supported) {
    const policy = await deps.runtimeBlockContext(deps.step, state.tried);
    if (selectDeepInfraFallback(deps.step, {
      worktree, configuration, runtimeBlocklist: policy.runtimeBlocklist,
      exclude: deps.exclude, excludeFamilies: new Set([...deps.exclude, ...policy.blocked]), checkAvailability: false,
    })) { return true; }
  }
  return refuseDeepInfraDispatch(deps);
}

function refuseDeepInfraDispatch(deps: StartAgentLoopDeps): false {
  const detail = 'DeepInfra Standard requires opt-in, an active exact block on the free DeepSeek route, and an available Standard route';
  deps.refuseFallbackWhenPinned(detail);
  deps.log(fmt.status('WARN', detail));
  return false;
}

const CAPACITY_SWITCH_STEPS: ReadonlySet<string> = new Set(["draft", "active", "act-on-review", "review"]);

export type CustomCapacityAdmission =
  | { kind: "reserved"; reservation: CustomCapacityReservation }
  | { kind: "switched" }
  | { kind: "wait" };

/**
 * Probe the existing selection-and-gating loop without its excluded-family
 * escape hatch. The real state changes only after an independent alternative
 * is eligible, unblocked and launchable, so custom remains available if every
 * alternative later fails.
 */
export async function admitCustomCapacity(state: StartAgentLoopState, deps: StartAgentLoopDeps, model?: string | null, preferredReplica?: string): Promise<CustomCapacityAdmission> {
  if (deps.pinnedAgent || !CAPACITY_SWITCH_STEPS.has(deps.step)) { return { kind: "wait" }; }
  const reservation = await tryAcquireCustomCapacity(deps.worktree, deps.configuration, model ?? undefined, preferredReplica);
  if (reservation) { return { kind: "reserved", reservation }; }

  const probe: StartAgentLoopState = {
    ...state,
    chosen: undefined,
    tried: new Set(state.tried),
    rejectedMappedTargets: new Set(state.rejectedMappedTargets),
    blocked: new Set(state.blocked),
  };
  let alternative: GatedAgent;
  try {
    const probeDeps = { ...deps, opts: { ...deps.opts, allowExcludedFallback: false } };
    while (true) {
      const selection = await selectAndGateAgent(probe, probeDeps, true);
      if (!selection) { continue; }
      if (selection.family === 'custom') { return { kind: 'wait' }; }
      alternative = selection;
      break;
    }
  } catch (err) {
    if (!isAgentPoolExhaustionError(err)) {
      deps.log(fmt.status("WARN", `Custom-agent capacity alternative probe failed: ${(err as Error).message}`));
    }
    return { kind: "wait" };
  }
  deps.log(fmt.status("INFO", `Custom-agent capacity is saturated; switching step "${deps.step}" to ${fmt.agent(alternative.family)} instead of waiting.`));
  state.chosen = alternative.key;
  return { kind: "switched" };
}

async function resolveLaunchSession(deps: StartAgentLoopDeps, chosen: string, routeKey: SessionRouteKey | undefined, fresh: boolean) {
  const { opts, worktree, slug, role, log } = deps;
  const canResume = RESUME_CAPABLE.has(chosen);
  let marker = null;
  let launchSessionMarkerPort: SessionMarkerPort | undefined;
  let sessionRole: SessionRole | null = null;
  if (worktree && slug && role) {
    sessionRole = normalizeSessionRole(role);
    launchSessionMarkerPort = fresh || opts.sessionPolicy === 'fresh-ephemeral'
      ? FRESH_SESSION_MARKER_PORT
      : deps.sessionMarkerPort || await defaultSessionMarkerPort(worktree, deps.configuration);
    if (canResume) {
      marker = await launchSessionMarkerPort.findResumable(
        sessionMissionId(slug),
        sessionRole,
        sessionAgentFamily(chosen),
        routeKey,
      );
    }
  }
  const resume = marker !== null;
  const sessionId = marker?.sessionId ?? null;
  if (slug && role) {
    if (resume) {
      log(fmt.status('INFO', `Resuming ${fmt.agent(chosen)} session for ${fmt.slug(slug)} (${role}).${sessionId ? ` Session: ${sessionId}` : ''}`));
    } else if (canResume) {
      log(fmt.status('INFO', `No compatible ${fmt.agent(chosen)} session for ${fmt.slug(slug)} (${role}); launching fresh.`));
    }
  }

  return { resume, sessionId, launchSessionMarkerPort, sessionRole };
}

async function preferredLaunchReplica(deps: StartAgentLoopDeps, sessionId: string | null, pool: readonly ServingReplica[]) {
  const { worktree, configuration, env } = deps;
  if (!sessionId || !worktree) { return undefined; }
  const profile = resolveSandboxProfile('review', worktree, resolveReviewArtifactDir(worktree), 'custom', configuration);
  const previous = await withSandboxProfile({ ...profile, writable: [] }, () => previousPiSessionModel({
    configuration, worktree, env, sessionId,
  }));
  if (!previous) { return undefined; }
  return pool.find(replica => {
    const route = splitProviderModel(replica.model);
    return route ? route.provider === previous.provider && route.model === previous.id : replica.model === previous.id;
  })?.id;
}

function launchConfinement(family: string, deps: StartAgentLoopDeps) {
  const { step, worktree } = deps;
  const sandboxProfile = worktree
    ? resolveSandboxProfile(step, worktree, step === 'review' ? resolveReviewArtifactDir(worktree) : null, family, deps.configuration)
    : null;
  // Task-2513: a mutating launch must never silently fall back to
  // unsandboxed execution. Read-only (review) profiles skip the gate and
  // keep their existing confinement path untouched. When Bubblewrap is
  // missing (not merely disabled via the pre-existing PARALLIX_NO_BUBBLEWRAP
  // opt-out), select the family's native sandbox where supported, require
  // explicit operator consent to run unsandboxed, otherwise block.
  let effectiveProfile = sandboxProfile;
  // When native sandbox is selected, tell the launcher to enable the
  // family's own sandbox (qwen `-s`, codex already defaults to it). Other
  // families ignore the flag and rely on Bubblewrap, which is present here.
  let nativeSandbox = false;
  if (sandboxProfile?.worktreeWritable) {
    const bubblewrapMissing = !isBubblewrapDisabled(deps.configuration) && !isBubblewrapAvailable(); // opt-out lives in process.env, as at the spawn seam
    if (bubblewrapMissing) {
      const confinement = selectConfinement({
        mutating: true,
        bubblewrapAvailable: false,
        nativeSandboxSupported: supportsNativeSandbox(family),
        operatorConsent: deps.allowUnsandboxedMutation
      });
      if (confinement === 'blocked') {
        throw new ConfinementBlockedError(
          family,
          'bubblewrap unavailable with no native-sandbox fallback and no consent'
        );
      }
      nativeSandbox = confinement === 'native-sandbox';
      // The only unsandboxed outcome is explicit operator consent. Warn here,
      // not in the availability probe, so native-sandbox (confined) and
      // blocked launches do not emit a false "unsandboxed" alarm.
      if (confinement === 'unsandboxed-consented') {
        fmt.log.warn(
          `bubblewrap (${BUBBLEWRAP_COMMAND}) not found or not executable and ${family} has no supported native sandbox; the agent is running UNSANDBOXED with full filesystem access (operator consented).`
        );
      }
      // native-sandbox or consented: skip Bubblewrap so the launcher's own
      // sandbox (where supported) is the fallback defense.
      effectiveProfile = null;
    }
  }

  return { effectiveProfile, nativeSandbox };
}

function routeFallbackPreflight(state: StartAgentLoopState, deps: StartAgentLoopDeps,
  { key, route, mappedPrimary, directMappedPrimary }: GatedAgent): PreparedLaunch['recheckRouteFallback'] {
  const primary = mappedPrimary ?? directMappedPrimary;
  if (!primary) { return undefined; }
  return async () => {
    const current = await chosenRouteFallback(key, state, deps);
    if (!current || agentRouteKey(current.primary) !== agentRouteKey(primary)) { return false; }
    if (!mappedPrimary) { return !current.blocked; }
    return Boolean(current.target && route && agentRouteKey(current.target) === agentRouteKey(route));
  };
}

function mappedLaunchKeys({ mappedPrimary, directMappedPrimary, route, family }: GatedAgent, retainedPrimary?: AgentRoute) {
  const primary = mappedPrimary ?? retainedPrimary ?? directMappedPrimary;
  const actual = route ?? directMappedPrimary;
  return primary && { primary: agentRouteKey(primary), actual: actual ? agentRouteKey(actual) : family };
}

function configuredLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps,
  selection: GatedAgent, retainedPrimary?: AgentRoute) {
  const { family: chosen, route, configured } = selection;
  const { configuration, launchAgentFn } = deps;
  const { runner, launcher, model, provider, blockRoute } = configured;
  const launch = {
    launcher: launchAgentFn ?? launcher,
    runner: launchAgentFn ? null : runner,
    model,
    configuredProvider: route?.provider,
    blockRoute,
    sessionRouteKey: chosen === 'custom' || model !== null ? fingerprintSessionRoute(runner, model, provider) : undefined,
  };
  const readDeepInfraKey = deepInfraReader(configuration, launch.runner, blockRoute?.provider);
  const admitSpawn = selection.key === DEEPINFRA_STANDARD_KEY ? () => admitDeepInfraSpawn(state, deps) : undefined;
  const dispatchObserver = admitSpawn && launch.runner === 'opencode'
    ? { ...deepInfraDispatchObserver(deps.step, configuration), onRefusal: () => { refuseDeepInfraDispatch(deps); } } : undefined;
  const recheckRouteFallback = routeFallbackPreflight(state, deps, selection);
  const mappedRoutes = mappedLaunchKeys(selection, retainedPrimary);
  return { ...launch, readDeepInfraKey, admitSpawn, dispatchObserver, recheckRouteFallback, mappedRoutes };
}

export async function prepareLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps,
  selection: GatedAgent, fresh = false, retainedPrimary?: AgentRoute): Promise<PreparedLaunch | null> {
  const { family: chosen, mappedPrimary } = selection;
  const launch = configuredLaunch(state, deps, selection, retainedPrimary);
  const freshLaunch = fresh || Boolean(mappedPrimary);
  const pool = chosen === 'custom' && launch.model ? customReplicaPool(deps.worktree, deps.configuration, launch.model) : undefined;
  if (pool) { assertReplicaLauncher(launch, pool); }
  const session = pool ? await resolveLaunchSession(deps, chosen, launch.sessionRouteKey, freshLaunch) : undefined;
  const preferred = pool && session ? await preferredLaunchReplica(deps, session.sessionId, pool) : undefined;
  let admitted: CustomCapacityReservation | null = null;
  if (chosen === 'custom') {
    const admission = await admitCustomCapacity(state, deps, launch.model, preferred);
    if (admission.kind === 'switched') { return null; }
    if (admission.kind === 'reserved') { admitted = admission.reservation; }
  }
  try {
    return await assembleLaunch(state, deps, chosen, admitted, launch,
      freshLaunch, session, preferred);
  } catch (err) {
    admitted?.release();
    throw err;
  }
}

function deepInfraReader(configuration: ParallixConfiguration, runner: PreparedLaunch['runner'], provider: string | undefined) {
  return runner === 'opencode' && provider === 'deepinfra' ? configuration.agents.readDeepInfraKey : undefined;
}

async function assembleLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string, admitted: CustomCapacityReservation | null,
  launch: Pick<PreparedLaunch, 'launcher' | 'runner' | 'model' | 'configuredProvider' | 'blockRoute' | 'sessionRouteKey' | 'readDeepInfraKey' | 'admitSpawn' | 'dispatchObserver' | 'recheckRouteFallback' | 'mappedRoutes'>,
  fresh: boolean, pooledSession: Awaited<ReturnType<typeof resolveLaunchSession>> | undefined,
  preferredReplica: string | undefined): Promise<PreparedLaunch | null> {
  const { step, log, opts, worktree } = deps;
  const { runner, model } = launch;
  const customRunner = chosen === 'custom' ? runner ?? undefined : undefined;
  log(fmt.status('INFO', `Selected agent for step "${step}": ${fmt.agent(chosen, chosen, customRunner)}${state.iteration > 1 ? ` (attempt ${state.iteration})` : ''}`));

  // Enforce the agent family as the Forgejo identity (ADR 0029 / architecture migration).
  // Native Node coverage belongs to the workflow process, not the external
  // provider CLI. Leaving it inherited makes a sandboxed provider write into
  // the runner's read-only coverage directory and corrupt the merged report.
  // FORGEJO_USER is set last so the harness-selected identity always wins;
  // a caller-supplied env.FORGEJO_USER cannot override it.
  const agentEnv: NodeJS.ProcessEnv = { ...withoutDeepInfraCredential(deps.env), NODE_V8_COVERAGE: undefined, FORGEJO_USER: chosen };

  // Resolve the prompt string. If a function was provided, call it with the
  // currently chosen agent name (architecture migration). This ensures that if startAgent
  // falls back to a different family after a limit hit, the fallback agent
  // receives a prompt tailored to its own identity.
  let actualPrompt = typeof opts.prompt === 'function' ? await opts.prompt(chosen) : opts.prompt;
  if (deps.configuration.agents.cliCommand) {
    const cli = "'" + deps.configuration.agents.cliCommand.replaceAll("'", "'\\''") + "'";
    actualPrompt = actualPrompt.replace(/\bpx (?=[a-z-])/g, `${cli} `);
  }

  if (model) {
    log(fmt.status('INFO', `Using configured model for ${fmt.agent(chosen)}: ${model}`));
  }
  const session = pooledSession ?? await resolveLaunchSession(deps, chosen, launch.sessionRouteKey, fresh);

  const watchdogConfig = resolveNoOutputWatchdogConfig(deps.noOutputWatchdog, step, deps.configuration);

  // This is the sole production policy decision. The AsyncLocalStorage
  // context reaches the shared process seam through every family launcher.
  const { effectiveProfile, nativeSandbox } = launchConfinement(chosen, deps);

  // Every launch is marked so the agent CLI is fenced even when the launching
  // process holds no workflow operation.
  agentEnv['PARALLIX_AGENT_LAUNCH'] = '1';
  if (deps.configuration.runtime.workflowOperation) {
    Object.assign(agentEnv, { PARALLIX_WORKFLOW_OPERATION: deps.configuration.runtime.workflowOperation, PARALLIX_WORKFLOW_GENERATION: String(deps.configuration.runtime.workflowGeneration) });
  }
  const customReservation = chosen === 'custom'
    ? admitted ?? await waitForCustomCapacity(worktree, async () => {
      const operationId = authorizedOperationId();
      if (operationId && deps.slug) {
        const head = git(['-C', worktree || process.cwd(), 'rev-parse', 'HEAD']);
        await reportAuthorizedActivity({ missionId: sessionMissionId(deps.slug)!, operationId,
          operationGeneration: authorizedOperationGeneration(), revision: head.status === 0 ? head.stdout.trim() : null,
          phase: 'waiting', state: 'running', summary: 'waiting for provider capacity', actor: 'parallix', model,
          timeState: 'waiting', agent: null, processId: process.pid, processIdentity: null, blockedReason: null,
          occurredAt: new Date().toISOString() }, operationId);
      }
      log(fmt.status('INFO', 'Custom-agent capacity is saturated; waiting for an available slot.'));
    }, root => tryAcquireCustomCapacity(root, deps.configuration, model ?? undefined, preferredReplica), undefined, undefined, launch.recheckRouteFallback)
    : null;
  if (chosen === 'custom' && !customReservation) { return null; }
  return { ...launch, agentEnv, ...session, actualPrompt, watchdogConfig, customReservation, effectiveProfile, nativeSandbox };
}
