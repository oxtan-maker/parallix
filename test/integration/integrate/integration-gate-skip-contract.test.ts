import type { IntegrateWorkflowPorts, IntegrationGateRunRecord } from '../../../src/application/ports/integrate-workflow.js';
import { approvedReview, fixtureMission, inMemoryTransitionStore } from '../../fixtures/mission-builders.js';
import { phaseGateResult } from '../../helpers/phase-gate-result.js';
import { integrationServices } from '../../helpers/stub-integration-services.js';
import { integrationContext } from '../../fixtures/integration-context.js';
import { stubIntegrateWorkflowPorts } from '../../helpers/stub-integrate-workflow-ports.js';
import { mkdtemp } from '../../helpers/temp-dir.js';
// Integration tests evidence: the sha-keyed validation marker (TASK-2625), the gate-run receipt the
// policy tests action records, and the landing-time read of that receipt over real git movement.
//
// TASK-2872.02: integrate never starts a gate. It reads the recorded receipt, which still covers the
// candidate after bookkeeping-only movement, a verified version hook (TASK-2867.09) or a recorded
// completed rebase (PX-0048), and which refuses naming tests after any other movement.
//
// No .only, no bare .skip.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import {
  buildIntegrationValidationMarker,
  INTEGRATION_VALIDATION_EVENT_TYPE,
  parseIntegrationValidationMarker,
  passingIntegrationReceiptApplies,
} from '../../../src/application/integrate/validation-marker.js';
import { captureFinalIntegrationTree } from '../../../src/adapters/cli/commands/integrate-gates.js';
import { createTestsActionExecutor, requireCurrentIntegrationTests } from '../../../src/application/integrate/tests-action.js';
import { createIntegrationGateStep } from '../../../src/application/integrate/gates.js';
import { setLogger } from '../../../src/application/presentation/cli-format.js';
import type { OperationalHistoryService } from '../../../src/application/services/operational-history-service.js';
import { openRepairFixture } from '../../lib/integration-repair-fixture.js';
import { SqliteOperationalHistoryRepository } from '../../../src/adapters/sqlite/operational-history-repository.js';
import { bookkeepingCommitMessage } from '../../../src/domain/approval-coverage.js';
import { verificationEquivalentRevision, verificationInputSignature } from '../../../src/adapters/git/revision-equivalence.js';
import { recordCompletedFastForward } from '../../../src/adapters/git/rebase-completion-recorder.js';
import { createMissionRecovery } from '../../../src/application/integrate/recovery.js';
import { checkIntegrationVerification } from '../../../src/application/integrate/policy-admission.js';
import { HUMAN_REVIEW_PASS_EVENT, type HumanReviewPass } from '../../../src/application/ports/verification-policy.js';
import { publishIntegrationApproval } from '../../../src/application/integrate/approval.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { changeRevision, type Review } from '../../../src/domain/review.js';
import { createIntegrationVerificationEvidencePort, readIntegrationGateResult, readIntegrationGateRun } from '../../../src/adapters/verification/integration-verification-proof.js';
import { missionId } from '../../../src/domain/mission.js';
import { seedGit } from '../../fixtures/git-repository.js';
import { VerificationReadSnapshot } from '../../../src/adapters/verification/verification-read-snapshot.js';
import { runRebaseWorkflow } from '../../../src/application/rebase-workflow.js';
import { createRebaseWorkflowPort } from '../../../src/adapters/rebase/rebase-workflow-adapter.js';
import { missionExecutionContext } from '../../fixtures/mission-execution-context.js';

const EVENT = INTEGRATION_VALIDATION_EVENT_TYPE;
const SLUG = 'task-2625';
const MISSION_BRANCH = `mission/${SLUG}`;

// ── buildIntegrationValidationMarker ─────────────────────────────────────────

test('buildIntegrationValidationMarker keeps distinct non-empty hooks and rejects an empty whitelist', () => {
  const marker = buildIntegrationValidationMarker(SLUG, 'abc123', ['unit', 'integration-ci', 'unit']);
  assert.deepEqual(marker.hooks, ['unit', 'integration-ci']);
  assert.equal(marker.sha, 'abc123');
  assert.throws(() => buildIntegrationValidationMarker(SLUG, 'abc', []), /at least one validated hook/);
  assert.throws(() => buildIntegrationValidationMarker(SLUG, '', ['unit']), /validating sha/);
  assert.throws(() => buildIntegrationValidationMarker('', 'sha', ['unit']), /mission id/);
});

// ── parseIntegrationValidationMarker ──────────────────────────────────────────

