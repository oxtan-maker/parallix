import { recognizedFailureReason } from '../../domain/failure-reason.js';
import { describeLaunchFailure, launchFailureOf } from '../../domain/launch-failure.js';
import type { AgentProcessResult, AgentInvocation } from "./agent-process-types.js";
import * as fmt from "../../application/presentation/cli-format.js";
import { isSpuriousCodexExit } from "./codex.js";
import { isSpuriousVibeExit } from "./vibe.js";
import { isSpuriousOpencodeExit } from "./opencode.js";
import { isSpuriousQwenExit } from "./qwen.js";
import { detectLimitHit, formatBlockUntil, DEFAULT_FALLBACK_HOURS, PROVIDER_UNAVAILABLE_BLOCK_MINUTES, type DetectedLimitHit } from "../../application/services/agent-limit.js";
import { AgentPoolExhaustedError } from "../../domain/agents.js";
import type { LaunchResultLike, AgentBlockWriter, AgentLog, StartAgentLoopState, StartAgentLoopDeps, LaunchVerdict } from './agent-launch-context.js';


/** The detected persistent block for a failed launch, or null when it is not positively classified. */
function launchFailureBlockHit(agent: string, result: LaunchResultLike | null | undefined) {
  if (!result || agent === 'custom') {return null;}
  const hit = detectLimitHit({
    agent,
    failureReason: result.failureReason,
    stdout: result.stdout,
    stderr: result.stderr,
    // detectLimitHit's `status` is number|undefined; normalise the null that a
    // spawned-but-closed child emits (spawn-tee close event) to undefined so the
    // classifier's `typeof status === 'number'` gate behaves as intended.
    status: result.status ?? undefined,
    signal: result.signal,
    error: result.error ?? null
  });
  return hit && !hit.reroute ? hit : null;
}

export function shouldPersistLaunchFailureBlock(agent: string, result: LaunchResultLike | null | undefined) {
  return launchFailureBlockHit(agent, result) !== null;
}


export function needsCredentialRefresh(result: LaunchResultLike): boolean {
  return recognizedFailureReason(result.failureReason)?.code === 'provider-auth';
}


/** One line per family that actually launched, naming how it ended. */
export function agentPoolExhaustedError(step: string, { launched, agentErrors, lastLaunchSignal }: StartAgentLoopState): AgentPoolExhaustedError {
  const errorDetails = [...agentErrors.entries()].map(([agent, details]) => {
    const status = details.exitInfo === 'stalled'
      ? 'stalled (no output)'
      : (details.status !== undefined && details.status !== null
        ? `exit ${details.status}`
        : (details.signal ? `signal ${details.signal}` : 'unknown'));
    const stderrSnippet = details.stderr ? ` (${details.stderr.trim().split('\n')[0]})` : '';
    return `${agent}: ${status}${stderrSnippet}`;
  }).join('; ');
  return new AgentPoolExhaustedError(step,
    `All eligible agents exhausted for step "${step}". ` +
    `Tried: ${[...launched].join(', ')}. Errors: ${errorDetails}.`, lastLaunchSignal
  );
}


export function launchErrorCode(error: unknown): string | undefined { return (error as { code?: string } | null | undefined)?.code; }


/** How a launch failure reads in the blocklist entry. */
export function launchFailureBlockReason(result: AgentProcessResult | null | undefined): string {
  if (result?.signal) { return `signal ${result.signal}`; }
  const errorCode = launchErrorCode(result?.error);
  if (errorCode) { return errorCode; }
  if (result?.status !== null && result?.status !== 0) {
    return result?.stderr ? `exit ${result.status}: ${result.stderr.trim().split('\n')[0]}` : `exit ${result?.status}`;
  }
  return 'transient crash';
}


/**
 * Block retry candidates only on a positive availability/quota classification
 * (task-2536). Deterministic setup/config errors and every ambiguous non-zero
 * exit fall through to the next family without poisoning agents.local.json.
 * This is the second of two block-persistence sites; both agree on one bar via
 * shouldPersistLaunchFailureBlock.
 *
 * NOTE (task-2536 round-1 F2): under default wiring this is unreachable —
 * startAgent's limit-hit check uses the same detectLimitHit classifier, so a
 * positive classification is caught and persisted there first. It is retained
 * as defence-in-depth for callers that inject a non-default detectLimitHitFn;
 * do not read it as a live production block path.
 */
