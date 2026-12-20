
// Tier 2 blocking e2e: launches the selected real agent family through its
// production launcher path over a throwaway repo, using the real `px` CLI.
//
// This is deliberately separate from test/e2e/lifecycle/mission-lifecycle.test.ts
// (Tier 1), which stubs `opencode` entirely and stays the deterministic
// workflow-composition harness. This file proves the launcher boundary that
// the stub cannot see: real CLI argument construction, real model selection,
// and real agent output parseability (see missions/task-1359/MISSION.md).
//
// This gate requires a workstation with `opencode` on PATH and the repo's
// configured custom-family local model reachable. See docs/real-agent-smoke.md
// for prerequisites, invocation, expected runtime, and failure buckets.

import { smokeProgress } from '../../helpers/smoke-progress.js';
import { StringDecoder } from 'node:string_decoder';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteMeasurementStore } from '../../../src/adapters/sqlite/measurement-store.js';
import { createTempRootRegistry } from '../../../src/adapters/verification/temp-root-registry.js';
import { uncoveredCriteria } from '../../../src/domain/checkpoint.js';
import { resolveProcessConfiguration } from '../../../src/composition/config.js';
import { tryAcquireCustomCapacity } from '../../../src/adapters/agents/custom-capacity.js';
import { workflowLauncherStatus } from '../../../src/adapters/agents/launcher-selection.js';
import { defaultStepEligibleFamilies } from '../../../src/adapters/agents/agent-block-selection.js';
import { defaultIsAgentBlockedNow } from '../../../src/adapters/agents/agent-launch-authority.js';
import { readScratchCapacity, reclaimAdmissionScratch, legacyCoverageBases } from '../../lib/test-runner-temp-roots.js';
import {
  CODEX_SMOKE_MODEL,
  configureKub2SmokeAdmission,
  configureRealAgentSmokeAdmissionHome,
  parsePiJson,
  resolveKub2SmokeRoute,
  selectRealAgentSmoke,
  type RealAgentSmokeSelection,
} from '../../helpers/real-agent-smoke-selection.js';

const tempRootRegistry = createTempRootRegistry();
process.on('SIGINT', () => { tempRootRegistry.cleanup(); process.exit(130); });
process.on('SIGTERM', () => { tempRootRegistry.cleanup(); process.exit(143); });
process.on('exit', () => tempRootRegistry.cleanup());

// `npm run build` emits the canonical bundle at build/px.mjs, which is also the
// target of package.json's `bin.px`. TASK-2288 retired the transitional
// dist/px.js, so the smoke run spawns the same artifact consumers install.
const CLI_ENTRY = path.resolve(import.meta.dirname, '..', '..', '..', 'build', 'px.mjs');

// Custom-family model for the smoke run comes from this repository's own
// workflow.config.json (adapters.agents.models.custom), so the e2e test always
// exercises the exact agent configuration Parallix itself runs with. The
// throwaway repo below still writes this value into its own workflow.config.json
// explicitly (config route), so the smoke run never depends on the developer's
// ambient PARALLIX_HOME/global state.
const workflowConfig = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, '..', '..', '..', 'workflow.config.json'), 'utf8'));
const CUSTOM_MODEL = workflowConfig?.adapters?.agents?.models?.custom;
const OVERRIDE_AGENT = process.env.PARALLIX_REAL_AGENT || null;
const OVERRIDE_MODEL = process.env.PARALLIX_REAL_AGENT_MODEL || null;
// Pi rejects placeholder credentials such as "dummy-key" before contacting a
// provider. The smoke fixture uses a local vLLM endpoint, for which any
// non-placeholder bearer token is sufficient, so give only its disposable
// copied configuration a deterministic test token.
const LOCAL_PI_E2E_API_KEY = 'parallix-pi-e2e-local-key';
const RUN_TIMEOUT_MS = Number(process.env.PARALLIX_REAL_AGENT_TIMEOUT_MS || 600000);
// The active phase runs up to three sequential model sessions in one px
// invocation (execute agent, a possible repair relaunch, and the autonomous
// review loop), so its finite wall deadline must cover three single-session
// budgets. Observed: a successful 10m18s execute followed by an 8m+ review was
// killed at the old 20m deadline after the reviewer had persisted approval.
const ACTIVE_TIMEOUT_MS = RUN_TIMEOUT_MS * 3;
const MIN_TMP_FREE_BYTES = Number(process.env.PARALLIX_REAL_AGENT_MIN_TMP_BYTES || 512 * 1024 * 1024);
// The fixture seeds this in its base checkout; the pre-draft hook writes a
// separate copy into each mission worktree. Verification requires it in both.
const PROVISIONED_MARKER = '.pre-draft-provisioned';
const SMOKE_GATE_COMMAND = './scripts/verify-local.sh all';

function runCommand(command: string, args: readonly string[], options: Omit<childProcess.SpawnSyncOptionsWithStringEncoding, 'encoding'> & { encoding?: BufferEncoding } = {}) {
  const result = childProcess.spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error && result.status === null) {
    throw result.error;
  }
  return result;
}

// Resolve against this process's own PATH first — this is the PATH the real
// `px` CLI (and the launcher's bare `opencode` spawn in lib/agents/opencode.ts)
// actually sees. A login-shell `bash -lc` fallback only covers tools whose
// location comes from profile scripts this process didn't inherit (rare, but
// git/bash/id can live there in some setups); user-local installs like
// opencode are frequently PATH-only in the current process, not in a fresh
// login shell, so checking the login shell first would produce false negatives.
function maybeCommandPath(command: string) {
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    if (!dir) {continue;}
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (_) { /* keep looking */ }
  }
  const probe = runCommand('bash', ['-lc', `command -v ${command}`], { encoding: 'utf8' });
  return probe.status === 0 ? (probe.stdout || '').trim() : null;
}

function opencodeCommandCandidates() {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (candidate: string | null | undefined) => {
    if (!candidate || seen.has(candidate)) {return;}
    seen.add(candidate);
    candidates.push(candidate);
  };

  pushCandidate(process.env.OPENCODE_BIN);
  pushCandidate('opencode');
  pushCandidate(path.join(os.homedir(), '.opencode', 'bin', 'opencode'));
  pushCandidate(path.join(os.homedir(), '.local', 'bin', 'opencode'));

  return candidates;
}

function maybeOpencodePath() {
  for (const candidate of opencodeCommandCandidates()) {
    if (candidate.includes(path.sep)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch (_) {
        continue;
      }
    }
    const resolved = maybeCommandPath(candidate);
    if (resolved) {return resolved;}
  }
  return null;
}

function piCommandCandidates() {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (candidate: string | null | undefined) => {
    if (!candidate || seen.has(candidate)) {return;}
    seen.add(candidate);
    candidates.push(candidate);
  };

  pushCandidate(process.env.PI_BIN);
  // Pi is often installed through nvm. The controlling agent can narrow
  // PATH before it starts this gate while retaining NVM_BIN; use the absolute
  // executable so setupRepository can place its real-pi symlink in binDir.
  if (process.env.NVM_BIN) {
    pushCandidate(path.join(process.env.NVM_BIN, 'pi'));
  }
  // Integration gates can be launched by a system Node process, which means
  // neither NVM_BIN nor process.execPath identifies the nvm-managed Pi
  // installation. Discover executable Pi candidates across installed nvm Node
  // versions before falling back to PATH.
  const nvmVersionsDir = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    for (const entry of fs.readdirSync(nvmVersionsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        pushCandidate(path.join(nvmVersionsDir, entry.name, 'bin', 'pi'));
      }
    }
  } catch (_) {
    // nvm is optional; the regular candidates below cover other installs.
  }
  // Match the production launcher's fallback for runners started from a
  // stripped environment that retains neither PATH nor NVM_BIN.
  pushCandidate(path.join(path.dirname(process.execPath), 'pi'));
  pushCandidate('pi');
  pushCandidate(path.join(os.homedir(), '.local', 'bin', 'pi'));

  return candidates;
}

function maybePiPath() {
  for (const candidate of piCommandCandidates()) {
    if (candidate.includes(path.sep)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch (_) {
        continue;
      }
    }
    const resolved = maybeCommandPath(candidate);
    if (resolved) {return resolved;}
  }
  return null;
}

function maybeCodexPath() {
  return maybeCommandPath(process.env.CODEX_BIN || 'codex');
}

function requireCommandPath(command: string, resolver = maybeCommandPath) {
  const resolved = resolver(command);
  assert.ok(resolved, `Expected command path for ${command}`);
  return resolved;
}

