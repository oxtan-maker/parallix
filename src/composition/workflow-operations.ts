import { withRepositoryBindings } from '../adapters/config/repository-binding.js';
import { reviewWorkflowInput } from '../adapters/review/review-cli-flags.js';
import { parseIntegrateCliRequest } from '../interfaces/cli/integrate.js';
import { retainedRecoveryOutcome, workflowFailureEvidence } from './workflow-failure-evidence.js';
import { listRecoveryEvidence } from '../application/recovery-evidence.js';
import { REBOUND_OUTCOME_EVENT, type ReboundOutcomeRecord } from '../application/rebound-telemetry.js';
import { requireWorkflowOwner, type WorkflowOperation } from '../domain/workflow-operation.js';
import { resolveDatabasePath } from '../adapters/sqlite/database-path-resolver.js';
import { ACTIVE_WORKFLOW_OBSERVATION_MS, type workflowCliObserver } from './workflow-cli.js';
import { resolveMissionRepository, type ResolvedMissionRepository } from '../adapters/cli/commands/mission-terminal-resources.js';
import type { createMissionTerminalCapability } from './mission-terminal-capability.js';
import { missionLabels, type MissionId } from '../domain/mission.js';
import { createCommandExitToken } from '../application/command-exit.js';
import { completed, failure } from '../application/contracts.js';
import { failureReason } from '../domain/failure-reason.js';
import { hasMissionWriteAuthorization } from '../application/ports/mission-write-authorization.js';
import { configureMissionWriteAuthorization } from '../application/ports/mission-write-authorization.js';
import { randomUUID } from 'node:crypto';
import { hostWorkflowExecutor } from './mission-terminal.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { BoardCommandRequest, BoardCommandDispatcher, BoardCommandResult } from '../application/controller/board-command.js';
import { WorkflowOperationService } from '../application/workflow-operation-service.js';
import { workflowOperationActor, type WorkflowOperationRecord } from '../application/ports/workflow-operation.js';
import { SqliteDatabaseAdapter } from '../adapters/sqlite/database-adapter.js';
import { SqliteWorkflowOperationStore } from '../adapters/sqlite/workflow-operation-store.js';
import { SqliteOperationalHistoryRepository } from '../adapters/sqlite/operational-history-repository.js';
import { WorkflowProcessAdapter } from '../adapters/process/workflow-process.js';
import { cliInvocation, type CliInvocation } from '../adapters/process/cli-invocation.js';
import { resolveWorktree } from '../adapters/git/worktree.js';
import { observeMissionCheckout } from '../adapters/git/mission-execution-context.js';
import { findLandedSquashOnBaseBranch } from '../adapters/cli/commands/landed-squash.js';
import { openRunCapture } from '../adapters/filesystem/run-history-store.js';
import { processLivenessObservation } from '../adapters/process/process-liveness.js';
import { resolveConfiguredCredentialRedactor } from '../application/recovery-evidence.js';
import { stripTerminalControl } from '../application/run-history.js';
import type { createProductionApplicationServices } from './application-services.js';
import { createMissionStore } from './mission-persistence.js';
import { startWorkflowRecovery } from './workflow-recovery.js';
import { git } from '../adapters/git/git.js';
import { createReviewLivenessReader } from './review-liveness.js';
import { workflowExecutionConfiguration } from './config.js';
import type { MissionCard } from '../application/projections/mission-board.js';

interface WorkflowOperationOptions {
  readonly cli?: CliInvocation;
  readonly observe?: Parameters<typeof workflowCliObserver>[1] | false;
  readonly eligible?: (_agent: string) => Promise<boolean>;
  readonly missionRepository?: ResolvedMissionRepository;
  readonly readReviewCard?: (_id: MissionId) => Promise<MissionCard | null>;
}

