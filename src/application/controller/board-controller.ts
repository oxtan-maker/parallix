import { agentFamily, type AgentFamily, type AgentRoute } from '../../domain/agents.js';
import type { MissionEditService } from '../mission-edit-service.js';
import type { ExecuteMissionPorts } from '../ports/execute-mission.js';
import {
  ExecuteMissionService,
  type ExecuteMissionRequest,
  type ExecuteMissionResult,
} from '../execute-mission-service.js';
import { completed, failure, rejected } from '../contracts.js';
import type { MissionCheckpointService } from '../mission-checkpoint-service.js';
import type { MissionCreationService } from '../mission-creation-service.js';
import type { MissionIntakeService } from '../mission-intake-service.js';
import type { DraftCommandUseCase } from '../draft-command-use-case.js';
import type { IntegrateCommandUseCase } from '../integrate-command-use-case.js';
import type { MissionCancelService } from '../mission-cancel-service.js';
import type { MissionId } from '../../domain/mission.js';
import type { MissionStore, MissionVersion } from '../domain-ports.js';
import {
  executionActivityIntent,
  NO_EXECUTION_ACTIVITY,
  type ExecutionActivityPort,
} from '../recording/execution-activity-recorder.js';
import type {
  BoardCommandDispatcher,
  BoardProgressSink,
  BoardCommandRequest,
  BoardCommandResult,
  OperationEvent,
} from './board-command.js';
import {
  isIntegratedCapability,
  unavailableCapability,
  unavailableReason,
  cancelledOutcome,
  staleConflict,
  toProgressEvent,
} from './board-command.js';

/**
 * The Mission use cases a host composition root supplies.
 *
 * A host that has no Mission authority wired (the read-only shell) omits them,
 * and the corresponding commands report an explicit unavailable result instead
 * of reaching for a store the interface is not allowed to open.
 */
export interface BoardMissionServices {
  readonly editing?: Pick<MissionEditService, 'read' | 'save'>;
  readonly intake?: MissionIntakeService;
  /** Creates a backlog mission with an allocated identity; the web board's "Create new mission". */
  readonly creation?: Pick<MissionCreationService, 'execute'>;
  readonly checkpoints?: MissionCheckpointService;
  /** The CLI-equivalent review preparation workflow derives its own evidence and starts review. */
  readonly reviewPreparationWorkflow?: { executeForSlug(_slug: string, _agent?: AgentFamily | AgentRoute): Promise<void> };
  /**
   * The application-owned draft use case, wired by the composition from the
   * trusted draft workflow adapter. The board reaches it through
   * `executeForSlug` only: mission identity and an optional explicit family.
   * No CLI options or arguments cross the board boundary.
   */
  readonly draft?: DraftCommandUseCase;
  /** Integration accepts only the mission identity; its workflow owns policy and effects. */
  readonly integrate?: Pick<IntegrateCommandUseCase, 'executeForSlug'>;
  /**
   * Cancellation, the one destructive lifecycle command. It too takes the
   * mission identity alone, so no surface can widen the delete it performs.
   */
  readonly cancel?: Pick<MissionCancelService, 'executeForSlug'>;
}

/** The operator's explicit choice: an exact route as selected, otherwise a pinned family. */
function explicitAgent(request: BoardCommandRequest): AgentFamily | AgentRoute | undefined {
  if (request.agentRoute) { return request.agentRoute; }
  return request.pinnedAgent && request.agent ? agentFamily(request.agent) : undefined;
}

// ---------------------------------------------------------------------------
// BoardCommandController — guarded dispatch over integrated use cases
// ---------------------------------------------------------------------------

export class BoardCommandController implements BoardCommandDispatcher {
  private readonly executeMission: ExecuteMissionService;
  private readonly progressPort?: BoardProgressSink;
  private readonly missionServices: BoardMissionServices;
  private readonly currentWork: ExecutionActivityPort;
  private readonly missionStore: Pick<MissionStore, 'load'> | null;

