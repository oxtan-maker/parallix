import { executionActivity } from './workflow-execution-activity.js';
import { workflowEligible, workflowStopRefusal } from '../domain/workflow-command-policy.js';
import { failureReason } from '../domain/failure-reason.js';
import type { ExecutionActivity, ExecutionActivitySnapshot } from '../domain/execution-activity.js';
import { reviewOperation } from '../domain/review-command-policy.js';
import { missionId } from '../domain/mission.js';
import { parseAgentRoute } from '../domain/agents.js';
import type { RepositoryId } from '../domain/repository.js';
import { isOpenWorkflow, isWorkflowCommand, requireWorkflowOwner, workflowOperation, claimWorkflow, settleWorkflowStop, finishWorkflow, requestWorkflowStop, loseWorkflowOwner, type WorkflowCommand } from '../domain/workflow-operation.js';
import { completed, failure, rejected, type ApplicationError, type ApplicationOutcome } from './contracts.js';
import type { BoardCommandDispatcher, BoardCommandRequest, BoardCommandResult } from './controller/board-command.js';
import type { MissionTransitionStore, MissionLoadResult } from './domain-ports.js';
import { ExecutionStartService, ExecutionStartRefusal } from './execution-start-service.js';
import { MissionLifecycleService } from './mission-lifecycle-service.js';
import { beginAdmittedReviewPreparation } from './review-submission-service.js';
import { MissionIntakeService } from './mission-intake-service.js';
import type { MissionLabel } from '../domain/mission.js';
import type { WorkflowOperationStore, WorkflowProcessPort, WorkflowOperationRecord as WorkflowOperation } from './ports/workflow-operation.js';
import { WORKFLOW_ACTORS, workflowOperationActor } from './ports/workflow-operation.js';
import { assessReviewOperatorResume, workflowApprovalRecoveryRefusal, type ReviewOperatorResumePermit } from './review-recovery.js';
import type { ReviewLivenessReader } from './projections/review-liveness.js';
import type { MissionCard } from './projections/mission-board.js';
import { admissionRefusalWithReviewGuidance, projectedReviewRefusal } from './workflow-review-admission.js';

export interface WorkflowAcceptance {
  readonly status: 'accepted';
  readonly operation: WorkflowOperation;
}
export type WorkflowAdmission = WorkflowAcceptance | ApplicationOutcome<unknown>;
export { isWorkflowCommand } from '../domain/workflow-operation.js';
type DraftInput = { title: string; labels: readonly MissionLabel[]; status: string };
interface AdmissionPreparation { readonly agent: string | null; readonly draft: DraftInput | null; }
interface OperatorReviewRequest { readonly request: BoardCommandRequest; readonly permit: ReviewOperatorResumePermit | null; }

function needsOperatorReviewAssessment(request: BoardCommandRequest): boolean {
  return request.kind === 'review:submit'
    && (request.invocation?.command !== 'review' || reviewOperation(request.invocation.args) === 'enter');
}

/** Admission and execution share policy. Transactions end before external work starts. */
export class WorkflowOperationService implements BoardCommandDispatcher {
  constructor(
    private readonly _operations: WorkflowOperationStore,
    private readonly _missions: MissionTransitionStore,
    private readonly _dispatcher: BoardCommandDispatcher,
    private readonly _processes: WorkflowProcessPort,
    private readonly _repository: RepositoryId,
    private readonly _selectAgent: (_slug: string) => Promise<string>,
    private readonly _pause: () => Promise<void>,
    private readonly _draftInput?: (_mission: string) => Promise<{ title: string; labels: readonly MissionLabel[]; status: string } | null>,
    private readonly _observe?: (_operation: WorkflowOperation) => Promise<boolean | void> | boolean | void,
    private readonly _wait: { now(): number; timeoutMs: number } = { now: Date.now, timeoutMs: 24 * 60 * 60 * 1000 },
    private readonly _eligibleAgent: (_agent: string) => Promise<boolean> = async () => false,
    private readonly _revision: () => string | null = () => null,
    private readonly _reviewExecution?: ReviewLivenessReader,
    private readonly _landedSquash?: (_mission: string) => string | null,
    private readonly _readReviewCard?: (_id: ReturnType<typeof missionId>) => Promise<MissionCard | null>,
  ) {}

