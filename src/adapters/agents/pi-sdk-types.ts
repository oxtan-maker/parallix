import type { ExtensionFactory, LoadExtensionsResult } from '@earendil-works/pi-coding-agent';

/** Adapter view of the supported Pi SDK generations. Handles stay SDK-owned. */
export type PiModel = { id: string; provider?: string };
export type PiStats = {
  assistantMessages?: number; userMessages?: number; toolCalls?: number; toolResults?: number;
  totalMessages?: number; cost?: number;
  tokens?: Record<string, number | undefined>;
};

export type PiStopReason = 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';

export type PiMessage = {
  role?: string; stopReason?: PiStopReason; errorMessage?: string;
  content?: { type?: string; text?: string; thinking?: string }[];
};

export type PiStreamEvent = {
  type: string; message?: PiMessage; messages?: PiMessage[];
  assistantMessageEvent?: { type?: string; delta?: unknown };
  toolName?: string; toolCallId?: string | null; args?: unknown;
  partialResult?: { content?: unknown }; result?: { content?: unknown }; isError?: boolean;
  attempt?: number; maxAttempts?: number; delayMs?: number; errorMessage?: string;
  aborted?: boolean; willRetry?: boolean; success?: boolean; finalError?: string;
};

export interface PiSession {
  autoCompactionEnabled?: boolean;
  sessionId?: string;
  model?: PiModel;
  prompt(prompt: string): Promise<void>;
  /** Best-effort stop of the in-flight turn; older SDK shapes may omit it. */
  abort?(): void | Promise<void>;
  subscribe(listener: (event: PiStreamEvent) => void): () => void;
  dispose?(): void;
  getSessionStats?(): PiStats;
  getLastAssistantText?(): string | undefined;
  getActiveToolNames?(): string[];
}

export interface PiModelRegistry {
  find(provider: string, model: string): PiModel | undefined;
  getAll(): PiModel[];
  refresh?(): Promise<unknown> | unknown;
}

export type PiModelRegistryConstructor = {
  new(runtime: unknown): PiModelRegistry;
  create?: (authStorage: unknown) => PiModelRegistry;
};

interface PiResourceLoader {
  reload(): Promise<void>;
  getExtensions(): Pick<LoadExtensionsResult, 'extensions' | 'errors'>;
}

export interface PiModelRuntime {
  getPhysicalModel?(_provider: string, _id: string): PiModel | undefined;
}

export type PiSessionOptions = {
  cwd: string;
  sessionManager: unknown;
  authStorage?: unknown;
  modelRegistry?: PiModelRegistry;
  modelRuntime?: PiModelRuntime;
  settingsManager?: unknown;
  resourceLoader?: PiResourceLoader;
  model?: PiModel;
};

export type PiSessionFactory = (options: PiSessionOptions) => Promise<{ session: PiSession; modelFallbackMessage?: string }>;

/** Oldest SDK whose sessions compact before a tool result can exhaust the reply budget. */
export const PI_SDK_MINIMUM = [1, 10, 0] as const;
export const PI_SDK_RANGE = '^1.10.0';

/** Refuse an SDK the adapter cannot run correctly before any session opens. */
export function assertSupportedPiSdk(loaded: string | null): string {
  // A caret range admits stable releases only; build metadata is harmless,
  // but a prerelease suffix must not pass as the declared stable SDK.
  const parts = loaded?.match(/^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/)?.slice(1).map(Number);
  const supported = parts !== undefined && parts[0] === PI_SDK_MINIMUM[0]
    && (parts[1] > PI_SDK_MINIMUM[1] || parts[1] === PI_SDK_MINIMUM[1] && parts[2] >= PI_SDK_MINIMUM[2]);
  if (loaded !== null && supported) { return loaded; }
  throw new Error(`Pi SDK ${loaded ?? '(unknown version)'} is not supported; px needs @earendil-works/pi-coding-agent ${PI_SDK_RANGE}. `
    + 'Upgrade the package that provides it, for example: npm install -g @earendil-works/pi-coding-agent@latest');
}

export interface PiSdk {
  createAgentSession: PiSessionFactory;
  SessionManager: {
    list(worktree: string): Promise<{ id: string; path: string }[]>;
    open(path: string, directory: undefined, worktree: string): unknown;
    create(worktree: string): unknown;
    continueRecent(worktree: string): unknown;
  };
  AuthStorage?: { create?: () => unknown };
  ModelRegistry?: PiModelRegistryConstructor | { create: (authStorage: unknown) => PiModelRegistry };
  ModelRuntime?: { create?: () => Promise<PiModelRuntime> };
  getAgentDir?: () => string;
  SettingsManager?: { create(_cwd: string, _agentDir: string): unknown };
  DefaultResourceLoader?: new (_options: {
    cwd: string;
    agentDir: string;
    settingsManager: unknown;
    noExtensions: boolean;
    extensionFactories?: { name: string; factory: ExtensionFactory; hidden: boolean }[];
    extensionsOverride?: (_loaded: { extensions: { path: string }[] }) => { extensions: { path: string }[] };
  }) => PiResourceLoader;
}
