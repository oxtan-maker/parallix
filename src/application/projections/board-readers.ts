import { repairContractFailure } from '../repair-checkpoint-service.js';
import { projectReviewRecoveryBoard, projectReviewRecoveryCard, projectWorkflowBoard, projectWorkflowCard } from './workflow-board.js';
import type { ReviewLivenessReader } from './review-liveness.js';
import { reviewActionHistoryBlock, type ReviewEntryBlockReader } from '../review-entry-availability.js';
import type { WorkflowOperationStore } from '../ports/workflow-operation.js';
import { isOpenWorkflow, type WorkflowOperation } from '../../domain/workflow-operation.js';
import type { GateReadAdapter, GateState } from './gate-observation.js';
import { projectProviderExecution, projectProviderExecutionCard, readProviderExecution, type ProviderExecutionReader } from './provider-execution.js';
import { alignDoneCohort } from './done-cohort.js';
import { decisionRetentionBoundary, decisionWindowDay, localReportingTimeZone, weeklyDecisionWindows } from '../../domain/decision-window.js';
import type { AgentAvailability, AgentFamily } from '../../domain/agents.js';
import { isClosedMission, type Mission, type MissionId } from '../../domain/mission.js';
import { missionApprovalCoverage, recordedApprovalCoverage, type ChangeIdentityPort } from '../approval-coverage.js';
import { completedApprovalRepair } from '../integrate/test-repair-checkpoints.js';
import type { RepositoryId } from '../../domain/repository.js';
import type { Review, ReviewedRevision } from '../../domain/review.js';
import type { SourceFact } from '../contracts.js';
import { buildBoardProjection, type BoardProjection, type BoardMetrics } from './board.js';
import {
  previewMissionPolicy,
  projectMissionCard,
  type CommandAvailability,
  type MissionCard,
  type MissionOperationalFacts,
} from './mission-board.js';
import type { HistoricalDeliveryIdentity, MetricsReadAdapter } from './metrics-read-adapter.js';
import { HistoricalBoardMetrics } from './historical-board-metrics.js';
import { projectAgentAvailability, type RunningAgentSession } from './agent-status.js';
import {
  ACTIVITY_OBSERVATION_TTL_MS,
  projectExecutionActivity,
  type ObservedExecutionFacts,
  type ProcessLivenessProbe,
} from '../../domain/execution-activity.js';
import { reviewActionFactsReader } from '../review-action-history.js';
import type { ReviewActionFacts, ReviewActionReadAdapter } from '../ports/review-action-history.js';
import type { ExecutionActivityReadPort } from '../../application/ports/execution-activity.js';

export type { ProcessLivenessProbe } from '../../domain/execution-activity.js';
export type { ExecutionActivityReadPort } from '../ports/execution-activity.js';

function missionRunningSession(
  sessions: readonly RunningAgentSession[] | null,
  missionId: MissionId,
): RunningAgentSession | null | undefined {
  if (sessions === null) { return undefined; }
  return sessions.find(session => session.missionId === missionId) ?? null;
}

function actionInProgress(owner: WorkflowOperation | null, work: ObservedExecutionFacts, liveSession: RunningAgentSession | null | undefined): boolean {
  if (isOpenWorkflow(owner)) { return true; }
  return work.currentWork ? work.currentWork.freshness !== 'stale' : Boolean(liveSession);
}

// ---------------------------------------------------------------------------
// Read adapters — each adapter reads from one authority
// ---------------------------------------------------------------------------

/** Read adapter for mission data from target repository or operator cache. */
export interface MissionReadAdapter {
  /** Load all missions for the repository. Returns source facts for rebuildability. */
  loadAllMissions(): Promise<readonly Mission[]>;
  /** Load a single mission by ID. */
  loadMission(_id: MissionId): Promise<Mission | null>;
  /** Source facts describing the freshness of the read. */
  getSourceFacts(): readonly SourceFact<string>[];
}

/** Read adapter for review state from Git-owned review artifacts. */
export interface ReviewReadAdapter {
  /** Load review and approval facts for the complete board mission set. */
  loadReviews(_missionIds: readonly MissionId[]): Promise<ReadonlyMap<MissionId, ReviewProjectionFact>>;
}

