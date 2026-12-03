import { integrationContext } from '../../fixtures/integration-context.js';
// Real Git and SQLite contracts for approval coverage and supersession after rebase.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { evaluateTaskStatusForIntegration } from '../../../src/application/integrate/approval.js';
import { runRebaseWorkflow } from '../../../src/application/rebase-workflow.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { RevokeReviewDecisionUseCase } from '../../../src/application/revoke-review-decision-use-case.js';
import { createRebaseWorkflowPort } from '../../../src/adapters/rebase/rebase-workflow-adapter.js';
import { createIntegratePorts } from '../../../src/adapters/cli/commands/integrate.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import type { GitRunner } from '../../../src/application/ports/rebase-workflow.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { createGitChangeIdentity } from '../../../src/adapters/git/change-identity.js';
import { ensureRebaseCompletionRecorder, movementPin, readRebaseCompletions, recordCompletedFastForward } from '../../../src/adapters/git/rebase-completion-recorder.js';
import { writeJson } from '../../../src/adapters/storage/storage.js';
import { SqliteDatabaseAdapter } from '../../../src/adapters/sqlite/database-adapter.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';
import { OperationalHistoryService } from '../../../src/application/services/operational-history-service.js';
import { recordHumanReviewPass } from '../../../src/application/verification-policy/human-review-pass.js';
import { createIntegrationVerificationEvidencePort, readIntegrationGateResult, readIntegrationGateRun } from '../../../src/adapters/verification/integration-verification-proof.js';
import { VerificationReadSnapshot } from '../../../src/adapters/verification/verification-read-snapshot.js';
import { missionApprovalCoverage } from '../../../src/application/approval-coverage.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionId, missionLabels, type Mission } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, reviewStatus, startReview } from '../../../src/domain/review.js';
import { reuseFixtureGitReads, seedGit } from '../../fixtures/git-repository.js';
import { copyRepairGitMetadata, copyRepairSchema } from '../../lib/integration-repair-fixture.js';
import { mkdtemp } from '../../helpers/temp-dir.js';

const tmp = mkdtemp('task-2555-');
after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const slug = 'task-2555';
const branch = `mission/${slug}`;

function git(root: string, ...args: string[]): string {
  const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function repository(name: string, configuration?: object): { root: string; approved: string } {
  const root = path.join(tmp, name);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'importer.txt'), 'importer v1\n');
  fs.writeFileSync(path.join(root, 'contract.txt'), 'contract v1\n');
  if (configuration) { fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify(configuration)); }
  copyRepairGitMetadata(root);
  seedGit(root, [
    ['config', 'commit.gpgsign', 'false'],
    ['add', '.'], ['commit', '-qm', 'base'], ['checkout', '-qb', branch],
  ]);
  fs.writeFileSync(path.join(root, 'importer.txt'), 'importer v2\n');
  fs.writeFileSync(path.join(root, 'contract.txt'), 'contract v2\n');
  const approved = seedGit(root, [['commit', '-qam', 'mission change'], ['rev-parse', 'HEAD']]);
  if (!configuration) { backlogTransition(root); }
  return { root, approved };
}

function backlogTransition(root: string, nextBranch?: string): string {
  fs.mkdirSync(path.join(root, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'backlog', 'tasks', 'task.md'), 'status: ready-for-integration\n');
  const transition = [['add', 'backlog'], ['commit', '-qm', 'backlog transition'], ['rev-parse', 'HEAD']];
  if (nextBranch) { transition.push(['checkout', '-q', nextBranch]); }
  return seedGit(root, transition);
}

function resolveFixtureConflict(root: string): void {
  // Run the real fixture setup in one shell so coverage instrumentation does
  // not fork the Node test worker separately for every Git command.
  const prepared = spawnSync('sh', ['-e', '-s', '--', branch], { cwd: root, encoding: 'utf8', input: `
git commit -qam 'upstream absorbs importer change and edits contract'
git checkout -q "$1"
status=0
git rebase main >&2 || status=$?
printf '%s\\n' "$status"
git diff --name-only --diff-filter=U
printf '%s\\n' 'upstream contract with mission change' > contract.txt
git add contract.txt
` });
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.deepEqual(prepared.stdout.trim().split('\n'), ['1', 'contract.txt'], prepared.stderr);
}