test('parseIntegrationValidationMarker accepts a well-formed marker and rejects every malformed shape', () => {
  const good = parseIntegrationValidationMarker({
    eventType: EVENT,
    eventData: JSON.stringify({ missionId: SLUG, sha: 'deadbeef', hooks: ['unit', 'integration-ci'] }),
  });
  assert.equal(good?.sha, 'deadbeef');
  assert.deepEqual(good?.hooks, ['unit', 'integration-ci']);

  assert.equal(parseIntegrationValidationMarker({ eventType: 'other', eventData: '{}' }), null);
  assert.equal(parseIntegrationValidationMarker({ eventType: EVENT, eventData: 'not json' }), null);
  assert.equal(parseIntegrationValidationMarker({ eventType: EVENT, eventData: JSON.stringify({ sha: 'x', hooks: ['unit'] }) }), null); // no missionId
  assert.equal(parseIntegrationValidationMarker({ eventType: EVENT, eventData: JSON.stringify({ missionId: SLUG, sha: 'x' }) }), null); // no hooks
  assert.equal(parseIntegrationValidationMarker({ eventType: EVENT, eventData: JSON.stringify({ missionId: SLUG, sha: 'x', hooks: [] }) }), null); // empty whitelist
  assert.equal(parseIntegrationValidationMarker(null), null);
});

test('passing receipt policy preserves exact and equivalent coverage but rejects incomplete, stale, failed, cancelled, superseded, and other-plan evidence (TASK-2867.09)', () => {
  const configured = [{ key: 'unit', command: 'u' }, { key: 'integration-ci', command: 'i' }];
  const receipt = { gateRunId: 'original-run', revision: 'tested', status: 'passed' as const, current: true, carried: null,
    gates: configured, outcomes: configured.map(gate => ({ ...gate, exitCode: 0 })) };
  assert.equal(passingIntegrationReceiptApplies(receipt, 'tested', configured, 'exact'), true, 'exact-head policy restart');
  assert.equal(passingIntegrationReceiptApplies({ ...receipt, revision: 'before-backlog' }, 'after-backlog', configured, 'equivalent'), true,
    'adapter-proven equivalent inputs retain the receipt');
  assert.equal(passingIntegrationReceiptApplies({ ...receipt, current: false, carried: [{ from: 'before', to: 'after' }] },
    'after', configured, 'equivalent'), true, 'completed rebase retains the receipt');
  const rejected = [
    null,
    { ...receipt, gateRunId: null },
    { ...receipt, gates: configured.slice(0, 1), outcomes: receipt.outcomes.slice(0, 1) },
    { ...receipt, current: false },
    { ...receipt, status: 'failed' as const },
    { ...receipt, status: 'cancelled' as const },
    { ...receipt, status: 'running' as const },
    { ...receipt, outcomes: [{ ...configured[0], exitCode: 1 }, receipt.outcomes[1]] },
  ];
  for (const candidate of rejected) {
    assert.equal(passingIntegrationReceiptApplies(candidate, 'tested', configured, 'equivalent'), false);
  }
  assert.equal(passingIntegrationReceiptApplies(receipt, 'tested', [{ key: 'unit', command: 'changed' }], 'equivalent'), false,
    'gate-plan mismatch reruns');
});

test('revision equivalence avoids Git reads for the identical revision and stops after one diff for obvious changes (TASK-2867.09)', () => {
  const original = '1'.repeat(40), candidate = '2'.repeat(40);
  const calls: string[][] = [];
  const backlogOnly = (args: string[]) => {
    calls.push(args);
    return { status: 0, stdout: 'backlog/tasks/task-1.md\0', stderr: '' };
  };
  assert.equal(verificationEquivalentRevision('/repo', original, original, backlogOnly), true);
  assert.equal(calls.length, 0, 'same revision requires no Git read');
  assert.equal(verificationEquivalentRevision('/repo', original, candidate, backlogOnly), true);
  assert.equal(calls.length, 1, 'Backlog-only movement requires one diff');

  calls.length = 0;
  const substantive = (args: string[]) => {
    calls.push(args);
    return { status: 0, stdout: 'src/change.ts\0', stderr: '' };
  };
  assert.equal(verificationEquivalentRevision('/repo', original, candidate, substantive), false);
  assert.equal(calls.length, 1, 'an obviously substantive path stops after one diff');
});

function makeStep(overrides: {
  runPhaseGates?: IntegrateWorkflowPorts['gates']['runPhaseGates'];
} = {}) {
  const recorded: Array<{ missionId: string; sha: string; hooks: string[]; failed?: boolean }> = [];
  const step = createIntegrationGateStep(stubIntegrateWorkflowPorts({
    gates: {
      resolveIntegrationVerificationWorktree: () => '/fw',
      captureFinalIntegrationTree: () => ({ ok: true as const, rootDir: '/fw', commit: 'final', tree: 't' }),
      loadPhaseGates: () => [{ key: 'unit', command: 'u', order: 1 }, { key: 'integration-ci', command: 'i', order: 2 }],
      loadRequirePreIntegration: () => false,
      runPhaseGates: overrides.runPhaseGates
        ? overrides.runPhaseGates
        : async () => phaseGateResult({ skipped: false, gates: [{ key: 'unit', command: 'u', order: 1 }, { key: 'integration-ci', command: 'i', order: 2 }], executed: 2 }),
    },
    landing: { createAbort: () => Object.assign(new Error('aborted'), { name: 'IntegrationAbort' }) },
    verification: { formatVerificationCommand: () => 'verify' },
  }));
  const operationalHistory: Pick<OperationalHistoryService, 'recordIntegrationValidation'> = {
    async recordIntegrationValidation(marker: { missionId: string; sha: string; hooks: readonly string[]; failed?: boolean }) {
      recorded.push({ missionId: marker.missionId, sha: marker.sha, hooks: [...marker.hooks], failed: marker.failed });
    },
  };
  return { step, operationalHistory, recorded };
}