export interface ReviewProjectionFact {
  readonly review: Review | null;
  readonly approval: { subject: ReviewedRevision; approvedAt: string | null } | null;
  /** Why this mission's review history could not be read; scoped to the mission, never the board. */
  readonly unreadable?: string;
  readonly publicationError?: string;
}

export type { GateReadAdapter } from './gate-observation.js';
export type { RunningAgentSession } from './agent-status.js';

/** Read adapter for agent availability from operator-local state. */
export interface AgentReadAdapter {
  /** Load agent availability for all configured agents. */
  loadAgentAvailability(): Promise<readonly AgentAvailability[]>;
  /** Load the agent assigned to a mission (from mission assignee or selection policy). */
  loadAssignedAgent(_missionId: MissionId): Promise<AgentFamily | null>;
  /**
   * Load the currently running agent sessions, or `null` when liveness cannot
   * be determined. Adapters that cannot observe running processes omit this
   * method; the board then reports the running count as unknown, never zero.
   */
  loadRunningSessions?(): Promise<readonly RunningAgentSession[] | null>;
}

/** Read adapter for Git state (current branch, HEAD, etc.). */
export interface GitReadAdapter {
  /** Load repository identity from Git config. */
  loadRepositoryId(): Promise<RepositoryId>;
  /** Load Git HEAD commit for staleness checking. */
  loadHeadCommit(): Promise<string>;
}

/** Read adapter for operation log from operator-local event history. */
export interface OperationLogReadAdapter {
  /** Load recent operation log entries. */
  loadOperationLog(): Promise<readonly { readonly operationId: string; readonly sequence?: number; readonly phase: string; readonly message: string; readonly timestamp: string; readonly agent?: string }[]>;
}

// Re-export MetricsReadAdapter for consumers
export type { MetricsReadAdapter } from './metrics-read-adapter.js';

// ---------------------------------------------------------------------------
// BoardProjectionBuilder — composes read adapters into BoardProjection
// ---------------------------------------------------------------------------

export interface BoardProjectionOptions {
  readonly providerExecution?: ProviderExecutionReader;
  readonly workflowOperations?: Pick<WorkflowOperationStore, 'latestByMission' | 'latest'>;
  /** Workflow ownership and liveness probes behind the review recovery decision. */
  readonly reviewExecution?: ReviewLivenessReader;
  readonly missionVersion?: (_mission: Mission) => import('../domain-ports.js').MissionVersion | undefined;
  readonly missionWorktree?: (_id: MissionId) => string | null;
  /** Creates the ephemeral shared read snapshot immediately before each build. */
  prepareReads?: (_scope?: 'historical') => void;
  /** Time-based metrics. Prefer MetricsReadAdapter for production use. */
  metrics?: BoardMetrics;
  /** Derives metrics from board_lane_events + usage_statistics. */
  metricsAdapter?: MetricsReadAdapter;
  /**
   * The execution activity projection. Omitted means no operation publishes to this
   * board, so every mission's current work is simply unrecorded — which the
   * reconciler reports as absent, never as "known idle".
   */
  currentWork?: ExecutionActivityReadPort;
  /**
   * Bounded recovery evidence for a published `running` fact. Omitting it
   * makes unverifiable facts age out on the freshness window alone.
   */
  isProcessAlive?: ProcessLivenessProbe;
  /** Freshness window for an unverifiable running fact. */
  currentWorkTtlMs?: number;
  /** Clock seam; defaults to the wall clock. */
  now?: () => number;
  /** Finite wait used only by one-frame consumers settling their first historical summary. */
  historicalRefreshTimeoutMs?: number;
  /** Finite age after which a background historical reconstruction is treated as hung. */
  historicalRefreshStallTimeoutMs?: number;
  /** Number of days completed missions remain visible on the board. */
  completedMissionRetentionDays?: number;
  /**
   * Reads what a mission branch would land, to tell whether its approval still
   * covers it (TASK-2555). Omitted means only a recorded branch move is shown.
   */
  changeIdentity?: ChangeIdentityPort;
  changeIdentityForMission?: (_mission: MissionId) => ChangeIdentityPort | null;
  /** Read-only policy preview, called once per open reviewed Mission per snapshot; omitted keeps lane advice. */
  policyPreview?: (_mission: Mission) => Promise<import('../ports/verification-policy.js').PolicySelection | null>;
  reviewEntryBlock?: (_mission: Mission, _fresh: boolean, _latestOperation: WorkflowOperation | null) => ReturnType<ReviewEntryBlockReader>;
  freshReviewCard?: (_mission: MissionId) => Promise<MissionCard | null>;
  /** Recorded review actions and the configured limit; omitted means actions used are unknown, never zero. */
  reviewActions?: ReviewActionReadAdapter;
}