/** Admission owns a dedicated connection, never the HTTP graph's shared handle. */
export async function composeWorkflowOperations(root: string, configuration: ParallixConfiguration, dispatcher: BoardCommandDispatcher,
  dbPath: string, select: (_slug: string) => Promise<string>, options: WorkflowOperationOptions = {}) {
  const { cli = cliInvocation(process.argv[1]), observe, eligible, readReviewCard } = options;
  const missionRepository = options.missionRepository ?? resolveMissionRepository(root);
  const db = new SqliteDatabaseAdapter(configuration);
  // Do not block the HTTP loop behind a worker's SQLite writer.
  await db.open({ path: dbPath, busyTimeoutMs: 0 });
  const repository = missionRepository.id;
  let terminal: ReturnType<typeof createMissionTerminalCapability> | undefined;
  const loadTerminal = async () => {
    if (!terminal) {
      const { createMissionTerminalCapability } = await import('./mission-terminal-capability.js');
      terminal ??= createMissionTerminalCapability(root, configuration, undefined, missionRepository);
    }
    return terminal;
  };
  // Recovery needs terminal resources only when an operation has effects to
  // reconcile. An empty intent store must not initialize provider rendering.
  const terminalFactory = observe === false ? undefined : (await import('./mission-terminal-capability.js')).createMissionTerminalCapability;
  // The supervisor publishes coordinator bytes at repository.root, even
  // after landing. Only recovery and historical readers need legacy stores.
  let coordinator: typeof terminal;
  const observedTerminal = () => coordinator ??= terminalFactory!(root, configuration, () => null, missionRepository);
  const retainedAgents = async (operation: WorkflowOperation) => {
    const history = (await loadTerminal()).history(operation.missionId);
    if (!history.ok) { return null; }
    return history.runs.filter(({ record }) => record.operationId === operation.id && record.captureKind === 'agent'
      // Legacy captures carry the operation ID without its producer generation.
      && (record.operationGeneration ?? operation.generation) === operation.generation);
  };
  const supervised = new Set<string>();
  let settlementError: unknown;
  const pending = new Set<Promise<void>>();
  const processes: WorkflowProcessAdapter = new WorkflowProcessAdapter(cli, root, configuration, async operation => {
    const agents = await retainedAgents(operation);
    return agents !== null && agents.every(run => run.execution === 'stopped' && !run.executionProbeUnavailable);
  }, async operation => {
    const agents = await retainedAgents(operation);
    if (!agents) { return false; }
    const settled = await Promise.all(agents.filter(run => run.execution !== 'stopped' || run.executionProbeUnavailable).map(async run => {
      const execution = run.record.execution;
      return Boolean(execution?.processIdentity && await processes.stop({ pid: execution.pid, identity: execution.processIdentity }));
    }));
    return settled.every(Boolean);
  }, observe === false ? undefined : id => {
    // The same worker as the detached host, with its own store connection.
    // The CLI remains responsive to interrupts while the executor runs.
    const runId = `workflow-${randomUUID()}`;
    supervised.add(runId);
    const task = runWorkflowWorker(id, root, configuration, false, undefined, { foreground: { cli, runId, missionRepository } })
      .then(() => {}, error => service.startupFailed(id, error instanceof Error ? error.message : String(error)))
      .catch(error => { settlementError = error; })
      .finally(() => pending.delete(task));
    pending.add(task);
  });
  const operations = new SqliteWorkflowOperationStore(db, repository);
  const observer = observe === false ? undefined : (await import('./workflow-cli.js')).workflowCliObserver;
  const service: WorkflowOperationService = new WorkflowOperationService(operations, createMissionStore(db), dispatcher, processes, repository,
    select, async () => {
      if (settlementError) { throw settlementError; }
      await new Promise(resolve => setTimeout(resolve, ACTIVE_WORKFLOW_OBSERVATION_MS));
    }, async slug => {
      const { findTaskFile, getTaskFrontmatterValue, getTaskLabels, getTaskStatus } = await import('../adapters/backlog/backlog.js');
      const file = findTaskFile(slug, root);
      if (!file) { return null; }
      return { title: String(getTaskFrontmatterValue(file, 'title') ?? slug), labels: missionLabels(getTaskLabels(file)), status: String(getTaskStatus(file) ?? 'backlog') };
    }, observe === false ? undefined : observer!({
      history: mission => observedTerminal().history(mission),
      page: (mission, request) => observedTerminal().page(mission, request),
    }, observe, undefined, undefined, operations.activity, undefined, supervised), undefined, eligible, () => {
      const head = git(['-C', root, 'rev-parse', 'HEAD']);
      return head.status === 0 ? head.stdout.trim() : null;
    }, createReviewLivenessReader({ operatorState: { db }, mission: { repositoryId: repository }, missionRepository }, root, configuration),
    mission => findLandedSquashOnBaseBranch(root, mission), readReviewCard);
  const failureEvidence = async (operation: WorkflowOperationRecord) => {
    const history = (await loadTerminal()).history(operation.missionId);
    let gates: ReturnType<typeof listRecoveryEvidence> = [];
    let outcomes: ReboundOutcomeRecord[] = [];
    try { gates = listRecoveryEvidence({ cwd: resolveWorktree(operation.missionId) ?? root, missionId: operation.missionId }); } catch { /* Evidence may be unavailable. */ }
    try {
      const entries = await new SqliteOperationalHistoryRepository(db).findByTypeForMission(REBOUND_OUTCOME_EVENT, operation.missionId);
      outcomes = entries.flatMap(entry => retainedRecoveryOutcome(entry.eventData, repository));
    } catch { /* Missing telemetry must not imply recovery exhaustion. */ }
    return workflowFailureEvidence(operation, history.ok ? history.runs.map(run => run.record) : [], gates, outcomes, history.ok);
  };
  return { service, missionRepository, close: async () => {
    // A surviving descendant may hold the executor pipes after a pending stop.
    // Bound the final drain just like the CLI's retained-output wait.
    let timer: NodeJS.Timeout | undefined;
    try {
      if (pending.size) {
        await Promise.race([Promise.all(pending), new Promise(resolve => { timer = setTimeout(resolve, 2000); })]);
      }
    } finally { clearTimeout(timer); await db.close(); }
  }, operations, failureEvidence };
}

