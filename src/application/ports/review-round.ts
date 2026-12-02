import { recognizedFailureReason } from '../../domain/failure-reason.js';
import type { OperatorReviewSource, ReviewDisposition, ReviewFinding, ReviewItemDisposition } from '../../domain/review.js';
/**
 * Mechanism ports for the application-owned autonomous review loop.
 *
 * Each port reports facts about one external mechanism — review persistence,
 * the Backlog task mirror, the review provider, reviewer routing, agent
 * launches, review artifacts, and the pre-review Git/gate checks. None of them
 * decides what happens next: `src/application/review-loop/` interprets the
 * facts and sequences every effect.
 */
import type { ReviewPhase } from '../../domain/review-phase-policy.js';
import type { ReviewStateData } from './review-persistence.js';
import type { MissionVersion } from '../domain-ports.js';
import type { ReviewLoopEvent } from './review-loop-output.js';
import type { ReviewerAvailabilityProbe, ReviewerPolicy } from '../../domain/reviewer-policy.js';
import type { PullRequestReference, Review } from '../../domain/review.js';
import type { ApprovalCoverage } from '../../domain/approval-coverage.js';
import type { ChangeIdentityPort } from '../approval-coverage.js';
import type { ApprovalRevocationPort } from './approval-revocation.js';
import type { GateFailureReason, HookFailureReason, ReboundReason } from '../rebound-kernel.js';
import type { MissionStore } from '../domain-ports.js';
import type { MissionLifecycleService } from '../mission-lifecycle-service.js';
import type { SessionLaunchPolicy } from '../../domain/session.js';
import type { AgentLaunchResult } from './agent-launch-result.js';
import type { ReviewOperatorResumeAssessment } from '../review-recovery.js';
import type { LiveMissionExecutionContext } from './mission-execution-context.js';
import type { PolicyActionPort, ReviewStartFacts } from './verification-policy.js';
import type { ReviewActionHistoryPort } from './review-action-history.js';
export type { ReviewStartFacts } from './verification-policy.js';

/* ------------------------------------------------------------------ *
 * Entry
 * ------------------------------------------------------------------ */

export interface PersistedReviewRound {
  readonly round: number;
}

/** One `px review` request, as parsed by the CLI adapter. */
export interface StartReviewRound {
  readonly slug: string;
  readonly implementer?: string;
  readonly reviewer?: string;
  readonly focus: string;
  readonly actionLimit: number;
  readonly dryRun: boolean;
  readonly reset: boolean;
  readonly isContinue: boolean;
  readonly verbose: boolean;
  readonly pollTimeoutSeconds: number | null;
  readonly missionPath?: string;
  readonly executionContext: LiveMissionExecutionContext;
  /** Existing workflow-admission fact: true only for a direct operator invocation. */
  readonly operatorInvocation?: boolean;
  /** Operator identity attributed to a direct review request. */
  readonly operatorActor?: string;
}

/** Entry facts and effects `ReviewRoundUseCase` needs before the loop runs. */
export interface ReviewRoundEntryPort {
  /** Bound only by composition for a direct operator invocation. */
  readonly operatorResume?: ReviewOperatorResumePort;
  loadRound(_slug: string): Promise<PersistedReviewRound | null>;
  loadMission(_slug: string): Promise<{ readonly kind: 'found' | 'missing' } | { readonly kind: 'unavailable'; readonly reason: string }>;
  clearHumanIntervention(_slug: string, _recoveryConfirmed: boolean): Promise<void>;
  invalidateResolvedBlocker(_slug: string): Promise<void>;
  missingReviewAggregate(_slug: string): void;
  missionUnavailable(_slug: string, _reason: string): void;
  reviewRecoveryRefused(_slug: string, _reason: string): void;
  /** Bind the review mechanisms for this request; the application runs the loop. */
  mechanisms(_request: StartReviewRound): Promise<ReviewLoopPorts> | ReviewLoopPorts;
}

/* ------------------------------------------------------------------ *
 * Review state
 * ------------------------------------------------------------------ */

/** The persisted review round the loop advances (the adapter's ReviewState). */
export interface ReviewLoopState extends ReviewStateData {
  readonly slug: string;
  round: number;
  startedAt: string;
  phase: ReviewPhase;
  disposition: string | null;
  metadata: Record<string, unknown>;
  pullRequest: PullRequestReference | null;
  transitionTo(_phase: ReviewPhase): unknown;
  advanceRound(): unknown;
}

/** Review-round persistence for one Mission. */
export type ReviewObservationRecordResult = 'recorded' | 'ignored';

