import type { ForgejoCall } from './workflow-goldens.js';

function get(route: string, reply: unknown): ForgejoCall {
  return { forgejo: 'GET ' + route, status: 200, reply };
}

const lookup = get('/pulls/main/mission/task-42', { number: 17, state: 'open' });
const comments = '/issues/17/comments';
const reviews = '/pulls/17/reviews';

function discussion(notes: unknown[], decisions: { id: number }[] = []) {
  const pages = (route: string, rows: unknown[]) => [
    get(route + '?limit=50&page=1', rows),
    ...(rows.length ? [get(route + '?limit=50&page=2', [])] : []),
  ];
  return [lookup, ...pages(comments, notes), ...pages(reviews, decisions),
    ...decisions.map(({ id }) => get(reviews + '/' + id + '/comments', []))];
}

// Spell out the wire identity independently of the production marker parser.
function body(message: string, event: string, revision: string, round = 1, phase = 'reviewing') {
  return message + '\n\n---\n`[workflow-round:' + round + ', workflow-phase:' + phase + ']`' +
    '\n\nReview provenance: round ' + round + '; actor codex; revision ' + revision +
    '\n<!-- parallix-publication:task-42:' + round + ':codex:' + revision + ':reviewer_' + event + ' -->';
}

export function formalVerdict(revision: string, interruption: 'lost-response' | 'rejected'): ForgejoCall[] {
  const user = { login: 'codex' };
  const pr = [lookup, get('/pulls/17', { number: 17, state: 'open', user: { login: 'custom' }, head: { sha: revision } })];
  const note = { id: 21, user, body: body('No findings.', 'findings', revision) };
  const verdict = 'Greeting verified';
  const outcome = { id: 22, user, body: body(verdict, 'outcome', revision) };
  const accepted = { ...outcome, state: 'APPROVED', commit_id: revision };
  const otherRound = { ...accepted, id: 11, body: body(verdict, 'outcome', revision, 2) };
  const before = discussion([note], [otherRound]);
  const after = discussion([note], [otherRound, accepted]);
  const post: ForgejoCall = {
    forgejo: 'POST ' + reviews,
    body: { body: outcome.body, event: 'APPROVED', commit_id: revision },
    status: 201, reply: accepted,
  };
  const initial = [
    ...discussion([]), ...discussion([]), lookup,
    { forgejo: 'POST ' + comments, body: { body: note.body }, status: 201, reply: note },
    ...pr, ...before, ...before, ...pr,
  ];
  if (interruption === 'rejected') {
    // The note exists, but the only visible verdict belongs to a different round.
    return [...initial, { ...post, status: 503, reply: { message: 'Review unavailable' } },
      ...before, ...pr, ...before, ...before, ...pr, post];
  }
  // Both obligations already have provider evidence.
  return [...initial, { ...post, disconnectAfterAcceptance: true }, ...after, ...pr, ...after];
}

// A change request takes effect locally before publication. Forgejo rejects
// formal reviews by the PR author, so only a comment can carry this verdict.
export function authorChangeRequest(revision: string): ForgejoCall[] {
  const user = { login: 'codex' };
  const pr = [lookup, get('/pulls/17', { number: 17, state: 'open', user, head: { sha: revision } })];
  const note = { id: 21, user, body: body('## F1: Quote the greeting\n\nLocation: hello.sh:1\n\n## F2: Replace the shell', 'findings', revision, 1, 'fixing') };
  const outcome = { id: 22, user, body: body('Verdict: request-changes\n\nTwo concerns', 'outcome', revision, 1, 'fixing') };
  const before = discussion([note]);
  const after = discussion([note, outcome]);
  return [
    ...discussion([]), ...discussion([]), lookup,
    { forgejo: 'POST ' + comments, body: { body: note.body }, status: 201, reply: note },
    ...pr, ...before, ...before, lookup,
    { forgejo: 'POST ' + comments, body: { body: outcome.body }, status: 201, reply: outcome, disconnectAfterAcceptance: true },
    ...after, ...pr, ...after,
  ];
}

// The repository owner publishes on behalf of the implementer. The marker
// still identifies the repair author even if the posting account changes.
export function repairPublication(revision: string) {
  const marked = (message: string, event: string) => message +
    '\n\nReview provenance: round 1; actor custom; revision ' + revision +
    '\n<!-- parallix-publication:task-42:1:custom:' + revision + ':implementer_' + event + ' -->';
  const summary = marked('fixed_items: ["F1"]\npushed_back_items: []\nparked_items: []\n\nF1: fixed — Added bang in hello.sh:1', 'round_summary');
  const disposition = marked('Autonomous review disposition: CHANGES_MADE', 'disposition');
  const posted = (login: string) => discussion([{ id: 21, user: { login }, body: summary }]);
  const confirmed = posted('fixture');
  const post = (body: string, token: string): ForgejoCall =>
    ({ forgejo: 'POST ' + comments, token, body: { body }, status: 201, reply: null });
  const decision = post(disposition, 'custom-fixture');
  const denied = { status: 403, reply: { message: 'permission denied' } };
  return {
    lost: [...discussion([]), ...discussion([]), lookup, { ...post(summary, 'fallback-token'), disconnectAfterAcceptance: true }],
    unknownAuthor: posted('?'),
    denied: [...confirmed, ...confirmed, ...confirmed, lookup, { ...decision, ...denied }],
    // The disposition is the only outstanding comment. The PR subsequently
    // disappears between lookup and update, and Forgejo refuses creation.
    retry: [...confirmed, ...confirmed, lookup, decision,
      get('http://forgejo.invalid/', null), lookup,
      get('/pulls/17', { number: 17, state: 'open', head: { sha: revision }, user: { login: 'custom' } }),
      { forgejo: 'git fetch', body: 'main', status: 0, reply: null },
      { forgejo: 'git push', status: 0, reply: null },
      lookup, { forgejo: 'GET /pulls/17', status: 404, reply: null },
      { forgejo: 'POST /pulls', body: { base: 'main', head: 'mission/task-42', title: 'task 42' }, ...denied }],
  };
}
