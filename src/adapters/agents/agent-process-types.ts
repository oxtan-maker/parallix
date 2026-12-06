import type { ProviderResourceObservation } from '../../application/run-history-types.js';
import type { spawnAndTee } from '../process/spawn-tee.js';

/** Process output plus metadata attached by the provider launchers. */
export type AgentProcessResult = Partial<Awaited<ReturnType<typeof spawnAndTee>>> & {
  /** Durable per-launch identity minted by the run session. */
  runId?: string;
  failureReason?: unknown;
  stopReason?: string;
  sessionId?: string | null;
  /** Adapter-native telemetry retained only until it is normalized. */
  telemetry?: Record<string, unknown> | null;
  /** Named per-run owner consumed by history and measurement writers. */
  providerResources?: ProviderResourceObservation | null;
  model?: string | null;
  provider?: string | null;
  transientRetries?: number;
  telemetryFresh?: boolean;
  /** The workflow's persisted outcome completed the assignment before provider exit. */
  completedAuthoritatively?: boolean;
  /** Observed process terminal outcome when workflow status has a separate authority. */
  providerExit?: { status: number | null; signal: string | null };
  _jsonFallback?: boolean;
};

/** Injectable process boundary; test doubles may omit unused output fields. */
export type AgentProcessSpawn = (...args: Parameters<typeof spawnAndTee>) => Promise<AgentProcessResult>;

export type AgentInvocation = {
  command: string; args: string[]; options?: { cwd?: string; env?: NodeJS.ProcessEnv; [key: string]: unknown }; childPid?: number;
};

export type AgentLauncherInput = {
  readDeepInfraKey?: () => string | undefined;
  configuration?: import('../../application/ports/configuration.js').ParallixConfiguration;
  prompt: string; worktree: string; env?: NodeJS.ProcessEnv; resume?: boolean;
  sessionId?: string | null; model?: string | null; replicaModels?: readonly string[]; sandbox?: boolean;
  slug?: import('../../domain/mission.js').MissionId | null;
  role?: import('../../domain/session.js').SessionRole | null;
  sessionMarkerPort?: import('../../application/domain-ports.js').SessionMarkerPort;
  teeOptions?: import('../process/spawn-tee.js').SpawnTeeOptions;
};

export type AgentLauncherResult = {
  invocation?: AgentInvocation | null;
  /** Preserve a completed process result when a follow-up invocation rejects. */
  lastInvocationResult?: () => AgentProcessResult | undefined;
} & (
  | { resultPromise: Promise<AgentProcessResult>; result?: AgentProcessResult }
  | { result: AgentProcessResult; resultPromise?: never }
);

export type AgentLauncher = (options: AgentLauncherInput) => AgentLauncherResult;
