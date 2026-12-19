// Manual built-artifact probe. Runs build/px.mjs (run `npm run build` first)
// against a disposable Git/SQLite fixture holding a settled-repair shape: an active
// Mission whose round awaits review, with retained integration-repair history.
// The agent launcher is a PATH shim that exits 0; Git, shell checks and SQLite are real.
// Run: node --import tsx --import ./test/bootstrap-parallix-home.ts test/fixtures/review-entry-built-manual.ts
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { seedRetainedRepair } from './review-repair-recovery.js';
import { captureRecoveryEvidence } from '../../src/application/recovery-evidence.js';
import { missionVersion } from '../../src/application/domain-ports.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { applyImplementerCommand, applyReviewerCommand, changeRevision, currentReviewRound, recordReviewerResult, reviewFindingId, reviewStatus, revokeApprovedDecision } from '../../src/domain/review.js';
import { replaceUnavailableReviewer } from '../../src/domain/reviewer-policy.js';
import { recordApprovalSuperseded } from '../../src/domain/approval-coverage.js';
import { fixturePolicyBinding, openRepairFixture } from '../lib/integration-repair-fixture.js';
import { reviewJoinPolicyArtifact } from '../unit/application/verification-policy/policy-artifact.fixture.js';
import { readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';
import { SqliteOperationalHistoryRepository } from '../../src/adapters/sqlite/operational-history-repository.js';
import { SqliteBlocklistRepository } from '../../src/adapters/sqlite/blocklist-repository.js';
import { OperationalHistoryService } from '../../src/application/services/operational-history-service.js';
import { HUMAN_REVIEW_PASS_EVENT, type HumanReviewPass } from '../../src/application/ports/verification-policy.js';
import { REVIEW_ACTION_STARTED_EVENT } from '../../src/application/ports/review-action-history.js';
import { REVIEW_START_DECISION_EVENT } from '../../src/application/verification-policy/review-start-decision.js';
import { verifiedRepairReceipt } from '../../src/domain/repair-coverage.js';
import { SqliteWorkflowOperationStore } from '../../src/adapters/sqlite/workflow-operation-store.js';
import { chromium } from 'playwright-core';
import { once } from 'node:events';
import { until } from './workflow-board.js';
import { agentFamily } from '../../src/domain/agents.js';
import { missionId } from '../../src/domain/mission.js';
import { configureMissionWriteAuthorization } from '../../src/application/ports/mission-write-authorization.js';
import { RepairCheckpointService } from '../../src/application/repair-checkpoint-service.js';

const BUILT = path.resolve('build/px.mjs');
const exec = promisify(execFile);

function builtEnvironment(t: TestContext, codexStub?: string, claudeUnavailable = false): NodeJS.ProcessEnv {
  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'px-shim-'));
  t.after(() => { fs.rmSync(shim, { recursive: true, force: true }); });
  for (const name of ['opencode', 'pi', 'claude', 'codex']) {
    const script = name === 'codex' && codexStub ? codexStub
      : name === 'claude' && claudeUnavailable ? '#!/bin/sh\nexit 9\n' : '#!/bin/sh\necho "shim $0 $*" >&2\nexit 0\n';
    fs.writeFileSync(path.join(shim, name), script, { mode: 0o755 });
  }
  return { ...process.env, PATH: `${shim}:${process.env.PATH}`, PARALLIX_NO_BUBBLEWRAP: '1' };
}

function approvingReviewer(slug: string, reviewer = 'codex'): string {
  return [
    '#!/bin/sh',
    'if [ "$1" = --help ] || [ "$1" = --version ]; then echo "codex stub"; exit 0; fi',
    'mkdir -p .workflow',
    'git rev-parse HEAD >> .workflow/reviewer-dispatches',
    `exec "${process.execPath}" "${BUILT}" review --submit-review approve --slug "${slug}" --actor ${reviewer} --message 'Disposable reviewer approval'`,
  ].join('\n');
}

