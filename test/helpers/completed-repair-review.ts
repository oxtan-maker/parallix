import assert from 'node:assert/strict';
import { approvedReview, fixtureMission, inMemoryTransitionStore } from '../fixtures/mission-builders.js';
import type { MissionStore } from '../../src/application/domain-ports.js';
import { missionId } from '../../src/domain/mission.js';
import { changeRevision } from '../../src/domain/review.js';
import { beginReviewPreparation } from '../../src/application/review-submission-service.js';
import { transitionReviewRepair } from '../../src/application/review-repair-lifecycle.js';
import { MissionCheckpointService } from '../../src/application/mission-checkpoint-service.js';
import { MissionLifecycleService } from '../../src/application/mission-lifecycle-service.js';
import { resumeTestsRepairHandoffs } from '../../src/application/integrate/test-repair-checkpoints.js';
import { RepairCheckpointService } from '../../src/application/repair-checkpoint-service.js';
import { RevokeReviewDecisionUseCase } from '../../src/application/revoke-review-decision-use-case.js';
import { missionApprovalCoverage } from '../../src/application/approval-coverage.js';
import { ReviewState } from '../../src/adapters/review/review-state.js';
import { fakeReviewLoopPorts } from './review-loop-ports.js';
import { submitFixtureReview } from './review-preparation-ports.js';

export async function recordTestsRepair(store: MissionStore, slug: string, worktree: string, failure: string,
  candidate: string | null, { runId = 'failed-tests', recordedAt, command = 'npm test', gateKey = 'integration-ci' }: {
    runId?: string; recordedAt?: string; command?: string; gateKey?: string;
  } = {}): Promise<string> {
  const service = new RepairCheckpointService(store);
  const failedGate = { key: gateKey, command, exitCode: 1 };
  const [ref] = await service.openTestsRepair(slug, worktree, failure, {
    kind: 'ready', runId, failedGates: [failedGate], failedGate, brief: 'The test gate failed.',
  });
  assert.ok(ref);
  const id = missionId(slug);
  const loaded = await store.load(id);
  assert.equal(loaded.kind, 'found');
  const recorded = await new MissionCheckpointService(store, undefined, recordedAt ? () => recordedAt : undefined).record({
    operationId: 'record-tests-repair', missionId: id, capabilities: new Set(['checkpoint:record']),
    expectedVersion: loaded.version, checkpoint: {
      missionId: id, name: ref.name,
      goalCheck: loaded.mission.successCriteria!.map(criterion => ({ criterion, evidence: 'feature.txt:1' })),
      nextActionText: 'Hand off the repaired candidate.',
    },
  });
  assert.equal(recorded.status, 'completed', recorded.error?.message ?? 'record test repair evidence');
  if (candidate) { await service.completeTestsRepair(slug, runId, candidate); }
  return ref.name;
}

