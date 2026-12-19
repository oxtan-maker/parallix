import { fixtureMission, approvedReview, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { missionVersion } from '../../../../src/application/domain-ports.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import type { Review, ReviewEventRecord } from '../../../../src/domain/review.js';
import { integrationServices } from '../../../helpers/stub-integration-services.js';
import { integrationContext } from '../../../fixtures/integration-context.js';
import { forgejoApiFixture } from '../../../fixtures/forgejo-api.js';
// TASK-2587: provider approval identity must be configured independently from authentication.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mkdtemp } from '../../../helpers/temp-dir.js';
import { loadPhaseGates, loadRequirePreIntegration } from '../../../../src/adapters/config/repository-gates.js';
import { getLatestReviewDecision } from '../../../../src/adapters/forgejo/forgejo.js';
import { publishIntegrationApproval, evaluateTaskStatusForIntegration, recoveryEstablishesApproval } from '../../../../src/application/integrate/approval.js';
import { createMissionRecovery } from '../../../../src/application/integrate/recovery.js';
import { checkIntegrationVerification } from '../../../../src/application/integrate/policy-admission.js';
import { HUMAN_REVIEW_PASS_EVENT, type HumanReviewPass, type VerificationActionPolicyFactory } from '../../../../src/application/ports/verification-policy.js';
import { recoverMissionForIntegration } from '../../../../src/adapters/cli/commands/integrate.js';
import { applyReviewerCommand, changeRevision, currentReviewRound, reviewApprovalOwed, resumeReview, revokeApprovedDecision } from '../../../../src/domain/review.js';
import { stubIntegrateWorkflowPorts, type IntegrateWorkflowPortOverrides } from '../../../helpers/stub-integrate-workflow-ports.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { recordApproval } from '../../../../src/adapters/review/review-round.js';
import { reviewStatistics } from '../../../../src/application/services/review-statistics.js';
import { reviewActionStarted } from '../../../../src/application/review-action-history.js';
import type { ReviewActionStartedInput } from '../../../../src/application/ports/review-action-history.js';
import { createIntegrationHumanIntervention } from '../../../../src/adapters/review/integration-human-intervention.js';
import { repeatReview } from '../../../fixtures/repeat-review.js';
import type { TestsActionOutcome } from '../../../../src/application/integrate/tests-action.js';
import { parsePolicyArtifact } from '../../../../src/application/verification-policy/policy-artifact.js';
import { verificationHistoryRecord } from '../../../../src/application/verification-policy/belief.js';
import { reviewEntryPin } from '../../../../src/application/verification-policy/review-start-decision.js';
import { syntheticPolicyArtifactV2 } from '../verification-policy/policy-artifact.fixture.js';

const startedAt = '2026-09-27T10:00:00Z';
const approvedAt = '2026-09-27T10:30:00Z';
function decision(reviews: readonly unknown[], sinceIso = startedAt) {
  return getLatestReviewDecision('mission/task-2587', {
    token: 'test-token', forgejoUser: 'magnus', reviewerUser: 'codex',
    authorizedApproverUser: 'magnus', sinceIso,
    apiCall: forgejoApiFixture((_method: string, apiPath: string) => apiPath.includes('/pulls?state=')
      ? { ok: true, data: [{ number: 2587, head: { ref: 'mission/task-2587' } }] }
      : apiPath === '/pulls/2587/reviews' ? { ok: true, data: reviews } : { ok: false }),
  });
}

test('task-2587: configured operator magnus approves despite default alias human and reviewer codex', () => {
  const approval = decision([{ state: 'APPROVED', submitted_at: approvedAt, user: { login: 'magnus' } }]);
  assert.equal(approval.defaultUserApproved, false);
  assert.equal(approval.reviewerApproved, false);
  assert.equal(approval.operatorApproved, true);
  assert.equal(approval.operatorApprovedAt, approvedAt);
  assert.deepEqual(recoveryEstablishesApproval(integrationContext({ missionStatus: 'active', approval })), {
    established: true, via: 'human-override', decidedAt: approvedAt, reason: '',
  });
});

test('task-2587: authentication alone, unauthorized, withdrawn, and stale approvals cannot recover', () => {
  const cases = [
    decision([]),
    decision([{ state: 'APPROVED', submitted_at: approvedAt, user: { login: 'gemini' } }]),
    decision([{ state: 'APPROVED', submitted_at: approvedAt, user: { login: 'magnus' } }, { state: 'REQUEST_CHANGES', submitted_at: '2026-09-27T11:00:00Z', user: { login: 'magnus' } }]),
    decision([{ state: 'APPROVED', submitted_at: approvedAt, user: { login: 'magnus' } }], '2026-09-27T11:00:00Z'),
  ];
  for (const approval of cases) {
    assert.notEqual(approval.operatorApproved, true);
    assert.equal(recoveryEstablishesApproval(integrationContext({ missionStatus: 'active', approval })).established, false);
  }
});

test('task-2587: active provider-approved Mission reaches integration through lifecycle recovery', async () => {
  const approval = decision([{ state: 'APPROVED', submitted_at: approvedAt, user: { login: 'magnus' } }]);
  let mission = fixtureMission('task-2587', { status: 'active', assignee: agentFamily('codex'), review: approvedReview('task-2587', { startedAt, decidedAt: approvedAt }) });
  let version = missionVersion(1);
  const store = { load: async () => ({ kind: 'found' as const, mission, version }), save: async () => { throw new Error('Unexpected recovery save'); } } satisfies import("../../../../src/application/domain-ports.js").MissionStore;
  const lifecycle = { transition: async (request) => {
    mission = { ...mission, status: request.command.type === 'submit-for-review' ? 'review' : 'integration', closedAt: null };
    version = missionVersion(version + 1);
    return { durableEvidence: [],  status: 'completed' as const };
  } } satisfies Pick<import("../../../../src/application/mission-lifecycle-service.js").MissionLifecycleService, "transition">;
  const result = await recoverMissionForIntegration(integrationContext({ slug: 'task-2587', approval }), { missionServices: integrationServices({ store, lifecycle }) });
  assert.deepEqual(result, { recovered: true, status: 'integration', occurredAt: approvedAt });
});

test('assigned-reviewer provider approval keeps the existing active-lane recovery path (TASK-2859.16 review)', async () => {
  const approval = decision([{ state: 'APPROVED', submitted_at: approvedAt, user: { login: 'codex' } }]);
  assert.equal(approval.reviewerApproved, true);
  const reviewed = shortcutMission('task-2859-reviewer-approved');
  const reviewedAt = reviewed.review?.rounds[0]?.decision?.decidedAt;
  assert.ok(reviewedAt);
  const initial = fixtureMission('task-2859-reviewer-approved', {
    status: 'active', assignee: agentFamily('codex'), review: reviewed.review,
  });
  const store = inMemoryTransitionStore(initial);
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store) });
  let shortcutSubmissions = 0;
  const context = integrationContext({ slug: 'task-2859-reviewer-approved', missionStatus: 'active',
    missionReview: initial.review, approval });
  await runOperatorIntegrationApproval(context, await store.load(initial.id), services,
    shortcutPorts({ review: { submitApproval: async () => { shortcutSubmissions++; return { ok: true }; } } }));
  assert.equal(shortcutSubmissions, 0, 'standing provider authority must not be replaced by the shortcut');
  assert.equal((await store.load(initial.id)).mission.status, 'active');
  assert.deepEqual(await recoverMissionForIntegration(context, { missionServices: services }),
    { recovered: true, status: 'integration', occurredAt: reviewedAt });
});

