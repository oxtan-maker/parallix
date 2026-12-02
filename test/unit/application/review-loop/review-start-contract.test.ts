// Review start owns the handoff prerequisite, its failure boundaries, and dry-run.
import test from 'node:test';
import { agentFamily } from '../../../../src/domain/agents.js';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { missionId } from '../../../../src/domain/mission.js';
import { missionApprovalCoverage } from '../../../../src/application/approval-coverage.js';

const slug = 'review-start-contract';

async function certifyCheckpoint(store: ReturnType<typeof inMemoryTransitionStore>, name: string) {
  const { mission, version } = await store.load();
  await store.save({ ...mission, checkpoints: mission.checkpoints.map(checkpoint => checkpoint.name === name && checkpoint.repair
    ? { ...checkpoint, repair: { ...checkpoint.repair, verified: true } } : checkpoint) }, version);
}

test("start resumes the review-preparation-assigned reviewer instead of reselecting (TASK-2490, TASK-2647)", async () => {
  const fake = fakeReviewLoopPorts({
    slug,
    routing: {
      eligibleFamilies: () => ['claude', 'codex', 'custom'],
      nominate: () => { return assert.fail("review preparation assignment must take precedence over selection"); },
    },
    reviewPreparation: { reviewPreparation: async () => {
      await fake.ports.state.persist(new ReviewState(slug, { implementer: 'claude', reviewer: 'custom', round: 3 }));
      return { ok: true as const };
    } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) },
  });
  await runReviewLoop({ slug, implementer: 'claude', actionLimit: 40 }, fake.ports);
  assert.deepEqual(fake.launches.map(launch => [launch.role, launch.agent, launch.prompt?.attempt, launch.sessionPolicy]), [['reviewer', 'custom', 3, 'fresh-ephemeral']]);
  assert.equal(fake.current()?.reviewer, 'custom');
  assert.deepEqual(fake.exits, []);
});

test('gatekeeper pushback stops before reviewer, gate, or rebase work (TASK-1303, TASK-2647)', async () => {
  const fake = fakeReviewLoopPorts({
    slug,
    provider: { openPullRequest: () => null },
    reviewPreparation: { reviewPreparation: async () => ({ ok: true as const, gatekeeperPushedBack: true }) },
    preReview: {
      rebase: async () => { return assert.fail('pushback must stop before rebase'); },
      runGate: async () => { return assert.fail('pushback must stop before gate'); },
    },
  });
  await runReviewLoop({ slug, implementer: 'claude', reviewer: 'codex' }, fake.ports);
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.writes, []);
  assert.deepEqual(fake.mirrors, []);
  assert.deepEqual(fake.exits, [1]);
  assert.match(fake.errors.join('\n'), /mandatory mission artifacts are missing/);
});

test('dry-run never self-heals or launches destination work (TASK-1303, TASK-2647)', async () => {
  const fake = fakeReviewLoopPorts({
    slug,
    provider: {
      ensureReachable: async () => { return assert.fail('dry-run must not bootstrap the provider'); },
      openPullRequest: () => { return assert.fail('dry-run must not inspect the provider'); },
    },
    reviewPreparation: { reviewPreparation: async () => { return assert.fail('dry-run must not hand off'); } },
    preReview: {
      rebase: async () => { return assert.fail('dry-run must not rebase'); },
      runGate: async () => { return assert.fail('dry-run must not run gates'); },
    },
  });
  await runReviewLoop({ slug, implementer: 'claude', reviewer: 'codex', dryRun: true }, fake.ports);
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.writes, []);
  assert.deepEqual(fake.mirrors, []);
  assert.deepEqual(fake.exits, []);
  assert.match(fake.logs.join('\n'), /DRY-RUN/);
});

test('review preparation launches without a lifecycle Graphify refresh (TASK-2725)', async () => {
  const calls: string[] = [];
  const fake = fakeReviewLoopPorts({
    slug,
    reviewPreparation: { reviewPreparation: async () => ({ ok: true as const }) },
    preReview: {
      rebase: async () => { calls.push('rebase'); return { ok: true as const }; },
      runGate: async () => { calls.push('gate'); return { ok: true as const }; },
    },
    agents: { launch: async launch => { calls.push(`launch:${launch.role}`); return { agent: launch.agent }; } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: 'APPROVED' }) },
  });

  await runReviewLoop({ slug, implementer: 'claude', reviewer: 'codex' }, fake.ports);

  assert.deepEqual(calls, ['rebase', 'gate', 'launch:reviewer']);
});

test('a persisted no-mirror wave child enters the autonomous review loop without a task file (TASK-2847)', async () => {
  const childSlug = 'task-2846.02';
  const mission = fixtureMission(childSlug, {
    assignee: agentFamily('claude'),
    waveParentId: missionId('task-2846'),
  });
  const store = inMemoryTransitionStore(mission);
  let preparations = 0;
  const fake = fakeReviewLoopPorts({
    slug: childSlug,
    missionStore: store,
    task: { task: { ok: false, reason: 'missing', matches: [] } },
    reviewPreparation: { reviewPreparation: async () => {
      preparations += 1;
      return { ok: true, gatekeeperPushedBack: true };
    } },
  });

  await runReviewLoop({ slug: childSlug, actionLimit: 40 }, fake.ports);

  assert.equal(preparations, 1, 'the missing mirror must not stop the loop before review preparation');
  assert.doesNotMatch(fake.errors.join('\n'), /unresolved task|not found|ambiguous/i);
});


test('continuation stops cleanly while the provider is unreachable and resumes on the same round (TASK-2696, PX-0078.01)', async () => {
  let reachable = false;
  const fake = fakeReviewLoopPorts({
    slug,
    state: new ReviewState(slug, { implementer: 'claude', reviewer: 'codex', round: 2 }),
    provider: { ensureReachable: async () => reachable },
    routing: { nominate: () => { return assert.fail('failed preparation must not select a reviewer'); } },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
  });
  await runReviewLoop({ slug, isContinue: true }, fake.ports);
  assert.deepEqual(fake.exits, [1]);
  assert.equal(fake.launches.length, 0);
  assert.deepEqual(fake.writes, []);
  reachable = true;
  await runReviewLoop({ slug, isContinue: true }, fake.ports);
  assert.deepEqual(fake.launches.map(launch => [launch.role, launch.agent]), [['reviewer', 'codex']]);
  assert.equal(fake.current()?.round, 2);
  assert.equal(fake.current()?.phase, 'approved');
});

