import { reviewOperation } from '../domain/review-command-policy.js';
import { ADMISSION_GENERATION } from '../domain/workflow-operation.js';
import type { WorkflowOperationRecord as WorkflowOperation } from '../application/ports/workflow-operation.js';
import type { ParallixConfiguration } from "../application/ports/configuration.js";
import { randomUUID } from 'node:crypto';
import { constants as osConstants } from 'node:os';
import { AsyncLocalStorage } from 'node:async_hooks';
import { missionId } from '../domain/mission.js';
import { snapshotWorktreeTopology } from '../adapters/git/worktree.js';
import { observeRepositoryIdentity, repositoryIdentityFromWorktrees } from '../adapters/git/repository-identity.js';
import type { ExecutionActivityIntent } from '../application/recording/execution-activity-recorder.js';
import type { NativeMissionTerminalIdentity } from '../adapters/process/mission-terminal-identity.js';
import { resolveConfiguredCredentialRedactor } from '../application/recovery-evidence.js';
import type { RunSource } from '../application/run-history-types.js';
import { loadAdapterConfig } from '../adapters/config/product-config.js';
import { terminalHostConfig } from '../adapters/config/terminal-host-config.js';
import type { TerminalHostConfig } from '../adapters/config/terminal-host-config.js';
import type { TerminalHostAvailability } from '../application/ports/terminal-host-selection.js';
import { selectTerminalHost, selectionAfterLaunchFailure } from '../application/ports/terminal-host-selection.js';
import { inferSlug, isMissionSlugCandidate } from '../adapters/filesystem/mission-utils.js';
import { canonicalMissionRepositoryKey, missionRepositoryKey } from '../adapters/filesystem/mission-repository-key.js';
import { openRunCapture, correlateRunOperation } from '../adapters/filesystem/run-history-store.js';
import type { RunCapture } from '../adapters/filesystem/run-history-store.js';
import { missionTerminalRequest } from '../interfaces/cli/mission-terminal-policy.js';
import { missionSocketPath, prepareTmuxLaunch, probeTmux, reconcileOrphanSessions, superviseTmuxLaunch } from '../adapters/process/tmux-host.js';
import type { TmuxLaunch, TmuxLaunchExit } from '../adapters/process/tmux-host.js';
import type { CliInvocation } from '../adapters/process/cli-invocation.js';
import { observeTmuxLaunchExecution } from '../adapters/process/tmux-launch-execution.js';
import { spawnWorkflowCoordinator } from '../adapters/process/workflow-process.js';
import { processLivenessObservation } from '../adapters/process/process-liveness.js';
import { resolveParallixHome } from '../adapters/storage/storage.js';

/** The mission and identity of a mission operation command, or `null` when it is not one. */
function operationIdentity(command: string, args: string[], target: string) {
  const request = missionTerminalRequest(command, args);
  if (!request || (request.slug && !isMissionSlugCandidate(request.slug))) { return null; }
  const slug = inferSlug(request.slug);
  if (!slug) { return null; }
  // Explicit and branch-pinned requests already routed to their checkout
  // before hosting. Only a contextual recovery or verification needs discovery.
  const topology = request.slug ? undefined : snapshotWorktreeTopology();
  const worktree = topology?.resolveWorktree(slug) ?? target;
  try {
    // The canonical Mission ID is kept as is; an invalid one hosts nothing.
    // A target outside the listing still needs its own repository lookup.
    const entries = topology?.repositoryWorktrees();
    const repository = entries?.some(entry => entry.path === worktree)
      ? repositoryIdentityFromWorktrees(worktree, entries) : observeRepositoryIdentity(worktree);
    const id = missionId(slug);
    return {
      slug, worktree, repositoryRoot: repository.historyRoot, runId: `workflow-${randomUUID()}`,
      reviewAdmission: command === 'review' && reviewOperation(args) === 'enter',
      identity: { repositoryId: repository.id, missionId: id, role: command, family: null, attempt: null },
      terminal: { repositoryKey: canonicalMissionRepositoryKey(repository.historyRoot), missionId: id, role: command },
    };
  } catch { return null; }
}