for (const entry of ['lead', 'board', 'operator-only', 'candidate-drift', 'reviewer-block', 'settled-reviewer-block',
  'divergent-routing', 'launcher-unavailable', 'worker-launcher-refusal', 'action-limit', 'worker-budget-refusal', 'slow-reviewers',
  'retained-gate-with-reviewer-block', 'operator-tests-handoff', 'lead-worker-budget-refusal', 'overlapping-launcher-change',
  'same-mission-launcher-change', 'recorded-review-settlement', 'unreadable-action-history', 'missing-retained-capture'] as const) {
  test(`admitted settled review through ${entry} (TASK-2882.01)`, { timeout: 60000 }, async t => {
    const approvalControl = entry === 'operator-only';
    const workerBudgetRefusal = entry === 'worker-budget-refusal';
    const leadBudgetRefusal = entry === 'lead-worker-budget-refusal';
    const operatorTestsHandoff = entry === 'operator-tests-handoff';
    const overlappingLauncherChange = entry === 'overlapping-launcher-change';
    const sameMissionOverlap = entry === 'same-mission-launcher-change';
    const launcherChange = overlappingLauncherChange || sameMissionOverlap;
    const recordedSettlement = entry === 'recorded-review-settlement';
    const workerRefusal = entry === 'worker-launcher-refusal' || workerBudgetRefusal;
    const profileLauncher = entry === 'launcher-unavailable' || entry === 'worker-launcher-refusal';
    const divergentRouting = entry === 'divergent-routing';
    const slowReviewers = entry === 'slow-reviewers';
    const unreadableHistory = entry === 'unreadable-action-history';
    const missingCapture = entry === 'missing-retained-capture';
    const evidenceRefusal = unreadableHistory || missingCapture;
    const retainedGate = entry === 'retained-gate-with-reviewer-block' || missingCapture;
    const undecided = entry === 'reviewer-block' || profileLauncher || workerBudgetRefusal || entry === 'action-limit'
      || divergentRouting || retainedGate || recordedSettlement;
    const staleResume = !divergentRouting && !retainedGate && !recordedSettlement
      && (undecided || entry === 'candidate-drift' || entry === 'settled-reviewer-block');
    const gateCommand = 'test -f feature.txt';
    const fixture = await openRepairFixture({ slug: 'px-9878', state: 'undecided-review', recordBaseline: true,
      ...(entry === 'action-limit' ? { reviewActionLimit: 1 } : {}),
      gateCommand, verificationPolicy: fixturePolicyBinding() });
    t.after(() => fixture.close());
    const before = await fixture.load();
    assert.equal(before.closedAt, null);
    const { slug, worktree, repo, approvedRevision, stateHome } = fixture;
    if (entry === 'action-limit') {
      const base = path.join(repo, 'workflow.config.json');
      fs.writeFileSync(base, JSON.stringify({ ...JSON.parse(fs.readFileSync(base, 'utf8')), reviewActionLimit: 40 }));
    }
    const roundOne = slowReviewers
      ? { ...before.review!.rounds[0], implementer: agentFamily('codex'), reviewer: agentFamily('claude') }
      : before.review!.rounds[0];
    const started: NonNullable<typeof before.review> = { ...before.review!, rounds: [{ ...roundOne, reviewerPolicy: {
      revision: roundOne.subject.revision, mode: 'one-independent' as const, selected: [roundOne.reviewer],
      independentAvailable: 1, requiredApprovals: 1, unavailable: [], fallbackReason: null,
    } }] };
    const decidedAt = '2026-09-20T11:00:00Z';
    const findingId = reviewFindingId('settled-repair');
    const decision = applyReviewerCommand(started, approvalControl || retainedGate || operatorTestsHandoff
      ? { type: 'approve', decidedAt, comment: 'Prior approval on the old candidate', revision: changeRevision(approvedRevision), source: { kind: 'local' } }
      : { type: 'request-changes', decidedAt, comment: 'Repair the candidate', revision: changeRevision(approvedRevision),
        findings: [{ id: findingId, summary: 'Repair the candidate', location: null }] });
    const moveCandidate = (content: string) => {
      fs.writeFileSync(path.join(worktree, 'feature.txt'), content);
      fixture.git(worktree, ['add', 'feature.txt']);
      fixture.git(worktree, ['commit', '-qm', 'Commit a different review candidate']);
    };
    if (!undecided) { moveCandidate('repaired feature\n'); }
    if (entry === 'reviewer-block' || entry === 'settled-reviewer-block' || profileLauncher || divergentRouting || launcherChange || recordedSettlement) {
      fs.writeFileSync(path.join(stateHome, 'agents.local.json'), '{"blocklist":{"custom":true}}\n');
    }
    if (divergentRouting) {
      const basePolicy = path.join(repo, 'config', 'agents.json');
      const policy = JSON.parse(fs.readFileSync(basePolicy, 'utf8'));
      policy.steps.review.eligible = ['claude'];
      fs.writeFileSync(basePolicy, JSON.stringify(policy));
    }
    if (slowReviewers) {
      const missionPolicy = path.join(worktree, 'config', 'agents.json');
      const policy = JSON.parse(fs.readFileSync(missionPolicy, 'utf8'));
      policy.steps.review.eligible = ['claude', 'vibe', 'custom', 'qwen'];
      fs.writeFileSync(missionPolicy, JSON.stringify(policy));
      moveCandidate('review candidate with four eligible reviewer routes\n');
      fixture.git(worktree, ['add', 'config/agents.json']);
      fixture.git(worktree, ['commit', '-qm', 'Configure four eligible reviewer routes']);
    }
    const candidate = fixture.git(worktree, ['rev-parse', 'HEAD']);
    let review = operatorTestsHandoff ? revokeApprovedDecision(recordApprovalSuperseded(decision, {
      supersededAt: '2026-09-20T12:00:00Z', supersedingRevision: candidate, recordedBy: 'workflow',
    }), 1, {
      revokedAt: '2026-09-20T12:01:00Z', revokedBy: 'workflow', reason: 'Tests repair completed',
      cause: { kind: 'completed-tests-repair' },
    }) : retainedGate ? revokeApprovedDecision(decision, 1, {
      revokedAt: '2026-09-20T12:00:00Z', revokedBy: 'workflow', reason: 'Gate failed',
      cause: { kind: 'integration-gate-failure', gate: gateCommand, command: null, log: null },
    }) : undecided ? started : approvalControl ? decision : applyImplementerCommand(decision, { type: 'submit-resolution',
      respondedAt: '2026-09-20T12:00:00Z', resultingRevision: changeRevision(candidate),
      resolutions: [{ findingId, kind: 'fixed', evidence: 'feature.txt' }] });
    if (recordedSettlement) {
      const current = currentReviewRound(review);
      const unavailable = agentFamily('claude');
      const revision = changeRevision(candidate);
      review = { ...review, rounds: [{ ...current, reviewerPolicy: { ...current.reviewerPolicy!, revision,
        mode: 'two-independent', selected: [current.reviewer, unavailable], requiredApprovals: 2, independentAvailable: 2 } }] };
      review = recordReviewerResult(review, { publicationId: 'held-before-policy-reduction', reviewerId: current.reviewer,
        agentFamily: current.reviewer, revision, decision: 'approved', findings: [], outcome: 'completed', status: 0, publishedAt: decidedAt });
      const policy = replaceUnavailableReviewer(review, revision, unavailable, 'Launcher failed before exit', {
        eligible: () => [current.reviewer], nominate: () => null, runnable: () => ({ supported: false, detail: 'unavailable' }),
      });
      assert.equal(policy?.requiredApprovals, 1);
      review = { ...review, rounds: [{ ...currentReviewRound(review), reviewerPolicy: policy! }] };
    }
    assert.equal(reviewStatus(review), undecided || operatorTestsHandoff ? 'awaiting-review' : approvalControl ? 'approved' : 'ready-for-next-round');
    await new SqliteMissionStore(fixture.database).save({
      ...before, review, ...(slowReviewers ? { assignee: agentFamily('codex') } : {}),
      ...(unreadableHistory ? { status: 'active' as const, rawStatus: 'active' } : {}),
      ...(operatorTestsHandoff ? { reviewPreparationPending: true as const } : {}),
      ...(retainedGate ? { reviewPreparationPending: true as const, declaredGates: [gateCommand] } : {}),
    }, missionVersion(await fixture.version()));
    const probeLog = path.join(fixture.root, 'launcher-probes');
    const launcherFailure = path.join(fixture.root, 'launcher-unavailable');
    const slowProbePath = path.join(fixture.root, 'slow-launcher-probes');
    const reviewer = approvingReviewer(slug);
    const source = builtEnvironment(t, launcherChange ? reviewer.replace('#!/bin/sh\n', [
      '#!/bin/sh',
      'if [ "$1" = --help ] && [ -f "$PX_REVIEW_SLOW_PROBE_PATH" ]; then',
      '  if [ -f "$PX_REVIEW_LAUNCHER_FAILURE" ]; then echo failed >> "$PX_REVIEW_PROBE_LOG"; exit 9; fi',
      '  echo sampled >> "$PX_REVIEW_PROBE_LOG"',
      '  for i in $(seq 1 50); do [ -f "$PX_REVIEW_RELEASE_PROBE" ] && break; sleep 0.05; done',
      '  touch "$PX_REVIEW_RELEASE_PROBE.finished"',
      'fi', '',
    ].join('\n')) : profileLauncher ? reviewer.replace('#!/bin/sh\n', [
      '#!/bin/sh',
      'if [ "$1" = --help ]; then',
      '  echo codex >> "$PX_REVIEW_PROBE_LOG"',
      '  sleep 0.1',
      '  if [ -f "$PX_REVIEW_LAUNCHER_FAILURE" ] && [ "$(wc -l < "$PX_REVIEW_PROBE_LOG")" -ge "$(cat "$PX_REVIEW_LAUNCHER_FAILURE")" ]; then exit 9; fi',
      'fi', '',
    ].join('\n')) : recordedSettlement ? '#!/bin/sh\nexit 9\n' : reviewer, divergentRouting);
    if (slowReviewers) {
      for (const runner of ['claude', 'vibe', 'opencode', 'qwen']) {
        const script = approvingReviewer(slug, runner === 'opencode' ? 'custom' : runner)
          .replace(`--slug "${slug}"`, '--slug "${branch#mission/}"').replace('#!/bin/sh\n', [
          '#!/bin/sh',
          'if [ "$1" = --help ] && [ -f "$PX_REVIEW_SLOW_PROBE_PATH" ]; then',
          '  basename "$0" >> "$PX_REVIEW_PROBE_LOG"',
          '  sleep 2.8',
          'fi', 'branch=$(git branch --show-current)', '',
        ].join('\n'));
        fs.writeFileSync(path.join(source.PATH!.split(':')[0], runner), script, { mode: 0o755 });
      }
    }
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(source).filter(([key]) => !key.startsWith('PARALLIX_'))),
      FORCE_COLOR: '0', PARALLIX_HOME: stateHome, PARALLIX_CUSTOM_ADMISSION_HOME: stateHome, PARALLIX_NO_BUBBLEWRAP: '1',
      PX_REVIEW_PROBE_LOG: probeLog, PX_REVIEW_LAUNCHER_FAILURE: launcherFailure, PX_REVIEW_SLOW_PROBE_PATH: slowProbePath,
      PARALLIX_TEST_NO_FORGEJO: '1', PARALLIX_TERMINAL_STATE_DIR: path.join(fixture.root, 'terminal'),
      PARALLIX_TERMINAL_TRANSCRIPT_DIR: path.join(fixture.root, 'transcripts') };
    const workerReady = path.join(fixture.root, 'review-worker-ready');
    const releaseWorker = path.join(fixture.root, 'review-worker-release');
    env.PX_REVIEW_RELEASE_PROBE = releaseWorker;
    if (workerBudgetRefusal || leadBudgetRefusal) {
      const hold = path.join(fixture.root, 'hold-review-worker.mjs');
      fs.writeFileSync(hold, `import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
if (process.argv[2] === '--workflow-execute') {
  writeFileSync(${JSON.stringify(workerReady)}, '');
  for (let attempt = 0; attempt < 200 && !existsSync(${JSON.stringify(releaseWorker)}); attempt++) { await delay(50); }
  if (!existsSync(${JSON.stringify(releaseWorker)})) { process.exit(1); }
}`);
      env.NODE_OPTIONS = [env.NODE_OPTIONS, `--import=${hold}`].filter(Boolean).join(' ');
    }
    const px = (args: string[], code = 0) => {
      const result = spawnSync(process.execPath, [BUILT, ...args], { cwd: worktree, env, encoding: 'utf8', timeout: 20000 });
      if (result.error) { throw result.error; }
      const output = result.stdout + result.stderr;
      assert.equal(result.status, code, output);
      return output;
    };
    const operations = new SqliteWorkflowOperationStore(fixture.database, before.repositoryId);
    const historyRepository = new SqliteOperationalHistoryRepository(fixture.database);
    const history = new OperationalHistoryService(historyRepository);
    const recordAction = (limit: number) => history.recordReviewAction({
      repositoryId: before.repositoryId, missionId: before.id, changeIdentity: candidate,
      action: 'agent', correlation: 'exited-before-intervention', configuredLimit: limit,
    });
    const lowerLimit = () => {
      const config = path.join(worktree, 'workflow.config.json');
      fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, 'utf8')), reviewActionLimit: 1 }));
      fs.writeFileSync(releaseWorker, '');
    };
    const launches = async () => (await new SqliteOperationalHistoryRepository(fixture.database).findByTypes(['flow.launch']))
      .map(row => JSON.parse(row.eventData));
    let retainedCheckpoint: string | undefined;
    let retainedCapturePath: string | undefined;
    if (retainedGate) {
      fs.writeFileSync(path.join(stateHome, 'agents.local.json'), '{"blocklist":{"codex":true}}\n');
      const evidence = captureRecoveryEvidence({ missionId: slug, cwd: worktree, command: gateCommand, capturedRevision: candidate,
        signal: null, exitCode: 1, stdout: 'original gate failure', stderr: 'AssertionError: feature.txt missing' }).ref!;
      retainedCapturePath = evidence.stdoutPath;
      const repair = new RepairCheckpointService(new SqliteMissionStore(fixture.database));
      const opened = await repair.open({ slug, incidentId: 'interrupted-review-gate', command: gateCommand, worktree,
        attempt: 1, failureRevision: candidate, failureEvidenceId: `${evidence.incidentId}:${evidence.attempt}` });
      assert.ok(opened);
      retainedCheckpoint = opened.name;
      px(['checkpoint', 'record', '--slug', slug, '--name', opened.name, '--criterion', 'feature ships',
        '--evidence', 'feature.txt contains the committed fix', '--next', 'Verify the retained gate']);
    } else if (!approvalControl && !undecided) {
      px(['checkpoint', 'record', '--slug', slug, '--name', 'CP-1', '--criterion', 'feature ships',
        '--evidence', 'feature.txt contains the committed fix', '--next', `Review the repaired candidate with px review ${slug}`]);
    }
    if (operatorTestsHandoff) { moveCandidate('unrelated feature change\n'); }
    if (overlappingLauncherChange) {
      const store = new SqliteMissionStore(fixture.database);
      const current = await fixture.load();
      assert.equal(current.closedAt, null);
      await store.save({ ...current, status: 'active', rawStatus: 'active' }, missionVersion(await fixture.version()));
    }
    const siblingMissions = slowReviewers ? ['px-9871', 'px-9872', 'px-9873'] : overlappingLauncherChange ? ['px-9871'] : [];
    if (siblingMissions.length) {
      const settled = await fixture.load();
      const store = new SqliteMissionStore(fixture.database);
      configureMissionWriteAuthorization({ operationId: null, assert: async id => { assert.ok(siblingMissions.includes(id)); } });
      for (const sibling of siblingMissions) {
        const branch = `mission/${sibling}`;
        fixture.git(repo, ['config', `branch.${branch}.parallixBase`, 'main']);
        fixture.git(repo, ['worktree', 'add', '-b', branch, path.join(fixture.root, `repo-${sibling}`), candidate]);
        const id = missionId(sibling);
        const first = review.rounds[0];
        await store.save({ ...settled, id, checkpoints: settled.checkpoints.map(checkpoint => ({ ...checkpoint, missionId: id })),
          review: { ...review, rounds: [{ ...first, subject: { ...first.subject,
            change: { kind: 'local-branch', sourceBranch: branch, targetBranch: 'main' } } }] } }, null);
      }
    }
    const guidance = {
      'candidate-drift': /expected resolved candidate .*Restore the recorded candidate/i,
      'reviewer-block': /no runnable reviewer route .*codex is currently blocked/i,
      'settled-reviewer-block': /no runnable reviewer route .*no agents are eligible/i,
      'divergent-routing': /px review px-9878/,
      'launcher-unavailable': /no runnable reviewer route .*launcher probe-failed: exit 9/i,
      'worker-launcher-refusal': /no runnable reviewer route .*launcher probe-failed: exit 9/i,
      'action-limit': /budget is exhausted .*Run px review px-9878 directly as the operator/i,
      'worker-budget-refusal': /budget is exhausted .*Run px review px-9878 directly as the operator/i,
      'lead-worker-budget-refusal': /px review px-9878/,
      'operator-tests-handoff': /handed off the repaired candidate .*directly as the operator/i,
      'overlapping-launcher-change': /px review px-9878/,
      'same-mission-launcher-change': /px review px-9878/,
      'recorded-review-settlement': /px review px-9878/,
      'unreadable-action-history': /Restore the recorded review action history/,
      'missing-retained-capture': new RegExp(`Restore the original failure capture for ${retainedCheckpoint}`),
      'operator-only': /approval for round 1 no longer covers the current candidate/i,
      lead: /px review px-9878/,
      board: /px review px-9878/,
      'slow-reviewers': /px review px-9878/,
      'retained-gate-with-reviewer-block': /Review preparation can continue.*px review px-9878/,
    }[entry];
    const checkCli = () => {
      for (const [command, code] of [[['status', slug], 0], [['review', '--status', slug], 0], [['active', slug], 1]] as const) {
        if (unreadableHistory && command[0] === 'active') { continue; }
        const output = px([...command], code);
        assert.match(output, guidance);
        if (command[0] !== 'active') { assert.doesNotMatch(output, /px active px-9878/); }
        t.diagnostic(`px ${command.join(' ')} exit ${code}: ${output.split('\n').filter(line => guidance.test(line)).join(' | ')}`);
      }
    };
    if (!staleResume && !launcherChange && !evidenceRefusal) { checkCli(); }
    assert.equal((await operations.latest(slug))?.id, `fixture:${slug}`, 'read/refusal creates no operation');

    let launchOperation: string | null = null;
    if (operatorTestsHandoff) {
      const head = fixture.git(worktree, ['rev-parse', 'HEAD']);
      assert.match(px(['lead', slug, '--once']), guidance);
      assert.equal((await operations.latest(slug))?.id, `fixture:${slug}`);
      px(['review', slug]);
      const operation = await operations.latest(slug);
      assert.equal(operation?.reviewOperatorResume?.actor, 'operator');
      assert.equal(operation?.phase, 'completed');
      assert.ok(operation.owner, 'the operator review used a claimed worker');
      const mission = await fixture.load();
      assert.equal(mission.reviewPreparationPending, undefined);
      assert.deepEqual(mission.review?.rounds.map(round => round.subject.revision), [approvedRevision, head]);
      assert.equal(mission.review?.rounds[1].decision?.kind, 'approved');
      assert.deepEqual(fs.readFileSync(path.join(worktree, '.workflow', 'reviewer-dispatches'), 'utf8').trim().split('\n'), [head]);
      t.diagnostic(`Direct px review claimed operation ${operation?.id} and bound round 2 to ${head}`);
      return;
    }
    if (leadBudgetRefusal) {
      await recordAction(40);
      const version = await fixture.version();
      const lead = exec(process.execPath, [BUILT, 'lead', slug, '--once'], { cwd: worktree, env, timeout: 20000 });
      let output;
      try {
        await until(() => fs.existsSync(workerReady), 'Lead executor at startup');
        assert.equal(await fixture.version(), version);
        lowerLimit();
      } finally {
        fs.writeFileSync(releaseWorker, '');
        output = await lead;
      }
      const { stdout, stderr } = output;
      assert.match(stdout + stderr, /Started px review px-9878/);
      const operation = await operations.latest(slug);
      assert.deepEqual([operation?.phase, operation?.actor, operation?.providerStarted], ['blocked', 'automation', false]);
      assert.equal(operation?.reviewOperatorResume, undefined);
      assert.equal(await fixture.version(), version);
      assert.equal(await history.countReviewActions(slug, before.repositoryId), 1);
      const requiredDecision = /budget is exhausted .*Run px review px-9878 directly as the operator/i;
      await until(() => fs.globSync('.workflow/run-history/**/stdout/*.log', { cwd: repo })
        .some(file => requiredDecision.test(fs.readFileSync(path.join(repo, file), 'utf8'))), 'worker budget refusal transcript');
      assert.match(px(['lead', slug, '--once']), requiredDecision);
      assert.deepEqual(await operations.latest(slug), operation);
      launchOperation = operation!.id;
      t.diagnostic(`Claimed Lead operation ${launchOperation} refused the reduced worktree limit at one action`);
    } else if (entry === 'lead') {
      const led = px(['lead', slug, '--once']);
      assert.match(led, /Started px review px-9878/);
      launchOperation = (await operations.latest(slug))?.id ?? null;
      if ((await operations.latest(slug))?.phase !== 'completed') { t.diagnostic(led.trim()); }
    } else {
      const board = spawn(process.execPath, [BUILT, 'web', '--port', '0'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      board.stdout.on('data', data => { output += data; });
      board.stderr.on('data', data => { output += data; });
      const stopped = once(board, 'exit');
      try {
        await until(() => /listening on http:\/\/127\.0\.0\.1:\d+/.test(output) || board.exitCode !== null, 'Board startup');
        const origin = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1];
        assert.ok(origin, output);
        const browser = await chromium.launch({ executablePath: process.env.PARALLIX_CHROMIUM ?? '/usr/bin/chromium', args: ['--disable-extensions'], headless: true });
        try {
          const page = await browser.newPage();
          await page.goto(origin);
          const card = page.locator(`[data-board-card="${slug}"][aria-label^="${slug}:"]`);
          await card.waitFor({ timeout: 8000 });
          const readBoard = async () => {
            const response = await page.request.get(`${origin}/api/board`);
            return await response.json();
          };
          const readCard = async () => {
            const snapshot = await readBoard();
            return snapshot.stages.flatMap((stage: { cards: Array<{ id: string }> }) => stage.cards).find((item: { id: string }) => item.id === slug);
          };
          const resume = card.locator('[data-action-kind="review:submit"][aria-disabled="false"]');
          const submit = (request: unknown) => page.evaluate(async command => {
            const csrf = document.querySelector<HTMLMetaElement>('meta[name="px-csrf"]')!.content;
            const response = await fetch('/api/commands', { method: 'POST', headers: { 'content-type': 'application/json', 'x-px-csrf': csrf }, body: JSON.stringify(command) });
            return { code: response.status, body: await response.json() };
          }, request);
          if (evidenceRefusal) {
            await resume.last().waitFor({ timeout: 8000 });
            const store = new SqliteMissionStore(fixture.database);
            const original = await store.load(before.id);
            assert.equal(original.kind, 'found');
            const operationRows = () => fixture.database.query<{ id: string }>('SELECT id FROM workflow_operations WHERE mission_id = ?', [slug]);
            const originalOperations = await operationRows();
            if (unreadableHistory) {
              await historyRepository.append({ eventType: REVIEW_ACTION_STARTED_EVENT, createdAt: decidedAt,
                eventData: JSON.stringify({ schemaVersion: 1, repositoryId: before.repositoryId, missionId: slug, actionSequence: 1 }) });
            } else {
              fs.unlinkSync(retainedCapturePath!);
            }
            for (const requestKey of ['stale-resume', 'distinct-resume']) {
              const refused = await submit({ kind: 'review:submit', missionId: slug, missionStatusAtRequest: original.mission.status, requestKey });
              assert.equal(refused.code, 409, JSON.stringify(refused.body));
              assert.match(refused.body.error.message, guidance);
            }
            assert.deepEqual(await operationRows(), originalOperations);
            assert.deepEqual(await store.load(before.id), original);
            checkCli();
            assert.match(px(['lead', slug, '--once']), guidance);
            await until(async () => guidance.test((await readCard()).reviewRecovery?.guidance ?? ''), 'Board evidence refusal');
            assert.equal((await readCard()).actions.some((action: { kind: string; enabled: boolean }) => action.kind === 'review:submit' && action.enabled), false);
            assert.deepEqual(await operationRows(), originalOperations);
            assert.deepEqual(await store.load(before.id), original);
            t.diagnostic(`Both Board Resume keys returned HTTP 409 with zero operation inserts. Retained Mission version ${original.version}, ${original.mission.status} lane and round ${currentReviewRound(original.mission.review!).number}.`);
          } else if (launcherChange) {
            const target = sameMissionOverlap ? slug : siblingMissions[0];
            const store = new SqliteMissionStore(fixture.database);
            const beforeTarget = await store.load(missionId(target));
            assert.equal(beforeTarget.kind, 'found');
            assert.equal(beforeTarget.mission.status, sameMissionOverlap ? 'review' : 'active');
            assert.equal(beforeTarget.mission.review?.rounds.length, 1);
            const operationRows = () => fixture.database.query<{ id: string }>('SELECT id FROM workflow_operations WHERE mission_id = ?', [target]);
            const beforeOperations = await operationRows();
            const request = { kind: 'review:submit', missionStatusAtRequest: beforeTarget.mission.status, requestKey: 'overlapping-resume' };
            fs.writeFileSync(slowProbePath, '');
            const earlier = submit(sameMissionOverlap
              ? { ...request, kind: 'active:execute', requestKey: 'stale-active-guidance', missionId: slug }
              : { ...request, missionId: slug });
            let first;
            let later;
            let observedWhileEarlierPending = false;
            let observedHealthFailure = false;
            try {
              await until(() => fs.existsSync(probeLog), 'first launcher check sampled healthy', 5000);
              assert.deepEqual(await store.load(missionId(target)), beforeTarget, 'the second request starts on the same Mission version');
              fs.writeFileSync(launcherFailure, '');
              later = await submit({ ...request, missionId: target });
              observedWhileEarlierPending = !fs.existsSync(`${releaseWorker}.finished`);
              observedHealthFailure = /^failed$/m.test(fs.readFileSync(probeLog, 'utf8'));
            } finally {
              fs.writeFileSync(releaseWorker, '');
              first = await earlier;
              for (const receipt of [first, later]) {
                if (receipt?.code !== 202) { continue; }
                await until(async () => ['completed', 'blocked', 'interrupted'].includes(
                  (await operations.get(receipt.body.value.operationId))?.phase ?? ''), 'overlapping Review settlement');
              }
            }
            assert.equal(later.code, 409, JSON.stringify(later.body));
            assert.ok(observedHealthFailure, 'the second admission sampled the new launcher failure');
            assert.ok(observedWhileEarlierPending, 'the second admission finishes during the earlier healthy probe');
            assert.match(later.body.error.message, /no runnable reviewer route/i);
            assert.deepEqual(await store.load(missionId(target)), beforeTarget, 'refusal preserves lane, version and round');
            assert.deepEqual(await operationRows(), beforeOperations, 'the refused Resume never inserts an operation');
            if (sameMissionOverlap) {
              assert.match(first.body.error?.message ?? '', /active:execute is not eligible in review/);
            } else {
              assert.equal(first.code, 202, JSON.stringify(first.body));
              assert.equal((await operations.get(first.body.value.operationId))?.phase, 'blocked', 'first Review rechecks failed launcher');
            }
            assert.deepEqual(await launches(), []);
            t.diagnostic(`Resume during ${sameMissionOverlap ? 'same-Mission stale Active guidance' : 'another Mission’s admission'} returned 409 with zero operation inserts`);
            return;
          } else if (staleResume) {
            await resume.last().waitFor({ timeout: 8000 });
            const version = await fixture.version();
            const probeCount = () => fs.readFileSync(probeLog, 'utf8').trim().split('\n').length;
            let warmProbes = 0;
            if (profileLauncher) {
              const coldProbes = probeCount();
              let refreshedAt = (await readBoard()).freshness.refreshedAt;
              for (let refresh = 0; refresh < 2; refresh++) {
                await until(async () => {
                  const current = (await readBoard()).freshness.refreshedAt;
                  if (current === refreshedAt) { return false; }
                  refreshedAt = current;
                  return true;
                }, 'Board workflow refresh');
              }
              warmProbes = probeCount();
              t.diagnostic(`Codex --help calls after initial projection: ${coldProbes}; after two further builds: ${warmProbes}`);
              assert.equal(warmProbes, coldProbes);
              fs.writeFileSync(launcherFailure, String(warmProbes + (workerRefusal ? 2 : 1)));
            }
            if (entry === 'candidate-drift') { moveCandidate('unrelated feature change\n'); }
            if (entry === 'reviewer-block') {
              await new SqliteBlocklistRepository(fixture.database).save({ agent: 'codex', blocked: true, reason: 'Disposable block' });
            }
            if (entry === 'settled-reviewer-block') {
              fs.writeFileSync(path.join(stateHome, 'agents.local.json'), '{"blocklist":{"custom":true,"codex":true}}\n');
            }
            if (entry === 'action-limit' || workerBudgetRefusal) {
              await recordAction(workerBudgetRefusal ? 40 : 1);
            }
            const request = { kind: 'review:submit', missionId: slug, missionStatusAtRequest: 'review', requestKey: 'stale-resume' };
            const receipt = await submit(request);
            if (workerBudgetRefusal) {
              assert.equal(receipt.code, 202, JSON.stringify(receipt.body));
              await until(() => fs.existsSync(workerReady), 'admitted executor at startup');
              assert.equal(await fixture.version(), version);
              lowerLimit();
            }
            if (receipt.code === 202) {
              await until(async () => ['completed', 'blocked', 'interrupted'].includes(
                (await operations.get(receipt.body.value.operationId))?.phase ?? ''), 'Review settlement');
            }
            if (workerRefusal) {
              assert.equal(receipt.code, 202, JSON.stringify(receipt.body));
              launchOperation = receipt.body.value.operationId;
              const operation = await operations.get(launchOperation!);
              assert.equal(operation?.phase, 'blocked');
              assert.ok(operation.owner, 'the worker claimed the admitted operation');
              assert.equal(operation.providerStarted, false);
              await until(async () => guidance.test((await readCard()).reviewProgress?.nextAction ?? ''), 'Board worker refusal guidance');
              if (workerBudgetRefusal) {
                assert.equal(operation.reviewOperatorResume?.actor, 'board');
                assert.equal(await history.countReviewActions(slug, before.repositoryId), 1);
                await until(() => fs.globSync('.workflow/run-history/**/stdout/*.log', { cwd: repo })
                  .some(file => guidance.test(fs.readFileSync(path.join(repo, file), 'utf8'))), 'worker budget refusal transcript');
                t.diagnostic(`Claimed Board operation ${operation.id} refused the reduced worktree limit at one action`);
              } else {
                const settledProbes = probeCount();
                const refreshedAt = (await readBoard()).freshness.refreshedAt;
                await until(async () => (await readBoard()).freshness.refreshedAt !== refreshedAt, 'warm Board refresh after worker refusal');
                assert.match((await readCard()).reviewProgress.nextAction, guidance);
                assert.equal(probeCount(), settledProbes, 'warm Board refresh reuses the refusal observation');
                t.diagnostic(`Worker refusal retained operation ${operation.id}; warm Board probe count stayed at ${settledProbes}`);
              }
              const replay = await submit(request);
              assert.deepEqual([replay.code, replay.body.value.operationId], [200, launchOperation]);
              const retry = await submit({ ...request, requestKey: 'after-worker-refusal' });
              assert.equal(retry.code, 409, JSON.stringify(retry.body));
              assert.match(retry.body.error.message, guidance);
            } else {
              assert.equal(receipt.code, 409, JSON.stringify(receipt.body));
              assert.match(receipt.body.error.message, guidance);
            }
            if (profileLauncher && !workerRefusal) {
              t.diagnostic(`Codex --help calls after fresh dispatch refusal: ${probeCount()}`);
              assert.equal(probeCount(), warmProbes + 1);
            }
            assert.equal(await fixture.version(), version, 'changed authority did not alter the Mission version');
            checkCli();
            assert.match(px(['lead', slug, '--once']), guidance);
            await until(async () => guidance.test((await readCard()).reviewRecovery?.guidance ?? ''), 'refreshed Board recovery guidance');
          }
          const wire = await readCard();
          assert.match(wire.reviewRecovery.guidance, guidance);
          if (!retainedGate || wire.reviewProgress) { assert.match(wire.reviewProgress.nextAction, guidance); }
          if (staleResume || evidenceRefusal) {
            assert.equal(wire.actions.some((action: { kind: string; enabled: boolean }) => action.kind === 'review:submit' && action.enabled), false);
          } else if (approvalControl) {
            assert.equal(await resume.count(), 0);
            const refused = await submit({ kind: 'review:submit', missionId: slug, missionStatusAtRequest: 'review', requestKey: 'past-resume' });
            assert.equal(refused.code, 409);
            assert.match(refused.body.error.message, guidance);
            assert.match(px(['lead', slug, '--once']), guidance);
          } else {
            assert.equal(wire.actions.find((action: { kind: string }) => action.kind === 'review:submit').label, 'Resume review');
            const admitted = page.waitForResponse(item => item.url().endsWith('/api/commands') && item.request().method() === 'POST'
              && item.request().postDataJSON().missionId === slug);
            if (slowReviewers) { fs.writeFileSync(slowProbePath, ''); }
            const startedAt = performance.now();
            const siblings = Promise.all(siblingMissions.map(mission => submit({
              kind: 'review:submit', missionId: mission, missionStatusAtRequest: 'review', requestKey: 'concurrent-resume',
            })));
            await resume.last().click();
            const receipt = await admitted;
            const accepted = await receipt.json();
            const siblingReceipts = await siblings;
            if (slowReviewers) {
              const elapsed = Math.round(performance.now() - startedAt);
              fs.unlinkSync(slowProbePath);
              assert.ok(elapsed < 10000, `fresh admission took ${elapsed} ms`);
              const runners = new Set(fs.readFileSync(probeLog, 'utf8').trim().split('\n'));
              assert.deepEqual([...runners].sort(), ['claude', 'opencode', 'qwen', 'vibe']);
              assert.deepEqual(siblingReceipts.map(entry => entry.code), [202, 202, 202], JSON.stringify(siblingReceipts));
              t.diagnostic(`Four Board HTTP Resume requests returned 202 in ${elapsed} ms with 2.8 s launcher checks`);
              const store = new SqliteMissionStore(fixture.database);
              for (const [index, sibling] of siblingMissions.entries()) {
                const id = siblingReceipts[index].body.value.operationId;
                await until(async () => (await operations.get(id))?.phase === 'completed', `Review settlement for ${sibling}`);
                const loaded = await store.load(missionId(sibling));
                assert.equal(loaded.kind, 'found');
                assert.deepEqual(loaded.mission.review?.rounds.map(round => round.decision?.kind), ['changes-requested', 'approved']);
              }
            }
            assert.equal(receipt.status(), 202, JSON.stringify(accepted));
            launchOperation = accepted.value.operationId;
            await until(async () => ['completed', 'blocked', 'interrupted'].includes((await operations.get(launchOperation!))?.phase ?? ''), 'Board Review settlement');
            const replay = await submit(receipt.request().postDataJSON());
            assert.deepEqual([replay.code, replay.body.value.operationId], [200, launchOperation]);
          }
        } finally { await browser.close(); }
      } finally {
        board.kill('SIGTERM');
        const kill = setTimeout(() => board.kill('SIGKILL'), 5000);
        try { await stopped; } finally { clearTimeout(kill); }
      }
    }

    const current = await fixture.load();
    if (!divergentRouting && !recordedSettlement) { assert.deepEqual(current.review?.rounds[0], review.rounds[0]); }
    if (!retainedGate) { assert.equal(current.review?.intervention, null); }
    assert.ok(current.checkpoints.every(checkpoint => !checkpoint.repair?.acknowledgedBy), 'no checkpoint stop acknowledgment was written');
    assert.equal((await new SqliteOperationalHistoryRepository(fixture.database).findByTypes([HUMAN_REVIEW_PASS_EVENT])).length, 0);
    if (recordedSettlement) {
      const round = currentReviewRound(current.review!);
      assert.deepEqual([round.number, round.decision?.kind, round.decision?.revision, round.decision?.decidedAt], [1, 'approved', candidate, decidedAt]);
      assert.deepEqual(round.reviewerResults, currentReviewRound(review).reviewerResults);
      assert.equal((await operations.get(launchOperation!))?.phase, 'completed');
      assert.deepEqual(await launches(), []);
      t.diagnostic(`Board operation ${launchOperation} settled the saved approval on round 1 without a reviewer launch`);
    } else if (evidenceRefusal) {
      if (missingCapture) { assert.equal(verifiedRepairReceipt(current.checkpoints.find(cp => cp.name === retainedCheckpoint)!), undefined); }
      assert.deepEqual(await launches(), []);
    } else if (retainedGate) {
      const checkpoint = current.checkpoints.find(cp => cp.name === retainedCheckpoint)!;
      const proof = verifiedRepairReceipt(checkpoint);
      assert.ok(proof, JSON.stringify(checkpoint));
      assert.equal(proof.command, gateCommand);
      assert.equal(proof.executionRevision, candidate);
      assert.equal(current.review?.rounds.length, 2);
      assert.equal(current.review.rounds[1].decision, null);
      assert.ok((await launches()).every(launch => launch.role !== 'reviewer'));
      assert.equal((await operations.latest(slug))?.id, launchOperation);
      t.diagnostic(`Board operation ${launchOperation} certified retained checkpoint ${checkpoint.name} on round 2 with the reviewer blocked`);
    } else if (approvalControl || staleResume || leadBudgetRefusal) {
      assert.equal(current.review?.rounds.length, 1);
      assert.equal((await operations.latest(slug))?.id, launchOperation ?? `fixture:${slug}`);
      assert.deepEqual(await launches(), []);
    } else {
      assert.ok(launchOperation && launchOperation !== `fixture:${slug}`);
      const operation = await operations.get(launchOperation);
      if (operation?.phase !== 'completed') {
        t.diagnostic(`Operation settlement: ${operation?.phase} (${operation?.reason})`);
        const history = px(['history', slug, 'list']);
        t.diagnostic(history);
        const files = fs.globSync('**/run-history/**/stdout', { cwd: fixture.root });
        for (const file of files) { t.diagnostic(`${file}\n${fs.readFileSync(path.join(fixture.root, file), 'utf8').slice(-4000)}`); }
      }
      assert.deepEqual([operation?.command, operation?.phase, operation?.actor], ['review:submit', 'completed',
        entry === 'lead' ? 'automation' : divergentRouting ? 'operator' : 'board']);
      const round = current.review?.rounds.at(-1);
      assert.deepEqual([round?.number, round?.subject.revision, round?.decision?.kind], [divergentRouting ? 1 : 2, candidate, 'approved']);
      const recorded = (await launches()).filter(launch => launch.operationId === launchOperation);
      assert.equal(recorded.length, slowReviewers ? 2 : 1);
      assert.ok(recorded.every(launch => launch.operationId === launchOperation && launch.runId));
      assert.match(px(['lead', slug, '--once']), /operator|human|attention/i);
      assert.deepEqual((await launches()).filter(launch => launch.operationId === launchOperation), recorded);
      assert.deepEqual(await operations.latest(slug), operation);
      t.diagnostic(`${entry}: ${operation?.id}, ${recorded[0].runId}, approved Review round ${round?.number} on ${candidate}`);
    }
    t.diagnostic(`${entry}: zero automated acknowledgments and zero human approval writes`);
  });
}

