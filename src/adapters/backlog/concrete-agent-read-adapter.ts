import type { AgentAvailability, AgentBlock, AgentFamily } from '../../domain/agents.js';
import { agentFamily } from '../../domain/agents.js';
import { AgentBlockService, agentBlockOf } from '../../application/services/agent-block-service.js';
import type { AgentReadAdapter, RunningAgentSession } from '../../application/projections/board-readers.js';
import type { SessionMarkerRepository } from '../../application/ports/mission-store.js';
import { detectRunningMissionSessions, type RunningMissionSession } from '../agents/running-sessions.js';
import type { AgentBlocklistRepository } from '../../application/ports/agent-blocklist.js';
import type { LauncherProbeResult } from '../agents/launcher-availability.js';
import type { MissionId } from '../../domain/mission.js';
import {
  ACTIVITY_OBSERVATION_TTL_MS,
  isWorkInProgress,
  projectExecutionActivity,
  type ProcessLivenessProbe,
} from '../../domain/execution-activity.js';
import type { ExecutionActivityReadPort } from '../../application/ports/execution-activity.js';
import { getTaskAssignee, resolveTaskFile } from './backlog.js';
import { readAgentConfig, type AgentConfig } from '../agents/agent-config.js';
import { resolveAgentBlockAuthority } from '../agents/agent-block-authority.js';
import { DEFAULT_CONFIGURATION, type ParallixConfiguration } from '../../application/ports/configuration.js';
import { resolveConfiguredAgentRoute } from '../agents/launcher-selection.js';

// ---------------------------------------------------------------------------
// Parse-primitive types
// ---------------------------------------------------------------------------

type GetTaskAssigneeFn = (_taskFilePath: string) => string | null;
type ResolveTaskFileFn = (_slug: string, _rootDir?: string) => { ok: boolean; taskFile?: string; matches: string[]; reason?: string };

// ---------------------------------------------------------------------------
// Defaults — static imports (no circular deps)
// ---------------------------------------------------------------------------

function defaultResolveTaskFile(): ResolveTaskFileFn {
  return resolveTaskFile as ResolveTaskFileFn;
}

function defaultGetTaskAssignee(): GetTaskAssigneeFn {
  return getTaskAssignee as GetTaskAssigneeFn;
}

