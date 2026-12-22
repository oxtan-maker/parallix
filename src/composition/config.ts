import path from 'node:path';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { PI_WORKER_ISOLATED_GROUP } from '../adapters/agents/pi-worker-protocol.js';
import { VERIFICATION_WORKFLOW_ENV, verificationWorkflowTag } from '../adapters/config/verification-environment.js';
import { DEEPINFRA_API_KEY, DEEPINFRA_CREDENTIAL_FD, withoutDeepInfraCredential } from '../adapters/config/deepinfra-environment.js';
import { readHostedDeepInfraKey } from '../adapters/process/workflow-process.js';

type Source = Readonly<Record<string, string | undefined>>;

/** Verification inherits cleanup attribution even after its write fence is stripped. */
function tagWorkflowEnvironment(source: Source, operation: string | undefined, generation: string | undefined): Source {
  return operation && generation ? { ...source, [VERIFICATION_WORKFLOW_ENV]: verificationWorkflowTag(operation, generation) } : source;
}

export function workflowExecutionConfiguration(configuration: ParallixConfiguration, operation: string, generation: number): ParallixConfiguration {
  const generationValue = String(generation);
  return {
    ...configuration,
    runtime: { ...configuration.runtime, workflowOperation: operation, workflowGeneration: generation },
    forwardedEnvironment: tagWorkflowEnvironment({
      ...configuration.forwardedEnvironment,
      PARALLIX_WORKFLOW_OPERATION: operation,
      PARALLIX_WORKFLOW_GENERATION: generationValue,
    }, operation, generationValue),
  };
}

