import { StatsCommandUseCase } from '../../../src/application/stats-command-use-case.js';
import { createStatsWorkflowAdapter, renderRangeStatsReport } from '../../../src/adapters/cli/commands/stats.js';
import { fixtureCohortMetadata } from '../../fixtures/review-statistics.js';
// Regression provenance: TASK-2357.c.
// Historical regression provenance: TASK-2357, task-201, task-202, task-203, task-204.
import { reviewStatistics } from '../../../src/application/services/review-statistics.js';
import { createStatsMissionFlowReader } from '../../../src/composition/stats.js';
import { verificationStatisticsReader } from '../../../src/composition/verification-statistics.js';
import { missionCohortMetadata } from '../../../src/application/projections/metrics-read-adapter.js';
import { reviewFindingId } from '../../../src/domain/review.js';
import { before, describe, it } from 'node:test';
import { prepareMigratedSchema } from '../../fixtures/migrated-database.js';
before(prepareMigratedSchema);
import assert from 'node:assert/strict';
import { SqliteReviewClassificationStore } from '../../../src/adapters/sqlite/review-classification-store.js';
import { weeklyDecisionWindows } from '../../../src/application/services/decision-window.js';
import { SqliteClassifierStatisticsReader } from '../../../src/adapters/sqlite/classifier-statistics-reader.js';
import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { fixtureMission } from '../../fixtures/mission-builders.js';
import { repeatReview, classificationAttempt } from '../../fixtures/repeat-review.js';
import { applyClassifierReview, classifierPolicyForReview } from '../../../src/domain/classifier-review.js';
import { reviewRounds } from '../../../src/application/review-classification/statistics.js';

import { SqliteMeasurementStore } from '../../../src/adapters/sqlite/measurement-store.js';
import { upsertMeasurementRow } from '../../../src/adapters/cli/commands/stats.js';
import { ConcreteMetricsReadAdapter } from '../../../src/application/projections/metrics-read-adapter.js';
import type { MissionId, MissionStatus } from '../../../src/domain/mission.js';
import { missionId } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import {
  fixedClock,
  laneEvent,
  withStatisticsDatabase,
} from '../../fixtures/statistics-database.js';

// ---------------------------------------------------------------------------
// TASK-2357 defect C — an unknown review-fix round count is not a zero.
//
// Four completed missions: one measured 0 rounds, one measured 2, and two never
// had a count derived at all. The cohort population is 4; the review-fix
// observation count is 2; the reported median is the median of [0, 2].
// ---------------------------------------------------------------------------

const REPO = repositoryId('fixture-repo');
const KNOWN_ZERO = missionId('task-201');
const KNOWN_TWO = missionId('task-202');
const UNKNOWN_A = missionId('task-203');
const UNKNOWN_B = missionId('task-204');

const INTAKE = '2026-06-01T09:00:00.000Z';
const DONE = '2026-06-02T09:00:00.000Z';
const NOW = '2026-06-03T09:00:00.000Z';

