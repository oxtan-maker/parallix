import { complete, record } from './active-goldens.js';
import { goldens, implementGreeting, type GoldenCall } from './workflow-goldens.js';

export const slug = 'task-42';
const implementation = implementGreeting(slug);

export function approval(actor = 'codex', message = 'Greeting verified') {
  return ['review', '--submit-review', 'approve', '--slug', slug, '--actor', actor, '--message', message];
}

export const findings = ['review', '--submit-review', 'request-changes', '--slug', slug, '--actor', 'codex',
  '--message', 'Two concerns', '--finding', 'F1', '--summary', 'Quote the greeting', '--location', 'hello.sh:1',
  '--finding', 'F2', '--summary', 'Replace the shell'];

function reviewer(agent: GoldenCall['agent'], ...px: NonNullable<GoldenCall['px']>): GoldenCall {
  return {
    agent, slug, role: 'review', owned: true,
    expect: ['Mode: review.', 'Mission: task-42', 'px status task-42',
      'px review --submit-review approve --slug task-42 --actor ' + agent,
      'px review --submit-review request-changes --slug task-42 --actor ' + agent],
    expectFiles: { 'hello.sh': 'echo Hello World\n' }, px,
  };
}

const approve = reviewer('codex', approval());
const silent = reviewer('custom');

export function independentReviews(base: string): GoldenCall[] {
  return (['codex', 'claude'] as const).map(agent => {
    const call = reviewer(agent, approval(agent));
    return { ...call, parallelGroup: 'round-1', expect: [...call.expect, 'git diff ' + base + '..HEAD'] };
  });
}

const repairInterrupted: GoldenCall = {
  slug, agent: 'custom', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'], exitExecutor: true,
};

function parallelVerdict(agent: GoldenCall['agent'], args: string[]): GoldenCall {
  return { ...reviewer(agent, args), parallelGroup: 'round-1' };
}

const qualifiedImplementation = { ...implementGreeting(slug), agent: 'claude' as const };
const qualifiedVerdict = (agent: 'codex' | 'custom') => [
  'review', '--submit-review', 'request-changes', '--slug', slug, '--actor', agent,
  '--message', 'Qualified F47 collision',
  '--finding', 'F47', '--summary', `${agent} qualified concern`, '--location', 'hello.sh:1',
];
const qualifiedRepair: GoldenCall = {
  slug, agent: 'claude', role: 'execute',
  expect: ['Mode: act-on-review.', 'px resolve'],
  files: { 'hello.sh': 'echo Hello World!\n' },
  commit: 'Answer qualified findings',
  px: [['resolve', '--slug', slug, '--actor', 'claude',
    '--finding', 'codex:F47', '--disputed', 'Codex concern answered',
    '--finding', 'custom:F47', '--disputed', 'Custom concern answered']],
};
const qualifiedPreparationFailure: GoldenCall = {
  slug, agent: 'claude', role: 'execute', expect: ['IncompleteEvidence'],
  exit: 1, stderr: 'inherited agent CLI cannot start or resume',
};
const qualifiedInvalidRepair: GoldenCall = {
  ...qualifiedRepair,
  px: [['resolve', '--slug', slug, '--actor', 'claude', '--revision', 'deadbeef',
    '--finding', 'codex:F47', '--disputed', 'Codex concern answered',
    '--finding', 'custom:F47', '--disputed', 'Custom concern answered']],
};
const qualifiedRetryFailure: GoldenCall = {
  slug, agent: 'claude', role: 'execute', expect: ['Mode: act-on-review.', 'px resolve'],
  exit: 1, stderr: 'inherited agent CLI cannot start or resume',
};

const reject = parallelVerdict('claude', ['review', '--submit-review', 'request-changes', '--slug', slug, '--actor', 'claude',
  '--message', 'Clarify the example', '--finding', 'F1', '--summary', 'Document usage', '--location', 'README.md:1']);

