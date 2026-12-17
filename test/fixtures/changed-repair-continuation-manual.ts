/** Disposable public CLI observation; npx tsx test/fixtures/changed-repair-continuation-manual.ts. */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fixtureMission } from './mission-builders.js';
import { agentFamily } from '../../src/domain/agents.js';
import { missionId, missionLabels } from '../../src/domain/mission.js';
import { applyReviewerCommand, changeRevision, ConfiguredReviewerEligibility, currentReviewRound, replaceCurrentRound, startReview } from '../../src/domain/review.js';
import { decideMission } from '../../src/domain/mission-workflow.js';
import { recordImplementerLaunch } from '../../src/application/rebase-identity.js';
import { createMissionApplicationServices } from '../../src/composition/application-services.js';
import { clearOperatorStateCache, initOperatorState } from '../../src/adapters/sqlite/adapter-factory.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { configureMissionWriteAuthorization } from '../../src/application/ports/mission-write-authorization.js';
import type { ReviewStartDecision } from '../../src/application/ports/verification-policy.js';
import { REVIEW_START_DECISION_EVENT } from '../../src/application/verification-policy/review-start-decision.js';
import { run } from '../../src/composition/create-cli.js';
import { setLogger } from '../../src/application/presentation/cli-format.js';
import { recordApproval } from '../../src/adapters/review/review-round.js';
import { reviewerResultAttribution } from '../../src/adapters/review/reviewer-result-attribution.js';
import { readIntegrationGateRun } from '../../src/adapters/verification/integration-verification-proof.js';
import { createGitChangeIdentity } from '../../src/adapters/git/change-identity.js';
import { repairOccurrence as testRepairOccurrence, verifiedPolicyTestsReceipt } from '../../src/domain/repair-coverage.js';
import { REVIEW_ACTION_STARTED_EVENT, type ReviewActionStarted } from '../../src/application/ports/review-action-history.js';
import { ALL_ACTIONS, reviewJoinPolicyArtifact, syntheticPolicyArtifactV2, v2State } from '../unit/application/verification-policy/policy-artifact.fixture.js';

const keyedResume = process.argv.includes('--keyed-retained');
const equivalent = keyedResume || process.argv.includes('--equivalent');
const failingCheck = process.argv.includes('--failing-check');
// The retained review resume scenario runs in its own disposable home before the approved-continuation scenario.
const resumeScenario = keyedResume || equivalent && process.argv.includes('--resume-scenario');
const retryTestsHandoff = process.argv.includes('--retry-retained-tests-handoff');
const verboseTestsRepair = process.argv.includes('--verbose-retained-tests-repair');
const retainedPolicyRepair = retryTestsHandoff || verboseTestsRepair || process.argv.includes('--retained-policy-tests-repair');
const undecidedTestsRepair = process.argv.includes('--undecided-policy-tests-repair');
const undecidedReview = undecidedTestsRepair || resumeScenario;
const aggregateMode = process.argv.includes('--aggregate-review') || process.argv.includes('--aggregate-execute');
const aggregateExecute = process.argv.includes('--aggregate-execute');
const parallelReviewers = process.argv.includes('--parallel-reviewers');
const policyTestsRepair = retainedPolicyRepair || undecidedTestsRepair;
const reviewFamilies = parallelReviewers ? ['custom', 'claude'] : ['custom'];
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'parallix-changed-repair-manual-'));
const exactCommand = `test -f ${temporary}/allow-check`;
const retainedGateTrace = path.join(temporary, 'retained-gate-trace');
const retainedGates = ['check-one', 'check-two', 'check-three'].map((key, index) => ({ key, order: index + 1,
  command: `bash ./retained-gate.sh ${key} "$BASHOPTS"` }));
// The policy rehearsal's integration gate stays red until the launched repair actor writes this marker.
const caseOutput = 'FAIL invoice preview totals: expected 12, received 10';
const gateCountPath = path.join(temporary, 'gate-runs');
const verboseOutput = verboseTestsRepair ? `printf 'full gate output starts\\n'; yes 'coverage row' | head -n 90000; ` : '';
const gateCommand = `echo gate >> '${gateCountPath}'; test -f '${temporary}/gate-green' || { ${verboseOutput}echo '${caseOutput}' >&2; exit 7; }`;
const gateKey = 'integration-ci';
const testRepairGates = [{ key: gateKey, command: gateCommand, order: 1 },
  { key: 'workflow', command: `${gateCommand}; : workflow`, order: 2 }];
