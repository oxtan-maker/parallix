import { fixtureMission } from '../../../fixtures/mission-builders.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { attentionAction, attentionReason } from '../../../../src/application/projections/board.js';
import { projectReviewRecoveryCard } from '../../../../src/application/projections/workflow-board.js';
import { projectActivityLog } from '../../../../src/application/projections/activity.js';
import { projectAgentAvailability } from '../../../../src/application/projections/agent-status.js';
import { cumulativeFlow, medianCycleTimeSeries } from '../../../../src/application/projections/analytics.js';
import { availableBoardCommands, attentionQueue, boardLane, projectMissionCard, wipCounts } from '../../../../src/application/projections/mission-board.js';
import { projectRepairBudget } from '../../../../src/application/projections/repair-budget.js';
import { coveredRepairCheckpoints } from '../../../fixtures/covered-repair-checkpoints.js';
import { effectiveRepairObligations } from '../../../../src/domain/repair-coverage.js';
import {
  isPlannedCheckpoint,
  latestEvidencedCheckpoint,
  missingCheckpointEvidence,
  type CheckpointData,
} from '../../../../src/domain/checkpoint.js';
import { projectMissionDetail } from '../../../../src/application/projections/mission-detail.js';
import { projectRepositorySelector } from '../../../../src/application/projections/repository-selector.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { missionId, missionLabels, requireClosedMission } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import type { ReviewerResult, ReviewerResultDecision, ReviewerResultOutcome } from '../../../../src/domain/reviewer-result.js';
import { missionOutcome } from '../../../fixtures/mission-outcome.js';
import {
  applyReviewerCommand,
  changeRevision,
  ConfiguredReviewerEligibility,
  currentReviewRound,
  reviewFindingId,
  startReview,
  type Review,
} from '../../../../src/domain/review.js';

const id = missionId('task-2294');
const repo = repositoryId('parallix');
const pullRequest = {
  kind: 'pull-request' as const,
  provider: 'forgejo',
  id: '152',
  url: '/pull/152',
  sourceBranch: 'mission/task-2294',
  targetBranch: 'main',
};
const reviewedSubject = {
  change: pullRequest,
  revision: changeRevision('abc123'),
} satisfies import("../../../../src/domain/review.js").ReviewedRevision;
const implementer = agentFamily('configured-implementer');
const reviewer = agentFamily('configured-reviewer');
const confirmedAbsence = async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } });
const reviewerEligibility = ConfiguredReviewerEligibility.fromReviewStep({
  eligible: [reviewer],
  strategy: 'random',
});
function reviewConversation() {
  return startReview(
    reviewedSubject,
    reviewer,
    implementer,
    'now',
    reviewerEligibility,
  );
}

test('integration retains human integration action without a redundant review button (TASK-2822)', () => {
  const integration = fixtureMission('task-human-review', { status: 'integration' });
  const actions = availableBoardCommands(integration, { reviewApproval: null });
  assert.equal(actions.find(action => action.command === 'review')?.enabled, false);
  assert.equal(actions.find(action => action.command === 'integrate')?.enabled, true);
  const active = availableBoardCommands({ ...integration, status: 'active', closedAt: null }, { reviewApproval: null });
  assert.equal(active.find(action => action.command === 'review')?.enabled, true);
  assert.doesNotMatch(actions.find(action => action.command === 'review')?.reason ?? '', /checkpoint evidence/);
});

test('integration offers review for missing, stale or failed gate evidence (PX-0095.10)', () => {
  const integration = fixtureMission('task-integration-gate', { status: 'integration' });
  for (const latestGate of ['failed', 'stale', 'not-run', 'passed', 'unavailable', 'running', 'unconfigured'] as const) {
    const needsReview = ['failed', 'stale', 'not-run'].includes(latestGate);
    const card = projectMissionCard(integration, { latestGate, reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
      policySelection: { action: needsReview ? 'tests' : 'merge', failure: null } });
    assert.equal(card.commands.find(action => action.command === 'review')?.enabled, needsReview, latestGate);
    assert.equal(attentionAction(card, attentionReason(card))?.kind, needsReview ? 'review:submit' : 'integrate:merge', latestGate);
  }
});

test('mission card contains the board decision inputs without changing lifecycle state', () => {
  const card = projectMissionCard({
    id,
    repositoryId: repo,
    title: 'Domain model',
    labels: missionLabels(['ai_sdlc', 'bug']),
    status: 'integration',
    rawStatus: 'approved',
    closedAt: null,
    assignee: implementer,
    checkpoints: [{ missionId: id, name: 'CP-2', rawFilename: 'CP-2.md', firstLine: 'CP-2: Domain model', goalCheck: [{ criterion: 'x', evidence: 'y' }], nextActionText: 'integrate' }],
    review: applyReviewerCommand(reviewConversation(), {
      type: 'approve',
      decidedAt: 'now',
      comment: null,
      source: { kind: 'provider', provider: 'forgejo' },
    }),
    netEngineeringLines: 120,
  }, {
    latestGate: 'passed',
    reviewApproval: { subject: reviewedSubject, approvedAt: '2026-07-22T09:00:00Z' },
    currentWork: {
      operationId: 'integrate:task-2294', phase: 'gates', summary: 'running integration gates',
      agent: null, updatedAt: '2026-07-22T10:00:00Z', freshness: 'live',
    },
    blockingReason: null,
    flags: ['human-review'],
  });
  assert.equal(card.status, 'integration');
  assert.equal(card.closed, false);
  assert.equal(card.lane, 'integration');
  assert.equal(card.nextActionText, 'integrate');
  // The card carries per-mission checkpoint evidence for the board detail view.
  assert.deepEqual(card.checkpointEvidence, [
    { name: 'CP-2', description: 'CP-2: Domain model', goalCheck: [{ criterion: 'x', evidence: 'y' }], state: 'completed' },
  ]);
  // A mission with no checkpoints carries an empty evidence list, so the board
  // renders no evidence panel and keeps its original layout.
  const bare = projectMissionCard({
    id, repositoryId: repo, title: 'x', labels: missionLabels(['unknown']),
    status: 'active' as const, rawStatus: 'active', closedAt: null, assignee: null,
    checkpoints: [], review: null, netEngineeringLines: null,
  }, { latestGate: 'not-run', reviewApproval: null, currentWork: null, blockingReason: null, flags: [] });
  assert.deepEqual(bare.checkpointEvidence, []);
  assert.equal(card.pullRequest?.id, '152');
  assert.equal(card.currentWork?.phase, 'gates');
  assert.deepEqual(card.labels, ['ai_sdlc', 'bug']);
  assert.equal(card.commands.find(({ command }) => command === 'integrate')?.enabled, true);
});

