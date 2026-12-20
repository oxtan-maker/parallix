import type { Capability, DurableEvidence, ProgressEvent } from '../contracts.js';
import { failure, rejected, type ApplicationOutcome } from '../contracts.js';
import type { MissionVersion } from '../domain-ports.js';
import type { AgentFamily } from '../../domain/agents.js';
import type { CheckpointData } from '../../domain/checkpoint.js';
import type { ExternalTaskRef } from '../../domain/external-task.js';
import type { MissionLabel } from '../../domain/mission.js';
import type { RepositoryId } from '../../domain/repository.js';
import type { ExecutionActivityActor } from '../../domain/execution-activity.js';
import type { LifecycleInput, WorkflowActor } from '../ports/workflow-operation.js';

// ---------------------------------------------------------------------------
// BoardCommandRequest — typed request for a board operation
// ---------------------------------------------------------------------------

export type BoardCommandKind =
  | 'workflow:stop'
  | 'active:execute'
  | 'mission:intake'
  | 'mission:create'
  | 'mission:edit-read'
  | 'mission:edit'
  | 'draft:create'
  | 'checkpoint:record'
  | 'review:submit'
  | 'review:act-on-findings'
  | 'approve:review'
  | 'integrate:merge'
  | 'rebase:run'
  | 'mission:cancel';

/**
 * Domain-shaped input for the Mission commands this controller dispatches.
 *
 * A payload carries checked domain values only — never a mission-directory
 * path, a `CP-N.md` filename, or SQL. A board button therefore cannot acquire
 * filesystem or database authority by sending a richer payload.
 *
 * `draft:create` has no payload member. The envelope supplies the mission and
 * an optional checked launch family; no argv, options bag, path or environment
 * crosses the board boundary.
 */
export type BoardCommandPayload =
  | { readonly kind: 'mission:edit-read' }
  | ({ readonly kind: 'mission:edit'; readonly expectedVersion: MissionVersion } & import('../mission-edit-service.js').MissionPlanningFields)
  | {
    readonly kind: 'mission:intake';
    readonly repositoryId: RepositoryId;
    readonly title: string;
    readonly labels?: readonly MissionLabel[];
    readonly assignee?: AgentFamily | null;
    readonly rawStatus?: string;
    readonly externalTaskRef?: ExternalTaskRef | null;
  }
  | {
    readonly kind: 'mission:create';
    readonly requestKey: string;
    readonly title: string;
    readonly description?: string;
    readonly context?: string;
    readonly labels?: readonly string[];
    readonly successCriteria?: readonly string[];
    readonly dependencies?: readonly string[];
  }
  | {
    readonly kind: 'checkpoint:record';
    readonly checkpoint: CheckpointData;
    readonly expectedVersion?: MissionVersion;
  };

export interface BoardCommandRequest extends LifecycleInput {
  readonly operationId: string;
  readonly requestKey?: string;
  /** A direct draft takes its base from the caller's checkout. */
  readonly draftFromCaller?: true;
  /** Trusted CLI input, never exposed by the web request schema. */
  readonly invocation?: import('../ports/workflow-operation.js').WorkflowInvocation;
  readonly kind: BoardCommandKind;
  readonly missionId: string;
  /** Present for board actions, which capture a status before confirmation. */
  readonly missionStatusAtRequest?: string;
  /** Latest version observed by an in-process automatic supervisor. */
  readonly missionVersionAtRequest?: MissionVersion;
  readonly agent?: string | null;
  /** Internal forwarding actor retained on the admitted workflow operation. */
  readonly activityActor?: ExecutionActivityActor;
  /** An explicit web selection must never reroute to another family. */
  readonly preferredAgent?: boolean;
  readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
  /** Explicit automatic-review family for `active:execute`; absent keeps automatic selection. */
  readonly reviewer?: string | null;
  readonly capabilities: ReadonlySet<Capability>;
  /** Optional cancellation handle for cooperative cancellation. */
  readonly cancellation?: BoardCancellation;
  /** Keep CLI launches attached; board actions default to fire-and-forget. */
  readonly detached?: boolean;
  /** Admission authority assigned by the trusted entry point. */
  readonly actor: WorkflowActor;
  /** Required by the Mission commands; absent for `active:execute`. */
  readonly payload?: BoardCommandPayload;
}

