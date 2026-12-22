/**
 * Typed operator configuration resolved once at the composition root from the
 * host environment (`src/composition/config.ts`). Adapters and use cases take
 * the slice they need instead of interpreting `process.env` themselves.
 * `forwardedEnvironment` contains the host variables available to generic
 * child processes. Scoped credentials use their own typed configuration.
 */
export type OptionalString = string | undefined;

export interface ForgejoConfiguration {
  readonly url: OptionalString;
  readonly repo: OptionalString;
  readonly user: OptionalString;
  readonly authorizedApprover: OptionalString;
  readonly gatekeeperUser: OptionalString;
  readonly home: OptionalString;
  readonly token: OptionalString;
  readonly tokenFile: OptionalString;
  /** Test switch: report the provider as unreachable without probing it. */
  readonly unavailableForTests: boolean;
  /** True under the node test runner, where a missing Forgejo home must not leak the developer's. */
  readonly nodeTestContext: boolean;
}

export interface StorageConfiguration {
  readonly parallixHome: OptionalString;
  readonly localAppData: OptionalString;
  readonly homeDirectory: OptionalString;
  readonly debugSql: OptionalString;
  readonly xdgDataHome: OptionalString;
  readonly xdgConfigHome: OptionalString;
  readonly xdgCacheHome: OptionalString;
}

export interface AgentConfiguration {
  /** Operator opt-in supplies a live credential source only to the OpenCode launch boundary. */
  readonly readDeepInfraKey?: () => OptionalString;
  /** Separate lease-only boundary; operator and mission storage stay unchanged. */
  readonly customAdmissionHome?: string;
  /** Canonical checkout supplying admission policy for shared disposable clients. */
  readonly customAdmissionRepository?: string;
  readonly override: OptionalString;
  readonly watchdogEnabled: boolean;
  readonly noOutputInitialMs: number | null;
  readonly noOutputIntervalMs: number | null;
  readonly draftNoOutputInitialMs: number | null;
  readonly draftNoOutputIntervalMs: number | null;
  readonly reviewNoOutputMaxMs: number | null;
  readonly opencodeBin: OptionalString;
  readonly piBin: OptionalString;
  readonly piLoopGuardDisabled: boolean;
  readonly nvmBin: OptionalString;
  readonly graphifyBin: OptionalString;
  readonly codexHome: OptionalString;
  /** Per-process Codex CLI override; unset keeps the operator/default effort. */
  readonly codexReasoningEffort: OptionalString;
  readonly searchPath: string;
  readonly cliCommand: OptionalString;
  readonly keepTempArtifacts: boolean;
  readonly bubblewrapDisabled: boolean;
  readonly claudeRawStream: boolean;
  readonly opencodeRawStream: boolean;
}

export interface TerminalConfiguration {
  readonly hostEnvironment: Readonly<Record<string, string | undefined>>;
  readonly missionTerminal: OptionalString;
  readonly missionSocket: OptionalString;
  /** Set inside a hosted operation whose supervisor already records its output (TASK-2749). */
  readonly operationCapture: OptionalString;
  readonly tmux: OptionalString;
  readonly stateDir: OptionalString;
  readonly transcriptDir?: OptionalString;
  readonly runtimeDir: OptionalString;
  readonly xdgDataHome: OptionalString;
}

export interface DecisionConfiguration {
  readonly provider: OptionalString;
  readonly baseUrl: OptionalString;
  readonly apiKeys: Readonly<Record<'TYPESAFE_API_KEY' | 'OPENROUTER_API_KEY' | 'AI_GATEWAY_API_KEY', OptionalString>>;
  readonly timeoutMs: OptionalString;
  readonly model: OptionalString;
  readonly reviewMode: OptionalString;
}

export interface RuntimeConfiguration {
  readonly gitAdmissionMarkers?: Readonly<Record<string, string>>;
  readonly gateOwner?: string;
  readonly workflowOperation?: string;
  readonly workflowGeneration?: number | null;
  /** Set by every agent launch, with or without a workflow operation. */
  readonly agentLaunch?: boolean;
  /** Enclosing supervised process-tree boundary, resolved once by composition. */
  readonly resourceBoundary?: string;
  /** A non-interactive shell may read the execution environment before the gate starts. */
  readonly verificationShellStartup?: boolean;
  readonly gitIdentity: { readonly authorName: string; readonly authorEmail: string; readonly committerName: string; readonly committerEmail: string };
  readonly ci: boolean;
  readonly noTui: boolean;
  readonly debug: boolean;
  readonly noColor: OptionalString;
  readonly forceColor: OptionalString;
  readonly term: OptionalString;
  readonly credentialRedactor: OptionalString;
  readonly verifyArea: OptionalString;
  readonly gitDirectoryOverride?: boolean;
  readonly primaryWorktree: OptionalString;
  readonly missionYearOverride: OptionalString;
  readonly tmpDir: OptionalString;
  readonly reviewPollIntervalMs: number | null;
  readonly reviewPollTimeoutMs: number | null;
}

