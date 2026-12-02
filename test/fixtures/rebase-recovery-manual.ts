/** Disposable public CLI/tmux observation. Run: npx tsx test/fixtures/rebase-recovery-manual.ts */
// Set PARALLIX_MANUAL_REBASE_SCENARIO=approved-conflict to replay the stale approval recovery.
// Set PARALLIX_MANUAL_REBASE_CLI to an absolute px wrapper path to exercise an installed CLI.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SqliteDatabaseAdapter } from '../../src/adapters/sqlite/database-adapter.js';
import { SqliteMigrationRunner, loadDefaultMigrations } from '../../src/adapters/sqlite/migration-runner.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { resolveCanonicalRepositoryId } from '../../src/adapters/git/repository-identity.js';
import { fixtureMission } from './mission-builders.js';
import { resolveFixturePxEntry } from './source-cli-bundle.js';
import { agentFamily } from '../../src/domain/agents.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, startReview } from '../../src/domain/review.js';
import type { ReviewRoundSummary } from '../../src/application/projections/review-history.js';
import type { ApprovalCoverage } from '../../src/domain/approval-coverage.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { prepareTmuxLaunch } from '../../src/adapters/process/tmux-host.js';
import { missionTerminalIdentity } from '../../src/adapters/process/mission-terminal-identity.js';
import { missionCommandTarget } from '../../src/composition/mission-command-context.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'px-rebase-manual-'));
const base = path.join(root, 'repo');
const approvedConflict = process.env.PARALLIX_MANUAL_REBASE_SCENARIO === 'approved-conflict';
const slug = approvedConflict ? 'px-97780' : 'task-97780';
const worktree = `${base}-${slug}`;
const traceDir = path.join(worktree, '.workflow', 'rebase-fixture');
const home = path.join(root, 'home');
const bin = path.join(root, 'bin');
const installedCli = process.env.PARALLIX_MANUAL_REBASE_CLI;
const cliLabel = installedCli ?? 'px';
let cli = path.resolve('build/px.mjs');
const database = new SqliteDatabaseAdapter();
const env = { HOME: root, PARALLIX_HOME: home, PRIMARY_WORKTREE: base,
  PATH: `${bin}:${process.env.PATH}`, PARALLIX_NO_TUI: '1', SHELL: '/bin/bash', PARALLIX_MISSION_TERMINAL: slug };
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const write = (cwd: string, file: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
  fs.writeFileSync(path.join(cwd, file), body);
};
const invoke = (...args: string[]) => {
  const result = spawnSync(installedCli ?? process.execPath, installedCli ? args : [cli, ...args],
    { cwd: base, env, encoding: 'utf8', timeout: 30_000 });
  if (!args.includes('--json')) {
    console.log(JSON.stringify({ command: [cliLabel, ...args], status: result.status, stdout: result.stdout, stderr: result.stderr }));
  }
  return result;
};

function observedStatus() {
  const args = ['status', slug, '--json'];
  const result = invoke(...args);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const { missionStatus, review } = JSON.parse(result.stdout) as {
    missionStatus: string;
    review: { round: number; disposition: string | null; approvalCoverage: ApprovalCoverage | null; history: ReviewRoundSummary[] } | null;
  };
  assert.ok(review, 'px status must report the persisted review');
  const { round: reviewRound, disposition: reviewDisposition, approvalCoverage, history: reviewHistory } = review;
  console.log(JSON.stringify({ command: [cliLabel, ...args], status: result.status, missionStatus, review }));
  return { missionStatus, reviewRound, reviewDisposition, approvalCoverage, reviewHistory };
}

