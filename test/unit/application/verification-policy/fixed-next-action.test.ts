import { approvalRecoveryRequirement } from '../../../../src/application/approval-coverage.js';
import { projectReviewRecoveryCard } from '../../../../src/application/projections/workflow-board.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fixedVerificationNextAction, humanReviewDue } from '../../../../src/application/verification-policy/fixed-next-action.js';
import { attentionAction, attentionReason } from '../../../../src/application/projections/board.js';
import { projectMissionCard, type MissionCard, type MissionOperationalFacts } from '../../../../src/application/projections/mission-board.js';
import type { GateState } from '../../../../src/application/projections/gate-observation.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { ApprovalCoverage } from '../../../../src/domain/approval-coverage.js';
import type { CheckpointData } from '../../../../src/domain/checkpoint.js';
import { MISSION_STATUSES, missionId, type Mission, type MissionStatus } from '../../../../src/domain/mission.js';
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

function reviewFor(phase: ReviewPhase, approvedDecision: boolean): NonNullable<Mission['review']> {
  const fixture = repeatReview(), current = fixture.rounds.at(-1)!;
  const approved = { kind: 'approved' as const, revision: current.subject.revision,
    decidedAt: '2026-11-17T10:00:00Z', comment: null, source: { kind: 'local' as const } };
  return { ...fixture, rounds: [{ ...current, phase, response: null,
    decision: approvedDecision ? approved : null }] };
}

const withConfirmedAbsence = (card: MissionCard) => projectReviewRecoveryCard(card, async () => ({
  workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
}));

test('fixed next-action owner resolves every reachable state to action, wait, or typed handoff (TASK-2859.12)', async () => {
  const decide = (status: MissionStatus, reviewPhase: ReviewPhase | null,
    ownedAction = false, humanOnlyReason: string | null = null) => fixedVerificationNextAction({
    status, reviewPhase, checkpointRepairPending: false, ownedAction, humanOnlyReason, humanIntervention: false,
  });
  const rows = [
    ['ordinary-active', decide('active', null).kind, 'agent-review'],
    ['active-with-undecided-round', decide('active', 'reviewing').kind, 'agent-review'],
    ['active-approved-still-needs-current-facts', decide('active', 'approved').kind, 'agent-review'],
    ['withdrawn-approval-needs-review', decide('review', 'reviewing').kind, 'agent-review'],
    ['review-awaiting-verdict', decide('review', 'reviewing').kind, 'agent-review'],
    ['review-fixing', decide('review', 'fixing').kind, 'repair'],
    ['live-review', decide('review', 'reviewing', true).kind, 'wait'],
    ['covered-integration', decide('integration', 'approved').kind, 'integration-handoff'],
    ['pending-approval-needs-agent-rereview', decide('review', 'pending-approval').kind, 'agent-review'],
    ['review-approved-reaches-human-handoff', decide('review', 'approved').kind, 'human-review'],
    ['operator-review-blocker', decide('review', 'pending-approval', false, 'operator').kind, 'human-handoff'],
  ] as const;
  for (const [name, actual, expected] of rows) { assert.equal(actual, expected, name); }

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
      'currentWork' | 'blockingReason' | 'blockerRequiresOperator'>> = {}) => {
    const review = phase || pending ? reviewFor(phase ?? 'reviewing', pending) : null;
    const aggregate = fixtureMission(`matrix-${name}`, { status, review });
    const subject = review?.rounds.at(-1)?.subject ?? null;
    return projectMissionCard(aggregate, {
      latestGate: check, currentWork: facts.currentWork ?? null,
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
    { name: 'active-with-undecided-round', status: 'active', phase: 'reviewing', pending: false, check: 'passed', approval: 'none', expected: 'action:active:execute' },
    { name: 'approved-but-repair-pending', status: 'active', phase: 'approved', pending: true, check: 'failed', approval: 'covers', expected: 'action:active:execute' },
    { name: 'review-awaiting-verdict', status: 'review', phase: 'reviewing', pending: false, check: 'passed', approval: 'none', expected: 'action:review:submit' },
    { name: 'review-approved-awaits-human', status: 'review', phase: 'approved', pending: false, check: 'passed', approval: 'covers', expected: 'handoff:human-review' },
    { name: 'review-fixing', status: 'review', phase: 'fixing', pending: false, check: 'failed', approval: 'none', expected: 'action:active:execute' },
    { name: 'live-review', status: 'review', phase: 'reviewing', pending: false, check: 'running', approval: 'none', facts: { currentWork: live }, expected: 'wait' },
    { name: 'covered-integration', status: 'integration', phase: 'approved', pending: false, check: 'passed', approval: 'covers', expected: 'handoff:integrate:merge' },
    { name: 'stale-approval-integration', status: 'integration', phase: 'approved', pending: false, check: 'stale', approval: 'stale', expected: 'handoff:operator-decision' },
    { name: 'unverifiable-approval-integration', status: 'integration', phase: 'approved', pending: false, check: 'unavailable', approval: 'unverifiable', expected: 'handoff:operator-decision' },
    { name: 'operator-review-blocker', status: 'review', phase: 'pending-approval', pending: false, check: 'not-run', approval: 'none',
      facts: { blockingReason: 'Operator decision required', blockerRequiresOperator: true }, expected: 'handoff:manual' },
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
      const candidate = card(`${combinations}`, status, phase, pending, check, approval);
      const projected = approval === 'stale' || approval === 'unverifiable' ? await withConfirmedAbsence(candidate) : candidate;
      assert.notEqual(outcome(projected), 'unhandled',
        `${status}/${phase ?? 'none'}/pending=${pending}/${check}/${approval}`);
    }
  }
  assert.equal(combinations, 710, 'the five-dimension reachable-state population stays explicit');
});

