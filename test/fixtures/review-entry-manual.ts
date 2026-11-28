// Manual production-composition probe. All state belongs to disposable fixtures;
// Git, shell checks and SQLite are real, and agent/provider boundaries are doubled.
// Run: node --import tsx --import ./test/bootstrap-parallix-home.ts test/fixtures/review-entry-manual.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { retainedRepairCase } from './review-repair-recovery.js';
import { openRepairFixture, fixturePolicyBinding } from '../lib/integration-repair-fixture.js';
import { run as runCli } from '../../src/composition/create-cli.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { recordApproval } from '../../src/adapters/review/review-round.js';
import { reviewerResultAttribution } from '../../src/adapters/review/reviewer-result-attribution.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { REVIEW_START_DECISION_EVENT } from '../../src/application/verification-policy/review-start-decision.js';
import { REVIEW_START_OUTCOME_EVENT } from '../../src/application/verification-policy/review-start-outcome.js';
import type { ReviewStartDecision } from '../../src/application/ports/verification-policy.js';

for (const scenario of [
  { label: 'inferred first entry refuses missing diagnostics and evidence', phase: 'acknowledgment', inferred: true, first: true },
  { label: 'explicit first entry repairs and reaches independent reviewer', phase: 'recovery', inferred: false, first: true },
  { label: 'inferred existing review resumes repair and independent verdict', phase: 'recovery', inferred: true, first: false },
  { label: 'original false check returns failure without approval', phase: 'failed-check', inferred: false, first: false },
  { label: 'new blocker retains diagnostics and returns failure', phase: 'new-blocker', inferred: true, first: false },
] as const) {
  test(`manual px review: ${scenario.label}`, { timeout: 10000 }, async t => {
    await retainedRepairCase(scenario.phase, scenario.inferred, t, scenario.first);
    t.diagnostic('Production create-cli composition; disposable Git/SQLite; provider=none; launcher doubled; fixture cleanup restored environment and removed state.');
  });
}

