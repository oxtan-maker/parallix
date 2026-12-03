// Manual production-composition probe. All state belongs to disposable fixtures;
// Git, shell checks and SQLite are real, and agent/provider boundaries are doubled.
// Run: node --import tsx --import ./test/bootstrap-parallix-home.ts test/fixtures/review-entry-manual.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { retainedRepairCase } from './review-repair-recovery.js';
import { openRepairFixture, fixturePolicyBinding, integrationGateCommand, type RepairFixture } from '../lib/integration-repair-fixture.js';
import { run as runCli } from '../../src/composition/create-cli.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { recordApproval } from '../../src/adapters/review/review-round.js';
import { reviewerResultAttribution } from '../../src/adapters/review/reviewer-result-attribution.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { REVIEW_START_DECISION_EVENT, reviewStartDecision } from '../../src/application/verification-policy/review-start-decision.js';
import { REVIEW_START_OUTCOME_EVENT, reviewStartOutcome } from '../../src/application/verification-policy/review-start-outcome.js';
import type { ReviewStartDecision, ReviewStartOutcome } from '../../src/application/ports/verification-policy.js';
import { missionVersion } from '../../src/application/domain-ports.js';
import { OperationalHistoryService } from '../../src/application/services/operational-history-service.js';
import { SqliteOperationalHistoryRepository } from '../../src/adapters/sqlite/operational-history-repository.js';
import { INTEGRATION_VALIDATION_EVENT_TYPE } from '../../src/application/integrate/validation-marker.js';
import { REBOUND_REPAIR_EVENT } from '../../src/application/rebound-telemetry.js';
import { currentReviewRound, revokeApprovedDecision } from '../../src/domain/review.js';
import { createPolicyArtifactLoader } from '../../src/adapters/config/verification-policy.js';
import { createGitChangeIdentity } from '../../src/adapters/git/change-identity.js';
import { syntheticPolicyArtifactV2 } from '../unit/application/verification-policy/policy-artifact.fixture.js';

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

const reviewGateCommand = 'mkdir -p .workflow && git rev-parse HEAD >> .workflow/task-2874-gate-runs';
const verificationPolicy = { artifact: 'config/time-policy.json', content: JSON.stringify(syntheticPolicyArtifactV2()) };

function publicPxEnvironment(fixture: RepairFixture) {
  return { HOME: fixture.root, PATH: '/usr/bin:/bin', PRIMARY_WORKTREE: fixture.repo,
    PARALLIX_HOME: fixture.stateHome, PARALLIX_CUSTOM_ADMISSION_HOME: fixture.stateHome,
    PARALLIX_NO_BUBBLEWRAP: '1', PARALLIX_NO_TUI: '1', PARALLIX_TEST_NO_FORGEJO: '1', NO_COLOR: '1' };
}

function publicPx(fixture: RepairFixture, ...args: string[]) {
  const entry = fileURLToPath(new URL('../../src/entry/px.ts', import.meta.url));
  const stub = new URL('./e2e-lifecycle-fake-agent-preload.ts', import.meta.url).href;
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', stub, entry, ...args], {
    cwd: fixture.worktree, encoding: 'utf8', timeout: 25_000, env: publicPxEnvironment(fixture),
  });
}

async function pinTestPolicy(fixture: RepairFixture, revision: string, policy = verificationPolicy) {
  const loaded = createPolicyArtifactLoader(fixture.worktree, policy)();
  assert.equal(loaded.kind, 'artifact');
  const mission = await fixture.load();
  const changeIdentity = createGitChangeIdentity(fixture.worktree).changeIdentity(revision, 'main');
  assert.ok(changeIdentity);
  const repo = new SqliteOperationalHistoryRepository(fixture.database);
  const scope = { missionId: mission.id, repositoryId: mission.repositoryId, changeIdentity };
  const pin = await new OperationalHistoryService(repo).resolveReviewEntryPin({ ...scope, artifactSha256: loaded.hash, failureReason: null });
  assert.equal(pin?.artifactSha256, loaded.hash);
  return { repo, scope, hash: loaded.hash };
}