/** Finite non-negative number, or null when unset, empty or invalid. */
function milliseconds(value: string | undefined): number | null {
  if (value === undefined || value === '') { return null; }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** Positive integer, or null when unset or invalid (callers apply their default). */
function positiveInteger(value: string | undefined): number | null {
  const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Opt-out switch: any non-empty value other than `0`. */
function optOut(value: string | undefined): boolean {
  const trimmed = value?.trim();
  return Boolean(trimmed) && trimmed !== '0';
}

function hasVerificationShellStartup(source: Source): boolean {
  const shellOptions = ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS'];
  return shellOptions.some(key => Boolean(source[key]))
    || Object.keys(source).some(key => key.startsWith('BASH_FUNC_'));
}

function deepInfraCapability(source: Source, readDeepInfraKey: () => string | undefined) {
  return source.PARALLIX_ENABLE_DEEPINFRA === '1' && source.PARALLIX_AGENT_LAUNCH !== '1' ? { readDeepInfraKey } : {};
}

function resolveOperatorEnvironment(environment: Source): Source {
  const configuredHome = environment.PARALLIX_HOME;
  // Workers can start in a different checkout.
  return configuredHome?.trim()
    ? { ...environment, PARALLIX_HOME: path.resolve(configuredHome) }
    : environment;
}

/**
 * The only place that interprets host environment variables. Callers supply
 * the source so production and tests share one contract without touching
 * global state.
 */
export function resolveConfiguration(environment: Source, readDeepInfraKey = () => environment[DEEPINFRA_API_KEY]): ParallixConfiguration {
  const source = resolveOperatorEnvironment(environment);
  const e = (name: string): string | undefined => source[name];
  const workflowOperation = e('PARALLIX_WORKFLOW_OPERATION');
  const workflowGeneration = e('PARALLIX_WORKFLOW_GENERATION');
  return Object.freeze({
    forgejo: Object.freeze({
      url: e('FORGEJO_URL'), repo: e('FORGEJO_REPO'), user: e('FORGEJO_USER'),
      authorizedApprover: e('FORGEJO_AUTHORIZED_APPROVER'), gatekeeperUser: e('FORGEJO_GATEKEEPER_USER'),
      home: e('FORGEJO_HOME'), token: e('FORGEJO_TOKEN'), tokenFile: e('FORGEJO_TOKEN_FILE'),
      unavailableForTests: e('PARALLIX_TEST_NO_FORGEJO') === '1',
      nodeTestContext: Boolean(e('NODE_TEST_CONTEXT')),
    }),
    storage: Object.freeze({
      parallixHome: e('PARALLIX_HOME'), localAppData: e('LOCALAPPDATA'),
      homeDirectory: e('HOME'), debugSql: e('PARALLIX_DEBUG_SQL'),
      xdgDataHome: e('XDG_DATA_HOME'), xdgConfigHome: e('XDG_CONFIG_HOME'), xdgCacheHome: e('XDG_CACHE_HOME'),
    }),
    agents: Object.freeze({
      ...deepInfraCapability(source, readDeepInfraKey),
      override: e('WORKFLOW_AGENT'),
      customAdmissionHome: e('PARALLIX_CUSTOM_ADMISSION_HOME'),
      customAdmissionRepository: e('PARALLIX_CUSTOM_ADMISSION_REPOSITORY'),
      watchdogEnabled: e('WORKFLOW_AGENT_NO_OUTPUT_WATCHDOG') !== '0',
      noOutputInitialMs: milliseconds(e('WORKFLOW_AGENT_NO_OUTPUT_INITIAL_MS')),
      noOutputIntervalMs: milliseconds(e('WORKFLOW_AGENT_NO_OUTPUT_INTERVAL_MS')),
      draftNoOutputInitialMs: milliseconds(e('WORKFLOW_DRAFT_AGENT_NO_OUTPUT_INITIAL_MS')),
      draftNoOutputIntervalMs: milliseconds(e('WORKFLOW_DRAFT_AGENT_NO_OUTPUT_INTERVAL_MS')),
      reviewNoOutputMaxMs: milliseconds(e('WORKFLOW_REVIEW_AGENT_NO_OUTPUT_MAX_MS')),
      opencodeBin: e('OPENCODE_BIN'), piBin: e('PI_BIN'), nvmBin: e('NVM_BIN'),
      piLoopGuardDisabled: optOut(e('PARALLIX_NO_PI_LOOP_GUARD')),
      graphifyBin: e('GRAPHIFY_BIN'), codexHome: e('CODEX_HOME'),
      codexReasoningEffort: e('PARALLIX_CODEX_REASONING_EFFORT'),
      searchPath: e('PATH') ?? '', cliCommand: e('PARALLIX_CLI_COMMAND'),
      keepTempArtifacts: e('PARALLIX_KEEP_TEMP_ARTIFACTS') === '1',
      bubblewrapDisabled: optOut(e('PARALLIX_NO_BUBBLEWRAP')),
      claudeRawStream: e('PARALLIX_CLAUDE_RAW_STREAM') !== undefined && e('PARALLIX_CLAUDE_RAW_STREAM') !== '' && e('PARALLIX_CLAUDE_RAW_STREAM') !== '0',
      opencodeRawStream: optOut(e('PARALLIX_OPENCODE_RAW_STREAM')),
    }),
    terminal: Object.freeze({
      hostEnvironment: Object.freeze(Object.fromEntries([
        'PATH', 'HOME', 'TERM', 'SHELL', 'LANG', 'USER', 'LOGNAME', 'PARALLIX_HOME', 'PARALLIX_TERMINAL_TRANSCRIPT_DIR', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME',
      ].map(name => [name, e(name)]))),
      missionTerminal: e('PARALLIX_MISSION_TERMINAL'), missionSocket: e('PARALLIX_MISSION_SOCKET'), operationCapture: e('PARALLIX_OPERATION_CAPTURE'),
      tmux: e('TMUX'),
      transcriptDir: e('PARALLIX_TERMINAL_TRANSCRIPT_DIR') ? path.resolve(e('PARALLIX_TERMINAL_TRANSCRIPT_DIR')!) : undefined,
      stateDir: e('PARALLIX_TERMINAL_STATE_DIR') ? path.resolve(e('PARALLIX_TERMINAL_STATE_DIR')!) : undefined,
      runtimeDir: e('XDG_RUNTIME_DIR'), xdgDataHome: e('XDG_DATA_HOME'),
    }),
    decision: Object.freeze({
      provider: e('JEV_CODE_PROVIDER')?.trim(), baseUrl: e('TYPESAFE_BASE_URL')?.trim(),
      apiKeys: Object.freeze({
        TYPESAFE_API_KEY: e('TYPESAFE_API_KEY')?.trim(),
        OPENROUTER_API_KEY: e('OPENROUTER_API_KEY')?.trim(),
        AI_GATEWAY_API_KEY: e('AI_GATEWAY_API_KEY')?.trim(),
      }),
      timeoutMs: e('JEV_CODE_TIMEOUT_MS')?.trim(), model: e('TYPESAFE_DEFAULT_MODEL')?.trim(),
      reviewMode: e('PARALLIX_JEV_REVIEW')?.trim().toLowerCase(),
    }),
    runtime: Object.freeze({
      gitAdmissionMarkers: gitAdmissionMarkers(e('PARALLIX_GIT_ADMISSION')),
      workflowOperation, workflowGeneration: positiveInteger(workflowGeneration),
      agentLaunch: e('PARALLIX_AGENT_LAUNCH') === '1',
      resourceBoundary: e('PARALLIX_RESOURCE_BOUNDARY'),
      verificationShellStartup: hasVerificationShellStartup(source),
      gitIdentity: resolveGitIdentity(source),
      ci: Boolean(e('CI')), noTui: e('PARALLIX_NO_TUI') === '1', debug: Boolean(e('DEBUG')),
      noColor: e('NO_COLOR'), forceColor: e('FORCE_COLOR'), term: e('TERM'),
      gateOwner: e('PARALLIX_GATE_OWNER'),
      credentialRedactor: e('PARALLIX_CREDENTIAL_REDACTOR'), verifyArea: e('VERIFY_AREA'),
      gitDirectoryOverride: ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE'].some(key => e(key) !== undefined),
      primaryWorktree: e('PRIMARY_WORKTREE'), missionYearOverride: e('MISSION_YEAR_OVERRIDE'),
      tmpDir: e('WORKFLOW_TMP_DIR'),
      reviewPollIntervalMs: positiveInteger(e('AUTONOMOUS_REVIEW_POLL_INTERVAL_MS')),
      reviewPollTimeoutMs: positiveInteger(e('AUTONOMOUS_REVIEW_POLL_TIMEOUT_MS')),
    }),
    setup: Object.freeze({
      nonInteractive: e('WORKFLOW_SETUP_NON_INTERACTIVE'), productName: e('WORKFLOW_SETUP_PRODUCT_NAME'),
      reviewProvider: e('WORKFLOW_SETUP_REVIEW_PROVIDER'), ownerLogin: e('WORKFLOW_SETUP_OWNER_LOGIN'),
      forgejoUrl: e('WORKFLOW_SETUP_FORGEJO_URL'), forgejoRepo: e('WORKFLOW_SETUP_FORGEJO_REPO'),
      agentUsers: e('WORKFLOW_SETUP_AGENT_USERS'), ownerPassword: e('WORKFLOW_SETUP_OWNER_PASSWORD'),
      agentPassword: e('WORKFLOW_SETUP_AGENT_PASSWORD'), reviewRemote: e('WORKFLOW_SETUP_REVIEW_REMOTE'),
    }),
    forwardedEnvironment: tagWorkflowEnvironment(withoutDeepInfraCredential(source), workflowOperation, workflowGeneration),
  });
}

/** Consume private launch inputs before any tool can inherit them. */
export function resolveProcessConfiguration(environment = process.env): ParallixConfiguration {
  const ambientKey = environment[DEEPINFRA_API_KEY];
  const hosted = environment[DEEPINFRA_CREDENTIAL_FD] === '4';
  delete environment[DEEPINFRA_API_KEY];
  delete environment[DEEPINFRA_CREDENTIAL_FD];
  const credential = hosted ? readHostedDeepInfraKey() : ambientKey;
  return resolveConfiguration(environment, () => credential);
}

/** Consume the private launch marker before the Pi SDK or its tools can inherit it. */
export function consumePiWorkerGroupIsolation(): boolean {
  const isolated = process.env[PI_WORKER_ISOLATED_GROUP] === '1';
  delete process.env[PI_WORKER_ISOLATED_GROUP];
  return isolated;
}

function resolveGitIdentity(source: Source) {
  const e = (name: string) => source[name];
  return Object.freeze({
        authorName: e('GIT_AUTHOR_NAME') || 'Workflow Setup', authorEmail: e('GIT_AUTHOR_EMAIL') || 'workflow@example.invalid',
        committerName: e('GIT_COMMITTER_NAME') || e('GIT_AUTHOR_NAME') || 'Workflow Setup',
        committerEmail: e('GIT_COMMITTER_EMAIL') || e('GIT_AUTHOR_EMAIL') || 'workflow@example.invalid',
  });
}

function gitAdmissionMarkers(value: string | undefined): Readonly<Record<string, string>> {
  try {
    const parsed: unknown = JSON.parse(value ?? '{}');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { return {}; }
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}