export interface ReviewStatePort {
  read(): Promise<ReviewLoopState | null>;
  verdictBlock?(): Promise<import('../review-verdict-readiness.js').VerdictBlock | null>;
  /** Persist an already-decided state. A guarded write returns its committed version. */
  persist(_state: ReviewLoopState, _expectedVersion?: MissionVersion): Promise<MissionVersion | void>;
  /** Record or replay approval evidence. Replan when the recovered evidence still owes a reviewer. */
  recordApproval(_state: ReviewLoopState, _observation?: ProviderApproval): Promise<ReviewObservationRecordResult | 'replan'>;
  recordRequestedChanges(_state: ReviewLoopState, _observation: ProviderReviewChanges): Promise<ReviewObservationRecordResult>;
  /** Settle a recorded exact-revision rejection after the other reviewer exhausted artifact recovery. */
  settleReviewerRejection?(_state: ReviewLoopState, _revision: string): Promise<readonly ReviewFinding[] | null>;
  recordResolution(_state: ReviewLoopState, _observation: ProviderResolution): Promise<void>;
  /** Discard the persisted state; true when a reset was committed. */
  reset(): Promise<boolean>;
  /** A fresh in-memory round (not yet persisted). */
  create(_identity: { reviewer?: string; implementer?: string }): ReviewLoopState;
  /** The persisted round as a mutable state value. */
  resume(_persisted: ReviewLoopState): ReviewLoopState;
  /** Persist reviewer setup for a submitted round; false after a diagnostic. */
  openRound(_state: ReviewLoopState): Promise<boolean>;
  /** Record the reviewer identities, availability and required approval count decided for this round. */
  recordReviewerPolicy(_state: ReviewLoopState, _policy: ReviewerPolicy): Promise<void>;
  /** Approval progress of the exact revision under the recorded policy; null when none is recorded. */
  reviewerProgress(_state: ReviewLoopState, _revision: string): Promise<ReviewerProgress | null>;
  /** Replace a reviewer that cannot run (or that the launcher rerouted), or degrade honestly; null when neither is possible. */
  replaceReviewer(_state: ReviewLoopState, _revision: string, _failed: string, _reason: string, _probe: ReviewerAvailabilityProbe, _rerouted?: string): Promise<ReviewerPolicy | null>;
}

export interface ReviewerProgress {
  readonly policy: ReviewerPolicy;
  /** Selected reviewers that still owe an approval on the revision, in launch order. */
  readonly outstanding: readonly string[];
  /** Distinct reviewers with a valid approval recorded for the revision. */
  readonly approved: readonly string[];
  readonly met: boolean;
  /** The round already carries a decision (for example an operator-directed approval); no reviewer is owed. */
  readonly decided: boolean;
  /** A valid negative verdict exists for the revision. */
  readonly negative: boolean;
}

/* ------------------------------------------------------------------ *
 * Backlog task mirror
 * ------------------------------------------------------------------ */

export type TaskFileFacts = { ok: boolean; taskFile?: string; matches: string[]; reason?: string };

/** The Backlog task file mirror of the Mission lane. */
export interface ReviewTaskMirrorPort {
  readonly task: TaskFileFacts;
  /** The task's recorded implementer, when a task file exists. */
  implementer(): string | null;
  status(): string | null;
  /** Report an unresolved task file to the operator. */
  reportUnresolved(): void;
  mirror(_lane: 'active' | 'review', _implementer?: string): Promise<void>;
  /** Mirror the approved virtual state onto the task. */
  mirrorApproved(): Promise<void>;
  /** Record a fallback implementer as assignee; false when it could not. */
  assign(_implementer: string): boolean;
}

/* ------------------------------------------------------------------ *
 * ReviewPreparation
 * ------------------------------------------------------------------ */

/** What the review preparation mechanism observed. */
export interface ReviewPreparationFacts {
  readonly ok?: boolean;
  /** True only while gatekeeper pushback remains unresolved and blocks review. */
  readonly gatekeeperPushedBack?: boolean;
  readonly reason?: string;
  readonly recoveryAttempted?: boolean;
  readonly error?: unknown;
}

export interface ReviewReviewPreparationPort {
  reviewPreparation(_implementer: string): Promise<ReviewPreparationFacts | null | undefined>;
}

/* ------------------------------------------------------------------ *
 * Review provider
 * ------------------------------------------------------------------ */

/** Sentinel for a provider poll that saw nothing before its deadline. */
export const POLL_TIMEOUT = Object.freeze({ __isPollTimeout: true });

/**
 * Identify the poll-timeout sentinel by identity or by its brand: a module graph
 * may evaluate this file more than once, yielding equal but distinct sentinels.
 */