/** Open the operation's retained, redacted history record; capture never blocks the command. */
function openOperationCapture(operation: NonNullable<ReturnType<typeof operationIdentity>>, configuration: ParallixConfiguration, tmuxSocketPath: string | null, log: (_line: string) => void, hostFallbackReason: string | null = null): RunCapture | null {
  const { worktree, repositoryRoot, identity, runId } = operation;
  try {
    return openRunCapture({
      worktree, repositoryRoot, identity, runId, captureKind: 'coordinator', terminalHost: tmuxSocketPath ? 'tmux' : 'pipe', hostFallbackReason, tmuxSocketPath,
      supervisorLiveness: processLivenessObservation,
      operationGeneration: operation.reviewAdmission ? ADMISSION_GENERATION : undefined,
      redactor: resolveConfiguredCredentialRedactor(configuration.runtime.credentialRedactor),
    });
  } catch (error) {
    log(`Mission history capture is unavailable for this operation: ${(error as Error).message}`);
    return null;
  }
}

function finishOperation(capture: RunCapture | null, result: TmuxLaunchExit, source: RunSource, omissions: string[]): void {
  try { capture?.finish({ ...result, sources: [source], omissions }); } catch { /* the record stays `running` and reads as interrupted */ }
}

function numericExit(result: TmuxLaunchExit): number {
  if (result.exitCode !== null) { return result.exitCode; }
  const number = result.signal ? osConstants.signals[result.signal] : undefined;
  return number ? 128 + number : 1;
}

interface HostMissionOptions {
  readonly interactive?: boolean;
  readonly configuration: ParallixConfiguration;
  /** Receives the reason the pipe host took over, so the pipe-executed operation's record carries it. */
  readonly onPipeFallback?: (_reason: string) => void;
  /** tmux probe seam; unit tests pass a double so they never run tmux. */
  readonly probe?: () => TerminalHostAvailability;
  /** Supervision seam; unit tests pass a double so a prepared launch never runs tmux. */
  readonly supervise?: typeof superviseTmuxLaunch;
}

/** Select the terminal host; `false` means the pipe host runs the operation, after reporting why. */
function isHosted(config: TerminalHostConfig, slug: string, socketPath: string, log: (_line: string) => void, options: HostMissionOptions): boolean {
  const configuration = options.configuration;
  const selection = selectTerminalHost({
    config,
    inherited: configuration.terminal.missionTerminal === slug || Boolean(configuration.terminal.tmux?.startsWith(`${socketPath},`)),
    interactive: options.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    probe: options.probe ?? probeTmux,
  });
  if (selection.kind === 'refused') { throw new Error(`Terminal host unavailable: ${selection.reason}`); }
  if (selection.kind === 'hosted') { return true; }
  if (selection.kind === 'pipe' && selection.reason) {
    options.onPipeFallback?.(selection.reason);
    if (selection.notify) { log(`tmux terminal host unavailable (${selection.reason}); running through the pipe host.`); }
  }
  return false;
}

