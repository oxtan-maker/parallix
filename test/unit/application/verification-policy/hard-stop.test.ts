import { approvalRecoveryRequirement } from '../../../../src/application/approval-coverage.js';
import { projectReviewRecoveryCard } from '../../../../src/application/projections/workflow-board.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { humanReviewDue, verificationHardStop, verificationHardStopFacts } from '../../../../src/application/verification-policy/hard-stop.js';
import type { PolicySelection } from '../../../../src/application/ports/verification-policy.js';
import { attentionAction, attentionReason, buildBoardProjection, type BoardMetrics } from '../../../../src/application/projections/board.js';
import { reviewNextAction } from '../../../../src/application/projections/workflow-board.js';
import { projectMissionCard, type MissionCard, type MissionOperationalFacts } from '../../../../src/application/projections/mission-board.js';
import type { GateState } from '../../../../src/application/projections/gate-observation.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { ApprovalCoverage } from '../../../../src/domain/approval-coverage.js';
import type { CheckpointData } from '../../../../src/domain/checkpoint.js';
import { MISSION_STATUSES, missionId, type MissionStatus } from '../../../../src/domain/mission.js';
import { changeRevision, revokeApprovedDecision } from '../../../../src/domain/review.js';
import { REVIEW_PHASES, type ReviewPhase } from '../../../../src/domain/review-phase-policy.js';
import { approvedReview, fixtureMission } from '../../../fixtures/mission-builders.js';
import { repeatReview } from '../../../fixtures/repeat-review.js';

test('approval recovery distinguishes missing evidence, stale approval and retained verification (PX-0095.10)', () => {
  const unknown = { kind: 'unverifiable' as const, round: 4, approvedRevision: null, reason: 'Missing candidate' };
  const stale = { kind: 'stale' as const, round: 4, approvedRevision: changeRevision('approved'),
    landedRevision: changeRevision('candidate'), recorded: null };
  assert.deepEqual(approvalRecoveryRequirement(unknown, true), { kind: 'approval-evidence', round: 4, reason: 'Missing candidate' });
  assert.deepEqual(approvalRecoveryRequirement(stale, false), { kind: 'stale-approval', round: 4 });
  assert.equal(approvalRecoveryRequirement(stale, false, true), null, 'a completed repair admits automatic recovery');
  assert.deepEqual(approvalRecoveryRequirement(stale, true, true), { kind: 'retained-verification' });
});

function reviewFor(phase: ReviewPhase, approvedDecision: boolean): NonNullable<import('../../../../src/domain/mission.js').Mission['review']> {
  const fixture = repeatReview(), current = fixture.rounds.at(-1)!;
  const approved = { kind: 'approved' as const, revision: current.subject.revision,
    decidedAt: '2026-11-17T10:00:00Z', comment: null, source: { kind: 'local' as const } };
  return { ...fixture, rounds: [{ ...current, phase, response: null,
    decision: approvedDecision ? approved : null }] };
}

const withConfirmedAbsence = (card: MissionCard) => projectReviewRecoveryCard(card, async () => ({
  workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
}));

const selected = (action: NonNullable<PolicySelection['action']>): PolicySelection => ({ action, failure: null });

