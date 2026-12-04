import { authorizeMissionWrite, authorizedOperationGeneration, authorizedOperationId } from '../../application/ports/mission-write-authorization.js';
import type { AgentProcessResult, AgentInvocation } from "./agent-process-types.js";
import { monotonicNowMs } from "../../application/lifecycle-timing.js";
import * as fmt from "../../application/presentation/cli-format.js";
import { DEFAULT_NO_OUTPUT_INITIAL_DELAY_MS, DRAFT_NO_OUTPUT_INITIAL_DELAY_MS } from "./launcher-selection.js";
import { withSandboxProfile } from "../process/bubblewrap.js";
import { openRunSession } from "./run-session.js";
import { createRunLaunch, FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT, FLOW_LAUNCH_MODEL_EVENT, launchEvent } from '../../application/run-launch-history.js';
import type { OperationalHistoryEntry } from '../../application/ports/operation-history.js';
import type { RunSession } from './run-session.js';
import { providerResourceObservation } from '../../application/run-history-types.js';
import type { SupervisedChild } from '../process/spawn-tee.js';
import type { NoOutputWatchdog } from '../process/output-watchdog.js';
import type { PreparedLaunch, StartAgentLoopDeps } from './agent-launch-context.js';
import { sessionMissionId } from './agent-launch-authority.js';


// A watchdog tick is only news once the agent's output has been silent this long.
export const QUIET_STREAM_REPORT_MS = 15_000;
const AUTHORITATIVE_COMPLETION_POLL_MS = 100;
type LaunchPreparedDeps = Pick<StartAgentLoopDeps, 'step' | 'log' | 'slug' | 'unrefChild' | 'stdinPolicy' | 'configuration' | 'worktree' | 'role' | 'onLaunch' | 'authoritativeCompletion' | 'launchAdmission' | 'launchHistory'>;


export function formatElapsed(elapsedMs: number) {
  const seconds = Math.max(0, Math.round(elapsedMs / 1000));
  if (seconds < 60) {return `${seconds}s`;}
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return remainder === 0 ? `${minutes}m` : `${minutes}m ${remainder}s`;
}


/**
 * Stop an already-spawned agent child after a launch callback rejects.
 * SIGTERM first, then SIGKILL escalation once the grace poll runs out. A
 * Bubblewrap-wrapped agent dies with its wrapper (--die-with-parent), so
 * signalling the direct child covers both wrapped and unwrapped launches.
 */
