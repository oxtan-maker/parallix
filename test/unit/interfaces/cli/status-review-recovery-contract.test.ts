import { reviewEntryBlock } from '../../../../src/application/review-entry-availability.js';
import { statusResult } from '../../../fixtures/status-result.js';
import { fixtureMission } from '../../../fixtures/mission-builders.js';
// Historical regression provenance: TASK-2402, TASK-2593.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { type AgentReadAdapter, BoardProjectionBuilder, type GateReadAdapter, type GitReadAdapter, type MissionReadAdapter, type OperationLogReadAdapter, type ReviewProjectionFact, type ReviewReadAdapter } from '../../../../src/application/projections/board-readers.js';
import { createStatusBoardAdapter } from '../../../../src/adapters/cli/commands/status-adapter.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { type Mission, type MissionId, missionId, missionLabels } from '../../../../src/domain/mission.js';
import { type Review, type ReviewRound, changeRevision, reviewFindingId, reviewStatus } from '../../../../src/domain/review.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { renderStatus, statusJson } from '../../../../src/interfaces/cli/status.js';

test('status renders the integration repair interdiff and re-review outcome (TASK-2620)', () => {
  const integrationRepair = {
    gate: 'unit', command: 'npm test', log: 'AssertionError: repaired.txt is missing',
    approvedRevision: 'approved-head', approvedBaseline: 'approved-base',
    repairedRevision: 'repaired-head', repairedBaseline: 'repaired-base',
    withdrawnAt: '2026-11-25T08:00:00Z', reReview: 'approved' as const,
    timeline: [
      { kind: 'withdrawal' as const, actor: 'workflow', revision: 'approved-head', at: '2026-11-25T08:00:00Z' },
      { kind: 'integration-handoff' as const, actor: 'codex', revision: 'repaired-head', at: '2026-11-25T09:00:00Z', round: 2 },
    ],
  };
  const result = statusResult({ slug: 'task-2620', missionData: {
    backlogStatus: 'integration', reviewHistory: [], reviewRound: 2,
    reviewPhase: 'approved', integrationRepair,
  } as never });
  const lines: string[] = [];

  renderStatus(result, line => lines.push(line));

  assert.match(lines.join('\n'), /Previous integration failed at integration gate unit \(npm test\); mission interdiff approved-base\.\.approved-head -> repaired-base\.\.repaired-head; re-review approved/);
  assert.deepEqual(JSON.parse(statusJson(result)).review.integrationRepair, integrationRepair);
});

test('mission status renders concrete orphan recovery and preserves uncertain liveness (TASK-2826)', () => {
  for (const liveness of ['orphaned', 'live', 'unconfirmed'] as const) {
    const lines: string[] = [];
    const recovery = liveness === 'orphaned'
      ? { action: 'acknowledge-and-resume' as const, humanStop: null, evidence: ['no open workflow operation', 'no live workflow, coordinator, execution or reviewer'], guidance: 'Review round is orphaned and owned work has settled, so no further stop is required. Resume with px review task-orphan.' }
      : liveness === 'unconfirmed'
        ? { action: 'refuse-unconfirmed' as const, humanStop: null, evidence: ['workflow liveness unknown'], guidance: 'Absence of owned work is unconfirmed; do not acknowledge or resume the Review yet.' }
        : null;
    const result = statusResult({ slug: 'task-orphan', missionData: { backlogStatus: 'review', reviewHistory: [],
      reviewRound: 3, reviewPhase: 'reviewing', reviewLiveness: liveness, reviewRecovery: recovery } });
    renderStatus(result, line => lines.push(line));
    if (liveness === 'orphaned') {
      assert.match(lines.join('\n'), /orphaned.*px review task-orphan/s);
      assert.doesNotMatch(lines.join('\n'), /px stop/);
    }
    else { assert.doesNotMatch(lines.join('\n'), /orphaned/); }
    if (liveness === 'unconfirmed') { assert.match(lines.join('\n'), /unconfirmed/); }
    assert.equal(JSON.parse(statusJson(result)).review?.liveness, liveness);
  }
});

