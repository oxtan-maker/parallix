// Bounded loopback chat provider for the real Pi worker. It answers a fixed
// ordered script and records every request, so a missing, extra or malformed
// call fails the owning journey. Usage: node pi-loopback-provider.mjs <script.json> <log.jsonl>
import fs from 'node:fs';
import http from 'node:http';
import { StringDecoder } from 'node:string_decoder';

const [scriptFile, logFile] = process.argv.slice(2);
const steps = JSON.parse(fs.readFileSync(scriptFile, 'utf8'));
let next = 0;

const MAX_REQUEST_BYTES = 1024 * 1024;
const MAX_RETAINED_REQUESTS = 64;
const retained = [];
fs.writeFileSync(logFile, '');

function record(entry) {
  retained.push(entry);
  if (retained.length > MAX_RETAINED_REQUESTS) { retained.shift(); }
  fs.writeFileSync(logFile, retained.map(value => JSON.stringify(value)).join('\n') + '\n');
}

function chunk(delta, finish, extra = {}) {
  return `data: ${JSON.stringify({ id: 'loop', object: 'chat.completion.chunk', created: 0, model: 'loop',
    choices: finish === undefined ? [] : [{ index: 0, delta, finish_reason: finish }], ...extra })}\n\n`;
}

function respond(res, step, usage) {
  const { reply } = step;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  res.write(chunk({ role: 'assistant', content: '' }, null));
  if (reply.tool) {
    res.write(chunk({ tool_calls: [{ index: 0, id: 'call_' + step.label, type: 'function',
      function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] }, null));
    res.write(chunk({}, 'tool_calls'));
  } else {
    res.write(chunk({ content: reply.text }, null));
    res.write(chunk({}, reply.finish ?? 'stop'));
  }
  res.write(chunk({}, undefined, { usage }));
  res.end('data: [DONE]\n\n');
}

const server = http.createServer((req, res) => {
  const decoder = new StringDecoder('utf8');
  let body = '';
  let bytes = 0;
  let oversized = false;
  req.on('data', part => {
    bytes += part.length;
    if (oversized) { return; }
    if (bytes > MAX_REQUEST_BYTES) {
      oversized = true;
      body = '';
      return;
    }
    body += decoder.write(part);
  });
  req.on('end', () => {
    const requestBody = oversized ? '' : body + decoder.end();
    const step = steps[next];
    const request = req.url + '\n' + requestBody;
    const mismatch = oversized
      ? `oversized request ${next}: ${bytes} bytes exceeds ${MAX_REQUEST_BYTES}`
      : !step ? 'unexpected request ' + next
      : (step.requires ?? []).filter(text => !request.includes(text)).map(text => 'missing ' + text)
        .concat((step.forbids ?? []).filter(text => request.includes(text)).map(text => 'unexpected ' + text))[0];
    const tokens = Math.ceil(requestBody.length / 4);
    const usage = oversized ? null : { prompt_tokens: tokens, completion_tokens: 20, total_tokens: tokens + 20 };
    record({ index: next, label: step?.label ?? null, path: req.url, bytes, usage, mismatch: mismatch ?? null,
      ...(oversized ? { oversized: true } : {}) });
    next += 1;
    if (mismatch) {
      res.writeHead(oversized ? 413 : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: mismatch } }));
      return;
    }
    respond(res, step, usage);
  });
});
let stopping = false;
function stopForOwnerExit() {
  if (stopping) { return; }
  stopping = true;
  server.close(() => process.exit(0));
  server.closeAllConnections();
}
process.stdin.once('end', stopForOwnerExit);
process.stdin.resume();

server.listen(0, '127.0.0.1', () => process.stdout.write(`port ${server.address().port}\n`));