/** A mission that published no current-work fact at all. */
const NO_CURRENT_WORK: ObservedExecutionFacts = { currentWork: null, blockingReason: null };

/**
 * Keep every open mission and only the completed missions within the configured
 * local calendar-day retention window, anchored on canonical delivery history.
 * Missing or malformed delivery evidence stays visible; closure is never a
 * substitute for delivery. Unclosed DONE missions also stay visible.
 */
export function filterCompletedMissions(
  missions: readonly Mission[],
  retentionDays: number,
  nowMs: number,
  deliveries: ReadonlyMap<MissionId, string> = new Map(),
  timeZone = localReportingTimeZone(),
): readonly Mission[] {
  const oldestDay = decisionRetentionBoundary(new Date(nowMs), retentionDays, timeZone);
  return missions.filter((mission) => {
    if (!isClosedMission(mission)) { return true; }
    const deliveredAt = deliveries.get(mission.id);
    const day = deliveredAt === undefined ? '' : decisionWindowDay(deliveredAt, timeZone);
    return day === '' || day >= oldestDay;
  });
}

/**
 * Builds a BoardProjection by reading from multiple authority adapters.
 * Git and canonical task/mission documents always win over cached projections.
 */
export class BoardProjectionBuilder {
  private readonly historicalMetrics: HistoricalBoardMetrics;
  constructor(
    private readonly _missions: MissionReadAdapter,
    private readonly _reviews: ReviewReadAdapter,
    private readonly _gates: GateReadAdapter,
    private readonly _agents: AgentReadAdapter,
    private readonly _git: GitReadAdapter,
    private readonly _operationLog: OperationLogReadAdapter,
    private readonly _options?: BoardProjectionOptions,
  ) { this.historicalMetrics = new HistoricalBoardMetrics(_options); }

  /** Release asynchronous work owned by a closing board host. */
  cancelPendingBuilds(): void {
    this.historicalMetrics.cancelPendingRefresh();
  }

  /** Reconstruct analytics from their existing adapter in a dedicated observation scope. */
  rebuildHistoricalMetrics(...args: Parameters<MetricsReadAdapter['buildMetrics']>): Promise<BoardMetrics> {
    this._options?.prepareReads?.('historical');
    const adapter = this._options?.metricsAdapter;
    if (!adapter) { return Promise.reject(new Error('Historical analytics are not configured.')); }
    return adapter.buildMetrics(...args);
  }