it('normal stats and board reads reconcile Review history before backfill without writing measurements (TASK-2818)', async () => {
  await withStatisticsDatabase(async ({ dir, db, databasePath, laneEventRepo, usageRepo, historyRepo }) => {
    const id = missionId('task-live-review-statistics');
    const initialReview = repeatReview();
    const base = initialReview.rounds[0];
    const rounds = [1, 2, 3].map(number => {
      const revision = changeRevision(String(number).padStart(40, '0'));
      return { ...base, number, implementer: agentFamily(number === 1 ? 'custom' : 'codex'),
        subject: { ...base.subject, revision }, decision: { ...base.decision!, revision } };
    });
    const mission = fixtureMission(id, { repositoryId: REPO, status: 'done', closedAt: DONE,
      review: { ...initialReview, rounds: [rounds[0], ...rounds.slice(1)] } });
    const missionStore = new SqliteMissionStore(db);
    await missionStore.save(mission, null);
    await laneEventRepo.append(laneEvent({ repositoryId: REPO, missionId: id, from: null, to: 'backlog', at: INTAKE }));
    await laneEventRepo.append(laneEvent({ repositoryId: REPO, missionId: id, from: 'backlog', to: 'done', at: DONE }));
    const measurements = new SqliteMeasurementStore(databasePath);
    try {
      // A legacy value is deliberately wrong; no reconstructed JSON exists.
      upsertMeasurementRow({ repo: REPO, mission: id, date: '2026-06-02', stage: 'default',
        classification: 'ai_sdlc', implementer: 'codex', pr_fix_rounds: '99' }, { store: measurements });
      upsertMeasurementRow({ repo: REPO, mission: id, date: '2026-06-02', stage: 'active', model: 'gpt-6.1-sol',
        classification: 'ai_sdlc', implementer: 'codex' }, { store: measurements });
      upsertMeasurementRow({ repo: REPO, mission: id, date: '2026-06-01', stage: 'active', model: 'qwen3.8-flash-next-iq3_s',
        classification: 'ai_sdlc', implementer: 'custom' }, { store: measurements });
      const before = measurements.listMeasurements();
      // No verification runs belong to this fixture. Keep the Review and lane
      // reads on its actual SQLite store and scope the auxiliary read here too.
      const verificationStatistics = verificationStatisticsReader(async () => ({
        repositoryId: REPO, history: [], operations: [], lifecycle: [],
      }));
      const result = await new StatsCommandUseCase(createStatsWorkflowAdapter({ store: measurements,
        readMissionFlow: createStatsMissionFlowReader({
          rootDir: dir, missionStore, laneEventRepo, usageRepo, historyRepo, repositoryId: REPO, verificationStatistics,
        }) })).execute(
        { mode: 'range', from: '2026-06-01', to: '2026-06-03' });
      const report = renderRangeStatsReport(result.rows, { selection: result.selection });
      assert.match(report, /gpt-6\.1-sol\s+1\s+2\.0\b/);
      assert.match(report, /qwen3\.8-flash-next-iq3_s\s+1\s+1\.0\b/);
      assert.doesNotMatch(report, /coverage/);
      const outcomes = await new ConcreteMetricsReadAdapter({ laneEventRepo, usageRepo, repositoryId: REPO,
        cohortMetadata: async () => missionCohortMetadata([mission]) }).readOutcomes();
      assert.equal(outcomes[0].reviewFixRounds, 3);
      assert.deepEqual(outcomes[0].reviewFixRoundsByImplementer, { custom: 1, codex: 2 });
      const unauthored = await new ConcreteMetricsReadAdapter({ laneEventRepo, usageRepo, repositoryId: REPO,
        cohortMetadata: async () => missionCohortMetadata([mission], new Map([[id, { equivalentSubmissions: {},
          workflowReturns: [{ identity: 'lane:x', author: null, at: '2026-06-02T08:00:00Z', source: 'repair' }] }]])) }).readOutcomes();
      assert.equal(unauthored[0].reviewFixRounds, null, 'a return nobody can claim makes cohort counts unavailable, never a measured number (TASK-2832)');
      assert.deepEqual(unauthored[0].reviewFixRoundsByImplementer, { custom: null, codex: null });
      assert.deepEqual(measurements.listMeasurements(), before, 'normal reads never apply backfill');
    } finally { measurements.close(); }
  });
});

/** Hand-computed expectations, stated beside the fixture they describe. */
const EXPECTED_POPULATION = 4;
const EXPECTED_REVIEW_FIX_OBSERVATIONS = 2;
const EXPECTED_MEDIAN_REVIEW_FIX_ROUNDS = 1; // median of [0, 2]