/** A SYNTHETIC beta_1 > 0 artifact whose value vectors make `tests` the best permitted action on the prior state. */
const testsFirstArtifact = () => {
  const artifact = syntheticPolicyArtifactV2(Array.from({ length: 8 }, (_unused, mask) => v2State(mask)), [...ALL_ACTIONS], 0.25);
  artifact.vectors.push({ action: 'repair-tests', values: artifact.states.map(() => 20) });
  if (undecidedTestsRepair) {
    const tests = artifact.vectors.find((vector: { action: string }) => vector.action === 'tests')!;
    tests.values = artifact.states.map(() => 15);
  }
  return artifact;
};
const aggregateCommands = [`test -f ${temporary}/allow-static`, `test -f ${temporary}/allow-integration`];
const repo = path.join(temporary, 'repo');
const slug = keyedResume ? 'px-9959' : 'task-manual-repair';
const worktree = `${repo}-${slug}`;
const lane = process.argv.includes('--review-lane') ? 'review' : 'active';
const previousCwd = process.cwd();
const previousEnv = { ...process.env };
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
try {
  if (equivalent && !resumeScenario) {
    console.log('SCENARIO 1: same-occurrence recorded evidence through public px review (retained resume)');
    const nested = spawnSync(process.execPath, [...process.execArgv, process.argv[1], ...process.argv.slice(2), '--resume-scenario'], { stdio: 'inherit', timeout: 120_000 });
    assert.equal(nested.status, 0, 'retained resume scenario failed');
    console.log('SCENARIO 2: approved direct-review continuation');
  }
  fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'workflow.config.json'), JSON.stringify({ product: { name: 'manual-repair', targetUser: 'probe' },
    ...(policyTestsRepair ? { reviewActionLimit: 7 } : {}),
    ...(policyTestsRepair || keyedResume ? { verificationPolicy: { artifact: 'policy.json' } } : {}), adapters: {
    tasks: { provider: 'backlog-md', storage: 'backlog', stateMap: 'config/state-map.json' },
    agents: { models: { custom: 'stub/custom', claude: 'stub/claude', codex: 'stub-codex' } },
    missions: { baseDir: 'missions', branchPrefix: 'mission/', worktreePattern: '../<repo>-<slug>' },
    verification: { command: ':', defaultArea: 'all' },
    gates: { preIntegration: aggregateMode
      ? aggregateCommands.map((command, index) => ({ key: index ? 'integration-ci' : 'static-analysis', command, order: index + 1 }))
      : keyedResume ? retainedGates : policyTestsRepair ? testRepairGates
        : [{ key: 'unit', command: equivalent ? exactCommand : ':', order: 1 }] }, review: { provider: 'none', tmpDir: path.join(temporary, 'review') },
  } }));
  fs.writeFileSync(path.join(repo, 'config', 'agents.json'), JSON.stringify({ steps: {
    draft: { eligible: ['custom'], selection: 'random' }, active: { eligible: ['codex', 'custom'], selection: 'random' },
    review: { eligible: reviewFamilies, selection: 'random' },
  } }));
  fs.writeFileSync(path.join(repo, 'config', 'state-map.json'), JSON.stringify({ ready: 'refined', approved: 'ready-for-integration' }));
  fs.writeFileSync(path.join(repo, 'README.md'), '# Disposable repair exercise\n');
  if (policyTestsRepair || keyedResume) { fs.writeFileSync(path.join(repo, '.gitignore'), '.workflow/\n'); }
  if (policyTestsRepair) { fs.writeFileSync(path.join(repo, 'policy.json'), `${JSON.stringify(testsFirstArtifact(), null, 2)}\n`); }
  if (keyedResume) {
    fs.writeFileSync(path.join(repo, 'policy.json'), JSON.stringify(reviewJoinPolicyArtifact()));
    fs.writeFileSync(path.join(repo, 'retained-gate.sh'), `phase=declared
case ":$2:" in *:login_shell:*) phase=retained ;; esac
printf '%s %s\n' "$phase" "$1" >> '${retainedGateTrace}'
${exactCommand}
`);
  }
  if (!keyedResume) {
    fs.writeFileSync(path.join(repo, 'backlog', 'tasks', `${slug} - Manual repair.md`), `---\nid: ${slug}\ntitle: Manual repair\nstatus: review\nassignee: [codex]\nlabels: [ai_sdlc]\n---\n\nRead the recorded Mission.\n`);
  }
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'probe@example.invalid');
  git(repo, 'config', 'user.name', 'Disposable repair observer');
  git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'disposable baseline');
  const baseline = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'worktree', 'add', '-b', `mission/${slug}`, worktree);
  fs.writeFileSync(path.join(worktree, 'deliverable.txt'), 'old behavior\n');
  git(worktree, 'add', '.'); git(worktree, 'commit', '-qm', 'original reviewed change');
  const approvedRevision = git(worktree, 'rev-parse', 'HEAD');
  if (!equivalent) { fs.writeFileSync(path.join(worktree, 'deliverable.txt'), 'repaired behavior\n'); }
  if (!policyTestsRepair) {
    git(worktree, 'add', '.'); git(worktree, 'commit', '--allow-empty', '-qm', 'committed repair candidate');
  } else {
    git(worktree, 'restore', 'deliverable.txt');
  }
  const repairedRevision = git(worktree, 'rev-parse', 'HEAD');
  process.env.PARALLIX_HOME = path.join(temporary, 'state');
  process.env.PARALLIX_CUSTOM_ADMISSION_HOME = process.env.PARALLIX_HOME;
  process.env.PRIMARY_WORKTREE = repo;
  process.env.PARALLIX_NO_BUBBLEWRAP = '1';
  for (const key of ['PARALLIX_GATE_OWNER', 'PARALLIX_CUSTOM_ADMISSION_REPOSITORY', 'PARALLIX_WORKFLOW_OPERATION', 'PARALLIX_WORKFLOW_GENERATION', 'PARALLIX_MISSION_TERMINAL', 'PARALLIX_MISSION_SOCKET', 'PARALLIX_OPERATION_CAPTURE']) { delete process.env[key]; }
  process.chdir(worktree);
  await clearOperatorStateCache();
  const services = await createMissionApplicationServices(worktree);
  const observesPolicy = keyedResume || policyTestsRepair || (!equivalent && !aggregateMode);
  configureMissionWriteAuthorization({ operationId: 'disposable-manual-review', ...(observesPolicy ? { generation: 1 } : {}),
    async assert(id) { assert.equal(id, slug); } });
  const eligibility = ConfiguredReviewerEligibility.fromReviewStep({ eligible: reviewFamilies.map(agentFamily), strategy: 'random' });
  // The policy rehearsal opens an undecided review turn on the current revision, so the policy owns the next action.
  const startedReview = startReview({ change: { kind: 'local-branch', sourceBranch: `mission/${slug}`, targetBranch: 'main' },
    revision: changeRevision(undecidedReview ? repairedRevision : approvedRevision), baseline: changeRevision(baseline) }, agentFamily('custom'), agentFamily('codex'), '2026-10-01T08:00:00Z', eligibility);
  const review = undecidedReview ? startedReview : applyReviewerCommand(startedReview, {
    type: 'approve', revision: changeRevision(approvedRevision), decidedAt: '2026-10-01T09:00:00Z', comment: 'historical approval', source: { kind: 'local' },
  });
  const approved = fixtureMission(slug, { repositoryId: services.repositoryId, status: 'integration', assignee: agentFamily('codex'), review,
    labels: missionLabels(['ai_sdlc']),
    predictedNelBucket: 'Small',
    brief: { goal: 'Review repaired behavior', why: 'Avoid historical approval replay', scope: 'deliverable.txt', outOfScope: ['Landing'] },
    successCriteria: ['The deliverable is repaired'], completedSuccessCriteria: [0], declaredGates: aggregateMode ? aggregateCommands
      : keyedResume ? [retainedGates[0].command] : resumeScenario ? [exactCommand] : [':'],
    checkpoints: [{ missionId: missionId(slug), name: 'CP-1', goalCheck: [{ criterion: 'The deliverable is repaired', evidence: 'deliverable.txt:1', recordedRound: 1 }], nextActionText: 'Independent review',
      recording: { recordedAt: '2026-10-02T09:00:00Z', recordedRound: 1, missionRevision: 2 },
      ...(undecidedReview || retainedPolicyRepair ? {} : {
        repair: { incidentId: 'manual-successful-repair', command: ':', attempt: 1, authorizedGates: [':'],
          authorizedCriteria: ['The deliverable is repaired'], evidenceRecorded: true, verified: true } }) }],
  });
  const active = decideMission(approved, { type: 'rebound-to-active', agent: agentFamily('codex'),
    cause: { kind: 'integration-gate-failure', gate: aggregateMode ? 'static-analysis' : policyTestsRepair ? gateKey : 'unit',
      command: aggregateMode ? aggregateCommands[0] : policyTestsRepair ? gateCommand : ':' }, occurredAt: '2026-10-01T10:00:00Z' });
  // The policy rehearsal starts from an unblocked review turn: no pending repair may precede its decision.
  const seededMission = undecidedReview || retainedPolicyRepair ? approved : active;
  await services.store.save({ ...seededMission, status: undecidedReview || retainedPolicyRepair ? 'review' : equivalent || aggregateMode && !aggregateExecute ? 'review' : lane,
    ...(equivalent ? { reviewPreparationPending: true } : {}), closedAt: null }, null);
  if (observesPolicy) {
    // The policy joins retained rebase observations to their admitted workflow operation.
    const { SqliteWorkflowOperationStore } = await import('../../src/adapters/sqlite/workflow-operation-store.js');
    const { db } = await initOperatorState({ homeDir: process.env.PARALLIX_HOME });
    await new SqliteWorkflowOperationStore(db, services.repositoryId).insert({ id: 'disposable-manual-review', repositoryId: services.repositoryId,
      missionId: missionId(slug), requestKey: 'disposable-policy-rehearsal', command: 'review:submit', generation: 1, phase: 'completed',
      providerStarted: false, agent: null, reviewer: 'custom', originalStatus: 'review', previousAssignee: null, owner: null,
      createdAt: '2026-10-01T08:00:00Z', updatedAt: '2026-10-01T08:00:00Z', reason: null });
  }
  if (aggregateMode) {
    const { captureRecoveryEvidence } = await import('../../src/application/recovery-evidence.js');
    const references = aggregateCommands.map((command, index) => {
      const captured = captureRecoveryEvidence({ missionId: slug, command, cwd: worktree,
        capturedRevision: approvedRevision, exitCode: index + 1, signal: null, stdout: '', stderr: `original failure ${index + 1}`, diagnostic: `failed ${command}` });
      assert.ok(captured.ok && captured.ref);
      if (!captured.ok || !captured.ref) { throw new Error('aggregate failure capture failed'); }
      return captured.ref;
    });
    await recordImplementerLaunch(slug, 'claude', services.store, services.lifecycle);
    const loaded = await services.store.load(missionId(slug));
    if (loaded.kind !== 'found') { throw new Error('missing aggregate fixture'); }
    const round = currentReviewRound(loaded.mission.review!);
    await services.store.save({ ...loaded.mission, assignee: agentFamily('claude'),
      review: { ...loaded.mission.review!, rounds: replaceCurrentRound(loaded.mission.review!, { ...round, implementer: agentFamily('claude') }) },
      declaredGates: aggregateCommands, checkpoints: references.map((reference, index) => ({
        missionId: missionId(slug), name: `CP-${index + 1}`, nextActionText: 'Resume the interrupted configured verification',
        goalCheck: [{ criterion: 'The deliverable is repaired', evidence: 'deliverable.txt', recordedRound: 1 }],
        recording: { recordedAt: '2026-10-02T09:00:00Z', recordedRound: 1, missionRevision: loaded.version },
        repair: { incidentId: `aggregate-${index + 1}`, gateKey: index ? 'integration-ci' : 'static-analysis',
          command: aggregateCommands[index], attempt: 1, authorizedGates: aggregateCommands,
          authorizedCriteria: ['The deliverable is repaired'], evidenceRecorded: true, verified: false,
          occurrence: { openedMissionRevision: loaded.version, worktree, failureRevision: approvedRevision,
            failureEvidenceId: `${reference.incidentId}:${reference.attempt}` } },
      })) }, loaded.version);
    for (const marker of ['allow-static', 'allow-integration']) { fs.writeFileSync(path.join(temporary, marker), 'green\n'); }
    let reviewerLaunches = 0;
    setCommandPathProbe(() => '/disposable-reviewer');
    setLauncherHealthProbe(() => ({ ok: true }));
    setWorkflowLaunchPort(({ prompt, worktree: launchedWorktree }) => ({
      invocation: { command: 'disposable-independent-reviewer', args: [], options: { cwd: launchedWorktree } },
      resultPromise: (async () => {
        reviewerLaunches++;
        assert.match(prompt, /Mode: review\./);
        const reviewing = await services.store.load(missionId(slug));
        assert.equal(reviewing.kind, 'found');
        if (reviewing.kind !== 'found') { throw new Error('missing aggregate review'); }
        const fresh = currentReviewRound(reviewing.mission.review!);
        assert.equal(fresh.number, 2);
        assert.equal(fresh.implementer, 'claude');
        assert.equal(fresh.decision, null);
        assert.equal(await run(['review', '--submit-review', 'approve', '--actor', 'custom'], { baseCwd: launchedWorktree }), 0);
        return { status: 0, stdout: '', stderr: '' };
      })(),
    }));
    const command = aggregateExecute ? ['active', slug] : ['review', slug, '--reviewer', 'custom'];
    console.log(`COMMAND: px ${command.join(' ')}`);
    assert.equal(await run(command, { baseCwd: worktree }), 0);
    const result = await services.store.load(missionId(slug));
    assert.equal(result.kind, 'found');
    if (result.kind !== 'found') { throw new Error('missing aggregate result'); }
    const repairs = result.mission.checkpoints.map(checkpoint => checkpoint.repair!);
    assert.deepEqual(repairs.map(repair => repair.verified), [true, true]);
    assert.equal(repairs[0].exactSuccessCoverage?.verifiedMissionRevision, repairs[1].exactSuccessCoverage?.verifiedMissionRevision);
    assert.equal(currentReviewRound(result.mission.review!).decision?.kind, 'approved');
    assert.equal(currentReviewRound(result.mission.review!).implementer, 'claude');
    assert.equal(result.mission.status, 'integration');
    assert.equal(reviewerLaunches, 1);
    assert.equal(git(repo, 'rev-parse', 'HEAD'), baseline, 'human landing never ran');
    assert.deepEqual(references.map(reference => fs.readFileSync(reference.stderrPath, 'utf8')), ['original failure 1', 'original failure 2']);
    console.log(JSON.stringify({ observation: aggregateExecute ? 'public Execute aggregate restart' : 'public Review aggregate restart',
      seededInterruption: true, fallbackImplementer: result.mission.assignee, configuredCommands: aggregateCommands,
      verifiedMissionRevision: repairs[0].exactSuccessCoverage?.verifiedMissionRevision, reviewerLaunches,
      finalLane: result.mission.status, landed: false, boundaries: 'disposable Git/SQLite/operator home; stubbed reviewer/provider' }));
  } else if (keyedResume) {
    const { captureRecoveryEvidence, captureRecoveryEvidenceRetry } = await import('../../src/application/recovery-evidence.js');
    const { RepairCheckpointService } = await import('../../src/application/repair-checkpoint-service.js');
    const { MissionCheckpointService } = await import('../../src/application/mission-checkpoint-service.js');
    const { runCheckpointVerification } = await import('../../src/application/rebound-checkpoints.js');
    const { retainedRepairPort } = await import('../../src/adapters/review/retained-repair.js');
    const { effectiveRepairObligations, repairOccurrence, verifiedRepairReceipt } = await import('../../src/domain/repair-coverage.js');
    const repair = new RepairCheckpointService(services.store);
    const evidence = new MissionCheckpointService(services.store);
    const incidentId = 'manual-keyed-incident';
    const load = async () => {
      const loaded = await services.store.load(missionId(slug));
      assert.equal(loaded.kind, 'found');
      return loaded.mission;
    };
    const open = async (gate: (typeof retainedGates)[number], keyless = false) => {
      const failure = spawnSync('bash', ['-lc', gate.command], { cwd: worktree, encoding: 'utf8', timeout: 2000 });
      assert.equal(failure.status, 1);
      const input = { missionId: slug, command: gate.command, cwd: worktree, capturedRevision: repairedRevision,
        exitCode: failure.status, signal: failure.signal, stdout: failure.stdout, stderr: failure.stderr, diagnostic: `${gate.key} failed` };
      let capture = captureRecoveryEvidence(input);
      assert.ok(capture.ok && capture.ref);
      if (gate.key === 'check-two') { capture = captureRecoveryEvidenceRetry({ ...input, incidentId: capture.ref.incidentId }); }
      assert.ok(capture.ok && capture.ref);
      const opened = await repair.open({ slug, incidentId, gateKey: keyless ? undefined : gate.key, command: gate.command,
        attempt: 1, worktree, failureRevision: capture.ref.capturedRevision, failureEvidenceId: `${capture.ref.incidentId}:${capture.ref.attempt}` });
      assert.ok(opened);
      const recorded = await evidence.record({ missionId: missionId(slug), operationId: 'manual-keyed-record',
        capabilities: new Set(['checkpoint:record']), checkpoint: { missionId: missionId(slug), name: opened.name,
          goalCheck: [{ criterion: 'The deliverable is repaired', evidence: 'deliverable.txt:1' }], nextActionText: 'Certify repair' } });
      assert.equal(recorded.status, 'completed', JSON.stringify(recorded));
      return opened;
    };
    for (const gate of retainedGates) { await open(gate); }
    const legacy = await open(retainedGates[0], true);
    fs.writeFileSync(path.join(temporary, 'allow-check'), 'authorized verifiers can pass');
    const retained = retainedRepairPort(slug, worktree, services.store);
    const seed = await runCheckpointVerification({ slug, worktree, implementer: 'codex', readHead: () => repairedRevision,
      startAgent: async () => assert.fail('seed proof only'), verify: () => retained.verify(retainedGates[0].command, worktree) },
    { fixPrompt: '', repairPort: repair, repairCheckpoint: legacy }, 1);
    assert.equal(seed.verified.ok, true);
    await seed.certify();
    const before = await load();
    const originalReceipt = before.checkpoints.find(cp => cp.name === legacy.name)!;
    assert.deepEqual(verifiedRepairReceipt(originalReceipt)?.coveredOccurrences.map(item => item.checkpoint), ['CP-2']);
    const lockedConfiguration = fs.readFileSync(path.join(worktree, 'workflow.config.json'), 'utf8');
    fs.writeFileSync(retainedGateTrace, '');

    const launches: string[] = [];
    setCommandPathProbe(() => '/disposable-review-actor');
    setLauncherHealthProbe(() => ({ ok: true }));
    setWorkflowLaunchPort(input => ({
      invocation: { command: 'disposable-review-actor', args: [], options: { cwd: input.worktree } },
      resultPromise: (async () => {
        const reviewer = /Mode: review\./.test(input.prompt);
        launches.push(reviewer ? 'reviewer' : 'implementer');
        assert.ok(reviewer, 'valid retained evidence goes straight to the exact verifier');
        assert.equal(await run(['review', '--submit-review', 'approve', '--actor', 'custom'], { baseCwd: input.worktree }), 0);
        return { status: 0, stdout: '', stderr: '' };
      })(),
    }));
    const cliMessages: string[] = [];
    const logger = setLogger({
      log(message) { cliMessages.push(String(message)); console.log(message); },
      error(message) { cliMessages.push(String(message)); console.error(message); },
    });
    let code: number;
    let statusStart: number;
    try {
      console.log(`COMMAND: px review ${slug} --reviewer custom`);
      code = await run(['review', slug, '--reviewer', 'custom'], { baseCwd: worktree });
      assert.equal(code, 0, cliMessages.join('\n'));
      statusStart = cliMessages.length;
      assert.equal(await run(['status', slug, '--json'], { baseCwd: worktree }), 0);
    } finally { setLogger(logger); }
    const after = await load();
    assert.ok(cliMessages.some(message => message.includes('Implementation is ready for independent review.')));
    assert.equal(after.reviewPreparationPending, undefined);
    assert.deepEqual(launches, ['reviewer']);
    const approval = currentReviewRound(after.review!).decision;
    assert.equal(approval?.kind, 'approved');
    const tested = readIntegrationGateRun(worktree);
    assert.equal(tested?.status, 'passed');
    assert.equal(tested.revision, approval.revision);
    assert.equal(tested.revision, git(worktree, 'rev-parse', 'HEAD'));
    const { humanReviewDue } = JSON.parse(cliMessages.slice(statusStart).join('\n')) as { humanReviewDue: { reason: string } | null };
    assert.equal(humanReviewDue?.reason, 'integrate-shortcut-eligible');
    const trace = fs.readFileSync(retainedGateTrace, 'utf8').trim().split('\n');
    assert.deepEqual(trace, ['retained check-three', 'retained check-two', 'declared check-one',
      ...retainedGates.map(gate => `declared ${gate.key}`)]);
    assert.equal(fs.readFileSync(path.join(worktree, 'workflow.config.json'), 'utf8'), lockedConfiguration);
    assert.deepEqual(after.declaredGates, before.declaredGates);
    assert.deepEqual(after.checkpoints.find(cp => cp.name === legacy.name), originalReceipt);
    assert.deepEqual(after.checkpoints.find(cp => cp.name === 'CP-2'), before.checkpoints.find(cp => cp.name === 'CP-2'));
    assert.deepEqual(effectiveRepairObligations(after.checkpoints, after.declaredGates, after.successCriteria, worktree), []);
    const receipts = ['CP-4', 'CP-3', legacy.name].map(name => {
      const checkpoint = after.checkpoints.find(cp => cp.name === name)!;
      const receipt = verifiedRepairReceipt(checkpoint);
      assert.ok(receipt);
      assert.deepEqual(receipt.verifiedOccurrence, repairOccurrence(before.checkpoints.find(cp => cp.name === name)!));
      assert.equal(checkpoint.repair?.attemptsUsed, 0);
      return { checkpoint: name, gateKey: checkpoint.repair?.gateKey ?? null, occurrence: receipt.verifiedOccurrence,
        covered: receipt.coveredOccurrences.map(item => item.checkpoint), executionRevision: receipt.executionRevision,
        verifiedMissionRevision: receipt.verifiedMissionRevision, attemptsUsed: checkpoint.repair?.attemptsUsed };
    });
    console.log(JSON.stringify({ observation: 'keyed retained review resume', code, trace, receipts, reviewPrepared: true,
      declaredGates: after.declaredGates, configuredGates: retainedGates, launches, implementerLaunches: 0,
      approval: approval.kind, tests: tested.status, revision: tested.revision, gateRun: tested.gateRunId, humanReviewDue }));
  } else if (resumeScenario) {
    // Retained review resume: the identical failure occurrence already carries recorded evidence, so the exact
    // check runs before any implementer launch and only its pass certifies the existing checkpoint.
    const { captureRecoveryEvidence } = await import('../../src/application/recovery-evidence.js');
    const { RepairCheckpointService } = await import('../../src/application/repair-checkpoint-service.js');
    const { MissionCheckpointService } = await import('../../src/application/mission-checkpoint-service.js');
    const captured = captureRecoveryEvidence({ missionId: slug, command: exactCommand, cwd: worktree,
      capturedRevision: approvedRevision, exitCode: 1, signal: null, stdout: '', stderr: 'original missing marker', diagnostic: 'original failure' });
    assert.ok(captured.ok && captured.ref);
    if (!captured.ok || !captured.ref) { throw new Error('capture failed'); }
    const ref = captured.ref;
    const opened = await new RepairCheckpointService(services.store).open({ slug, incidentId: 'manual-resume-repair', command: exactCommand,
      attempt: 1, worktree, failureRevision: approvedRevision, failureEvidenceId: `${ref.incidentId}:${ref.attempt}` });
    assert.ok(opened, 'brief-backed disposable mission must open a repair checkpoint');
    const recorded = await new MissionCheckpointService(services.store).record({ missionId: missionId(slug), operationId: 'manual-record',
      capabilities: new Set(['checkpoint:record']), checkpoint: { missionId: missionId(slug), name: opened.name,
        goalCheck: [{ criterion: 'The deliverable is repaired', evidence: 'deliverable.txt' }], nextActionText: 'Certify repair' } });
    assert.equal(recorded.status, 'completed', JSON.stringify(recorded));
    const repairOf = async () => {
      const loaded = await services.store.load(missionId(slug));
      if (loaded.kind !== 'found') { throw new Error('missing disposable mission'); }
      return loaded.mission.checkpoints.find(cp => cp.name === opened.name)!;
    };
    const before = structuredClone(await repairOf());
    assert.equal(before.repair?.evidenceRecorded, true);
    assert.ok(before.recording, 'the operator evidence write carries recording metadata');
    if (!failingCheck) { fs.writeFileSync(path.join(temporary, 'allow-check'), 'authorized verifier can pass'); }
    const launches: Array<{ kind: 'reviewer' | 'implementer'; evidenceRecordedAtLaunch: boolean | undefined }> = [];
    setCommandPathProbe(() => '/disposable-review-or-repair-actor');
    setLauncherHealthProbe(() => ({ ok: true }));
    setWorkflowLaunchPort(input => ({
      invocation: { command: 'disposable-review-or-repair-actor', args: [], options: { cwd: input.worktree } },
      resultPromise: (async () => {
        const reviewer = /Mode: review\./.test(input.prompt);
        launches.push({ kind: reviewer ? 'reviewer' : 'implementer', evidenceRecordedAtLaunch: (await repairOf()).repair?.evidenceRecorded });
        if (reviewer) { assert.equal(await run(['review', '--submit-review', 'approve', '--actor', 'custom'], { baseCwd: input.worktree }), 0); }
        return { status: 0, stdout: '', stderr: '' };
      })(),
    }));
    console.log(`COMMAND: px review ${slug} --reviewer custom`);
    const code = await run(['review', slug, '--reviewer', 'custom'], { baseCwd: worktree });
    const after = await repairOf();
    assert.equal(code, failingCheck ? 1 : 0);
    assert.equal(fs.readFileSync(ref.stderrPath, 'utf8'), 'original missing marker');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), baseline, 'human landing never ran');
    if (failingCheck) {
      assert.ok(launches.length > 0 && launches.every(launch => launch.kind === 'implementer'), 'a failed exact check falls back to the ordinary implementer repair');
      assert.ok(launches.every(launch => launch.evidenceRecordedAtLaunch === false), 'the failed exact check withdrew the evidence before any implementer launch');
      assert.equal(after.repair?.verified, false);
      assert.equal(after.repair?.exactSuccessCoverage, undefined, 'a failed check certifies nothing');
    } else {
      assert.deepEqual(launches.map(launch => launch.kind), ['reviewer'], 'the passing exact check launches no implementer; review continues');
      assert.equal(after.repair?.verified, true);
      assert.equal(after.repair?.exactSuccessCoverage?.execution.producer, 'rebound-exact-verifier');
      assert.deepEqual(after.recording, before.recording, 'the recorded evidence metadata survived the resume');
      assert.deepEqual(after.repair?.occurrence, before.repair?.occurrence, 'the same occurrence was reopened, not replaced');
    }
    console.log(JSON.stringify({ observation: 'same-occurrence retained resume', control: failingCheck, code, launches,
      verified: after.repair?.verified, certified: Boolean(after.repair?.exactSuccessCoverage),
      occurrencePreserved: !failingCheck, exactCommand }));
  } else if (equivalent) {
    const { captureRecoveryEvidence } = await import('../../src/application/recovery-evidence.js');
    const { RepairCheckpointService } = await import('../../src/application/repair-checkpoint-service.js');
    const { MissionCheckpointService } = await import('../../src/application/mission-checkpoint-service.js');
    const captured = captureRecoveryEvidence({ missionId: slug, command: exactCommand, cwd: worktree,
      capturedRevision: approvedRevision, exitCode: 1, signal: null, stdout: '', stderr: 'original missing marker', diagnostic: 'original failure' });
    assert.ok(captured.ok && captured.ref);
    if (!captured.ok || !captured.ref) { throw new Error('capture failed'); }
    const ref = captured.ref;
    const repair = new RepairCheckpointService(services.store);
    const current = await services.store.load(missionId(slug));
    if (current.kind !== 'found') { throw new Error('missing fixture'); }
    await services.store.save({ ...current.mission, declaredGates: [exactCommand], checkpoints: current.mission.checkpoints.map(cp => ({ ...cp,
      repair: { ...cp.repair!, command: exactCommand, authorizedGates: [exactCommand] } })) }, current.version);
    const opened = await repair.open({ slug, incidentId: 'manual-approved-repair', command: exactCommand, attempt: 1,
      worktree, failureRevision: approvedRevision, failureEvidenceId: `${ref.incidentId}:${ref.attempt}` });
    assert.ok(opened, 'brief-backed disposable mission must open a repair checkpoint');
    const checkpoints = new MissionCheckpointService(services.store);
    const recorded = await checkpoints.record({ missionId: missionId(slug), operationId: 'manual-record', capabilities: new Set(['checkpoint:record']),
      checkpoint: { missionId: missionId(slug), name: opened.name, goalCheck: [{ criterion: 'The deliverable is repaired', evidence: 'deliverable.txt' }], nextActionText: 'Certify repair' } });
    assert.equal(recorded.status, 'completed', JSON.stringify(recorded));
    if (!failingCheck) { fs.writeFileSync(path.join(temporary, 'allow-check'), 'authorized verifier can pass'); }
    let launches = 0;
    setWorkflowLaunchPort(() => { launches++; throw new Error('No agent may launch during approved certification'); });
    console.log(`COMMAND: px review ${slug}`);
    const code = await run(['review', slug], { baseCwd: worktree });
    const after = await services.store.load(missionId(slug));
    assert.equal(after.kind, 'found');
    if (after.kind !== 'found') { throw new Error('missing disposable mission'); }
    assert.equal(code, failingCheck ? 1 : 0);
    assert.equal(launches, 0);
    assert.equal(after.mission.status, failingCheck ? 'review' : 'integration');
    assert.deepEqual(currentReviewRound(after.mission.review!).decision, currentReviewRound(review).decision);
    assert.equal(after.mission.checkpoints.at(-1)?.repair?.verified, !failingCheck);
    assert.equal(fs.readFileSync(ref.stderrPath, 'utf8'), 'original missing marker');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), baseline, 'human landing never ran');
    console.log(JSON.stringify({ observation: 'approved direct-review continuation', control: failingCheck, code,
      lane: after.mission.status, verified: after.mission.checkpoints.at(-1)?.repair?.verified, launches,
      originalDecisionPreserved: true, originalFailurePreserved: true, exactCommand }));
  } else if (policyTestsRepair) {
    const { createTestsActionPolicyFactory } = await import('../../src/composition/review-start-observation.js');
    const { resolveConfiguration } = await import('../../src/composition/config.js');
    const { SqliteBoardLaneEventRepository } = await import('../../src/adapters/sqlite/board-lane-event-repository.js');
    const { runPolicyTestsAction } = await import('../../src/adapters/cli/commands/integrate.js');
    const countGates = () => fs.readFileSync(gateCountPath, 'utf8').trim().split('\n').length;
    const command = ['review', slug];
    let implementers = 0;
    let reviewers = 0;
    let gatesAtRepair: number | null = null;
    let originalOccurrences: ReturnType<typeof testRepairOccurrence>[];
    let retryDiagnostic: string | undefined;
    let failedRunId: string | null | undefined;
    let repairPromptCharacters: number | undefined;
    setCommandPathProbe(() => '/disposable-review-or-repair-actor');
    setLauncherHealthProbe(() => ({ ok: true }));
    setWorkflowLaunchPort(input => ({
      invocation: { command: 'disposable-review-or-repair-actor', args: [], options: { cwd: input.worktree } },
      resultPromise: (async () => {
        if (/Mode: review\./.test(input.prompt)) {
          reviewers += 1;
          assert.equal(await run(['review', '--submit-review', 'approve', '--actor', 'custom'], { baseCwd: input.worktree }), 0);
        } else {
          implementers += 1;
          gatesAtRepair = countGates();
          assert.equal(gatesAtRepair, 2, 'repair launch reuses the previous gate run');
          assert.equal(git(worktree, 'rev-parse', 'HEAD'), approvedRevision);
          assert.ok(input.prompt.includes(caseOutput), 'the existing act-on-review prompt includes failed case output');
          const retained = readIntegrationGateRun(worktree);
          assert.equal(retained?.status, 'failed');
          assert.equal(retained.revision, approvedRevision);
          if (verboseTestsRepair) {
            repairPromptCharacters = input.prompt.length;
            assert.ok(repairPromptCharacters < 32_000, `repair prompt is ${repairPromptCharacters} characters`);
            assert.equal(retained.outcomes.length, 2);
            for (const { key, diagnostics } of retained.outcomes) {
              assert.ok(diagnostics, `${key} has retained diagnostics`);
              assert.ok(diagnostics.endsWith(caseOutput), `${key} retains its final failure`);
              assert.ok(diagnostics.length <= 4_000, `${key} retained ${diagnostics.length} diagnostic characters`);
            }
          } else { assert.equal(retained.outcomes[0]?.diagnostics, caseOutput); }
          const loaded = await services.store.load(missionId(slug));
          assert.equal(loaded.kind, 'found');
          const checkpoints = loaded.mission.checkpoints.filter(cp => cp.repair?.testsAction);
          assert.deepEqual(checkpoints.map(cp => cp.repair?.gateKey), testRepairGates.map(gate => gate.key));
          if (implementers === 1) {
            originalOccurrences = checkpoints.map(testRepairOccurrence);
            failedRunId = retained.gateRunId;
          } else {
            assert.deepEqual(checkpoints.map(testRepairOccurrence), originalOccurrences);
            assert.deepEqual(currentReviewRound(loaded.mission.review!).decision, currentReviewRound(review).decision);
            retryDiagnostic = `Record fix evidence for ${checkpoints[0].name} before handing off test repair ${failedRunId}`;
            assert.ok(input.prompt.includes(retryDiagnostic), input.prompt);
            assert.equal(loaded.mission.status, 'review');
            assert.equal(loaded.mission.assignee, 'codex');
          }
          const recordEvidence = !retryTestsHandoff || implementers > 1;
          if (recordEvidence) { fs.writeFileSync(path.join(temporary, 'gate-green'), 'green\n'); }
          if (!retryTestsHandoff) {
            fs.writeFileSync(path.join(worktree, 'deliverable.txt'), 'repaired behavior\n');
            git(worktree, 'add', 'deliverable.txt');
            git(worktree, 'commit', '-qm', 'repair invoice preview totals');
          }
          for (const { name } of checkpoints) {
            assert.ok(input.prompt.includes(name));
            if (!recordEvidence) { continue; }
            assert.equal(await run(['checkpoint', 'record', '--slug', slug, '--name', name,
              '--criterion', 'The deliverable is repaired', '--evidence', 'deliverable.txt:1', '--next', 'Return to verification'],
            { baseCwd: input.worktree }), 0);
          }
          const responseId = input.configuration?.forwardedEnvironment.PARALLIX_REVIEW_RESPONSE_ID;
          assert.ok(responseId, 'the launched agent receives a response identity');
          process.env.PARALLIX_REVIEW_RESPONSE_ID = responseId;
          try {
            assert.equal(await run(['resolve', '--slug', slug, '--actor', 'codex', '--finding', 'TESTS',
              '--fixed', retryTestsHandoff ? 'Recheck the retained test failure on this revision.' : 'Corrected invoice preview totals.'],
            { baseCwd: input.worktree }), 0);
          } finally { delete process.env.PARALLIX_REVIEW_RESPONSE_ID; }
        }
        return { status: 0, stdout: '', stderr: '' };
      })(),
    }));
    const configuration = resolveConfiguration(process.env);
    const { db } = await initOperatorState({ homeDir: process.env.PARALLIX_HOME });
    const policyFactory = createTestsActionPolicyFactory(configuration, { db, store: services.store,
      history: services.operationalHistory, lifecycle: new SqliteBoardLaneEventRepository(db), repositoryId: services.repositoryId });
    if (retainedPolicyRepair) {
      const previous = await runPolicyTestsAction(slug, {
        configuration, preparedRevision: approvedRevision, verificationActionPolicy: policyFactory,
        executionContext: { missionId: slug, missionWorktree: worktree, missionBranch: `mission/${slug}`, baseWorktree: repo, baseBranch: 'main' },
        missionServicesFn: async () => services,
      });
      assert.ok(previous.kind === 'completed' && previous.verdict === 'failed', JSON.stringify(previous));
      assert.deepEqual([countGates(), implementers, reviewers], [2, 0, 0]);
    }
    console.log(`COMMAND: px ${command.join(' ')}`);
    assert.equal(await run(command, { baseCwd: worktree, operatorInvocation: retainedPolicyRepair }), 0);
    const decisions = (await services.operationalHistory.loadAllByTypeForMission(REVIEW_START_DECISION_EVENT, missionId(slug)))
      .map(entry => JSON.parse(entry.eventData) as ReviewStartDecision).sort((left, right) => left.actionSequence - right.actionSequence);
    const next = decisions.find(decision => decision.actualAction === 'tests' && decision.gateRunId === readIntegrationGateRun(worktree)?.gateRunId);
    assert.equal(implementers, retryTestsHandoff ? 2 : 1);
    assert.equal(next?.recommendedAction, 'tests');
    const rerun = readIntegrationGateRun(worktree);
    assert.ok(rerun?.status === 'passed' && rerun.gateRunId === next.gateRunId);
    if (retryTestsHandoff) { assert.equal(rerun.revision, approvedRevision); }
    else { assert.equal(git(worktree, 'show', `${rerun.revision}:deliverable.txt`), 'repaired behavior'); }
    assert.equal(countGates(), 4);
    const settled = await services.store.load(missionId(slug));
    assert.equal(settled.kind, 'found');
    const repairedCheckpoints = settled.mission.checkpoints.filter(cp => cp.repair?.testsAction);
    const certificates = repairedCheckpoints.map(cp => verifiedPolicyTestsReceipt(cp)?.execution);
    assert.deepEqual(certificates.map(proof => proof?.id), [rerun.gateRunId, rerun.gateRunId]);
    assert.deepEqual(certificates.map(proof => proof?.producer === 'policy-tests-gate-run' && proof.gateKey), testRepairGates.map(gate => gate.key));
    assert.equal(git(repo, 'rev-parse', 'HEAD'), baseline);
    if (retryTestsHandoff) {
      const actions = (await services.operationalHistory.loadAllByTypeForMission(REVIEW_ACTION_STARTED_EVENT, missionId(slug)))
        .map(row => JSON.parse(row.eventData) as ReviewActionStarted);
      const attempts = actions.filter(action => action.action === 'repair');
      assert.equal(attempts.length, 2);
      assert.ok(attempts.some(action => action.correlation.includes(':rebound:implementer:')));
      assert.ok(attempts.every(action => action.changeIdentity === approvedRevision));
      assert.equal(git(worktree, 'rev-parse', 'HEAD'), approvedRevision);
      const settledReview = settled.mission.review!;
      const settledRound = currentReviewRound(settledReview);
      assert.deepEqual(settledRound.decision, currentReviewRound(review).decision);
      assert.equal(settledRound.response?.resultingRevision, approvedRevision);
      assert.equal(settledReview.reviewEvents.filter(event => event.eventType === 'implementer_round_summary'
        && event.itemDispositions?.some(item => item.findingId === 'TESTS' && item.kind === 'fixed')).length, 1);
      assert.deepEqual(repairedCheckpoints.map(testRepairOccurrence), originalOccurrences!);
      assert.equal(reviewers, 0);
      console.log(JSON.stringify({ retryDiagnostic, head: approvedRevision, approvalPreserved: true,
        checkpoints: repairedCheckpoints.map(cp => cp.name), failedRunId, settledRunId: rerun.gateRunId,
        settledLane: settled.mission.status, attempts }));
    }
    const approval = currentReviewRound(settled.mission.review!).decision;
    let humanHandoff: { checkoutHead: string; reason: string } | undefined;
    if (verboseTestsRepair) {
      assert.equal(reviewers, 1);
      assert.equal(approval?.kind, 'approved');
      assert.equal(approval.revision, rerun.revision);
      const currentHead = git(worktree, 'rev-parse', 'HEAD');
      assert.equal(createGitChangeIdentity(worktree).sameVerificationInputs?.(rerun.revision, currentHead), true,
        'the Backlog status mirror must preserve the tested inputs');
      const status: string[] = [];
      const logger = setLogger({ log: message => { status.push(String(message)); }, error: message => { status.push(String(message)); } });
      try { assert.equal(await run(['status', slug, '--json'], { baseCwd: worktree }), 0); }
      finally { setLogger(logger); }
      const { humanReviewDue } = JSON.parse(status.join('\n')) as { humanReviewDue: { reason: string } | null };
      assert.equal(humanReviewDue?.reason, 'integrate-shortcut-eligible');
      humanHandoff = { checkoutHead: currentHead, reason: humanReviewDue.reason };
    }
    console.log(JSON.stringify({ observation: retainedPolicyRepair ? 'resumed policy tests repair' : 'undecided policy tests repair', priorGates: 2, gatesAtRepair, totalGates: countGates(),
      implementers, reviewers, retainedCase: caseOutput, nextPolicyAction: next?.recommendedAction, certificates,
      ...(verboseTestsRepair ? { repairPromptCharacters, testedRevision: rerun.revision, gateRun: rerun.gateRunId,
        reviewApproval: approval, humanHandoff } : {}) }));

  } else {
  console.log(JSON.stringify({ observation: 'seeded repaired Mission', lane, approvedRevision, repairedRevision }));
  const seeded = await services.store.load(missionId(slug));
  assert.equal(seeded.kind, 'found');
  if (seeded.kind !== 'found') { throw new Error('disposable Mission missing'); }
  const checkpointsBefore = structuredClone(seeded.mission.checkpoints);
  let reviewerLaunches = 0;
  let reviewedRevision = '';
  let verdictTail = Promise.resolve();
  setCommandPathProbe(() => '/disposable-reviewer');
  setLauncherHealthProbe(() => ({ ok: true }));
  setWorkflowLaunchPort(({ prompt, worktree: launchedWorktree, model }) => ({
    invocation: { command: 'disposable-independent-reviewer', args: [], options: { cwd: launchedWorktree } },
    resultPromise: (async () => {
      reviewerLaunches++;
      assert.equal(launchedWorktree, worktree);
      assert.match(prompt, /Mode: review\./);
      assert.match(prompt, /px.*status|status.*task-manual-repair/s, 'normal reviewer receives authoritative Mission reader');
      assert.equal(fs.readFileSync(path.join(worktree, 'deliverable.txt'), 'utf8'), 'repaired behavior\n');
      const loaded = await services.store.load(missionId(slug));
      assert.equal(loaded.kind, 'found');
      if (loaded.kind !== 'found') { throw new Error('disposable Mission missing'); }
      const current = currentReviewRound(loaded.mission.review!);
      assert.equal(current.number, 2);
      reviewedRevision = git(worktree, 'rev-parse', 'HEAD');
      assert.equal(current.subject.revision, reviewedRevision);
      assert.equal(current.decision, null);
      const reviewer = model === 'stub/claude' ? 'claude' : 'custom';
      console.log(JSON.stringify({ observation: 'independent reviewer launched', reviewer, implementer: current.implementer,
        round: current.number, revision: current.subject.revision, lane: loaded.mission.status, goal: loaded.mission.brief?.goal }));
      const verdict = verdictTail.then(async () => {
        if (!parallelReviewers) { return await run(['review', '--submit-review', 'approve', '--actor', reviewer], { baseCwd: worktree }); }
        // Keep the stub verdict writes behind the real concurrent start observations.
        const deadline = Date.now() + 5000;
        while (true) {
          const starts = await services.operationalHistory.loadAllByTypeForMission(REVIEW_START_DECISION_EVENT, missionId(slug));
          if (starts.filter(entry => (JSON.parse(entry.eventData) as ReviewStartDecision).actualAction === 'agent').length === 2) { break; }
          assert.ok(Date.now() < deadline, 'both reviewer starts were recorded before either verdict');
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const recorded = await recordApproval(slug, { comment: null, decidedAt: new Date().toISOString(),
          revision: reviewedRevision, source: { kind: 'local' }, promotion: 'verdict',
          result: reviewerResultAttribution(reviewer, { status: 0, runId: `manual-${reviewer}` }) },
        { missionStore: services.store, lifecycleService: services.lifecycle });
        assert.notEqual(recorded.outcome, 'failed', JSON.stringify(recorded));
        return 0;
      });
      verdictTail = verdict.then(() => {}, () => {});
      assert.equal(await verdict, 0);
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  console.log(`COMMAND: px review ${slug} --reviewer custom`);
  assert.equal(await run(['review', slug, '--reviewer', 'custom'], { baseCwd: worktree }), 0);
  const result = await services.store.load(missionId(slug));
  assert.equal(result.kind, 'found');
  if (result.kind !== 'found') { throw new Error('disposable Mission missing'); }
  const current = currentReviewRound(result.mission.review!);
  assert.equal(reviewerLaunches, parallelReviewers ? 2 : 1);
  assert.equal(current.number, 2);
  assert.equal(current.decision?.kind, 'approved');
  assert.equal(current.decision?.revision, reviewedRevision);
  assert.equal(current.subject.revision, reviewedRevision);
  assert.match(git(worktree, 'diff', '--name-only', reviewedRevision, 'HEAD'), /^backlog\/tasks\//);
  assert.equal(result.mission.status, 'review', 'the shipped policy waits for the human verdict');
  assert.deepEqual(result.mission.checkpoints, checkpointsBefore);
  assert.equal(git(repo, 'rev-parse', 'HEAD'), baseline, 'human integration never ran');
  const decisions = (await services.operationalHistory.loadAllByTypeForMission(REVIEW_START_DECISION_EVENT, missionId(slug)))
    .map(entry => JSON.parse(entry.eventData) as ReviewStartDecision).sort((left, right) => left.actionSequence - right.actionSequence);
  assert.deepEqual(decisions.map(decision => decision.actualAction).sort(),
    parallelReviewers ? ['agent', 'agent', 'human', 'tests'] : ['agent', 'human', 'tests'],
    'the shipped policy starts all three checks');
  assert.ok(decisions.every(decision => decision.failureReason === null));
  assert.deepEqual([...new Set(decisions.map(decision => decision.artifactSha256))],
    ['1609517f1330bf2b7cb727f73faf7adc52d4316bde079df03b1899fdaece866d']);
  const testsRows = decisions.filter(decision => decision.actualAction === 'tests');
  assert.equal(testsRows.length, 1, 'the integration check runs once per review entry');
  assert.ok(testsRows.every(tests => tests.gateRunId !== null && tests.recommendedAction !== null),
    'the check row keeps its durable gate run and policy recommendation');
  assert.deepEqual(testsRows.map(tests => tests.verdictCorrelation), testsRows.map(tests => tests.gateRunId),
    'a check row is joined to its gate run, never to a verdict');
  assert.deepEqual(decisions.filter(decision => decision.actualAction !== 'tests').map(decision => decision.verdictCorrelation).sort(), parallelReviewers
    ? ['review:2:agent:claude-verdict', 'review:2:agent:custom-verdict', 'review:2:human-verdict']
    : ['review:2:agent:custom-verdict', 'review:2:human-verdict']);
  assert.deepEqual(decisions.map(decision => decision.actionSequence), parallelReviewers ? [1, 2, 3, 4] : [1, 2, 3]);
  assert.ok(decisions.filter(decision => decision.actualAction === 'agent').every(decision => decision.agentRunId),
    'each agent review row retains its available run link');
  assert.equal(decisions.find(decision => decision.actualAction === 'human')?.agentRunId, null);
  const keys = decisions.map(decision => decision.idempotencyKey);
  assert.equal(await run(['review', slug, '--reviewer', 'custom'], { baseCwd: worktree }), 0);
  const replay = (await services.operationalHistory.loadAllByTypeForMission(REVIEW_START_DECISION_EVENT, missionId(slug)))
    .map(entry => JSON.parse(entry.eventData) as ReviewStartDecision);
  assert.deepEqual(replay.map(decision => decision.idempotencyKey), keys, 'public restart must not duplicate start rows');
  assert.equal(reviewerLaunches, parallelReviewers ? 2 : 1, 'public restart must not relaunch an accepted reviewer');
  console.log(JSON.stringify({ observation: 'fresh decision persisted', approvedRevision, repairedRevision,
    decisionRevision: current.decision?.revision, round: current.number, lane: result.mission.status, reviewerLaunches,
    policyArtifact: 'shipped-time', reviewStartDecisions: decisions,
    boundaries: parallelReviewers
      ? 'canonical public px review CLI; real Git, SQLite, preparation, prompts and patch comparison; injected deterministic reviewer launches and approval writes only'
      : 'canonical public px review/verdict CLI; real Git, SQLite, preparation, prompts and patch comparison; injected deterministic reviewer launch only' }));
  }
} finally {
  configureMissionWriteAuthorization(null);
  setWorkflowLaunchPort(null);
  await clearOperatorStateCache();
  process.chdir(previousCwd);
  for (const key of Object.keys(process.env)) { if (!(key in previousEnv)) { delete process.env[key]; } }
  Object.assign(process.env, previousEnv);
  fs.rmSync(temporary, { recursive: true, force: true });
  assert.equal(fs.existsSync(temporary), false);
  console.log('Cleaned disposable Git repository, worktree and operator state.');
}