export async function stopLaunchedChild(child: ({ pid?: number } & Pick<SupervisedChild, 'terminateTree'>) | null): Promise<void> {
  const pid = child?.pid;
  if (typeof pid !== 'number') { return; }
  const isAlive = (): boolean => {
    try { process.kill(pid, 0); return true; }
    catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
  };
  if (!isAlive()) { return; }
  try { child?.terminateTree ? child.terminateTree('SIGTERM') : process.kill(pid, 'SIGTERM'); } catch { return; }
  for (let attempt = 0; attempt < 40 && isAlive(); attempt += 1) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  if (isAlive()) {
    try { child?.terminateTree ? child.terminateTree('SIGKILL') : process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
}

async function stopRejectedLaunch(runner: PreparedLaunch['runner'], child: SupervisedChild | null,
  result: Promise<AgentProcessResult> | undefined): Promise<AgentProcessResult | undefined> {
  await stopLaunchedChild(child);
  // Pi's client reports the terminal and CPU together when the worker closes.
  if (runner === 'pi' && child?.pid && result) { return await result.catch(() => undefined); }
}

export async function awaitAgentResult(
  resultPromise: Promise<AgentProcessResult>,
  authoritativeCompletion: StartAgentLoopDeps['authoritativeCompletion'],
  child: { pid?: number } | null,
  log: StartAgentLoopDeps['log'],
  stopChild: typeof stopLaunchedChild = stopLaunchedChild,
): Promise<AgentProcessResult> {
  if (!authoritativeCompletion || typeof child?.pid !== 'number') { return await resultPromise; }
  let polling = true;
  const completion = (async () => {
    while (polling) {
      try {
        if (await authoritativeCompletion()) { return true; }
      } catch {
        // Persistence may be momentarily busy while the verdict transaction
        // commits. A failed observation is not evidence of completion.
      }
      await new Promise(resolve => { setTimeout(resolve, AUTHORITATIVE_COMPLETION_POLL_MS); });
    }
    return false;
  })();
  const observed = await Promise.race([
    resultPromise.then(result => ({ kind: 'provider' as const, result })),
    completion.then(done => ({ kind: 'workflow' as const, done })),
  ]);
  polling = false;
  if (observed.kind === 'provider' || !observed.done) { return observed.kind === 'provider' ? observed.result : await resultPromise; }
  log(fmt.status('INFO', 'The workflow recorded the agent assignment outcome; stopping the provider session after authoritative completion.'));
  await stopChild(child);
  const stopped = await resultPromise;
  // The persisted workflow outcome owns completion, but the provider session was
  // stopped by us. Keep its real exit state so durable run history cannot report
  // an interrupted provider process as a clean provider exit (px-0036.01).
  return { ...stopped, status: 0, signal: null, error: null, failureReason: undefined, completedAuthoritatively: true,
    providerExit: stopped.providerExit ?? { status: stopped.status ?? null, signal: stopped.signal ?? null } };
}


async function authorizeLaunch(slug: string | null, admission: StartAgentLoopDeps['launchAdmission']): Promise<void> {
  await authorizeMissionWrite(slug ?? '');
  await admission?.assert();
}

function watchdogTeeOptions(
  watchdogConfig: PreparedLaunch['watchdogConfig'],
  step: string,
  chosen: string,
  log: StartAgentLoopDeps['log'],
): { noOutputWatchdog?: NoOutputWatchdog } {
  if (!watchdogConfig) { return {}; }
  return {
    noOutputWatchdog: {
      ...watchdogConfig,
      onNoOutput: (evt) => {
        // The watchdog keeps ticking after the agent's first output, so on a
        // healthy run it used to announce "Still waiting ... last visible
        // output 0s ago" while the agent was visibly streaming. Only speak up
        // when the stream has actually gone quiet.
        if (evt.sawOutput && (evt.msSinceLastOutput ?? 0) < QUIET_STREAM_REPORT_MS) { return; }
        const stage = evt.elapsedMs < (step === 'draft' ? DRAFT_NO_OUTPUT_INITIAL_DELAY_MS : DEFAULT_NO_OUTPUT_INITIAL_DELAY_MS)
          ? 'starting up'
          : 'running';
        const detail = evt.sawOutput
          ? `last visible output ${formatElapsed(evt.msSinceLastOutput ?? 0)} ago`
          : 'stdout/stderr have not produced visible output';
        log(fmt.status(
          'INFO',
          `${evt.sawOutput ? 'Still waiting on' : 'No output yet from'} ${fmt.agent(chosen)} for step "${step}" after ${formatElapsed(evt.elapsedMs)} ` +
          `(pid ${evt.pid || 'unknown'}, agent ${stage}). ` +
          `Launcher is still running; ${detail}.`
        ));
      }
    }
  };
}

function openLaunchRunSession(prepared: PreparedLaunch, deps: LaunchPreparedDeps, chosen: string, attempt: number) {
  const { sessionRole, model } = prepared;
  const { step, log, slug } = deps;
  return openRunSession({
    worktree: deps.worktree,
    slug,
    role: sessionRole ?? deps.role ?? step,
    family: chosen,
    runner: prepared.runner,
    attempt,
    model,
    configuredProvider: prepared.configuredProvider,
    log: (line) => log(line)
  }, { configuration: deps.configuration });
}

async function recordRunLaunch(session: RunSession | null, model: string | null, deps: LaunchPreparedDeps) {
  const loadHistory = deps.launchHistory;
  if (!session || !loadHistory) { return null; }
  const { repositoryId, missionId, role, family, attempt, startedAtMs } = session.identity;
  const { runId } = session;
  const { runtime } = deps.configuration;
  const scope = { repositoryId, missionId };
  const launch = createRunLaunch(scope, { runId, role, family, attempt, model,
    startedAt: new Date(startedAtMs).toISOString(),
    operationId: authorizedOperationId() ?? runtime.workflowOperation,
    operationGeneration: authorizedOperationGeneration() ?? runtime.workflowGeneration });
  if (!launch) { throw new Error(`Could not attribute launch ${runId}`); }
  let history: Awaited<ReturnType<typeof loadHistory>> | undefined;
  const append = async (entry: OperationalHistoryEntry) => {
    history ??= await loadHistory();
    await history.append(entry);
  };
  const write = (event: OperationalHistoryEntry) => appendLaunchEvent(append, event, deps.log);
  const markGap = (at: string) => write(launchEvent(FLOW_LAUNCH_GAP_EVENT, { ...scope, runId }, at));
  if (!await write(launchEvent(FLOW_LAUNCH_EVENT, launch, launch.startedAt))) {
    if (!await markGap(launch.startedAt)) {
      throw new Error(`Could not record launch ${runId} or its coverage gap in operational history`);
    }
    return null;
  }
  return async (result: AgentProcessResult | undefined) => {
    const observedModel = result?.providerResources?.model ?? result?.model;
    if (model !== null || !observedModel) { return; }
    const at = new Date().toISOString();
    if (!await write(launchEvent(FLOW_LAUNCH_MODEL_EVENT, { ...scope, runId, model: observedModel }, at))) { await markGap(at); }
  };
}

async function appendLaunchEvent(append: (_entry: OperationalHistoryEntry) => Promise<void>, entry: OperationalHistoryEntry,
  log: LaunchPreparedDeps['log']): Promise<boolean> {
  try { await append(entry); return true; }
  catch (error) {
    log(fmt.status('WARN', `Could not record ${entry.eventType} in operational history: ${(error as Error).message}`));
    return false;
  }
}

function logAgentInvocation(invocation: AgentInvocation | null | undefined, { log, configuration }: LaunchPreparedDeps): void {
  if (!invocation) { return; }
  // Print a short prompt summary. The full command is available in debug output.
  const args = invocation.args.map(arg => !configuration.runtime.debug && String(arg).includes('\n')
    ? `<prompt: ${String(arg).length} chars>` : arg).join(' ');
  log(fmt.status('INFO', `Launching: ${fmt.command(`${invocation.command} ${args}`)}`));
  if (invocation.options?.cwd) {
    log(fmt.status('INFO', `Agent working directory: ${fmt.path(invocation.options.cwd)}`));
  }
}

/** Run the launcher, announce the invocation, and await the result. */
export async function launchPrepared(prepared: PreparedLaunch, deps: LaunchPreparedDeps, chosen: string, attempt: number): Promise<{ invocation: AgentInvocation | null | undefined; result: AgentProcessResult }> {
  const { step, log, slug, unrefChild } = deps;
  const { launcher, agentEnv, resume, sessionId, model, watchdogConfig, customReservation, effectiveProfile, nativeSandbox, launchSessionMarkerPort, sessionRole, actualPrompt } = prepared;
  let invocation: AgentInvocation | null | undefined;
  let result: AgentProcessResult | undefined;
  let launchedChild: SupervisedChild | null = null;
  // The lifecycle persistence deadline (TASK-2582 SC8) is measured from
  // destination-work start to successful persistence. Destination work starts
  // when the agent's child process actually spawns, so the clock begins at the
  // real spawn (onSpawn), not before the launcher: pre-spawn launch prep is
  // environment-dependent and must not count against the persistence budget
  // (e.g. the custom family's synchronous CLI feature-detect, which shells out
  // to the agent's own binary and can take hundreds of ms on a loaded host).
  // The pre-launcher instant is the fallback for launchers that never report a
  // spawn, keeping the deadline conservative there rather than resetting it at
  // onLaunch.
  let startedAtMs = monotonicNowMs();
  // Durable run history and the optional tmux terminal host (TASK-2643).
  const runSession = openLaunchRunSession(prepared, deps, chosen, attempt);
  let recordModel: Awaited<ReturnType<typeof recordRunLaunch>> = null;
  try {
    await authorizeLaunch(slug, deps.launchAdmission);
    recordModel = await recordRunLaunch(runSession, model, deps);
    const launchResult = withSandboxProfile(effectiveProfile, () => launcher({
      configuration: deps.configuration,
      prompt: actualPrompt,
      worktree: deps.worktree!,
      env: agentEnv,
      readDeepInfraKey: prepared.readDeepInfraKey,
      resume,
      sessionId,
      model,
      sandbox: nativeSandbox,
      slug: slug === null ? null : sessionMissionId(slug),
      role: sessionRole,
      sessionMarkerPort: launchSessionMarkerPort,
      teeOptions: {
        ...runSession?.teeOptions,
        stdinPolicy: deps.stdinPolicy,
        onSpawn: (child: SupervisedChild) => {
          // The child is spawned now: destination work has started, so the
          // lifecycle persistence deadline starts here (not pre-spawn).
          startedAtMs = monotonicNowMs();
          launchedChild = child;
          if (child.pid) { runSession?.observeExecution(child.pid); }
          customReservation?.bindChild(child.pid);
        },
        ...(unrefChild ? { unrefChild: true } : {}),
        ...watchdogTeeOptions(watchdogConfig, step, chosen, log)
      }
    }));
    const { invocation: launchedInvocation, resultPromise } = launchResult;
    invocation = launchedInvocation;
    // The spawned child's pid rides on the invocation so a launch callback
    // (and its diagnostics) can name the process it confirmed.
    // TypeScript's synchronous control-flow analysis cannot see the callback
    // assignment above, even though spawnAndTee invokes it before returning.
    const launchedPid = (launchedChild as { pid?: number } | null)?.pid;
    if (invocation && typeof launchedPid === 'number') {
      invocation.childPid = launchedPid;
    }
    logAgentInvocation(invocation, deps);

    if (deps.onLaunch) {
      try {
        await deps.onLaunch({ agent: chosen, model: prepared.model, invocation, startedAtMs, runId: runSession?.runId ?? null });
      } catch (err) {
        // A rejecting launch callback (a refused authoritative boundary, a
        // failed current-work publication) must not leave the already-spawned
        // agent running: stop it, then propagate the failure (TASK-2582 F4).
        result = await stopRejectedLaunch(prepared.runner, launchedChild, resultPromise);
        throw err;
      }
    }

    result = resultPromise
      ? await awaitAgentResult(resultPromise, deps.authoritativeCompletion, launchedChild, log)
      : launchResult.result!;
    const providerResources = providerResourceObservation(result.telemetry, { provider: result.provider, model: result.model });
    result = { ...result, ...(runSession ? { runId: runSession.runId } : {}), providerResources };
  } finally {
    customReservation?.release();
    runSession?.finish(result);
    await recordModel?.(result);
  }
  return { invocation, result: result! };
}