export interface SetupConfiguration {
  readonly nonInteractive: OptionalString;
  readonly productName: OptionalString;
  readonly reviewProvider: OptionalString;
  readonly ownerLogin: OptionalString;
  readonly forgejoUrl: OptionalString;
  readonly forgejoRepo: OptionalString;
  readonly agentUsers: OptionalString;
  readonly ownerPassword: OptionalString;
  readonly agentPassword: OptionalString;
  readonly reviewRemote: OptionalString;
}

export interface ParallixConfiguration {
  readonly forgejo: ForgejoConfiguration;
  readonly storage: StorageConfiguration;
  readonly agents: AgentConfiguration;
  readonly terminal: TerminalConfiguration;
  readonly decision: DecisionConfiguration;
  readonly runtime: RuntimeConfiguration;
  readonly setup: SetupConfiguration;
  /** Opaque host environment for child processes; never interpret keys from it. */
  readonly forwardedEnvironment: Readonly<Record<string, string | undefined>>;
}


/** Pure defaults for explicitly unconfigured callers; production composition supplies resolved configuration. */
export const DEFAULT_CONFIGURATION: ParallixConfiguration = {
  forgejo: {
    url: undefined,
    repo: undefined,
    user: undefined,
    authorizedApprover: undefined,
    gatekeeperUser: undefined,
    home: undefined,
    token: undefined,
    tokenFile: undefined,
    unavailableForTests: false,
    nodeTestContext: false
  },
  storage: {
    parallixHome: undefined,
    localAppData: undefined,
    homeDirectory: undefined,
    debugSql: undefined,
    xdgDataHome: undefined,
    xdgConfigHome: undefined,
    xdgCacheHome: undefined
  },
  agents: {
    override: undefined,
    watchdogEnabled: true,
    noOutputInitialMs: null,
    noOutputIntervalMs: null,
    draftNoOutputInitialMs: null,
    draftNoOutputIntervalMs: null,
    reviewNoOutputMaxMs: null,
    opencodeBin: undefined,
    piBin: undefined,
    piLoopGuardDisabled: false,
    nvmBin: undefined,
    graphifyBin: undefined,
    codexHome: undefined,
    codexReasoningEffort: undefined,
    searchPath: '',
    cliCommand: undefined,
    keepTempArtifacts: false,
    bubblewrapDisabled: false,
    claudeRawStream: false,
    opencodeRawStream: false
  },
  terminal: {
    hostEnvironment: {
      PATH: undefined,
      HOME: undefined,
      TERM: undefined,
      SHELL: undefined,
      LANG: undefined,
      USER: undefined,
      LOGNAME: undefined,
      PARALLIX_HOME: undefined,
      XDG_CONFIG_HOME: undefined,
      XDG_STATE_HOME: undefined,
      XDG_DATA_HOME: undefined
    },
    missionTerminal: undefined,
    missionSocket: undefined,
    operationCapture: undefined,
    tmux: undefined,
    stateDir: undefined,
    runtimeDir: undefined,
    xdgDataHome: undefined
  },
  decision: {
    provider: undefined,
    baseUrl: undefined,
    apiKeys: {
      TYPESAFE_API_KEY: undefined,
      OPENROUTER_API_KEY: undefined,
      AI_GATEWAY_API_KEY: undefined
    },
    timeoutMs: undefined,
    model: undefined,
    reviewMode: undefined
  },
  runtime: {
    gitIdentity: {
      authorName: 'Workflow Setup',
      authorEmail: 'workflow@example.invalid',
      committerName: 'Workflow Setup',
      committerEmail: 'workflow@example.invalid'
    },
    ci: false,
    noTui: false,
    debug: false,
    noColor: undefined,
    forceColor: undefined,
    term: undefined,
    credentialRedactor: undefined,
    verifyArea: undefined,
    primaryWorktree: undefined,
    missionYearOverride: undefined,
    tmpDir: undefined,
    reviewPollIntervalMs: null,
    reviewPollTimeoutMs: null
  },
  setup: {
    nonInteractive: undefined,
    productName: undefined,
    reviewProvider: undefined,
    ownerLogin: undefined,
    forgejoUrl: undefined,
    forgejoRepo: undefined,
    agentUsers: undefined,
    ownerPassword: undefined,
    agentPassword: undefined,
    reviewRemote: undefined
  },
  forwardedEnvironment: {}
};

/** Repository prompt policy resolved by the existing workflow configuration adapter. */
export interface PromptConfiguration {
  readonly overridePath: string | null;
  readonly reviewOverridePath: string | null;
  readonly contextCompaction: boolean;
}
