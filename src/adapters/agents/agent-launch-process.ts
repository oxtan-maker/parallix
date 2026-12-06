import { authorizeMissionWrite, authorizedOperationGeneration, authorizedOperationId } from '../../application/ports/mission-write-authorization.js';
import type { AgentProcessResult, AgentInvocation } from "./agent-process-types.js";
import { monotonicNowMs } from "../../application/lifecycle-timing.js";
import * as fmt from "../../application/presentation/cli-format.js";
import { assertReplicaLauncher, DEFAULT_NO_OUTPUT_INITIAL_DELAY_MS, DRAFT_NO_OUTPUT_INITIAL_DELAY_MS } from "./launcher-selection.js";
import { withSandboxProfile } from "../process/bubblewrap.js";
import { openRunSession } from "./run-session.js";
import { createRunLaunch, FLOW_LAUNCH_CANCELLED_EVENT, FLOW_LAUNCH_EVENT, FLOW_LAUNCH_GAP_EVENT, FLOW_LAUNCH_MODEL_EVENT, FLOW_LAUNCH_PREPARED_EVENT, launchEvent } from '../../application/run-launch-history.js';
import type { OperationalHistoryEntry } from '../../application/ports/operation-history.js';
import type { RunSession } from './run-session.js';
import { providerResourceObservation } from '../../application/run-history-types.js';
import { SpawnAdmissionRefusedError, type SupervisedChild } from '../process/spawn-tee.js';
import type { NoOutputWatchdog } from '../process/output-watchdog.js';
import type { PreparedLaunch, StartAgentLoopDeps } from './agent-launch-context.js';
import { sessionMissionId } from './agent-launch-authority.js';
import { requireDeepInfraKey } from '../config/deepinfra-environment.js';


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
 * Stop an already-spawned agent child when launch confirmation or publication fails.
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
  resultPromise: Promise<AgentProcessResult> | undefined, settled: AgentProcessResult | undefined): Promise<AgentProcessResult | undefined> {
  await stopLaunchedChild(child);
  // Pi's client reports the terminal and CPU together when the worker closes.
  if (runner === 'pi' && child?.pid && resultPromise) { return await resultPromise.catch(() => settled); }
  return settled;
}

export async function awaitAgentResult(
  resultPromise: Promise<AgentProcessResult>,
  authoritativeCompletion: StartAgentLoopDeps['authoritativeCompletion'],
  child: { pid?: number } | null,
  log: StartAgentLoopDeps['log'],
  stopChild: (child: Parameters<typeof stopLaunchedChild>[0]) => Promise<AgentProcessResult | void> = stopLaunchedChild,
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
  ]).finally(() => { polling = false; });
  if (observed.kind === 'provider' || !observed.done) { return observed.kind === 'provider' ? observed.result : await resultPromise; }
  log(fmt.status('INFO', 'The workflow recorded the agent assignment outcome; stopping the provider session after authoritative completion.'));
  const terminal = await stopChild(child) ?? await resultPromise;
  // The persisted workflow outcome owns completion, but the provider session was
  // stopped by us. Keep its real exit state so durable run history cannot report
  // an interrupted provider process as a clean provider exit (px-0036.01).
  return { ...terminal, status: 0, signal: null, error: null, failureReason: undefined, completedAuthoritatively: true,
    providerExit: terminal.providerExit ?? { status: terminal.status ?? null, signal: terminal.signal ?? null } };
}


async function admitPreparedLaunch(prepared: PreparedLaunch, deps: LaunchPreparedDeps): Promise<boolean> {
  await authorizeMissionWrite(deps.slug ?? '');
  await deps.launchAdmission?.assert();
  if (prepared.recheckRouteFallback && !await prepared.recheckRouteFallback()) { return false; }
  return prepared.admitSpawn ? await prepared.admitSpawn() : true;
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
    deferUntilExecution: Boolean(prepared.admitSpawn || prepared.recheckRouteFallback || prepared.mappedRoutes),
    log: (line) => log(line)
  }, { configuration: deps.configuration });
}

