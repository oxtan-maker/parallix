// TASK-2578 — a non-dashboard terminal must still receive live gate progress.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../../../lib/module-mock.js';
import { runPhaseGates } from '../../../../../src/adapters/config/repository-gates.js';
import { mkdtemp as registeredMkdtemp } from '../../../../helpers/temp-dir.js';
import { finalRevisionGitResult } from '../../../../helpers/integrate-git-doubles.js';
import { missionExecutionContext } from '../../../../fixtures/mission-execution-context.js';
import { pendingReview } from '../../../../fixtures/mission-builders.js';
import { recordApprovalSuperseded } from '../../../../../src/domain/approval-coverage.js';
import { applyReviewerCommand, changeRevision } from '../../../../../src/domain/review.js';

const git = mockModule<typeof import('../../../../../src/adapters/git/git.js')>('../../../../../src/adapters/git/git.js', import.meta.url);
const missionUtils = mockModule<typeof import('../../../../../src/adapters/filesystem/mission-utils.js')>('../../../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
const backlog = mockModule<typeof import('../../../../../src/adapters/backlog/backlog.js')>('../../../../../src/adapters/backlog/backlog.js', import.meta.url);
const forgejo = mockModule<typeof import('../../../../../src/adapters/forgejo/forgejo.js')>('../../../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const stats = mockModule<typeof import('../../../../../src/adapters/cli/commands/stats.js')>('../../../../../src/adapters/cli/commands/stats.js', import.meta.url);
const verification = mockModule<typeof import('../../../../../src/adapters/verification/verification.js')>('../../../../../src/adapters/verification/verification.js', import.meta.url);
const composition = mockModule<typeof import('../../../../../src/composition/application-services.js')>('../../../../../src/composition/application-services.js', import.meta.url);
const post = mockModule<typeof import('../../../../../src/adapters/cli/commands/integrate-post.js')>('../../../../../src/adapters/cli/commands/integrate-post.js', import.meta.url);
const executionContext = mockModule<typeof import('../../../../../src/adapters/git/mission-execution-context.js')>('../../../../../src/adapters/git/mission-execution-context.js', import.meta.url);
const changeIdentity = mockModule<typeof import('../../../../../src/adapters/git/change-identity.js')>('../../../../../src/adapters/git/change-identity.js', import.meta.url);
const integrateModule = mockModule<typeof import('../../../../../src/adapters/cli/commands/integrate.js')>('../../../../../src/adapters/cli/commands/integrate.js', import.meta.url);
await installModuleMocks();
const integrate = integrateModule.default;

test('TASK-2578: parallel pre-integration fallback renders live start and completion progress', async () => {
  const checkout = registeredMkdtemp('task-2578-');
  const output: string[] = [];
  const started: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = line => { output.push(String(line)); };
  console.error = line => { output.push(String(line)); };
  try {
    const result = await runPhaseGates('integration', {
      slug: 'task-2578',
      checkoutPath: checkout,
      maxParallel: 2,
      gates: [
        { key: 'rebase-visible', command: 'rebase-visible', order: 1 },
        { key: 'pre-commit-visible', command: 'pre-commit-visible', order: 2 },
      ],
      commandRunner: command => new Promise(resolve => {
        started.push(command);
        setTimeout(() => resolve({ status: command === 'pre-commit-visible' ? 1 : 0, stdout: '', stderr: '' }), 5);
      }),
    });

    assert.deepEqual(started.sort(), ['pre-commit-visible', 'rebase-visible']);
    assert.equal(result.failedGate?.key, 'pre-commit-visible');
    const rendered = output.join('\n');
    assert.match(rendered, /rebase-visible started/);
    assert.match(rendered, /pre-commit-visible started/);
    assert.match(rendered, /rebase-visible passed/);
    assert.match(rendered, /pre-commit-visible failed/);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

async function exerciseIntegrationAdmission(scenario: 'missing-tests' | 'stale-before-rebase' | 'stale-after-rebase') {
  const root = registeredMkdtemp('task-2578-integrate-');
  const slug = 'task-2578';
  const logs: string[] = [];
  const rebased = { value: false };
  let preCommitRuns = 0;
  mock.method(console, 'log', (line: Parameters<(typeof console)["log"]>[0]) => { logs.push(String(line)); });
  mock.method(console, 'error', (line: Parameters<(typeof console)["error"]>[0]) => { logs.push(String(line)); });
  mock.method(process, 'cwd', () => root);
  mock.method(process, 'exit', () => {});
  mock.method(git, 'getCurrentBranch', () => `mission/${slug}`);
  mock.method(git, 'git', (args: string[]) => {
    const joined = args.join(' ');
    if (args.includes('show') && args.includes('--format=%cI')) {
      return { signal: null,  status: 0, stdout: '2026-10-09T09:07:00+02:00\n', stderr: '' };
    }
    if (args.includes('rebase')) {
      if (args.includes('--show-current') || args.includes('--continue')) return { signal: null,  status: 0, stdout: '', stderr: '' };
      rebased.value = true;
      return { signal: null,  status: 0, stdout: '', stderr: '' };
    }
    if (args.includes('log')) return { signal: null,  status: 0, stdout: '', stderr: '' };
    if (args.includes('symbolic-ref')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
    if (args.includes('branch')) return { signal: null,  status: 0, stdout: 'main\n', stderr: '' };
    if (joined.includes('merge-base') && joined.includes('--is-ancestor')) return { signal: null,  status: 0, stdout: '', stderr: '' };
    if (args.includes('--format=%H%n%T')) return finalRevisionGitResult('landed-sha');
    if (joined.includes('merge-base') || args.includes('rev-parse') || args.includes('show')) return { signal: null,  status: 0, stdout: 'landed-sha', stderr: '' };
    if (joined.includes('merge') && joined.includes('--no-commit')) return { signal: null,  status: rebased.value ? 0 : 1, stdout: '', stderr: '' };
    if (joined.includes('merge') && (joined.includes('--abort') || joined.includes('--squash'))) return { signal: null,  status: 0, stdout: '', stderr: '' };
    if (joined.includes('commit') || joined.includes('diff') || joined.includes('symbolic-ref') || joined.includes('ls-files') || joined.includes('status') || joined.includes('branch')) return { signal: null,  status: 0, stdout: '', stderr: '' };
    return { signal: null,  status: 0, stdout: '', stderr: '' };
  });
  mock.method(missionUtils, 'inferSlug', () => slug);
  mock.method(missionUtils, 'getPrimaryBranch', () => 'main');
  mock.method(missionUtils, 'getPrimaryWorktree', () => root);
  mock.method(missionUtils, 'findMissionDir', () => path.join(root, 'missions', slug));
  mock.method(missionUtils, 'findMissionArea', () => 'all');
  mock.method(missionUtils, 'conventionalWorktreePath', () => root);
  mock.method(missionUtils, 'resolveMainRepo', () => root);
  mock.method(missionUtils, 'missionTitle', () => 'fixture');
  mock.method(missionUtils, 'updateGraphifyKnowledgeGraph', () => false);
  mock.method(missionUtils, 'resolveMissionBaseBranch', () => 'main');
  mock.method(missionUtils, 'resolveWorktree', () => root);
  // Composition resolves the checkouts from Mission identity; this fixture keeps the
  // mission checkout and receiving base on the same temporary root.
  mock.method(executionContext, 'resolveMissionExecutionContext', (id: string) => ({
    ok: true as const,
    context: missionExecutionContext({ missionId: id, missionWorktree: root, baseWorktree: root, baseBranch: 'main' }),
  }));
  mock.method(missionUtils, 'missionBranchName', () => `mission/${slug}`);
  mock.method(backlog, 'resolveTaskFile', () => ({ ok: true as const, taskFile: path.join(root, 'backlog', 'tasks', 'task.md') }));
  mock.method(backlog, 'getTaskClassification', () => 'ai_sdlc');
  mock.method(backlog, 'getTaskStatus', () => 'integration');
  mock.method(backlog, 'getTaskAssignee', () => 'codex');
  mock.method(backlog, 'getTaskImplementer', () => 'codex');
  mock.method(backlog, 'completeTask', () => true);
  mock.method(forgejo, 'getPrStatus', () => ({ exists: true as const, state: 'open', merged: false, number: 1 }));
  mock.method(forgejo, 'getLatestReviewDecision', () => ({ ok: true as const, reviewState: 'APPROVED' }));
  mock.method(forgejo, 'listOpenPrsForSlug', () => []);
  mock.method(forgejo, 'readToken', () => 'token');
  mock.method(forgejo, 'resolveTokenFile', () => 'token-file');
  mock.method(forgejo, 'syncMerged', () => ({ ok: true as const }));
  mock.method(stats, 'recordIntegrationStats', async () => ({ changed: false, row: { mission: slug }, data: { rows: [] }, report: 'none' }));
  mock.method(stats, 'resolveMissionClassification', () => ({ classification: 'ai_sdlc' }));
  mock.method(verification, 'captureVerifiedTreeProof', () => ({ ok: true as const, proof: { rootDir: root, area: 'all', command: 'verify', commit: 'landed-sha', tree: 'tree' } }));
  mock.method(verification, 'assertVerifiedTreeProof', () => ({ ok: true as const }));
  mock.method(post, 'runPreCommitHookOrAbort', () => { preCommitRuns++; });
  let status = 'integration';
  const approvedRevision = 'a'.repeat(40);
  const replayedRevision = 'b'.repeat(40);
  const approved = applyReviewerCommand(pendingReview(slug), { type: 'approve', revision: changeRevision(approvedRevision),
    decidedAt: '2026-10-09T09:07:00+02:00', comment: null, source: { kind: 'local' } });
  const review = scenario === 'stale-before-rebase' ? recordApprovalSuperseded(approved, {
    supersededAt: '2026-10-09T09:08:00+02:00', supersedingRevision: replayedRevision, recordedBy: 'px rebase',
  }) : scenario === 'stale-after-rebase' ? approved : null;
  const coverageHeads: string[] = [];
  mock.method(changeIdentity, 'createGitChangeIdentity', () => ({
    beginRead: () => {},
    branchHead: () => {
      const revision = rebased.value ? replayedRevision : approvedRevision;
      coverageHeads.push(revision);
      return revision;
    },
    changeIdentity: (revision: string) => revision === approvedRevision ? 'approved patch' : 'different replayed patch',
  }));
  mock.method(composition, 'createMissionApplicationServices', async () => ({
    store: { _repoId: 'default', load: async () => ({ kind: 'found' as const, mission: { status, review }, version: 1 }) },
    integration: { decideIntegration: async () => { status = 'done'; return { durableEvidence: [],  status: 'completed' as const, value: { mission: { status }, version: 2 } }; } },
    lifecycle: { transition: async () => ({ durableEvidence: [],  status: 'completed' as const, value: { to: 'review', version: 2 } }) },
    nel: { recordNel: async () => ({}) },
  }));
  fs.mkdirSync(path.join(root, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({ adapters: {
    verification: { command: 'true' },
    gates: { parallel: { preIntegration: 2 }, preIntegration: [
      { key: 'rebase-visible', command: 'true', order: 1 },
      { key: 'pre-commit-visible', command: 'true', order: 2 },
    ] },
  } }));
  try {
    await integrate([slug], { missionServicesFn: composition.createMissionApplicationServices });
    const rendered = logs.join('\n');
    if (scenario !== 'missing-tests') {
      assert.match(rendered, /Approval from round 1.*Run px review task-2578/);
      assert.equal(preCommitRuns, 0, 'stale approval must stop before the hook writes a commit');
      if (scenario === 'stale-after-rebase') {
        assert.equal(rebased.value, true, 'the approved candidate must reach rebase');
        assert.deepEqual(coverageHeads, [approvedRevision, replayedRevision], 'coverage is read on both sides of rebase');
      } else {
        assert.equal(rebased.value, false, 'a known stale approval must stop before rebase');
      }
      assert.equal(status, 'integration', 'stale approval must stop before landing');
      return;
    }
    assert.ok(rebased.value, `px integrate rebases before reading recorded tests:\n${rendered}`);
    assert.equal(preCommitRuns, 1, 'px integrate retains the pre-commit boundary before readiness');
    for (const key of ['rebase-visible', 'pre-commit-visible']) {
      assert.doesNotMatch(rendered, new RegExp(`${key} started`));
      assert.doesNotMatch(rendered, new RegExp(`${key} passed`));
    }
    assert.match(rendered, /needs current passing tests.*px integrate never runs them/);
    assert.equal(status, 'integration', 'missing test facts must stop before landing');
  } finally {
    mock.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('TASK-2872.02: px integrate rebases but emits no gate progress when recorded tests are missing',
  () => exerciseIntegrationAdmission('missing-tests'));

test('PX-0077: px integrate refuses stale approval before rebase and the pre-commit hook',
  () => exerciseIntegrationAdmission('stale-before-rebase'));

test('PX-0077: px integrate stops before the pre-commit hook when a rebase makes approval stale',
  () => exerciseIntegrationAdmission('stale-after-rebase'));