/** The independent supervisor owns capture; executor stdio never uses HTTP IPC. */
interface WorkerDependencies {
  readonly foreground?: { cli: CliInvocation; runId: string; missionRepository: ResolvedMissionRepository };
  readonly compose?: typeof composeWorkflowOperations;
  readonly capture?: typeof openRunCapture;
  readonly host?: typeof hostWorkflowExecutor;
  readonly context?: typeof observeMissionCheckout;
}
export async function runWorkflowWorker(id: string, root: string, configuration: ParallixConfiguration, execute = false, createGraph: typeof createProductionApplicationServices = async (...args) => {
    const { createProductionApplicationServices } = await import('./application-services.js');
    return createProductionApplicationServices(...args);
  }, dependencies: WorkerDependencies = {}): Promise<number> {
  return withRepositoryBindings(configuration, () => runOwnedWorker(id, root, configuration, execute, createGraph, dependencies));
}

async function runOwnedWorker(id: string, root: string, configuration: ParallixConfiguration, execute: boolean,
  createGraph: typeof createProductionApplicationServices, dependencies: WorkerDependencies): Promise<number> {
  // Supervisors and duplicate executors use only the intent store. Build the
  // complete graph after the executor has won the authoritative claim.
  const raw: BoardCommandDispatcher = { canExecute: () => false, dispatch: async () => failure('unavailable', 'Supervisor cannot execute commands') };
  const owned = await (dependencies.compose ?? composeWorkflowOperations)(root, configuration, raw, resolveDatabasePath({ configuration }),
    async () => { throw new Error('Workers cannot admit commands'); },
    { observe: false, missionRepository: dependencies.foreground?.missionRepository });
  try {
    const operation = await owned.service.operation(id);
    if (!operation) { throw new Error('Unknown workflow operation'); }
    if (execute) {
      await owned.service.run(id, (request, revision) => executeWorkflowCommand(id, operation, request, owned.service,
        root, configuration, createGraph, owned.missionRepository, revision));
      return (await owned.service.operation(id))?.phase === 'completed' ? 0 : 1;
    }
    if (!await owned.service.reserveLaunch(id, !!dependencies.foreground)) { return 0; }
    return await superviseWorkflow(id, operation, owned.service, root, configuration, dependencies, owned.missionRepository);
  } catch (error) {
    await owned.service.startupFailed(id, error instanceof Error ? error.message : String(error)).catch(() => {});
    throw error;
  } finally { await owned.close(); }
}