for (const scenario of ['tests-only', 'blocking-stale'] as const) {
  test(`manual direct px review: ${scenario}`, { timeout: 20000 }, async t => {
    const fixture = await openRepairFixture({ slug: scenario === 'tests-only' ? 'px-8101' : 'px-8102', verificationPolicy: fixturePolicyBinding(),
      gateCommand: 'mkdir -p .workflow && printf "gate\\n" >> .workflow/probe-gate-runs' });
    t.after(async () => {
      setWorkflowLaunchPort(null);
      setCommandPathProbe(null);
      setLauncherHealthProbe(null);
      await fixture.close();
    });
    const store = new SqliteMissionStore(fixture.database);
    const original = (await fixture.load()).review!.rounds[0];
    const launches: { round: number; revision: string }[] = [];
    setCommandPathProbe(() => '/fixture-agent');
    setLauncherHealthProbe(() => ({ ok: true as const }));
    setWorkflowLaunchPort(({ worktree }) => ({
      invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
      resultPromise: (async () => {
        const current = (await fixture.load()).review!.rounds.at(-1)!;
        const revision = String(current.reviewerPolicy?.revision ?? current.subject.revision);
        launches.push({ round: current.number, revision });
        assert.equal(scenario, 'blocking-stale', 'tests-only continuation must not start another reviewer');
        assert.equal(current.number, 2);
        const startRecorded = async () => (await readStarts()).some(start => start.actualAction === 'agent' && start.verdictCorrelation.startsWith('review:2:'));
        for (let attempt = 0; attempt < 400 && !await startRecorded(); attempt++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal(await startRecorded(), true, 'the launch observer records its start before the fixture publishes a verdict');
        const result = await recordApproval(fixture.slug, {
          promotion: 'verdict', revision, decidedAt: new Date().toISOString(), comment: 'fixture review',
          result: reviewerResultAttribution(current.reviewer, { status: 0 }),
        }, { missionStore: store });
        assert.deepEqual(result, { outcome: 'recorded' });
        return { status: 0, stdout: '', stderr: '' };
      })(),
    }));
    const messages: string[] = [];
    const review = async () => {
      const code = await runCli(['review', fixture.slug], { baseCwd: fixture.worktree,
        log: message => { messages.push(message); return message; }, error: message => { messages.push(message); return message; } });
      assert.equal(code, 0, messages.join('\n'));
    };
    const readRun = () => readIntegrationGateRun(fixture.worktree, resolveConfiguration(process.env));
    const evidence = (type: string) => fixture.database.query<{ event_data: string }>(
      'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [type]);
    const readStarts = async () => (await evidence(REVIEW_START_DECISION_EVENT)).map(row => JSON.parse(row.event_data) as ReviewStartDecision);
    const gateExecutions = () => fs.readFileSync(path.join(fixture.worktree, '.workflow/probe-gate-runs'), 'utf8').trim().split('\n').length;

    await review();
    const originalRun = readRun();
    assert.equal(originalRun?.status, 'passed');
    assert.equal(originalRun.revision, fixture.approvedRevision);
    assert.deepEqual((await fixture.load()).review!.rounds, [original]);
    const originalStarts = await readStarts();
    assert.equal(originalStarts[0]?.actualAction, 'tests');
    assert.equal(originalStarts[0].recommendedAction, 'tests');
    const originalOutcomes = await evidence(REVIEW_START_OUTCOME_EVENT);
    assert.ok(originalOutcomes.some(row => {
      const outcome = JSON.parse(row.event_data);
      return outcome.startKey === originalStarts[0].idempotencyKey && outcome.passed === true;
    }));

    if (scenario === 'tests-only') {
      await review();
      assert.equal(readRun()?.gateRunId, originalRun.gateRunId);
      assert.equal(gateExecutions(), 1);
      assert.deepEqual((await fixture.load()).review!.rounds, [original]);
      assert.deepEqual(launches, []);
      t.diagnostic('tests-only: next action tests; round 1 stayed approved; zero reviewer launches; one passing gate receipt reused on repeat entry.');
      return;
    }

    fs.writeFileSync(path.join(fixture.worktree, 'feature.txt'), 'changed feature\n');
    fixture.git(fixture.worktree, ['add', 'feature.txt']);
    fixture.git(fixture.worktree, ['commit', '-m', 'change the approved patch']);
    const candidate = fixture.git(fixture.worktree, ['rev-parse', 'HEAD']);
    await review();
    const reopened = (await fixture.load()).review!.rounds;
    assert.equal(reopened.length, 2);
    assert.deepEqual(reopened[0].subject, original.subject);
    assert.ok(reopened[0].decision?.kind === 'approved');
    const { revocation, supersession, ...verdict } = reopened[0].decision;
    assert.deepEqual(verdict, original.decision);
    assert.equal(revocation?.cause?.kind, 'stale-approval');
    assert.equal(supersession?.supersedingRevision, candidate);
    assert.equal(reopened[1]?.subject.revision, candidate);
    assert.equal(reopened[1].decision?.kind, 'approved');
    assert.deepEqual(launches, [{ round: 2, revision: candidate }]);
    const successorStarts = (await readStarts()).slice(originalStarts.length);
    assert.ok(successorStarts.some(start => start.actualAction === 'agent' && start.verdictCorrelation.startsWith('review:2:')));
    assert.deepEqual((await readStarts()).slice(0, originalStarts.length), originalStarts);
    assert.deepEqual((await evidence(REVIEW_START_OUTCOME_EVENT)).slice(0, originalOutcomes.length), originalOutcomes);
    const successorRun = readRun();
    assert.equal(successorRun?.revision, candidate);
    assert.notEqual(successorRun.gateRunId, originalRun.gateRunId);
    await review();
    assert.equal(gateExecutions(), 2);
    assert.equal(launches.length, 1);
    assert.deepEqual((await fixture.load()).review!.rounds, reopened);
    t.diagnostic(`blocking-stale: next policy work ${successorStarts.map(start => start.actualAction).join(', ')}; round 1 approval revoked and retained in history; round 2 reviewed and approved ${candidate}; one reviewer launch and no duplicate round on repeat entry.`);
  });
}