  constructor(
    executePorts: ExecuteMissionPorts,
    progressPort?: BoardProgressSink,
    missionServices: BoardMissionServices = {},
    currentWork: ExecutionActivityPort = NO_EXECUTION_ACTIVITY,
    missionStore: Pick<MissionStore, 'load'> | null = executePorts.missionTransitions,
  ) {
    this.executeMission = new ExecuteMissionService(executePorts, progressPort, currentWork);
    this.progressPort = progressPort;
    this.missionServices = missionServices;
    this.currentWork = currentWork;
    this.missionStore = missionStore;
  }

  canExecute(kind: BoardCommandRequest['kind']): boolean {
    if (!isIntegratedCapability(kind)) { return false; }
    if (kind === 'mission:intake') { return Boolean(this.missionServices.intake); }
    if (kind === 'mission:edit' || kind === 'mission:edit-read') { return Boolean(this.missionServices.editing); }
    if (kind === 'mission:create') { return Boolean(this.missionServices.creation); }
    if (kind === 'checkpoint:record') { return Boolean(this.missionServices.checkpoints); }
    if (kind === 'review:submit') { return Boolean(this.missionServices.reviewPreparationWorkflow); }
    if (kind === 'draft:create') { return Boolean(this.missionServices.draft); }
    if (kind === 'integrate:merge') { return Boolean(this.missionServices.integrate); }
    if (kind === 'mission:cancel') { return Boolean(this.missionServices.cancel); }
    return true;
  }

  /** Dispatch through capability, payload, version and cancellation guards. */
  async dispatch<T = unknown>(request: BoardCommandRequest): Promise<BoardCommandResult<T>> {
    if (request.kind === 'active:execute') { request = { ...request, missionId: request.missionId.toLowerCase() }; }
    this.emit(request.operationId, 0, 'dispatch', `dispatching ${request.kind} for ${request.missionId}`);
    const unavailable = this.unavailableDispatch(request);
    if (unavailable) { return unavailable as BoardCommandResult<T>; }
    if (request.payload && request.payload.kind !== request.kind) { return rejected('validation', 'Payload kind must match the requested command') as BoardCommandResult<T>; }
    const stale = await this.checkStaleCommand(request);
    if (stale) { return stale as BoardCommandResult<T>; }
    if (request.cancellation?.requested) { return cancelledOutcome<T>('cancelled before launch'); }
    return await this.dispatchIntegrated(request) as BoardCommandResult<T>;
  }

  private async dispatchIntegrated(request: BoardCommandRequest): Promise<BoardCommandResult> {
    switch (request.kind) {
      case 'mission:edit': case 'mission:edit-read': return this.dispatchEdit(request);
      case 'active:execute': return this.dispatchActive(request);
      case 'mission:intake': return this.dispatchIntake(request);
      case 'mission:create': return this.dispatchCreate(request);
      case 'draft:create': return this.dispatchDraft(request);
      case 'checkpoint:record': return this.dispatchCheckpoint(request);
      case 'review:submit': return this.dispatchReviewPreparation(request);
      case 'rebase:run': return rejected('validation', 'rebase:run requires an owned CLI invocation');
      case 'integrate:merge': return this.dispatchIntegrate(request);
      case 'mission:cancel': return this.dispatchCancel(request);
      default: return unavailableCapability(request.kind, 'unexpected integrated capability');
    }
  }

  private async dispatchEdit(request: BoardCommandRequest): Promise<BoardCommandResult> {
      const { operationId, kind } = request;
      const service = this.missionServices.editing;
      if (!service) { return unavailableCapability(kind, 'Mission editing is not configured'); }
      const base = { operationId, missionId: request.missionId as MissionId, capabilities: request.capabilities };
      if (kind === 'mission:edit-read') { return await service.read(base); }
      if (request.payload?.kind !== 'mission:edit') { return rejected('validation', 'Editing requires planning fields'); }
      return await service.save({ ...base, ...request.payload });
    }