/** Composition supplies the process host; workflow policy stays in the child CLI. */
export async function hostMissionCommand(command: string, args: string[], target: string, log: (_line: string) => void, cli: CliInvocation, options: HostMissionOptions): Promise<number | null> {
  // Owned workflows host their executor, while this foreground process
  // remains the signal and replay boundary.
  if (isOwnedWorkflow(command, args)) { return null; }
  const configuration = options.configuration;
  const operation = operationIdentity(command, args, target);
  if (!operation) { return null; }
  const { slug, worktree, repositoryRoot, terminal, runId } = operation;
  const config = terminalHostConfig(loadAdapterConfig(worktree));
  const result = await runHostedOperation({
    config, configuration, identity: terminal, runId, cwd: worktree, command: cli.command, args: [...cli.args, command, ...args],
    readDeepInfraKey: configuration.agents.readDeepInfraKey,
    ...(options.supervise ? { supervise: options.supervise } : {}),
    extraEnv: { PARALLIX_TERMINAL_RETURN_DIR: repositoryRoot },
    select: socketPath => isHosted(config, slug, socketPath, log, options),
    // An unsafe transcript destination is actionable even when pipe hosting takes over; a command that never started only records the reason.
    onPipeHandover: (reason, phase) => {
      if (phase === 'prepare') { log(`Mission terminal unavailable; running through the pipe host: ${reason}`); }
      options.onPipeFallback?.(reason);
    },
    onPrepared: socketPath => {
      log(`Mission terminal: px attach ${slug} (detach with Ctrl-b d).`);
      // The supervisor records every pane byte of the operation, attached or not.
      return openOperationCapture(operation, configuration, socketPath, log);
    },
    finish: (capture, exit, started) => finishOperation(capture, exit, { kind: 'terminal-bytes', path: 'stdout', covers: `everything the hosted ${command} operation drew in its terminal pane: harness, preflight, gates, agent output, review preparation and review messages (stderr merged by the terminal)`, complete: true },
      started ? [] : ['The operation did not start in the terminal; it may run through the pipe host as a separate operation.']),
  });
  return result === null ? null : numericExit(result);
}

/** What differs per caller; everything else about hosting one operation in tmux is shared. */
interface HostedOperation {
  readonly config: TerminalHostConfig;
  readonly configuration: ParallixConfiguration;
  readonly identity: NativeMissionTerminalIdentity & { readonly role: string };
  readonly runId: string;
  readonly cwd: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly extraEnv?: Readonly<Record<string, string>>;
  readonly readDeepInfraKey?: () => string | undefined;
  /** Applies the shared selection policy to the resolved socket; `false` means the caller already handed the operation to the pipe host. */
  readonly select: (_socketPath: string) => boolean;
  /** The launch failed before the command started and the pipe host takes over; `prepare` failures never created a session. */
  readonly onPipeHandover: (_reason: string, _phase: 'prepare' | 'start') => void;
  /** Open the caller's capture contract for the prepared launch; capture never blocks the command. */
  readonly onPrepared: (_socketPath: string, _launch: TmuxLaunch) => RunCapture | null;
  /** Supervision seam; defaults to the native supervisor. */
  readonly supervise?: typeof superviseTmuxLaunch;
  /** Close a capture the lifecycle opened; callers whose capture is closed elsewhere omit it. */
  readonly finish?: (_capture: RunCapture | null, _exit: TmuxLaunchExit, _started: boolean) => void;
}

/**
 * Host one mission operation in tmux: resolve the socket, select the host,
 * reconcile orphans, prepare the launch, open capture, observe the immutable
 * execution identity, relay supervised output, finish and clean up. Returns
 * the operation's structured exit, or `null` when the pipe host must run it (it
 * never started here). A command that started is never replayed.
 */