  /** Build the full BoardProjection from all authority adapters. */
  async build(options: { readonly settleHistoricalAnalytics?: boolean;
    readonly rebuildHistoricalMetrics?: MetricsReadAdapter['buildMetrics'] } = {}): Promise<BoardProjection> {
    this._options?.prepareReads?.();
    const nowMs = this.now();
    const [repositoryId, missions, operationLog, agentAvailability, runningSessions, activitySnapshots, operations, deliveryIdentity] = await Promise.all([
      this._git.loadRepositoryId(),
      this._missions.loadAllMissions(),
      this._operationLog.loadOperationLog(),
      this._agents.loadAgentAvailability(),
      this.runningSessions(),
      this.activitySnapshots(),
      this.openOperations(),
      this.readDeliveryIdentity(),
    ]);

    const sourceFacts = this._missions.getSourceFacts();
    // Failed history is unknown evidence too. Metrics separately report its
    // unavailable state; retention must not hide cards or break the board.
    const deliveries = new Map<MissionId, string>(
      (deliveryIdentity?.deliveries ?? []).map(delivery => [delivery.missionId, delivery.closedAt] as const),
    );
    const visibleMissions = filterCompletedMissions(
      missions,
      this._options?.completedMissionRetentionDays ?? 7,
      nowMs,
      deliveries,
    );
    const reviews = await this._reviews.loadReviews(visibleMissions.map((mission) => mission.id));

    // The authoritative answer to "what is being worked on right now?". It is
    // observed once per build so every card sees the same clock reading.
    const currentWorkByMission = projectExecutionActivity(activitySnapshots, {
      nowMs,
      ttlMs: this._options?.currentWorkTtlMs ?? ACTIVITY_OBSERVATION_TTL_MS,
      isProcessAlive: this._options?.isProcessAlive,
    });

    // Bounded recovery only. The published current-work fact above is the
    // board's authority for who is working; this process scan is consulted by
    // `agentIsWorking` solely for missions that recorded no fact at all.
    const sessionByMission: Map<MissionId, RunningAgentSession> = new Map(
      (runningSessions ?? []).map((session) => [session.missionId, session]),
    );

    const actions = await this.reviewActionFacts();
    // Build mission cards with operational facts
    const cards = await Promise.all(visibleMissions.map(async (mission) => {
      const owner = operations.find(operation => operation.repositoryId === mission.repositoryId && operation.missionId === mission.id) ?? null;
      return this.composeCard(
        mission,
        reviews.get(mission.id) ?? { review: null, approval: null },
        await this._gates.observeGate(mission, owner),
        currentWorkByMission.get(mission.id) ?? NO_CURRENT_WORK,
        runningSessions === null ? undefined : sessionByMission.get(mission.id) ?? null,
        owner,
        actions?.(mission.id),
        false,
      );
    }));

    // Build available actions from application policy
    const availableActions = this.deriveAvailableActions(cards);

    // Build metrics from event history (or use provided/default)
    const metrics = await this.historicalMetrics.build({ repositoryId, missions,
      agentAvailability: projectAgentAvailability(agentAvailability, nowMs), nowMs, deliveries,
      evidenceRevision: deliveryIdentity?.revision ?? null }, options.settleHistoricalAnalytics, options.rebuildHistoricalMetrics);

    const projection = buildBoardProjection(
      repositoryId,
      cards,
      availableActions,
      operationLog,
      metrics,
      sourceFacts,
    );
    const deliveryWindow = this.deliveryWindow(deliveryIdentity, nowMs);
    const board = alignDoneCohort(projection, deliveries, deliveryWindow);
    return projectReviewRecoveryBoard(this.observeExecution(board, operations), this._options?.reviewExecution);
  }

  /**
   * Project one mission's card without assembling the board around it.
   *
   * `px status <slug>` asks about a single mission, so it reads that mission,
   * its review facts and its gate — never `loadAllMissions()`, the operation
   * log, board metrics or the agent availability matrix, none of which appear
   * in a single mission's card. Interpretation stays in `projectMissionCard`,
   * shared with `build()`, so a focused status answer cannot drift away from
   * the board's own reading of the same mission.
   *
   * Current work is scoped to the mission. Running sessions remain repository-wide.
   */
  async buildMissionCard(missionId: MissionId, options: { freshReviewEntry?: boolean } = {}): Promise<MissionCard | null> {
    if (options.freshReviewEntry && this._options?.freshReviewCard) {
      return this._options.freshReviewCard(missionId);
    }
    return this.readMissionCard(missionId, options.freshReviewEntry);
  }

