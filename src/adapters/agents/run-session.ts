import { authorizedOperationGeneration, authorizedOperationId } from '../../application/ports/mission-write-authorization.js';
import { processLivenessObservation, processStartIdentity } from '../process/process-liveness.js';
import { observeRepositoryIdentity } from '../git/repository-identity.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import fs from 'node:fs';
import path from 'node:path';
import * as fmt from '../../application/presentation/cli-format.js';
import { resolveConfiguredCredentialRedactor } from '../../application/recovery-evidence.js';
import { matchingAgentCpuReceipt, providerResourceObservation, type ProcessTreeCpuObservation, type ProviderResourceObservation, type RunRecord, type RunSource } from '../../application/run-history-types.js';
import { agentRunId, agentRunIdentity } from '../../domain/agent-run.js';
import type { AgentRunIdentity } from '../../domain/agent-run.js';
import { loadAdapterConfig } from '../config/product-config.js';
import { canonicalMissionRepositoryKey } from '../filesystem/mission-repository-key.js';
import { claudeProjectDir, codexHomeRoot, qwenHomeRoot } from '../config/state-homes.js';
import { terminalHostConfig } from '../config/terminal-host-config.js';
import type { TerminalHostConfig } from '../config/terminal-host-config.js';
import { openRunCapture } from '../filesystem/run-history-store.js';
import type { RunCapture } from '../filesystem/run-history-store.js';
import type { HostPresentation, OutputCapture, OutputLossSource, TerminalHost } from '../process/spawn-tee.js';
import { prepareTmuxLaunch, probeTmux, reconcileOrphanSessions, missionSocketPath, tmuxSessionName } from '../process/tmux-host.js';
import type { TmuxProbe, SpawnSyncFn } from '../process/tmux-host.js';
import { selectTerminalHost } from '../../application/ports/terminal-host-selection.js';
import { CLAUDE_STREAM_PRESENTER_FLAG } from './claude-stream-view.js';
import { OPENCODE_STREAM_PRESENTER_FLAG } from './opencode-stream-render.js';
import { cliInvocation, type CliInvocation } from '../process/cli-invocation.js';
import { git } from '../git/git.js';

/**
 * One agent launch's run session (TASK-2643): its identity, durable history
 * capture and optional tmux terminal host. The launch loop stays the only
 * lifecycle authority; this module only adds what the launch prints to a
 * durable, attributable record and, when configured, an attachable terminal.
 */

/** Families that render through a sink instead of a spawned child's pipes. */
const IN_PROCESS_FAMILIES = new Set(['pi']);

/** A supervised child can only be wrapped in a waited-tree time report where bash can run. */
function waitedTreeMeasurable(): boolean { return process.platform !== 'win32'; }

export interface RunSessionInput {
  readonly worktree: string | undefined;
  readonly slug: string | null;
  /** Session-marker role when known, otherwise the launch step. */
  readonly role: string;
  readonly family: string;
  /** The selected runner, or null for a launcher replacement with unknown identity. */
  readonly runner?: string | null;
  readonly attempt: number;
  readonly model?: string | null;
  readonly configuredProvider?: string;
  readonly deferUntilExecution?: boolean;
  readonly dependencies?: readonly string[] | null;
  readonly log: (_line: string) => void;
}

export interface RunSessionDeps {
  readonly interactive?: boolean;
  readonly now?: () => Date;
  readonly probe?: () => TmuxProbe;
  readonly config?: (_worktree: string) => TerminalHostConfig;
  readonly repositoryKey?: (_worktree: string) => string;
  readonly configuration?: ParallixConfiguration;
  /** tmux command seam; unit tests pass a double so they never run tmux. */
  readonly spawnSyncFn?: SpawnSyncFn;
  /** This CLI's re-entry point, used to run the hosted stream presenter; defaults to the running entry. */
  readonly cli?: CliInvocation;
}