const TASK_FILE = 'backlog/tasks/task-9001 - Example-task.md';

// ── TASK-2646: real git movement through the gates-port adapter ──────────────

/**
 * A throwaway repository with hermetic git config (no user/system config,
 * hooks, signing, or auto-gc) so each case spends its CPU budget only on the
 * git operations it asserts on.
 */
function gitFixture(root: string) {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull };
  const runGit = (args: string[], overrides?: NodeJS.ProcessEnv) => execFileSync('git', ['-C', root, ...args], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, ...overrides },
  }).trim();
  const git = (...args: string[]) => runGit(args);
  const taggedRebase = (action: string) => runGit(['rebase', '-q', 'main'], { GIT_REFLOG_ACTION: action });
  const batch = (commands: readonly (readonly string[])[]) => seedGit(root, commands, env);
  const importHistory = (input: string) => execFileSync('git', ['-C', root, 'fast-import', '--quiet'], {
    encoding: 'utf8', env, input,
  }).trim();
  const write = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
  };
  const commit = (files: Record<string, string>, message: string) => {
    write(files);
    return batch([['add', '-A'], ['commit', '-q', '--no-verify', '-m', message], ['rev-parse', 'HEAD']]);
  };
  const close = () => fs.rmSync(root, { recursive: true, force: true });
  return { root, git, commit, write, batch, importHistory, taggedRebase, close };
}

let baseRepo: ReturnType<typeof gitFixture>;
let initialRevision: string;
test.before(() => {
  baseRepo = gitFixture(mkdtemp('px-validation-base-'));
  baseRepo.git('init', '-q', '-b', 'main');
  baseRepo.git('config', 'user.name', 'Fixture');
  baseRepo.git('config', 'user.email', 'fixture@example.invalid');
  baseRepo.git('config', 'commit.gpgsign', 'false');
  baseRepo.git('config', 'maintenance.auto', 'false');
  initialRevision = baseRepo.commit({ 'src/a.ts': 'export const a = 1;\n', [TASK_FILE]: 'status: active\n',
    'package.json': '{\n  "version": "1.0.0"\n}\n' }, 'base');
  baseRepo.git('checkout', '-q', '-b', MISSION_BRANCH);
});
test.after(() => baseRepo?.close());

function openGitRepo() {
  const repo = gitFixture(mkdtemp('px-validation-skip-'));
  try {
    fs.cpSync(baseRepo.root, repo.root, { recursive: true });
    return repo;
  } catch (error) {
    repo.close();
    throw error;
  }
}

// ── TASK-2867.09: review-step tests evidence at the landing candidate ────
// One real Git approval-to-landing flow: the policy-selected tests action writes
// a green receipt, agent and human approval preserve it, then the tagged version
// hook moves the candidate. Landing reads currency through the production adapter.

