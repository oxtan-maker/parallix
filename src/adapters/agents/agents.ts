import { isPersistedAgentBlocked } from './agent-block-authority.js';
import { KNOWN_AGENT_NAMES, WORKFLOW_AGENT_NAMES, eligibleAgentsForStep, workflowLauncherStatus, setCommandPathProbe, setLauncherHealthProbe, resolveNoOutputWatchdogConfig } from './launcher-selection.js';
import { DEEPINFRA_STANDARD_KEY, readAgentConfig, readAgentConfigOrExit, parseBlockUntil, isInvalidAgentConfigError, updateAgentBlock, resolveBlocklistTargetPath, type AgentConfig } from './agent-config.js';
import { formatElapsed } from './agent-launch-process.js';
import { shouldPersistLaunchFailureBlock } from './agent-launch-outcome.js';
import type { AgentInvocation, AgentLauncher, AgentProcessResult } from "./agent-process-types.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import * as fmt from "../../application/presentation/cli-format.js";
import { detectLimitHit } from "../../application/services/agent-limit.js";
import { resolveAgentModel } from "../config/product-config.js";
import { selectAgent, assertAgentSupported, resolveConfiguredAgentRoute } from "./launcher-selection.js";
import { defaultBlockContext, readAgentBlockSnapshot } from "./agent-block-selection.js";
import type { AgentBlockWriter, StartAgentOptions, AgentFailureDetails, PreparedLaunch, StartAgentLoopState, StartAgentLoopDeps } from './agent-launch-context.js';
import { updateAgentBlockChecked, defaultIsAgentBlockedNow, recordSessionMarker, defaultLaunchHistory } from './agent-launch-authority.js';
import { selectAndGateAgent, prepareLaunch, chosenRouteFallback, type GatedAgent } from './agent-launch-preparation.js';
import { launchPrepared } from './agent-launch-process.js';
import { classifyLaunchOutcome, isAgentPoolExhaustionError, launchErrorCode } from './agent-launch-outcome.js';
import { agentPolicyStep, agentRouteKey, type AgentBlockRoute } from '../../domain/agents.js';


// Process-wide composition seam for hosts which supply an in-process agent
// port. Production leaves this unset and keeps the concrete launcher default.
let workflowLaunchPort: AgentLauncher | null = null;


function setWorkflowLaunchPort(port: AgentLauncher | null): void {
  workflowLaunchPort = port;
}


function resolveLoopOptions(opts: StartAgentOptions) {
  const {
    agent: agentOverride = opts.agentRoute?.agent,
    exclude = [],
    detectLimitHitFn = detectLimitHit,
    updateAgentBlockFn = ((agent, until, options) => updateAgentBlockChecked(agent, until, { ...options, configuration: opts.configuration })) satisfies AgentBlockWriter,
    selectAgentFn = selectAgent,
    resolveAgentModelFn = resolveAgentModel,
    sessionMarkerPort,
    log = fmt.log.plain,
    runtimeBlockContextFn = (step, tried) => defaultBlockContext(step, tried, opts.configuration, opts.worktree),
  } = opts;
  if (opts.agentRoute && agentOverride !== opts.agentRoute.agent) {
    throw new Error(`Agent "${agentOverride}" does not match route ${agentRouteKey(opts.agentRoute)}.`);
  }

  return { agentOverride, exclude, detectLimitHitFn, updateAgentBlockFn, selectAgentFn, resolveAgentModelFn, sessionMarkerPort, log, runtimeBlockContextFn };
}

function launchBlockChecks(opts: StartAgentOptions): Pick<StartAgentLoopDeps, 'isAgentBlockedFn' | 'readAgentBlockSnapshot'> {
  const { configuration, worktree } = opts;
  return {
    isAgentBlockedFn: opts.isAgentBlockedFn ?? ((agent, route) => defaultIsAgentBlockedNow(agent, configuration, route, worktree)),
    readAgentBlockSnapshot: opts.readAgentBlockSnapshot ?? (opts.isAgentBlockedFn ? undefined
      : () => readAgentBlockSnapshot(configuration, worktree)),
  };
}

function launchRuntimeInputs(opts: StartAgentOptions): Pick<StartAgentLoopDeps, 'configuration' | 'worktree' | 'slug' | 'role' | 'env' | 'noOutputWatchdog' | 'stdinPolicy' | 'unrefChild' | 'allowUnsandboxedMutation'> {
  return {
    configuration: opts.configuration ?? DEFAULT_CONFIGURATION,
    worktree: opts.worktree,
    slug: opts.slug ?? null,
    role: opts.role ?? null,
    env: opts.env ?? {},
    noOutputWatchdog: opts.noOutputWatchdog ?? {},
    stdinPolicy: opts.stdinPolicy ?? 'inherit',
    unrefChild: opts.unrefChild ?? false,
    allowUnsandboxedMutation: opts.allowUnsandboxedMutation ?? false,
  };
}

