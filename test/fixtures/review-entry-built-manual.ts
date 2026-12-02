// Manual built-artifact probe. Runs build/px.mjs (run `npm run build` first)
// against a disposable Git/SQLite fixture holding the TASK-2789 shape: an active
// Mission whose round awaits review, with retained integration-repair history.
// The agent launcher is a PATH shim that exits 0; Git, shell checks and SQLite are real.
// Run: node --import tsx --import ./test/bootstrap-parallix-home.ts test/fixtures/review-entry-built-manual.ts
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { seedRetainedRepair } from './review-repair-recovery.js';
import { captureRecoveryEvidence } from '../../src/application/recovery-evidence.js';
import { missionVersion } from '../../src/application/domain-ports.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { applyReviewerCommand, reviewFindingId } from '../../src/domain/review.js';
import { openRepairFixture } from '../lib/integration-repair-fixture.js';
import { reviewJoinPolicyArtifact } from '../unit/application/verification-policy/policy-artifact.fixture.js';
import { readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';
import { SqliteOperationalHistoryRepository } from '../../src/adapters/sqlite/operational-history-repository.js';
import { HUMAN_REVIEW_PASS_EVENT, type HumanReviewPass } from '../../src/application/ports/verification-policy.js';
import { REVIEW_START_DECISION_EVENT } from '../../src/application/verification-policy/review-start-decision.js';
import { verifiedRepairReceipt } from '../../src/domain/repair-coverage.js';

const BUILT = path.resolve('build/px.mjs');
const exec = promisify(execFile);

function builtEnvironment(t: TestContext, codexStub?: string): NodeJS.ProcessEnv {
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'px-shim-'));
  t.after(() => { fs.rmSync(shim, { recursive: true, force: true }); });
  for (const name of ['opencode', 'pi', 'claude', 'codex']) {
    const script = name === 'codex' && codexStub ? codexStub : '#!/bin/sh\necho "shim $0 $*" >&2\nexit 0\n';
    fs.writeFileSync(path.join(shim, name), script, { mode: 0o755 });
  }
  return { ...process.env, PATH: `${shim}:${process.env.PATH}`, PARALLIX_NO_BUBBLEWRAP: '1' };
}

function approvingReviewer(slug: string): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = --help ] || [ "$1" = --version ]; then echo "codex stub"; exit 0; fi',
    'mkdir -p .workflow',
    'git rev-parse HEAD >> .workflow/reviewer-dispatches',
    `exec "${process.execPath}" "${BUILT}" verdict approve --slug "${slug}" --actor codex --comment 'Disposable reviewer approval'`,
  ].join('\n');
}