  /** Retain the last observed revision when landing removes the checkout before completion publishes. */
  private readonly _lastRevision = new Map<string, string>();

  private revisionFor(operationId: string): string | null {
    const current = this._revision();
    if (current) { this._lastRevision.set(operationId, current); }
    return current ?? this._lastRevision.get(operationId) ?? null;
  }

  canExecute(kind: BoardCommandRequest['kind']): boolean {
    if (kind === 'workflow:stop') { return true; }
    return this._dispatcher.canExecute(kind);
  }

  async dispatch<T>(request: BoardCommandRequest): Promise<BoardCommandResult<T>> {
    if (request.kind === 'workflow:stop') {
      if (!request.capabilities.has('workflow:stop')) { return rejected('capability', 'workflow:stop capability is required'); }
      return await this.stop(request.missionId) as BoardCommandResult<T>;
    }
    if (!isWorkflowCommand(request.kind)) {
      if (await this._operations.readOnly(() => this._operations.current(request.missionId))) {
        return failure('conflict', 'A workflow owns this mission; stop it before editing or deleting it');
      }
      return this._dispatcher.dispatch<T>(request);
    }
    const admitted = await this.admit(request);
    if (admitted.status !== 'accepted') { return admitted as BoardCommandResult<T>; }
    return this.waitForWorkflow<T>(admitted.operation.id, request);
  }

  async waitForWorkflow<T>(id: string, request: BoardCommandRequest): Promise<BoardCommandResult<T>> {
    let settledAt: number | null = null;
    const deadline = this._wait.now() + this._wait.timeoutMs;
    for (;;) {
      const operation = await this.operation(id);
      if (!operation) { return failure('execution', 'Accepted operation is unavailable'); }
      const observed = await this._observe?.(operation);
      const interrupted = await this.settleForegroundStop(operation, request);
      if (interrupted) { return interrupted as BoardCommandResult<T>; }
      if (operation.phase === 'stopping') { return failure('conflict', `Stop is pending for ${operation.id}; use px stop ${operation.missionId} to confirm settlement`); }
      if (!isOpenWorkflow(operation)) {
        settledAt ??= this._wait.now();
        if (observed === false && this._wait.now() - settledAt < 2000) { await this._pause(); continue; }
        return (operation.phase === 'completed' ? completed({ operationId: operation.id })
          : failure('execution', operation.reason ?? operation.phase)) as BoardCommandResult<T>;
      }
      if (request.cancellation?.requested || this._wait.now() >= deadline) {
        return failure('cancelled', `Stopped waiting for ${operation.id}; workflow continues independently. Inspect px history ${operation.missionId} list or use px stop ${operation.missionId}`);
      }
      await this._pause();
    }
  }

  private async settleForegroundStop(operation: WorkflowOperation, request: BoardCommandRequest): Promise<ApplicationOutcome<unknown> | null> {
    if (!request.cancellation?.stopOwnedWorkflow || !request.cancellation.requested && operation.phase !== 'stopping') { return null; }
    const stopped = await this.stop(operation.missionId, operation.id);
    return stopped.status === 'completed'
      ? failure('cancelled', 'Workflow interrupted; owned work stopped and mission retained') : stopped;
  }