test('a policy selection or known-missing tests in the landing lane reach the tests action; unknown evidence never does (TASK-2859.14, TASK-2859.17)', () => {
  const decide = (status: MissionStatus, reviewPhase: ReviewPhase | null, extra: Partial<Parameters<typeof fixedVerificationNextAction>[0]> = {}) =>
    fixedVerificationNextAction({ status, reviewPhase, checkpointRepairPending: false, ownedAction: false,
      humanOnlyReason: null, humanIntervention: false, ...extra } as Parameters<typeof fixedVerificationNextAction>[0]);
  for (const status of MISSION_STATUSES) for (const reviewPhase of [null, ...REVIEW_PHASES]) {
    for (const policySelection of [undefined, null] as const) for (const testsCurrent of [undefined, null, true] as const) {
      assert.notEqual(decide(status, reviewPhase, { policySelection, testsConfigured: true, testsCurrent }).kind, 'tests',
        `${status}/${reviewPhase ?? 'none'}/selection=${policySelection}/current=${testsCurrent}`);
    }
  }
  // The fixed sequence (decisions 5 and 7): only an approved candidate in the landing lane, with tests positively
  // known to be configured and not current, owes the tests action. Unknown, unconfigured and current stay a handoff.
  const handoff = { kind: 'integration-handoff', reason: 'fixed-sequence-complete' };
  for (const facts of [{}, { testsConfigured: null, testsCurrent: false }, { testsConfigured: false, testsCurrent: false },
    { testsConfigured: true, testsCurrent: null }, { testsConfigured: true, testsCurrent: true }] as const) {
    assert.deepEqual(decide('integration', 'approved', facts), handoff, JSON.stringify(facts));
  }
  assert.deepEqual(decide('integration', 'approved', { testsConfigured: true, testsCurrent: false }),
    { kind: 'tests', reason: 'tests-not-current' });
  assert.deepEqual(decide('integration', 'approved', { agentReviewCurrent: false, testsConfigured: true, testsCurrent: true }),
    { kind: 'agent-review', reason: 'review-unfinished' }, 'a changed revision invalidates the earlier agent review');
  // TASK-2872.02 SC2: an approved review still in the review lane owes the same run before the human turn,
  // because landing admits only a current recorded pass; unknown evidence stays a human handoff.
  assert.deepEqual(decide('review', 'approved', { testsConfigured: true, testsCurrent: false }),
    { kind: 'tests', reason: 'tests-not-current' });
  for (const facts of [{}, { testsConfigured: null, testsCurrent: false }, { testsConfigured: false, testsCurrent: false },
    { testsConfigured: true, testsCurrent: null }, { testsConfigured: true, testsCurrent: true }] as const) {
    assert.deepEqual(decide('review', 'approved', facts), { kind: 'human-review', reason: 'agent-review-approved' }, JSON.stringify(facts));
  }
  assert.deepEqual(decide('integration', 'approved', { testsConfigured: true, testsCurrent: false, ownedAction: true }),
    { kind: 'wait', reason: 'action-owned' });
  const selected = { policySelection: 'tests' as const };
  const rows = [
    ['review-undecided', decide('review', 'reviewing', selected), { kind: 'tests', reason: 'policy-selected' }],
    ['review-approved-before-human', decide('review', 'approved', selected), { kind: 'tests', reason: 'policy-selected' }],
    ['active-without-review', decide('active', null, selected), { kind: 'tests', reason: 'policy-selected' }],
    ['fixing-repairs-first', decide('review', 'fixing', selected), { kind: 'repair', reason: 'findings-pending' }],
    ['unchanged-repair-current-checks', decide('active', 'approved', { agentReviewCurrent: true, testsCurrent: true }), { kind: 'human-review', reason: 'integrate-shortcut-eligible' }],
    ['changed-repair-reviews-first', decide('active', 'approved', { agentReviewCurrent: false, testsCurrent: true }), { kind: 'agent-review', reason: 'review-unfinished' }],
    ['integration-lane-after-agent-approval-still-owes-selected-tests (PX-0074.01)', decide('integration', 'approved', selected), { kind: 'tests', reason: 'policy-selected' }],
    ['integration-lane-never-tests-while-fixing', decide('integration', 'fixing', selected), { kind: 'integration-handoff', reason: 'fixed-sequence-complete' }],
    ['owned-action-waits', decide('review', 'reviewing', { ...selected, ownedAction: true }), { kind: 'wait', reason: 'action-owned' }],
    ['blocker-hands-off', decide('review', 'reviewing', { ...selected, humanOnlyReason: 'operator' }), { kind: 'human-handoff', reason: 'recorded-blocker' }],
    ['escalation-hands-off', decide('active', null, { ...selected, humanIntervention: true }), { kind: 'human-handoff', reason: 'human-intervention' }],
    ['refined-not-verifying', decide('refined', null, selected), { kind: 'wait', reason: 'not-verifying' }],
  ] as const;
  for (const [name, actual, expected] of rows) { assert.deepEqual(actual, expected, name); }
  const mission = fixtureMission('task-selected-tests', { status: 'review', review: reviewFor('reviewing', false) });
  assert.deepEqual(fixedVerificationNextAction({ mission, policySelection: 'tests' }), { kind: 'tests', reason: 'policy-selected' });
  assert.deepEqual(fixedVerificationNextAction({ mission }), { kind: 'agent-review', reason: 'review-unfinished' });
});