test('a complete green policy tests receipt survives agent and human approval and the verified version hook (TASK-2867.09)', async () => {
  const repo = openGitRepo();
  const diagnostics: string[] = [];
  const previous = setLogger({ log: message => diagnostics.push(String(message)), error: message => diagnostics.push(String(message)) });
  try {
    let launches = 0;
    const evidence = createIntegrationVerificationEvidencePort();
    // The fixture keeps this exact tree throughout tests and approval. The
    // production receipt writer still captures its own verification inputs,
    // and landing reads the changed checkout after the hook below.
    const candidate = captureFinalIntegrationTree(repo.root);
    assert.ok(candidate.ok);
    const runState: { receipt: IntegrationGateRunRecord | null } = { receipt: null };
    const readRun = () => runState.receipt;
    const ports = stubIntegrateWorkflowPorts({
      process: { cwd: () => repo.root, claimIntegration: async () => async () => {} },
      git: { getCurrentBranch: () => MISSION_BRANCH },
      gates: {
        resolveIntegrationVerificationWorktree: () => repo.root,
        captureFinalIntegrationTree: () => candidate,
        loadPhaseGates: () => REBOUND_GATES, loadRequirePreIntegration: () => true,
        runPhaseGates: async () => {
          launches++;
          const outcomes = REBOUND_GATES.map(({ key, command }) => ({ key, command, exitCode: 0 }));
          const run = await evidence.start(repo.root, REBOUND_GATES, { missionId: missionId(SLUG), operatorInvocation: false });
          assert.ok(run, 'the real receipt adapter starts the policy gate run');
          run.complete(outcomes, 'passed');
          // Cache the writer's persisted fields for the tests action; landing below deliberately rereads currency.
          const stored = JSON.parse(fs.readFileSync(path.join(repo.root, '.git', 'integration-verification-proof.json'), 'utf8')) as {
            run: { gateRunId: string }; revision: string; status: 'passed';
            gates: { key: string; command: string }[]; outcomes: { key: string; command: string; exitCode: number }[];
          };
          runState.receipt = { gateRunId: stored.run.gateRunId, revision: stored.revision, status: stored.status,
            current: true, carried: null, gates: stored.gates, outcomes: stored.outcomes };
          return phaseGateResult({ gates: REBOUND_GATES, executed: REBOUND_GATES.length,
            outcomes: outcomes.map(outcome => ({ ...outcome, stdout: '', stderr: '' })), proofReusable: true });
        },
        readGateRun: readRun,
      },
      verification: { formatVerificationCommand: () => 'verify' },
      landing: { createAbort: () => Object.assign(new Error('aborted'), { name: 'IntegrationAbort' }),
        isAbort: error => (error as Error)?.name === 'IntegrationAbort' },
    });
    const services = integrationServices({ operationalHistory: { recordIntegrationValidation: async () => {} } });
    const outcome = await createTestsActionExecutor(ports, {
      buildIntegrationContext: async (slug, options) => integrationContext({ slug, executionContext: options.executionContext,
        baseWorktree: repo.root, missionWorktree: repo.root, reviewState: { implementer: 'custom' } }),
      runIntegrationRebase: async () => {},
      runRequiredLocalGates: request => createIntegrationGateStep(ports).runRequiredLocalGates(request),
    }).runTestsAction({ slug: SLUG, missionServicesFn: async () => services,
      executionContext: { missionId: SLUG, missionWorktree: repo.root, missionBranch: MISSION_BRANCH, baseWorktree: repo.root, baseBranch: 'main' } });
    if (outcome.kind !== 'completed' || outcome.verdict !== 'passed') { assert.fail(JSON.stringify(outcome)); }
    const originalRunId = runState.receipt?.gateRunId;
    assert.ok(originalRunId);
    assert.equal(outcome.evidence.gateRunId, originalRunId);
    const validated = outcome.evidence.revision;
    assert.equal(validated, candidate.commit, 'the receipt names the tested commit');
    assert.equal(launches, 1, 'the policy tests action launches one complete local gate batch');

    // The existing agent-review aggregate and human shortcut owner consume the
    // original receipt without replacing it.
    const review = approvedReview(SLUG);
    const round = review.rounds[0];
    const approved: Review = { ...review, rounds: [{ ...round,
      subject: { ...round.subject, revision: changeRevision(validated) },
      decision: round.decision?.kind === 'approved'
        ? { ...round.decision, revision: changeRevision(validated) }
        : round.decision,
    }] };
    const approvalMission = fixtureMission(SLUG, {
      status: 'review', assignee: agentFamily('codex'), review: approved,
    });
    const approvalStore = inMemoryTransitionStore(approvalMission);
    const approvalServices = integrationServices({
      store: approvalStore,
      lifecycle: new MissionLifecycleService(approvalStore),
    });
    const approvalContext = integrationContext({ slug: SLUG, missionStatus: 'review', missionReview: approved,
      baseWorktree: repo.root, missionWorktree: repo.root });
    const approvalPorts = stubIntegrateWorkflowPorts({
      productConfig: { resolveReviewActionLimit: () => 40 },
      gates: {
        resolveIntegrationVerificationWorktree: () => repo.root,
        captureFinalIntegrationTree: () => candidate,
        loadPhaseGates: () => REBOUND_GATES, loadRequirePreIntegration: () => true,
        readGateRun: readRun,
      },
      landing: { createAbort: () => Object.assign(new Error(diagnostics.join('\n')), { name: 'IntegrationAbort' }) },
      review: { submitApproval: async (_slug, _message, options) => {
        assert.equal(options.revision, validated);
        return { ok: true };
      } },
    });
    let pass: HumanReviewPass | undefined;
    const history = { recordIntegrationValidation: async () => {},
      loadAllByTypeForMission: async () => pass ? [{ eventType: HUMAN_REVIEW_PASS_EVENT, eventData: JSON.stringify(pass),
        createdAt: new Date().toISOString() }] : [], recordHumanReviewPass: async (value: HumanReviewPass) => { pass = value; } };
    const verification = await checkIntegrationVerification(approvalContext, await approvalStore.load(approvalMission.id),
      approvalPorts, history, undefined, { dryRun: false, record: true });
    assert.ok(verification?.approval);
    const operatorApprovalAt = await publishIntegrationApproval(approvalContext, approvalMission, approvalServices, approvalPorts, verification.approval);
    await createMissionRecovery(approvalPorts).recoverMissionForIntegration(approvalContext, { missionServices: approvalServices, operatorApprovalAt });
    assert.equal((await approvalStore.load(approvalMission.id)).mission.status, 'integration');
    assert.equal(runState.receipt?.gateRunId, originalRunId, 'approval preserves the original gate receipt');

    const finalized = repo.commit({ 'package.json': '{\n  "version": "1.0.1"\n}\n' },
      bookkeepingCommitMessage('chore(task-2867.09): integrate pre-commit hook', 'pre-commit-hook'));

    assert.notEqual(finalized, validated, 'the verified hook moved the candidate');
    const landingState: { receipt: ReturnType<typeof readIntegrationGateRun> } = { receipt: null };
    const landingPorts = stubIntegrateWorkflowPorts({
      gates: {
        resolveIntegrationVerificationWorktree: () => repo.root,
        captureFinalIntegrationTree: root => captureFinalIntegrationTree(root),
        loadPhaseGates: () => REBOUND_GATES, loadRequirePreIntegration: () => true,
        readGateRun: checkout => { landingState.receipt = readIntegrationGateRun(checkout); return landingState.receipt; },
      },
      landing: { createAbort: message => Object.assign(new Error(message), { name: 'IntegrationAbort' }) },
    });
    assert.match(requireCurrentIntegrationTests(landingPorts, SLUG, repo.root), /2 integration test\(s\) passed/,
      'landing reads the complete original receipt');
    assert.equal(launches, 1, 'landing launches no second local gate batch');
    assert.equal(landingState.receipt?.current, true, 'the production reader proves the hook-only revision equivalent');
    assert.equal(landingState.receipt?.gateRunId, originalRunId, 'the original run identity and verdict provenance survive');
  } finally { setLogger(previous); repo.close(); }
});

