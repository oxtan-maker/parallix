import { publication } from './handoffs-publication.js';
import { approveGreeting, author, goldens, implementGreeting, type GoldenCall, type ForgejoCall } from './workflow-goldens.js';

export const task = 'task-42';
export const child = 'task-42.01';
export const adhoc = 'px-0001';
export const greeting = 'echo Hello World\n';
export const corrected = 'echo Hello World!\n';
const [draft] = goldens.greeting;
const implement = implementGreeting(task);
const approve = approveGreeting(task);
const silentReviewer = { ...approve, px: undefined };
const unavailable = { ...silentReviewer, exit: 1, stderr: 'Could not start reviewer' };
const sameFamily = approveGreeting(task, 'custom');
export const finding = 'Success criterion 1 needs punctuation';
export const requestChange = ['review', '--submit-review', 'request-changes', '--slug', task, '--actor', 'codex',
  '--finding', 'F1', '--summary', finding, '--message', 'Add a bang'];
export const requestBoth = [...requestChange, '--finding', 'F2', '--summary', 'Keep the greeting portable', '--location', 'hello.sh:1'];
const request: GoldenCall = {
  ...approve, expectFiles: { 'hello.sh': greeting },
  px: [requestChange],
};
const emptyRepair: GoldenCall = {
  agent: 'custom', slug: task, role: 'execute', expect: ['Mode: act-on-review.', 'px resolve --slug task-42 --actor custom'],
};
const checkpoint = (name: string) => ['checkpoint', 'record', '--name', name, '--criterion', 'Print Hello World',
  '--evidence', 'hello.sh:1', '--next', 'Review punctuation'];
const resolve = (actor: string) => ['resolve', '--slug', task, '--actor', actor];
const fix = ['--finding', 'F1', '--fixed', 'Added bang in hello.sh:1'];
export const resolveFinding = [...resolve('custom'), ...fix];
// Answer in reverse order so a positional match against the original findings fails.
export const answerBoth = ['--finding', 'F2', '--disputed', 'POSIX echo already works', ...fix];
const resolveTests = ['resolve', '--slug', task, '--actor', 'custom', '--finding', 'TESTS', '--fixed', 'Verified hello.sh:1'];
const repair: GoldenCall = {
  ...emptyRepair, expectFiles: { 'hello.sh': greeting }, files: { 'hello.sh': corrected }, commit: 'Add punctuation',
  px: [checkpoint('CP-1'), resolveFinding],
};
const testsRepair: GoldenCall = {
  ...repair, expect: ['Mode: act-on-review.', 'Integration tests run', 'missing-bang', 'CP-2 — lifecycle-gate',
    'Parallix runs the configured integration verification after you submit', '--finding TESTS --fixed'],
  px: [checkpoint('CP-2'), resolveTests],
};
const verifyFix = { ...approve, expectFiles: { 'hello.sh': corrected } };
export const finishRepair = [repair, verifyFix];
const noAnswer = [emptyRepair, emptyRepair, emptyRepair];
const noVerdict = [silentReviewer, silentReviewer, silentReviewer];
const [webDraft, webExecute, webApprove] = goldens.webGreeting;