/** An agent family from untrusted text, or null when it is not one. */
function parseAgentFamily(value: string | null): AgentFamily | null {
  if (value === null) { return null; }
  try {
    return agentFamily(value);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Concrete AgentReadAdapter
// ---------------------------------------------------------------------------

export interface ConcreteAgentReadAdapterOptions {
  readonly rootDir: string;
  readonly configuration?: ParallixConfiguration;
  /** SQLite blocklist repository (architecture migration snapshot). */
  readonly blocklistRepo: AgentBlocklistRepository;
  /** Known agent families to report availability for. */
  readonly knownAgentFamilies: readonly AgentFamily[];
  /** Effective config, including local block overrides. */
  readonly readAgentConfig?: () => AgentConfig | null;
  /**
   * Launcher availability probe (per agent). Production passes a cached probe
   * (`createLauncherProbe`); tests may pass a stub. When omitted the adapter
   * reports launcher state as unknown-but-present, which is only safe in tests
   * — a board that never probes claims families are available when their CLI
   * is not installed.
   */
  readonly launcherAvailable?: (_family: AgentFamily) => LauncherProbeResult;
  /** Resolve task file for a mission slug. */
  readonly resolveTaskFile?: ResolveTaskFileFn;
  /** Read assignee from a task file. */
  readonly getTaskAssignee?: GetTaskAssigneeFn;
  /**
   * Session markers, used only to attribute a running mission to the family
   * that launched it. Omitted (or absent rows) means the running session
   * cannot be attributed, which is reported as unknown rather than as zero.
   */
  readonly sessionMarkers?: SessionMarkerRepository | null;
  /** Reconciled execution activity projection, which names the family running a mission. */
  readonly currentWork?: ExecutionActivityReadPort | null;
  /** Bounded liveness evidence used while reconciling current-work. */
  readonly isProcessAlive?: ProcessLivenessProbe;
  /** Running-session detection seam; defaults to the live process scan. */
  readonly detectRunningSessions?: () => readonly RunningMissionSession[] | null | Promise<readonly RunningMissionSession[] | null>;
}

/**
 * Concrete `AgentReadAdapter` that reads agent availability and timed-block
 * countdown from the architecture migration operator-local SQLite snapshot (blocklist
 * repository), not by re-reading files ad hoc.
 */
export class ConcreteAgentReadAdapter implements AgentReadAdapter {
  private readonly rootDir: string;
  private readonly configuration: ParallixConfiguration;
  private readonly blocklistRepo: AgentBlocklistRepository;
  private readonly knownAgentFamilies: readonly AgentFamily[];
  private readonly readAgentConfig: () => AgentConfig | null;
  private readonly launcherAvailable: (_family: AgentFamily) => LauncherProbeResult;
  private readonly resolveTaskFile: ResolveTaskFileFn;
  private readonly getTaskAssignee: GetTaskAssigneeFn;
  private readonly sessionMarkers: SessionMarkerRepository | null;
  private readonly currentWork: ExecutionActivityReadPort | null;
  private readonly isProcessAlive: ProcessLivenessProbe | undefined;
  private readonly detectRunningSessions: () => readonly RunningMissionSession[] | null | Promise<readonly RunningMissionSession[] | null>;

  constructor(options: ConcreteAgentReadAdapterOptions) {
    this.rootDir = options.rootDir;
    this.configuration = options.configuration ?? DEFAULT_CONFIGURATION;
    this.blocklistRepo = options.blocklistRepo;
    this.knownAgentFamilies = options.knownAgentFamilies;
    this.readAgentConfig = options.readAgentConfig ?? (() => readAgentConfig(undefined, { configuration: this.configuration }));
    this.launcherAvailable = options.launcherAvailable ?? (() => ({ available: true, detail: null }));
    this.resolveTaskFile = options.resolveTaskFile ?? defaultResolveTaskFile();
    this.getTaskAssignee = options.getTaskAssignee ?? defaultGetTaskAssignee();
    this.sessionMarkers = options.sessionMarkers ?? null;
    this.currentWork = options.currentWork ?? null;
    this.isProcessAlive = options.isProcessAlive;
    this.detectRunningSessions = options.detectRunningSessions
      ?? (() => detectRunningMissionSessions({ rootDir: options.rootDir }));
  }

  // -----------------------------------------------------------------------
  // AgentReadAdapter port
  // -----------------------------------------------------------------------

  async loadAgentAvailability(): Promise<readonly AgentAvailability[]> {
    const nowMs = Date.now();
    const blocks = new AgentBlockService(this.blocklistRepo);
    const states = await blocks.queryAll(this.knownAgentFamilies, nowMs, { includeExact: true });
    const familyStates = new Map(states.filter(state => !state.route).map(state => [state.agent, state]));
    const routeStates = states.filter(state => state.route);
    const config = this.readAgentConfig();
    return this.knownAgentFamilies.map((family): AgentAvailability => {
      const familyRoutes = routeStates.filter(state => state.agent === family);
      const localRoutes = Array.isArray(config?.routeBlocklist) && config.routeBlocklist.some(entry => entry?.agent === family);
      const route = familyRoutes.length || localRoutes
        ? resolveConfiguredAgentRoute(family, this.rootDir, this.configuration).blockRoute : undefined;
      const routeState = route && familyRoutes.findLast(state =>
        state.route?.model === route.model && state.route.provider === route.provider);
      const state = resolveAgentBlockAuthority(family, familyStates.get(family)!, config, nowMs, routeState, route);
      const block: AgentBlock = agentBlockOf(state);
      const launcher = this.launcherAvailable(family);
      return {
        family,
        launcherAvailable: launcher.available,
        launcherDetail: launcher.detail,
        block,
        ...(state.route ? { blockRoute: state.route } : {}),
        ...(state.runtimeBlocked ? { runtimeBlocked: true } : {}),
      };
    });
  }

  /**
   * Missions with a live agent-launching `px` process, attributed to the family
   * running them.
   *
   * Attribution uses only evidence about *this* process:
   *
   *  1. reconciled current work for the mission, when it names a family;
   *  2. a session marker for that (mission, role) written after the process
   *     started — proof that this run launched that family. A marker older
   *     than the process describes a previous run and is ignored, because the
   *     launcher writes the marker after a launch exits, so the stored family
   *     lags by one launch and can name a family that already fell back;
   *  3. otherwise the family pinned on the command line
   *     (`--agent`/`--implementer`/`--reviewer`), which is what a fresh
   *     `px draft <slug> --agent <family>` has before any marker exists.
   *
   * Exception: when the reconciled current-work fact names no agent (the
   * intentional `null`-agent code-run bracket of a running review), the
   * session is attributed to the mission assignee family so it counts instead
   * of vanishing into the unattributed bucket. The assignee is used only in
   * that null-agent bracket, never as a general fallback: it says who owns the
   * mission, not who is running.
   *
   * Returns `null` when liveness cannot be determined, so the board renders
   * unknown rather than a fabricated zero.
   */
  async loadRunningSessions(): Promise<readonly RunningAgentSession[] | null> {
    const running = await this.detectRunningSessions();
    if (running === null) { return null; }
    if (running.length === 0) { return []; }

    const currentWork = this.currentWork
      ? projectExecutionActivity(await this.currentWork.loadCurrentWork(), {
        nowMs: Date.now(),
        ttlMs: ACTIVITY_OBSERVATION_TTL_MS,
        isProcessAlive: this.isProcessAlive,
      })
      : new Map<Parameters<ReturnType<typeof projectExecutionActivity>['get']>[0], NonNullable<ReturnType<ReturnType<typeof projectExecutionActivity>['get']>>>();
    const markers = this.sessionMarkers ? await this.sessionMarkers.findAll() : [];
    const byMissionRole = new Map(markers.map((marker) => [`${marker.missionId}:${marker.role}`, marker]));
    return Promise.all(running.map(async (session) => {
      const marker = session.role === null
        ? undefined
        : byMissionRole.get(`${session.missionId}:${session.role}`);
      const launchedInThisProcess = marker !== undefined
        && Date.parse(marker.lastLaunched) >= session.startedAtMs;
      const work = currentWork.get(session.missionId)?.currentWork;
      const fromWork = isWorkInProgress(work) ? parseAgentFamily(work.agent) : null;
      // The `null`-agent code-run bracket belongs to a running `px review`
      // (`session.role === null`, the ambiguous review/implementer process).
      // A `px draft`/`px active`/`px execute` session has a concrete role and
      // must not fall back to the assignee — its null-agent fact stays
      // unattributed through the general path below rather than fabricating
      // an attribution outside the review-only exception.
      if (fromWork === null && isWorkInProgress(work) && session.role === null) {
        // The reconciled current-work fact exists but names no agent — the
        // intentional `null`-agent code-run bracket of a running review.
        // Attribute the running session to the mission assignee family so it
        // counts instead of vanishing into the unattributed bucket. The
        // assignee says who owns the mission, not who is running, so this
        // fallback is deliberately scoped to the review null-agent bracket only.
        const assignee = await this.loadAssignedAgent(session.missionId);
        if (assignee !== null) {
          return { missionId: session.missionId, family: assignee };
        }
      }
      return {
        missionId: session.missionId,
        family: fromWork
          ?? (launchedInThisProcess ? marker.agent : null)
          ?? parseAgentFamily(session.pinnedAgent),
      };
    }));
  }

  async loadAssignedAgent(_missionId: MissionId): Promise<AgentFamily | null> {
    const result = this.resolveTaskFile(_missionId, this.rootDir);
    if (!result.ok || !result.taskFile) {
      return null;
    }

    const rawAssignee = this.getTaskAssignee(result.taskFile);
    if (!rawAssignee) {
      return null;
    }

    try {
      return agentFamily(rawAssignee);
    } catch {
      return null;
    }
  }

  // -----------------------------------------------------------------------
  // Internal helpers
  // -----------------------------------------------------------------------

}
