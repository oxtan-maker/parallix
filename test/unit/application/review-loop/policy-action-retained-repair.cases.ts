import assert from 'node:assert/strict';
import test from 'node:test';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { applyReviewStateToReview, reviewStateDataFrom } from '../../../../src/adapters/review/review-state-mapping.js';
import type { PolicyActionName } from '../../../../src/application/verification-policy/policy-artifact.js';
import { beginReviewPreparation } from '../../../../src/application/review-submission-service.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, currentReviewRound, replaceCurrentRound } from '../../../../src/domain/review.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';

test('repair-tests before any verdict prepares the changed candidate before the next reviewer (TASK-2877.01 F1)', async () => {
  const slug = 'task-policy-undecided';
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'), review: pendingReview(slug) }));
  const lifecycle = new MissionLifecycleService(store);
  const selected: Array<PolicyActionName | null> = ['tests', 'repair-tests', 'agent', 'agent', 'human'];
  const gate = { key: 'unit', command: 'npm test', exitCode: 1, diagnostics: 'retained failed case' };
  const order: string[] = [];
  let head = 'fixture-revision';
  const fake = fakeReviewLoopPorts({
    slug, missionStore: store as never, lifecycle,
    stateport: {
      read: async () => ReviewState.from(slug, reviewStateDataFrom(store.mission().review!)),
      persist: async state => {
        const mission = store.mission();
        await store.save({ ...mission, review: applyReviewStateToReview(mission.review!, (state as ReviewState).toJSON()) });
      },
      recordApproval: async (_, facts) => {
        const mission = store.mission();
        await store.save({ ...mission, review: applyReviewerCommand(mission.review!, {
          type: 'approve', decidedAt: facts?.decidedAt ?? new Date().toISOString(), comment: null, source: { kind: 'local' },
        }) });
        return 'recorded';
      },
    },
    reviewPreparation: { reviewPreparation: async () => {
      await beginReviewPreparation(slug, { store: store as never, lifecycle });
      const mission = store.mission(), review = mission.review!, round = currentReviewRound(review);
      assert.equal(mission.reviewPreparationPending, true);
      assert.equal(round.decision, null);
      const submitted = await lifecycle.transition({ operationId: 'prepare-repaired-candidate', missionId: mission.id,
        capabilities: new Set(['mission:transition']), actor: 'claude', occurredAt: round.startedAt,
        command: { type: 'submit-for-review', gatesPassed: true, preparedRevision: changeRevision(head),
          reviewerEligibility: ConfiguredReviewerEligibility.fromReviewStep({ eligible: [round.reviewer], strategy: 'random' }),
          review: { ...review, rounds: replaceCurrentRound(review, { ...round, disposition: null,
            subject: { ...round.subject, revision: changeRevision(head) } }) } } });
      assert.equal(submitted.status, 'completed', submitted.error?.message ?? 'submit the prepared candidate');
      order.push(`prepared:${head}`);
      return { ok: true };
    } },
    policyActions: {
      select: async ({ revision }) => {
        const action = selected.shift() ?? null;
        order.push(`select:${action}:${revision}`);
        return { action, failure: null };
      },
      runTests: async () => { order.push('settled:red'); return { kind: 'completed', verdict: 'failed' }; },
      retainedTestsFailure: () => ({ kind: 'ready', failedGate: gate, brief: gate.diagnostics }),
      rebaseInProgress: () => false,
    },
    agents: { launch: async launch => {
      if (launch.role === 'implementer') {
        assert.match(launch.prompt?.jointRepair ?? '', /retained failed case/);
        order.push('implementer');
        head = 'repaired-revision';
      } else {
        const round = currentReviewRound(store.mission().review!);
        order.push(`reviewer:${round.subject.revision}`);
      }
      return { agent: launch.agent, result: { status: 0 } };
    } },
    artifacts: {
      consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'CHANGES_MADE' }),
      consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }),
    },
    preReview: { head: () => head },
  });
  await runReviewLoop({ slug, isContinue: true, actionLimit: 20 }, fake.ports);
  assert.deepEqual(fake.exits, [], [...order, ...fake.errors, ...fake.logs].join('\n'));
  assert.deepEqual(order.slice(0, 8), [
    'select:tests:fixture-revision', 'settled:red', 'select:repair-tests:fixture-revision', 'implementer',
    'prepared:repaired-revision', 'select:agent:repaired-revision', 'select:agent:repaired-revision',
    'reviewer:repaired-revision',
  ]);
});