export const handoffs = {
  feature: [
    { ...webDraft, owned: false, files: { 'missions/px-0001/milestone-1.md': '# Milestone 1\n' },
      px: [[...author, '--checkpoint', 'CP-2', '--checkpoint-text', 'Ready for review']] },
    { ...webExecute, px: [checkpoint('CP-1'), checkpoint('CP-2'), ['mission', 'mark-complete', '--all']] },
    webApprove,
  ],
  wave: [
    ...goldens.splitTask,
    { ...implementGreeting(child), px: [
      ['checkpoint', 'record', '--name', 'CP-1', '--criterion', 'Print Hello', '--evidence', 'hello.sh:1', '--next', 'Review'],
      ['mission', 'mark-complete', '--all'],
    ] },
    approveGreeting(child),
  ],
  backlog: [draft, implement, { ...approve, owned: true, pauseAfter: true, px: [
    { args: ['review', task], refusal: 'review preparation, review and integration' }, ...approve.px!,
  ] }, verifyFix],
  unavailable: [draft, implement, unavailable, { ...unavailable, agent: 'custom' }, unavailable, sameFamily],
  successor: [implement, request, ...noAnswer, repair, ...noVerdict, {
    ...verifyFix, expect: ['Mode: review.', 'Mission: task-42', 'px status task-42'],
    px: [
      { args: ['status', task, '--json'], output: ['"round": 2', '"phase": "reviewing"', '"approvalCoverage": null',
        finding, 'F1: CHANGES_MADE — Added bang in hello.sh:1', 'Review punctuation'] },
      ...approve.px!,
    ],
  }],
  retained: [implement, approve, ...noAnswer, testsRepair, verifyFix],
  missingReceipt: [implement, approve, ...noAnswer, {
    ...testsRepair, expect: ['Mode: act-on-review.', 'missing-bang', 'CP-3 — lifecycle-gate'],
    px: [checkpoint('CP-2'), checkpoint('CP-3'), resolveTests],
  }, verifyFix],
  mixedAnswers: [
    implement, { ...request, px: [requestBoth] },
    { ...repair, px: [checkpoint('CP-1'), [...resolve('custom'), ...answerBoth]], exitExecutor: true },
    { ...verifyFix, px: [
      { args: ['status', task, '--json'], output: ['"round": 2', '"phase": "reviewing"', '"approvalCoverage": null',
        'F1: CHANGES_MADE — Added bang in hello.sh:1', 'F2: pushed_back: POSIX echo already works',
        'Keep the greeting portable'] },
      ...approve.px!,
    ] },
  ],
  joint: [implement, request, { ...repair, expect: ['Joint agent findings:', 'missing-bang'], px: [
    checkpoint('CP-1'), resolveFinding,
  ] }, verifyFix],
  exhausted: [draft, implement, approve, ...noAnswer, ...noAnswer],
  recheck: [implement, approve, { ...testsRepair, files: undefined, commit: undefined }],
  initialLimit: [implement, approve],
  repairLimit: [implement, request, ...finishRepair],
  stoppedGate: [implement, approve],
  lostReviewer: [implement, { ...silentReviewer, exitExecutor: true }, { ...approve, pauseBeforeCommands: true }],
  lostRepair: [
    implement, request, { ...repair, exitExecutor: true },
    { ...emptyRepair, expectFiles: { 'hello.sh': corrected }, px: [resolveFinding] }, verifyFix,
  ],
  landed: [implement, approve],
  cleanup: [implement, approve],
  conflict: [
    implement, approve,
    { ...emptyRepair, expect: ['Mode: rebase conflict-resolution.', 'hello.sh'] },
    { ...emptyRepair, expect: ['Mode: rebase conflict-resolution.', 'Completion diagnostic:', 'hello.sh'],
      files: { 'hello.sh': greeting }, continueRebase: true },
  ],
  reviewerQuota: [implement, { ...silentReviewer, exit: 1, quotaReset: '2099-12-01T10:01:00Z' }, approveGreeting(task, 'claude')],
  repairQuota: [
    implement, request, approveGreeting(task, 'claude'),
    { ...emptyRepair, exit: 1, quotaReset: '2099-12-01T10:01:00Z' },
    { ...repair, agent: 'codex', expect: ['Mode: act-on-review.', 'px resolve --slug task-42 --actor codex'],
      px: [checkpoint('CP-1'), [...resolve('codex'), ...fix]] },
    { ...approveGreeting(task, 'claude'), expectFiles: { 'hello.sh': corrected } },
  ],
  publication,
  changed: [implement, approve, verifyFix],
} satisfies Record<string, (GoldenCall | ForgejoCall)[]>;