test('built px review records one retained human approval and explicit review runs its current tests (px-0082.07)', { timeout: 60000 }, async t => {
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
  const approve = () => px('review', '--submit-review', 'approve', '--slug', fixture.slug, '--actor', 'operator', '--message', 'Disposable human approval');
  const gitHeadLog = fixture.git(fixture.worktree, ['reflog', '--format=%H:%gs']);
  assert.match(approve(), /Recorded approve/);
  assert.match(approve(), /Recorded approve/);
  assert.equal(readIntegrationGateRun(fixture.worktree), null);
  assert.equal(fixture.git(fixture.worktree, ['reflog', '--format=%H:%gs']), gitHeadLog);
  assert.match(px('review', fixture.slug), /Policy-selected integration tests passed/);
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
  assert.deepEqual(passes.map(pass => [pass.round, pass.revision, pass.actor]), [[1, revision, 'operator']]);
  assert.deepEqual(actions, ['tests']);
  t.diagnostic(JSON.stringify({ round: 1, revision, decision: priorDecision?.kind, lane: mission.status,
    dispatches, actions, humanPasses: passes.length, receipt: run.gateRunId }));

  px('revoke-review', '--slug', fixture.slug, '--decision', '1', '--reason', 'Start a fresh reviewer round', '--operator', 'operator');
  px('review', fixture.slug, '--reviewer', 'codex');
  const fresh = (await fixture.load()).review?.rounds.at(-1);
  assert.equal(fresh?.number, 2);
  assert.equal(fresh.subject.revision, revision);
  assert.equal(fresh.decision?.kind, 'approved');
  assert.equal(fs.readFileSync(reviewerDispatches, 'utf8').trim(), revision);
  assert.equal(fs.readFileSync(path.join(fixture.worktree, '.workflow/tests-dispatches'), 'utf8').trim(), revision);
  t.diagnostic(JSON.stringify({ round: fresh.number, revision: fresh.subject.revision,
    decision: fresh.decision.kind, reviewersDispatched: 1, testsDispatched: 1 }));
});

