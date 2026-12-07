// Human-readable rendering of `opencode run --format json` stdout.
//
// Like the Claude renderer, this is attached to `spawnAndTee`'s `stdoutSink`,
// written strictly after the tail-buffer push, so session-id extraction and
// `opencode export` telemetry always see the raw NDJSON.
//
// Each record is `{"type":…,"timestamp":…,"sessionID":…,"part":{…}}`:
//   step_start / step_finish  — one model step; step_finish carries tokens,
//                               cost and the finish reason
//   text / reasoning          — a completed assistant text or reasoning part
//   tool_use                  — a tool part, reported once it has finished
//   error                     — a session error

import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { DEFAULT_CONFIGURATION } from '../../application/ports/configuration.js';
import { createStreamRenderSink, type AgentStreamViewOptions, type RenderSink, type StreamRenderSink } from './agent-stream-view.js';
import { asRecord, finiteOrNull, condense, JsonLineFramer, ToolCallTracker, type NormalizedEvent } from './agent-stream-events.js';

/** opencode's shell tool; the common view labels shell calls by command only. */
const SHELL_TOOLS = new Set(['shell', 'bash']);

function errorMessage(value: unknown): string {
  const record = asRecord(value);
  if (!record) { return typeof value === 'string' ? value : ''; }
  const data = asRecord(record.data);
  const message = [data?.message, record.message, record.name].find(v => typeof v === 'string' && v);
  return typeof message === 'string' ? message : '';
}

export class OpencodeStreamNormalizer {
  private framer = new JsonLineFramer();
  private tools = new ToolCallTracker();
  private startedTools = new Set<string>();
  private sawStep = false;
  private steps = 0;
  private firstTimestamp: number | null = null;
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private costUsd: number | null = null;
  private failed = false;
  private resultEmitted = false;

  push(chunk: Buffer | string): NormalizedEvent[] {
    const events: NormalizedEvent[] = [];
    for (const line of this.framer.push(chunk)) { this.consumeLine(line, events); }
    return events;
  }

  /** Emit a trailing record, and a failed result when an error ended the run early. */
  flush(): NormalizedEvent[] {
    const events: NormalizedEvent[] = [];
    for (const line of this.framer.flush()) { this.consumeLine(line, events); }
    if (this.failed && !this.resultEmitted) { events.push(this.result(null)); }
    return events;
  }

  private consumeLine(line: string, events: NormalizedEvent[]): void {
    const trimmed = line.trim();
    if (!trimmed) { return; }
    if (!trimmed.startsWith('{')) {
      events.push({ kind: 'passthrough', text: trimmed });
      return;
    }
    let record: Record<string, unknown> | null;
    try { record = asRecord(JSON.parse(trimmed)); } catch { return; }
    if (!record) { return; }
    try { this.consumeEvent(record, events); } catch { /* Event-shape drift degrades the view, never the stream. */ }
  }

  private consumeEvent(record: Record<string, unknown>, events: NormalizedEvent[]): void {
    const part = asRecord(record.part) || {};
    const timestamp = finiteOrNull(record.timestamp);
    if (this.firstTimestamp === null && timestamp !== null) { this.firstTimestamp = timestamp; }
    switch (record.type) {
      case 'step_start':
        this.consumeStepStart(record, events);
        return;
      case 'text':
      case 'reasoning':
        this.consumeText(record.type, part.text, events);
        return;
      case 'tool_use':
        this.consumeTool(part, events);
        return;
      case 'step_finish':
        this.consumeStepFinish(part, timestamp, events);
        return;
      case 'error': {
        this.failed = true;
        const message = errorMessage(record.error ?? record.message ?? part.error);
        events.push({ kind: 'diagnostic', isError: true, text: `✗ ${condense(message || 'opencode error', 200)}` });
        return;
      }
      default:
        if (typeof record.type === 'string') { events.push({ kind: 'unknown', type: record.type }); }
    }
  }

  private consumeStepStart(record: Record<string, unknown>, events: NormalizedEvent[]): void {
    if (this.sawStep) { return; }
    this.sawStep = true;
    events.push({ kind: 'system', model: null, sessionId: typeof record.sessionID === 'string' ? record.sessionID : null, tools: null });
  }

  private consumeText(type: 'text' | 'reasoning', text: unknown, events: NormalizedEvent[]): void {
    const value = typeof text === 'string' ? text : '';
    if (type === 'text') {
      if (value) { events.push({ kind: 'text', text: value, agent: null }); }
      return;
    }
    events.push(value ? { kind: 'thinking', text: value, agent: null } : { kind: 'thinking_summary', tokens: null, agent: null });
  }

  private consumeTool(part: Record<string, unknown>, events: NormalizedEvent[]): void {
    const state = asRecord(part.state) || {};
    const rawName = typeof part.tool === 'string' && part.tool ? part.tool : 'tool';
    const name = SHELL_TOOLS.has(rawName) ? 'bash' : rawName;
    const id = typeof part.callID === 'string' ? part.callID : typeof part.id === 'string' ? part.id : null;
    if (!id || !this.startedTools.has(id)) {
      if (id) { this.startedTools.add(id); }
      events.push(this.tools.start(name, id, state.input));
    }
    if (state.status === 'completed' || state.status === 'error') {
      if (id) { this.startedTools.delete(id); }
      const isError = state.status === 'error';
      events.push(this.tools.result(id, isError ? state.error : state.output, isError, null, name));
    }
  }

  private consumeStepFinish(part: Record<string, unknown>, timestamp: number | null, events: NormalizedEvent[]): void {
    this.steps += 1;
    const tokens = asRecord(part.tokens) || {};
    this.inputTokens = this.sum(this.inputTokens, tokens.input);
    this.outputTokens = this.sum(this.outputTokens, tokens.output);
    this.costUsd = this.sum(this.costUsd, part.cost);
    // `tool-calls` means the model continues after the tools; any other reason ends the run.
    if (part.reason === 'tool-calls' || this.resultEmitted) { return; }
    events.push(this.result(timestamp));
  }

  private sum(total: number | null, value: unknown): number | null {
    const next = finiteOrNull(value);
    return next === null ? total : (total ?? 0) + next;
  }

  private result(timestamp: number | null): NormalizedEvent {
    this.resultEmitted = true;
    return { kind: 'result', isError: this.failed,
      durationMs: timestamp !== null && this.firstTimestamp !== null ? timestamp - this.firstTimestamp : null,
      costUsd: this.costUsd, inputTokens: this.inputTokens, outputTokens: this.outputTokens,
      numTurns: this.steps || null };
  }
}

/** Private CLI entry flag: render an opencode JSON stream from stdin inside a hosted terminal pane. */
export const OPENCODE_STREAM_PRESENTER_FLAG = '--opencode-stream-presenter';

/** Escape hatch: `PARALLIX_OPENCODE_RAW_STREAM` restores the verbatim NDJSON passthrough. */
export function opencodeRawStreamRequested(configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): boolean {
  return configuration.agents.opencodeRawStream;
}

export function createOpencodeRenderSink(
  target: RenderSink = process.stdout,
  options: AgentStreamViewOptions & { spinnerIntervalMs?: number } = {},
  configuration: ParallixConfiguration = DEFAULT_CONFIGURATION,
): StreamRenderSink {
  return createStreamRenderSink(opencodeRawStreamRequested(configuration) ? null : new OpencodeStreamNormalizer(), target, options, configuration);
}
