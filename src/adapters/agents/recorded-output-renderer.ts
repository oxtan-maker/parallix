import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import type { RecordedOutputRenderer } from '../../application/ports/recorded-output-renderer.js';
import { createClaudeRenderSink } from './claude-stream-view.js';
import { createOpencodeRenderSink } from './opencode-stream-render.js';

const RENDER_SINKS = { claude: createClaudeRenderSink, opencode: createOpencodeRenderSink };

/** Reuse provider presentation with colors disabled for recorded web output. */
export function createRecordedOutputRenderer(): RecordedOutputRenderer {
  return { render(family, text) {
    const createSink = family === 'claude' || family === 'opencode' ? RENDER_SINKS[family] : null;
    if (!createSink) { return text; }
    const rendered: string[] = [];
    const sink = createSink({ write: chunk => { rendered.push(String(chunk)); } }, {}, { ...DEFAULT_CONFIGURATION, runtime: { ...DEFAULT_CONFIGURATION.runtime, noColor: '1' } });
    try { sink.write(text); } finally { sink.close(); }
    return rendered.join('') || text;
  } };
}
