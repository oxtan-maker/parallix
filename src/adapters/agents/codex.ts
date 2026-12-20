import { failureReason, recognizedFailureReason, type FailureReason } from '../../domain/failure-reason.js';
import { DECISION_CREDENTIAL_ENV } from '../../domain/decision-credentials.js';
import { withoutDeepInfraCredential } from '../config/deepinfra-environment.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AgentProcessResult, AgentProcessSpawn } from './agent-process-types.js';
import { spawnAndTee, type SpawnTeeOptions } from '../process/spawn-tee.js';
import { wrapWithBubblewrap } from '../process/bubblewrap.js';
import { extractCodexTelemetry, latestExhaustedRateLimitReset } from './codex-telemetry.js';

type CodexRolloutTelemetry = NonNullable<ReturnType<typeof extractCodexTelemetry>>;
import { codexHomeRoot, originatingCodexStateRoot } from '../config/state-homes.js';
import type { SessionMarkerPort } from '../../application/domain-ports.js';
import type { MissionId } from '../../domain/mission.js';
import type { SessionRole } from '../../domain/session.js';

interface CodexInvocationOptions {
  configuration?: ParallixConfiguration;
  prompt: string;
  worktree: string;
  interactive?: boolean;
  env?: NodeJS.ProcessEnv;
  resume?: boolean;
  sessionId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  /** Enable Codex's native sandbox when Bubblewrap is unavailable. */
  sandbox?: boolean;
}

/**
 * A Codex launch handed to spawn-tee: argv plus the spawn options.
 *
 * `input` carries the prompt on stdin for the headless `exec` paths; the
 * interactive TUI owns stdin and therefore omits it. `CODEX_HOME` is present
 * only for the headless paths, which keep worktree-local Codex state.
 */
interface CodexInvocation {
  command: string;
  args: string[];
  options: {
    stdio: 'inherit';
    input?: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
  };
}

interface StartCodexAgentOptions extends CodexInvocationOptions {
  teeOptions?: SpawnTeeOptions;
  slug?: MissionId | null;
  role?: SessionRole | null;
  /** Checked application port for session markers (architecture migration cutover). */
  sessionMarkerPort?: SessionMarkerPort;
}

// Injectable I/O for tests. Production uses the real spawn-tee / export capture.
let _spawnAndTee: AgentProcessSpawn = spawnAndTee;
let _sessionPort: SessionMarkerPort | null = null;
let _rateLimitProbeTimeoutMs = 1000;

// Test hooks: override the launcher's I/O without touching the public signature.
function __setSpawnAndTeeForTest(fn: AgentProcessSpawn | null) { _spawnAndTee = fn || spawnAndTee; }
/** @deprecated Test compatibility hook; file-backed sessions are no longer used. */
function __setSessionsForTest(_mod: unknown) { /* no-op */ }
function __setSessionPortForTest(port: SessionMarkerPort | null) { _sessionPort = port; }
function __setRateLimitProbeTimeoutForTest(timeoutMs: number | null) { _rateLimitProbeTimeoutMs = timeoutMs ?? 1000; }

// Codex outputs "To continue this session, run codex resume <id>" at the end.
// Also captures the session ID from the "Interaction Summary" block.
const CODEX_SESSION_ID_RE = /codex\s+resume\s+([0-9a-f-]+)/i;
const CODEX_SESSION_ID_ALT_RE = /Session ID:\s*([0-9a-f-]+)/i;

function extractCodexSessionId(stdout: string) {
  if (!stdout) {return null;}
  const m = CODEX_SESSION_ID_RE.exec(stdout);
  if (m) {return m[1];}
  const m2 = CODEX_SESSION_ID_ALT_RE.exec(stdout);
  if (m2) {return m2[1];}
  return null;
}

function resolveCodexCommand() {
  return 'codex';
}

function hasLiveTty() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function codexModelArgs(model: string | null) { return model ? ['-m', model] : []; }

function configuredCodexReasoningEffort(configuration: ParallixConfiguration) {
  return configuration.agents.codexReasoningEffort ?? null;
}