  async admit(request: BoardCommandRequest): Promise<WorkflowAdmission> {
    const key = request.requestKey ?? request.operationId;
    const refusal = this.admissionRequestRefusal(request, key);
    if (refusal) { return refusal; }
    let accepted: WorkflowAdmission;
    let inserted = false;
    try {
      const existing = await this._operations.readOnly(() => this.existingAdmission(request, key));
      if (existing) { return existing; }
      const operatorReview = await this.operatorReviewRequest(request);
      if ('status' in operatorReview) { return operatorReview; }
      const prepared = await this.prepareAdmission(operatorReview.request);
      if ('status' in prepared) { return prepared; }
      const reviewRefusal = await projectedReviewRefusal(request, this._readReviewCard);
      if (reviewRefusal) { return reviewRefusal; }
      request = operatorReview.request;
      accepted = await this._operations.transaction(async () => {
        const refusal = this.admissionRequestRefusal(request, key);
        if (refusal) { return refusal; }
        const id = missionId(request.missionId);
        const competing = await this.existingAdmission(request, key);
        if (competing) { return competing; }
        const loaded = await this.loadForAdmission(request, id, prepared.draft);
        if ('status' in loaded) { return loaded; }
        if (loaded.kind !== 'found' || loaded.mission.repositoryId !== this._repository) {
          return failure('unavailable', 'Mission authority could not find this mission');
        }
        if (operatorReview.permit && operatorReview.permit.missionVersion !== loaded.version) {
          return failure('conflict', 'Mission changed after Review recovery was assessed; retry the command');
        }
        const ineligible = this.admissionEligibility(request, loaded);
        if (ineligible) { return ineligible; }
        const command = request.kind as WorkflowCommand;
        if (request.actor === 'automation' && (command === 'active:execute' || command === 'review:submit')) {
          const stopped = (await this._operations.latest(id))?.phase === 'stopped';
          const refusal = workflowStopRefusal(command, loaded.mission, stopped);
          if (refusal) {
            return failure('conflict', refusal.message, [], refusal.kind === 'workflow-stopped'
              ? failureReason('workflow-stopped', 'lifecycle') : undefined);
          }
        }
        const outcome = await this.accept(request, loaded, key, command, prepared.agent, operatorReview.permit);
        inserted = outcome.status === 'accepted';
        return outcome;
      });
    } catch (error) { return error instanceof ExecutionStartRefusal ? error.outcome : failure('execution', message(error)); }
    if (inserted && accepted.status === 'accepted' && accepted.operation.phase === 'accepted') {
      // Multiple launchers are harmless: only one worker can claim the intent.
      // A failed spawn leaves accepted intent recoverable on the next pass.
      try { await this._processes.launch(accepted.operation.id); } catch { /* persisted intent survives */ }
    }
    return accepted;
  }

  /** Observe recovery before browser or direct CLI admission claims ownership. */
  private async operatorReviewRequest(request: BoardCommandRequest): Promise<OperatorReviewRequest | ApplicationOutcome<unknown>> {
    const { actor } = request;
    if (actor === 'automation' || !needsOperatorReviewAssessment(request)) { return { request, permit: null }; }
    const loaded = await this._operations.readOnly(() => this._missions.load(missionId(request.missionId)));
    if (loaded.kind === 'unavailable') { return failure('unavailable', loaded.reason); }
    if (loaded.kind !== 'found' || loaded.mission.repositoryId !== this._repository) {
      return failure('unavailable', 'Mission authority could not find this mission');
    }
    if (actor === 'board' && !workflowEligible('review:submit', loaded.mission, 'enter')) {
      return rejected('validation', 'The Mission requires an eligible lane and a resolved checkpoint blocker before Board review');
    }
    const assessment = await assessReviewOperatorResume(request.missionId, async () => loaded, this._reviewExecution);
    if (assessment.outcome === 'not-required') { return { request, permit: null }; }
    if (assessment.outcome === 'unavailable') { return failure('unavailable', assessment.reason); }
    if (assessment.outcome === 'missing') { return failure('unavailable', 'Mission authority could not find this mission'); }
    if (assessment.outcome === 'refused') { return failure('conflict', assessment.reason); }
    return { request: actor === 'operator' ? request : { ...request, actor: 'operator',
      invocation: { command: 'review', args: [request.missionId] } },
      permit: { missionId: loaded.mission.id, missionVersion: loaded.version, recovery: assessment.recovery, actor } };
  }

  private admissionRequestRefusal(request: BoardCommandRequest, key: string): ApplicationOutcome<unknown> | null {
    if (!isWorkflowCommand(request.kind)) { return rejected('validation', 'Not a workflow command'); }
    if (!WORKFLOW_ACTORS.includes(request.actor)) { return rejected('validation', 'Workflow command requires an explicit actor'); }
    if (request.payload) { return rejected('validation', 'Workflow commands do not accept measurement or evidence payloads'); }
    if (!request.capabilities.has(request.kind) || !this.canExecute(request.kind)) {
      return rejected('capability', 'Workflow command is not available');
    }
    if (request.cancellation?.requested) { return failure('cancelled', 'Cancelled before admission'); }
    if (!key.trim() || key.length > 128) { return rejected('validation', 'Request key must contain 1–128 characters'); }
    return null;
  }

