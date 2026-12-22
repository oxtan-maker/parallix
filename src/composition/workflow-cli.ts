import { reviewWorkflowInput } from '../adapters/review/review-cli-flags.js';
import { reviewOperation } from '../domain/review-command-policy.js';
import { isOpenWorkflow, isWorkflowCommand } from '../domain/workflow-operation.js';
import { isMissionSlugCandidate, missionId } from '../domain/mission.js';
import { workflowFailureSummary, type WorkflowFailureFacts } from '../application/presentation/workflow-failure.js';
import { stripTerminalControl } from '../application/run-history.js';
import { parseAgentRoute } from '../domain/agents.js';
import { formatDraftParseError, parseDraftCliRequest } from '../interfaces/cli/draft.js';
import { parseReviewCliRequest } from '../interfaces/cli/review.js';
import { parseIntegrateCliRequest } from '../interfaces/cli/integrate.js';
import { parseRebaseCliRequest } from '../interfaces/cli/rebase.js';
import { randomUUID } from 'node:crypto';
import type { Command } from '../interfaces/cli/runtime.js';
import type { ProductionApplicationServices } from './application-services.js';
import type { ProductionCapabilities } from './production-capabilities.js';
import { assertWorkflowControl, authorizeMissionWrite, authorizedOperationGeneration, authorizedOperationId,
  hasMissionWriteAuthorization } from '../application/ports/mission-write-authorization.js';
import { inferSlug } from '../adapters/filesystem/mission-utils.js';
import { missionWriteSlug } from '../adapters/filesystem/mission-paths.js';
import type { BoardCommandDispatcher, BoardCommandRequest, BoardCommandResult } from '../application/controller/board-command.js';
import { correlateReviewAdmissionCapture } from './mission-terminal.js';

type OwnedCommand = 'draft' | 'review' | 'rebase' | 'integrate';

function ownedIntent(command: OwnedCommand, args: string[]) {
  // Validate before bypass as well. Bad selectors must not reach admission.
  const review = command === 'review' ? parseReviewCliRequest(args) : null;
  const integration = command === 'integrate' ? parseIntegrateCliRequest(args) : null;
  if (bypassOwnership(command, args)) { return null; }
  switch (command) {
    case 'draft': return draftIntent(args);
    case 'review': return { slug: inferSlug(review?.explicitSlug), reviewInput: reviewWorkflowInput(args) };
    case 'integrate': return { slug: missionWriteSlug(integration?.explicitSlug), integrateNoGate: integration?.noGate };
    case 'rebase': return { slug: inferSlug(parseRebaseCliRequest(args).explicitSlug), invocation: { command, args } };
  }
}

/** Translate the CLI syntax before admitting a workflow. */
export function ownWorkflowCli(registry: Record<string, Command>, open: () => Promise<ProductionApplicationServices>, operatorInvocation = false): void {
  for (const command of ['draft', 'review', 'rebase', 'integrate'] as const) {
    const original = registry[command];
    registry[command] = async (args: string[], options: Record<string, unknown> = {}) => {
      const input = ownedIntent(command, args);
      if (!input) { return original(args, options); }
      const { slug, ...intent } = input;
      if (!slug) { return original(args, options); }
      if (command === 'rebase' && hasMissionWriteAuthorization()) {
        await assertDirectRebaseOwner(slug);
        return original(args, options);
      }
      // Review runs under a detached owner. Losing its observer must not fence
      // the reviewer; explicit stop retains shutdown authority.
      const cancellation = { requested: false, stopOwnedWorkflow: command !== 'review' };
      const interrupt = () => { cancellation.requested = true; };
      // Keep this listener through settlement and graph close. Repeated Ctrl+C
      // requests the same cleanup rather than killing its foreground waiter.
      process.on('SIGINT', interrupt);
      process.on('SIGTERM', interrupt);
      let graph: ProductionApplicationServices | undefined;
      let failed = true;
      try {
        graph = await open();
        if (command === 'rebase' && hasMissionWriteAuthorization()) {
          await assertDirectRebaseOwner(slug);
          const result = await original(args, options);
          failed = false;
          return result;
        }
        await dispatchOwnedCli(command, args, { missionId: slug, ...intent }, graph, cancellation,
          operatorInvocation, options.operatorInvocation === false);
        failed = false;
      } finally {
        if (failed && process.stdout.isTTY) { process.stdout.write('\x1b[?25h\x1b[?1049l\r\x1b[2K'); }
        try { await graph?.operatorState.close(); }
        finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); }
      }
    };
  }
  registry.stop = async (args: string[]) => {
    const slug = inferSlug(args[0]);
    if (!slug) { throw new Error('px stop requires a mission'); }
    const interrupt = () => {};
    process.on('SIGINT', interrupt); process.on('SIGTERM', interrupt);
    let graph: ProductionApplicationServices | undefined;
    try {
      graph = await open();
      const result = await graph.presentationCapabilities?.commandController.dispatch({ operationId: randomUUID(), missionId: slug, kind: 'workflow:stop', actor: operatorInvocation ? 'operator' : 'automation', capabilities: new Set(['workflow:stop']) });
      if (result?.status !== 'completed') { throw new Error(`Stop ${slug}: ${result?.error?.message ?? 'Stop failed'}`); }
      console.log(`Stop ${slug}: owned-work shutdown confirmed; mission and history retained.`);
    } finally {
      try { await graph?.operatorState.close(); }
      finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', interrupt); }
    }
  };
}

