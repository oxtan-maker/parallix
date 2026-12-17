import { recordReviewerResult } from '../../../../src/domain/reviewer-result.js';
import { failureReason, StructuredFailure } from '../../../../src/domain/failure-reason.js';
import { renderReviewLoopEvent } from '../../../../src/adapters/review/review-loop-presentation.js';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { reviewEntryBlock } from '../../../../src/application/review-entry-availability.js';
import type { ReviewerRoutingPort } from '../../../../src/application/ports/review-round.js';
import { agentFamily } from '../../../../src/domain/agents.js';
import { createReviewObservationRecorder } from '../../../../src/adapters/review/review-observation-recording.js';
import { applyReviewStateToReview } from '../../../../src/adapters/review/review-state-mapping.js';
import { createReviewerPolicyStatePort, ReviewState } from '../../../../src/adapters/review/review-state.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { fixtureMission, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { MissionStaleVersion, missionVersion } from '../../../../src/application/domain-ports.js';
import { MissionLifecycleService } from '../../../../src/application/mission-lifecycle-service.js';
import { recordApproval, recordRequestedChanges } from '../../../../src/adapters/review/review-round.js';
import { reviewLoopBindings } from '../../../../src/composition/review-persistence.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { persistReviewerRunAttribution, reviewerResultAttribution } from '../../../../src/adapters/review/reviewer-result-attribution.js';
import { ConfiguredReviewerEligibility, bindPreparedReviewRevision, changeRevision, currentReviewRound, reviewFindingId, reviewStatus, resumeReview, startReview, type Review } from '../../../../src/domain/review.js';
import { planReviewerPolicy, replaceUnavailableReviewer } from '../../../../src/domain/reviewer-policy.js';
import { runReviewerPhase } from '../../../../src/application/review-loop/reviewer-phase.js';
import { establishReviewerPolicy } from '../../../../src/application/review-loop/reviewer-policy.js';
import { tryClassifyReview } from '../../../../src/application/review-classification/classify-review.js';
import { ReviewRound } from '../../../../src/application/review-loop/round.js';
import { distribution, scenario as reviewClassificationScenario } from '../../../helpers/review-classification.js';
import type { ReviewStartFacts } from '../../../../src/application/ports/review-round.js';
import { routing } from './reviewer-selection.cases.js';

test('a failed approval transition directs the operator back through review before integration (PX-0046.03)', () => {
  const errors: string[] = [];
  renderReviewLoopEvent({ kind: 'approval-recovery-guidance', slug: 'px-0058.01' }, { log: () => {}, error: line => errors.push(line) });
  assert.match(errors.join('\n'), /Recovery: px review px-0058\.01; after approval completes, run px integrate px-0058\.01/);
});

