import { createClaudeRenderSink, CLAUDE_STREAM_PRESENTER_FLAG } from '../adapters/agents/claude-stream-view.js';
import { createOpencodeRenderSink, OPENCODE_STREAM_PRESENTER_FLAG } from '../adapters/agents/opencode-stream-render.js';
import type { StreamRenderSink } from '../adapters/agents/agent-stream-view.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { resolveProcessConfiguration } from './config.js';

export { CLAUDE_STREAM_PRESENTER_FLAG, OPENCODE_STREAM_PRESENTER_FLAG };

function presentStdin(sink: StreamRenderSink): void {
  process.stdin.on('data', chunk => sink.write(chunk));
  process.stdin.once('end', () => sink.close());
}

/** Private entry: render a Claude JSONL stream from stdin on the hosted terminal pane. */
export function runClaudeStreamPresenter(configuration: ParallixConfiguration = resolveProcessConfiguration()): void {
  presentStdin(createClaudeRenderSink(process.stdout, {}, configuration));
}

/** Private entry: render an opencode JSON stream from stdin on the hosted terminal pane. */
export function runOpencodeStreamPresenter(configuration: ParallixConfiguration = resolveProcessConfiguration()): void {
  presentStdin(createOpencodeRenderSink(process.stdout, {}, configuration));
}