type CliIntent = Pick<BoardCommandRequest, 'missionId' | 'invocation' | 'reviewInput' | 'integrateNoGate' | 'draftFromCaller' | 'agent' | 'agentRoute' | 'preferredAgent'>;

// Keep the original command for this caller's failure summary only. The
// workflow record and executor receive semantic options, never this display text.
const cliDisplay = new WeakMap<BoardCommandRequest, string>();

async function dispatchOwnedCli(command: OwnedCommand, args: string[], intent: CliIntent, graph: ProductionApplicationServices,
  cancellation: { requested: boolean; stopOwnedWorkflow: boolean }, operatorInvocation: boolean, policyContinuation: boolean): Promise<void> {
  const presentation = graph.presentationCapabilities;
  if (!presentation) { throw new Error('Workflow admission is unavailable'); }
  // The opened graph binds inherited authority; an agent launch must not start
  // review preparation or integration through the controller either.
  const controlsWorkflow = command === 'review' || command === 'integrate';
  if (controlsWorkflow) { await assertWorkflowControl(() => intent.missionId); }
  const kind = workflowKind(command);
  const slug = intent.missionId;
  const request: BoardCommandRequest = { ...intent, operationId: randomUUID(), kind,
    capabilities: new Set([kind]), cancellation,
    actor: operatorInvocation && !policyContinuation && controlsWorkflow ? 'operator' : 'automation' };
  if (controlsWorkflow) { cliDisplay.set(request, `px ${command} ${args.join(' ')}`); }
  if (intent.reviewInput?.mode === 'enter') { correlateReviewAdmissionCapture(slug, request.operationId); }
  const result = await presentation.commandController.dispatch(request);
  if (cancellation.requested) { throw new Error(result.error?.message ?? 'Workflow interrupted'); }
  await settleOwnedCliDispatch(presentation, slug, result, command === 'review' && operatorInvocation && policyContinuation);
}

// Translate CLI syntax at the edge. Both hosts persist the same typed
// selection and dispatch draft:create through the executor's controller.
function draftIntent(args: string[]) {
  let input;
  try { input = parseDraftCliRequest(args); }
  catch (error) { throw new Error(formatDraftParseError(error as Error)); }
  const { agent, explicitInput } = input;
  // Free-text intake must mint its own identity, even inside another mission.
  const slug = explicitInput && isMissionSlugCandidate(explicitInput) ? explicitInput.toLowerCase() : null;
  const agentRoute = agent ? parseAgentRoute(agent) : undefined;
  return { slug, draftFromCaller: true as const, agent: agentRoute?.agent ?? agent, agentRoute, preferredAgent: !!agent && !agentRoute };
}

async function settleOwnedCliDispatch(presentation: ProductionCapabilities, slug: string, result: BoardCommandResult,
  verdictContinuation: boolean): Promise<void> {
  // A direct verdict has already recorded its decision before requesting a policy continuation.
  if (verdictContinuation && result.error?.kind === 'conflict') {
    const owner = await presentation.commandController.current?.(slug);
    if (owner && isOpenWorkflow(owner)) {
      console.log(`Waiting for workflow ${owner.id} (${owner.phase}) to release ${slug}. Inspect px status ${slug} for the next action.`);
      return;
    }
    if (result.error.failureReason?.code === 'workflow-stopped') {
      const card = await presentation.boardProjection.buildMissionCard(missionId(slug)).catch(() => null);
      console.log(card?.reviewRecovery?.guidance ?? `${result.error.message}. Inspect px status ${slug} for the next action.`);
      return;
    }
  }
  if (result.status !== 'completed') { throw new Error(result.error?.message ?? result.status); }
}