test('hard stops are the only non-policy outcomes; every other reviewed state follows the preview (TASK-2887.05)', async () => {
  const stop = (status: MissionStatus, reviewPhase: ReviewPhase | null,
    ownedAction = false, humanOnlyReason: string | null = null, humanIntervention = false) => verificationHardStop({
    status, reviewPhase, checkpointRepairPending: false, ownedAction, humanOnlyReason, humanIntervention,
  });
  const rows = [
    ['ordinary-active', stop('active', null), null],
    ['review-fixing', stop('review', 'fixing'), null],
    ['covered-integration', stop('integration', 'approved'), null],
    ['live-review', stop('review', 'reviewing', true), { kind: 'wait', reason: 'action-owned' }],
    ['operator-review-blocker', stop('review', 'pending-approval', false, 'operator'), { kind: 'human-handoff', reason: 'recorded-blocker' }],
    ['escalation', stop('active', null, false, null, true), { kind: 'human-handoff', reason: 'human-intervention' }],
    ['refined-not-verifying', stop('refined', null), { kind: 'wait', reason: 'not-verifying' }],
    ['done', stop('done', null), { kind: 'wait', reason: 'complete' }],
  ] as const;
  for (const [name, actual, expected] of rows) { assert.deepEqual(actual, expected, name); }

  const live = { operationId: 'op', phase: 'review', summary: 'working', agent: agentFamily('codex'),
    updatedAt: '2026-11-17T10:00:00Z', freshness: 'live' as const };
  type Coverage = 'none' | ApprovalCoverage['kind'];
  const coverage = (kind: Exclude<Coverage, 'none'>): ApprovalCoverage => kind === 'covers'
    ? { kind, round: 1, approvedRevision: changeRevision('a'.repeat(40)) }
    : kind === 'stale'
      ? { kind, round: 1, approvedRevision: changeRevision('a'.repeat(40)),
        landedRevision: changeRevision('b'.repeat(40)), recorded: null }
      : { kind, round: 1, approvedRevision: null, reason: 'unknown revision' };
  const card = (name: string, status: MissionStatus, phase: ReviewPhase | null, pending: boolean,
    check: GateState, approval: Coverage, facts: Partial<Pick<MissionOperationalFacts,
      'currentWork' | 'blockingReason' | 'blockerRequiresOperator' | 'policySelection'>> = {}) => {
    const review = phase || pending ? reviewFor(phase ?? 'reviewing', pending) : null;
    const aggregate = fixtureMission(`matrix-${name}`, { status, review });
    const subject = review?.rounds.at(-1)?.subject ?? null;
    return projectMissionCard(aggregate, {
      latestGate: check, currentWork: facts.currentWork ?? null, policySelection: facts.policySelection ?? null,
      blockingReason: facts.blockingReason ?? null,
      ...(facts.blockerRequiresOperator === undefined ? {} : { blockerRequiresOperator: facts.blockerRequiresOperator }),
      flags: [], approvalCoverage: approval === 'none' ? null : coverage(approval),
      reviewApproval: approval === 'none' || !subject ? null : { subject, approvedAt: '2026-11-17T10:00:00Z' },
    });
  };
  const outcome = (candidate: MissionCard) => {
    const reason = attentionReason(candidate), action = attentionAction(candidate, reason);
    if (candidate.reviewRecovery?.action === 'operator-decision') { return 'handoff:operator-decision'; }
    return reason.kind === 'none' ? 'wait'
      : reason.kind === 'human-review' && action === null ? 'handoff:human-review'
      : action ? `${action.kind === 'integrate:merge' || action.kind === 'manual' ? 'handoff' : 'action'}:${action.kind}` : 'unhandled';
  };
  const projectionRows: ReadonlyArray<{ name: string; status: MissionStatus; phase: ReviewPhase | null; pending: boolean;
    check: GateState; approval: Coverage; facts?: Parameters<typeof card>[6]; expected: string }> = [
    { name: 'ordinary-active', status: 'active', phase: null, pending: false, check: 'passed', approval: 'none', expected: 'action:active:execute' },
    { name: 'active-with-undecided-round', status: 'active', phase: 'reviewing', pending: false, check: 'passed', approval: 'none', facts: { policySelection: selected('agent') }, expected: 'action:review:submit' },
    { name: 'approved-but-repair-pending', status: 'active', phase: 'approved', pending: true, check: 'failed', approval: 'covers', facts: { policySelection: selected('repair-tests') }, expected: 'action:active:execute' },
    { name: 'review-awaiting-verdict', status: 'review', phase: 'reviewing', pending: false, check: 'passed', approval: 'none', facts: { policySelection: selected('agent') }, expected: 'action:review:submit' },
    { name: 'review-approved-awaits-human', status: 'review', phase: 'approved', pending: false, check: 'passed', approval: 'covers', facts: { policySelection: selected('human') }, expected: 'handoff:human-review' },
    { name: 'review-fixing', status: 'review', phase: 'fixing', pending: false, check: 'failed', approval: 'none', facts: { policySelection: selected('repair-agent') }, expected: 'action:active:execute' },
    { name: 'live-review', status: 'review', phase: 'reviewing', pending: false, check: 'running', approval: 'none', facts: { currentWork: live }, expected: 'wait' },
    { name: 'covered-integration', status: 'integration', phase: 'approved', pending: false, check: 'passed', approval: 'covers', facts: { policySelection: selected('merge') }, expected: 'handoff:integrate:merge' },
    { name: 'stale-approval-integration', status: 'integration', phase: 'approved', pending: false, check: 'stale', approval: 'stale', expected: 'handoff:operator-decision' },
    { name: 'unverifiable-approval-integration', status: 'integration', phase: 'approved', pending: false, check: 'unavailable', approval: 'unverifiable', expected: 'handoff:operator-decision' },
    { name: 'operator-review-blocker', status: 'review', phase: 'pending-approval', pending: false, check: 'not-run', approval: 'none',
      facts: { blockingReason: 'Operator decision required', blockerRequiresOperator: true, policySelection: selected('agent') }, expected: 'handoff:manual' },
  ];
  for (const row of projectionRows) {
    const candidate = card(row.name, row.status, row.phase, row.pending, row.check, row.approval, row.facts);
    const projected = row.approval === 'stale' || row.approval === 'unverifiable' ? await withConfirmedAbsence(candidate) : candidate;
    assert.equal(outcome(projected), row.expected, row.name);
  }

  const gateStates = { unconfigured: true, 'not-run': true, running: true, passed: true,
    failed: true, stale: true, unavailable: true } satisfies Record<GateState, true>;
  const approvalStates = { none: true, covers: true, stale: true, unverifiable: true } satisfies Record<Coverage, true>;
  const checks = Object.keys(gateStates) as GateState[];
  const approvals = Object.keys(approvalStates) as Coverage[];
  const phases = [null, ...REVIEW_PHASES] as const;
  let combinations = 0;
  for (const status of MISSION_STATUSES) for (const phase of phases) for (const pending of [false, true]) {
    if (pending && status !== 'active' && status !== 'review') { continue; }
    for (const check of checks) for (const approval of approvals) {
      const ownsVerification = status === 'active' || status === 'review' || status === 'integration';
      if (!ownsVerification && (phase !== null || pending || approval !== 'none')) { continue; }
      if (status === 'backlog' && check !== 'unconfigured' && check !== 'not-run') { continue; }
      if (status === 'done' && check !== 'passed') { continue; }
      combinations++;
      const candidate = card(`${combinations}`, status, phase, pending, check, approval, phase || pending ? { policySelection: selected(status === 'integration' ? 'merge' : 'agent') } : {});
      const projected = approval === 'stale' || approval === 'unverifiable' ? await withConfirmedAbsence(candidate) : candidate;
      assert.notEqual(outcome(projected), 'unhandled',
        `${status}/${phase ?? 'none'}/pending=${pending}/${check}/${approval}`);
    }
  }
  assert.equal(combinations, 710, 'the five-dimension reachable-state population stays explicit');
});

