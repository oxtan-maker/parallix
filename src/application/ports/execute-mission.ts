import type { MissionTransitionStore } from '../domain-ports.js';
import type { AgentLaunchPhase } from '../recording/execution-activity-recorder.js';
import type { GateFailureReason } from '../rebound-kernel.js';

/**
 * Mechanism ports for the execute (`px active`) workflow.
 *
 * Each port is named for the external mechanism it stands in front of — a
 * workspace, an agent process, the Mission authority, a statistics writer, a
 * review preparation/review pipeline — rather than for a phase of the legacy command. The
 * ordering between them, the partial-failure policy, and the cancellation
 * boundaries are owned by `ExecuteMissionService`, never by an adapter
 * (ADR 0051: adapters do not choose lifecycle transitions or policy).
 *
 * Every value crossing these interfaces is a plain, serializable-shaped record.
 * No filesystem handle, Git runner, child process, or SQLite driver type is
 * named here.
 */

/** How a slug resolved to a task file inside the mission worktree. */
export interface TaskFileResolution {
  readonly ok: boolean;
  readonly taskFile?: string;
}

/**
 * The mission workspace: preflight, worktree and task-file resolution, the
 * post-agent commit-safety harness, and Backlog status reads.
 *
 * Implementations own the Git and filesystem effects; the use case only
 * consumes their verdicts.
 */
export interface MissionWorkspacePort {
  /** `false` when execute preflight refuses the slug. */
  preflight(_slug: string): Promise<boolean>;
  /** The dedicated execute worktree, or `null` when the mission has none. */
  resolveWorktree(_slug: string): Promise<string | null>;
  /** Current commit in a clean worktree, or `null` when it cannot be finalized. */
  finalizedRevision(_worktree: string): string | null;
  /** Whether the two revisions carry the same reviewed change. */
  sameReviewedChange(_worktree: string, _from: string, _to: string, _targetBranch: string, _sourceBranch?: string): boolean;
  resolveTaskFile(_slug: string, _worktree: string): Promise<TaskFileResolution>;
  /** Backlog lane recorded for the task file, or `null` when unreadable. */
  readTaskStatus(_taskFile: string): Promise<string | null>;
  /**
   * Commit whatever the agent left behind. Throws when the worktree holds
   * unresolved conflicts or the fallback commit fails; the use case treats that
   * throw as an execution failure of the launch.
   */
  enforceCommitSafety(_request: { readonly slug: string; readonly worktree: string }): Promise<void>;
}

/**
 * Everything needed to start one agent process, resolved before the launch and
 * carried by the use case as an explicit value.
 */
export interface AgentLaunchPlan {
  readonly prompt: string;
  /** Selected before provider startup; fallbacks are reported by `onAgentChanged`. */
  readonly agent?: string | null;
  /**
   * Agent configuration (eligibility, steps, weights, operator blocklist
   * overlay) resolved by the adapter. Opaque to the application layer: it is
   * handed straight back to `launch`.
   */
  readonly agentConfig: unknown;
}

export interface AgentLaunchRequest {
  readonly slug: string;
  readonly worktree: string;
  readonly plan: AgentLaunchPlan;
  readonly taskResolution: TaskFileResolution;
  /** Selected implementer family, with normal blocked-agent recovery; `null` lets selection choose. */
  readonly preselectedAgent: string | null;
  /**
   * The dispatching host does not keep its process alive for this operation
   * (board fire-and-forget dispatch, CP-4): the launched child must be
   * unref'd so the host can exit on q/Ctrl+C while the action runs on.
   */
  readonly detached?: boolean;
  readonly pinnedAgent?: boolean;
  readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
  /**
   * Called once per family the launcher actually starts, including every
   * automatic failover after a usage block.
   *
   * The adapter reports the mechanism fact; the use case decides what it means
   * for the board. This is how a `claude` → `qwen` failover stays one mission's
   * current work instead of becoming a lifecycle event or a new run entity.
   */
  readonly onAgentChanged?: (_agent: string, _model?: string | null) => Promise<void>;

}

