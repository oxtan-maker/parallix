import type { OperatorJudgmentResult } from './operator-judgment.js';
/**
 * Fleet-level recovery supervisor (ADR 0059).
 *
 * Command-local recovery (ADR 0048 and the rebound kernel) repairs a known
 * failure inside the command that saw it. This supervises the different case:
 * a mission that has stopped progressing *between* commands, with no agent
 * working it and no command left running to bounce it.
 *
 * Each pass reads the Board's attention queue and takes at most one step per
 * mission. Lifecycle moves go through their existing admission owner.
 *
 * Per attention item, per pass:
 *
 *  1. human-owned work is left for its operator;
 *  2. the action the item advertises is run, once per distinct state;
 *  3. when that does not clear the item, a fresh recovery agent runs in the
 *     mission worktree, under a budget counted per failure;
 *  4. a failure that survives its budget is escalated with what was observed.
 *
 * Recovery success is never the agent's own exit status: the next pass re-reads
 * the board, and an item that is gone is the only proof that it was cleared.
 */

export * from './recovery-contract.js';
import { attentionDetail, failureFingerprint, recoveryInstruction, isLeadLane, HUMAN_ONLY_ACTIONS, ACTION_ATTEMPTS, RECOVERY_BUDGET, DEFAULT_POLL_MS, BOARD_READ_ATTEMPTS, type AttentionObservation, type SupervisorPort, type SupervisionOutcome, type MissionSupervision, type RecoveryRequest } from './recovery-contract.js';
import { assertSupervisionRunning, interruptiblePause, supervisionStopped } from './recovery-supervision-interruption.js';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
/** What one pass did to one mission, which is what tells the loop whether to wait. */
type PassResult = 'settled' | 'watching' | 'acted';
/** One mission's state across the passes of a run. Process-scoped, never persisted. */
interface MissionRun {
  readonly missionId: string;
  readonly steps: string[];
  /** An action's dispatch result against one Board observation. */
  readonly actions: Map<string, { kind: 'pressed' } | { kind: 'refused'; summary: string } | { kind: 'retry'; attempts: number }>;
  /** Recovery agents spent per failure fingerprint — the budget is per failure. */
  readonly attempts: Map<string, number>;
  lastAction: string;
  outcome: SupervisionOutcome | null;
  /** The failure that was escalated; a new failure is a new recovery occurrence. */
  settledFailure: string | null;
  summary: string;
}

function newRun(mission: string): MissionRun {
  return {
    missionId: mission,
    steps: [],
    actions: new Map(),
    attempts: new Map<string, number>(),
    lastAction: 'none — the board offered no action for this item',
    outcome: null,
    settledFailure: null,
    summary: '',
  };
}

function settle(run: MissionRun, outcome: SupervisionOutcome, summary: string): PassResult {
  run.outcome = outcome;
  run.settledFailure = outcome === 'escalated' ? run.settledFailure : null;
  run.summary = summary;
  return 'settled';
}

function report(run: MissionRun): MissionSupervision {
  return {
    missionId: run.missionId,
    outcome: run.outcome ?? 'open',
    steps: run.steps,
    summary: run.summary || `${run.missionId} is still on the board's attention queue.`,
  };
}

function humanAction(action: AttentionObservation['action']): boolean {
  return Boolean(action && (action.operatorOnly || HUMAN_ONLY_ACTIONS.has(action.kind)));
}

function humanActionSummary(observed: AttentionObservation, action: NonNullable<AttentionObservation['action']>): string {
  return action.operatorOnly
    ? `${observed.missionId} is waiting for the operator to run ${action.display}. ${attentionDetail(observed.reason)}`
    : `${observed.missionId} is waiting for you to run ${action.display}. The supervisor never integrates.`;
}

function actionKey(observed: AttentionObservation, progress = observed.progress): string {
  return `${observed.action?.kind}@${progress}@${failureFingerprint(observed)}`;
}
/**
 * One pass over one attention item: press its action, or recover the mission.
 *
 * The Board owns attention. An item retained while work settles never
 * reaches the dispatch path.
 */
