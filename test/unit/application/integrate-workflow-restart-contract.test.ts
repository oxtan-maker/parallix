import test from 'node:test';
import assert from 'node:assert/strict';

import { createIntegrateWorkflow } from '../../../src/application/integrate-workflow.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
import { revokeApprovedDecision } from '../../../src/domain/review.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { approvedReview, fixtureMission } from '../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { integrationServices } from '../../helpers/stub-integration-services.js';
import { stubIntegrateWorkflowPorts } from '../../helpers/stub-integrate-workflow-ports.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';

const SLUG = 'task-restart';

/** A persisted repair whose review is owed: the approval was withdrawn by a failed integration gate. */
function restartFixture() {
  const review = revokeApprovedDecision(approvedReview(SLUG), 1, {
    revokedAt: '2026-10-25T10:00:00Z',
    revokedBy: 'workflow',
    reason: 'Gate failed before interruption',
    cause: { kind: 'integration-gate-failure', gate: 'unit', command: 'npm test', log: 'Restart regression' },
  });
  const mission = fixtureMission(SLUG, {
    status: 'active', rawStatus: 'active', assignee: agentFamily('codex'), checkpoints: [], review,
  });
  const services = integrationServices({
    store: { load: async () => ({ kind: 'found' as const, mission, version: missionVersion(1) }) },
  });
  const calls = { repair: 0, review: 0, gates: 0, landing: 0, released: 0 };
  const ports = stubIntegrateWorkflowPorts({
    process: {
      cwd: () => '/fixture/main',
      claimIntegration: async () => async () => { calls.released++; },
    },
    missionContext: {
      resolve: () => ({ ok: true as const, context: missionExecutionContext({
        missionId: SLUG, missionWorktree: `/fixture/${SLUG}`, baseWorktree: '/fixture/main',
      }) }),
    },
    missionPaths: { inferSlug: explicit => explicit ?? null },
    gates: {
      runPhaseGates: async () => { calls.gates++; return assert.fail('review handoff must stop before gates'); },
    },
    landing: {
      createAbort: (message: string) => Object.assign(new Error(message), { name: 'IntegrationAbort' }),
      isAbort: (error: unknown) => error instanceof Error && error.name === 'IntegrationAbort',
      persistLandedIntegrationOrAbort: async () => { calls.landing++; return assert.fail('review handoff must stop before landing'); },
    },
  });
  return { calls, ports, services };
}

test('persisted repaired restart without retained gate debt enters one review and stops before gates or landing (TASK-2819, PX-0031)', async () => {
  const { calls, ports, services } = restartFixture();
  const exits: number[] = [];

  const result = await createIntegrateWorkflow(ports).integrate([SLUG], {
    missionServicesFn: async () => services,
    reReviewFn: async (slug, worktree) => {
      calls.review++;
      assert.equal(slug, SLUG);
      assert.equal(worktree, `/fixture/${SLUG}`);
      return true;
    },
    exitFn: code => { exits.push(code); },
  });

  assert.deepEqual(result, { exitCode: 0 });
  assert.deepEqual(exits, [0]);
  assert.deepEqual(calls, { repair: 0, review: 1, gates: 0, landing: 0, released: 1 });
});

test('integrate --dry-run reports a pending review-required repair without entering its review or a gate (TASK-2872.02 SC4)', async () => {
  const { calls, ports, services } = restartFixture();
  const logs: string[] = [];
  const previousLogger = setLogger({ log: line => { logs.push(String(line)); }, error: line => { logs.push(String(line)); } });
  try {
    const exits: number[] = [];
    const result = await createIntegrateWorkflow(ports).integrate([SLUG, '--dry-run'], {
      missionServicesFn: async () => services,
      reReviewFn: async () => { calls.review++; return true; },
      exitFn: code => { exits.push(code); },
    });
    assert.match(logs.join('\n'), /has an integration repair pending; --dry-run does not resume review/);
    assert.deepEqual(calls, { repair: 0, review: 0, gates: 0, landing: 0, released: 1 },
      'a preview enters no review, starts no gate and lands nothing');
    assert.ok(result);
    assert.notEqual(result.exitCode, 0, 'a repair a preview cannot certify is reported as not ready');
    assert.deepEqual(exits, [result.exitCode]);
  } finally {
    setLogger(previousLogger);
  }
});

test('ordinary retry closes a delivered Mission after checkout cleanup (px-0095.07)', async () => {
  const { ports } = restartFixture();
  const effects: string[] = [];
  const commit = 'a'.repeat(40);
  const records: import('../../../src/application/ports/operation-history.js').OperationalHistoryEntry[] = [];
  let recordedDelivery = false;
  let cleanupBlocked = true;
  let mission = fixtureMission(SLUG, { status: 'done', closedAt: null });
  const services = integrationServices({
    store: {
      load: async () => ({ kind: 'found', mission, version: missionVersion(1) }),
      findTransitions: async () => recordedDelivery ? [{ trigger: 'integrate', toStatus: 'done', idempotencyKey: `integrate:${SLUG}:${commit}` }] : [],
    },
    operationalHistory: {
      recordIntegrationValidation: async () => {},
      append: async (eventType, eventData) => { records.push({ eventType, eventData, createdAt: '2026-12-02T10:00:00Z' }); },
      loadAllByTypeForMission: async () => [...records],
    },
  });
  ports.missionContext.resolve = () => ({ ok: true, context: { ...missionExecutionContext({ missionId: SLUG,
    baseWorktree: '/fixture/main' }), missionWorktree: cleanupBlocked ? '/fixture/dirty' : null } });
  ports.missionPaths.conventionalWorktreePath = () => '/fixture/removed';
  ports.checkout.findLandedSquashOnBaseBranch = (_root, _slug, proof) => {
    assert.deepEqual(proof, { baseBranch: 'main', recordedCommit: commit });
    return commit;
  };
  ports.landing.recordPostIntegrationStatsOrAbort = async () => { effects.push('stats'); };
  ports.landing.runPostIntegrateHookOrAbort = () => { effects.push('hook'); };
  ports.landing.updateGraphifyRepository = () => { effects.push('graphify'); };
  ports.landing.cleanupMissionWorktree = () => { effects.push('cleanup'); return !cleanupBlocked; };
  ports.landing.closeLandedIntegrationOrAbort = async () => {
    effects.push('close');
    mission = { ...mission, status: 'done', closedAt: '2026-12-02T10:00:00Z' };
  };
  ports.fileSystem.existsSync = () => false;
  ports.missionPaths.missionBranchName = () => `mission/${SLUG}`;
  ports.git.git = () => ({ status: 1, stdout: '', stderr: '' });
  const integrate = (flags: string[] = []) => createIntegrateWorkflow(ports).integrate([SLUG, ...flags], {
    missionServicesFn: async () => services, exitFn: () => {},
  });
  assert.equal((await integrate())?.exitCode, 1, 'a message-only candidate cannot bypass the recorded delivery');
  assert.deepEqual(effects, []);
  recordedDelivery = true;
  assert.equal((await integrate())?.exitCode, 1);
  assert.equal((await integrate())?.exitCode, 1);
  assert.deepEqual(effects, ['stats', 'hook', 'graphify', 'cleanup', 'cleanup']);
  assert.equal(mission.closedAt, null);
  cleanupBlocked = false;
  assert.equal((await integrate(['--dry-run']))?.exitCode, 1);
  assert.equal((await integrate())?.exitCode, 0);
  assert.equal((await integrate())?.exitCode, 0);
  assert.deepEqual(effects, ['stats', 'hook', 'graphify', 'cleanup', 'cleanup', 'cleanup', 'close']);
});