  private async existingAdmission(request: BoardCommandRequest, key: string): Promise<WorkflowAdmission | null> {
    const id = missionId(request.missionId);
    const duplicate = await this._operations.byRequest(id, key);
    if (duplicate) {
      return duplicate.command === request.kind ? { status: 'accepted', operation: duplicate }
        : failure('conflict', 'Request key was already used for a different command');
    }
    const owner = await this._operations.current(id);
    return owner ? failure('conflict', `Workflow ${owner.id} (${owner.phase}) owns this mission. Wait for it to finish or confirm its stop before restarting.`) : null;
  }

  /** Observe the filesystem and configuration before locking, then recheck authority in admission. */
  private async prepareAdmission(request: BoardCommandRequest): Promise<AdmissionPreparation | ApplicationOutcome<unknown>> {
    const loaded = await this._operations.readOnly(() => this._missions.load(missionId(request.missionId)));
    if (loaded.kind === 'unavailable') { return failure('unavailable', loaded.reason); }
    if (loaded.kind === 'missing' && request.kind !== 'draft:create') { return failure('unavailable', 'Mission authority could not find this mission'); }
    if (loaded.kind === 'found') {
      if (loaded.mission.repositoryId !== this._repository) { return failure('unavailable', 'Mission authority could not find this mission'); }
      const refusal = this.admissionEligibility(request, loaded);
      if (refusal) { return admissionRefusalWithReviewGuidance(request, loaded.mission, refusal, this._readReviewCard); }
    }
    if (request.actor !== 'operator' && request.kind === 'active:execute' && this._landedSquash?.(request.missionId)) {
      return failure('conflict', `The payload already landed. Run px integrate ${request.missionId} --recover-landed to finish closeout`);
    }
    const draft = loaded.kind === 'missing' ? await this._draftInput?.(request.missionId) ?? null : null;
    const agent = request.kind === 'active:execute' ? await this.resolveActiveAgent(request, loaded) : null;
    return { agent, draft };
  }

  private async resolveActiveAgent(request: BoardCommandRequest, loaded: MissionLoadResult): Promise<string> {
    if (request.agent) { return request.agent; }
    const owner = loaded.kind === 'found' && loaded.mission.status === 'active' ? loaded.mission.assignee : null;
    if (owner && await this._eligibleAgent(owner)) { return owner; }
    return this._selectAgent(request.missionId);
  }