import { fixtureMission, approvedReview, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { changeRevision, revokeApprovedDecision } from '../../../../src/domain/review.js';
import { RevokeReviewDecisionUseCase } from '../../../../src/application/revoke-review-decision-use-case.js';

for (const pendingPreparation of [false, true]) {
test(`continue enters interrupted repair work${pendingPreparation ? ' after early review entry' : ''} before checkpoint checks (TASK-2738, TASK-2822)`, async () => {
  const review = revokeApprovedDecision(approvedReview(slug), 1, {
    revokedAt: '2026-10-01T12:00:00Z', revokedBy: 'workflow', reason: 'gate failed',
    cause: { kind: 'integration-gate-failure', gate: 'npm test' },
  });
  const mission = fixtureMission(slug, { assignee: agentFamily('claude'), review,
    ...(pendingPreparation ? { status: 'review', reviewPreparationPending: true as const } : {}),
    declaredGates: ['npm test'], successCriteria: ['repair works'], checkpoints: [{
    missionId: fixtureMission(slug).id, name: 'CP-6', goalCheck: [], nextActionText: 'repair',
    repair: { incidentId: 'incident-6', command: 'npm test', attempt: 3,
      authorizedGates: ['npm test'], authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false },
  }] });
  const store = inMemoryTransitionStore(mission);
  const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle: new MissionLifecycleService(store),
    reviewPreparation: { reviewPreparation: async () => { return assert.fail('entering implementer work must not require completed checkpoints'); } },
    agents: { launch: async launch => {
      assert.equal(launch.role, 'implementer');
      assert.equal(store.mission().status, 'active');
      assert.equal(launch.prompt, undefined);
      assert.equal(launch.recovery?.sessionPolicy, 'fresh-ephemeral');
      return { result: { status: 0 } };
    } },
  });
  Object.assign(fake.ports, { retainedRepair: {
    read: async () => ({ evidence: { incidentId: 'retained', command: 'npm test', cwd: fake.ports.worktree,
      exitCode: 1, captureComplete: true, stdoutPath: '/retained/out', stderrPath: '/retained/err' }, stdout: 'failed', stderr: '' }),
    verify: async () => ({ ok: false, command: 'npm test', diagnostic: 'AssertionError: still fails' }),
    checkpoints: { open: async () => ({ name: 'CP-6', version: 1 }), readBlocker: async () => undefined, verify: async () => {} },
  } });
  await runReviewLoop({ slug, isContinue: true, implementer: 'claude' }, fake.ports);
  const loaded = await store.load(mission.id);
  assert.equal(loaded.kind, 'found');
  if (loaded.kind === 'found') { assert.deepEqual(loaded.mission, { ...mission, status: 'active' }); }
  assert.deepEqual(fake.exits, [1]);
});
}

import { RepairCheckpointService } from '../../../../src/application/repair-checkpoint-service.js';
import { syntheticPolicyArtifactV2 } from '../verification-policy/policy-artifact.fixture.js';

test('operator recovery of a retained gate returns an already-open candidate to concurrent review (PX-0077)', async () => {
  const review = revokeApprovedDecision(approvedReview(slug), 1, {
    revokedAt: '2026-10-01T12:00:00Z', revokedBy: 'workflow', reason: 'gate failed',
    cause: { kind: 'integration-gate-failure', gate: 'npm test' },
  });
  const mission = fixtureMission(slug, { assignee: agentFamily('claude'), review,
    declaredGates: ['npm test'], successCriteria: ['repair works'], checkpoints: [{
      missionId: fixtureMission(slug).id, name: 'CP-6', goalCheck: [], nextActionText: 'repair',
      repair: { incidentId: 'incident-6', command: 'npm test', attempt: 1,
        authorizedGates: ['npm test'], authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false },
    }] });
  const store = inMemoryTransitionStore(mission);
  const order: string[] = [];
  const observed = new Set<string>();
  const round = review.rounds.at(-1)!.number;
  let agentStarted = () => {};
  const agentStart = new Promise<void>(resolve => { agentStarted = resolve; });
  const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle: new MissionLifecycleService(store),
    state: new ReviewState(slug, { implementer: 'claude', reviewer: 'codex', round }),
    reviewPreparation: { reviewPreparation: async () => ({ ok: true }) },
    policyActions: {
      select: async () => ({ action: 'agent', failure: null }),
      selectRound: async () => ({ plan: syntheticPolicyArtifactV2().roundPlan, failure: null }),
      runTests: async () => assert.fail('the prepared round owes the concurrent plan'),
      runConcurrentTests: async () => {
        order.push('tests-start'); await agentStart; order.push('tests-verdict');
        return { kind: 'completed', verdict: 'passed' };
      },
      withdrawHuman: async () => assert.fail('both checks pass'),
      rebaseInProgress: () => false,
    },
    reviewStarts: { observe: async ({ actualAction, verdictCorrelation }) => {
      if (!observed.has(verdictCorrelation)) { order.push(`${actualAction}-start`); }
      observed.add(verdictCorrelation);
    } },
    agents: { launch: async launch => {
      if (launch.role === 'implementer') { order.push('repair-start'); }
      else { await launch.onStarted?.({ agent: launch.agent, runId: 'review-run' }); agentStarted(); }
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: { consumeReviewer: async () => {
      order.push('agent-verdict'); return { consumed: true, ok: true as const, reviewState: 'APPROVED' };
    } },
  });
  Object.assign(fake.ports, { retainedRepair: {
    read: async () => ({ evidence: { incidentId: 'retained', command: 'npm test', cwd: fake.ports.worktree,
      exitCode: 1, captureComplete: true, stdoutPath: '/retained/out', stderrPath: '/retained/err' }, stdout: 'failed', stderr: '' }),
    verify: async () => { order.push('repair-verified'); return { ok: true, command: 'npm test' }; },
    checkpoints: { open: async () => ({ name: 'CP-6', version: 1 }), readBlocker: async () => undefined,
      verify: async () => {
        const loaded = await store.load(mission.id);
        if (loaded.kind !== 'found') { return assert.fail('missing mission'); }
        await store.save({ ...loaded.mission, checkpoints: [] }, loaded.version);
      } },
  } });

  await runReviewLoop({ slug, isContinue: true, operatorInvocation: true, operatorAllowanceRecoveryRound: round }, fake.ports);

  assert.deepEqual(order, ['repair-start', 'repair-verified', 'human-start', 'tests-start', 'agent-start', 'tests-verdict', 'agent-verdict']);
  assert.equal(fake.current()?.round, round);
});