async function superviseItem(
  port: SupervisorPort,
  run: MissionRun,
  observed: AttentionObservation,
  budget: number,
  signal?: AbortSignal,
): Promise<PassResult> {
  const action = observed.action;
  if (!action && (observed.owned || observed.working || observed.waiting)) {
    run.summary = `${run.missionId} is waiting: ${attentionDetail(observed.reason)}`;
    return 'watching';
  }
  if (!action) { return settle(run, 'human', `${run.missionId} requires operator attention: ${attentionDetail(observed.reason)}`); }
  run.summary = '';

  if (humanAction(action)) {
    return settle(run, 'human', humanActionSummary(observed, action));
  }

  const key = actionKey(observed);
  const state = run.actions.get(key);
  if (state?.kind === 'refused') { return settle(run, 'human', state.summary); }
  run.steps.push(`${attentionDetail(observed.reason)} — board offers ${action.display}`);
  // Manual attention has no lifecycle command to press; it goes straight to recovery.
  const pressed = run.actions.get(actionKey(observed, observed.retryProgress));
  if (action.kind !== 'manual' && pressed?.kind !== 'pressed') {
    return pressAdvertisedAction(port, run, observed, action, key, signal);
  }

  return tryRecoveryAgent(port, run, observed, budget, signal);
}

async function tryRecoveryAgent(
  port: SupervisorPort, run: MissionRun, observed: AttentionObservation, budget: number, signal?: AbortSignal,
): Promise<PassResult> {
  const failure = failureFingerprint(observed);
  const spentOnFailure = run.attempts.get(failure) ?? 0;
  if (spentOnFailure >= budget) {
    run.settledFailure = failure;
    return settle(
      run,
      'escalated',
      unresolvedAttentionSummary(observed, spentOnFailure),
    );
  }

  const release = await port.claimRecovery(run.missionId);
  if (!release) {
    run.steps.push('another supervisor run holds the recovery claim');
    return 'watching';
  }
  try {
    // Liveness is rechecked inside the claim: the window between reading the
    // queue and launching is exactly where an agent would appear.
    const beforeLaunch = await port.liveness(run.missionId);
    assertSupervisionRunning(signal);
    if (beforeLaunch.working || beforeLaunch.waiting) {
      run.steps.push(`recovery is waiting: ${beforeLaunch.detail ?? 'current work is live'}`);
      return 'watching';
    }
    const judgment = await judgeRecoveryStep(port, run, observed, failure);
    if (typeof judgment === 'string') { return judgment; }
    run.attempts.set(failure, spentOnFailure + 1);
    const request = recoveryRequest(run, observed, judgment);
    const detail = await port.launchRecovery({ ...request, instruction: recoveryInstruction(request) });
    run.steps.push(`recovery agent ${spentOnFailure + 1}/${budget} for this failure: ${detail}`);
  } catch (error) {
    run.steps.push(`recovery agent ${spentOnFailure + 1}/${budget} for this failure could not run: ${errorText(error)}`);
  } finally {
    await release();
  }

  // 4. The agent's exit is not evidence. The next pass re-reads the queue, and
  //    an item that is gone is the only proof that it cleared.
  return 'acted';
}

/** Press the board's advertised lifecycle command once, after a fresh liveness check. */
async function pressAdvertisedAction(
  port: SupervisorPort,
  run: MissionRun,
  observed: AttentionObservation,
  action: NonNullable<AttentionObservation['action']>,
  key: string,
  signal?: AbortSignal,
): Promise<PassResult> {
  const beforeDispatch = await port.liveness(run.missionId);
  assertSupervisionRunning(signal);
  const fresh = beforeDispatch.action;
  const changed = fresh !== undefined && (fresh?.kind !== action.kind || fresh.operatorOnly);
  if (beforeDispatch.working || beforeDispatch.waiting || changed) {
    const detail = beforeDispatch.detail ?? 'the available Board action changed';
    run.summary = `${run.missionId} is waiting: ${detail}`;
    run.steps.push(`not dispatching ${action.display}: ${detail}`);
    return 'watching';
  }
  run.lastAction = action.display;
  try {
    const refusal = await port.runAction(run.missionId, action, observed, signal);
    if (refusal) {
      const summary = `${action.display} was refused: ${refusal.detail}`;
      run.actions.set(key, { kind: 'refused', summary });
      return settle(run, 'human', summary);
    }
    run.actions.set(actionKey(observed, observed.retryProgress), { kind: 'pressed' });
    run.steps.push(`ran ${run.lastAction}`);
  } catch (error) {
    run.steps.push(`${run.lastAction} failed: ${errorText(error)}`);
    const previous = run.actions.get(key);
    const attempts = (previous?.kind === 'retry' ? previous.attempts : 0) + 1;
    if (attempts < ACTION_ATTEMPTS) {
      run.actions.set(key, { kind: 'retry', attempts });
      return 'watching';
    }
    run.actions.set(actionKey(observed, observed.retryProgress), { kind: 'pressed' });
    run.steps.push(`${run.lastAction} failed ${attempts}/${ACTION_ATTEMPTS} times; recovery may now diagnose it`);
  }
  return 'acted';
}