  private admissionEligibility(request: BoardCommandRequest, loaded: Extract<MissionLoadResult, { kind: 'found' }>): ApplicationOutcome<unknown> | null {
    if (request.missionVersionAtRequest !== undefined && request.missionVersionAtRequest !== loaded.version) {
      return failure('conflict', 'Mission facts changed before admission');
    }
    if (request.missionStatusAtRequest !== undefined && request.missionStatusAtRequest !== loaded.mission.status) {
      return failure('conflict', `Mission status changed: ${loaded.mission.status}`);
    }
    const command = request.kind as WorkflowCommand;
    const reviewMode = request.invocation?.command === 'review' ? reviewOperation(request.invocation.args) : 'enter';
    const { mission } = loaded;
    if (command === 'active:execute') {
      const stopped = workflowStopRefusal(command, mission, false);
      if (stopped) { return failure('conflict', stopped.message, [], failureReason('workflow-stopped', 'lifecycle')); }
    }
    const approvalStop = workflowApprovalRecoveryRefusal(command, mission, reviewMode, request.actor === 'operator');
    if (approvalStop) { return failure('conflict', approvalStop); }
    return workflowEligible(command, loaded.mission, reviewMode, request.actor === 'operator') ? null : rejected('validation', `${command} is not eligible in ${loaded.mission.status}`);
  }
  private async loadForAdmission(request: BoardCommandRequest, id: ReturnType<typeof missionId>, input: DraftInput | null): Promise<MissionLoadResult | ApplicationOutcome<unknown>> {
        let loaded = await this._missions.load(id);
        if (loaded.kind === 'missing' && request.kind === 'draft:create' && this._draftInput) {
          if (!input || input.status !== 'backlog') { return rejected('validation', 'Draft requires a backlog task or an existing backlog mission'); }
          if (request.missionStatusAtRequest !== undefined && request.missionStatusAtRequest !== 'backlog') { return failure('conflict', 'Draft source status changed'); }
          const intake = await new MissionIntakeService(this._missions).execute({ operationId: `${request.operationId}:intake`,
            missionId: id, repositoryId: this._repository, title: input.title, labels: input.labels, rawStatus: input.status,
            capabilities: new Set(['mission:intake']), idempotencyKey: `${request.operationId}:intake` });
          if (intake.status !== 'completed') { return intake; }
          loaded = await this._missions.load(id);
        }
    return loaded;
  }
  private async accept(request: BoardCommandRequest, loaded: Extract<Awaited<ReturnType<MissionTransitionStore['load']>>, { kind: 'found' }>, key: string, command: WorkflowCommand, selection: string | null, reviewOperatorResume: ReviewOperatorResumePermit | null): Promise<WorkflowAdmission> {
        const now = new Date().toISOString();
        const selectedRoute = selection && !request.agent ? parseAgentRoute(selection) : undefined;
        const agent = selectedRoute?.agent ?? selection;
        let operation: WorkflowOperation = { ...workflowOperation({
          id: request.operationId, repositoryId: this._repository, missionId: loaded.mission.id,
          requestKey: key, command, generation: 0, phase: 'accepted', providerStarted: false, agent,
          reviewer: request.reviewer ?? null, originalStatus: loaded.mission.status,
          previousAssignee: loaded.mission.assignee, owner: null, createdAt: now, updatedAt: now, reason: null,
        }), actor: request.actor, invocation: request.invocation, requestedAgent: request.agent, preferredAgent: selectedRoute ? false : request.preferredAgent,
          agentRoute: request.agentRoute ?? selectedRoute, activityActor: request.activityActor, reviewOperatorResume: reviewOperatorResume ?? undefined };
        if (command === 'active:execute' && agent) {
          const activation = await new ExecutionStartService(this._missions).start(loaded.mission.id, agent, operation.id, loaded.version);
          operation = { ...operation, activationVersion: activation.version };
        }
        if (command === 'review:submit') {
          const version = await beginAdmittedReviewPreparation(loaded.mission,
            { store: this._missions, lifecycle: new MissionLifecycleService(this._missions) }, reviewOperatorResume);
          // Admission's own atomic lane transition preserves the checked recovery facts.
          if (reviewOperatorResume && version !== null) { operation = { ...operation,
            reviewOperatorResume: { ...reviewOperatorResume, missionVersion: version } }; }
        }
        await this._operations.insert(operation);
        await this._operations.activity.publish(executionActivity(operation, 'running', 'preparing workflow', operation.owner, this._revision()), operation.id);
        return { status: 'accepted' as const, operation };
  }
  operation(id: string): Promise<WorkflowOperation | null> {
    return this._operations.readOnly(() => this._operations.get(id));
  }
  current(mission: string): Promise<WorkflowOperation | null> {
    return this._operations.readOnly(() => this._operations.current(mission));
  }
  async reserveLaunch(id: string): Promise<boolean> {
    const launcher = this._processes.identity();
    return this._operations.transaction(async () => {
      const operation = await this._operations.get(id);
      if (!operation || operation.phase !== 'accepted' || operation.owner) { return false; }
      if (operation.launcher && await this._processes.alive(operation.launcher) !== false) { return false; }
      await this._operations.replace({ ...operation, launcher }, operation.generation);
      return true;
    });
  }