function bypassOwnership(command: string, args: readonly string[]): boolean {
  if (command === 'rebase') { return args.includes('--help'); }
  return hasMissionWriteAuthorization() || args.includes('--help') || args.includes('--dry-run')
    || command === 'integrate' && args.includes('--recover-landed')
    || command === 'review' && !['enter', 'submit'].includes(reviewOperation(args));
}

async function assertDirectRebaseOwner(slug: string): Promise<void> {
  const guidance = `Run px rebase ${slug} from the repository outside the inherited workflow, or inspect px status ${slug}.`;
  const generation = authorizedOperationGeneration();
  if (!authorizedOperationId()?.trim() || generation === null || !Number.isSafeInteger(generation) || generation < 1) {
    throw new Error(`Rebase ${slug} requires a workflow operation ID and generation. ${guidance}`);
  }
  try { await authorizeMissionWrite(slug); }
  catch (error) {
    throw new Error(`Rebase ${slug} could not verify workflow ownership: ${error instanceof Error ? error.message : String(error)}. ${guidance}`);
  }
}
function workflowKind(command: string): 'draft:create' | 'integrate:merge' | 'rebase:run' | 'review:submit' {
  if (command === 'draft') { return 'draft:create'; }
  if (command === 'integrate') { return 'integrate:merge'; }
  if (command === 'rebase') { return 'rebase:run'; }
  return 'review:submit';
}


/** CLI observation follows retained coordinator bytes; it never owns execution. */
export const ACTIVE_WORKFLOW_OBSERVATION_MS = 1_000;
export const IDLE_WORKFLOW_OBSERVATION_MS = 5_000;

export interface WorkflowObservationTiming {
  readonly now: () => number;
  readonly activeMs: number;
  readonly idleMs: number;
}

type WorkflowOperation = import('../domain/workflow-operation.js').WorkflowOperation;
type WorkflowTerminal = Pick<import('../application/ports/mission-terminal.js').MissionTerminalCapability, 'history' | 'page'>;
type CoordinatorRun = import('../application/run-history.js').RunSummary;

interface WorkflowObservationState {
  coordinators: CoordinatorRun[];
  discovered: boolean;
  discoveryFailures: number;
  nextDiscoveryAt: number;
  nextReadAt: number;
  lastOperation: string;
  lastFinished: boolean;
}

interface WorkflowProgressState { last: string; sequence: number }

async function publishWorkflowProgress(operation: WorkflowOperation,
  activity: import('../application/ports/execution-activity.js').ExecutionActivityReadPort | undefined,
  progress: import('../application/controller/board-command.js').BoardProgressSink | undefined,
  state: WorkflowProgressState): Promise<void> {
  const snapshot = (await activity?.loadMissionCurrentWork(operation.missionId))?.[0];
  const event = workflowProgress(operation, state.sequence + 1, snapshot?.frames.at(-1)?.event);
  if (event.message === state.last) { return; }
  state.last = event.message;
  state.sequence += 1;
  progress?.(event);
}

function workflowOperationFingerprint(operation: WorkflowOperation): string {
  return `${operation.id}\0${operation.phase}\0${operation.updatedAt ?? ''}\0${operation.reason ?? ''}`;
}

function workflowObservationInterval(operation: WorkflowOperation, coordinators: readonly CoordinatorRun[], timing: WorkflowObservationTiming): number {
  return isOpenWorkflow(operation) || coordinators.some(run => run.state === 'running') ? timing.activeMs : timing.idleMs;
}

function refreshCoordinatorRuns(terminal: WorkflowTerminal, operation: WorkflowOperation, state: WorkflowObservationState,
  offsets: ReadonlyMap<string, number>, reportLoss: (_key: string, _text: string) => void,
  timing: WorkflowObservationTiming, now: number, supervised: ReadonlySet<string>): boolean {
  const history = terminal.history(operation.missionId);
  if (!history.ok) {
    state.discoveryFailures += 1;
    const retry = Math.min(timing.idleMs, timing.activeMs * 2 ** Math.min(state.discoveryFailures - 1, 8));
    state.nextDiscoveryAt = now + retry;
    state.nextReadAt = state.nextDiscoveryAt;
    return false;
  }
  state.discovered = true;
  state.discoveryFailures = 0;
  // The foreground client may also supervise a distinct executor transcript.
  // Never replay the client's own output capture back into itself.
  const next = history.runs.filter(({ record }) => record.operationId === operation.id
    && record.captureKind === 'coordinator' && (record.supervisorPid !== process.pid || supervised.has(record.runId)));
  for (const key of offsets.keys()) {
    if (!next.some(({ record }) => key.startsWith(`${record.runId}:`))) { reportLoss(key, 'the operation\'s retained output has expired'); }
  }
  state.coordinators = next;
  state.nextDiscoveryAt = now + workflowObservationInterval(operation, next, timing);
  return true;
}