test('built px review --submit-review records approval without interrupting the concurrent review (px-0082.07)', { timeout: 45000 }, async t => {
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
    verdict = await run('review', '--submit-review', 'approve', '--slug', fixture.slug, '--actor', 'operator', '--message', 'Approve while tests run');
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
  assert.match(verdict.output, /Recorded approve/);
  assert.doesNotMatch(verdict.output, /Rebasing|Policy-selected integration tests passed/);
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

test('built px review withdraws approval and dispatches the recorded operator feedback (PX-0118)', { timeout: 30000 }, async t => {
  const fixture = await openRepairFixture({
    slug: 'px-9875', state: 'approved-review', recordBaseline: true,
    verificationPolicy: fixturePolicyBinding('agent-repair'),
  });
  t.after(() => fixture.close());
  const { root, worktree, slug } = fixture;
  const promptFile = path.join(root, 'repair-prompt.txt');
  const statusFile = path.join(root, 'implementer-status.txt');
  const env: NodeJS.ProcessEnv = {
    ...builtEnvironment(t),
    PARALLIX_CUSTOM_ADMISSION_HOME: fixture.stateHome,
    PX_REVIEW_PROBE_PROMPT: promptFile,
    PX_REVIEW_PROBE_STATUS: statusFile,
  };
  const opencode = path.join(env.PATH!.split(path.delimiter, 1)[0], 'opencode');
  fs.writeFileSync(opencode, [
    '#!/bin/sh',
    'case "$*" in *--help*) echo "run --format json"; exit 0;; esac',
    'if [ "$1" != run ]; then exit 0; fi',
    'cat > "$PX_REVIEW_PROBE_PROMPT"',
    `"${process.execPath}" "${BUILT}" status "${slug}" > "$PX_REVIEW_PROBE_STATUS" || exit 1`,
    `"${process.execPath}" "${BUILT}" resolve --actor custom --blocked 'Disposable implementer captured the repair request' || exit 1`,
    'echo \'{"sessionID":"ses_px_0118"}\'',
  ].join('\n'), { mode: 0o755 });
  const px = (...args: string[]) => {
    const result = spawnSync(process.execPath, [BUILT, ...args], { cwd: worktree, env, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    return { exit: result.status, output: result.stdout + result.stderr };
  };

  const original = px('status', slug);
  assert.equal(original.exit, 0, original.output);
  assert.match(original.output, /Review: round 1, phase .*disposition APPROVED/);
  const feedback = 'Check the MCP documentation';
  const submitted = px('review', '--submit-review', 'request-changes', '--actor', 'operator', '--message', feedback);
  assert.equal(submitted.exit, 0, submitted.output);
  assert.match(submitted.output, /Recorded request-changes/);
  const changed = px('status', slug);
  assert.equal(changed.exit, 0, changed.output);
  assert.match(changed.output, /Mission status: active/);
  assert.match(changed.output, /Review: round 2, phase fixing/);
  assert.ok(changed.output.includes(feedback));
  const review = (await fixture.load()).review!;
  const prior = review.rounds[0].decision;
  assert.equal(prior?.kind === 'approved' && prior.revocation?.revokedBy, 'operator');
  assert.equal(review.rounds[1].decision?.comment, feedback);

  const resumed = px('review', slug);
  t.diagnostic(submitted.output + changed.output + resumed.output);
  assert.equal(resumed.exit, 1, resumed.output);
  assert.match(resumed.output, /implementer reported BLOCKED/);
  assert.match(fs.readFileSync(promptFile, 'utf8'), /Mode: act-on-review\./);
  assert.ok(fs.readFileSync(statusFile, 'utf8').includes(feedback));
  t.diagnostic(`Stub implementer read exact feedback from public status: ${feedback}`);
});

test('built operator review resumes active fixing at 46/40 (PX-0121)', { timeout: 60000 }, async t => {
  const fixture = await openRepairFixture({ slug: 'px-9879', state: 'undecided-review', recordBaseline: true,
    reviewActionLimit: 40, gateCommand: 'true', verificationPolicy: fixturePolicyBinding('agent-repair') });
  t.after(() => fixture.close());
  const { slug, worktree, stateHome, approvedRevision } = fixture;
  const before = await fixture.load();
  assert.equal(before.status, 'review');
  const review = applyReviewerCommand(before.review!, { type: 'request-changes', decidedAt: '2026-09-20T11:00:00Z',
    comment: 'Repair the candidate', revision: changeRevision(approvedRevision),
    findings: [{ id: reviewFindingId('fix'), summary: 'Repair the candidate', location: null }] });
  await new SqliteMissionStore(fixture.database).save({ ...before, status: 'active', rawStatus: 'active',
    review: { ...review, rounds: [{ ...currentReviewRound(review), number: 5 }] } }, missionVersion(await fixture.version()));
  const history = new OperationalHistoryService(new SqliteOperationalHistoryRepository(fixture.database));
  for (let count = 1; count <= 46; count += 1) {
    await history.recordReviewAction({ repositoryId: before.repositoryId, missionId: before.id,
      changeIdentity: approvedRevision, action: 'agent', correlation: `fixture-action-${count}`, configuredLimit: 40 });
  }
  const env = { ...builtEnvironment(t), PARALLIX_HOME: stateHome, FORCE_COLOR: '0',
    FORGEJO_HOME: path.join(fixture.root, 'empty-forgejo'), FORGEJO_TOKEN: '', FORGEJO_URL: 'http://127.0.0.1:1',
    PARALLIX_TEST_NO_FORGEJO: '1', PARALLIX_TERMINAL_STATE_DIR: path.join(fixture.root, 'terminal') };
  const px = (...args: string[]) => spawnSync(process.execPath, [BUILT, ...args], { cwd: worktree, env, encoding: 'utf8', timeout: 20000 });
  const ready = px('checkpoint', 'record', '--name', 'CP-1', '--criterion', 'feature ships',
    '--evidence', 'feature.txt', '--next', 'Resume review after implementation');
  assert.equal(ready.status, 0, ready.stderr);
  const status = px('status', slug);
  assert.equal(status.status, 0, status.stderr);
  assert.match(status.stdout, /46 used, configured limit 40.*Board's Resume review/);
  const resume = px('review', slug, '--verbose');
  const output = resume.stdout + resume.stderr;
  t.diagnostic(status.stdout.split('\n').find(line => /acknowledge-and-resume/.test(line)) ?? status.stdout);
  assert.match(output, /Review action limit: 52/);
  const used = await history.countReviewActions(slug, before.repositoryId);
  t.diagnostic(`Review resumed with ceiling 52 and retained ${used} lifetime actions after the fixture's repair attempt.`);
  assert.ok(used > 46 && used <= 52, output);
  const push = px('review', slug, '--push');
  const publication = push.stdout + push.stderr;
  t.diagnostic(publication);
  assert.equal(push.status, 1, publication);
  assert.match(publication, /No Forgejo token found for user "custom"/);
  assert.doesNotMatch(publication, new RegExp(`Run:? px review ${slug}(?:\\s|$)`, 'i'));
});
