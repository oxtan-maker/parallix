import { missionVersion } from '../../../src/application/domain-ports.js';
import { fixtureMission as completeMissionFixture } from '../../fixtures/mission-builders.js';
import { forgejoApiFixture, forgejoAsyncApiFixture } from '../../fixtures/forgejo-api.js';
// review approval revocation contract.
// Related scenarios share imports; each contract keeps its own hooks and mutable fixtures.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { RevokeReviewDecisionUseCase } from '../../../src/application/revoke-review-decision-use-case.js';
import { getLatestReviewForPr } from '../../../src/adapters/forgejo/forgejo.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { missionId, missionLabels, type Mission } from '../../../src/domain/mission.js';
import { decideMission } from '../../../src/domain/mission-workflow.js';
import { repositoryId } from '../../../src/domain/repository.js';
import {
  applyReviewerCommand,
  changeRevision,
  ConfiguredReviewerEligibility,
  currentReviewRound,
  currentRevisionApprovals,
  openRepairFromReview,
  recordReviewerResult,
  reviewFindingId,
  startReview,
  reviewStatus,
  type Review,
} from '../../../src/domain/review.js';
import fs from 'node:fs';
import path from 'node:path';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import {
  missionApprovalCoverage,
  recordBranchMove,
  staleApprovalRecovery,
  type ChangeIdentityPort,
} from '../../../src/application/approval-coverage.js';
import { BoardProjectionBuilder, type ReviewProjectionFact } from '../../../src/application/projections/board-readers.js';
import { type StatusResult } from '../../../src/application/status-command-use-case.js';
import { createStatusBoardAdapter } from '../../../src/adapters/cli/commands/status-adapter.js';
import { showReviewStatus } from '../../../src/adapters/review/review-commands.js';
import type { WorkflowOperation } from '../../../src/domain/workflow-operation.js';
import { renderStatus, statusJson } from '../../../src/interfaces/cli/status.js';
import {
  assessApprovalCoverage,
  recordApprovalSuperseded,
  staleApprovalSentence,
} from '../../../src/domain/approval-coverage.js';
import { type MissionTransitionStore } from '../../../src/application/domain-ports.js';