// ── SC1: the rebound green-validation path persists the skip marker ──────────

const REBOUND_GATES = [
  { key: 'unit', command: 'u', order: 1 },
  { key: 'integration-ci', command: 'i', order: 2 },
];

// ── TASK-2872.02: integrate reads the recorded receipt over real git movement ──

/** Admission ports over a real checkout and its production receipt reader. */
function landingPorts(repo: ReturnType<typeof openGitRepo>, { snapshot, observeReceipt }: {
  snapshot?: VerificationReadSnapshot;
  observeReceipt?: (_receipt: ReturnType<typeof readIntegrationGateRun>) => void;
} = {}) {
  return stubIntegrateWorkflowPorts({
    process: { cwd: () => repo.root, claimIntegration: async () => async () => {} },
    gates: {
      resolveIntegrationVerificationWorktree: () => repo.root,
      captureFinalIntegrationTree: root => captureFinalIntegrationTree(root, { gitRunner: snapshot?.git }),
      loadPhaseGates: () => REBOUND_GATES, loadRequirePreIntegration: () => true,
      readGateRun: checkout => {
        const receipt = readIntegrationGateRun(checkout, undefined, snapshot);
        observeReceipt?.(receipt);
        return receipt;
      },
    },
    landing: { createAbort: message => Object.assign(new Error(message), { name: 'IntegrationAbort' }) },
  });
}

/** Inspect the same freshly read receipt that landing used to admit the candidate. */
function requirePassingReceipt(repo: ReturnType<typeof openGitRepo>): IntegrationGateRunRecord {
  const observed: { receipt: IntegrationGateRunRecord | null } = { receipt: null };
  const ports = landingPorts(repo, { observeReceipt: receipt => { observed.receipt = receipt; } });
  assert.match(requireCurrentIntegrationTests(ports, SLUG, repo.root), /2 integration test\(s\) passed/);
  assert.ok(observed.receipt);
  return observed.receipt;
}

/** Record a complete green receipt for the checkout's current head, as the tests action would. */
async function recordGreenTests(repo: ReturnType<typeof openGitRepo>) {
  const run = await createIntegrationVerificationEvidencePort().start(repo.root, REBOUND_GATES, { missionId: missionId(SLUG), operatorInvocation: false });
  assert.ok(run, 'the receipt adapter starts the run');
  await run.complete(REBOUND_GATES.map(({ key, command }) => ({ key, command, exitCode: 0 })), 'passed');
}

test('the restarted tests action reuses the original receipt after a same-tree rebase (TASK-2883.02)', async () => {
  const repo = openGitRepo();
  try {
    const tested = repo.commit({ 'src/a.ts': 'export const a = 2;\n' }, 'fix');
    await recordGreenTests(repo);
    const receiptPath = path.join(repo.root, '.git', 'integration-verification-proof.json');
    const stored = fs.readFileSync(receiptPath, 'utf8');
    const original = readIntegrationGateResult(repo.root);
    assert.ok(original?.gateRunId);
    const testedTree = repo.batch([['rev-parse', tested + '^{tree}'],
      ['checkout', '-q', 'main'], ['commit', '-q', '--allow-empty', '-m', 'advance base'],
      // Exercise Git tree equivalence independently of the completed-rebase recorder.
      ['-c', 'core.hooksPath=/dev/null', 'rebase', '-q', 'main', MISSION_BRANCH]]);
    const snapshot = new VerificationReadSnapshot();
    const ports = landingPorts(repo, { snapshot });
    const candidate = ports.gates.captureFinalIntegrationTree(repo.root);
    assert.ok(candidate.ok);
    assert.notEqual(candidate.commit, tested);
    assert.match(requireCurrentIntegrationTests(ports, SLUG, repo.root), new RegExp(original.gateRunId));
    assert.equal(candidate.tree, testedTree);
    assert.equal(ports.gates.readGateRun?.(repo.root)?.carried, null);
    let launches = 0;
    const outcome = await createTestsActionExecutor(ports, {
      buildIntegrationContext: async (slug, options) => integrationContext({ slug, executionContext: options.executionContext,
        baseWorktree: repo.root, missionWorktree: repo.root }),
      runIntegrationRebase: async () => {},
      runRequiredLocalGates: async () => { launches++; return 'passed'; },
    }).runTestsAction({ slug: SLUG, preparedRevision: candidate.commit,
      missionServicesFn: async () => integrationServices(),
      executionContext: { missionId: SLUG, missionWorktree: repo.root, missionBranch: MISSION_BRANCH, baseWorktree: repo.root, baseBranch: 'main' } });
    assert.equal(launches, 0, 'an equivalent passing receipt should prevent a gate launch');
    assert.deepEqual(outcome, { kind: 'completed', verdict: 'passed', recorded: true,
      evidence: { gateRunId: original.gateRunId, revision: tested, outcomes: original.outcomes } });
    assert.equal(fs.readFileSync(receiptPath, 'utf8'), stored);
  } finally { repo.close(); }
});

