import type { BootstrapGitSpawn as ProductGitSpawn } from '../../application/ports/git-process-context.js';
import type { ParallixConfiguration, PromptConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { boundRepositoryRoot } from './repository-binding.js';
import { validateRepositoryGates } from './repository-gates.js';
import { validateTerminalSection } from './terminal-host-config.js';
import {
  DEFAULT_INTEGRATION_MODE, integrationModeIssue, isIntegrationMode, parseIntegrationMode,
  type IntegrationMode,
} from '../../domain/integration.js';
import type { VerificationPolicyConfiguration } from '../../application/ports/verification-policy.js';
import { verificationPolicyConfig } from './verification-policy.js';
import { DEFAULT_REVIEW_ACTION_LIMIT } from '../../application/ports/review-action-history.js';
import { eligibilityProblems, parseAgentRoute, type AgentRegistry, type AgentRoute } from '../../domain/agents.js';
import { StructuredFailure, failureReason } from '../../domain/failure-reason.js';

const REQUIRED_ADAPTER_KEYS = ['tasks', 'missions', 'verification', 'review', 'agents'] as const;
export const PROVIDER_QUALIFIED_RUNNERS: ReadonlySet<string> = new Set(['opencode', 'pi']);

/**
 * The task providers this release implements. Backlog Markdown is the only
 * task adapter that exists, so any other value is a configuration error rather
 * than an extension point (TASK-2455.02).
 */
export const SUPPORTED_TASK_PROVIDERS = ['backlog-md'] as const;

const DEFAULT_CONFIG = Object.freeze({
  verificationPolicy: {} as VerificationPolicyConfiguration,
  reviewActionLimit: DEFAULT_REVIEW_ACTION_LIMIT,
  product: {
    name: 'Workflow',
  },
  // Repository integration authority. Omitting the section keeps the shipped
  // `local` behaviour: Parallix owns the merge into the primary branch.
  integration: {
    mode: DEFAULT_INTEGRATION_MODE,
  },
  adapters: {
    tasks: { provider: 'backlog-md', storage: 'backlog', stateMap: 'state-map.json' },
    missions: {
      baseDir: 'missions',
      branchPrefix: 'mission/',
      worktreePattern: '../<repo>-<slug>',
    },
    verification: { defaultArea: 'docs' },
    review: {},
    agents: {},
    web: { completedMissionRetentionDays: 7 },
    integrate: {},
    draft: {},
  },
});

type PlainObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is PlainObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(base: PlainObject, override: PlainObject): PlainObject {
  if (!isPlainObject(override)) {return base;}
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const val = out[key] as PlainObject | undefined;
    out[key] = isPlainObject(value) && isPlainObject(val)
      ? deepMerge(val, value)
      : value;
  }
  return out;
}

export function defaultConfig(): typeof DEFAULT_CONFIG {
  return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
}

export function configCandidates(rootDir: string = process.cwd()): string[] {
  return [path.join(rootDir, 'workflow.config.json')];
}

export function findWorkflowConfig(rootDir: string = process.cwd()): string | null {
  return configCandidates(rootDir).find(candidate => fs.existsSync(candidate)) || null;
}

interface LoadedConfigResult {
  found: boolean;
  configPath: string | null;
  config: unknown;
  parseError: Error | null;
}