test('mission card counts approvals against the post-rebase governed revision (PX-0046.03 F9)', async () => {
  const postRebaseRevision = changeRevision('post-rebase-head');
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const governedReview: Review = {
    ...review,
    rounds: [{
      ...round,
      reviewerPolicy: {
        revision: postRebaseRevision,
        mode: 'two-independent' as const,
        requiredApprovals: 2 as const,
        selected: [reviewer, agentFamily('vibe')],
        independentAvailable: 2,
        unavailable: [],
        fallbackReason: null,
      },
      reviewerResults: [{
        publicationId: 'reviewer-post-rebase-head', reviewerId: reviewer, agentFamily: reviewer,
        runId: 'review-configured-reviewer-a1-native',
        revision: postRebaseRevision, decision: 'approved' as const, findings: [], outcome: 'completed' as const,
        status: 0, publishedAt: '2026-11-09T20:00:00.000Z',
      }],
    }],
  };
  const card = await projectReviewRecoveryCard(projectMissionCard(fixtureMission('task-post-rebase-review', {
    status: 'review', review: governedReview,
  }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  }), confirmedAbsence);

  assert.equal(card.awaitingApprovals, 1);
  assert.deepEqual((card as unknown as { reviewProgress: unknown }).reviewProgress, {
    round: 1,
    revision: 'post-rebase-head',
    mode: 'two-independent',
    selected: ['configured-reviewer', 'vibe'],
    independentAvailable: 2,
    requiredApprovals: 2,
    unavailable: [],
    degradedReason: null,
    reviewers: [
      { reviewer: 'configured-reviewer', reviewerLabel: '1/2 configured-reviewer', runId: 'review-configured-reviewer-a1-native', runLabel: 'review-configured-reviewer-a1-native', state: 'completed', outcome: 'approved', status: 0, blocker: null },
      { reviewer: 'vibe', reviewerLabel: '2/2 vibe', runId: null, runLabel: 'review-r1-2-vibe', state: 'waiting', outcome: null, status: null, blocker: null },
    ],
    blockers: [],
    nextAction: 'Review round is orphaned and owned work has settled, so no further stop is required. Resume with px review task-post-rebase-review or the board\'s Resume review action.',
  });
});

test('mission card exposes Jev contribution and only the remaining general reviewer (PX-0078.01)', async () => {
  const revision = changeRevision('joint-review-head');
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const joint: Review = { ...review, rounds: [{ ...round, reviewerPolicy: {
    revision, mode: 'two-independent', requiredApprovals: 2,
    selected: [reviewer, agentFamily('vibe')], independentAvailable: 2, unavailable: [], fallbackReason: null,
    classifierApproval: { decidedAt: '2026-11-24T10:00:00.000Z', replacedReviewer: agentFamily('vibe'), source: {
      kind: 'classifier', identity: 'jev', decisionId: 'joint-clear', provider: 'local', model: 'jev', packetHash: 'a'.repeat(64),
      priorRevision: 'b'.repeat(40), candidateRevision: revision, findingIds: ['finding-1'],
      policyVersion: 'jev-three-question-51-80-89-omissions-v2', label: 'addresses', score: 0.9,
    } },
  } }] };
  const card = await projectReviewRecoveryCard(projectMissionCard(fixtureMission('task-joint-review-progress', { status: 'review', review: joint }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  }), confirmedAbsence);

  assert.equal(card.awaitingApprovals, 1);
  assert.equal(card.reviewProgress?.classifierContribution?.source.decisionId, 'joint-clear');
  assert.deepEqual(card.reviewProgress?.reviewers.map(entry => entry.reviewer), ['configured-reviewer']);
  assert.match(card.reviewProgress?.nextAction ?? '', /owned work has settled.*px review task-joint-review-progress/);
  const stale: Review = { ...joint, rounds: [{ ...currentReviewRound(joint), reviewerPolicy: { ...currentReviewRound(joint).reviewerPolicy!, revision: changeRevision('new-head') } }] };
  const staleCard = projectMissionCard(fixtureMission('task-stale-jev-progress', { status: 'review', review: stale }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [] });
  assert.equal(staleCard.reviewProgress?.classifierContribution, undefined);
  assert.deepEqual(staleCard.reviewProgress?.reviewers.map(entry => entry.reviewer), ['configured-reviewer', 'vibe']);
});

test('mission card projects degraded reviewer availability, failed runs, blockers and the operator action (PX-0046.06)', async () => {
  const revision = changeRevision('repair-head');
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const degraded: Review = { ...review, rounds: [{ ...round,
    reviewerPolicy: { revision, mode: 'one-independent', requiredApprovals: 1, selected: [reviewer], independentAvailable: 1,
      unavailable: [{ family: 'vibe', reason: 'launcher missing' }], fallbackReason: 'only one independent reviewer is available (vibe: launcher missing)' },
    reviewerResults: [{ publicationId: 'review-configured-reviewer-a1-run', reviewerId: reviewer, agentFamily: reviewer,
      runId: 'review-configured-reviewer-a1-native',
      revision, decision: 'unknown', findings: [], outcome: 'missing-output', status: 1, publishedAt: '2026-11-12T10:00:00.000Z' }],
  }] };
  const card = await projectReviewRecoveryCard(projectMissionCard(fixtureMission('task-review-repair', { status: 'review', review: degraded }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: 'review owner disconnected', flags: [],
    policySelection: { action: 'repair-agent', failure: null },
  }), confirmedAbsence);

  assert.deepEqual((card as unknown as { reviewProgress: unknown }).reviewProgress, {
    round: 1,
    revision: 'repair-head',
    mode: 'one-independent',
    selected: ['configured-reviewer'],
    independentAvailable: 1,
    requiredApprovals: 1,
    unavailable: [{ family: 'vibe', reason: 'launcher missing' }],
    degradedReason: 'only one independent reviewer is available (vibe: launcher missing)',
    reviewers: [{ reviewer: 'configured-reviewer', reviewerLabel: '1/1 configured-reviewer', runId: 'review-configured-reviewer-a1-native', runLabel: 'review-configured-reviewer-a1-native', state: 'failed', outcome: 'unknown', status: 1, blocker: 'Reviewer process exited with status 1.' }],
    blockers: ['Reviewer process exited with status 1.', 'review owner disconnected'],
    nextAction: 'Review round is orphaned and owned work has settled, so no further stop is required. Resume with px review task-review-repair or the board\'s Resume review action.',
  });
});

