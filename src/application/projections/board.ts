import type { MissionId } from '../../domain/mission.js';
import type { CohortComparison } from './cohorts.js';
import type { RepositoryId } from '../../domain/repository.js';
import type { AgentBlockRoute, AgentFamily } from '../../domain/agents.js';
import type { SourceFact } from '../contracts.js';
import type { BoardCommandKind } from '../controller/board-command.js';
import { isOpenWorkflow } from '../../domain/workflow-operation.js';
import type { BoardLane, CommandAvailability, MissionCard } from './mission-board.js';
import { verificationHardStop } from '../verification-policy/hard-stop.js';

// ---------------------------------------------------------------------------
// BoardProjection — versioned read model consumed by Ink and web clients
// ---------------------------------------------------------------------------

export const BOARD_PROJECTION_VERSION = 1 as const;
export const IN_FLIGHT_WIP_LANES: ReadonlySet<BoardLane> = new Set(['refined', 'active', 'review', 'integration']);

export interface BoardStage {
  /** Retained DONE records outside the verified weekly delivery cohort. */
  readonly historyCards?: readonly MissionCard[];
  readonly lane: BoardLane;
  readonly cards: readonly MissionCard[];
  readonly count: number;
}

/** Locate one board-visible mission, including retained DONE history. */
export const findBoardMission = (projection: BoardProjection, missionId: string): MissionCard | undefined =>
  projection.stages.flatMap(stage => [...stage.cards, ...stage.historyCards ?? []])
    .find(card => card.id === missionId);

export interface AttentionItem {
  readonly missionId: MissionId;
  readonly rank: number;
  readonly reason: AttentionReason;
  readonly card: MissionCard;
  /**
   * The typed application command this item stands for, resolved here rather
   * than guessed by a UI adapter. The operator sees `action.display` and Enter
   * dispatches `action.kind`, so the advertised and dispatched commands cannot
   * drift apart (AC #14).
   */
  readonly action: AttentionAction | null;
  /**
   * The source facts this item's conclusion actually depends on. A stale
   * source is only worth warning about on the items it could have misled; a
   * global banner stamped onto every row tells the operator nothing (AC #15).
   */
  readonly dependsOnSources: readonly string[];
}

/** The command an attention item advertises and dispatches. */
export interface AttentionAction {
  readonly kind: BoardCommandKind | 'manual';
  /** Exactly what the operator is shown, e.g. `px review task-0001`. */
  readonly display: string;
  readonly operatorOnly?: true;
}

export type AttentionReason =
  | { readonly kind: 'blocking'; readonly detail: string }
  | { readonly kind: 'gate-failed'; readonly detail: string }
  | { readonly kind: 'human-review'; readonly detail: string; readonly reason: NonNullable<MissionCard['humanReviewDue']>['reason'] }
  | { readonly kind: 'review-lane'; readonly detail: string }
  | { readonly kind: 'integrate-lane'; readonly detail: string }
  /** Work was published as running, then stopped being verifiable. */
  | { readonly kind: 'stale-work'; readonly detail: string }
  /** Active lane, no live work, no failed gate — a stranded mission. */
  | { readonly kind: 'orphaned-active'; readonly detail: string }
  | { readonly kind: 'none' };

export interface MetricSeries {
  readonly series: readonly {
    readonly at: string;
    readonly value: number | null;
    /** Number of observations that contributed to this point. */
    readonly observationCount?: number;
  }[];
  /** Exact behavior when event history is incomplete. */
  readonly missingHistoryFallback: 'null' | 'estimate' | 'skip';
}

/** One figure plus the number of observations it was computed from. */
export interface DecisionMetric {
  readonly value: number | null;
  readonly observationCount: number;
}

/**
 * The completed-mission statistics of one rolling decision window.
 *
 * Every figure is computed from the missions whose lifecycle completion falls
 * inside `startDate`…`endDate`, using each selected mission's full lifecycle —
 * intervals are never truncated at the window edge, and agent runs are never
 * filtered by their own timestamps.
 */
export interface DecisionWindowMetrics {
  /** Operator-facing range, e.g. `2026-08-05 → 2026-08-11`. */
  readonly label: string;
  readonly startDate: string;
  readonly endDate: string;
  /** Missions whose lifecycle completed inside the window. */
  readonly completedMissions: number;
  readonly cycleTime: DecisionMetric;
  readonly agentRuntime: DecisionMetric;
  readonly activeDwell: DecisionMetric;
  readonly reviewDwell: DecisionMetric;
  readonly integrationDwell: DecisionMetric;
  readonly reviewBounce: DecisionMetric;
}