export function loadWorkflowConfig(rootDir: string = process.cwd()): LoadedConfigResult {
  const configPath = findWorkflowConfig(rootDir);
  if (!configPath) {
    return { found: false, configPath: null, config: null, parseError: null };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (error: unknown) {
    const e = error as Error & { code?: string };
    if (e && e.code === 'ENOENT') {
      return { found: false, configPath: null, config: null, parseError: null };
    }
    throw error;
  }
  try {
    return {
      found: true,
      configPath,
      config: JSON.parse(raw),
      parseError: null,
    };
  } catch (error: unknown) {
    return {
      found: true,
      configPath,
      config: null,
      parseError: error as Error,
    };
  }
}

const reportedReviewActionLimits = new Set<string>();

function configuredReviewActionLimit(value: unknown, report: (message: string) => void): number {
  if (value === undefined) { return DEFAULT_REVIEW_ACTION_LIMIT; }
  if (Number.isSafeInteger(value) && Number(value) > 0) { return Number(value); }
  report(`reviewActionLimit must be a positive safe integer; using ${DEFAULT_REVIEW_ACTION_LIMIT}.`);
  return DEFAULT_REVIEW_ACTION_LIMIT;
}

export function loadEffectiveConfig(rootDir: string = process.cwd()): typeof DEFAULT_CONFIG {
  const loaded = loadWorkflowConfig(rootDir);
  if (!loaded.found || loaded.parseError || !isPlainObject(loaded.config)) {
    return defaultConfig();
  }
  const verificationPolicy = verificationPolicyConfig(rootDir, loaded.config.verificationPolicy);
  if (validateWorkflowConfig(loaded.config).length > 0) {
    return defaultConfig();
  }
  const reviewActionLimit = configuredReviewActionLimit(loaded.config.reviewActionLimit, message => {
    const key = path.resolve(rootDir);
    if (!reportedReviewActionLimits.has(key)) { reportedReviewActionLimits.add(key); console.error(message); }
  });
  return { ...deepMerge(defaultConfig(), loaded.config), verificationPolicy, reviewActionLimit } as typeof DEFAULT_CONFIG;
}

/** Resolve the repository-owned review bound without constructing policy readers. */
export function resolveReviewActionLimit(rootDir: string = process.cwd()): number {
  return loadEffectiveConfig(rootDir).reviewActionLimit;
}

function isSupportedTaskProvider(value: unknown): boolean {
  return typeof value === 'string' && (SUPPORTED_TASK_PROVIDERS as readonly string[]).includes(value);
}

function taskProviderIssue(value: unknown): string {
  const supported = SUPPORTED_TASK_PROVIDERS.join(', ');
  return `adapters.tasks.provider must be one of: ${supported} (got ${JSON.stringify(value)})`;
}

/**
 * Resolve the configured task provider, rejecting values this release cannot
 * implement. Task composition calls this before it selects the backlog-Markdown
 * adapter, so an unsupported provider stops the lifecycle instead of silently
 * running backlog-Markdown behavior under another provider name.
 */
export function resolveTaskProvider(rootDir: string = process.cwd()): string {
  const tasks = loadAdapterConfig(rootDir).tasks as PlainObject | undefined || {};
  if (!('provider' in tasks)) {
    return DEFAULT_CONFIG.adapters.tasks.provider;
  }
  if (!isSupportedTaskProvider(tasks.provider)) {
    throw new Error(taskProviderIssue(tasks.provider));
  }
  return tasks.provider as string;
}

// ponytail: this validator mirrors config/workflow.config.schema.json. The
// schema is the authoritative contract; keep field checks in sync when it
// changes. Unknown keys stay allowed everywhere the schema sets
// additionalProperties:true (top level, product, and each adapter section);
// only runners/subagents are closed objects and reject unknown keys.
export function validateWorkflowConfig(config: unknown): string[] {
  if (!isPlainObject(config)) {
    return ['top-level JSON object is required'];
  }

  const cfg = config as PlainObject;
  const issues: string[] = [];
  if ('product' in cfg && !isPlainObject(cfg.product)) {
    issues.push('product must be an object');
  }
  validateIntegrationSection(cfg, issues);
  if ('adapters' in cfg) {
    const adapters = cfg.adapters as PlainObject | undefined;
    if (!isPlainObject(adapters)) {
      issues.push('adapters must be an object');
    } else {
      for (const [key, value] of Object.entries(adapters)) {
        if (!isPlainObject(value)) {
          issues.push(`adapters.${key} must be an object`);
        }
      }
      validateAdapterSections(adapters, issues);
      issues.push(...validateRepositoryGates(adapters));
    }
  }
  return issues;
}

/**
 * Validate the optional integration setting. Only local integration is supported.
 */
function validateIntegrationSection(cfg: PlainObject, issues: string[]): void {
  if (!('integration' in cfg)) { return; }
  const integration = cfg.integration;
  if (!isPlainObject(integration)) {
    issues.push('integration must be an object');
    return;
  }
  if ('mode' in integration && integration.mode !== null && !isIntegrationMode(integration.mode)) {
    issues.push(integrationModeIssue(integration.mode));
  }
}

/**
 * Resolve the repository's integration mode. Absent configuration resolves to
 * `local`; an unknown value throws the actionable configuration error instead of
 * running an unintended merge authority.
 */
export function resolveIntegrationMode(rootDir: string = process.cwd()): IntegrationMode {
  const loaded = loadWorkflowConfig(rootDir);
  if (!loaded.found || loaded.parseError || !isPlainObject(loaded.config)) {
    return DEFAULT_INTEGRATION_MODE;
  }
  const { adapters, integration } = loaded.config;
  if (isPlainObject(adapters) && 'githubPublish' in adapters) {
    throw new Error(REMOVED_PUBLICATION_SETTING);
  }
  if (integration !== undefined && !isPlainObject(integration)) {
    throw new Error('integration must be an object');
  }
  return parseIntegrationMode(isPlainObject(integration) ? integration.mode : undefined);
}

const REMOVED_PUBLICATION_SETTING = 'Remove adapters.githubPublish from workflow.config.json. Integration runs locally.';

// ponytail: each adapter section validates one closed subset of the config.
// The schema (workflow/config/workflow.config.schema.json) is authoritative;
// keep these section checks in sync when it changes.
function validateAdapterSections(adapters: PlainObject, issues: string[]): void {
  if ('githubPublish' in adapters) {
    issues.push(REMOVED_PUBLICATION_SETTING);
  }
  validateTasksSection(adapters.tasks, issues);
  validateMissionsSection(adapters.missions, issues);
  validateVerificationSection(adapters.verification, issues);
  validateIntegrateSection(adapters.integrate, issues);
  validateDraftSection(adapters.draft, issues);
  validatePromptsSection(adapters.prompts, issues);
  validateReviewSection(adapters.review, issues);
  validateAgentsSection(adapters.agents, issues);
  validateWebSection(adapters.web, issues);
  validateTerminalSection(adapters.terminal, issues);
}

function validateTasksSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  validateStringField(section, 'provider', 'adapters.tasks.provider', issues);
  if ('provider' in section && typeof section.provider === 'string' && !isSupportedTaskProvider(section.provider)) {
    issues.push(taskProviderIssue(section.provider));
  }
  validateStringField(section, 'stateMap', 'adapters.tasks.stateMap', issues);
  if ('storage' in section && !isValidTaskStorage(section.storage)) {
    issues.push('adapters.tasks.storage must be a string or an object of string values');
  }
}

function validateMissionsSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  validateStringField(section, 'baseDir', 'adapters.missions.baseDir', issues);
  validateStringField(section, 'branchPrefix', 'adapters.missions.branchPrefix', issues);
  validateStringField(section, 'worktreePattern', 'adapters.missions.worktreePattern', issues);
  validateStringField(section, 'primaryBranch', 'adapters.missions.primaryBranch', issues);
}

function validateVerificationSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  validateStringField(section, 'command', 'adapters.verification.command', issues);
  validateStringField(section, 'defaultArea', 'adapters.verification.defaultArea', issues);
}

function validateDraftSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  validateStringField(section, 'preDraftCommand', 'adapters.draft.preDraftCommand', issues);
}

function validateIntegrateSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  validateStringField(section, 'preCommitCommand', 'adapters.integrate.preCommitCommand', issues);
  validateStringField(section, 'postIntegrateCommand', 'adapters.integrate.postIntegrateCommand', issues);
}