test('review progress shows changes-requested without attributable findings as incomplete evidence (TASK-2882.04)', () => {
  const revision = changeRevision('incomplete-head');
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const incomplete: Review = { ...review, rounds: [{ ...round,
    reviewerPolicy: { revision, mode: 'one-independent', requiredApprovals: 1, selected: [reviewer], independentAvailable: 1,
      unavailable: [], fallbackReason: null },
    reviewerResults: [{ publicationId: 'pub-incomplete', reviewerId: reviewer, agentFamily: reviewer, runId: 'run-incomplete',
      revision, decision: 'changes-requested', findings: [], outcome: 'completed', status: 0, publishedAt: '2026-11-12T10:00:00.000Z' }],
  }] };
  const card = projectMissionCard(fixtureMission('task-incomplete-evidence', { status: 'review', review: incomplete }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });
  const progress = card.reviewProgress!;
  assert.deepEqual(progress.reviewers.map(entry => entry.blocker), ['Reviewer requested changes without attributable findings.']);
  assert.deepEqual(progress.blockers, ['Reviewer requested changes without attributable findings.']);
});

test('review progress keeps publication identity distinct when native run ID is unavailable (PX-0046.06 F8)', () => {
  const revision = changeRevision('legacy-reviewed-head');
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const governed: Review = { ...review, rounds: [{ ...round,
    reviewerPolicy: { revision, mode: 'one-independent', requiredApprovals: 1, selected: [reviewer],
      independentAvailable: 1, unavailable: [], fallbackReason: null },
    reviewerResults: [{ publicationId: 'provider-session-42', reviewerId: reviewer, agentFamily: reviewer,
      revision, decision: 'approved', findings: [], outcome: 'completed', status: 0,
      publishedAt: '2026-11-13T05:00:00.000Z' }],
  }] };
  const card = projectMissionCard(fixtureMission('task-partial-review-attribution', { status: 'review', review: governed }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });

  assert.deepEqual(card.reviewProgress?.reviewers[0], {
    reviewer: 'configured-reviewer', reviewerLabel: '1/1 configured-reviewer', runId: null,
    runLabel: 'publication:provider-session-42', state: 'completed', outcome: 'approved', status: 0, blocker: null,
  });
});

test('review progress attributes current and stale reviewer results without granting workflow ownership (TASK-2882.01)', async () => {
  const decisions = {
    approved: 'completed', 'changes-requested': 'completed', unknown: 'failed',
  } as const satisfies Record<ReviewerResultDecision, 'completed' | 'failed'>;
  const outcomes = { completed: true, 'missing-output': false } satisfies Record<ReviewerResultOutcome, boolean>;
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const revision = round.subject.revision;
  for (const decision of Object.keys(decisions) as ReviewerResultDecision[]) {
    for (const outcome of Object.keys(outcomes) as ReviewerResultOutcome[]) {
      const current: ReviewerResult = { revision, publicationId: 'current-review', runId: 'current-review-run',
        reviewerId: reviewer, agentFamily: reviewer, decision,
        findings: decision === 'changes-requested' ? [{ id: reviewFindingId('F1'), summary: 'attributable finding', location: null }] : [], outcome, status: 0, publishedAt: round.startedAt };
      const stale: ReviewerResult = { ...current, revision: changeRevision('stale-head'), publicationId: 'stale-review', runId: 'stale-review-run' };
      const governed: Review = { ...review, rounds: [{ ...round, reviewerPolicy: { revision, mode: 'one-independent',
        requiredApprovals: 1, independentAvailable: 1, selected: [reviewer], unavailable: [], fallbackReason: null },
        reviewerResults: [stale, current] }] };
      const card = projectMissionCard(fixtureMission('task-result-partition', {
        status: 'review', review: governed,
      }), { latestGate: 'stale', reviewApproval: null, currentWork: null, blockingReason: null, flags: [] });
      const unknown = await projectReviewRecoveryCard(card);
      assert.deepEqual(unknown, await projectReviewRecoveryCard(card, async () => { throw new Error('unavailable'); }));
      assert.equal(unknown.reviewRecovery?.action, 'refuse-unconfirmed');
      assert.match(unknown.reviewProgress?.nextAction ?? '', /confirm.*absence/);
      assert.equal(unknown.commands.find(command => command.command === 'review')?.enabled, false);
      const complete = await projectReviewRecoveryCard(card, confirmedAbsence);
      assert.deepEqual(complete.reviewProgress?.reviewers.map(run => [run.runId, run.state]),
        [['current-review-run', outcomes[outcome] ? decisions[decision] : 'failed']]);
      assert.equal(attentionAction(complete, attentionReason(complete))?.kind, 'review:submit');
    }
  }
});