/** The current rolling seven days beside the seven before them. */
export interface DecisionWindowComparison {
  readonly current: DecisionWindowMetrics;
  readonly previous: DecisionWindowMetrics;
}

export interface StateFlowPoint {
  readonly at: string;
  readonly counts: Readonly<Record<BoardLane, number>>;
  /** Number of lifecycle observations represented in this snapshot. */
  readonly observationCount?: number;
}

export interface StateFlowSeries {
  readonly series: readonly StateFlowPoint[];
  readonly missingHistoryFallback: MetricSeries['missingHistoryFallback'];
}

/**
 * One reporting window's cumulative flow, with the window it is scoped to.
 *
 * The window travels with the series so no surface has to re-derive it: the
 * browser renders exactly the days and counts the projection published.
 */
export interface WeeklyStateFlowSeries extends StateFlowSeries {
  readonly window: {
    readonly startDate: string;
    readonly endDate: string;
    /** Operator-facing range, e.g. `2026-08-25 → 2026-08-31`. */
    readonly label: string;
  };
}

export interface LaneMetricSeries {
  readonly series: readonly {
    readonly lane: BoardLane;
    readonly value: number | null;
    /** Number of observations that contributed to this lane value. */
    readonly observationCount?: number;
  }[];
  readonly missingHistoryFallback: MetricSeries['missingHistoryFallback'];
}

export interface AgentAvailabilityMetric {
  readonly family: AgentFamily;
  readonly route?: AgentBlockRoute;
  readonly implementationRoutes?: readonly (AgentAvailabilityMetric & { readonly route: AgentBlockRoute })[];
  readonly available: boolean;
  readonly blockedForMs: number;
  readonly reason?: string | null;
  readonly blockRoute?: AgentBlockRoute;
  readonly runtimeBlocked?: true;
  /** Confirmed provider invocations for this family; zero means none were confirmed. Absent only before an execution reader ran. */
  readonly runningSessions?: number;
}

/** A fixed, projection-owned explanation of the constraint identified by FLOW. */
export interface BottleneckNarrative {
  readonly sentence: string;
  readonly inputs: {
    readonly lane: BoardLane | null;
    readonly medianAgeMinutes: number | null;
    readonly reviewBounceRate: number | null;
  };
}

export interface WipCountMetric {
  readonly lane: BoardLane;
  readonly count: number;
  /** Optional configured WIP limit. When present, header renders "count/limit". */
  readonly wipLimit?: number;
}

export interface OperationLogEntry {
  /** Producer progress sequence, only when stored alongside its operation identity. */
  readonly sequence?: number;
  readonly operationId: string;
  readonly phase: string;
  readonly message: string;
  readonly timestamp: string;
  readonly agent?: string;
}

export interface BoardProjection {
  readonly version: typeof BOARD_PROJECTION_VERSION;
  readonly repositoryId: RepositoryId;
  readonly stages: readonly BoardStage[];
  readonly attentionQueue: readonly AttentionItem[];
  readonly wipCounts: readonly WipCountMetric[];
  readonly inFlightWip: number;
  readonly availableActions: readonly CommandAvailability[];
  readonly operationLog: readonly OperationLogEntry[];
  /** Time-based metrics derived from recorded events. */
  readonly metrics: BoardMetrics;
  /** Source facts for rebuildability, one per `(source, status, value)` tuple; repeats are collapsed. */
  readonly sourceFacts: readonly SourceFact<string>[];
}