test('task-2587: provider approval fulfils a historical approval-owed blocker without deleting it', () => {
  const base = approvedReview('task-2587', { startedAt, decidedAt: approvedAt });
  const event: ReviewEventRecord = { position: 0, eventType: 'implementer_disposition', roundNumber: 2, phase: 'fixing', actor: 'codex', content: '', disposition: 'PARKED', verdict: null, itemDispositions: null, blockedReason: 'external-formal-approval-owed', followUpReference: null, createdAt: startedAt };
  const review: Review = { ...base, rounds: [{ ...base.rounds[0], number: 2, decision: { kind: 'approved', comment: null, decidedAt: approvedAt, source: { kind: 'provider', provider: 'forgejo' } } }], reviewEvents: [event] };
  assert.equal(reviewApprovalOwed(review), false);
  assert.equal(review.reviewEvents.length, 1, 'the historical blocker event remains in the audit trail');
});

test('task-2587: dry-run prediction reports the same missing provider approval that recovery refuses', () => {
  const approval = decision([]);
  const missionReview = approvedReview('task-2587', { startedAt, decidedAt: approvedAt });
  assert.equal(recoveryEstablishesApproval(integrationContext({ missionStatus: 'active', missionReview, approval })).established, false);
  const check = evaluateTaskStatusForIntegration(integrationContext({ missionStatus: 'active', missionReview, approval }), {
    toVirtual: (value: string) => value,
    toActual: (value: string) => value,
  });
  assert.equal(check.ok, false);
  assert.match(check.message, /stored approval without the required qualifying provider approval/);
});

test('integration dry-run rejects active unapproved work and accepts integration without mutation (TASK-2673)', () => {
  const stateMap = { toVirtual: (value: string) => value, toActual: (value: string) => value };
  for (const status of ['active', 'integration'] as const) {
    const context = integrationContext({ missionStatus: status, missionReview: null, approval: decision([]) });
    const before = structuredClone(context);
    assert.equal(evaluateTaskStatusForIntegration(context, stateMap).ok, status === 'integration');
    assert.equal(recoveryEstablishesApproval(context).established, status === 'integration');
    assert.deepEqual(context, before, 'dry-run authority is read-only');
  }
});

const shortcutHead = 'a'.repeat(40);
const shortcutGate = { key: 'unit', command: 'npm test -- --unit', order: 1 };

function shortcutMission(slug = 'task-2859.16') {
  const base = approvedReview(slug);
  const round = base.rounds[0];
  return fixtureMission(slug, { status: 'review', assignee: agentFamily('codex'), review: { ...base, rounds: [{
    ...round, subject: { ...round.subject, revision: changeRevision(shortcutHead) },
    decision: round.decision?.kind === 'approved' ? { ...round.decision, revision: changeRevision(shortcutHead) } : round.decision,
  }] } });
}

function shortcutMissionAtDecision(slug: string, revision: string) {
  const initial = shortcutMission(slug);
  const round = initial.review!.rounds[0];
  return { ...initial, review: { ...initial.review!, rounds: [{ ...round,
    decision: round.decision?.kind === 'approved'
      ? { ...round.decision, revision: changeRevision(revision) }
      : round.decision,
  }] } } as typeof initial;
}

function shortcutPorts(overrides: IntegrateWorkflowPortOverrides = {}) {
  return stubIntegrateWorkflowPorts({
    gates: {
      resolveIntegrationVerificationWorktree: () => '/fixture/mission',
      captureFinalIntegrationTree: () => ({ ok: true, commit: shortcutHead }),
      loadPhaseGates: () => [shortcutGate],
      loadRequirePreIntegration: () => false,
      readGateRun: () => ({ gateRunId: 'gate-run-1', revision: shortcutHead, status: 'passed', current: true,
        carried: null, gates: [shortcutGate], outcomes: [{ ...shortcutGate, exitCode: 0 }] }),
      ...overrides.gates,
    },
    landing: { createAbort: () => new Error('integration aborted'), ...overrides.landing },
    process: { ...overrides.process },
    productConfig: { resolveReviewActionLimit: () => 40, ...overrides.productConfig },
    review: { ...overrides.review },
  });
}

async function runOperatorIntegrationApproval(context: Parameters<typeof publishIntegrationApproval>[0],
  loaded: Awaited<ReturnType<ReturnType<typeof integrationServices>['store']['load']>>,
  services: ReturnType<typeof integrationServices>, ports: Parameters<typeof publishIntegrationApproval>[3], dryRun = false) {
  assert.equal(loaded.kind, 'found');
  if (loaded.kind !== 'found') { return; }
  let humanPass: HumanReviewPass | undefined;
  if (context.approval.operatorApproved || context.approval.reviewerApproved) {
    const round = loaded.mission.review?.rounds.at(-1);
    if (round) {
      humanPass = { missionId: loaded.mission.id, repositoryId: loaded.mission.repositoryId,
        round: round.number, revision: shortcutHead, comment: null };
    }
  }
  const verified = await checkIntegrationVerification(context, loaded, ports, services.operationalHistory ?? {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => humanPass ? [{ eventType: HUMAN_REVIEW_PASS_EVENT,
      eventData: JSON.stringify(humanPass), createdAt: approvedAt }] : [],
    recordHumanReviewPass: async pass => { humanPass = pass; },
  }, undefined, { dryRun, record: true, operatorInvocation: true });
  if (!dryRun && verified?.approval) {
    context.promoteBacklogOnCloseout = loaded.mission.status === 'review';
    const operatorApprovalAt = await publishIntegrationApproval(context, loaded.mission, services, ports, verified.approval);
    await createMissionRecovery(ports).recoverMissionForIntegration(context, { missionServices: services, operatorApprovalAt });
  }
}