test('review progress keeps blockers bounded while round history owns finding summaries (PX-0046.06 F4)', async () => {
  const revision = changeRevision('finding-heavy-head');
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const governed: Review = { ...review, rounds: [{ ...round,
    reviewerPolicy: { revision, mode: 'one-independent', requiredApprovals: 1, selected: [reviewer],
      independentAvailable: 1, unavailable: [], fallbackReason: null },
  }] };
  const findings = Array.from({ length: 8 }, (_, index) => ({
    id: reviewFindingId(`finding-${index + 1}`), summary: `Detailed finding ${index + 1}`, location: null,
  }));
  const requested = applyReviewerCommand(governed, {
    type: 'request-changes', revision, decidedAt: '2026-11-13T03:17:59.449Z', comment: null, findings,
  });
  const card = await projectReviewRecoveryCard(projectMissionCard(fixtureMission('task-bounded-review-progress', { status: 'active', review: requested }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: 'review owner disconnected', flags: [],
    policySelection: { action: 'repair-agent', failure: null },
  }), confirmedAbsence);

  assert.deepEqual(card.reviewProgress?.blockers, ['review owner disconnected']);
  assert.equal(card.reviewHistory[0]?.findingSummaries.length, findings.length, 'round history retains the detailed findings once');
  assert.match(card.reviewProgress?.nextAction ?? '', /owned work has settled.*Run px active task-bounded-review-progress/);
});

test('closed missions retain review history without an unavailable progress action (PX-0046.06 F7)', () => {
  const revision = changeRevision('closed-reviewed-head');
  const review = reviewConversation();
  const round = currentReviewRound(review);
  const governed: Review = { ...review, rounds: [{ ...round,
    reviewerPolicy: { revision, mode: 'one-independent', requiredApprovals: 1, selected: [reviewer],
      independentAvailable: 1, unavailable: [], fallbackReason: null },
    reviewerResults: [{ publicationId: 'review-configured-reviewer-a1-run', reviewerId: reviewer, agentFamily: reviewer,
      runId: 'review-configured-reviewer-a1-native', revision, decision: 'approved', findings: [], outcome: 'completed',
      status: 0, publishedAt: '2026-11-13T04:00:00.000Z' }],
  }] };
  const approved = applyReviewerCommand(governed, {
    type: 'approve', revision, decidedAt: '2026-11-13T04:01:00.000Z', comment: null, source: { kind: 'local' },
  });
  const card = projectMissionCard(fixtureMission('task-closed-review-progress', {
    status: 'done', closedAt: '2026-11-13T04:02:00.000Z', review: approved,
  }), {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });

  assert.equal(card.closed, true);
  assert.equal(card.reviewProgress, null, 'closed cards expose no live review action');
  assert.equal(card.reviewHistory[0]?.comment, null, 'retained review history remains available');
  assert.ok(card.commands.every(command => !command.enabled && command.reason === 'Mission is closed'));
});

test('board lanes are mission statuses, never a vocabulary of their own', () => {
  const open = { id, repositoryId: repo, title: 'x', labels: missionLabels(['unknown']), status: 'integration' as const, rawStatus: 'approved', closedAt: null, assignee: null, checkpoints: [], review: null, netEngineeringLines: null };
  const integrated = { ...open, status: 'done' as const };
  const closed = { ...integrated, closedAt: '2026-07-22T10:00:00Z' };
  assert.equal(boardLane(closed), 'done');
  assert.equal(boardLane(open), 'integration');
  assert.equal(boardLane(integrated), 'done');
});

test('attention and WIP projections reflect blockers, gates, and lanes', () => {
  const base = { id, repositoryId: repo, title: 'x', labels: missionLabels(['user_value']), lane: 'active' as const, status: 'active' as const, rawStatus: 'active', closed: false, agent: null, checkpoint: null, checkpointDescription: null, checkpointEvidence: [], nextActionText: null, gate: 'passed' as const, pullRequest: null, reviewApproved: false, reviewRound: null, reviewPhase: null, reviewDisposition: null, reviewHistory: [], currentWork: null, blockingReason: null, humanReviewDue: null, flags: [], commands: [],
    verificationFacts: { status: 'active' as const, reviewPhase: null, checkpointRepairPending: false,
      humanIntervention: false, ownedAction: false, humanOnlyReason: null } };
  const blocked = { ...base, blockingReason: 'human decision' };
  const failed = { ...base, gate: 'failed' as const };
  assert.deepEqual(attentionQueue([failed, blocked]).map((card) => card.blockingReason), ['human decision', null]);
  assert.equal(wipCounts([base, failed]).active, 2);
});

test('board command projection offers active only as a resume, never as a self-transition with live work', () => {
  const active = { id, repositoryId: repo, title: 'x', labels: missionLabels(['user_value']), status: 'active' as const, rawStatus: 'active', closedAt: null, assignee: null, checkpoints: [], review: null, netEngineeringLines: null };
  const commands = availableBoardCommands(active, { reviewApproval: null });
  // No observed work fact and no failed gate: the mission is stranded and
  // `px active` is its defined resume (TASK-2518).
  assert.equal(commands.find(({ command }) => command === 'active')?.enabled, true);
  assert.equal(commands.find(({ command }) => command === 'active')?.label, 'restart ▸');
  // A mission an agent is actively working stays ineligible: re-launching it
  // would be the self-transition this rule forbids.
  const working = availableBoardCommands(active, {
    reviewApproval: null,
    latestGate: 'passed',
    currentWork: { operationId: 'op', phase: 'execute', summary: 'go', agent: agentFamily('codex'), updatedAt: new Date().toISOString(), freshness: 'live' },
  });
  assert.equal(working.find(({ command }) => command === 'active')?.enabled, false);
  assert.deepEqual(commands.find(({ command }) => command === 'review'), {
    command: 'review', enabled: true, reason: null, targetLane: 'review', label: 'review ▸',
  });
});

test('backlog missions must be drafted before activation', () => {
  const backlog = { id, repositoryId: repo, title: 'x', labels: missionLabels(['unknown']), status: 'backlog' as const, rawStatus: 'backlog', closedAt: null, assignee: null, checkpoints: [], review: null, netEngineeringLines: null };
  const commands = availableBoardCommands(backlog, { reviewApproval: null });
  assert.equal(commands.find(({ command }) => command === 'draft')?.enabled, true);
  assert.deepEqual(commands.find(({ command }) => command === 'active'), {
    command: 'active', enabled: false, reason: 'Mission must be refined before it can be activated', targetLane: 'active', label: 'power ▸',
  });
});

