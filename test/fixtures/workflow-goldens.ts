// The executable scripts for scripted CLI and web journeys. Each row is one
// expected agent launch or Forgejo request. "px" runs real commands as that agent, in order.
// No matching row means the test fails. Nothing records or updates this file.
import type { InvalidContractBlocker } from '../../src/domain/rebound-policy.js';

export interface ForgejoCall {
  forgejo: string;
  token?: string;
  body?: unknown;
  status: number;
  reply: unknown;
  disconnectAfterAcceptance?: boolean;
}

export interface GoldenCall {
  agent: 'custom' | 'codex' | 'claude';
  slug: string;
  role: 'draft' | 'execute' | 'review';
  commit?: string;
  continueRebase?: boolean;
  pauseBeforeCommands?: boolean;
  pauseAfter?: boolean | string;
  rejectPrompt?: string[];
  model?: string;
  expect: [string, ...string[]];
  px?: (string[] | { args: string[]; refusal: string | string[]; sourceRound?: number } | { args: string[]; output: string[] })[];
  expectFiles?: Record<string, string>;
  files?: Record<string, string | null>;
  owned?: boolean;
  parallelGroup?: string;
  waitForStop?: boolean;
  exitExecutor?: boolean;
  exit?: number;
  launchError?: string;
  invalidContract?: InvalidContractBlocker;
  claudeStream?: string;
  codexRollout?: readonly unknown[];
  stderr?: string;
  quotaReset?: string;
  /** Launch through the real Pi worker instead of replaying scripted commands. */
  pi?: true;
}

export const author = [
  'mission', 'author', '--goal', 'Fix the greeting', '--why', 'The greeting has a typo',
  '--scope', 'Correct hello.sh', '--out-of-scope', 'Changing the shell',
  '--criterion', 'Print Hello World', '--checkpoint', 'CP-1', '--checkpoint-text', 'Check the greeting',
  '--gate', 'bash hello.sh', '--classification', 'ai_sdlc', '--predicted', 'Small',
];

function draft(slug: string, ...px: string[][]): GoldenCall {
  return { agent: 'custom', slug, role: 'draft', expect: ['Mode: draft.', 'Mission slug: ' + slug + '\n', 'return to the parent workflow'], px };
}

const empty = draft('task-42');
const greeting = draft('task-42', author);
const repair: GoldenCall = {
  ...empty, expect: ['Contract repair:', 'mission contract is incomplete', 'px goal set',
    'px scope set', 'px criterion add', 'px gate add', 'px checkpoint plan'],
};
const failed: GoldenCall = { ...empty, exit: 2, stderr: 'Could not draft' };

export function child(title: string) {
  return ['--child', title, '--child-goal', title, '--child-why', 'Fix the greeting',
    '--child-scope', 'hello.sh', '--child-out-of-scope', 'Other scripts', '--child-criterion', title,
    '--child-checkpoint', 'CP-1', '--child-checkpoint-text', title, '--child-gate', 'bash hello.sh',
    '--child-predicted', 'Small', '--child-classification', 'ai_sdlc'];
}

export const split = ['split', ...child('Print Hello'), ...child('Add World'), '--child-depends-on', '1'];
export const large = [...author.slice(0, -1), 'Large'];
export const exception = ['risk-exception', '--slug', 'task-42', '--reason', 'One atomic shell change', '--operator', 'Fixture maintainer'];
const requireSplit: GoldenCall = { ...empty, expect: ['Contract repair:', 'px split'] };
const requireOperator: GoldenCall = { ...empty, expect: ['Contract repair:', 'px risk-exception'] };

function databaseDraft(slug: string): GoldenCall {
  const request = draft(slug);
  return { ...request, expect: [...request.expect, 'exact database record from `px status ' + slug + '`'] };
}

const featureFiles = { 'hello.sh': 'echo Helo World\n' };

export function implementGreeting(slug: string): GoldenCall {
  return {
    agent: 'custom', slug, role: 'execute',
    expect: ['Mode: execute after lock.', 'Slug: ' + slug, 'The parent owns authoritative gate execution and review entry.'],
    files: { 'hello.sh': 'echo Hello World\n' },
    px: [
      ['checkpoint', 'record', '--name', 'CP-1', '--criterion', 'Print Hello World', '--evidence', 'hello.sh:1', '--next', 'Review the greeting'],
      ['mission', 'mark-complete', '--all'],
    ],
  };
}

export function approveGreeting(slug: string, agent: GoldenCall['agent'] = 'codex'): GoldenCall {
  return {
    agent, slug, role: 'review',
    expect: ['Mode: review.', 'Mission: ' + slug, 'After PX accepts your verdict, return to the parent workflow'],
    px: [['review', '--submit-review', 'approve', '--slug', slug, '--actor', agent, '--message', 'Greeting verified']],
  };
}

export const goldens = {
  noCalls: [],

  // Intake and preflight
  greeting: [greeting],
  backlog: [{
    ...greeting, expect: [...greeting.expect, 'Backlog task:', 'px mission author', 'do not transition it yourself'],
  }],
  newIdentity: [{ ...databaseDraft('px-0001'), px: [author] }],
  classify: [empty, { ...greeting, expect: ['Focused repair:', 'px classification set'] }],
  bug: [
    greeting,
    { ...empty, expect: ['Contract repair:', 'px repro set', 'px provenance set'],
      px: [['repro', 'set', '--test', 'test/greeting.test.ts']] },
    { ...empty, expect: ['Contract repair:', 'px provenance set'], px: [
      ['provenance', 'set', '--root-cause', 'A typo in hello.sh', '--evidence', 'Observed the misspelling in hello.sh:1', '--unresolved'],
    ] },
  ],

  // Recovery
  repairContract: [empty, { ...repair, px: [author] }],
  incomplete: [empty, repair, repair],
  fallback: [failed, { ...greeting, agent: 'codex' }],
  retry: [failed, { ...failed, agent: 'codex' }, greeting],

  // Wave planning
  splitTask: [{ ...draft('task-42', large, split), owned: true }, databaseDraft('task-42.01')],
  splitAdhoc: [draft('px-0001', large, split), databaseDraft('px-0001.01')],
  invalidSplit: [draft('task-42', large), requireSplit, requireSplit],
  operatorOnly: [
    { ...empty, owned: true, px: [large, { args: exception, refusal: 'direct operator' }] },
    requireOperator, requireOperator, empty,
  ],

  // Worktree edits
  deleteTask: [{ ...greeting, files: { 'backlog/tasks/task-42 - correct-the-greeting.md': null } }],
  obsoleteContract: [{ ...greeting, files: { 'MISSION.md': '# Obsolete contract' } }],
  extraFile: [{ ...greeting, files: { 'röst (one).txt': 'agent notes' } }],

  // The feature branch supplies the file before either agent starts.
  featureGreeting: [
    { ...greeting, expectFiles: featureFiles },
    { ...implementGreeting('task-42'), expectFiles: featureFiles },
    approveGreeting('task-42'),
  ],
  webGreeting: [
    { ...databaseDraft('px-0001'), px: [author], owned: true },
    implementGreeting('px-0001'),
    approveGreeting('px-0001'),
  ],
} satisfies Record<string, (GoldenCall | ForgejoCall)[]>;

export const setupHook = 'test "$PWD" = "$PRE_DRAFT_HOOK_WORKTREE" && test "$PRE_DRAFT_HOOK_SLUG" = task-42 && echo "reused 8, downloaded 0"';

export const failedHook = 'echo missing-lockfile >&2 && exit 7';