  private async readMissionCard(missionId: MissionId, freshReviewEntry: boolean | undefined): Promise<MissionCard | null> {
    this._options?.prepareReads?.();
    const mission = await this._missions.loadMission(missionId);
    if (mission === null) { return null; }

    const owner = await this._options?.workflowOperations?.latest(mission.id) ?? null;
    const [reviews, gateState, runningSessions, activitySnapshots, actions] = await Promise.all([
      this._reviews.loadReviews([mission.id]),
      this._gates.observeGate(mission, owner),
      this.runningSessions(),
      this.missionExecutionActivities(mission.id),
      this.reviewActionFacts(),
    ]);

    const work = projectExecutionActivity(activitySnapshots, {
      nowMs: this.now(),
      ttlMs: this._options?.currentWorkTtlMs ?? ACTIVITY_OBSERVATION_TTL_MS,
      isProcessAlive: this._options?.isProcessAlive,
    }).get(mission.id) ?? NO_CURRENT_WORK;

    const liveSession = missionRunningSession(runningSessions, mission.id);
    const card = await this.composeCard(
      mission,
      reviews.get(mission.id) ?? { review: null, approval: null },
      gateState,
      work,
      liveSession,
      owner,
      actions?.(mission.id),
      freshReviewEntry,
    );
    return projectReviewRecoveryCard(this.observeCardExecution(card, owner), this._options?.reviewExecution);
  }

  private observeCardExecution(card: MissionCard, owner: WorkflowOperation | null): MissionCard {
    const observed = this._options?.providerExecution
      ? projectProviderExecutionCard(card, readProviderExecution(this._options.providerExecution, { repositoryId: card.repositoryId, missionId: card.id }, owner?.id))
      : card;
    return projectWorkflowCard(observed, owner);
  }

  private observeExecution(board: BoardProjection, operations: readonly WorkflowOperation[]): BoardProjection {
    const observed = this._options?.providerExecution ? projectProviderExecution(board, this._options.providerExecution, operations) : board;
    return projectWorkflowBoard(observed, operations);
  }

  /**
   * One stored-record read per build. An unreadable history is unknown (null), never zero actions;
   * a Mission absent from a readable history has used none.
   */
  private async reviewActionFacts(): Promise<((id: MissionId) => ReviewActionFacts | null) | undefined> {
    const adapter = this._options?.reviewActions;
    if (!adapter) { return undefined; }
    try {
      return reviewActionFactsReader(await adapter.loadActions(), id => adapter.limitForMission(id));
    } catch { return () => null; }
  }

  private now(): number { return (this._options?.now ?? Date.now)(); }
  private openOperations() { return this._options?.workflowOperations?.latestByMission() ?? Promise.resolve([]); }
  private runningSessions() { return this._agents.loadRunningSessions?.() ?? Promise.resolve(null); }
  private activitySnapshots() { return this._options?.currentWork?.loadCurrentWork() ?? Promise.resolve([]); }
  private missionExecutionActivities(id: MissionId) { return this._options?.currentWork?.loadMissionCurrentWork(id) ?? Promise.resolve([]); }

  private deliveryWindow(identity: HistoricalDeliveryIdentity | null, nowMs: number) {
    if (!this._options?.metricsAdapter || !identity || identity.deliveries.length === 0) { return undefined; }
    return weeklyDecisionWindows(new Date(nowMs), localReportingTimeZone()).current;
  }

  private async readDeliveryIdentity(): Promise<HistoricalDeliveryIdentity | null> {
    const adapter = this._options?.metricsAdapter;
    if (!adapter) { return { deliveries: [], revision: 'no-metrics-adapter' }; }
    try {
      if (adapter.readDeliveryIdentity) { return await adapter.readDeliveryIdentity(); }
      const outcomes = await adapter.readOutcomes?.() ?? [];
      return {
        deliveries: outcomes.map(({ missionId, closedAt }) => ({ missionId, closedAt })),
        revision: 'legacy-metrics-adapter',
      };
    } catch {
      return null;
    }
  }