  /** Only the worker that claims the operation may start external work. */
  async run(id: string, execute?: (_request: BoardCommandRequest) => Promise<ApplicationOutcome<unknown>>): Promise<void> {
    const owner = this._processes.identity();
    const operation = await this._operations.transaction(async () => {
      const pending = await this._operations.get(id);
      if (!pending || pending.phase !== 'accepted' || pending.owner) { return null; }
      const claimed = { ...pending, ...claimWorkflow(pending, owner, new Date().toISOString()) };
      await this._operations.replace(claimed, pending.generation);
      await this._operations.activity.publish(executionActivity(claimed, 'running', 'preparing workflow', owner, this.revisionFor(claimed.id)), claimed.id);
      return claimed;
    });
    if (!operation) { return; }
    const request: BoardCommandRequest = {
      operationId: operation.id, missionId: operation.missionId, kind: operation.command,
      capabilities: new Set([operation.command]), agent: operation.command === 'active:execute' ? operation.agent : operation.requestedAgent ?? null, preferredAgent: operation.preferredAgent, reviewer: operation.reviewer,
      agentRoute: operation.agentRoute,
      actor: workflowOperationActor(operation), activityActor: operation.activityActor, detached: false,
    };
    let outcome: ApplicationOutcome<unknown>;
    try { outcome = await (execute ?? (r => this._dispatcher.dispatch(r)))(request); }
    catch (error) { outcome = failure('execution', message(error)); }
    const outcomeReason = outcome.error?.message ?? null;
    let retainedBlocker: string | null = null;
    if (genericWorkflowExit(outcome.error)) {
      try { retainedBlocker = actionableBlocker(await this._operations.activity.loadMissionCurrentWork(operation.missionId), operation.id); }
      catch { /* Preserve the original failure when retained activity is unavailable. */ }
    }
    await this._operations.transaction(async () => {
      const current = await this._operations.get(id);
      if (!current || current.generation !== operation.generation || current.phase === 'stopping' || !isOpenWorkflow(current)) { return; }
      if (outcome.status !== 'completed' && !current.providerStarted) { await this.compensate(current); }
      const ended = { ...current, ...finishWorkflow(current, operation.generation, outcome.status === 'completed', retainedBlocker ?? outcomeReason, new Date().toISOString()) };
      await this._operations.replace(ended, current.generation);
      await this.publish(ended, ended.phase === 'completed' ? 'ended' : 'blocked', ended.reason ?? 'workflow completed');
      return ended;
    });
  }

  async assertOwner(id: string, generation: number): Promise<void> {
    const current = await this._operations.get(id);
    if (!current) { throw new Error('Workflow owner is missing'); }
    requireWorkflowOwner(current, generation);
  }

  async activity(id: string, generation: number, event: ExecutionActivity, sourceId: string): Promise<void> {
    await this._operations.transaction(async () => {
      const current = await this._operations.get(id);
      if (!current) { throw new Error('Workflow owner is missing'); }
      requireWorkflowOwner(current, generation);
      if (event.operationId !== current.id || event.missionId !== current.missionId) { throw new Error('Activity belongs to another execution'); }
      if (event.workflowBoundary || event.state === 'cancelled' || event.state === 'interrupted'
        || (event.operationGeneration ?? generation) !== generation) {
        throw new Error('Activity does not match the claimed workflow generation or producer state');
      }
      const observed = { ...event, operationGeneration: generation,
        processIdentity: event.processId === current.owner!.pid ? event.processIdentity ?? current.owner!.identity : event.processIdentity };
      await this._operations.activity.publish(observed, sourceId);
    });
  }

  async providerStarted(id: string, generation: number, agent: string): Promise<void> {
    await this._operations.transaction(async () => {
      const current = await this._operations.get(id);
      if (!current) { throw new Error('Workflow owner is missing'); }
      requireWorkflowOwner(current, generation);
      await this._operations.replace({ ...current, providerStarted: true, agent }, generation);
    });
  }

  async startupFailed(id: string, reason: string): Promise<void> {
    await this._operations.transaction(async () => {
      const operation = await this._operations.get(id);
      if (!operation || operation.phase !== 'accepted' || operation.owner) { return; }
      await this.compensate(operation);
      const blocked: WorkflowOperation = { ...operation, phase: 'blocked', reason, updatedAt: new Date().toISOString() };
      await this._operations.replace(blocked, operation.generation);
      await this.publish(blocked, 'blocked', reason);
    });
  }

  private compensate(operation: WorkflowOperation): Promise<void> {
    return new ExecutionStartService(this._missions).compensate(operation);
  }

  async recover(operationId?: string): Promise<void> {
    const operations = await this._operations.readOnly(async () => {
      if (!operationId) { return this._operations.open(); }
      const operation = await this._operations.get(operationId);
      return operation && isOpenWorkflow(operation) ? [operation] : [];
    });
    for (const operation of operations) {
      if (operation.phase === 'stopping') { continue; }
      if (operation.phase === 'accepted' && !operation.owner) {
        if (operation.launcher && await this._processes.alive(operation.launcher) !== false) { continue; }
        try { await this._processes.launch(operation.id); } catch { /* try on next pass */ }
      } else if (operation.owner) {
        let liveness = await this._processes.alive(operation.owner);
        if (liveness === false && this._processes.effectsSettled && !await this._processes.effectsSettled(operation)) { liveness = null; }
        if (liveness === true) { continue; }
        await this._operations.transaction(async () => {
          const current = await this._operations.get(operation.id);
          if (!current || current.generation !== operation.generation || current.phase === 'stopping' || !isOpenWorkflow(current)) { return; }
          const interrupted = { ...current, ...loseWorkflowOwner(current, current.generation, liveness === false ? false : null, new Date().toISOString()) };
          await this._operations.replace(interrupted, current.generation);
          await this.publish(interrupted, interrupted.phase === 'interrupted' ? 'interrupted' : 'blocked', interrupted.reason!);
        });
      }
    }
  }