export interface BoardMetrics {
  readonly verification?: import('./verification-statistics.js').VerificationStatistics | null;
  /** Shared typed FLOW/px-stats lifecycle projection; absent only on pre-TASK-2835 cached projections. */
  readonly flow?: import('./flow-statistics.js').FlowStatistics;
  /** Why the FLOW projection is absent when its observation read failed; never a substitute for FLOW values. */
  readonly flowUnavailable?: string;
  /** Collection health is separate from metric-level missing-history fallbacks. */
  readonly health: StatisticsHealth;
  /** Whether the historical summary matches the latest durable evidence observed by the board. */
  readonly analytics?: HistoricalAnalyticsState;
  /** The exact data set used to derive this metrics projection. */
  readonly provenance: MetricsProvenance;
  /**
   * The weekly decision comparison FLOW is built around. Optional because a
   * projection cached before TASK-2363 carries none; when present, the
   * completed-mission series below report the same current window.
   */
  readonly decisionWindow?: DecisionWindowComparison;
  readonly cumulativeFlow: MetricSeries;
  readonly cumulativeFlowByState: StateFlowSeries;
  /**
   * Cumulative flow scoped to the current rolling reporting window. Optional
   * because a projection cached before TASK-2459 carries none; when present it
   * is what FLOW renders, so the week's `done` band cannot start loaded with
   * missions completed before the window.
   */
  readonly weeklyCumulativeFlow?: WeeklyStateFlowSeries;
  /** Median mission lifetime in minutes: lane entry to closure, waiting included. */
  readonly medianStateTimes: MetricSeries;
  /**
   * Median agent execution minutes per completed mission, summed from the
   * outcome's runs. Deliberately separate from `medianStateTimes`: one measures
   * how efficiently the agents work, the other how efficiently the delivery
   * system moves missions through the board.
   */
  readonly medianAgentRuntime: MetricSeries;
  readonly medianCycleTimeByState: LaneMetricSeries;
  readonly throughput: MetricSeries;
  /** Lifecycle `review → active` bounces per mission that entered review. */
  readonly reviewBounceRate: MetricSeries;
  readonly medianAgeByLane: LaneMetricSeries;
  readonly agentAvailability: readonly AgentAvailabilityMetric[];
  readonly bottleneck: BottleneckNarrative;
  /**
   * Completed missions compared along one experiment dimension. Optional
   * because a board without lifecycle history has no cohort to report; when
   * present, every cohort carries the sample size it was computed from.
   */
  readonly cohorts?: CohortComparison;
}

export type StatisticsHealthState = 'healthy' | 'partial' | 'unavailable' | 'no-completions' | 'no-telemetry' | 'pre-lifecycle';

export interface StatisticsHealth {
  readonly state: StatisticsHealthState;
}

export interface HistoricalAnalyticsState {
  readonly freshness: 'fresh' | 'stale' | 'unavailable';
  readonly revision: string | null;
  readonly refreshedAt: string | null;
  readonly reason: string | null;
}

export interface MetricsProvenance {
  readonly repositoryId: RepositoryId;
  readonly evaluatedWindow: { readonly startedAt: string | null; readonly endedAt: string | null };
  readonly sampleSize: number;
  readonly newestEventTimestamp: string | null;
  readonly rejectedOrMissingIdentityRowCount: number;
  readonly adapterSucceeded: boolean;
}

function reviewRecoveryRequiresOperator(recovery: MissionCard['reviewRecovery']): boolean {
  return Boolean(recovery?.humanStop || recovery?.operatorOnly);
}

/** Derive AttentionReason from a MissionCard's operational facts. */
export function attentionReason(card: MissionCard): AttentionReason {
  if (card.closed) { return { kind: 'none' }; }
  const recovery = card.reviewRecovery;
  if (recovery && (recovery.action !== 'acknowledge-and-resume' || reviewRecoveryRequiresOperator(recovery))) {
    return { kind: 'blocking', detail: recovery.guidance };
  }
  if (card.blockingReason) { return { kind: 'blocking', detail: card.blocker && card.nextActionText ? `${card.blockingReason}\n${card.nextActionText}` : card.blockingReason }; }
  if (card.gate === 'failed' && !card.policySelection && ['active', 'review', 'integration'].includes(card.status)) {
    return { kind: 'gate-failed', detail: `Gate ${card.gate}` };
  }
  if (agentIsWorking(card)) { return { kind: 'none' }; }
  // Published work that stopped being verifiable stays visible.
  if (card.currentWork?.freshness === 'stale') {
    return { kind: 'stale-work', detail: `${card.currentWork.phase} work is no longer verifiable` };
  }
  return idleAttentionReason(card);
}
function idleAttentionReason(card: MissionCard): AttentionReason {
  if (card.humanReviewDue) {
    return { kind: 'human-review', detail: card.humanReviewDue.detail, reason: card.humanReviewDue.reason };
  }
  const { action, failure } = card.policySelection ?? {};
  const detail = failure ? `Verification policy selected no action (${failure.kind}: ${failure.message})` : action ? `Policy selected ${action}.` : undefined;
  if (card.lane === 'review') { return { kind: 'review-lane', detail: detail ?? 'Awaiting review decision' }; }
  if (card.lane === 'integration') { return { kind: 'integrate-lane', detail: detail ?? 'Awaiting integration' }; }
  if (card.lane === 'active') { return { kind: 'orphaned-active', detail: detail ?? 'Active mission has no live work' }; }
  return { kind: 'none' };
}
function hasHumanOnlyAttentionBlocker(card: MissionCard, reason: AttentionReason): boolean {
  return reason.kind === 'blocking' && Boolean(card.blockerRequiresOperator || card.blocker);
}
function manualAttentionReason(card: MissionCard, reason: AttentionReason): string | null {
  const humanOnlyBlocker = hasHumanOnlyAttentionBlocker(card, reason);
  const reviewOwnsRecovery = card.lane === 'review' && card.reviewPhase !== 'fixing'
    && !humanOnlyBlocker;
  const manualBlocker = humanOnlyBlocker || (!reviewOwnsRecovery && reason.kind === 'blocking'
    && !card.commands.some(action => action.command === 'active' && action.enabled));
  return manualBlocker ? reason.kind === 'none' ? 'operator action required' : reason.detail
    : card.verificationFacts.humanOnlyReason;
}
const repairCommand = (card: MissionCard): 'active' | 'review' | null => card.commands.some(action => action.command === 'active' && action.enabled) ? 'active'
  : card.commands.some(action => action.command === 'review' && action.enabled) ? 'review' : null;