test('human review due follows the policy human selection and names only exact-current evidence as shortcut eligible (TASK-2887.05)', () => {
  assert.deepEqual(humanReviewDue({ agentReviewCurrent: true, testsCurrent: true }).reason, 'integrate-shortcut-eligible');
  assert.equal(humanReviewDue({ agentReviewCurrent: true, testsCurrent: false }).reason, 'agent-review-approved');
  for (const facts of [{}, { agentReviewCurrent: null, testsCurrent: null }, { agentReviewCurrent: false, testsCurrent: true }]) {
    const due = humanReviewDue(facts);
    assert.equal(due.reason, 'policy-selected', JSON.stringify(facts));
    assert.doesNotMatch(due.detail, /agent review/, 'no agent approval is claimed without recorded approval');
  }
  const mission = fixtureMission('task-human-selection', { status: 'review', review: approvedReview('task-human-selection') });
  const facts = { latestGate: 'passed' as const, reviewApproval: null, currentWork: null, blockingReason: null, flags: [] };
  for (const action of ['agent', 'tests', 'merge', 'repair-tests'] as const) {
    assert.equal(projectMissionCard(mission, { ...facts, policySelection: selected(action) }).humanReviewDue, null, action);
  }
  assert.equal(projectMissionCard(mission, { ...facts, policySelection: { action: null, failure: { kind: 'artifact-missing', message: 'verification policy artifact is missing' } } }).humanReviewDue, null);
  assert.equal(projectMissionCard(mission, facts).humanReviewDue, null, 'without a preview nothing but the policy can name a human turn');
  assert.equal(projectMissionCard(mission, { ...facts, policySelection: selected('human') }).humanReviewDue?.reason, 'policy-selected');
  assert.equal(projectMissionCard(mission, { ...facts, latestGate: 'not-run', approvalCoverage: coverageCovers(), policySelection: selected('human') }).humanReviewDue?.reason, 'agent-review-approved');
  assert.equal(projectMissionCard(mission, { ...facts, approvalCoverage: coverageCovers(), policySelection: selected('human') }).humanReviewDue?.reason, 'integrate-shortcut-eligible');
  // Integration admission does not decide how the policy's human choice is shown.
  assert.equal(projectMissionCard(mission, { ...facts, latestGate: 'unconfigured', policySelection: selected('human') }).humanReviewDue?.reason, 'policy-selected');
  // Hard stops outrank the policy's human selection: owned running work and human intervention show no human turn.
  assert.equal(projectMissionCard(mission, { ...facts, ownedAction: true, policySelection: selected('human') }).humanReviewDue, null, 'owned running work');
  const intervened = fixtureMission('task-human-intervention', { status: 'review', review: { ...approvedReview('task-human-intervention'),
    intervention: { requestedAt: '2026-11-19T10:00:00Z', requestedBy: 'reviewer', reason: 'needs a human' } } });
  assert.equal(projectMissionCard(intervened, { ...facts, policySelection: selected('human') }).humanReviewDue, null, 'human intervention');
});