test('built px verdict resumes the retained approval and reuses its current tests on replay (px-0082.07)', { timeout: 60000 }, async t => {
  const artifact = reviewJoinPolicyArtifact();
  artifact.vectors.push({ action: 'merge', values: artifact.states.map(() => 100) });
  const fixture = await openRepairFixture({ slug: 'px-9876', recordBaseline: true,
    gateCommand: 'mkdir -p .workflow && git rev-parse HEAD >> .workflow/tests-dispatches',
    verificationPolicy: { artifact: 'config/time-policy.json', content: JSON.stringify(artifact) },
  });
  t.after(() => fixture.close());
  const env = { ...builtEnvironment(t, approvingReviewer(fixture.slug)), PARALLIX_CUSTOM_ADMISSION_HOME: process.env.PARALLIX_HOME };
  const px = (...args: string[]) => {
    const result = spawnSync(process.execPath, [BUILT, ...args], { cwd: fixture.worktree, env, encoding: 'utf8', timeout: 20000 });
    const output = result.stdout + result.stderr;
    t.diagnostic(`px ${args.join(' ')} exit=${result.status}\n${output}`);
    assert.equal(result.status, 0, output);
    return output;
  };
  const revision = fixture.approvedRevision;
  const priorDecision = (await fixture.load()).review!.rounds[0].decision;
  assert.equal(priorDecision?.revision, revision);
  assert.equal(readIntegrationGateRun(fixture.worktree), null);
  px('review', fixture.slug, '--status');
  const approve = () => px('verdict', 'approve', '--slug', fixture.slug, '--actor', 'operator', '--comment', 'Disposable human approval');
  assert.match(approve(), /Policy-selected integration tests passed/);
  const run = readIntegrationGateRun(fixture.worktree);
  assert.ok(run?.gateRunId);
  assert.equal(run.revision, revision);
  assert.equal(run.status, 'passed');
  approve();

  const mission = await fixture.load();
  assert.equal(mission.status, 'integration');
  assert.equal(mission.review?.rounds.length, 1);
  assert.deepEqual(mission.review.rounds[0].decision, priorDecision);
  assert.equal(readIntegrationGateRun(fixture.worktree)?.gateRunId, run.gateRunId);
  const dispatches = fs.readFileSync(path.join(fixture.worktree, '.workflow/tests-dispatches'), 'utf8').trim().split('\n');
  assert.deepEqual(dispatches, [revision]);
  const reviewerDispatches = path.join(fixture.worktree, '.workflow/reviewer-dispatches');
  assert.equal(fs.existsSync(reviewerDispatches), false);
  const history = await new SqliteOperationalHistoryRepository(fixture.database)
    .findByTypes([REVIEW_START_DECISION_EVENT, HUMAN_REVIEW_PASS_EVENT]);
  const passes = history.filter(row => row.eventType === HUMAN_REVIEW_PASS_EVENT)
    .map(row => JSON.parse(row.eventData) as HumanReviewPass);
  const actions = history.filter(row => row.eventType === REVIEW_START_DECISION_EVENT)
    .map(row => JSON.parse(row.eventData).actualAction as string);
  assert.deepEqual(passes.map(pass => [pass.round, pass.revision]), [[1, revision]]);
  assert.deepEqual(actions, ['tests']);
  t.diagnostic(JSON.stringify({ round: 1, revision, decision: priorDecision?.kind, lane: mission.status,
    dispatches, actions, humanPasses: passes.length, receipt: run.gateRunId }));

  assert.match(px('review', fixture.slug, '--reviewer', 'codex'), /continuing in the fresh review round/);
  const fresh = (await fixture.load()).review?.rounds.at(-1);
  assert.equal(fresh?.number, 2);
  assert.equal(fresh.subject.revision, revision);
  assert.equal(fresh.decision?.kind, 'approved');
  assert.equal(fs.readFileSync(reviewerDispatches, 'utf8').trim(), revision);
  assert.equal(fs.readFileSync(path.join(fixture.worktree, '.workflow/tests-dispatches'), 'utf8').trim(), revision);
  t.diagnostic(JSON.stringify({ round: fresh.number, revision: fresh.subject.revision,
    decision: fresh.decision.kind, reviewersDispatched: 1, testsDispatched: 1 }));
});

test('built px verdict waits for the owner of a concurrent review (px-0082.07)', { timeout: 45000 }, async t => {
  const artifact = reviewJoinPolicyArtifact();
  artifact.vectors.push({ action: 'merge', values: artifact.states.map(() => 100) });
  const fixture = await openRepairFixture({ slug: 'px-9877', state: 'undecided-review', recordBaseline: true,
    gateCommand: 'mkdir -p .workflow && git rev-parse HEAD >> .workflow/tests-dispatches && '
      + 'for i in $(seq 1 200); do test -f .workflow/release-tests && exit 0; sleep 0.1; done; exit 1',
    verificationPolicy: { artifact: 'config/time-policy.json', content: JSON.stringify(artifact) },
  });
  t.after(() => fixture.close());
  const env = { ...builtEnvironment(t, approvingReviewer(fixture.slug)), PARALLIX_CUSTOM_ADMISSION_HOME: process.env.PARALLIX_HOME };
  const run = async (...args: string[]) => {
    try {
      const result = await exec(process.execPath, [BUILT, ...args], { cwd: fixture.worktree, env, encoding: 'utf8', timeout: 26000 });
      return { code: 0, output: result.stdout + result.stderr };
    } catch (error) {
      const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
      return { code: failure.code, output: `${failure.stdout ?? ''}${failure.stderr ?? ''}${failure.message}` };
    }
  };
  const files = path.join(fixture.worktree, '.workflow');
  fs.mkdirSync(files, { recursive: true });
  const tests = path.join(files, 'tests-dispatches');
  const review = run('review', fixture.slug, '--reviewer', 'codex');
  const revision = fixture.approvedRevision;
  let verdict;
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (fs.existsSync(tests) && (await fixture.load()).review?.rounds[0].decision?.kind === 'approved') { break; }
      await delay(100);
    }
    assert.ok(fs.existsSync(tests), 'concurrent tests still hold the review');
    assert.equal((await fixture.load()).review?.rounds[0].decision?.revision, revision);
    verdict = await run('verdict', 'approve', '--slug', fixture.slug, '--actor', 'operator', '--comment', 'Approve while tests run');
    t.diagnostic(`verdict exit=${verdict.code}\n${verdict.output}`);
  } finally {
    fs.writeFileSync(path.join(files, 'release-tests'), '');
    const settled = await review;
    t.diagnostic(`review exit=${settled.code}\n${settled.output.slice(-1800)}`);
    assert.equal(settled.code, 0, settled.output);
  }
  const mission = await fixture.load();
  const receipt = readIntegrationGateRun(fixture.worktree);
  const passes = await new SqliteOperationalHistoryRepository(fixture.database).findByTypes([HUMAN_REVIEW_PASS_EVENT]);
  const recorded = passes.map(row => JSON.parse(row.eventData) as HumanReviewPass);
  t.diagnostic(JSON.stringify({ round: mission.review?.rounds.at(-1)?.number, revision, lane: mission.status,
    receipt: receipt?.gateRunId, humanPasses: recorded.map(pass => [pass.round, pass.revision]),
    tests: fs.readFileSync(tests, 'utf8').trim(), reviewers: fs.readFileSync(path.join(files, 'reviewer-dispatches'), 'utf8').trim() }));
  assert.equal(verdict.code, 0, verdict.output);
  assert.match(verdict.output, /Waiting for workflow/);
  assert.equal(mission.review?.rounds.length, 1);
  assert.equal(mission.review.rounds[0].decision?.revision, revision);
  assert.equal(mission.status, 'integration');
  assert.equal(receipt?.revision, revision);
  assert.equal(receipt.status, 'passed');
  assert.deepEqual(recorded.map(pass => [pass.round, pass.revision]), [[1, revision]]);
  assert.equal(fs.readFileSync(tests, 'utf8').trim(), revision);
  assert.equal(fs.readFileSync(path.join(files, 'reviewer-dispatches'), 'utf8').trim(), revision);
});