describe("defect C: unknown review-fix rounds survive to presentation", () => {
  it('stores an unknown count as SQL NULL and excludes it from cohort aggregates', async () => {
    await withStatisticsDatabase(async ({ db, databasePath, laneEventRepo, usageRepo }) => {
      const rounds: readonly [MissionId, number | null][] = [
        [KNOWN_ZERO, 0],
        [KNOWN_TWO, 2],
        [UNKNOWN_A, null],
        [UNKNOWN_B, null],
      ];

      for (const [mission] of rounds) {
        await laneEventRepo.append(laneEvent({ repositoryId: REPO, missionId: mission, from: null, to: 'backlog', at: INTAKE }));
        await laneEventRepo.append(laneEvent({ repositoryId: REPO, missionId: mission, from: 'backlog', to: 'done', at: DONE }));
      }

      // Write through the production CLI producer, which is where the count is
      // canonicalized before it reaches the measurement store.
      const store = new SqliteMeasurementStore(databasePath);
      try {
        for (const [mission, value] of rounds) {
          upsertMeasurementRow({
            date: '2026-06-02',
            repo: REPO,
            mission,
            classification: 'ai_sdlc',
            implementer: 'claude',
            pr_fix_rounds: value === null ? null : String(value),

            stage: 'default',
          }, { store });
        }
      } finally {
        store.close();
      }

      // 1. The unknown values really are SQL NULL in the migrated database.
      const persisted = await db.query<{ mission: string; pr_fix_rounds: unknown }>(
        'SELECT mission, pr_fix_rounds FROM usage_statistics ORDER BY mission ASC;',
      );
      const byMission = new Map(persisted.map((row) => [row.mission, row.pr_fix_rounds]));
      assert.equal(byMission.size, EXPECTED_POPULATION);
      assert.equal(byMission.get(KNOWN_ZERO), 0, 'a measured zero stays a zero');
      assert.equal(byMission.get(KNOWN_TWO), 2);
      assert.equal(byMission.get(UNKNOWN_A), null, 'an unknown count must persist as SQL NULL');
      assert.equal(byMission.get(UNKNOWN_B), null, 'an unknown count must persist as SQL NULL');

      // 2. Read it back through the normal adapters to presentation.
      const metrics = await new ConcreteMetricsReadAdapter({
        laneEventRepo, usageRepo, repositoryId: REPO, clock: fixedClock(NOW),
        cohortMetadata: async () => fixtureCohortMetadata(rounds.map(([mission, count]) => ({ repo: REPO, mission, implementer: 'claude', pr_fix_rounds: count }))),
      }).buildMetrics(new Map<MissionId, MissionStatus>(
        rounds.map(([mission]) => [mission, 'done' as MissionStatus]),
      ));

      const cohort = metrics.cohorts?.cohorts.find((entry) => entry.key === 'ai_sdlc');
      assert.ok(cohort, `expected an ai_sdlc cohort, got ${
        JSON.stringify(metrics.cohorts?.cohorts.map((entry) => entry.key))}`);
      assert.equal(cohort.n, EXPECTED_POPULATION, 'cohort population counts every completed mission');
      assert.equal(
        cohort.observationCounts.reviewFixRounds,
        EXPECTED_REVIEW_FIX_OBSERVATIONS,
        'only the two measured counts are observations',
      );
      assert.equal(cohort.medianReviewFixRounds, EXPECTED_MEDIAN_REVIEW_FIX_ROUNDS);
    });
  });

  it('keeps a measured zero distinct from an unknown count in the outcome model', async () => {
    await withStatisticsDatabase(async ({ databasePath, laneEventRepo, usageRepo }) => {
      for (const mission of [KNOWN_ZERO, UNKNOWN_A]) {
        await laneEventRepo.append(laneEvent({ repositoryId: REPO, missionId: mission, from: null, to: 'backlog', at: INTAKE }));
        await laneEventRepo.append(laneEvent({ repositoryId: REPO, missionId: mission, from: 'backlog', to: 'done', at: DONE }));
      }
      const store = new SqliteMeasurementStore(databasePath);
      try {
        upsertMeasurementRow({
          date: '2026-06-02', repo: REPO, mission: KNOWN_ZERO, classification: 'ai_sdlc',
          implementer: 'claude', pr_fix_rounds: '0',  stage: 'default',
        }, { store });
        upsertMeasurementRow({
          date: '2026-06-02', repo: REPO, mission: UNKNOWN_A, classification: 'ai_sdlc',
          implementer: 'claude', pr_fix_rounds: null, stage: 'default',
        }, { store });
      } finally {
        store.close();
      }

      const outcomes = await new ConcreteMetricsReadAdapter({
        laneEventRepo, usageRepo, repositoryId: REPO, clock: fixedClock(NOW),
        cohortMetadata: async () => fixtureCohortMetadata([{ repo: REPO, mission: KNOWN_ZERO, implementer: 'claude', pr_fix_rounds: 0 }, { repo: REPO, mission: UNKNOWN_A, implementer: 'claude', pr_fix_rounds: null }]),
      }).readOutcomes();

      const known = outcomes.find((outcome) => outcome.missionId === KNOWN_ZERO);
      const unknown = outcomes.find((outcome) => outcome.missionId === UNKNOWN_A);
      assert.equal(known?.reviewFixRounds, 0, 'a real zero measurement stays 0');
      assert.equal(unknown?.reviewFixRounds, null, 'an unknown count reaches the outcome as null');
    });
  });
});

