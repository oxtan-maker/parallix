// The composed tests CLI returns retained evidence to the review scheduler (TASK-2877.01).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../lib/module-mock.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { finalRevisionGitResult } from '../../helpers/integrate-git-doubles.js';

const git = mockModule<typeof import('../../../src/adapters/git/git.js')>('../../../src/adapters/git/git.js', import.meta.url);
const missionUtils = mockModule<typeof import('../../../src/adapters/filesystem/mission-utils.js')>('../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
const backlog = mockModule<typeof import('../../../src/adapters/backlog/backlog.js')>('../../../src/adapters/backlog/backlog.js', import.meta.url);
const forgejo = mockModule<typeof import('../../../src/adapters/forgejo/forgejo.js')>('../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const verification = mockModule<typeof import('../../../src/adapters/verification/verification.js')>('../../../src/adapters/verification/verification.js', import.meta.url);
const repositoryGates = mockModule<typeof import('../../../src/adapters/config/repository-gates.js')>('../../../src/adapters/config/repository-gates.js', import.meta.url);
mockModule('../../../src/adapters/git/mission-execution-context.js', import.meta.url);
const executionContext = mockModule<typeof import('../../../src/adapters/git/mission-execution-context.js')>('../../../src/adapters/git/mission-execution-context.js', import.meta.url);
const verificationProof = mockModule<typeof import('../../../src/adapters/verification/integration-verification-proof.js')>('../../../src/adapters/verification/integration-verification-proof.js', import.meta.url);
const agents = mockModule<typeof import('../../../src/adapters/agents/agents.js')>('../../../src/adapters/agents/agents.js', import.meta.url);
const integrate = mockModule<typeof import('../../../src/adapters/cli/commands/integrate.js')>('../../../src/adapters/cli/commands/integrate.js', import.meta.url);
await installModuleMocks();

import { MissionIntegrationService } from '../../../src/application/mission-integration-service.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import type { MissionStatus } from '../../../src/domain/mission.js';
import { approvedReview, inMemoryTransitionStore, integrateCommandMission } from '../../fixtures/mission-builders.js';
import { currentReviewRound, changeRevision, type Review } from '../../../src/domain/review.js';

const SLUG = 'task-2492-gate-bounce';
const LANDED_SHA = 'a11ced0000000000000000000000000000000001';

function createFakeStore(status: MissionStatus) {
  const review = status === 'review' || status === 'integration' ? approvedReview(SLUG) : null;
  const current = review ? currentReviewRound(review) : null;
  const currentRevisionReview: Review | null = review && current ? {
    ...review,
    rounds: [{ ...current, decision: { ...current.decision!, revision: changeRevision(LANDED_SHA) } }],
  } : review;
  return inMemoryTransitionStore(integrateCommandMission(SLUG, status, currentRevisionReview));
}

function servicesFor() {
  const store = createFakeStore('integration');
  return {
    store,
    lifecycle: new MissionLifecycleService(store),
    integration: new MissionIntegrationService(store),
    nel: { recordNel: async () => ({}) },
  };
}

const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });

const FAILED_GATE = {
  key: 'integration-suite',
  command: 'npm run test:integration',
  exitCode: 1,
  stdout: '',
  stderr: 'test/review-identity-placeholder.test.ts:20 failed',
};