/** The hosted pane renders agent output through this CLI's private presenter entry. */
const PRESENTER_FLAGS: Record<HostPresentation, string> = { 'claude-stream': CLAUDE_STREAM_PRESENTER_FLAG, 'opencode-stream': OPENCODE_STREAM_PRESENTER_FLAG };

function presenterInvocation(presentation: HostPresentation, cli: CliInvocation = cliInvocation(process.argv[1])): { command: string; args: string[] } {
  return { command: cli.command, args: [...cli.args, PRESENTER_FLAGS[presentation]] };
}

export interface RunSession {
  readonly runId: string;
  readonly identity: AgentRunIdentity;
  confirm(_startedAt?: string): void;
  cancelBeforeSpawn(): void;
  observeExecution(_pid: number): void;
  /** Options merged into the launcher's spawn-tee options. */
  readonly teeOptions: { terminalHost?: TerminalHost; capture?: OutputCapture; stdoutSink?: { write(_chunk: Buffer | string): unknown; isTTY?: boolean };
    resourceBoundary?: { readonly boundary: string; readonly parent: string | null };
    onProcessTreeCpu?: (_observation: ProcessTreeCpuObservation) => void };
  finish(_result: { status?: number | null; signal?: string | null; sessionId?: string | null;
    processTreeCpu?: ProcessTreeCpuObservation | null; telemetry?: Record<string, unknown> | null;
    providerResources?: ProviderResourceObservation | null; provider?: string | null; model?: string | null;
    providerExit?: { status: number | null; signal: string | null } | null } | null | undefined): void;
}

/** Thrown when tmux is configured with `whenUnavailable: "fail"` and cannot run. */
export class TerminalHostUnavailableError extends Error {
  code = 'TERMINAL_HOST_UNAVAILABLE';
  constructor(reason: string) {
    super(`Terminal host unavailable: ${reason}. Install tmux, or set adapters.terminal.whenUnavailable to "fallback" or adapters.terminal.host to "pipe".`);
    this.name = 'TerminalHostUnavailableError';
  }
}

/** Find a provider transcript file named for `sessionId` under `root`, depth-bounded. */
export function findTranscript(root: string, sessionId: string, depth = 5): string | null {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return null; }
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.jsonl') && entry.name.includes(sessionId)) { return path.join(root, entry.name); }
  }
  if (depth <= 0) { return null; }
  for (const entry of entries) {
    if (!entry.isDirectory()) { continue; }
    const found = findTranscript(path.join(root, entry.name), sessionId, depth - 1);
    if (found) { return found; }
  }
  return null;
}

/** Where each family keeps its native transcript for a worktree. */
function transcriptRoot(family: string, worktree: string, configuration: ParallixConfiguration): string | null {
  if (family === 'claude') { return claudeProjectDir(worktree, configuration); }
  if (family === 'codex') { return path.join(codexHomeRoot(worktree), 'sessions'); }
  if (family === 'qwen') { return path.join(qwenHomeRoot(worktree), 'projects'); }
  return null;
}

function providerSources(capture: RunCapture, family: string, worktree: string, sessionId: string | null, tmux: boolean, configuration: ParallixConfiguration): { sources: RunSource[]; omissions: string[] } {
  const terminal = tmux ? 'stdout (pane bytes, stderr merged)' : 'stdout and stderr';
  const sources: RunSource[] = [family === 'claude'
    ? { kind: 'provider-stream', path: 'stdout', covers: `Claude stream-json events from ${terminal}: assistant text, tool calls and tool results the CLI emitted`, complete: true }
    : { kind: 'terminal-bytes', path: 'stdout', covers: `raw bytes ${family} wrote to ${terminal}, including ANSI control and alternate-screen output`, complete: true }];
  const omissions = ['Model reasoning and tool activity the provider did not print or log are not captured.'];
  const root = transcriptRoot(family, worktree, configuration);
  const file = root && sessionId ? findTranscript(root, sessionId) : null;
  const kept = file ? capture.retainProviderFile(file, path.basename(file)) : null;
  if (kept) {
    sources.push({ kind: 'provider-transcript', path: kept.path, covers: `${family} native session transcript ${sessionId}`, complete: kept.complete });
  } else {
    omissions.push(`No ${family} provider-native transcript was retained${sessionId ? ` for session ${sessionId}` : ' (no session id was reported)'}.`);
  }
  return { sources, omissions };
}