function reviewActionLedger(initial = 0) {
  let count = initial;
  const records: ReturnType<typeof reviewActionStarted>[] = [];
  return {
    records,
    reviewActions: {
      countReviewActions: async () => count,
      // Mirrors the durable owner (OperationalHistoryService.recordReviewAction): the same
      // (action, correlation, changeIdentity) replays its existing start.
      recordReviewAction: async (input: ReviewActionStartedInput) => {
        const existing = records.find(record => record.action === input.action
          && record.correlation === input.correlation && record.changeIdentity === input.changeIdentity);
        if (existing) { return existing; }
        const record = reviewActionStarted(input, ++count);
        records.push(record);
        return record;
      },
    },
  };
}

test('eligible integrate records one local human approval transition and preserves the agent statistics (TASK-2859.16)', async () => {
  const initial = shortcutMission();
  const store = inMemoryTransitionStore(initial);
  const lifecycle = new MissionLifecycleService(store);
  const ledger = reviewActionLedger();
  const services = integrationServices({ store, lifecycle, reviewActions: ledger.reviewActions });
  let submissions = 0;
  const ports = shortcutPorts({ review: { submitApproval: async (slug, _message, options) => {
    submissions++;
    assert.equal(slug, initial.id);
    assert.equal(options.revision, shortcutHead);
    return { ok: true };
  } } });
  const context = integrationContext({ slug: 'task-2859.16', missionStatus: 'review', missionReview: initial.review,
    approval: { ok: false, error: 'forgejo-off' } });
  const before = reviewStatistics(initial.review!);
  const loaded = await store.load(initial.id);
  await runOperatorIntegrationApproval(context, loaded, services, ports);
  const integrated = await store.load(initial.id);
  assert.equal(integrated.mission.status, 'integration');
  assert.equal(context.missionStatus, 'integration');
  assert.equal(context.promoteBacklogOnCloseout, true,
    'the review-to-integration shortcut retains the delayed Backlog approval promotion');
  assert.equal(submissions, 1);
  assert.deepEqual(ledger.records.map(record => [record.actionSequence, record.action]), [[1, 'human']],
    'the eligible shortcut records exactly one durable human action before approval');
  assert.equal(store.events.length, 1, 'approval and lifecycle use the existing atomic transition writer once');
  assert.deepEqual(reviewStatistics(integrated.mission.review!), before,
    'the shortcut replays the standing agent decision instead of adding an approval statistic');
  await runOperatorIntegrationApproval(context, integrated, services, ports);
  assert.equal(submissions, 1, 'a replayed integrate cannot submit a second approval');
  assert.equal(store.events.length, 1, 'a replayed integrate cannot write a second lifecycle transition');
  assert.equal(ledger.records.length, 1, 'a replayed integrated mission cannot count another human action');
});

test('operator integration submits approval after the automated action cap (TASK-2859.20, PX-0095.10)', async () => {
  const initial = shortcutMission('task-2859-shortcut-limit');
  const store = inMemoryTransitionStore(initial);
  const ledger = reviewActionLedger(57);
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store), reviewActions: ledger.reviewActions });
  const context = integrationContext({ slug: String(initial.id), missionStatus: 'review', missionReview: initial.review });
  await createIntegrationHumanIntervention()(String(initial.id), 'action limit 40 reached', {
    executionContext: context.executionContext, missionServices: services, revision: shortcutHead, reviewedRevision: shortcutHead,
  });
  let submissions = 0;
  const ports = shortcutPorts({ review: { submitApproval: async () => { submissions++; return { ok: true }; } } });
  await runOperatorIntegrationApproval(context, await store.load(initial.id), services, ports);
  await runOperatorIntegrationApproval(context, await store.load(initial.id), services, ports);
  assert.equal(submissions, 1);
  assert.equal((await store.load(initial.id)).mission.status, 'integration');
  assert.deepEqual(ledger.records.map(record => [record.actionSequence, record.action, record.failureReason]), [[58, 'human', null]]);
});

test('integration action-limit handoff persists the existing review attention state (TASK-2859.20 repair)', async () => {
  const initial = fixtureMission('task-2859-integration-attention', {
    status: 'review', assignee: agentFamily('codex'), review: repeatReview(),
  });
  const store = inMemoryTransitionStore(initial);
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store) });
  const context = integrationContext({ slug: String(initial.id), missionStatus: 'review', missionReview: initial.review });

  const result = await createIntegrationHumanIntervention()(String(initial.id), 'action limit 40 reached', {
    executionContext: context.executionContext,
    missionServices: services,
    revision: shortcutHead,
    reviewedRevision: shortcutHead,
  });

  assert.deepEqual(result, { ok: true });
  const persisted = (await store.load(initial.id)).mission.review;
  assert.equal(persisted?.intervention?.reason, 'action limit 40 reached');
  assert.equal(persisted?.intervention?.requestedBy, 'workflow');
  assert.ok(persisted?.intervention?.requestedAt);
});

