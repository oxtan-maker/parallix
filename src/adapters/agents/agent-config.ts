import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import fs from 'node:fs';
import path from 'node:path';
import * as fmt from '../../application/presentation/cli-format.js';
import * as storage from '../storage/storage.js';
import { migrateAgentBlocklists } from '../storage/persistent-data-migration.js';
import { getMainWorktreePath } from '../git/agent-worktree.js';
import { runtimeAssetStore } from '../assets/runtime-assets.js';
import { agentPolicyProblems } from '../config/product-config.js';
import { agentPolicyStep, agentRouteKey, parseEligibleEntry, type StepSelectionPolicy } from '../../domain/agents.js';

export type AgentStepConfig = { eligible?: string[]; selection?: string; weights?: Record<string, number> };
interface AgentRouteOverride {
  readonly agent: string;
  readonly provider: string;
  readonly model: string;
  readonly blocked?: boolean;
  readonly until?: string;
  readonly reason?: string;
}

type AgentConfig = {
  blocklist?: Record<string, unknown>;
  routeBlocklist?: readonly AgentRouteOverride[];
  steps?: Record<string, AgentStepConfig>;
};
type ConfigWarning = (message: string) => unknown;

type ReadAgentConfigOptions = {
  configuration?: ParallixConfiguration;
  worktree?: string;
  mergeLocal?: boolean;
  migrateLocal?: boolean;
  mainWorktreePath?: string | null;
  warn?: ConfigWarning;
  targetPath?: string;
};

const CONFIG_PATH = 'config/agents.json';

export const DEEPINFRA_STANDARD_ROUTE = {
  agent: 'opencode', provider: 'deepinfra', model: 'deepseek-ai/DeepSeek-V4.1-Flash-1017',
} as const;
export const DEEPINFRA_STANDARD_KEY = agentRouteKey(DEEPINFRA_STANDARD_ROUTE);

export function configuredAgentPolicy(config: AgentConfig | null, step: string, fallback: readonly string[]): StepSelectionPolicy {
  const policyStep = agentPolicyStep(step);
  const value = config?.steps?.[policyStep];
  const eligible = Array.isArray(value?.eligible) ? value.eligible : policyStep === 'review' ? [] : fallback;
  return {
    eligible: eligible.filter(name => policyStep !== 'active' || name !== DEEPINFRA_STANDARD_KEY)
      .map(name => parseEligibleEntry(step, name)),
    strategy: value?.selection ?? 'random',
    ...(value?.weights && typeof value.weights === 'object' ? { weights: value.weights } : {}),
  };
}

function buildInvalidAgentConfigError(configPath: string, scope: string, originalError: unknown) {
  const location = path.resolve(configPath);
  const detail = originalError && typeof originalError === 'object' && 'message' in originalError && originalError.message ? originalError.message : 'invalid JSON';
  const error = new Error(
    `Invalid ${scope} agent config at ${location}: ${detail}. ` +
    'Fix or remove the malformed file before running workflow commands so agent blocking is applied deterministically.'
  );
  return Object.assign(error, { code: 'WORKFLOW_AGENT_CONFIG_INVALID', configPath: location, configScope: scope });
}

function isInvalidAgentConfigError(error: unknown): error is ReturnType<typeof buildInvalidAgentConfigError> {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'WORKFLOW_AGENT_CONFIG_INVALID');
}

function readAgentConfigOrExit(configPath: string = CONFIG_PATH, options: ReadAgentConfigOptions = {}) {
  try {
    return readAgentConfig(configPath, options);
  } catch (error) {
    if (isInvalidAgentConfigError(error)) {
      fmt.log.fail(error.message);
      process.exit(1);
    }
    throw error;
  }
}

function parseAgentConfigFile(configPath: string, scope: string, bundledFallback = configPath === CONFIG_PATH): AgentConfig {
  try {
    const content = bundledFallback && !fs.existsSync(configPath)
      ? runtimeAssetStore.readText(CONFIG_PATH)
      : fs.readFileSync(configPath, 'utf8');
    return JSON.parse(content) as AgentConfig;
  } catch (error) {
    throw buildInvalidAgentConfigError(configPath, scope, error);
  }
}

function readAgentConfig(configPath: string = CONFIG_PATH, options: ReadAgentConfigOptions = {}) {
  const {
    mergeLocal = path.resolve(configPath) === path.resolve(CONFIG_PATH),
    mainWorktreePath,
    warn = fmt.log.warn,
  } = options;
  // A working-tree policy takes precedence over the bundled default (ADR 0044).
  const bundledFallback = configPath === CONFIG_PATH;
  const file = bundledFallback ? path.resolve(options.worktree ?? process.cwd(), configPath) : configPath;
  const config = bundledFallback || fs.existsSync(file) ? parseAgentConfigFile(file, 'workflow', bundledFallback) : {};
  if (fs.existsSync(file)) {
    const rootDir = options.worktree ?? (bundledFallback ? process.cwd() : path.resolve(path.dirname(file), '..'));
    const problems = agentPolicyProblems(rootDir, config.steps);
    if (problems.length > 0) { throw buildInvalidAgentConfigError(file, 'workflow', new Error(problems.join('; ').replace(/\.$/, ''))); }
  }
  return mergeLocal ? mergeLocalAgentConfig(config, file, mainWorktreePath, options.targetPath, warn, options.configuration, bundledFallback, options.migrateLocal !== false) : config;
}

