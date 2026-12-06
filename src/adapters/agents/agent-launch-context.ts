import type { AgentProcessResult, AgentInvocation, AgentLauncher } from "./agent-process-types.js";
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { detectLimitHit } from "../../application/services/agent-limit.js";
import { resolveAgentModel } from "../config/product-config.js";
import type { selectAgent, assertAgentSupported, resolveNoOutputWatchdogConfig } from "./launcher-selection.js";
import { type BlockContext } from "./agent-block-selection.js";
import { resolveSandboxProfile } from "../process/bubblewrap.js";
import type { SessionMarkerPort } from "../../application/domain-ports.js";
import type { SessionLaunchPolicy, SessionRole, SessionRouteKey } from "../../domain/session.js";
import type { AgentBlockRoute, AgentRoute } from '../../domain/agents.js';
import type { CustomCapacityReservation } from "./custom-capacity.js";


export interface LaunchResultLike {
  failureReason?: unknown;
  stdout?: string;
  stderr?: string;
  status?: number | null;
  signal?: string | null;
  error?: unknown;
}


export type AgentLog = (text: string) => unknown;

export type AgentBlockWriter = (agent: string, until: string, options?: { reason?: string; route?: AgentBlockRoute }) => { reason?: string | null } | Promise<{ reason?: string | null }>;

export type AgentFailureDetails = Pick<AgentProcessResult, 'status' | 'signal' | 'stdout' | 'stderr'> & { exitInfo?: string };


export interface StartAgentOptions {
  configuration?: ParallixConfiguration;
  prompt: string | ((agent: string) => string | Promise<string>);
  worktree?: string;
  agent?: string;
  agentRoute?: AgentRoute;
  /** Review recovery context to retain even when normal selection chooses another route. */
  retainedMappedPrimary?: AgentRoute;
  env?: {[key: string]: string};
  exclude?: string[] | Set<string>;
  /** Skip the last-resort draw from excluded families when separation is required. */
  allowExcludedFallback?: boolean;
  onLimitHit?: (event: { agent: string; until: string; source?: string }) => unknown;
  launchAdmission?: import('../../application/ports/repair-agent-launch.js').AgentLaunchAdmission;
  launchHistory?: Pick<import('../../application/ports/operation-history.js').OperationalHistoryRepository, 'append'>;
  onLaunch?: (event: { agent: string; model: string | null; invocation: AgentInvocation | null | undefined; startedAtMs: number; runId?: string | null }) => unknown | Promise<unknown>;
  /**
   * A persisted workflow decision can finish an agent's assignment before the
   * provider process returns (for example, a reviewer that has submitted its
   * verdict but stalls while composing a final chat response). The workflow
   * owner supplies the authoritative probe; the launcher only supervises the
   * child and reports that completion without starting a fallback agent.
   */
  authoritativeCompletion?: () => boolean | Promise<boolean>;
  slug?: string | null;
  role?: string | null;
  detectLimitHitFn?: typeof detectLimitHit;
  updateAgentBlockFn?: AgentBlockWriter;
  selectAgentFn?: typeof selectAgent;
  resolveAgentModelFn?: typeof resolveAgentModel;
  isAgentBlockedFn?: (agent: string, route?: AgentBlockRoute) => boolean | Promise<boolean>;
  readAgentBlockSnapshot?: () => Promise<(_agent: string, _route?: AgentBlockRoute) => boolean>;
  /** Checked application port for session markers (architecture migration cutover). */
  sessionMarkerPort?: SessionMarkerPort;
  /** Whether this launch may resume its normal session or requires fresh context. */
  sessionPolicy?: SessionLaunchPolicy;
  log?: AgentLog;
  noOutputWatchdog?: {initialDelayMs?: number, intervalMs?: number, maxNoOutputMs?: number} | boolean;
  /** Detach concurrent non-interactive work from the controller's stdin. */
  stdinPolicy?: 'inherit' | 'ignore';
  launchAgentFn?: AgentLauncher;
  assertAgentSupportedFn?: typeof assertAgentSupported;
  /**
   * Board fire-and-forget dispatch: unref the launched child (and its pipes)
   * so the board process can exit on q/Ctrl+C while the action runs on.
   * CLI callers leave this unset and keep the child ref'd until it exits.
   */
  unrefChild?: boolean;
  /**
   * Keep the pinned agent out of ordinary rerouting. A configured route
   * mapping can still substitute a target for an actively blocked primary on
   * implementation steps.
   */
  pinnedAgent?: boolean;
  /**
   * Attempt the explicit `agent` first, then retain the normal bounded fallback
   * path. Review uses this contract; it never grants mutating ownership.
   */
  preferredAgent?: boolean;
  /**
   * Task-2513 explicit consent: allow a mutating launch to run unsandboxed when
   * Bubblewrap is unavailable and the family exposes no native sandbox. Explicit
   * by contract — defaults false, never implied by a fallback or default setting.
   */
  allowUnsandboxedMutation?: boolean;
  /** Runtime-block context (exclude set, all-blocked flag, eligible/blocked sets); one provider keeps wiring minimal. */
  runtimeBlockContextFn?: (_step: string, _tried: ReadonlySet<string>) => Promise<BlockContext>;
}