function commandForAttention(card: MissionCard): 'active' | 'integrate' | 'review' | null {
  const { reviewRecovery: recovery, policySelection: selection } = card;
  if (recovery?.action === 'acknowledge-and-resume' && recovery.restartCommand !== 'active:execute') { return 'review'; }
  if (selection?.action?.startsWith('repair-')) { return repairCommand(card); }
  if (selection?.action) { return selection.action === 'merge' ? 'integrate' : 'review'; }
  if (card.reviewPreparationPending && card.reviewPhase === null) { return 'review'; }
  return card.lane === 'integration' ? 'integrate' : card.lane === 'review' ? 'review' : 'active';
}

function hardStopAction(card: MissionCard, reason: AttentionReason): AttentionAction | null | undefined {
  const stop = verificationHardStop({ ...card.verificationFacts, humanOnlyReason: manualAttentionReason(card, reason),
    reviewRecovery: card.reviewRecovery ?? undefined });
  if (stop?.kind === 'wait') { return null; }
  return stop ? card.reviewRecovery ? null : { kind: 'manual', display: `px lead ${card.id} --once` } : undefined;
}

/** Resolve one typed command so displayed `px review` cannot dispatch `active:execute`. */
export function attentionAction(card: MissionCard, reason: AttentionReason): AttentionAction | null {
  if (card.closed || isOpenWorkflow(card.workflowOperation) || agentIsWorking(card) || reason.kind === 'human-review') { return null; }
  const stopped = hardStopAction(card, reason);
  if (stopped !== undefined) { return stopped; }
  // An unanswered preview provides attention without authorizing a dispatch.
  if (card.policySelection && !card.policySelection.action) { return null; }
  const command = commandForAttention(card);
  if (!command) { return null; }
  if (!card.commands.some(action => action.command === command && action.enabled)) { return null; }
  const kind = command === 'integrate' ? 'integrate:merge' : command === 'review' ? 'review:submit' : 'active:execute';
  return { kind, display: `px ${command} ${card.id}`, ...(reviewRecoveryRequiresOperator(card.reviewRecovery) ? { operatorOnly: true } : {}) };
}

// Name required source facts even when a refresh could not read them (ADR 0053).
export function attentionSources(reason: AttentionReason): readonly string[] {
  switch (reason.kind) {
    case 'blocking':
      return ['current-work', 'mission-store'];
    case 'stale-work':
      return ['current-work'];
    case 'gate-failed':
      return ['gate'];
    case 'human-review': return ['mission-store'];
    case 'review-lane':
    case 'integrate-lane':
      return ['task-markdown'];
    case 'orphaned-active': return ['mission-store']; // The recorded lane owns this verdict (ADR 0053).
    default:
      return [];
  }
}

/** Build a BoardStage from cards in a given lane. */
export function buildBoardStage(lane: BoardLane, cards: readonly MissionCard[]): BoardStage {
  const laneCards = cards.filter((card) => card.lane === lane);
  return { lane, cards: laneCards, count: laneCards.length };
}

function emptyFlowMetrics(): Pick<BoardMetrics, 'cumulativeFlowByState' | 'medianCycleTimeByState' | 'medianAgentRuntime' | 'medianAgeByLane' | 'agentAvailability' | 'bottleneck'> {
  return {
    cumulativeFlowByState: { series: [], missingHistoryFallback: 'skip' },
    medianAgentRuntime: { series: [], missingHistoryFallback: 'null' },
    medianCycleTimeByState: { series: [], missingHistoryFallback: 'skip' },
    medianAgeByLane: { series: [], missingHistoryFallback: 'skip' },
    agentAvailability: [],
    bottleneck: {
      sentence: 'Bottleneck unavailable: history is missing.',
      inputs: { lane: null, medianAgeMinutes: null, reviewBounceRate: null },
    },
  };
}