function coverageCovers(): ApprovalCoverage { return { kind: 'covers', round: 1, approvedRevision: changeRevision('a'.repeat(40)) }; }

test('no selection shows the policy failure reason, keeps the attention item and starts nothing (TASK-2887.05)', () => {
  const failure = { kind: 'artifact-missing' as const, message: 'verification policy artifact is missing' };
  const mission = fixtureMission('task-no-selection', { status: 'review', review: reviewFor('reviewing', false) });
  const candidate = projectMissionCard(mission, { latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null,
    flags: [], policySelection: { action: null, failure } });
  const reason = attentionReason(candidate);
  assert.equal(reason.kind, 'review-lane');
  assert.match((reason as { detail: string }).detail, /artifact-missing: verification policy artifact is missing/);
  assert.equal(attentionAction(candidate, reason), null, 'a policy failure offers no action that can start work');
  const projection = buildBoardProjection(candidate.repositoryId, [candidate], [], [], {} as BoardMetrics, []);
  assert.deepEqual(projection.attentionQueue.map(item => item.missionId), [candidate.id], 'a reviewed Mission with no answer stays in the queue');
  assert.equal(projection.attentionQueue[0]?.action, null);
  assert.match(reviewNextAction(candidate) ?? '', /artifact-missing: verification policy artifact is missing/);
  // An approved Mission with current passing tests keeps the typed failure too.
  const approved = projectMissionCard(fixtureMission('task-no-selection-approved', { status: 'review', review: approvedReview('task-no-selection-approved') }),
    { latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [], policySelection: { action: null, failure } });
  assert.equal(buildBoardProjection(approved.repositoryId, [approved], [], [], {} as BoardMetrics, []).attentionQueue.length, 1);
  assert.match(attentionReason(approved).kind === 'none' ? '' : (attentionReason(approved) as { detail: string }).detail, /artifact-missing/);
  // A failed gate cannot mask the policy's typed failure.
  const failedGate = projectMissionCard(fixtureMission('task-no-selection-gate', { status: 'review', review: approvedReview('task-no-selection-gate') }),
    { latestGate: 'failed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [], policySelection: { action: null, failure } });
  assert.match(attentionReason(failedGate).kind === 'none' ? '' : (attentionReason(failedGate) as { detail: string }).detail, /artifact-missing/);
  assert.match(reviewNextAction(failedGate) ?? '', /artifact-missing/);
});

test('hard stops outrank repair history and read only recorded facts (TASK-2887.05)', () => {
  const slug = 'task-covered-repair';
  const occurrence = { openedMissionRevision: 1, worktree: '/fixture', failureRevision: 'old', failureEvidenceId: 'failure' };
  const target: CheckpointData = { missionId: missionId(slug), name: 'CP-1', nextActionText: 'repair',
    goalCheck: [{ criterion: 'feature', evidence: 'feature.ts' }], repair: { incidentId: 'old', command: 'verify',
      authorizedGates: [], authorizedCriteria: [], attempt: 1, verified: false, evidenceRecorded: true, occurrence } };
  const historical: CheckpointData = { ...target, name: 'CP-legacy',
    repair: { ...target.repair!, incidentId: 'legacy', command: 'review-preparation', occurrence: undefined } };
  const legacyMission = fixtureMission('task-legacy-workflow-repair', { status: 'integration', checkpoints: [historical] });
  assert.equal(verificationHardStop({ mission: legacyMission }), null);
  const legacyCard = projectMissionCard(legacyMission, { latestGate: 'passed', reviewApproval: null,
    currentWork: null, blockingReason: null, flags: [], policySelection: selected('merge') });
  assert.equal('pendingRepair' in legacyCard.verificationFacts, false, 'legacy repair storage is not a verification fact');
  assert.equal(attentionAction(legacyCard, attentionReason(legacyCard))?.kind, 'integrate:merge');

  const preparation = fixtureMission('task-preparation-gate-repair', { status: 'review', review: reviewFor('reviewing', false),
    reviewPreparationPending: true, checkpoints: [{ ...target, missionId: missionId('task-preparation-gate-repair') }] });
  assert.equal(verificationHardStopFacts({ mission: preparation }).checkpointRepairPending, true);
  assert.equal(verificationHardStop({ mission: preparation }), null, 'recorded repair is chosen by the policy, not by this check');
  const preparationCard = projectMissionCard(preparation, { latestGate: 'failed', reviewApproval: null,
    currentWork: null, blockingReason: null, flags: [], policySelection: selected('repair-tests') });
  assert.equal(attentionAction(preparationCard, attentionReason(preparationCard))?.kind, 'review:submit',
    'review preparation owns retained gate recovery when active execution is ineligible');

  const blocked = { ...historical, name: 'CP-blocked', repair: { ...historical.repair!, blocker: {
    command: 'review-preparation', diagnostic: 'operator contract conflict', authorityReason: 'operator decision required',
    proposedCorrection: 'choose the contract',
  } } } satisfies CheckpointData;
  assert.deepEqual(verificationHardStop({ mission: fixtureMission('task-blocked-repair', {
    status: 'integration', checkpoints: [historical, blocked],
  }) }), { kind: 'human-handoff', reason: 'recorded-blocker' }, 'any recorded blocker outranks repair history');
  const escalated = fixtureMission('task-escalated', { status: 'review', review: { ...repeatReview(), intervention: { requestedAt: '2026-11-19T10:00:00Z', requestedBy: 'reviewer', reason: 'needs a human' } } });
  assert.deepEqual(verificationHardStop({ mission: escalated }), { kind: 'human-handoff', reason: 'human-intervention' });
});