// Regression provenance: TASK-2543.
describe("revoke review", { concurrency: false }, () => {
  const id = missionId('task-2543');
  const review = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: 'mission/task-2543', targetBranch: 'main' }, revision: changeRevision('abc') },
    agentFamily('custom'), agentFamily('codex'), '2026-01-01T00:00:00Z',
    ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('custom')], strategy: 'random' }),
  ), { type: 'approve', revision: changeRevision('abc'), decidedAt: '2026-01-01T00:01:00Z', comment: null, source: { kind: 'local' } });
  const mission: Mission = { id, repositoryId: repositoryId('repo'), title: 'revoke', labels: missionLabels([]), assignee: null, checkpoints: [], review, netEngineeringLines: null, status: 'integration', closedAt: null };

  test('human change request retains authority after early review entry (TASK-2822)', async () => {
    const { inMemoryTransitionStore } = await import('../../fixtures/mission-builders.js');
    const preparing = decideMission(mission, { type: 'begin-review-preparation' });
    assert.equal(preparing.status, 'review');
    assert.equal(preparing.review, review);
    const store = inMemoryTransitionStore(preparing);
    const result = await new RevokeReviewDecisionUseCase(store, new MissionLifecycleService(store)).execute({
      slug: String(id), round: 1, reason: 'Human requests the behavior change', operator: 'human', occurredAt: '2026-10-26T10:00:00Z',
    });
    assert.equal(result.status, 'completed', result.error?.message ?? '');
    assert.equal(store.mission().review!.rounds.length, 2);
    assert.equal(store.mission().review!.rounds[0]!.subject.revision, 'abc');
    assert.equal(store.mission().review!.rounds[0]!.decision?.kind, 'approved');
    assert.equal(store.mission().review!.rounds[1]!.decision, null);
  });

  test('refused revocation does not read or mutate its store', async () => {
    let reads = 0;
    const useCase = new RevokeReviewDecisionUseCase({
      async load() { reads++; throw new Error('must not load'); },
      async save() { throw new Error('must not save'); },
    }, { transition: async () => { throw new Error('Unexpected lifecycle transition'); } });
    const result = await useCase.execute({
      slug: 'task-2543', round: 1, reason: '', operator: 'operator',
      occurredAt: '2026-09-25T00:00:00Z', expectedVersion: 1,
    });
    assert.equal(result.status, 'failed');
    assert.equal(reads, 0);
  });

  test('an active mission without approval leaves its store, lifecycle, and provider untouched', async () => {
    let transitions = 0;
    let providerCalls = 0;
    const activeMission = { ...mission, status: 'active' as const, review: null };
    const store = { async load() { return { kind: 'found' as const, mission: activeMission, version: missionVersion(1) }; }, async save() { throw new Error('Unexpected save'); } };
    const lifecycle = { async transition() { transitions++; throw new Error('must not transition'); } };
    const useCase = new RevokeReviewDecisionUseCase(store, lifecycle, {
      async dismissApproval() { providerCalls++; },
    });
    const result = await useCase.execute({ slug: 'task-2543', round: 1, reason: 'unfounded', operator: 'operator', occurredAt: '2026-01-01T00:02:00Z', expectedVersion: 1 });
    assert.equal(result.status, 'failed');
    assert.equal(transitions, 0);
    assert.equal(providerCalls, 0);
    assert.equal(activeMission.status, 'active');
    assert.equal(activeMission.review, null);
  });

  test('provider failure leaves local revocation durable', async () => {
    let saved: { value: Mission | null } = { value: null };
    const store = { async load() { return { kind: 'found' as const, mission, version: missionVersion(1) }; }, async save() { throw new Error('unused'); } };
    const lifecycle: Pick<MissionLifecycleService, 'transition'> = { async transition(request: Parameters<MissionLifecycleService['transition']>[0]) { assert.equal(request.command.type, 'revoke-approval'); if (request.command.type !== 'revoke-approval') { throw new Error('Unexpected command'); } saved.value = { ...mission, status: 'review', closedAt: null, review: request.command.review }; return { durableEvidence: [],  status: 'completed' as const, value: { mission: saved.value, version: missionVersion(2), from: 'integration', to: 'review', previousAssignee: null, laneChanged: true } }; } };
    const useCase = new RevokeReviewDecisionUseCase(store, lifecycle, { async dismissApproval() { throw new Error('offline'); } });
    const result = await useCase.execute({ slug: 'task-2543', round: 1, reason: 'unfounded', operator: 'operator', occurredAt: '2026-01-01T00:02:00Z', expectedVersion: 1 });
    assert.equal(result.status, 'completed');
    assert.match(result.value!.providerDiagnostic!, /provider was not updated/);
    assert.equal(saved.value?.status, 'review');
    assert.equal(saved.value?.review?.rounds.length, 2);
  });

  test('provider REQUEST_CHANGES after an agent approval keeps the mission reviewable', async () => {
    const providerReview = await getLatestReviewForPr(41, 'codex', '2026-01-01T00:00:00Z', 'fake-token', {
      apiCall: forgejoAsyncApiFixture(async () => ({ ok: true as const, data: [
        { user: { login: 'codex' }, submitted_at: '2026-01-01T00:01:00Z', state: 'APPROVED' },
        { user: { login: 'human' }, submitted_at: '2026-01-01T00:02:00Z', state: 'REQUEST_CHANGES' },
      ] })),
    });
    assert.deepEqual(providerReview, {
      state: 'REQUEST_CHANGES', submittedAt: '2026-01-01T00:02:00Z', body: '', revision: null, actor: 'human',
    });
    const requested = applyReviewerCommand(startReview(
      { change: { kind: 'local-branch', sourceBranch: 'mission/task-2543', targetBranch: 'main' }, revision: changeRevision('provider') },
      agentFamily('custom'), agentFamily('codex'), '2026-01-01T00:00:00Z',
      ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('custom')], strategy: 'random' }),
    ), {
      type: 'request-changes', decidedAt: providerReview!.submittedAt, comment: null,
      findings: [{ id: reviewFindingId('provider-finding'), summary: 'Human review wins', location: 'provider' }],
    });
    const resulting = decideMission({ ...mission, status: 'review', review: requested }, { type: 'request-changes', review: requested });
    assert.equal(resulting.status, 'active');
  });

  // Regression for the flag-free lost-update race: with no --expected-version
  // the revocation must pin the lifecycle transition to the version the use
  // case first loaded, so a concurrent review write that lands between that
  // load and the lifecycle's internal load/save is refused, not erased.
  test('a concurrent review write between the use case load and the lifecycle save is refused', async () => {
    let loadCount = 0;
    let saves = 0;
    const store: MissionTransitionStore = {
      async load() {
        loadCount++;
        // First read is the use case's (version 1); a concurrent approval lands
        // before the lifecycle's internal read, moving the mission to version 2.
        return { kind: 'found' as const, mission, version: missionVersion(loadCount === 1 ? 1 : 2) };
      },
      async save(next: Mission) { saves++; return missionVersion(2); },
      async saveWithTransition(next: Mission) { saves++; return missionVersion(2); },
    };
    const result = await new RevokeReviewDecisionUseCase(store, new MissionLifecycleService(store), null).execute({
      slug: 'task-2543', round: 1, reason: 'unfounded', operator: 'operator', occurredAt: '2026-01-01T00:02:00Z',
    });
    assert.equal(result.status, 'failed');
    assert.match(result.error?.message ?? '', /expected version 1, found 2/);
    assert.equal(saves, 0);
  });
});