// Headless `codex exec` and `codex exec resume` read the prompt from stdin when
// it is `-` (verified against codex-cli 0.162.1). One argv element is capped at
// 128 KiB on Linux, so a large recovery prompt passed as an argument fails the
// spawn with E2BIG before Codex runs.
const CODEX_STDIN_PROMPT = '-';

function buildCodexDraftInvocation({ configuration = DEFAULT_CONFIGURATION, prompt, worktree, interactive = hasLiveTty(), env: extraEnv = {}, resume = false, sessionId = null, model = null, reasoningEffort = configuredCodexReasoningEffort(configuration), sandbox = false }: CodexInvocationOptions): CodexInvocation {
  const configArgs = headlessCodexOverrides(worktree, reasoningEffort);
  const baseEnv = configuration.forwardedEnvironment;
  if (resume) {
    const args = [...configArgs, 'exec'];
    if (sandbox) {args.push('--sandbox', 'workspace-write');}
    args.push('resume');
    if (sessionId) {
      args.push(sessionId);
    } else {
      args.push('--last');
    }
    if (model) {args.push('-m', model);}
    args.push(CODEX_STDIN_PROMPT);
    return {
      command: resolveCodexCommand(),
      args,
      options: {
        stdio: 'inherit',
        input: prompt,
        cwd: worktree,
        env: { ...baseEnv, ...extraEnv, HOME: configuration.storage.homeDirectory, CODEX_HOME: codexStateRoot(worktree) }
      }
    };
  }

  const modelArgs = codexModelArgs(model);
  const env = { ...baseEnv, ...extraEnv, HOME: configuration.storage.homeDirectory };
  if (interactive) {
    // The interactive TUI owns the terminal's stdin, so only headless exec reads the prompt there.
    return {
      command: resolveCodexCommand(),
      args: [...configArgs, '--full-auto', ...modelArgs, '--cd', worktree, prompt],
      options: { stdio: 'inherit', cwd: worktree, env }
    };
  }
  return {
    command: resolveCodexCommand(),
    args: [...configArgs, 'exec', ...(sandbox ? ['--sandbox', 'workspace-write'] : []), ...modelArgs, '--cd', worktree, CODEX_STDIN_PROMPT],
    options: { stdio: 'inherit', input: prompt, cwd: worktree, env: { ...env, CODEX_HOME: codexStateRoot(worktree) } }
  };
}

