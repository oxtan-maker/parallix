// review loop retry contract.
// Related scenarios share imports; each contract keeps its own fixtures.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { settleResumedApproval } from '../../../../src/application/review-loop/entry-route.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { POLL_TIMEOUT, isPollTimeout, type ImplementerArtifactFacts, type ProviderPoll } from '../../../../src/application/ports/review-round.js';
import { assertReviewStatePersisted, readReviewState, ReviewState, writeReviewState } from '../../../../src/adapters/review/review-state.js';
import { createReviewWorkflowAdapter } from '../../../../src/adapters/review/review-workflow-adapter.js';
import { beginReviewPreparation } from '../../../../src/application/review-submission-service.js';
import type { AgentLaunchResult } from '../../../../src/application/ports/agent-launch-result.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { createReviewObservationRecorder } from '../../../../src/adapters/review/review-observation-recording.js';
import { persistReviewingRound } from '../../../../src/adapters/review/review-round-open.js';
import { parseReviewFindings, recordApproval, recordRequestedChanges } from '../../../../src/adapters/review/review-round.js';
import { reviewerResultAttribution } from '../../../../src/adapters/review/reviewer-result-attribution.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore, pendingReview } from '../../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { bindReviewOperatorResume } from '../../../../src/composition/review-operator-resume.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, currentReviewRound, replaceCurrentRound, reviewFindingId, startReview } from '../../../../src/domain/review.js';

test('repair bookkeeping cannot approve a recovered active Mission (TASK-2579)', async () => {
  const slug = 'task-2579';
  const review = pendingReview(slug);
  const round = currentReviewRound(review);
  const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', review, assignee: round.implementer }));
  const worktree = '/fixture/recovered-active';
  const before = await store.load();
  const result = await writeReviewState(slug, { round: round.number, phase: 'approved', disposition: 'APPROVED' },
    worktree, { missionStore: store });
  assert.equal(result.outcome, 'validation-failed');
  assert.ok('diagnostic' in result);
  assert.match(result.diagnostic, /Loop bookkeeping cannot approve the Mission while it is active/);
  assert.deepEqual(await store.load(), before);
  assert.equal(store.mission().status, 'active');
  assert.equal(currentReviewRound(store.mission().review!).decision, null);
});

describe('interrupted review handoff', () => {
  test('continued review prepares an active approved round before resuming verification (PX-0095.11)', async () => {
    const slug = 'px-active-approved-review';
    const review = approvedReview(slug);
    const round = currentReviewRound(review);
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', review, assignee: round.implementer }));
    const worktree = '/fixture/active-approved-review';
    const lifecycle = new MissionLifecycleService(store);
    const persistedLanes: string[] = [];
    let preparations = 0;
    const fake = fakeReviewLoopPorts({ slug, worktree, missionStore: store, lifecycle,
      stateport: {
        read: () => readReviewState(slug, worktree, store),
        persist: async state => {
          persistedLanes.push(store.mission().status);
          assertReviewStatePersisted(await writeReviewState(slug, state, worktree, { missionStore: store }), { slug });
        },
      },
      reviewPreparation: { reviewPreparation: async () => {
        preparations++;
        await beginReviewPreparation(slug, { store, lifecycle });
        return { ok: true };
      } },
    });

    await runReviewLoop({ slug, isContinue: true }, fake.ports);

    assert.equal(preparations, 1);
    assert.equal(store.mission().status, 'review');
    assert.ok(persistedLanes.length > 0);
    assert.ok(persistedLanes.every(lane => lane === 'review'));
    assert.equal(currentReviewRound(store.mission().review!).number, round.number);
    assert.deepEqual(currentReviewRound(store.mission().review!).decision, round.decision);
    assert.deepEqual(fake.launches, []);
  });

  test('replays an active round approval without issuing an integration transition (PX-0095.11)', async () => {
    const slug = 'px-active-review-replay';
    const review = approvedReview(slug);
    const round = currentReviewRound(review);
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'active', review, assignee: round.implementer }));
    const lifecycle = new MissionLifecycleService(store);
    const recorder = createReviewObservationRecorder(slug, () => round.subject.revision, true,
      { missionStore: store, lifecycleService: lifecycle });
    const state = await readReviewState(slug, '/fixture', store);
    assert.ok(state);
    assert.equal(state.phase, 'approved');
    let replayed = 0;
    const fake = fakeReviewLoopPorts({ slug, missionStore: store, lifecycle, stateport: {
      ...recorder,
      recordApproval: async (...args) => { replayed++; return recorder.recordApproval(...args); },
    } });
    const before = await store.load();
    await settleResumedApproval(state, fake.ports);
    assert.equal(replayed, 0, 'scheduled review leaves the boundary to the scheduler');

    await settleResumedApproval(state, { ...fake.ports, policyActions: undefined });

    assert.equal(replayed, 1);
    assert.deepEqual(await store.load(), before);
    assert.deepEqual(store.events, []);
  });

  const slug = 'px-review-handoff';
  const reviewer = agentFamily('claude');
  const implementer = agentFamily('codex');
  for (const withCorrection of [false, true]) {
    test(`resumes the recorded repair before reviewer setup, operator correction=${withCorrection} (PX-0068.02)`, async () => {
      const change = {
        kind: 'pull-request' as const, provider: 'forgejo', id: '996', url: null,
        sourceBranch: `mission/${slug}`, targetBranch: 'main',
      };
      const eligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' });
      const pending = startReview({ revision: changeRevision('reviewed'), change },
        reviewer, implementer, '2026-08-16T13:20:32.869Z', eligibility);
      const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', assignee: implementer, review: pending }));
      const lifecycle = new MissionLifecycleService(store);
      const findings = parseReviewFindings('## F5: Review finding');
      const verdict = await recordRequestedChanges(slug, {
        findings, comment: null, decidedAt: '2026-08-16T13:51:30.650Z',
      }, { missionStore: store, lifecycleService: lifecycle });
      assert.equal(verdict.outcome, 'recorded');
      const before = await store.load();
      const review = before.mission.review!;
      // The interrupted handoff re-entered review, but no implementer
      // response was persisted for its existing request for changes.
      const rounds = replaceCurrentRound(review, { ...currentReviewRound(review), phase: 'reviewing' });
      await store.save({ ...before.mission, status: 'review', closedAt: null, reviewPreparationPending: true, review: { ...review, rounds } },
        before.version);

      const corrected = { id: 'human-inline-comment-26254', summary: 'Operator correction' };
      const recorder = createReviewObservationRecorder(slug, () => 'candidate', true,
        { missionStore: store, lifecycleService: lifecycle });
      let repairFindings: string[] = [];
      let acknowledged = false;
      const worktree = '/fixture/interrupted-review-handoff';
      const fake = fakeReviewLoopPorts({
        slug, worktree, missionStore: store, lifecycle, provider: {},
        preReview: { head: () => 'candidate' },
        stateport: {
          ...recorder,
          read: () => readReviewState(slug, worktree, store),
          persist: async state => {
            assertReviewStatePersisted(await writeReviewState(slug, state, worktree, { missionStore: store }), { slug });
          },
          openRound: async state => (await persistReviewingRound(slug, state, {
            worktree, missionStore: store, log: () => {}, error: () => {},
          })),
        },
        ...(withCorrection ? { humanFeedback: {
          reconcile: async () => acknowledged ? null : {
            state: 'current' as const, disposition: 'REQUEST_CHANGES' as const, approval: false,
            source: 'forgejo:inline-comment:26254', author: 'operator', reason: corrected.summary, findings: [corrected],
          },
          acknowledge: async () => { acknowledged = true; },
        } } : {}),
        agents: { launch: async () => {
          assert.equal(store.mission().status, 'active');
          const decision = currentReviewRound(store.mission().review!).decision;
          assert.equal(decision?.kind, 'changes-requested');
          repairFindings = decision.findings.map(finding => finding.id);
          return { agent: implementer, result: { status: 0 } };
        } },
        artifacts: { consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'BLOCKED' }) },
      });

      await runReviewLoop({ slug, isContinue: true, operatorInvocation: true }, fake.ports);

      assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer']);
      assert.deepEqual(repairFindings, withCorrection ? ['F5', corrected.id] : ['F5']);
      assert.equal(acknowledged, withCorrection);
      assert.equal(currentReviewRound(store.mission().review!).response, null);
    });
  }
});