// Regression provenance: TASK-2555.
describe("stand down", { concurrency: false }, () => {
  // TASK-2555: an approval that no longer covers the branch is computed from
  // recorded revisions with no operator input; it returns to review on the new
  // revision through the TASK-2543 stand-down path, is never auto-approved,
  // raises no finding, and no agent-facing prompt or automated loop path can
  // stand it down. px status, --json and the board report it, and the
  // integration gate's refusal names a reported staleness.

  const slug = 'task-2555';
  const approved = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: 'mission/task-2555', targetBranch: 'main' }, revision: changeRevision('a1a1a1a') },
    agentFamily('custom'), agentFamily('codex'), '2026-09-22T00:00:00Z',
    ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('custom')], strategy: 'random' }),
  ), { type: 'approve', revision: changeRevision('a1a1a1a'), decidedAt: '2026-09-22T00:01:00Z', comment: null, source: { kind: 'local' } });
  const mission = completeMissionFixture(String(missionId(slug)), {
    id: missionId(slug), repositoryId: repositoryId('repo'), title: 'Stale approval', labels: missionLabels([]),
    status: 'integration', closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review: approved, netEngineeringLines: null,
  }) as Mission;

  /** In-memory store with the save/transition contract the lifecycle service relies on. */
  function memoryStore(initial: Mission) {
    let current = initial;
    let version = missionVersion(1);
    let saves = 0;
    const store: MissionTransitionStore = {
      async load() { return { kind: 'found' as const, mission: current, version: version }; },
      async save(next: Mission) { saves++; current = next; version = missionVersion(version + 1); return version; },
      async saveWithTransition(next: Mission) { saves++; current = next; version = missionVersion(version + 1); return version; },
    };
    return { store, get current() { return current; }, get saves() { return saves; } };
  }

  const moved: ChangeIdentityPort = {
    branchHead: () => 'b2b2b2b',
    changeIdentity: (revision) => (revision === 'a1a1a1a' ? 'approved-change' : 'rescoped-change'),
  };

  test('the operator stand-down of a stale approval opens a new round for the new revision, never approved', async () => {
    const memory = memoryStore(mission);
    const result = await new RevokeReviewDecisionUseCase(memory.store, new MissionLifecycleService(memory.store), null, moved).execute({
      slug, round: 1, reason: 'The branch was re-scoped after approval', operator: 'operator', occurredAt: '2026-09-22T03:00:00Z', expectedVersion: 1,
    });
    assert.equal(result.status, 'completed', result.error?.message ?? '');
    const review = memory.current.review!;
    assert.equal(memory.current.status, 'review');
    assert.equal(reviewStatus(review), 'awaiting-review');
    assert.equal(review.rounds.length, 2);
    const [withdrawn, opened] = review.rounds;
    // The original approval stays in history, superseded and withdrawn.
    assert.equal(withdrawn.subject.revision, 'a1a1a1a');
    assert.equal(withdrawn.decision?.kind, 'approved');
    assert.equal(withdrawn.decision?.kind === 'approved' && withdrawn.decision.supersession?.supersedingRevision, 'b2b2b2b');
    assert.equal(withdrawn.decision?.kind === 'approved' && withdrawn.decision.revocation?.revokedBy, 'operator');
    // Preparation is owed for the candidate before any new reviewer decision.
    assert.equal(memory.current.reviewPreparationPending, true);
    assert.equal(openRepairFromReview(review, []), null, 'withdrawing an approval alone supplies no repair findings');
    assert.equal(opened.subject.revision, 'b2b2b2b');
    assert.equal(opened.decision, null);
    assert.equal(opened.response, null);
    assert.equal(opened.disposition, null);
  });

  test('a stale approval is never requested changes: recording it keeps the approval and opens no finding', async () => {
    const memory = memoryStore(mission);
    const recording = await recordBranchMove({
      store: memory.store, slug, identity: moved, landedRevision: 'b2b2b2b', movedFrom: 'a1a1a1a', recordedBy: 'px rebase', occurredAt: '2026-09-22T02:00:00Z',
    });
    assert.equal(recording.outcome, 'recorded');
    const review = memory.current.review!;
    assert.equal(memory.current.status, 'integration');
    assert.equal(reviewStatus(review), 'approved');
    assert.equal(review.rounds.length, 1);
    assert.equal(review.rounds[0].disposition, 'APPROVED');
    assert.ok(review.rounds.every((round) => round.decision?.kind !== 'changes-requested'));
  });

  test('an automated branch move records staleness only; it never withdraws the approval', async () => {
    const memory = memoryStore(mission);
    await recordBranchMove({
      store: memory.store, slug, identity: moved, landedRevision: 'b2b2b2b', movedFrom: 'a1a1a1a', recordedBy: 'px rebase', occurredAt: '2026-09-22T02:00:00Z',
    });
    const decision = memory.current.review!.rounds[0].decision;
    assert.equal(decision?.kind === 'approved' && decision.revocation, undefined);
    assert.equal(memory.saves, 1);
  });

  test('only the approval revocation binding in the review loop reaches the stand-down', () => {
    const root = path.resolve(import.meta.dirname, '..', '..', '..');
    const prompts = fs.readdirSync(path.join(root, 'prompts')).map((file) => path.join('prompts', file));
    const loopModules = fs.readdirSync(path.join(root, 'src/adapters/review')).map((file) => path.join('src/adapters/review', file));
    const automated = [
      ...prompts,
      ...loopModules,
      'src/application/rebase-workflow.ts',
      'src/adapters/rebase/rebase-workflow-adapter.ts',
      'src/application/approval-coverage.ts',
      'src/domain/approval-coverage.ts',
    ];
    for (const file of automated) {
      const text = fs.readFileSync(path.join(root, file), 'utf8');
      // The binding alone may call the decision use case. It applies current human
      // corrections and operator stand-downs, and validates automatic repair evidence.
      const revocationBinding = file === 'src/adapters/review/review-approval-revocation.ts';
      const forbidden = revocationBinding ? /revokeApprovedDecision|type: 'revoke-approval'/ : /RevokeReviewDecisionUseCase|revokeApprovedDecision|type: 'revoke-approval'/;
      assert.ok(!forbidden.test(text), `${file} must not stand an approval down`);
      if (file.startsWith('prompts')) { assert.ok(!/revoke-review/.test(text), `${file} must not offer the stand-down to an agent`); }
    }
    const verdictComposition = fs.readFileSync(path.join(root, 'src/composition/cli-review-verbs.ts'), 'utf8');
    assert.match(verdictComposition, /operatorInvocation === true/);
    assert.match(verdictComposition, /!services\.configuration\.runtime\.workflowOperation/);
    assert.match(verdictComposition, /!inheritedMissionWrite\(\)/);
    assert.ok(!/output\.turn\s*===\s*['"]human['"]/.test(verdictComposition),
      'the projected human turn must not grant approval stand-down authority');
    assert.match(verdictComposition, /dismissProviderApproval/);
    assert.match(verdictComposition, /createGitChangeIdentity/);
    const authoringComposition = fs.readFileSync(path.join(root, 'src/composition/cli-authoring-commands.ts'), 'utf8');
    assert.match(authoringComposition, /createReviewDecisionRevocationUseCase/);
    assert.ok(!/new RevokeReviewDecisionUseCase/.test(authoringComposition),
      'explicit revoke and verdict must share the same provider-aware composition owner');
  });

  test('a branch move that still carries the approved change leaves the approval untouched', async () => {
    const memory = memoryStore(mission);
    const replayed: ChangeIdentityPort = { branchHead: () => 'c3c3c3c', changeIdentity: () => 'approved-change' };
    const recording = await recordBranchMove({
      store: memory.store, slug, identity: replayed, landedRevision: 'c3c3c3c', movedFrom: 'a1a1a1a', recordedBy: 'px rebase', occurredAt: '2026-09-22T02:00:00Z',
    });
    assert.equal(recording.outcome, 'covers');
    assert.equal(memory.saves, 0);
    assert.equal(memory.current, mission);
  });

  test('a refused stand-down leaves the mission, its review history and the provider unchanged', async () => {
    for (const request of [
      { round: 2, reason: 'wrong round', expectedVersion: 1 },
      { round: 1, reason: '', expectedVersion: 1 },
      { round: 1, reason: 'stale write', expectedVersion: 7 },
    ]) {
      const memory = memoryStore(mission);
      let providerCalls = 0;
      const lifecycle = new MissionLifecycleService(memory.store);
      const result = await new RevokeReviewDecisionUseCase(memory.store, lifecycle, { async dismissApproval() { providerCalls++; } }, moved).execute({
        slug, operator: 'operator', occurredAt: '2026-09-22T03:00:00Z', ...request,
      });
      assert.equal(result.status, 'failed', JSON.stringify(request));
      assert.equal(memory.saves, 0);
      assert.equal(memory.current, mission);
      assert.equal(memory.current.status, 'integration');
      assert.equal(memory.current.review!.rounds.length, 1);
      assert.equal(providerCalls, 0);
    }
  });

  // --- the staleness rule -----------------------------------------------------

  function identity(head: string | null, ids: Record<string, string>): ChangeIdentityPort {
    return { branchHead: () => head, changeIdentity: (revision) => ids[revision] ?? null };
  }

  test('an approval whose branch moved to a different change is computed stale without operator input', () => {
    const coverage = missionApprovalCoverage(approved, identity('b2b2b2b', { a1a1a1a: 'id-approved', b2b2b2b: 'id-rescoped' }));
    assert.equal(coverage?.kind, 'stale');
    assert.equal(coverage?.kind === 'stale' && coverage.landedRevision, 'b2b2b2b');
    assert.equal(coverage?.kind === 'stale' && coverage.recorded, null);
    assert.doesNotMatch(staleApprovalSentence(coverage), /request(ed)? changes?(?! were)/i);
  });

  test('an approval still covering its branch is reported as covering', () => {
    assert.equal(missionApprovalCoverage(approved, identity('a1a1a1a', {}))?.kind, 'covers');
    // A clean rebase replays the identical change under a new commit.
    assert.equal(missionApprovalCoverage(approved, identity('c3c3c3c', { a1a1a1a: 'same', c3c3c3c: 'same' }))?.kind, 'covers');
  });

  test('a Jev-only approval is carried for the same change and becomes stale for a new change (px-0097.08)', () => {
    const revision = changeRevision('a1a1a1a');
    const reviewer = agentFamily('custom');
    const review: typeof approved = { ...approved, rounds: [{ ...approved.rounds[0], reviewerResults: [], reviewerPolicy: {
      revision, mode: 'one-independent', requiredApprovals: 1, selected: [reviewer],
      independentAvailable: 1, unavailable: [], fallbackReason: null,
      classifierApproval: {
        replacedReviewer: reviewer, decidedAt: '2026-09-22T00:01:00Z',
        source: { kind: 'classifier', identity: 'jev', decisionId: 'jev-approval', provider: 'openrouter', model: 'jev',
          packetHash: 'c'.repeat(64), priorRevision: 'prior-change', candidateRevision: revision, findingIds: ['F1'],
          policyVersion: 'jev-three-question-51-80-89-omissions-v2', label: 'addresses', score: 0.77 },
      },
    } }] };

    assert.equal(missionApprovalCoverage(review, identity(revision, {}))?.kind, 'covers');
    assert.equal(missionApprovalCoverage(review, identity('new-sha', { [revision]: 'same', 'new-sha': 'same' }))?.kind, 'covers');
    assert.equal(missionApprovalCoverage(review, identity('new-sha', { [revision]: 'before', 'new-sha': 'after' }))?.kind, 'stale');
    assert.equal(missionApprovalCoverage(review, identity('new-sha', {}))?.kind, 'unverifiable');
  });

  test('a result-backed approval distinguishes same, changed and unreadable revisions (PX-0046.01 review F1, F5)', async () => {
    const resultBacked = recordReviewerResult(approved, {
      publicationId: 'native-review-a', reviewerId: 'custom-reviewer', agentFamily: agentFamily('custom'),
      revision: changeRevision('a1a1a1a'), decision: 'approved', findings: [], outcome: 'completed', status: 0,
      publishedAt: '2026-09-22T00:01:00Z',
    });

    assert.deepEqual(assessApprovalCoverage(resultBacked, {
      landedRevision: changeRevision('a-plus-bookkeeping'), sameChange: true,
    }), { kind: 'covers', round: 1, approvedRevision: changeRevision('a1a1a1a') });
    assert.equal(assessApprovalCoverage(resultBacked, {
      landedRevision: changeRevision('different-change'), sameChange: false,
    })?.kind, 'stale');
    assert.deepEqual(assessApprovalCoverage(resultBacked, {
      landedRevision: changeRevision('unreadable-change'), sameChange: null,
    }), {
      kind: 'unverifiable', round: 1, approvedRevision: changeRevision('a1a1a1a'),
      reason: 'approved revision a1a1a1a is not a readable commit',
    });

    const resultMission = { ...mission, review: resultBacked };
    const memory = memoryStore(resultMission);
    const recording = await recordBranchMove({
      store: memory.store, slug,
      identity: { branchHead: () => 'unreadable-change', changeIdentity: () => null },
      landedRevision: 'unreadable-change', movedFrom: 'a1a1a1a',
      recordedBy: 'px rebase', occurredAt: '2026-11-09T06:30:00Z',
    });
    assert.equal(recording.outcome, 'unverifiable');
    assert.equal(memory.saves, 0, 'unknown identity must not permanently supersede the approval');
    const decision = currentReviewRound(memory.current.review!).decision;
    assert.equal(decision?.kind, 'approved');
    if (decision?.kind === 'approved') { assert.equal(decision.supersession, undefined); }
  });

  test('an unreadable approved revision or branch is unverifiable, not stale', () => {
    assert.equal(missionApprovalCoverage(approved, identity('b2b2b2b', { b2b2b2b: 'x' }))?.kind, 'unverifiable');
    assert.equal(missionApprovalCoverage(approved, identity(null, {}))?.kind, 'unverifiable');
  });

  test('no effective approval means no coverage question', () => {
    const open = startReview(approved.rounds[0].subject, agentFamily('custom'), agentFamily('codex'), '2026-01-01T00:00:00Z',
      ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('custom')], strategy: 'random' }));
    assert.equal(assessApprovalCoverage(open, { landedRevision: changeRevision('zzz'), sameChange: false }), null);
    assert.equal(assessApprovalCoverage(null, null), null);
  });

  test('only completed non-revoked results for the current revision approve (PX-0046.01)', () => {
    const publish = (publicationId: string, revision: string, outcome: 'completed' | 'missing-output', status: number | null,
      revokedAt: string | null = null) => ({
      publicationId, reviewerId: publicationId, agentFamily: agentFamily(publicationId),
      revision: changeRevision(revision), decision: 'approved' as const,
      findings: publicationId === 'stale'
        ? [{ id: reviewFindingId('prior-finding'), summary: 'Retained finding', location: 'src/domain/review.ts' }] : [],
      outcome, status,
      publishedAt: `2026-09-22T00:0${publicationId.length}:00Z`, revokedAt,
    });
    let results = startReview(approved.rounds[0].subject, agentFamily('custom'), agentFamily('codex'), '2026-09-22T00:00:00Z',
      ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('custom')], strategy: 'random' }));
    for (const result of [
      publish('stale', 'old-revision', 'completed', 0),
      publish('revoked', 'a1a1a1a', 'completed', 0, '2026-09-22T00:10:00Z'),
      publish('missing', 'a1a1a1a', 'missing-output', 0),
      publish('unknown', 'a1a1a1a', 'completed', null),
      publish('failed', 'a1a1a1a', 'completed', 1),
      publish('valid', 'a1a1a1a', 'completed', 0),
    ]) { results = recordReviewerResult(results, result); }

    assert.deepEqual(currentRevisionApprovals(results, changeRevision('a1a1a1a')).map(result => result.publicationId), ['valid']);
    assert.deepEqual(currentReviewRound(results).reviewerResults?.flatMap(result => result.findings).map(finding => finding.id),
      ['prior-finding'], 'invalid outcomes remain recorded without erasing attributed findings');
  });

  test('a recorded supersession keeps the approval effective, in history, and authoritative over later observation', () => {
    const superseded = recordApprovalSuperseded(approved, { supersededAt: '2026-01-02T00:00:00Z', supersedingRevision: 'b2b2b2b', recordedBy: 'px rebase' });
    assert.equal(reviewStatus(superseded), 'approved');
    assert.equal(superseded.rounds.length, 1);
    const decision = superseded.rounds[0].decision;
    assert.equal(decision?.kind === 'approved' && decision.supersession?.supersedingRevision, 'b2b2b2b');
    const coverage = assessApprovalCoverage(superseded, { landedRevision: changeRevision('a1a1a1a'), sameChange: true });
    assert.equal(coverage?.kind, 'stale');
    if (coverage?.kind !== 'stale') { assert.fail('expected stale approval coverage'); }
    assert.match(staleApprovalRecovery('task-2555', coverage), /Run px review task-2555; it stands down the stale approval/);
    assert.equal(coverage?.kind === 'stale' && coverage.recorded?.recordedBy, 'px rebase');
    // The first recorded move is the moment the approval stopped covering the work.
    assert.equal(recordApprovalSuperseded(superseded, { supersededAt: 'later', supersedingRevision: 'd4d4d4d', recordedBy: 'px rebase' }), superseded);
  });

  test('completed lineage reconciles only the effective approval through its recorded superseding revision (TASK-2879)', async () => {
    const supersession = { supersededAt: '2026-01-02T00:00:00Z', supersedingRevision: 'b2b2b2b', recordedBy: 'px rebase' };
    const superseded = recordApprovalSuperseded(approved, supersession);
    const memory = memoryStore({ ...mission, review: superseded });
    const checkout: ChangeIdentityPort = {
      ...identity('c3c3c3c', {}),
      completedRebaseCovers: (from, to, branch, through) => from === 'a1a1a1a' && to === 'c3c3c3c'
        && branch === approved.rounds[0].subject.change.sourceBranch && through === 'b2b2b2b',
    };
    const covers = { kind: 'covers', round: 1, approvedRevision: changeRevision('a1a1a1a') };
    assert.deepEqual(missionApprovalCoverage(superseded, checkout), covers);
    assert.equal((await recordBranchMove({ store: memory.store, slug, identity: checkout, landedRevision: 'c3c3c3c',
      movedFrom: 'c3c3c3c', recordedBy: 'px rebase', occurredAt: '2026-01-03T00:00:00Z' })).outcome, 'covers');
    assert.equal(memory.saves, 0);
    assert.deepEqual(memory.current.review, superseded);
    assert.deepEqual(missionApprovalCoverage(memory.current.review, checkout), covers);
    const gap = recordApprovalSuperseded(approved, { ...supersession, supersedingRevision: 'd4d4d4d' });
    assert.equal(missionApprovalCoverage(gap, checkout)?.kind, 'stale');
    const nonMechanical = recordApprovalSuperseded(approved, { ...supersession, recordedBy: 'integration gate repair' });
    assert.equal(missionApprovalCoverage(nonMechanical, checkout)?.kind, 'stale');
    const withdrawn = revokeApprovedDecision(superseded, 1, {
      reason: 'Withdrawn by the operator', revokedBy: 'operator', revokedAt: '2026-01-04T00:00:00Z',
    });
    assert.equal(missionApprovalCoverage(withdrawn, checkout), null);
    const adverse = applyReviewerCommand(withdrawn, {
      type: 'request-changes', decidedAt: '2026-01-05T00:00:00Z', comment: null,
      findings: [{ id: reviewFindingId('new-finding'), summary: 'Further change needed', location: 'provider' }],
    });
    assert.equal(missionApprovalCoverage(adverse, checkout), null);
  });

  test('operator withdrawal of a carried approval opens a round on the live revision (TASK-2879)', async () => {
    const before = recordApprovalSuperseded(approved, { supersededAt: '2026-01-02T00:00:00Z', supersedingRevision: 'b2b2b2b', recordedBy: 'px rebase' });
    const memory = memoryStore({ ...mission, review: before });
    const checkout = { ...identity('c3c3c3c', {}), completedRebaseCovers: (from: string, to: string, _source: string, through?: string) =>
      from === 'a1a1a1a' && to === 'c3c3c3c' && through === 'b2b2b2b' };
    const useCase = new RevokeReviewDecisionUseCase(memory.store, new MissionLifecycleService(memory.store), null, checkout);
    const result = await useCase.execute({ slug, round: 1, operator: 'operator', reason: 'Withdraw my approval', occurredAt: '2026-01-05T00:00:00Z' });
    assert.equal(result.status, 'completed', result.error?.message ?? 'withdrawal completes');
    const [withdrawn, successor] = memory.current.review!.rounds;
    assert.equal(successor?.subject.revision, 'c3c3c3c');
    assert.equal(successor?.decision, null);
    assert.equal(withdrawn.decision?.kind === 'approved' && withdrawn.decision.supersession?.supersedingRevision, 'b2b2b2b');
    assert.equal(withdrawn.decision?.kind === 'approved' && withdrawn.decision.revocation?.cause?.kind, 'operator');
  });

  test('operator findings bind to the completed conflict rebase without a supersession (TASK-2879)', async () => {
    const memory = memoryStore(mission);
    const source = approved.rounds[0].subject.change.sourceBranch;
    const checkout: ChangeIdentityPort = {
      ...identity('c3c3c3c', { a1a1a1a: 'approved patch', c3c3c3c: 'resolved patch' }),
      completedRebaseCovers: (from, to, branch, through) =>
        from === 'a1a1a1a' && to === 'c3c3c3c' && branch === source && through === undefined,
    };
    assert.equal(missionApprovalCoverage(approved, checkout)?.kind, 'covers');
    const useCase = new RevokeReviewDecisionUseCase(memory.store, new MissionLifecycleService(memory.store), null, checkout);
    const findings = [{ id: reviewFindingId('resolved-code'), summary: 'Revise the resolved code', location: 'feature.txt' }];
    const result = await useCase.execute({ slug, round: 1, operator: 'operator', reason: 'Re-review the resolution',
      occurredAt: '2026-09-23T00:00:00Z', correction: { findings, comment: 'Reviewed the rebased candidate' } });
    assert.equal(result.status, 'completed', result.error?.message ?? 'correction completes');
    const [withdrawn, successor] = memory.current.review!.rounds;
    assert.equal(successor?.subject.revision, 'c3c3c3c');
    assert.equal(successor?.decision?.revision, 'c3c3c3c');
    assert.equal(successor?.decision?.kind, 'changes-requested');
    assert.deepEqual(successor.decision.findings, findings);
    assert.deepEqual(successor.decision.source, { kind: 'operator', author: 'operator' });
    assert.equal(withdrawn.decision?.kind, 'approved');
    assert.equal(withdrawn.decision.revision, 'a1a1a1a');
    assert.equal(withdrawn.decision.supersession, undefined);
    assert.equal(withdrawn.decision.revocation?.cause?.kind, 'operator');
    assert.equal(missionApprovalCoverage(memory.current.review, checkout), null);
  });

  test('same-patch withdrawal follows the live revision only with completed lineage (TASK-2879)', async () => {
    for (const completed of [false, true]) {
      const memory = memoryStore(mission);
      const checkout: ChangeIdentityPort = {
        ...identity('c3c3c3c', { a1a1a1a: 'same', c3c3c3c: 'same' }),
        completedRebaseCovers: () => completed,
      };
      const useCase = new RevokeReviewDecisionUseCase(memory.store, new MissionLifecycleService(memory.store), null, checkout);
      const result = await useCase.execute({ slug, round: 1, operator: 'operator', reason: 'Withdraw approval',
        occurredAt: '2026-09-23T00:00:00Z' });
      assert.equal(result.status, 'completed', result.error?.message ?? 'withdrawal completes');
      assert.equal(memory.current.review?.rounds[1]?.subject.revision, completed ? 'c3c3c3c' : 'a1a1a1a');
    }
  });

  // --- px status, px status --json and the board ------------------------------

  const statusId = missionId('task-2555');
  const statusApproved = applyReviewerCommand(startReview(
    { change: { kind: 'local-branch', sourceBranch: 'mission/task-2555', targetBranch: 'main' }, revision: changeRevision('a1a1a1a') },
    agentFamily('custom'), agentFamily('codex'), '2026-09-22T00:00:00Z',
    ConfiguredReviewerEligibility.fromReviewStep({ eligible: [agentFamily('custom')], strategy: 'random' }),
  ), { type: 'approve', revision: changeRevision('a1a1a1a'), decidedAt: '2026-09-22T00:01:00Z', comment: 'looks right', source: { kind: 'local' } });

  function statusMission(review: Review, inReview: boolean): Mission {
    return {
      id: statusId, repositoryId: repositoryId('parallix'), title: 'Stale approval', labels: missionLabels([]),
      status: inReview ? 'review' : 'integration', closedAt: null, assignee: agentFamily('codex'), checkpoints: [], review, netEngineeringLines: null,
    } as Mission;
  }

  function statusBuilder(review: Review, identity?: ChangeIdentityPort, owner?: WorkflowOperation) {
    const record = statusMission(review, Boolean(owner));
    const fact: ReviewProjectionFact = { review, approval: null };
    return new BoardProjectionBuilder(
      { async loadAllMissions() { return [record]; }, async loadMission() { return record; }, getSourceFacts: () => [] },
      { async loadReviews(ids) { return new Map(ids.map((m) => [m, fact])); } },
      { async observeGate() { return { state: 'passed', note: null }; } },
      { async loadAgentAvailability() { return []; }, async loadAssignedAgent() { return null; } },
      { async loadRepositoryId() { return repositoryId('parallix'); }, async loadHeadCommit() { return 'x'; } },
      { async loadOperationLog() { return []; } },
      { changeIdentity: identity,
        workflowOperations: owner ? { latest: async () => owner, latestByMission: async () => [owner] } : undefined,
        reviewExecution: async () => ({ workflow: owner ?? null,
          liveness: { workflow: Boolean(owner), coordinator: Boolean(owner), execution: Boolean(owner), reviewer: false } }) },
    );
  }

  /** The found shape: the branch was rebased and re-scoped after round 1 was approved. */
  const rebasedAndRescoped: ChangeIdentityPort = {
    branchHead: () => 'b2b2b2b',
    changeIdentity: (revision) => (revision === 'a1a1a1a' ? 'approved-change' : 'rescoped-change'),
  };

  async function statusOf(review: Review, identity?: ChangeIdentityPort, builder = statusBuilder(review, identity)) {
    const board = createStatusBoardAdapter({ buildProjectionFn: async () => builder });
    const missionData = await board.getMissionData(statusId, '/repo');
    const result: StatusResult = {
      branch: 'mission/task-2555', worktree: '/repo', rebaseInfo: null, slug: statusId, missionData, prInfo: null,
      staleWorktrees: [], staleWorktreeRebase: {}, agents: [], agentOverride: undefined, lastThreeCommits: [], uncommittedCount: 0,
    };
    const lines: string[] = [];
    renderStatus(result, (line) => lines.push(line));
    return { missionData, json: JSON.parse(statusJson(result)), text: lines.join('\n') };
  }

  test('a rebased approved mission in integration reports its approval stale in px status and --json', async () => {
    const { missionData, json, text } = await statusOf(statusApproved, rebasedAndRescoped);
    assert.equal(missionData?.approvalCoverage?.kind, 'stale');
    assert.equal(json.review.approvalCoverage.kind, 'stale');
    assert.equal(json.review.approvalCoverage.approvedRevision, 'a1a1a1a');
    assert.equal(json.review.approvalCoverage.landedRevision, 'b2b2b2b');
    assert.match(text, /Approval no longer covers the branch: Approval from round 1 covers revision a1a1a1a/);
    assert.match(text, /Review recovery \(operator-decision\): .*Run px review task-2555 directly as the operator/);
    // Not a request for changes: the disposition stays APPROVED and no finding is listed.
    assert.equal(json.review.disposition, 'APPROVED');
    assert.doesNotMatch(text, /finding:/);
  });

  test('the board card flags a stale approval', async () => {
    const card = await statusBuilder(statusApproved, rebasedAndRescoped).buildMissionCard(statusId);
    assert.equal(card?.approvalCoverage?.kind, 'stale');
    assert.ok(card?.flags.some((flag) => /approval no longer covers the branch/.test(flag)));
  });

  test('stale approval remains evidence while status waits for owned work (TASK-2882.01 F24)', async () => {
    const round = statusApproved.rounds[0];
    const reviewed: Review = { ...statusApproved, rounds: [{ ...round, reviewerPolicy: {
      revision: round.subject.revision, mode: 'one-independent' as const, selected: [round.reviewer],
      independentAvailable: 1, requiredApprovals: 1, unavailable: [], rerouted: [], fallbackReason: null,
    } }] };
    const owner: WorkflowOperation = { id: 'existing-review-workflow', repositoryId: repositoryId('parallix'), missionId: statusId,
      requestKey: 'existing', command: 'review:submit', generation: 1, phase: 'executing', providerStarted: true,
      agent: 'codex', reviewer: null, originalStatus: 'review', previousAssignee: null, owner: null,
      createdAt: round.startedAt, updatedAt: round.startedAt, reason: null };
    const builder = statusBuilder(reviewed, rebasedAndRescoped, owner);
    const card = await builder.buildMissionCard(statusId);
    const guidance = card?.reviewProgress?.nextAction;
    assert.ok(guidance);
    assert.match(guidance, /Wait for workflow existing-review-workflow .*finish or confirm its stop/);
    assert.equal(card?.commands.find(command => command.command === 'review')?.enabled, false);

    const { text } = await statusOf(reviewed, rebasedAndRescoped, builder);
    assert.ok(text.includes(`Next action: ${guidance}`));
    assert.match(text, /Approval no longer covers the branch: .*b2b2b2b/);
    assert.doesNotMatch(text, /Start the fresh round|px review task-2555/);

    const reviewLines: string[] = [];
    await showReviewStatus(statusId, { log: line => reviewLines.push(line), resolveWorktreeFn: () => '/fixture',
      readReviewStateFn: async () => ({ round: 1, phase: 'approved', disposition: 'APPROVED' }) as never,
      readReviewCard: () => builder.buildMissionCard(statusId) });
    assert.ok(reviewLines.some(line => line.includes(guidance)));
    assert.doesNotMatch(reviewLines.join('\n'), /px review task-2555/);
  });

  test('an approval that still covers its branch is reported as covering, with no flag', async () => {
    const identity: ChangeIdentityPort = { branchHead: () => 'c3c3c3c', changeIdentity: () => 'same-change' };
    const card = await statusBuilder(statusApproved, identity).buildMissionCard(statusId);
    assert.equal(card?.approvalCoverage?.kind, 'covers');
    assert.deepEqual(card?.flags, []);
    const { text } = await statusOf(statusApproved, identity);
    assert.doesNotMatch(text, /no longer covers/);
  });

  test('a recorded supersession is shown in status and in the round history without reading git', async () => {
    const superseded = recordApprovalSuperseded(statusApproved, { supersededAt: '2026-09-22T01:00:00Z', supersedingRevision: 'b2b2b2b', recordedBy: 'px rebase' });
    const { json, text } = await statusOf(superseded);
    assert.equal(json.review.approvalCoverage.kind, 'stale');
    assert.equal(json.review.history[0].supersession.revision, 'b2b2b2b');
    assert.match(text, /superseded by revision b2b2b2b \(px rebase, 2026-09-22T01:00:00Z\)/);
  });
});

import { revokeApprovedDecision } from '../../../src/domain/review.js';
