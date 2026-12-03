/**
 * Fact formatting for the browser board: display of contract values only.
 * Nothing here derives a new fact, and no branch turns an unknown into a
 * success — an omitted, null and observed-zero value each print as itself.
 */
import type {
  WebAgentBlockTarget,
  WebAgentAvailability,
  WebDurationMs,
  WebMissionCard,
} from '../../src/interfaces/web/transport.js';
import type { AnalyticsState } from './board-data.js';
import { C } from './palette.js';

export function agentBlockLabel({ family, route }: WebAgentBlockTarget): string {
  return route ? `${family} (${route.provider}/${route.model})` : `${family} (family-wide)`;
}

/** `finite` renders as its remaining span; `indefinite` never collapses to a number. */
export function durationText(duration: WebDurationMs): string {
  if (duration.kind === 'indefinite') {
    return 'indefinite';
  }
  let seconds = Math.max(0, Math.round(duration.ms / 1000));
  const units = [[365 * 24 * 60 * 60, 'y'], [30 * 24 * 60 * 60, 'mo'], [7 * 24 * 60 * 60, 'w'], [24 * 60 * 60, 'd'], [60 * 60, 'h'], [60, 'm'], [1, 's']] as const;
  const first = units.findIndex(([size]) => seconds >= size);
  if (first < 0) { return '0s'; }
  const [size, label] = units[first];
  const major = Math.floor(seconds / size);
  seconds %= size;
  const next = units[first + 1];
  return `${major}${label}${next && seconds >= next[0] ? ` ${Math.floor(seconds / next[0])}${next[1]}` : ''}`;
}

/**
 * The reference's actor line: one sentence about who is acting, taken from
 * the server's own summary rather than composed here.
 */
export function actorLine(card: WebMissionCard): { readonly text: string; readonly color: string } {
  const work = card.activity.work;
  switch (work.kind) {
    case 'working':
      // Liveness is not success: a working mission is not closer to done than a
      // waiting one, so the actor line uses the board's information accent.
      return { text: work.summary, color: work.certainty === 'live' ? C.cyan : C.amber };
    case 'blocked':
      return { text: work.reason, color: C.red };
    case 'idle':
      return { text: 'no work observed', color: C.faint };
  }
}

/** The worker the provider observation names. Nothing else — not an assignment, not a coordinator — names a worker. */
export function executingFamily(card: WebMissionCard): string | null {
  return card.execution?.invocations[0]?.family ?? null;
}

/** Secondary recovery evidence, deliberately never used to infer current work. */
export function coordinatorText(card: WebMissionCard): string {
  const evidence = card.activity.coordinator;
  if (evidence.state === 'live') {
    return `recovery evidence: coordinator live${evidence.family === null ? '' : ` (${evidence.family})`}`;
  }
  return `recovery evidence: coordinator ${evidence.state}`;
}

/** A card's fan follows the shared current-work in-progress definition. */
export function isSpinning(card: WebMissionCard): boolean {
  return card.activity.work.kind === 'working' && card.activity.work.certainty !== 'stale';
}

/**
 * Presentation accent per agent family, transcribed from the reference. Any
 * family the reference did not colour falls back to the neutral tone; the map
 * decides a hue and nothing else.
 */
const FAMILY_ACCENT: Readonly<Record<string, string>> = {
  codex: '#19b48c',
  claude: '#d97757',
  mistral: '#ff7000',
  custom: '#7f97a8',
};

/**
 * Families the reference did not colour still need to be told apart, so their
 * accent is a stable hue derived from the name. It decides a hue and nothing
 * else — no ordering, no eligibility, no fact.
 */
function derivedAccent(family: string): string {
  let hash = 0;
  for (const char of family) {
    hash = (hash * 31 + char.codePointAt(0)!) % 360;
  }
  return `hsl(${hash} 45% 62%)`;
}

export function familyAccent(family: string | null): string {
  if (family === null) { return C.faint; }
  return FAMILY_ACCENT[family] ?? derivedAccent(family);
}

/** Dated provider-observation failures on this mission; null when the last observation had none. */
export function executionDiagnosticText(card: WebMissionCard): string | null {
  const execution = card.execution;
  if (!execution || execution.limitations.length === 0) { return null; }
  return `Provider observation at ${execution.observedAt}: ${execution.limitations.join('; ')}`;
}

/**
 * The agent pill's session text. An omitted `runningSessions` key means no
 * execution reader ran and prints nothing; a number prints the confirmed count.
 */
export function sessionsText(metric: WebAgentAvailability): string {
  const parts: string[] = [];
  if (!metric.available) {
    parts.push(`blocked · ${durationText(metric.blockedFor)}`);
  }
  if (metric.runningSessions !== undefined) { parts.push(String(metric.runningSessions)); }
  return parts.join(' · ');
}

/**
 * The weekly delivery count printed with the freshness the analytics family
 * itself reported (TASK-2854.04). An unobserved, failed or incompatible family
 * prints as unknown; it never collapses to zero and never borrows the current
 * workflow family's freshness.
 */
export function throughputText(state: AnalyticsState): string {
  if (state.kind === 'loading') { return 'missions/wk pending'; }
  if (state.kind !== 'ready') { return 'missions/wk unknown'; }
  const freshness = state.analytics.freshness;
  const value = state.analytics.metrics.weeklyCompletedMissions;
  if (freshness.state === 'unavailable' || value === undefined || value === null) { return 'missions/wk unknown'; }
  return freshness.state === 'fresh' ? `${value} missions/wk` : `${value} missions/wk (stale)`;
}