// Regression provenance: TASK-1221.
describe("stale blocked relaunch", { concurrency: false }, () => {
  /**
   * A `--continue` into a round already in fixing: the provider reports the
   * existing disposition, the implementer launch reports no exit status, and
   * the implementer's artifacts answer the round.
   */
  function continueFixing(slug: string, options: {
    pollDisposition: (_implementer: string, _sinceIso: string) => Promise<ProviderPoll> | ProviderPoll;
    consumeImplementer?: () => Promise<ImplementerArtifactFacts>;
    reviewer?: () => Promise<{ consumed: boolean; ok?: boolean; reviewState?: string }>;
  }) {
    const state = new ReviewState(slug, { reviewer: 'codex', implementer: 'custom', phase: 'fixing', round: 1 });
    const fake = fakeReviewLoopPorts({
      slug,
      state,
      routing: { eligibleFamilies: () => ['codex', 'custom'], nominate: () => 'codex' },
      provider: {
        latestReview: async () => 'REQUEST_CHANGES',
        pollReview: async () => 'REQUEST_CHANGES',
        pollDisposition: async (implementer, sinceIso) => await options.pollDisposition(implementer, sinceIso),
      },
      agents: { launch: async () => ({ agent: 'custom' }) },
      artifacts: {
        consumeImplementer: options.consumeImplementer ?? (async () => ({ consumed: true, ok: true as const, disposition: 'CHANGES_MADE' })),
        ...(options.reviewer ? { consumeReviewer: options.reviewer } : {}),
      },
      // Every read observes a new revision: a reported change is a real one, and the policy can schedule.
      preReview: { head: (() => { let reads = 0; return () => `head-${++reads}`; })() },
    });
    return { fake, state };
  }
  const actOnReview = (fake: ReturnType<typeof fakeReviewLoopPorts>) => fake.launches.filter(launch => launch.role === 'implementer');

  test('a terminal missing implementer disposition retains the blocker for the owning operation (PX-0095.11)', async () => {
    const slug = 'task-missing-disposition';
    const { fake } = continueFixing(slug, {
      pollDisposition: () => null,
      consumeImplementer: async () => ({ consumed: false }),
    });
    await runReviewLoop({ slug, isContinue: true, actionLimit: 40 }, fake.ports);
    assert.deepEqual(fake.exits, [1]);
    assert.deepEqual(fake.stops, ['Implementer custom did not produce an autonomous review disposition.']);
  });

  test('--continue on a round already fixing treats a current human correction as the fixing round (TASK-2675)', async () => {
    const { fake } = continueFixing('task-2675-human-correction', { pollDisposition: () => 'BLOCKED' });
    fake.ports.humanFeedback.reconcile = async () => ({ source: 'forgejo:review:7', author: 'human', state: 'current', disposition: 'REQUEST_CHANGES', approval: false, reason: 'operator correction' as const, findings: [] });
    await runReviewLoop({ slug: 'task-2675-human-correction', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.ok(actOnReview(fake).length > 0, `Expected the implementer to act on the correction; got errors: ${fake.errors.join(' | ')}`);
    assert.ok(!fake.errors.some(m => m.includes('Cannot transition')), fake.errors.join(' | '));
  });

  test('SC1: --continue skip-check BLOCKED re-launches implementer instead of skipping', async () => {
    const { fake } = continueFixing('task-1221-sc1', { pollDisposition: () => 'BLOCKED' });
    await runReviewLoop({ slug: 'task-1221-sc1', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.ok(actOnReview(fake).length > 0, `Expected implementer re-launch (act-on-review) after stale BLOCKED; got launches: ${JSON.stringify(fake.launches)}`);
    assert.ok(fake.logs.some(m => m.includes('Re-launching implementer')), `Expected re-launch log message; got: ${fake.logs.join(' | ')}`);
    assert.ok(!fake.logs.some(m => m.includes('Skipping implementer launch') && m.includes('BLOCKED')), `Should NOT log "Skipping implementer launch" for BLOCKED; got: ${fake.logs.join(' | ')}`);
  });

  test('SC2: Re-launched implementer posts CHANGES_MADE → loop continues to next round', async () => {
    let reviews = 0;
    const { fake } = continueFixing('task-1221-sc2', {
      pollDisposition: () => 'BLOCKED', // skip-check always finds stale BLOCKED
      reviewer: async () => ({ consumed: true, ok: true as const,
        reviewState: ++reviews === 1 ? 'REQUEST_CHANGES' : 'APPROVED' }),
    });
    await runReviewLoop({ slug: 'task-1221-sc2', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.equal(actOnReview(fake).length, 2, `Expected 2 act-on-review launches (re-launch + round 2); got: ${JSON.stringify(fake.launches)}`);
    assert.ok(fake.logs.some(m => m.includes('Re-launching implementer')), `Expected re-launch log in: ${fake.logs.join(' | ')}`);
    assert.ok(fake.logs.some(m => m.includes('implementer made changes') && m.includes('Continuing to round')), `Expected continue-to-next-round message; got: ${fake.logs.join(' | ')}`);
  });

  test("SC3: Re-launched implementer still BLOCKED → loop stops with review preparation", async () => {
    const { fake } = continueFixing('task-1221-sc3', {
      pollDisposition: () => 'BLOCKED',
      consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'BLOCKED' }),
    });
    await runReviewLoop({ slug: 'task-1221-sc3', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.equal(actOnReview(fake).length, 1, `Expected 1 act-on-review re-launch; got: ${JSON.stringify(fake.launches)}`);
    assert.ok(fake.logs.some(m => m.includes('Autonomous review stopped') && m.includes('BLOCKED') && m.includes('Hand off')), `Expected stop/review preparation message; got: ${fake.logs.join(' | ')}`);
    assert.equal(fake.current()?.disposition, 'BLOCKED', 'Disposition should be BLOCKED');
    assert.deepEqual(fake.stops, ['implementer reported BLOCKED'], 'the human escalation is published');
  });

  test('SC4: Non-continue (fresh start) path is unaffected', async () => {
    const fake = fakeReviewLoopPorts({ slug: 'task-1221-sc4', routing: { eligibleFamilies: () => ['codex', 'custom'], nominate: () => 'codex' }, provider: {} });
    await runReviewLoop({ slug: 'task-1221-sc4', actionLimit: 40, dryRun: true }, fake.ports);
    assert.ok(fake.logs.some(m => m.includes('DRY-RUN')), 'Expected DRY-RUN marker in logs');
  });

  test('SC5: PARKED disposition also triggers re-launch (not just BLOCKED)', async () => {
    const { fake } = continueFixing('task-1221-sc5', { pollDisposition: () => 'PARKED' });
    await runReviewLoop({ slug: 'task-1221-sc5', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.ok(actOnReview(fake).length > 0, `Expected implementer re-launch after stale PARKED; got launches: ${JSON.stringify(fake.launches)}`);
    assert.ok(fake.logs.some(m => m.includes('Re-launching implementer')), `Expected re-launch log message for PARKED; got: ${fake.logs.join(' | ')}`);
  });

  test('fixing resume normalizes a rejected historical review before prompting the implementer (TASK-2855 F2)', async () => {
    const slug = 'task-2855-fixing-resume';
    const stale = {
      disposition: 'REQUEST_CHANGES' as const,
      findings: [{ id: 'F22' as never, summary: 'historical round-22 finding', location: null }],
      comment: 'historical round-22 finding', revision: 'round-22-revision',
      decidedAt: '2026-11-14T10:05:00.000Z', actor: 'custom',
      provenance: { slug, round: 22, actor: 'custom', revision: 'round-22-revision' },
    };
    const fake = fakeReviewLoopPorts({
      slug,
      state: new ReviewState(slug, { reviewer: 'custom', implementer: 'codex', round: 26, phase: 'fixing' }),
      routing: { eligibleFamilies: () => ['custom', 'codex'], nominate: () => 'custom' },
      provider: {
        latestReview: async () => stale,
        pollDisposition: async () => 'BLOCKED',
      },
      agents: { launch: async () => ({ agent: 'codex' }) },
      artifacts: { consumeImplementer: async () => ({ consumed: true, ok: true as const, disposition: 'BLOCKED' }) },
      stateport: { recordRequestedChanges: async () => 'ignored' },
      preReview: { head: () => 'observable-head' },
    });

    await runReviewLoop({ slug, isContinue: true, actionLimit: 40 }, fake.ports);

    const launch = fake.launches.find(candidate => candidate.role === 'implementer');
    assert.ok(launch, 'the existing fixing round still launches its implementer');
    assert.equal((launch.prompt as { reviewOutcome?: unknown }).reviewOutcome, 'REQUEST_CHANGES');
    assert.doesNotMatch(JSON.stringify(launch.prompt), /\[object Object\]/);
  });

  test('fixing resumes the durable rejection when the provider observation is malformed (PX-0078.01)', async () => {
    const slug = 'px-9878';
    const startedAt = '2026-11-28T10:00:00.000Z';
    const revision = changeRevision('head-1');
    const reviewer = agentFamily('claude');
    const implementer = agentFamily('codex');
    const findings = [{ id: reviewFindingId('F1'), summary: 'Durable rejection', location: null }];
    const opened = startReview({ revision, change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' } },
      reviewer, implementer, startedAt, ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' }));
    const review = applyReviewerCommand(opened, { type: 'request-changes', revision, findings, comment: null, decidedAt: startedAt });
    const fake = fakeReviewLoopPorts({
      slug, state: new ReviewState(slug, { round: 1, phase: 'fixing', disposition: 'REQUEST_CHANGES', startedAt, reviewer, implementer }),
      missionStore: inMemoryTransitionStore(fixtureMission(slug, { status: 'active', assignee: implementer, review })),
      provider: { latestReview: async () => { throw new Error('Provider change request has no finding or explanation'); } },
      artifacts: { consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'BLOCKED' }) },
    });

    await runReviewLoop({ slug, isContinue: true, operatorInvocation: true, skipReviewPreparation: true }, fake.ports);

    const launch = fake.launches.find(candidate => candidate.role === 'implementer');
    assert.ok(launch, fake.errors.join('\n'));
    assert.ok(fake.logs.some(message => message.includes('Finding F1: Durable rejection')));
  });

  test('Skip-check non-BLOCKED/PARKED disposition still skips (existing behaviour preserved)', async () => {
    const { fake } = continueFixing('task-1221-skip-normal', { pollDisposition: () => 'CHANGES_MADE' });
    await runReviewLoop({ slug: 'task-1221-skip-normal', isContinue: true, actionLimit: 40 }, fake.ports);
    assert.ok(fake.logs.some(m => m.includes('Skipping implementer launch')), `Expected "Skipping implementer launch" for non-blocking disposition; got: ${fake.logs.join(' | ')}`);
    assert.equal(actOnReview(fake).length, 0);
  });

  test('SC1-Fix: Post-relaunch poll uses updated sinceIso, not stale state.startedAt', async () => {
    const pollCalls: string[] = [];
    let consumeCall = 0;
    const { fake, state } = continueFixing('task-1221-sc1-forge-race', {
      pollDisposition: (_implementer, sinceIso) => { pollCalls.push(sinceIso); return 'BLOCKED'; },
      consumeImplementer: async () => (++consumeCall === 1 ? { consumed: false } : { consumed: true, ok: true, disposition: 'BLOCKED' }),
    });
    await runReviewLoop({ slug: 'task-1221-sc1-forge-race', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.equal(actOnReview(fake).length, 1, `Expected 1 act-on-review re-launch; got: ${JSON.stringify(fake.launches)}`);
    assert.ok(fake.logs.some(m => m.includes('Re-launching implementer')), `Expected re-launch log; got: ${fake.logs.join(' | ')}`);
    // The skip-check polls since state.startedAt; the post-relaunch poll since a later instant.
    assert.ok(pollCalls.length >= 2, `Expected >=2 poll calls; got ${pollCalls.length}`);
    assert.ok(new Date(pollCalls.at(-1)!).getTime() > new Date(state.startedAt).getTime(), 'Post-relaunch poll must use a newer sinceIso than state.startedAt');
    assert.ok(fake.logs.some(m => m.includes('Autonomous review stopped') && m.includes('BLOCKED') && m.includes('Hand off')), `Expected stop/review preparation message; got: ${fake.logs.join(' | ')}`);
  });
});

// Regression provenance: TASK-2233.
describe("reviewer non submission bounce", { concurrency: false }, () => {
  // task-2233: a reviewer that produces no outcome must be relaunched through
  // the bounded recovery (ADR 0048) before escalation: one first launch plus
  // the two recovery relaunches = 3 reviewer launches. A null poll result is
  // not a usable outcome and must not end recovery early.

  function silentReviewer(provider: { pollReview: () => Promise<ProviderPoll> } | null) {
    const fake = fakeReviewLoopPorts({
      slug: 'task-9001',
      state: new ReviewState('task-9001', { reviewer: 'custom', implementer: 'custom', round: 1, phase: 'reviewing' }),
      routing: { eligibleFamilies: () => ['custom'], nominate: () => 'custom' },
      reviewPreparation: { reviewPreparation: async () => ({ ok: true as const }) },
      provider,
      artifacts: { consumeReviewer: async () => ({ consumed: false }) },
      output: { exit: (code: number) => { throw new Error(`exit(${code})`); } },
    });
    return fake;
  }
  const reviewerLaunches = (fake: ReturnType<typeof fakeReviewLoopPorts>) => fake.launches.filter(launch => launch.role === 'reviewer').length;

  test('reviewer-non-submission: error fires without completing recovery retries (forgejoEnabled=true, poll returns POLL_TIMEOUT)', async () => {
    const fake = silentReviewer({ pollReview: async () => POLL_TIMEOUT });
    await runReviewLoop({ slug: 'task-9001', actionLimit: 40 }, fake.ports);

    assert.equal(reviewerLaunches(fake), 3, `recovery loop should complete 2 retries before escalation (got ${reviewerLaunches(fake)} reviewer launches)`);
    assert.ok(fake.launches.filter(launch => launch.role === 'reviewer').every(launch => launch.sessionPolicy === 'fresh-ephemeral'),
      'same-family initial and recovery attempts must all use fresh native conversations');
    assert.ok(fake.errors.some(e => e.includes('Recovery dossier for task-9001') && e.includes('Incomplete reviewer artifact')),
      `should escalate with the recovery dossier and incomplete-artifact cause. Errors: ${fake.errors.join(' | ')}`);
    assert.ok(fake.logs.some(l => l.includes('human review required') && l.includes('REVIEWER_ARTIFACT_RETRY_EXHAUSTED')),
      `should log human review escalation with REVIEWER_ARTIFACT_RETRY_EXHAUSTED. Logs: ${fake.logs.join(' | ')}`);
  });

  test('reviewer-non-submission: null poll result breaks recovery loop prematurely (forgejoEnabled=true, poll returns null)', async () => {
    const fake = silentReviewer({ pollReview: async () => null });
    await runReviewLoop({ slug: 'task-9001', actionLimit: 40 }, fake.ports);

    assert.equal(reviewerLaunches(fake), 3, `recovery loop should complete 2 retries even when poll returns null (got ${reviewerLaunches(fake)} reviewer launches)`);
    assert.ok(fake.errors.some(e => e.includes('Recovery dossier for task-9001') && e.includes('Incomplete reviewer artifact')),
      `should escalate with the recovery dossier, not a bare non-submission error. Errors: ${fake.errors.join(' | ')}`);
  });

  test('historical provider findings cannot launch the implementer after recorder rejection (TASK-2855 F4)', async () => {
    const slug = 'task-2855-loop-rejection';
    let rejectedWrites = 0;
    const stale = {
      disposition: 'REQUEST_CHANGES' as const,
      findings: [{ id: 'F22' as never, summary: 'historical round-22 finding', location: null }],
      comment: 'historical round-22 finding', revision: 'round-22-revision',
      decidedAt: '2026-11-14T10:05:00.000Z', actor: 'custom',
      provenance: { slug, round: 22, actor: 'custom', revision: 'round-22-revision' },
    };
    const fake = fakeReviewLoopPorts({
      slug,
      state: new ReviewState(slug, { reviewer: 'custom', implementer: 'codex', round: 26, phase: 'reviewing' }),
      routing: { eligibleFamilies: () => ['custom', 'claude'], nominate: () => 'custom' },
      reviewPreparation: { reviewPreparation: async () => ({ ok: true as const }) },
      provider: { pollReview: async () => stale },
      artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: null }) },
      stateport: {
        recordRequestedChanges: async () => {
          rejectedWrites += 1;
          return 'ignored';
        },
      },
    });

    await runReviewLoop({ slug, actionLimit: 40, reboundsPerRound: 0, skipReviewPreparation: true }, fake.ports);

    assert.ok(rejectedWrites > 0, 'the provider observation reaches the authoritative recorder');
    assert.equal(fake.launches.filter(launch => launch.role === 'implementer').length, 0,
      'an ignored observation cannot launch act-on-review');
    assert.ok(!fake.mirrors.includes('active'), 'an ignored observation cannot mutate the task lane');
  });

  test('historical provider approval cannot approve the task after recorder rejection (TASK-2855 F4)', async () => {
    const slug = 'task-2855-loop-approval-rejection';
    let rejectedWrites = 0;
    const fake = fakeReviewLoopPorts({
      slug,
      state: new ReviewState(slug, { reviewer: 'custom', implementer: 'codex', round: 26, phase: 'reviewing' }),
      routing: { eligibleFamilies: () => ['custom'], nominate: () => 'custom' },
      reviewPreparation: { reviewPreparation: async () => ({ ok: true as const }) },
      provider: { pollReview: async () => ({
        disposition: 'APPROVED', comment: 'historical approval', revision: 'round-22-revision',
        decidedAt: '2026-11-14T10:05:00.000Z', actor: 'custom',
        provenance: { slug, round: 22, actor: 'custom', revision: 'round-22-revision' },
      }) },
      artifacts: { consumeReviewer: async () => ({ consumed: true, ok: true as const, reviewState: null }) },
      stateport: {
        recordApproval: async () => {
          rejectedWrites += 1;
          return 'ignored';
        },
      },
    });

    await runReviewLoop({ slug, actionLimit: 40, reboundsPerRound: 0, skipReviewPreparation: true }, fake.ports);

    assert.equal(rejectedWrites, 1, 'the provider approval reaches the authoritative recorder');
    assert.ok(!fake.mirrors.includes('approved'), 'an ignored approval cannot mutate the task lane');
    assert.equal(fake.current()?.phase, 'reviewing');
    assert.equal(fake.current()?.disposition, 'REBOUNDS_PER_ROUND_EXHAUSTED');
    assert.deepEqual(fake.stops, ['REBOUNDS_PER_ROUND_EXHAUSTED'],
      'an ignored approval enters bounded reviewer recovery instead of ending silently');
  });

  test('reviewer-non-submission: forgejoEnabled=false — recovery loop breaks on null reviewState', async () => {
    const fake = silentReviewer(null);
    await runReviewLoop({ slug: 'task-9001', actionLimit: 40 }, fake.ports);

    assert.equal(reviewerLaunches(fake), 3, `recovery loop should complete 2 retries with forgejoEnabled=false (got ${reviewerLaunches(fake)} reviewer launches)`);
    assert.ok(fake.errors.some(e => e.includes('Recovery dossier for task-9001') && e.includes('Incomplete reviewer artifact')),
      `should escalate with the recovery dossier. Errors: ${fake.errors.join(' | ')}`);
  });

  // ── ADR 0048 mapping: verify isPollTimeout behavior ─────────────────────────

  test('isPollTimeout correctly distinguishes POLL_TIMEOUT from null and undefined', () => {
    assert.equal(isPollTimeout(POLL_TIMEOUT), true, 'POLL_TIMEOUT sentinel should return true');
    assert.equal(isPollTimeout(null), false, 'null should NOT be treated as POLL_TIMEOUT');
    assert.equal(isPollTimeout(undefined), false, 'undefined should NOT be treated as POLL_TIMEOUT');
    assert.equal(isPollTimeout('APPROVED'), false, 'string state should NOT be treated as POLL_TIMEOUT');
  });
});

// Regression provenance: TASK-2679.
describe("human correction on an approved round", { concurrency: false }, () => {
  const correction = { source: 'forgejo:review:9', author: 'human', state: 'current' as const, disposition: 'REQUEST_CHANGES' as const, approval: false, reason: 'corr', findings: [] };

  /** The adapter leaves a correction on an approved round unconsumed; a round that can act consumes it. */
  function approvedRound(slug: string, phase: 'approved' | 'fixing', feedback: Awaited<ReturnType<ReviewLoopPortsFake['ports']['humanFeedback']['reconcile']>>) {
    const state = new ReviewState(slug, { reviewer: 'codex', implementer: 'custom', phase, round: 1 });
    const fake = fakeReviewLoopPorts({
      slug, state,
      routing: { eligibleFamilies: () => ['codex', 'custom'], nominate: () => 'codex' },
      provider: { pollDisposition: async () => 'BLOCKED' },
      agents: { launch: async () => ({ agent: 'custom' }) },
      preReview: { head: () => 'observable-head' },
    });
    fake.ports.humanFeedback.reconcile = async reconciled => {
      if (feedback?.source && reconciled.phase !== 'approved') { reconciled.metadata.humanFeedbackSources = [...new Set([...(reconciled.metadata.humanFeedbackSources as string[] ?? []), feedback.source])]; }
      return feedback;
    };
    return fake;
  }
  type ReviewLoopPortsFake = ReturnType<typeof fakeReviewLoopPorts>;
  const implementerLaunches = (fake: ReviewLoopPortsFake) => fake.launches.filter(launch => launch.role === 'implementer');

  test('a current REQUEST_CHANGES on an approved round stops with review retry guidance and retains the correction (TASK-2679)', async () => {
    const fake = approvedRound('task-2679-approved', 'approved', correction);
    await runReviewLoop({ slug: 'task-2679-approved', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.ok(!fake.errors.some(m => m.includes('Cannot transition')), fake.errors.join(' | '));
    assert.equal(implementerLaunches(fake).length, 0, 'no implementer may launch under an effective approval');
    assert.equal(fake.current()?.phase, 'approved');
    assert.ok(fake.logs.some(m => m.includes('px review task-2679-approved')), fake.logs.join(' | '));
    assert.deepEqual(fake.current()?.metadata.humanFeedbackSources ?? [], [], 'the correction source stays unconsumed for retry');
    assert.deepEqual(fake.stops, ['APPROVED_ROUND_HUMAN_CORRECTION']);
  });

  test('an approved-round correction stays pending until admitted operator recovery (TASK-2679)', async () => {
    const slug = 'task-2679-retry';
    const revision = changeRevision('fixture-revision');
    const approved = applyReviewerCommand(pendingReview(slug), {
      type: 'approve', revision, decidedAt: '2026-08-04T10:30:00Z', comment: null, source: { kind: 'local' },
    });
    const store = inMemoryTransitionStore(fixtureMission(slug, {
      status: 'review', review: approved, assignee: approved.rounds[0].implementer,
    }));
    const observed: string[] = [], acknowledged: string[] = [];
    const revocations: string[] = [];
    const fake = fakeReviewLoopPorts({ slug, missionStore: store, preReview: { head: () => revision },
      humanFeedback: {
        reconcile: async () => { observed.push(correction.source); return correction; },
        acknowledge: async (_state, feedback) => { acknowledged.push(feedback.source); },
      },
    });
    const worktree = fake.ports.worktree;
    fake.ports.state.read = () => readReviewState(slug, worktree, store);
    fake.ports.state.persist = async state => {
      assert.equal((await writeReviewState(slug, state, worktree, { missionStore: store })).outcome, 'committed');
    };
    const request = { slug, isContinue: true, actionLimit: 40 };
    await runReviewLoop(request, fake.ports);
    const stopped = await store.load();
    assert.equal(stopped.mission.status, 'review');
    assert.equal(stopped.mission.review?.intervention?.reason, 'APPROVED_ROUND_HUMAN_CORRECTION');
    assert.deepEqual(observed, [correction.source]);

    await runReviewLoop({ ...request, reset: true }, fake.ports);
    assert.match(fake.errors.join('\n'), /Review entry blocked for task-2679-retry: APPROVED_ROUND_HUMAN_CORRECTION.*px review task-2679-retry/);
    assert.deepEqual(await store.load(), stopped);
    assert.deepEqual(observed, [correction.source], 'an automatic continuation does not re-observe the correction');

    const options = {
      missionStore: store, operatorInvocation: true,
      operatorResume: bindReviewOperatorResume(store, true, {}, async () => ({
        workflow: null, liveness: { workflow: false, coordinator: false, execution: false, reviewer: false },
      })),
      log: () => {}, exit: (code: number) => assert.fail(`operator entry exited ${code}`),
      createEventFn: async () => ({ ok: true, path: null }),
      reviewLoopMechanisms: () => ({ ...fake.ports, approvalRevocation: {
        revoke: async ({ round, reason }: { round: number; reason: string }) => {
          assert.equal(round, 1);
          assert.equal(store.mission().review?.intervention, null);
          revocations.push(reason);
          return { ok: false as const, diagnostic: 'fixture revocation refused' };
        },
      } }),
    };
    await createReviewWorkflowAdapter(options).enter({ kind: 'mutation', slug, args: [slug, '--actor', 'operator'],
      options, executionContext: missionExecutionContext({ missionId: slug, missionWorktree: worktree }) });
    assert.deepEqual(observed, [correction.source, correction.source]);
    assert.deepEqual(revocations, [`Human change request ${correction.source}: ${correction.reason}`]);
    assert.deepEqual(acknowledged, []);
    assert.deepEqual(store.mission().review?.rounds[0].decision, approved.rounds[0].decision);
    assert.equal(implementerLaunches(fake).length, 0);
  });

  test('a human correction revokes the approval on their authority and continues into fixing (TASK-2679)', async () => {
    const fake = approvedRound('task-2679-revoke', 'approved', correction);
    const requests: unknown[] = [];
    const approvalRevocation = {
      revoke: async (request: { round: number; operator: string; reason: string }) => {
        requests.push(request);
        fake.current()!.phase = 'fixing';
        return { ok: true as const };
      },
    } satisfies import("../../../../src/application/ports/approval-revocation.js").ApprovalRevocationPort;
    await runReviewLoop({ slug: 'task-2679-revoke', isContinue: true, actionLimit: 40 }, { ...fake.ports, approvalRevocation });

    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], { round: 1, operator: 'human', reason: 'Human change request forgejo:review:9: corr' });
    assert.ok(implementerLaunches(fake).length > 0, fake.errors.join(' | '));
    assert.deepEqual(fake.stops.filter(reason => reason === 'APPROVED_ROUND_HUMAN_CORRECTION'), []);
    assert.ok(fake.logs.some(m => m.includes('stood down the approval')), fake.logs.join(' | '));
  });

  test('a failed revocation stops with guidance and the diagnostic, keeping the correction (TASK-2679)', async () => {
    const fake = approvedRound('task-2679-revoke-fail', 'approved', correction);
    const approvalRevocation = { revoke: async () => ({ ok: false as const, diagnostic: 'version conflict' }) } satisfies import("../../../../src/application/ports/approval-revocation.js").ApprovalRevocationPort;
    await runReviewLoop({ slug: 'task-2679-revoke-fail', isContinue: true, actionLimit: 40 }, { ...fake.ports, approvalRevocation });

    assert.equal(implementerLaunches(fake).length, 0);
    assert.equal(fake.current()?.phase, 'approved');
    assert.ok(fake.logs.some(m => m.includes('version conflict')) && fake.logs.some(m => m.includes('px review task-2679-revoke-fail')), fake.logs.join(' | '));
    assert.deepEqual(fake.current()?.metadata.humanFeedbackSources ?? [], []);
    assert.deepEqual(fake.stops, ['APPROVED_ROUND_HUMAN_CORRECTION']);
  });

  test('a revocation that leaves the round approved restarts only once, then escalates (TASK-2679)', async () => {
    const fake = approvedRound('task-2679-revoke-loop', 'approved', correction);
    let calls = 0;
    const approvalRevocation = { revoke: async () => { calls++; return { ok: true as const }; } } satisfies import("../../../../src/application/ports/approval-revocation.js").ApprovalRevocationPort;
    await runReviewLoop({ slug: 'task-2679-revoke-loop', isContinue: true, actionLimit: 40 }, { ...fake.ports, approvalRevocation });

    assert.equal(calls, 2);
    assert.equal(implementerLaunches(fake).length, 0);
    assert.deepEqual(fake.stops, ['APPROVED_ROUND_HUMAN_CORRECTION']);
  });

  test('a round already fixing continues without a phase transition (TASK-2679)', async () => {
    const fake = approvedRound('task-2679-fixing', 'fixing', correction);
    await runReviewLoop({ slug: 'task-2679-fixing', isContinue: true, actionLimit: 40 }, fake.ports);

    assert.ok(implementerLaunches(fake).length > 0, fake.errors.join(' | '));
    assert.deepEqual(fake.stops.filter(reason => reason === 'APPROVED_ROUND_HUMAN_CORRECTION'), []);
  });

  test('dismissed or historical feedback is not a current correction on an approved round (TASK-2679)', async () => {
    const dismissed = approvedRound('task-2679-dismissed', 'approved', { ...correction, state: 'dismissed' });
    await runReviewLoop({ slug: 'task-2679-dismissed', isContinue: true, actionLimit: 40 }, dismissed.ports);
    assert.ok(!dismissed.stops.includes('APPROVED_ROUND_HUMAN_CORRECTION'));
    assert.ok(!dismissed.logs.some(m => m.includes('px review task-2679-dismissed')));

    const historical = approvedRound('task-2679-historical', 'approved', null);
    await runReviewLoop({ slug: 'task-2679-historical', isContinue: true, actionLimit: 40 }, historical.ports);
    assert.ok(!historical.stops.includes('APPROVED_ROUND_HUMAN_CORRECTION'));
  });

  test('a persistence failure while stopping keeps the correction retryable (TASK-2679)', async () => {
    const fake = approvedRound('task-2679-persist', 'approved', correction);
    let attempts = 0;
    const persist = fake.ports.state.persist;
    fake.ports.state.persist = async next => {
      if (attempts++ === 0) { throw new Error('disk full'); }
      await persist(next);
    };
    await assert.rejects(runReviewLoop({ slug: 'task-2679-persist', isContinue: true, actionLimit: 40 }, fake.ports), /disk full/);
    assert.equal(implementerLaunches(fake).length, 0);
    assert.deepEqual(fake.current()?.metadata.humanFeedbackSources ?? [], [], 'nothing consumed the correction before the failed write');
  });
});

describe('exited reviewer artifacts', () => {
  test('a typed reviewer quota result stops without artifact-recovery relaunches (TASK-2859.20)', async () => {
    const fake = fakeReviewLoopPorts({
      slug: 'task-reviewer-quota',
      routing: { eligibleFamilies: () => ['claude'], nominate: () => 'claude' },
      agents: { launch: async launch => ({ agent: launch.agent, result: {
        status: 1, failureReason: { version: 1, code: 'agent-quota', source: 'provider' },
      } }) },
      artifacts: { consumeReviewer: async () => assert.fail('a typed launch failure has no artifact to consume') },
    });

    await runReviewLoop({ slug: 'task-reviewer-quota', implementer: 'codex', reviewer: 'claude',
      actionLimit: 40, skipReviewPreparation: true }, fake.ports);

    assert.equal(fake.launches.length, 1);
    assert.deepEqual(fake.stops, ['REVIEWER_LAUNCH_FAILURE']);
  });

  for (const stopReason of [undefined, 'length', 'output-token-limit']) {
    test(`exited reviewer ${stopReason ?? 'normal'} recovers without full provider timeout (TASK-2827)`, async () => {
      const requests: import('../../../../src/application/ports/review-round.js').ProviderPollRequest[] = [];
      const fake = fakeReviewLoopPorts({
        slug: 'task-2827-repro',
        routing: { eligibleFamilies: () => ['codex', 'custom'], nominate: () => 'codex' },
        agents: { launch: async launch => ({ agent: launch.agent, result: { status: 0, stopReason } }) },
        provider: { pollReview: async (_reviewer, _since, request) => { requests.push(request); return POLL_TIMEOUT; } },
        artifacts: { consumeReviewer: async () => ({ consumed: false }) },
      });
      await runReviewLoop({ slug: 'task-2827-repro', actionLimit: 40 }, fake.ports);
      assert.ok(requests.every(request => request.quick === true), `full timeout polls: ${JSON.stringify(requests)}`);
      const warning = fake.logs.findIndex(message => /Incomplete reviewer artifact/.test(message));
      const rebound = fake.logs.findIndex(message => /Bouncing to reviewer/.test(message));
      assert.ok(warning >= 0 && warning < rebound, fake.logs.join(' | '));
      const diagnostics = [...fake.logs, ...fake.errors].join(' | ');
      assert.match(diagnostics, /incomplete.*review.*artifact/i);
      if (stopReason) { assert.match(diagnostics, /output-token-limit/); }
      assert.equal(fake.launches.filter(launch => launch.role === 'reviewer').length, 3);
      assert.match(diagnostics, /px review task-2827-repro/);
    });
  }
});


test('exited reviewer recovery respects the per-round cap and reports its final cause (TASK-2827)', async () => {
  let launches = 0;
  const fake = fakeReviewLoopPorts({
    slug: 'task-2827-cap',
    routing: { eligibleFamilies: () => ['custom'], nominate: () => 'custom' },
    agents: { launch: async launch => ({ agent: launch.agent, result: { status: 0, stopReason: ++launches > 1 ? 'output-token-limit' : 'stop' } }) },
    provider: { pollReview: async () => { assert.fail('exited reviewer must not wait for provider'); } },
  });
  await runReviewLoop({ slug: 'task-2827-cap', actionLimit: 40, reboundsPerRound: 1 }, fake.ports);
  assert.equal(launches, 2);
  assert.deepEqual(fake.stops, ['REBOUNDS_PER_ROUND_EXHAUSTED']);
  assert.match(fake.errors.join(' | '), /Incomplete reviewer artifact.*output-token-limit.*px review task-2827-cap/);
});


test('an already spent round budget still reports the missing artifact cause and recovery command (TASK-2827)', async () => {
  const fake = fakeReviewLoopPorts({
    slug: 'task-2827-spent', provider: {},
    agents: { launch: async launch => ({ agent: launch.agent, result: { status: 0, stopReason: 'output-token-limit' } }) },
  });
  await runReviewLoop({ slug: 'task-2827-spent', actionLimit: 40, reboundsPerRound: 0 }, fake.ports);
  assert.equal(fake.launches.length, 1);
  assert.deepEqual(fake.stops, ['REBOUNDS_PER_ROUND_EXHAUSTED']);
  assert.match(fake.errors.join(' | '), /Incomplete reviewer artifact.*output-token-limit.*px review task-2827-spent/);
});

describe('preferred reviewer runtime fallback authority', () => {
  test('actual fallback reviewer owns persistence, artifacts, telemetry, presentation and continuation', async () => {
    const artifacts: string[] = [];
    const telemetry: Array<{ reviewer?: string; stateReviewer?: string }> = [];
    let providerPolls = 0;
    const fake = fakeReviewLoopPorts({
      slug: 'task-2837-actual-reviewer',
      routing: { eligibleFamilies: () => ['codex', 'vibe', 'custom'], nominate: () => 'codex' },
      agents: {
        launch: async () => ({ agent: 'vibe', result: { status: 0 } }),
        recordStage: async (_role, state, identity) => { telemetry.push({ reviewer: identity.reviewer, stateReviewer: state.reviewer }); },
      },
      provider: { pollReview: async () => { providerPolls++; return POLL_TIMEOUT; } },
      artifacts: {
        consumeReviewer: async reviewer => {
          artifacts.push(reviewer);
          return { consumed: true, ok: true as const, reviewState: 'APPROVED' };
        },
      },
    });

    await runReviewLoop({ slug: 'task-2837-actual-reviewer', implementer: 'custom', reviewer: 'codex', actionLimit: 40, skipReviewPreparation: true }, fake.ports);
    assert.equal(fake.current()?.reviewer, 'vibe');
    assert.deepEqual(artifacts, ['vibe']);
    assert.deepEqual(telemetry, [{ reviewer: 'vibe', stateReviewer: 'vibe' }]);
    assert.equal(providerPolls, 0);
    assert.ok(fake.logs.some(line => line.includes('reviewer fell back from codex to vibe')), fake.logs.join(' | '));
    assert.ok(!fake.mirrors.some(effect => effect.startsWith('assign:')), 'reviewer fallback never changes the Backlog assignee');

    await runReviewLoop({ slug: 'task-2837-actual-reviewer', implementer: 'custom', reviewer: 'codex', isContinue: true, actionLimit: 40, skipReviewPreparation: true }, fake.ports);
    assert.equal(fake.launches.length, 1, 'continuation retains the decided round instead of launching either family again');
    assert.equal(fake.current()?.reviewer, 'vibe');
  });

  test('incomplete artifact recovery never relaunches the blocked preferred family', async () => {
    const fake = fakeReviewLoopPorts({
      slug: 'task-2837-blocked-recovery',
      routing: { eligibleFamilies: () => ['codex', 'vibe', 'custom'], nominate: () => 'codex' },
      agents: { launch: async launch => ({ agent: launch.agent === 'codex' ? 'vibe' : launch.agent, result: { status: 0 } }) },
      artifacts: { consumeReviewer: async () => ({ consumed: false }) },
    });

    await runReviewLoop({ slug: 'task-2837-blocked-recovery', implementer: 'custom', reviewer: 'codex', actionLimit: 40, reboundsPerRound: 1, skipReviewPreparation: true }, fake.ports);
    assert.deepEqual(fake.launches.filter(launch => launch.role === 'reviewer').map(launch => launch.agent), ['codex', 'vibe']);
    assert.equal(fake.current()?.reviewer, 'vibe');
  });

  test('fallback verdict recorded before process exit survives real review-state persistence (TASK-2845)', async () => {
    const slug = 'task-2845';
    const preferred = agentFamily('custom');
    const actual = agentFamily('codex');
    const implementer = agentFamily('claude');
    const revision = changeRevision('repaired-candidate');
    const decidedAt = '2026-11-09T20:52:40.905Z';
    const review = startReview({ revision, change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' } },
      preferred, implementer, '2026-11-09T20:35:00Z', ConfiguredReviewerEligibility.fromReviewStep({ eligible: [preferred, actual], strategy: 'random' }));
    const store = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', review, assignee: implementer }));
    const lifecycle = new MissionLifecycleService(store);
    let artifactConsumes = 0;
    let providerPolls = 0;
    let approvalWrites = 0;
    const fallbackPersists: Array<{ phase: string; reviewer?: string }> = [];
    const worktree = '/fixture/verdict-before-exit';
    const fake = fakeReviewLoopPorts({
      slug, worktree, missionStore: store, lifecycle,
      stateport: {
        read: () => readReviewState(slug, worktree, store),
        openRound: async state => (await persistReviewingRound(slug, state, { worktree, missionStore: store, log: () => {}, error: assert.fail })),
        persist: async next => {
          fallbackPersists.push({ phase: next.phase, reviewer: next.reviewer });
          assertReviewStatePersisted(await writeReviewState(slug, next, worktree, { missionStore: store }), { slug });
        },
        recordApproval: async () => { approvalWrites++; return 'recorded'; },
      },
      routing: { eligibleFamilies: () => [preferred, actual], nominate: () => preferred },
      preReview: { head: () => revision },
      agents: {
        launch: async launch => {
          assert.equal(launch.agent, preferred);
          const result = await recordApproval(slug, { promotion: 'verdict', revision, decidedAt, comment: 'Approved the repaired candidate',
            result: reviewerResultAttribution(actual, { status: 0, sessionId: 'codex-review-fallback' }) }, { missionStore: store, lifecycleService: lifecycle });
          assert.equal(result.outcome, 'recorded');
          return { agent: actual, result: { status: 1 } };
        },
      },
      provider: { pollReview: async () => { providerPolls++; return POLL_TIMEOUT; } },
      artifacts: { consumeReviewer: async () => { artifactConsumes++; return { consumed: false }; } },
    });

    await runReviewLoop({ slug, implementer, reviewer: preferred, actionLimit: 40, skipReviewPreparation: true }, fake.ports);
    const authoritative = currentReviewRound(store.mission().review!);
    assert.equal(authoritative.phase, 'approved');
    assert.equal(authoritative.reviewer, actual);
    assert.equal(authoritative.decision?.revision, revision);
    assert.equal(authoritative.decision?.decidedAt, decidedAt);
    assert.deepEqual(authoritative.reviewerResults?.map(result => result.agentFamily), [actual]);
    assert.deepEqual(fallbackPersists.at(-1), { phase: 'approved', reviewer: actual }, 'the fallback updates the already decided round');
    assert.equal(store.mission().status, 'review');
    assert.deepEqual(store.events, []);
    assert.equal(artifactConsumes, 0, 'the accepted verdict is not consumed a second time');
    assert.equal(providerPolls, 0, 'the accepted verdict cannot produce a duplicate provider decision');
    assert.equal(approvalWrites, 0, 'the already-recorded approval is not written twice');
    assert.ok(!fake.mirrors.some(effect => effect.startsWith('assign:')));
  });

  test('request-changes recorded before process exit cannot restore the preferred reviewer', async () => {
    const slug = 'task-2837-request-changes-before-exit';
    const local = new ReviewState(slug, { reviewer: 'codex', implementer: 'custom', round: 1, phase: 'reviewing' });
    let authoritative = new ReviewState(slug, { ...local });
    const persistedReviewers: Array<string | undefined> = [];
    const fake = fakeReviewLoopPorts({
      slug,
      state: local,
      stateport: {
        read: async () => authoritative,
        openRound: async next => { authoritative = new ReviewState(slug, { ...next }); return { ok: true }; },
        persist: async next => {
          persistedReviewers.push(next.reviewer);
          authoritative = new ReviewState(slug, { ...next });
        },
      },
      routing: { eligibleFamilies: () => ['codex', 'vibe', 'custom'], nominate: () => 'codex' },
      agents: {
        launch: async launch => {
          if (launch.role === 'implementer') { return { agent: 'custom', result: { status: 0 } }; }
          authoritative = new ReviewState(slug, { ...authoritative, phase: 'fixing', disposition: 'REQUEST_CHANGES' });
          return { agent: 'vibe', result: { status: 1 } };
        },
      },
      artifacts: {
        consumeReviewer: async () => ({ consumed: false }),
        consumeImplementer: async () => ({ consumed: true, ok: true, disposition: 'CHANGES_MADE' }),
      },
      preReview: { head: () => 'observable-head' },
    });

    await runReviewLoop({ slug, implementer: 'custom', reviewer: 'codex', actionLimit: 40, skipReviewPreparation: true }, fake.ports);
    assert.equal(authoritative.reviewer, 'vibe');
    assert.ok(persistedReviewers.length > 1, 'the implementer phase performs later bookkeeping writes');
    assert.ok(persistedReviewers.slice(1).every(reviewer => reviewer === 'vibe'), JSON.stringify(persistedReviewers));
  });
});

test('a reviewer recovery launch result is the same AgentLaunchResult the artifact consumer and fallback adoption read (TASK-2846.02)', async () => {
  const launched: AgentLaunchResult[] = [];
  const consumed: Array<AgentLaunchResult | null | undefined> = [];
  const fake = fakeReviewLoopPorts({
    slug: 'task-2846-single-launch-type', provider: {},
    routing: { eligibleFamilies: () => ['codex', 'vibe', 'custom'], nominate: () => 'codex' },
    agents: { launch: async launch => {
      const result: AgentLaunchResult = { agent: launched.length === 0 ? launch.agent : 'vibe', result: { status: 0, stopReason: 'output-token-limit' } };
      launched.push(result);
      return result;
    } },
    artifacts: { consumeReviewer: async (_reviewer, _state, launch) => { consumed.push(launch); return { consumed: false }; } },
  });
  await runReviewLoop({ slug: 'task-2846-single-launch-type', implementer: 'custom', reviewer: 'codex', actionLimit: 40 }, fake.ports);
  assert.ok(launched.length >= 2, 'the recovery rebound launched again');
  assert.ok(consumed.some(launch => launch === launched[0]), 'the consumer reads the launch result unchanged');
  assert.equal(fake.current()?.reviewer, 'vibe', 'the fallback family from the recovery launch result is adopted');
});