test('status and JSON expose the shared reviewer progress without a waiting-for-human state (PX-0046.06)', () => {
  const reviewProgress = {
    round: 2, revision: 'review-head-2', mode: 'same-agent', selected: ['codex'], independentAvailable: 0, requiredApprovals: 1,
    unavailable: [{ family: 'claude', reason: 'quota blocked' }], degradedReason: 'no independent reviewer is available; the same agent reviews in a fresh context',
    classifierContribution: { decidedAt: '2026-11-24T10:00:00.000Z', replacedReviewer: 'codex',
      source: { decisionId: 'jev-joint-2', candidateRevision: 'review-head-2' } },
    reviewers: [{ reviewer: 'codex', reviewerLabel: '1/1 codex', runId: 'review-codex-a1-run', runLabel: 'review-codex-a1-run', state: 'waiting', outcome: null, status: 0, blocker: null }],
    blockers: [], nextAction: 'Run px review task-progress to resume 1 outstanding reviewer.',
  };
  const result = statusResult({ slug: 'task-progress', missionData: { backlogStatus: 'review', reviewHistory: [],
    reviewRound: 2, reviewPhase: 'reviewing', reviewProgress } as never });
  const lines: string[] = [];
  renderStatus(result, line => lines.push(line));
  const rendered = lines.join('\n');
  assert.match(rendered, /Review progress: round 2, revision review-head-2/);
  assert.match(rendered, /Selected reviewers: codex; independent available: 0; required agent approvals: 1/);
  assert.match(rendered, /Jev contribution: jev-joint-2; replaces codex; exact revision review-head-2/);
  assert.match(rendered, /1\/1 codex.*review-codex-a1-run.*waiting/);
  assert.match(rendered, /same agent reviews in a fresh context/);
  assert.match(rendered, /Next action: px review task-progress/);
  assert.doesNotMatch(rendered, /--continue/);
  assert.doesNotMatch(rendered, /waiting for human/i);
  assert.deepEqual(JSON.parse(statusJson(result)).review.progress, reviewProgress);
});

test('status shows process exit separately from publication state (TASK-2882.04)', () => {
  // PX-0068.02 incident: a reviewer exited with code 1 but status displayed "completed" and "approved" with exit 0.
  // The fix separates process exit from publication validity.
  const reviewProgress = {
    round: 1, revision: 'review-head-1', mode: 'same-agent', selected: ['codex'], independentAvailable: 0, requiredApprovals: 1,
    unavailable: [], degradedReason: null,
    reviewers: [
      { reviewer: 'codex', reviewerLabel: '1/1 codex', runId: 'review-custom-a1-mx5tb4r6', runLabel: 'review-custom-a1-mx5tb4r6',
        state: 'failed', outcome: 'changes-requested', status: 1, blocker: 'Reviewer process exited with status 1.' }
    ],
    blockers: ['Reviewer process exited with status 1.'], nextAction: 'Run px review task-exit-mismatch to resume 1 outstanding reviewer.',
  };
  const result = statusResult({ slug: 'task-exit-mismatch', missionData: { backlogStatus: 'review', reviewHistory: [],
    reviewRound: 1, reviewPhase: 'reviewing', reviewProgress } as never });
  const lines: string[] = [];
  renderStatus(result, line => lines.push(line));
  const rendered = lines.join('\n');
  
  // The status should show the actual exit code (1), not 0
  assert.match(rendered, /exit 1/);
  // The state should be 'failed', not 'completed'
  assert.match(rendered, /failed/);
  // The blocker should be visible
  assert.match(rendered, /Reviewer process exited with status 1/);
  
  // The JSON should also expose the correct exit code
  const json = JSON.parse(statusJson(result));
  assert.equal(json.review.progress.reviewers[0].status, 1);
  assert.equal(json.review.progress.reviewers[0].state, 'failed');
});

test('status distinguishes incomplete evidence from usable verdicts (TASK-2882.04)', () => {
  // CP-2: Verify earlier revision, empty findings, later retry and independently accepted current verdict controls.
  const reviewProgress = {
    round: 2, revision: 'review-head-2', mode: 'same-agent', selected: ['codex', 'claude'], independentAvailable: 1, requiredApprovals: 2,
    unavailable: [], degradedReason: null,
    reviewers: [
      // Earlier revision approval - should not count for current revision
      { reviewer: 'codex', reviewerLabel: '1/2 codex', runId: 'review-codex-a1-old', runLabel: 'review-codex-a1-old',
        state: 'completed', outcome: 'approved', status: 0, blocker: null },
      // Empty findings changes-requested - incomplete, cannot settle
      { reviewer: 'claude', reviewerLabel: '2/2 claude', runId: 'review-claude-a1-empty', runLabel: 'review-claude-a1-empty',
        state: 'failed', outcome: 'changes-requested', status: 0, blocker: 'Reviewer requested changes without attributable findings.' }
    ],
    blockers: ['Reviewer requested changes without attributable findings.'],
    nextAction: 'Run px review task-incomplete-evidence to resume 1 outstanding reviewer.',
  };
  const result = statusResult({ slug: 'task-incomplete-evidence', missionData: { backlogStatus: 'review', reviewHistory: [],
    reviewRound: 2, reviewPhase: 'reviewing', reviewProgress } as never });
  const lines: string[] = [];
  renderStatus(result, line => lines.push(line));
  const rendered = lines.join('\n');
  
  // The incomplete evidence should be visible with its reason
  assert.match(rendered, /Reviewer requested changes without attributable findings/);
  // The state should be 'failed' for incomplete evidence
  assert.match(rendered, /failed/);
  
  // The JSON should expose the blocker
  const json = JSON.parse(statusJson(result));
  assert.equal(json.review.progress.reviewers[1].state, 'failed');
  assert.match(json.review.progress.reviewers[1].blocker, /without attributable findings/);
});