export function isPollTimeout(result: unknown): boolean {
  if (result === POLL_TIMEOUT) { return true; }
  return typeof result === 'object'
    && result !== null
    && (result as { __isPollTimeout?: unknown }).__isPollTimeout === true;
}

export type ProviderPoll = string | null | typeof POLL_TIMEOUT;

export interface ProviderPollRequest {
  readonly label: string;
  /** A short skip-check probe rather than the full outcome wait. */
  readonly quick?: boolean;
  readonly retryCount?: number;
}

export interface ProviderApproval {
  readonly disposition: 'APPROVED';
  readonly revision: string | null;
  readonly decidedAt: string;
  readonly comment: string | null;
  readonly actor?: string | null;
  readonly provenance?: ProviderReviewProvenance;
}

export type ProviderReviewObservation = ProviderApproval | ProviderReviewChanges;

/** Durable identity embedded in a workflow-published provider review. */
export interface ProviderReviewProvenance {
  readonly slug: string;
  readonly round: number;
  readonly actor: string;
  readonly revision: string;
}

export interface ProviderReviewChanges {
  readonly source?: OperatorReviewSource;
  readonly disposition: Exclude<ReviewDisposition, 'APPROVED' | 'CHANGES_MADE'>;
  readonly findings: readonly ReviewFinding[];
  readonly comment: string;
  readonly revision: string | null;
  readonly decidedAt: string;
  readonly actor?: string | null;
  readonly provenance?: ProviderReviewProvenance;
}

export interface ProviderResolution {
  readonly disposition: 'CHANGES_MADE' | 'PUSHBACK_ALL';
  readonly itemDispositions: readonly ReviewItemDisposition[];
  readonly evidence: string;
  readonly respondedAt: string;
}

/** The configured external review provider; null when the provider is disabled. */
export interface ReviewProviderPort {
  dismissApproval(_approvedRevision: string, _reason: string): Promise<void>;
  /** Probe, and bootstrap once when unreachable; false after the diagnostic. */
  ensureReachable(): Promise<boolean>;
  /** The open review pull request for the mission branch, if one exists. */
  openPullRequest(): PullRequestReference | null;
  readRequestedChanges(_reviewer: string, _sinceIso: string): Promise<ProviderReviewChanges | null>;
  readResolution(_implementer: string, _sinceIso: string): Promise<ProviderResolution | null>;
  latestReview(_reviewer: string, _sinceIso: string): Promise<string | ProviderReviewObservation | null>;
  pollReview(_reviewer: string, _sinceIso: string, _request: ProviderPollRequest): Promise<ProviderPoll | ProviderReviewObservation>;
  pollDisposition(_implementer: string, _sinceIso: string, _request: ProviderPollRequest): Promise<ProviderPoll>;
  /** Push the mission branch to the review remote; null without push credentials. */
  publishRevision(): { ok: boolean; detail: string; status: number | null } | null;
}

/** An operator correction reconciled from the provider before an agent launch. */
export interface HumanReviewFeedback {
  readonly source: string;
  readonly author: string;
  readonly state: 'current' | 'dismissed';
  readonly disposition: 'REQUEST_CHANGES' | null;
  /** A dismissed approval is the only dismissed provider decision that blocks continuation. */
  readonly approval: boolean;
  readonly reason: string;
  readonly findings: readonly { id: string; summary: string }[];
  /** Provider records combined into this correction, retained for consumption after its decision commits. */
  readonly records?: readonly { readonly source: string; readonly author: string; readonly reason: string }[];
}

/**
 * Provider feedback is an input fact, not a workflow decision.  The loop
 * consumes it before choosing a reviewer or implementer action.
 */
