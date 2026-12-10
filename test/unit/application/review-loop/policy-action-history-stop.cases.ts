import test from 'node:test';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { OperationalHistoryService } from '../../../../src/application/services/operational-history-service.js';
import { REVIEW_ACTION_STARTED_EVENT, type ReviewActionHistoryPort, type ReviewActionStarted } from '../../../../src/application/ports/review-action-history.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { PolicyActionName } from '../../../../src/application/verification-policy/policy-artifact.js';
import { repeatReview } from '../../../fixtures/repeat-review.js';
import { inMemoryOperationalHistory } from '../../../fixtures/operational-history.js';
import { ReviewState } from '../../../../src/adapters/review/review-state.js';
import { fixtureMission, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';

const SLUG = 'task-policy-action';

test('repeated autonomous history stops preserve the action counter and a healthy entry resumes accounting (TASK-2898)', async () => {
  const { repo } = inMemoryOperationalHistory();
  const history = new OperationalHistoryService({ ...repo,
    findByTypeForMission: type => repo.findByType(type),
    appendIdempotent: async entry => { await repo.append(entry); return true; },
  });
  const mission = fixtureMission(SLUG, { status: 'review', assignee: agentFamily('codex'), review: repeatReview() });
  const scope = { repositoryId: mission.repositoryId, missionId: mission.id };
  await history.recordReviewAction({ ...scope, action: 'tests', correlation: 'prior-change',
    changeIdentity: 'old-head', configuredLimit: 40 });
  const actionHistory: ReviewActionHistoryPort = {
    count: () => history.countReviewActions(scope.missionId, scope.repositoryId),
    record: input => history.recordReviewAction({ ...scope, ...input }),
  };
  const healthyActions: PolicyActionName[] = ['agent', 'agent'];
  let tests = 0;
  const failure = { kind: 'history-unmodelled-history' as const, message: 'Rebase workflow join missing for task-policy-action source broken-rebase' };
  let blocked = true;
  const selections: string[] = [];
  const fake = fakeReviewLoopPorts({
    slug: SLUG, missionStore: inMemoryTransitionStore(mission, { persist: false }), actionHistory,
    state: new ReviewState(SLUG, { reviewer: 'claude', implementer: 'codex' }),
    policyActions: {
      select: async facts => {
        selections.push(facts.revision);
        return blocked ? { action: null, failure } : { action: healthyActions.shift() ?? 'human', failure: null };
      },
      runTests: async () => { tests += 1; return { kind: 'completed', verdict: 'passed' }; },
      rebaseInProgress: () => false,
    },
    artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true, reviewState: 'APPROVED' }) },
  });
  const run = () => runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude',
    actionLimit: 40, skipReviewPreparation: true }, fake.ports);
  for (let attempt = 0; attempt < 2; attempt++) {
    await run();
    assert.equal(await actionHistory.count(), 1);
    assert.deepEqual(fake.launches, []);
    assert.equal(tests, 0);
    assert.match(fake.errors.at(-1) ?? '', /history-unmodelled-history.*source broken-rebase/);
  }
  assert.deepEqual(selections, ['head-1', 'head-1']);
  assert.deepEqual(fake.exits, [1, 1]);
  assert.equal(fake.stops.length, 2);
  blocked = false;
  await run();
  assert.deepEqual(fake.launches.map(launch => launch.role), ['reviewer']);
  assert.equal(await actionHistory.count(), 3);
  const recorded = (await repo.findByType(REVIEW_ACTION_STARTED_EVENT))
    .map(entry => JSON.parse(entry.eventData) as ReviewActionStarted);
  assert.deepEqual(recorded.map(row => [row.actionSequence, row.action]), [[1, 'tests'], [2, 'agent'], [3, 'human']]);
});