function resolveLaunchHistory(opts: StartAgentOptions): StartAgentLoopDeps['launchHistory'] {
  const { launchHistory, launchAgentFn, configuration } = opts;
  if (launchHistory) { return () => Promise.resolve(launchHistory); }
  return launchAgentFn ? undefined : () => defaultLaunchHistory(configuration ?? DEFAULT_CONFIGURATION);
}

function recordRouteAttempt(state: StartAgentLoopState, deps: StartAgentLoopDeps,
  { key, family, route, mappedPrimary }: GatedAgent, blockRoute: AgentBlockRoute | undefined, started: boolean): void {
  const actualKey = route ? agentRouteKey(route) : key;
  state.chosen = actualKey;
  state.tried.add(actualKey);
  if (started) { state.launched.add(actualKey); }
  if (blockRoute) { state.attemptedRoutes.add(agentRouteKey({ agent: family, ...blockRoute })); }
  if (mappedPrimary && route) {
    const defaultRoute = resolveConfiguredAgentRoute(family, deps.worktree, deps.configuration, deps.resolveAgentModelFn).blockRoute;
    if (defaultRoute?.provider === route.provider && defaultRoute.model === route.model) {
      state.tried.add(family);
    }
  }
}

async function startAgent(step: string, opts: StartAgentOptions = { prompt: '' }) {
  const { agentOverride, exclude, detectLimitHitFn, updateAgentBlockFn, selectAgentFn, resolveAgentModelFn, sessionMarkerPort, log, runtimeBlockContextFn } = resolveLoopOptions(opts);
  // `exclude` seeds the tried-set so callers can reserve agents (e.g. exclude
  // the current implementer from reviewer fallback to preserve family separation).
  const excludeIterable = exclude instanceof Set ? exclude : exclude;
  // Track per-agent failure details for accurate exhaustion diagnostics (SC 3)
  const agentErrors = new Map<string, AgentFailureDetails>();
  const requested = opts.agentRoute ? agentRouteKey(opts.agentRoute) : agentOverride;
  const inheritedStandard = agentPolicyStep(step) === 'active' && requested === DEEPINFRA_STANDARD_KEY;
  const excluded = new Set(excludeIterable);
  const preferred = requested && !excluded.has(requested) && !(agentOverride && excluded.has(agentOverride));
  // Track agents actually launched (not just pre-excluded) for accurate reporting
  const state: StartAgentLoopState = {
    tried: new Set(excludeIterable),
    attemptedRoutes: new Set(),
    rejectedMappedTargets: new Set(),
    launched: new Set(),
    blocked: new Set(),
    agentErrors,
    chosen: preferred && !inheritedStandard ? requested : undefined,
    iteration: 0,
  };

  const deps: StartAgentLoopDeps = {
    ...launchRuntimeInputs(opts),
    step,
    opts,
    exclude: excludeIterable,
    log,
    selectAgentFn,
    ...launchBlockChecks(opts),
    assertAgentSupportedFn: opts.assertAgentSupportedFn ?? assertAgentSupported,
    resolveAgentModelFn,
    detectLimitHitFn,
    updateAgentBlockFn,
    launchAgentFn: opts.launchAgentFn ?? workflowLaunchPort,
    onLaunch: opts.onLaunch,
    authoritativeCompletion: opts.authoritativeCompletion,
    launchAdmission: opts.launchAdmission,
    launchHistory: resolveLaunchHistory(opts),
    onLimitHit: opts.onLimitHit,
    recordLimitedAttempt: opts.recordLimitedAttempt,
    sessionMarkerPort,
    runtimeBlockContext: runtimeBlockContextFn,
  };
  return runLaunchLoop(state, deps);
}

async function retryUnstartedLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps,
  { key, family: chosen, mappedPrimary, directMappedPrimary }: GatedAgent, result: AgentProcessResult): Promise<void> {
  if (!result.signal && directMappedPrimary && (await chosenRouteFallback(key, state, deps))?.target) {
    state.chosen = key;
    return;
  }
  const code = launchErrorCode(result.error);
  const detail = `launcher could not be started${code ? ` (${code})` : ''}`;
  if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'LAUNCHER_UNAVAILABLE') { throw result.error ?? new Error(detail); }
  state.agentErrors.set(state.chosen ?? chosen, { exitInfo: detail, stderr: result.stderr, stdout: result.stdout });
  deps.log(fmt.status('WARN', `Launcher for "${chosen}" could not be started (${code}); rerouting.`));
  state.chosen = mappedPrimary ? key : undefined;
}