function readReviewRun(fixture: RepairFixture) {
  return readIntegrationGateRun(fixture.worktree, resolveConfiguration(publicPxEnvironment(fixture)));
}

async function readReviewEvidence<T>(fixture: RepairFixture, type: string): Promise<T[]> {
  const rows = await fixture.database.query<{ event_data: string }>(
    'SELECT event_data FROM operational_history WHERE event_type = ? ORDER BY id', [type]);
  return rows.map(row => JSON.parse(row.event_data) as T);
}

async function assertOneReviewRun(fixture: RepairFixture, revision: string, hash: string, changeIdentity: string,
  archivedRunId?: string) {
  const run = readReviewRun(fixture);
  assert.equal(run?.status, 'passed');
  assert.ok(run.gateRunId);
  assert.equal(run.revision, revision);
  assert.equal(run.current, true);
  assert.equal(fs.readFileSync(path.join(fixture.worktree, '.workflow/task-2874-gate-runs'), 'utf8').trim(), revision);
  const starts = await readReviewEvidence<ReviewStartDecision>(fixture, REVIEW_START_DECISION_EVENT);
  const tests = starts.filter(start => start.actualAction === 'tests' && start.gateRunId !== archivedRunId);
  assert.equal(tests.length, 1);
  const [start] = tests;
  assert.equal(start.gateRunId, run.gateRunId);
  assert.equal(start.changeIdentity, changeIdentity);
  assert.equal(start.artifactSha256, hash);
  const outcomes = await readReviewEvidence<ReviewStartOutcome>(fixture, REVIEW_START_OUTCOME_EVENT);
  const recorded = outcomes.filter(outcome => outcome.startKey === start.idempotencyKey);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].passed, true);
  assert.equal(recorded[0].gateFinishedAt, run.finishedAt);
  return { start, starts, run };
}