async function approvedMission(root: string, approved: string) {
  const database = new SqliteDatabaseAdapter();
  const databasePath = path.join(root, '..', `${path.basename(root)}.db`);
  copyRepairSchema(databasePath);
  await database.open({ path: databasePath });
  const store = new SqliteMissionStore(database);
  const review = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: branch, targetBranch: 'main' }, revision: changeRevision(approved) },
    agentFamily('custom'), agentFamily('codex'), '2026-09-22T00:00:00Z',
    ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('custom')], strategy: 'random' }),
  ), { type: 'approve', revision: changeRevision(approved), decidedAt: '2026-09-22T00:01:00Z', comment: null, source: { kind: 'local' } });
  const mission = {
    id: missionId(slug), repositoryId: repositoryId('repo'), title: 'Stale approval', labels: missionLabels([]),
    status: 'integration', closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review, netEngineeringLines: null,
  } as Mission;
  await store.save(mission, null);
  return { database, store };
}

async function rebase(root: string, store: SqliteMissionStore, gitFn?: GitRunner): Promise<number> {
  let code = -1;
  const port = createRebaseWorkflowPort({
    cwd: root,
    gitFn,
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: root, baseWorktree: root }),
    inferSlugFn: () => slug,
    findMissionDirFn: () => null,
    resolveTaskFileFn: () => ({ matches: [], reason: 'missing' as const,  ok: false as const }),
    isForgejoReviewEnabledFn: () => false,
    exitFn: (exitCode: number) => { code = exitCode; },
    missionServicesFn: async () => ({ store, lifecycle: new MissionLifecycleService(store) }),
  });
  await runRebaseWorkflow([slug], port);
  return code;
}

test('a completed conflict rebase carries the judged approval when upstream absorbs a reviewed hunk (TASK-2875)', async t => {
  const gate = { key: 'unit', command: 'true' };
  const { root, approved } = repository('conflict-carry', { adapters: {
    verification: { command: 'true', integrationCoverage: { command: 'true', checks: { unit: ['unit'] } } },
    gates: { preIntegration: [gate] },
  } });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(`${root}.db`, { force: true });
  });
  reuseFixtureGitReads(t, root);
  const { database, store } = await approvedMission(root, approved);
  try {
    const loaded = await store.load(missionId(slug));
    assert.equal(loaded.kind, 'found');
    const history = new OperationalHistoryService(new SqliteOperationalHistoryRepository(database));
    await recordHumanReviewPass(loaded.mission, approved, 'Reviewed by the operator', pass => history.recordHumanReviewPass(pass));
    const run = await createIntegrationVerificationEvidencePort().start(root, [gate], { missionId: missionId(slug), operatorInvocation: false });
    assert.equal(await run?.complete([{ ...gate, exitCode: 0 }], 'passed'), true);
    const receipt = readIntegrationGateResult(root);
    assert.equal(receipt?.status, 'passed');
    assert.equal(receipt.revision, approved);
    const transition = backlogTransition(root, 'main');

    fs.writeFileSync(path.join(root, 'importer.txt'), 'importer v2\n');
    fs.writeFileSync(path.join(root, 'contract.txt'), 'upstream contract\n');
    resolveFixtureConflict(root);
    assert.equal(await rebase(root, store), 0);
    const candidate = git(root, 'rev-parse', 'HEAD');
    const snapshot = new VerificationReadSnapshot();
    const identity = createGitChangeIdentity(root, snapshot.git, { snapshotBranchHeads: true });
    const approvedPatch = identity.changeIdentity(approved, 'main');
    const candidatePatch = identity.changeIdentity(candidate, 'main');
    assert.ok(approvedPatch && candidatePatch);
    assert.notEqual(approvedPatch, candidatePatch);
    assert.deepEqual(readIntegrationGateRun(root, undefined, snapshot), {
      ...receipt, current: false, carried: [{ from: transition, to: candidate }],
    });
    const after = await store.load(missionId(slug));
    assert.equal(after.kind, 'found');
    assert.deepEqual(missionApprovalCoverage(after.mission.review, identity), { kind: 'covers', round: 1, approvedRevision: approved });
  } finally {
    await database.close();
  }
});