test('a passing retained gate resumes the other gate obligation before review preparation (PX-0078.01)', async () => {
  const commands = ['npm run unit', 'npm run lifecycle'];
  const review = revokeApprovedDecision(approvedReview(slug), 1, {
    revokedAt: '2026-10-01T12:00:00Z', revokedBy: 'workflow', reason: 'gate failed',
    cause: { kind: 'integration-gate-failure', gate: commands[0] },
  });
  const mission = fixtureMission(slug, { assignee: agentFamily('claude'), review, declaredGates: commands,
    successCriteria: ['repair works'], checkpoints: commands.map((command, index) => ({
      missionId: missionId(slug), name: `CP-${index + 1}`, goalCheck: [], nextActionText: 'repair',
      repair: { incidentId: `retained-${index}`, command, attempt: 1, authorizedGates: commands,
        authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false },
    })) });
  const store = inMemoryTransitionStore(mission);
  const order: string[] = [];
  const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle: new MissionLifecycleService(store),
    reviewPreparation: { reviewPreparation: async () => {
      order.push('review preparation');
      assert.ok(store.mission().checkpoints.every(checkpoint => checkpoint.repair?.verified));
      return { ok: true, gatekeeperPushedBack: true };
    } },
  });
  Object.assign(fake.ports, { retainedRepair: {
    read: async (command: string) => ({ evidence: { incidentId: command, command, cwd: fake.ports.worktree,
      exitCode: 1, captureComplete: true, stdoutPath: '/retained/out', stderrPath: '/retained/err' }, stdout: 'failed', stderr: '' }),
    verify: async (command: string) => { order.push(command); return { ok: true, command }; },
    checkpoints: {
      open: async ({ incidentId }: { incidentId: string }) => ({
        name: store.mission().checkpoints.find(checkpoint => checkpoint.repair?.incidentId === incidentId)!.name, version: 1,
      }),
      readBlocker: async () => undefined,
      verify: async (_slug: string, name: string) => certifyCheckpoint(store, name),
    },
  } });

  await runReviewLoop({ slug, isContinue: true }, fake.ports);

  assert.deepEqual(order, [commands[1], commands[0], 'review preparation']);
  assert.deepEqual(store.mission().review, review);
  assert.equal(fake.launches.filter(launch => launch.role === 'reviewer').length, 0);
});

for (const failure of ['original check', 'new blocker'] as const) {
  test(`acknowledged continuation still stops on ${failure} (TASK-2759)`, async () => {
    const review = revokeApprovedDecision(approvedReview(slug), 1, {
      revokedAt: '2026-10-01T12:00:00Z', revokedBy: 'workflow', reason: 'gate failed',
      cause: { kind: 'integration-gate-failure', gate: 'npm test' },
    });
    const blocker = { command: 'npm test', diagnostic: 'old invalid contract', authorityReason: 'operator decision', proposedCorrection: 'correct contract' };
    const mission = fixtureMission(slug, { assignee: agentFamily('claude'), brief: {} as never, review, declaredGates: ['npm test'], successCriteria: ['repair works'], checkpoints: [{
      missionId: fixtureMission(slug).id, name: 'CP-6', goalCheck: [], nextActionText: 'repair',
      repair: { incidentId: 'incident-6', command: 'npm test', attempt: 1, blocker,
        authorizedGates: ['npm test'], authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false },
    }] });
    const store = inMemoryTransitionStore(mission);
    const repair = new RepairCheckpointService(store);
    await repair.acknowledgeOperatorResume({ missionId: mission.id, operationId: 'resume', capabilities: new Set(['checkpoint:record']), actor: 'operator', occurredAt: '2026-10-15T08:00:00Z' });
    let checks = 0;
    let launches = 0;
    const newBlocker = { ...blocker, diagnostic: 'new contract blocker' };
    const fake = fakeReviewLoopPorts({ slug, missionStore: store,
      reviewPreparation: { reviewPreparation: async () => { assert.fail("unverified repair must not reach review preparation"); } },
      agents: { launch: async () => {
        launches += 1;
        if (failure === 'new blocker') {
          await repair.report({ missionId: mission.id, operationId: 'new-stop', capabilities: new Set(['checkpoint:record']), name: 'CP-6', blocker: newBlocker });
        }
        return { result: { status: 0 } };
      } },
    });
    Object.assign(fake.ports, { retainedRepair: {
      read: async () => ({ evidence: { incidentId: 'retained', command: 'npm test', cwd: fake.ports.worktree,
        exitCode: 1, captureComplete: true, stdoutPath: '/retained/out', stderrPath: '/retained/err' }, stdout: 'failed', stderr: '' }),
      verify: async () => { checks += 1; return { ok: false, command: 'npm test', diagnostic: 'AssertionError: original check still fails' }; },
      checkpoints: repair,
    } });
    await runReviewLoop({ slug, isContinue: true, implementer: 'claude', reboundsPerRound: 1 }, fake.ports);
    assert.deepEqual(fake.exits, [1]);
    assert.equal(launches, 1);
    assert.equal(checks, failure === 'original check' ? 1 : 0);
    const checkpoint = store.mission().checkpoints.find(cp => cp.name === 'CP-6')!;
    assert.equal(checkpoint.repair?.verified, false);
    assert.deepEqual(checkpoint.repair?.acknowledgedBlocker, blocker);
    if (failure === 'new blocker') { assert.deepEqual(checkpoint.repair?.blocker, newBlocker); }
  });
}

test('start derives the implementer from the Mission assignee when no task file or persisted Review names one (TASK-2737)', async () => {
  const fake = fakeReviewLoopPorts({
    slug,
    task: { implementer: () => null },
    reviewPreparation: { reviewPreparation: async () => ({ ok: true }) },
    missionStore: { load: async () => ({ kind: 'found', mission: { assignee: 'claude' } }) } as never,
    routing: { eligibleFamilies: () => ['claude', 'codex'], nominate: () => 'codex' },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
  });
  await runReviewLoop({ slug, actionLimit: 40 }, fake.ports);
  assert.ok(fake.writes.some(write => write.implementer === 'claude'));
  assert.ok(!fake.writes.some(write => write.implementer === 'autonomous'));
});

test('start fails closed when the Mission store cannot load the assignee (TASK-2737, TASK-2778 F1)', async () => {
  let loads = 0;
  const fake = fakeReviewLoopPorts({
    slug,
    task: { implementer: () => null },
    reviewPreparation: { reviewPreparation: async () => ({ ok: true }) },
    missionStore: { load: async () => { if (!loads++) { throw new Error('store unavailable'); } return { kind: 'missing' }; } } as never,
    routing: { eligibleFamilies: () => ['claude', 'codex'], nominate: () => 'codex' },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
  });
  await assert.rejects(runReviewLoop({ slug, actionLimit: 40 }, fake.ports), /store unavailable/);
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.writes, []);
});


import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { pendingReview } from '../../../fixtures/mission-builders.js';
import { requestedChangesReview } from '../../../fixtures/mission-builders.js';
import { applyImplementerCommand, reviewFindingId } from '../../../../src/domain/review.js';
import { applyReviewStateToReview, reviewStateDataFrom } from '../../../../src/adapters/review/review-state-mapping.js';
import { continueReviewInvalidatesBlocker } from '../../../../src/adapters/review/review-intervention-commands.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';

