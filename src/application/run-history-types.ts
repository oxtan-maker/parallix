/**
 * Agent-run history contract (TASK-2643).
 *
 * One record per agent invocation or coordinator capture: attribution, captured output and
 * its sources and omissions. The store reuses the TASK-2642 recovery
 * evidence contract instead of opening a second Mission store: the same
 * repository-scoped `.workflow/` tree, canonical Mission directory naming, the same
 * byte cap, retention window and record budget, the same opt-in credential
 * redaction, and the same honest error kinds.
 */
import type { AgentFamily } from '../domain/agents.js';
import { isAgentRunId } from '../domain/agent-run.js';
import {
  MAX_RECOVERY_EVIDENCE_BYTES,
  MAX_RECOVERY_EVIDENCE_INCIDENTS,
  RECOVERY_EVIDENCE_RETENTION_MS,
} from './recovery-evidence-types.js';
import type { RecoveryEvidenceErrorKind } from './recovery-evidence-types.js';

export const RUN_HISTORY_VERSION = 1;

/** Retained bytes per stream; output past it is dropped from the middle and reported. */
export const MAX_RUN_STREAM_BYTES = MAX_RECOVERY_EVIDENCE_BYTES;
/** Segment size; overflow drops whole middle segments so kept offsets stay stable. */
export const RUN_SEGMENT_BYTES = 1024 * 1024;
/** Runs kept per Mission before the oldest is retired. */
export const MAX_RUNS_PER_MISSION = MAX_RECOVERY_EVIDENCE_INCIDENTS;
/** Runs older than this are retired on the next capture. */
export const RUN_HISTORY_RETENTION_MS = RECOVERY_EVIDENCE_RETENTION_MS;

/** Largest slice one `show` returns; larger requests are clamped and say so. */
export const MAX_RUN_SHOW_BYTES = 16 * 1024;
/** Largest page one history read returns; pages are line-aligned slices (TASK-2749). */
export const MAX_RUN_PAGE_BYTES = 64 * 1024;
/** Stored bytes one search may scan before it stops and says so (TASK-2749). */
export const MAX_RUN_SEARCH_SCAN_BYTES = 32 * 1024 * 1024;
/** Most hits one `search` returns; more are counted, not returned. */
export const MAX_RUN_SEARCH_HITS = 20;
/** Context bytes returned on each side of a search hit. */
export const RUN_SEARCH_CONTEXT_BYTES = 160;

export type RunStreamName = 'stdout' | 'stderr';
export type RunState = 'running' | 'exited' | 'interrupted';
export type RunTerminalHost = 'pipe' | 'tmux';

export interface ProcessTreeCpuObservation {
  readonly userUs: number;
  readonly systemUs: number;
  readonly provenance: 'bash-time-waited-tree';
  readonly boundary: string;
  readonly parent: string | null;
}

export interface ProviderResourceObservation {
  readonly provenance: 'provider-reported';
  readonly provider: string | null;
  readonly model: string | null;
  readonly values: readonly { readonly name: string; readonly value: number; readonly unit: 'tokens' | 'count' | 'percent' | 'usd' }[];
}

type ProviderResourceValue = ProviderResourceObservation['values'][number];

function reportedValue(record: Record<string, unknown>, name: string, keys: readonly string[], unit: ProviderResourceValue['unit']): ProviderResourceValue[] {
  const value = keys.map(key => record[key]).find(candidate => typeof candidate === 'number');
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? [{ name, value, unit }] : [];
}

function reportedText(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null;
}

/**
 * Normalize provider adapter telemetry into the single per-run resource-fact owner.
 * Already-normalized observations pass through unchanged, so run history and
 * measurement writers can share one value without redeclaring its fields.
 */
export function providerResourceObservation(
  telemetry: unknown,
  fallback: { readonly provider?: string | null; readonly model?: string | null } = {},
): ProviderResourceObservation | null {
  if (telemetry && typeof telemetry === 'object' && (telemetry as { provenance?: unknown }).provenance === 'provider-reported') {
    return telemetry as ProviderResourceObservation;
  }
  const record = telemetry && typeof telemetry === 'object' ? telemetry as Record<string, unknown> : {};
  const provider = reportedText(record.provider) ?? fallback.provider ?? null;
  const model = reportedText(record.model) ?? fallback.model ?? null;
  const values = [
    ...reportedValue(record, 'input', ['inputTokens'], 'tokens'),
    ...reportedValue(record, 'output', ['outputTokens'], 'tokens'),
    ...reportedValue(record, 'cached', ['cachedTokens'], 'tokens'),
    ...reportedValue(record, 'reasoning', ['thoughtsTokens'], 'tokens'),
    ...reportedValue(record, 'context', ['totalTokens'], 'tokens'),
    ...reportedValue(record, 'tool-calls', ['toolCalls'], 'count'),
    ...reportedValue(record, 'provider-usage', ['usagePercent'], 'percent'),
    ...reportedValue(record, 'cost', ['cost_usd'], 'usd'),
  ];
  return provider || model || values.length ? { provenance: 'provider-reported', provider, model, values } : null;
}