test('status carries the board projection human-review reason unchanged (TASK-2859.15)', () => {
  const humanReviewDue = { reason: 'agent-review-approved' as const,
    detail: 'Human review is due because agent review approved the current change.' };
  const result = statusResult({ slug: 'task-human-turn', missionData: {
    backlogStatus: 'review', reviewHistory: [], humanReviewDue,
  } as never });
  const lines: string[] = [];
  renderStatus(result, line => lines.push(line));
  assert.match(lines.join('\n'), /Human review due: Human review is due because agent review approved the current change\. \(agent-review-approved\)/);
  assert.deepEqual(JSON.parse(statusJson(result)).humanReviewDue, humanReviewDue);
});
test('settled MAX_ATTEMPTS review guides acknowledgment and never asks for another stop (TASK-2839)', async () => {
  // TASK-2830 shape: round 10 still reviewing, MAX_ATTEMPTS human stop, a browser stop already settled.
  const id = missionId('task-2830');
  const repo = repositoryId('parallix');
  const subject = { change: { kind: 'local-branch' as const, sourceBranch: 'mission/task-2830', targetBranch: 'main' }, revision: changeRevision('revision-ten') };
  const review = { rounds: [{ number: 10, subject, reviewer: agentFamily('codex'), implementer: agentFamily('claude'), startedAt: '2026-11-03T08:00:00.000Z',
    decision: null, response: null, phase: 'reviewing', disposition: null, reviewerRetryCount: 0, implementerRetryCount: 0 }],
  intervention: { reason: 'MAX_ATTEMPTS', requestedAt: '2026-11-03T09:00:00.000Z', requestedBy: 'workflow' }, stageLaunches: [], reviewEvents: [] } as unknown as Review;
  const mission = fixtureMission('task-2830', { status: 'review', checkpoints: [] });
  const stopped = { id: 'op-browser-stop', repositoryId: repo, missionId: id, requestKey: 'stop', command: 'review:submit', generation: 1, phase: 'stopped',
    providerStarted: true, agent: 'codex', reviewer: null, originalStatus: 'review', previousAssignee: null, owner: null,
    createdAt: '2026-11-03T09:00:00.000Z', updatedAt: '2026-11-03T09:05:00.000Z', reason: null } as const;
  const settled = { workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } };
  const builder = new BoardProjectionBuilder(
    { async loadAllMissions() { return [mission]; }, async loadMission() { return mission; }, getSourceFacts: () => [] },
    { async loadReviews(ids) { return new Map(ids.map(each => [each, { review, approval: null }])); } },
    { async observeGate() { return 'passed'; } },
    { async loadAgentAvailability() { return []; }, async loadAssignedAgent() { return null; }, async loadRunningSessions() { return []; } },
    { async loadRepositoryId() { return repo; }, async loadHeadCommit() { return 'abc123'; } },
    { async loadOperationLog() { return []; } },
    { workflowOperations: { async latest() { return stopped; }, async latestByMission() { return [stopped]; } },
      reviewExecution: async () => settled } as ConstructorParameters<typeof BoardProjectionBuilder>[6],
  );
  const data = await createStatusBoardAdapter({ buildProjectionFn: async () => builder }).getMissionData('task-2830', '/nonexistent-task-2839');
  const result = statusResult({ slug: 'task-2830', missionData: data });
  const lines: string[] = [];
  renderStatus(result, line => lines.push(line));
  assert.match(lines.join('\n'), /acknowledge-and-resume.*MAX_ATTEMPTS.*px review task-2830/s);
  assert.doesNotMatch(lines.join('\n'), /px stop/);
  const json = JSON.parse(statusJson(result)).review;
  assert.equal(json?.recovery?.action, 'acknowledge-and-resume');
  assert.doesNotMatch(JSON.stringify(json), /px stop/);

  const attention = (await builder.build()).attentionQueue.find(item => item.missionId === id);
  assert.deepEqual(attention?.action, { kind: 'review:submit', display: 'px review task-2830', operatorOnly: true });
  assert.doesNotMatch(JSON.stringify(attention?.reason), /px stop/);

  const { showReviewStatus } = await import('../../../../src/adapters/review/review-commands.js');
  const reviewStatus: string[] = [];
  await showReviewStatus('task-2830', { log: line => reviewStatus.push(line), resolveWorktreeFn: () => '/nonexistent-task-2839',
    readReviewStateFn: async () => ({ round: 10, phase: 'reviewing', disposition: 'MAX_ATTEMPTS', metadata: { humanEscalationReason: 'MAX_ATTEMPTS' } }) as never,
    readReviewLiveness: async () => settled as never });
  assert.match(reviewStatus.join('\n'), /acknowledge-and-resume.*px review task-2830/s);
  assert.doesNotMatch(reviewStatus.join('\n'), /px stop/);
});