export function workflowCliObserver(terminal: WorkflowTerminal,
  progress?: import('../application/controller/board-command.js').BoardProgressSink,
  write: (_text: string) => void = text => { process.stdout.write(text); },
  interactive = Boolean(process.stdout.isTTY),
  activity?: import('../application/ports/execution-activity.js').ExecutionActivityReadPort,
  timing: WorkflowObservationTiming = { now: Date.now, activeMs: ACTIVE_WORKFLOW_OBSERVATION_MS, idleMs: IDLE_WORKFLOW_OBSERVATION_MS },
  supervised: ReadonlySet<string> = new Set()) {
  const offsets = new Map<string, number>();
  const replay = workflowReplay(write, interactive);
  const lost = new Set<string>();
  const state: WorkflowObservationState = { coordinators: [], discovered: false, discoveryFailures: 0,
    nextDiscoveryAt: 0, nextReadAt: 0, lastOperation: '', lastFinished: true };
  // Retention may drop or expire retained bytes; replay says so instead of
  // skipping silently (TASK-2816). A fresh observer after a restart starts at 0.
  const reportLoss = (key: string, text: string) => {
    const notice = `\n[${key}: ${text}]\n`;
    if (!lost.has(notice)) { lost.add(notice); write(notice); }
  };
  /** Replay one stream from its last offset; `true` once it has ended. */
  const replayStream = (missionId: string, runId: string, stream: 'stdout' | 'stderr'): boolean => {
    const key = `${runId}:${stream}`;
    const after = offsets.get(key) ?? 0;
    const page = terminal.page(missionId, { runId, stream, presentation: 'terminal', after });
    if (!page.ok) {
      if (offsets.has(key)) { reportLoss(key, `output from byte ${after} is no longer retained (${page.error})`); }
      return true;
    }
    if (page.from > after) { reportLoss(key, `bytes ${after}-${page.from} were not retained`); }
    replay(key, page);
    offsets.set(key, page.to);
    return page.atEnd && !page.running;
  };
  const progressState: WorkflowProgressState = { last: '', sequence: 0 };
  return async (operation: WorkflowOperation): Promise<boolean> => {
    await publishWorkflowProgress(operation, activity, progress, progressState);
    const now = timing.now();
    const operationFingerprint = workflowOperationFingerprint(operation);
    const changed = operationFingerprint !== state.lastOperation;
    let interval = workflowObservationInterval(operation, state.coordinators, timing);
    if (!changed && now < state.nextReadAt) { return state.lastFinished; }
    state.lastOperation = operationFingerprint;
    if (!state.discovered || changed || now >= state.nextDiscoveryAt) {
      if (!refreshCoordinatorRuns(terminal, operation, state, offsets, reportLoss, timing, now, supervised)) { return state.lastFinished; }
      interval = workflowObservationInterval(operation, state.coordinators, timing);
    }
    let finished = true;
    // The observing CLI also retains its printed output. Replaying its own
    // capture feeds bytes back into itself and waits on its running record.
    for (const run of [...state.coordinators].reverse()) {
      for (const stream of ['stdout', 'stderr'] as const) {
        finished = replayStream(operation.missionId, run.record.runId, stream) && finished;
      }
    }
    state.lastFinished = finished;
    // A closed operation can still have more than one retained page to drain.
    // Keep paging at the active cadence until every selected stream reaches end.
    state.nextReadAt = now + (finished ? interval : timing.activeMs);
    return state.lastFinished;
  };
}


function workflowProgress(operation: import('../domain/workflow-operation.js').WorkflowOperation, sequence: number, activity?: import('../domain/execution-activity.js').ExecutionActivity) {
  const agent = activity ? activity.agent : null;
  return { operationId: operation.id, sequence, phase: activity?.phase ?? operation.phase,
    message: operation.reason ?? activity?.summary ?? operation.phase,
    timestamp: activity?.occurredAt ?? operation.updatedAt, ...(agent ? { agent } : {}) };
}

function workflowReplay(write: (_text: string) => void, interactive: boolean) {
  const pending = new Map<string, string>();
  return (key: string, page: { text: string; atEnd: boolean; running: boolean }): void => {
    if (interactive) { if (page.text) { write(page.text); } return; }
    const text = (pending.get(key) ?? '') + page.text;
    const cut = page.atEnd && !page.running ? text.length : text.lastIndexOf('\n') + 1;
    // Redirected progress contributes its final frame. Partial lines and
    // escape sequences remain buffered across polls, within a bounded tail.
    const complete = text.slice(0, cut).replace(/\r\n/g, '\n').split('\n')
      .map(line => stripTerminalControl(line.slice(line.lastIndexOf('\r') + 1))).join('\n');
    if (complete) { write(complete); }
    pending.set(key, text.slice(cut).slice(-65536));
  };
}