/**
 * Where a piece of history came from. Terminal bytes are what the process
 * wrote; they are not a rendered screen and they do not contain model
 * reasoning or tool calls the provider never printed.
 */
export type RunSourceKind = 'terminal-bytes' | 'provider-stream' | 'provider-transcript';

export interface RunSource {
  readonly kind: RunSourceKind;
  /** Store-relative path of the retained content, when retained. */
  readonly path: string | null;
  /** What this source covers, in one sentence an agent can rely on. */
  readonly covers: string;
  readonly complete: boolean;
}

/** Whether a launch named a measurable OS waited-tree boundary and whether it produced a receipt. */
export interface RunCpuMeasurement {
  /** The named boundary, or null when the platform cannot measure a waited tree. */
  readonly boundary: string | null;
  /** The enclosing boundary this one nests in, when nested. */
  readonly parent: string | null;
  /** True when the boundary produced a receipt, including a measured zero. */
  readonly measured: boolean;
  /** Observed reason the named boundary produced no receipt, when it did not. */
  readonly reason: string | null;
}

/** One stream's retained bytes; offsets are byte offsets into the stored stream. */
export interface RunStreamCoverage {
  /** Bytes the stream produced (after redaction, when redaction ran). */
  readonly bytes: number;
  readonly retainedBytes: number;
  /** Byte ranges `[from, to)` dropped to stay under the cap. */
  readonly omitted: ReadonlyArray<{ readonly from: number; readonly to: number }>;
}

export interface RunRecord {
  readonly version: typeof RUN_HISTORY_VERSION;
  readonly runId: string;
  readonly missionId: string;
  /** Legacy storage attribution; new records use the domain RepositoryId. */
  readonly repositoryKey?: string;
  readonly repositoryId?: string;
  readonly captureKind?: 'agent' | 'coordinator';
  /** Existing CurrentWork correlation; never a second activity authority. */
  readonly operationId?: string | null;
  readonly operationGeneration?: number | null;
  /** Stable launch source; equal to runId for fresh records. */
  readonly sourceId?: string;
  readonly revision?: string | null;
  readonly configuredModel?: string | null;
  readonly configuredProvider?: string;
  /** Explicit causal predecessors; [] is an observed root, null/absent is historical unknown. */
  readonly dependencies?: readonly string[] | null;
  readonly execution?: { readonly pid: number; readonly processIdentity: string | null } | null;
  /**
   * The runner the launcher actually selected for this launch. `family` can be
   * a configured alias such as `custom`, so coverage decisions read this.
   */
  readonly runner?: string | null;
  /** Waited-tree CPU coverage for this launch. Older writers could omit the boundary metadata. */
  readonly cpuMeasurement?: RunCpuMeasurement | null;
  readonly resources?: {
    readonly localProcessTreeCpu: ProcessTreeCpuObservation | null;
    readonly provider: ProviderResourceObservation | null;
  };
  readonly role: string;
  readonly family: AgentFamily | null;
  readonly attempt: number | null;
  readonly terminalHost: RunTerminalHost;
  /** Why a configured tmux launch ran through `pipe`, when it did. */
  readonly hostFallbackReason: string | null;
  /** tmux socket and session names for attach, when hosted by tmux. */
  readonly tmux: { readonly socketPath: string; readonly sessions: readonly string[] } | null;
  /** The supervising process; a `running` record whose supervisor is gone is interrupted. */
  readonly supervisorPid: number;
  readonly state: RunState;
  readonly startedAt: string;
  readonly endedAt: string | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly providerSessionId: string | null;
  readonly redacted: boolean;
  readonly streams: { readonly stdout: RunStreamCoverage; readonly stderr: RunStreamCoverage };
  readonly sources: readonly RunSource[];
  /** Plain statements of what this history does not contain. */
  readonly omissions: readonly string[];
}

/** One owner for the concrete model retained for an agent run. */
export function agentRunModel(run: RunRecord): string | null {
  return run.configuredModel ?? run.resources?.provider?.model ?? null;
}

export function agentRunRunner(run: RunRecord): string | null {
  if (run.runner !== undefined) { return run.runner; }
  if (run.family !== 'custom') { return run.family; }
  // The legacy custom launchers report these fixed provider identities.
  const reported = run.resources?.provider?.provider;
  return reported === 'pi' || reported === 'opencode' ? reported : null;
}