export async function persistLaunchFailureBlock(agent: string, result: AgentProcessResult | null | undefined, updateAgentBlockFn: AgentBlockWriter, log: AgentLog): Promise<void> {
  const hit = launchFailureBlockHit(agent, result);
  if (!hit) {
    log(fmt.status('INFO', `Skipping blocklist write for ${fmt.agent(agent)}; failure not positively classified as a provider availability/quota block.`));
    return;
  }
  // Provider unavailability keeps the one shared detector's expiry and canonical reason.
  const unavailable = hit.reason === 'typed: provider-unavailable';
  const blockReason = unavailable ? hit.reason : launchFailureBlockReason(result);
  const blockUntil = unavailable ? hit.until : formatBlockUntil(new Date(Date.now() + DEFAULT_FALLBACK_HOURS * 60 * 60 * 1000));
  const duration = unavailable ? `${PROVIDER_UNAVAILABLE_BLOCK_MINUTES}m` : `${DEFAULT_FALLBACK_HOURS}h`;
  try {
    const blockResult = await updateAgentBlockFn(agent, blockUntil, { reason: blockReason });
    log(fmt.status('INFO', `Wrote checked AgentBlock for ${fmt.agent(agent)} (${duration} block, ${blockResult.reason || blockReason})`));
  } catch (err) {
    log(fmt.status('WARN', `Could not persist blocklist entry for ${fmt.agent(agent)}: ${(err as Error & { code?: string }).message}`));
  }
}



/** Recognized agent-pool exhaustion signals (real selectAgent and test mocks). */
export function isAgentPoolExhaustionError(err: unknown): boolean {
  return err instanceof AgentPoolExhaustedError;
}


function reportSpawnFailure(chosen: string, result: AgentProcessResult, log: AgentLog): void {
  const launchFailure = result && result.status === null && result.error ? launchFailureOf(result) : null;
  if (launchFailure) {
    log(fmt.status('WARN', `Launcher for "${chosen}" did not start or report an exit status: ${describeLaunchFailure(launchFailure)}`));
  }
}

/**
 * Classify the launch outcome: limit hits (reroute or block), launcher
 * spawn failures, and launch failures (reroute, or return for the caller to
 * report when pinned). Returns kind 'return' when the loop ends.
 */
export async function classifyLaunchOutcome(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string, invocation: AgentInvocation | null | undefined, result: AgentProcessResult): Promise<LaunchVerdict> {
  const { log } = deps;
  if (result && launchErrorCode(result.error) === 'NO_OUTPUT_TIMEOUT') {
    deps.refuseFallbackWhenPinned('reviewer produced no output before configured liveness deadline');
    log(fmt.status('WARN', `No output from ${fmt.agent(chosen)} before the configured liveness deadline; rerouting without block.`));
    state.agentErrors.set(chosen, { exitInfo: 'stalled', stderr: result.stderr, stdout: result.stdout });
    state.tried.add(chosen);
    state.launched.add(chosen);
    state.chosen = undefined;
    return { kind: 'continue' };
  }
  // Pass exit metadata so detectLimitHit only treats matching transcript text
  // as a real limit hit when the launcher actually failed. A successful run
  // (status === 0) that happens to contain limit-hit phrases — for example,
  // an agent reviewing code or logs that quote those phrases — must not block
  // the healthy agent.
  const limitHit = deps.detectLimitHitFn({
    failureReason: failureReasonOf(result),
    agent: chosen,
    stdout: result?.stdout,
    stderr: result?.stderr,
    status: result && result.status,
    signal: result && result.signal,
    error: result && result.error
  });

  if (limitHit) { return handleLimitHit(state, deps, chosen, limitHit); }

  // Reroute if the launcher binary could not be started (ENOENT = not found, EACCES = not executable).
  if (result && result.error && (launchErrorCode(result.error) === 'ENOENT' || launchErrorCode(result.error) === 'EACCES')) {
    deps.refuseFallbackWhenPinned(`launcher could not be started (${launchErrorCode(result.error)})`);
    log(fmt.status('WARN', `Launcher for "${chosen}" could not be started (${launchErrorCode(result.error)}); rerouting.`));
    state.tried.add(chosen);
    state.chosen = undefined;
    return { kind: 'continue' };
  }

  // Detect launch failure: agent started but exited with non-zero status and
  // no limit-hit was detected. This catches errors like "Model not found" in
  // opencode that cause the launcher to exit immediately with an error code.
  // Retry with the next eligible agent instead of returning the failure.
  // Only treat `status !== null && status !== 0` or `signal` (with no spawn
  // error) as a launch failure; `status: null` without signal is ambiguous
  // (spawn-tee close event can emit null code) and should not trigger a retry.
  // Spurious opencode v2.0.0 JSON-mode exits (exit 1 after a valid
  // "reason":"stop" completion) are excluded — the agent completed, the
  // non-zero code is a post-run cleanup race. Codex and Vibe get the
  // same treatment via their own family-specific telemetry evidence
  // (result.telemetry carrying real, non-zero token usage) rather than an
  // opencode-specific stdout pattern — see isSpuriousCodexExit (codex.ts)
  // and isSpuriousVibeExit (vibe.ts).
  reportSpawnFailure(chosen, result, log);

  const launchFailed = failedProcess(result) && !completedDespiteExit(chosen, result);
  if (launchFailed) { return handleFailedLaunch(state, deps, chosen, invocation, result); }
  return { kind: 'return', invocation, result };
}