for (const dryRun of [false, true]) {
  test(`resolved review continuation ${dryRun ? 'previews without writes' : 'stops if next-round preparation fails'}`, async () => {
    const review = applyImplementerCommand(requestedChangesReview(slug, {
      startedAt: '2026-11-09T07:25:00Z', decidedAt: '2026-11-09T07:32:00Z',
    }), {
      type: 'submit-resolution', respondedAt: '2026-11-09T07:44:00Z', resultingRevision: changeRevision('fixed-revision'),
      resolutions: [{ findingId: reviewFindingId('fixture-finding'), kind: 'fixed', evidence: 'committed fix' }],
    });
    const mission = fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'), review });
    const store = inMemoryTransitionStore(mission);
    let preparations = 0;
    const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle: new MissionLifecycleService(store),
      state: new ReviewState(slug, reviewStateDataFrom(review)), provider: {},
      reviewPreparation: { reviewPreparation: async () => {
        preparations++;
        return { ok: false, error: 'verification unavailable' };
      } },
      preReview: {
        rebase: async () => assert.fail('preparation must finish before reviewer setup'),
        runGate: async () => assert.fail('preparation must finish before reviewer setup'),
      },
    });
    await runReviewLoop({ slug, isContinue: true, dryRun }, fake.ports);
    assert.equal(preparations, dryRun ? 0 : 1);
    assert.deepEqual(fake.exits, dryRun ? [] : [1]);
    assert.deepEqual(fake.launches, []);
    assert.deepEqual(fake.writes, []);
    assert.deepEqual(store.mission(), mission, 'keep the decision and completed response for retry');
    assert.deepEqual(store.events, []);
  });
}

for (const dryRun of [false, true]) {
  test(`explicit continue implementer overrides database assignment${dryRun ? ' without dry-run writes' : " before review preparation"}`, async () => {
    const review = pendingReview(slug);
    const mission = fixtureMission(slug, { assignee: agentFamily('custom'), review: {
      ...review, rounds: [{ ...review.rounds[0], implementer: agentFamily('custom') }],
    } });
    const store = inMemoryTransitionStore(mission);
    let reviewPreparations = 0;
    const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle: new MissionLifecycleService(store),
      state: new ReviewState(slug, { implementer: 'custom', reviewer: 'claude', round: 1 }),
      reviewPreparation: { reviewPreparation: async () => {
        reviewPreparations += 1;
        assert.equal(store.mission().assignee, 'codex');
        assert.equal(store.mission().review!.rounds.at(-1)!.implementer, 'codex');
        return { ok: false, error: 'stop after identity observation' };
      } },
    });
    await runReviewLoop({ slug, isContinue: true, implementer: 'codex', dryRun }, fake.ports);
    assert.equal(reviewPreparations, dryRun ? 0 : 1);
    assert.equal(store.mission().assignee, dryRun ? 'custom' : 'codex');
    if (dryRun) { assert.deepEqual(store.mission(), mission); assert.deepEqual(fake.writes, []); }
    assert.deepEqual(fake.launches, []);
  });
}


for (const boundary of ['approved review', 'missing lifecycle authority'] as const) {
  test(`implementer override preserves ${boundary} boundary`, async () => {
    const mission = fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'),
      review: boundary === 'approved review' ? approvedReview(slug) : pendingReview(slug),
    });
    const store = inMemoryTransitionStore(mission);
    const fake = fakeReviewLoopPorts({ slug, missionStore: store,
      lifecycle: boundary === 'approved review' ? new MissionLifecycleService(store) : null,
    });
    await assert.rejects(runReviewLoop({ slug, isContinue: true, implementer: 'custom' }, fake.ports),
      boundary === 'approved review' ? /Revoke the approved review/ : /no lifecycle authority/);
    assert.deepEqual(store.mission(), mission);
    assert.deepEqual(fake.launches, []);
  });
}

for (const refused of [false, true]) {
  test(`polled approval uses the decision owner before success; refused=${refused} (TASK-2821)`, async () => {
    const effects: string[] = [];
    const fake = fakeReviewLoopPorts({
      slug,
      state: new ReviewState(slug, { reviewer: 'codex', implementer: 'claude', startedAt: '2026-10-25T00:00:00Z' }),
      provider: { pollReview: async () => 'APPROVED' },
      stateport: {
        recordApproval: async state => {
          assert.equal(state.phase, 'approved');
          effects.push('decision');
          if (refused) { throw new Error('approval lifecycle refused'); }
          return 'recorded';
        },
      },
      task: { mirrorApproved: async () => { effects.push('mirror'); } },
    });
    const persist = fake.ports.state.persist;
    fake.ports.state.persist = async state => {
      assert.notEqual(state.phase, 'approved', 'approval must never be a bookkeeping write');
      await persist(state);
    };
    await runReviewLoop({ slug, isContinue: true, actionLimit: 40 }, fake.ports);
    assert.deepEqual(effects, refused ? ['decision'] : ['decision', 'mirror']);
    assert.deepEqual(fake.exits, refused ? [1] : []);
    assert.deepEqual(fake.launches, [], 'existing provider verdict needs no new agent');
  });
}


test('continuing pending preparation after a restart re-runs submission before reviewer launch (TASK-2822)', async () => {
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', assignee: agentFamily('claude'),
    review: pendingReview(slug), reviewPreparationPending: true }));
  let preparations = 0;
  const fake = fakeReviewLoopPorts({ slug, missionStore: store,
    state: new ReviewState(slug, { implementer: 'claude', reviewer: 'codex', round: 1 }),
    reviewPreparation: { reviewPreparation: async () => { preparations++; return { ok: false, error: 'controlled preparation stop' }; } },
  });
  await runReviewLoop({ slug, isContinue: true }, fake.ports);
  assert.equal(preparations, 1);
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.exits, [1]);
});

test('resuming after a cleared implementer blocker runs commit-capable preparation before reviewer rebase', async () => {
  const requested = requestedChangesReview(slug, {
    startedAt: '2026-11-09T07:25:00Z', decidedAt: '2026-11-09T07:32:00Z',
  });
  const blocked = applyReviewStateToReview(requested, { ...reviewStateDataFrom(requested), phase: 'fixing', disposition: 'BLOCKED' });
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'), review: blocked }));
  const effects: string[] = [];
  const fake = fakeReviewLoopPorts({ slug, missionStore: store, provider: {},
    reviewPreparation: { reviewPreparation: async () => {
      effects.push('prepare');
      return { ok: false, error: 'controlled preparation stop' };
    } },
    preReview: { rebase: async () => {
      effects.push('reviewer-rebase');
      return { ok: false, diagnostic: 'cannot rebase with unstaged changes' };
    } },
  });
  const recovered = await continueReviewInvalidatesBlocker(slug, ['--actor=operator'], {
    executionContext: missionExecutionContext({ missionId: slug, missionWorktree: fake.ports.worktree }),
    missionStore: store,
    createEventFn: async () => ({ ok: true, path: null }),
  });
  assert.equal(recovered.invalidated, true);
  const review = store.mission().review;
  assert.ok(review);
  await fake.ports.state.persist(new ReviewState(slug, reviewStateDataFrom(review)));

  await runReviewLoop({ slug, isContinue: true, operatorInvocation: true }, fake.ports);

  assert.deepEqual(effects, ['prepare']);
  assert.deepEqual(fake.launches, []);
  assert.deepEqual(fake.exits, [1]);
  assert.equal(store.mission().reviewPreparationPending, true, 'a failed attempt must still owe preparation on retry');
});