function recoveryRequest(run: MissionRun, observed: AttentionObservation, judgment: OperatorJudgmentResult): Omit<RecoveryRequest, 'instruction'> {
  return { missionId: run.missionId, lane: observed.lane, diagnostic: attentionDetail(observed.reason),
    attemptedOperation: run.lastAction, directInvestigation: observed.action?.kind === 'manual',
    ...(judgment.admission ? { admission: judgment.admission } : {}), judgment: judgment.summary };
}
/** Judgment is admitted inside the recovery claim; live work still wins afterward. */
async function judgeRecoveryStep(port: SupervisorPort, run: MissionRun, observed: AttentionObservation, failure: string): Promise<PassResult | OperatorJudgmentResult> {
  const decision: OperatorJudgmentResult = port.judgeRecovery ? await port.judgeRecovery(run.missionId)
    : { action: 'escalate', summary: 'Operator judgment capability unavailable.' };
  run.steps.push(`operator judgment ${decision.action}: ${decision.summary}`);
  if (decision.action === 'wait') { return 'watching'; }
  if (decision.action !== 'continue') {
    run.settledFailure = failure;
    return settle(run, 'escalated', judgmentEscalation(observed, decision, [...run.attempts.values()].reduce((sum, n) => sum + n, 0)));
  }
  const afterJudgment = await port.liveness(run.missionId);
  if (afterJudgment.working || afterJudgment.waiting) {
    run.steps.push('work started during judgment; no recovery launched');
    return 'watching';
  }
  if (!decision.admission) {
    run.settledFailure = failure;
    return settle(run, 'escalated', 'Operator continuation is missing its admitted identity; no recovery launched.');
  }
  return decision;
}
/** A judged manual stop reports its blocker, the recovery actually spent this run, and the rerun step. */
function judgmentEscalation(observed: AttentionObservation, decision: OperatorJudgmentResult, recoveries: number): string {
  if (observed.action?.kind !== 'manual') { return `${decision.action}: ${decision.summary}`; }
  const work = recoveries ? `No lifecycle command ran; ${recoveries} earlier recovery attempt(s) did not clear it and judgment refused another.` : 'No lifecycle command or recovery ran.';
  return `${observed.missionId} needs an operator decision in lane ${observed.lane}: ${attentionDetail(observed.reason)}. `
    + `Operator judgment ${decision.action}: ${decision.summary} ${work} Next: decide the recorded blocker, then rerun px lead ${observed.missionId} --once.`;
}
/** Escalation describes actual attempts, never an ineligible command we did not run. */
function unresolvedAttentionSummary(observed: AttentionObservation, attempts: number): string {
  const attempted = observed.action?.kind === 'manual'
    ? `remains after ${attempts} recovery attempt(s) without lifecycle dispatch. `
    : `survived ${observed.action?.display} and ${attempts} recovery attempt(s). `;
  return `${observed.missionId} still needs attention in lane ${observed.lane}: ${attentionDetail(observed.reason)} `
    + attempted + 'Next: review the recovery evidence and resolve any remaining operator decision.';
}

export interface SuperviseFleetOptions {
  readonly signal?: AbortSignal;
  /** Fresh recovery agents per failure. */
  readonly budget?: number;
  /** Watch only these missions instead of the whole attention queue. */
  readonly missions?: readonly string[];
  /** One pass over the queue, then stop. */
  readonly once?: boolean;
  /** Keep polling after the queue has no actionable work. */
  readonly keepWatching?: boolean;
  /** How long to wait before reading the queue again. */
  readonly pollMs?: number;
  /** Reported after each pass, for an operator watching the run. */
  readonly onPass?: (_pass: number, _results: readonly MissionSupervision[]) => void;
  /** Report a failed board read before retrying or handing it to the operator. */
  readonly onBoardReadFailure?: (_error: Error, _attempt: number) => void;
}
/**
 * Watch the board's attention queue and work it down.
 *
 * The queue is re-read every pass, so an item that appears, clears, or changes
 * during the run is seen without restarting. A mission that leaves the queue is
 * cleared; one that asks for integration is the human's; one that survives its
 * recovery budget is escalated. The loop ends when nothing is left that the
 * supervisor may act on unless the caller asks it to keep watching. One
 * mission's failure never stops the rest.
 */