async function handleLimitHit(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string, limitHit: DetectedLimitHit): Promise<LaunchVerdict> {
  const { log } = deps;
    // Reroute signal: transient limit (e.g. qwen rate-limit) — exclude from
    // current retry cycle without persisting a long block to blocklist.
    if (limitHit.reroute) {
      const label = limitHit.kind === 'entitlement' ? 'Model entitlement failure' : 'Transient limit';
      const action = limitHit.kind === 'entitlement'
        ? `Check the configured Qwen model and account entitlement, then retry.`
        : 'Rerouting without block.';
      log(fmt.status('WARN', `${label} for ${fmt.agent(chosen)}; ${limitHit.reason}. ${action}`));
      state.tried.add(chosen);
      state.chosen = undefined;
      return { kind: 'continue' };
    }

    log(fmt.status('WARN', `Limit hit detected for ${fmt.agent(chosen)}; reset estimate "${limitHit.until}" (${limitHit.source}). Blocking and retrying.`));
    try {
      const blockResult = await deps.updateAgentBlockFn(chosen, limitHit.until, { reason: limitHit.reason });
      log(fmt.status('INFO', `Wrote checked AgentBlock for ${fmt.agent(chosen)} (${blockResult.reason || 'limit'})`));
    } catch (err) {
      log(fmt.status('WARN', `Could not persist blocklist entry for ${fmt.agent(chosen)}: ${(err as Error & { code?: string }).message}`));
    }
    if (typeof deps.onLimitHit === 'function') {
      deps.onLimitHit({ agent: chosen, until: limitHit.until, source: limitHit.source });
    }
    if (limitHit.reason === 'typed: provider-unavailable') {
      deps.refuseFallbackWhenPinned(`provider unavailable; blocked until ${limitHit.until}`,
        { version: 1, code: 'provider-unavailable', source: 'provider' }, state.lastLaunchSignal);
    } else {
      deps.refuseFallbackWhenPinned(`usage limit hit; blocked until ${limitHit.until}`,
        { version: 1, code: 'agent-quota', source: 'provider', context: { resetAt: limitHit.until } }, state.lastLaunchSignal);
    }
    // A pinned agent fails loudly above; everything else reselects next round.
    state.chosen = undefined;
    return { kind: 'continue' };
}

function completedDespiteExit(chosen: string, result: AgentProcessResult): boolean {
  if (isSpuriousOpencodeExit(result)) { return true; }
  switch (chosen) {
    case "codex": return isSpuriousCodexExit(result);
    case "vibe": return isSpuriousVibeExit(result);
    case "qwen": return isSpuriousQwenExit(result);
    default: return false;
  }
}

async function handleFailedLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string, invocation: AgentInvocation | null | undefined, result: AgentProcessResult): Promise<LaunchVerdict> {
  const { log } = deps;
    const exitInfo = result.signal
      ? `signal ${result.signal}`
      : `exit ${result?.status}`;
    const stderrSnippet = result && result.stderr
      ? ` (${result.stderr.trim().split('\n')[0]})`
      : '';
    if (needsCredentialRefresh(result)) {
      log(fmt.status('WARN', `Agent ${fmt.agent(chosen)} credentials need refreshing; re-authenticate the ${chosen} launcher before retrying.`));
    }
    // Pinned work has no next eligible agent: hand the failed result back so
    // the caller reports the owner's own exit status (TASK-2294.01).
    if (deps.pinnedAgent && deps.agentOverride) {
      log(fmt.status('WARN', `Pinned agent ${fmt.agent(chosen)} failed to complete (${exitInfo}${stderrSnippet}); no fallback is permitted for this step.`));
      return { kind: 'return', invocation, result };
    }
    log(fmt.status('WARN', `Agent ${fmt.agent(chosen)} failed to complete (${exitInfo}${stderrSnippet}); retrying with next eligible agent.`));
    state.agentErrors.set(chosen, {
      exitInfo,
      stderr: result.stderr,
      stdout: result.stdout,
      signal: result.signal,
      status: result.status,
    });
    state.tried.add(chosen);
    state.launched.add(chosen);
    // Block retry candidates only on a positive availability/quota
    // classification (task-2536). Deterministic setup/config errors and every
    // ambiguous non-zero exit fall through to the next family without
    // poisoning agents.local.json. This is the second of two block-persistence
    // sites; both now agree on one bar via shouldPersistLaunchFailureBlock.
    //
    // NOTE (task-2536 round-1 F2): under default wiring this branch is
    // unreachable — startAgent's site-1 limit-hit check (L653) uses the same
    // detectLimitHit classifier this helper calls, so a positive availability/
    // quota classification is caught and persisted at site 1 first, and this
    // helper only runs after a falsy site-1 result. It is retained solely as
    // defence-in-depth for callers that inject a non-default detectLimitHitFn;
    // do not read it as a live production block path.
    await persistLaunchFailureBlock(chosen, result, deps.updateAgentBlockFn, log);
    state.chosen = undefined;
    return { kind: 'continue' };
}

function failedProcess(result: AgentProcessResult): boolean {
  return (result.status !== null && result.status !== 0) || Boolean(result.signal && !result.error);
}

function failureReasonOf(result: AgentProcessResult | null | undefined): unknown { return result?.failureReason; }