test('a mission with reviewer findings can be resumed with px active', () => {
  const base = {
    id, repositoryId: repo, title: 'x', labels: missionLabels(['user_value']),
    status: 'review' as const, rawStatus: 'review', closedAt: null, assignee: null,
    checkpoints: [], review: applyReviewerCommand(reviewConversation(), {
      type: 'request-changes',
      decidedAt: 'now',
      comment: null,
      findings: [{ id: reviewFindingId('F1'), summary: 'unbounded buffer', location: null }],
    }), netEngineeringLines: null,
  } satisfies Partial<NonNullable<Parameters<typeof availableBoardCommands>[0]>>;
  const fixing = availableBoardCommands(base, { reviewApproval: null }).find(({ command }) => command === 'active');
  assert.equal(fixing?.enabled, true, 'findings to act on make px active the runnable next step');

  // Waiting on the reviewer is not a resume: the action stays disabled, and its
  // reason describes the review, not the refined lane it is not in.
  const waiting = availableBoardCommands({ ...base, review: reviewConversation() }, { reviewApproval: null })
    .find(({ command }) => command === 'active');
  assert.equal(waiting?.enabled, false);
  assert.equal(waiting?.reason, 'Execution requires refined or active work, or review findings');

  // A failed gate is the other resume path, on the active lane.
  const stalled = availableBoardCommands({ ...base, status: 'active' as const, rawStatus: 'active', review: null }, { reviewApproval: null, latestGate: 'failed' })
    .find(({ command }) => command === 'active');
  assert.equal(stalled?.enabled, true);
  assert.equal(stalled?.label, 'resume ▸');
});

test('approved review exposes integrate without inventing another lifecycle state', () => {
  const review = {
    id,
    repositoryId: repo,
    title: 'x',
    labels: missionLabels(['user_value']),
    status: 'review' as const,
    rawStatus: 'review',
    closedAt: null,
    assignee: null,
    checkpoints: [],
    review: applyReviewerCommand(reviewConversation(), { type: 'approve', decidedAt: 'now', comment: null, source: { kind: 'local' } }),
    netEngineeringLines: null,
  } satisfies Partial<NonNullable<Parameters<typeof availableBoardCommands>[0]>>;
  const approval = { subject: reviewedSubject, approvedAt: 'now' } satisfies { readonly subject: import("../../../../src/domain/review.js").ReviewedRevision; readonly approvedAt: string | null; };
  assert.equal(availableBoardCommands(review, { reviewApproval: approval, latestGate: 'passed' }).find(({ command }) => command === 'integrate')?.enabled, true);
  assert.equal(availableBoardCommands(review, { reviewApproval: approval, latestGate: 'unconfigured' })
    .find(({ command }) => command === 'integrate')?.enabled, false);
  assert.equal(availableBoardCommands({ ...review, status: 'active' }, { reviewApproval: approval })
    .find(({ command }) => command === 'integrate')?.enabled, true,
  );
  assert.equal(availableBoardCommands(review, {
    latestGate: 'passed',
    reviewApproval: {
      ...approval,
      subject: {
        ...reviewedSubject,
        change: { ...pullRequest, provider: 'another-local-review-surface' },
      },
    },
  }).find(({ command }) => command === 'integrate')?.enabled, false);
  assert.equal(availableBoardCommands({ ...review, review: null }, {
    reviewApproval: approval,
  }).find(({ command }) => command === 'integrate')?.enabled, false);
});

test('flow and median cycle projections operate on domain facts', () => {
  const transition = { missionId: id, from: 'backlog' as const, to: 'active' as const, trigger: 'activate' as const, actor: implementer, occurredAt: '2026-07-22T09:00:00Z' };
  const flow = cumulativeFlow(new Map([[id, 'backlog']]), [transition], ['2026-07-22T08:00:00Z', '2026-07-22T10:00:00Z']);
  assert.equal(flow[0]?.counts.backlog, 1);
  assert.equal(flow[1]?.counts.active, 1);
  const baseMission = { id, repositoryId: repo, title: 'x', labels: missionLabels(['unknown']), status: 'done' as const, rawStatus: 'done', closedAt: '2026-07-21T10:00:00Z', assignee: implementer, checkpoints: [], review: null, netEngineeringLines: 1 } satisfies Partial<NonNullable<Parameters<typeof requireClosedMission>[0]>>;
  const baseOutcome = missionOutcome({ missionId: id, repositoryId: repo, cycleTimeMinutes: 10, reviewFixRounds: 1 });
  const series = medianCycleTimeSeries([
    { mission: requireClosedMission(baseMission), outcome: baseOutcome },
    { mission: requireClosedMission({ ...baseMission, id: missionId('task-other'), closedAt: '2026-07-22T10:00:00Z' }), outcome: { ...baseOutcome, missionId: missionId('task-other'), cycleTimeMinutes: 30 } },
  ], ['2026-07-21T12:00:00Z', '2026-07-22T12:00:00Z']);
  assert.deepEqual(series.map((point) => point.medianMinutes), [10, 20]);
  assert.deepEqual(projectActivityLog([transition]), [{
    missionId: id,
    occurredAt: '2026-07-22T09:00:00Z',
    actor: implementer,
    action: 'activate',
    summary: 'backlog → active',
  }]);
});

test('agent availability exposes a timed-block countdown', () => {
  const rows = projectAgentAvailability([{ family: agentFamily('custom'), launcherAvailable: true, block: { kind: 'until', untilMs: 2_000, reason: 'limit' } }], 1_250);
  assert.deepEqual(rows, [{
    family: 'custom',
    available: false,
    blockedForMs: 750,
    reason: 'limit',
    expiresAtMs: 2_000,
    limit: 'limit',
  }]);
});

test('known repositories are a de-duplicated projection of observed work', () => {
  const other = repositoryId('other');
  const repositories = projectRepositorySelector([
    { id: repo, displayName: 'Parallix' },
    { id: repo, displayName: 'Parallix' },
    { id: other, displayName: 'Another' },
  ]);
  assert.deepEqual(repositories, [
    { id: other, displayName: 'Another' },
    { id: repo, displayName: 'Parallix' },
  ]);
});