/** HTTP, TUI and Lead use one request envelope for a selected action. */
export function boardCommandRequest(input: Omit<BoardCommandRequest, 'operationId' | 'capabilities'>
  & { readonly operationId?: string }): BoardCommandRequest {
  return { ...input, operationId: input.operationId ?? globalThis.crypto.randomUUID(), capabilities: new Set([input.kind as Capability]) };
}

// ---------------------------------------------------------------------------
// BoardCancellation — cooperative cancellation at safe boundaries
// ---------------------------------------------------------------------------

export interface BoardCancellation {
  /** Foreground invocation owns cancellation of its admitted operation. */
  readonly stopOwnedWorkflow?: boolean;
  readonly requested: boolean;
  /** If cancellation is requested after a safe boundary, return durable partial state. */
  readonly safeBoundaryCrossed?: boolean;
}

// ---------------------------------------------------------------------------
// BoardCommandResult — typed result for a board operation
// ---------------------------------------------------------------------------

export type BoardCommandResult<T = unknown> = ApplicationOutcome<T>;

/** Convenience builders for board-specific outcomes. */
export function unavailableCapability<T>(kind: BoardCommandKind, reason: string): BoardCommandResult<T> {
  return rejected('capability', `${kind} is not yet available: ${reason}`);
}

export function staleConflict<T>(expected: string, actual: string): BoardCommandResult<T> {
  return failure('conflict', `Mission status changed since request: expected ${expected}, got ${actual}`);
}

export function cancelledOutcome<T>(message: string, durableEvidence: readonly DurableEvidence[] = []): BoardCommandResult<T> {
  return failure('cancelled', message, durableEvidence);
}

// ---------------------------------------------------------------------------
// OperationEvent — progress event with stable operation ID
// ---------------------------------------------------------------------------

export interface OperationEvent {
  readonly operationId: string;
  readonly sequence: number;
  readonly phase: string;
  readonly message: string;
  readonly timestamp: string;
  readonly agent?: string;
}

/** Convert an OperationEvent to the shared ProgressEvent. */
export function toProgressEvent(event: OperationEvent): ProgressEvent {
  return event as ProgressEvent;
}

export type BoardProgressEvent = ProgressEvent;
export type BoardProgressSink = (_event: BoardProgressEvent) => void;

export interface BoardCommandDispatcher {
  canExecute(_kind: BoardCommandKind): boolean;
  admit?(_request: BoardCommandRequest): Promise<import('../workflow-operation-service.js').WorkflowAdmission>;
  waitForWorkflow?<T = unknown>(_id: string, _request: BoardCommandRequest): Promise<BoardCommandResult<T>>;
  operation?(_id: string): Promise<import('../../domain/workflow-operation.js').WorkflowOperation | null>;
  current?(_mission: string): Promise<import('../../domain/workflow-operation.js').WorkflowOperation | null>;
  dispatch<T = unknown>(_request: BoardCommandRequest): Promise<BoardCommandResult<T>>;
}

// ---------------------------------------------------------------------------
// Capability registry — which commands are currently available
// ---------------------------------------------------------------------------

/**
 * The set of lifecycle commands that have an integrated application use case.
 * Commands not in this set return `unavailable` capability results.
 */
export const INTEGRATED_CAPABILITIES = new Set<BoardCommandKind>([
  'workflow:stop',
  'review:submit',
  'active:execute',
  'mission:intake',
  'mission:create',
  'mission:edit-read',
  'mission:edit',
  'draft:create',
  'checkpoint:record',
  'integrate:merge',
  'rebase:run',
  'mission:cancel',
]);

/**
 * Unavailable commands with their documented reason. These remain visible on
 * the board but cannot be executed until separate bounded extraction missions land.
 */
export const UNAVAILABLE_CAPABILITIES: ReadonlyMap<BoardCommandKind, string> = new Map([
  ['review:act-on-findings', 'Existing artifact consumption can synthesize review state or reviewer identity'],
  ['approve:review', 'Review approval is not available from the board'],
]);

export function isIntegratedCapability(kind: BoardCommandKind): boolean {
  return INTEGRATED_CAPABILITIES.has(kind);
}

export function unavailableReason(kind: BoardCommandKind): string | null {
  return UNAVAILABLE_CAPABILITIES.get(kind) ?? null;
}