  async stop(mission: string, operationId?: string): Promise<ApplicationOutcome<unknown>> {
    const stopping = await this._operations.transaction(async () => {
      const current = await this._operations.current(mission);
      if (!current || operationId && current.id !== operationId) { return null; }
      const next = { ...current, ...requestWorkflowStop(current, new Date().toISOString()) };
      await this._operations.replace(next, current.generation);
      await this.publish(next, 'running', 'waiting for owned workflow to stop');
      return next;
    });
    if (!stopping) { return completed({ stopped: true }); }
    const pendingGuidance = `Inspect px history ${mission} list for surviving executions. Manually terminate a surviving process only after verifying its current start identity matches the retained workflow or run identity, then rerun px stop ${mission}.`;
    const [ownerStopped, launcherStopped] = await Promise.all([
      stopping.owner ? this._processes.stop(stopping.owner) : true,
      stopping.launcher ? this._processes.stop(stopping.launcher) : true,
    ]);
    if (this._processes.stopEffects && !await this._processes.stopEffects(stopping)) {
      return this.pendingStop(stopping, `Stop is pending: attributed execution termination is unconfirmed. ${pendingGuidance}`);
    }
    if (this._processes.effectsSettled && !await this._processes.effectsSettled(stopping)) {
      return this.pendingStop(stopping, `Stop is pending: external execution is not yet reconciled; replacement is refused. ${pendingGuidance}`);
    }
    if (!ownerStopped && stopping.owner && await this._processes.alive(stopping.owner) !== false) {
      return this.pendingStop(stopping, `Stop is pending: termination is unconfirmed; replacement is refused. ${pendingGuidance}`);
    }
    if (!launcherStopped && stopping.launcher && await this._processes.alive(stopping.launcher) !== false) {
      return this.pendingStop(stopping, `Stop is pending: launcher termination is unconfirmed. ${pendingGuidance}`);
    }
    await this._operations.transaction(async () => {
      const current = await this._operations.get(stopping.id);
      if (current?.phase === 'stopped') { return; }
      if (!current || current.generation !== stopping.generation || current.phase !== 'stopping') { throw new Error('Stop ownership changed'); }
      const stopped = { ...current, ...settleWorkflowStop(current, new Date().toISOString()) };
      await this._operations.replace(stopped, current.generation);
      // Retain the fence that the administrative settlement revoked.
      await this.publish({ ...stopped, generation: current.generation }, 'cancelled', 'workflow stopped; mission retained');
    });
    return completed({ stopped: true, operationId: stopping.id });
  }

  private async pendingStop(stopping: WorkflowOperation, reason: string): Promise<ApplicationOutcome<unknown>> {
    await this._operations.transaction(async () => {
      const current = await this._operations.get(stopping.id);
      if (current?.phase !== 'stopping' || current.generation !== stopping.generation) { return; }
      await this._operations.replace({ ...current, reason, updatedAt: new Date().toISOString() }, current.generation);
    });
    return failure('conflict', reason);
  }

  private async publish(operation: WorkflowOperation, state: ExecutionActivity['state'], summary: string): Promise<void> {
    await this._operations.activity.publish(executionActivity(operation, state, summary, operation.owner, this.revisionFor(operation.id)), operation.id);
  }

}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }

function genericWorkflowExit(error: ApplicationError | undefined): boolean {
  const reason = error?.failureReason;
  return reason?.version === 1 && reason.code === 'process-failed' && reason.source === 'process'
    && reason.context?.workflowOperationExit === true;
}

function actionableBlocker(snapshots: readonly ExecutionActivitySnapshot[], operationId: string): string | null {
  const snapshot = snapshots.find(item => item.operationId === operationId);
  const event = [...(snapshot?.frames ?? [])].reverse()
    .find(frame => frame.event.state === 'blocked' && frame.event.blockedReason)?.event;
  return event?.blockedReason?.trim() || null;
}