  private unavailableDispatch(request: BoardCommandRequest): BoardCommandResult | null {
    const { operationId, kind } = request;
    if (!isIntegratedCapability(kind)) {
      const reason = unavailableReason(kind) ?? 'not yet integrated';
      this.emit(operationId, 1, 'unavailable', reason);
      return unavailableCapability(kind, reason);
    }
    if (request.payload?.kind === kind && !this.canExecute(kind)) {
      const reason = 'no Mission authority is configured for this interface';
      this.emit(operationId, 1, 'unavailable', reason);
      return unavailableCapability(kind, reason);
    }
    if (this.canExecute(kind) || (request.payload?.kind !== kind && !['draft:create', 'integrate:merge', 'mission:cancel'].includes(kind))) { return null; }
    const reason = kind === 'integrate:merge' ? 'no integration workflow is configured for this interface'
      : kind === 'mission:cancel' ? 'no cancellation authority is configured for this interface'
      : 'no Mission authority is configured for this interface';
    this.emit(operationId, 1, 'unavailable', reason);
    return unavailableCapability(kind, reason);
  }

  private async dispatchIntake(request: BoardCommandRequest): Promise<BoardCommandResult<unknown>> {
    const payload = request.payload;
    if (payload?.kind !== 'mission:intake') {
      return rejected('validation', 'mission:intake requires an intake payload');
    }
    if (!this.missionServices.intake) {
      return unavailableCapability('mission:intake', 'no Mission authority is configured for this interface');
    }
    this.emit(request.operationId, 1, 'intake', `materializing ${request.missionId}`);
    return this.missionServices.intake.execute({
      operationId: request.operationId,
      missionId: request.missionId as MissionId,
      repositoryId: payload.repositoryId,
      title: payload.title,
      labels: payload.labels,
      assignee: payload.assignee ?? null,
      rawStatus: payload.rawStatus,
      externalTaskRef: payload.externalTaskRef ?? null,
      capabilities: request.capabilities,
    });
  }

  private async dispatchCreate(request: BoardCommandRequest): Promise<BoardCommandResult<unknown>> {
    const payload = request.payload;
    if (payload?.kind !== 'mission:create') {
      return rejected('validation', 'mission:create requires a creation payload');
    }
    if (!this.missionServices.creation) {
      return unavailableCapability('mission:create', 'no Mission authority is configured for this interface');
    }
    this.emit(request.operationId, 1, 'create', 'creating a backlog mission');
    const outcome = await this.missionServices.creation.execute({
      operationId: request.operationId,
      requestKey: payload.requestKey,
      title: payload.title,
      description: payload.description,
      context: payload.context,
      labels: payload.labels,
      successCriteria: payload.successCriteria,
      dependencies: payload.dependencies,
      capabilities: request.capabilities,
    });
    if (outcome.status !== 'completed' || !outcome.value) { return outcome; }
    // The wire result carries the identity and nothing else of the aggregate.
    return completed({ missionId: outcome.value.mission.id }, outcome.durableEvidence);
  }

  private async dispatchCheckpoint(request: BoardCommandRequest): Promise<BoardCommandResult<unknown>> {
    const payload = request.payload;
    if (payload?.kind !== 'checkpoint:record') {
      return rejected('validation', 'checkpoint:record requires a checkpoint payload');
    }
    if (!this.missionServices.checkpoints) {
      return unavailableCapability('checkpoint:record', 'no Mission authority is configured for this interface');
    }
    this.emit(request.operationId, 1, 'checkpoint', `recording ${payload.checkpoint.name}`);
    return this.missionServices.checkpoints.record({
      operationId: request.operationId,
      missionId: request.missionId as MissionId,
      capabilities: request.capabilities,
      expectedVersion: payload.expectedVersion,
      checkpoint: payload.checkpoint,
    });
  }