async function runHostedOperation(operation: HostedOperation): Promise<TmuxLaunchExit | null> {
  const { config, configuration, identity, runId } = operation;
  const socketPath = missionSocketPath(identity, configuration);
  if (!operation.select(socketPath)) { return null; }
  reconcileOrphanSessions(identity, { allRoles: true, configuration });
  const deepInfraKey = operation.readDeepInfraKey?.();
  let launch: TmuxLaunch;
  try {
    launch = prepareTmuxLaunch({
      identity, runId, spawnIndex: 0, command: operation.command, args: [...operation.args], cwd: operation.cwd,
      env: {
        ...configuration.forwardedEnvironment,
        ...operation.extraEnv,
        // A retained tmux server may have been started with a different operator home.
        PARALLIX_HOME: resolveParallixHome({ configuration }),
        PARALLIX_MISSION_TERMINAL: identity.missionId,
        PARALLIX_MISSION_SOCKET: socketPath,
        PARALLIX_OPERATION_CAPTURE: runId,
      },
      ...(deepInfraKey ? { streamInput: 'coordinator' } : {}),
    }, { configuration });
  } catch (error) {
    const failed = selectionAfterLaunchFailure(config, (error as Error).message);
    if (failed.kind === 'refused') { throw error; }
    operation.onPipeHandover(failed.reason, 'prepare');
    return null;
  }
  const capture = operation.onPrepared(socketPath, launch);
  capture?.addTmuxSession(launch.sessionName);
  const stopObservation = observeTmuxLaunchExecution(launch, (pid, processIdentity) => capture?.observeExecution(pid, processIdentity));
  let exit: TmuxLaunchExit;
  try {
    exit = await (operation.supervise ?? superviseTmuxLaunch)(launch, {
      ...(deepInfraKey ? { deepInfraKey } : {}),
      onOutput: (stream, chunk) => { try { capture?.write(stream, chunk); } catch { /* keep the command running */ } },
    });
  } finally { stopObservation(); }
  const started = launch.started();
  operation.finish?.(capture, exit, started);
  if (started || exit.exitCode !== 70 || exit.signal !== null) { return exit; }
  const failed = selectionAfterLaunchFailure(config, 'Terminal host failed before the command started');
  if (failed.kind === 'refused') { throw new Error(failed.reason); }
  operation.onPipeHandover(failed.reason, 'start');
  return null;
}

function isOwnedWorkflow(command: string, args: readonly string[]): boolean {
  return command === 'draft' || command === 'integrate'
    || command === 'review' && ['enter', 'submit'].includes(reviewOperation(args));
}

type Write = typeof process.stdout.write;

function tee(stream: NodeJS.WriteStream, name: 'stdout' | 'stderr', capture: RunCapture): () => void {
  const original = stream.write;
  stream.write = function (this: NodeJS.WriteStream, chunk: unknown, ...rest: unknown[]) {
    try { capture.write(name, typeof chunk === 'string' ? Buffer.from(chunk, typeof rest[0] === 'string' ? rest[0] as BufferEncoding : 'utf8') : Buffer.from(chunk as Uint8Array)); }
    catch { /* capture never blocks output */ }
    return (original as (..._args: unknown[]) => boolean).call(this, chunk, ...rest);
  } as Write;
  return () => { stream.write = original; };
}

/**
 * Record a mission operation that runs in this process (pipe execution, or a
 * command typed into the retained console) as one attributed history record
 * (TASK-2749). A hosted operation's supervisor already records it, so the child
 * it hosts does not record itself a second time.
 */
export async function captureMissionCommand(command: string, args: string[], target: string, configuration: ParallixConfiguration, run: () => Promise<number>, hostFallbackReason: string | null = null): Promise<number> {
  if (configuration.terminal.operationCapture) { return run(); }
  const operation = operationIdentity(command, args, target);
  if (!operation) { return run(); }
  const capture = openOperationCapture(operation, configuration, null, () => {}, hostFallbackReason);
  if (!capture) { return run(); }
  const restore = [tee(process.stdout, 'stdout', capture), tee(process.stderr, 'stderr', capture)];
  let exitCode: number | null = null;
  try {
    exitCode = await captures.run({ capture, missionId: operation.identity.missionId, reviewAdmission: operation.reviewAdmission }, run);
    return exitCode;
  } finally {
    restore.forEach(undo => undo());
    finishOperation(capture, { exitCode, signal: null }, { kind: 'terminal-bytes', path: 'stdout', covers: `what the ${command} operation printed through this process (stdout and stderr kept apart)`, complete: false },
      ['Output a child process wrote straight to the terminal (for example a gate run with inherited stdio) bypasses this process and is not captured in pipe execution.']);
  }
}

const captures = new AsyncLocalStorage<{ capture: RunCapture; missionId: string; reviewAdmission: boolean }>();

/** Tie the foreground wait to the operation the CLI is about to submit. */
export function correlateReviewAdmissionCapture(mission: string, operationId: string): void {
  const capture = captures.getStore();
  if (capture?.reviewAdmission && capture.missionId === mission) { capture.capture.correlateOperation(operationId); }
}

