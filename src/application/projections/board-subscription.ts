import type { BoardProjection } from './board.js';
import { formatCountdown } from './agent-countdown.js';
import { agentIsWorking } from './mission-board.js';
import { isOpenWorkflow } from '../../domain/workflow-operation.js';

/**
 * Re-query the shared board projection when board-relevant state changes.
 *
 * Why this lives in the application layer: the interactive board must notice
 * work another `px` process started, an `AgentBlock` another process wrote,
 * and a block or current-work fact that simply expired with time. Every one of
 * those answers already comes from `BoardProjectionBuilder`, so the fix is to
 * rebuild *that* — not to teach an Ink component to poll SQLite, Git, and
 * `/proc` for itself (ADR 0051, and the mission's UI-neutrality guardrail).
 *
 * The mechanism is deliberately the dullest one that works: rebuild on an
 * interval and publish only when the result differs. That covers externally
 * caused changes and time-driven expiry with the same code path, needs no
 * daemon, no watcher, no event bus, and no scheduler, and it cannot leave a
 * partially-applied projection on screen.
 *
 * `subscribe` is only ever wired up for an interactive terminal. A piped
 * `px board` renders one frame and returns, so nothing here can make headless
 * output non-finite.
 */

/** How often the interactive board re-queries the shared projection. */
export const BOARD_REFRESH_INTERVAL_MS = 2_000;
/** Idle boards need only bounded reconciliation for external changes. */
export const BOARD_IDLE_REFRESH_INTERVAL_MS = 5_000;
/** Writes arrive in bursts; one rebuild after the burst settles is enough. */
export const BOARD_WAKE_DEBOUNCE_MS = 50;

/**
 * Starts delivering "durable state may have changed" hints and returns the
 * stop function. A hint only brings the next reconciliation forward; the
 * fingerprint comparison still decides whether anything changed, so a spurious
 * or missed hint costs latency, never correctness.
 */
export type BoardWakeSource = (_wake: () => void) => () => void;

export interface BoardSubscriptionOptions {
  /** Begin the first observation as soon as the subscription is installed. */
  readonly startImmediately?: boolean;
  /** Active reconciliation cadence; retained for existing callers. */
  readonly intervalMs?: number;
  /** Idle reconciliation cadence and maximum failure backoff. */
  readonly idleIntervalMs?: number;
  /** Timer seam so tests can drive the loop without waiting on a real clock. */
  readonly setTimer?: (_callback: () => void, _ms: number) => unknown;
  readonly clearTimer?: (_handle: unknown) => void;
  /**
   * Reports a failed rebuild. A transient failure (a locked database, a Git
   * command that lost a race) must not tear the board down: the next tick
   * tries again and the operator keeps the last good frame.
   */
  readonly onError?: (_error: unknown) => void;
  /**
   * Compare the *displayed* countdown label instead of the raw `blockedForMs`
   * (task-2442). The interactive Ink board opts in: it renders the day/hour/minute
   * label `AgentStrip` produces, so invisible raw-millisecond movement must not
   * repaint it. Consumers that display their own countdown keep the default raw
   * comparison — e.g. the web host publishes the invalidation that drives the
   * browser's second-resolution `durationText` refetch, and its visible text must
   * keep moving while the Ink label is still.
   */
  readonly displayedCountdown?: boolean;
  /** Brings reconciliation forward when durable state changes; the poll stays as the fallback. */
  readonly wakeSource?: BoardWakeSource;
}

export type BoardProjectionListener = (_projection: BoardProjection) => void;

/** A projection whose change verdict was already decided by its retained source. */
export interface DetectedBoardProjection {
  readonly projection: BoardProjection;
  readonly changed: boolean;
}

function isDetectedProjection(value: BoardProjection | DetectedBoardProjection): value is DetectedBoardProjection {
  return 'projection' in value;
}

function projectionIsActive(projection: BoardProjection): boolean {
  return projection.stages.some(stage => stage.cards.some(card => agentIsWorking(card)
    || (card.workflowOperation ? isOpenWorkflow(card.workflowOperation) : false)));
}

/**
 * Start re-querying. Returns the unsubscribe function; calling it stops the
 * loop and drops any in-flight rebuild's result, so an unmounted TUI cannot be
 * updated after the fact.
 */