for (const phase of ['recovery', 'failed-check'] as const) {
  test(`built px review: retained repair ${phase}`, { timeout: 60000 }, async t => {
    const trace = '.workflow/retained-exact-runs';
    const checked = 'if shopt -q login_shell; then cd .workflow && echo exact >> retained-exact-runs; fi';
    const { fixture, opened, command, repair } = await seedRetainedRepair(phase, t, false,
      phase === 'recovery' ? checked : 'false');
    if (phase === 'recovery') {
      fs.writeFileSync(path.join(fixture.worktree, 'repaired.txt'), 'disposable fix\n');
      fixture.git(fixture.worktree, ['add', 'repaired.txt']);
      fixture.git(fixture.worktree, ['commit', '-qm', 'Commit the disposable fix']);
    }
    const env = builtEnvironment(t, phase === 'recovery' ? approvingReviewer(fixture.slug) : undefined);
    const px = (...args: string[]) => spawnSync('node', [BUILT, ...args], { cwd: fixture.worktree, env, encoding: 'utf8', timeout: 50000 });
    const input = { missionId: fixture.slug, cwd: fixture.worktree, command, capturedRevision: fixture.approvedRevision,
      signal: null, exitCode: 1, stdout: 'original interrupted check', stderr: 'original gate failure' };
    const original = captureRecoveryEvidence(input).ref!;
    let selectedOriginal = original;
    let selectedName = opened.name;
    if (phase === 'recovery') {
      const current = (await fixture.load()).checkpoints.at(-1)!.repair!;
      const failureEvidenceId = `${original.incidentId}:${original.attempt}`;
      await repair.open({ slug: fixture.slug, incidentId: current.incidentId, command, attempt: current.attempt,
        worktree: fixture.worktree, failureRevision: fixture.approvedRevision, failureEvidenceId });
      const anotherRevision = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.worktree, encoding: 'utf8' }).stdout.trim();
      assert.notEqual(anotherRevision, fixture.approvedRevision);
      selectedOriginal = captureRecoveryEvidence({ ...input, capturedRevision: anotherRevision, stdout: 'different invocation' }).ref!;
      const selected = await repair.open({ slug: fixture.slug, incidentId: 'second-interrupted-incident', command, attempt: 1,
        worktree: fixture.worktree, failureRevision: anotherRevision,
        failureEvidenceId: `${selectedOriginal.incidentId}:${selectedOriginal.attempt}` });
      assert.ok(selected);
      selectedName = selected.name;
    }
    for (const name of new Set([opened.name, selectedName])) {
      const recorded = px('checkpoint', 'record', '--slug', fixture.slug, '--name', name, '--criterion', 'feature ships', '--evidence', 'feature.txt', '--next', 'Run authorized checks');
      assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
    }
    const result = px('review', fixture.slug);
    const output = `${result.stdout}${result.stderr}`;
    t.diagnostic(`built px review ${phase}: exit=${result.status}\n${output.slice(-1200)}`);
    assert.doesNotMatch(output, /Review is not ready to resume/);
    const after = await fixture.load();
    const selected = after.checkpoints.find(cp => cp.name === selectedName)!;
    t.diagnostic(`status=${after.status} ${selected.name} verified=${selected.repair?.verified}`);
    if (phase === 'failed-check') {
      assert.notEqual(result.status, 0, 'a false original check never succeeds');
      assert.equal(after.checkpoints.at(-1)?.repair?.verified, false);
      const returns = await fixture.database.query<{ from_status: string | null; to_status: string; trigger: string; return_stage: string | null }>(
        'SELECT from_status, to_status, trigger, return_stage FROM board_lane_events WHERE mission_id = ? ORDER BY id',
        [fixture.slug],
      );
      t.diagnostic(`built px review lane returns: ${JSON.stringify(returns)}`);
      assert.deepEqual(returns.filter(event => event.return_stage !== null)
        .map(event => [event.from_status, event.to_status, event.trigger, event.return_stage]),
        [['review', 'active', 'rebound-to-active', 'declared-gates']],
        'the built CLI records the gate send-back return at declared-gates');
      assert.ok(returns.every(event => event.return_stage !== 'agent-review'),
        'a declared-gate send-back never claims an agent-review return');
    } else {
      assert.equal(result.status, 0, output);
      const receipt = verifiedRepairReceipt(selected);
      assert.ok(receipt, output);
      assert.equal(receipt.verifiedOccurrence.failureRevision, selectedOriginal.capturedRevision);
      assert.equal(receipt.verifiedOccurrence.failureEvidenceId, `${selectedOriginal.incidentId}:${selectedOriginal.attempt}`);
      assert.deepEqual(receipt.coveredOccurrences.map(item => [item.checkpoint, item.failureRevision, item.failureEvidenceId]),
        [[opened.name, fixture.approvedRevision, `${original.incidentId}:${original.attempt}`]]);
      assert.match(output, /recorded evidence was certified by the exact check/);
      assert.equal(fs.readFileSync(path.join(fixture.worktree, trace), 'utf8'), 'exact\n');
      const replay = px('review', fixture.slug);
      assert.doesNotMatch(replay.stdout + replay.stderr, /recorded evidence was certified by the exact check|selected occurrence/);
      assert.equal(fs.readFileSync(path.join(fixture.worktree, trace), 'utf8'), 'exact\n');
      assert.deepEqual(verifiedRepairReceipt((await fixture.load()).checkpoints.find(cp => cp.name === selectedName)!), receipt);
      const status = px('status', fixture.slug);
      assert.equal(status.status, 0, status.stderr);
      const next = status.stdout.split('\n').filter(line => /Next action|Review:|harness verified:/.test(line));
      assert.ok(next.some(line => line.includes('px integrate') || line.includes('human review')), status.stdout);
      t.diagnostic(JSON.stringify({ occurrence: receipt.verifiedOccurrence, covered: receipt.coveredOccurrences, check: receipt.execution,
        replay: 'reused receipt', next }));
    }
  });
}