/** The supervisor captures one reserved executor and reconciles executor exits. */
async function superviseWorkflow(id: string, operation: WorkflowOperationRecord,
  service: WorkflowOperationService, root: string, configuration: ParallixConfiguration, dependencies: WorkerDependencies,
  repository: ResolvedMissionRepository): Promise<number> {
  const runId = dependencies.foreground?.runId ?? `workflow-${randomUUID()}`;
  const capture = (dependencies.capture ?? openRunCapture)({
    // History and terminal identity belong to the owning repository even
    // when the mission checkout disappears during landing. Resolve the live
    // execution checkout separately just before launching the executor.
    worktree: root, repositoryRoot: repository.root,
    identity: { repositoryId: operation.repositoryId, missionId: operation.missionId, role: operation.command.split(':')[0], family: null, attempt: null },
    runId, captureKind: 'coordinator', terminalHost: 'pipe',
    supervisorLiveness: processLivenessObservation,
    redactor: resolveConfiguredCredentialRedactor(configuration.runtime.credentialRedactor),
  });
  capture.correlateOperation(operation.id);
  const checkout = executionCheckout(operation, root, configuration, dependencies);
  if (!checkout.ok) {
    // Settle before any merge or push: the executor never starts against a guessed checkout.
    capture.write('stdout', Buffer.from(`${checkout.reason}\n`));
    await service.startupFailed(id, checkout.reason);
    capture.finish({ exitCode: 1, signal: null, omissions: ['Mission execution context was unresolved; no executor started'] });
    return 1;
  }
  const cli = dependencies.foreground?.cli ?? cliInvocation(process.argv[1]);
  let result: Awaited<ReturnType<typeof hostWorkflowExecutor>>;
  try { result = await (dependencies.host ?? hostWorkflowExecutor)(cli, operation, checkout.root, runId, capture, configuration, { repositoryKey: repository.key }); }
  catch (error) {
    await service.startupFailed(id, error instanceof Error ? error.message : String(error));
    capture.finish({ exitCode: 1, signal: null, omissions: ['Workflow host failed before execution'] });
    throw error;
  }
  try {
    // The failure report reads the retained transcript as soon as the operation settles.
    capture.finish({ ...result, sources: [{ kind: 'terminal-bytes', path: 'stdout', covers: 'complete workflow process output, including inherited child stdio', complete: true }], omissions: [] });
  } finally {
    await service.startupFailed(id, `Workflow executor exited before claiming ownership (exit ${result.exitCode ?? result.signal ?? 'unknown'})`);
    await service.recover(id);
  }
  return result.exitCode ?? 1;
}


/** Mission execution context is independent of the admitting console checkout. */
function executionCheckout(operation: WorkflowOperationRecord, root: string,
  configuration: ParallixConfiguration, dependencies: WorkerDependencies): { ok: true; root: string } | { ok: false; reason: string } {
  if (operation.command === 'draft:create') { return { ok: true, root }; }
  // The host checkout only locates the repository. The integration executor
  // resolves the receiving checkout after acquiring its claim.
  const resolved = (dependencies.context ?? observeMissionCheckout)(operation.missionId, root, configuration,
    git, (baseWorktree, slug) => findLandedSquashOnBaseBranch(baseWorktree, slug));
  if (!resolved.ok) { return resolved; }
  const missionWorktree = resolved.missionWorktree;
  if (!missionWorktree) {
    if (operation.command === 'integrate:merge' && workflowOperationActor(operation) === 'operator') { return { ok: true, root }; }
    return { ok: false, reason: `Mission ${operation.missionId}: its landing is proven on ${resolved.baseBranch}, but no mission checkout remains. Run px integrate ${operation.missionId} --recover-landed to finish closeout.` };
  }
  return { ok: true, root: missionWorktree };
}