/** Composition connects existing CurrentWork publication to the retained coordinator capture. */
export function correlateMissionCapture(repositoryRoot: string, configuration: ParallixConfiguration, work: ExecutionActivityIntent): void {
  const capture = captures.getStore();
  if (capture) {
    if (capture.missionId === work.missionId) { capture.capture.correlateOperation(work.operationId); }
  }
  else if (configuration.terminal.operationCapture) {
    correlateRunOperation(repositoryRoot, work.missionId, configuration.terminal.operationCapture, work.operationId);
  }
}

interface WorkflowHostOptions {
  readonly repositoryKey?: string;
  readonly probe?: () => TerminalHostAvailability;
  readonly supervise?: typeof superviseTmuxLaunch;
}

/** Headless hosting uses the same native resolver and capture machinery as CLI. */
export async function hostWorkflowExecutor(cli: CliInvocation, operation: WorkflowOperation, root: string, runId: string,
  capture: RunCapture, configuration: ParallixConfiguration, options: WorkflowHostOptions = {}): Promise<WorkflowExecutorExit> {
  const args = [...cli.args, '--workflow-execute', operation.id, root];
  const hosted = await hostWorkflowTerminal(cli, args, operation, root, runId, capture, configuration, options);
  if (hosted) { return hosted; }
  capture.setTerminalHost?.('pipe', null);
  const child = spawnWorkflowCoordinator(cli.command, args, { cwd: root, detached: true,
    env: { ...configuration.forwardedEnvironment, PARALLIX_OPERATION_CAPTURE: runId },
  }, 'pipe', configuration);
  child.stdout?.on('data', chunk => capture.write('stdout', chunk));
  // One coordinator transcript preserves the observed order of both pipes.
  child.stderr?.on('data', chunk => capture.write('stdout', chunk));
  return new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (exitCode, signal) => resolve({ exitCode, signal })); });
}

interface WorkflowExecutorExit { readonly exitCode: number | null; readonly signal: string | null; }

async function hostWorkflowTerminal(cli: CliInvocation, args: readonly string[], operation: WorkflowOperation, root: string,
  runId: string, capture: RunCapture, configuration: ParallixConfiguration, options: WorkflowHostOptions): Promise<WorkflowExecutorExit | null> {
  const { repositoryKey = missionRepositoryKey(root), probe = probeTmux, supervise } = options;
  const policy = terminalHostConfig(loadAdapterConfig(root));
  const exit = await runHostedOperation({
    config: policy, configuration, runId, cwd: root, command: cli.command, args, ...(supervise ? { supervise } : {}),
    readDeepInfraKey: configuration.agents.readDeepInfraKey,
    identity: { repositoryKey, missionId: operation.missionId, role: operation.command.split(':')[0] },
    select: () => {
      // The executor is hosted for the retained mission console whether or not a caller TTY exists; attaching stays the operator's TTY-conditional choice.
      const selection = selectTerminalHost({ config: policy, inherited: false, interactive: true, probe });
      if (selection.kind === 'refused') { throw new Error(`Terminal host unavailable: ${selection.reason}`); }
      if (selection.kind === 'hosted') { return true; }
      pipeFallback(capture, selection.kind === 'pipe' ? selection.reason : null);
      return false;
    },
    onPipeHandover: reason => pipeFallback(capture, reason),
    // The supervisor that opened this capture finishes it, including after a pipe handover.
    onPrepared: socketPath => { capture.setTerminalHost?.('tmux', socketPath); return capture; },
  });
  return exit;
}

/** The pipe host takes over; a reason it was not the terminal host is recorded once in the coordinator transcript. */
function pipeFallback(capture: RunCapture, reason: string | null): void {
  if (reason) { capture.write('stdout', Buffer.from(`Terminal host unavailable (${reason}); running through the pipe host.\n`)); }
}