for (const sentBy of ['operator', 'reviewer'] as const) {
  test(`built px active resumes a ${sentBy}-sent fixing round at the stage it left`, { timeout: 90000 }, async t => {
    const fixture = await openRepairFixture({ slug: `task-resume-${sentBy}`, state: 'undecided-review' });
    t.after(() => fixture.close());
    const store = new SqliteMissionStore(fixture.database);
    const mission = await fixture.load();
    const review = applyReviewerCommand(mission.review!, {
      type: 'request-changes',
      ...(sentBy === 'operator' ? { source: { kind: 'operator' as const, author: 'magnus' } } : {}),
      decidedAt: '2026-11-10T10:30:00.000Z', comment: null,
      findings: [{ id: reviewFindingId('resume-finding'), summary: 'Unresolved resume finding', location: null }],
    });
    await store.save({ ...mission, review }, missionVersion(await fixture.version()));
    const result = spawnSync('node', [BUILT, 'active', fixture.slug], {
      cwd: fixture.worktree, env: builtEnvironment(t), encoding: 'utf8', timeout: 80000,
    });
    t.diagnostic(`built px active (${sentBy} round): exit=${result.status}\n${`${result.stdout}${result.stderr}`.slice(-1200)}`);
    const returns = await fixture.database.query<{ from_status: string | null; to_status: string;
      trigger: string; return_stage: string | null }>(
      'SELECT from_status, to_status, trigger, return_stage FROM board_lane_events WHERE mission_id = ? ORDER BY id',
      [fixture.slug],
    );
    assert.deepEqual(returns.filter(event => event.trigger === 'rebound-to-active')
      .map(event => [event.from_status, event.to_status, event.return_stage]),
    [['review', 'active', sentBy === 'operator' ? 'human-review' : 'agent-review']]);
  });
}
