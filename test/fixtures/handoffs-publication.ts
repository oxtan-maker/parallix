import { approveGreeting, implementGreeting, type ForgejoCall, type GoldenCall } from './workflow-goldens.js';

const task = 'task-42';
const branch = 'mission/' + task;
const token = 'custom-fixture';
const pr = { number: 17, state: 'open', title: 'Fix greeting', user: { login: 'custom' },
  html_url: 'http://forgejo.invalid/fixture/repo/pulls/17', head: { sha: '{published}' } };
const get = (route: string, reply: unknown, as = token): ForgejoCall =>
  ({ forgejo: 'GET ' + route, token: as, status: 200, reply });
const lookup = get('/pulls/main/' + branch, pr);
const details = [lookup, get('/pulls/17', pr)];
const operator = details.map(call => ({ ...call, token: 'fixture-token' }));
const reviews = get('/pulls/17/reviews', []);
const probe = { forgejo: 'GET http://forgejo.invalid/', status: 200, reply: null };
const unrelatedPr = { ...pr, number: 23, html_url: 'http://forgejo.invalid/fixture/repo/pulls/23' };
const wrongPr = [
  get('/pulls/main/' + branch, unrelatedPr, 'fixture-token'),
  get('/pulls/23', unrelatedPr, 'fixture-token'),
];
const fetchBase = { forgejo: 'git fetch', body: 'main', status: 0, reply: null };
const fetchMission = { ...fetchBase, body: branch };
const push = { forgejo: 'git push', status: 0, reply: null };
const prepare = [fetchBase, push, ...details];

function comment(message: string, kind: string) {
  return message + '\n\n---\n`[workflow-round:1, workflow-phase:reviewing]`\n\n' +
    'Review provenance: round 1; actor custom; revision {published}\n' +
    '<!-- parallix-publication:task-42:1:custom:{published}:reviewer_' + kind + ' -->';
}
const findings = comment('No findings.', 'findings');
const verdict = comment('Verdict: approve\n\nGreeting verified', 'outcome');
const post = (body: string, status: number): ForgejoCall =>
  ({ forgejo: 'POST /issues/17/comments', body: { body }, token, status, reply: null });

function discussion(...posts: string[]) {
  const comments = posts.map((body, index) => ({ id: index + 1, user: pr.user, body, created_at: '2026-01-01T00:00:00Z' }));
  return [lookup, get('/issues/17/comments?limit=50&page=1', comments),
    ...(posts.length ? [get('/issues/17/comments?limit=50&page=2', [])] : []),
    get('/pulls/17/reviews?limit=50&page=1', [])];
}
const empty = discussion();
// The author and revision match but a different round's marker cannot
// discharge this round's verdict. The POST must still happen exactly once.
const stale = verdict.replace('workflow-round:1', 'workflow-round:2')
  .replace('round 1;', 'round 2;').replace('task-42:1:', 'task-42:2:');
const previousHead = verdict.replaceAll('{published}', 'b'.repeat(40));
const otherReviewer = verdict.replaceAll('custom', 'codex');
const partial = discussion(findings, stale, previousHead, otherReviewer);
const complete = discussion(findings, stale, previousHead, otherReviewer, verdict);
const selfReview = approveGreeting(task, 'custom');
const submit = selfReview.px![0];
if (!Array.isArray(submit)) { throw new Error('Expected the approval command'); }

export const publication: (ForgejoCall | GoldenCall)[] = [
  ...operator, implementGreeting(task),
  // A competing update rejects the first lease. Refresh before retrying.
  fetchBase, { ...push, status: 1, reply: ' ! [rejected] mission/task-42 -> mission/task-42 (stale info)' },
  { forgejo: 'git ls-remote', status: 0, reply: null }, { ...fetchMission, reply: 'refresh' }, push, ...details,
  fetchBase, push, ...details, fetchMission, push,
  probe, ...operator, ...empty, ...prepare,
  { ...selfReview, px: [{ args: submit, refusal: 'Reviewer review post failed' }] },
  ...empty, ...empty, lookup, post(findings, 201), ...details,
  ...partial, ...partial, lookup, post(verdict, 503),
  // Forgejo accepted the comment before the response failed. A new
  // reviewer invocation may reconcile it, but must never post it again.
  ...complete, ...complete, ...operator,
  probe, ...wrongPr,
  // Both preparation publications see PR 17. Only the final open-PR lookup sees PR 23.
  probe, ...operator, ...prepare, ...prepare, fetchMission, push, ...wrongPr,
  probe, ...operator, ...complete, reviews, reviews, ...prepare,
  selfReview, ...complete, ...details, ...complete, ...complete, ...complete, ...operator,
];