export function subscribeToBoardProjection(
  build: () => Promise<BoardProjection | DetectedBoardProjection>,
  onChange: BoardProjectionListener,
  options: BoardSubscriptionOptions = {},
): () => void {
  const intervalMs = options.intervalMs ?? BOARD_REFRESH_INTERVAL_MS;
  const idleIntervalMs = Math.max(options.idleIntervalMs ?? BOARD_IDLE_REFRESH_INTERVAL_MS, intervalMs);
  const setTimer = options.setTimer ?? defaultSetTimer;
  const clearTimer = options.clearTimer ?? defaultClearTimer;
  const displayedCountdown = options.displayedCountdown ?? false;

  let stopped = false;
  let handle: unknown = null;
  let lastFingerprint: string | null = null;
  let active = true;
  let failures = 0;
  let running = false;
  let wakeScheduled = false;
  let wakeArrivedWhileRunning = false;

  const scheduleNext = (initial: boolean) => {
    const cadence = initial || active ? intervalMs : idleIntervalMs;
    const delay = initial || failures === 0 ? cadence : Math.max(cadence, Math.min(idleIntervalMs, intervalMs * 2 ** Math.min(failures - 1, 8)));
    handle = setTimer(() => { void tick(); }, delay);
    if (wakeArrivedWhileRunning) { wakeArrivedWhileRunning = false; wake(); }
  };
  const tick = async (initial = false) => {
    running = true;
    wakeScheduled = false;
    try {
      const built = await build();
      const projection = isDetectedProjection(built) ? built.projection : built;
      if (stopped) { return; }
      active = projectionIsActive(projection);
      failures = 0;
      const fingerprint = isDetectedProjection(built) ? null : boardFingerprint(projection, { displayedCountdown });
      const changed = isDetectedProjection(built) ? built.changed : fingerprint !== lastFingerprint;
      if (fingerprint !== null) { lastFingerprint = fingerprint; }
      if (changed) {
        onChange(projection);
      }
    } catch (error) {
      if (stopped) { return; }
      failures += 1;
      options.onError?.(error);
    } finally {
      running = false;
      if (!stopped) { scheduleNext(initial); }
    }
  };

  function wake(): void {
    // A failing build is retried on its own backoff; a durable-change signal must not shorten it.
    if (stopped || wakeScheduled || failures > 0) { return; }
    if (running) { wakeArrivedWhileRunning = true; return; }
    wakeScheduled = true;
    clearTimer(handle);
    handle = setTimer(() => { void tick(); }, BOARD_WAKE_DEBOUNCE_MS);
  }

  if (options.startImmediately) { void tick(true); }
  else { handle = setTimer(() => { void tick(); }, intervalMs); }
  const stopWake = options.wakeSource?.(wake);

  return () => {
    stopped = true;
    stopWake?.();
    clearTimer(handle);
    handle = null;
  };
}

/**
 * A stable digest of everything the board displays as state.
 *
 * Metrics series are deliberately excluded except agent availability and the
 * historical analytics lifecycle: a recomputed chart timestamp must not count
 * as "the board changed", but a completed historical refresh must repaint.
 *
 * Agent availability defaults to the raw metric, so every poll that moves
 * `blockedForMs` republishes. Interactive consumers whose displayed countdown is
 * coarser than the raw value opt into `displayedCountdown` (task-2442): the Ink
 * board renders the day/hour/minute label, so a block that is days from expiry
 * must not repaint while the strip keeps showing the same `3d`. The display
 * form comes from the same pure formatter `AgentStrip` renders from, including
 * the `AgentStrip` guard itself (available agents and zero/elapsed blocks never
 * render a countdown), so day, hour, minute, zero/expired, and indefinite
 * values repaint exactly when the visible text changes. Consumers that render
 * their own, finer countdown (the web board's second-resolution `durationText`)
 * must stay on the raw comparison.
 */
export function boardFingerprint(
  projection: BoardProjection,
  options: { readonly displayedCountdown?: boolean; readonly deferredDetails?: boolean } = {},
): string {
  return JSON.stringify({
    repositoryId: projection.repositoryId,
    cards: projection.stages.flatMap((stage) => [
      ...stage.cards,
      ...(options.deferredDetails ? stage.historyCards ?? [] : []),
    ].map((card) => ({
      id: card.id,
      lane: card.lane,
      status: card.status,
      checkpointEvidence: card.checkpointEvidence,
      gate: card.gate,
      agent: card.agent,
      reviewPhase: card.reviewPhase,
      reviewRound: card.reviewRound,
      reviewApproved: card.reviewApproved,
      humanReviewDue: card.humanReviewDue,
      blockingReason: card.blockingReason,
      currentWork: card.currentWork,
      workflowOperation: card.workflowOperation,
      commands: card.commands,
      blocker: card.blocker,
      execution: card.execution ? { ...card.execution, observedAt: undefined } : undefined,
      liveSession: card.liveSession ?? null,
      ...(options.deferredDetails ? {
        title: card.title,
        closed: card.closed,
        labels: card.labels,
        checkpoint: card.checkpoint,
        currentCheckpoint: card.currentCheckpoint,
        checkpointDescription: card.checkpointDescription,
        nextActionText: card.nextActionText,
        pullRequest: card.pullRequest,
        reviewDisposition: card.reviewDisposition,
        reviewHistory: card.reviewHistory,
        reviewRecovery: card.reviewRecovery,
        repairBudget: card.repairBudget,
        flags: card.flags,
      } : {}),
    }))),
    attention: projection.attentionQueue.map((item) => [item.missionId, item.reason.kind, item.action?.kind]),
    agents: options.displayedCountdown
      ? projection.metrics.agentAvailability.map((agent) => ({
          family: agent.family,
          available: agent.available,
          countdown: agent.available || agent.blockedForMs <= 0 ? null : formatCountdown(agent.blockedForMs),
          reason: agent.reason ?? null,
          blockRoute: agent.blockRoute,
          runtimeBlocked: agent.runtimeBlocked,
          runningSessions: agent.runningSessions,
        }))
      : projection.metrics.agentAvailability,
    analytics: projection.metrics.analytics,
    sourceFacts: projection.sourceFacts,
  });
}

function defaultSetTimer(callback: () => void, ms: number): unknown {
  const handle = setTimeout(callback, ms);
  // An unreferenced timer cannot hold the event loop open, so a board that is
  // closing exits immediately rather than waiting out the last interval.
  (handle as { unref?: () => void }).unref?.();
  return handle;
}

function defaultClearTimer(handle: unknown): void {
  if (handle !== null) { clearTimeout(handle as ReturnType<typeof setTimeout>); }
}
