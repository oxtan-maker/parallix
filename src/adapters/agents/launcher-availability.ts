import { workflowLauncherStatus, workflowLauncherStatusAsync } from './launcher-selection.js';
import { resolveCustomRunner } from '../config/product-config.js';
import type { AgentFamily } from '../../domain/agents.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';

// ---------------------------------------------------------------------------
// Launcher availability probe for read-only consumers (board / TUI).
//
// `workflowLauncherStatus` shells out (`command -v` plus a `--help` health
// probe) for every family it is asked about. The board rebuilds its projection
// on every refresh, so the raw probe must never be called per render: this
// module wraps it in a small time-to-live cache keyed by launcher.
// ---------------------------------------------------------------------------

/**
 * Default probe cache lifetime. Each miss spawns `command -v` plus a `--help`
 * health probe per family from the board's build path, so the window is wide:
 * installing or removing an agent CLI is rare, a board refresh is not.
 */
export const DEFAULT_LAUNCHER_PROBE_TTL_MS = 300_000;

/** What a probe found for one family. */
export interface LauncherProbeResult {
  readonly available: boolean;
  /** Short operator-facing explanation when unavailable, else null. */
  readonly detail: string | null;
}

export interface LauncherProbeOptions {
  readonly configuration?: ParallixConfiguration;
  /** Repository authority for configured Custom runner resolution. */
  readonly worktree?: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
  /** Injection seam for tests; defaults to the real launcher status probe. */
  readonly probe?: (_family: string) => LauncherStatus;
  readonly probeAsync?: (_family: string) => Promise<LauncherStatus>;
}

type LauncherStatus = { supported: boolean; health?: string; reason?: string; detail?: string };

interface CacheEntry {
  readonly result: LauncherProbeResult;
  readonly observedAtMs: number;
  readonly expiresAtMs: number;
  readonly sequence: number;
}

interface LauncherProbeRead {
  readonly worktree?: string;
  /** Admission samples health independently and updates it for the next projection. */
  readonly fresh?: boolean;
  /** A separate workflow process settled after earlier observations. */
  readonly observedNoEarlierThanMs?: number;
}

export type LauncherProbe = ((_family: AgentFamily, _read?: LauncherProbeRead) => LauncherProbeResult) & {
  readonly readAsync?: (_family: AgentFamily, _read?: LauncherProbeRead) => Promise<LauncherProbeResult>;
};

function describeUnavailable(status: { health?: string; reason?: string }): string {
  if (status.health === 'missing') { return 'launcher missing'; }
  if (status.reason) { return `launcher ${status.health ?? 'probe-failed'}: ${status.reason}`; }
  return `launcher ${status.health ?? 'unavailable'}`;
}

/**
 * Create a cached launcher probe.
 *
 * The returned function reports whether the family's CLI is present and
 * answers its health probe, plus a short reason when it does not. A probe that
 * throws (unknown family, spawn failure) is reported as unavailable rather than
 * propagated — the board must render even on a workstation with no agents
 * installed.
 */
export function createLauncherProbe(options: LauncherProbeOptions = {}): LauncherProbe {
  const ttlMs = options.ttlMs ?? DEFAULT_LAUNCHER_PROBE_TTL_MS;
  const now = options.now ?? Date.now;
  const probe = options.probe ?? ((family: string) => workflowLauncherStatus(family, options.worktree, options.configuration));
  const probeAsync = options.probeAsync ?? (options.probe
    ? async (family: string) => probe(family)
    : (family: string) => workflowLauncherStatusAsync(family, options.worktree, options.configuration));
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, { startedAt: number; result: Promise<LauncherProbeResult> }>();
  let latestSequence = 0;
  const runner = (family: AgentFamily, worktree = options.worktree) => family === 'custom' ? resolveCustomRunner(worktree) : family;
  const cachedResult = (launcher: string, nowMs: number, { fresh, observedNoEarlierThanMs = 0 }: LauncherProbeRead) => {
    const cached = cache.get(launcher);
    return !fresh && cached && cached.expiresAtMs > nowMs && cached.observedAtMs >= observedNoEarlierThanMs ? cached.result : undefined;
  };
  const remember = (launcher: string, observedAtMs: number, sequence: number, result: LauncherProbeResult) => {
    if ((cache.get(launcher)?.sequence ?? 0) < sequence) {
      cache.set(launcher, { result, observedAtMs, expiresAtMs: observedAtMs + ttlMs, sequence });
    }
    return result;
  };
  const statusResult = (status: LauncherStatus): LauncherProbeResult => status.supported
    ? { available: true, detail: null }
    : { available: false, detail: describeUnavailable(status) };
  const failedProbe = (error: unknown): LauncherProbeResult => ({ available: false, detail: `launcher probe failed: ${(error as Error).message}` });

  const read = (family: AgentFamily, request: LauncherProbeRead = {}) => {
    const nowMs = now();
    const sequence = ++latestSequence;
    let launcher: string = family;
    try {
      launcher = runner(family, request.worktree);
      return cachedResult(launcher, nowMs, request) ?? remember(launcher, nowMs, sequence, statusResult(probe(launcher)));
    } catch (error) {
      return remember(launcher, nowMs, sequence, failedProbe(error));
    }
  };
  const readAsync = async (family: AgentFamily, request: LauncherProbeRead = {}) => {
    const startedAt = now();
    const sequence = ++latestSequence;
    let launcher: string = family;
    try {
      launcher = runner(family, request.worktree);
      const cached = cachedResult(launcher, startedAt, request);
      if (cached) { return cached; }
      const running = inFlight.get(launcher);
      if (!request.fresh && running && running.startedAt >= (request.observedNoEarlierThanMs ?? 0)) { return running.result; }
      const result = probeAsync(launcher).then(statusResult, failedProbe).then(outcome => remember(launcher, startedAt, sequence, outcome));
      inFlight.set(launcher, { startedAt, result });
      try { return await result; }
      finally { if (inFlight.get(launcher)?.result === result) { inFlight.delete(launcher); } }
    } catch (error) {
      return remember(launcher, startedAt, sequence, failedProbe(error));
    }
  };
  return Object.assign(read, { readAsync });
}