for (const providerFeedback of [true, false, 'unavailable'] as const) {
  test(`direct review stands down an approval before retained repair (provider-feedback=${providerFeedback}, PX-0077)`, async () => {
    const original = approvedReview(slug);
    const round = original.rounds[0];
    assert.equal(round.decision?.kind, 'approved');
    const revision = changeRevision('reviewed-head');
    const review = { ...original, rounds: [{ ...round, decision: { ...round.decision, revision } }] } as typeof original;
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review, reviewPreparationPending: true,
      assignee: round.implementer, declaredGates: ['npm test'], successCriteria: ['repair works'],
      checkpoints: [{ missionId: missionId(slug), name: 'CP-6', goalCheck: [], nextActionText: 'repair',
        repair: { incidentId: 'incident-6', command: 'npm test', attempt: 1,
          authorizedGates: ['npm test'], authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false } }],
    }));
    const lifecycle = new MissionLifecycleService(store);
    const revoke = new RevokeReviewDecisionUseCase(store, lifecycle);
    const effects: string[] = [];
    const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle,
      state: new ReviewState(slug, { reviewer: round.reviewer, implementer: round.implementer, round: 1, phase: 'approved' }),
      humanFeedback: {
        reconcile: async (_state, reviewedRevision) => {
          effects.push('provider');
          assert.equal(reviewedRevision, revision);
          if (providerFeedback === 'unavailable') { throw new Error('provider unavailable'); }
          return providerFeedback ? { source: 'review:4709', author: 'human', state: 'current', disposition: 'REQUEST_CHANGES',
            approval: false, reason: 'fix review continuation', findings: [{ id: 'H1', summary: 'fix review continuation' }] } : null;
        },
        acknowledge: async () => assert.fail('review preparation must preserve the unconsumed finding'),
      },
      reviewPreparation: { reviewPreparation: async () => { effects.push('prepare'); return { ok: false, error: 'stop after preparation' }; } },
    });
    Object.assign(fake.ports, {
      approvalRevocation: { revoke: async (input: { round: number; reason: string; operator: string }) => {
        effects.push('revoke');
        const outcome = await revoke.execute({ ...input, slug, occurredAt: '2026-10-01T12:00:00Z' });
        assert.equal(outcome.status, 'completed');
        assert.equal(store.mission().status, 'review');
        return { ok: true };
      } },
      retainedRepair: {
        read: async () => {
          effects.push('retained');
          assert.equal(store.mission().review?.rounds.at(-1)?.number, 2);
          return { evidence: { incidentId: 'retained', command: 'npm test', cwd: fake.ports.worktree, exitCode: 1,
            captureComplete: true, stdoutPath: '/retained/out', stderrPath: '/retained/err' }, stdout: 'failed', stderr: '' };
        },
        verify: async () => ({ ok: true, command: 'npm test' }),
        checkpoints: { open: async () => ({ name: 'CP-6', version: 1 }), readBlocker: async () => undefined,
          verify: async () => certifyCheckpoint(store, 'CP-6') },
      },
    });
    await runReviewLoop({ slug, isContinue: true, operatorInvocation: true, reboundsPerRound: 1 }, fake.ports);
    assert.deepEqual(effects, ['provider', 'revoke', 'retained', 'prepare']);
    const previous = store.mission().review?.rounds[0]?.decision;
    assert.equal(previous?.kind === 'approved' ? previous.revocation?.revokedBy : null,
      providerFeedback === true ? 'human' : 'operator');
    assert.equal(fake.launches.some(launch => launch.role === 'reviewer'), false);
  });
}

test('autonomous entry preserves an effective approval instead of resuming retained repair (PX-0077)', async () => {
  const review = approvedReview(slug);
  const round = review.rounds[0];
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review,
    reviewPreparationPending: true, assignee: round.implementer, declaredGates: ['npm test'],
    successCriteria: ['repair works'], checkpoints: [{ missionId: missionId(slug), name: 'CP-6', goalCheck: [],
      nextActionText: 'repair', repair: { incidentId: 'incident-6', command: 'npm test', attempt: 1,
        authorizedGates: ['npm test'], authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false } }],
  }));
  const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle: new MissionLifecycleService(store),
    state: new ReviewState(slug, { reviewer: round.reviewer, implementer: round.implementer, round: 1, phase: 'approved' }),
    humanFeedback: { reconcile: async () => assert.fail('autonomous entry must not require a strict provider read') },
  });
  Object.assign(fake.ports, {
    approvalRevocation: { revoke: async () => assert.fail('autonomous entry cannot stand down an operator approval') },
    retainedRepair: { read: async () => assert.fail('retained repair waits until the approval is stood down') },
  });

  await runReviewLoop({ slug, isContinue: true, reboundsPerRound: 1 }, fake.ports);

  assert.deepEqual(fake.exits, [1]);
  assert.match(fake.errors.join('\n'), new RegExp(`Retained verification for ${slug} is waiting for a direct operator review`));
  assert.equal(store.mission().review, review);
});

for (const scenario of ['equivalent rebase', 'bookkeeping', 'unknown coverage', 'human-only blocker', 'background stale approval'] as const) {
  test(`review entry preserves approval with ${scenario} (PX-0081)`, async () => {
    const base = approvedReview(slug);
    const [round] = base.rounds;
    assert.equal(round.decision?.kind, 'approved');
    const review = { ...base, rounds: [{ ...round, decision: { ...round.decision, revision: round.subject.revision } }] } as typeof base;
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'integration', review, assignee: round.implementer,
      ...(scenario === 'human-only blocker' ? { checkpoints: [{ missionId: missionId(slug), name: 'CP-6', goalCheck: [],
        nextActionText: 'operator decision', repair: { incidentId: 'incident', command: 'npm test', attempt: 1,
          authorizedGates: [], authorizedCriteria: [], evidenceRecorded: false, verified: false,
          blocker: { command: 'npm test', diagnostic: 'locked contract requires a correction',
            authorityReason: 'operator must resolve the locked contract', proposedCorrection: 'correct the check' } } }] } : {}),
    }));
    const samePatch = scenario === 'equivalent rebase';
    const identity = { branchHead: () => 'moved-head', onlyBookkeepingSince: () => scenario === 'bookkeeping',
      changeIdentity: (revision: string) => scenario === 'unknown coverage' ? null : samePatch ? 'same-patch' : revision };
    const selections: string[] = [];
    const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle: new MissionLifecycleService(store),
      state: new ReviewState(slug, { reviewer: round.reviewer, implementer: round.implementer, phase: 'approved' }),
      preReview: { head: identity.branchHead, approvalCoverage: current => missionApprovalCoverage(current, identity) },
      policyActions: { select: async ({ revision }) => { selections.push(revision); return { action: 'merge', failure: null }; },
        runTests: async () => assert.fail('policy did not select tests'), rebaseInProgress: () => false },
    });
    Object.assign(fake.ports, { approvalRevocation: { revoke: async () => assert.fail('entry has no authority to revoke this approval') } });
    await runReviewLoop({ slug, isContinue: true, operatorInvocation: scenario !== 'background stale approval' }, fake.ports);
    const canContinue = samePatch || scenario === 'bookkeeping';
    assert.deepEqual(selections, canContinue ? ['moved-head'] : []);
    assert.equal(store.mission().review, review);
    assert.deepEqual(fake.launches, []);
    assert.deepEqual(fake.exits, canContinue ? [] : [1]);
    if (!canContinue) { assert.match(fake.errors.join('\n'), /Restore the revision evidence|operator must resolve the locked contract|waiting for a direct operator review/); }
  });
}