async function checkApprovedConflict(approvedRevision: string) {
  const before = observedStatus();
  assert.equal(before.missionStatus, 'integration');
  assert.equal(before.reviewRound, 1);
  assert.equal(before.reviewDisposition, 'APPROVED');
  assert.equal(before.approvalCoverage?.kind, 'covers');

  const stopped = invoke('rebase', slug);
  assert.equal(stopped.status, 1, stopped.stdout + stopped.stderr);
  assert.match(stopped.stdout + stopped.stderr, /Rebase paused on conflicts/);
  assert.match(stopped.stdout + stopped.stderr, /Agent \(codex\) exited with status 17/);
  const rebasedRevision = git(worktree, 'rev-parse', 'HEAD');
  assert.notEqual(rebasedRevision, approvedRevision);
  assert.equal(git(worktree, 'diff', '--name-only', '--diff-filter=U'), '');
  assert.deepEqual(fs.readFileSync(path.join(traceDir, 'launches'), 'utf8').trim().split('\n'), ['launched']);
  const afterStop = observedStatus();
  assert.equal(afterStop.missionStatus, 'integration');
  assert.equal(afterStop.reviewRound, 1);
  assert.equal(afterStop.reviewDisposition, 'APPROVED');
  assert.deepEqual(afterStop.approvalCoverage, { kind: 'stale', round: 1, approvedRevision, landedRevision: rebasedRevision, recorded: null });

  const reason = 'Conflict resolution changed the approved patch';
  const recovered = invoke('revoke-review', '--slug', slug, '--decision', '1', '--reason', reason, '--operator', 'fixture-operator');
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  const afterRecovery = observedStatus();
  assert.equal(afterRecovery.missionStatus, 'review');
  assert.equal(afterRecovery.reviewRound, 2);
  assert.equal(afterRecovery.reviewDisposition, null);
  assert.equal(afterRecovery.approvalCoverage, null);
  assert.equal(afterRecovery.reviewHistory[0]?.decidedRevision, approvedRevision);
  assert.equal(afterRecovery.reviewHistory[0]?.revocation?.by, 'fixture-operator');
  assert.equal(afterRecovery.reviewHistory[0]?.revocation?.reason, reason);
  assert.equal(afterRecovery.reviewHistory[1]?.startRevision, rebasedRevision);

  await database.open({ path: path.join(home, 'parallix.db') });
  const history = await database.query<{ event_data: string }>("SELECT event_data FROM operational_history WHERE event_type = 'flow.rebase' ORDER BY id");
  const rebase = history.map(row => JSON.parse(row.event_data)).filter(row => row.missionId === slug);
  assert.deepEqual(rebase.map(row => row.outcome), ['running', 'conflict', 'failed']);
  assert.deepEqual(rebase.at(-1)?.failureReason, { version: 1, code: 'git-conflict', source: 'git',
    context: { operation: 'rebase', resolver: 'codex', exitCode: 17 } });
  const lanes = await database.query('SELECT from_status, to_status, trigger FROM board_lane_events WHERE mission_id = ? ORDER BY id', [slug]);
  assert.deepEqual(lanes.map(row => ({ ...row })), [
    { from_status: 'integration', to_status: 'review', trigger: 'revoke-approval' },
  ]);
  console.log('PASS wr-rebase-conflict-with-stale-approval', JSON.stringify(lanes));
}

