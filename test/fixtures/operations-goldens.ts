import { approveGreeting, implementGreeting, type GoldenCall } from './workflow-goldens.js';

export interface LeadDecision {
  decision: 'escalate';
  slug: string;
  diagnostic: string;
}

const implement = implementGreeting('task-42');
const approve = approveGreeting('task-42');
const unavailable: GoldenCall = {
  agent: 'custom', role: 'execute', slug: 'task-42', expect: ['Mode: execute after lock.', 'Slug: task-42'],
  exit: 1, stderr: 'Worker unavailable',
};
const broken = { ...implement, files: { 'hello.sh': 'exit 1\n' } };
const repair: GoldenCall = {
  agent: 'custom', role: 'execute', slug: 'task-42', expect: ['bash hello.sh', 'CP-2'],
  expectFiles: broken.files,
};
const interrupted = { ...repair, exit: 1, stderr: 'Worker unavailable' };

export const operations = {
  repeatedFailure: [
    unavailable, unavailable,
    { decision: 'escalate', slug: 'task-42', diagnostic: 'Worker unavailable' },
  ],
  contractStop: [
    broken,
    { ...repair, px: [
      { args: ['review', 'task-42', '--submit'], refusal: 'Follow the dedicated repair prompt for required evidence, commits or an operator stop.' },
      ['checkpoint', 'report-invalid-contract', '--name', 'CP-2',
      '--command', 'bash hello.sh', '--diagnostic', 'Missing design decision',
      '--authority-reason', 'Needs operator', '--proposed-correction', 'Use shell'],
      { args: ['checkpoint', 'correct-invalid-contract', '--name', 'CP-2', '--operator', 'Maintainer',
        '--decision', 'Keep the declared shell check', '--evidence', 'hello.sh:1'],
        refusal: 'requires a direct operator invocation' },
      { args: ['checkpoint', 'record', '--force', '--name', 'CP-2', '--criterion', 'Print Hello World',
        '--evidence', 'hello.sh:1', '--next', 'Rerun the declared gate'],
        refusal: 'requires a direct operator invocation' }] },
  ],
  retainedGate: [
    broken, interrupted, interrupted,
    { ...repair, files: implement.files, px: [
      ['checkpoint', 'record', '--name', 'CP-2', '--criterion', 'Print Hello World',
        '--evidence', 'hello.sh:1', '--next', 'Rerun the declared gate'],
    ] },
    approve,
  ],
  fleet: [
    implement, { ...approve, px: [], exitExecutor: true },
    implementGreeting('task-43'), approveGreeting('task-43'),
    { ...unavailable, slug: 'task-44', expect: ['Slug: task-44'], pauseAfter: true },
    { ...approve, expectFiles: { 'hello.sh': 'echo Hello World\n' } },
  ],
  cancelDuringLaunch: [{ ...unavailable, pauseAfter: true }],
  cancelSibling: [
    { ...unavailable, px: [{ args: ['cancel', 'task-43', '--yes'], refusal: 'direct operator' }] },
  ],
  delivery: [implement, approve],
} satisfies Record<string, (GoldenCall | LeadDecision)[]>;
