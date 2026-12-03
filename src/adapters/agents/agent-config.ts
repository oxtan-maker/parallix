import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import fs from 'node:fs';
import path from 'node:path';
import * as fmt from '../../application/presentation/cli-format.js';
import * as storage from '../storage/storage.js';
import { migrateAgentBlocklists } from '../storage/persistent-data-migration.js';
import { getMainWorktreePath } from '../git/agent-worktree.js';
import { runtimeAssetStore } from '../assets/runtime-assets.js';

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
  mergeLocal?: boolean;
  mainWorktreePath?: string | null;
  warn?: ConfigWarning;
  targetPath?: string;
};

const CONFIG_PATH = 'config/agents.json';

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

function parseAgentConfigFile(configPath: string, scope: string) {
  try {
    let content: string;
    if (configPath === CONFIG_PATH) {
      // ponytail: working-tree config/agents.json is authoritative so an
      // operator can steer per-step eligibility in an installed/published
      // build without a rebuild. The bundled copy under packageRoot (ADR 0044)
      // remains the fallback when no working-tree file exists. readAgentConfig
      // passes an absolute path for any non-default config, so this branch is
      // only the shipped default and never touches a caller-supplied path.
      const workingTree = path.resolve(process.cwd(), CONFIG_PATH);
      content = fs.existsSync(workingTree)
        ? fs.readFileSync(workingTree, 'utf8')
        : runtimeAssetStore.readText(CONFIG_PATH);
    } else {
      content = fs.readFileSync(configPath, 'utf8');
    }
    return JSON.parse(content) as AgentConfig;
  } catch (err) {
    throw buildInvalidAgentConfigError(configPath, scope, (err as {message?: string}));
  }
}

function readAgentConfig(configPath: string = CONFIG_PATH, options: ReadAgentConfigOptions = {}) {
  const {
    mergeLocal = path.resolve(configPath) === path.resolve(CONFIG_PATH),
    mainWorktreePath,
    warn = fmt.log.warn
  } = options;
  let config: AgentConfig = {};
  if (configPath === CONFIG_PATH || fs.existsSync(configPath)) {
    config = parseAgentConfigFile(configPath, 'workflow');
  }

  if (mergeLocal) {
    config = mergeLocalAgentConfig(config, configPath, mainWorktreePath, options.targetPath, warn, options.configuration);
  }

  return config;
}

function mergeLocalAgentConfig(
  config: AgentConfig,
  configPath: string,
  mainWorktreePath: string | null | undefined,
  targetPathOption: string | undefined,
  warn: ConfigWarning,
  configuration?: ParallixConfiguration,
): AgentConfig {
  const targetPath = targetPathOption || storage.resolveAgentsLocalPath({ ensureDir: true, configuration });
  // The operator-local file is authoritative after migration. Discover legacy
  // worktree locations only while it is absent, as migrateLocalBlocklist does.
  if (!fs.existsSync(targetPath)) {
    const projectRoot = configPath === CONFIG_PATH ? process.cwd() : path.resolve(path.dirname(configPath), '..', '..');
    const mainWorktree = mainWorktreePath ?? getMainWorktreePath({ cwd: projectRoot, warn });
    const sourcePaths = [
      path.join(path.dirname(configPath), 'agents.local.json'),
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

function isAgentBlocked(agent: string, config: AgentConfig | null) {
  if (!config || !config.blocklist || config.blocklist[agent] === undefined) {
    return false;
  }
  const entry = config.blocklist[agent];
  if (entry === true) {return true;}
  if (entry === false) {return false;}
  if (entry && typeof entry === 'object') {
    const block = entry as { blocked?: unknown; until?: unknown };
    if (block.blocked === true) {return true;}
    if (block.blocked === false) {return false;}
    if (block.until) {
      const until = parseBlockUntil(block.until);
      if (!isNaN(until) && until > Date.now()) {
        return true;
      }
    }
  }
  return false;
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
  isAgentBlocked,
  resolveBlocklistTargetPath,
  updateAgentBlock
};