/**
 * Open the run session for one launch. Returns `null` when the launch has no
 * Mission worktree (nothing to attribute history to). Capture failures are
 * reported and never block the launch; a configured tmux host that cannot run
 * falls back to `pipe` or refuses, as configured, but never launches broken.
 */
export function openRunSession(input: RunSessionInput, deps: RunSessionDeps = {}): RunSession | null {
  if (!input.worktree || !input.slug) { return null; }
  const worktree = input.worktree;
  const configuration = deps.configuration ?? DEFAULT_CONFIGURATION;
  const now = deps.now ?? (() => new Date());
  let identity: AgentRunIdentity;
  let repositoryRoot: string;
  try {
    const repository = observeRepositoryIdentity(worktree);
    repositoryRoot = repository.historyRoot;
    identity = agentRunIdentity({
      repositoryId: repository.id,
      missionId: input.slug, role: input.role, family: input.family,
      attempt: input.attempt, startedAtMs: now().getTime(),
    });
  } catch (err) {
    input.log(fmt.status('WARN', `Run history and terminal hosting are unavailable for this launch: ${(err as Error).message}`));
    return null;
  }
  const terminal = { ...identity, repositoryKey: deps.repositoryKey?.(worktree) ?? canonicalMissionRepositoryKey(repositoryRoot) };
  const runId = agentRunId(identity);
  const config = (deps.config ?? ((root: string) => terminalHostConfig(loadAdapterConfig(root))))(worktree);
  const choice = chooseTerminalHost(input, terminal, config, deps, configuration);
  const { inheritedTerminal } = choice;
  const capture = captureRunSession(input, worktree, repositoryRoot, terminal, runId, choice, now, configuration);
  if (inheritedTerminal) { capture?.addTmuxSession(tmuxSessionName(identity)); }
  let localCpu: ProcessTreeCpuObservation | null = null;
  const outputLosses = new Set<OutputLossSource>();
  let spawned = false;
  const teeOptions = runTeeOptions(input, terminal, deps, configuration, choice, capture, source => outputLosses.add(source), observation => {
    const boundary = teeOptions.resourceBoundary;
    if (!boundary || !matchingAgentCpuReceipt(observation, boundary.boundary, boundary)) { return; }
    localCpu = localCpu ? { ...localCpu, userUs: localCpu.userUs + observation.userUs,
      systemUs: localCpu.systemUs + observation.systemUs } : observation;
  });
  return {
    runId,
    identity,
    confirm: startedAt => {
      try { capture?.confirm(startedAt); }
      catch (err) { input.log(fmt.status('WARN', `Could not publish run history ${runId}: ${(err as Error).message}`)); }
    },
    cancelBeforeSpawn: () => {
      if (!capture || spawned) { return; }
      try { capture.discard(); }
      catch (err) { input.log(fmt.status('WARN', `Could not discard unstarted run ${runId}: ${(err as Error).message}`)); }
    },
    observeExecution: pid => {
      spawned = true;
      const capturePid = choice.useTmux && !inheritedTerminal && !choice.relayed && !input.deferUntilExecution ? null : pid;
      try { capture?.observeExecution(capturePid, capturePid === null ? null : processStartIdentity(capturePid)); }
      catch { /* Observation cannot block launch. */ }
    },
    teeOptions,
    finish: result => {
      finishRunCapture(input, worktree, runId, configuration, choice, capture, result, localCpu, spawned, outputLosses);
    },
  };
}