test('completed rebase lineage rejects substantive gaps, a different checkout and missing records (TASK-2879)', t => {
  const { root, approved } = repository('lineage-boundaries');
  const other = path.join(tmp, 'other-checkout');
  t.after(() => {
    fs.rmSync(other, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const identity = createGitChangeIdentity(root);
  const covers = (from: string, to: string) => identity.completedRebaseCovers?.(from, to, branch);
  const rebaseOntoNewUpstream = (name: string) => {
    git(root, 'checkout', '-q', 'main');
    fs.writeFileSync(path.join(root, name), `${name}\n`);
    return seedGit(root, [
      ['add', name], ['commit', '-qm', name], ['checkout', '-q', branch],
      ['rebase', '-q', 'main'], ['rev-parse', 'HEAD'],
    ]);
  };
  ensureRebaseCompletionRecorder(root, { writeJson });
  const first = rebaseOntoNewUpstream('first-upstream');
  assert.equal(covers(approved, first), true);
  // The installed hook pins its record to the branch update it followed, in a primary checkout too.
  const hooked = readRebaseCompletions(root).at(-1)!;
  const rows = fs.readFileSync(path.join(root, '.git', 'logs', 'refs', 'heads', branch), 'utf8').split('\n');
  const row = rows.findLastIndex(line => line.startsWith(`${hooked.from} ${hooked.to} `));
  assert.ok(row >= 0, 'the branch reflog holds the rebase update');
  assert.equal(hooked.movement, movementPin(rows[row], row + 1));
  fs.writeFileSync(path.join(root, 'importer.txt'), 'substantive edit outside rebase\n');
  const edited = seedGit(root, [['commit', '-qam', 'substantive gap'], ['rev-parse', 'HEAD']]);
  assert.equal(covers(approved, edited), false, 'edit after the first rebase');
  const second = rebaseOntoNewUpstream('second-upstream');
  // These probes share one read of the settled checkout. Later mutations use live reads.
  const settled = createGitChangeIdentity(root, new VerificationReadSnapshot().git);
  assert.equal(settled.completedRebaseCovers?.(approved, second, branch), false, 'substantive gap between otherwise completed rebases');
  assert.equal(settled.completedRebaseCovers?.(first, second, branch), false, 'substantive gap before the second rebase');
  assert.equal(settled.completedRebaseCovers?.(edited, second, branch), true);
  assert.equal(settled.completedRebaseCovers?.(edited, second, branch, first), false, 'gap at superseding revision');

  const rebaseDirectory = path.join(root, '.git', 'rebase-merge');
  fs.mkdirSync(rebaseDirectory);
  assert.equal(covers(edited, second), false, 'unfinished rebase');
  fs.rmdirSync(rebaseDirectory);
  git(root, 'checkout', '-qb', 'another-branch');
  assert.equal(covers(edited, second), false, 'wrong attached branch');
  git(root, 'worktree', 'add', '-q', other, branch);
  assert.equal(createGitChangeIdentity(other).completedRebaseCovers?.(edited, second, branch), false, 'same branch in another worktree');
  seedGit(root, [['worktree', 'remove', other], ['checkout', '-q', branch]]);
  const records = path.join(root, '.git', 'parallix', 'rebase-completions.jsonl');
  fs.writeFileSync(records, 'unreadable\n');
  assert.equal(covers(edited, second), false);
  fs.unlinkSync(records);
  assert.equal(covers(edited, second), false);
});

test('px rebase records an unproven patch-changing move, keeping the approval in history', async () => {
  const { root, approved } = repository('stale');
  // A dependency landed half of the mission's change on main first.
  git(root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(root, 'contract.txt'), 'contract v2\n');
  git(root, 'commit', '-qam', 'dependency landed');
  git(root, 'checkout', '-q', branch);
  const { database, store } = await approvedMission(root, approved);
  try {
    assert.equal(await rebase(root, store), 0);
    const head = git(root, 'rev-parse', 'HEAD');
    const loaded = await store.load(missionId(slug));
    assert.equal(loaded.kind, 'found');
    const review = loaded.mission.review!;
    // Recorded, not stood down: same lane, same single approved round, no finding owed.
    assert.equal(loaded.mission.status, 'integration');
    assert.equal(review.rounds.length, 1);
    assert.equal(reviewStatus(review), 'approved');
    const decision = review.rounds[0].decision;
    assert.equal(decision?.kind, 'approved');
    assert.equal(review.rounds[0].subject.revision, approved);
    assert.equal(decision?.kind === 'approved' && decision.supersession?.supersedingRevision, head);
    assert.equal(decision?.kind === 'approved' && decision.supersession?.recordedBy, 'px rebase');
    const rows = await database.query<{ n: number }>('SELECT COUNT(*) AS n FROM mission_review_rounds WHERE mission_id = ?', [slug]);
    assert.equal(rows[0].n, 1);

    // The operator stands it down through the TASK-2543 path: a new round for the new revision.
    const revoked = await new RevokeReviewDecisionUseCase(store, new MissionLifecycleService(store)).execute({
      slug, round: 1, reason: 'The rebase replaced the approved revision', operator: 'operator', occurredAt: '2026-09-22T02:00:00Z', expectedVersion: loaded.version,
    });
    assert.equal(revoked.status, 'completed', revoked.error?.message ?? '');
    const reviewed = await store.load(missionId(slug));
    assert.equal(reviewed.kind === 'found' && reviewed.mission.status, 'review');
    const rounds = reviewed.kind === 'found' ? reviewed.mission.review!.rounds : [];
    assert.equal(rounds.length, 2);
    assert.equal(rounds[0].subject.revision, approved);
    assert.equal(rounds[0].decision?.kind === 'approved' && rounds[0].decision.supersession?.supersedingRevision, head);
    assert.equal(rounds[1].subject.revision, head);
    assert.equal(rounds[1].decision, null);
  } finally {
    await database.close();
  }
});

test('an integration-time clean rebase verifies that the approved change still covers the branch', async () => {
  const { root, approved } = repository('covers');
  git(root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(root, 'unrelated.txt'), 'unrelated\n');
  seedGit(root, [['add', '.'], ['commit', '-qm', 'unrelated main work'], ['checkout', '-q', branch]]);
  const { database, store } = await approvedMission(root, approved);
  const messages: string[] = [];
  const collect = (message: unknown) => { messages.push(String(message)); };
  const previousLogger = setLogger({ log: collect, error: collect });
  try {
    const reviewedHead = git(root, 'rev-parse', 'HEAD');
    const before = await store.load(missionId(slug));
    assert.equal(await rebase(root, store, createIntegratePorts().git.git), 0);
    assert.notEqual(git(root, 'rev-parse', 'HEAD'), reviewedHead);
    assert.ok(!messages.some(message => message.includes('coverage cannot be checked')), messages.join('\n'));
    const loaded = await store.load(missionId(slug));
    assert.deepEqual(loaded, before);
    assert.equal(missionApprovalCoverage(loaded.kind === 'found' ? loaded.mission.review : null, createGitChangeIdentity(root))?.kind, 'covers');
  } finally {
    setLogger(previousLogger);
    await database.close();
  }
});

test('a refused stand-down leaves the mission, its review rows and its Backlog status unchanged', async () => {
  const { root, approved } = repository('refused');
  git(root, 'checkout', '-q', 'main');
  fs.writeFileSync(path.join(root, 'contract.txt'), 'contract v2\n');
  git(root, 'commit', '-qam', 'dependency landed');
  git(root, 'checkout', '-q', branch);
  const { database, store } = await approvedMission(root, approved);
  try {
    assert.equal(await rebase(root, store), 0);
    const before = await store.load(missionId(slug));
    const rowsBefore = await database.query('SELECT * FROM mission_review_rounds WHERE mission_id = ? ORDER BY position', [slug]);
    const backlogBefore = fs.readFileSync(path.join(root, 'backlog', 'tasks', 'task.md'), 'utf8');
    const refused = await new RevokeReviewDecisionUseCase(store, new MissionLifecycleService(store), null, createGitChangeIdentity(root)).execute({
      slug, round: 1, reason: 'stale version', operator: 'operator', occurredAt: '2026-09-22T02:00:00Z',
      expectedVersion: (before.kind === 'found' ? before.version : 0) + 5,
    });
    assert.equal(refused.status, 'failed');
    assert.deepEqual(await store.load(missionId(slug)), before);
    assert.deepEqual(await database.query('SELECT * FROM mission_review_rounds WHERE mission_id = ? ORDER BY position', [slug]), rowsBefore);
    assert.equal(fs.readFileSync(path.join(root, 'backlog', 'tasks', 'task.md'), 'utf8'), backlogBefore);
    assert.equal(git(root, 'status', '--porcelain'), '');
  } finally {
    await database.close();
  }
});

test('isolated active conflict repair verifies its tree while integration stays approval-gated (TASK-2673)', async () => {
  const { root, approved } = repository('active-repair');
  const { database, store } = await approvedMission(root, approved);
  try {
    const loaded = await store.load(missionId(slug));
    assert.equal(loaded.kind, 'found');
    await store.save({ ...loaded.mission, status: 'active', closedAt: null, review: null }, loaded.version);
    const taskFile = path.join(root, 'backlog', 'tasks', 'task-2555 - Repair.md');
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, '---\nid: TASK-2555\ntitle: Repair\nstatus: active\nassignee: [codex]\n---\n');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      adapters: { verification: { command: 'node --check repaired.cjs' } },
    }));
    git(root, 'add', '.');
    git(root, 'commit', '-qm', 'active fixture');
    git(root, 'checkout', '-q', 'main');
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, '---\nid: TASK-2555\ntitle: Repair\nstatus: active\nassignee: [codex]\n---\n');
    fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
      adapters: { verification: { command: 'node --check repaired.cjs' } },
    }));
    git(root, 'add', '.');
    fs.writeFileSync(path.join(root, 'contract.txt'), 'base advanced\n');
    git(root, 'commit', '-qam', 'conflicting main');
    git(root, 'checkout', '-q', branch);
    let code = -1;
    let verified = false;
    const port = createRebaseWorkflowPort({
      cwd: root,
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: root, baseWorktree: root }),
      inferSlugFn: () => slug,
      findMissionDirFn: () => root, findMissionAreaFn: () => 'workflow',
      resolveTaskFileFn: () => ({ matches: [],  ok: true as const, taskFile }), getTaskImplementerFn: () => 'codex',
      resolveConflictsFn: () => ({ ok: true as const, conflictFiles: ['contract.txt'], missionSpecificFiles: [], sharedFiles: ['contract.txt'] }),
      isForgejoReviewEnabledFn: () => false,
      missionServicesFn: async () => ({ store, lifecycle: new MissionLifecycleService(store) }),
      startAgentFn: async (_step, options) => {
        assert.equal(typeof options.prompt, 'string');
        if (typeof options.prompt !== 'string') { throw new Error('Expected concrete repair prompt'); }
        const during = await store.load(missionId(slug));
        if (during.kind !== 'found') { return assert.fail('active mission must be recorded'); }
        assert.equal(during.mission.status, 'active');
        assert.equal(during.mission.review, null);
        assert.doesNotMatch(options.prompt, /px integrate .*--dry-run/);
        assert.match(options.prompt, /node --check repaired.cjs/);
        fs.writeFileSync(path.join(root, 'contract.txt'), 'base advanced with repaired mission\n');
        fs.writeFileSync(path.join(root, 'repaired.cjs'), 'module.exports = 42;\n');
        git(root, 'add', '.');
        const continued = spawnSync('git', ['-C', root, '-c', 'core.editor=true', 'rebase', '--continue'], { encoding: 'utf8' });
        assert.equal(continued.status, 0, continued.stderr);
        const check = spawnSync('node', ['--check', 'repaired.cjs'], { cwd: root, encoding: 'utf8' });
        assert.equal(check.status, 0, check.stderr);
        verified = true;
        return { agent: 'codex', result: { status: check.status } };
      },
      exitFn: (exitCode: number) => { code = exitCode; },
    });
    port.readReviewState = async () => ({ implementer: 'codex' });
    await runRebaseWorkflow([slug], port);
    assert.equal(code, 0);
    assert.equal(verified, true);
    assert.equal(port.detectRebaseState(root).inProgress, false);
    const after = await store.load(missionId(slug));
    if (after.kind !== 'found') { return assert.fail('repaired mission must be recorded'); }
    assert.equal(after.mission.status, 'active');
    assert.equal(after.mission.review, null);
    const eligibility = evaluateTaskStatusForIntegration(integrationContext({
      missionStatus: after.mission.status, missionReview: after.mission.review,
      approval: { ok: true, reviewState: null }, baseWorktree: root,
    }), { toVirtual: (status: string) => status, toActual: (status: string) => status });
    assert.equal(eligibility.ok, false, 'green repair must not grant integration eligibility');
    console.log('Isolated repair: Git complete; node --check green; Mission active with no review; integration refused.');
  } finally {
    await database.close();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(path.join(tmp, 'active-repair.db'), { force: true });
  }
});

