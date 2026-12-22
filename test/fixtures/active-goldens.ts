import { approveGreeting, author, goldens, type ForgejoCall, type GoldenCall } from './workflow-goldens.js';

export const slug = 'task-42';
export const draft = ['draft', slug, '--agent', 'custom'];
export const start = ['active', slug, '--implementer', 'custom', '--reviewer', 'codex'];
export const complete = ['mission', 'mark-complete', '--all'];
export const greeting = { 'hello.sh': 'echo Hello World\n' };
const broken = { 'hello.sh': 'echo wrong-greeting >&2\nexit 4\n' };

export function record(name: string, evidence: string, next = 'Review the greeting', criterion = 'Print Hello World') {
  return ['checkpoint', 'record', '--name', name, '--criterion', criterion, '--evidence', evidence, '--next', next];
}

const cp1 = record('CP-1', 'hello.sh:1', 'Check the exit code');
const cp2 = record('CP-2', 'hello.sh:2', 'Review the greeting', 'Exit zero');
export const invalidCp2 = [
  { args: record('CP-2', 'absent.sh:1', 'Review the greeting', 'Exit zero'), refusal: 'does not exist' },
  { args: record('CP-2', 'hello.sh:1'), refusal: 'Uncovered criteria: Exit zero' },
];
const [contract] = goldens.greeting;
const twoChecks = [...author, '--criterion', 'Exit zero',
  '--checkpoint', 'CP-2', '--checkpoint-text', 'Check exit code'];

export const activeContracts = {
  repairFallback: twoChecks,
  failedLaunch: twoChecks,
  quotaFallback: twoChecks,
  exhausted: twoChecks,
  stopped: twoChecks,
  stoppedAfterCompletion: author,
  interrupted: twoChecks,
  unanswered: author,
  workflowRepair: author,
  lockedContract: author,
  operatorResume: author,
  parentControl: author,
  wrongBranch: author,
};

const execute: GoldenCall = {
  agent: 'custom', role: 'execute', slug, owned: true,
  expect: ['Mode: execute after lock.', 'Slug: task-42', 'px status task-42', 'px checkpoint check --slug task-42 --json'],
};
const implement = { ...execute, files: greeting, px: [record('CP-1', 'hello.sh:1'), complete] };
const approve = approveGreeting(slug);
const partial = { ...execute, files: greeting, px: [cp1], exit: 2 };
const quotaReset = '2099-12-01T10:01:00Z';
// TASK-2834. A nonzero-token turn can still end in a usage-limit error.
// Keep the advertised reset in the future so the persisted block stays live.
const quota = { ...execute, files: greeting, px: [cp1], agent: 'codex' as const, codexRollout: [
  { type: 'session_meta', payload: { id: 'sess-2834', model_provider: 'openai' } },
  { type: 'event_msg', payload: { type: 'token_count',
    info: { total_token_usage: { input_tokens: 3990000, output_tokens: 14977, total_tokens: 4004977 } },
    rate_limits: { primary: { used_percent: 100, resets_at: Date.parse(quotaReset) / 1000 }, secondary: null } } },
  { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-2834', last_agent_message: null,
    error: { codex_error_info: 'usage_limit_exceeded' } } },
] };
const reload = { args: ['status', slug], output: ['Last checkpoint: CP-1', 'hello.sh:1', 'Next action: Check the exit code'] };
const finishedGreeting = { 'hello.sh': 'echo Hello World\nexit 0\n' };

function repair(...expect: [string, ...string[]]): GoldenCall {
  return { ...execute, expect: ['FRESH-CONTEXT DIAGNOSTIC REPAIR REQUIRED', 'Mission: task-42',
    'Return to the parent workflow after recording any assigned evidence', ...expect] };
}
export const fixed = record('CP-4', 'hello.sh:1 corrected greeting');
const finding: GoldenCall = {
  ...execute, expect: ['Mode: act-on-review.', 'F1: Missing exclamation mark', 'hello.sh:1', 'workflow-round:1'],
  expectFiles: greeting, exit: 1,
};

export const correction = ['checkpoint', 'correct-invalid-contract', '--name', 'CP-3',
  '--operator', 'Morgan', '--decision', 'Keep the greeting', '--evidence', 'hello.sh:1'];
export const repairProof = record('CP-3', 'hello.sh:1 verified');

function reportBlocker(diagnostic: string, proposal: string) {
  return ['checkpoint', 'report-invalid-contract', '--name', 'CP-3', '--command', 'review-preparation',
    '--diagnostic', diagnostic, '--authority-reason', 'The greeting is an operator decision', '--proposed-correction', proposal];
}
const report = reportBlocker('The recorded greeting conflicts with the guide', 'Confirm the intended greeting');
const incomplete = { ...execute, files: greeting, px: [cp1] };
const blockedRepair = repair('Harness-created repair checkpoint: CP-3');
const repairCp2 = {
  ...repair('missing before review preparation: CP-2', 'Record CP-2 as the repair checkpoint'),
  expectFiles: greeting, files: finishedGreeting, px: [cp2, complete],
};

export const resolveFinding = ['resolve', '--slug', slug, '--actor', 'custom', '--finding', 'F1', '--fixed', 'Added punctuation in hello.sh'];
export const punctuated = { 'hello.sh': 'echo Hello World!\n' };