interface TerminalChoice { useTmux: boolean; inheritedTerminal: boolean; fallbackReason: string | null; relayed?: boolean; }

function chooseTerminalHost(input: RunSessionInput, identity: AgentRunIdentity & { repositoryKey: string }, config: TerminalHostConfig, deps: RunSessionDeps, configuration: ParallixConfiguration): TerminalChoice {
  const selection = selectTerminalHost({
    config,
    inherited: configuration.terminal.missionTerminal === input.slug && Boolean(configuration.terminal.missionSocket),
    interactive: deps.interactive ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    restriction: () => launchRestriction(input, identity, configuration),
    probe: deps.probe ?? (() => probeTmux()),
  });
  if (selection.kind === 'refused') { throw new TerminalHostUnavailableError(selection.reason); }
  if (selection.kind === 'pipe' && selection.notify) { input.log(fmt.status('WARN', `tmux terminal host unavailable (${selection.reason}); launching ${fmt.agent(input.family)} through the pipe host.`)); }
  const useTmux = selection.kind !== 'pipe';
  const inheritedTerminal = selection.kind === 'inherited';
  reconcilePreviousTerminalSessions(input, identity, deps, configuration, useTmux, inheritedTerminal);
  return { useTmux, inheritedTerminal, fallbackReason: selection.kind === 'pipe' ? selection.reason : null };
}

function captureRunSession(input: RunSessionInput, worktree: string, repositoryRoot: string, identity: AgentRunIdentity & { repositoryKey: string }, runId: string, choice: TerminalChoice, now: () => Date, configuration: ParallixConfiguration): RunCapture | null {
  const { useTmux, inheritedTerminal, fallbackReason } = choice;
  let capture: RunCapture | null = null;
  try {
    capture = openRunCapture({
      worktree, repositoryRoot, identity: { ...identity, runner: selectedRunner(input) },
      runId,
      startedAt: new Date(identity.startedAtMs).toISOString(),
      cpuMeasurement: openCpuMeasurement(runId, configuration),
      operationGeneration: authorizedOperationGeneration() ?? configuration.runtime.workflowGeneration ?? null,
      revision: git(['-C', worktree, 'rev-parse', 'HEAD']).stdout.trim() || null,
      configuredModel: input.model ?? null,
      configuredProvider: input.configuredProvider,
      deferUntilExecution: input.deferUntilExecution,
      supervisorLiveness: processLivenessObservation,
      dependencies: input.dependencies ?? [],
      terminalHost: useTmux ? 'tmux' : 'pipe',
      hostFallbackReason: fallbackReason,
      tmuxSocketPath: inheritedTerminal ? configuration.terminal.missionSocket! : useTmux ? missionSocketPath(identity, configuration) : null,
      redactor: resolveConfiguredCredentialRedactor(configuration.runtime.credentialRedactor),
      onStorageError: err => input.log(fmt.status('WARN', `Run history capture is unavailable for this launch: ${(err as Error).message}`)),
      now,
    });
  } catch (err) {
    input.log(fmt.status('WARN', `Run history capture is unavailable for this launch: ${(err as Error).message}`));
  }
  const workflow = authorizedOperationId();
  if (workflow) { capture?.correlateOperation(workflow); }
  return capture;
}

