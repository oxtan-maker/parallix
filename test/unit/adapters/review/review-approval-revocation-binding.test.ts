import test from 'node:test';
import assert from 'node:assert/strict';
import { currentReviewRound } from '../../../../src/domain/review.js';
import { DEFAULT_CONFIGURATION } from '../../../../src/application/ports/configuration.js';
import { approvalRevocationPort } from '../../../../src/adapters/review/review-approval-revocation.js';
import { recordTestsRepair, recordTestsRepairDisposition, repairedCandidateFixture } from '../../../helpers/completed-repair-review.js';

for (const newer of ['none', 'unfinished', 'blocked', 'resolved block'] as const) {
  test(`the stand-down write guard rechecks the completed tests repair (${newer}, TASK-2878)`, async () => {
    const slug = 'revocation-binding';
    const { store, fake, lifecycle, identity, repaired } = await repairedCandidateFixture(slug);
    const port = approvalRevocationPort({
      slug, branch: fake.ports.branch, worktree: fake.ports.worktree,
      missionStore: store, lifecycleService: lifecycle, configuration: DEFAULT_CONFIGURATION,
      providerEnabled: false, changeIdentity: identity,
    });
    if (newer === 'unfinished') {
      await recordTestsRepair(store, slug, fake.ports.worktree, 'judged-patch', null, { runId: 'newer-tests' });
    }
    if (newer === 'blocked' || newer === 'resolved block') {
      await recordTestsRepairDisposition(store, slug, 'BLOCKED');
    }
    if (newer === 'resolved block') {
      await recordTestsRepairDisposition(store, slug, 'CHANGES_MADE');
    }
    const result = await port?.revoke({
      round: 1, operator: 'workflow', reason: 'The approved change no longer covers the repair.',
      staleApproval: { approvedRevision: 'judged-patch', candidateRevision: repaired },
      repairCompletion: { incidentId: 'failed-tests', worktree: fake.ports.worktree },
    });
    const mission = store.mission();
    if (newer === 'unfinished' || newer === 'blocked') {
      assert.equal(result?.ok, false);
      assert.match(result?.ok === false ? result.diagnostic : '', /no longer records the completed tests repair/);
      assert.equal(mission.status, 'active');
      assert.equal(mission.review!.rounds.length, 1);
      return;
    }
    assert.deepEqual(result, { ok: true });
    assert.equal(mission.status, 'review');
    assert.equal(mission.review!.rounds.length, 2);
    assert.equal(currentReviewRound(mission.review!).subject.revision, repaired);
    const withdrawn = mission.review!.rounds[0].decision;
    assert.equal(withdrawn?.kind, 'approved');
    assert.equal(withdrawn.revocation?.cause?.kind, 'completed-tests-repair');
    assert.equal(withdrawn.revocation?.revokedBy, 'workflow');
  });
}