function startCodexDraftAgent({ configuration = DEFAULT_CONFIGURATION, prompt, worktree, env = {}, resume = false, sessionId = null, model = null, reasoningEffort = configuredCodexReasoningEffort(configuration), sandbox = false, teeOptions = {}, slug = null, role = null, sessionMarkerPort }: StartCodexAgentOptions) {
  // The launcher always tees through spawnAndTee for limit-hit detection, which
  // forces child stdio to ['inherit', 'pipe', 'pipe']. Codex's `--full-auto`
  // interactive UI requires a TTY on stdout, so we always use the headless
  // `exec` path here regardless of whether the parent has a TTY.
  ensureCodexHome(worktree, configuration);

  const invocationStartMs = Date.now();

  async function spawnInvocation(invocation: ReturnType<typeof buildCodexDraftInvocation>) {
    const options = { ...invocation.options, ...teeOptions, configuration };
    // Linux bounds each argv string, regardless of the overall argument budget.
    // Keep the complete prompt and read it through stdin for large launches.
    if (Buffer.byteLength(prompt) < 64 * 1024) { return await _spawnAndTee(invocation.command, invocation.args, options); }
    const directory = fs.mkdtempSync(path.join(codexHomeRoot(worktree), '.prompt-'));
    const stdinPath = path.join(directory, 'stdin');
    try {
      fs.writeFileSync(stdinPath, prompt, { mode: 0o600 });
      return await _spawnAndTee(invocation.command, [...invocation.args.slice(0, -1), '-'], { ...options, stdinPath });
    } finally { fs.rmSync(directory, { recursive: true, force: true }); }
  }

  function isStaleSessionResult(result: AgentProcessResult) {
    // Adapter-owned parsing of Codex CLI diagnostics; never exposed as a workflow signal.
    if (!result) {return false;}
    return recognizedFailureReason(result.failureReason)?.code === 'provider-session-missing';
  }

  async function processResult(result: AgentProcessResult) {
    if (result && result.stdout) {
      result.sessionId = extractCodexSessionId(result.stdout) || undefined;
    }
    if (result) {
      // Real usage telemetry comes from the rollout JSONL in the isolated
      // worktree state root, not stdout.
      try {
        const telemetry = extractCodexTelemetry(codexHomeRoot(worktree), { sinceMs: invocationStartMs });
        if (telemetry) {
          result.telemetry = telemetry;
          if (telemetry.model) {result.model = telemetry.model;}
          if (telemetry.provider) {result.provider = telemetry.provider;}
          let translated = rolloutFailureReason(result, telemetry);
          if (translated?.code === 'agent-quota' && typeof translated.context?.resetAt !== 'string') {
            const probedReset = await probeCodexRateLimitReset(worktree, configuration, env);
            if (probedReset !== null) { translated = usageLimitFailureReason(probedReset); }
          }
          result.failureReason = translated ?? result.failureReason;
        }
      } catch (_) {
        // Telemetry is best-effort; never let it break the launch result.
      }
    }
    return result;
  }

  function staleSessionHandler(invocation: ReturnType<typeof buildCodexDraftInvocation>) {
    return spawnInvocation(invocation)
      .then(async (result: AgentProcessResult) => {
        if (isStaleSessionResult(result) && worktree && resume) {
          try {
            const port = sessionMarkerPort || _sessionPort;
            if (!port || !slug || !role) {
              throw new Error('Could not clear stale session marker: SessionMarkerPort is required');
            }
            await port.delete(slug, role);
          } catch (error) { throw error; }
          const freshInv = buildCodexDraftInvocation({ configuration, prompt, worktree, interactive: false, env, resume: false, sessionId: null, model, reasoningEffort, sandbox });
          return spawnInvocation(freshInv);
        }
        return result;
      })
      .then(processResult);
  }

  const invocation = buildCodexDraftInvocation({ configuration, prompt, worktree, interactive: false, env, resume, sessionId, model, reasoningEffort, sandbox });
  const resultPromise = staleSessionHandler(invocation);

  return { invocation, resultPromise };
}


/**
 * Codex records why a turn stopped in its own rollout, not in a stream Parallix parses.
 * Translate server overload into provider-unavailable and usage limits into agent-quota.
 * The quota reset is the latest provider-advertised reset among exhausted windows.
 * A provider-typed reason already on the result wins, and every other identity keeps
 * the fail-closed process reason.
 */
function rolloutFailureReason(result: AgentProcessResult, telemetry: CodexRolloutTelemetry): FailureReason | null {
  const processFailed = !((result.status === 0 || result.status === undefined) && !result.signal && !result.error);
  const prior = result.failureReason as FailureReason | undefined;
  if (!processFailed || (prior && prior.source !== 'process')) { return null; }
  if (telemetry.terminalError?.codexErrorInfo === 'server_overloaded') {
    return failureReason('provider-unavailable', 'provider', { providerCode: 'server_overloaded' });
  }
  if (telemetry.terminalError?.codexErrorInfo !== 'usage_limit_exceeded') { return null; }
  return usageLimitFailureReason(telemetry.rateLimitResetsAt);
}

function usageLimitFailureReason(resetEpochSeconds: number | null): FailureReason {
  const resetAt = resetEpochSeconds === null ? null : new Date(resetEpochSeconds * 1000);
  return failureReason('agent-quota', 'provider', {
    providerCode: 'usage_limit_exceeded',
    ...(resetAt && Number.isFinite(resetAt.getTime()) ? { resetAt: resetAt.toISOString() } : {}),
  });
}

