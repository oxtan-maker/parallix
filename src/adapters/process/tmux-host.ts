import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { NativeTerminalRun, NativeMissionTerminalIdentity } from './mission-terminal-identity.js';
import { isRunHistoryId } from '../../application/run-history-types.js';
import { agentRunId } from '../../domain/agent-run.js';
import { missionTerminalIdentity } from './mission-terminal-identity.js';
import { ensurePrivateDir, terminalSocketFallbackRoot, terminalStateRoot } from './terminal-state-root.js';
import { prepareMissionTranscript, type MissionTranscript } from './terminal-transcript.js';
import { commandScript, paneScript, shellQuote, type TmuxCredentialInput } from './tmux-launch-scripts.js';
import { withoutDeepInfraCredential } from '../config/deepinfra-environment.js';

export { shellQuote } from './tmux-launch-scripts.js';

/** Mission-keyed persistent terminals; operation windows retain run attribution. */

export interface TmuxProbe {
  readonly available: boolean;
  readonly version: string | null;
  readonly reason: string | null;
}

export type SpawnSyncFn = (command: string, args: string[], options: childProcess.SpawnSyncOptions) => {
  status: number | null; stdout?: string | Buffer | null; stderr?: string | Buffer | null; error?: NodeJS.ErrnoException;
};

export const spawnTmuxCommand = (command: string, args: string[], options: childProcess.SpawnSyncOptions) =>
  childProcess.spawnSync(command, args, { ...options, env: withoutDeepInfraCredential(options.env ?? { ...process.env }) });

/** Probe whether tmux can host a launch on this platform. */
export function probeTmux(spawnSyncFn: SpawnSyncFn = spawnTmuxCommand, platform: NodeJS.Platform = process.platform): TmuxProbe {
  if (platform === 'win32') {
    return { available: false, version: null, reason: 'tmux terminal hosting is supported on Linux and macOS only' };
  }
  const probe = spawnSyncFn('tmux', ['-V'], { encoding: 'utf8', timeout: 5000 });
  if (probe.error || probe.status !== 0) {
    const cause = probe.error ? probe.error.code || probe.error.message : `exit ${probe.status}`;
    return { available: false, version: null, reason: `tmux is not runnable (${cause}); install tmux or set adapters.terminal.host to "pipe"` };
  }
  return { available: true, version: String(probe.stdout).trim() || null, reason: null };
}

/**
 * The native tmux name of a canonical Mission ID (TASK-2749). tmux rewrites
 * `.` and `:` in session names, so the adapter encodes `.` as `_` itself.
 * Canonical Mission IDs never contain `_` or `:`, so the encoding is injective
 * and equals the token earlier releases used: existing sessions keep resolving.
 */
export function tmuxMissionName(missionId: string): string {
  return missionTerminalIdentity({ repositoryKey: 'x', missionId }).missionId.replace(/\./g, '_');
}

/** The Mission's tmux socket: one server per repository and Mission. */
export function missionSocketPath(input: { readonly repositoryKey: string; readonly missionId: string }, configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): string {
  // Native handles are derived only from a validated identity; invalid input throws.
  const identity = missionTerminalIdentity(input);
  const root = terminalStateRoot(configuration);
  const name = tmuxMissionName(identity.missionId);
  const socket = path.join(root, identity.repositoryKey, `${name}.sock`);
  if (Buffer.byteLength(socket) <= 100) { return socket; }
  // sockaddr_un pathnames have a small portable limit. Include the resolved
  // root in the digest so independent configured state roots cannot collide.
  const digest = createHash('sha256').update(`${root}\0${identity.repositoryKey}\0${name}`).digest('hex').slice(0, 32);
  return path.join(terminalSocketFallbackRoot(configuration), `${digest}.sock`);
}