test('status offers review after a settled repair moves the candidate (PX-0068.02)', async () => {
  const id = missionId('px-0068.02');
  const repo = repositoryId('parallix');
  const reviewer = agentFamily('codex');
  const implementer = agentFamily('custom');
  const at = '2026-11-03T08:00:00.000Z';
  const findingId = reviewFindingId('repair-needed');
  const before = changeRevision('reviewed-revision');
  const after = changeRevision('repaired-revision');
  const review: Review = { rounds: [{
    number: 1, startedAt: at, reviewer, implementer, phase: 'pending-approval', disposition: 'CHANGES_MADE',
    subject: { change: { kind: 'local-branch', sourceBranch: `mission/${id}`, targetBranch: 'main' }, revision: before },
    decision: { kind: 'changes-requested', decidedAt: at, comment: 'Repair the finding',
      findings: [{ id: findingId, summary: 'Repair the finding', location: null }] },
    response: { kind: 'resolved', respondedAt: at, resultingRevision: after,
      resolutions: [{ findingId, kind: 'fixed', evidence: 'Committed repair' }] },
    reviewerRetryCount: 0, implementerRetryCount: 0,
    reviewerPolicy: { revision: before, mode: 'one-independent', requiredApprovals: 1, selected: [reviewer],
      independentAvailable: 1, unavailable: [], rerouted: [], fallbackReason: null },
  }], intervention: null, stageLaunches: [], reviewEvents: [] };
  assert.equal(reviewStatus(review), 'ready-for-next-round');
  const recorded = fixtureMission(id, { repositoryId: repo, status: 'review', review });
  const mission = { ...recorded, checkpoints: [{ ...recorded.checkpoints[0], nextActionText: `Run px active ${id}` }] };
  let head = String(after);
  const builder = new BoardProjectionBuilder(
    { async loadAllMissions() { return [mission]; }, async loadMission() { return mission; }, getSourceFacts: () => [] },
    { async loadReviews() { return new Map([[id, { review, approval: null }]]); } },
    { async observeGate() { return 'passed'; } },
    { async loadAgentAvailability() { return []; }, async loadAssignedAgent() { return implementer; }, async loadRunningSessions() { return []; } },
    { async loadRepositoryId() { return repo; }, async loadHeadCommit() { return after; } },
    { async loadOperationLog() { return []; } },
    { reviewExecution: async () => ({ workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false } }),
      reviewEntryBlock: current => reviewEntryBlock(current, { worktree: null, head: () => head, sameReviewedChange: (_from, candidate) => candidate === 'equivalent-candidate',
        routing: () => ({ eligibleFamilies: () => [reviewer], launcherStatus: () => ({ supported: true, detail: 'fixture' }),
          nominate: () => reviewer, runtimeMatrix: () => [] }), providerEnabled: () => false }) },
  );
  const card = await builder.buildMissionCard(id);
  assert.equal(card?.commands.find(command => command.command === 'active')?.enabled, false);
  assert.equal(card?.commands.find(command => command.command === 'review')?.enabled, true);
  const data = await createStatusBoardAdapter({ buildProjectionFn: async () => builder, loadMissionFn: async () => ({ mission, version: 1 }) })
    .getMissionData(id, '/fixture');
  const result = statusResult({ slug: id, missionData: data });
  const lines: string[] = [];
  renderStatus(result, line => lines.push(line));
  assert.deepEqual(lines.filter(line => line.includes(`px active ${id}`)), [`  Recorded checkpoint note: Run px active ${id}`]);
  const liveActions = lines.filter(line => /^\s*Next action:/.test(line));
  assert.equal(liveActions.length, 1);
  assert.match(liveActions[0], /Next action: .*px review px-0068\.02/);
  const json = JSON.parse(statusJson(result));
  assert.equal(json.latestCheckpoint.nextAction, `Run px active ${id}`);
  assert.equal(json.review.progress.nextAction, card?.reviewProgress?.nextAction);
  assert.equal((await builder.build()).attentionQueue.find(item => item.missionId === id)?.action?.kind, 'review:submit');
  const { showReviewStatus } = await import('../../../../src/adapters/review/review-commands.js');
  const reviewLines: string[] = [];
  await showReviewStatus(id, { log: line => reviewLines.push(line), resolveWorktreeFn: () => '/fixture',
    readReviewStateFn: async () => ({ round: 1, phase: 'pending-approval', disposition: 'CHANGES_MADE' }) as never,
    readReviewCard: () => builder.buildMissionCard(id) });
  assert.match(reviewLines.join('\n'), /px review px-0068\.02/);
  assert.doesNotMatch(reviewLines.join('\n'), /px active px-0068\.02/);
  head = 'equivalent-candidate';
  assert.equal((await builder.buildMissionCard(id))?.commands.find(command => command.command === 'review')?.enabled, true);
  head = 'unrelated-candidate';
  const drift = await builder.buildMissionCard(id);
  assert.equal(drift?.commands.find(command => command.command === 'review')?.enabled, false);
  assert.match(drift?.reviewProgress?.nextAction ?? '', /expected resolved candidate repaired-revision.*unrelated-candidate.*Restore/);
  const driftItem = (await builder.build()).attentionQueue.find(item => item.missionId === id);
  assert.equal(driftItem?.action, null);
  assert.deepEqual(driftItem?.reason, { kind: 'blocking', detail: drift?.reviewProgress?.nextAction });
});