export type StartAgentLoopDeps = {
  configuration: ParallixConfiguration;
  step: string;
  opts: StartAgentOptions;
  exclude: string[] | Set<string>;
  pinnedAgent: boolean;
  agentOverride: string | undefined;
  log: AgentLog;
  selectAgentFn: typeof selectAgent;
  isAgentBlockedFn: NonNullable<StartAgentOptions['isAgentBlockedFn']>;
  readAgentBlockSnapshot?: StartAgentOptions['readAgentBlockSnapshot'];
  assertAgentSupportedFn: typeof assertAgentSupported;
  resolveAgentModelFn: typeof resolveAgentModel;
  detectLimitHitFn: typeof detectLimitHit;
  updateAgentBlockFn: AgentBlockWriter;
  launchAgentFn: AgentLauncher | null;
  onLaunch: StartAgentOptions['onLaunch'];
  authoritativeCompletion?: StartAgentOptions['authoritativeCompletion'];
  launchAdmission?: StartAgentOptions['launchAdmission'];
  launchHistory?: () => Promise<NonNullable<StartAgentOptions['launchHistory']>>;
  onLimitHit: StartAgentOptions['onLimitHit'];
  sessionMarkerPort: SessionMarkerPort | undefined;
  worktree: string | undefined;
  slug: string | null;
  role: string | null;
  env: Record<string, string>;
  noOutputWatchdog: { initialDelayMs?: number; intervalMs?: number; maxNoOutputMs?: number } | boolean;
  stdinPolicy: 'inherit' | 'ignore';
  unrefChild: boolean;
  allowUnsandboxedMutation: boolean;
  refuseFallbackWhenPinned: (_detail: string, _reason?: import('../../domain/failure-reason.js').FailureReason,
    _terminationSignal?: string | null) => void;
  runtimeBlockContext: (_step: string, _tried: ReadonlySet<string>) => Promise<BlockContext>;
};


/** Mutable state walked by the one launch loop: selection, tried/launched sets, per-agent failures. */
export type StartAgentLoopState = {
  chosen: string | undefined;
  tried: Set<string>;
  attemptedRoutes: Set<string>;
  rejectedMappedTargets: Set<string>;
  launched: Set<string>;
  blocked: Set<string>;
  agentErrors: Map<string, AgentFailureDetails>;
  lastLaunchSignal?: string | null;
  iteration: number;
};


export type PreparedLaunch = {
  readonly mappedRoutes?: import('../../application/run-launch-history.js').RunLaunch['mappedRoutes'];
  readonly readDeepInfraKey?: () => string | undefined;
  readonly admitSpawn?: () => Promise<boolean>;
  readonly dispatchObserver?: import('../process/spawn-tee.js').SpawnTeeOptions['dispatchObserver'];
  readonly recheckRouteFallback?: () => Promise<boolean>;
  launcher: AgentLauncher;
  /** The runner the launcher actually implements; `chosen` can be a configured alias such as `custom`. */
  runner: string | null;
  agentEnv: NodeJS.ProcessEnv;
  resume: boolean;
  sessionId: string | null;
  launchSessionMarkerPort: SessionMarkerPort | undefined;
  sessionRole: SessionRole | null;
  sessionRouteKey: SessionRouteKey | undefined;
  actualPrompt: string;
  model: string | null;
  configuredProvider?: string;
  blockRoute?: AgentBlockRoute;
  watchdogConfig: ReturnType<typeof resolveNoOutputWatchdogConfig>;
  customReservation: CustomCapacityReservation | null;
  effectiveProfile: ReturnType<typeof resolveSandboxProfile> | null;
  nativeSandbox: boolean;
};


export type LaunchVerdict = { kind: 'continue' } | { kind: 'return'; invocation: AgentInvocation | null | undefined; result: AgentProcessResult };


/** Thrown when `pinnedAgent` is set and the pinned family cannot run the step. */
export class PinnedAgentUnavailableError extends Error {
  code = 'PINNED_AGENT_UNAVAILABLE';
  agent: string;
  detail: string;
  constructor(agent: string, detail: string, readonly failureReason?: import('../../domain/failure-reason.js').FailureReason,
    readonly terminationSignal?: string | null) {
    super(`Pinned agent "${agent}" cannot run this step: ${detail}`);
    this.name = 'PinnedAgentUnavailableError';
    this.agent = agent;
    this.detail = detail;
  }
}
