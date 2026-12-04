import { repairedCandidateFixture } from '../../helpers/completed-repair-review.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';
import { runReviewLoop } from '../../../src/application/review-loop/review-loop.js';
import { fixtureMission, inMemoryTransitionStore } from '../../fixtures/mission-builders.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import type { MissionLoadResult } from '../../../src/application/domain-ports.js';
/**
 * Handoff half of fresh repair proof (TASK-2665): after reviewer-requested changes
 * or an integration bounceback, handoff requires rows recorded in the repair round
 * for the criteria the findings or failed gate name. The record-time half lives in
 * the checkpoint repair freshness suite.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { ReviewPreparationCommandUseCase } from '../../../src/application/review-preparation-command-use-case.js';
import { SLUG, ROOT, makeRecorder, makePorts, runOptions, reviewPreparationTransitionValue } from "../../helpers/review-preparation-ports.js";
import { MissionCheckpointService } from '../../../src/application/mission-checkpoint-service.js';
import { missionVersion, type MissionStore } from '../../../src/application/domain-ports.js';
import { missionId, type Mission } from '../../../src/domain/mission.js';
import { classifyError } from '../../../src/application/failure-classification.js';
import { reviewFindingId, applyImplementerCommand, applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, currentReviewRound, revokeApprovedDecision, startReview, type Review } from '../../../src/domain/review.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { ReviewPreparationGateRecovery } from '../../../src/application/review-preparation-gate-recovery.js';
import { DeclaredGateRunner } from '../../../src/application/review-preparation-declared-gates.js';
import { preparationFailure } from '../../../src/application/review-preparation-failure.js';

function contractServices(load: () => Promise<MissionLoadResult>) {
  return {
    missionServices: async () => ({
      checkpoints: { record: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
      lifecycle: { transition: async () => ({ durableEvidence: [],  status: 'completed' as const, value: reviewPreparationTransitionValue() }) },
      store: { load },
      nel: { recordNel: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
    }),
  };
}

const DRAFTED_BRIEF = { goal: 'g', why: 'w', scope: 's', outOfScope: [] };

// Real repair facts drive freshness: reviewer-requested changes (ordinary F-ids
// or classifier `success-criterion-N` ids) and an integration bounceback (a
// revoked approval followed by a pending round). A row remembers the review round
// it was recorded in; proof from an earlier round is valid for coverage but stale
// as repair evidence, so a repair that wrote nothing fresh is refused.
const REPAIR_REF = 'test/unit/application/review-preparation-repair-freshness-contract.test.ts';

test('review preparation retains the mapped primary across verification retries (px-0097.07 F3)', async () => {
  const primary = { agent: 'opencode', provider: 'one', model: 'main' };
  const target = { agent: 'pi', provider: 'two', model: 'alternate' };
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { status: 'active', assignee: agentFamily(primary.agent) }));
  const recorder = makeRecorder();
  const ports = makePorts(recorder);
  const recovery = new ReviewPreparationGateRecovery(ports, new DeclaredGateRunner(ports));
  const failure = preparationFailure('missing checkpoint evidence', 'incomplete-evidence');
  const launched: string[] = [];
  const verified: (string | null)[] = [];
  const result = await recovery.repairPreparationFailure(SLUG, failure, {
    root: ROOT, attempts: 2, log: () => {}, error: () => {},
    services: { ...await ports.missionServices!(ROOT, { missionDir: ROOT }), store, lifecycle: new MissionLifecycleService(store) },
    async startAgent(_step, options) {
      launched.push(options.agent!);
      assert.equal(options.sessionPolicy, 'fresh-ephemeral');
      if (launched.length === 1) {
        assert.equal(options.agentRoute, undefined);
        return { agent: target.agent, agentRoute: target, mappedPrimary: primary, result: { status: 0 } };
      }
      assert.deepEqual(options.agentRoute, primary);
      return { agent: primary.agent, agentRoute: primary, result: { status: 0 } };
    },
    async verify() {
      verified.push(store.mission().assignee);
      return verified.length === 1 ? failure : { ok: true };
    },
  });
  assert.equal(result.ok, true, result.error ?? recorder.errors.join('\n'));
  assert.deepEqual(launched, [primary.agent, primary.agent]);
  assert.deepEqual(verified, [target.agent, primary.agent]);
});

async function handOffRepair(
  kind: 'finding-F4' | 'finding-F4-criterion-1' | 'classifier-criterion-1' | 'bounceback' | 'bounceback-gate',
  freshCriteria: readonly string[],
) {
  const targetRef = path.join(ROOT, REPAIR_REF);
  const base = {
    subject: { change: { kind: 'local-branch' as const, sourceBranch: `mission/${SLUG}`, targetBranch: 'main' }, revision: changeRevision('rev') }, reviewer: agentFamily('codex'),
    implementer: agentFamily('custom'), startedAt: '2026-01-01T00:00:00Z',
    disposition: null, reviewerRetryCount: 0, implementerRetryCount: 0,
  };
  const findingId = kind.startsWith('finding-F4') ? 'F4' : 'success-criterion-1';
  const rounds: Review['rounds'] = kind.startsWith('bounceback')
    ? [
      { ...base, number: 1, phase: 'approved', response: null, decision: {
        kind: 'approved', decidedAt: '2026-01-01T01:00:00Z', comment: null, source: { kind: 'local' },
        revocation: { revokedAt: '2026-01-01T02:00:00Z', revokedBy: 'px', reason: 'gate', cause: { kind: 'integration-gate-failure', gate: kind === 'bounceback-gate' ? 'unit-first' : 'g' } },
      } },
      { ...base, number: 2, phase: 'reviewing', response: null, decision: null },
    ]
    : [{
      ...base, number: 1, phase: 'fixing',
      decision: { kind: 'changes-requested', decidedAt: '2026-01-01T01:00:00Z', comment: null, findings: [
        { id: reviewFindingId(findingId), summary: kind === 'finding-F4-criterion-1' ? 'Success criterion 1 has no fix evidence' : 'repair', location: null },
      ] },
      // The implementer's resolution precedes the repair handoff, which then
      // begins the next round.
      response: { kind: 'resolved', respondedAt: '2026-01-01T02:00:00Z', resolutions: [
        { findingId: reviewFindingId(findingId), kind: 'fixed', evidence: REPAIR_REF },
      ], resultingRevision: changeRevision('rev') },
    }];
  const freshRound = rounds.length;
  const review: Review = { rounds, intervention: null, stageLaunches: [], reviewEvents: [] };
  const row = (criterion: string) => ({
    criterion, evidence: criterion === 'first' ? `${REPAIR_REF} via unit-first` : REPAIR_REF, recordedRound: freshCriteria.includes(criterion) ? freshRound : 0,
  });
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    ...contractServices(async () => ({
      kind: 'found' as const,
      mission: fixtureMission(SLUG, { assignee: agentFamily('custom'),
        // Valid prior A/B proof in CP-1; CP-2 is the repair checkpoint.
        checkpoints: [
          { missionId: missionId(SLUG), name: 'CP-1', goalCheck: [row('first'), row('second')], nextActionText: 'review' },
          { missionId: missionId(SLUG), name: 'CP-2', goalCheck: [row('second')], nextActionText: 'review' },
        ],
        brief: DRAFTED_BRIEF,
        successCriteria: ['first', 'second'],
        completedSuccessCriteria: [0, 1],
        declaredGates: ['npm test'],
        review,
      }),
      version: missionVersion(4),
    })),
    fileSystem: { existsSync: (target: string) => target === targetRef, readText: () => '', writeText: () => {}, listNames: () => [], listEntries: () => [] },
  });
  const loaded = await ports.missionServices!(ROOT, { missionDir: ROOT });
  const state = await loaded.store.load(missionId(SLUG));
  assert.equal(state.kind, 'found');
  if (state.kind !== 'found') { throw new Error('fixture missing'); }
  const readiness = evaluateMissionEvidence({ draftedInDb: true, checkpoints: state.mission.checkpoints,
    successCriteria: state.mission.successCriteria ?? [], completedSuccessCriteria: state.mission.completedSuccessCriteria ?? [],
    gates: state.mission.declaredGates ?? [], review: state.mission.review }, ports.fileSystem, ROOT);
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(readiness.ready, result.ok, "shared readiness and review preparation agree");
  if (!result.ok) { assert.equal(readiness.findings[0].message, result.error); }
  return { result, recorder };
}

test("review preparation rejects unchanged proof when ordinary F-id findings request a repair (TASK-2665)", async () => {
  const { result, recorder } = await handOffRepair('finding-F4', []);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no fresh fix evidence recorded in this review round for \(any\)/);
  assert.match(result.error ?? '', /px checkpoint record --name CP-2/);
  assert.equal(classifyError(result.error ?? '', result.failureReason).dispatchAction, 'AutoSendBack');
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation rejects a bounceback repair that wrote no fresh proof (TASK-2665)", async () => {
  const { result, recorder } = await handOffRepair('bounceback', []);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no fresh fix evidence recorded in this review round for \(any\)/);
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation rejects a bounceback repair fresh only for a criterion the failed gate does not touch (TASK-2665)", async () => {
  const { result, recorder } = await handOffRepair('bounceback-gate', ['second']);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no fresh fix evidence recorded in this review round for first/);
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation rejects a repair that leaves a criterion a finding names on stale proof (TASK-2665)", async () => {
  const { result, recorder } = await handOffRepair('classifier-criterion-1', ['second']);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no fresh fix evidence recorded in this review round for first/);
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation rejects a fresh row for the wrong criterion when an F-id finding names another (TASK-2665)", async () => {
  const { result, recorder } = await handOffRepair('finding-F4-criterion-1', ['second']);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no fresh fix evidence recorded in this review round for first/);
  assert.deepEqual(recorder.transitions, []);
  assert.equal((await handOffRepair('finding-F4-criterion-1', ['first'])).result.ok, true);
});

// Repair lifecycle over recorded state, using the real review transitions: a
// bounceback on a gate, a repair that replaces the gate-citing reference in the
// same checkpoint, an independent re-review approval, then the same gate failing
// again. Record writes through the real checkpoint service and handoff reads the
// very mission record saved. The repaired criterion stays owed for that gate;
// an unrelated criterion stays retained.
test("a repeated bounceback on the same gate keeps only the repaired criterion owed from record through review preparation (TASK-2665)", async () => {
  const targetRef = path.join(ROOT, REPAIR_REF);
  const fileSystem = { existsSync: (target: string) => target === targetRef, readText: () => '', writeText: () => {}, listNames: () => [], listEntries: () => [] };
  const reviewer = agentFamily('claude');
  const implementer = agentFamily('codex');
  const eligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' });
  const approve = (review: Review) => applyReviewerCommand(review, { type: 'approve', decidedAt: '2026-01-01T03:00:00Z', comment: null, source: { kind: 'local' } });
  const bounce = (review: Review, gate: string) => revokeApprovedDecision(review, review.rounds.length, {
    revokedAt: '2026-01-01T04:00:00Z', revokedBy: 'px', reason: 'gate', cause: { kind: 'integration-gate-failure', gate },
  });
  let review = bounce(approve(startReview({
    change: { kind: 'local-branch', sourceBranch: 'mission/task-2665', targetBranch: 'main' }, revision: changeRevision('approved-commit'),
  }, reviewer, implementer, '2026-01-01T00:00:00Z', eligibility)), 'unit-first');
  const id = missionId('task-2665');
  let mission = fixtureMission(id, { assignee: implementer,
    id, successCriteria: ['first', 'second'], completedSuccessCriteria: [0, 1], brief: DRAFTED_BRIEF, declaredGates: ['npm test'],
    checkpoints: [{ missionId: id, name: 'CP-1', nextActionText: 'review', goalCheck: [
      { criterion: 'first', evidence: `${REPAIR_REF} via unit-first` }, { criterion: 'second', evidence: `${REPAIR_REF} via unit-second`, recordedRound: 1 },
    ] }],
    review,
  });
  let version = missionVersion(1);
  const store: import('../../../src/application/domain-ports.js').MissionTransitionStore = {
    load: async () => ({ kind: 'found', mission, version }),
    save: async (next) => { mission = next; version = missionVersion(version + 1); return version; },
    saveWithTransition: async (next, expected) => store.save(next, expected),
  };
  const service = new MissionCheckpointService(store, { fileSystem: fileSystem, rootFor: () => ROOT });
  const record = (criterion: string, evidence = REPAIR_REF) => service.record({
    operationId: 'op', missionId: id, capabilities: new Set(['checkpoint:record']), expectedVersion: version,
    checkpoint: { missionId: id, name: 'CP-1', nextActionText: 'continue', goalCheck: [{ criterion, evidence }] },
  });
  const reviewPreparation = async () => {
    const recorder = makeRecorder();
    const ports = makePorts(recorder, {
      fileSystem,
      reviewIdentity: { resolveReviewIdentity: async () => ({ forgejoUser: 'codex' }) },
      agentSelection: { eligibleAgentsForStep: () => ['claude', 'codex'], selectAgent: () => 'claude' },
      missionServices: async () => ({
        checkpoints: service,
        store,
        nel: { recordNel: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
        lifecycle: new MissionLifecycleService(store),
      }),
    });
    return new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  };
  const assertPrepared = async () => { const result = await reviewPreparation(); assert.equal(result.ok, true, result.error ?? ''); };
  // First bounceback on unit-first: the unrelated criterion cannot stand in for the affected one.
  assert.equal((await record('second')).status, 'failed');
  assert.equal((await record('first')).status, 'completed');
  // Complete the first repair handoff before the independent reviewer approves.
  await assertPrepared();
  assert.equal(mission.review!.rounds.at(-1)!.reviewer, reviewer);
  assert.equal(mission.review!.rounds.at(-1)!.implementer, implementer);
  mission = { ...mission, review: approve(mission.review!) } as Mission;

  // A reviewer-requested repair replaces A without a failed gate. Its historical
  // unit-first obligation must survive, while stamped B remains unrelated.
  review = bounce(mission.review!, 'unit-first');
  review = applyReviewerCommand(review, { type: 'request-changes', decidedAt: '2026-01-01T05:00:00Z',
    comment: null, findings: [{ id: reviewFindingId('F4'), summary: 'Success criterion 1 needs a repair', location: null }] });
  mission = { ...mission, status: 'active', review } as Mission;
  assert.equal((await record('first', `${REPAIR_REF} via unit-other`)).status, 'completed');
  mission = { ...mission, review: applyImplementerCommand(mission.review!, {
    type: 'submit-resolution', respondedAt: '2026-01-01T06:00:00Z',
    resolutions: [{ findingId: reviewFindingId('F4'), kind: 'fixed', evidence: REPAIR_REF }],
    resultingRevision: changeRevision('reviewer-repair'),
  }) } as Mission;
  await assertPrepared();
  mission = { ...mission, review: approve(mission.review!) } as Mission;

  // A different gate repair must accumulate, rather than replace, gate history.
  mission = { ...mission, status: 'active', review: bounce(mission.review!, 'unit-second') } as Mission;
  assert.equal((await record('second')).status, 'completed');
  await assertPrepared();
  mission = { ...mission, review: approve(mission.review!) } as Mission;
  mission = { ...mission, status: 'active', review: bounce(mission.review!, 'unit-other') } as Mission;
  assert.equal((await record('first')).status, 'completed');
  await assertPrepared();
  mission = { ...mission, review: approve(mission.review!) } as Mission;

  mission = { ...mission, status: 'active', review: bounce(mission.review!, 'unit-first') } as Mission;
  assert.equal((await record('second')).status, 'failed', 'repaired first is still owed for unit-first');
  const refused = await reviewPreparation();
  assert.equal(refused.ok, false);
  assert.match(refused.error ?? '', /no fresh fix evidence recorded in this review round for first/);
  assert.equal((await record('first')).status, 'completed');
  const rows = mission.checkpoints[0].goalCheck;
  assert.deepEqual(rows[0].repairedGates, ['unit-first', 'unit-other']);
  assert.deepEqual(rows[1].repairedGates, ['unit-second']);
  await assertPrepared();
  assert.equal(mission.review!.rounds.at(-1)!.reviewer, reviewer);
  assert.equal(mission.review!.rounds.at(-1)!.implementer, implementer);
  mission = { ...mission, review: approve(mission.review!) } as Mission;
  assert.equal(mission.review!.rounds.at(-1)!.decision!.kind, 'approved');
});

test("review preparation accepts a partial fresh repair that keeps unrelated retained proof (TASK-2665)", async () => {
  const { result, recorder } = await handOffRepair('finding-F4', ['first']);
  assert.equal(result.ok, true);
  assert.deepEqual(recorder.transitions, ['review']);
});

test("review preparation accepts a repair that re-evidences the criterion a finding names (TASK-2665)", async () => {
  const { result } = await handOffRepair('classifier-criterion-1', ['first']);
  assert.equal(result.ok, true);
});

// Readiness and both handoff paths share recorded policies (TASK-2713).
import { evaluateMissionEvidence, type EvidenceContract } from '../../../src/application/mission-evidence-readiness.js';
import { ReviewPreparationContractVerifier } from '../../../src/application/review-preparation-contract.js';

test('review preparation still requires fix evidence for a policy test repair (TASK-2880)', async () => {
  const { inMemoryTransitionStore } = await import('../../fixtures/mission-builders.js');
  const { RepairCheckpointService } = await import('../../../src/application/repair-checkpoint-service.js');
  const id = missionId(SLUG);
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { brief: DRAFTED_BRIEF, successCriteria: ['first'],
    completedSuccessCriteria: [0], checkpoints: [{ missionId: id, name: 'CP-1', nextActionText: 'review',
      goalCheck: [{ criterion: 'first', evidence: REPAIR_REF }] }] }));
  const failedGate = { key: 'integration', command: 'npm run integration', exitCode: 1 };
  await new RepairCheckpointService(store).openTestsRepair(SLUG, ROOT, 'failed-revision', {
    kind: 'ready', runId: 'failed-run', failedGate, failedGates: [failedGate], brief: 'integration failed',
  });
  const recorder = makeRecorder(), ports = makePorts(recorder);
  const contract = { draftedInDb: true, gates: [], review: null, successCriteria: ['first'], completedSuccessCriteria: [0],
    checkpoints: store.mission().checkpoints };
  assert.equal(contract.checkpoints[1].repair?.evidenceRecorded, false);
  assert.equal(evaluateMissionEvidence(contract, ports.fileSystem, ROOT).primaryStopReason, 'missing-checkpoint');
  const preparation = new ReviewPreparationContractVerifier(ports).verifyCheckpointEvidence(SLUG, {
    ...contract, ok: true, mirrorOwnership: { kind: 'required', authority: 'backlog' },
  }, { rootDir: ROOT, missionDirPath: ROOT, log: () => {}, error: () => {} });
  assert.match('error' in preparation ? preparation.error ?? '' : '', /Planned checkpoint evidence is missing.*CP-2/);
});

test('readiness reports CP-5 and CP-6 together with coverage and every bad reference (TASK-2713)', () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder);
  const contract: EvidenceContract = {
    draftedInDb: true, gates: [], review: null, successCriteria: ['first', 'second'], completedSuccessCriteria: [0, 1],
    checkpoints: [1, 2, 3, 4, 5, 6].map(number => ({ missionId: missionId(SLUG), name: `CP-${number}`, nextActionText: 'continue',
      goalCheck: number < 5 ? [{ criterion: 'first', evidence: 'unresolvable proof' }] : [] })),
  };
  const result = evaluateMissionEvidence(contract, ports.fileSystem, ROOT);
  assert.equal(result.ready, false);
  assert.deepEqual(result.findings.filter(item => item.code === 'missing-checkpoint').map(item => item.checkpoint), ['CP-5', 'CP-6']);
  assert.equal(result.findings.filter(item => item.code === 'unverifiable-reference').length, 4);
  assert.deepEqual(result.findings.filter(item => item.code === 'uncovered-criterion').map(item => item.criterion), ['second']);
  const reviewPreparation = new ReviewPreparationContractVerifier(ports).verifyCheckpointEvidence(SLUG, {
    ...contract, ok: true, mirrorOwnership: { kind: 'required', authority: 'backlog' },
  }, {
    rootDir: ROOT, missionDirPath: ROOT, log: recorder.log.push.bind(recorder.log), error: recorder.errors.push.bind(recorder.errors),
  });
  assert.equal('error' in reviewPreparation && reviewPreparation.error, result.findings[0].message);
});

test('readiness prioritizes a typed human-only blocker over incomplete evidence and prose (TASK-2713)', () => {
  const ports = makePorts(makeRecorder());
  const contract: EvidenceContract = { draftedInDb: true, gates: ['npm test'], review: null,
    successCriteria: ['first'], completedSuccessCriteria: [], checkpoints: [{ missionId: missionId(SLUG), name: 'CP-5', goalCheck: [],
      nextActionText: 'Blocker resolved; all done', repair: { incidentId: 'incident', command: 'npm test', authorizedGates: ['npm test'],
        authorizedCriteria: ['first'], attempt: 1, evidenceRecorded: false, verified: false,
        blocker: { command: 'npm test', diagnostic: 'contradictory requirement', authorityReason: 'locked contract', proposedCorrection: 'operator decision' } } }] };
  const result = evaluateMissionEvidence(contract, ports.fileSystem, ROOT);
  assert.equal(result.primaryStopReason, 'human-only-contract-blocker');
  assert.ok(result.findings.some(item => item.code === 'missing-checkpoint'));
  assert.ok(result.findings.some(item => item.code === 'incomplete-criterion'));
  assert.deepEqual(contract.checkpoints[0].goalCheck, []);
});

test('checkpoint readiness service preserves state for ready and incomplete evidence (TASK-2713)', async () => {
  const id = missionId(SLUG);
  const recorder = makeRecorder();
  const fileSystem = makePorts(recorder).fileSystem;
  let mission = { id, brief: DRAFTED_BRIEF, successCriteria: ['first'], completedSuccessCriteria: [0],
    declaredGates: ['npm test'], checkpoints: [{ missionId: id, name: 'CP-1', goalCheck: [], nextActionText: 'record' }],
    review: null } as unknown as Mission;
  let writes = 0;
  const store: MissionStore = {
    load: async () => ({ kind: 'found', mission, version: missionVersion(7) }),
    save: async () => { writes += 1; throw new Error('readiness must not save'); },
  };
  const service = new MissionCheckpointService(store, { fileSystem, rootFor: () => ROOT });
  const request = { operationId: 'read', missionId: id, capabilities: new Set(), expectedVersion: missionVersion(7) } as never;
  const before = structuredClone(mission);
  const incomplete = await service.check(request);
  assert.equal(incomplete.status, 'completed');
  if (incomplete.status !== 'completed') throw new Error('missing diagnostic');
  const diagnostic = incomplete.value as ReturnType<typeof evaluateMissionEvidence> & { version: number; slug: string };
  assert.equal(diagnostic.version, 7);
  assert.equal(diagnostic.slug, id);
  assert.equal(diagnostic.ready, false);
  assert.equal(diagnostic.primaryStopReason, 'missing-checkpoint');
  assert.ok(diagnostic.findings.some(finding => finding.code === 'uncovered-criterion'));
  assert.deepEqual(mission, before);
  mission = { ...mission, checkpoints: [{ ...mission.checkpoints[0], goalCheck: [{ criterion: 'first', evidence: REPAIR_REF }] }] };
  const readyBefore = structuredClone(mission);
  const ready = await service.check(request);
  assert.equal(ready.status, 'completed');
  if (ready.status !== 'completed') throw new Error('missing diagnostic');
  const readyDiagnostic = ready.value as ReturnType<typeof evaluateMissionEvidence>;
  assert.equal(readyDiagnostic.ready, true);
  assert.deepEqual(readyDiagnostic.findings, []);
  assert.deepEqual(mission, readyBefore);
  assert.equal(writes, 0);
});

test("operator correction resumes CP-3 while readiness and review preparation retain missing evidence obligations (TASK-2803)", async () => {
  const { inMemoryTransitionStore } = await import('../../fixtures/mission-builders.js');
  const { RepairCheckpointService } = await import('../../../src/application/repair-checkpoint-service.js');
  const { renderLaunchContext } = await import('../../../src/application/mission-brief-service.js');
  const id = missionId(SLUG);
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { assignee: agentFamily('custom'), brief: DRAFTED_BRIEF,
    successCriteria: ['first', 'unfinished'], completedSuccessCriteria: [0], declaredGates: ['npm test'],
    checkpoints: [
      ...['CP-1', 'CP-2'].map(name => ({ missionId: id, name, goalCheck: [{ criterion: 'first', evidence: REPAIR_REF }], nextActionText: 'CP-3' })),
      ...['CP-3', 'CP-4'].map(name => ({ missionId: id, name, goalCheck: [], nextActionText: 'implement' })),
    ] }));
  const recorder = makeRecorder();
  const ports = makePorts(recorder, { ...contractServices(() => store.load()) });
  const service = new MissionCheckpointService(store, { fileSystem: ports.fileSystem, rootFor: () => ROOT });
  const repair = new RepairCheckpointService(store);
  await repair.open({ slug: SLUG, incidentId: 'stale', command: 'npm test', attempt: 1 });
  await repair.report({ operationId: 'report', missionId: id, capabilities: new Set(['checkpoint:record']), name: 'CP-5',
    blocker: { command: 'npm test', diagnostic: 'decision missing', authorityReason: 'human decision', proposedCorrection: 'record decision' } });
  const req = { operationId: 'check', missionId: id, capabilities: new Set(['checkpoint:record'] as const) };
  assert.equal((await service.check(req)).value?.primaryStopReason, 'human-only-contract-blocker');
  const reviewPreparation = () => new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.match((await reviewPreparation()).error ?? '', /human review/);
  assert.equal((await service.correctInvalidContract({ ...req, capabilities: new Set(['checkpoint:correct']), name: 'CP-5',
    operator: 'operator', decision: 'CP-2 decision already recorded', evidence: REPAIR_REF })).status, 'completed');
  const readiness = (await service.check(req)).value!;
  assert.equal(readiness.ready, false);
  assert.equal(readiness.primaryStopReason, 'missing-checkpoint');
  assert.deepEqual(readiness.findings.filter(item => item.code === 'missing-checkpoint').map(item => item.checkpoint), ['CP-3', 'CP-4', 'CP-5']);
  assert.ok(readiness.findings.some(item => item.code === 'incomplete-criterion' && item.criterion === 'unfinished'));
  const current = store.mission();
  assert.match(renderLaunchContext({ brief: current.brief!, checkpoints: current.checkpoints, declaredGates: current.declaredGates!, latestCheckpoint: current.checkpoints[1] }), /Next checkpoint: CP-3/);
  assert.match((await reviewPreparation()).error ?? '', /missing.*CP-3, CP-4, CP-5/i);
  assert.deepEqual(recorder.transitions, []);
  assert.deepEqual(recorder.spawned, []);
  assert.deepEqual(recorder.gatekeeperCalls, []);
  // Normal final recording still cannot invent coverage for unfinished work.
  const rejected = await service.record({ ...req, checkpoint: { missionId: id, name: 'CP-5',
    goalCheck: [{ criterion: 'first', evidence: REPAIR_REF }], nextActionText: 'handoff' } });
  assert.equal(rejected.status, 'failed');
  assert.match(rejected.error?.message ?? '', /Uncovered criteria: unfinished/);
  await assert.rejects(repair.verify(SLUG, 'CP-5'), /fresh authorized evidence/);
});

test('operator correction clears obsolete impossible repair criteria without bypassing readiness (TASK-2808)', async () => {
  const { inMemoryTransitionStore } = await import('../../fixtures/mission-builders.js');
  const { RepairCheckpointService } = await import('../../../src/application/repair-checkpoint-service.js');
  const id = missionId(SLUG);
  const impossible = "GitHub-hosted acceptance before pre-review preparation publication";
  const store = inMemoryTransitionStore(fixtureMission(SLUG, { assignee: agentFamily('custom'), brief: DRAFTED_BRIEF,
    successCriteria: ['first', impossible], completedSuccessCriteria: [0], declaredGates: ['npm test'],
    checkpoints: [{ missionId: id, name: 'CP-1', goalCheck: [{ criterion: 'first', evidence: REPAIR_REF }], nextActionText: 'repair' }] }));
  const recorder = makeRecorder();
  const ports = makePorts(recorder, { ...contractServices(() => store.load()),
    fileSystem: { existsSync: target => target === path.join(ROOT, REPAIR_REF), readText: () => '', listNames: () => [], listEntries: () => [] } });
  const service = new MissionCheckpointService(store, { fileSystem: ports.fileSystem, rootFor: () => ROOT });
  const repair = new RepairCheckpointService(store);
  await repair.open({ slug: SLUG, incidentId: 'impossible-criterion', command: 'npm test', attempt: 1 });
  await store.save({ ...store.mission(), successCriteria: ['first'] } as Mission);
  const req = { operationId: 'criteria-correction', missionId: id, capabilities: new Set(['checkpoint:record'] as const) };
  const check = async () => (await service.check(req)).value!;
  assert.ok((await check()).findings.some(item => item.code === 'repair-contract-changed'));
  const reviewPreparation = () => new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.match((await reviewPreparation()).error ?? '', /success criteria changed/);
  await repair.report({ ...req, name: 'CP-2', blocker: { command: 'npm test', diagnostic: impossible,
    authorityReason: 'operator owns locked criteria', proposedCorrection: 'remove impossible criterion' } });
  assert.equal((await service.correctInvalidContract({ ...req, capabilities: new Set(['checkpoint:correct']), name: 'CP-2',
    operator: 'operator', decision: 'Accept removal of impossible criterion', evidence: REPAIR_REF })).status, 'completed');
  assert.equal((await check()).findings.some(item => item.code === 'repair-contract-changed'), false);
  assert.deepEqual(store.mission().checkpoints[1].repair!.authorizedCriteria, ['first']);
  assert.equal((await check()).ready, false, 'carried evidence is not fresh repair proof');
  assert.match((await reviewPreparation()).error ?? '', /missing.*CP-2/i);
  await store.save({ ...store.mission(), completedSuccessCriteria: [] } as Mission);
  assert.ok((await check()).findings.some(item => item.code === 'incomplete-criterion'));
  assert.equal((await service.record({ ...req, checkpoint: { missionId: id, name: 'CP-2', nextActionText: 'handoff',
    goalCheck: [{ criterion: 'first', evidence: 'nonexistent-proof.txt' }] } })).status, 'failed');
  assert.equal((await service.record({ ...req, checkpoint: { missionId: id, name: 'CP-2', nextActionText: 'handoff',
    goalCheck: [{ criterion: 'first', evidence: REPAIR_REF }] } })).status, 'completed');
  assert.ok((await check()).findings.some(item => item.code === 'incomplete-criterion'));
  await store.save({ ...store.mission(), completedSuccessCriteria: [0] } as Mission);
  assert.equal((await check()).ready, true);
  assert.equal((await reviewPreparation()).ok, true);
  assert.ok(recorder.transitions.length > 0, "normal review preparation transition is reached");
  await store.save({ ...store.mission(), successCriteria: ['first', 'later change'] } as Mission);
  assert.ok((await check()).findings.some(item => item.code === 'repair-contract-changed'));
});


test("legacy corrected criteria require explicit reconciliation, current proof and original review preparation gates (TASK-2809)", async () => {
  const { inMemoryTransitionStore } = await import('../../fixtures/mission-builders.js');
  const { RepairCheckpointService } = await import('../../../src/application/repair-checkpoint-service.js');
  const id = missionId(SLUG);
  const blocker = { command: 'npm test', diagnostic: 'old contradictory criterion', authorityReason: 'operator owns criteria', proposedCorrection: 'amend criteria' };
  const store = inMemoryTransitionStore(JSON.parse(JSON.stringify(fixtureMission(SLUG, {
    assignee: agentFamily('custom'), brief: DRAFTED_BRIEF, successCriteria: ['first', 'amended'], completedSuccessCriteria: [0],
    declaredGates: ['npm test'], checkpoints: [
      { missionId: id, name: 'CP-1', goalCheck: [{ criterion: 'first', evidence: REPAIR_REF }], nextActionText: 'CP-2' },
      { missionId: id, name: 'CP-2', goalCheck: [], nextActionText: 'record current proof', repair: {
        incidentId: 'legacy-task-2807', command: 'npm test', authorizedGates: ['npm test'], authorizedCriteria: ['first', 'old'],
        attempt: 2, evidenceRecorded: false, verified: false, acknowledgedBlocker: blocker,
        acknowledgedBy: 'original operator', acknowledgedAt: '2026-10-20T12:00:00Z',
        corrections: [{ blocker, operator: 'original operator', decision: 'criteria amended', evidence: REPAIR_REF,
          occurredAt: '2026-10-20T12:00:00Z', missionRevision: 2 }],
      } },
    ],
  }))) as Mission, { version: 3 });
  const recorder = makeRecorder();
  const commands: string[] = [];
  let gateExit = 1;
  const ports = makePorts(recorder, { ...contractServices(() => store.load()), declaredGateExecution: {
    run: async gates => {
      commands.push(...gates);
      return { ok: gateExit === 0, gate: gates[0], exitCode: gateExit, stderr: 'original gate diagnostic' };
    },
  } });
  const service = new MissionCheckpointService(store, { fileSystem: ports.fileSystem, rootFor: () => ROOT });
  const repair = new RepairCheckpointService(store);
  const req = { operationId: 'read', missionId: id, capabilities: new Set(['checkpoint:record'] as const) };
  const reviewPreparation = () => new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  const before = structuredClone(await store.load());
  assert.equal((await service.check(req)).value?.primaryStopReason, 'repair-contract-changed');
  await service.read(req);
  assert.match((await reviewPreparation()).error ?? '', /success criteria changed/);
  await assert.rejects(repair.open({ slug: SLUG, incidentId: 'legacy-task-2807', command: 'npm test', attempt: 3 }), /operator decision/);
  assert.deepEqual(await store.load(), before, 'reads and automatic reopening never refresh authority');
  assert.equal((await service.correctInvalidContract({ ...req, capabilities: new Set(['checkpoint:correct']), name: 'CP-2',
    operator: 'operator', decision: 'authorize amended criteria', evidence: REPAIR_REF })).status, 'completed');
  assert.equal((await service.check(req)).value?.primaryStopReason, 'missing-checkpoint');
  assert.equal((await reviewPreparation()).ok, false);
  await assert.rejects(repair.verify(SLUG, 'CP-2'), /fresh authorized evidence/);
  assert.equal(commands.length, 0);
  assert.deepEqual(recorder.transitions, []);
  assert.equal((await service.record({ ...req, checkpoint: { missionId: id, name: 'CP-2',
    goalCheck: ['first', 'amended'].map(criterion => ({ criterion, evidence: REPAIR_REF })), nextActionText: 'handoff' } })).status, 'completed');
  assert.equal((await reviewPreparation()).ok, false, 'completion remains independently required');
  await store.save({ ...store.mission(), completedSuccessCriteria: [0, 1] });
  assert.equal((await service.check(req)).value?.ready, true);
  assert.equal((await reviewPreparation()).ok, false, "failed original gate still stops review preparation");
  assert.ok(commands.some(command => command.includes('npm test')));
  assert.deepEqual(recorder.transitions, []);
  gateExit = 0;
  const success = await reviewPreparation();
  assert.equal(success.ok, true, success.error ?? "review preparation failed");
  assert.deepEqual(recorder.transitions, ['review']);
  assert.equal(store.mission().checkpoints[1].repair!.verified, false, "review preparation is not fabricated repair certification");
});

for (const timing of ['before preparation', 'during rebase', 'during credential bootstrap', 'operator retry'] as const) {
  test(`completed-repair preparation checks candidate drift (${timing}, TASK-2878)`, async () => {
    const slug = 'review-start-preparation';
    const { branch, fake, gate, lifecycle, repaired, store } = await repairedCandidateFixture(slug);
    gate.preparationInterrupted = true;
    await runReviewLoop({ slug, isContinue: true, actionLimit: 40 }, fake.ports);
    const original = currentReviewRound(store.mission().review!);
    assert.equal(store.mission().reviewPreparationPending, true);

    const effects: string[] = [];
    const moved = 'unrelated-candidate';
    if (timing === 'before preparation' || timing === 'operator retry') { branch.head = moved; }
    const { mission, version } = await store.load();
    await store.save({ ...mission, checkpoints: mission.checkpoints.map(checkpoint => ({
      ...checkpoint, goalCheck: checkpoint.goalCheck.map(row => ({ ...row, evidence: REPAIR_REF })),
    })) }, version);
    const recorder = makeRecorder();
    const ports = makePorts(recorder, {
      missionServices: async () => ({ ...await makePorts(recorder).missionServices!(ROOT, { missionDir: ROOT }), store, lifecycle }),
      git: { git: () => ({ status: 0, signal: null, stdout: branch.head, stderr: '' }) },
      productConfig: { isForgejoReviewEnabled: () => true },
      verification: { runVerificationGate: () => {
        effects.push('verify');
        return { status: 0, stdout: '', stderr: '' };
      } },
      rebase: { rebaseBeforeReviewRound: async () => {
        effects.push('rebase');
        if (timing === 'during rebase') { branch.head = moved; }
        return { ok: true, sharedFileConflicts: false, hookFailure: false };
      } },
      forgejo: {
        readToken: () => timing === 'during credential bootstrap' && branch.head !== moved ? null : 'token',
        createPr: () => { effects.push('publish'); return { ok: true }; },
      },
      setupReview: { bootstrapReviewSurface: async () => { branch.head = moved; return { ok: true }; } },
    });
    const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(slug, runOptions(recorder, {
      reviewer: original.reviewer, operatorInvocation: timing === 'operator retry',
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: fake.ports.worktree }),
    }));
    const current = currentReviewRound(store.mission().review!);
    assert.equal(current.number, original.number);
    if (timing === 'operator retry') {
      assert.equal(result.ok, true, result.error ?? recorder.errors.join('\n'));
      assert.equal(current.subject.revision, moved);
      assert.equal(store.mission().reviewPreparationPending, undefined);
      assert.deepEqual(effects, ['verify', 'rebase', 'publish']);
    } else {
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /checkout is now unrelated-candidate/);
      assert.deepEqual(effects, timing === 'before preparation' ? [] : ['verify', 'rebase']);
      assert.equal(current.subject.revision, repaired);
      assert.equal(store.mission().reviewPreparationPending, true);
    }
  });
}