it('classifier measurements retain retry cost and precision (TASK-2658)', async () => {
  await withStatisticsDatabase(async ({ db }) => {
    const store = new SqliteReviewClassificationStore(db);
    const first = classificationAttempt();
    await store.recordCall(first);
    await store.recordCall(first);
    await store.recordCall(classificationAttempt({ fingerprint: 'retry', preparationMs: null, classificationMs: 0.33 }));
    const attempts = await store.calls('parallix');
    assert.equal(attempts.length, 2);
    assert.equal(attempts.reduce((n, a) => n + (a.preparationMs ?? 0), 0), 0.15);
    assert.ok(Math.abs(attempts.reduce((n, a) => n + (a.classificationMs ?? 0), 0) - 0.6) < 1e-9);
    await store.recordCall({ ...first, route: 'reviewer', reason: 'classifier-publication-failed' });
    const corrected = await store.calls('parallix');
    assert.equal(corrected.length, 2, 'publication fallback updates the observed route without inventing another call');
    assert.equal(corrected[0].reason, 'classifier-publication-failed');
    assert.equal(corrected[0].classificationMs, first.classificationMs);
    await assert.rejects(store.recordCall({ ...first, classificationMs: 4 }), /different evidence or cost/);
    await store.recordCall(classificationAttempt({ fingerprint: 'shadow', shadow: true }));
    assert.equal((await store.calls('parallix')).filter(s => s.shadow).length, 1);
  });
});

it('local review authority supplies decided totals independently of cross-week samples (TASK-2658)', async () => {
  await withStatisticsDatabase(async ({ db }) => {
    const telemetry = new SqliteReviewClassificationStore(db), store = new SqliteMissionStore(db);
    const initial = repeatReview();
    const sample = classificationAttempt({ repository: REPO, observedAt: '2026-09-27T00:00:00Z', policyVersion: classifierPolicyForReview(initial) });
    const review = applyClassifierReview(initial, { kind: 'classifier', identity: 'jev', decisionId: sample.decisionId,
      provider: 'typesafe', model: 'jev', priorRevision: sample.priorRevision, candidateRevision: sample.candidateRevision,
      findingIds: sample.findingIds, packetHash: sample.packetHash!, policyVersion: sample.policyVersion, label: 'addresses', score: 0.52 },
    'clear', '2026-10-06T00:00:00Z');
    await store.save(fixtureMission(sample.mission, { repositoryId: REPO, status: 'done', closedAt: '2026-10-06T00:01:00Z',
      netEngineeringLines: 1, review }), null);
    await store.save(fixtureMission('still-open', { repositoryId: REPO, status: 'review', review: repeatReview() }), null);
    await telemetry.recordCall(sample);
    await db.execute('INSERT INTO review_classifier_observations (decision_id, payload) VALUES (?, ?)', [sample.decisionId, 'historical-unread-payload']);
    const read = await new SqliteClassifierStatisticsReader(db, telemetry, REPO).read();
    const window = weeklyDecisionWindows('2026-10-06').current;
    const counts = reviewRounds(read, window);
    assert.equal(counts.rounds, 3, 'decided rounds include missing samples and exclude the open round');
    assert.equal(counts.jevDecisions, 1);
    assert.equal(counts.called, 0, 'the call happened before the decision week');
    assert.equal(counts.coverage, 'partial');
    assert.equal(reviewRounds(read, window, 'first review').rounds, 2);
    assert.equal(reviewRounds(read, window, 're-review').rounds, 1);
    const legacyRounds = review.rounds.map(round => round.decision?.classifier
      ? { ...round, decision: { ...round.decision, classifier: { ...round.decision.classifier,
        decisionId: 'legacy-decision', policyVersion: 'repeat-findings-51-90-v1', score: 0.51 } } } : round);
    const legacyReview = { ...review, rounds: [legacyRounds[0], ...legacyRounds.slice(1)] as const } satisfies import("../../../src/domain/review.js").Review;
    await store.save(fixtureMission('legacy-policy', { repositoryId: REPO, status: 'review', review: legacyReview }), null);
    const historical = await new SqliteClassifierStatisticsReader(db, telemetry, REPO).read();
    assert.equal(historical.coverage, 'complete', 'historical policy provenance remains readable after tightening the cutoff');
    assert.equal(reviewRounds(historical, window).jevDecisions, 2);
    assert.deepEqual((await db.query<{ payload: string }>('SELECT payload FROM review_classifier_observations')).map(row => row.payload),
      ['historical-unread-payload'], 'historical observations remain stored and unread');
  });
});