function defaultHealth(): Pick<BoardMetrics, 'health' | 'provenance'> {
  return {
    health: { state: 'no-telemetry' },
    provenance: {
      repositoryId: '' as RepositoryId,
      evaluatedWindow: { startedAt: null, endedAt: null },
      sampleSize: 0,
      newestEventTimestamp: null,
      rejectedOrMissingIdentityRowCount: 0,
      adapterSucceeded: true,
    },
  };
}

export interface BoardMetricsInput {
  readonly cumulativeFlow: MetricSeries;
  readonly cumulativeFlowByState?: StateFlowSeries;
  readonly weeklyCumulativeFlow?: WeeklyStateFlowSeries;
  readonly medianStateTimes: MetricSeries;
  readonly medianCycleTimeByState?: LaneMetricSeries;
  readonly throughput: MetricSeries;
  readonly reviewBounceRate: MetricSeries;
  readonly medianAgeByLane?: LaneMetricSeries;
  readonly agentAvailability?: readonly AgentAvailabilityMetric[];
  readonly bottleneck?: BottleneckNarrative;
}

/** Build BoardMetrics from named series so a metric cannot be silently swapped. */
export function buildBoardMetrics(input: BoardMetricsInput): BoardMetrics {
  const defaults = emptyFlowMetrics();
  return {
    ...defaultHealth(),
    ...defaults,
    ...input,
    cumulativeFlow: input.cumulativeFlow,
    cumulativeFlowByState: input.cumulativeFlowByState ?? defaults.cumulativeFlowByState,
    medianStateTimes: input.medianStateTimes,
    medianCycleTimeByState: input.medianCycleTimeByState ?? defaults.medianCycleTimeByState,
    throughput: input.throughput,
    reviewBounceRate: input.reviewBounceRate,
    medianAgeByLane: input.medianAgeByLane ?? defaults.medianAgeByLane,
    agentAvailability: input.agentAvailability ?? defaults.agentAvailability,
    bottleneck: input.bottleneck ?? defaults.bottleneck,
  };
}

/** Assemble the full BoardProjection from mission cards and operational data. */
// The attention queue uses the same reason and action as each card.
export function buildBoardProjection(
  repositoryId: RepositoryId,
  cards: readonly MissionCard[],
  availableActions: readonly CommandAvailability[],
  operationLog: readonly OperationLogEntry[],
  metrics: BoardMetrics,
  sourceFacts: readonly SourceFact<string>[],
): BoardProjection {
  const allLanes: readonly BoardLane[] = ['backlog', 'refined', 'active', 'review', 'integration', 'done'];
  const stages = allLanes.map((lane) => buildBoardStage(lane, cards));

  const ranked = cards.flatMap((card) => {
    if (card.lane === 'review' && agentIsWorking(card)) { return []; }
    const reason = attentionReason(card);
    if (reason.kind === 'none') { return []; }
    const action = attentionAction(card, reason);
    if (action === null && !(card.policySelection?.action || card.policySelection?.failure) && !isOpenWorkflow(card.workflowOperation) && !card.reviewRecovery && reason.kind !== 'human-review') { return []; }
    return [{
      missionId: card.id,
      rank: attentionRank(card),
      reason,
      card,
      action,
      dependsOnSources: attentionSources(reason),
    }];
  });
  const attentionQueue = ranked.sort((left, right) => {
    const rank = left.rank - right.rank;
    return rank === 0 ? left.missionId.localeCompare(right.missionId) : rank;
  }).map((item, index) => ({ ...item, rank: index + 1 }));

  const wipCounts = allLanes.map((lane) => ({
    lane,
    count: cards.filter((card) => card.lane === lane).length,
  }));
  const inFlightWip = cards.filter((card) => IN_FLIGHT_WIP_LANES.has(card.lane)).length;
  const uniqueSourceFacts = [...new Map(sourceFacts.map((fact) => [JSON.stringify([fact.source, fact.status, fact.value]), fact])).values()];

  return {
    version: BOARD_PROJECTION_VERSION,
    repositoryId,
    stages,
    attentionQueue,
    wipCounts,
    inFlightWip,
    availableActions,
    operationLog,
    metrics,
    sourceFacts: uniqueSourceFacts,
  };
}

// Re-export for convenience
import { agentIsWorking, attentionRank } from './mission-board.js';
export { attentionRank };