function launchResult(selection: GatedAgent, primary: GatedAgent['mappedPrimary'],
  invocation: AgentInvocation | null | undefined, result: AgentProcessResult) {
  return { agent: selection.family, ...(selection.route ? { agentRoute: selection.route } : {}),
    ...(primary ? { mappedPrimary: primary } : {}), invocation, result };
}

async function settleStartedLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps,
  selection: GatedAgent, prepared: PreparedLaunch, launch: NonNullable<Awaited<ReturnType<typeof launchPrepared>>>,
  primary: GatedAgent['mappedPrimary']) {
  const { invocation, result } = launch;
  const { family, mappedPrimary, key } = selection;
  state.lastLaunchSignal = result.signal;
  // A repair may have reported a blocker on an earlier checkpoint. Check
  // durable authority before a failed process can launch another family.
  const invalidContract = await deps.opts.readContractBlocker?.();
  const verdict = invalidContract
    ? { kind: 'return' as const, invocation, result: { ...result, invalidContract } }
    : await classifyLaunchOutcome(state, deps, family, invocation, result, prepared, async () =>
      !mappedPrimary && Boolean((await chosenRouteFallback(key, state, deps))?.target));
  if (verdict.kind === 'continue') {
    // A limit, admission refusal or spawn error alone never spends a repair.
    const failedExit = deps.opts.returnFailedExitOnExhaustion && verdict.failedExit
      ? launchResult(selection, primary, invocation, result) : undefined;
    return { kind: 'continue' as const, failedExit };
  }
  await recordSessionMarker(deps, prepared, family, verdict.result);
  return { kind: 'return' as const, value: launchResult(selection, primary, verdict.invocation, verdict.result) };
}

async function runLaunchLoop(state: StartAgentLoopState, deps: StartAgentLoopDeps) {
  let failedExit: ReturnType<typeof launchResult> | undefined;
  let freshRecovery = false;
  let retainedPrimary = deps.opts.retainedMappedPrimary;
  while (true) {
    state.iteration += 1;
    let selection;
    try { selection = await selectAndGateAgent(state, deps); }
    catch (error) {
      if (failedExit && isAgentPoolExhaustionError(error)) { return failedExit; }
      throw error;
    }
    if (!selection) { continue; }
    const prepared = await prepareLaunch(state, deps, selection, freshRecovery, retainedPrimary);
    if (!prepared) { continue; }
    const { key, family: chosen, mappedPrimary } = selection;
    const launched = await launchPrepared(prepared, deps, chosen, state.iteration);
    if (!launched) {
      if (!prepared.recheckRouteFallback) { state.chosen = undefined; }
      continue;
    }
    recordRouteAttempt(state, deps, selection, prepared.blockRoute, launched.started);
    if (!launched.started) {
      await retryUnstartedLaunch(state, deps, selection, launched.result);
      continue;
    }
    retainedPrimary = mappedPrimary ?? retainedPrimary;
    const outcome = await settleStartedLaunch(state, deps, selection, prepared, launched, retainedPrimary);
    if (outcome.kind === 'return') { return outcome.value; }
    // Only the latest started family can supply the terminal exit.
    failedExit = outcome.failedExit;
    freshRecovery ||= Boolean(mappedPrimary);
    if (mappedPrimary || state.chosen) { state.chosen = key; }
  }
}


// Legacy alias kept for backwards compatibility — draft.js calls this directly.
// Returns { agent, invocation, result } so callers can log which agent ran.
async function startDraftAgent(opts: StartAgentOptions = { prompt: '' }) {
  return startAgent('draft', opts);
}


export function isAgentBlocked(agent: string, config: AgentConfig | null): boolean {
  return isPersistedAgentBlocked(agent, {}, config, Date.now());
}

export {
  KNOWN_AGENT_NAMES,
  formatElapsed,
  WORKFLOW_AGENT_NAMES,
  startAgent,
  startDraftAgent,
  selectAgent,
  eligibleAgentsForStep,
  readAgentConfig,
  readAgentConfigOrExit,
  assertAgentSupported,
  workflowLauncherStatus,
  setCommandPathProbe,
  setWorkflowLaunchPort,
  setLauncherHealthProbe,
  parseBlockUntil,
  isInvalidAgentConfigError,
  updateAgentBlock,
  resolveBlocklistTargetPath,
  defaultIsAgentBlockedNow,
  updateAgentBlockChecked,
  resolveNoOutputWatchdogConfig,
  shouldPersistLaunchFailureBlock
};