export type TmuxLaunchInput = {
  /** Distinguishes a second spawn inside one launch (for example a stale-resume retry). */
  readonly spawnIndex: number;
  /** Whole CLI command, or an already-confined agent command from its launch seam. */
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** The harness process supervising this launch; defaults to this process. */
  readonly supervisorPid?: number;
  /**
   * Renders the command's output into the visible pane. The pane then shows
   * the rendered view while the supervisor still receives the raw bytes.
   */
  readonly presenter?: { readonly command: string; readonly args: readonly string[] };
  /** Bytes the command reads from stdin, followed by EOF, instead of the pane terminal. */
  readonly input?: Buffer;
  /** The supervisor supplies credential bytes over its private stdin pipe. */
  readonly credentialInput?: TmuxCredentialInput;
} & ({ readonly identity: NativeMissionTerminalIdentity; readonly runId: string }
  | { readonly identity: NativeTerminalRun; readonly runId?: undefined });

export interface TmuxLaunch {
  readonly command: string;
  readonly args: string[];
  readonly socketPath: string;
  readonly sessionName: string;
  readonly windowName: string;
  started(): boolean;
  /** Stop unfinished work and remove launch transport; retain the mission terminal. */
  cleanup(): void;
}

export interface TmuxLaunchExit {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

/** Session identity follows the mission, not an agent or attempt. */
export function tmuxSessionName(identity: { readonly missionId: string }, _spawnIndex = 0): string {
  return tmuxMissionName(identity.missionId);
}

function operationWindowName(runId: string, spawnIndex: number): string {
  return `${runId}-s${spawnIndex}-${randomUUID().slice(0, 8)}`;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function consolePxScript(command: string | undefined, mission: string): string {
  if (!command) { return '#!/bin/sh\nexit 127\n'; }
  // A px child starts an interactive Bash that reads the operator's rc files
  // before exec. Those files may run px themselves (`eval "$(px shell-init)"`),
  // which would re-enter this wrapper without end: the marker makes the nested
  // call exec the CLI directly, and is dropped before the real command runs.
  const quoted = shellQuote(command);
  return ['#!/bin/sh',
    `export PARALLIX_MISSION_TERMINAL=${shellQuote(mission)}`,
    `if [ -n "$PARALLIX_CONSOLE_PX" ]; then exec ${quoted} "$@"; fi`,
    `PARALLIX_CONSOLE_PX=1 exec /bin/bash -ic 'unset PARALLIX_CONSOLE_PX; exec "$@"' bash ${quoted} "$@"`, ''].join('\n');
}

function hostCredentialTransport(scratch: string, credentialInput?: TmuxCredentialInput) {
  if (!credentialInput) { return { create: [], start: [], cleanup: [], finish: [] }; }
  const credential = shellQuote(path.join(scratch, 'credential'));
  // The pane unlinks the FIFO on open. Before that, the writer can block on redirection.
  const stop = `[ ! -p ${credential} ] || [ -z "$credential_writer" ] || kill "$credential_writer" 2>/dev/null`;
  return {
    create: [`mkfifo -m 600 ${credential} || exit 70`],
    // POSIX shells redirect background stdin to /dev/null unless explicitly preserved.
    start: ['exec 4<&0', `cat <&4 4<&- > ${credential} &`, 'credential_writer=$!', 'exec 4<&-'],
    cleanup: [`  ${stop}`],
    finish: [stop, 'wait "$credential_writer" 2>/dev/null'],
  };
}

function hostScript(socketPath: string, sessionName: string, windowName: string, scratch: string, cwd: string, supervisorPid: number, consoleBin: string, transcript: MissionTranscript, terminalStateDir: string, configuration: ParallixConfiguration, presented: boolean, runId: string, credentialInput?: TmuxCredentialInput): string {
  // The tmux server, and every window it later launches, must not inherit operation credentials.
  // The retained console is the operator's own interactive shell and reads their rc files like any terminal.
  const cleanEnv = Object.entries(withoutDeepInfraCredential(configuration.terminal.hostEnvironment)).filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${shellQuote(value!)}`).join(' ');
  const stateRoot = path.dirname(path.dirname(socketPath));
  const t = `env -i ${cleanEnv} PARALLIX_TERMINAL_STATE_DIR=${shellQuote(stateRoot)} tmux -S ${shellQuote(socketPath)}`;
  const fifo = shellQuote(path.join(scratch, 'out'));
  const credential = hostCredentialTransport(scratch, credentialInput);
  const raw = shellQuote(path.join(scratch, 'raw'));
  const status = shellQuote(path.join(scratch, 'status'));
  const paneExit = shellQuote(path.join(scratch, 'pane-exit'));
  // The private, unredacted transcript only feeds the console's display of a
  // finished command; it is never history, attach or web output (TASK-2749).
  // Bounded segment writers keep it on disk-backed storage (TASK-2816).
  const transcriptFifo = shellQuote(path.join(scratch, 'transcript'));
  const writer = (name: string) => `sh ${shellQuote(transcript.writer)} ${shellQuote(transcript.dir)} ${name}`;
  const name = shellQuote(sessionName);
  const consoleTarget = shellQuote(`=${sessionName}:console`);
  const target = shellQuote(`=${sessionName}:${windowName}`);
  const capturePaneExit = shellQuote(`run-shell ${shellQuote(`printf '%s\\n%s\\n' '#{pane_dead_status}' '#{pane_dead_signal}' > ${paneExit}.tmp; mv ${paneExit}.tmp ${paneExit}`)}`);
  const retainDeadPane = presented ? '' : ` \\; set-option -w -t ${target} remain-on-exit on \\; set-hook -w -t ${target} pane-died ${capturePaneExit}`;
  const completionWait = presented
    ? [`while [ ! -s ${status} ] && ${t} display-message -p -t ${target} '#{pane_id}' >/dev/null 2>&1; do sleep 0.1; done`]
    : [`while [ ! -s ${paneExit} ] && ${t} display-message -p -t ${target} '#{pane_id}' >/dev/null 2>&1; do sleep 0.1; done`];
  const resultRead = presented
    ? [`result=$(cat ${status})`, "signal=''"]
    : [`result=$(sed -n '1p' ${paneExit})`, `signal=$(sed -n '2p' ${paneExit})`,
      'if [ -n "$signal" ]; then result=$((128 + signal)); fi'];
  const resultFile = presented ? status : paneExit;
  return [
    '#!/bin/sh',
    'cleanup() {',
    // Signal the command, not its enclosing pane shell. Killing the pane
    // shell first would deliver HUP before the CLI can stop detached children.
    `  operation_pid=$(cat ${shellQuote(path.join(scratch, 'command.pid'))} 2>/dev/null)`,
    '  if [ -n "$operation_pid" ]; then kill -s "${1:-TERM}" "$operation_pid" 2>/dev/null; sleep 0.25; fi',
    `  ${t} kill-window -t ${target} 2>/dev/null`,
    '  [ -z "$completion" ] || kill "$completion" 2>/dev/null',
    '  [ -z "$relay" ] || kill "$relay" 2>/dev/null',
    '  [ -z "$rawrelay" ] || kill "$rawrelay" 2>/dev/null',
    '  [ -z "$writer" ] || kill "$writer" 2>/dev/null',
    ...credential.cleanup,
    '}',

    'terminate() {',
    '  cleanup "$1"',
    '  trap - "$1"',
    '  kill -s "$1" "$$"',
    '  exit 1',
    '}',
    "trap 'terminate INT' INT",
    "trap 'terminate TERM' TERM",
    "trap 'terminate HUP' HUP",
    // On terminal teardown dash reports a HUP-killed background job ("Hangup")
    // on stderr, a pipe to the harness that is already gone. Catching PIPE
    // turns that write into EPIPE so the HUP cleanup above still stops the
    // command; a caught signal resets to default in the children it execs.
    "trap ':' PIPE",
    `rm -f ${fifo} ${transcriptFifo} ${status} ${paneExit}`,
    `mkfifo ${fifo} || exit 70`,
    ...credential.create,
    ...(presented ? [] : [`mkfifo ${transcriptFifo} || exit 70`]),
    // Presented launches relay the raw stream to the supervisor separately from the pane's readable view.
    ...(presented ? [`mkfifo ${raw} || exit 70`, `cat ${raw} &`, 'rawrelay=$!'] : []),
    // -A would attach when the session exists and require a caller TTY.
    // Concurrent creators may lose new-session; recheck the exact session.
    `${t} has-session -t ${shellQuote(`=${sessionName}`)} 2>/dev/null || ${t} -f /dev/null new-session -d -s ${name} -n console -x 200 -y 50 -c ${shellQuote(cwd)} ${shellQuote(`PARALLIX_TERMINAL_STATE_DIR=${shellQuote(terminalStateDir)} PATH=${consoleBin}:$PATH exec "\${SHELL:-/bin/sh}" -i`)} 2>/dev/null || ${t} has-session -t ${shellQuote(`=${sessionName}`)} || exit 70`,
    // Console output has no replay consumer. Disable earlier-release log pipes;
    // only operation windows capture bounded transcripts.
    `${t} pipe-pane -t ${consoleTarget}`,
    // Publish ownership in the same tmux queue as creation: another client
    // must never observe an operation window as an idle, closable console.
    `${t} new-window -d -t ${name} -n ${shellQuote(windowName)} -c ${shellQuote(cwd)} ${shellQuote(`sh ${shellQuote(path.join(scratch, 'pane.sh'))}`)} \\; set-option -w -t ${target} @px_run_id ${shellQuote(runId)} \\; set-option -w -t ${target} @px_host_pid "$$" \\; set-option -w -t ${target} @px_supervisor_pid ${supervisorPid}${retainDeadPane} >/dev/null || exit 70`,
    `${t} pipe-pane -t ${target} -o ${shellQuote(`cat > ${fifo}`)} || { cleanup; exit 70; }`,
    ...(presented ? [`${writer(shellQuote(windowName))} < ${fifo} &`]
      : [`${writer(shellQuote(windowName))} < ${transcriptFifo} &`, 'writer=$!', `cat ${fifo} | tee ${transcriptFifo} &`]),
    'relay=$!',
    `${t} select-window -t ${target}`,
    ...credential.start,
    `${t} wait-for -S ${shellQuote(`${windowName}-go`)}`,
    ...completionWait.map(line => `${line} &`),
    'completion=$!',
    'wait "$completion"',
    ...credential.finish,
    ...(presented ? [`${t} pipe-pane -t ${target}`] : [`${t} kill-window -t ${target} 2>/dev/null`]),
    'wait "$relay"',
    '[ -z "$writer" ] || wait "$writer"',
    ...(presented ? ['wait "$rawrelay"'] : []),
    `if [ -s ${resultFile} ]; then`,
    ...resultRead.map(line => `  ${line}`),
    // Show the completed command in the surviving operator shell before the
    // operation window disappears. The replay reaches only the console and its
    // private transcript; retained history never receives it (TASK-2749).
    `  ${t} send-keys -t ${consoleTarget} -l ${shellQuote(`sh ${shellQuote(transcript.replay)} ${shellQuote(transcript.dir)} ${shellQuote(windowName)} `)}"$result"`,
    `  ${t} send-keys -t ${consoleTarget} Enter`,
    `  ${t} select-window -t ${consoleTarget}`,
    ...(presented ? [`  ${t} wait-for -S ${shellQuote(`${windowName}-done`)}`] : []),
    ...(presented ? [`  ${t} kill-window -t ${target} 2>/dev/null`] : []),
    '  if [ -n "$signal" ]; then trap - "$signal"; kill -s "$signal" "$$"; exit 1; fi',
    '  exit "$result"',
    'fi',
    'cleanup',
    'exit 137',
    '',
  ].join('\n');
}

function writeEnvFile(file: string, env: Readonly<Record<string, string | undefined>>): void {
  const lines = Object.entries(env)
    .filter(([key, value]) => ENV_NAME.test(key) && !['TMUX', 'TMUX_PANE'].includes(key) && value !== undefined)
    .map(([key, value]) => `export ${key}=${shellQuote(String(value))}`);
  fs.writeFileSync(file, `${lines.join('\n')}\n`, { mode: 0o600 });
}

/**
 * Prepare an operation window in the persistent mission terminal.
 * Whole CLI commands and already-confined direct launches use the same host.
 */
export function prepareTmuxLaunch(input: TmuxLaunchInput, options: { configuration?: ParallixConfiguration; spawnSyncFn?: SpawnSyncFn } = {}): TmuxLaunch {
  const configuration = options.configuration ?? DEFAULT_CONFIGURATION;
  const socketPath = missionSocketPath(input.identity, configuration);
  const sessionName = tmuxSessionName(input.identity, input.spawnIndex);
  const runId = input.runId ?? ('family' in input.identity ? agentRunId(input.identity) : null);
  if (!runId || !isRunHistoryId(runId)) { throw new Error('A terminal launch needs a valid retained capture id'); }
  const windowName = operationWindowName(runId, input.spawnIndex);
  const scratch = path.join(path.dirname(socketPath), sessionName, windowName);
  ensurePrivateDir(path.dirname(socketPath));
  ensurePrivateDir(scratch);
  const consoleBin = path.join(path.dirname(socketPath), sessionName, 'console-bin');
  ensurePrivateDir(consoleBin);
  const transcript = prepareMissionTranscript({ configuration, repositoryKey: missionTerminalIdentity(input.identity).repositoryKey, sessionName, sessionDir: path.dirname(consoleBin), nowMs: Date.now() });
  const commandPath = configuration.agents.searchPath.split(path.delimiter).map(dir => path.join(dir, 'px')).find(candidate => {
    try { return fs.statSync(candidate).isFile(); } catch { return false; }
  });
  fs.writeFileSync(path.join(consoleBin, 'px'), consolePxScript(commandPath, input.identity.missionId), { mode: 0o700 });
  writeEnvFile(path.join(scratch, 'pane.env'), { ...withoutDeepInfraCredential(input.env), PWD: input.cwd, PARALLIX_MISSION_TERMINAL: input.identity.missionId, PARALLIX_MISSION_SOCKET: socketPath });
  if (input.input) { fs.writeFileSync(path.join(scratch, 'stdin'), input.input, { mode: 0o600 }); }
  fs.writeFileSync(path.join(scratch, 'command.sh'), commandScript(socketPath, scratch, input.command, input.args, Boolean(input.input), input.credentialInput), { mode: 0o700 });
  fs.writeFileSync(path.join(scratch, 'pane.sh'), paneScript(socketPath, windowName, scratch, input.presenter), { mode: 0o700 });
  fs.writeFileSync(path.join(scratch, 'host.sh'), hostScript(socketPath, sessionName, windowName, scratch, input.cwd, input.supervisorPid ?? process.pid, consoleBin, transcript, terminalStateRoot(configuration), configuration, Boolean(input.presenter), runId, input.credentialInput), { mode: 0o700 });
  const spawnSyncFn = options.spawnSyncFn ?? spawnTmuxCommand;
  let started = false;
  return {
    command: 'sh',
    args: [path.join(scratch, 'host.sh')],
    socketPath,
    sessionName,
    windowName,
    started: () => started || fs.existsSync(path.join(scratch, 'command.pid')),
    cleanup: () => {
      started ||= fs.existsSync(path.join(scratch, 'command.pid'));
      try {
        spawnSyncFn('tmux', ['-S', socketPath, 'kill-window', '-t', `=${sessionName}:${windowName}`], { stdio: 'ignore', timeout: 5000 });
        finishRetiredTerminal(socketPath, sessionName, spawnSyncFn);
      } catch (error) { console.error(`Mission terminal cleanup warning: ${(error as Error).message}`); }
      try { fs.rmSync(scratch, { recursive: true, force: true }); }
      catch (error) { console.error(`Mission terminal transport cleanup warning: ${(error as Error).message}`); }
      try { fs.rmdirSync(path.dirname(scratch)); } catch { /* other operations remain */ }
    },
  };
}

export interface TmuxSessionEntry {
  readonly name: string;
  readonly hostPid: number | null;
  readonly supervisorPid: number | null;
  readonly attached: boolean;
}

function positivePid(value: string | undefined): number | null {
  const pid = Number.parseInt(value ?? '', 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** List the sessions on one Mission socket; empty when no server answers. */
export function listTmuxSessions(socketPath: string, spawnSyncFn: SpawnSyncFn = spawnTmuxCommand): TmuxSessionEntry[] {
  if (!fs.existsSync(socketPath)) { return []; }
  const listed = spawnSyncFn('tmux', ['-S', socketPath, 'list-sessions', '-F', '#{session_name}\t#{@px_host_pid}\t#{@px_supervisor_pid}\t#{session_attached}'], { encoding: 'utf8', timeout: 5000 });
  if (listed.status !== 0) { return []; }
  return String(listed.stdout).split('\n').filter(Boolean).map(line => {
    const [name, host, supervisor, attached] = line.split('\t');
    return { name, hostPid: positivePid(host), supervisorPid: positivePid(supervisor), attached: Number(attached) > 0 };
  });
}

/** Stop the Mission's server and drop its socket once no session remains. */
export function stopEmptyServer(socketPath: string, spawnSyncFn: SpawnSyncFn = spawnTmuxCommand): void {
  if (listTmuxSessions(socketPath, spawnSyncFn).length > 0) { return; }
  spawnSyncFn('tmux', ['-S', socketPath, 'kill-server'], { stdio: 'ignore', timeout: 5000 });
  fs.rmSync(socketPath, { force: true });
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
}

function isReconciledOperationWindow(name: string, host: string | undefined, supervisor: string | undefined, role: string, allRoles: boolean): boolean {
  return (allRoles || name.startsWith(`${role}-`)) && Boolean(host || supervisor);
}

/** Stop unsupervised operation windows; idle shells and other roles survive. */
export function reconcileOrphanSessions(
  identity: { readonly repositoryKey: string; readonly missionId: string; readonly role: string },
  options: { configuration?: ParallixConfiguration; spawnSyncFn?: SpawnSyncFn; isAlive?: (_pid: number) => boolean; allRoles?: boolean } = {},
): string[] {
  const socketPath = missionSocketPath(identity, options.configuration ?? DEFAULT_CONFIGURATION);
  const session = tmuxSessionName(identity);
  const spawnSyncFn = options.spawnSyncFn ?? spawnTmuxCommand;
  const isAlive = options.isAlive ?? pidAlive;
  if (!fs.existsSync(socketPath)) { return []; }
  const listed = spawnSyncFn('tmux', ['-S', socketPath, 'list-windows', '-t', `=${session}`, '-F', '#{window_name}\t#{@px_host_pid}\t#{@px_supervisor_pid}\t#{@px_command_pid}'], { encoding: 'utf8', timeout: 5000 });
  if (listed.status !== 0) { return []; }
  const killed: string[] = [];
  for (const line of String(listed.stdout).split('\n').filter(Boolean)) {
    const [name, host, supervisor, command] = line.split('\t');
    if (!isReconciledOperationWindow(name, host, supervisor, identity.role, Boolean(options.allRoles))) { continue; }
    const hostPid = positivePid(host);
    const supervisorPid = positivePid(supervisor);
    if (hostPid !== null && isAlive(hostPid) && supervisorPid !== null && isAlive(supervisorPid)) { continue; }
    const commandPid = positivePid(command);
    if (commandPid !== null) {
      spawnSyncFn('tmux', ['-S', socketPath, 'run-shell', '-t', `=${session}:${name}`, `kill -s TERM ${commandPid} 2>/dev/null; sleep 0.25`], { stdio: 'ignore', timeout: 5000 });
    }
    spawnSyncFn('tmux', ['-S', socketPath, 'kill-window', '-t', `=${session}:${name}`], { stdio: 'ignore', timeout: 5000 });
    killed.push(name);
  }
  return killed;
}

/** Argument vector that attaches the operator terminal to one run's session. */
export function tmuxAttachArgs(socketPath: string, sessionName: string, readOnly: boolean): string[] {
  return ['-S', socketPath, 'attach-session', ...(readOnly ? ['-r'] : []), '-t', `=${sessionName}`];
}

/**
 * Supervise a whole CLI command without applying agent confinement to the CLI.
 * `onOutput` receives every byte the operation pane relays (stderr merged by
 * the terminal), whether or not an operator is attached (TASK-2749).
 */
export function superviseTmuxLaunch(launch: TmuxLaunch, options: { onOutput?: (_stream: 'stdout' | 'stderr', _chunk: Buffer) => void; deepInfraKey?: string } = {}): Promise<TmuxLaunchExit> {
  return new Promise((resolve, reject) => {
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    const env = withoutDeepInfraCredential({ ...process.env });
    const child = childProcess.spawn(launch.command, launch.args, { stdio: [options.deepInfraKey ? 'pipe' : 'inherit', 'pipe', 'pipe'], env, detached: true });
    if (options.deepInfraKey) {
      child.stdin?.on('error', () => { /* The host exit reports early failure. */ });
      child.stdin?.end(options.deepInfraKey);
    }
    let client: childProcess.ChildProcess | null = null;
    let finished = false;
    let commandClosed = false;
    let commandExit: TmuxLaunchExit = { exitCode: 1, signal: null };
    let attachedOnce = false;
    let attaching: ReturnType<typeof setTimeout> | null = null;
    let readiness: childProcess.ChildProcess | null = null;
    child.stdout?.on('data', chunk => { options.onOutput?.('stdout', chunk); if (!client) { process.stdout.write(chunk); } });
    if (options.onOutput) { child.stderr?.on('data', chunk => options.onOutput!('stderr', chunk)); }
    child.stderr?.pipe(process.stderr, { end: false });
    const scheduleAttach = () => {
      if (!finished && !commandClosed && !client && !attaching) { attaching = setTimeout(attach, 50); }
    };
    const attach = () => {
      attaching = null;
      if (finished) { return; }
      readiness = childProcess.execFile('tmux', commandClosed
        ? ['-S', launch.socketPath, 'has-session', '-t', `=${launch.sessionName}`]
        : ['-S', launch.socketPath, 'display-message', '-p', '-t', `=${launch.sessionName}:${launch.windowName}`, '#{pane_id}'], { timeout: 500, env }, error => {
        readiness = null;
        if (finished) { return; }
        if (error) { if (commandClosed) { settle(commandExit); } else { scheduleAttach(); } return; }
        client = childProcess.spawn('tmux', ['-S', launch.socketPath, 'attach-session', '-t', `=${launch.sessionName}`], { stdio: 'inherit', env });
        attachedOnce = true;
        const attached = client;
        attached.once('error', () => {
          if (client === attached) { client = null; }
          if (commandClosed) { settle(commandExit); } else { scheduleAttach(); }
        });
        attached.once('exit', code => {
          if (client !== attached) { return; }
          client = null;
          if (commandClosed) { settle(commandExit); }
          // A non-zero attach can race the just-created server/window. Retry
          // while the supervised command is still alive; a clean detach must
          // remain detached and therefore does not trigger a new attachment.
          else if (code !== 0) { scheduleAttach(); }
        });
      });
    };
    if (interactive) { scheduleAttach(); }
    const interrupt = () => { if (commandClosed) { client?.kill('SIGINT'); } else { child.kill('SIGINT'); } };
    const terminate = () => { if (commandClosed) { client?.kill('SIGTERM'); } else { child.kill('SIGTERM'); } };
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', terminate);
    const cleanup = () => {
      finished = true;
      if (attaching) { clearTimeout(attaching); }
      readiness?.kill('SIGTERM');
      client?.kill('SIGTERM');
      process.removeListener('SIGINT', interrupt);
      process.removeListener('SIGTERM', terminate);
      launch.cleanup();
    };
    const settle = (result: TmuxLaunchExit) => { if (finished) { return; } cleanup(); resolve(result); };
    child.once('error', err => { cleanup(); reject(err); });
    child.once('close', (code, signal) => {
      commandClosed = true;
      commandExit = { exitCode: code, signal: signal ?? null };
      if (attaching) { clearTimeout(attaching); attaching = null; }
      // An attached client is part of this interactive command's lifecycle.
      // Keep px alive while the operator reads the retained console, then
      // return only after an explicit tmux detach.  This avoids leaving an
      // inherited-stdio tmux child orphaned after the entry process exits.
      if (client) { return; }
      if (interactive && !attachedOnce) { if (!readiness) { attach(); } return; }
      settle(commandExit);
    });
  });
}

/** Explicit idle-terminal cleanup; never cancel an operation as a side effect. */
export function closeMissionTerminal(socketPath: string, sessionName: string, spawnSyncFn: SpawnSyncFn = spawnTmuxCommand): void {
  const windows = spawnSyncFn('tmux', ['-S', socketPath, 'list-windows', '-t', `=${sessionName}`, '-F', '#{@px_host_pid}'], { encoding: 'utf8', timeout: 5000 });
  if (windows.status !== 0) { throw new Error('Cannot inspect mission terminal before closing it.'); }
  if (String(windows.stdout).split('\n').some(pid => positivePid(pid) !== null)) {
    throw new Error('Mission terminal has an owned operation; stop it before closing the terminal.');
  }
  const closed = spawnSyncFn('tmux', ['-S', socketPath, 'kill-session', '-t', `=${sessionName}`], { stdio: 'ignore', timeout: 5000 });
  if (closed.status !== 0) { throw new Error('Could not close mission terminal.'); }
  stopEmptyServer(socketPath, spawnSyncFn);
}

/** Worktree cleanup retires idle consoles now, or after active operations drain. */
export function retireMissionTerminal(socketPath: string, sessionName: string, spawnSyncFn: SpawnSyncFn = spawnTmuxCommand): void {
  if (!fs.existsSync(socketPath)) { return; }
  if (listTmuxSessions(socketPath, spawnSyncFn).length === 0) { stopEmptyServer(socketPath, spawnSyncFn); return; }
  const retired = spawnSyncFn('tmux', ['-S', socketPath, 'set-option', '-t', sessionName, '@px_retired', '1'], { stdio: 'ignore', timeout: 5000 });
  if (retired.status !== 0) { throw new Error('Cannot retire mission terminal during worktree cleanup.'); }
  finishRetiredTerminal(socketPath, sessionName, spawnSyncFn);
}

function finishRetiredTerminal(socketPath: string, sessionName: string, spawnSyncFn: SpawnSyncFn): void {
  const retired = spawnSyncFn('tmux', ['-S', socketPath, 'show-option', '-v', '-t', sessionName, '@px_retired'], { encoding: 'utf8', timeout: 5000 });
  if (retired.status !== 0 || String(retired.stdout).trim() !== '1') { return; }
  if (listTmuxSessions(socketPath, spawnSyncFn).some(session => session.name === sessionName && session.attached)) { return; }
  const windows = spawnSyncFn('tmux', ['-S', socketPath, 'list-windows', '-t', `=${sessionName}`, '-F', '#{@px_host_pid}'], { encoding: 'utf8', timeout: 5000 });
  if (windows.status === 0 && !String(windows.stdout).split('\n').some(pid => positivePid(pid) !== null)) {
    closeMissionTerminal(socketPath, sessionName, spawnSyncFn);
  }
}