/**
 * The raw facts about one agent run. The application layer turns these into
 * operator messages and lifecycle decisions; the adapter never does.
 */
export interface AgentLaunchOutcome {
  /** The family that actually ran — may differ from the preselection after a limit-hit fallback. */
  readonly agent: string;
  readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
  readonly mappedPrimary?: import('../../domain/agents.js').AgentRoute;
  /** The launch already moved the task to `active` and deferred its rebase. */
  readonly rebaseDeferred: boolean;
  /**
   * The launcher reported an error. Carried separately from `errorMessage`
   * because a launcher error is a fact about the run, not about its text — an
   * error whose message is empty still failed the launch.
   */
  readonly errored: boolean;
  /** Launcher error text, or `null` when the process started. */
  readonly errorMessage: string | null;
  /** Process exit status when the launcher reported one. */
  readonly exitStatus: number | null;
  /**
   * Adapter-owned run detail (timings, transcript handles). Returned verbatim
   * to `ExecuteTelemetryPort`; the application layer never inspects it.
   */
  readonly detail: unknown;
}

/** The agent process mechanism: configuration, prompt delivery, and launch. */
export interface AgentExecutionPort {
  /** Eligibility and configured override policy for retaining an activated owner; no provider probe. */
  eligible(_agent: string): Promise<boolean>;
  /** Cheap configured selection: no prompt, health probe, preflight or provider start. */
  select?(_slug: string): Promise<string | null>;
  /** Resolve the agent configuration and the execute prompt for this worktree. */
  prepare(_request: { readonly slug: string; readonly worktree: string }): Promise<AgentLaunchPlan>;
  launch(_request: AgentLaunchRequest): Promise<AgentLaunchOutcome>;
}

export interface ExecuteTelemetryRecord {
  readonly slug: string;
  readonly worktree: string;
  readonly agent: string;
  readonly launch: AgentLaunchOutcome;
}

/**
 * Execute statistics and stage telemetry.
 *
 * Explicitly best-effort: the use case swallows failures here so a telemetry
 * outage cannot turn a completed launch into a failed one.
 */
export interface ExecuteTelemetryPort {
  recordLaunchTelemetry(_record: ExecuteTelemetryRecord): Promise<void>;
}

/** Result of checking whether every planned checkpoint has durable evidence. */
export interface CheckpointValidationVerdict {
  readonly source?: 'recorded' | 'historical';
  readonly failureReason?: import('../../domain/failure-reason.js').FailureReason;
  readonly ok: boolean;
  readonly error?: string;
  readonly humanOnlyContractBlocker?: import('../../domain/rebound-policy.js').InvalidContractBlocker;
  readonly missingCheckpoints?: readonly string[];
  readonly nextCheckpoint?: string;
  readonly declaredCheckpoints?: readonly string[];
}


/** Mechanism request for the pre-review preparation checkpoint evidence check. */
export interface CheckpointValidationRequest {
  readonly slug: string;
  readonly worktree: string;
  readonly log?: (_message: string) => void;
  readonly error?: (_message: string) => void;
}

/**
 * The checkpoint-evidence mechanism. The use case decides whether a failed
 * verdict can be repaired and whether review preparation may proceed.
 */
export interface CheckpointValidationPort {
  validateBeforeReviewPreparation(_request: CheckpointValidationRequest): Promise<CheckpointValidationVerdict>;
}

/** A review preparation attempt and its mechanism facts. */
export interface ReviewPreparationRunRequest {
  readonly slug: string;
  readonly worktree: string;
  readonly agent: string;
  readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
  readonly lastImplementerRoute?: import('../../domain/agents.js').AgentRoute | null;
  readonly mappedPrimary?: import('../../domain/agents.js').AgentRoute;
  readonly pinnedAgent?: boolean;
  /** Retry after a repair without creating a second workflow authority. */
  readonly force?: boolean;
  /** A direct operator invocation reconciles a moved checkout under an open round (TASK-2888). */
  readonly operatorInvocation?: boolean;
}