  /** The single place operational facts become a card, shared by both routes. */
  private async composeCard(
    mission: Mission,
    reviewFact: ReviewProjectionFact,
    latestGate: GateState,
    work: ObservedExecutionFacts,
    // `undefined` when the process scan itself could not run: that is
    // "liveness unknown", which must not collapse into the observed
    // "nothing running" that `null` means.
    liveSession: RunningAgentSession | null | undefined,
    owner: WorkflowOperation | null,
    reviewActions: ReviewActionFacts | null | undefined,
    freshReviewEntry = false,
  ): Promise<MissionCard> {
    const projectedMission = { ...mission, review: reviewFact.review };
    const contractStop = isClosedMission(mission) ? null
      : repairContractFailure(mission.checkpoints, mission.declaredGates, mission.successCriteria);
    const facts: MissionOperationalFacts = {
      latestGate,
      reviewApproval: reviewFact.approval,
      currentWork: work.currentWork,
      activityOperationId: work.operationId,
      liveSession,
      blockingReason: contractStop ?? reviewFact.publicationError ?? work.blockingReason ?? reviewFact.unreadable ?? null,
      blockerRequiresOperator: contractStop !== null,
      flags: [],
      ...this.approvalFacts(projectedMission),
      ownedAction: actionInProgress(owner, work, liveSession),
      reviewActions,
    };
    const policySelection = await previewMissionPolicy(this._options?.policyPreview, projectedMission);
    const reviewEntryBlock = facts.ownedAction || contractStop ? null : reviewActionHistoryBlock(projectedMission, reviewActions)
      ?? await this._options?.reviewEntryBlock?.(projectedMission, freshReviewEntry, owner);
    return { ...projectMissionCard(projectedMission, { ...facts, policySelection }), reviewEntryBlock, missionVersion: this._options?.missionVersion?.(mission) };
  }

  private approvalFacts(mission: Mission): Pick<MissionOperationalFacts, 'approvalCoverage' | 'approvalRepairReady'> {
    if (isClosedMission(mission)) { return { approvalCoverage: null, approvalRepairReady: false }; }
    const identity = this._options?.changeIdentityForMission?.(mission.id) ?? this._options?.changeIdentity;
    const approvalCoverage = identity ? missionApprovalCoverage(mission.review, identity) : recordedApprovalCoverage(mission.review);
    if (approvalCoverage?.kind !== 'stale' || mission.status !== 'active') { return { approvalCoverage, approvalRepairReady: false }; }
    const worktree = this._options?.missionWorktree?.(mission.id);
    const approvalRepairReady = worktree
      ? completedApprovalRepair(mission, worktree, approvalCoverage.landedRevision, identity?.sameReviewedChange?.bind(identity)) !== null
      : false;
    return { approvalCoverage, approvalRepairReady };
  }

  /** Derive available actions from mission cards' command availability. */
  private deriveAvailableActions(cards: readonly MissionCard[]): readonly CommandAvailability[] {
    // Aggregate command availability across all missions
    const commandMap = new Map<string, { enabled: boolean; reason: string | null; count: number }>();
    for (const card of cards) {
      for (const cmd of card.commands) {
        const existing = commandMap.get(cmd.command);
        if (!existing) {
          commandMap.set(cmd.command, { enabled: cmd.enabled, reason: cmd.reason, count: 1 });
        } else {
          existing.count += 1;
          if (cmd.enabled) { existing.enabled = true; existing.reason = null; }
        }
      }
    }
    return [...commandMap.entries()].map(([command, info]) => ({
      command: command as CommandAvailability['command'],
      enabled: info.enabled,
      reason: info.reason,
    }));
  }

}

// ---------------------------------------------------------------------------
// Rebuildability — detect when Git facts differ from cached projection
// ---------------------------------------------------------------------------

/**
 * Check if a cached projection needs rebuilding by comparing Git HEAD.
 * Returns fresh when Git HEAD matches the cached projection's HEAD,
 * stale when Git HEAD has advanced, or unavailable when Git is not accessible.
 */
export function checkProjectionStaleness(
  cachedHead: string | null,
  currentHead: string,
): SourceFact<string> {
  if (!cachedHead) {
    return { source: 'git', status: 'stale', value: currentHead };
  }
  if (cachedHead === currentHead) {
    return { source: 'git', status: 'fresh', value: currentHead };
  }
  return { source: 'git', status: 'stale', value: currentHead };
}