test('an approved integration shortcut reports the recorded history failure until operator recovery (PX-0082.09)', async () => {
  const initial = shortcutMission('task-approved-history-stop');
  const store = inMemoryTransitionStore(initial);
  const ledger = reviewActionLedger();
  let historyAvailable = false;
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store), reviewActions: {
    ...ledger.reviewActions,
    recordReviewAction: async input => {
      if (!historyAvailable) { throw new Error('action ledger unavailable'); }
      return ledger.reviewActions.recordReviewAction(input);
    },
  } });
  let submissions = 0;
  const ports = shortcutPorts({
    landing: { createAbort: reason => new Error(reason) },
    review: {
      requestHumanIntervention: createIntegrationHumanIntervention(),
      submitApproval: async () => {
        submissions++;
        const loaded = await store.load(initial.id);
        await store.save({ ...loaded.mission, status: 'integration', closedAt: null }, loaded.version);
        return { ok: true };
      },
    },
  });
  const run = async () => {
    const loaded = await store.load(initial.id);
    const context = integrationContext({ slug: String(initial.id), missionStatus: 'review', missionReview: loaded.mission.review });
    return runOperatorIntegrationApproval(context, loaded, services, ports);
  };
  await assert.rejects(run(), /ACTION_HISTORY_UNAVAILABLE/);
  const stopped = await store.load(initial.id);
  assert.match(stopped.mission.review?.intervention?.reason ?? '', /ACTION_HISTORY_UNAVAILABLE.*action ledger unavailable/);
  assert.deepEqual(stopped.mission.review?.rounds, initial.review?.rounds);

  historyAvailable = true;
  await assert.rejects(run(), /ACTION_HISTORY_UNAVAILABLE.*action ledger unavailable.*px review task-approved-history-stop/);
  assert.equal(submissions, 0);
  assert.equal(ledger.records.length, 0);

  await store.save({ ...stopped.mission, review: resumeReview(stopped.mission.review!) }, stopped.version);
  await run();
  assert.equal(submissions, 1);
  assert.equal(ledger.records.length, 1);
  assert.equal((await store.load(initial.id)).mission.status, 'integration');
});

test('shortcut submits the exact tested revision and provider refusal leaves no local approval (TASK-2859.16)', async () => {
  const initial = shortcutMission('task-2859-provider');
  const store = inMemoryTransitionStore(initial);
  const passes: HumanReviewPass[] = [];
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store), operationalHistory: {
    recordIntegrationValidation: async () => {},
    loadAllByTypeForMission: async () => passes.map(pass => ({ eventType: HUMAN_REVIEW_PASS_EVENT,
      eventData: JSON.stringify(pass), createdAt: approvedAt })),
    recordHumanReviewPass: async pass => { passes.push(pass); },
  } });
  let submittedRevision: string | null = null;
  const ports = shortcutPorts({ review: { submitApproval: async (_slug, _message, options) => {
    submittedRevision = options.revision;
    return { ok: false, diagnostic: 'missing Forgejo token or pull request' };
  } } });
  const context = integrationContext({ slug: 'task-2859-provider', missionStatus: 'review', missionReview: initial.review,
    approval: { ok: true, reviewerApproved: false } });
  await assert.rejects(runOperatorIntegrationApproval(context, await store.load(initial.id), services, ports),
    /integration aborted/);
  assert.equal(submittedRevision, shortcutHead);
  assert.deepEqual(passes, [], 'refused publication cannot leave a durable human pass');
  assert.equal((await store.load(initial.id)).mission.status, 'review');
  assert.equal(store.events.length, 0, 'provider failure cannot leave local approval authority');
});

// TASK-2872.02 SC3: the shortcut's human approval is one durable action per reviewed revision, so a
// retry after the provider refused the submission replays that action and lands, rather than
// spending a second human action on the same approval.
test('retry after a provider refusal replays the one shortcut human action and lands (TASK-2872.02 SC3)', async () => {
  const initial = shortcutMission('task-2872-shortcut-retry');
  const store = inMemoryTransitionStore(initial);
  const ledger = reviewActionLedger();
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store),
    reviewActions: ledger.reviewActions });
  let submissions = 0;
  const ports = shortcutPorts({ review: { submitApproval: async (slug, _message, options) => {
    submissions++;
    if (submissions === 1) { return { ok: false, diagnostic: 'missing Forgejo token or pull request' }; }
    const result = await recordApproval(slug, { comment: 'Integrated by human', revision: options.revision,
      decidedAt: '2026-11-19T11:00:00Z', source: { kind: 'local' } },
    { missionStore: options.missionServices.store, lifecycleService: options.missionServices.lifecycle });
    return result.outcome === 'failed' ? { ok: false, diagnostic: result.diagnostic } : { ok: true };
  } } });
  const approval = { ok: true as const, reviewerApproved: false };
  const sequences = () => ledger.records.map(record => [record.actionSequence, record.action]);

  await assert.rejects(
    runOperatorIntegrationApproval(
      integrationContext({ slug: 'task-2872-shortcut-retry', missionStatus: 'review', missionReview: initial.review, approval }),
      await store.load(initial.id), services, ports),
    /integration aborted/);
  assert.equal((await store.load(initial.id)).mission.status, 'review', 'the refused attempt lands nothing');
  assert.deepEqual(sequences(), [[1, 'human']], 'the refused attempt starts one human action');

  const reloaded = await store.load(initial.id);
  await runOperatorIntegrationApproval(
    integrationContext({ slug: 'task-2872-shortcut-retry', missionStatus: 'review', missionReview: reloaded.mission.review, approval }),
    reloaded, services, ports);
  assert.equal((await store.load(initial.id)).mission.status, 'integration', 'the retry lands the mission');
  assert.deepEqual(sequences(), [[1, 'human']], 'the retry replays that action instead of recording a second one');
  assert.equal(ledger.records[0]!.correlation, `integrate-shortcut:1:${shortcutHead}:${shortcutHead}`,
    'the correlation names the approval cycle for the reviewed revision, not the attempt number');
  assert.equal(store.events.length, 1, 'the retry commits one lifecycle transition');
});