it('joint Jev evidence survives SQLite reload without duplicating its decided round (PX-0078.01)', async () => {
  await withStatisticsDatabase(async ({ db }) => {
    const store = new SqliteMissionStore(db), telemetry = new SqliteReviewClassificationStore(db);
    const initial = repeatReview(), current = currentReviewRound(initial);
    const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'joint-jev', provider: 'typesafe', model: 'jev',
      packetHash: 'd'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40), responseRevision: 'b'.repeat(40),
      findingIds: ['F1'], policyVersion: classifierPolicyForReview(initial), label: 'addresses', score: 0.52 };
    const governed = { ...initial, rounds: [initial.rounds[0], { ...current, reviewerPolicy: {
      revision: changeRevision('b'.repeat(40)), mode: 'two-independent' as const, requiredApprovals: 2 as const,
      selected: [current.reviewer, agentFamily('vibe')], independentAvailable: 2, unavailable: [], fallbackReason: null,
    } }] } satisfies import('../../../src/domain/review.js').Review;
    const classified = applyClassifierReview(governed, source, 'clear', '2026-10-06T00:00:00Z');
    assert.equal(currentReviewRound(classified).decision ?? null, null, 'the two-reviewer policy keeps the round pending on the contribution');
    const joint = applyReviewerCommand(classified, { type: 'approve', revision: changeRevision('b'.repeat(40)),
      decidedAt: '2026-10-06T00:01:00Z', comment: 'remaining reviewer approved', source: { kind: 'local' } });
    await store.save(fixtureMission('joint-jev', { repositoryId: REPO, status: 'integration', review: joint }), null);

    const read = await new SqliteClassifierStatisticsReader(db, telemetry, REPO).read();
    const counts = reviewRounds(read, weeklyDecisionWindows('2026-10-06', 'UTC').current, 're-review');
    assert.deepEqual([counts.rounds, counts.jevDecisions, counts.reviewer], [1, 1, 1]);
    assert.equal(read.decisions.find(decision => decision.mission === 'joint-jev' && decision.round === 2)?.jevOutcome, 'clear');
  });
});

