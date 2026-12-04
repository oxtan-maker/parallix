import { recognizedFailureReason } from '../../domain/failure-reason.js';
import { describeLaunchFailure, launchFailureOf } from '../../domain/launch-failure.js';
import type { AgentProcessResult, AgentInvocation } from "./agent-process-types.js";
import * as fmt from "../../application/presentation/cli-format.js";
import { isSpuriousCodexExit } from "./codex.js";
import { isSpuriousVibeExit } from "./vibe.js";
import { isSpuriousOpencodeExit } from "./opencode.js";
import { isSpuriousQwenExit } from "./qwen.js";
import { detectLimitHit, type DetectedLimitHit } from "../../application/services/agent-limit.js";
import { AgentPoolExhaustedError, type AgentBlockRoute } from "../../domain/agents.js";
import type { LaunchResultLike, AgentLog, StartAgentLoopState, StartAgentLoopDeps, LaunchVerdict } from './agent-launch-context.js';


export function shouldPersistLaunchFailureBlock(agent: string, result: LaunchResultLike | null | undefined) {
  const hit = result && detectLimitHit({ ...result, agent });
  return Boolean(hit && !hit.reroute);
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
export async function classifyLaunchOutcome(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string, invocation: AgentInvocation | null | undefined, result: AgentProcessResult, route: AgentBlockRoute | undefined, canUseMappedFallback: () => Promise<boolean>): Promise<LaunchVerdict> {
  const { log } = deps;
  const errorCode = launchErrorCode(result.error);
  if (errorCode === 'NO_OUTPUT_TIMEOUT') {
    deps.refuseFallbackWhenPinned('reviewer produced no output before configured liveness deadline');
    log(fmt.status('WARN', `No output from ${fmt.agent(chosen)} before the configured liveness deadline; rerouting without block.`));
    state.agentErrors.set(state.chosen ?? chosen, { exitInfo: 'stalled', stderr: result.stderr, stdout: result.stdout });
    state.chosen = undefined;
    return { kind: 'continue' };
  }
  // The detector uses exit metadata so a successful run quoting a quota
  // error cannot block its own route.
  const input = {
    agent: chosen,
    failureReason: result.failureReason,
    stdout: result.stdout,
    stderr: result.stderr,
    status: result.status,
    signal: result.signal,
    error: result.error,
  };
  const limitHit = deps.detectLimitHitFn(input);
  if (limitHit) { return handleLimitHit(state, deps, chosen, limitHit, route, canUseMappedFallback); }

  // Reroute if the launcher binary could not be started (ENOENT = not found, EACCES = not executable).
  if (errorCode === 'ENOENT' || errorCode === 'EACCES') {
    deps.refuseFallbackWhenPinned(`launcher could not be started (${errorCode})`);
    log(fmt.status('WARN', `Launcher for "${chosen}" could not be started (${errorCode}); rerouting.`));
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
  if (launchFailed) {
    // When an injected detector declines a failed launch, give the canonical
    // classifier a chance to recognize the same provider or signal facts.
    const canonicalHit = deps.detectLimitHitFn !== detectLimitHit ? detectLimitHit(input) : null;
    if (canonicalHit && !canonicalHit.reroute) { return handleLimitHit(state, deps, chosen, canonicalHit, route, canUseMappedFallback); }
    return handleFailedLaunch(state, deps, chosen, invocation, result);
  }
  return { kind: 'return', invocation, result };
}

function blockWriteOptions(hit: DetectedLimitHit, route: AgentBlockRoute | undefined) {
  const isProviderBlock = hit.reason === 'typed: agent-quota' || hit.reason === 'typed: provider-unavailable';
  return route && isProviderBlock ? { reason: hit.reason, route } : { reason: hit.reason };
}

async function handleLimitHit(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string, limitHit: DetectedLimitHit, route: AgentBlockRoute | undefined, canUseMappedFallback: () => Promise<boolean>): Promise<LaunchVerdict> {
  const { log } = deps;
    // Reroute signal: transient limit (e.g. qwen rate-limit) — exclude from
    // current retry cycle without persisting a long block to blocklist.
    if (limitHit.reroute) {
      const label = limitHit.kind === 'entitlement' ? 'Model entitlement failure' : 'Transient limit';
      const action = limitHit.kind === 'entitlement'
        ? `Check the configured Qwen model and account entitlement, then retry.`
        : 'Rerouting without block.';
      log(fmt.status('WARN', `${label} for ${fmt.agent(chosen)}; ${limitHit.reason}. ${action}`));
      state.chosen = undefined;
      return { kind: 'continue' };
    }

    log(fmt.status('WARN', `Limit hit detected for ${fmt.agent(chosen)}; reset estimate "${limitHit.until}" (${limitHit.source}). Blocking and retrying.`));
    try {
      const blockResult = await deps.updateAgentBlockFn(chosen, limitHit.until, blockWriteOptions(limitHit, route));
      log(fmt.status('INFO', `Wrote checked AgentBlock for ${fmt.agent(chosen)} (${blockResult.reason || 'limit'})`));
    } catch (err) {
      log(fmt.status('WARN', `Could not persist blocklist entry for ${fmt.agent(chosen)}: ${(err as Error & { code?: string }).message}`));
    }
    if (typeof deps.onLimitHit === 'function') {
      deps.onLimitHit({ agent: chosen, until: limitHit.until, source: limitHit.source });
    }
    if (await canUseMappedFallback()) { return { kind: 'continue' }; }
    if (limitHit.reason === 'typed: provider-unavailable') {
      deps.refuseFallbackWhenPinned(`provider unavailable; blocked until ${limitHit.until}`,
        { version: 1, code: 'provider-unavailable', source: 'provider' }, state.lastLaunchSignal);
    } else {
      deps.refuseFallbackWhenPinned(`usage limit hit; blocked until ${limitHit.until}`,
        { version: 1, code: 'agent-quota', source: 'provider', context: { resetAt: limitHit.until } }, state.lastLaunchSignal);
    }
    // A pinned agent fails loudly above; everything else reselects next round.
    // The failed route is this family's configured route for the current run.
    // Selection may still see the family as available, so exclude this attempt
    // locally even when the checked write did not create a family-wide entry.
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

function handleFailedLaunch(state: StartAgentLoopState, deps: StartAgentLoopDeps, chosen: string, invocation: AgentInvocation | null | undefined, result: AgentProcessResult): LaunchVerdict {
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
    state.agentErrors.set(state.chosen ?? chosen, {
      exitInfo,
      stderr: result.stderr,
      stdout: result.stdout,
      signal: result.signal,
      status: result.status,
    });
    state.chosen = undefined;
    return { kind: 'continue' };
}

function failedProcess(result: AgentProcessResult): boolean {
  return (result.status !== null && result.status !== 0) || Boolean(result.signal && !result.error);
}