async function probeCodexRateLimitReset(worktree: string, configuration: ParallixConfiguration, extraEnv: NodeJS.ProcessEnv): Promise<number | null> {
  let child: ChildProcess;
  try {
    const environment = withoutDeepInfraCredential({ ...configuration.forwardedEnvironment, ...extraEnv, HOME: configuration.storage.homeDirectory, CODEX_HOME: codexStateRoot(worktree) });
    for (const name of DECISION_CREDENTIAL_ENV) { delete environment[name]; }
    const confined = wrapWithBubblewrap(resolveCodexCommand(), ['app-server'], worktree, configuration);
    child = spawn(confined.command, confined.args, {
      cwd: worktree,
      env: environment,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
  } catch { return null; }

  return await new Promise(resolve => {
    let settled = false;
    let responseBuffer = '';
    let deadline: NodeJS.Timeout;
    const armDeadline = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => finish(null), _rateLimitProbeTimeoutMs);
      deadline.unref();
    };
    const finish = (resetAt: number | null) => {
      if (settled) { return; }
      settled = true;
      clearTimeout(deadline);
      void terminateAndReap(child).then(() => resolve(resetAt));
    };
    const write = (message: object) => {
      if (!child.stdin?.writable) { finish(null); return; }
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const handleLine = (line: string) => {
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { finish(null); return; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { finish(null); return; }
      const response = parsed as { id?: unknown; result?: { rateLimits?: unknown }; error?: unknown };
      if (response.id === 1) {
        if (response.error || !response.result) { finish(null); return; }
        armDeadline();
        write({ method: 'initialized' });
        write({ id: 2, method: 'account/rateLimits/read', params: null });
      } else if (response.id === 2) {
        finish(response.error ? null : latestExhaustedRateLimitReset(response.result?.rateLimits));
      }
    };

    child.once('error', () => finish(null));
    child.once('close', () => finish(null));
    child.stdin?.once('error', () => finish(null));
    child.stdout?.on('data', chunk => {
      responseBuffer += String(chunk);
      if (responseBuffer.length > 64 * 1024) { finish(null); return; }
      let newline = responseBuffer.indexOf('\n');
      while (!settled && newline >= 0) {
        const line = responseBuffer.slice(0, newline).trim();
        responseBuffer = responseBuffer.slice(newline + 1);
        if (line) { handleLine(line); }
        newline = responseBuffer.indexOf('\n');
      }
    });
    armDeadline();
    write({ id: 1, method: 'initialize', params: { clientInfo: { name: 'parallix', version: '1' }, capabilities: null } });
  });
}

async function terminateAndReap(child: ChildProcess): Promise<void> {
  child.stdin?.end();
  if (child.exitCode !== null || child.signalCode !== null) { return; }
  child.kill('SIGTERM');
  if (await waitForChildClose(child, 50)) { return; }
  child.kill('SIGKILL');
  await waitForChildClose(child, 100);
}

function waitForChildClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) { return Promise.resolve(true); }
  return new Promise(resolve => {
    const timer = setTimeout(() => done(false), timeoutMs);
    timer.unref();
    const onClose = () => done(true);
    const done = (closed: boolean) => {
      clearTimeout(timer);
      child.off('close', onClose);
      resolve(closed);
    };
    child.once('close', onClose);
  });
}

function codexStateRoot(worktree: string) {
  return path.join(codexHomeRoot(worktree), '.codex');
}

function codexConfigPath(worktree: string) {
  return path.join(codexHomeRoot(worktree), '.codex', 'config.toml');
}

function codexAuthPath(worktree: string) {
  return path.join(codexHomeRoot(worktree), '.codex', 'auth.json');
}

// JSON string escapes are valid TOML, except that TOML also forbids a raw DEL and
// the escape of a lone surrogate. The UTF-8 round trip replaces one as Node does for paths.
function tomlString(value: unknown) {
  return JSON.stringify(Buffer.from(String(value)).toString()).replaceAll('\x7f', '\\u007F');
}

