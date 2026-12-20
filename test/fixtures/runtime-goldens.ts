import fs from 'node:fs';
import type { WorkflowCall } from './workflow-calls.js';
import { approveGreeting, goldens, type GoldenCall } from './workflow-goldens.js';

const [draft, execute, review] = goldens.featureGreeting;
const greeting: GoldenCall = { ...draft, expectFiles: undefined, owned: true };
const implementation: GoldenCall = { ...execute, expectFiles: undefined, owned: true };

export const gates = [
  'echo "$PARALLIX_PHASE $PARALLIX_MISSION_SLUG $PWD" >> .workflow/unit-ran',
  'echo "$PARALLIX_PHASE $PARALLIX_MISSION_SLUG $PWD" >> .workflow/ci-ran',
];
const common = 'Inspect the repository glossary.';
const reviewer = 'Check punctuation against the style guide.';
export const opinions = { 'opinion.md': common, 'review.md': reviewer };

// TASK-2834 rollout shape with the reset moved into the future.
export const reset = new Date(Date.now() + 3 * 86400000);
reset.setMinutes(9, 10, 0);
function codexFailure(code: string, missingReset = false): GoldenCall {
  return {
    ...greeting, agent: 'codex', px: [], model: 'stub-codex',
    codexRollout: [
      { type: 'session_meta', payload: { id: 'sess-2834', model_provider: 'openai' } },
      { type: 'event_msg', payload: { type: 'token_count',
        info: { total_token_usage: { input_tokens: 3990000, output_tokens: 14977, total_tokens: 4004977 } },
        rate_limits: { primary: { used_percent: 100, resets_at: reset.getTime() / 1000 },
          secondary: { used_percent: 50, resets_at: reset.getTime() / 1000 + 86400 } } } },
      // A newer empty snapshot invalidates even a previously exhausted window.
      ...(missingReset ? [{ type: 'event_msg', payload: { type: 'token_count', rate_limits: null } }] : []),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2834', last_agent_message: null,
        error: { message: 'Provider refused the request', codex_error_info: code } } },
    ],
  };
}

// TASK-2835. Preserve the relative order and shape of both Claude windows.
const rejected = fs.readFileSync(new URL('./claude-quota-rejected.jsonl', import.meta.url), 'utf8')
  .replaceAll('1793739000', String(reset.getTime() / 1000))
  .replaceAll('1794103200', String(reset.getTime() / 1000 + 364200));

const alternateDraft: GoldenCall = { ...greeting, slug: 'task-43', expect: ['Mode: draft.', 'Mission slug: task-43'] };
const limited: GoldenCall = {
  ...implementation, files: { 'partial.txt': 'keep this work\n' }, model: 'one/vendor/model', exit: 1,
  px: [['checkpoint', 'record', '--name', 'CP-1', '--criterion', 'Print Hello World', '--evidence', 'partial.txt:1', '--next', 'Update hello.sh']],
  quotaReset: reset.toISOString(),
};
const completeOnTarget: GoldenCall = {
  ...implementation, model: 'two/vendor/model', expectFiles: { 'partial.txt': 'keep this work\n' },
  px: [{ args: ['status', 'task-42'], output: ['Last checkpoint: CP-1', 'partial.txt:1', 'Next action: Update hello.sh'] }, ...implementation.px!],
};

export const runtimeGoldens = {
  queue: [
    { ...greeting, pauseAfter: 'busy', model: 'stub/custom' },
    { ...alternateDraft, model: 'another/model' },
  ],
  mapped: [limited, completeOnTarget, review],
  claudeReview: [
    implementation,
    { ...review, agent: 'claude', px: [], model: 'stub-claude', claudeStream: rejected },
    review,
  ],
  diagnostic: [
    { ...greeting, agent: 'claude', px: [], claudeStream: JSON.stringify({
      type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'quota exceeded HTTP 429' }] },
    }) + '\n' },
    { ...greeting, agent: 'claude' },
  ],
  forgejoBranch: [
    greeting,
    { forgejo: 'GET /pulls/main/change/task-42', status: 200, reply: { number: 31, state: 'open' } },
    { forgejo: 'GET /pulls/31', status: 200, reply: { number: 31, state: 'open', title: 'Review greeting' } },
    { ...implementation, files: {}, px: [], exit: 2 },
    { forgejo: 'GET /pulls/main/change/task-42', status: 200, reply: { number: 31, state: 'open' } },
    { forgejo: 'GET /pulls/31', status: 200, reply: { number: 31, state: 'open', title: 'Review greeting' } },
  ],
  defaults: [
    { ...greeting, expect: [...greeting.expect, 'Before defining the Mission', 'backlog/tasks/task-42 - correct-the-greeting.md'], model: 'stub/custom' },
    { ...codexFailure('usage_limit_exceeded'), role: 'execute', expect: implementation.expect },
    { ...implementation, expect: [...implementation.expect, '<existing_owner_first>'] },
    { ...approveGreeting('task-42', 'claude'), model: 'stub-claude' },
  ],
  configured: [
    { ...greeting, agent: 'codex', model: 'repository-model', expect: [...greeting.expect, common], rejectPrompt: [reviewer] },
    { ...implementation, expect: [...implementation.expect, common], rejectPrompt: [reviewer, '<existing_owner_first>'] },
    { ...review, model: 'repository-model', expect: [...review.expect, reviewer], rejectPrompt: [common, 'Primary checkout only'] },
  ],
  exhausted: [
    codexFailure('usage_limit_exceeded'),
    { ...greeting, px: [], exit: 2, stderr: 'Unavailable' },
    { ...alternateDraft, agent: 'codex', model: 'stub-codex' },
    greeting,
  ],
  overload: [codexFailure('server_overloaded'), greeting, { ...alternateDraft, model: 'stub/custom' }],
  probedQuota: [
    codexFailure('usage_limit_exceeded', true),
    { codexProbe: {
      primary: { usedPercent: 100, resetsAt: reset.getTime() / 1000 - 86400 },
      secondary: { usedPercent: 100, resetsAt: reset.getTime() / 1000 },
    } },
    greeting,
  ],
  failedProbe: [
    codexFailure('usage_limit_exceeded', true),
    { codexProbe: { error: { code: -32603, message: 'Account limits temporarily unavailable' } } },
    greeting,
  ],
  claudeOverload: [
    { ...greeting, agent: 'claude', px: [], model: 'stub-claude', claudeStream: JSON.stringify({
      type: 'result', subtype: 'success', is_error: true, api_error_status: 529, api_error: 'overloaded_error',
      result: 'Provider refused the request',
    }) + '\n' },
    greeting,
    { ...alternateDraft, model: 'stub/custom' },
  ],
  omittedProbe: [codexFailure('usage_limit_exceeded', true)],
  capacity: [
    { ...greeting, px: [], pauseAfter: 'first' },
    { ...alternateDraft, agent: 'codex', pauseAfter: 'other' },
    { ...greeting, pauseAfter: 'replacement' },
  ],
  crash: [{ ...greeting, model: 'stub/custom', px: [], pauseAfter: 'crash' }, { ...greeting, model: 'repaired/model' }],
} satisfies Record<string, WorkflowCall[]>;