  private async dispatchReviewPreparation(request: BoardCommandRequest): Promise<BoardCommandResult<unknown>> {
    if (!this.missionServices.reviewPreparationWorkflow) {
      return unavailableCapability('review:submit', 'no review workflow is configured for this interface');
    }
    this.emit(request.operationId, 1, 'review-preparation', `handing off ${request.missionId} and starting review`);
    const publication = executionActivityIntent({
      slug: request.missionId,
      operationId: request.operationId,
      phase: 'review',
      summary: `px review ${request.missionId}`,
      agent: null,
    });
    if (publication) { await bestEffort(() => this.currentWork.running(publication)); }
    try {
      await this.missionServices.reviewPreparationWorkflow.executeForSlug(request.missionId, explicitAgent(request));
      if (publication) { await bestEffort(() => this.currentWork.ended(publication)); }
      return completed({ slug: request.missionId });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "review preparation workflow aborted";
      if (publication) { await bestEffort(() => this.currentWork.blocked(publication, reason)); }
      return failure('execution', `review:submit for ${request.missionId} failed: ${reason}`);
    }
  }

  private async dispatchDraft(request: BoardCommandRequest): Promise<BoardCommandResult<unknown>> {
    if (!this.missionServices.draft) {
      return unavailableCapability('draft:create', 'no Mission authority is configured for this interface');
    }
    // Dispatch backstop: only a mission still in the pre-draft state is
    // draftable. Pre-draft means either "no aggregate yet" (the ordinary case:
    // a backlog card straight off the task files, which draft's intake step
    // materializes) or an aggregate still sitting in `backlog`. Every other
    // state is rejected before the draft workflow port is reached, so
    // projection drift or a stale card can never project a successful move.
    if (!this.missionStore) {
      return failure('unavailable', 'Mission authority is not configured for this interface');
    }
    let loaded;
    try {
      loaded = await this.missionStore.load(request.missionId as MissionId);
    } catch {
      return failure('unavailable', 'mission authority is unavailable');
    }
    if (loaded.kind === 'unavailable') { return failure('unavailable', loaded.reason); }
    if (loaded.kind === 'found' && loaded.mission.status !== 'backlog') {
      return rejected('validation', `draft:create requires a mission in the pre-draft (backlog) state, current: ${loaded.mission.status}`);
    }
    this.emit(request.operationId, 1, 'draft', `drafting ${request.missionId}`);
    try {
      await this.missionServices.draft.executeForSlug(request.missionId, explicitAgent(request));
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'draft workflow aborted';
      return failure('execution', `draft:create for ${request.missionId} aborted: ${reason}`);
    }
    return completed({ slug: request.missionId });
  }

  private async dispatchIntegrate(request: BoardCommandRequest): Promise<BoardCommandResult<unknown>> {
    if (!this.missionServices.integrate) {
      return unavailableCapability('integrate:merge', 'no integration workflow is configured for this interface');
    }
    this.emit(request.operationId, 1, 'integrate', `integrating ${request.missionId}`);
    try {
      await this.missionServices.integrate.executeForSlug(request.missionId, request.actor !== 'automation');
      return completed({ slug: request.missionId });
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'integration workflow failed';
      return failure('execution', `integrate:merge for ${request.missionId} failed: ${reason}`);
    }
  }

  /**
   * Cancellation is irreversible, so the confirmation that precedes it lives on
   * every surface (a distinct keypress on the TUI, a second explicitly labelled
   * click on the web board, `--yes` on the CLI). This dispatch performs the
   * delete and reports the git cleanup the operator still owns; it runs no git
   * command of its own.
   */
  private async dispatchCancel(request: BoardCommandRequest): Promise<BoardCommandResult<unknown>> {
    if (!this.missionServices.cancel) {
      return unavailableCapability('mission:cancel', 'no cancellation authority is configured for this interface');
    }
    this.emit(request.operationId, 1, 'cancel', `cancelling ${request.missionId}`);
    try {
      const result = await this.missionServices.cancel.executeForSlug(request.missionId);
      return completed(result);
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'cancellation failed';
      return failure('execution', `mission:cancel for ${request.missionId} failed: ${reason}`);
    }
  }

