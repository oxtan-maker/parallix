import { SqliteMissionStore } from '../../../src/adapters/sqlite/mission-store.js';
import { missionVersion } from '../../../src/application/domain-ports.js';
// Exact unchanged repairs preserve their assessment while a direct review still opens a fresh round.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../../src/adapters/agents/agents.js';
import { run } from '../../../src/composition/create-cli.js';
import { openRepairFixture, fixturePolicyBinding } from '../../lib/integration-repair-fixture.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';

// TASK-2872.02: integrate starts no gate, so the fresh review's tests action owns verification.
async function recordFreshReview(slug: string, worktree: string, output: string[]): Promise<number> {
  return await run(['review', slug], {
    baseCwd: worktree,
    log: line => { output.push(String(line)); return null; },
    error: line => { output.push(String(line)); return null; },
  });
}

import { projectReviewHistory } from '../../../src/application/projections/mission-board.js';
import { SqliteClassifierStatisticsReader } from '../../../src/adapters/sqlite/classifier-statistics-reader.js';
import { SqliteReviewClassificationStore } from '../../../src/adapters/sqlite/review-classification-store.js';

test('unchanged validated integration repair survives direct fresh-round review and stops for human landing (TASK-2734, PX-0077)', async (t) => {
  // POMDP owns verification scheduling, so the fixture pins a usable policy and a passing fresh-round gate.
  const fixture = await openRepairFixture({ slug: 'task-9734', recordBaseline: true, verificationPolicy: fixturePolicyBinding(),
    gateCommand: ':' });
  t.after(() => fixture.close());
  const original = await fixture.load();
  const round = original.review!.rounds[0];
  const source = { kind: 'mechanical-restoration' as const, approvedRevision: 'historical-judged-A',
    candidateRevision: fixture.approvedRevision, failedGate: 'unit', validationRevision: fixture.approvedRevision,
    validationReference: 'historical:1', validatedAt: '2026-09-20T10:59:00Z' };
  const restoredAssessment = { assessedAt: round.decision!.decidedAt, approvedRevision: source.approvedRevision,
    candidateRevision: source.candidateRevision, failedGate: 'unit', outcome: 'restored' as const, source };
  assert.ok(round.decision?.kind === 'approved');
  const historical = { ...round, decision: { ...round.decision!, source }, integrationRepairAssessment: restoredAssessment };
  await new SqliteMissionStore(fixture.database).save({ ...original, review: { ...original.review!, rounds: [historical] } }, missionVersion(await fixture.version()));

  let reviews = 0, repairs = 0;
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      if (/^Mode: review\./m.test(prompt)) {
        reviews++;
        const current = await fixture.load();
        const fresh = current.review!.rounds.at(-1)!;
        assert.equal(await run(['verdict', 'approve', '--slug', fixture.slug, '--actor', fresh.reviewer,
          '--expected-version', String(await fixture.version()), '--comment', 'Fresh round verified the retained repair'],
        { baseCwd: fixture.worktree, log: () => '', error: () => '' }), 0);
        return { status: 0, stdout: '', stderr: '' };
      }
      repairs++;
      throw new Error('a passing fresh round must not launch an implementer');
    })(),
  }));
  const output: string[] = [];
  assert.equal(await recordFreshReview(fixture.slug, fixture.worktree, output), 0, output.join('\n'));
  const mission = await fixture.load();
  assert.equal(repairs, 0); assert.equal(reviews, 1);
  assert.equal(mission.status, 'integration');
  const restored = mission.review!.rounds[0];
  const fresh = mission.review!.rounds.at(-1)!;
  assert.equal(restored.decision?.kind, 'approved');
  assert.deepEqual(restored.integrationRepairAssessment, restoredAssessment,
    'fresh review preserves the historical restoration assessment without renewing it');
  assert.equal(restored.decision?.kind === 'approved' && restored.decision.source.kind, 'mechanical-restoration');
  assert.deepEqual(restored.decision?.kind === 'approved' && restored.decision.source, source, 'historical source survives repair and SQLite reload');
  assert.ok(restored.decision?.kind === 'approved' && restored.decision.revocation,
    'direct review stands down the retained approval without erasing its assessment');
  assert.equal(fresh.decision?.kind, 'approved', 'the fresh round records its own reviewer decision');
  const history = projectReviewHistory(mission.review!);
  assert.equal(mission.review!.rounds.length, 2, 'direct review opens exactly one fresh round');
  assert.equal(restored.decision?.revision, fixture.approvedRevision);
  assert.equal(history[0]?.integrationRepairAssessment?.approvedRevision, source.approvedRevision);
  const telemetry = new SqliteReviewClassificationStore(fixture.database);
  const stats = await new SqliteClassifierStatisticsReader(fixture.database, telemetry, String(mission.repositoryId)).read();
  assert.equal(stats.decisions.filter(d => d.source === 'classifier').length, 0);
  const status: string[] = [];
  const logger = setLogger({ log: line => { status.push(String(line)); }, error: () => {} });
  try { await run(['status', fixture.slug], { baseCwd: fixture.worktree }); } finally { setLogger(logger); }
  assert.match(status.join('\n'), /integration repair source: mechanical-restoration; restored/);
  assert.match(status.join('\n'), /historical:1/);
  assert.equal((await fixture.laneEvents()).at(-1)?.to_status, 'integration');
});