test('mission detail keeps review, checkpoint guidance, NEL, and statistics on one screen contract', () => {
  const mission = {
    id, repositoryId: repo, title: 'x', labels: missionLabels(['user_value', 'bug']), status: 'review' as const,
    rawStatus: 'review', closedAt: null, assignee: implementer, netEngineeringLines: 12,
    checkpoints: [{ missionId: id, name: 'CP-1', rawFilename: 'CP-1.md', firstLine: 'CP-1: Review', goalCheck: [{ criterion: 'x', evidence: 'y' }], nextActionText: 'address review' }],
    review: applyReviewerCommand(startReview(
      reviewedSubject,
      reviewer,
      implementer,
      'now',
      reviewerEligibility,
    ), {
      type: 'request-changes',
      decidedAt: 'now',
      comment: null,
      findings: [{
        id: reviewFindingId('F1'),
        summary: 'Fix the review model',
        location: 'src/domain/review.ts',
      }],
    }),
  };
  assert.deepEqual(projectMissionDetail(mission, null), {
    id,
    checkpoints: [{ name: 'CP-1', nextActionText: 'address review' }],
    review: {
      round: 1,
      status: 'awaiting-implementation',
      findings: [{
        id: 'F1',
        summary: 'Fix the review model',
        location: 'src/domain/review.ts',
      }],
    },
    netEngineeringLines: 12,
    completedStatistics: null,
  });
  assert.throws(
    () => projectMissionDetail(mission, { missionId: id, repositoryId: mission.repositoryId, labels: [], closedAt: '2026-07-01T00:00:00Z', implementer: null, modelsInvolved: [], totalDurationMinutes: null, totalCostUsd: null, totalInputAndOutputTokens: null, totalCachedTokens: null, totalContextTokens: null, totalToolCalls: null, reviewFixRounds: null, netEngineeringLines: 12 }),
    /Open missions cannot have completed statistics/,
  );
});


test('mission card preserves planned-only, partial and empty checkpoint plans (TASK-2745)', () => {
  const checkpoints = [1, 2, 3].map(number => ({
    missionId: id, name: `CP-${number}`, firstLine: `Deliver step ${number}`,
    goalCheck: [], nextActionText: '',
  }));
  const mission = {
    id, repositoryId: repo, title: 'Plan', labels: missionLabels(['ai_sdlc']),
    status: 'active' as const, closedAt: null, assignee: null,
    checkpoints, review: null, netEngineeringLines: null,
  } satisfies Partial<NonNullable<Parameters<typeof projectMissionCard>[0]>>;
  const facts = { latestGate: 'not-run' as const, reviewApproval: null, currentWork: null, blockingReason: null, flags: [] };
  const planned = projectMissionCard(mission, facts);
  assert.equal(planned.checkpoint, null);
  assert.equal(planned.currentCheckpoint, 'CP-1');
  assert.deepEqual(planned.checkpointEvidence.map(cp => cp.state), ['current', 'future', 'future']);
  assert.deepEqual(planned.checkpointEvidence.map(cp => cp.name), ['CP-1', 'CP-2', 'CP-3']);
  assert.deepEqual(planned.checkpointEvidence.map(cp => cp.description), ['Deliver step 1', 'Deliver step 2', 'Deliver step 3']);
  const partial = projectMissionCard({ ...mission, checkpoints: [
    { ...checkpoints[0], goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts' }], nextActionText: 'CP-2' },
    ...checkpoints.slice(1),
  ] }, facts);
  assert.equal(partial.checkpoint, 'CP-1');
  assert.equal(partial.currentCheckpoint, 'CP-2');
  assert.equal(partial.nextActionText, 'CP-2');
  assert.deepEqual(partial.checkpointEvidence.map(cp => cp.state), ['completed', 'current', 'future']);
  assert.deepEqual(partial.checkpointEvidence.map(cp => cp.goalCheck.length), [1, 0, 0]);
  assert.deepEqual(partial.checkpointEvidence.map(cp => cp.name), ['CP-1', 'CP-2', 'CP-3']);
  assert.deepEqual(projectMissionCard({ ...mission, checkpoints: [] }, facts).checkpointEvidence, []);
  for (const status of ['refined', 'review', 'integration', 'done'] as const) {
    assert.equal(projectMissionCard({ ...mission, status }, facts).checkpointEvidence.some(cp => cp.state === 'current'), false);
  }
  const complete = projectMissionCard({ ...mission, checkpoints: checkpoints.map(cp => ({ ...cp, goalCheck: [{ criterion: 'done', evidence: 'npm test' }], nextActionText: 'handoff' })) }, facts);
  assert.equal(complete.currentCheckpoint, null);
  assert.deepEqual(complete.checkpointEvidence.map(cp => cp.state), ['completed', 'completed', 'completed']);
  const gap = projectMissionCard({ ...mission, checkpoints: [checkpoints[0], { ...checkpoints[1], goalCheck: [{ criterion: 'done', evidence: 'npm test' }], nextActionText: 'resume CP-1' }, checkpoints[2]] }, facts);
  assert.deepEqual(gap.checkpointEvidence.map(cp => cp.state), ['current', 'completed', 'future']);
});

test('mission card keeps an unverified repair with carried Goal Check rows current (TASK-2858)', () => {
  const mission = fixtureMission('task-repair-progress', { status: 'active', checkpoints: [
    { missionId: id, name: 'CP-1', firstLine: 'Implement',
      goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts' }],
      nextActionText: 'Run verification' },
    { missionId: id, name: 'CP-2', firstLine: 'Repair verification',
      goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts',
        carriedFrom: 'CP-1' }],
      nextActionText: 'Repair the failed gate',
      repair: { ...repairRow(1, 1), evidenceRecorded: false, verified: false } },
  ] });
  const card = projectMissionCard(mission, {
    latestGate: 'failed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });

  assert.equal(card.currentCheckpoint, 'CP-2');
  assert.deepEqual(card.checkpointEvidence.map(checkpoint => checkpoint.state), ['completed', 'current']);
});

test('repair checkpoint state follows verification across active and inactive lanes (TASK-2858)', () => {
  const planned = fixtureMission('task-repair-lanes', { status: 'active', checkpoints: [
    { missionId: id, name: 'CP-1', firstLine: 'Implement',
      goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts' }],
      nextActionText: 'Run verification' },
    { missionId: id, name: 'CP-2', firstLine: 'Repair npm test',
      goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts',
        carriedFrom: 'CP-1' }],
      nextActionText: 'Repair the failed gate',
      repair: { ...repairRow(1, 1), gateKey: 'npm test', evidenceRecorded: false, verified: false } },
  ] });
  const facts = { latestGate: 'failed' as const, reviewApproval: null, currentWork: null, blockingReason: null, flags: [] };

  assert.deepEqual(projectMissionCard(planned, facts).checkpointEvidence.map(checkpoint => checkpoint.state), ['completed', 'current']);
  for (const status of ['backlog', 'refined', 'review', 'integration', 'done'] as const) {
    const laneMission = fixtureMission('task-repair-lanes', {
      status,
      checkpoints: planned.checkpoints,
      ...(status === 'done' ? { closedAt: '2026-11-16T00:00:00Z' } : {}),
    });
    const card = projectMissionCard(laneMission, facts);
    assert.equal(card.currentCheckpoint, null, status);
    assert.deepEqual(card.checkpointEvidence.map(checkpoint => checkpoint.state), ['completed', 'future'], status);
  }

  const verified = projectMissionCard({ ...planned, checkpoints: planned.checkpoints.map(checkpoint => checkpoint.repair
    ? { ...checkpoint, repair: { ...checkpoint.repair, evidenceRecorded: true, verified: true } }
    : checkpoint) }, facts);
  assert.equal(verified.currentCheckpoint, null);
  assert.deepEqual(verified.checkpointEvidence.map(checkpoint => checkpoint.state), ['completed', 'completed']);
});