function mergeLocalAgentConfig(
  config: AgentConfig,
  configPath: string,
  mainWorktreePath: string | null | undefined,
  targetPathOption: string | undefined,
  warn: ConfigWarning,
  configuration: ParallixConfiguration | undefined,
  bundledFallback: boolean,
  migrateLocal: boolean,
): AgentConfig {
  const targetPath = targetPathOption || storage.resolveAgentsLocalPath({ ensureDir: migrateLocal, configuration });
  // The operator-local file is authoritative after migration. Discover legacy
  // worktree locations only while it is absent, as migrateLocalBlocklist does.
  if (migrateLocal && !fs.existsSync(targetPath)) {
    const configDir = path.dirname(configPath);
    const projectRoot = path.resolve(configDir, bundledFallback ? '..' : '../..');
    const mainWorktree = mainWorktreePath ?? getMainWorktreePath({ cwd: projectRoot, warn });
    const sourcePaths = [
      path.join(configDir, 'agents.local.json'),
      path.join(projectRoot, 'agents.local.json'),
      mainWorktree ? path.join(mainWorktree, 'agents.local.json') : '',
    ].filter((candidate): candidate is string => Boolean(candidate));
    migrateLocalBlocklist(sourcePaths, targetPath, warn);
  }
  if (!fs.existsSync(targetPath)) { return config; }
  const localConfig = parseAgentConfigFile(targetPath, 'local');
  return {
    ...config,
    ...(localConfig?.blocklist ? { blocklist: { ...config.blocklist, ...localConfig.blocklist } } : {}),
    ...(Array.isArray(localConfig?.routeBlocklist) ? { routeBlocklist: localConfig.routeBlocklist } : {}),
  };
}

function migrateLocalBlocklist(sourcePaths: string[], targetPath: string, warn: ConfigWarning): void {
  if (fs.existsSync(targetPath)) { return; }
  try {
    migrateAgentBlocklists({ sourcePaths, destinationPath: targetPath, warn: message => { warn(String(message)); } });
  } catch (error) {
    throw buildInvalidAgentConfigError(targetPath, 'local', error);
  }
}

function parseBlockUntil(value: unknown) {
  if (typeof value !== 'string') {
    return NaN;
  }

  const match = value.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2})$/);
  if (!match) {
    return NaN;
  }

  const [, yearStr, monthStr, dayStr, hourStr] = match;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const parsed = new Date(year, month - 1, day, hour, 0, 0, 0);

  if (
    parsed.getFullYear() !== year ||
    parsed.getMonth() !== month - 1 ||
    parsed.getDate() !== day ||
    parsed.getHours() !== hour
  ) {
    return NaN;
  }

  return parsed.getTime();
}

function resolveBlocklistTargetPath(options: {targetPath?: string; configuration?: ParallixConfiguration} = {}) {
  if (options.targetPath) {return options.targetPath;}
  return storage.resolveAgentsLocalPath({ ensureDir: true, configuration: options.configuration });
}

function updateAgentBlock(agent: string, until: string, options: {targetPath?: string, reason?: string, configuration?: ParallixConfiguration} = {}) {
  if (!agent || typeof agent !== 'string') {
    throw new Error('updateAgentBlock requires an agent name');
  }
  if (!until || typeof until !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}$/.test(until)) {
    throw new Error(`updateAgentBlock requires an "YYYY-MM-DD HH" timestamp; got: ${until}`);
  }

  const targetPath = resolveBlocklistTargetPath(options);

  let payload: AgentConfig = {};
  if (fs.existsSync(targetPath)) {
    try {
      payload = (JSON.parse(fs.readFileSync(targetPath, 'utf8')) as AgentConfig | null) || {};
    } catch (err) {
      throw buildInvalidAgentConfigError(targetPath, 'local', (err as {message?: string}));
    }
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      throw buildInvalidAgentConfigError(
        targetPath,
        'local',
        new Error('expected a JSON object at the file root')
      );
    }
  }
  if (!payload.blocklist || typeof payload.blocklist !== 'object' || Array.isArray(payload.blocklist)) {
    payload.blocklist = {};
  }
  payload.blocklist[agent] = { until, reason: options.reason };

  storage.writeJson(targetPath, payload);
  return { path: targetPath, blocklist: payload.blocklist };
}

export type { AgentConfig, ReadAgentConfigOptions };
export {
  CONFIG_PATH,
  buildInvalidAgentConfigError,
  isInvalidAgentConfigError,
  readAgentConfigOrExit,
  parseAgentConfigFile,
  readAgentConfig,
  parseBlockUntil,
  resolveBlocklistTargetPath,
  updateAgentBlock
};