it('a joint contribution is credited only for the revision its round actually decided (PX-0078.01)', async () => {
  await withStatisticsDatabase(async ({ db }) => {
    const store = new SqliteMissionStore(db), telemetry = new SqliteReviewClassificationStore(db);
    const initial = repeatReview(), current = currentReviewRound(initial);
    const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: 'drifted-jev', provider: 'typesafe', model: 'jev',
      packetHash: 'd'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40), responseRevision: 'b'.repeat(40),
      findingIds: ['F1'], policyVersion: classifierPolicyForReview(initial), label: 'addresses', score: 0.52 };
    const governed = { ...initial, rounds: [initial.rounds[0], { ...current, reviewerPolicy: {
      revision: changeRevision('b'.repeat(40)), mode: 'two-independent' as const, requiredApprovals: 2 as const,
      selected: [current.reviewer, agentFamily('vibe')], independentAvailable: 2, unavailable: [], fallbackReason: null,
    } }] } satisfies import('../../../src/domain/review.js').Review;
    const contributed = applyClassifierReview(governed, source, 'clear', '2026-10-06T00:00:00Z');
    const joint = applyReviewerCommand(contributed, { type: 'approve', revision: changeRevision('b'.repeat(40)),
      decidedAt: '2026-10-06T00:01:00Z', comment: 'remaining reviewer approved', source: { kind: 'local' } });
    // Stored rounds can disagree: the contribution names bbbb while the round decided cccc, and a
    // second mission keeps the contribution with no decided revision at all.
    type StoredRound = import('../../../src/domain/review.js').ReviewRound;
    const drifted = (rounds: readonly StoredRound[], revision: import('../../../src/domain/review.js').ChangeRevision | null) =>
      ({ ...joint, rounds: [rounds[0], { ...rounds[1], decision: { ...rounds[1].decision!, revision } }] as [StoredRound, ...StoredRound[]] });
    await store.save(fixtureMission('drifted-jev', { repositoryId: REPO, status: 'integration',
      review: drifted(joint.rounds, changeRevision('c'.repeat(40))) }), null);
    await store.save(fixtureMission('unattributed-jev', { repositoryId: REPO, status: 'integration',
      review: drifted(joint.rounds, null) }), null);

    const read = await new SqliteClassifierStatisticsReader(db, telemetry, REPO).read();
    const window = weeklyDecisionWindows('2026-10-06', 'UTC').current;
    const counts = reviewRounds(read, window, 're-review');
    assert.deepEqual([counts.rounds, counts.jevDecisions, counts.reviewer], [2, 0, 2],
      'a contribution that did not decide its own revision never counts as a Jev decision');
  });
});

it('bounded panel telemetry survives persistence without multiplying workflow counts (TASK-2716)', async () => {
  const { runPanel } = await import('../../../src/application/review-classification/panel.js');
  await withStatisticsDatabase(async ({ db }) => {
    const store = new SqliteReviewClassificationStore(db);
    const outcome = await runPanel({ finding: 'x.java:1 drops output' }, {
      available: () => ({ status: 'available', provider: 'typesafe', model: 'jev-latest' }), requestBytes: () => 100,
      requestBudget: () => ({ requestBytes: 100, inputTokens: 500, contextTokens: 200, maxRequestBytes: 1000000,
        maxInputTokens: 64000, maxContextTokens: 30000, tokenizerModel: 'stub' }),
      decide: async () => ({ provider: 'typesafe', model: 'actual-jev', answers: { resolution: {
        type: 'choice', selected: 'addresses', probabilities: { addresses: 0.8, does_not_address: 0.1, insufficient_evidence: 0.1 }, confidence: 0.01,
      } }, usage: { inputTokens: 500, outputTokens: 1, cost: 0.001 } }),
    }, { provider: 'typesafe', model: 'jev-latest' }, () => 'a'.repeat(64));
    const sample = classificationAttempt({ panel: outcome.measurement, policyVersion: outcome.measurement.policyVersion });
    await store.recordCall(sample);
    await store.recordCall(sample);
    const rows = await store.calls('parallix');
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].panel, outcome.measurement);
    assert.equal(rows[0].panel!.members[0].model, 'actual-jev');
    assert.equal(rows[0].panel!.members[0].configuredModel, 'jev-latest');
    assert.equal(rows[0].panel!.members[0].usage!.inputTokens, 500);
    const counts = reviewRounds({ decisions: [], attempts: rows, coverage: 'complete' }, weeklyDecisionWindows('2026-10-06').current);
    assert.equal(counts.called, 1, 'one workflow attempt retains all provider calls');
    assert.equal(counts.rounds, 0, 'samples do not fabricate decisions');
    await store.recordCall(classificationAttempt({ decisionId: 'historical', fingerprint: 'old' }));
    assert.equal((await store.calls('parallix')).find(row => row.decisionId === 'historical')!.panel, undefined);
    await assert.rejects(store.recordCall({ ...sample, fingerprint: 'oversize', model: 'x'.repeat(17000) }), /bounded allowance/);
    assert.equal((await store.calls('parallix')).length, 2);
  });
});

import { applyReviewerCommand, revokeApprovedDecision, currentReviewRound, startReview, changeRevision, ConfiguredReviewerEligibility } from '../../../src/domain/review.js';
import { agentFamily } from '../../../src/domain/agents.js';