test('each failed gate repair remains outstanding through blockers until its own verification (TASK-2858)', () => {
  const blocker = { command: 'npm test', diagnostic: 'Locked criterion requires an operator decision',
    authorityReason: 'The mission contract is authoritative', proposedCorrection: 'Clarify the criterion' };
  const repair = (name: string, gateKey: string, verified = false, blocked = false): CheckpointData => ({
    missionId: id, name, firstLine: `Repair ${gateKey}`,
    goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts',
      carriedFrom: 'CP-1' }],
    nextActionText: `Repair ${gateKey}`,
    repair: { ...repairRow(1, 1, verified), incidentId: 'aggregate-incident', gateKey, command: gateKey,
      authorizedGates: [gateKey], evidenceRecorded: verified, verified, ...(blocked ? { blocker } : {}) },
  });
  const checkpoints: readonly CheckpointData[] = [
    { missionId: id, name: 'CP-1', firstLine: 'Implement',
      goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts' }],
      nextActionText: 'Run gates' },
    repair('CP-2', 'npm test', false, true),
    repair('CP-3', 'npm run typecheck'),
  ];
  const mission = fixtureMission('task-multiple-repairs', { status: 'active', checkpoints });
  const facts = { latestGate: 'failed' as const, reviewApproval: null, currentWork: null, blockingReason: null, flags: [] };

  const bothOpen = projectMissionCard(mission, facts);
  assert.equal(bothOpen.currentCheckpoint, 'CP-2');
  assert.deepEqual(bothOpen.checkpointEvidence.map(checkpoint => checkpoint.state), ['completed', 'current', 'future']);

  const firstVerified = projectMissionCard({ ...mission, checkpoints: [checkpoints[0]!, repair('CP-2', 'npm test', true), checkpoints[2]!] }, facts);
  assert.equal(firstVerified.currentCheckpoint, 'CP-3');
  assert.deepEqual(firstVerified.checkpointEvidence.map(checkpoint => checkpoint.state), ['completed', 'completed', 'current']);
});