export interface ReviewPreparationRunResult {
  readonly implementerLaunch?: {
    readonly agent: string;
    readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
    readonly mappedPrimary?: import('../../domain/agents.js').AgentRoute;
  };
  readonly failureReason?: import('../../domain/failure-reason.js').FailureReason;
  readonly recoveryAttempted?: boolean;
  readonly recoveryFailure?: import('../../domain/rebound-policy.js').ReboundReason;
  readonly ok: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly gateFailure?: GateFailureReason;
  readonly gateOutput?: { readonly stdout?: string; readonly stderr?: string };
  /** True only while gatekeeper pushback remains unresolved and blocks review. */
  readonly gatekeeperPushedBack?: boolean;
}

/**
 * ReviewPreparation and its one-shot hygiene repair are adapter mechanisms. The service
 * owns attempts, classification, rebound sequencing, and the terminal policy.
 */
export interface ReviewPreparationExecutionPort {
  run(_request: ReviewPreparationRunRequest): Promise<ReviewPreparationRunResult>;
  repairHygiene(_request: {
    readonly slug: string;
    readonly worktree: string;
    readonly taskFile: string | null;
    readonly error: string;
    readonly failureReason?: import('../../domain/failure-reason.js').FailureReason;
    readonly log: (_message: string) => void;
    readonly outputError: (_message: string) => void;
  }): Promise<{ readonly repaired: boolean; readonly blocker?: string }>;

}

/** Mechanism request for running autonomous review on a prepared or recorded round. */
export interface AutonomousReviewRequest {
  readonly slug: string;
  readonly worktree: string;
  readonly implementer: string;
  readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
  readonly lastImplementerRoute?: import('../../domain/agents.js').AgentRoute | null;
  readonly mappedPrimary?: import('../../domain/agents.js').AgentRoute;
  readonly isContinue?: boolean;
  /** Explicit reviewer family; absent means automatic selection. */
  readonly reviewer?: string;
  readonly onAgentLaunched?: (_agent: string, _phase: AgentLaunchPhase, _model?: string | null) => Promise<void>;
  readonly onAutonomousStop?: (_reason: string) => Promise<void>;
}

/** The autonomous-review mechanism has completed its own loop. */
export interface AutonomousReviewPort {
  start(_request: AutonomousReviewRequest): Promise<void>;
}

/** Launches a bounded repair bounce; classification and retry policy stay in the use case. */
export interface ExecuteRepairLaunchPort {
  launch(_request: {
    readonly slug: string;
    readonly worktree: string;
    readonly agent: string;
    readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
    readonly pinnedAgent?: boolean;
    readonly prompt: string;
    readonly sessionPolicy?: import('../../domain/session.js').SessionLaunchPolicy;
    readonly onAgentChanged?: (_agent: string, _model?: string | null) => Promise<void>;
  }): Promise<import('./agent-launch-result.js').AgentLaunchResult | null | undefined>;
  available(_agent: string, _worktree?: string): { readonly supported: boolean; readonly detail?: string; readonly reason?: string };
  readHead(_worktree: string): string | null;
}

/** Presentation is a mechanism: workflow decisions never write directly to the CLI. */
export interface ExecuteOperatorOutputPort {
  log(_message: string): void;
  error(_message: string): void;
  command(_command: string): string;
  formatSlug(_slug: string): string;
  formatAgent(_agent: string): string;
}

/**
 * The complete mechanism set `ExecuteMissionService` sequences.
 *
 * `missionTransitions` is the checked Mission authority itself rather than a
 * bespoke lifecycle port: the use case drives it through
 * `MissionLifecycleService`, so every execute-path status change is a checked
 * read-revision write and no adapter can choose a transition.
 */
export interface ExecuteMissionPorts {
  readonly workspace: MissionWorkspacePort;
  readonly agentExecution: AgentExecutionPort;
  readonly missionTransitions: MissionTransitionStore;
  readonly telemetry: ExecuteTelemetryPort;
  readonly checkpointValidation: CheckpointValidationPort;
  readonly reviewPreparationExecution: ReviewPreparationExecutionPort;
  readonly autonomousReview: AutonomousReviewPort;
  readonly repairLaunch: ExecuteRepairLaunchPort;
  readonly output: ExecuteOperatorOutputPort;
}