test('a completed rebase recorded by the gate-run writer carries the recorded tests past upstream source (PX-0048, TASK-2872.02)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    repo.write({ 'src/a.ts': 'export const a = 2;\n' });
    const tested = repo.batch([['add', 'src/a.ts'],
      ['commit', '-q', '--no-verify', '-m', 'fix'], ['rev-parse', 'HEAD']]);
    // The gate-run writer installs the completed-rebase recorder before the green receipt exists.
    await recordGreenTests(repo);
    repo.write({ 'src/c.ts': 'export const c = 1;\n' });
    const rebased = repo.batch([['checkout', '-q', 'main'], ['add', 'src/c.ts'],
      ['commit', '-q', '--no-verify', '-m', 'upstream before landing'], ['rebase', '-q', 'main', MISSION_BRANCH], ['rev-parse', 'HEAD']]);
    assert.notEqual(rebased, tested, 'the rebase moved the candidate');
    assert.match(requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /2 integration test\(s\) passed/);
  } finally { setLogger(previous); repo.close(); }
});

/** Run the production managed rebase over the fixture checkout, which holds the mission branch. */
async function managedRebase(repo: ReturnType<typeof openGitRepo>): Promise<number> {
  let code = -1;
  await runRebaseWorkflow([SLUG], createRebaseWorkflowPort({
    cwd: repo.root,
    executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: repo.root, baseWorktree: repo.root }),
    inferSlugFn: () => SLUG, findMissionDirFn: () => null,
    resolveTaskFileFn: () => ({ matches: [], reason: 'missing' as const, ok: false as const }),
    isForgejoReviewEnabledFn: () => false, exitFn: exitCode => { code = exitCode; },
  }));
  return code;
}

/** Seed receipt-lineage cases with the same Git movement and recorder as a managed rebase. */
function recordFixtureFastForward(repo: ReturnType<typeof openGitRepo>): void {
  const action = `px-rebase-${globalThis.crypto.randomUUID()}`;
  repo.taggedRebase(action);
  assert.equal(recordCompletedFastForward(repo.root, MISSION_BRANCH, action), true);
}

/** The tagged patch-version bookkeeping commit the integration pre-commit hook adds. */
function versionHookCommit(repo: ReturnType<typeof openGitRepo>): string {
  return repo.commit({ 'package.json': '{\n  "version": "1.0.1"\n}\n' },
    bookkeepingCommitMessage('chore(px-0087): integrate pre-commit hook', 'pre-commit-hook'));
}

/** Seed real commits on a separate ref without checking it out or changing the mission reflog. */
function seedHistory(repo: ReturnType<typeof openGitRepo>, branch: string, parent: string,
  commits: readonly { file: string; content: string; message: string }[]): string {
  const data = (value: string) => `data ${Buffer.byteLength(value)}\n${value}\n`;
  const records = commits.map(({ file, content, message }, index) =>
    `commit refs/heads/${branch}\n`
    + (index === commits.length - 1 ? 'mark :1\n' : '')
    + `committer Fixture <fixture@example.invalid> ${1700000000 + index} +0000\n`
    + data(message)
    + (index === 0 ? `from ${parent}\n` : '')
    + `M 100644 inline "${file}"\n`
    + data(content)
    + '\n');
  return repo.importHistory([...records, 'get-mark :1\n'].join(''));
}

function advanceBaseBeyondMission(repo: ReturnType<typeof openGitRepo>, file = 'src/c.ts', parent = 'refs/heads/main^0'): string {
  return seedHistory(repo, 'main', parent, [{ file, content: 'export const c = 1;\n', message: 'upstream before landing' }]);
}

test('a managed fast-forward keeps the recorded tests current through the tagged version hook (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    const tested = initialRevision;
    await recordGreenTests(repo);
    const original = readIntegrationGateResult(repo.root);
    const upstream = advanceBaseBeyondMission(repo);
    assert.equal(await managedRebase(repo), 0);
    versionHookCommit(repo);
    assert.deepEqual(repo.git('rev-list', '--first-parent', `${tested}..HEAD`).split('\n').length, 2,
      'upstream then the version commit: the rebase only fast-forwarded');
    assert.equal(repo.git('rev-parse', 'HEAD~1'), upstream);
    const carried = requirePassingReceipt(repo);
    assert.ok(original?.gateRunId);
    assert.equal(carried?.gateRunId, original.gateRunId, 'the original gate run carries through');
    assert.equal(carried?.revision, tested);
    assert.deepEqual(carried?.carried, [{ from: tested, to: upstream }]);
  } finally { setLogger(previous); repo.close(); }
});