// adapters.prompts is a closed object for opinion overrides and context policy.
// The opinion override cannot change the resolved compaction policy.
// Unknown keys fail here through the
// existing configuration-error path, so a repo cannot invent a second surface.
function validatePromptsSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  if ('override' in section && typeof section.override !== 'string') {
    issues.push('adapters.prompts.override must be a string');
  }
  if ('reviewOverride' in section && typeof section.reviewOverride !== 'string') {
    issues.push('adapters.prompts.reviewOverride must be a string');
  }
  if ('contextCompaction' in section && typeof section.contextCompaction !== 'boolean') {
    issues.push('adapters.prompts.contextCompaction must be a boolean');
  }
  for (const key of Object.keys(section)) {
    if (key !== 'override' && key !== 'reviewOverride' && key !== 'contextCompaction') {
      issues.push('adapters.prompts may only contain "override", "reviewOverride" and "contextCompaction"');
    }
  }
}

function validateReviewSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  validateStringField(section, 'baseUrl', 'adapters.review.baseUrl', issues);
  validateStringField(section, 'remote', 'adapters.review.remote', issues);
  validateStringField(section, 'repo', 'adapters.review.repo', issues);
  if ('provider' in section && !isValidReviewProvider(section.provider)) {
    issues.push('adapters.review.provider must be one of "forgejo", "none", or null');
  }
}

function validateAgentsSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  if ('maxConcurrentCustom' in section &&
    (!Number.isInteger(section.maxConcurrentCustom) || (section.maxConcurrentCustom as number) < 1)) {
    issues.push('adapters.agents.maxConcurrentCustom must be a positive integer');
  }
  validateAgentModels(section, issues);
  validateAgentRoutes(section, issues);
  validateRunnerSelection(section, issues);
  validateSubagents(section, issues);
  validateReplicaPools(section, issues);
  validateExtraWritableDirs(section, issues);
}

function validateExtraWritableDirs(agents: PlainObject, issues: string[]): void {
  if (!('extraWritableDirs' in agents)) { return; }
  const dirs = agents.extraWritableDirs;
  if (!Array.isArray(dirs)) {
    issues.push('adapters.agents.extraWritableDirs must be an array of absolute path strings');
    return;
  }
  for (const dir of dirs) {
    if (typeof dir !== 'string' || !path.isAbsolute(dir)) {
      issues.push('adapters.agents.extraWritableDirs entries must be absolute path strings');
    }
  }
}

function validateWebSection(section: unknown, issues: string[]): void {
  if (!isPlainObject(section)) { return; }
  if ('completedMissionRetentionDays' in section
    && (!Number.isInteger(section.completedMissionRetentionDays) || (section.completedMissionRetentionDays as number) < 0)) {
    issues.push('adapters.web.completedMissionRetentionDays must be a non-negative integer');
  }
}

function validateStringField(obj: PlainObject, key: string, label: string, issues: string[]): void {
  if (key in obj && typeof obj[key] !== 'string') {
    issues.push(`${label} must be a string`);
  }
}

function isValidTaskStorage(value: unknown): boolean {
  if (typeof value === 'string') {return true;}
  if (!isPlainObject(value)) {return false;}
  // The schema declares the storage object with additionalProperties:true, so
  // only assert every value is a string; never close the object to a fixed key
  // set (task-2455.03 F1: schema-valid configs with extra storage keys must stay valid).
  return Object.keys(value).every(key => typeof value[key] === 'string');
}

function isValidReviewProvider(value: unknown): boolean {
  return value === null || value === 'forgejo' || value === 'none';
}

function validateAgentModels(agents: PlainObject, issues: string[]): void {
  if (!('models' in agents)) {return;}
  const models = agents.models;
  if (!isPlainObject(models)) {
    issues.push('adapters.agents.models must be an object');
    return;
  }
  for (const [family, model] of Object.entries(models)) {
    if (typeof model !== 'string') {
      issues.push(`adapters.agents.models.${family} must be a string`);
    }
  }
}

function validateRunnerSelection(agents: PlainObject, issues: string[]): void {
  if (!('runners' in agents)) {return;}
  const runners = agents.runners;
  if (!isPlainObject(runners)) {
    issues.push('adapters.agents.runners must be an object');
    return;
  }
  for (const key of Object.keys(runners)) {
    if (key !== 'custom') {
      issues.push('adapters.agents.runners may only contain "custom"');
    }
  }
  if (!('custom' in runners)) { return; }
  if (typeof runners.custom !== 'string') {
    issues.push('adapters.agents.runners.custom must be a string');
  } else if (!PROVIDER_QUALIFIED_RUNNERS.has(runners.custom)) {
    issues.push('adapters.agents.runners.custom must be one of "opencode", "pi"');
  }
}

function hasAgentRouteFields(entry: unknown): entry is AgentRoute {
  return isPlainObject(entry) && Object.keys(entry).length === 3 &&
    typeof entry.agent === 'string' && typeof entry.provider === 'string' && typeof entry.model === 'string';
}

function validateAgentRoutes(agents: PlainObject, issues: string[]): void {
  const routes = agents.routes ?? [];
  if (!Array.isArray(routes) || agents.routes === null) {
    issues.push('adapters.agents.routes must be an array');
    return;
  }
  const seen = new Set<string>();
  for (const [index, entry] of routes.entries()) {
    const label = `adapters.agents.routes[${index}]`;
    if (!hasAgentRouteFields(entry)) {
      issues.push(`${label} must contain agent, provider and model strings`);
      continue;
    }
    const { agent, provider, model } = entry;
    const pin = `${agent}:${provider}/${model}`;
    const parsed = parseAgentRoute(pin);
    if (!parsed || parsed.agent !== agent || parsed.provider !== provider || parsed.model !== model) {
      issues.push(`${label} must form a valid agent:provider/model pin`);
    } else if (agent !== 'custom' && !PROVIDER_QUALIFIED_RUNNERS.has(agent) && !(agent === 'codex' && provider === 'openai')) {
      issues.push(`${label} has no supported provider dispatch for ${agent}:${provider}`);
    } else if (seen.has(pin)) {
      issues.push(`${label} duplicates route ${pin}`);
    }
    seen.add(pin);
  }
  validateAgentRouteFallbacks(agents, seen, issues);
}