async function runTestsAction(recorded: 'matching' | 'absent' | 'stale') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-2492g-'));
  fs.mkdirSync(path.join(root, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'workflow.config.json'), JSON.stringify({
    adapters: { review: { provider: 'forgejo' }, verification: { command: 'true' } },
  }));
  const taskFile = path.join(root, 'backlog', 'tasks', 'task.md');
  fs.writeFileSync(taskFile, 'status: approved\n');
  const services = servicesFor();
  const launches: string[] = [];
  const logs: string[] = [];

  mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    logs.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    return true;
  });
  mock.method(process.stderr, 'write', (chunk: string | Uint8Array) => {
    logs.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString());
    return true;
  });

  mock.method(missionUtils, 'inferSlug', () => SLUG);
  mock.method(missionUtils, 'getPrimaryBranch', () => 'main');
  mock.method(missionUtils, 'getPrimaryWorktree', () => root);
  mock.method(missionUtils, 'findMissionDir', () => path.join(root, 'missions', SLUG));
  mock.method(missionUtils, 'findMissionArea', () => 'all');
  mock.method(missionUtils, 'conventionalWorktreePath', () => path.join(root, '..', SLUG));
  mock.method(executionContext, 'resolveMissionExecutionContext', (id: string) => ({
    ok: true as const,
    context: missionExecutionContext({ missionId: id, missionWorktree: root, baseWorktree: root, baseBranch: 'main' }),
  }));
  mock.method(missionUtils, 'resolveMainRepo', () => root);
  mock.method(missionUtils, 'missionTitle', () => 'fixture');
  mock.method(missionUtils, 'updateGraphifyKnowledgeGraph', () => false);
  mock.method(missionUtils, 'softResetTrailingBacklogNoise', () => false);
  mock.method(missionUtils, 'resolveWorktree', () => root);
  mock.method(git, 'getCurrentBranch', () => `mission/${SLUG}`);
  mock.method(git, 'git', (args: string[]) => {
    if (args.includes('--format=%H%n%T')) { return finalRevisionGitResult(LANDED_SHA); }
    const joined = args.join(' ');
    if (args.includes('--format=%cI')) { return ok('2026-09-26T10:00:00Z\n'); }
    if (joined.includes('branch --show-current')) { return ok('main\n'); }
    if (joined.includes('status --porcelain')) { return ok(''); }
    if (args.includes('rev-parse') || args.includes('merge-base')) {
      const revision = LANDED_SHA;
      return ok(`${revision}\n`);
    }
    if (joined.includes('merge') && joined.includes('--no-commit')) { return ok(''); }
    if (joined.includes('merge') && joined.includes('--abort')) { return ok(''); }
    if (joined.includes('merge') && joined.includes('--squash')) { return ok(''); }
    if (args.includes('diff') && args.includes('--cached')) { return ok('fixture.ts\n'); }
    if (args.includes('commit')) { return ok(''); }
    return ok('');
  });
  mock.method(backlog, 'resolveTaskFile', () => ({ ok: true as const, taskFile }));
  mock.method(backlog, 'getTaskClassification', () => 'ai_sdlc');
  mock.method(backlog, 'getTaskStatus', () => 'approved');
  mock.method(backlog, 'getTaskAssignee', () => 'codex');
  mock.method(backlog, 'completeTask', () => true);
  mock.method(backlog, 'setTaskStatus', () => true);
  mock.method(forgejo, 'getPrStatus', () => ({ exists: true as const, state: 'open', merged: false, number: 1 }));
  mock.method(forgejo, 'getLatestReviewDecision', () => ({ ok: true as const, reviewState: 'APPROVED',
    defaultUserApproved: true, defaultUserApprovedAt: '2026-09-26T09:00:00Z' }));
  mock.method(forgejo, 'readToken', () => 'token');
  mock.method(forgejo, 'resolveTokenFile', () => 'token-file');
  mock.method(forgejo, 'listOpenPrsForSlug', () => []);
  mock.method(verification, 'captureVerifiedTreeProof', () => ({ ok: true as const, proof: { rootDir: root } }));
  mock.method(verification, 'assertVerifiedTreeProof', () => ({ ok: true as const }));
  mock.method(process, 'cwd', () => root);
  mock.method(agents, 'startAgent', async () => { launches.push('launched'); return assert.fail('Unexpected repair launch'); });

  // The integration gate itself is a seam: a red outcome drives the failure
  // branch. The real gate never runs in the test.
  mock.method(repositoryGates, 'loadPhaseGates', () => [
    { key: 'integration-suite', command: FAILED_GATE.command, order: 1 },
  ]);
  mock.method(repositoryGates, 'loadRequirePreIntegration', () => false);
  let runs = 0;
  mock.method(repositoryGates, 'runPhaseGates', async () => { runs++; return {
    ok: false,
    skipped: false,
    failedGate: FAILED_GATE,
    error: `Repository gate "${FAILED_GATE.key}" exited with code 1 for integration.`,
  }; });
  mock.method(verificationProof, 'readIntegrationGateResult', () => recorded === 'absent' ? null : {
    status: 'failed', gateRunId: 'fixture-red',
    revision: recorded === 'matching' ? LANDED_SHA : 'f'.repeat(40),
    attempt: null, owner: null, startedAt: '2026-09-26T10:00:00Z', finishedAt: '2026-09-26T10:00:01Z',
    gates: [FAILED_GATE], configured: [FAILED_GATE],
    outcomes: [{ key: FAILED_GATE.key, command: FAILED_GATE.command, exitCode: 1, result: 'failed', diagnostics: FAILED_GATE.stderr }],
  });
  try {
    const result = await integrate.runPolicyTestsAction(SLUG, {
      executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: root, baseWorktree: root, baseBranch: 'main' }),
      missionServicesFn: async () => services,
    });
    assert.equal(runs, 1);
    assert.deepEqual(launches, []);
    assert.deepEqual(services.store.events, []);
    return result;
  } finally {
    mock.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a failed gates action returns the matching case output without starting a repair (TASK-2877.01)', async () => {
  const result = await runTestsAction('matching');
  assert.ok(result.kind === 'completed' && result.verdict === 'failed', JSON.stringify(result));
  assert.deepEqual(result.evidence, { gateRunId: 'fixture-red', revision: LANDED_SHA,
    outcomes: [{ key: FAILED_GATE.key, command: FAILED_GATE.command, exitCode: 1, result: 'failed', diagnostics: FAILED_GATE.stderr }] });
});

for (const state of ['absent', 'stale'] as const) {
  test(`a failed gates action refuses a ${state} record before scheduling any repair (TASK-2877.01)`, async () => {
    const result = await runTestsAction(state);
    assert.equal(result.kind === 'human-handoff' && result.reason, 'gate-evidence-unavailable', JSON.stringify(result));
  });
}