test('the original receipt survives a later recorded rebase after the fast-forward, and an implementation edit still refuses (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    await recordGreenTests(repo);
    advanceBaseBeyondMission(repo);
    recordFixtureFastForward(repo);
    versionHookCommit(repo);
    advanceBaseBeyondMission(repo, 'src/d.ts');
    repo.git('rebase', '-q', 'main');
    assert.match(requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /2 integration test\(s\) passed/);
    repo.commit({ 'src/a.ts': 'export const a = 9;\n' }, 'new implementation');
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/);
  } finally { setLogger(previous); repo.close(); }
});

test('a standalone fast-forward followed by a no-op managed rebase leaves no edge, so tests are required (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    await recordGreenTests(repo);
    advanceBaseBeyondMission(repo);
    repo.git('merge', '-q', '--ff-only', 'main');
    assert.equal(await managedRebase(repo), 0);
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/);
  } finally { setLogger(previous); repo.close(); }
});

/** The `@{n}` reflog selector for a branch update, counted from the newest row; null when it is absent. */
function reflogRow(repo: ReturnType<typeof openGitRepo>, branch: string, from: string, to: string): number | null {
  const rows = fs.readFileSync(path.join(repo.root, '.git', 'logs', 'refs', 'heads', branch), 'utf8').split('\n');
  const index = rows.findIndex(line => line.startsWith(`${from} ${to} `));
  return index < 0 ? null : rows.length - 2 - index;
}

test('a recorded fast-forward keeps its own branch update when an older identical one is removed (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    const tested = initialRevision;
    await recordGreenTests(repo);
    const first = advanceBaseBeyondMission(repo);
    recordFixtureFastForward(repo);
    advanceBaseBeyondMission(repo, 'src/d.ts');
    recordFixtureFastForward(repo);

    // Git drops the older branch update; every later row shifts up one place, so neither completion
    // points at its own movement any more.
    const oldest = reflogRow(repo, MISSION_BRANCH, tested, first);
    assert.ok(oldest !== null, 'the first movement left its branch update behind');
    repo.git('reflog', 'delete', '--rewrite', `${MISSION_BRANCH}@{${oldest}}`);
    assert.equal(reflogRow(repo, MISSION_BRANCH, tested, first), null, 'that update is gone from the log');

    // Standalone Git repeats the same movement; nothing in the record file proves it happened.
    repo.batch([['update-ref', 'refs/heads/main', first], ['reset', '-q', '--hard', tested], ['merge', '-q', '--ff-only', 'main']]);
    assert.equal(repo.git('rev-parse', 'HEAD'), first, 'the branch stands again at the tip it reached before');
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/,
      'a completion pinned to a removed update carries no evidence into an unrecorded movement');
  } finally { setLogger(previous); repo.close(); }
});

test('an earlier recorded movement carries no receipt into a later unrecorded repeat of it (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    const start = initialRevision;
    const upstream = advanceBaseBeyondMission(repo);
    assert.equal(await managedRebase(repo), 0, 'the movement is recorded once');
    repo.git('reset', '-q', '--hard', start);
    await recordGreenTests(repo);
    // Plain Git repeats the movement with every reflog row intact; this occurrence has no completion.
    repo.git('merge', '-q', '--ff-only', 'main');
    assert.equal(repo.git('rev-parse', 'HEAD'), upstream);
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/);
  } finally { setLogger(previous); repo.close(); }
});

test('a version commit reached again without the recorded movement carries no receipt (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    await recordGreenTests(repo);
    advanceBaseBeyondMission(repo);
    recordFixtureFastForward(repo);
    const released = versionHookCommit(repo);
    // Back to the tested revision, then plain Git straight to the version commit.
    const reached = repo.batch([['reset', '-q', '--hard', initialRevision],
      ['merge', '-q', '--ff-only', released], ['rev-parse', 'HEAD']]);
    assert.equal(reached, released);
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/);
    advanceBaseBeyondMission(repo, 'src/d.ts', released);
    assert.equal(await managedRebase(repo), 0);
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/);
  } finally { setLogger(previous); repo.close(); }
});

test('the latest recorded arrival needs its own covered source even when the candidate repeats (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    const tested = initialRevision;
    await recordGreenTests(repo);
    const intermediate = advanceBaseBeyondMission(repo);
    const candidate = advanceBaseBeyondMission(repo, 'src/d.ts');
    recordFixtureFastForward(repo);
    assert.match(requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /2 integration test\(s\) passed/);

    repo.batch([['reset', '-q', '--hard', tested], ['merge', '-q', '--ff-only', intermediate]]);
    assert.equal(await managedRebase(repo), 0);
    assert.equal(repo.git('rev-parse', 'HEAD'), candidate);
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/);
  } finally { setLogger(previous); repo.close(); }
});