// TASK-2806: a settled retained repair must reach a distinct, observable outcome.
for (const outcome of ['completed', 'failed', 'cancelled'] as const) {
  test(`retained repair ${outcome} outcome stays distinguishable at continuation (TASK-2806)`, async () => {
    const review = revokeApprovedDecision(approvedReview(slug), 1, {
      revokedAt: '2026-10-01T12:00:00Z', revokedBy: 'workflow', reason: 'gate failed',
      cause: { kind: 'integration-gate-failure', gate: 'npm test' },
    });
    const mission = fixtureMission(slug, { assignee: agentFamily('claude'), review, declaredGates: ['npm test'], successCriteria: ['repair works'], checkpoints: [{
      missionId: fixtureMission(slug).id, name: 'CP-6', goalCheck: [], nextActionText: 'repair',
      repair: { incidentId: 'incident-6', command: 'npm test', attempt: 1,
        authorizedGates: ['npm test'], authorizedCriteria: ['repair works'], evidenceRecorded: false, verified: false },
    }] });
    const store = inMemoryTransitionStore(mission);
    const calls = { launches: 0, checks: 0, certified: 0, handoffs: 0 };
    const fake = fakeReviewLoopPorts({ slug, missionStore: store,
      // The next lifecycle action; stop there so the case observes only the boundary.
      reviewPreparation: { reviewPreparation: async () => { calls.handoffs += 1; return { ok: true, gatekeeperPushedBack: true }; } },
      agents: { launch: async () => {
        calls.launches += 1;
        return { result: outcome === 'cancelled' ? { status: null, signal: 'SIGINT' } : { status: 0 } };
      } },
    });
    Object.assign(fake.ports, { retainedRepair: {
      read: async () => ({ evidence: { incidentId: 'retained', command: 'npm test', cwd: fake.ports.worktree,
        exitCode: 1, captureComplete: true, stdoutPath: '/retained/out', stderrPath: '/retained/err' }, stdout: 'failed', stderr: '' }),
      verify: async () => {
        calls.checks += 1;
        return outcome === 'completed' ? { ok: true, command: 'npm test' } : { ok: false, command: 'npm test', diagnostic: 'AssertionError: still fails' };
      },
      checkpoints: { open: async () => ({ name: 'CP-6', version: 1 }), readBlocker: async () => undefined,
        verify: async () => { calls.certified += 1; await certifyCheckpoint(store, 'CP-6'); } },
    } });
    await runReviewLoop({ slug, isContinue: true, implementer: 'claude', reboundsPerRound: 1 }, fake.ports);
    const after = store.mission();
    assert.deepEqual(after.review, mission.review, 'no approval is synthesized or round rewritten');
    assert.ok(fake.launches.every(launch => launch.role !== 'reviewer'), 'no reviewer is launched by repair settlement');
    if (outcome === 'completed') {
      assert.deepEqual(calls, { launches: 1, checks: 1, certified: 1, handoffs: 1 }, 'the verified repair proceeds to handoff');
      assert.equal(fake.errors.some(line => line.includes('Retained verification repair failed')), false);
      return;
    }
    assert.equal(calls.handoffs, 0, `${outcome} repair never advances the lifecycle`);
    assert.equal(calls.certified, 0);
    assert.deepEqual(fake.exits, [1]);
    if (outcome === 'failed') {
      assert.deepEqual({ launches: calls.launches, checks: calls.checks }, { launches: 1, checks: 1 });
      assert.match(fake.errors.join('\n'), /still fails/, 'the repair failure is reported');
    } else {
      assert.equal(calls.checks, 0, 'a cancelled agent run is not verified as a repair');
      assert.doesNotMatch(fake.errors.join('\n'), /still fails/);
    }
  });
}

// TASK-2878: once the implementer completes a repair and records the resulting candidate,
// the Mission leaves `active` through the normal review handoff and POMDP plans the verdicts.
import { currentReviewRound } from '../../../../src/domain/review.js';
import { recordApprovalSuperseded } from '../../../../src/domain/approval-coverage.js';

import { beginTestsRepairPreparation, recordTestsRepair, repairedCandidateFixture } from '../../../helpers/completed-repair-review.js';

for (const entry of ['operator', 'automatic'] as const) {
  test(`completed repair hands the changed candidate to review before POMDP dispatch (${entry} entry, TASK-2878)`, async () => {
    const taskSlug = `review-start-${entry}`;
    const { store, fake, order, repaired } = await repairedCandidateFixture(taskSlug);

    await runReviewLoop({ slug: taskSlug, isContinue: true, operatorInvocation: entry === 'operator', actionLimit: 40 }, fake.ports);

    const mission = store.mission();
    const current = currentReviewRound(mission.review!);
    const withdrawn = mission.review!.rounds[0].decision;
    assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', `policy:${repaired}`, 'tests'],
      `the completed repair must reach review before POMDP dispatches: ${fake.errors.join('\n')}`);
    assert.equal(order.filter(name => name === 'tests').length, 1, 'the selected action starts once');
    assert.equal(mission.status, 'review', 'the completed repair leaves active through the existing lifecycle handoff');
    assert.equal(current.decision, null, 'the earlier approval cannot authorize the repaired patch');
    assert.equal(current.subject.revision, repaired, 'the open round is the repaired candidate');
    assert.equal(withdrawn?.kind, 'approved', 'the earlier approval stays in history');
    assert.equal(withdrawn?.kind === 'approved' ? withdrawn.revocation?.cause?.kind : null, entry === 'automatic' ? 'completed-tests-repair' : 'stale-approval');
    assert.deepEqual(fake.errors, []);
    assert.deepEqual(fake.exits, []);
  });
}