test('manual px review: reopened pin records tests after integration repair (TASK-2874)', { timeout: 60_000 }, async t => {
  const fixture = await openRepairFixture({ slug: 'px-9826', verificationPolicy,
    gateCommand: `${reviewGateCommand} && ${integrationGateCommand()}` });
  t.after(() => fixture.close());
  const { worktree, slug, approvedRevision, database } = fixture;
  const gateKey = 'unit';
  const command = `${reviewGateCommand} && ${integrationGateCommand()}`;
  const check = () => spawnSync('bash', ['-c', integrationGateCommand()], { cwd: worktree, encoding: 'utf8', timeout: 2_000 });
  assert.equal(check().status, 1, 'the original checkout fails the configured gate');
  fs.writeFileSync(path.join(worktree, 'repaired.txt'), 'repaired\n');
  fixture.git(worktree, ['add', 'repaired.txt']);
  fixture.git(worktree, ['commit', '-m', 'complete the fixture repair']);
  const proofRevision = fixture.git(worktree, ['rev-parse', 'HEAD']);
  assert.equal(check().status, 0, 'the repaired checkout passes the same gate');

  const failedAt = '2026-11-25T09:29:50.542Z';
  const proofAt = '2026-11-25T10:18:55.457Z';
  const repairedAt = '2026-11-25T10:18:55.596Z';
  const occurrenceId = 'manual-pre-completion-proof';
  const mission = await fixture.load();
  assert.ok(mission.status === 'integration', 'the fixture begins with an open integration mission');
  assert.ok(mission.declaredGates, 'the fixture provides the authorized gate list');
  assert.ok(mission.successCriteria, 'the fixture provides the authorized success criteria');
  const review = revokeApprovedDecision(mission.review!, 1, { revokedAt: failedAt, revokedBy: 'workflow',
    reason: 'fixture gate failed', cause: { kind: 'integration-gate-failure', gate: gateKey } });
  const [checkpoint] = mission.checkpoints;
  const version = await fixture.version();
  await new SqliteMissionStore(database).save({ ...mission, status: 'review', rawStatus: 'review', review,
    checkpoints: [{ ...checkpoint,
      goalCheck: [{ criterion: 'feature ships', evidence: 'repaired.txt', recordedRound: 2 }],
      recording: { recordedAt: proofAt, recordedRound: 2, missionRevision: version + 1 },
      repair: { incidentId: occurrenceId, gateKey, command, attempt: 1,
      authorizedGates: mission.declaredGates, authorizedCriteria: mission.successCriteria, evidenceRecorded: true, verified: true } }],
  }, missionVersion(version));
  const { repo: history, scope, hash } = await pinTestPolicy(fixture, proofRevision);
  const archivedRunId = 'manual-settled-green';
  const startedAt = '2026-11-25T10:17:00.000Z';
  const priorStart = reviewStartDecision({ ...scope, artifactSha256: hash, actualAction: 'tests', recommendedAction: 'tests',
    predictedPassProbability: { agent: null, human: null, tests: null }, operatorOverride: false,
    verdictCorrelation: archivedRunId, agentRunId: null, gateRunId: archivedRunId, operationId: null, failureReason: null }, 1, false);
  const priorOutcome = reviewStartOutcome({ ...scope, startKey: priorStart.idempotencyKey, actualAction: 'tests', passed: true,
    gateFinishedAt: proofAt, runDurationMs: null, reviewMs: null, humanWaitMs: null, findingCount: null, verdictSource: null, rebuttal: null });
  await history.append({ eventType: REVIEW_START_DECISION_EVENT, createdAt: startedAt,
    eventData: JSON.stringify({ ...priorStart, recordedAt: startedAt }) });
  await history.append({ eventType: REVIEW_START_OUTCOME_EVENT, createdAt: proofAt,
    eventData: JSON.stringify({ ...priorOutcome, recordedAt: proofAt }) });
  await history.append({ eventType: INTEGRATION_VALIDATION_EVENT_TYPE, createdAt: proofAt,
    eventData: JSON.stringify({ missionId: slug, sha: proofRevision, hooks: [gateKey] }) });
  await history.append({ eventType: REBOUND_REPAIR_EVENT, createdAt: repairedAt, eventData: JSON.stringify({
    missionId: slug, repositoryId: mission.repositoryId, occurrenceId, reasonKind: 'gate-failure',
    area: 'integration gates', outcome: 'pass',
  }) });

  assert.equal(readReviewRun(fixture), null, 'historical validation supplies no executor receipt');
  const statusLines: string[] = [];
  const statusLog = t.mock.method(console, 'log', (line: string) => { statusLines.push(line); });
  try { assert.equal(await runCli(['status', slug], { baseCwd: worktree }), 0); }
  finally { statusLog.mock.restore(); }
  const status = statusLines.join('\n');
  assert.match(status, /^Review: round 2, phase reviewing, disposition none$/m);
  const verificationHistory = status.match(/^Verification policy history:.*(?:\n  \d+\..*)*/m)?.[0];
  assert.equal(verificationHistory, [
    'Verification policy history: 4 entries; integration tests not current (evidence does not cover the current verification inputs)',
    '  1. agent verdict passed', '  2. tests verdict failed', '  3. tests repair', '  4. tests verdict passed',
  ].join('\n'));
  const result = publicPx(fixture, 'review', slug, '--reviewer', 'codex');
  const reviewOutput = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, reviewOutput);
  assert.match(reviewOutput, /Launching: in-process-fake-agent/);
  const { start, starts, run } = await assertOneReviewRun(fixture, proofRevision, hash, scope.changeIdentity, archivedRunId);
  assert.equal(start.recommendedAction, 'tests');
  assert.equal(start.failureReason, null);
  const current = currentReviewRound((await fixture.load()).review!);
  assert.equal(current.number, 2);
  assert.equal(current.phase, 'approved');
  assert.equal(current.decision?.revision, proofRevision, 'the stub review covers the tested revision');
  assert.equal(fixture.git(worktree, ['rev-parse', 'HEAD']), proofRevision, 'review leaves the tested revision in place');
  const human = starts.find(action => action.actualAction === 'human' && action.verdictCorrelation === 'review:2:human-verdict');
  assert.ok(human, reviewOutput);
  t.diagnostic(JSON.stringify({ invocation: `px review ${slug} --reviewer codex`, failedRevision: approvedRevision,
    revision: proofRevision, testsActions: 1, recommendation: start.recommendedAction, pin: hash,
    receipt: run.gateRunId, handoff: human.verdictCorrelation, reviewExit: result.status }));
});