function validateAgentRouteFallbacks(agents: PlainObject, routes: ReadonlySet<string>, issues: string[]): void {
  if (!('routeFallbacks' in agents)) { return; }
  if (!isPlainObject(agents.routeFallbacks)) {
    issues.push('adapters.agents.routeFallbacks must map registered primary pins to registered target pins');
    return;
  }
  for (const [primary, target] of Object.entries(agents.routeFallbacks)) {
    if (!routes.has(primary) || typeof target !== 'string' || !routes.has(target) || primary === target) {
      issues.push(`adapters.agents.routeFallbacks[${JSON.stringify(primary)}] must map between two distinct registered routes`);
    }
  }
}

function validateReplicaPools(agents: PlainObject, issues: string[]): void {
  if (!('replicaPools' in agents)) { return; }
  const pools = agents.replicaPools;
  if (!isPlainObject(pools)) {
    issues.push('adapters.agents.replicaPools must be an object keyed by logical model');
    return;
  }
  for (const [model, replicas] of Object.entries(pools)) {
    const label = `adapters.agents.replicaPools.${model}`;
    if (!model.trim()) { issues.push('adapters.agents.replicaPools keys must be nonempty logical model identifiers'); }
    if (!Array.isArray(replicas) || replicas.length === 0) {
      issues.push(`${label} must be a nonempty array of replica descriptors`);
      continue;
    }
    const seen = new Set<string>();
    for (const [index, replica] of replicas.entries()) {
      validateReplicaDescriptor(replica, `${label}[${index}]`, model, seen, issues);
    }
  }
}

function validateReplicaDescriptor(replica: unknown, label: string, model: string, seen: Set<string>, issues: string[]): void {
  if (!isPlainObject(replica)) {
    issues.push(`${label} must be an object`);
    return;
  }
  const id = replica.id;
  if (Object.keys(replica).some(key => !['id', 'model', 'capacity', 'provider'].includes(key))) {
    issues.push(`${label} may only specify id, model, capacity and provider`);
  }
  if (typeof id !== 'string' || id.trim().length === 0) {
    issues.push(`${label}.id must be a nonempty string`);
  } else if (!/^[A-Za-z0-9_.:-]+$/.test(id)) {
    issues.push(`${label}.id must contain only alphanumeric, underscore, dot, colon or hyphen`);
  } else if (seen.has(id)) {
    issues.push(`${label}.id duplicates replica id ${id} within pool ${model}`);
  } else {
    seen.add(id);
  }
  if (typeof replica.model !== 'string' || replica.model.trim().length === 0) {
    issues.push(`${label}.model must be a nonempty string`);
  }
  const cap = replica.capacity;
  if (!Number.isInteger(cap) || (cap as number) < 1) {
    issues.push(`${label}.capacity must be a positive integer`);
  }
  if ('provider' in replica &&
      (typeof replica.provider !== 'string' || !PROVIDER_QUALIFIED_RUNNERS.has(replica.provider))) {
    issues.push(`${label}.provider must be one of "opencode", "pi"`);
  }
}

function validateSubagents(agents: PlainObject, issues: string[]): void {
  if (!('subagents' in agents)) {return;}
  const subagents = agents.subagents;
  if (!isPlainObject(subagents)) {
    issues.push('adapters.agents.subagents must be an object');
    return;
  }
  for (const key of Object.keys(subagents)) {
    if (key !== 'maxParallel') {
      issues.push('adapters.agents.subagents may only contain "maxParallel"');
    }
  }
  if ('maxParallel' in subagents) {
    const value = subagents.maxParallel;
    if (value === null) {return;}
    if (!Number.isInteger(value) || (value as number) < 0) {
      issues.push('adapters.agents.subagents.maxParallel must be a non-negative integer or null');
    }
  }
}

export function detectLegacyRepoLayout(rootDir: string = process.cwd()): boolean {
  const backlogDir = path.join(rootDir, 'backlog');
  const missionDocsDir = path.join(rootDir, 'docs', 'missions');
  const verifyScript = path.join(rootDir, 'scripts', 'verify-local.sh');

  return fs.existsSync(backlogDir) && fs.existsSync(missionDocsDir) && fs.existsSync(verifyScript);
}

export function isStandaloneWorkflowLayout(rootDir: string = process.cwd()): boolean {
  const workflowIndex = path.join(rootDir, 'workflow', 'index.js');
  const workflowConfig = path.join(rootDir, 'workflow.config.json');

  return fs.existsSync(workflowIndex) && fs.existsSync(workflowConfig);
}

export function hasGitRepository(rootDir: string = process.cwd()): boolean {
  return fs.existsSync(path.join(rootDir, '.git'));
}

interface InitializeGitOptions {
  spawnSyncFn?: ProductGitSpawn;
}