// TASK-2872.02 F4: the replay key carries the decision cycle, so an operator revocation that opens a
// later round on an unchanged revision spends its own human action instead of replaying the old one.
test('a revoked approval re-approved on the same revision records a fresh shortcut human action (TASK-2872.02 SC3)', async () => {
  const slug = 'task-2872-shortcut-revoked';
  const initial = shortcutMission(slug);
  const store = inMemoryTransitionStore(initial);
  const ledger = reviewActionLedger();
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store), reviewActions: ledger.reviewActions });
  const approval = { ok: true as const, reviewerApproved: false };

  // Cycle 1 spends its human action; the provider refuses the submission, so nothing lands.
  await assert.rejects(runOperatorIntegrationApproval(
    integrationContext({ slug, missionStatus: 'review', missionReview: initial.review, approval }),
    await store.load(initial.id), services,
    shortcutPorts({ review: { submitApproval: async () => ({ ok: false, diagnostic: 'missing Forgejo token or pull request' }) } }),
  ), /integration aborted/);
  assert.deepEqual(ledger.records.map(record => [record.actionSequence, record.action]),
    [[1, 'human']], 'the refused cycle starts one human action');

  // The operator stands that approval down, which opens round 2, and a fresh agent approval covers
  // the very same revision; the next shortcut is a new decision cycle on an unchanged change.
  const loaded = await store.load(initial.id);
  const reApproved = applyReviewerCommand(revokeApprovedDecision(loaded.mission.review!, 1, {
    reason: 'operator withdrew the shortcut approval', revokedBy: 'magnus', revokedAt: '2026-11-19T12:00:00Z',
  }), { type: 'approve', revision: changeRevision(shortcutHead), decidedAt: '2026-11-19T12:30:00Z',
    comment: null, source: { kind: 'provider', provider: 'forgejo' } });
  assert.equal(currentReviewRound(reApproved).number, 2, 'revocation opened a new decision cycle');
  await store.save({ ...loaded.mission, review: reApproved }, loaded.version);

  await runOperatorIntegrationApproval(integrationContext({ slug, missionStatus: 'review', missionReview: reApproved, approval }),
    await store.load(initial.id), services, shortcutPorts({ review: { submitApproval: async (submitted, _message, options) => {
      const result = await recordApproval(submitted, { comment: 'Integrated by human', revision: options.revision,
        decidedAt: '2026-11-19T13:00:00Z', source: { kind: 'local' } },
      { missionStore: options.missionServices.store, lifecycleService: options.missionServices.lifecycle });
      return result.outcome === 'failed' ? { ok: false, diagnostic: result.diagnostic } : { ok: true };
    } } }));

  assert.equal((await store.load(initial.id)).mission.status, 'integration', 'the new cycle lands');
  assert.deepEqual(ledger.records.map(record => [record.actionSequence, record.correlation]), [
    [1, `integrate-shortcut:1:${shortcutHead}:${shortcutHead}`],
    [2, `integrate-shortcut:2:${shortcutHead}:${shortcutHead}`],
  ], 'the new cycle records its own human action instead of replaying the withdrawn one');
});

test('recognised post-review bookkeeping preserves shortcut approval coverage (TASK-2859.16 repair)', async () => {
  const initial = shortcutMissionAtDecision('task-2859-bookkeeping', 'b'.repeat(40));
  const store = inMemoryTransitionStore(initial);
  const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store) });
  let submissions = 0;
  let submittedRevision: string | null = null;
  let replayedRevision: string | null = null;
  const ports = shortcutPorts({
    gates: { approvalCoverage: () => ({ kind: 'covers', round: 1, approvedRevision: changeRevision('b'.repeat(40)) }) },
    review: { submitApproval: async (slug, _message, options) => {
      submissions++;
      submittedRevision = options.revision;
      replayedRevision = options.reviewedRevision;
      const result = await recordApproval(slug, { comment: 'Covered bookkeeping', revision: options.reviewedRevision,
        decidedAt: '2026-11-19T11:00:00Z', source: { kind: 'local' } },
      { missionStore: options.missionServices.store, lifecycleService: options.missionServices.lifecycle });
      return result.outcome === 'failed' ? { ok: false, diagnostic: result.diagnostic } : { ok: true };
    } },
  });
  const context = integrationContext({ slug: 'task-2859-bookkeeping', missionStatus: 'review', missionReview: initial.review });
  await runOperatorIntegrationApproval(context, await store.load(initial.id), services, ports);
  assert.equal(submissions, 1);
  assert.equal(submittedRevision, shortcutHead, 'external providers receive the current tested head');
  assert.equal(replayedRevision, 'b'.repeat(40), 'local state replays the revision already covered by review');
  assert.equal((await store.load(initial.id)).mission.status, 'integration');
});

// task-2894: the deadlock on workz task-0010.01. The candidate moved only by a clean rebase, so the agent approval
// still covers it but the recorded tests no longer do, and the policy artifact selects the human action. The
// operator-invoked integrate is the human answer: tests come first through the tests-action owner, then the approval.
function humanSelectingPolicy(): VerificationActionPolicyFactory {
  const parsed = parsePolicyArtifact(syntheticPolicyArtifactV2());
  assert.ok(parsed.ok);
  const artifact = { ...parsed.artifact, vectors: parsed.artifact.vectors.filter(vector => vector.action === 'human') };
  return () => ({
    configuration: { artifact: 'synthetic.json' }, repositoryId: 'repository-1' as never, targetBranch: 'main', operationId: null,
    loadPolicy: () => ({ kind: 'artifact' as const, hash: 'synthetic-hash', artifact }),
    readHistory: async () => ({ ok: true as const, entries: [], record: verificationHistoryRecord([]), tests: 'unobserved' as const }),
    identity: { branchHead: () => shortcutHead, changeIdentity: () => shortcutHead, onlyBookkeepingSince: () => false },
    writer: { recordReviewStartDecision: async () => true, readReviewEntryPin: async () => null,
      resolveReviewEntryPin: async input => reviewEntryPin(input), settleReviewStartOutcomes: async () => 0 },
    readOutcomeFacts: async () => ({ review: null, runs: [] }),
  });
}

async function rebasedCandidateAdmission(options: Partial<Parameters<typeof checkIntegrationVerification>[5]>,
  tests: () => Promise<TestsActionOutcome>, recordRun: { current: boolean }) {
  const slug = 'task-2894-human-approval';
  const initial = shortcutMission(slug);
  const staleRun = { gateRunId: 'old', revision: 'b'.repeat(40), status: 'passed' as const, current: false,
    carried: null, gates: [shortcutGate], outcomes: [{ ...shortcutGate, exitCode: 0 }] };
  const passingRun = { ...staleRun, gateRunId: 'gate-run-2', revision: shortcutHead, current: true };
  const ports = shortcutPorts({ gates: { readGateRun: () => recordRun.current ? passingRun : staleRun } });
  const store = inMemoryTransitionStore(initial);
  const events: string[] = [];
  const outcome = await checkIntegrationVerification(integrationContext({ slug, missionStatus: 'review', missionReview: initial.review }),
    await store.load(initial.id), ports, { recordIntegrationValidation: async () => {},
      loadAllByTypeForMission: async () => [], recordHumanReviewPass: async () => { events.push('human-pass'); } },
    humanSelectingPolicy(), { dryRun: false, record: true, operatorInvocation: true, ...options,
      runTests: async () => { events.push('tests'); return await tests(); } })
    .then(admitted => ({ admitted, error: null as unknown }), (error: unknown) => ({ admitted: null, error }));
  return { ...outcome, events };
}