it('classifier decision heads survive SQLite reload for both verdicts (TASK-2752)', async () => {
  await withStatisticsDatabase(async ({ db }) => {
    const store = new SqliteMissionStore(db);
    for (const route of ['clear', 'implementer'] as const) {
      const initial = repeatReview();
      const source = { kind: 'classifier' as const, identity: 'jev' as const, decisionId: route, provider: 'typesafe', model: 'jev',
        packetHash: 'd'.repeat(64), priorRevision: 'a'.repeat(40), candidateRevision: 'c'.repeat(40), responseRevision: 'b'.repeat(40),
        findingIds: ['F1'], policyVersion: classifierPolicyForReview(initial), label: route === 'clear' ? 'addresses' : 'does_not_address', score: 0.89 };
      const review = applyClassifierReview(initial, source, route, '2026-10-06T00:00:00Z', [], 'c'.repeat(40));
      const mission = fixtureMission('classifier-' + route, { repositoryId: REPO, status: 'review', review });
      await store.save(mission, null);
      const loaded = await store.load(mission.id);
      assert.equal(loaded.kind, 'found');
      if (loaded.kind !== 'found') { continue; }
      const round = currentReviewRound(loaded.mission.review!);
      assert.equal(round.subject.revision, 'b'.repeat(40));
      assert.equal(round.decision?.revision, 'c'.repeat(40));
      assert.deepEqual(round.decision?.classifier, source);
    }
  });
});

it('obligation shadow probabilities and aggregate survive SQLite readback (TASK-2753)', async () => {
  await withStatisticsDatabase(async ({ db }) => {
    const store = new SqliteReviewClassificationStore(db);
    const sample = classificationAttempt({ shadow: true, policyVersion: 'general-obligations-97-97-v1', route: 'clear',
      obligations: [{ id: 'F1', selected: 'addresses', probabilities: { addresses: 0.97, does_not_address: 0.02, insufficient_evidence: 0.01 }, failure: null }] });
    await store.recordCall(sample);
    assert.deepEqual(await new SqliteReviewClassificationStore(db).calls('parallix'), [sample]);
  });
});

it('operator-only corrections retain their author and do not count as reviewer decisions (px-0020)', async () => {
  await withStatisticsDatabase(async ({ db }) => {
    const store = new SqliteMissionStore(db);
    const telemetry = new SqliteReviewClassificationStore(db);
    for (const operator of [true, false]) {
      const slug = operator ? 'operator-correction' : 'reviewer-correction';
      const template = currentReviewRound(repeatReview());
      const pending = startReview({ ...template.subject, change: { ...template.subject.change, sourceBranch: `mission/${slug}` } },
        template.reviewer, template.implementer, template.startedAt,
        ConfiguredReviewerEligibility.fromReviewStep({ eligible: [template.reviewer], strategy: 'random' }));
      const review = applyReviewerCommand(pending, { type: 'request-changes', decidedAt: '2026-10-06T00:00:00Z',
        comment: 'Preserve attribution before acknowledgment', findings: [{ id: reviewFindingId('F1'), summary: 'Fix the regression', location: null }],
        ...(operator ? { source: { kind: 'operator' as const, author: 'human-reviewer' } } : {}),
      });
      await store.save(fixtureMission(slug, { repositoryId: REPO, status: 'active', review }), null);
      const loaded = await new SqliteMissionStore(db).load(missionId(slug));
      assert.equal(loaded.kind, 'found');
      if (loaded.kind !== 'found') { assert.fail('Missing persisted correction'); }
      const decision = currentReviewRound(loaded.mission.review!).decision;
      assert.ok(decision?.kind === 'changes-requested');
      assert.deepEqual(decision.source, operator ? { kind: 'operator', author: 'human-reviewer' } : undefined);
      // Human corrections are repair obligations too (TASK-2818); classifier
      // reviewer-decision coverage below must still exclude operator decisions.
      const statistics = reviewStatistics(loaded.mission.review);
      assert.equal(statistics.total, 1);
    }
    const read = await new SqliteClassifierStatisticsReader(db, telemetry, REPO).read();
    assert.deepEqual(read.decisions.map(d => [d.mission, d.source, d.outcome]), [['reviewer-correction', 'reviewer', 'implementer']]);
    assert.equal(read.coverage, 'complete');
  });
});