test('board repair progress leaves ordinary, legacy and evidence-domain contracts unchanged (TASK-2858)', () => {
  const ordinary: CheckpointData = { missionId: id, name: 'CP-1', firstLine: 'Ordinary evidence',
    goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts' }],
    nextActionText: 'Continue' };
  const legacy: CheckpointData = { missionId: id, name: 'CP-2', rawFilename: 'CP-2.md', firstLine: 'Legacy evidence',
    goalCheck: [], nextActionText: 'Continue' };
  const repair: CheckpointData = { missionId: id, name: 'CP-3', firstLine: 'Repair',
    goalCheck: [{ criterion: 'delivers', evidence: 'test/unit/application/projections/domain-projections.test.ts',
      carriedFrom: 'CP-1' }],
    nextActionText: 'Repair', repair: { ...repairRow(1, 1), evidenceRecorded: false, verified: false } };
  const mission = fixtureMission('task-compatible-progress', { status: 'active', checkpoints: [ordinary, legacy, repair] });
  const card = projectMissionCard(mission, {
    latestGate: 'failed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });

  assert.deepEqual(card.checkpointEvidence.map(checkpoint => checkpoint.state), ['completed', 'completed', 'current']);
  assert.equal(isPlannedCheckpoint(repair), false);
  assert.equal(latestEvidencedCheckpoint([ordinary, repair]), repair);
  assert.deepEqual(missingCheckpointEvidence([ordinary, legacy, repair]), [legacy, repair]);
});

const coverageFacts = { latestGate: 'failed' as const, reviewApproval: null, currentWork: null, blockingReason: null, flags: [] };

test('board settles an older repair explicitly covered by a later harness exact-success receipt (TASK-2858 provenance, px-0072)', () => {
  const checkpoints = coveredRepairCheckpoints(id);
  assert.deepEqual(effectiveRepairObligations(checkpoints), []);
  assert.equal(projectRepairBudget(checkpoints), null);
  for (const status of ['active', 'refined', 'review', 'integration'] as const) {
    const card = projectMissionCard(fixtureMission('task-covered-repair', { status, checkpoints }), coverageFacts);
    assert.deepEqual(card.checkpointEvidence.map(cp => cp.state), ['completed', 'completed', 'completed'], status);
    assert.equal(card.currentCheckpoint, null, status);
  }
});

test('board keeps repairs outstanding without valid explicit coverage (px-0072)', () => {
  const faults: Record<string, (checkpoints: CheckpointData[]) => CheckpointData[]> = {
    blocker: cps => cps.map(cp => cp.name === 'CP-2' ? { ...cp, repair: { ...cp.repair!, blocker: { command: 'npm test',
      diagnostic: 'stop', authorityReason: 'contract', proposedCorrection: 'clarify' } } } : cp),
    malformed: cps => cps.map(cp => cp.repair?.exactSuccessCoverage ? { ...cp, repair: { ...cp.repair,
      exactSuccessCoverage: { ...cp.repair.exactSuccessCoverage, execution: { ...cp.repair.exactSuccessCoverage.execution, exitCode: 1 as unknown as 0 } } } } : cp),
    incompatible: cps => cps.map(cp => cp.name === 'CP-2' ? { ...cp, repair: { ...cp.repair!, command: 'npm run lint' } } : cp),
    'cross-worktree': cps => cps.map(cp => cp.name === 'CP-2' ? { ...cp, repair: { ...cp.repair!,
      occurrence: { ...cp.repair!.occurrence!, worktree: '/other' } } } : cp),
    incomplete: cps => cps.map(cp => cp.repair?.exactSuccessCoverage ? { ...cp, repair: { ...cp.repair,
      exactSuccessCoverage: { ...cp.repair.exactSuccessCoverage, coveredOccurrences: [] } } } : cp),
  };
  for (const [fault, apply] of Object.entries(faults)) {
    const checkpoints = apply(coveredRepairCheckpoints(id));
    const active = projectMissionCard(fixtureMission('task-uncovered-repair', { status: 'active', checkpoints }), coverageFacts);
    assert.deepEqual(active.checkpointEvidence.map(cp => cp.state), ['completed', 'current', 'completed'], fault);
    assert.equal(active.currentCheckpoint, 'CP-2', fault);
    const review = projectMissionCard(fixtureMission('task-uncovered-repair', { status: 'review', checkpoints }), coverageFacts);
    assert.deepEqual(review.checkpointEvidence.map(cp => cp.state), ['completed', 'future', 'completed'], fault);
  }
  const later = coveredRepairCheckpoints(id), open = (name: string): CheckpointData => ({ ...later[1]!, name,
    repair: { ...later[1]!.repair!, incidentId: name, occurrence: { ...later[1]!.repair!.occurrence!, failureEvidenceId: name } } });
  const two = projectMissionCard(fixtureMission('task-open-repairs', { status: 'active', checkpoints: [later[0]!, open('CP-2'), open('CP-3')] }), coverageFacts);
  assert.deepEqual(two.checkpointEvidence.map(cp => cp.state), ['completed', 'current', 'future']);
});

function repairRow(attemptsUsed: number, maxAttempts?: number, verified = false): NonNullable<CheckpointData['repair']> {
  return {
    incidentId: 'incident', command: 'npm test', authorizedGates: [], authorizedCriteria: ['delivers'],
    attempt: Math.max(1, attemptsUsed), attemptsUsed, ...(maxAttempts === undefined ? {} : { maxAttempts }),
    evidenceRecorded: true, verified,
  };
}

test('mission cards project the current retained repair budget (TASK-2845)', () => {
  const spent: readonly CheckpointData[] = [
    { missionId: id, name: 'CP-1', goalCheck: [], nextActionText: '', repair: repairRow(2, 2) },
  ];
  assert.deepEqual(projectRepairBudget(spent), { attemptsUsed: 2, maxAttempts: 2, exhausted: true });
  assert.deepEqual(projectRepairBudget([
    { missionId: id, name: 'CP-1', goalCheck: [], nextActionText: '', repair: repairRow(1, 2) },
  ]), { attemptsUsed: 1, maxAttempts: 2, exhausted: false });
});

test('repair budget selects an older unresolved incident past newer verified history (TASK-2845 review F6)', () => {
  const checkpoints: readonly CheckpointData[] = [
    { missionId: id, name: 'CP-6', goalCheck: [], nextActionText: '', repair: repairRow(2, 2) },
    { missionId: id, name: 'CP-7', goalCheck: [], nextActionText: '', repair: {
      ...repairRow(1, 1, true), incidentId: 'verified-later',
    } },
  ];

  assert.deepEqual(projectRepairBudget(checkpoints), { attemptsUsed: 2, maxAttempts: 2, exhausted: true });
});

test('repair-budget projection keeps absent, legacy, malformed and settled facts absent (TASK-2845)', () => {
  const checkpoint = (repair?: CheckpointData['repair']): CheckpointData =>
    ({ missionId: id, name: 'CP-1', goalCheck: [], nextActionText: '', ...(repair ? { repair } : {}) });
  assert.equal(projectRepairBudget([checkpoint()]), null);
  assert.equal(projectRepairBudget([checkpoint(repairRow(1))]), null, 'legacy rows do not invent a grant');
  assert.equal(projectRepairBudget([checkpoint(repairRow(2, 1))]), null, 'contradictory counters fail closed');
  assert.equal(projectRepairBudget([checkpoint(repairRow(2, 2, true))]), null, 'verified repair history is not an active budget');
});

test('mission cards keep the repair budget fact and leave review actions unknown without recorded history (TASK-2845, TASK-2859.21)', () => {
  const mission = {
    id, repositoryId: repo, title: 'Repair budget', labels: missionLabels(['ai_sdlc']),
    status: 'review' as const, closedAt: null, assignee: null, review: null, netEngineeringLines: null,
    checkpoints: [{ missionId: id, name: 'CP-1', goalCheck: [], nextActionText: '', repair: repairRow(2, 2) }],
  };
  const card = projectMissionCard(mission, {
    latestGate: 'not-run', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });
  assert.equal(card.reviewActions, null);
  assert.deepEqual(card.repairBudget, { attemptsUsed: 2, maxAttempts: 2, exhausted: true });
});