let terminal: ReturnType<typeof prepareTmuxLaunch> | undefined;
try {
  if (!installedCli && (approvedConflict || !fs.existsSync(cli))) { cli = (await resolveFixturePxEntry(root)).entry; }
  fs.mkdirSync(base); fs.mkdirSync(home); fs.mkdirSync(bin);
  git(base, 'init', '-qb', 'main'); git(base, 'config', 'user.email', 'manual@example.invalid'); git(base, 'config', 'user.name', 'Manual');
  write(base, '.gitignore', '.workflow/\n');
  write(base, 'shared.txt', 'base\n');
  write(base, 'workflow.config.json', JSON.stringify({ adapters: {
    terminal: { host: 'pipe' }, verification: { command: 'pwd; test -f repaired' },
    ...(approvedConflict ? { review: { provider: 'none' } } : {}),
  } }));
  git(base, 'add', '.'); git(base, 'commit', '-qm', 'base');
  git(base, 'worktree', 'add', '-qb', `mission/${slug}`, worktree);
  write(worktree, 'shared.txt', 'mission one\n'); git(worktree, 'commit', '-qam', 'first mission intent');
  write(worktree, 'shared.txt', 'mission two\n'); git(worktree, 'commit', '-qam', 'second mission intent');
  write(base, 'shared.txt', 'new main\n'); git(base, 'commit', '-qam', 'new main behavior');
  const baseHead = git(base, 'rev-parse', 'HEAD');
  const baseStatus = git(base, 'status', '--porcelain');
  const previousCwd = process.cwd();
  process.chdir(base);
  try { assert.equal(missionCommandTarget('verify', [], base, resolveConfiguration(env)), worktree); }
  finally { process.chdir(previousCwd); }
  await database.open({ path: path.join(home, 'parallix.db') });
  await new SqliteMigrationRunner(database).applyPending(loadDefaultMigrations());
  const approvedRevision = git(worktree, 'rev-parse', 'HEAD');
  const implementer = agentFamily('codex');
  const reviewer = agentFamily('claude');
  const approved = approvedConflict ? applyReviewerCommand(startReview({
    change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' },
    revision: changeRevision(approvedRevision),
  }, reviewer, implementer, '2026-09-20T10:00:00.000Z',
  ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' })), {
    type: 'approve', revision: changeRevision(approvedRevision), decidedAt: '2026-09-20T11:00:00.000Z',
    comment: null, source: { kind: 'local' },
  }) : null;
  await new SqliteMissionStore(database).save(fixtureMission(slug, {
    repositoryId: resolveCanonicalRepositoryId(base), assignee: implementer, review: approved,
    ...(approvedConflict ? { status: 'integration' } : {}),
    checkpoints: [], brief: { goal: 'Manual recovery', why: 'Observe public interfaces', scope: 'disposable files', outOfScope: ['real state'] },
  }), null);
  await database.close();
  // Controlled implementer boundary: preserve both intents after semantic inspection
  // of this known fixture. Finish successive pauses within a finite budget.
  write(bin, 'codex', `#!/bin/sh
while [ $# -gt 0 ] && [ "$1" != "--cd" ]; do shift; done
[ $# -gt 0 ] || exit 0
cd "$2" || exit 1
mkdir -p .workflow/rebase-fixture || exit 1
echo launched >> .workflow/rebase-fixture/launches
for pause in 1 2 3 4 5; do
  git diff --name-only --diff-filter=U >> .workflow/rebase-fixture/conflicts
  printf 'new main\\nmission one\\nmission two\\n' > shared.txt
  touch repaired
  git add shared.txt repaired
  GIT_EDITOR=true git rebase --continue && exit ${approvedConflict ? 17 : 0}
  [ -n "$(git diff --name-only --diff-filter=U)" ] || exit 1
done
exit 1
`);
  fs.chmodSync(path.join(bin, 'codex'), 0o755);
  if (installedCli) {
    fs.symlinkSync(installedCli, path.join(bin, 'px'));
  } else {
    write(bin, 'px', `#!/bin/sh\nexec '${process.execPath}' '${cli}' "$@"\n`);
    fs.chmodSync(path.join(bin, 'px'), 0o755);
  }
  if (approvedConflict) { await checkApprovedConflict(approvedRevision); }
  else { await checkExistingRecovery(); }
  assert.equal(git(base, 'rev-parse', 'HEAD'), baseHead); assert.equal(git(base, 'status', '--porcelain'), baseStatus);
  assert.equal(git(base, 'branch', '--show-current'), 'main');
  assert.equal(fs.existsSync(path.join(worktree, 'backlog')), false);
} finally {
  if (terminal) { spawnSync('tmux', ['-S', terminal.socketPath, 'kill-server'], { timeout: 5000 }); terminal.cleanup(); }
  try { await database.close(); }
  finally { fs.rmSync(root, { recursive: true, force: true }); }
}