test('CLI status and the Board offer bounded Resume review for an exhausted active fixing round (PX-0121)', async () => {
  const { projectMissionCard } = await import('../../../../src/application/projections/mission-board.js');
  const { projectReviewRecoveryCard } = await import('../../../../src/application/projections/workflow-board.js');
  const { showReviewStatus } = await import('../../../../src/adapters/review/review-commands.js');
  const { requestedChangesReview } = await import('../../../fixtures/mission-builders.js');
  const slug = 'px-0121';
  const mission = fixtureMission(slug, { status: 'active',
    review: requestedChangesReview(slug, { startedAt: '2026-12-01', decidedAt: '2026-12-02' }) });
  const projected = projectMissionCard(mission, {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
    reviewActions: { used: 46, limit: 40, limitHit: null },
  });
  const settled = { workflow: false, coordinator: false, execution: false, reviewer: false };
  for (const [execution, action] of [[false, 'acknowledge-and-resume'], [true, undefined], [null, 'refuse-unconfirmed']] as const) {
    const card = await projectReviewRecoveryCard(projected, async () => ({ workflow: null, liveness: { ...settled, execution } }));
    assert.equal(card.reviewRecovery?.action, action);
    assert.equal(card.commands.find(command => command.command === 'review')?.enabled, execution === false);
    assert.equal(card.commands.find(command => command.command === 'integrate')?.enabled, false);
    if (execution !== false) { continue; }
    const status: string[] = [];
    renderStatus(statusResult({ slug, missionData: { backlogStatus: 'active', reviewPhase: 'fixing', reviewRound: 1,
      reviewHistory: [], reviewRecovery: card.reviewRecovery } }), line => status.push(line));
    const reviewStatus: string[] = [];
    await showReviewStatus(slug, { resolveWorktreeFn: () => '/unused', readReviewStateFn: async () => null,
      readReviewCard: async () => card, log: line => reviewStatus.push(line) });
    const advice = /46 used, configured limit 40.*px review px-0121.*Board's Resume review.*bounded headroom/;
    assert.match(status.join('\n'), advice);
    assert.match(reviewStatus.join('\n'), advice);
  }
});