for (const entry of ['automatic', 'operator'] as const) {
  test(`interrupted completed-repair handoff retries on the same round (${entry}, TASK-2878)`, async () => {
    const taskSlug = 'review-start-retry';
    const { store, fake, order, repaired, gate } = await repairedCandidateFixture(taskSlug);
    gate.preparationInterrupted = true;
    await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

    const handoff = store.mission();
    const opened = currentReviewRound(handoff.review!);
    const interruptedErrors = fake.errors.length;
    assert.equal(handoff.status, 'review', 'the stand-down and handoff survived the interruption');
    assert.equal(opened.decision, null);
    assert.deepEqual(order, ['stand-down', 'prepare-interrupted']);

    gate.preparationInterrupted = false;
    await runReviewLoop({ slug: taskSlug, isContinue: true, operatorInvocation: entry === 'operator', actionLimit: 40 }, fake.ports);

    const mission = store.mission();
    assert.deepEqual(order.slice(2, 5), ['prepare', `policy:${repaired}`, 'tests'], `retry: ${fake.errors.join('\n')}`);
    assert.equal(mission.review!.rounds.length, 2, 'the retry opens no duplicate review round');
    assert.equal(currentReviewRound(mission.review!).number, opened.number);
    assert.equal(currentReviewRound(mission.review!).subject.revision, repaired);
    assert.equal(fake.errors.length, interruptedErrors, 'the retry reports nothing new');
    assert.deepEqual(fake.exits, [1], 'only the interrupted preparation exited');
    assert.deepEqual(fake.launches, []);
  });
}

for (const moved of [false, true]) {
test(moved ? 'a moved checkout cannot schedule work for a submitted repair handoff (TASK-2878)'
  : 'interruption after durable review submission resumes the submitted round (TASK-2878)', async () => {
  const taskSlug = 'review-start-submitted';
  const { store, fake, order, repaired, gate, branch } = await repairedCandidateFixture(taskSlug);
  gate.selectionInterrupted = true;
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports).catch(() => undefined);

  const submitted = currentReviewRound(store.mission().review!);
  assert.deepEqual(order, ['stand-down', 'prepare', 'select-interrupted']);
  assert.equal(store.mission().status, 'review');
  assert.equal(submitted.subject.revision, repaired);

  gate.selectionInterrupted = false;
  if (moved) { branch.head = 'unrelated-candidate'; }
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  const resumed = order.slice(3);
  assert.equal(resumed.includes('stand-down'), false, `the approval is not stood down twice: ${fake.errors.join('\n')}`);
  assert.deepEqual(resumed, moved ? [] : [`policy:${repaired}`, 'tests', `policy:${repaired}`]);
  if (moved) { assert.match(fake.errors.join('\n'), /checkout is now unrelated-candidate/); }
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.equal(store.mission().review!.rounds.length, 2, 'the resume opens no duplicate review round');
  assert.equal(currentReviewRound(store.mission().review!).number, submitted.number);
  assert.deepEqual(fake.launches, [], 'no repair or reviewer is relaunched');
});
}

test('drift during preparation cannot rebind the handoff at submission (TASK-2878)', async () => {
  const taskSlug = 'review-start-preparation-drift';
  const { store, fake, order, gate, branch, repaired } = await repairedCandidateFixture(taskSlug);
  gate.duringPreparation = async () => { branch.head = 'unrelated-candidate'; };

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare']);
  assert.match(fake.errors.join('\n'), /checkout is now unrelated-candidate/);
  assert.equal(store.mission().reviewPreparationPending, true);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
});

test('preparation may submit an equivalent replay of the repaired patch (TASK-2878)', async () => {
  const taskSlug = 'review-start-replayed-repair';
  const { store, fake, order, gate, branch } = await repairedCandidateFixture(taskSlug);
  branch.equivalentRevision = 'rebased-repair';
  gate.duringPreparation = async () => { branch.head = branch.equivalentRevision; };

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', 'policy:rebased-repair', 'tests']);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, 'rebased-repair');
  assert.equal(store.mission().reviewPreparationPending, undefined);
});

test('bookkeeping after durable repair submission still permits policy dispatch (TASK-2878, claude:F13)', async () => {
  const taskSlug = 'review-start-bookkeeping-after-submit';
  const { store, fake, order, gate, branch, repaired } = await repairedCandidateFixture(taskSlug);
  branch.equivalentRevision = 'backlog-mirror-commit';
  gate.afterSubmission = () => { branch.head = branch.equivalentRevision; };
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare', 'policy:backlog-mirror-commit', 'tests', 'policy:backlog-mirror-commit'],
    fake.errors.join('\n'));
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.equal(store.mission().review!.rounds.length, 2);
  assert.deepEqual(fake.exits, []);
});

test('interrupted preparation resumes a later tests repair on the same round (TASK-2878, F14)', async () => {
  const taskSlug = 'review-start-later-tests-repair';
  const fixture = await repairedCandidateFixture(taskSlug);
  const { store, fake, order, gate, branch, repaired } = fixture;
  gate.failTestsAndInterrupt = true;
  const entry = { slug: taskSlug, isContinue: true, actionLimit: 40 };
  await assert.rejects(runReviewLoop(entry, fake.ports), /controller interrupted/);
  const mission = store.mission();
  const submitted = currentReviewRound(mission.review!);
  assert.equal(mission.reviewPreparationPending, undefined);
  assert.equal(submitted.subject.revision, repaired);
  assert.deepEqual(order, ['stand-down', 'prepare', `policy:${repaired}`, 'tests', 'select-interrupted']);

  branch.head = 'subsequent-tests-repair';
  await beginTestsRepairPreparation(fixture, taskSlug, submitted.number);
  assert.equal(store.mission().reviewPreparationPending, true);
  const beforeRetry = order.length;
  gate.failTestsAndInterrupt = false;
  gate.selectionInterrupted = false;

  await runReviewLoop(entry, fake.ports);

  assert.deepEqual(order.slice(beforeRetry), ['prepare', `policy:${branch.head}`, 'tests', `policy:${branch.head}`],
    fake.errors.join('\n'));
  assert.equal(store.mission().reviewPreparationPending, undefined);
  assert.equal(currentReviewRound(store.mission().review!).number, submitted.number);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, branch.head);
  assert.deepEqual(fake.launches, []);
});