for (const reason of ['history-invalid', 'artifact-hash-mismatch'] as const) {
  test(`manual built px review: ${reason} stops an approved candidate (TASK-2887.03)`, { timeout: 10_000 }, async t => {
    // Both checkouts resolve the artifact outside Git, so replacing it leaves approval current.
    const policy = { ...verificationPolicy, artifact: '../verification-policy.json' };
    const fixture = await openRepairFixture({ slug: 'px-9827', state: 'approved-review', verificationPolicy: policy, gateCommand: reviewGateCommand });
    t.after(() => fixture.close());
    const { slug, approvedRevision, worktree } = fixture;
    const { repo, scope, hash } = await pinTestPolicy(fixture, approvedRevision, policy);
    if (reason === 'artifact-hash-mismatch') {
      fs.writeFileSync(path.resolve(worktree, policy.artifact), fixturePolicyBinding('agent-repair').content);
      assert.equal(createPolicyArtifactLoader(worktree, policy)(hash).kind, 'fixed');
      assert.equal(fixture.git(worktree, ['status', '--porcelain']), '');
    } else {
      await repo.append({ eventType: REBOUND_REPAIR_EVENT, createdAt: new Date().toISOString(),
        eventData: JSON.stringify({ ...scope, reasonKind: 'gate-failure', outcome: 'pass' }) });
    }
    assert.equal(readReviewRun(fixture), null);

    const bin = path.join(fixture.root, '.fixture-bin');
    const agentTrace = path.join(bin, 'agent-started');
    const stub = '#!/bin/sh\ncase "$1" in --help|--version) exit 0;; esac\ntouch "$(dirname "$0")/agent-started"\nexit 99\n';
    for (const agent of ['codex', 'claude', 'opencode', 'qwen', 'vibe', 'pi']) {
      fs.writeFileSync(path.join(bin, agent), stub, { mode: 0o755 });
    }
    const entry = fileURLToPath(new URL('../../build/px.mjs', import.meta.url));
    const mainBefore = fixture.git(fixture.repo, ['rev-parse', 'main']);
    const laneEventsBefore = await fixture.laneEvents();
    const result = spawnSync(process.execPath, [entry, 'review', slug, '--reviewer', 'codex'], {
      cwd: worktree, encoding: 'utf8', timeout: 8_000,
      env: { ...publicPxEnvironment(fixture), PATH: `${bin}:/usr/bin:/bin` },
    });
    const reviewOutput = `${result.stdout}\n${result.stderr}`;
    assert.ifError(result.error);
    assert.equal(result.status, 1, reviewOutput);
    const diagnostic = reviewOutput.split('\n').find(line => line.includes(`POMDP could not select verification for ${slug} (${reason})`));
    assert.ok(diagnostic, reviewOutput);
    assert.equal(fs.existsSync(path.join(worktree, '.workflow/task-2874-gate-runs')), false);
    assert.equal(fs.existsSync(agentTrace), false);
    assert.equal(readReviewRun(fixture), null);
    assert.deepEqual(await readReviewEvidence(fixture, REVIEW_START_DECISION_EVENT), []);
    assert.deepEqual(await fixture.laneEvents(), laneEventsBefore);
    const after = await fixture.load();
    assert.equal(after.status, 'review');
    assert.equal(currentReviewRound(after.review!).decision?.revision, approvedRevision);
    assert.equal(fixture.git(fixture.repo, ['rev-parse', 'main']), mainBefore);
    t.diagnostic(`${diagnostic.trim()}. Exit ${result.status}. No gate, agent, human review or merge admission started.`);
  });
}