test('a tagged release bridge survives more than 64 commits before the next managed rebase (PX-0087)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    const tested = initialRevision;
    await recordGreenTests(repo);
    const original = readIntegrationGateResult(repo.root);
    const upstream = advanceBaseBeyondMission(repo);
    recordFixtureFastForward(repo);
    versionHookCommit(repo);

    // Build the Backlog history off-branch and publish it as one neutral movement.
    // The following rebase source is beyond the old 64-commit release bridge search.
    const source = seedHistory(repo, 'bookkeeping', 'HEAD', Array.from({ length: 64 }, (_, index) => ({
      file: TASK_FILE, content: `status: active\nnotes: ${index}\n`, message: 'Backlog bookkeeping',
    })));
    repo.git('merge', '-q', '--ff-only', source);
    assert.equal(repo.git('rev-list', '--count', `${upstream}..${source}`), '65');
    advanceBaseBeyondMission(repo, 'src/d.ts', source);
    assert.equal(await managedRebase(repo), 0);

    const carried = requirePassingReceipt(repo);
    assert.ok(original?.gateRunId);
    assert.equal(carried?.gateRunId, original.gateRunId);
    assert.equal(carried?.revision, tested);
  } finally { setLogger(previous); repo.close(); }
});

test('revisions that differ only by bookkeeping share an input signature, so a differing one proves non-equivalence (PX-0087)', () => {
  const repo = openGitRepo();
  try {
    const base = repo.git('rev-parse', 'HEAD');
    const backlog = repo.commit({ [TASK_FILE]: 'status: review\n' }, 'backlog bookkeeping');
    const version = versionHookCommit(repo);
    const source = repo.commit({ 'src/a.ts': 'export const a = 7;\n' }, 'new implementation');
    const signature = (revision: string) => verificationInputSignature(repo.root, revision)?.content;
    assert.ok(signature(base));
    assert.equal(signature(backlog), signature(base));
    assert.equal(signature(version), signature(base));
    assert.notEqual(signature(source), signature(base));
    assert.equal(verificationEquivalentRevision(repo.root, base, version), true, 'the equivalent revisions the prefilter keeps are still decided by the owner');
    assert.equal(verificationEquivalentRevision(repo.root, base, source), false);
  } finally { repo.close(); }
});

test('a later edit after the recorded tests refuses naming tests; bookkeeping-only movement keeps them current (TASK-2646, TASK-2872.02)', async () => {
  const previous = setLogger({ log: () => {}, error: () => {} });
  const repo = openGitRepo();
  try {
    const testFile = 'test/unit/application/integrate/integration-gate-progress-presentation.test.ts';
    repo.commit({ [testFile]: 'export const expected = 1;\n' }, 'add the tracked test');
    await recordGreenTests(repo);
    repo.commit({ [TASK_FILE]: 'status: review\n' }, 'backlog bookkeeping');
    assert.match(requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /2 integration test\(s\) passed/);
    repo.commit({ 'src/a.ts': 'export const a = 3;\n' }, 'new implementation');
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /needs current passing tests/);
    repo.git('revert', '--no-edit', 'HEAD');
    assert.match(requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root), /2 integration test\(s\) passed/);
    const testEdit = repo.commit({ [testFile]: 'export const expected = 2;\n' }, 'change only the tracked test');
    assert.throws(() => requireCurrentIntegrationTests(landingPorts(repo), SLUG, repo.root),
      { message: new RegExp(String.raw`latest recorded run \(passed\) does not cover revision ${testEdit}`) },
      'PX-0077: green evidence from before a test-only edit cannot admit the new revision');
  } finally { setLogger(previous); repo.close(); }
});

// ── durable round-trip through the real operational_history table (SC1) ───────

test('the integration-validation marker persists and reads back through the real SQLite operational_history table', async () => {
  const fixture = await openRepairFixture({ slug: 'task-2625-durable' });
  try {
    const repo = new SqliteOperationalHistoryRepository(fixture.database);
    await repo.append({
      eventType: EVENT,
      eventData: JSON.stringify({ missionId: fixture.slug, sha: fixture.approvedRevision, hooks: ['unit', 'integration-ci'] }),
      createdAt: new Date().toISOString(),
    });
    const entries = await repo.findByTypeForMission!(EVENT, fixture.slug);
    assert.equal(entries.length, 1, 'exactly one marker row for the mission');
    const marker = parseIntegrationValidationMarker(entries[0]);
    assert.equal(marker?.sha, fixture.approvedRevision, 'marker reads back the validating sha');
    assert.deepEqual(marker?.hooks, ['unit', 'integration-ci']);
  } finally {
    await fixture.close();
  }
});
test('runRequiredLocalGates records failure without green validation when the suite fails', async () => {
  const { step, operationalHistory, recorded } = makeStep({
    runPhaseGates: async () => (phaseGateResult({ ok: false as const, skipped: false, failedGate: { key: 'unit' }, error: 'red' })),
  });
  const previous = setLogger({ log: () => {}, error: () => {} });
  try {
    const verdict = await step.runRequiredLocalGates({
      slug: SLUG,
      context: integrationContext({ missionHeadSha: 'validating-sha', baseWorktree: '/fw', area: 'all', branch: `mission/${SLUG}` }),
      missionServices: integrationServices({ operationalHistory }),
      realAgent: null,
      realAgentModel: null,
    });
    assert.equal(verdict, 'failed');
    assert.equal(recorded.filter(marker => !marker.failed).length, 0, 'no green marker recorded on a red suite');
    assert.deepEqual(recorded, [{ missionId: SLUG, sha: 'final', hooks: ['unit'], failed: true }],
      'the failed hook invalidates earlier green evidence');
  } finally { setLogger(previous); }
});