// The approval judged `judged-patch`; the branch head is the candidate under test.
export async function repairedCandidateFixture(taskSlug: string,
  completion: 'completed' | 'unfinished' | 'missing' | 'pre-approval' | 'BLOCKED' | 'PARKED' | 'committed' = 'completed') {
  const retryCommittedRepair = completion === 'BLOCKED' || completion === 'PARKED' || completion === 'committed';
  const judged = changeRevision(retryCommittedRepair ? 'a'.repeat(40) : 'judged-patch');
  const repaired = changeRevision(retryCommittedRepair ? 'b'.repeat(40) : 'repaired-candidate');
  const approval = approvedReview(taskSlug);
  const round = approval.rounds[0];
  const review = { ...approval, rounds: [{ ...round, decision: { ...round.decision!, revision: judged } }] as const };
  const branch = { head: String(repaired), equivalentRevision: '' };
  const identity = { branchHead: () => branch.head, changeIdentity: (revision: string) => revision === branch.equivalentRevision ? repaired : revision,
    sameReviewedChange: (from: string, to: string) => from === repaired && to === branch.equivalentRevision };
  const gate = { preparationInterrupted: false, selectionInterrupted: false, duringPreparation: async () => {},
    afterSubmission: () => {}, failTestsAndInterrupt: false };
  const store = inMemoryTransitionStore(fixtureMission(taskSlug, {
    status: 'active', assignee: round.implementer, review,
    brief: { goal: 'Review the repair', why: 'The gate failed', scope: 'Repair the gate', outOfScope: [] },
    declaredGates: ['npm test'], successCriteria: ['criterion'], completedSuccessCriteria: [0],
  }));
  const lifecycle = new MissionLifecycleService(store);
  const order: string[] = [];
  const implementer = round.implementer;
  const fake = fakeReviewLoopPorts({
    slug: taskSlug, missionStore: store, lifecycle,
    state: new ReviewState(taskSlug, { reviewer: review.rounds[0].reviewer, implementer, round: 1, phase: 'approved' }),
    preReview: { head: () => branch.head,
      approvalCoverage: current => missionApprovalCoverage(current, identity),
      sameReviewedChange: identity.sameReviewedChange },
    policyActions: {
      select: async ({ revision }) => {
        if (gate.selectionInterrupted) { order.push('select-interrupted'); throw new Error('controller interrupted'); }
        order.push(`policy:${revision}`);
        return { action: 'tests', failure: null };
      },
      runTests: async () => {
        order.push('tests');
        if (gate.failTestsAndInterrupt) {
          gate.selectionInterrupted = true;
          return { kind: 'completed', verdict: 'failed' };
        }
        return { kind: 'completed', verdict: 'passed' };
      },
      ...(retryCommittedRepair ? { reconcileTestsCheckpoints: async () => {
        await resumeTestsRepairHandoffs(store, taskSlug, {
          git: args => ({ status: args[4] === judged && args[5] === branch.head ? 0 : 1, signal: null, stdout: '', stderr: '' }),
          getCurrentBranch: () => `mission/${taskSlug}`, detectRebaseState: () => ({ inProgress: false, unmergedFiles: [] }),
        }, { checkout: fake.ports.worktree, revision: branch.head, target: 'main' });
      } } : {}),
      rebaseInProgress: () => false,
    },
    reviewPreparation: { reviewPreparation: async () => {
      if (gate.preparationInterrupted) { order.push('prepare-interrupted'); return { ok: false as const, diagnostic: 'worktree unavailable' }; }
      order.push('prepare');
      await gate.duringPreparation();
      const submitted = await submitFixtureReview({ store, lifecycle, slug: taskSlug, worktree: fake.ports.worktree,
        revision: branch.head, changeIdentity: identity, reviewer: review.rounds[0].reviewer, implementer, occurredAt: '2026-11-27T12:30:00Z' });
      if (submitted.ok) { gate.afterSubmission(); }
      return submitted;
    } },
  });
  Object.assign(fake.ports, { approvalRevocation: { revoke: async (input: Parameters<NonNullable<typeof fake.ports.approvalRevocation>['revoke']>[0]) => {
    order.push('stand-down');
    const outcome = await new RevokeReviewDecisionUseCase(store, lifecycle, null, identity)
      .execute({ ...input, slug: taskSlug, occurredAt: '2026-11-27T12:30:00Z' });
    return outcome.status === 'completed' ? { ok: true as const } : { ok: false as const, diagnostic: outcome.error?.message ?? 'stand-down refused' };
  } } });
  if (completion !== 'missing') {
    await recordTestsRepair(store, taskSlug, fake.ports.worktree, judged, completion === 'unfinished' || retryCommittedRepair ? null : repaired,
      { recordedAt: completion === 'pre-approval' ? '2026-08-04T10:15:00Z' : '2026-11-27T13:00:00Z' });
  }
  if (completion === 'BLOCKED' || completion === 'PARKED') {
    await recordTestsRepairDisposition(store, taskSlug, completion);
  }
  return { store, lifecycle, fake, order, repaired, gate, branch, identity };
}

/** Record the reply as a local review event, independent of provider publication. */
export async function recordTestsRepairDisposition(store: MissionStore, slug: string, disposition: 'BLOCKED' | 'PARKED' | 'CHANGES_MADE') {
  const loaded = await store.load(missionId(slug));
  assert.equal(loaded.kind, 'found');
  const { mission, version } = loaded;
  const review = mission.review!;
  const round = review.rounds.at(-1)!;
  await store.save({ ...mission, review: { ...review, reviewEvents: [...review.reviewEvents, {
    position: (review.reviewEvents.at(-1)?.position ?? 0) + 1,
    eventType: 'implementer_disposition', roundNumber: round.number, phase: 'fixing', actor: round.implementer,
    content: disposition, disposition, createdAt: '2026-11-27T13:05:00Z',
    verdict: null, itemDispositions: null, blockedReason: null, followUpReference: null,
  }] } }, version);
}

/** Seed the durable evidence owned by a later tests action at the preparation restart boundary. */
export async function beginTestsRepairPreparation(fixture: Awaited<ReturnType<typeof repairedCandidateFixture>>,
  slug: string, recordedRound: number): Promise<void> {
  const { store, lifecycle, fake, branch, repaired } = fixture;
  const mission = store.mission();
  assert.equal(mission.review?.rounds.at(-1)?.number, recordedRound);
  assert.ok(mission.assignee);
  await transitionReviewRepair(slug, { destination: 'active', sourceStage: 'agent-review' }, mission.assignee, store, lifecycle);
  await recordTestsRepair(store, slug, fake.ports.worktree, repaired, branch.head, { runId: 'later-failed-tests' });
  await beginReviewPreparation(slug, { store, lifecycle });
}