export async function superviseFleet(
  port: SupervisorPort,
  options: SuperviseFleetOptions = {},
): Promise<MissionSupervision[]> {
  const budget = options.budget ?? RECOVERY_BUDGET;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const only = options.missions ? new Set(options.missions) : null;
  const runs = new Map<string, MissionRun>();
  /**
   * The step still running for a mission. It is both the fleet's concurrency
   * (a mission whose agent is still running does not stop the next mission from
   * being supervised) and its per-mission exclusion (a mission with a step in
   * flight is skipped until that step finishes).
   */
  const inFlight = new Map<string, Promise<unknown>>();
  // Consecutive board-read failures accumulate here; a successful read resets
  // the counter, so it measures back-to-back read failures, not the run total.
  const state = { boardReadFailures: 0, boardReadError: null as Error | null };

  let pass = 0;
  // True when a step has actually moved something since the last pass. A step
  // that only reports `watching` — a live agent, a claim held elsewhere — is not
  // progress, and treating its instant return as a wake-up would spin the loop.
  let actedSinceLastPass = false;
  const start = (run: MissionRun, observed: AttentionObservation): void => {
    const step = superviseItem(port, run, observed, budget, options.signal)
      .then((result) => { if (result !== 'watching') { actedSinceLastPass = true; } })
      .catch((error) => { run.steps.push(`supervising this item failed: ${errorText(error)}`); })
      .finally(() => { inFlight.delete(run.missionId); });
    inFlight.set(run.missionId, step);
  };

  for (; !supervisionStopped(options.signal);) {
    pass += 1;
    let queue: readonly AttentionObservation[];
    try {
      queue = (await port.attention()).filter((item) => isLeadLane(item.lane) && (!only || only.has(item.missionId)));
    } catch (error) {
      const outcome = await handleBoardReadFailure(port, error, pollMs, options, runs, state);
      if (outcome.error) { state.boardReadError = outcome.error; break; }
      continue;
    }
    if (supervisionStopped(options.signal)) { break; }
    state.boardReadFailures = 0;
    const onQueue = new Set(queue.map((item) => item.missionId));

    const watching = await clearIdleMissions(runs, inFlight, onQueue, port, options);
    if (supervisionStopped(options.signal)) { break; }
    const open = processAttentionQueue(queue, runs, inFlight, start);
    options.onPass?.(pass, [...runs.values()].map(report));

    if (options.once) { break; }
    if (fleetIsIdle(options, open, inFlight.size, watching)) { break; }
    // Wake on whichever comes first: a step finishing, or the polling interval.
    // Racing the interval too is what lets a mission that becomes stuck while
    // every running agent is slow still be discovered.
    await wakeFleet(port, pollMs, inFlight, actedSinceLastPass, options.signal);
    actedSinceLastPass = false;
  }

  // Steps still running own mission state, so the run does not report until
  // they are done.
  await Promise.all(inFlight.values());
  if (state.boardReadError) { throw state.boardReadError; }
  return [...runs.values()].map(report);
}
/**
 * A board read threw. Accumulate the consecutive failure, record it on every
 * open run, and decide whether to give up or wait and retry. The counter lives
 * in `state` so a successful read in the caller can reset it to zero.
 */
async function handleBoardReadFailure(
  port: SupervisorPort,
  error: unknown,
  pollMs: number,
  options: SuperviseFleetOptions,
  runs: Map<string, MissionRun>,
  state: { boardReadFailures: number; boardReadError: Error | null },
): Promise<{ error: Error | null }> {
  state.boardReadFailures += 1;
  const failure = new Error(`Could not read the board (${state.boardReadFailures}/${BOARD_READ_ATTEMPTS}): ${errorText(error)}`);
  options.onBoardReadFailure?.(failure, state.boardReadFailures);
  for (const run of runs.values()) {
    if (run.outcome === null) { run.steps.push(`board read failed: ${failure.message}`); }
  }
  if (options.once || state.boardReadFailures >= BOARD_READ_ATTEMPTS) {
    state.boardReadError = failure;
    return { error: failure };
  }
  const poll = port.wait(pollMs);
  try { await interruptiblePause(poll.elapsed, options.signal); } finally { poll.cancel(); }
  return { error: null };
}
/**
 * A live mission is absent from the queue by design. It is cleared only after
 * both the queue and the execution activity projection agree it is idle. Return whether
 * at least one mission is still working, so the loop does not mistake a fleet of
 * live agents for an empty queue.
 */