test('fixed owner names only exact-current agent and tests evidence as integrate-shortcut eligible (TASK-2859.16)', () => {
  const mission = fixtureMission('task-integrate-shortcut', { status: 'review', review: approvedReview('task-integrate-shortcut') });
  assert.deepEqual(fixedVerificationNextAction({ mission, agentReviewCurrent: true, testsCurrent: true }),
    { kind: 'human-review', reason: 'integrate-shortcut-eligible' });
  for (const facts of [
    {}, { agentReviewCurrent: null, testsCurrent: null }, { agentReviewCurrent: true, testsCurrent: false },
  ]) {
    assert.deepEqual(fixedVerificationNextAction({ mission, ...facts }),
      { kind: 'human-review', reason: 'agent-review-approved' }, JSON.stringify(facts));
  }
  assert.deepEqual(fixedVerificationNextAction({ mission, agentReviewCurrent: false, testsCurrent: true }),
    { kind: 'agent-review', reason: 'review-unfinished' }, 'a stale approval cannot hand the reviewed candidate to a human');
  assert.deepEqual(fixedVerificationNextAction({ mission: { ...mission, status: 'integration', closedAt: null },
    agentReviewCurrent: true, testsCurrent: true }), { kind: 'integration-handoff', reason: 'fixed-sequence-complete' });
});