export const reviewGoldens = {
  colliding: [implementation, parallelVerdict('codex', findings), reject, repairInterrupted],
  qualifiedCollision: [qualifiedImplementation, parallelVerdict('codex', qualifiedVerdict('codex')),
    parallelVerdict('custom', qualifiedVerdict('custom')), qualifiedRepair,
    qualifiedPreparationFailure, qualifiedPreparationFailure],
  unansweredResume: [qualifiedImplementation, parallelVerdict('codex', qualifiedVerdict('codex')),
    parallelVerdict('custom', qualifiedVerdict('custom')), { ...repairInterrupted, agent: 'claude' }],
  qualifiedRetryExhaustion: [qualifiedImplementation, parallelVerdict('codex', qualifiedVerdict('codex')),
    parallelVerdict('custom', qualifiedVerdict('custom')), qualifiedInvalidRepair,
    qualifiedRetryFailure, qualifiedRetryFailure],
  replay: [implementation,
    { ...reviewer('codex', approval(), approval()), parallelGroup: 'round-1' },
    { ...reviewer('claude'), parallelGroup: 'round-1' },
    reviewer('claude'), reviewer('claude'), reviewer('claude', approval('claude'))],
  splitDecision: [implementation, parallelVerdict('codex', approval()), reject, repairInterrupted],
  revoked: [implementation, approve, reviewer('codex', approval('codex', 'Fresh review after withdrawal'))],
  stopped: [implementation, { ...reviewer('codex'), pauseAfter: true }, approve],
  approved: [implementation, approve],
  verdictBeforeExit: [implementation, { ...approve, exit: 1, stderr: 'Reviewer disconnected after submission' }],
  correctedVerdict: [implementation, reviewer('codex',
    { args: [...approval(), '--finding', 'F1', '--summary', 'Concern'], refusal: 'approve takes no --finding' },
    { args: [...findings, '--finding', 'F1', '--summary', 'Another issue'], refusal: 'Review finding codex:F1 is duplicated' },
    { args: ['status', slug, '--json'], output: ['"phase": "reviewing"', '"decidedRevision": null', '"approvalCoverage": null'] },
    approval('codex', 'Checked and corrected'))],
  rejected: [implementation, { ...reviewer('codex', findings), exit: 1 }, repairInterrupted],
  firstReview: [{ ...implementation, exit: 1 }, {
    slug, agent: 'custom', role: 'execute',
    expect: ['FRESH-CONTEXT DIAGNOSTIC REPAIR REQUIRED', 'hello.sh', 'CP-1'],
    files: { 'hello.sh': 'echo Hello World\n', 'hello.sh.moved': null },
    px: [record('CP-1', 'hello.sh:1 restored'), complete],
  }, {
    slug, agent: 'custom', role: 'execute',
    expect: ['Retry attempt: 2/2', 'CP-2, CP-3'],
    px: [record('CP-2', 'hello.sh:1 restored'), record('CP-3', 'hello.sh:1 verified'), complete],
  }, approve],
  prepare: [...goldens.greeting, implementation],
  manual: [{ ...implementation, exit: 1 }],
  legacyPi: [implementation, { ...silent, pi: true }],
  compactedPi: [implementation, { ...silent, pi: true }],
  replicaPi: [{ ...implementation, exit: 1 }],
  resumePi: [{ ...implementation, pi: true, px: [] }, reviewer('codex', findings), { ...repairInterrupted, pi: true, exitExecutor: false }, approve],
  markerRepairs: [{ ...implementation, exit: 1 }],
  lengthPi: [implementation, { ...silent, pi: true }, { ...silent, pi: true }, { ...silent, pi: true }],
  loopingPi: [implementation, { ...silent, pi: true }, { ...silent, pi: true }, { ...silent, pi: true }],
  noVerdict: [implementation, silent, silent, silent, reviewer('custom', approval('custom'))],
  stale: [implementation, approve, {
    ...reviewer('codex',
      { args: findings, sourceRound: 1, refusal: 'stale reviewer verdict from round 1, current round is 2' },
      { args: approval(), sourceRound: 1, refusal: 'stale reviewer verdict from round 1, current round is 2' },
      approval('codex', 'New revision checked')),
    expectFiles: { 'hello.sh': 'echo "Hello World"\n' },
  }, {
    ...reviewer('codex', approval('codex', 'Disputes accepted')),
    expectFiles: { 'hello.sh': 'echo "Hello World"\n' },
  }],
} satisfies Record<string, GoldenCall[]>;