function runTeeOptions(input: RunSessionInput, identity: AgentRunIdentity & { repositoryKey: string }, deps: RunSessionDeps, configuration: ParallixConfiguration, choice: TerminalChoice, capture: RunCapture | null,
  noteOutputLoss: NonNullable<OutputCapture['noteOutputLoss']>,
  onProcessTreeCpu: (_observation: ProcessTreeCpuObservation) => void): RunSession['teeOptions'] {
  const { useTmux, inheritedTerminal } = choice;
  let spawnIndex = 0;
  const terminalHost: TerminalHost | undefined = useTmux && !inheritedTerminal ? {
    host: (launch, context) => {
      const presenter = context.presentation ? presenterInvocation(context.presentation, deps.cli) : undefined;
      const hosted = prepareTmuxLaunch({ identity, runId: agentRunId(identity), spawnIndex: spawnIndex++, command: launch.command, args: launch.args, ...(launch.input ? { input: launch.input } : {}), cwd: context.cwd, env: context.env, streamInput: context.streamInput, ...(presenter ? { presenter } : {}) }, { configuration, ...(deps.spawnSyncFn ? { spawnSyncFn: deps.spawnSyncFn } : {}) });
      choice.relayed = context.streamInput === 'output';
      capture?.addTmuxSession(hosted.sessionName);
      input.log(fmt.status('INFO', `Agent terminal: attach with ${fmt.command(`px attach ${input.slug}`)} (detach with Ctrl-b d).`));
      return hosted;
    },
  } : undefined;
  const sink = capture;
  const outputCapture: OutputCapture | undefined = sink ? { write: (stream, chunk) => sink.write(stream, chunk), noteOutputLoss } : undefined;
  // In-process launchers render to a sink instead of a child's pipes: capture what they render.
  const stdoutSink = sink && IN_PROCESS_FAMILIES.has(input.family)
    ? { isTTY: process.stdout.isTTY, write: (chunk: Buffer | string) => { sink.write('stdout', Buffer.from(chunk)); return process.stdout.write(chunk); } }
    : undefined;
  const resourceBoundary = capture && waitedTreeMeasurable()
    ? { boundary: runIdFor(identity), parent: configuration.runtime.resourceBoundary ?? null } : undefined;
  return { ...(terminalHost ? { terminalHost } : {}), ...(outputCapture ? { capture: outputCapture } : {}),
    ...(stdoutSink ? { stdoutSink } : {}), ...(resourceBoundary ? { resourceBoundary, onProcessTreeCpu } : {}) };
}

function runIdFor(identity: AgentRunIdentity): string { return agentRunId(identity); }

/** What the record says about CPU coverage before the launch has finished. */
function openCpuMeasurement(runId: string, configuration: ParallixConfiguration): NonNullable<RunRecord['cpuMeasurement']> {
  if (!waitedTreeMeasurable()) {
    return { boundary: null, parent: null, measured: false, reason: `Waited-tree CPU measurement is unavailable on ${process.platform}, so this launch named no measurement boundary.` };
  }
  return { boundary: runId, parent: configuration.runtime.resourceBoundary ?? null, measured: false, reason: null };
}

type RunFinishResult = Parameters<RunSession['finish']>[0];
function providerResources(result: RunFinishResult): ProviderResourceObservation | null {
  return result?.providerResources ?? providerResourceObservation(result?.telemetry, {
    provider: result?.provider, model: result?.model,
  });
}

function providerProcessExit(result: RunFinishResult): { exitCode: number | null; signal: string | null } {
  const providerExit = result?.providerExit;
  if (providerExit) {
    return { exitCode: providerExit.status, signal: providerExit.signal };
  }
  return {
    exitCode: result?.status ?? null,
    signal: result?.signal ?? null,
  };
}

