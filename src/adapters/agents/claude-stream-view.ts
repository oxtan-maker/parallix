import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
// Claude JSONL framing and raw-stream escape hatch; presentation is shared.
import { ClaudeStreamNormalizer } from './claude-stream-render.js';
import { createStreamRenderSink, type RenderSink, type AgentStreamViewOptions, type StreamRenderSink } from './agent-stream-view.js';
export { AgentStreamView as ClaudeStreamView, colorEnabled, type RenderSink, type AgentStreamViewOptions as ClaudeStreamViewOptions } from './agent-stream-view.js';

/** Escape hatch: restore the previous verbatim JSONL passthrough (ADR 0056). */
export const RAW_STREAM_ENV = 'PARALLIX_CLAUDE_RAW_STREAM';

/** Private CLI entry flag: render a Claude JSONL stream from stdin inside a hosted terminal pane. */
export const CLAUDE_STREAM_PRESENTER_FLAG = '--claude-stream-presenter';

export function rawStreamRequested(configuration: ParallixConfiguration = DEFAULT_CONFIGURATION): boolean {
  return configuration.agents.claudeRawStream;
}

export type ClaudeRenderSink = StreamRenderSink;

/** Claude's stdout sink; `PARALLIX_CLAUDE_RAW_STREAM` forwards chunks unmodified. */
export function createClaudeRenderSink(
  target: RenderSink = process.stdout,
  options: AgentStreamViewOptions & { spinnerIntervalMs?: number } = {},
  configuration: ParallixConfiguration = DEFAULT_CONFIGURATION,
): ClaudeRenderSink {
  return createStreamRenderSink(rawStreamRequested(configuration) ? null : new ClaudeStreamNormalizer(), target, options, configuration);
}