  private async dispatchActive(request: BoardCommandRequest): Promise<BoardCommandResult<ExecuteMissionResult>> {
    const executeRequest: ExecuteMissionRequest = {
      operationId: request.operationId,
      operatorInvocation: request.actor === 'operator',
      // Backlog card IDs retain their frontmatter casing; execute slugs are
      // canonical lowercase so a card such as TASK-2375SHUT can launch.
      slug: request.missionId.toLowerCase(),
      agent: request.agent ?? undefined,
      pinnedAgent: request.pinnedAgent,
      agentRoute: request.agentRoute,
      reviewer: request.reviewer ?? undefined,
      capabilities: request.capabilities,
      cancellation: request.cancellation,
      // Board dispatch is fire-and-forget (void confirmAction()): the board
      // must be able to exit on q/Ctrl+C while the action runs on, so the
      // launched child must not keep the board process alive (CP-4 rule).
      detached: request.detached ?? true,
    };
    return this.executeMission.execute(executeRequest);
  }

  /**
   * Check if the mission status has changed since the request was made.
   * Returns a stale conflict result if the status no longer matches.
   */
  private async checkStaleCommand(request: BoardCommandRequest): Promise<BoardCommandResult<unknown> | null> {
    // Intake creates the mission being recorded, so there is no existing status
    // precondition to resolve. Every command against an existing card is guarded.
    if (request.kind === 'mission:intake' || request.kind === 'mission:create') { return null; }
    // Cancellation has no status precondition to resolve: it deletes whatever
    // lifecycle rows exist and archives the task file. A pre-draft card has no
    // aggregate at all, and a stale lane is no reason to keep an abandoned
    // mission on the board.
    if (request.kind === 'mission:cancel') { return null; }
    if (!this.missionStore) {
      return failure('unavailable', 'Mission authority is not configured for this interface');
    }
    try {
      const loaded = await this.missionStore.load(request.missionId as MissionId);
      if (loaded.kind === 'unavailable') {
        return failure('unavailable', loaded.reason);
      }
      if (loaded.kind === 'missing') {
        // A backlog card the board projects from the task files has no Mission
        // aggregate until draft's intake step materializes one. For
        // `draft:create` that absence *is* the pre-draft state, so there is no
        // status precondition to resolve; every other command needs the
        // aggregate it claims to advance.
        if (request.kind === 'draft:create') { return null; }
        return failure('unavailable', 'mission authority could not find the mission');
      }
      if (request.missionStatusAtRequest !== undefined && loaded.mission.status !== request.missionStatusAtRequest) {
        return staleConflict(request.missionStatusAtRequest, loaded.mission.status);
      }
      const expectedVersion = this.expectedVersion(request);
      if (expectedVersion !== undefined && expectedVersion !== loaded.version) {
        return staleConflict(`version ${expectedVersion}`, `version ${loaded.version}`);
      }
      return null;
    } catch {
      return failure('unavailable', 'mission authority is unavailable');
    }
  }

  private expectedVersion(request: BoardCommandRequest): MissionVersion | undefined {
    return request.payload?.kind === 'checkpoint:record'
      ? request.payload.expectedVersion
      : undefined;
  }

  private emit(operationId: string, sequence: number, phase: string, message: string, agent?: string) {
    const event: OperationEvent = {
      operationId,
      sequence,
      phase,
      message,
      timestamp: new Date().toISOString(),
      agent: agent ?? undefined,
    };
    this.progressPort?.(toProgressEvent(event));
  }
}

async function bestEffort(publish: () => Promise<void>): Promise<void> {
  try {
    await publish();
  } catch {}
}
