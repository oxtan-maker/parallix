import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { runClaudeStreamPresenter, runOpencodeStreamPresenter } from '../../../src/composition/claude-presenter.js';

// Owns the private presenter entry wiring: stdin chunks reach the render sink and stdin end closes it.
function present(run: () => void, chunk: string): string[] {
  const handlers = new Map<string, (_chunk?: unknown) => void>();
  const written: string[] = [];
  mock.method(process.stdin, 'on', ((event: string, handler: (_chunk?: unknown) => void) => { handlers.set(event, handler); return process.stdin; }));
  mock.method(process.stdin, 'once', ((event: string, handler: () => void) => { handlers.set(event, handler); return process.stdin; }));
  mock.method(process.stdout, 'write', ((chunkText: string) => { written.push(String(chunkText)); return true; }));
  try {
    run();
    handlers.get('data')!(chunk);
    handlers.get('end')!();
  } finally {
    mock.restoreAll();
  }
  return written;
}

test('presenter forwards stdin chunks to stdout and closes on end (TASK-2735)', () => {
  assert.deepEqual(present(() => runClaudeStreamPresenter(resolveConfiguration({ PARALLIX_CLAUDE_RAW_STREAM: '1' })), 'hello'), ['hello']);
});

test('opencode presenter renders the JSON stream from stdin as readable text (px-0104)', () => {
  const written = present(() => runOpencodeStreamPresenter(resolveConfiguration({ NO_COLOR: '1' })), '{"type":"text","part":{"type":"text","text":"Readable."}}');
  assert.equal(written.join(''), 'Readable.\n');
});