// A pre-migration operation can still be waiting for its executor after an upgrade.
// Keep its options, but bind execution to the admitted Mission and actor.
function lifecycleHost(operation: WorkflowOperationRecord, request: BoardCommandRequest,
  exit: (_code: number, _reason?: string | null) => never, errorFn: (_message: string) => void) {
  if (request.kind !== 'review:submit' && request.kind !== 'integrate:merge') { return undefined; }
  const legacy = operation.invocation;
  return {
    operatorReview: request.kind === 'review:submit' && request.actor === 'operator',
    reviewInput: legacy?.command === 'review' ? reviewWorkflowInput(legacy.args) : operation.reviewInput,
    integrateNoGate: legacy?.command === 'integrate' ? parseIntegrateCliRequest([...legacy.args]).noGate : operation.integrateNoGate,
    exit, errorFn,
  };
}

/** Executing owner composes providers only after winning the durable claim. */
async function executeWorkflowCommand(id: string, operation: WorkflowOperationRecord,
  request: BoardCommandRequest, service: WorkflowOperationService, root: string, configuration: ParallixConfiguration,
  createGraph: typeof createProductionApplicationServices, missionRepository: ResolvedMissionRepository, activityRevision: string | null) {
  const current = await service.operation(id);
  if (!current) { throw new Error('Workflow ownership missing'); }
  configuration = workflowExecutionConfiguration(configuration, id, current.generation);
  // Bind progress when composing the application service: the controller's
  // service delegate owns these events, rather than its fallback renderer.
  const { renderActiveProgress } = await import('../adapters/cli/commands/active.js');
  const { log } = await import('../application/presentation/cli-format.js');
  const diagnostics: string[] = [];
  let workflowExit: number | undefined;
  const exit = (code = 0, reason?: string | null): never => {
    workflowExit = code;
    if (reason && diagnostics.length === 0) { diagnostics.push(reason); }
    throw createCommandExitToken();
  };
  const legacy = current.invocation;
  const graph = await createGraph(root, event => {
    if (event.phase === 'draft-log') { log.plain(event.message); }
    else if (event.phase === 'draft-error') { diagnostics.push(event.message); log.plainError(event.message); }
    else if (request.kind === 'active:execute') { renderActiveProgress(event, log.info); }
  }, {
    configuration, missionRepository, activityRevision, inheritWorkflowAuthorization: false,
    lifecycleHost: lifecycleHost(current, request, exit, message => { diagnostics.push(message); log.plainError(message); }),
    draftHost: request.kind === 'draft:create' ? {
      fromCaller: request.actor !== 'board' && operation.draftFromCaller === true,
      // Preserve the published refusal through the controller's abort boundary (PX-0109).
      exit: (code = 1) => exit(code),
    } : undefined,
  });
  try {
    const controller = graph.presentationCapabilities?.commandController;
    if (!controller) { throw new Error('Workflow authority is unavailable'); }
    configureMissionWriteAuthorization({ operationId: id, generation: current.generation, start: current, providerStarted: agent => service.providerStarted(id, current.generation, agent), activity: (event, sourceId) => service.activity(id, current.generation, event, sourceId), assert: async (mission, read) => {
      if (mission !== operation.missionId) { throw new Error('Workflow cannot mutate another mission'); }
      if (read) {
        const owner = await read(id);
        if (!owner) { throw new Error('Workflow owner missing'); }
        requireWorkflowOwner(owner, current.generation);
      } else { await service.assertOwner(id, current.generation); }
    } });
    // Includes legacy draft intents admitted before typed CLI selection.
    if (legacy && (legacy.command === 'rebase' || legacy.command === 'draft')) {
      const { run } = await import('./create-cli.js');
      const captured: string[] = [];
      const status = await run([legacy.command, ...legacy.args], { baseCwd: root, configuration, operatorInvocation: request.actor === 'operator',
        error: text => { captured.push(text); return log.plainError(text); } });
      return status === 0 ? completed({ operationId: id })
        : nestedCommandExitFailure(status, captured, resolveConfiguredCredentialRedactor(configuration.runtime.credentialRedactor));
    }
    const result = await controller.dispatch(request);
    return settleCommand(request, result, workflowExit, diagnostics, configuration);
  }
  finally { configureMissionWriteAuthorization(null); await graph.operatorState.close(); }
}