export function initializeGitRepository(rootDir: string = process.cwd(), options: InitializeGitOptions = {}): { ok: true; branch: string; mode: string } | { ok: false; message: string } {
  const spawnSyncFn: ProductGitSpawn = options.spawnSyncFn || spawnSync;
  const initMain = spawnSyncFn('git', ['init', '-b', 'main'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (initMain.status === 0) {
    return { ok: true, branch: 'main', mode: 'init-main' };
  }

  const initFallback = spawnSyncFn('git', ['init'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (initFallback.status !== 0) {
    return {
      ok: false,
      message: (initFallback.stderr || initFallback.stdout || initMain.stderr || initMain.stdout || 'git init failed').trim(),
    };
  }

  spawnSyncFn('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    cwd: rootDir,
    encoding: 'utf8',
  });
  return { ok: true, branch: 'main', mode: 'init-fallback' };
}

export function gitIdentityEnv(configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): NodeJS.ProcessEnv {
  const identity = configuration.runtime.gitIdentity;
  return { ...configuration.forwardedEnvironment, GIT_AUTHOR_NAME: identity.authorName, GIT_AUTHOR_EMAIL: identity.authorEmail,
    GIT_COMMITTER_NAME: identity.committerName, GIT_COMMITTER_EMAIL: identity.committerEmail };
}

interface CommitWorkflowOptions {
  configuration?: ParallixConfiguration;
  spawnSyncFn?: ProductGitSpawn;
  existsSyncFn?: typeof fs.existsSync;
}

export function commitWorkflowBaseline(rootDir: string, options: CommitWorkflowOptions = {}): { ok: boolean; committed: boolean; files?: string[]; message?: string; reason?: string } {
  const spawnSyncFn: ProductGitSpawn = options.spawnSyncFn || spawnSync;
  const existsSyncFn = options.existsSyncFn || fs.existsSync;
  const candidates = ['workflow', 'workflow.config.json'];
  const present = candidates.filter(name => existsSyncFn(path.join(rootDir, name)));
  if (present.length === 0) {
    return { ok: true, committed: false, reason: 'no-workflow-files' };
  }

  const addResult = spawnSyncFn('git', ['add', '-A', '.'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (addResult.status !== 0) {
    return {
      ok: false,
      committed: false,
      message: (addResult.stderr || addResult.stdout || 'git add failed').trim(),
    };
  }

  const commitResult = spawnSyncFn(
    'git',
    ['commit', '-m', 'workflow: initial setup'],
    { cwd: rootDir, encoding: 'utf8', env: gitIdentityEnv(options.configuration) },
  );
  if (commitResult.status !== 0) {
    return {
      ok: false,
      committed: false,
      message: (commitResult.stderr || commitResult.stdout || 'git commit failed').trim(),
    };
  }

  return { ok: true, committed: true, files: present };
}

interface StandaloneBaselineOptions {
  configuration?: ParallixConfiguration;
  spawnSyncFn?: ProductGitSpawn;
}

export function ensureStandaloneMissionBaseline(rootDir: string = process.cwd(), { spawnSyncFn = spawnSync, configuration = DEFAULT_CONFIGURATION }: StandaloneBaselineOptions = {}): { changed: boolean; committed: boolean; skipped?: boolean; failed?: boolean; message?: string; entries?: string[] } {
  if (!isStandaloneWorkflowLayout(rootDir) || !hasGitRepository(rootDir)) {
    return { changed: false, committed: false, skipped: true };
  }

  const statusResult = spawnSyncFn('git', ['status', '--porcelain'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (statusResult.status !== 0) {
    return {
      changed: false,
      committed: false,
      failed: true,
      message: baselineGitMessage(statusResult, 'git status failed'),
    };
  }

  const dirtyEntries = (statusResult.stdout || '')
    .split('\n')
    .map(line => line.trimEnd())
    .filter(Boolean);
  const relevantEntries = dirtyEntries.filter(line => {
    const filePath = line.slice(3).trim();
    return !filePath.startsWith('.workflow/') && !filePath.startsWith('.sessions/');
  });

  if (relevantEntries.length === 0) {
    return { changed: dirtyEntries.length > 0, committed: false, skipped: false };
  }

  const conflicted = relevantEntries.filter(line => {
    const state = line.slice(0, 2).trim();
    return ['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(state);
  });
  if (conflicted.length > 0) {
    return {
      changed: true,
      committed: false,
      failed: true,
      message: `conflicted files block mission baseline commit: ${conflicted.map(line => line.slice(3).trim()).join(', ')}`,
    };
  }

  const addResult = spawnSyncFn('git', ['add', '-A', '.'], { env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    cwd: rootDir,
    encoding: 'utf8',
  });
  if (addResult.status !== 0) {
    return {
      changed: true,
      committed: false,
      failed: true,
      message: baselineGitMessage(addResult, 'git add failed'),
    };
  }

  const commitResult = spawnSyncFn('git', ['commit', '-m', 'workflow: prepare standalone mission baseline'], {
    cwd: rootDir,
    encoding: 'utf8',
    env: gitIdentityEnv(configuration),
  });
  if (commitResult.status !== 0) {
    return {
      changed: true,
      committed: false,
      failed: true,
      message: baselineGitMessage(commitResult, 'git commit failed'),
    };
  }

  return {
    changed: true,
    committed: true,
    entries: relevantEntries.map(line => line.slice(3).trim()),
  };
}

interface EnsureStandaloneGitRepoOptions {
  spawnSyncFn?: ProductGitSpawn;
  existsSyncFn?: typeof fs.existsSync;
  isStandaloneWorkflowLayoutFn?: typeof isStandaloneWorkflowLayout;
  hasGitRepositoryFn?: typeof hasGitRepository;
  initializeGitRepositoryFn?: typeof initializeGitRepository;
  commitWorkflowBaselineFn?: typeof commitWorkflowBaseline;
}

export function ensureStandaloneGitRepo(rootDir: string = process.cwd(), options: EnsureStandaloneGitRepoOptions = {}): { changed: boolean; initialized: boolean; branch?: string; mode?: string; baselineCommit?: { ok: boolean; committed: boolean; files?: string[]; message?: string; reason?: string }; failed?: boolean; message?: string } {
  const opts = options;
  const isStandaloneWorkflowLayoutFn = opts.isStandaloneWorkflowLayoutFn || isStandaloneWorkflowLayout;
  const hasGitRepositoryFn = opts.hasGitRepositoryFn || hasGitRepository;
  const initializeGitRepositoryFn = opts.initializeGitRepositoryFn || initializeGitRepository;
  const commitWorkflowBaselineFn = opts.commitWorkflowBaselineFn || commitWorkflowBaseline;

  if (!isStandaloneWorkflowLayoutFn(rootDir) || hasGitRepositoryFn(rootDir)) {
    return { changed: false, initialized: false };
  }

  const initOpts = { spawnSyncFn: options.spawnSyncFn };
  const result = initializeGitRepositoryFn(rootDir, initOpts);
  if (!result.ok) {
    return {
      changed: false,
      initialized: false,
      failed: true,
      message: result.message || 'git init failed',
    };
  }

  const commitOpts = { spawnSyncFn: options.spawnSyncFn, existsSyncFn: options.existsSyncFn };
  const commit = commitWorkflowBaselineFn(rootDir, commitOpts);

  return {
    changed: true,
    initialized: true,
    branch: result.branch || 'main',
    mode: result.mode || 'init-main',
    baselineCommit: commit,
  };
}

export function adapterChecklist(): string[] {
  return [
    'Workflow runs on built-in defaults; no config file is required to start',
    'Create workflow.config.json only to override a default (schema: workflow/config/workflow.config.schema.json)',
    'Run `px config` to print the effective configuration',
    'Override adapters.tasks.storage or adapters.tasks.stateMap for task storage layout; adapters.tasks.provider only accepts backlog-md',
    'Override adapters.missions for mission document layout and branch/worktree conventions',
    'Override adapters.verification for your repo gate command',
    'Override adapters.review to enable a review provider and remote naming',
  ];
}

export function loadAdapterConfig(rootDir: string = process.cwd()): PlainObject {
  const explicit = loadWorkflowConfig(rootDir);
  if (!explicit.found || explicit.parseError || !isPlainObject(explicit.config)) {
    return {};
  }
  return isPlainObject(explicit.config.adapters) ? explicit.config.adapters as PlainObject : {};
}

/**
 * Resolve the repo-local default-opinion override selected by the single
 * `adapters.prompts.override` configuration key, or null when unconfigured. An
 * unconfigured repository keeps today's shipped defaults byte for byte. The
 * assets package reads the resolved absolute path; this resolver owns only the
 * configuration boundary.
 */
export function resolvePromptOverride(rootDir: string = process.cwd()): string | null {
  const prompts = loadAdapterConfig(rootDir).prompts;
  if (!isPlainObject(prompts)) {return null;}
  const override = prompts.override;
  if (typeof override !== 'string' || override.trim() === '') {return null;}
  return path.isAbsolute(override) ? override : path.resolve(rootDir, override);
}

/** Resolve a repository opinion that applies only to review launches. */
export function resolveReviewPromptOverride(rootDir: string = process.cwd()): string | null {
  const prompts = loadAdapterConfig(rootDir).prompts;
  if (!isPlainObject(prompts)) {return null;}
  const override = prompts.reviewOverride;
  if (typeof override !== 'string' || override.trim() === '') {return null;}
  return path.isAbsolute(override) ? override : path.resolve(rootDir, override);
}

/** Repository policy overrides the built-in off default; no host override. */
export function resolvePromptConfiguration(rootDir: string = process.cwd()): PromptConfiguration {
  const prompts = loadAdapterConfig(rootDir).prompts;
  if (prompts !== undefined && !isPlainObject(prompts)) {
    throw new Error('adapters.prompts must be an object');
  }
  const issues: string[] = [];
  validatePromptsSection(prompts, issues);
  if (issues.length) { throw new Error(issues.join('; ')); }
  return Object.freeze({
    overridePath: resolvePromptOverride(rootDir),
    reviewOverridePath: resolveReviewPromptOverride(rootDir),
    contextCompaction: !isPlainObject(prompts) || prompts.contextCompaction !== false,
  });
}

export interface TaskStorageResult {
  baseDir: string;
  tasksDir: string;
  completedDir: string;
  archiveTasksDir: string;
  draftsDir: string;
}

export function resolveTaskStorage(rootDir: string = process.cwd()): TaskStorageResult {
  resolveTaskProvider(rootDir);

  const fallbackBaseDir = path.join(rootDir, 'backlog');
  const fallback: TaskStorageResult = {
    baseDir: fallbackBaseDir,
    tasksDir: path.join(fallbackBaseDir, 'tasks'),
    completedDir: path.join(fallbackBaseDir, 'completed'),
    archiveTasksDir: path.join(fallbackBaseDir, 'archive', 'tasks'),
    draftsDir: path.join(fallbackBaseDir, 'drafts'),
  };

  const tasksAdapter = loadAdapterConfig(rootDir).tasks as PlainObject | undefined || {};
  const storage = (tasksAdapter.storagePath as string) || (tasksAdapter.storage as string);
  if (!storage) {
    return fallback;
  }

  if (typeof storage === 'string') {
    const storageDir = path.resolve(rootDir, storage);
    const storageName = path.basename(storageDir);
    if (storageName === 'tasks') {
      const baseDir = path.dirname(storageDir);
      return {
        baseDir,
        tasksDir: storageDir,
        completedDir: path.join(baseDir, 'completed'),
        archiveTasksDir: path.join(baseDir, 'archive', 'tasks'),
        draftsDir: path.join(baseDir, 'drafts'),
      };
    }

    return {
      baseDir: storageDir,
      tasksDir: path.join(storageDir, 'tasks'),
      completedDir: path.join(storageDir, 'completed'),
      archiveTasksDir: path.join(storageDir, 'archive', 'tasks'),
      draftsDir: path.join(storageDir, 'drafts'),
    };
  }

  if (typeof storage === 'object' && !Array.isArray(storage)) {
    const storageObj = storage as PlainObject;
    const tasksDir = storageObj.tasksDir
      ? path.resolve(rootDir, storageObj.tasksDir as string)
      : fallback.tasksDir;
    const completedDir = storageObj.completedDir
      ? path.resolve(rootDir, storageObj.completedDir as string)
      : path.join(path.dirname(tasksDir), 'completed');
    const baseDir = path.dirname(tasksDir);

    return {
      baseDir,
      tasksDir,
      completedDir,
      archiveTasksDir: storageObj.archiveTasksDir
        ? path.resolve(rootDir, storageObj.archiveTasksDir as string)
        : path.join(baseDir, 'archive', 'tasks'),
      draftsDir: path.join(baseDir, 'drafts'),
    };
  }

  return fallback;
}

interface ReviewAdapterResult {
  provider: string | null;
  remote: string | null;
  baseUrl: string | null;
  repo: string | null;
}

export function resolveReviewAdapter(rootDir: string = process.cwd()): ReviewAdapterResult {
  const review = loadAdapterConfig(rootDir).review as PlainObject | undefined || {};
  return {
    provider: (review.provider as string) || null,
    remote: (review.remote as string) || null,
    baseUrl: (review.baseUrl as string) || null,
    repo: (review.repo as string) || null,
  };
}

/** Resolve the review artifact directory from workflow configuration. */
export function resolveReviewArtifactDir(rootDir: string = process.cwd()): string {
  const review = loadAdapterConfig(rootDir).review as PlainObject | undefined || {};
  const configured = typeof review.tmpDir === 'string' && review.tmpDir.trim()
    ? review.tmpDir.trim()
    : null;
  return configured ? (path.isAbsolute(configured) ? configured : path.resolve(rootDir, configured)) : os.tmpdir();
}

export function isForgejoReviewEnabled(rootDir: string = process.cwd()): boolean {
  const review = resolveReviewAdapter(rootDir);
  if (review.provider === null) {return false;}
  return review.provider === 'forgejo';
}

export function resolveAgentAdapter(): PlainObject {
  return {};
}

export function resolveAgentModel(agentFamily: string, rootDir: string = process.cwd()): string | null {
  if (!agentFamily || typeof agentFamily !== 'string') {return null;}
  const agents = loadEffectiveConfig(rootDir).adapters.agents as PlainObject | undefined;
  if (!isPlainObject(agents)) {return null;}
  const models = agents.models as PlainObject | undefined;
  if (!isPlainObject(models)) {return null;}
  const model = models[agentFamily];
  return typeof model === 'string' && model.length > 0 ? model : null;
}

export function resolveAgentRegistry(rootDir: string = process.cwd()): AgentRegistry {
  const agents = loadEffectiveConfig(rootDir).adapters.agents as PlainObject | undefined;
  const models = isPlainObject(agents?.models) ? agents.models as Record<string, string> : {};
  return { models, routes: (agents?.routes as AgentRoute[] | undefined) ?? [] };
}

/**
 * Load-time refusal of every step policy entry the workflow configuration
 * cannot run; a repository without workflow.config.json has no registry to check.
 */
export function agentPolicyProblems(rootDir: string, steps: unknown): string[] {
  if (!isPlainObject(steps)) { return []; }
  const registry = findWorkflowConfig(rootDir) ? resolveAgentRegistry(rootDir) : null;
  return Object.entries(steps).flatMap(([step, policy]) =>
    isPlainObject(policy) && Array.isArray(policy.eligible) ? eligibilityProblems(step, policy.eligible, registry) : []);
}

export function isRegisteredAgentRoute(rootDir: string, route: AgentRoute): boolean {
  const agents = loadEffectiveConfig(rootDir).adapters.agents as PlainObject;
  const routes = agents.routes as AgentRoute[] | undefined;
  return routes?.some(entry => entry.agent === route.agent && entry.provider === route.provider && entry.model === route.model) ?? false;
}

export function resolveAgentRouteFallbacks(rootDir: string = process.cwd()): Readonly<Record<string, string>> {
  const { config } = loadWorkflowConfig(rootDir);
  const mappings = (config as { adapters?: { agents?: { routeFallbacks?: unknown } } } | null)?.adapters?.agents?.routeFallbacks;
  return isPlainObject(mappings) && validateWorkflowConfig(config).length === 0 ? mappings as Record<string, string> : {};
}

/**
 * Absolute directories the repository additionally authorizes the agent
 * sandbox to write outside the worktree (for example Gradle cache dirs).
 * Invalid shapes resolve to `[]`: a repository whose config cannot load
 * grants nothing beyond the default profile.
 */
export function resolveExtraWritableDirs(rootDir: string = process.cwd()): string[] {
  const agents = loadEffectiveConfig(rootDir).adapters.agents as PlainObject | undefined;
  const dirs = agents?.extraWritableDirs;
  if (!Array.isArray(dirs)) { return []; }
  return dirs.filter((dir): dir is string => typeof dir === 'string' && path.isAbsolute(dir));
}

export function resolveCustomRunner(rootDir: string = process.cwd()): string {
  // Launcher discovery checks the runner without loading a verification artifact.
  const { config } = loadWorkflowConfig(rootDir);
  if (!isPlainObject(config) || validateWorkflowConfig(config).length > 0) {return 'opencode';}
  const adapters = config.adapters as { agents?: { runners?: PlainObject } } | undefined;
  const customRunner = adapters?.agents?.runners?.custom;
  return typeof customRunner === 'string' && PROVIDER_QUALIFIED_RUNNERS.has(customRunner) ? customRunner : 'opencode';
}

export function resolveMaxConcurrentCustom(rootDir: string = process.cwd()): number {
  const agents = loadEffectiveConfig(rootDir).adapters.agents as PlainObject | undefined;
  const max = agents && agents.maxConcurrentCustom;
  return Number.isInteger(max) && (max as number) > 0 ? max as number : Infinity;
}

/** The first worktree is Git's canonical checkout; mission worktrees are not policy authorities. */
export function resolveCanonicalRepositoryRoot(rootDir: string = process.cwd()): string {
  const bound = boundRepositoryRoot(rootDir);
  if (bound) { return bound; }
  const result = spawnSync('git', ['-C', rootDir, 'worktree', 'list', '--porcelain'], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8',
  });
  const first = result.status === 0 ? result.stdout.match(/^worktree (.+)$/m)?.[1] : null;
  return first ? path.resolve(first) : path.resolve(rootDir);
}

/** Same optional positive-integer capacity contract as custom-agent admission. */
export function resolveMaxConcurrentGates(rootDir: string = process.cwd()): number {
  const gates = (loadEffectiveConfig(rootDir).adapters as { gates?: PlainObject }).gates;
  const max = gates?.maxConcurrent;
  return Number.isInteger(max) && (max as number) > 0 ? max as number : Infinity;
}

/** Validated shared gate resource limits; an invalid declaration is rejected by canonical validation. */
export function resolveGateResources(rootDir: string = process.cwd()): Readonly<Record<string, number>> {
  const gates = (loadEffectiveConfig(rootDir).adapters as { gates?: PlainObject }).gates;
  const declared = isPlainObject(gates?.resources) ? gates.resources as PlainObject : {};
  return Object.fromEntries(Object.entries(declared).filter(([, limit]) => Number.isInteger(limit) && (limit as number) > 0)) as Record<string, number>;
}

/** The canonical checkout owns every limit it declares; a checkout may only add resources the canonical one has not yet declared. */
export function resolveCanonicalGateResources(rootDir: string = process.cwd()): Readonly<Record<string, number>> {
  const canonical = resolveCanonicalAdmissionLimit(rootDir, 'adapters.gates.resources', resolveGateResources);
  return { ...resolveGateResources(rootDir), ...canonical };
}

/** Resource shared by the configured verification command and mission-declared gates (the active-to-review shift-left runs). */
export function resolveVerificationResource(rootDir: string = process.cwd()): string | undefined {
  const gates = (loadEffectiveConfig(rootDir).adapters as { gates?: PlainObject }).gates;
  const name = gates?.verificationResource;
  return typeof name === 'string' && name ? name : undefined;
}

/** Shift-left verification goes through admitted gate runs when whole-run admission or a verification resource is configured. */
export function usesAdmittedVerification(rootDir: string = process.cwd()): boolean {
  return Number.isFinite(resolveCanonicalMaxConcurrentGates(rootDir)) || resolveVerificationResource(rootDir) !== undefined;
}

/** Read the capacity and the repository that owns its leases together. */
export function resolveCustomAdmission(rootDir: string = process.cwd()): { repositoryRoot: string; capacity: number } {
  const repositoryRoot = resolveCanonicalRepositoryRoot(rootDir);
  return { repositoryRoot, capacity: readAdmissionLimit(repositoryRoot, 'adapters.agents.maxConcurrentCustom', resolveMaxConcurrentCustom) };
}

export interface ReplicaDescriptor {
  readonly id: string;
  readonly model: string;
  readonly capacity: number;
  readonly provider?: string;
}

/** Resolve the replica pool for a logical model from the configuration at the given repository root. */
export function resolveReplicaPool(repositoryRoot: string, model: string | undefined): readonly ReplicaDescriptor[] | undefined {
  if (!model) { return undefined; }
  const config = loadEffectiveConfig(repositoryRoot);
  const agents = config.adapters.agents as PlainObject | undefined;
  const pools = agents?.replicaPools;
  if (!isPlainObject(pools)) { return undefined; }
  const pool = pools[model];
  if (!Array.isArray(pool) || pool.length === 0) { return undefined; }
  return pool as ReplicaDescriptor[];
}

export function resolveCanonicalMaxConcurrentGates(rootDir: string = process.cwd()): number {
  return resolveCanonicalAdmissionLimit(rootDir, 'adapters.gates.maxConcurrent', resolveMaxConcurrentGates);
}

function resolveCanonicalAdmissionLimit<T>(rootDir: string, setting: string, resolve: (_root: string) => T): T {
  return readAdmissionLimit(resolveCanonicalRepositoryRoot(rootDir), setting, resolve);
}

function readAdmissionLimit<T>(canonicalRoot: string, setting: string, resolve: (_root: string) => T): T {
  const loaded = loadWorkflowConfig(canonicalRoot);
  if (loaded.found) {
    const issues = loaded.parseError ? ['Configuration must be valid JSON'] : validateWorkflowConfig(loaded.config);
    if (issues.length) {
      throw new StructuredFailure(`Invalid workflow.config.json at ${loaded.configPath}: ${setting} admission fails closed. ${issues.join('. ')}`,
        failureReason('infrastructure', 'lifecycle', { admissionSetting: setting }));
    }
  }
  return resolve(canonicalRoot);
}

interface RepositoryReadinessResult {
  mode: string;
  configPath: string | null;
  issues: string[];
}

export function evaluateRepositoryReadiness(rootDir: string = process.cwd()): RepositoryReadinessResult {
  const explicit = loadWorkflowConfig(rootDir);

  if (!explicit.found) {
    return {
      mode: 'default',
      configPath: null,
      issues: [],
    };
  }

  if (explicit.parseError) {
    return {
      mode: 'invalid',
      configPath: explicit.configPath,
      issues: [`invalid JSON: ${(explicit.parseError as Error).message}`],
    };
  }

  const issues = validateWorkflowConfig(explicit.config);
  return {
    mode: issues.length === 0 ? 'configured' : 'invalid',
    configPath: explicit.configPath,
    issues,
  };
}

export { REQUIRED_ADAPTER_KEYS, DEFAULT_CONFIG };

function baselineGitMessage(result: { stderr?: string | null; stdout?: string | null }, fallback: string): string {
  return (result.stderr || result.stdout || fallback).trim();
}