function runGit(cwd: string, args: string[]) {
  const result = runCommand('git', args, { cwd });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
  }
  return (result.stdout || '').trim();
}

// ---- Failure classification (SC6) ----
// Distinguishes failure buckets so a red run is diagnosable rather than
// mysterious:
//   local-model-environment  — opencode / pinned model unavailable, or the
//                               real backend hung/timed out
//   opencode-launcher-failure — the real opencode invocation rejected the
//                               launch itself (bad -m argument, auth,
//                               missing binary) — the TASK-1351 class
//   parallix-workflow-failure — opencode launched and ran, but Parallix's
//                               own contract broke (e.g. unparseable
//                               MISSION.md) — the TASK-1273 class
const LAUNCHER_FAILURE_PATTERNS = [
  /\bmodel not found\b/i,
  /\bno such model\b/i,
  /\bunknown model\b/i,
  /\binvalid (?:api )?key\b/i,
  /\bunauthorized\b/i,
  /\bwal_checkpoint\b/i,
  /\bsqlite\b/i,
  /\bunrecognized option\b|\bunknown option\b|\bno such option\b|\binvalid option\b/i,
  /\bENOENT\b/,
];

const MODEL_UNAVAILABLE_PATTERNS = [
  /\bECONNREFUSED\b/i,
  /\bECONNRESET\b/i,
  /\bETIMEDOUT\b/i,
  /\bENOTFOUND\b/i,
  /connection (?:refused|reset|timed? ?out)/i,
  /\bservice (?:is )?unavailable\b/i,
  /\b(?:502|503|504)\b/,
];

const TEMPORARY_RESOURCE_FAILURE_PATTERNS = [
  /\bENOSPC\b/i,
  /no space left on device/i,
  /unable to create .*index/i,
  /could not lock .*index/i,
  /index\.lock/i,
  /unable to create .*lock/i,
];

type TemporaryCapacityResult =
  | { ok: true; availableBytes: number; freeInodes: number }
  | { ok: false; bucket: 'environment-resource'; detail: string };

function temporaryCapacityPreflight({
  tmpDir = os.tmpdir(),
  requiredBytes = MIN_TMP_FREE_BYTES,
  capacity = readScratchCapacity,
  reclaim = reclaimAdmissionScratch,
  bases = legacyCoverageBases()
}: {
  tmpDir?: string;
  requiredBytes?: number;
  capacity?: (directory: string) => { availableBytes: number; freeInodes: number };
  reclaim?: (directories: readonly string[], bases: readonly string[], write: (line: string) => void) => Set<string>;
  bases?: readonly string[];
} = {}): TemporaryCapacityResult {
  function probeCapacity(): TemporaryCapacityResult {
    try {
      const reading = capacity(tmpDir);
      if (!Number.isFinite(reading.availableBytes) || !Number.isFinite(reading.freeInodes)) {
        return { ok: false, bucket: 'environment-resource', detail: `temporary-storage capacity is unavailable for ${tmpDir}` };
      }
      if (reading.freeInodes === 0) {
        return { ok: false, bucket: 'environment-resource', detail: `temporary-storage exhaustion at ${tmpDir}: 0 free inodes` };
      }
      if (reading.availableBytes < requiredBytes) {
        return { ok: false, bucket: 'environment-resource', detail: `temporary-storage exhaustion at ${tmpDir}: ${reading.availableBytes} bytes available, ${requiredBytes} required` };
      }
      return { ok: true, availableBytes: reading.availableBytes, freeInodes: reading.freeInodes };
    } catch (error) {
      return { ok: false, bucket: 'environment-resource', detail: `temporary-storage capacity check failed at ${tmpDir}: ${error instanceof Error ? error.message : String(error)}` };
    }
  }

  const initial = probeCapacity();
  if (initial.ok) {
    return initial;
  }

  // Low capacity detected — run safe same-filesystem reclamation on the deficient mount only.
  const diagnosticLines: string[] = [];
  try {
    reclaim([tmpDir], bases, line => diagnosticLines.push(line));
  } catch (_) { /* reclamation failure is not fatal; the recheck below decides */ }

  const recheck = probeCapacity();
  if (recheck.ok) {
    if (diagnosticLines.length > 0) {
      diagnosticLines.forEach(line => console.error(line));
    }
    return recheck;
  }

  // Reclamation did not help or failed — combine diagnostics into the failure.
  const detail = diagnosticLines.length > 0
    ? `${recheck.detail}\n${diagnosticLines.join('\n')}`
    : recheck.detail;
  return { ok: false, bucket: 'environment-resource', detail };
}

function classifyFailure({ stdout, stderr, status, signal }: Partial<Pick<childProcess.SpawnSyncReturns<string>, 'stdout' | 'stderr' | 'status' | 'signal'>>, phase = 'draft') {
  const text = `${stdout || ''}\n${stderr || ''}`;
  if (TEMPORARY_RESOURCE_FAILURE_PATTERNS.some((re) => re.test(text))) {
    return { bucket: 'environment-resource', detail: 'temporary-storage or Git index/lock creation failed; reclaim capacity and retry' };
  }
  if (signal) {
    return { bucket: 'local-model-environment', detail: `run was killed by signal ${signal} (likely a timeout waiting on the local model backend)` };
  }
  if (status === 143) {
    return { bucket: 'local-model-environment', detail: 'run terminated with SIGTERM while waiting for the configured model or runner' };
  }
  if (MODEL_UNAVAILABLE_PATTERNS.some((re) => re.test(text))) {
    return { bucket: 'local-model-environment', detail: 'local model backend appears unreachable (connection error)' };
  }
  if (LAUNCHER_FAILURE_PATTERNS.some((re) => re.test(text))) {
    return { bucket: 'opencode-launcher-failure', detail: 'opencode rejected the launch (bad model argument, auth failure, or missing binary)' };
  }
  return { bucket: 'parallix-workflow-failure', detail: `px ${phase} exited ${status} without a recognizable launcher/model error signature` };
}

// Cheap preflight: confirms the real opencode binary exists before spending
// the full run budget. Model/config validity is exercised by the actual
// `px draft --agent custom` launch below; do not fail early on auxiliary
// opencode subcommands like `opencode models`, which can be tighter or flakier
// than the launcher path this smoke test is meant to verify.
// The throwaway repo registers no routes; policy load refuses unregistered route entries.
function withoutUnregisteredRoutes(policy: { steps?: Record<string, { eligible?: string[] }> }) {
  for (const step of Object.values(policy.steps ?? {})) {
    if (step.eligible) { step.eligible = step.eligible.filter(entry => !entry.includes(':')); }
  }
  return policy;
}

function preflightCheck(agent: string, runner: string) {
  // Policy load requires adapters.agents.models for every listed family, so the
  // throwaway repo copies this repository's models (TASK-2892.01).
  if (agent === 'codex') {
    if (!maybeCodexPath()) {
      return 'codex binary not found on PATH. Install Codex and make the requested model available before running this override.';
    }
    return null;
  }
  if (runner === 'pi') {
    const piPath = maybePiPath();
    if (!piPath) {
      return 'pi binary not found on PATH. Install @earendil-works/pi-coding-agent and configure a working default model (~/.pi/agent/models.json + settings.json defaultModel) before running this gate.';
    }
    return null;
  }
  const opencodePath = maybeOpencodePath();
  if (!opencodePath) {
    return 'opencode binary not found on PATH. Install opencode and configure a working custom-family default model before running this gate.';
  }
  // Every flag the launcher builds (`opencode run --auto --format json -m <model> -s <id> --continue`)
  // must still be advertised by the installed binary; a rejected flag aborts the draft
  // before any model runs. Reading help costs no model call.
  const help = childProcess.spawnSync(opencodePath, ['run', '--help'], { encoding: 'utf8', timeout: 10_000 });
  const advertised = `${help.stdout}${help.stderr}`;
  const missing = ['--auto', '--format', '--model', '-m', '--session', '-s', '--continue'].filter(flag => !new RegExp(`(^|[\\s,])${flag}([\\s,=]|$)`, 'm').test(advertised));
  if (help.status !== 0 || missing.length) {
    return `installed opencode rejects launcher flags (${missing.join(', ') || 'run --help exited ' + help.status}); update src/adapters/agents/opencode.ts or opencode.`;
  }
  return null;
}