test('a linked mission worktree records and reads its branch updates from the shared reflog (PX-0087)', t => {
  const { root } = repository('linked-worktree');
  const linked = path.join(tmp, 'linked-mission');
  const linkedBranch = 'mission/linked';
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, 'checkout', '-q', 'main');
  git(root, 'worktree', 'add', '-q', '-b', linkedBranch, linked, 'main');
  ensureRebaseCompletionRecorder(linked, { writeJson });
  const commit = (checkout: string, name: string) => {
    fs.writeFileSync(path.join(checkout, name), `${name}\n`);
    git(checkout, 'add', name);
    git(checkout, 'commit', '-qm', name);
    return git(checkout, 'rev-parse', 'HEAD');
  };
  const identity = createGitChangeIdentity(linked);
  const covers = (from: string, to: string) => identity.completedRebaseCovers?.(from, to, linkedBranch);

  // A managed fast-forward: the branch has no commits of its own, so Git performs no rewrite and no hook.
  const behind = git(linked, 'rev-parse', 'HEAD');
  const upstream = commit(root, 'upstream-one');
  const action = 'px-rebase-linked';
  const forwarded = spawnSync('git', ['-C', linked, 'rebase', '-q', 'main'], { encoding: 'utf8', env: { ...process.env, GIT_REFLOG_ACTION: action } });
  assert.equal(forwarded.status, 0, forwarded.stderr);
  assert.equal(git(linked, 'rev-parse', 'HEAD'), upstream);
  assert.equal(readRebaseCompletions(linked).length, 0, 'Git ran no post-rewrite hook');
  assert.equal(recordCompletedFastForward(linked, linkedBranch, action), true);
  assert.equal(covers(behind, upstream), true, 'the fast-forward edge is read back from the linked worktree');

  // A rewriting rebase, recorded by the hook installed in the linked worktree.
  const own = commit(linked, 'mission-change');
  const moved = commit(root, 'upstream-two');
  git(linked, 'rebase', '-q', 'main');
  const rewritten = git(linked, 'rev-parse', 'HEAD');
  assert.notEqual(rewritten, own);
  assert.ok(readRebaseCompletions(linked).at(-1)?.movement, 'the hook pinned its record from the linked worktree');
  assert.equal(covers(own, rewritten), true, 'the hook record is read back from the linked worktree');
  assert.equal(covers(behind, rewritten), false, 'the mission commit between the two rebases is a substantive gap');
  assert.ok(moved);
  git(root, 'worktree', 'remove', '--force', linked);
});