/** Decorate only CLI outcomes, after the owner's waiter has replayed output. */
export function workflowFailureController(
  controller: BoardCommandDispatcher,
  read: (_id: string) => Promise<import('../application/ports/workflow-operation.js').WorkflowOperationRecord | null>,
  evidence: (_operation: import('../application/ports/workflow-operation.js').WorkflowOperationRecord) => Promise<Partial<WorkflowFailureFacts>> = async () => ({}),
  current?: (_mission: string) => Promise<import('../application/ports/workflow-operation.js').WorkflowOperationRecord | null>,
  guidance?: (_mission: string) => Promise<string | null>,
): BoardCommandDispatcher {
  return {
    canExecute: kind => controller.canExecute(kind),
    ...(controller.admit ? { admit: (request: BoardCommandRequest) => controller.admit!(request) } : {}),
    ...(controller.waitForWorkflow ? { waitForWorkflow: controller.waitForWorkflow.bind(controller) } : {}),
    ...(controller.operation ? { operation: (id: string) => controller.operation!(id) } : {}),
    ...(controller.current ? { current: (mission: string) => controller.current!(mission) } : {}),
    async dispatch<T>(request: BoardCommandRequest) {
      if (!isWorkflowCommand(request.kind) && request.kind !== 'workflow:stop') { return controller.dispatch<T>(request); }
      const stopping = await stoppingWorkflow(request, current);
      const result = await controller.dispatch<T>(request);
      if (result.status === 'completed' || !result.error) { return result; }
      const message = await failureMessage(request, result.error, { read, evidence, guidance }, stopping);
      return { ...result, error: { ...result.error, message } };
    },
  };
}

type WorkflowOperationRecord = import('../application/ports/workflow-operation.js').WorkflowOperationRecord;
async function admittedGuidance(guidance: ((_mission: string) => Promise<string | null>) | undefined, mission: string): Promise<string | undefined> {
  try { return (await guidance?.(mission)) ?? undefined; } catch { return undefined; } // Guidance never replaces the failure.
}
function refusalCause(launched: boolean, error: { readonly kind: string; readonly failureReason?: { readonly code: string } }): string | null {
  if (!launched) { return error.failureReason?.code ?? error.kind; }
  return error.kind !== 'execution' ? error.kind : null;
}
async function failureMessage(request: BoardCommandRequest, error: { readonly kind: string; readonly message: string; readonly failureReason?: { readonly code: string } },
  owners: { read: (_id: string) => Promise<WorkflowOperationRecord | null>; evidence: (_operation: WorkflowOperationRecord) => Promise<Partial<WorkflowFailureFacts>>; guidance?: (_mission: string) => Promise<string | null> },
  stopping: WorkflowOperationRecord | null): Promise<string> {
  let operation: WorkflowOperationRecord | null = null;
  let recorded: Partial<WorkflowFailureFacts> = {};
  try {
    operation = stopping ?? await owners.read(request.operationId);
    if (operation) { recorded = await owners.evidence(operation); }
  } catch { /* Presentation must not replace the original failure. */ }
  // A refusal that never opened an operation is reported as a refusal, not
  // as an invented child exit; its recorded cause stays typed.
  const next = recorded.next ?? await admittedGuidance(owners.guidance, request.missionId);
  return workflowFailureSummary({ mission: request.missionId,
    stage: operation ? `${operation.command} / ${operation.phase}` : `${request.kind} / admission`,
    command: operation?.invocation ? `px ${operation.invocation.command} ${operation.invocation.args.join(' ')}`
      : cliDisplay.get(request) ?? `px ${request.kind.split(':')[0]} ${request.missionId}`,
    output: [], ...recorded, ...(operation === null ? { launched: false } : {}),
    diagnostics: [error.message, ...(recorded.diagnostics ?? [])],
    cause: recorded.cause ?? refusalCause(operation !== null, error),
    ...(next ? { next } : {}) });
}

async function stoppingWorkflow(request: BoardCommandRequest,
  current?: (_mission: string) => Promise<import('../application/ports/workflow-operation.js').WorkflowOperationRecord | null>) {
  try { return request.kind === 'workflow:stop' ? await current?.(request.missionId) ?? null : null; }
  catch { return null; } // Observation must not prevent stop dispatch.
}