// A changed HEAD alone cannot hand off an approval, even with an unrelated checkpoint.
for (const mismatch of ['supersession-only', 'unfinished', 'pre-approval', 'revision', 'round', 'implementer', 'worktree'] as const) {
  test(`automatic entry keeps the approval when tests repair evidence is ${mismatch} (TASK-2878)`, async () => {
    const taskSlug = 'review-start-unexplained';
    const { store, fake, order, repaired, branch } = await repairedCandidateFixture(taskSlug,
      mismatch === 'supersession-only' ? 'missing' : mismatch === 'unfinished' || mismatch === 'pre-approval' ? mismatch : 'completed');
    const { mission, version } = await store.load();
    if (mismatch === 'supersession-only') {
      await store.save({ ...mission, review: recordApprovalSuperseded(mission.review!,
        { supersededAt: '2026-11-27T12:00:00Z', supersedingRevision: repaired, recordedBy: 'px rebase' }) }, version);
    }
    if (mismatch === 'revision') { branch.head = 'unexplained-candidate'; }
    if (mismatch === 'round' || mismatch === 'implementer' || mismatch === 'worktree') {
      await store.save({ ...mission, checkpoints: mission.checkpoints.map(cp => cp.repair?.testsAction ? { ...cp,
        recording: { ...cp.recording!, recordedRound: mismatch === 'round' ? 2 : 1 },
        repair: { ...cp.repair,
          occurrence: { ...cp.repair.occurrence!, worktree: mismatch === 'worktree' ? '/another-checkout' : fake.ports.worktree },
          testsAction: { ...cp.repair.testsAction, ...(mismatch === 'implementer' ? { implementer: agentFamily('claude') } : {}) },
        },
      } : cp) }, version);
    }

    await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

    assert.deepEqual(order, []);
    assert.equal(store.mission().status, 'active');
    assert.equal(store.mission().review!.rounds.length, 1);
    assert.deepEqual(fake.exits, [1]);
  });
}

// The authorized candidate is fixed when the checkpoint is read, not when each later owner reads HEAD.
test('a candidate that moves while the stand-down is pending keeps the approval (TASK-2878)', async () => {
  const taskSlug = 'review-start-moved';
  const { store, fake, order, branch } = await repairedCandidateFixture(taskSlug);
  Object.assign(fake.ports, { humanFeedback: { ...fake.ports.humanFeedback,
    reconcile: async () => { branch.head = 'unrelated-candidate'; return null; } } });
  await fake.ports.state.persist(new ReviewState(taskSlug, { round: 1, phase: 'approved' }));

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down']);
  assert.equal(store.mission().review!.rounds.length, 1);
  assert.match(fake.errors.join('\n'), /candidate changed during review entry/);
});

test('a candidate that moves after the stand-down is not submitted automatically (TASK-2878)', async () => {
  const taskSlug = 'review-start-drift';
  const { store, fake, order, repaired, gate, branch } = await repairedCandidateFixture(taskSlug);
  gate.preparationInterrupted = true;
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  gate.preparationInterrupted = false;
  branch.head = 'unrelated-candidate';
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare-interrupted', 'prepare']);
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.match(fake.errors.join('\n'), /handed off the repaired candidate repaired-candidate, but the checkout is now unrelated-candidate/);
});

test('a candidate that moves during the awaited provider check is not submitted automatically (TASK-2878)', async () => {
  const taskSlug = 'review-start-provider-drift';
  const { store, fake, order, repaired, branch } = await repairedCandidateFixture(taskSlug);
  Object.assign(fake.ports, { provider: {
    ensureReachable: async () => { branch.head = 'unrelated-candidate'; return true; },
    openPullRequest: () => ({ kind: 'pull-request', provider: 'forgejo', id: '7', url: null,
      sourceBranch: `mission/${taskSlug}`, targetBranch: 'main' }),
  } });

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, ['stand-down', 'prepare'], `preparation must not submit the moved candidate: ${fake.errors.join('\n')}`);
  assert.equal(store.mission().review!.rounds.length, 2, 'the stand-down is not repeated');
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
  assert.match(fake.errors.join('\n'), /handed off the repaired candidate repaired-candidate, but the checkout is now unrelated-candidate/);
});

test('a loop entry without the continuation flag still prepares the handoff (TASK-2878)', async () => {
  const taskSlug = 'review-start-unflagged';
  const { fake, order, repaired } = await repairedCandidateFixture(taskSlug);
  Object.assign(fake.ports, { provider: { ...fake.ports.provider, ensureReachable: async () => true,
    openPullRequest: () => ({ id: '7', url: 'http://fixture/pulls/7' }) } });

  await runReviewLoop({ slug: taskSlug, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order.slice(0, 3), ['stand-down', 'prepare', `policy:${repaired}`], fake.errors.join('\n'));
});

for (const completion of ['BLOCKED', 'PARKED', 'committed'] as const) {
  test(`reconciles an interrupted tests handoff according to its durable reply (${completion}, TASK-2878)`, async () => {
    const taskSlug = 'review-start-reconcile-tests';
    const { store, fake, order, repaired } = await repairedCandidateFixture(taskSlug, completion);
    await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

    const mission = store.mission();
    const recorded = mission.checkpoints.at(-1)?.repair?.testsAction;
    if (completion === 'committed') {
      assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', `policy:${repaired}`, 'tests']);
      assert.equal(recorded?.repairedRevision, repaired);
      assert.equal(mission.review!.rounds.length, 2);
    } else {
      assert.deepEqual(order, []);
      assert.equal(recorded?.completedAt, undefined);
      assert.equal(mission.status, 'active');
      assert.equal(mission.review!.rounds.length, 1);
    }
  });
}

test('a providerless completed tests checkpoint drives the first handoff (TASK-2878)', async () => {
  const taskSlug = 'review-start-providerless';
  const { store, fake, order, repaired } = await repairedCandidateFixture(taskSlug);
  assert.equal(fake.ports.provider, null);
  assert.deepEqual(store.mission().review!.reviewEvents, []);
  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order.slice(0, 4), ['stand-down', 'prepare', `policy:${repaired}`, 'tests'], fake.errors.join('\n'));
  assert.equal(currentReviewRound(store.mission().review!).subject.revision, repaired);
});

test('a newer unfinished tests occurrence cannot borrow an earlier completion (TASK-2878)', async () => {
  const taskSlug = 'review-start-newer-repair';
  const { store, fake, order } = await repairedCandidateFixture(taskSlug);
  await recordTestsRepair(store, taskSlug, fake.ports.worktree, 'judged-patch', null, { runId: 'newer-tests' });

  await runReviewLoop({ slug: taskSlug, isContinue: true, actionLimit: 40 }, fake.ports);

  assert.deepEqual(order, []);
  assert.equal(store.mission().review!.rounds.length, 1);
  assert.match(fake.errors.join('\n'), /waiting for a direct operator review/);
});

test('fresh entry still honors skip preparation for a pending round unrelated to a tests repair (TASK-2878)', async () => {
  const taskSlug = 'review-start-unrelated-preparation';
  const review = pendingReview(taskSlug);
  const store = inMemoryTransitionStore(fixtureMission(taskSlug, {
    status: 'review', review, reviewPreparationPending: true, assignee: review.rounds[0].implementer,
  }));
  const fake = fakeReviewLoopPorts({
    slug: taskSlug, missionStore: store,
    state: new ReviewState(taskSlug, { reviewer: 'claude', implementer: 'codex', round: 1, phase: 'reviewing' }),
    reviewPreparation: { reviewPreparation: async () => { assert.fail('an unrelated pending round must honor skipReviewPreparation'); } },
  });

  await runReviewLoop({ slug: taskSlug, skipReviewPreparation: true, actionLimit: 40 }, fake.ports);

  assert.equal(store.mission().reviewPreparationPending, true);
});