test('fixed owner limits historical repair debt to the lifecycle stage that can resume it (TASK-2859.12)', () => {
  const slug = 'task-covered-repair';
  const occurrence = { openedMissionRevision: 1, worktree: '/fixture', failureRevision: 'old', failureEvidenceId: 'failure' };
  const target: CheckpointData = { missionId: missionId(slug), name: 'CP-1', nextActionText: 'repair',
    goalCheck: [{ criterion: 'feature', evidence: 'feature.ts' }], repair: { incidentId: 'old', command: 'verify',
      authorizedGates: [], authorizedCriteria: [], attempt: 1, verified: false, evidenceRecorded: true, occurrence } };
  const source: CheckpointData = { ...target, name: 'CP-2',
    recording: { recordedAt: '2026-09-20T11:00:00Z', recordedRound: null, missionRevision: 2 },
    repair: { ...target.repair!, incidentId: 'new', verified: true,
      exactSuccessCoverage: { producer: 'harness-exact-check', missionId: missionId(slug), worktree: '/fixture', command: 'verify',
        authorizedGates: [], authorizedCriteria: [], executionRevision: 'candidate', executionMissionRevision: 2,
        checkpointEvidenceRevision: 2, verifiedMissionRevision: 3,
        execution: { id: 'receipt', producer: 'rebound-exact-verifier', exitCode: 0,
          startedAt: '2026-09-20T11:00:00Z', completedAt: '2026-09-20T11:01:00Z' },
        verifiedOccurrence: { ...occurrence, checkpoint: 'CP-2', incidentId: 'new', attempt: 1 },
        coveredOccurrences: [{ ...occurrence, checkpoint: 'CP-1', incidentId: 'old', attempt: 1 }] } } };
  const mission = fixtureMission(slug, { status: 'integration', checkpoints: [target, source] });
  assert.deepEqual(fixedVerificationNextAction({ mission }),
    { kind: 'integration-handoff', reason: 'fixed-sequence-complete' });

  const historical: CheckpointData = { ...target, name: 'CP-legacy',
    repair: { ...target.repair!, incidentId: 'legacy', command: 'review-preparation', occurrence: undefined } };
  const legacyMission = fixtureMission('task-legacy-workflow-repair', { status: 'integration', checkpoints: [historical] });
  assert.deepEqual(fixedVerificationNextAction({ mission: legacyMission }),
    { kind: 'integration-handoff', reason: 'fixed-sequence-complete' });
  const legacyCard = projectMissionCard(legacyMission, { latestGate: 'passed', reviewApproval: null,
    currentWork: null, blockingReason: null, flags: [] });
  assert.equal('pendingRepair' in legacyCard.verificationFacts, false, 'legacy repair storage is not a next-action verification fact');
  assert.equal(attentionAction(legacyCard, attentionReason(legacyCard))?.kind, 'integrate:merge');

  const reviewed = fixtureMission('task-reviewed-gate-repair', {
    status: 'review', review: approvedReview('task-reviewed-gate-repair'),
    checkpoints: [{ ...target, missionId: missionId('task-reviewed-gate-repair') }],
  });
  assert.deepEqual(fixedVerificationNextAction({ mission: reviewed }),
    { kind: 'human-review', reason: 'agent-review-approved' }, 'historical gate debt cannot override approved review');
  const integrating = fixtureMission('task-reviewed-gate-repair', {
    status: 'integration', review: reviewed.review, checkpoints: reviewed.checkpoints,
  });
  assert.deepEqual(fixedVerificationNextAction({ mission: integrating }),
    { kind: 'integration-handoff', reason: 'fixed-sequence-complete' }, 'historical gate debt cannot override integration');

  const preparation = fixtureMission('task-preparation-gate-repair', { status: 'review', review: reviewFor('reviewing', false),
    reviewPreparationPending: true, checkpoints: [{ ...target, missionId: missionId('task-preparation-gate-repair') }] });
  assert.deepEqual(fixedVerificationNextAction({ mission: preparation }), { kind: 'repair', reason: 'checkpoint-repair-pending' },
    'recorded checkpoint recovery remains with its repair owner without becoming a verification pass');
  const preparationCard = projectMissionCard(preparation, { latestGate: 'failed', reviewApproval: null,
    currentWork: null, blockingReason: null, flags: [] });
  assert.equal(attentionAction(preparationCard, attentionReason(preparationCard))?.kind, 'review:submit',
    'review preparation owns retained gate recovery when active execution is ineligible');

  const approved = reviewFor('approved', true);
  const withdrawn = revokeApprovedDecision(approved, approved.rounds.at(-1)!.number, {
    revokedAt: '2026-09-20T11:00:00Z', revokedBy: 'workflow', reason: 'gate repair changed the revision',
    cause: { kind: 'integration-gate-failure', gate: 'unit' },
  });
  assert.deepEqual(fixedVerificationNextAction({ mission: fixtureMission('task-rereview-with-history', {
    status: 'review', review: withdrawn, checkpoints: [historical],
  }) }), { kind: 'agent-review', reason: 'review-unfinished' }, 'workflow repair history cannot skip required re-review');

  const blocked = { ...historical, name: 'CP-blocked', repair: { ...historical.repair!, blocker: {
    command: 'review-preparation', diagnostic: 'operator contract conflict', authorityReason: 'operator decision required',
    proposedCorrection: 'choose the contract',
  } } } satisfies CheckpointData;
  assert.deepEqual(fixedVerificationNextAction({ mission: fixtureMission('task-blocked-repair', {
    status: 'integration', checkpoints: [historical, blocked],
  }) }), { kind: 'human-handoff', reason: 'recorded-blocker' }, 'any recorded blocker outranks repair history');
});