async function checkExistingRecovery() {
  const failed = invoke('verify', worktree);
  assert.notEqual(failed.status, 0, 'unrepaired fixture gate must fail');
  const result = invoke('rebase', slug);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(git(worktree, 'diff', '--name-only', '--diff-filter=U'), '');
  assert.equal(fs.existsSync(git(worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'rebase-merge')), false);
  assert.equal(git(worktree, 'status', '--porcelain'), '');
  assert.equal(fs.readFileSync(path.join(worktree, 'shared.txt'), 'utf8'), 'new main\nmission one\nmission two\n');
  assert.ok(fs.readFileSync(path.join(traceDir, 'conflicts'), 'utf8').trim().split('\n').length >= 2);
  assert.equal(fs.readFileSync(path.join(traceDir, 'launches'), 'utf8').trim().split('\n').length, 1);
  assert.doesNotMatch(result.stdout + result.stderr, /infrastructure|attempt 2\/2/i);
  assert.equal(invoke('verify', worktree).status, 0, 'repaired fixture gate must pass');
  // Make interactive rc reproduce the incident's base checkout cwd.
  write(root, '.bashrc', `cd '${base}'\n`);
  const configuration = resolveConfiguration(env);
  terminal = prepareTmuxLaunch({ identity: missionTerminalIdentity({ repositoryKey: 'manual', missionId: slug }),
    runId: 'workflow-00000000-0000-4000-8000-000000097780', spawnIndex: 0, command: '/bin/true', args: [], cwd: base, env }, { configuration });
  const host = spawnSync(terminal.command, terminal.args, { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(host.status, 0, host.stderr);
  const report = path.join(root, 'console-result');
  const wrapper = path.join(path.dirname(terminal.socketPath), terminal.sessionName, 'console-bin/px');
  const command = `${wrapper} rebase ${slug} > '${report}' 2>&1; echo $? > '${report}.exit'`;
  const tmux = (...args: string[]) => spawnSync('tmux', ['-S', terminal!.socketPath, ...args], { encoding: 'utf8', timeout: 5000 });
  assert.equal(tmux('send-keys', '-t', `=${terminal.sessionName}:console`, '-l', command).status, 0);
  tmux('send-keys', '-t', `=${terminal.sessionName}:console`, 'Enter');
  for (let i = 0; i < 100 && !fs.existsSync(`${report}.exit`); i++) { await new Promise(resolve => setTimeout(resolve, 100)); }
  assert.equal(fs.readFileSync(`${report}.exit`, 'utf8').trim(), '0', fs.readFileSync(report, 'utf8'));
  console.log('TMUX', fs.readFileSync(report, 'utf8'));
  for (const [index, args] of [ ['active', slug, '--execute'], ['review', slug, '--submit'], ['review', slug] ].entries()) {
    const output = `${report}-${index}`;
    const invocation = `${wrapper} ${args.join(' ')} > '${output}' 2>&1; echo $? > '${output}.exit'`;
    tmux('send-keys', '-t', `=${terminal.sessionName}:console`, '-l', invocation);
    tmux('send-keys', '-t', `=${terminal.sessionName}:console`, 'Enter');
    for (let i = 0; i < 200 && !fs.existsSync(`${output}.exit`); i++) { await new Promise(resolve => setTimeout(resolve, 100)); }
    const text = fs.readFileSync(output, 'utf8');
    console.log('TMUX PREFLIGHT', JSON.stringify({ args, status: fs.readFileSync(`${output}.exit`, 'utf8'), output: text }));
    assert.equal(fs.readFileSync(`${output}.exit`, 'utf8').trim(), '1', 'fixture admission blockers remain enforced');
    assert.doesNotMatch(text, /Unknown flag|current branch.*main|Backlog context: does not resolve|Inherited workflow does not own/);
    assert.match(text, /preflight|checkpoint|criterion|criteria|gate|review/i);
  }
  console.log('PASS: database-only CLI rebase, successive pauses, repaired fixture gate, generated px wrapper in real tmux, clean completion, unchanged base');
}