const passedTests = (recordRun: { current: boolean }) => async (): Promise<TestsActionOutcome> => {
  recordRun.current = true;
  return { kind: 'completed', verdict: 'passed', recorded: false,
    evidence: { gateRunId: 'gate-run-2', revision: shortcutHead, outcomes: [{ ...shortcutGate, exitCode: 0 }] } };
};

test('operator integrate runs the missing tests before the human approval and admits the rebased candidate (task-2894)', async () => {
  const recordRun = { current: false };
  const { admitted, error, events } = await rebasedCandidateAdmission({}, passedTests(recordRun), recordRun);
  assert.equal(error, null);
  assert.deepEqual(events, ['tests'], 'the tests action ran once, through the owned route');
  assert.equal(admitted?.revision, shortcutHead);
  assert.ok(admitted?.approval, 'the operator approval is published for the current revision after the evidence');
});

test('a refused or failed operator tests run aborts before any approval is admitted (task-2894)', async () => {
  for (const [outcome, expected] of [
    [{ kind: 'human-handoff', reason: 'gate-evidence-refused', detail: 'the gate run refused to record evidence' }, /the gate run refused/],
    [{ kind: 'completed', verdict: 'failed', recorded: false, evidence: { gateRunId: 'r', revision: shortcutHead, outcomes: [] } }, /integration tests failed/],
  ] as const) {
    const { admitted, error, events } = await rebasedCandidateAdmission({}, async () => outcome, { current: false });
    assert.equal(admitted, null);
    assert.match(String((error as Error)?.message ?? error), /integration aborted/);
    assert.deepEqual(events, ['tests']);
  }
});

test('integrate dry-run predicts the operator tests-then-approval outcome and records nothing (task-2894)', async () => {
  const recordRun = { current: false };
  const { admitted, error, events } = await rebasedCandidateAdmission({ dryRun: true }, passedTests(recordRun), recordRun);
  assert.equal(admitted, null);
  assert.match(String((error as Error)?.message ?? error), /integration aborted/);
  assert.deepEqual(events, [], 'the dry run ran no tests and recorded no approval');
  assert.equal(recordRun.current, false);
});

test('shortcut refuses stale agent or test evidence before approval submission (TASK-2859.16)', async () => {
  for (const [name, gates, expected] of [
    ['stale agent', {}, /needs current agent review/],
    ['stale tests', { readGateRun: () => ({ gateRunId: 'old', revision: shortcutHead, status: 'passed' as const,
      current: false, carried: null, gates: [shortcutGate], outcomes: [{ ...shortcutGate, exitCode: 0 }] }) },
    /needs current passing tests/],
  ] as const) {
    const slug = `task-2859-${name.replace(' ', '-')}`;
    const initial = name === 'stale agent' ? shortcutMissionAtDecision(slug, 'b'.repeat(40)) : shortcutMission(slug);
    const store = inMemoryTransitionStore(initial);
    let submissions = 0;
    const errors: string[] = [], original = console.error;
    console.error = (...values: unknown[]) => { errors.push(values.join(' ')); };
    try {
      await assert.rejects(runOperatorIntegrationApproval(
        integrationContext({ slug: String(initial.id), missionStatus: 'review', missionReview: initial.review }),
        await store.load(initial.id), integrationServices({ store, lifecycle: new MissionLifecycleService(store) }),
        shortcutPorts({ gates, review: { submitApproval: async () => { submissions++; return { ok: true }; } } }),
      ), /integration aborted/);
    } finally { console.error = original; }
    assert.match(errors.join('\n'), expected);
    assert.equal(submissions, 0);
    assert.equal(store.events.length, 0);
  }
});

test('shortcut preserves the finalized-tree failure instead of requesting another review (TASK-2859.16)', async () => {
  const initial = shortcutMission('task-2859-dirty-tree');
  const store = inMemoryTransitionStore(initial);
  let submissions = 0;
  const errors: string[] = [], original = console.error;
  console.error = (...values: unknown[]) => { errors.push(values.join(' ')); };
  try {
    await assert.rejects(runOperatorIntegrationApproval(
      integrationContext({ slug: 'task-2859-dirty-tree', missionStatus: 'review', missionReview: initial.review }),
      await store.load(initial.id),
      integrationServices({ store, lifecycle: new MissionLifecycleService(store) }),
      shortcutPorts({
        gates: { captureFinalIntegrationTree: () => ({ ok: false,
          error: 'selected execution root is not finalized (dirty tree): /fixture/mission' }) },
        review: { submitApproval: async () => { submissions++; return { ok: true }; } },
      }),
    ), /integration aborted/);
  } finally { console.error = original; }
  assert.match(errors.join('\n'), /selected execution root is not finalized \(dirty tree\): \/fixture\/mission/);
  assert.doesNotMatch(errors.join('\n'), /Run px review/);
  assert.equal(submissions, 0);
  assert.equal(store.events.length, 0);
});

test('provider-disabled dry-run reports shortcut validation instead of claiming recovery parity (TASK-2859.16 review)', () => {
  const initial = shortcutMission('task-2859-dry-run');
  const result = evaluateTaskStatusForIntegration(integrationContext({
    slug: 'task-2859-dry-run', missionStatus: 'review', missionReview: initial.review,
    approval: { ok: true, reviewState: 'APPROVED', source: 'mission-store', providerDisabled: true },
  }), { toVirtual: value => value, toActual: value => value });
  assert.equal(result.ok, true);
  assert.match(result.message, /checks.*agent approval.*passing integration tests/i);
  assert.doesNotMatch(result.message, /recovery would move the Mission to integration/);
});