// The next-action owner's answer for each lane a passing order passes through (PX-0074.02). The six orders
// themselves are driven through persisted transitions in the review-loop contract suite; this suite owns only the
// pure decision: given a recorded lane, round phase and the exact-current facts, which single action follows, and
// which of them projects a human-review wait.
test('each lane a passing order passes through yields one next action, and only a human turn is an explicit wait (PX-0074.02)', () => {
  const slug = 'task-passing-orders';
  type Step = readonly [lane: string, mission: Mission, facts: Partial<Parameters<typeof fixedVerificationNextAction>[0]>, expected: string];
  const reviewing = fixtureMission(slug, { status: 'review', review: reviewFor('reviewing', false) });
  const agentApproved = fixtureMission(slug, { status: 'review', review: approvedReview(slug) });
  const repairing = { ...agentApproved, status: 'active' as const, closedAt: null };
  const landing = { ...agentApproved, status: 'integration' as const, closedAt: null };
  const selected = { policySelection: 'tests' as const };
  const testsOwed = { testsConfigured: true, testsCurrent: false };
  const lanes: readonly Step[] = [
    ['review/reviewing', reviewing, {}, 'agent-review'],
    ['review/reviewing tests selected', reviewing, selected, 'tests:policy-selected'],
    ['review/approved', agentApproved, {}, 'human-review:agent-review-approved'],
    ['review/approved tests selected', agentApproved, selected, 'tests:policy-selected'],
    ['review/approved tests passed', agentApproved, { agentReviewCurrent: true, testsCurrent: true }, 'human-review:integrate-shortcut-eligible'],
    ['active/approved unchanged repair tests passed', repairing, { agentReviewCurrent: true, testsCurrent: true }, 'human-review:integrate-shortcut-eligible'],
    ['active/approved changed repair tests passed', repairing, { agentReviewCurrent: false, testsCurrent: true }, 'agent-review'],
    ['integration/approved', landing, {}, 'integration-handoff'],
    ['integration/approved tests owed', landing, testsOwed, 'tests:tests-not-current'],
    ['integration/approved tests passed', landing, { testsConfigured: true, testsCurrent: true }, 'integration-handoff'],
  ];
  const label = (action: ReturnType<typeof fixedVerificationNextAction>) => `${action.kind}${action.kind === 'agent-review' ? '' : `:${action.reason}`}`.replace(/^(agent-review|integration-handoff):.*/, '$1');
  for (const [lane, mission, facts, expected] of lanes) {
    const action = fixedVerificationNextAction({ mission, ...facts });
    assert.equal(label(action), expected, `${lane}`);
    // Only the human turn projects a due review; every other next action is automatic work or a plain wait.
    assert.equal(humanReviewDue(action) !== null, action.kind === 'human-review', `${lane}: human-review-due projection`);
  }
  // After the human verdict the round decision stands: no agent review is owed again on the same change, whatever the evidence says.
  for (const testsConfigured of [undefined, null, true, false] as const) for (const testsCurrent of [undefined, null, true, false] as const) {
    for (const agentReviewCurrent of [undefined, null, true, false] as const) {
      assert.equal(fixedVerificationNextAction({ mission: landing, testsConfigured, testsCurrent, agentReviewCurrent }).kind === 'agent-review', agentReviewCurrent === false,
        `integration/approved ${testsConfigured}/${testsCurrent}/${agentReviewCurrent}`);
    }
  }
  // The wait is explicit and idle: a human turn names its reason and an owned or escalated state dispatches nothing automatic.
  assert.deepEqual(humanReviewDue(fixedVerificationNextAction({ mission: agentApproved })),
    { reason: 'agent-review-approved', detail: 'Human review is due because agent review approved the current change.' });
  const escalated = fixtureMission(slug, { status: 'review', review: { ...repeatReview(), intervention: { requestedAt: '2026-11-19T10:00:00Z', requestedBy: 'reviewer', reason: 'needs a human' } } });
  assert.deepEqual(fixedVerificationNextAction({ mission: escalated }), { kind: 'human-handoff', reason: 'human-intervention' });
  assert.equal(humanReviewDue(fixedVerificationNextAction({ mission: escalated })), null, 'an escalation is a handoff, not a human-review-due turn');
});