export const activeGoldens = {
  wrongBranch: [{ ...implement, exit: 2 }],
  parentControl: [
    { ...implement, px: [...implement.px, ...['active', 'review', 'integrate'].map(command => ({
      args: [command, slug], refusal: 'The parent workflow owns',
    }))] },
    approve,
  ],
  lockedContract: [
    incomplete,
    { ...blockedRepair, px: [
      report,
      { args: correction, refusal: 'direct operator' },
      { args: [...repairProof, '--force'], refusal: 'direct operator' },
    ] },
    approve,
  ],
  operatorResume: [
    incomplete,
    blockedRepair,
    { ...repair('Retry attempt: 2/2', 'missing before review preparation: CP-2, CP-3'),
      exit: 1, px: [report, { args: ['active', slug], refusal: 'The parent workflow owns' }] },
    { ...execute, agent: 'codex', expectFiles: greeting,
      px: [reportBlocker('Two locales require different greetings', 'Choose the default locale')] },
  ],
  separateIndexes: [
    contract,
    { ...execute, files: { 'first.txt': 'first\n' }, exit: 2 },
    { ...contract, slug: 'task-43', expect: ['Mode: draft.', 'Mission slug: task-43'],
      px: [author.map(value => value === 'Fix the greeting' ? 'Document the greeting' : value)] },
    { ...execute, agent: 'codex', slug: 'task-43', expect: ['Mode: execute after lock.', 'Slug: task-43'],
      files: { 'second.txt': 'second\n' }, px: [
        { args: [...record('CP-1', 'README.md:1'), '--slug', slug], refusal: 'Inherited workflow does not own this mission' },
      ], exit: 2 },
    { forgejo: 'GET /pulls/main/mission/task-42', status: 200, reply: { number: 17, state: 'open' } },
    { forgejo: 'GET /pulls/17', status: 200, reply: { number: 17, state: 'open', title: 'Fix greeting' } },
    { forgejo: 'GET /pulls/main/mission/task-42', status: 200, reply: { number: 17, state: 'open' } },
    { forgejo: 'GET /pulls/17', status: 503, reply: { message: 'Unavailable' } },
  ],
  failedLaunch: [
    { ...execute, launchError: 'the engine stopped unexpectedly (exit code 1)' },
    { ...execute, files: greeting, px: [complete] },
    { ...repair('CP-1, CP-2', 'px checkpoint record --name CP-1'), px: [cp1] },
    { ...repair('Retry attempt: 2/2', 'Record CP-2 as the repair checkpoint'), expectFiles: greeting, exit: 1 },
  ],
  repairFallback: [
    { ...execute, agent: 'codex', files: greeting, px: [complete] },
    { ...repair('CP-1, CP-2', 'px checkpoint record --name CP-1'), agent: 'codex', expectFiles: greeting, px: [cp1] },
    { ...repair('Retry attempt: 2/2', 'Record CP-2 as the repair checkpoint'), agent: 'codex',
      expectFiles: greeting, exit: 2, quotaReset },
    { ...repair('Record CP-2 as the repair checkpoint'), expectFiles: greeting, files: finishedGreeting, px: [reload, cp2] },
    approveGreeting(slug, 'claude'),
  ],
  quotaFallback: [quota, { ...execute, expectFiles: greeting, px: [reload] },
    repairCp2,
    approveGreeting(slug, 'claude')],
  exhausted: [quota, { ...execute, expectFiles: greeting, px: [reload], quotaReset, exit: 1 }],
  stoppedAfterCompletion: [
    { ...implement, waitForStop: true },
    { ...approve, expectFiles: greeting },
  ],
  stopped: [
    { ...execute, files: greeting, px: [cp1], waitForStop: true },
    { ...execute, expectFiles: greeting, files: finishedGreeting, px: [reload, cp2], exitExecutor: true },
    { ...execute, expectFiles: finishedGreeting, px: [
      { args: ['status', slug], output: ['Last checkpoint: CP-2', 'hello.sh:2', 'Next action: Review the greeting'] },
      complete,
    ] },
    approve,
  ],
  interrupted: [
    partial,
    { ...execute, agent: 'codex', expectFiles: greeting, px: [reload], exit: 2 },
    { ...execute, agent: 'codex', expectFiles: greeting, px: [reload, ...invalidCp2] },
    { ...repairCp2, agent: 'codex' },
    approveGreeting(slug, 'claude'),
  ],
  unanswered: [implement, {
    ...approve, px: [['review', '--submit-review', 'request-changes', '--slug', slug, '--actor', 'codex',
      '--finding', 'F1', '--summary', 'Missing exclamation mark', '--location', 'hello.sh:1', '--message', 'Fix punctuation']],
  }, finding, { ...execute, expectFiles: greeting }, finding,
    { ...execute, expectFiles: punctuated, px: [record('CP-1', 'hello.sh:1 punctuation'), resolveFinding] },
    { ...approve, expectFiles: punctuated }],
  workflowRepair: [{ ...execute, files: broken, px: [cp1] },
    repair('Success criteria 1 are incomplete', 'Harness-created repair checkpoint: CP-3'),
    repair('Retry attempt: 2/2', 'missing before review preparation: CP-2, CP-3'),
    { ...repair('Area: declared gate', 'Gate command: bash hello.sh', 'Exit code: 4', 'wrong-greeting',
      'Harness-created repair checkpoint: CP-4'), expectFiles: broken },
    repair('Retry attempt: 2/2', 'missing before review preparation: CP-4'), approve],
} satisfies Record<string, (GoldenCall | ForgejoCall)[]>;