test('shortcut admits an agent-approved candidate when gates are omitted or preIntegration is empty (px-0119)', async () => {
  for (const [name, config] of [
    ['omitted adapters.gates', { adapters: {} }],
    ['empty preIntegration list', { adapters: { gates: { preIntegration: [] } } }],
  ] as const) {
    const root = mkdtemp('px-0119-gates-');
    try {
      writeFileSync(join(root, 'workflow.config.json'), JSON.stringify(config));
      let gateReads = 0;
      const gates = {
        loadPhaseGates: () => loadPhaseGates(root, 'preIntegration'),
        loadRequirePreIntegration: () => loadRequirePreIntegration(root),
        readGateRun: () => { gateReads++; return null; },
      };
      const slug = `px-0119-${name.replace(/[^a-z]+/gi, '-').toLowerCase()}`;
      const initial = shortcutMission(slug);
      const dryRun = await admission('dry-run', initial, { gates });
      assert.equal(dryRun.refused, false, `${name}: dry run refused: ${dryRun.reason}`);
      assert.deepEqual([dryRun.submissions, dryRun.events, dryRun.status], [0, 0, 'review'],
        `${name}: dry run admits without recording approval or changing lanes`);
      const realRun = await admission('real', initial, { gates });
      assert.equal(realRun.refused, false, `${name}: real run refused: ${realRun.reason}`);
      assert.deepEqual([realRun.submissions, realRun.events, realRun.status], [1, 1, 'integration'],
        `${name}: real operator integration records approval and moves to integration`);
      assert.equal(gateReads, 0, `${name}: an empty plan never reads a gate run receipt`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('an empty gate plan still refuses stale agent review and mandatory gates (px-0119)', async () => {
  const root = mkdtemp('px-0119-refusals-');
  try {
    writeFileSync(join(root, 'workflow.config.json'), JSON.stringify({ adapters: { gates: { preIntegration: [] } } }));
    let gateReads = 0;
    const emptyGates = {
      loadPhaseGates: () => loadPhaseGates(root, 'preIntegration'),
      loadRequirePreIntegration: () => loadRequirePreIntegration(root),
      readGateRun: () => { gateReads++; return null; },
    };
    for (const [name, mission, expected] of [
      ['missing agent review', fixtureMission('px-0119-missing-review', { status: 'review', assignee: agentFamily('codex'), review: null }), /needs current agent review/],
      ['stale agent review', shortcutMissionAtDecision('px-0119-stale-review', 'b'.repeat(40)), /needs current agent review/],
    ] as const) {
      const result = await admission('real', mission, { gates: emptyGates });
      assert.equal(result.refused, true, name);
      assert.match(result.reason, expected, name);
      assert.deepEqual([result.submissions, result.events, result.status], [0, 0, mission.status], `${name}: no approval or lane change`);
    }
    writeFileSync(join(root, 'workflow.config.json'),
      JSON.stringify({ adapters: { gates: { requirePreIntegration: true, preIntegration: [] } } }));
    const mandatory = await admission('dry-run', shortcutMission('px-0119-mandatory'), { gates: {
      loadPhaseGates: () => loadPhaseGates(root, 'preIntegration'),
      loadRequirePreIntegration: () => loadRequirePreIntegration(root),
      readGateRun: () => { gateReads++; return null; },
    } });
    assert.equal(mandatory.refused, true);
    assert.match(mandatory.reason, /Integration tests are mandatory.*adapters\.gates\.requirePreIntegration/);
    assert.deepEqual([mandatory.submissions, mandatory.events, mandatory.status], [0, 0, 'review']);
    assert.equal(gateReads, 0, 'no empty plan reads a gate run receipt');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the existing integration claim serializes concurrent shortcut approval writes (TASK-2859.16)', { timeout: 400 }, async () => {
  const initial = shortcutMission('task-2859-concurrent');
  const store = inMemoryTransitionStore(initial);
  const lifecycle = new MissionLifecycleService(store);
  const services = integrationServices({ store, lifecycle });
  let held = false, submissions = 0, unblock!: () => void, entered!: () => void;
  const blocked = new Promise<void>(resolve => { unblock = resolve; });
  const submissionEntered = new Promise<void>(resolve => { entered = resolve; });
  const ports = shortcutPorts({
    process: { claimIntegration: async () => {
      if (held) { return null; }
      held = true;
      return async () => { held = false; };
    } },
    review: { submitApproval: async (slug, _message, options) => {
      submissions++;
      entered();
      await blocked;
      const result = await recordApproval(slug, { comment: 'Integrated once', revision: options.revision,
        decidedAt: '2026-11-19T11:00:00Z', source: { kind: 'local' } },
      { missionStore: options.missionServices.store, lifecycleService: options.missionServices.lifecycle });
      return result.outcome === 'failed' ? { ok: false, diagnostic: result.diagnostic } : { ok: true };
    } },
  });
  const run = async () => {
    const release = await ports.process.claimIntegration('task-2859-concurrent');
    if (!release) { return 'owned'; }
    try {
      const loaded = await store.load(initial.id);
      await runOperatorIntegrationApproval(
        integrationContext({ slug: 'task-2859-concurrent', missionStatus: loaded.mission.status,
          missionReview: loaded.mission.review }), loaded, services, ports);
      return 'completed';
    } finally { await release(); }
  };
  const first = run();
  await submissionEntered;
  assert.equal(await run(), 'owned');
  unblock();
  assert.equal(await first, 'completed');
  assert.equal(submissions, 1);
  assert.equal(store.events.length, 1);
});

const humanApproved = { ok: true as const, operatorApproved: true, operatorApprovedAt: approvedAt, reviewState: 'APPROVED' };
const staleRun = { gateRunId: 'old', revision: shortcutHead, status: 'passed' as const, current: false, carried: null,
  gates: [shortcutGate], outcomes: [{ ...shortcutGate, exitCode: 0 }] };

/** Run one admission entry, or the integrate admission in dry-run or real mode, for one pass combination; report the refusal text, submissions and lane writes. */
async function admission(entry: 'ordinary' | 'shortcut' | 'dry-run' | 'real', initial: ReturnType<typeof shortcutMission>,
  options: { approval?: typeof humanApproved; gates?: IntegrateWorkflowPortOverrides['gates'] } = {}) {
  const store = inMemoryTransitionStore(initial);
  let submissions = 0;
  const errors: string[] = [], original = console.error;
  console.error = (...values: unknown[]) => { errors.push(values.join(' ')); };
  let refused = false;
  try {
    const context = integrationContext({ slug: String(initial.id), missionStatus: initial.status, missionReview: initial.review,
      approval: options.approval ?? { ok: false, error: 'forgejo-off' } });
    const ports = shortcutPorts({ gates: options.gates, review: { submitApproval: async (slug, _message, submit) => {
      submissions++;
      const result = await recordApproval(slug, { comment: 'Integrated by human', revision: submit.revision,
        decidedAt: '2026-11-19T11:00:00Z', source: { kind: 'local' } },
      { missionStore: submit.missionServices.store, lifecycleService: submit.missionServices.lifecycle });
      return result.outcome === 'failed' ? { ok: false, diagnostic: result.diagnostic } : { ok: true };
    } } });
    const services = integrationServices({ store, lifecycle: new MissionLifecycleService(store) });
    const loaded = await store.load(initial.id);
    try {
      await runOperatorIntegrationApproval(context, loaded, services, ports, entry === 'dry-run');
    } catch { refused = true; }
  } finally { console.error = original; }
  return { refused, reason: errors.join('\n'), submissions, events: store.events.length, status: (await store.load(initial.id)).mission.status };
}

test('ordinary admission with a human approval needs the current agent review; the shortcut needs agent review and tests (px-0074.04)', async () => {
  const current = shortcutMission('px-0074-04-current');
  const stale = shortcutMissionAtDecision('px-0074-04-stale', 'b'.repeat(40));
  const undecided = fixtureMission('px-0074-04-undecided', { status: 'review', assignee: agentFamily('codex'), review: null });
  const noReview = fixtureMission('px-0074-04-active', { status: 'active', assignee: agentFamily('codex'), review: null });
  const accepted = { refused: false, reason: '', submissions: 0, events: 0, status: 'review' };
  assert.deepEqual(await admission('ordinary', current, { approval: humanApproved }), accepted, 'all three current: nothing to refuse, nothing written');
  for (const [name, mission, expected] of [['agent review missing', undecided, /needs current agent review/],
    ['agent review missing on an active lane', noReview, /needs current agent review/],
    ['agent review stale', stale, /needs current agent review/]] as const) {
    const result = await admission('ordinary', mission, { approval: humanApproved });
    assert.equal(result.refused, true, name);
    assert.match(result.reason, expected, name);
    assert.deepEqual([result.submissions, result.events, result.status], [0, 0, mission.status], `${name}: no approval, no lane change`);
  }
  for (const [name, mission, gates, expected] of [
    ['tests missing', current, { readGateRun: () => null }, /needs current passing tests/],
    ['tests stale', current, { readGateRun: () => staleRun }, /needs current passing tests/],
    ['agent review missing', undecided, {}, /needs current agent review/],
    ['agent review stale', stale, {}, /needs current agent review/]] as const) {
    const result = await admission('shortcut', mission, { gates });
    assert.equal(result.refused, true, name);
    assert.match(result.reason, expected, name);
    assert.deepEqual([result.submissions, result.events, result.status], [0, 0, 'review'], `${name}: no approval, no lane change`);
  }
  const shortcut = await admission('shortcut', current);
  assert.deepEqual([shortcut.refused, shortcut.submissions, shortcut.events, shortcut.status], [false, 1, 1, 'integration']);
});

// Review round 1 (F1): `px integrate --dry-run` used to report "recovery would move the Mission to integration" for a combination the real run
// refuses. Both modes now run the same admission at the same point, so the human-facing prediction cannot claim a fact the run contradicts.
test('the integrate dry-run predicts the same human-approval refusal and records no approval (px-0074.04 review F1)', async () => {
  const stale = shortcutMissionAtDecision('px-0074-04-prediction-stale', 'b'.repeat(40));
  const current = shortcutMission('px-0074-04-prediction-current');
  const dryRun = await admission('dry-run', stale, { approval: humanApproved });
  const realRun = await admission('real', stale, { approval: humanApproved });
  for (const [mode, result] of [['dry-run', dryRun], ['real', realRun]] as const) {
    assert.equal(result.refused, true, `${mode} integrate refuses a standing human approval with a stale agent pass`);
    assert.match(result.reason, /needs current agent review/, mode);
    assert.deepEqual([result.submissions, result.events, result.status], [0, 0, 'review'], `${mode}: no approval, no lane change`);
  }
  assert.equal(dryRun.reason, realRun.reason, 'the dry run names the same refusal the real run gives');
  const acceptedDryRun = await admission('dry-run', current);
  assert.deepEqual([acceptedDryRun.refused, acceptedDryRun.submissions, acceptedDryRun.events, acceptedDryRun.status], [false, 0, 0, 'review'],
    'a dry run admits the shortcut without publishing approval or changing lanes');
  const acceptedRealRun = await admission('real', current);
  assert.deepEqual([acceptedRealRun.refused, acceptedRealRun.submissions, acceptedRealRun.events, acceptedRealRun.status], [false, 1, 1, 'integration']);
});

// TASK-2872.02 SC4: with no standing human approval the dry-run previews the shortcut's read-only eligibility too, so a
// stale agent review or missing tests is refused with the real run's reason instead of reported ready.
test('the integrate dry-run refuses a shortcut the real run refuses and records nothing (TASK-2872.02 SC4)', async () => {
  const stale = shortcutMissionAtDecision('task-2872-02-shortcut-stale', 'b'.repeat(40));
  const current = shortcutMission('task-2872-02-shortcut-current');
  for (const [name, mission, gates, expected] of [
    ['stale agent review', stale, {}, /needs current agent review/],
    ['missing tests', current, { readGateRun: () => null }, /needs current passing tests/]] as const) {
    const dryRun = await admission('dry-run', mission, { gates });
    const realRun = await admission('real', mission, { gates });
    for (const [mode, result] of [['dry-run', dryRun], ['real', realRun]] as const) {
      assert.equal(result.refused, true, `${name}: ${mode} refuses`);
      assert.match(result.reason, expected, `${name}: ${mode}`);
      assert.deepEqual([result.submissions, result.events, result.status], [0, 0, 'review'], `${name}: ${mode} records no approval`);
    }
    assert.equal(dryRun.reason, realRun.reason, `${name}: the preview names the real run's refusal`);
  }
});