export interface HumanFeedbackPort {
  /** With a revision, require a provider read and return feedback for that exact revision. */
  reconcile(_state: ReviewLoopState, _revision?: string): Promise<HumanReviewFeedback | null>;
  /** Consume only after the authoritative request-changes decision and lane transition succeed. */
  acknowledge(_state: ReviewLoopState, _feedback: HumanReviewFeedback): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * Reviewer routing and agent launches
 * ------------------------------------------------------------------ */

export interface LauncherStatus { supported: boolean; detail: string }

/** Which configured families can review right now. */
export interface ReviewerRoutingPort {
  eligibleFamilies(): string[];
  launcherStatus(_agent: string): LauncherStatus;
  /** Authoritative runtime/config block, separate from launcher health or capacity. */
  isBlocked?(_agent: string): Promise<boolean>;
  /** The configured selector's nominee outside `excluded`; throws when none. */
  nominate(_excluded: ReadonlySet<string>): string;
  /** The runtime matrix, one line per route, for a no-route diagnostic. */
  runtimeMatrix(): string[];
}

export type ReviewRole = 'reviewer' | 'implementer';

/** The facts a reviewer or act-on-review prompt is rendered from. */
export interface ReviewPromptFacts {
  readonly reviewer: string;
  readonly implementer: string;
  readonly attempt: number;
  readonly reviewBaseline: string | undefined;
  readonly integrationRepair: string;
  readonly preReviewRepair?: string;
  readonly reviewOutcome?: unknown;
  readonly humanFeedback?: string;
  /** Joined automated failure evidence for the one current-round repair. */
  readonly jointRepair?: string;
}

export interface ReviewAgentLaunch {
  readonly role: ReviewRole;
  readonly agent: string;
  readonly exclude: readonly (string | undefined)[];
  /** Native conversation policy for this invocation. */
  readonly sessionPolicy?: SessionLaunchPolicy;
  /** This family already owns a parallel policy slot; capacity waits instead of rerouting it. */
  readonly pinnedAgent?: boolean;
  /** Observational callback after the native run and durable run ID exist. */
  readonly onStarted?: (_event: { readonly agent: string; readonly runId: string | null }) => Promise<void> | void;
  /** The role prompt; absent for a bare repair launch that carries only `recovery`. */
  readonly prompt?: ReviewPromptFacts;
  /** Recovery instructions appended to the role prompt by a rebound. */
  readonly recovery?: { prompt: (_actualAgent: string) => unknown; sessionPolicy?: import('../../domain/session.js').SessionLaunchPolicy };
}

export interface ReviewAgentPort {
  /** Launch a role; throws when the launcher cannot start it. */
  launch(_launch: ReviewAgentLaunch): Promise<AgentLaunchResult | null | undefined>;
  /** The full prompt a dry run prints for a role. */
  dryRunPrompt(_role: ReviewRole, _facts: ReviewPromptFacts): string;
  /** Best-effort stage telemetry for a completed launch. */
  recordStage(_role: ReviewRole, _state: ReviewLoopState, _identity: { reviewer?: string; implementer?: string }, _launch: AgentLaunchResult | null | undefined): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * Review artifacts
 * ------------------------------------------------------------------ */

export interface ReviewerArtifactFacts {
  readonly failureReason?: import('../../domain/failure-reason.js').FailureReason;
  readonly consumed: boolean;
  readonly ok?: boolean;
  readonly diagnostic?: string | null;
  readonly reviewState?: string | null;
  readonly reviewFindings?: { id: string; summary: string }[];
}

export interface ImplementerArtifactFacts {
  readonly failureReason?: import('../../domain/failure-reason.js').FailureReason;
  readonly consumed: boolean;
  readonly ok?: boolean;
  readonly diagnostic?: string | null;
  readonly disposition?: string | null;
  readonly changedRevision?: boolean;
}

/** Workflow output written by the reviewer and implementer for this round. */
export interface ReviewArtifactPort {
  consumeReviewer(_reviewer: string, _state?: ReviewLoopState, _launch?: AgentLaunchResult | null): Promise<ReviewerArtifactFacts>;
  consumeImplementer(_implementer: string, _state?: ReviewLoopState): Promise<ImplementerArtifactFacts>;
}

/** A downstream publication/storage rejection is an explicit producer fact. */
export function isArtifactInfraFailure(reason: unknown): boolean {
  return recognizedFailureReason(reason)?.code === 'infrastructure';
}

/* ------------------------------------------------------------------ *
 * Pre-review checks
 * ------------------------------------------------------------------ */

export type PreReviewRebaseFacts =
  | { readonly ok: true }
  | {
    readonly ok: false;
    /** The push-time verification gate rejected the rebase. */
    readonly gate?: { readonly area: string; readonly exitCode: number | null; readonly command: string; readonly operation: string; readonly reason: GateFailureReason };
    /** A Git hook rejected the rebase or its safety commit. */
    readonly hook?: HookFailureReason;
    /** Diagnostic and reason when this rebase re-runs a repair's verification. */
    readonly diagnostic: string;
    readonly verifyReason?: ReboundReason;
  };

export type PreReviewGateFacts =
  | { readonly ok: true; readonly command?: string }
  | { readonly ok: false; readonly area: string; readonly exitCode: number | null; readonly diagnostic: string; readonly reason: GateFailureReason };

/** The mission worktree's pre-review Git and verification mechanisms. */
export interface PreReviewPort {
  rebase(): Promise<PreReviewRebaseFacts>;
  runGate(): Promise<PreReviewGateFacts>;
  /** The primary-branch revision the reviewer compares against. */
  reviewBaseline(): string | undefined;
  head(): string | null;
  approvalCoverage?(_review: Review): ApprovalCoverage | null;
  readonly sameReviewedChange?: ChangeIdentityPort['sameReviewedChange'];
}

export interface ReviewStartObservationPort {
  observe(_facts: ReviewStartFacts): Promise<void>;
}

/* ------------------------------------------------------------------ *
 * Operator output, current work, and the controller fence
 * ------------------------------------------------------------------ */

export interface ReviewLoopOutput {
  emit(_event: ReviewLoopEvent): void;
  log(_message: string): void;
  error(_message: string): void;
  exit(_code: number): void;
  onAgentLaunched?(_agent: string, _phase: 'review' | 'review-response', _model?: string | null): Promise<void> | void;
  onAutonomousStop?(_reason: string): Promise<void> | void;
}

/** A process-local single-controller fence for one mission worktree. */
export interface ReviewControllerLock {
  tryAcquire(): boolean;
  release(): void;
}

/* ------------------------------------------------------------------ *
 * The bound mechanism set
 * ------------------------------------------------------------------ */

export interface ReviewLoopPorts {
  readonly retainedRepair?: RetainedRepairPort;
  readonly branch: string;
  /** The mission worktree, quoted in repair prompts. */
  readonly worktree: string;
  /** Provider poll cadence, reported in verbose output. */
  readonly polling: { readonly intervalMs: number; readonly timeoutMs: number };
  readonly state: ReviewStatePort;
  readonly task: ReviewTaskMirrorPort;
  readonly reviewPreparation: ReviewReviewPreparationPort | null;
  readonly provider: ReviewProviderPort | null;
  readonly humanFeedback: HumanFeedbackPort;
  /** Null when no mission authority is bound; a direct review then stops and remains retryable. */
  readonly approvalRevocation?: ApprovalRevocationPort | null;
  readonly routing: ReviewerRoutingPort;
  readonly agents: ReviewAgentPort;
  readonly artifacts: ReviewArtifactPort;
  readonly preReview: PreReviewPort;
  /** Absent only when policy services cannot be composed. */
  readonly reviewStarts?: ReviewStartObservationPort;
  /** Policy choices and independent tests evidence for the review loop's fixed-sequence fallback. */
  readonly policyActions?: PolicyActionPort;
  /** Durable lifetime counter, independent of verification-policy evaluation. */
  readonly actionHistory: ReviewActionHistoryPort;
  readonly output: ReviewLoopOutput;
  readonly lock: ReviewControllerLock;
  readonly classification?: import('./review-classification.js').ReviewClassificationPorts;
  readonly missionStore: MissionStore | null;
  readonly lifecycle: Pick<MissionLifecycleService, 'transition'> | null;
}

/** One autonomous review run, with the loop's tuning knobs. */
export interface ReviewLoopRequest {
  readonly slug: string;
  readonly implementer?: string;
  readonly reviewer?: string;
  readonly focus?: string;
  readonly actionLimit?: number;
  readonly effectiveActionLimit?: number;
  /** The round an explicit operator command owns, or null once its retained-check recovery is complete. */
  readonly operatorOverrideRound?: number | null;
  /** The stopped round whose recovery actions must not consume the fresh-round reserve. */
  readonly operatorAllowanceRecoveryRound?: number;
  readonly operatorAllowanceReserved?: boolean;
  readonly reboundsPerRound?: number;
  readonly dryRun?: boolean;
  readonly reset?: boolean;
  readonly isContinue?: boolean;
  /** The caller already ran the review preparation transition (e.g. `px active` repair). */
  readonly skipReviewPreparation?: boolean;
  readonly verbose?: boolean;
  /** Existing workflow-admission fact: true only for a direct operator invocation. */
  readonly operatorInvocation?: boolean;
  /** Operator identity attributed to a direct review request. */
  readonly operatorActor?: string;
}

/** Retained diagnostics and exact execution for an unfinished gate repair. */
export interface RetainedRepairPort {
  read(_command: string, _failureEvidenceId?: string): Promise<{ evidence: import('../recovery-evidence-types.js').RecoveryEvidenceRef; stdout: string; stderr: string }>;
  verify(_command: string, _cwd: string): Promise<import('../rebound-kernel.js').VerifyResult>;
  readonly checkpoints: import('./repair-checkpoint.js').RepairCheckpointPort;
}

/** Explicit operator acknowledgment; supplies no repair or review evidence. */
export interface ReviewOperatorResumePort {
  assess(_slug: string): Promise<ReviewOperatorResumeAssessment>;
  acknowledge(_slug: string): Promise<void>;
}