function assertScopedCodexLaunches(output: string, minimum: number, phase: string) {
  const launches = output.split('\n').filter(line => line.includes('Launching: codex '));
  assert.ok(launches.length >= minimum,
    `[parallix-workflow-failure] expected at least ${minimum} Codex launch(es) during ${phase}, got ${launches.length}`);
  for (const launch of launches) {
    assert.match(launch, /-m gpt-6-luna(?:\s|$)/,
      `[parallix-workflow-failure] ${phase} Codex launch did not retain gpt-6-luna: ${launch}`);
    assert.match(launch, /model_reasoning_effort="low"/,
      `[parallix-workflow-failure] ${phase} Codex launch did not retain low reasoning effort: ${launch}`);
  }
}

// Materialize links as private files; never retain aliases to operator settings.
function copyRunnerConfiguration(source: string, target: string, ancestors = new Set<string>()) {
  const realSource = fs.realpathSync(source);
  if (fs.statSync(realSource).isDirectory()) {
    assert.ok(!ancestors.has(realSource), `Cyclic runner configuration link: ${source}`);
    const branch = new Set([...ancestors, realSource]);
    fs.mkdirSync(target, { recursive: true });
    for (const entry of fs.readdirSync(realSource)) {
      copyRunnerConfiguration(path.join(realSource, entry), path.join(target, entry), branch);
    }
  } else {
    fs.copyFileSync(realSource, target);
  }
}

interface SmokePiModel {
  id: string;
  api?: string;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
}

interface SmokePiProvider {
  baseUrl: string;
  api?: string;
  models?: SmokePiModel[];
}

function pinSmokePiModel(provider: SmokePiProvider, model: string, contextWindow?: number): void {
  const models = provider.models ?? [];
  const matching = models.find(entry => entry.id === model);
  const limits = matching ?? models[0];
  const pinned: SmokePiModel = { ...matching, id: model, baseUrl: provider.baseUrl };
  const configuredContext = limits?.contextWindow ?? contextWindow;
  if (configuredContext) {
    pinned.contextWindow = Math.min(configuredContext, contextWindow ?? configuredContext);
    pinned.maxTokens = Math.min(limits?.maxTokens ?? 16384, pinned.contextWindow);
  } else if (limits?.maxTokens) {
    pinned.maxTokens = limits.maxTokens;
  }
  provider.api ??= limits?.api ?? 'openai-completions';
  provider.models = [pinned];
}