async function recordRunLaunch(session: RunSession | null, { model, mappedRoutes }: PreparedLaunch, deps: LaunchPreparedDeps, provisional: boolean) {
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
  const confirmed = launchEvent(FLOW_LAUNCH_EVENT, launch, launch.startedAt);
  const prepared = provisional ? launchEvent(FLOW_LAUNCH_PREPARED_EVENT, { ...scope, runId, awaitingOutcome: true }, launch.startedAt) : confirmed;
  const written = await write(prepared);
  if (provisional && !written) {
    throw new Error(`Could not record pending launch ${runId} in operational history`);
  }
  if (!written && !await markGap(launch.startedAt)) {
    throw new Error(`Could not record launch ${runId} or its coverage gap in operational history`);
  }
  let recorded = !provisional && written;
  return {
    async confirm(startedAt: string) {
      if (!provisional) { return; }
      recorded = await write(launchEvent(FLOW_LAUNCH_EVENT, { ...launch, startedAt, ...(mappedRoutes ? { mappedRoutes } : {}) }, startedAt));
      if (!recorded && !await markGap(startedAt)) {
        throw new Error(`Could not record launch ${runId} or its coverage gap in operational history`);
      }
    },
    async cancel() {
      if (provisional) { await write(launchEvent(FLOW_LAUNCH_CANCELLED_EVENT, { ...scope, runId }, new Date().toISOString())); }
    },
    async recordModel(result: AgentProcessResult | undefined) {
      const observedModel = result?.providerResources?.model ?? result?.model;
      if (!recorded || model !== null || !observedModel) { return; }
      const at = new Date().toISOString();
      if (!await write(launchEvent(FLOW_LAUNCH_MODEL_EVENT, { ...scope, runId, model: observedModel }, at))) { await markGap(at); }
    },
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

async function prepareLaunchRecording(prepared: PreparedLaunch, deps: LaunchPreparedDeps, chosen: string, attempt: number) {
  if (!await admitPreparedLaunch(prepared, deps)) { return null; }
  requireDeepInfraKey(prepared.readDeepInfraKey);
  const session = openLaunchRunSession(prepared, deps, chosen, attempt);
  if (prepared.admitSpawn) {
    // A replacement launcher may return synchronously without spawnAndTee.
    if (prepared.runner !== 'opencode' && !await admitPreparedLaunch(prepared, deps)) { return null; }
    return { session, recordModel: null };
  }
  if (!session) { return { session, recordModel: null }; }
  try {
    return { session, recordModel: await recordRunLaunch(session, prepared, deps, Boolean(prepared.recheckRouteFallback || prepared.mappedRoutes)) };
  } catch (error) {
    session.cancelBeforeSpawn();
    throw error;
  }
}

function logAgentInvocation(invocation: AgentInvocation | null | undefined, { log, configuration }: LaunchPreparedDeps, childPid?: number): void {
  if (!invocation) { return; }
  if (childPid !== undefined) { invocation.childPid = childPid; }
  // Print a short prompt summary. The full command is available in debug output.
  const args = invocation.args.map(arg => !configuration.runtime.debug && String(arg).includes('\n')
    ? `<prompt: ${String(arg).length} chars>` : arg).join(' ');
  log(fmt.status('INFO', `Launching: ${fmt.command(`${invocation.command} ${args}`)}`));
  if (invocation.options?.cwd) {
    log(fmt.status('INFO', `Agent working directory: ${fmt.path(invocation.options.cwd)}`));
  }
}

function dispatchPrepared(prepared: PreparedLaunch, deps: LaunchPreparedDeps, chosen: string, runSession: RunSession | null) {
  const { slug, step, log, unrefChild } = deps;
  const firstSpawn = Promise.withResolvers<void>();
  const guarded = Boolean(prepared.admitSpawn || prepared.recheckRouteFallback || prepared.mappedRoutes);
  const cancellation = guarded ? new AbortController() : null;
  const execution = { child: null as SupervisedChild | null, startedAtMs: monotonicNowMs(), observedAt: undefined as string | undefined, spawned: false };
  const replica = prepared.customReservation?.replica;
  const launch = withSandboxProfile(prepared.effectiveProfile, () => prepared.launcher({
    configuration: deps.configuration,
    prompt: prepared.actualPrompt,
    worktree: deps.worktree!,
    env: prepared.agentEnv,
    readDeepInfraKey: prepared.readDeepInfraKey,
    resume: prepared.resume,
    sessionId: prepared.sessionId,
    model: replica?.model ?? prepared.model,
    ...(replica ? { replicaModels: prepared.customReservation?.replicaPool?.map(target => target.model) ?? [replica.model] } : {}),
    sandbox: prepared.nativeSandbox,
    slug: slug === null ? null : sessionMissionId(slug),
    role: prepared.sessionRole,
    sessionMarkerPort: prepared.launchSessionMarkerPort,
    teeOptions: {
      ...runSession?.teeOptions,
      stdinPolicy: deps.stdinPolicy,
      ...(guarded ? { admitSpawn: () => execution.spawned && !prepared.admitSpawn
        ? Promise.resolve(true) : admitPreparedLaunch(prepared, deps) } : {}),
      ...(prepared.dispatchObserver ? { dispatchObserver: prepared.dispatchObserver } : {}),
      ...(cancellation ? {
        launchSignal: cancellation.signal,
        onHostSpawn: (child: SupervisedChild) => { execution.child = child; },
      } : {}),
      onSpawn: (child: SupervisedChild) => {
        // The lifecycle persistence deadline starts at actual spawn (TASK-2582).
        execution.startedAtMs = monotonicNowMs();
        execution.child = child;
        if (child.pid) {
          execution.spawned = true;
          execution.observedAt = new Date().toISOString();
          runSession?.observeExecution(child.pid);
          firstSpawn.resolve();
        }
        prepared.customReservation?.bindChild(child.pid);
      },
      ...(unrefChild ? { unrefChild: true } : {}),
      ...watchdogTeeOptions(prepared.watchdogConfig, step, chosen, log)
    }
  }));
  // Recording and callbacks can outlast a failed retry. Observe the result
  // now, then await the original promise to propagate its failure.
  void launch.resultPromise?.catch(() => undefined);
  return { ...launch, execution, cancellation, firstSpawn: firstSpawn.promise };
}

async function observeDispatch(launch: ReturnType<typeof dispatchPrepared>, guarded: boolean) {
  if (!guarded || !launch.resultPromise || launch.execution.spawned) { return {}; }
  try {
    const settled = await Promise.race([launch.firstSpawn.then(() => undefined), launch.resultPromise]);
    return { settled };
  } catch (error) {
    if (error instanceof SpawnAdmissionRefusedError && !launch.execution.spawned) { return { refused: true }; }
    throw error;
  }
}

type LaunchRecording = NonNullable<Awaited<ReturnType<typeof prepareLaunchRecording>>>;

async function stopRejectedDispatch(launch: ReturnType<typeof dispatchPrepared>, runner: PreparedLaunch['runner']) {
  const { cancellation, execution, resultPromise } = launch;
  cancellation?.abort();
  const stopped = await stopRejectedLaunch(runner, execution.child, resultPromise, launch.result);
  return cancellation && resultPromise ? await resultPromise.catch(() => launch.lastInvocationResult?.()) : stopped;
}

async function reportDispatch(launch: ReturnType<typeof dispatchPrepared>, prepared: PreparedLaunch, deps: LaunchPreparedDeps,
  chosen: string, recording: LaunchRecording, started: boolean): Promise<string | undefined> {
  const { invocation, execution } = launch;
  logAgentInvocation(invocation, deps, execution.child?.pid);
  if (!started || (prepared.admitSpawn && !execution.spawned)) { return; }
  const observedAt = execution.observedAt ?? new Date().toISOString();
  if (prepared.recheckRouteFallback || prepared.mappedRoutes) { recording.session?.confirm(observedAt); }
  await recording.recordModel?.confirm(observedAt);
  if (prepared.admitSpawn) { recording.recordModel = await recordRunLaunch(recording.session, prepared, deps, false); }
  const runId = recording.session?.runId;
  await deps.onLaunch?.({ agent: chosen, model: prepared.model, invocation, startedAtMs: execution.startedAtMs, runId: runId ?? null });
  return runId;
}

function startedInProcess(result: AgentProcessResult | undefined): boolean {
  return Boolean(result && (result.sessionId || !result.error));
}

async function awaitDispatchResult(launch: ReturnType<typeof dispatchPrepared>, prepared: PreparedLaunch,
  deps: LaunchPreparedDeps, settled: AgentProcessResult | undefined): Promise<AgentProcessResult> {
  if (settled) { return settled; }
  if (!launch.resultPromise) { return launch.result!; }
  return await awaitAgentResult(launch.resultPromise, deps.authoritativeCompletion, launch.execution.child, deps.log,
    launch.cancellation ? () => stopRejectedDispatch(launch, prepared.runner) : undefined);
}

async function finishLaunchRecording(recording: LaunchRecording | null, started: boolean, result: AgentProcessResult | undefined) {
  if (!recording) { return; }
  if (started) { recording.session?.finish(result); }
  else {
    recording.session?.cancelBeforeSpawn();
    await recording.recordModel?.cancel();
  }
  await recording.recordModel?.recordModel(result);
}

function logicalDispatchResult(result: AgentProcessResult, prepared: PreparedLaunch): AgentProcessResult {
  if (!prepared.customReservation?.replica) { return result; }
  return { ...result, model: prepared.model, telemetry: result.telemetry && { ...result.telemetry, model: prepared.model } };
}

function attributeDispatchResult(result: AgentProcessResult, runId: string | undefined): AgentProcessResult {
  const providerResources = providerResourceObservation(result.telemetry, { provider: result.provider, model: result.model });
  return { ...result, ...(runId ? { runId } : {}), providerResources };
}

function announceReplicaBinding(prepared: PreparedLaunch, deps: LaunchPreparedDeps): void {
  const replica = prepared.customReservation?.replica;
  if (!replica) { return; }
  assertReplicaLauncher(prepared, prepared.customReservation?.replicaPool ?? [replica]);
  if (!prepared.model) { throw new Error('Custom replica binding requires a configured logical model'); }
  deps.log(fmt.status('INFO', `Assigned custom replica ${replica.id} for ${prepared.model} (serving model ${replica.model}).`));
}

function releaseReplicaBinding(prepared: PreparedLaunch, deps: LaunchPreparedDeps): void {
  prepared.customReservation?.release();
  if (prepared.customReservation?.replica) {
    deps.log(fmt.status('INFO', `Released custom replica ${prepared.customReservation.replica.id}.`));
  }
}

/** Dispatch the prepared launch and observe spawn settling; null when the dispatch is refused. */
async function dispatchAndObserve(prepared: PreparedLaunch, deps: LaunchPreparedDeps, chosen: string,
  recording: LaunchRecording, mapped: boolean) {
  const launch = dispatchPrepared(prepared, deps, chosen, recording.session);
  const { refused, settled } = await observeDispatch(launch, mapped || Boolean(prepared.admitSpawn));
  if (refused) { return null; }
  const evidence = launch.resultPromise ? settled : launch.result;
  const started = !mapped || launch.execution.spawned || startedInProcess(evidence);
  return { launch, settled, started };
}

/** Run the launcher, announce the invocation, and await the result. */
export async function launchPrepared(prepared: PreparedLaunch, deps: LaunchPreparedDeps, chosen: string, attempt: number): Promise<{ invocation: AgentInvocation | null | undefined; result: AgentProcessResult; started: boolean } | null> {
  let result: AgentProcessResult | undefined;
  let recording: LaunchRecording | null = null;
  const mapped = Boolean(prepared.recheckRouteFallback || prepared.mappedRoutes);
  let started = !mapped;
  try {
    announceReplicaBinding(prepared, deps);
    recording = await prepareLaunchRecording(prepared, deps, chosen, attempt);
    if (!recording) { return null; }
    if (prepared.recheckRouteFallback && !await prepared.recheckRouteFallback()) {
      return null;
    }
    const observed = await dispatchAndObserve(prepared, deps, chosen, recording, mapped);
    if (!observed) { return null; }
    const { launch, settled } = observed;
    started = observed.started;
    let runId: string | undefined;
    try {
      runId = await reportDispatch(launch, prepared, deps, chosen, recording, started);
    } catch (err) {
      // A rejecting launch callback (a refused authoritative boundary, a
      // failed current-work publication) must not leave the already-spawned
      // agent running: stop it, then propagate the failure (TASK-2582 F4).
      result = await stopRejectedDispatch(launch, prepared.runner);
      throw err;
    }

    try {
      result = await awaitDispatchResult(launch, prepared, deps, settled);
    } catch (error) {
      result = launch.lastInvocationResult?.();
      throw error;
    }
    result = attributeDispatchResult(logicalDispatchResult(result, prepared), runId);
    return { invocation: launch.invocation, result, started };
  } finally {
    releaseReplicaBinding(prepared, deps);
    await finishLaunchRecording(recording, started, result && logicalDispatchResult(result, prepared));
  }
}