async function clearIdleMissions(
  runs: Map<string, MissionRun>,
  inFlight: Map<string, Promise<unknown>>,
  onQueue: Set<string>,
  port: SupervisorPort,
  options: SuperviseFleetOptions,
): Promise<boolean> {
  let watching = false;
  for (const run of runs.values()) {
    if (!onQueue.has(run.missionId) && !inFlight.has(run.missionId)
      && (run.outcome === null || run.outcome === 'human' && [...run.actions.values()].some(state => state.kind === 'refused'))) {
      try {
        const liveness = await port.liveness(run.missionId);
        if (liveness.working) {
          for (const [key, state] of run.actions) { if (state.kind === 'refused') { run.actions.delete(key); } }
          run.outcome = null; run.summary = liveness.detail ?? '';
        }
        if (liveness.working || liveness.waiting) {
          watching = true;
          continue;
        }
      } catch (error) {
        // A bounded caller returns the unresolved item; the long-running
        // lead keeps polling because unreadable liveness is not clearance.
        watching = options.keepWatching === true;
        run.steps.push(`not clearing while current work is unreadable: ${errorText(error)}`);
        continue;
      }
      if (run.outcome === null) { settle(run, 'cleared', `${run.missionId} left the board's attention queue.`); }
    }
  }
  return watching;
}
/**
 * Reconcile each queued mission against its run state, then start a step for
 * each mission that is open and not already in flight. One step per mission at a
 * time: a step that runs for an hour must not stop the rest of the fleet from
 * being supervised. Return how many missions are open, so the loop can tell an
 * idle fleet from one that is simply waiting on in-flight steps.
 */
function processAttentionQueue(
  queue: readonly AttentionObservation[],
  runs: Map<string, MissionRun>,
  inFlight: Map<string, Promise<unknown>>,
  start: (_run: MissionRun, _observed: AttentionObservation) => void,
): number {
  let open = 0;
  for (const observed of queue) {
    const run = runs.get(observed.missionId) ?? newRun(observed.missionId);
    runs.set(observed.missionId, run);
    // A mission that cleared and came back is stuck again. So is an escalated
    // mission whose board reason changed: attempts are per failure, not per
    // mission. A resolved human stop is reconsidered without resetting budgets.
    const reconsiderHuman = run.outcome === 'human' && reconsiderOperatorHandoff(run, observed);
    if (run.outcome === 'cleared' || reconsiderHuman || (run.outcome === 'escalated' && run.settledFailure !== failureFingerprint(observed))) {
      run.outcome = null;
      run.summary = '';
      run.settledFailure = null;
      run.steps.push('back on the attention queue after clearing or with a different failure');
    }
    if (run.outcome !== null) { continue; }
    open += 1;
    if (!inFlight.has(observed.missionId)) { start(run, observed); }
  }
  return open;
}

function reconsiderOperatorHandoff(run: MissionRun, observed: AttentionObservation): boolean {
  const key = actionKey(observed);
  // A refusal only describes the uninterrupted observation against which it was recorded.
  let authorityChanged = false;
  for (const [previous, state] of run.actions) {
    if (state.kind === 'refused' && previous !== key) { run.actions.delete(previous); authorityChanged = true; }
  }
  if (authorityChanged) { return true; }
  if (observed.owned || observed.working || observed.waiting) { return true; }
  return Boolean(observed.action && !humanAction(observed.action) && run.actions.get(key)?.kind !== 'refused');
}

/**
 * The loop stops when the operator asked for one pass, or when nothing is open,
 * nothing is in flight, and no mission is still working. The four facts are
 * passed in so this stays a one-line predicate instead of another nested guard
 * in the loop.
 */
function fleetIsIdle(
  options: SuperviseFleetOptions,
  open: number,
  inFlightSize: number,
  watching: boolean,
): boolean {
  return !options.keepWatching && open === 0 && inFlightSize === 0 && !watching;
}
/**
 * Pause until a step finishes or the polling interval elapses, whichever comes
 * first. Racing the interval too is what lets a mission that becomes stuck while
 * every running agent is slow still be discovered. If nothing moved since the
 * last pass, wait out the full interval rather than spinning on steps that
 * return immediately.
 */
async function wakeFleet(
  port: SupervisorPort,
  pollMs: number,
  inFlight: Map<string, Promise<unknown>>,
  actedSinceLastPass: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const poll = port.wait(pollMs);
  try {
    await interruptiblePause(Promise.race([...inFlight.values(), poll.elapsed]), signal);
    if (!actedSinceLastPass) { await interruptiblePause(poll.elapsed, signal); }
  } finally {
    poll.cancel();
  }
}
