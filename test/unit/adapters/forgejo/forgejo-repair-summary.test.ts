import assert from 'node:assert/strict';
import test from 'node:test';
import { repairSummary } from '../../../../src/adapters/forgejo/forgejo-repair-summary.js';
import {
  applyImplementerCommand, applyReviewerCommand, changeRevision, requestReviewIntervention,
  reviewFindingId, revokeApprovedDecision,
} from '../../../../src/domain/review.js';
import { missionId } from '../../../../src/domain/mission.js';
import { approvedReview, fixtureMission, pendingReview } from '../../../fixtures/mission-builders.js';
import { coveredRepairCheckpoints } from '../../../fixtures/covered-repair-checkpoints.js';

const slug = 'task-repair-summary';
const budget = 24_000;
const startedAt = '2026-11-20T10:00:00Z';
const decidedAt = '2026-11-20T10:10:00Z';
const respondedAt = '2026-11-20T10:20:00Z';

test('a blocked gate names its failed occurrence and the required operator action (PX-0093)', () => {
  const [, pending] = coveredRepairCheckpoints(missionId(slug));
  const blocker = { command: 'npm test', diagnostic: 'missing contract', authorityReason: 'unavailable gate', proposedCorrection: 'restore the gate' };
  const mission = fixtureMission(slug, { checkpoints: [{ ...pending!, repair: { ...pending!.repair!, blocker } }] });
  const summary = repairSummary(mission, 'current-head', budget)!;

  assert.match(summary, /PR head at update `current-head`/);
  assert.match(summary, /CP-2 · npm test · failed revision `failed-head` · evidence `failure:old` · \*\*operator decision required\*\*\. Resolve the recorded checkpoint blocker\./);
});

test('an intervention or BLOCKED review directs the operator to the recorded stop (PX-0093)', () => {
  const intervention = requestReviewIntervention(approvedReview(slug, { startedAt, decidedAt }), {
    requestedAt: respondedAt, requestedBy: 'workflow', reason: 'Gate cannot proceed',
  });
  const blocked = applyReviewerCommand(pendingReview(slug, startedAt), {
    type: 'request-changes', disposition: 'BLOCKED', decidedAt, comment: 'Operator input needed',
    findings: [{ id: reviewFindingId('F1'), summary: 'The contract is incomplete', location: null }],
  });

  for (const review of [intervention, blocked]) {
    const summary = repairSummary(fixtureMission(slug, { status: 'review', review }), null, budget)!;
    assert.match(summary, /Round 1 · revision `fixture-revision` · \*\*operator decision required\*\*/);
    assert.ok(summary.includes(`continue from \`px status ${slug}\``));
    assert.doesNotMatch(summary, /operator action pending/);
  }
});

test('an approval withdrawal shows review pending on the successor and on a retained revoked round (PX-0093)', () => {
  const withdrawn = revokeApprovedDecision(approvedReview(slug, { startedAt, decidedAt }), 1, {
    revokedAt: respondedAt, revokedBy: 'operator', reason: 'Approval withdrawn',
  });
  for (const review of [withdrawn, { ...withdrawn, rounds: [withdrawn.rounds[0]] as const }]) {
    const summary = repairSummary(fixtureMission(slug, { status: 'review', review }), null, budget)!;
    assert.match(summary, new RegExp(`Round ${review.rounds.length} · revision \`fixture-revision\` · \\*\\*review pending\\*\\*`));
    assert.doesNotMatch(summary, /operator action pending/);
  }
});

test('a finding keeps its failed revision and names the submitted revision awaiting review (PX-0093)', () => {
  const requested = applyReviewerCommand(pendingReview(slug, startedAt), {
    type: 'request-changes', revision: changeRevision('fixture-revision'), decidedAt, comment: null,
    findings: [{ id: reviewFindingId('fixture-finding'), summary: 'The contract is incomplete', location: null }],
  });
  const resolved = applyImplementerCommand(requested, {
    type: 'submit-resolution', respondedAt, resultingRevision: changeRevision('repaired-head'),
    resolutions: [{ findingId: reviewFindingId('fixture-finding'), kind: 'fixed', evidence: 'Focused regression passes' }],
  });
  const mission = fixtureMission(slug, { status: 'review', review: requested });
  const pending = repairSummary(mission, 'fixture-revision', budget)!;
  assert.match(pending, /finding `fixture-finding` · failed revision `fixture-revision` · \*\*repair pending\*\*/);

  const submitted = repairSummary({ ...mission, review: resolved }, 'repaired-head', budget)!;
  assert.match(submitted, /finding `fixture-finding` · failed revision `fixture-revision` · \*\*fixed · awaiting review\*\* of `repaired-head`/);
  assert.doesNotMatch(submitted, /repair pending/);
});

test('a covered repair links the exact passing receipt of the checkpoint that covered it (PX-0093)', () => {
  const mission = fixtureMission(slug, { successCriteria: ['delivers'], checkpoints: coveredRepairCheckpoints(missionId(slug)) });
  const summary = repairSummary(mission, 'fixed-head', budget)!;

  assert.match(summary, /No pending repair or review action recorded/);
  assert.match(summary, /CP-2 · npm test · failed revision `failed-head` · evidence `failure:old` · passed on `fixed-head` in verification `receipt`/);
  assert.match(summary, /CP-3 · npm test · failed revision `failed-head` · evidence `failure:new` · passed on `fixed-head` in verification `receipt`/);
});

test('an oversized summary fits whole rows and tells readers how to find the remainder (PX-0093)', () => {
  const review = applyReviewerCommand(pendingReview(slug, startedAt), {
    type: 'request-changes', decidedAt, comment: null,
    findings: ['first', `middle-${'é'.repeat(250)}`, 'last'].map(id =>
      ({ id: reviewFindingId(id), summary: 'Finding', location: null })),
  });
  const mission = fixtureMission(slug, { status: 'review', review, successCriteria: ['delivers'],
    checkpoints: coveredRepairCheckpoints(missionId(slug)) });
  const summary = repairSummary(mission, 'current-head', 520)!;

  assert.ok(Buffer.byteLength(summary) <= 520);
  assert.match(summary, /finding `first` .* Submit a fix or disposition for review\./);
  assert.doesNotMatch(summary, /middle-|finding `last`/);
  assert.match(summary, /3 current actions and 2 verified repair records/);
  assert.ok(summary.includes(`px status ${slug} --json`));
});