// PX-0046.03: availability-aware 2/1/0 reviewer policy through the existing selection and loop owners.
describe('availability-aware reviewer policy (PX-0046.03)', { concurrency: false }, () => {
  const implementer = agentFamily('codex');
  const probe = (eligible: string[], unsupported: ReadonlySet<string>, detail = (family: string) => `${family} unavailable`) => {
    const port = routing(eligible, family => !unsupported.has(family), excluded => {
      const nominee = eligible.find(family => !excluded.has(family));
      if (!nominee) { throw new Error('no eligible reviewer'); }
      return nominee;
    });
    return { eligible: () => eligible, nominate: (excluded: ReadonlySet<string>) => { try { return port.nominate(excluded); } catch { return null; } },
      runnable: (family: string) => ({ supported: port.launcherStatus(family).supported, detail: detail(family) }) };
  };

  // Each Jev case pins the loop's round view to the durable Review; only the phase/disposition pair differs.
  const roundView = (s: ReturnType<typeof reviewClassificationScenario>, view: { phase: 'reviewing' | 'fixing' | 'approved', disposition: 'REQUEST_CHANGES' | 'APPROVED' | null }) => ({
    ...s.context.ports.state, ...createReviewerPolicyStatePort(s.context.slug, s.store),
    read: async () => new ReviewState(s.context.slug, { round: 2, startedAt: currentReviewRound(s.store.mission().review!).startedAt, reviewer: 'claude', implementer: 'codex', ...view }) });

  test('2/1/0 policy table: required approvals follow actual independent availability', () => {
    const two = planReviewerPolicy({ revision: changeRevision('head-1'), implementer, primary: agentFamily('claude'), probe: probe(['codex', 'claude', 'vibe', 'qwen'], new Set()) });
    assert.deepEqual([two.mode, two.requiredApprovals, two.selected, two.independentAvailable, two.fallbackReason], ['two-independent', 2, ['claude', 'vibe'], 2, null]);
    assert.equal(two.revision, 'head-1');

    const one = planReviewerPolicy({ revision: changeRevision('head-1'), implementer, primary: agentFamily('claude'), probe: probe(['codex', 'claude', 'vibe'], new Set(['vibe'])) });
    assert.deepEqual([one.mode, one.requiredApprovals, one.selected, one.independentAvailable], ['one-independent', 1, ['claude'], 1]);
    assert.match(one.fallbackReason ?? '', /only one independent reviewer is available.*vibe: vibe unavailable/);

    const zero = planReviewerPolicy({ revision: changeRevision('head-1'), implementer, primary: implementer, probe: probe(['codex', 'claude', 'vibe'], new Set(['claude', 'vibe'])) });
    assert.deepEqual([zero.mode, zero.requiredApprovals, zero.selected, zero.independentAvailable], ['same-agent', 1, ['codex'], 0]);
    assert.match(zero.fallbackReason ?? '', /same agent reviews in a fresh context/);
    assert.doesNotMatch(JSON.stringify(zero), /human/i, 'no human verdict or waiting state is part of the policy');
  });

  test('an unavailable nominee is replaced by the next eligible family before the requirement is lowered', () => {
    const replaced = planReviewerPolicy({ revision: changeRevision('head-1'), implementer, primary: agentFamily('claude'), probe: probe(['codex', 'claude', 'vibe', 'qwen'], new Set(['vibe'])) });
    assert.deepEqual([replaced.mode, replaced.selected, replaced.unavailable.map(entry => entry.family)], ['two-independent', ['claude', 'qwen'], ['vibe']]);
  });

  test('queued capacity, unknown liveness and telemetry failure details are never read as unavailable', () => {
    for (const detail of ['queued: custom at capacity', 'probe-timeout', 'quota telemetry unreadable', 'silent for 600s']) {
      const policy = planReviewerPolicy({ revision: changeRevision('head-1'), implementer, primary: agentFamily('claude'), probe: probe(['codex', 'claude', 'vibe'], new Set(), () => detail) });
      assert.equal(policy.mode, 'two-independent', detail);
      assert.equal(policy.requiredApprovals, 2, detail);
    }
  });

  /** The real Review authority behind the runner; only agent processes are faked. */
  function serializedRun(options: { eligible: string[]; blocked?: string[]; unsupported?: string[]; launchFails?: string[]; launchErrors?: Record<string, Error>; onLaunchError?: (_reviewer: string) => void; failAfterStart?: string[]; verdicts?: Record<string, 'approve' | 'request-changes'>; skipApprovalFor?: string[]; operatorApproves?: boolean; reroute?: Record<string, string>; spawnedReroute?: Record<string, string>; polled?: boolean; verdictDuringLaunch?: boolean; providerEnabled?: boolean; nativePublication?: boolean; observeStarts?: boolean; progressUnavailableAfterStart?: boolean; launchWait?: (_reviewer: string) => Promise<void>; outputLimited?: string[]; verdictOnRetry?: string }) {
    const slug = 'task-px-0046-03';
    const review = startReview({ change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' }, revision: changeRevision('head-1') },
      agentFamily('claude'), implementer, '2026-11-09T10:00:00.000Z', ConfiguredReviewerEligibility.fromReviewStep({ eligible: options.eligible.map(agentFamily), strategy: 'random' }));
    const memory = inMemoryTransitionStore(fixtureMission(slug, { status: 'review', assignee: implementer, review }));
    let version = missionVersion(1);
    const checkVersion = (expected: typeof version | null | undefined) => {
      if (expected !== version) { throw new MissionStaleVersion(memory.mission().id, expected ?? null, version); }
      version = missionVersion(version + 1);
    };
    // Concurrent verdicts must observe the same stale-write fence as SQLite.
    const store: typeof memory = { ...memory,
      save: async (next, expected) => { checkVersion(expected); return await memory.save(next, expected); },
      saveWithTransition: async (next, expected, event) => { checkVersion(expected); return await memory.saveWithTransition(next, expected, event); },
    };
    const ports = { missionStore: store, lifecycleService: new MissionLifecycleService(store) };
    const unsupported = new Set(options.unsupported ?? []);
    const reviewers: string[] = [];
    let reviewerStarted = false;
    const startRows: ReviewStartFacts[] = [];
    const approvalWrites: unknown[] = [];
    const verdictWrites: unknown[] = [];
    const observationRecorder = createReviewObservationRecorder(slug, (): string | null => fake.ports.preReview.head(), Boolean(options.polled || options.providerEnabled), ports);
    const policyState = createReviewerPolicyStatePort(slug, store);
    let releaseReroute!: () => void;
    const rerouteRecorded = new Promise<void>(resolve => { releaseReroute = resolve; });
    let decisionTail = Promise.resolve();
    const conflictSafe = async (write: () => Promise<Awaited<ReturnType<typeof recordApproval>>>) => {
      const current = decisionTail.then(async () => {
        let result = await write();
        for (let attempt = 1; attempt < 3 && result.outcome === 'failed' && result.kind === 'stale-write'; attempt += 1) { result = await write(); }
        return result;
      });
      decisionTail = current.then(() => {}, () => {});
      return await current;
    };
    const fake = fakeReviewLoopPorts({
      slug,
      missionStore: store, lifecycle: ports.lifecycleService,
      // The durable Review is the policy's evidence: an approved aggregate verdict goes on to the human turn.
      policyActions: {
        select: async () => {
          const status = reviewStatus(store.mission().review!);
          return { action: status === 'approved' ? 'human' : status === 'awaiting-implementation' ? 'repair-agent' : 'agent', failure: null };
        },
        runTests: async () => ({ kind: 'not-selected' as const }),
        rebaseInProgress: () => false,
      },
      routing: { eligibleFamilies: () => options.eligible, launcherStatus: family => ({ supported: !unsupported.has(family), detail: `${family} launcher` }),
        isBlocked: async family => Boolean(options.blocked?.includes(family)),
        nominate: excluded => { const nominee = options.eligible.find(family => !excluded.has(family) && !unsupported.has(family)); if (!nominee) { throw new Error('none'); } return nominee; } },
      stateport: { ...policyState,
        reviewerProgress: async (...args) => {
          if (reviewerStarted && options.progressUnavailableAfterStart) {
            throw new Error('reviewer progress store unavailable after durable launch');
          }
          return await policyState.reviewerProgress(...args);
        },
        replaceReviewer: async (...args) => {
          const policy = await policyState.replaceReviewer(...args);
          if (args[5]) { releaseReroute(); }
          return policy;
        },
        // The loop state mirrors the Review authority: an approved aggregate reads back as an approved round.
        read: async () => {
          const { phase, disposition, reviewer } = currentReviewRound(store.mission().review!);
          return new ReviewState(slug, { round: 1, startedAt: '2026-11-09T10:00:00.000Z', reviewer, implementer: 'codex', phase, disposition });
        },
        ...observationRecorder, recordApproval: async (state: Parameters<typeof observationRecorder.recordApproval>[0], observation: Parameters<typeof observationRecorder.recordApproval>[1]) => {
            approvalWrites.push({ reviewer: state.reviewer, observation });
            return await observationRecorder.recordApproval(state, observation);
          },
        persist: async next => {
          const mission = store.mission(); const round = currentReviewRound(mission.review!);
          await store.save({ ...mission, review: applyReviewStateToReview(mission.review!, { ...(next as ReviewState).toJSON(), round: round.number }) }, (await store.load()).version);
        } },
      ...(options.observeStarts ? { reviewStarts: { observe: async (facts: ReviewStartFacts) => {
        if (!startRows.some(row => row.agentRunId === facts.agentRunId
          && row.verdictCorrelation === facts.verdictCorrelation)) { startRows.push(facts); }
      } } } : {}),
      agents: { launch: async launch => {
        if (launch.role !== 'reviewer') { return { agent: launch.agent, result: { status: 0, sessionId: `${launch.agent}-native-1` } }; }
        if (options.launchErrors?.[launch.agent]) {
          options.onLaunchError?.(launch.agent);
          throw options.launchErrors[launch.agent];
        }
        if (options.launchFails?.includes(launch.agent)) { throw new Error(`${launch.agent} cannot start`); }
        const actual = options.spawnedReroute?.[launch.agent] ?? options.reroute?.[launch.agent] ?? launch.agent;
        reviewers.push(actual);
        if (options.outputLimited?.includes(actual)) {
          // The retried child submits through px review --submit-review, then also stops at its output limit.
          if (options.verdictOnRetry && reviewers.filter(item => item === actual).length === 2) {
            await recordApproval(slug, { comment: null, decidedAt: new Date().toISOString(), revision: options.verdictOnRetry, source: { kind: 'local' }, result: reviewerResultAttribution(actual, { status: 0, sessionId: `${actual}-native-2` }) }, ports);
          }
          return { agent: actual, result: { status: 0, stopReason: 'output-token-limit' } };
        }
        if (options.observeStarts) {
          reviewerStarted = true;
          await launch.onStarted?.({ agent: launch.agent, runId: `${launch.agent}-native-1` });
          if (options.spawnedReroute?.[launch.agent]) {
            await launch.onStarted?.({ agent: actual, runId: `${actual}-native-2` });
          }
        }
        if (options.failAfterStart?.includes(launch.agent)) { throw new Error(`${launch.agent} failed after start`); }
        await options.launchWait?.(actual);
        // These fallback cases publish the fallback child's verdict first,
        // reconcile its identity, then publish the other selected slot.
        if (options.verdictDuringLaunch && Object.values(options.reroute ?? {}).includes(launch.agent)
          && !options.reroute?.[launch.agent]) { await rerouteRecorded; }
        // The child's `px review --submit-review` lands while the launch is still running, attributed to the pre-reroute round reviewer.
        if (options.verdictDuringLaunch) { verdictWrites.push({ requested: launch.agent, actual, result: await conflictSafe(() => recordApproval(slug, { comment: null, decidedAt: new Date().toISOString(), revision: 'head-1', source: { kind: 'local' }, result: reviewerResultAttribution(launch.agent, { status: 0, sessionId: options.nativePublication === false ? undefined : `${actual}-native-1` }) }, ports)) }); }
        return { agent: actual, result: { status: 0, sessionId: `${actual}-native-1` } };
      } },
      ...(options.polled || options.providerEnabled ? { provider: { pollReview: async () => ({ disposition: 'APPROVED' as const, revision: 'head-1', decidedAt: new Date().toISOString(), comment: null }) } } : {}),
      artifacts: { consumeReviewer: async (reviewer, _state, launch) => {
        if (options.polled) { return { consumed: true, ok: true as const, reviewState: null }; }
        if (options.outputLimited?.includes(reviewer)) { return { consumed: false }; }
        if (options.verdictDuringLaunch) { return { consumed: false }; }
        if (options.operatorApproves) { await conflictSafe(() => recordApproval(slug, { comment: 'operator inspected', decidedAt: new Date().toISOString(), source: { kind: 'local' } }, ports)); return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; }
        const verdict = options.verdicts?.[reviewer] ?? 'approve';
        if (verdict === 'approve' && options.skipApprovalFor?.includes(reviewer)) {
          return { consumed: true, ok: true as const, reviewState: 'APPROVED' };
        }
        const input = { comment: null, decidedAt: new Date().toISOString(), revision: 'head-1', source: { kind: 'local' as const }, result: reviewerResultAttribution(reviewer, launch?.result) };
        if (verdict === 'approve') { await conflictSafe(() => recordApproval(slug, input, ports)); return { consumed: true, ok: true as const, reviewState: 'APPROVED' }; }
        await conflictSafe(() => recordRequestedChanges(slug, { comment: null, decidedAt: input.decidedAt, revision: input.revision, result: input.result, findings: [{ id: reviewFindingId('F1'), summary: 'counterexample', location: null }] }, ports));
        return { consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES', reviewFindings: [{ id: 'F1', summary: 'counterexample' }] };
      } },
    });
    return { fake, store, reviewers, startRows, approvalWrites, verdictWrites, slug, run: async (isContinue = false) => await runReviewLoop({ slug, implementer: 'codex', actionLimit: 40, skipReviewPreparation: true, isContinue }, fake.ports) };
  }

  test('an output-limited retry keeps its pending exact-revision approval and the round settles (PX-0078.01)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], outputLimited: ['claude'], verdictOnRetry: 'head-1' });
    await harness.run();
    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual([...harness.reviewers].sort(), ['claude', 'claude', 'vibe'], harness.fake.errors.join('\n'));
    assert.deepEqual(round.reviewerResults?.map(result => result.agentFamily).sort(), ['claude', 'vibe']);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual(harness.fake.stops, []);
  });

  test('a stale-revision verdict from an output-limited retry does not satisfy the round (PX-0078.01)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude'], outputLimited: ['claude'], verdictOnRetry: 'head-0' });
    await harness.run();
    assert.notEqual(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual(currentReviewRound(harness.store.mission().review!).reviewerResults?.map(result => result.revision), ['head-0']);
    assert.equal(harness.reviewers.length, 3, 'the bounded retry budget is spent');
    assert.equal(harness.fake.stops.length, 1);
  });

  test('a settled output-limited peer cannot strand a recorded exact-revision rejection (PX-0082.09)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'custom'], outputLimited: ['custom'], verdicts: { claude: 'request-changes' } });
    await harness.run();

    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual([...harness.reviewers].sort(), ['claude', 'custom', 'custom', 'custom']);
    assert.equal(round.decision?.kind, 'changes-requested');
    assert.equal(round.decision.revision, 'head-1');
    assert.deepEqual(round.decision.findings.map(finding => finding.id), ['F1']);
    assert.deepEqual(round.reviewerPolicy?.selected, ['claude', 'custom']);
    assert.equal(round.reviewerPolicy?.requiredApprovals, 2);
    assert.equal(round.reviewerResults?.length, 1, 'settlement does not fabricate a peer verdict');
    assert.ok(harness.fake.launches.some(launch => launch.role === 'implementer'));
    assert.ok(!harness.fake.stops.includes('REVIEWER_ARTIFACT_RETRY_EXHAUSTED'));
  });

  test('a checkout move during artifact recovery cannot transfer a held rejection (PX-0082.09)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'custom'], outputLimited: ['custom'], verdicts: { claude: 'request-changes' } });
    const launch = harness.fake.ports.agents.launch;
    harness.fake.ports.agents.launch = async options => {
      const result = await launch(options);
      if (harness.reviewers.filter(reviewer => reviewer === 'custom').length === 3) {
        harness.fake.ports.preReview.head = () => 'other-change';
      }
      return result;
    };
    await harness.run();
    assert.equal(currentReviewRound(harness.store.mission().review!).decision, null);
    assert.ok(harness.fake.launches.every(options => options.role === 'reviewer'));
    assert.deepEqual(harness.fake.stops, ['REVIEWER_ARTIFACT_RETRY_EXHAUSTED']);
  });

  test('a failed held-rejection transition preserves the bounded reviewer stop (PX-0082.09)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'custom'], outputLimited: ['custom'], verdicts: { claude: 'request-changes' } });
    harness.store.saveWithTransition = async () => { throw new Error('review lane write unavailable'); };

    await harness.run();

    const mission = harness.store.mission();
    const round = currentReviewRound(mission.review!);
    assert.equal(mission.status, 'review');
    assert.equal(round.decision, null, 'the failed transition cannot leave a partial decision');
    assert.equal(round.reviewerResults?.[0].decision, 'changes-requested');
    assert.equal(round.reviewerResults?.[0].revision, 'head-1');
    assert.equal(mission.review!.intervention?.reason, 'REVIEWER_ARTIFACT_RETRY_EXHAUSTED');
    assert.deepEqual(harness.fake.stops, ['REVIEWER_ARTIFACT_RETRY_EXHAUSTED']);
    assert.ok(harness.fake.launches.every(launch => launch.role === 'reviewer'));
    assert.match(harness.fake.errors.join('\n'), /review lane write unavailable/);
  });

  test('after output-limited exhaustion the assignment follows the reviewer that becomes eligible (PX-0078.01)', async () => {
    const options = { eligible: ['codex', 'claude', 'vibe'], blocked: ['vibe'], outputLimited: ['claude'] };
    const harness = serializedRun(options);
    await harness.run();
    assert.deepEqual(harness.reviewers, ['claude', 'claude', 'claude'], 'genuine exhaustion stays bounded');
    assert.equal(harness.fake.stops.length, 1);
    assert.equal(currentReviewRound(harness.store.mission().review!).reviewer, 'claude');

    options.blocked.splice(0, 1, 'claude');
    // The direct operator acknowledges the stop before the next entry.
    const stopped = await harness.store.load();
    await harness.store.save({ ...harness.store.mission(), review: resumeReview(harness.store.mission().review!) }, stopped.version);
    await harness.run(true);
    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual(harness.reviewers.slice(3), ['vibe'], harness.fake.errors.join('\n'));
    assert.deepEqual([round.reviewer, round.reviewerPolicy?.selected], ['vibe', ['vibe']]);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('a usage-blocked independent reviewer leaves one required approval without a failed launch (PX-0046.03)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'custom'], blocked: ['claude'] });
    await harness.run();
    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual(harness.reviewers, ['custom']);
    assert.deepEqual([round.reviewerPolicy?.requiredApprovals, round.reviewerPolicy?.selected], [1, ['custom']]);
    assert.equal(harness.store.mission().status, 'integration', harness.fake.errors.join('\n'));
  });

  test('resume reduces a saved two-reviewer requirement when the other reviewer becomes usage blocked (PX-0046.03)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'custom'], blocked: ['claude'] });
    const state = await harness.fake.ports.state.read();
    assert.ok(state);
    await harness.fake.ports.state.recordReviewerPolicy(state, planReviewerPolicy({ revision: changeRevision('head-1'),
      implementer, primary: agentFamily('claude'), probe: probe(['codex', 'claude', 'custom'], new Set()) }));
    await recordApproval(harness.slug, { comment: null, decidedAt: '2026-11-09T10:01:00.000Z', revision: 'head-1',
      source: { kind: 'local' }, result: reviewerResultAttribution('custom', { sessionId: 'saved-custom', status: 0 }) },
    { missionStore: harness.store, lifecycleService: new MissionLifecycleService(harness.store) });
    await harness.run(true);
    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(harness.store.mission().status, 'review', harness.fake.errors.join('\n'));
    assert.deepEqual(harness.reviewers, []);
    assert.deepEqual(round.reviewerResults?.map(result => result.publicationId), ['saved-custom']);
    assert.deepEqual([round.reviewerPolicy?.requiredApprovals, round.reviewerPolicy?.selected], [1, ['custom']]);
  });

  test('two available independent reviewers both approve the same revision', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'] });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['claude', 'vibe']);
    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(round.reviewerPolicy?.requiredApprovals, 2);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual(round.reviewerResults?.map(result => [result.agentFamily, result.decision, result.revision]).sort(), [['claude', 'approved', 'head-1'], ['vibe', 'approved', 'head-1']]);
    assert.ok(harness.fake.logs.some(line => /1\/2 claude.*completed.*approved/.test(line)), harness.fake.logs.join(' | '));
    assert.ok(harness.fake.logs.some(line => /2\/2 vibe.*completed.*approved/.test(line)), harness.fake.logs.join(' | '));
    assert.ok(harness.fake.launches.every(launch => launch.sessionPolicy === 'fresh-ephemeral'));
  });

  test('parallel reviewer starts keep distinct restart-stable decision keys (TASK-2859.09 F4)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], observeStarts: true });
    await harness.run();
    const initial = harness.startRows.map(row =>
      [row.actualAction, row.verdictCorrelation, row.agentRunId]);
    assert.deepEqual(initial, [
      ['agent', 'review:1:agent:claude-verdict', 'claude-native-1'],
      ['agent', 'review:1:agent:vibe-verdict', 'vibe-native-1'],
      ['human', 'review:1:human-verdict', null],
    ]);
    await harness.run(true);
    assert.deepEqual(harness.startRows.map(row =>
      [row.actualAction, row.verdictCorrelation, row.agentRunId]), initial);
    assert.deepEqual(harness.reviewers, ['claude', 'vibe']);
  });

  test('a launcher reroute records both durable starts in the requested policy slot (TASK-2859.09 F6)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], observeStarts: true,
      spawnedReroute: { claude: 'qwen' }, progressUnavailableAfterStart: true });
    await harness.run();
    const starts = harness.startRows
      .filter(row => row.actualAction === 'agent')
      .map(row => [row.verdictCorrelation, row.agentRunId]);
    assert.deepEqual(starts, [
      ['review:1:agent:claude-verdict', 'claude-native-1'],
      ['review:1:agent:vibe-verdict', 'vibe-native-1'],
      ['review:1:agent:qwen-verdict', 'qwen-native-2'],
    ]);
  });

  test('an off-mode replacement cannot be blocked by observation identity (TASK-2859.09 F9)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], skipApprovalFor: ['vibe'] });
    const state = await harness.fake.ports.state.read();
    assert.ok(state);
    await harness.fake.ports.state.recordReviewerPolicy(state, planReviewerPolicy({ revision: changeRevision('head-1'),
      implementer, primary: agentFamily('claude'), probe: probe(['codex', 'claude', 'vibe', 'qwen'], new Set()) }));
    await recordApproval(harness.slug, { comment: null, decidedAt: '2026-11-09T10:01:00.000Z', revision: 'head-1',
      source: { kind: 'local' }, result: reviewerResultAttribution('claude', { sessionId: 'saved-claude', status: 0 }) },
    { missionStore: harness.store, lifecycleService: new MissionLifecycleService(harness.store) });
    await harness.run(true);
    assert.deepEqual(harness.reviewers, ['vibe', 'qwen']);
    assert.equal(harness.store.mission().status, 'integration', harness.fake.errors.join('\n'));
    assert.deepEqual(harness.startRows, []);
  });

  test('a same-slot replacement reports both durable run identities (TASK-2859.09 F10)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], observeStarts: true,
      failAfterStart: ['claude'] });
    await harness.run();
    assert.equal(harness.store.mission().status, 'integration', harness.fake.errors.join('\n'));
    assert.deepEqual(harness.reviewers, ['claude', 'vibe', 'qwen']);
    assert.deepEqual(harness.startRows.filter(row => row.actualAction === 'agent')
      .map(row => [row.verdictCorrelation, row.agentRunId]), [
      ['review:1:agent:claude-verdict', 'claude-native-1'],
      ['review:1:agent:vibe-verdict', 'vibe-native-1'],
      ['review:1:agent:qwen-verdict', 'qwen-native-1'],
    ]);
  });

  test('two admitted reviewers overlap against one verified revision in fresh isolated sessions (PX-0046.04)', async () => {
    const releases = new Map<string, () => void>();
    let releaseImmediately = false;
    let entered = 0;
    let releaseEntered!: () => void;
    const bothEntered = new Promise<void>(resolve => { releaseEntered = resolve; });
    const harness = serializedRun({
      eligible: ['codex', 'claude', 'vibe'],
      launchWait: async reviewer => {
        entered += 1;
        if (entered === 2) { releaseEntered(); }
        if (releaseImmediately) { return; }
        await new Promise<void>(resolve => { releases.set(reviewer, resolve); });
      },
    });
    const running = harness.run();
    const overlapped = await Promise.race([
      bothEntered.then(() => true),
      new Promise<false>(resolve => { setTimeout(() => resolve(false), 40); }),
    ]);
    releaseImmediately = true;
    for (const release of releases.values()) { release(); }
    await running;

    assert.equal(overlapped, true, 'the second admitted reviewer starts before the first one completes');
    assert.deepEqual([...harness.reviewers].sort(), ['claude', 'vibe']);
    assert.ok(harness.fake.launches.every(launch => launch.waitForCapacity), 'selected parallel slots queue for capacity');
    assert.ok(harness.fake.launches.every(launch => launch.exclude.includes(launch.agent === 'claude' ? 'vibe' : 'claude')),
      'each launch excludes the reviewer assigned to the other slot');
    assert.ok(harness.fake.launches.every(launch => launch.sessionPolicy === 'fresh-ephemeral'));
    assert.ok(harness.fake.launches.every(launch => launch.prompt?.reviewBaseline === 'baseline'));
    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(round.reviewerPolicy?.revision, 'head-1');
    assert.deepEqual(round.reviewerResults?.map(result => result.revision), ['head-1', 'head-1']);
  });

  test('queued reviewer capacity remains required and joins the active same-revision review when admitted (PX-0046.04)', async () => {
    let releaseQueued!: () => void;
    const queued = new Promise<void>(resolve => { releaseQueued = resolve; });
    let firstFinished = false;
    const harness = serializedRun({
      eligible: ['codex', 'claude', 'vibe'],
      launchWait: async reviewer => {
        if (reviewer === 'vibe') { await queued; }
        if (reviewer === 'claude') { firstFinished = true; }
      },
    });
    const running = harness.run();
    await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.equal(firstFinished, true, 'the admitted reviewer can finish while the other reviewer remains queued');
    const pending = currentReviewRound(harness.store.mission().review!).reviewerPolicy;
    assert.deepEqual([pending?.mode, pending?.requiredApprovals, pending?.selected], ['two-independent', 2, ['claude', 'vibe']]);
    releaseQueued();
    await running;
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('out-of-order conflicting completions retain blockers and separately attributed results (PX-0046.04)', async () => {
    const harness = serializedRun({
      eligible: ['codex', 'claude', 'vibe'],
      verdicts: { claude: 'approve', vibe: 'request-changes' },
      launchWait: async reviewer => {
        if (reviewer === 'claude') { await new Promise<void>(resolve => { setTimeout(resolve, 20); }); }
      },
    });
    await harness.run();

    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(round.decision?.kind, 'changes-requested', JSON.stringify({ round, status: harness.store.mission().status, errors: harness.fake.errors, stops: harness.fake.stops }));
    assert.deepEqual(round.reviewerResults?.map(result => [result.agentFamily, result.decision]), [
      ['vibe', 'changes-requested'],
      ['claude', 'approved'],
    ]);
    assert.deepEqual(round.decision?.kind === 'changes-requested' ? round.decision.findings.map(finding => finding.summary) : [], ['counterexample']);
    assert.notEqual(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('concurrent reviewers with colliding local finding ids publish distinct deterministic blockers (PX-0046.04)', async () => {
    const harness = serializedRun({
      eligible: ['codex', 'claude', 'vibe'],
      verdicts: { claude: 'request-changes', vibe: 'request-changes' },
    });
    await harness.run();

    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(round.decision?.kind, 'changes-requested', JSON.stringify({ round, status: harness.store.mission().status, errors: harness.fake.errors, stops: harness.fake.stops }));
    const findings = round.decision?.kind === 'changes-requested' ? round.decision.findings : [];
    assert.equal(findings.length, 2);
    assert.equal(new Set(findings.map(finding => finding.id)).size, 2);
    assert.deepEqual(round.reviewerResults?.map(result => result.agentFamily).sort(), ['claude', 'vibe']);
  });

  test('one genuinely available independent reviewer requires one approval and records why', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], unsupported: ['vibe'] });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['claude']);
    const policy = currentReviewRound(harness.store.mission().review!).reviewerPolicy;
    assert.deepEqual([policy?.mode, policy?.requiredApprovals, policy?.independentAvailable], ['one-independent', 1, 1]);
    assert.match(policy?.fallbackReason ?? '', /vibe/);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.ok(harness.fake.logs.some(line => /Reviewer policy: one-independent; 1 approval required/.test(line)), harness.fake.logs.join(' | '));
  });

  test('zero independent reviewers run the same agent in a fresh context with no human gate', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], unsupported: ['claude', 'vibe'] });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['codex']);
    assert.equal(harness.fake.launches[0].sessionPolicy, 'fresh-ephemeral');
    const policy = currentReviewRound(harness.store.mission().review!).reviewerPolicy;
    assert.deepEqual([policy?.mode, policy?.requiredApprovals], ['same-agent', 1]);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual(harness.fake.stops, [], 'no waiting-for-human escalation is raised');
  });

  test('a reviewer that cannot launch is replaced by an eligible family before the requirement drops', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], launchFails: ['claude'] });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['vibe', 'qwen']);
    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(round.reviewerPolicy?.requiredApprovals, 2, 'a replacement keeps the two-approval requirement');
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('with no replacement the requirement drops to one only after the lost reviewer was attempted', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], launchFails: ['vibe'] });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['claude']);
    const policy = currentReviewRound(harness.store.mission().review!).reviewerPolicy;
    assert.deepEqual([policy?.mode, policy?.requiredApprovals], ['one-independent', 1]);
    assert.match(policy?.fallbackReason ?? '', /vibe: vibe cannot start/);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('when both independent launchers fail the fresh same-agent fallback runs instead of escalating (PX-0046.03 H65)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], launchFails: ['claude', 'vibe'] });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['codex']);
    const policy = currentReviewRound(harness.store.mission().review!).reviewerPolicy;
    assert.deepEqual([policy?.mode, policy?.requiredApprovals, policy?.selected], ['same-agent', 1, ['codex']]);
    assert.match(policy?.fallbackReason ?? '', /claude: claude cannot start/);
    assert.match(policy?.fallbackReason ?? '', /vibe: vibe cannot start/);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual(harness.fake.stops, []);
  });

  test('supported Jev approval replaces one selected reviewer before the remaining general verdict (PX-0078.01 regression)', async () => {
    const s = reviewClassificationScenario();
    s.context.state.startedAt = currentReviewRound(s.store.mission().review!).startedAt;
    const awaiting = reviewStatus(s.store.mission().review!) === 'awaiting-implementation';
    const context = { ...s.context, ports: { ...s.context.ports, state: roundView(s, { phase: awaiting ? 'fixing' : 'reviewing', disposition: awaiting ? 'REQUEST_CHANGES' : null }),
      routing: routing(['codex', 'claude', 'vibe'], () => true, excluded => excluded.has('claude') ? 'vibe' : 'claude'),
      artifacts: { ...s.context.ports.artifacts,
        consumeReviewer: async (reviewer: string) => {
          await recordRequestedChanges(s.context.slug, { comment: null, decidedAt: '2026-10-06T00:01:00Z', revision: 'b'.repeat(40),
            result: reviewerResultAttribution(reviewer, { status: 0, sessionId: `${reviewer}-run` }),
            findings: [{ id: reviewFindingId('F-new'), summary: 'remaining reviewer found a regression', location: null }] },
          { missionStore: s.store, lifecycleService: new MissionLifecycleService(s.store) });
          return { consumed: true, ok: true as const, reviewState: 'REQUEST_CHANGES', reviewFindings: [{ id: 'F-new', summary: 'remaining reviewer found a regression' }] };
        } } } };
    const outcome = await runReviewerPhase(context, new ReviewRound(2, context));
    const policy = currentReviewRound(s.store.mission().review!).reviewerPolicy;
    assert.deepEqual([policy?.mode, policy?.requiredApprovals, policy?.selected], ['two-independent', 2, ['claude', 'vibe']]);
    assert.deepEqual(s.published, ['clear'], 'the exact-revision Jev approval is published before general review');
    assert.equal(policy?.classifierApproval?.source.identity, 'jev');
    assert.deepEqual(s.launches.map(launch => launch.agent), ['claude'], 'Jev replaces one selected general reviewer');
    assert.deepEqual(outcome, { reviewState: 'REQUEST_CHANGES' }, 'the remaining general reviewer can still reject the round');
    assert.equal(currentReviewRound(s.store.mission().review!).decision?.kind, 'changes-requested');
  });

  test('a pre-existing exact-revision negative cannot be replaced by Jev (PX-0078.01)', async () => {
    const s = reviewClassificationScenario();
    const round = currentReviewRound(s.store.mission().review!);
    (round as { reviewerPolicy?: unknown; reviewerResults?: unknown }).reviewerPolicy = { revision: changeRevision('b'.repeat(40)), mode: 'two-independent', requiredApprovals: 2,
      selected: ['claude', 'vibe'], independentAvailable: 2, unavailable: [], fallbackReason: null };
    (round as { reviewerResults?: unknown }).reviewerResults = [{ publicationId: 'vibe-negative', reviewerId: 'vibe', agentFamily: 'vibe', revision: changeRevision('b'.repeat(40)),
      decision: 'changes-requested', findings: [{ id: reviewFindingId('F-negative'), summary: 'counterexample', location: null }], outcome: 'completed', status: 0, publishedAt: '2026-10-06T00:00:30Z' }];
    assert.equal(await tryClassifyReview(s.context, s.round), null);
    assert.deepEqual(s.published, []);
    assert.equal(s.attempts[0].reason, 'reviewer-requirement-unmet');
    assert.equal(currentReviewRound(s.store.mission().review!).reviewerPolicy?.classifierApproval, undefined);
  });

  test('a restarted joint round reuses Jev evidence and approves after only the remaining reviewer (PX-0078.01)', async () => {
    const s = reviewClassificationScenario();
    s.context.state.startedAt = currentReviewRound(s.store.mission().review!).startedAt;
    const approved = reviewStatus(s.store.mission().review!) === 'approved';
    const state = roundView(s, { phase: approved ? 'approved' : 'reviewing', disposition: approved ? 'APPROVED' : null });
    const context = { ...s.context, ports: { ...s.context.ports, state,
      routing: routing(['codex', 'claude', 'vibe'], () => true, excluded => excluded.has('claude') ? 'vibe' : 'claude'),
      artifacts: { ...s.context.ports.artifacts, consumeReviewer: async (reviewer: string) => {
        await recordApproval(s.context.slug, { comment: null, decidedAt: '2026-10-06T00:01:00Z', revision: 'b'.repeat(40),
          source: { kind: 'local' }, result: reviewerResultAttribution(reviewer, { status: 0, sessionId: `${reviewer}-run` }) },
        { missionStore: s.store, lifecycleService: new MissionLifecycleService(s.store) });
        return { consumed: true, ok: true as const, reviewState: 'APPROVED' };
      } } } };
    const beforeRestart = new ReviewRound(2, context);
    await establishReviewerPolicy(context, beforeRestart);
    assert.equal(await tryClassifyReview(context, beforeRestart), null);
    assert.equal(currentReviewRound(s.store.mission().review!).reviewerPolicy?.classifierApproval?.source.identity, 'jev');

    const outcome = await runReviewerPhase({ ...context, isContinue: true }, new ReviewRound(2, context));
    const round = currentReviewRound(s.store.mission().review!);
    assert.deepEqual(s.published, ['clear'], 'restart does not call or publish Jev twice');
    assert.deepEqual(s.launches.map(launch => launch.agent), ['claude']);
    assert.deepEqual(round.reviewerResults?.map(result => result.agentFamily), ['claude']);
    assert.equal(round.decision?.kind, 'approved');
    assert.deepEqual(outcome, { outcome: 'approved' });
  });

  test('Jev satisfies a one-independent policy without launching that reviewer (PX-0078.01)', async () => {
    const s = reviewClassificationScenario();
    s.context.state.startedAt = currentReviewRound(s.store.mission().review!).startedAt;
    const approved = reviewStatus(s.store.mission().review!) === 'approved';
    const context = { ...s.context, ports: { ...s.context.ports, state: roundView(s, { phase: approved ? 'approved' : 'reviewing', disposition: approved ? 'APPROVED' : null }),
      routing: routing(['codex', 'claude'], () => true, () => 'claude') } };
    const outcome = await runReviewerPhase(context, new ReviewRound(2, context));
    const round = currentReviewRound(s.store.mission().review!);
    assert.deepEqual([round.reviewerPolicy?.mode, round.reviewerPolicy?.independentAvailable], ['one-independent', 1]);
    assert.equal(round.reviewerPolicy?.classifierApproval?.replacedReviewer, 'claude');
    assert.equal(round.decision?.classifier?.identity, 'jev');
    assert.deepEqual(s.launches, []);
    assert.deepEqual(outcome, { outcome: 'approved' });
  });

  test('availability degradation retains the one-reviewer Jev substitution boundary (PX-0078.01)', async () => {
    const s = reviewClassificationScenario();
    const round = currentReviewRound(s.store.mission().review!);
    (round as { reviewerPolicy?: unknown }).reviewerPolicy = { revision: changeRevision('b'.repeat(40)), mode: 'two-independent', requiredApprovals: 2,
      selected: ['claude', 'vibe'], independentAvailable: 2, unavailable: [], fallbackReason: null };
    assert.equal(await tryClassifyReview(s.context, s.round), null);
    const review = s.store.mission().review!;
    const degraded = replaceUnavailableReviewer(review, changeRevision('b'.repeat(40)), agentFamily('claude'), 'launcher missing',
      { eligible: () => [], nominate: () => null, runnable: () => ({ supported: false, detail: 'missing' }) });
    assert.deepEqual([degraded?.mode, degraded?.requiredApprovals, degraded?.selected], ['one-independent', 1, ['vibe']]);
    assert.equal(degraded?.classifierApproval?.replacedReviewer, 'vibe', 'the authorized one-reviewer case needs no general launch');
  });

  test('supported Jev changes requested returns every original obligation without a general launch (PX-0078.01)', async () => {
    const s = reviewClassificationScenario();
    s.classifier.decision.decide = async () => ({ provider: 'typesafe', model: 'jev', answers: { resolution: {
      type: 'choice', selected: 'does_not_address', probabilities: distribution('does_not_address', 0.89), confidence: 0.9,
    } } });
    s.context.state.startedAt = currentReviewRound(s.store.mission().review!).startedAt;
    const context = { ...s.context, ports: { ...s.context.ports, state: { ...s.context.ports.state, ...createReviewerPolicyStatePort(s.context.slug, s.store) },
      routing: routing(['codex', 'claude', 'vibe'], () => true, excluded => excluded.has('claude') ? 'vibe' : 'claude') } };
    const original = s.store.mission().review!.rounds.at(-2)!.decision!;
    const outcome = await runReviewerPhase(context, new ReviewRound(2, context));
    const decision = currentReviewRound(s.store.mission().review!).decision!;
    assert.deepEqual(s.published, ['implementer']);
    assert.deepEqual(s.launches, []);
    assert.equal(decision.kind, 'changes-requested');
    assert.deepEqual(decision.kind === 'changes-requested' ? decision.findings : [], original.kind === 'changes-requested' ? original.findings : []);
    assert.deepEqual(outcome, { reviewState: 'REQUEST_CHANGES' });
  });

  test('a negative verdict is decisive after every admitted reviewer settles', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], verdicts: { claude: 'request-changes' } });
    await harness.run();
    assert.deepEqual([...harness.reviewers].sort(), ['claude', 'vibe']);
    assert.equal(currentReviewRound(harness.store.mission().review!).decision?.kind, 'changes-requested');
  });

  test('an operator-directed approval decides the round after admitted launches settle', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], operatorApproves: true });
    await harness.run();
    assert.deepEqual([...harness.reviewers].sort(), ['claude', 'vibe']);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('a provider-polled approval is attributed and cannot decide a round that still owes a second approval (PX-0046.03)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], polled: true });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['claude', 'vibe']);
    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(round.reviewerPolicy?.requiredApprovals, 2);
    assert.deepEqual(round.reviewerResults?.map(result => [result.agentFamily, result.decision]), [['claude', 'approved'], ['vibe', 'approved']], JSON.stringify({ round, approvalWrites: harness.approvalWrites, errors: harness.fake.errors, logs: harness.fake.logs, stops: harness.fake.stops }));
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual(harness.fake.stops, []);
  });

  test('a continued provider approval launches the outstanding reviewer before mirroring approval (PX-0046.03 F10)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], polled: true });
    const state = await harness.fake.ports.state.read();
    assert.ok(state);
    await harness.fake.ports.state.recordReviewerPolicy(state, planReviewerPolicy({
      revision: changeRevision('head-1'), implementer, primary: agentFamily('claude'),
      probe: probe(['codex', 'claude', 'vibe'], new Set()),
    }));
    await recordApproval(harness.slug, {
      comment: null, decidedAt: new Date().toISOString(), revision: 'head-1', source: { kind: 'local' },
      result: reviewerResultAttribution('claude', { status: 0, sessionId: 'claude-native-1' }),
    }, { missionStore: harness.store, lifecycleService: new MissionLifecycleService(harness.store) });

    await harness.run(true);

    assert.deepEqual(harness.reviewers, ['vibe'], 'the already-approved reviewer is not relaunched');
    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual([...new Set(round.reviewerResults?.map(result => result.agentFamily))].sort(), ['claude', 'vibe']);
    assert.equal(harness.fake.mirrors.filter(lane => lane === 'approved').length, 1, 'approval is mirrored only after the Review authority decides');
  });

  test('a launcher reroute to another independent family updates the recorded policy instead of escalating (PX-0046.03)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], reroute: { claude: 'qwen' } });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['qwen', 'vibe'], JSON.stringify({ round: currentReviewRound(harness.store.mission().review!), verdictWrites: harness.verdictWrites, launches: harness.fake.launches, errors: harness.fake.errors, logs: harness.fake.logs, stops: harness.fake.stops }));
    const policy = currentReviewRound(harness.store.mission().review!).reviewerPolicy;
    assert.deepEqual([policy?.mode, policy?.requiredApprovals, policy?.selected], ['two-independent', 2, ['qwen', 'vibe']]);
    assert.match(policy?.rerouted?.map(entry => entry.reason).join(' ') ?? '', /rerouted claude to qwen/);
    assert.deepEqual(policy?.unavailable, [], 'capacity rerouting is not unavailability evidence');
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
    assert.deepEqual(harness.fake.stops, []);
  });

  test('a reroute onto an already selected family cannot lower the two-reviewer requirement (PX-0046.03 H65)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], reroute: { claude: 'vibe' } });
    await harness.run();
    const policy = currentReviewRound(harness.store.mission().review!).reviewerPolicy;
    assert.deepEqual([policy?.mode, policy?.requiredApprovals, policy?.selected], ['two-independent', 2, ['claude', 'vibe']]);
    assert.deepEqual(policy?.unavailable, [], 'busy capacity was never established as unavailable');
    assert.deepEqual(policy?.rerouted?.map(entry => [entry.family, entry.replacedBy]), [['claude', 'vibe']]);
    assert.notEqual(reviewStatus(harness.store.mission().review!), 'approved', 'two runs of vibe cannot fabricate two approvals');
  });

  test('a verdict submitted before a reroute settles is re-attributed to the family that ran, so a replaced family never counts (PX-0046.03 F4)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], reroute: { claude: 'qwen' }, verdictDuringLaunch: true });
    await harness.run();
    assert.deepEqual(harness.reviewers, ['qwen', 'vibe'], JSON.stringify({ round: currentReviewRound(harness.store.mission().review!), verdictWrites: harness.verdictWrites, launches: harness.fake.launches, errors: harness.fake.errors, logs: harness.fake.logs, stops: harness.fake.stops }));
    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual([...new Set(round.reviewerResults?.map(result => result.agentFamily))].sort(), ['qwen', 'vibe']);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('a child verdict rerouted onto the other selected reviewer never counts as the requested family (PX-0046.03)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'custom'], reroute: { claude: 'custom' }, verdictDuringLaunch: true, providerEnabled: true });
    await harness.run();
    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual(round.reviewerResults?.map(result => [result.reviewerId, result.agentFamily]), [['custom', 'custom']], JSON.stringify({ round, verdicts: harness.verdictWrites, errors: harness.fake.errors, logs: harness.fake.logs }));
    assert.equal(round.reviewerPolicy?.requiredApprovals, 2, 'capacity rerouting cannot remove the distinct approval requirement');
    assert.equal(round.decision, null);
    assert.equal(harness.store.mission().status, 'review');
    assert.ok(!harness.fake.errors.some(line => line.includes('Provider approval requires')), harness.fake.errors.join('\n'));
  });

  for (const nativePublication of [true, false]) {
    test(`resuming a capacity-rerouted round preserves both approvals, native publication=${nativePublication} (PX-0046.03)`, async () => {
      const reroute: Record<string, string> = { claude: 'custom' };
      const harness = serializedRun({ eligible: ['codex', 'claude', 'custom'], reroute, verdictDuringLaunch: true, providerEnabled: true, nativePublication });
      await harness.run();
      delete reroute.claude;
      const stopped = harness.store.mission();
      assert.ok(stopped.review!.intervention, JSON.stringify({ round: currentReviewRound(stopped.review!), verdicts: harness.verdictWrites, errors: harness.fake.errors, logs: harness.fake.logs }));
      await harness.store.save({ ...stopped, review: resumeReview(stopped.review!) }, (await harness.store.load()).version);
      await harness.run(true);
      const round = currentReviewRound(harness.store.mission().review!);
      assert.equal(harness.store.mission().status, 'review', harness.fake.errors.join('\n'));
      assert.equal(round.reviewerPolicy?.requiredApprovals, 2);
      assert.deepEqual([...new Set(round.reviewerResults?.map(result => result.agentFamily))].sort(), ['claude', 'custom']);
      assert.equal(harness.fake.mirrors.filter(lane => lane === 'approved').length, 1);
    });
  }

  test('restart settles a satisfied held requirement even when no reviewer can launch (PX-0046.03, TASK-2882.01 F21)', async () => {
    const harness = serializedRun({ eligible: ['claude', 'vibe'], unsupported: ['claude', 'vibe'], providerEnabled: true });
    const state = await harness.fake.ports.state.read();
    assert.ok(state);
    await harness.fake.ports.state.recordReviewerPolicy(state, planReviewerPolicy({
      revision: changeRevision('head-1'), implementer, primary: agentFamily('claude'), probe: probe(['codex', 'claude', 'vibe'], new Set()),
    }));
    await recordApproval(harness.slug, {
      comment: null, decidedAt: '2026-11-09T10:01:00.000Z', revision: 'head-1', source: { kind: 'local' },
      result: reviewerResultAttribution('claude', { status: 0, sessionId: 'saved-before-restart' }),
    }, { missionStore: harness.store, lifecycleService: new MissionLifecycleService(harness.store) });
    const checkout = {
      worktree: null, head: () => 'head-1', sameReviewedChange: () => false,
      routing: () => harness.fake.ports.routing, providerEnabled: () => true,
    };
    assert.match((await reviewEntryBlock(harness.store.mission(), checkout))?.detail ?? '', /Restore an eligible reviewer/);
    await harness.fake.ports.state.replaceReviewer(state, 'head-1', 'vibe', 'launcher failed before restart', probe(['claude', 'vibe'], new Set(['vibe'])));
    const before = currentReviewRound(harness.store.mission().review!);
    assert.equal(before.decision, null);
    assert.deepEqual(before.reviewerPolicy?.selected, ['claude']);
    assert.equal(await reviewEntryBlock(harness.store.mission(), checkout), null);
    assert.match((await reviewEntryBlock(harness.store.mission(), { ...checkout, head: () => 'moved-head' }))?.detail ?? '', /Restore an eligible reviewer/);
    await harness.run(true);
    assert.equal(harness.store.mission().status, 'review', harness.fake.errors.join('\n'));
    assert.deepEqual(harness.reviewers, []);
    const after = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual(after.reviewerResults, before.reviewerResults);
    assert.deepEqual([after.number, after.decision?.kind, after.decision?.revision, after.decision?.decidedAt],
      [before.number, 'approved', 'head-1', '2026-11-09T10:01:00.000Z']);
  });

  for (const providerEnabled of [true, false]) {
    test(`a held approval completes integration after the other reviewer cannot launch, provider=${providerEnabled} (PX-0046.03)`, async () => {
      const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'], launchFails: ['vibe'], verdictDuringLaunch: true, providerEnabled });
      await harness.run();
      const round = currentReviewRound(harness.store.mission().review!);
      assert.equal(harness.store.mission().status, 'integration', harness.fake.errors.join('\n'));
      assert.equal(round.decision?.kind, 'approved');
      assert.equal(round.reviewerPolicy?.requiredApprovals, 1);
      assert.deepEqual(round.reviewerResults?.map(result => [result.publicationId, result.agentFamily]), [['claude-native-1', 'claude']], 'settlement reuses the original publication without attributing an approval to the failed reviewer');
      assert.equal(round.decision?.decidedAt, round.reviewerResults?.[0].publishedAt);
      assert.equal(harness.fake.mirrors.filter(lane => lane === 'approved').length, 1);
      assert.deepEqual(harness.fake.exits, []);
      const beforeReplay = harness.store.mission();
      const state = await harness.fake.ports.state.read();
      assert.ok(state);
      await harness.fake.ports.state.recordApproval(state);
      assert.deepEqual(harness.store.mission(), beforeReplay, 'settlement replay is idempotent');
    });
  }
  test('revision change replaces the old policy and requires fresh approvals without erasing same-round history (PX-0046.05)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'] });
    const state = await harness.fake.ports.state.read();
    assert.ok(state);
    await harness.fake.ports.state.recordReviewerPolicy(state, planReviewerPolicy({
      revision: changeRevision('head-old'), implementer, primary: agentFamily('claude'),
      probe: probe(['codex', 'claude', 'vibe'], new Set()),
    }));
    const loaded = await harness.store.load();
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found') { return; }
    const reviewWithOldResult = recordReviewerResult(loaded.mission.review!, {
      publicationId: 'legacy-old-approval', reviewerId: 'claude', agentFamily: agentFamily('claude'),
      revision: changeRevision('head-old'), decision: 'approved', findings: [], outcome: 'completed', status: 0,
      publishedAt: '2026-11-09T10:01:00.000Z',
    });
    await harness.store.save({ ...loaded.mission, review: reviewWithOldResult }, loaded.version);

    await harness.run(true);

    const round = currentReviewRound(harness.store.mission().review!);
    assert.equal(round.reviewerPolicy?.revision, 'head-1');
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved', JSON.stringify({ round, errors: harness.fake.errors, stops: harness.fake.stops }));
    assert.deepEqual(round.reviewerResults?.map(result => [result.publicationId, result.revision]), [
      ['legacy-old-approval', 'head-old'], ['claude-native-1', 'head-1'], ['vibe-native-1', 'head-1'],
    ]);
  });

  async function sameRoundRebase(verdictOnRetry?: string) {
    const { slug, store, fake, reviewers, run } = serializedRun({
      eligible: ['codex', 'claude', 'custom'], outputLimited: ['custom'], verdictOnRetry,
    });
    const loaded = await store.load();
    const original = loaded.mission.review!;
    const opening = currentReviewRound(original);
    const previous = {
      publicationId: 'old-custom', reviewerId: 'custom', agentFamily: agentFamily('custom'),
      revision: changeRevision('head-old'), decision: 'approved' as const,
      findings: [{ id: reviewFindingId('F1'), summary: 'Earlier finding', location: null }],
      outcome: 'completed' as const, status: 0,
      publishedAt: '2026-11-09T10:01:00.000Z',
    };
    const reviewEvents = (['reviewer_findings', 'reviewer_outcome'] as const).map((eventType, index) => ({
      position: index + 1, eventType, roundNumber: opening.number, phase: 'reviewing', actor: 'custom',
      verdict: index === 1 ? 'approve' : null, content: index === 1 ? 'Old approval' : '## F1: Earlier finding',
      disposition: null, itemDispositions: null, blockedReason: null, createdAt: previous.publishedAt, followUpReference: null,
    }));
    const review = recordReviewerResult({ ...original, reviewEvents, rounds: [{ ...opening,
      subject: { ...opening.subject, revision: previous.revision } }] }, previous);
    await store.save({ ...loaded.mission, review }, loaded.version);

    let head = 'head-old';
    fake.ports.preReview.head = () => head;
    fake.ports.preReview.rebase = async () => {
      head = 'head-1';
      const rebasing = await store.load();
      await store.save({ ...rebasing.mission,
        review: bindPreparedReviewRevision(rebasing.mission.review!, changeRevision(head)),
      }, rebasing.version);
      return { ok: true };
    };
    await fake.ports.preReview.rebase();
    const state = await fake.ports.state.read();
    assert.ok(state);
    await fake.ports.state.recordReviewerPolicy(state, planReviewerPolicy({
      revision: changeRevision(head), implementer, primary: agentFamily('claude'),
      probe: probe(['codex', 'claude', 'custom'], new Set()),
    }));
    await recordApproval(slug, { comment: null, decidedAt: '2026-11-09T10:02:00.000Z', revision: head,
      result: reviewerResultAttribution('claude', { status: 0, sessionId: 'current-claude' }),
    }, { missionStore: store, lifecycleService: new MissionLifecycleService(store) });
    const launch = fake.ports.agents.launch;
    fake.ports.agents.launch = async options => {
      const result = await launch(options);
      if (options.agent !== 'custom') { return result; }
      const runId = `review-custom-a${reviewers.length}`;
      await persistReviewerRunAttribution(slug, 'custom', opening.number, runId, store);
      return { agent: 'custom', result: { status: 0, runId } };
    };
    const reader = reviewLoopBindings(store);
    fake.ports.artifacts.consumeReviewer = (reviewer) => reader.consumeReviewerArtifacts(slug, reviewer, {
      executionContext: missionExecutionContext({ missionId: slug, missionWorktree: '/tmp/worktree' }),
    });

    await run(true);
    return { fake, slug, reviewers, settled: store.mission().review!, opening, previous, reviewEvents };
  }

  test('a silent reviewer retries after a same-round rebase without inheriting the old verdict (TASK-2881)', async () => {
    const { reviewers, settled, opening, previous, reviewEvents } = await sameRoundRebase('head-1');
    const round = currentReviewRound(settled);
    assert.deepEqual(reviewers, ['custom', 'custom']);
    assert.equal(round.number, opening.number);
    assert.equal(round.decision?.revision, 'head-1');
    assert.equal(reviewStatus(settled), 'approved');
    assert.equal(round.reviewerPolicy?.requiredApprovals, 2);
    assert.deepEqual(round.reviewerResults?.find(result => result.publicationId === 'old-custom'), previous);
    assert.deepEqual(settled.reviewEvents, reviewEvents);
    assert.ok(round.reviewerResults?.some(result => result.publicationId === 'custom-native-2' && result.revision === 'head-1'));
  });

  test('a reviewer still silent after the same-round rebase exhausts the existing retry budget (TASK-2881)', async () => {
    const { fake, slug, reviewers, settled, previous } = await sameRoundRebase();
    const round = currentReviewRound(settled);
    assert.deepEqual(reviewers, ['custom', 'custom', 'custom']);
    assert.equal(round.decision, null);
    assert.deepEqual(round.reviewerResults?.find(result => result.publicationId === 'old-custom'), previous);
    assert.deepEqual(fake.stops, ['REVIEWER_ARTIFACT_RETRY_EXHAUSTED']);
    assert.match(fake.errors.join('\n'), /reviewer custom exited without a recorded verdict/);
    assert.ok(fake.errors.some(error => error.includes(`Retry with px review ${slug}.`)));
  });

  test('legacy in-flight results are adopted idempotently and one old publication is never counted twice (PX-0046.05)', async () => {
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe'] });
    const loaded = await harness.store.load();
    assert.equal(loaded.kind, 'found');
    if (loaded.kind !== 'found') { return; }
    const legacyResult = {
      publicationId: 'legacy-claude', reviewerId: 'claude', agentFamily: agentFamily('claude'),
      revision: changeRevision('head-1'), decision: 'approved' as const, findings: [], outcome: 'completed' as const,
      status: 0, publishedAt: '2026-11-09T10:01:00.000Z',
    };
    let review = recordReviewerResult(loaded.mission.review!, legacyResult);
    review = recordReviewerResult(review, legacyResult);
    await harness.store.save({ ...loaded.mission, review }, loaded.version);

    await harness.run(true);

    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual(harness.reviewers, ['vibe'], 'the completed same-revision reviewer is not relaunched');
    assert.equal(round.reviewerResults?.filter(result => result.publicationId === 'legacy-claude').length, 1);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('provider and auth launch failures retain the requirement and completed peer result without fabricating unavailability (PX-0046.05)', async () => {
    for (const code of ['provider-auth', 'agent-quota', 'provider-unavailable'] as const) {
      const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], launchErrors: {
        claude: new StructuredFailure(`${code} rejected launch`, failureReason(code, 'provider')),
      } });
      await harness.run();
      const round = currentReviewRound(harness.store.mission().review!);
      assert.deepEqual(round.reviewerPolicy?.selected, ['claude', 'vibe'], code);
      assert.deepEqual(round.reviewerPolicy?.unavailable, [], code);
      assert.deepEqual(harness.reviewers, ['vibe'], `${code} does not mint a replacement identity`);
      assert.deepEqual(round.reviewerResults?.map(result => result.agentFamily), ['vibe'], `${code} preserves the completed peer`);
      assert.notEqual(reviewStatus(harness.store.mission().review!), 'approved', code);
    }
  });

  test('a reviewer route blocked during launch is replaced before human handoff (TASK-2882.01)', async () => {
    const blocked: string[] = [];
    const unavailable = new StructuredFailure('Provider connection failed', failureReason('provider-unavailable', 'provider'));
    const harness = serializedRun({
      eligible: ['codex', 'claude', 'vibe', 'qwen'], blocked,
      launchErrors: { claude: unavailable }, onLaunchError: reviewer => blocked.push(reviewer),
    });

    await harness.run();

    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual(round.reviewerPolicy?.selected, ['vibe', 'qwen']);
    assert.equal(round.reviewerPolicy?.requiredApprovals, 2);
    assert.deepEqual(round.reviewerPolicy?.unavailable.map(entry => entry.family), ['claude']);
    assert.deepEqual([...harness.reviewers].sort(), ['qwen', 'vibe']);
    assert.equal(reviewStatus(harness.store.mission().review!), 'approved');
  });

  test('invalid admission configuration retains the reviewer requirement (PX-0049)', async () => {
    const invalid = new StructuredFailure('Invalid canonical workflow configuration',
      failureReason('infrastructure', 'lifecycle', { admissionSetting: 'adapters.agents.maxConcurrentCustom' }));
    const harness = serializedRun({ eligible: ['codex', 'claude', 'vibe', 'qwen'], launchErrors: { claude: invalid } });

    await harness.run();

    const round = currentReviewRound(harness.store.mission().review!);
    assert.deepEqual(round.reviewerPolicy?.selected, ['claude', 'vibe']);
    assert.deepEqual(round.reviewerPolicy?.unavailable, []);
    assert.deepEqual(harness.reviewers, ['vibe']);
    assert.notEqual(round.decision?.kind, 'approved');
  });
});