function settleCommand(request: BoardCommandRequest, result: BoardCommandResult, workflowExit: number | undefined,
  diagnostics: string[], configuration: ParallixConfiguration) {
  const redactor = resolveConfiguredCredentialRedactor(configuration.runtime.credentialRedactor);
  if (workflowExit === 0 && request.kind !== 'draft:create') { return completed({ operationId: request.operationId }); }
  if (workflowExit !== undefined) {
    return nestedCommandExitFailure(workflowExit, diagnostics, redactor);
  }
  if ((request.kind === 'review:submit' || request.kind === 'integrate:merge') && result.error?.kind === 'execution') {
    return nestedCommandExitFailure(1, [...diagnostics, result.error.message], redactor);
  }
  return result;
}

/**
 * A nested workflow command's own refusal is the attributable cause: the generic
 * exit status alone becomes unattributable once its terminal capture rotates away.
 * Keep the structured process-failed marker so settlement still prefers a retained
 * actionable activity blocker over this outcome.
 */
export function nestedCommandExitFailure(status: number, captured: readonly string[],
  redactor: ((_: string) => string) | null = null): import('../application/contracts.js').ApplicationOutcome<unknown> {
  // Normalize the controls the failure readback removes before redacting and
  // retaining: a terminal control interrupting a credential would otherwise
  // split it past the contiguous pattern, and the summary's broader stripping
  // would reconstitute the unredacted credential in plain text (PX-0109).
  const retained = captured.map(stripTerminalControl).map(text => (redactor ? redactor(text) : text)).map(text => text.trim()).filter(text => text.length > 0);
  // The published narrative is the cause: a bounded diagnostic published
  // before the hook's status summary rides along beside that context instead
  // of the last message replacing it (PX-0109).
  return failure('execution', retained.join('; ') || `Workflow exited with status ${status}`, [],
    failureReason('process-failed', 'process', { workflowOperationExit: true, exitCode: status }));
}

export const workflowAttachmentSystem = { composeWorkflowOperations, startWorkflowRecovery };

/** One shared owner boundary for the CLI, TUI and web graph. */
export async function attachWorkflowOperations(root: string, configuration: ParallixConfiguration,
  graph: Awaited<ReturnType<typeof createProductionApplicationServices>>, recover = false,
  progress?: import('../application/controller/board-command.js').BoardProgressSink, reviewAdmission?: WorkflowOperationOptions['readReviewCard']) {
  if (hasMissionWriteAuthorization()) { return graph; }
  const capabilities = graph.presentationCapabilities;
  const dbPath = (graph.operatorState.db as SqliteDatabaseAdapter | null)?.getPath();
  if (!capabilities || !dbPath) { return graph; }
  const owned = await workflowAttachmentSystem.composeWorkflowOperations(root, configuration, capabilities.commandController, dbPath, async slug => {
    const selected = await graph.executePorts.agentExecution.select?.(slug);
    if (!selected) { throw new Error('No configured execute agent'); } return selected;
  }, {
    observe: progress,
    eligible: agent => graph.executePorts.agentExecution.eligible(agent),
    missionRepository: graph.missionRepository,
    readReviewCard: reviewAdmission ?? (id => capabilities.boardProjection.buildMissionCard(id, { freshReviewEntry: true })),
  });
  const { workflowFailureController } = await import('./workflow-cli.js');
  const { missionId } = await import('../domain/mission.js');
  const controller = workflowFailureController(owned.service, id => owned.service.operation(id), owned.failureEvidence, mission => owned.service.current(mission),
    // The shared admitted-action resolver: the same recovery card status and the board render.
    async mission => {
      try { return (await capabilities.boardProjection.buildMissionCard(missionId(mission)))?.reviewRecovery?.guidance ?? null; }
      catch { return null; } // Guidance never replaces the recorded failure.
    });
  const recovery = recover ? workflowAttachmentSystem.startWorkflowRecovery(root, configuration) : null;
  return { ...graph,
    presentationCapabilities: { ...capabilities, commandController: controller,
      tui: { ...capabilities.tui, commandController: controller, commandControllerFactory: () => controller } },
    operatorState: { ...graph.operatorState, close: async () => {
      try { await recovery?.close(); }
      finally { try { await owned.close(); } finally { await graph.operatorState.close(); } }
    } },
  };
}