function finishRunCapture(input: RunSessionInput, worktree: string, runId: string, configuration: ParallixConfiguration, choice: TerminalChoice, capture: RunCapture | null, result: RunFinishResult, localCpu: ProcessTreeCpuObservation | null, spawned: boolean,
  outputLosses: ReadonlySet<OutputLossSource>): void {
  const { useTmux, inheritedTerminal } = choice;

  if (!capture) { return; }
  try {
    const sessionId = result?.sessionId ?? null;
    const paneOwnsCommand = useTmux && !inheritedTerminal && !choice.relayed && !input.deferUntilExecution;
    const provider = providerSources(capture, input.family, worktree, sessionId, paneOwnsCommand, configuration);
    if (IN_PROCESS_FAMILIES.has(input.family)) {
      provider.sources[0] = { kind: 'terminal-bytes', path: 'stdout', covers: `text the in-process ${input.family} session rendered`, complete: true };
    }
    if (outputLosses.has('provider-pipe')) {
      provider.sources[0] = { ...provider.sources[0], complete: false };
      provider.omissions.push('Provider output pipes stopped draining before EOF.');
    }
    if (outputLosses.has('terminal-relay')) {
      provider.omissions.push('The tmux pane received partial output because its relay could not drain.');
    }
    const boundary = openCpuMeasurement(runId, configuration);
    const receipt = matchingAgentCpuReceipt(localCpu ?? result?.processTreeCpu, boundary.boundary, boundary);
    const cpuMeasurement = finishCpuMeasurement(boundary, result, receipt, spawned);
    if (cpuMeasurement.boundary !== null && !cpuMeasurement.measured) {
      provider.omissions.push(`No waited-tree CPU receipt for boundary ${cpuMeasurement.boundary}: ${cpuMeasurement.reason}.`);
    }
    // An authoritative-completion stop keeps the assignment successful, but the
    // record keeps the exit of the provider process that was actually stopped.
    capture.finish({ ...providerProcessExit(result), providerSessionId: sessionId, ...provider,
      cpuMeasurement,
      resources: { localProcessTreeCpu: receipt, provider: providerResources(result) } });
  } catch (err) {
    input.log(fmt.status('WARN', `Could not finalize run history ${runId}: ${(err as Error).message}`));
  }
}

/**
 * Closes the named CPU boundary with what actually happened: a receipt is
 * measured, and a missing receipt keeps the observed terminal fact that explains
 * why the waited-tree report never arrived.
 */
function finishCpuMeasurement(boundary: NonNullable<RunRecord['cpuMeasurement']>,
  result: RunFinishResult, receipt: ProcessTreeCpuObservation | null, spawned: boolean): NonNullable<RunRecord['cpuMeasurement']> {
  if (boundary.boundary === null) { return boundary; }
  if (receipt) { return { ...boundary, measured: true, reason: null }; }
  const exit = providerProcessExit(result);
  const reason = exit.signal ? `the supervised process tree closed on ${exit.signal} without a waited-tree time report`
    : !spawned ? 'the launch recorded no spawned process, so no waited-tree time report could be written'
      : exit.exitCode === null ? 'the supervisor recorded a spawn without a terminal outcome or waited-tree time report'
        : `the supervised launch closed with code ${exit.exitCode} without a waited-tree time report`;
  return { ...boundary, measured: false, reason };
}

/** Provider and input-contract reasons a launch cannot be tmux-hosted. */
function selectedRunner(input: RunSessionInput): string | null {
  return input.runner === undefined ? input.family : input.runner;
}

function launchRestriction(input: RunSessionInput, identity: AgentRunIdentity & { repositoryKey: string }, configuration: ParallixConfiguration): string | null {
  if (Buffer.byteLength(missionSocketPath(identity, configuration)) > 100) { return 'Mission terminal socket path exceeds the portable Unix socket limit'; }
  return selectedRunner(input) === 'pi' ? 'pi needs an outer mission command terminal' : null;
}

function reconcilePreviousTerminalSessions(input: RunSessionInput, identity: AgentRunIdentity & { repositoryKey: string }, deps: RunSessionDeps, configuration: ParallixConfiguration, useTmux: boolean, inheritedTerminal: boolean): void {
  if (useTmux && !inheritedTerminal) {
    const killed = reconcileOrphanSessions(identity, { configuration, allRoles: true, ...(deps.spawnSyncFn ? { spawnSyncFn: deps.spawnSyncFn } : {}) });
    if (killed.length > 0) { input.log(fmt.status('INFO', `Stopped unsupervised tmux session(s) from an earlier launch: ${killed.join(', ')}.`)); }
  }
}
