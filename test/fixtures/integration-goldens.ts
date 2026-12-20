import { approveGreeting, goldens, type GoldenCall } from './workflow-goldens.js';

export const original = 'echo Helo World\n';
export const corrected = 'echo Hello World\n';

const review = approveGreeting('task-42');

export const repaired = 'printf "Hello World\\n"\n';
export const resolved = corrected + 'echo Other Work\n';
const repair: GoldenCall = {
  agent: 'custom', role: 'execute', slug: 'task-42',
  expect: ['Mode: act-on-review.', 'CP-2 — format', 'CP-3 — newline', 'first-defect', 'second-defect', 'Parallix runs the configured integration verification'],
};
const retry: GoldenCall = { ...repair, expect: [...repair.expect, 'completed with no protocol output'] };
const conflict: GoldenCall = {
  agent: 'custom', role: 'execute', slug: 'task-42',
  expect: ['Mode: rebase conflict-resolution.', 'Captured mission branch: mission/task-42', 'Resolved local rebase base: main', '  - hello.sh'],
};
const incomplete: GoldenCall = { ...conflict, expect: [...conflict.expect, 'Completion diagnostic:', 'Unmerged: hello.sh'] };

export const integrationGoldens = {
  noCalls: goldens.noCalls,
  conflict: [
    conflict, incomplete, incomplete,
    { ...review, expectFiles: { 'hello.sh': resolved + '# manual correction\n' } },
  ],
  gateRepair: [
    repair, retry, retry,
    {
      ...repair, expectFiles: { 'hello.sh': corrected }, files: { 'hello.sh': repaired }, commit: 'Use printf for the greeting',
      px: [
        ['checkpoint', 'record', '--name', 'CP-2', '--criterion', 'Print Hello World', '--evidence', 'hello.sh:1', '--next', 'Verify printf'],
        ['checkpoint', 'record', '--name', 'CP-3', '--criterion', 'Print Hello World', '--evidence', 'hello.sh:1', '--next', 'Verify newline'],
        ['resolve', '--slug', 'task-42', '--actor', 'custom', '--finding', 'TESTS', '--fixed', 'Committed printf in hello.sh'],
      ],
    },
    { ...review, expectFiles: { 'hello.sh': repaired } },
  ],
} satisfies Record<string, GoldenCall[]>;

// The base mirror is already current. A stale mission lease requires a refresh.
// A 409 must be verified against both remote SHAs before deleting the branch.
export function publishLanded(root: string, landed: string, tip: string) {
  const branch = 'mission/task-42';
  const remote = 'https://custom:fixture-token@forgejo.invalid/fixture/repo.git';
  const lookup = { forgejo: 'GET /pulls/main/' + branch, status: 200, reply: { number: 17, state: 'open' } };
  const git = (...args: string[]) => ({ forgejo: 'git ' + args[0], reply: '', body: ['-C', root, ...args], status: 0 });
  const fetch = (ref: string) => git('fetch', remote, `+refs/heads/${ref}:refs/remotes/review/${ref}`);
  const push = (...args: string[]) => ({
    forgejo: 'git push', reply: '', body: ['-c', `remote.${remote}.fetch=+refs/heads/*:refs/remotes/review/*`, '-C', root, 'push', remote, ...args],
    status: 0,
  });
  const lease = push('--force-with-lease=refs/heads/' + branch + ':' + tip, landed + ':refs/heads/' + branch);
  return [
    lookup, { ...lookup, forgejo: 'GET /pulls/17' },
    { forgejo: 'GET /pulls?state=open&page=1&limit=50&sort=recentupdate&direction=desc', status: 200, reply: [] },
    lookup, { forgejo: 'GET /pulls/17/reviews', status: 200, reply: [] },
    lookup, fetch('main'), push(landed + ':refs/heads/main'), fetch(branch),
    { ...lease, status: 1, reply: ' ! [rejected] mission/task-42 (stale info)' },
    { ...git('ls-remote', '--exit-code', '--refs', remote, 'refs/heads/' + branch), status: 2 },
    fetch(branch), lease,
    { forgejo: 'POST /pulls/17/merge', status: 409, reply: {}, body: {
      Do: 'manually-merged', MergeCommitID: landed, head_commit_id: landed, delete_branch_after_merge: true,
    } },
    { forgejo: 'GET /pulls/17', status: 200, reply: { head: { sha: landed }, base: { sha: landed } } },
    git('push', remote, '--delete', branch),
  ];
}