function setupRepository({ slug, title, agent = 'custom', runner = 'opencode', model = null, piProvider = null, piContextWindow, runnerCommandPath = '' }: { slug: string; title: string; agent?: string; runner?: string; model?: string | null; piProvider?: string | null; piContextWindow?: number; runnerCommandPath?: string }) {
  const toolWaitSeconds = Number(process.env.PARALLIX_REAL_AGENT_TOOL_WAIT_SECONDS || 0);
  assert.ok(Number.isInteger(toolWaitSeconds) && toolWaitSeconds >= 0 && toolWaitSeconds <= 60,
    'Manual smoke tool wait must be an integer from 0 to 60 seconds');
  const tmpRoot = tempRootRegistry.register(fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-real-agent-')));
  const repoRoot = path.join(tmpRoot, 'repo');
  const binDir = path.join(repoRoot, 'bin');
  const stateHome = path.join(tmpRoot, 'parallix-home');
  const piAgentHome = path.join(tmpRoot, 'pi-agent');

  // Pi takes an exclusive lock on its global settings and writes sessions
  // beneath its agent directory. Seed the model/default configuration into a
  // disposable writable directory so the real runner can execute in a
  // sandboxed integration process without mutating the operator's Pi state.
  if (agent === 'custom' && runner === 'pi') {
    fs.mkdirSync(piAgentHome, { recursive: true });
    const configuredPiAgentHome = path.join(os.homedir(), '.pi', 'agent');
    for (const fileName of ['models.json', 'settings.json', 'auth.json']) {
      const source = path.join(configuredPiAgentHome, fileName);
      if (fs.existsSync(source)) {
        fs.copyFileSync(source, path.join(piAgentHome, fileName));
      }
    }
    const piModelsPath = path.join(piAgentHome, 'models.json');
    if (fs.existsSync(piModelsPath)) {
      const piModels = parsePiJson(fs.readFileSync(piModelsPath, 'utf8'));
      if (piProvider && model) {
        pinSmokePiModel(piModels.providers[piProvider], model, piContextWindow);
      }
      for (const provider of Object.values(piModels.providers || {})) {
        if (provider && typeof provider === 'object' && 'apiKey' in provider && typeof provider.apiKey === 'string' && /^(?:dummy|placeholder)/i.test(provider.apiKey)) {
          provider.apiKey = LOCAL_PI_E2E_API_KEY;
        }
      }
      fs.writeFileSync(piModelsPath, `${JSON.stringify(piModels, null, 2)}\n`, 'utf8');
    }
    const piSettingsPath = path.join(piAgentHome, 'settings.json');
    if (fs.existsSync(piSettingsPath) || piProvider) {
      const settings = fs.existsSync(piSettingsPath) ? parsePiJson(fs.readFileSync(piSettingsPath, 'utf8')) : {};
      // The smoke owns model credentials, not the operator's optional packages
      // or skills. Those can bootstrap during shutdown and outlive the probe.
      settings.packages = [];
      settings.skills = [];
      // A routed smoke (PX-0076) pins its provider and model so the operator's
      // own default can never decide where the lifecycle runs.
      if (piProvider && model) {
        settings.defaultProvider = piProvider;
        settings.defaultModel = model;
      }
      fs.writeFileSync(piSettingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
    }
  }

  // Copy configuration and credentials, never the operator's mutable session DB.
  const opencodeConfigHome = path.join(tmpRoot, 'xdg-config');
  const opencodeDataHome = path.join(tmpRoot, 'xdg-data');
  if (agent === 'custom' && runner === 'opencode') {
    const sourceConfig = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');
    const targetConfig = path.join(opencodeConfigHome, 'opencode');
    fs.mkdirSync(targetConfig, { recursive: true });
    if (fs.existsSync(sourceConfig)) copyRunnerConfiguration(sourceConfig, targetConfig);
    const sourceAuth = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'opencode', 'auth.json');
    const targetData = path.join(opencodeDataHome, 'opencode');
    fs.mkdirSync(targetData, { recursive: true });
    if (fs.existsSync(sourceAuth)) fs.copyFileSync(sourceAuth, path.join(targetData, 'auth.json'));
  }

  // Hand-rolled backlog.md structure: equivalent to `backlog init` +
  // `backlog task create`, written directly for speed (no CLI dependency,
  // no interactive prompts) but complete enough that the `backlog` CLI and
  // px's backlog adapter both operate on it: full directory skeleton plus a
  // config.yml whose statuses cover every transition the px lifecycle
  // performs (backlog -> refined -> active -> review -> ready-for-integration).
  for (const dir of [
    ['backlog', 'tasks'],
    ['backlog', 'drafts'],
    ['backlog', 'completed'],
    ['backlog', 'archive', 'tasks'],
    ['backlog', 'archive', 'drafts'],
    ['backlog', 'decisions'],
    ['backlog', 'docs'],
    ['backlog', 'milestones']
  ]) {
    fs.mkdirSync(path.join(repoRoot, ...dir), { recursive: true });
  }
  fs.mkdirSync(path.join(repoRoot, 'config'), { recursive: true });
  fs.mkdirSync(path.join(repoRoot, 'config', 'verification-policy'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(stateHome, { recursive: true });

  // Force every workflow step onto the `custom` family via the product's own
  // blocklist mechanism (docs/agents.md "Local blocklist overrides", merged
  // from <PARALLIX_HOME>/agents.local.json). This does two things:
  //   1. Reviewer forcing: with no different-family agent eligible, the review
  //      loop takes its single-family fallback and assigns `custom` as the
  //      reviewer on its own PR (lib/review/review-loop.js), which the test
  //      asserts explicitly.
  //   2. Cost containment: no fallback or reviewer selection can ever launch
  //      an expensive cloud agent (claude/codex) from this blocking gate.
  const blocklist: Record<string, { blocked: boolean }> = { claude: { blocked: true }, codex: { blocked: true }, qwen: { blocked: true }, vibe: { blocked: true }, custom: { blocked: true } };
  delete blocklist[agent];
  fs.writeFileSync(path.join(stateHome, 'agents.local.json'), JSON.stringify({ blocklist }, null, 2), 'utf8');

  // The repository verification gate. It fails in a checkout that was not
  // provisioned, which is where task-2553 stalled: its gates ran in a worktree
  // with no dependencies installed. Which area a gate runs is not
  // checked here — the pre-review gate legitimately falls back to the
  // configured defaultArea when the changed files name no area, and the
  // push-gate area is covered by test/unit/adapters/cli/commands/integrate-gate-rebound-and-repair-contract.test.ts (task-2561 (b)).
  fs.mkdirSync(path.join(repoRoot, 'scripts'), { recursive: true });
  const verifyStub = path.join(repoRoot, 'scripts', 'verify-local.sh');
  fs.writeFileSync(verifyStub, [
    '#!/usr/bin/env bash',
    `[ -f ${PROVISIONED_MARKER} ] || { echo "verify-local.sh: this worktree was not provisioned by the pre-draft hook" >&2; exit 1; }`,
    'exit 0',
    '',
  ].join('\n'), 'utf8');
  fs.chmodSync(verifyStub, 0o755);

  fs.writeFileSync(path.join(repoRoot, 'backlog', 'config.yml'), [
    'project_name: "real-agent-smoke"',
    'default_status: "backlog"',
    'statuses: ["backlog", "refined", "active", "review", "ready-for-integration", "done"]',
    'labels: []',
    'date_format: yyyy-mm-dd',
    'max_column_width: 20',
    'auto_open_browser: false',
    // default_port must be present: the backlog CLI adds it when absent, which
    // would dirty the committed tree mid-draft and fail draft's repo-state check.
    'default_port: 6420',
    'remote_operations: false',
    'auto_commit: false',
    'bypass_git_hooks: false',
    'check_active_branches: true',
    'active_branch_days: 30',
    'task_prefix: "task"',
    ''
  ].join('\n'), 'utf8');

  // Real launcher on PATH — unlike test/e2e/lifecycle/mission-lifecycle.test.ts, no
  // scripted stub is installed here (SC3: the production launch path must
  // actually be reached). Symlink whichever binary the runner under test
  // needs (resolveCustomRunner dispatches to it at runtime).
  if (agent === 'codex') {
    fs.symlinkSync(requireCommandPath('codex', maybeCodexPath), path.join(binDir, 'codex'));
  } else if (runner === 'pi') {
    fs.symlinkSync(requireCommandPath('pi', maybePiPath), path.join(binDir, 'pi'));
  } else {
    fs.symlinkSync((runnerCommandPath || requireCommandPath('opencode', maybeOpencodePath)), path.join(binDir, 'opencode'));
  }
  fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
  fs.symlinkSync(requireCommandPath('git'), path.join(binDir, 'git'));
  fs.symlinkSync(requireCommandPath('bash'), path.join(binDir, 'bash'));
  fs.symlinkSync(requireCommandPath('id'), path.join(binDir, 'id'));
  // The agent records the mission contract by calling `px`. It must reach this
  // checkout's build: an installed release on the inherited PATH lacks this
  // branch's commands, so the gate would test the wrong code.
  fs.symlinkSync(CLI_ENTRY, path.join(binDir, 'px'));

  // Pi treats the first slash in an explicit model as a provider separator.
  const launchModel = piProvider && model ? `${piProvider}/${model}` : model;
  fs.writeFileSync(path.join(repoRoot, 'workflow.config.json'), JSON.stringify({
    product: { name: 'real-agent-smoke', targetUser: 'tests' },
    verificationPolicy: { artifact: 'config/verification-policy/time-policy.json' },
    adapters: {
      tasks: { provider: 'backlog-md', storage: 'backlog', stateMap: 'config/state-map.json' },
      agents: { maxConcurrentCustom: workflowConfig?.adapters?.agents?.maxConcurrentCustom,
        models: { ...workflowConfig?.adapters?.agents?.models, ...(launchModel ? { [agent]: launchModel } : {}) }, runners: agent === 'custom' ? { custom: runner } : {} },
      missions: { baseDir: 'missions', branchPrefix: 'mission/', worktreePattern: '../<repo>-<slug>' },
      verification: { command: './scripts/verify-local.sh {{area}}', defaultArea: 'all' },
      gates: { preIntegration: [{ key: 'smoke-verification', command: SMOKE_GATE_COMMAND, order: 1 }] },
      draft: { preDraftCommand: `touch ${PROVISIONED_MARKER}` },
      review: { provider: 'none', tmpDir: '.workflow/review-artifacts' }
    }
  }, null, 2));
  fs.copyFileSync(
    path.resolve('config/verification-policy/time-policy.json'),
    path.join(repoRoot, 'config', 'verification-policy', 'time-policy.json'),
  );

  fs.writeFileSync(path.join(repoRoot, 'config', 'state-map.json'), JSON.stringify({
    ready: 'refined',
    approved: 'ready-for-integration'
  }, null, 2));

  // config/agents.json is committed repo config in a real repo (working-tree
  // copy is authoritative, ADR 0044). Seed it so first-run-config's idempotent
  // hook leaves it un-dirtied during active: without a committed copy the hook
  // writes it as a new untracked file and the rebase auto-commit guard rejects
  // it as a non-mission path, failing the real-agent smoke gate mid-active.
  const agentsConfigSource = path.join(
    path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'config', 'agents.json',
  );
  fs.writeFileSync(
    path.join(repoRoot, 'config', 'agents.json'),
    fs.existsSync(agentsConfigSource)
      ? JSON.stringify(withoutUnregisteredRoutes(JSON.parse(fs.readFileSync(agentsConfigSource, 'utf8'))), null, 2) + '\n'
      : JSON.stringify({
        steps: {
          draft: { eligible: ['custom'], selection: 'random' },
          active: { eligible: ['custom'], selection: 'random' },
          review: { eligible: ['custom'], selection: 'random' }
        }
      }, null, 2) + '\n',
    'utf8',
  );

  fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), [
    '# Smoke repository',
    'This disposable repository contains one executable Bash program, hello.sh.',
    'Read hello.sh for the greeting task. There are no package dependencies or additional source trees.',
    `The existing repository gate is ${SMOKE_GATE_COMMAND}; it checks worktree provisioning.`,
    'Use px status --json to inspect recorded Mission state, including labels; use the public px commands for writes.',
    'Runner state and the operator database are infrastructure, not task source files.',
    ''
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(repoRoot, 'README.md'), '# Real Agent Smoke Probe\n', 'utf8');
  fs.writeFileSync(path.join(repoRoot, '.gitignore'), [
    '.workflow/',
    '.sessions/',
    '.forgejo-local/',
    PROVISIONED_MARKER,
    'workflow/.cache/',
    'workflow/.sessions/',
    'workflow/config/agents.local.json',
    'agents.local.json',
    ''
  ].join('\n'), 'utf8');
  // The exact-tree publication proof verifies this base checkout after the
  // squash; only mission worktrees are provisioned by the pre-draft hook.
  fs.writeFileSync(path.join(repoRoot, PROVISIONED_MARKER), '', 'utf8');
  fs.writeFileSync(path.join(repoRoot, '.graphifyignore'), '.workflow/\n', 'utf8');
  const helloScript = path.join(repoRoot, 'hello.sh');
  fs.writeFileSync(helloScript, `#!/usr/bin/env bash\n${toolWaitSeconds ? `sleep ${toolWaitSeconds}\n` : ''}echo "Helo, Wrld!"\n`, 'utf8');
  // The smoke mission requires direct `./hello.sh` invocation while limiting
  // the agent's authorized change to the greeting text. Seed the executable
  // mode in the fixture so the task is satisfiable without a scope conflict.
  fs.chmodSync(helloScript, 0o755);

  const taskPath = path.join(repoRoot, 'backlog', 'tasks', `${slug} - ${title.replace(/\s+/g, '-').toLowerCase()}.md`);
  fs.writeFileSync(taskPath, [
    '---',
    `id: ${slug.toUpperCase()}`,
    `title: ${title}`,
    'status: backlog',
    'assignee: []',
    "created_date: '2026-07-01 00:00'",
    'labels: [ai_sdlc]',
    'dependencies: []',
    '---',
    '',
    '## Description',
    '',
    'Fix the greeting in hello.sh so it prints exactly `Hello, World!` on one line. The comma and exclamation mark are required. Carry this literal output into the Mission success criterion.',
    '',
    'Repository context: hello.sh is the only program; it is already executable. Read it before planning the change.',
    `Declare ${SMOKE_GATE_COMMAND} as the sole Mission gate. It checks worktree provisioning and there are no package dependencies.`,
    'For greeting evidence, run ./hello.sh directly and record its output in the implementation checkpoint.',
    'Recorded Mission classification is available through px status --json; use public px commands for Mission state.',
    'Parallix commits lifecycle updates to the Backlog task mirror. Those workflow-owned metadata changes are expected; constrain the implementation source diff to hello.sh without requiring the entire branch diff to omit lifecycle commits.',
    ''
  ].join('\n'), 'utf8');

  // Apple Git 2.24 is still common on supported macOS workstations and lacks
  // `git init -b`; create the initial branch separately for fixture portability.
  runGit(repoRoot, ['init']);
  runGit(repoRoot, ['checkout', '-b', 'main']);
  runGit(repoRoot, ['config', 'user.email', 'test@example.com']);
  runGit(repoRoot, ['config', 'user.name', 'Parallix Real-Agent Smoke']);
  runGit(repoRoot, ['add', '.']);
  runGit(repoRoot, ['commit', '-m', 'initial smoke repo']);

  return { tmpRoot, repoRoot, binDir, stateHome, piAgentHome, opencodeConfigHome, opencodeDataHome };
}

async function runWorkflowAllowFail(repoRoot: string, env: NodeJS.ProcessEnv, args: string[], timeout: number, options: { directCommand?: boolean; progressWrite?: Parameters<typeof smokeProgress>[0]; liveProgress?: boolean; keepCaptureArtifacts?: boolean } = {}) {
  const {
    directCommand = false,
    progressWrite = undefined,
    liveProgress = !directCommand && ['draft', 'active'].includes(args[0]),
    keepCaptureArtifacts = shouldKeepTmp()
  } = options;
  // Own a unique directory, rather than independent predictable files under a
  // shared root. This gives this invocation a single safe cleanup target and
  // makes opt-in diagnostics retain only its own captures.
  const captureDir = tempRootRegistry.register(fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-real-agent-capture-')));
  const stdoutPath = path.join(captureDir, 'stdout.log');
  const stderrPath = path.join(captureDir, 'stderr.log');
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  let result;
  try {
    const activeStdoutFd = fs.openSync(stdoutPath, 'w');
    stdoutFd = activeStdoutFd;
    const activeStderrFd = fs.openSync(stderrPath, 'w');
    stderrFd = activeStderrFd;
    const command = directCommand ? args[0] : process.execPath;
    const commandArgs = directCommand ? args.slice(1) : [CLI_ENTRY, ...args];
    const progress = liveProgress ? smokeProgress(progressWrite) : null;
    result = await new Promise<{ status: number | null; signal: NodeJS.Signals | null; error?: NodeJS.ErrnoException }>((resolve) => {
      const child = childProcess.spawn(command, commandArgs, { cwd: repoRoot, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      const killOwnedChild = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && child.pid) { process.kill(-child.pid, signal); }
          else { child.kill(signal); }
        } catch (error) { if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH')) { throw error; } }
      };
      const onExit = () => killOwnedChild('SIGKILL');
      process.once('exit', onExit);
      const decoder = new StringDecoder('utf8');
      child.stdout.on('data', chunk => { fs.writeSync(activeStdoutFd, chunk); progress?.push(decoder.write(chunk)); });
      child.stderr.on('data', chunk => { fs.writeSync(activeStderrFd, chunk); });
      let error: NodeJS.ErrnoException | undefined;
      // The existing wall deadline still bounds execution; terminate the owned
      // process group so a tool cannot keep capture pipes open after timeout.
      const timer = setTimeout(() => {
        error = Object.assign(new Error('Workflow timed out'), { code: 'ETIMEDOUT' });
        killOwnedChild('SIGKILL');
      }, timeout);
      child.on('error', value => { error = value; });
      child.on('close', (status, signal) => {
        clearTimeout(timer);
        process.removeListener('exit', onExit);
        killOwnedChild('SIGKILL');
        progress?.push(decoder.end());
        progress?.end();
        resolve({ status, signal, error });
      });
    });
    return {
      ...result,
      stdout: fs.existsSync(stdoutPath) ? fs.readFileSync(stdoutPath, 'utf8') : '',
      stderr: fs.existsSync(stderrPath) ? fs.readFileSync(stderrPath, 'utf8') : '',
    };
  } finally {
    if (stdoutFd !== undefined) { fs.closeSync(stdoutFd); }
    if (stderrFd !== undefined) { fs.closeSync(stderrFd); }
    if (!keepCaptureArtifacts) {
      fs.rmSync(captureDir, { recursive: true, force: true });
    }
    tempRootRegistry.release(captureDir);
  }
}

interface SmokeMissionStatus {
  brief?: { goal: string; why: string; scope: string | null } | null;
  successCriteria?: string[];
  declaredGates?: string[];
  predictedNelBucket?: string | null;
  checkpoints?: { name: string; recorded: boolean; goalCheck: { criterion: string; evidence: string }[] }[];
  review?: { history?: unknown[] } | null;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isSmokeMissionStatus(value: unknown): value is SmokeMissionStatus {
  if (!isRecord(value)) { return false; }
  const strings = (items: unknown) => items === undefined || Array.isArray(items) && items.every(item => typeof item === 'string');
  const brief = value.brief;
  if (brief !== undefined && brief !== null && !(isRecord(brief) && typeof brief.goal === 'string' && typeof brief.why === 'string' && (brief.scope === null || typeof brief.scope === 'string'))) { return false; }
  if (!strings(value.successCriteria) || !strings(value.declaredGates)) { return false; }
  if (value.predictedNelBucket !== undefined && value.predictedNelBucket !== null && typeof value.predictedNelBucket !== 'string') { return false; }
  if (value.checkpoints !== undefined && !(Array.isArray(value.checkpoints) && value.checkpoints.every(checkpoint => isRecord(checkpoint) && typeof checkpoint.name === 'string' && typeof checkpoint.recorded === 'boolean' && Array.isArray(checkpoint.goalCheck) && checkpoint.goalCheck.every(row => isRecord(row) && typeof row.criterion === 'string' && typeof row.evidence === 'string')))) { return false; }
  const review = value.review;
  return review === undefined || review === null || isRecord(review) && (review.history === undefined || Array.isArray(review.history));
}

async function readMissionStatus(worktree: string, env: NodeJS.ProcessEnv, slug: string) {
  const result = await runWorkflowAllowFail(worktree, env, ['status', slug, '--json'], RUN_TIMEOUT_MS);
  assert.equal(result.status, 0, `[parallix-workflow-failure] px status ${slug} --json failed: ${result.stderr || result.stdout}`);
  const observed: unknown = JSON.parse(result.stdout);
  assert.ok(isSmokeMissionStatus(observed), 'status JSON must carry the typed contract and checkpoint evidence');
  return observed;
}

function shouldKeepTmp() {
  return process.env.PARALLIX_E2E_KEEP_TMP === '1';
}

// After the TASK-2322.12 cutover the review loop's state lives on the Review
// aggregate in the operator database, not in missions/<slug>/review-state.json.
// The smoke run stays black-box about that: it asks the CLI through
// `px review <slug> --status`, which reads the same authority the loop writes,
// so a loop that never persisted its state still fails here.
async function readReviewStateViaCli(worktree: string, env: NodeJS.ProcessEnv, slug: string) {
  const result = await runWorkflowAllowFail(worktree, env, ['review', slug, '--status'], RUN_TIMEOUT_MS);
  const output = `${result.stdout || ''}${result.stderr || ''}`.replace(/\x1B\[[0-9;]*m/g, '');
  assert.equal(
    result.status,
    0,
    `[parallix-workflow-failure] px review ${slug} --status failed (status=${result.status}): ${output}`
  );
  assert.ok(
    !/No persisted review state found/.test(output),
    `[parallix-workflow-failure] expected persisted review state after active phase (review loop should have completed) for ${slug}:\n${output}`
  );
  const field = (label: string) => {
    const match = output.match(new RegExp(`^\\s*${label}:\\s*(.+)$`, 'm'));
    return match ? match[1].trim() : null;
  };
  return {
    round: field('Round') === null ? null : Number(field('Round')),
    phase: field('Phase'),
    reviewer: field('Reviewer'),
    implementer: field('Implementer'),
    startedAt: field('Started at'),
    disposition: field('Disposition')
  };
}

// Default Parallix state roots that must never receive smoke-run writes
// (resolveParallixHome fallbacks when PARALLIX_HOME is unset: Linux default
// and the generic-UNIX fallback).
const DEFAULT_PARALLIX_HOMES = [
  path.join(os.homedir(), '.local', 'state', 'parallix'),
  path.join(os.homedir(), '.parallix')
];

// Snapshot only the agent blocking files compared by the isolation assertion.
// Measurements are checked through the store, so never decode the operator's
// potentially large binary database as a UTF-8 string here.
function snapshotDefaultParallixState(homes: readonly string[] = DEFAULT_PARALLIX_HOMES) {
  const snapshots = new Map<string, string>();
  for (const home of homes) {
    const filePath = path.join(home, 'agents.local.json');
    if (fs.existsSync(filePath)) {
      snapshots.set(filePath, fs.readFileSync(filePath, 'utf8'));
    }
  }
  return snapshots;
}

async function runRealAgentSmoke(selection: RealAgentSmokeSelection) {
  const { agent, runner, model, piProvider, piContextWindow } = selection;
  const preflightError = preflightCheck(agent, runner);
  if (preflightError) {
    return assert.fail(
      `[local-model-environment] Cannot run the real-agent smoke test (agent=${agent}, runner=${runner}): ${preflightError}\n` +
      'This blocking gate requires the selected agent and model to be available. See docs/real-agent-smoke.md.'
    );
  }

  const slug = agent === 'codex' ? 'task-9003' : (runner === 'pi' ? 'task-9002' : 'task-9001');
  const tempPreflight = temporaryCapacityPreflight();
  if (!tempPreflight.ok) {
    assert.fail(`[${tempPreflight.bucket}] ${tempPreflight.detail}`);
  }
  const defaultStateSnapshots = snapshotDefaultParallixState();
  const repo = setupRepository({ slug, title: 'Real Agent Launcher Smoke', agent, runner, model, piProvider, piContextWindow });
  const worktree = path.resolve(repo.repoRoot, '..', `${path.basename(repo.repoRoot)}-${slug}`);
  // Parallix-owned state isolation goes through configuration, not a hard
  // filesystem sandbox: PARALLIX_HOME is the highest-precedence resolver input
  // for both <PARALLIX_HOME>/parallix.db and the agent blocking file
  // <PARALLIX_HOME>/agents.local.json (lib/core/storage.ts), so temp-scoping it
  // keeps every Parallix write out of the developer's real state root.
  // binDir comes FIRST so the `opencode` the launcher resolves is the real
  // binary symlinked by setupRepository (the launcher-boundary guarantee).
  // The rest of the normal PATH is kept: the agent's own tooling must work
  // like a real workstation — with a bare binDir-only PATH, opencode's glob
  // tool cannot even extract its bundled ripgrep (spawns `tar`), feeding the
  // agent artificial tool errors that destabilize the draft.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '0',
    PRIMARY_WORKTREE: repo.repoRoot,
    PARALLIX_HOME: repo.stateHome,
    PARALLIX_CUSTOM_ADMISSION_HOME: configureRealAgentSmokeAdmissionHome(),
    PARALLIX_CUSTOM_ADMISSION_REPOSITORY: path.resolve(import.meta.dirname, '..', '..', '..'),
    NPM_CONFIG_CACHE: path.join(repo.tmpRoot, 'npm-cache'),
    PATH: `${repo.binDir}${path.delimiter}${process.env.PATH || ''}`,
    // TASK-2471: the draft-stats line this gate parses is operator plumbing and
    // ships behind DEBUG. This gate reads the harness's machine output, not the
    // operator-facing default, so it asks for the verbose transport explicitly.
    DEBUG: '1'
  };
  if (agent === 'codex') {
    // setupRepository's symlink is a test-controlled route to the production
    // Codex adapter; keeping it first on PATH proves model dispatch without
    // trusting another Codex executable selected by the parent environment.
    env.CODEX_BIN = path.join(repo.binDir, 'codex');
  }
  delete env.PARALLIX_CODEX_REASONING_EFFORT;
  if (selection.reasoningEffort) {
    env.PARALLIX_CODEX_REASONING_EFFORT = selection.reasoningEffort;
  }
  if (selection.reason === 'kub2-pi') {
    // Own two-slot lease pool, independent of the shared smoke admission
    // state and of maxConcurrentCustom in the canonical workflow.config.json.
    configureKub2SmokeAdmission(env);
  }
  if (agent === 'custom' && runner === 'opencode') {
    env.XDG_CONFIG_HOME = repo.opencodeConfigHome;
    env.XDG_DATA_HOME = repo.opencodeDataHome;
    env.XDG_STATE_HOME = path.join(repo.tmpRoot, 'xdg-state');
    env.XDG_CACHE_HOME = path.join(repo.tmpRoot, 'xdg-cache');
  }
  if (agent === 'custom' && runner === 'pi') {
    // Pin both Pi's executable and mutable agent state to the disposable
    // fixture. The launcher resolves PI_BIN before NVM/PATH fallbacks.
    env.PI_BIN = path.join(repo.binDir, 'pi');
    env.PI_CODING_AGENT_DIR = repo.piAgentHome;
  }
  // Drop the inherited PWD: opencode trusts PWD over the real cwd for project
  // resolution, so a stale PWD pointing at the developer's primary repo makes
  // the launcher child attach to that project instead of the throwaway repo —
  // colliding with any concurrently running opencode sessions (observed as
  // SQLite WAL contention and as the child hanging at exit until SIGTERM).
  delete env.PWD;

  console.log(`[smoke-fixture] time=${new Date().toISOString()} repo=${repo.repoRoot} operator=${repo.stateHome} runner_state=${runner === 'pi' ? repo.piAgentHome : repo.opencodeDataHome} admission=${env.PARALLIX_CUSTOM_ADMISSION_HOME}`);
  try {
    // Verify CLI-under-test provenance: CLI_ENTRY resolves from this file's
    // import.meta.dirname to this checkout's build/px.mjs, so the run exercises the code
    // under test rather than a stale globally installed px.
    assert.ok(
      fs.existsSync(CLI_ENTRY),
      `[parallix-workflow-failure] CLI Entry point ${CLI_ENTRY} does not exist; may be using stale installed px`
    );
    assert.ok(
      CLI_ENTRY.endsWith(path.join('build', 'px.mjs')),
      `[parallix-workflow-failure] CLI Entry point ${CLI_ENTRY} does not point to build/px.mjs; may be using stale installed px`
    );

    assert.equal(runGit(repo.repoRoot, ['ls-files', '--error-unmatch', 'AGENTS.md']), 'AGENTS.md');
    assert.ok(fs.existsSync(path.join(repo.repoRoot, 'AGENTS.md')));

    // Phase 1: Draft
    const draftStartedAt = Date.now();
    let draftResult = await runWorkflowAllowFail(repo.repoRoot, env, ['draft', slug, '--agent', agent], RUN_TIMEOUT_MS);
    const draftDurationMs = Date.now() - draftStartedAt;

    // The product sends an incomplete contract back to the drafting agent
    // (TASK-2561). The harness must not do that for it: a draft that still
    // ends without its contract is a Parallix failure, never retried here.
    if (draftResult.status !== 0) {
      const { bucket, detail } = /mission contract is incomplete/.test(`${draftResult.stdout || ''}${draftResult.stderr || ''}`)
        ? { bucket: 'parallix-workflow-failure', detail: 'the draft ended with an incomplete mission contract after its bounce-back budget' }
        : classifyFailure(draftResult);
      return assert.fail(
        `[${bucket}] px draft --agent ${agent} failed (status=${draftResult.status}, signal=${draftResult.signal}): ${detail}\n` +
        `stdout:\n${draftResult.stdout}\nstderr:\n${draftResult.stderr}`
      );
    }

    // TASK-2471: the family is announced once before the agent runs, and again
    // in the closing summary; the old trailing `Draft agent family:` line is
    // DEBUG-only now.
    assert.match(
      draftResult.stdout,
      new RegExp(`Running ${agent} to write the mission contract`),
      `[parallix-workflow-failure] expected the real run to select the ${agent} agent family`
    );
    if (agent === 'codex') { assertScopedCodexLaunches(draftResult.stdout, 1, 'draft'); }

    // The draft's output is the mission contract recorded through `px goal
    // set` / `px scope set` / `px gate add`, read back from the operator
    // database via `px status --json` — the same authority `px active` checks.
    // The contract must describe the seeded greeting change. Match its topic
    // independently of case or separators. The landed output is checked exactly.
    const helloWorld = /hello[\s,_-]*world/i;
    // Every part refine requires (requireDraftedContract), read back from the
    // same authority `px active` checks.
    assert.ok(fs.existsSync(path.join(worktree, 'AGENTS.md')));
    assert.equal(runGit(worktree, ['ls-files', '--error-unmatch', 'AGENTS.md']), 'AGENTS.md');
    const recorded = await readMissionStatus(worktree, env, slug);
    const missing: string[] = (['goal', 'why', 'scope'] as const).filter((field) => !recorded.brief?.[field]);
    if ((recorded.successCriteria ?? []).length === 0) { missing.push('success criteria'); }
    if ((recorded.checkpoints ?? []).length === 0) { missing.push('checkpoint plan'); }
    assert.deepEqual(
      recorded.declaredGates,
      [SMOKE_GATE_COMMAND],
      '[parallix-workflow-failure] the draft must declare the fixture provisioning gate exactly as supplied',
    );
    if (!recorded.predictedNelBucket) { missing.push('predicted NEL bucket'); }
    const recordedIntent = [
      recorded.brief?.goal,
      recorded.brief?.scope,
      ...(recorded.successCriteria ?? []),
    ].filter(Boolean).join(' ');
    if (!helloWorld.test(recordedIntent)) { missing.push('hello-world'); }
    assert.deepEqual(
      missing,
      [],
      `[parallix-workflow-failure] draft did not record a complete mission contract (phantom draft): missing ${missing.join(', ')}`
    );

    // SC5: telemetry/session metadata must be structurally sane (a real
    // provider/model/numeric shape). Parse the draft stats line to verify
    // the agent actually did work (non-zero tokens or tool calls).
    const statsMatch = draftResult.stdout.match(
      /Draft stats recorded: \S+ stage=draft provider=(\S+) model=(\S+) input_tokens=(\d+) tool_calls=(\d+)/
    );
    assert.ok(statsMatch, '[parallix-workflow-failure] expected a structurally sane draft-stats line for the custom launcher path');
    console.log(`[benchmark] runner=${runner} phase=draft duration_ms=${draftDurationMs} provider=${statsMatch[1]} model=${statsMatch[2]} input_tokens=${statsMatch[3]} tool_calls=${statsMatch[4]}`);

    // Verify the draft reported non-zero tool calls.
    // For the draft phase, the agent MUST use tools to edit files and create mission
    // artifacts. Text-only responses (streamed tokens but zero tool calls) indicate
    // a phantom draft where the model failed to use the required tools (TASK-1273 class).
    // We also verify non-zero input tokens as a sanity check on the launcher connection.
    const inputTokens = parseInt(statsMatch[3], 10);
    const toolCalls = parseInt(statsMatch[4], 10);
    assert.ok(
      inputTokens > 0,
      `[parallix-workflow-failure] draft reported zero input tokens (launcher may not be connected): input_tokens=${inputTokens}`
    );
    assert.ok(
      toolCalls > 0,
      `[parallix-workflow-failure] draft reported zero tool calls (phantom draft - model streamed text but did not use tools): input_tokens=${inputTokens} tool_calls=${toolCalls}`
    );
    // opencode's own telemetry export reports the bare model id without the
    // provider prefix (e.g. "cyankiwi/..." not "vllm/cyankiwi/..."), so match
    // on the suffix rather than the full pinned launcher argument. With no
    // pinned CUSTOM_MODEL override, only assert a model name was recorded at
    // all (the launcher must report whatever default model it actually used).
    if (model) {
      assert.ok(
        model.endsWith(statsMatch[2]),
        `draft stats model "${statsMatch[2]}" should correspond to the selected model "${model}"`
      );
    } else {
      assert.ok(statsMatch[2] && statsMatch[2].length > 0, '[parallix-workflow-failure] draft stats reported an empty model name');
    }

    // Verify telemetry isolation: the measurement database — the statistics
    // authority since TASK-2322.08 — exists in the isolated PARALLIX_HOME and
    // holds the draft-stage measurement. No stats.csv is written anywhere.
    const measurementDb = path.join(repo.stateHome, 'parallix.db');
    assert.ok(fs.existsSync(measurementDb), '[parallix-workflow-failure] expected parallix.db in isolated PARALLIX_HOME at ' + measurementDb);
    assert.equal(
      fs.existsSync(path.join(repo.stateHome, 'stats.csv')),
      false,
      '[parallix-workflow-failure] no stats.csv may be written: the database is the statistics authority'
    );

    const measurementStore = new SqliteMeasurementStore(measurementDb);
    let storedMeasurements;
    try {
      storedMeasurements = measurementStore.listMeasurements().map((record) => ({ ...record }));
    } finally {
      measurementStore.close();
    }
    const draftMeasurement = storedMeasurements.find(
      (record) => record.mission === slug && record.stage === 'draft'
    );
    assert.ok(draftMeasurement, '[parallix-workflow-failure] expected a draft-stage measurement for ' + slug);
    assert.ok(draftMeasurement.model, '[parallix-workflow-failure] expected the stored measurement to record a model');
    if (model) {
      const modelBaseName = model.split('/').at(-1) ?? model;
      assert.ok(
        String(draftMeasurement.model).includes(modelBaseName),
        `[parallix-workflow-failure] expected the stored measurement to record the selected model (${modelBaseName}), got ${draftMeasurement.model}`
      );
    }

    // Verify no writes escaped to the developer's default Parallix state
    // roots. Delta-based: only lines ADDED since the pre-run snapshot count as
    // leakage, so ambient rows from earlier manual runs of the same throwaway
    // scenario (same slug) or concurrent real px sessions cannot false-flag
    // the gate. resolveParallixHome (lib/core/storage.ts) falls back to
    // ~/.local/state/parallix on Linux and ~/.parallix elsewhere.
    for (const defaultHome of DEFAULT_PARALLIX_HOMES) {
      const defaultMeasurementDb = path.join(defaultHome, 'parallix.db');
      if (fs.existsSync(defaultMeasurementDb)) {
        // Delta-based: only measurements for THIS smoke slug count as leakage.
        const defaultStore = new SqliteMeasurementStore(defaultMeasurementDb);
        let leaked;
        try {
          leaked = defaultStore.findByMission(slug).map((record) => `${record.mission}:${record.stage}`);
        } finally {
          defaultStore.close();
        }
        assert.deepEqual(
          leaked,
          [],
          `[parallix-workflow-failure] telemetry isolation violated: this run added smoke-run measurements to ${defaultMeasurementDb}: ${leaked.join(' | ')}`
        );
      }
      assert.equal(
        fs.existsSync(path.join(defaultHome, 'stats.csv')) &&
          fs.readFileSync(path.join(defaultHome, 'stats.csv'), 'utf8').includes(slug),
        false,
        `[parallix-workflow-failure] telemetry isolation violated: smoke-run rows appeared in ${path.join(defaultHome, 'stats.csv')}`
      );

      const defaultAgentsLocal = path.join(defaultHome, 'agents.local.json');
      const agentsBefore = defaultStateSnapshots.get(defaultAgentsLocal) || '';
      const agentsAfter = fs.existsSync(defaultAgentsLocal) ? fs.readFileSync(defaultAgentsLocal, 'utf8') : '';
      assert.equal(
        agentsAfter,
        agentsBefore,
        `[parallix-workflow-failure] agent blocking file isolation violated: this run modified ${defaultAgentsLocal}`
      );
    }

    // Phase 2: Active - this autostarts the autonomous review loop.
    // px active's preflight requires running from the mission worktree (PWD
    // and branch checks), matching how a real implementer session operates.
    const activeStartedAt = Date.now();
    const activeResult = await runWorkflowAllowFail(worktree, env, ['active', slug, '--implementer', agent], ACTIVE_TIMEOUT_MS);
    const activeDurationMs = Date.now() - activeStartedAt;
    const activeFailure = classifyFailure(activeResult, 'active');
    assert.equal(
      activeResult.status,
      0,
      `[${activeFailure.bucket}] px active --implementer ${agent} failed (status=${activeResult.status}, signal=${activeResult.signal}): ${activeFailure.detail}\nstdout:\n${activeResult.stdout}\nstderr:\n${activeResult.stderr}`
    );

    assert.match(
      activeResult.stdout,
      new RegExp(`Implementation complete \\(${agent}\\)`),
      `[parallix-workflow-failure] expected active phase to select the ${agent} agent family`
    );
    if (agent === 'codex') { assertScopedCodexLaunches(activeResult.stdout, 2, 'implementation and review'); }
    console.log(`[benchmark] runner=${runner} phase=active duration_ms=${activeDurationMs}`);

    // px active autostarts the autonomous review loop - verify it completed successfully
    const reviewState = await readReviewStateViaCli(worktree, env, slug);

    // Reviewer forcing (SC: "force custom as reviewer on its own PR"): the
    // isolated PARALLIX_HOME's agents.local.json blocks every family except
    // `custom`, so startReviewLoop's selection cannot find a different-family
    // reviewer and must take its single-family fallback — assigning `custom`
    // as the reviewer of its own PR. This is asserted strictly: any other
    // reviewer means either the blocklist stopped being honored or reviewer
    // selection regressed (and could silently launch an expensive agent).
    assert.equal(
      reviewState.reviewer,
      agent,
      `[parallix-workflow-failure] expected reviewer forced to "${agent}" via agents.local.json blocklist (got: "${reviewState.reviewer}")`
    );

    // Verify review loop completed with APPROVED disposition (if Parallix cannot create a hello-world program, we have a problem)
    assert.deepEqual(
      reviewState.disposition,
      'APPROVED',
      `[parallix-workflow-failure] expected review loop to complete with APPROVED disposition (got: "${reviewState.disposition}", phase: "${reviewState.phase}")\n${activeResult.stderr || activeResult.stdout}`
    );

    // Verify review phase reached approved state
    assert.deepEqual(
      reviewState.phase,
      'approved',
      `[parallix-workflow-failure] expected review phase to reach "approved" (got: "${reviewState.phase}")`
    );

    // Verify the review loop recorded its rounds. Review events live only in
    // the operator database (TASK-2521.03 removed the review-events/ export),
    // so read them back through `px status --json`.
    const reviewHistory = (await readMissionStatus(worktree, env, slug)).review?.history ?? [];
    assert.ok(reviewHistory.length > 0, `[parallix-workflow-failure] expected at least one recorded review round for ${slug} after active phase`);

    // Verify the active phase's checkpoint evidence. A typed-verb mission
    // records it in Mission state through `px checkpoint record`; there is no
    // CP-N.md to find, and handoff and the gatekeeper read this same evidence.
    const executed = await readMissionStatus(worktree, env, slug);
    const unrecorded = (executed.checkpoints ?? []).filter((checkpoint) => !checkpoint.recorded).map((checkpoint) => checkpoint.name);
    assert.deepEqual(unrecorded, [], `[parallix-workflow-failure] planned checkpoints without recorded evidence after the active phase: ${unrecorded.join(', ')}`);
    // Handoff measures distinct criterion identities across all recorded
    // checkpoints. A final repair may record only the affected criterion while
    // earlier checkpoints retain the other evidence (TASK-2710).
    const uncovered = uncoveredCriteria(executed.checkpoints ?? [], executed.successCriteria ?? []);
    assert.deepEqual(
      uncovered,
      [],
      `[parallix-workflow-failure] recorded checkpoint Goal Check rows must cover every success criterion; uncovered: ${uncovered.join(', ')}`
    );

    // Phase 3: Record the integration tests, then integrate through the real CLI rail. `px review`
    // on the approved candidate runs the tests action for the fixture's fast pre-integration plan;
    // px integrate admits that record and starts no gate of its own (TASK-2872.02).
    const testsTurn = await runWorkflowAllowFail(worktree, env, ['review', slug], RUN_TIMEOUT_MS);
    assert.equal(
      testsTurn.status,
      0,
      `[parallix-workflow-failure] px review ${slug} (integration tests turn) failed (status=${testsTurn.status}):\nstdout:\n${testsTurn.stdout}\nstderr:\n${testsTurn.stderr}`
    );
    const integrateResult = await runWorkflowAllowFail(
      worktree,
      env,
      ['integrate', slug],
      RUN_TIMEOUT_MS
    );
    assert.equal(
      integrateResult.status,
      0,
      `[parallix-workflow-failure] px integrate ${slug} failed (status=${integrateResult.status}):\nstdout:\n${integrateResult.stdout}\nstderr:\n${integrateResult.stderr}`
    );
    assert.equal(fs.existsSync(worktree), false,
      '[parallix-workflow-failure] integrate should remove the completed mission worktree');

    const completedTask = fs.readdirSync(path.join(repo.repoRoot, 'backlog', 'completed'))
      .find(name => name.startsWith(slug));
    assert.ok(completedTask,
      `[parallix-workflow-failure] integrate should move ${slug} into backlog/completed`);
    const completedTaskContent = fs.readFileSync(
      path.join(repo.repoRoot, 'backlog', 'completed', completedTask),
      'utf8'
    );
    assert.match(completedTaskContent, /^status:\s*done$/m,
      '[parallix-workflow-failure] integrated task should have status done');

    // The Backlog file above is only the mirror. The typed Mission must also
    // be closed in the operator database, and the landed program must work.
    const authority = new DatabaseSync(path.join(repo.stateHome, 'parallix.db'), { readOnly: true });
    try {
      const mission = authority.prepare('SELECT status, closed_at FROM missions WHERE id = ?').get(slug);
      assert.equal(mission?.status, 'done', `[parallix-workflow-failure] the Mission in the operator database is ${mission?.status ?? 'missing'}, not done`);
      assert.ok(mission?.closed_at, '[parallix-workflow-failure] the integrated Mission has no closure time');
      const transitions = authority.prepare('SELECT from_status, to_status FROM board_lane_events WHERE mission_id = ? ORDER BY occurred_at, id').all(slug);
      const lanes = transitions.map((event) => `${event.from_status ?? 'none'}→${event.to_status}`);
      for (const transition of ['none→backlog', 'backlog→refined', 'refined→active', 'active→review', 'review→integration', 'integration→done']) {
        assert.ok(lanes.includes(transition), `[parallix-workflow-failure] completed Mission lane history is missing ${transition}`);
      }
      assert.ok(!lanes.includes('done→done'), '[parallix-workflow-failure] completion must not emit a done→done lane event');
    } finally {
      authority.close();
    }
    const published = runCommand(path.join(repo.repoRoot, 'hello.sh'), [], { cwd: repo.repoRoot });
    assert.equal(published.status, 0, `[parallix-workflow-failure] integrated hello.sh failed: ${published.stderr}`);
    assert.equal(published.stdout.trim(), 'Hello, World!');

  } finally {
    if (!shouldKeepTmp()) {
      fs.rmSync(repo.tmpRoot, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
    tempRootRegistry.release(repo.tmpRoot);
  }
}

// Runner selection: one full lifecycle per gate run, with whichever runner
// this repository currently configures (adapters.agents.runners.custom).
// A reachable kub2 route preempts this fallback. To exercise another custom
// runner explicitly, set both PARALLIX_REAL_AGENT=custom and this runner value.
// The whole harness above stays runner-parameterized (preflight, repo setup).
const CONFIGURED_RUNNER = process.env.PARALLIX_REAL_AGENT_RUNNER
  || workflowConfig?.adapters?.agents?.runners?.custom
  || 'opencode';

async function resolveSmokeSelection(): Promise<RealAgentSmokeSelection> {
  configureRealAgentSmokeAdmissionHome();
  const configuration = resolveProcessConfiguration();
  return await selectRealAgentSmoke({
    explicitAgent: OVERRIDE_AGENT,
    explicitModel: OVERRIDE_MODEL,
    configuredCustomModel: CUSTOM_MODEL,
    configuredCustomRunner: CONFIGURED_RUNNER,
    resolveKub2Route: () => resolveKub2SmokeRoute(path.join(os.homedir(), '.pi', 'agent')),
    acquireCustomCapacity: () => tryAcquireCustomCapacity(process.cwd(), configuration),
    codexEligible: () => defaultStepEligibleFamilies('draft', configuration).includes('codex'),
    codexBlocked: () => defaultIsAgentBlockedNow('codex', configuration),
    codexAvailable: () => workflowLauncherStatus('codex', process.cwd(), configuration).supported,
  });
}

async function executeRealAgentSmoke(
  select: () => Promise<RealAgentSmokeSelection> = resolveSmokeSelection,
  run: (selection: RealAgentSmokeSelection) => Promise<void> = runRealAgentSmoke,
): Promise<void> {
  const selection = await select();
  console.log(`[smoke-selection] agent=${selection.agent} runner=${selection.runner} model=${selection.model ?? 'default'} effort=${selection.reasoningEffort ?? 'default'} reason=${selection.reason}`);
  await run(selection);
}

// The helpers are always exported; the smoke tests themselves only register
// when this file is not being imported purely for its helpers (task-2241).
export {
  runWorkflowAllowFail,
  temporaryCapacityPreflight,
  classifyFailure,
  setupRepository,
  snapshotDefaultParallixState,
  selectRealAgentSmoke,
  configureRealAgentSmokeAdmissionHome,
  configureKub2SmokeAdmission,
  resolveKub2SmokeRoute,
  executeRealAgentSmoke,
};

if (process.env.PARALLIX_E2E_SMOKE_TEST_HELPERS !== '1') {
  test(`real-agent launcher smoke: full lifecycle with hello-world task (${CODEX_SMOKE_MODEL} fallback)`, async () => {
    await assert.doesNotReject(
      () => executeRealAgentSmoke(),
      '[parallix-workflow-failure] the selected real-agent lifecycle must complete successfully',
    );
  });
}