/** How one retained run's OS waited-tree CPU is covered, from observed facts only. */
export type WaitedTreeCpuCoverage = 'measured' | 'gap' | 'unsupported' | 'uninstrumented' | 'unknown';

export function matchingAgentCpuReceipt(receipt: ProcessTreeCpuObservation | null | undefined, boundary: string | null,
  measurement?: Pick<RunCpuMeasurement, 'parent'> | null): ProcessTreeCpuObservation | null {
  return receipt && typeof boundary === 'string' && boundary.length > 0 && receipt.boundary === boundary
    && (measurement ? receipt.parent === measurement.parent : receipt.parent === null || typeof receipt.parent === 'string')
    && receipt.provenance === 'bash-time-waited-tree'
    && Number.isFinite(receipt.userUs) && receipt.userUs >= 0
    && Number.isFinite(receipt.systemUs) && receipt.systemUs >= 0 ? receipt : null;
}

export function agentCpuReceipt(run: RunRecord): ProcessTreeCpuObservation | null {
  const measurement = run.cpuMeasurement;
  const receipt = run.resources?.localProcessTreeCpu;
  const boundary = measurement ? measurement.boundary : receipt?.boundary ?? null;
  return matchingAgentCpuReceipt(receipt, boundary, measurement);
}

const LEGACY_MEASURED_RUNNERS = new Set(['codex', 'claude', 'vibe', 'qwen', 'opencode']);

export function waitedTreeCpuCoverage(run: RunRecord): WaitedTreeCpuCoverage {
  if (agentCpuReceipt(run)) { return 'measured'; }
  if (run.cpuMeasurement) { return run.cpuMeasurement.boundary === null ? 'unsupported' : 'gap'; }
  if (run.resources === undefined || (run.family === 'pi' && run.runner === undefined)) { return 'uninstrumented'; }
  // Legacy CLI launchers named a boundary even before they retained that metadata.
  // The custom family alone cannot identify which launcher actually executed.
  const runner = agentRunRunner(run);
  return run.execution && runner && LEGACY_MEASURED_RUNNERS.has(runner) ? 'gap' : 'unknown';
}

/** A stable, citable reference to bytes inside one run's stream. */
export interface RunHistoryRef {
  readonly runId: string;
  readonly stream: RunStreamName;
  readonly offset: number;
  readonly length: number;
}

/** Error kinds are the TASK-2642 kinds, so both stores report failures alike. */
export type RunHistoryErrorKind = RecoveryEvidenceErrorKind;

/** The file-system surface the application-side reader needs (ADR 0051). */
export interface RunHistoryFileSystem {
  readText(_path: string): string | null;
  readBytes(_path: string, _offset: number, _length: number): Uint8Array | null;
  size(_path: string): number | null;
  listDirs(_path: string): string[];
  /** Execution observation must distinguish unreadable directories from absence. */
  inspectDirs?(_path: string): { readonly ok: true; readonly names: string[] } | { readonly ok: false };
  listFiles(_path: string): string[];
}

/** Store-relative layout shared by the writer adapter and the reader. */
export const RUN_HISTORY_DIR = 'run-history';
export const RUN_RECORD_FILE = 'run.json';

/** Segment file name for the segment starting at `offset`. */
export function runSegmentName(offset: number): string {
  return `${String(offset).padStart(12, '0')}.log`;
}

/** Start offset of a segment file, or `null` when the name is not a segment. */
export function runSegmentOffset(name: string): number | null {
  const match = /^(\d{12})\.log$/.exec(name);
  return match ? Number(match[1]) : null;
}

/** Render a reference as the stable token agents cite: `run:<id>:<stream>@<offset>+<length>`. */
export function formatRunHistoryRef(ref: RunHistoryRef): string {
  return `run:${ref.runId}:${ref.stream}@${ref.offset}+${ref.length}`;
}

/** Parse a reference token; `null` when malformed. */
export function parseRunHistoryRef(token: string): RunHistoryRef | null {
  const match = /^run:([a-z0-9_-]+):(stdout|stderr)@(\d+)\+(\d+)$/.exec(token.trim());
  if (!match) { return null; }
  return { runId: match[1], stream: match[2] as RunStreamName, offset: Number(match[3]), length: Number(match[4]) };
}

/** Existing agent-run ids and separately identified coordinator captures. */
export function isRunHistoryId(value: string): boolean {
  return isAgentRunId(value) || /^workflow-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);
}

/** Compatibility for coordinator captures written before capture attribution. */
export function runCaptureKind(record: Pick<RunRecord, 'captureKind' | 'family'>): 'agent' | 'coordinator' {
  return record.captureKind ?? (record.family === 'parallix' ? 'coordinator' : 'agent');
}