function replaceWithLink(source: string, target: string) {
  if (path.resolve(source) === path.resolve(target)) {return;}
  try {
    fs.unlinkSync(target);
  } catch (error: unknown) {
    if (error && (error as NodeJS.ErrnoException).code !== 'ENOENT') {throw error;}
  }
  if (!fs.existsSync(source)) {return;}
  fs.symlinkSync(source, target);
}

function headlessCodexOverrides(worktree: string, reasoningEffort: string | null = null) {
  const worktreeParent = path.dirname(path.resolve(worktree));
  // Codex splits override keys at every dot, even inside quotes, so project paths
  // must travel in the value. One inline table: a second `projects=` would replace
  // the first. Codex merges it with the operator's own project entries.
  // A Set: at the filesystem root the parent is the worktree, and TOML rejects a repeated key.
  const trusted = [...new Set([worktreeParent, path.resolve(worktree)])]
    .map(project => `${tomlString(project)}={trust_level="trusted"}`);
  return [
    ...(reasoningEffort ? ['--config', `model_reasoning_effort=${tomlString(reasoningEffort)}`] : []),
    '--config', 'features.multi_agent=true',
    '--config', 'approval_policy="never"',
    '--config', `projects={${trusted.join(',')}}`,
  ];
}

function ensureCodexHome(worktree: string, configuration: ParallixConfiguration = DEFAULT_CONFIGURATION) {
  const stateRoot = codexStateRoot(worktree);
  fs.mkdirSync(stateRoot, { recursive: true });
  const sourceStateRoot = originatingCodexStateRoot(configuration);

  // Retain the operator's configuration and file-based auth without copying
  // their contents into the mission. Sessions, logs, and cache remain under
  // the worktree-local CODEX_HOME, preserving mission isolation.
  replaceWithLink(path.join(sourceStateRoot, 'config.toml'), codexConfigPath(worktree));
  replaceWithLink(path.join(sourceStateRoot, 'auth.json'), codexAuthPath(worktree));

  // Preserve the existing mission-local Graphify skill seed. Unlike config and
  // auth, this is installed instruction content rather than operator state or
  // credentials, so it remains a copy within the isolated mission workspace.
  const sourceSkillPath = path.join(configuration.storage.homeDirectory || os.homedir(), '.agents', 'skills', 'graphify');
  if (fs.existsSync(sourceSkillPath)) {
    fs.cpSync(sourceSkillPath, path.join(codexHomeRoot(worktree), '.agents', 'skills', 'graphify'), { recursive: true });
  }
}

// Codex sometimes exits 1 after a turn that actually completed (e.g. a
// cleanup-path crash once the model has already responded). The rollout
// JSONL under codexHomeRoot is written directly by the Codex CLI as it
// processes the turn, so a non-zero-usage token_count event there is
// trustworthy evidence the run produced real work, independent of the
// final exit code. Mirrors isSpuriousOpencodeExit() in opencode.ts.
// Token usage is not completion: a turn the rollout records as ended by a
// terminal error (e.g. a usage limit after millions of tokens) failed.
function isSpuriousCodexExit(result: AgentProcessResult) {
  if (!result || result.status !== 1 || result.signal || result.error) {return false;}
  const t = result.telemetry as (AgentProcessResult['telemetry'] & Partial<Pick<CodexRolloutTelemetry, 'terminalError'>>) | null | undefined;
  if (t?.terminalError) {return false;}
  const positive = (key: string) => typeof t?.[key] === 'number' && t[key] > 0;
  return positive('totalTokens') || positive('inputTokens') || positive('outputTokens');
}

export {
  codexAuthPath,
  buildCodexDraftInvocation,
  codexConfigPath,
  codexHomeRoot,
  codexStateRoot,
  ensureCodexHome,
  extractCodexSessionId,
  extractCodexTelemetry,
  isSpuriousCodexExit,
  resolveCodexCommand,
  startCodexDraftAgent,
  __setSpawnAndTeeForTest,
  __setRateLimitProbeTimeoutForTest,
  __setSessionsForTest,
  __setSessionPortForTest
};
