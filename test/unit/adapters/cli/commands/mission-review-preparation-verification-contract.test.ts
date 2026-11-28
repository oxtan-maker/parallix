import { agentFamily } from '../../../../../src/domain/agents.js';
import { fixtureMission } from '../../../../fixtures/mission-builders.js';
import { missionId } from '../../../../../src/domain/mission.js';
import { missionVersion as fixtureVersion } from '../../../../../src/application/domain-ports.js';
import { resolveConfiguration } from '../../../../../src/composition/config.js';
const environment: NodeJS.ProcessEnv = { ...process.env };
// Mission handoff verification contract: verifyReviewPreparation and performReviewPreparation failure paths.
//
// Behavior-owned suite (TASK-2622.07). Legacy case names are unchanged; provenance TASK-1039
// (was test/task-1039-handoff.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mockModule, installModuleMocks } from '../../../../lib/module-mock.js';
import { stubMissionServices, stubRecordedMissionServices } from '../../../../helpers/stub-mission-services.js';
import { missionExecutionContext } from '../../../../fixtures/mission-execution-context.js';
const verifyReviewPreparationModule = mockModule<typeof import('../../../../../src/adapters/cli/commands/review-preparation.js')>('../../../../../src/adapters/cli/commands/review-preparation.js', import.meta.url);
const git = mockModule<typeof import('../../../../../src/adapters/git/git.js')>('../../../../../src/adapters/git/git.js', import.meta.url);
const missionUtils = mockModule<typeof import('../../../../../src/adapters/filesystem/mission-utils.js')>('../../../../../src/adapters/filesystem/mission-utils.js', import.meta.url);
const backlog = mockModule<typeof import('../../../../../src/adapters/backlog/backlog.js')>('../../../../../src/adapters/backlog/backlog.js', import.meta.url);
const forgejo = mockModule<typeof import('../../../../../src/adapters/forgejo/forgejo.js')>('../../../../../src/adapters/forgejo/forgejo.js', import.meta.url);
const gatekeeper = mockModule<typeof import('../../../../../src/adapters/verification/gatekeeper.js')>('../../../../../src/adapters/verification/gatekeeper.js', import.meta.url);
const verification = mockModule<typeof import('../../../../../src/adapters/verification/verification.js')>('../../../../../src/adapters/verification/verification.js', import.meta.url);
const agents = mockModule<typeof import('../../../../../src/adapters/agents/agents.js')>('../../../../../src/adapters/agents/agents.js', import.meta.url);
const netEngineering = mockModule<typeof import('../../../../../src/adapters/git/net-engineering-lines.js')>('../../../../../src/adapters/git/net-engineering-lines.js', import.meta.url);
await installModuleMocks();
const { mock } = test;
const { verifyReviewPreparation, performReviewPreparation } = verifyReviewPreparationModule;

const TEST_SLUG = "task-review-preparation-test";
const WORKTREE = path.join(os.tmpdir(), `review-preparation-test-worktree-${process.pid}`);

function setupMocks() {
  mock.method(missionUtils, 'findMissionDir', () => path.join(WORKTREE, 'docs/missions/2026', TEST_SLUG));
  mock.method(missionUtils, 'findMissionArea', () => 'docs');
  mock.method(missionUtils, 'findCheckpoints', () => [path.join(WORKTREE, 'docs/missions/2026', TEST_SLUG, 'CP-1.md')]);
  mock.method(git, 'getCurrentBranch', () => 'mission/' + TEST_SLUG);
  mock.method(git, 'getWorktreeStatus', () => []);
  mock.method(git, 'run', () => ({ signal: null, stdout: '', stderr: '',  status: 0 }));
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => ({ signal: null, stderr: '',  status: 0, stdout: args.includes('rev-parse') ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' : '' }));
  mock.method(backlog, 'resolveTaskFile', () => ({ ok: true as const, taskFile: '/tmp/task.md' }));
  mock.method(backlog, 'getTaskImplementer', () => 'claude');
  // Keep agent selection and branch probing in-memory: the real paths spawn
  // the shimmed git CLI (several subprocesses per handoff run).
  mock.method(missionUtils, 'getPrimaryBranch', () => 'main');
  mock.method(agents, 'eligibleAgentsForStep', () => ['codex', 'claude', 'gemini', 'custom']);
  mock.method(agents, 'selectAgent', (_step: Parameters<(typeof agents)["selectAgent"]>[0], options: Parameters<(typeof agents)["selectAgent"]>[1] = {}) => {
    const excluded = options.exclude instanceof Set ? options.exclude : new Set();
    return ['codex', 'claude', 'gemini'].find((candidate) => !excluded.has(candidate)) ?? 'codex';
  });
  // NEL capture diffs the real repository when left to the real runner.
  mock.method(netEngineering, 'computeNELRecord', () => ({ nel: 0, bucket: { label: 'Small' } }));
  mock.method(verification, 'createVerificationProofIdentity', () => 'test-proof-identity');
  mock.method(backlog, 'transitionTask', () => true);
  mock.method(forgejo, 'readToken', () => 'token');
  mock.method(forgejo, 'createPr', () => ({ ok: true as const }));
  mock.method(forgejo, 'resolveTrackingBranchSha', () => ({ ok: true as const, sha: 'fake-sha' }));
  mock.method(gatekeeper, 'runGatekeeper', () => ({ ok: true as const }));

  const missionDir = path.join(WORKTREE, 'docs/missions/2026', TEST_SLUG);
  fs.mkdirSync(missionDir, { recursive: true });
  // visualBoard's Ways of Working use Forgejo review (the code default is off
  // for config-less distribution repos), so the worktree declares it.
  fs.writeFileSync(path.join(WORKTREE, 'workflow.config.json'), JSON.stringify({
    adapters: { review: { provider: 'forgejo', baseUrl: 'http://localhost:3300', remote: 'review', repo: 'magnus/visualboard' } },
  }));
  fs.writeFileSync(path.join(missionDir, 'MISSION.md'), 'mission');
  fs.writeFileSync(path.join(missionDir, 'CP-1.md'), "## Goal Check\n\n| Criterion | Evidence | Status |\n|---|---|---|\n| review preparation coverage | docs/missions/2026/task-review-preparation-test/MISSION.md:1 | PASS |");
}

const mockRebase = async () => ({ ok: true as const, sharedFileConflicts: false });

function recordedMissionServices({
  criteria = ["review preparation coverage"],
  completed = criteria.map((_, index) => index),
  assignee = 'claude',
  goalCheck = [{ criterion: "review preparation coverage", evidence: '`npm run typecheck`' }],
}: {
  criteria?: string[];
  assignee?: string | null;
  completed?: number[];
  goalCheck?: { criterion: string; evidence: string }[];
} = {}) {
  return stubMissionServices({
    store: {
      async load() {
        return {
          kind: 'found' as const,
          mission: fixtureMission(TEST_SLUG, { assignee: assignee ? agentFamily(assignee) : null,
            status: 'review', review: null,
            checkpoints: [{ missionId: missionId(TEST_SLUG), name: 'CP-1', goalCheck, nextActionText: 'review' }],
            brief: { goal: 'g', why: 'w', scope: 's', outOfScope: [] },
            successCriteria: criteria, completedSuccessCriteria: completed, declaredGates: ['true'],
          }),
          version: fixtureVersion(1),
        };
      },
    },
  });
}

function cleanup() {
  fs.rmSync(WORKTREE, { recursive: true, force: true });
  mock.reset();
}

test("verifyReviewPreparation fails when not on mission branch", (t) => {
  setupMocks();
  mock.method(git, 'getCurrentBranch', () => 'main');
  const result = verifyReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }) });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Not on mission branch/);
  cleanup();
});

test("performReviewPreparation handles gatekeeper pushback", async (t) => {
  setupMocks();
  let gkCallCount = 0;
  const mockGK = () => {
    gkCallCount++;
    if (gkCallCount === 1) {
      return { ok: false as const, posted: true, missing: ['A'] };
    }
    return { ok: true as const, missing: [] };
  };
  // Mock the launch port so the kernel's verify re-runs the handoff
  const mockStartAgent = async () => ({ agent: 'custom', result: { status: 0 } });
  const unexpectedVerification = () => {
    throw new Error('skipGate must survive the remediation retry');
  };
  const result = await performReviewPreparation(TEST_SLUG, {
    executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }),
    skipGate: true,
    rebaseFn: mockRebase,
    startAgentFn: mockStartAgent,
    runGatekeeperFn: mockGK,
    runVerificationGateFn: unexpectedVerification,
    missionServicesFn: stubRecordedMissionServices(),
  });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.gatekeeperPushedBack, false);
  cleanup();
});

test("performReviewPreparation handles gatekeeper block", async (t) => {
  setupMocks();
  mock.method(gatekeeper, 'runGatekeeper', () => ({ ok: false as const, posted: false, skipped: false, missing: ['A'] }));
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), skipGate: true, error: () => {}, rebaseFn: mockRebase, missionServicesFn: stubRecordedMissionServices() });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Gatekeeper detected missing artifacts/);
  cleanup();
});

test("performReviewPreparation fails when forgejoUser is missing", async (t) => {
  setupMocks();
  mock.method(backlog, 'getTaskImplementer', () => null);
  const originalEnv = environment.FORGEJO_USER;
  delete environment.FORGEJO_USER;
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), skipGate: true, error: () => {}, rebaseFn: mockRebase, missionServicesFn: recordedMissionServices({ assignee: null }) });
  assert.strictEqual(result.ok, false);
  assert.match(result.error ?? '', /no database-assigned implementer/);
  environment.FORGEJO_USER = originalEnv;
  cleanup();
});

test('review preparation skips the absent repository verifier and still runs declared gates (PX-0081)', async t => {
  t.after(cleanup);
  setupMocks();
  const log: string[] = [];
  const run = mock.method(git, 'runToExit', async (..._args: Parameters<typeof git.runToExit>) =>
    ({ signal: null, stdout: '', stderr: '', status: 0 }));
  const result = await performReviewPreparation(TEST_SLUG, {
    executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }),
    rebaseFn: mockRebase,
    missionServicesFn: recordedMissionServices(),
    log: line => log.push(line),
  });
  assert.equal(result.ok, true, result.error ?? 'review preparation must succeed without a repository verifier');
  assert.ok(log.some(line => line.includes('No repository verification gate configured')));
  assert.ok(run.mock.calls.some(({ arguments: [, args] }) => args?.includes('true')));
});

test("performReviewPreparation fails when final verification gate fails", async (t) => {
  setupMocks();
  // Configure a gate so it actually runs; the default is no validation.
  fs.writeFileSync(
    path.join(WORKTREE, 'workflow.config.json'),
    JSON.stringify({ adapters: { verification: { command: 'npm test' } } })
  );
  mock.method(git, 'run', () => ({ signal: null, stdout: '', stderr: '',  status: 1 }));
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), error: () => {}, rebaseFn: mockRebase, missionServicesFn: stubRecordedMissionServices(), recoverGateFailure: false });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Final verification gate failed/);
  cleanup();
});

test("performReviewPreparation fails when PR creation fails", async (t) => {
  setupMocks();
  mock.method(forgejo, 'createPr', () => ({ ok: false as const, error: 'API Error' }));
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), skipGate: true, error: () => {}, rebaseFn: mockRebase, missionServicesFn: stubRecordedMissionServices() });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Forgejo PR creation\/update failed/);
  cleanup();
});

test("performReviewPreparation fails when Backlog transition fails (assignee)", async (t) => {
  setupMocks();
  mock.method(backlog, 'transitionTask', () => false);
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), skipGate: true, error: () => {}, rebaseFn: mockRebase, missionServicesFn: stubRecordedMissionServices() });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Could not transition task task-review-preparation-test to review/);
  cleanup();
});

test("performReviewPreparation fails when Backlog transition fails (status)", async (t) => {
  setupMocks();
  mock.method(backlog, 'transitionTask', () => false);
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), skipGate: true, error: () => {}, rebaseFn: mockRebase, missionServicesFn: stubRecordedMissionServices() });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Could not transition task task-review-preparation-test to review/);
  cleanup();
});

test("performReviewPreparation fails when git add fails", async (t) => {
  setupMocks();
  // transitionTask now handles git add/commit, so we mock it to fail
  mock.method(backlog, 'transitionTask', () => false);
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), skipGate: true, error: () => {}, rebaseFn: mockRebase, missionServicesFn: stubRecordedMissionServices() });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Could not transition task task-review-preparation-test to review/);
  cleanup();
});

test("performReviewPreparation fails when git push fails", async (t) => {
  setupMocks();
  mock.method(git, 'git', (args: Parameters<(typeof git)["git"]>[0]) => args.includes('push') ? { status: 1, stderr: 'fatal: Unable to create .git/index.lock: No space left on device' } : { status: 0, stdout: args.includes('rev-parse') ? 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' : '' });
  mock.method(forgejo, 'authenticatedReviewUrl', () => 'url');
  const result = await performReviewPreparation(TEST_SLUG, { executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }), skipGate: true, error: () => {}, rebaseFn: mockRebase, missionServicesFn: stubRecordedMissionServices() });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Failed to push Backlog transition/);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Unable to create .git\/index\.lock: No space left on device/);
  cleanup();
});

test("performReviewPreparation accepts completed criteria whose rows name each criterion identity (TASK-2631)", async () => {
  setupMocks();
  const result = await performReviewPreparation(TEST_SLUG, {
    executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }),
    skipGate: true,
    error: () => {},
    rebaseFn: mockRebase,
    missionServicesFn: recordedMissionServices({
      criteria: ['the long stored criterion', 'another stored criterion'],
      goalCheck: [
        { criterion: 'the long stored criterion', evidence: '`npm run typecheck`' },
        { criterion: 'another stored criterion', evidence: '`npm test -- test/unit/adapters/cli/commands/mission-review-preparation-verification-contract.test.ts`' },
      ],
    }),
  });
  assert.strictEqual(result.ok, true);
  cleanup();
});

test("performReviewPreparation rejects incomplete success criteria before review preparation (TASK-2631)", async () => {
  setupMocks();
  const result = await performReviewPreparation(TEST_SLUG, {
    executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }),
    skipGate: true,
    error: () => {},
    rebaseFn: mockRebase,
    missionServicesFn: recordedMissionServices({ criteria: ['first', 'second'], completed: [0] }),
  });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /Success criteria 2 are incomplete/);
  cleanup();
});

test("performReviewPreparation rejects completed criteria lacking one evidence row each (TASK-2631)", async () => {
  setupMocks();
  const result = await performReviewPreparation(TEST_SLUG, {
    executionContext: missionExecutionContext({ missionId: TEST_SLUG, missionWorktree: WORKTREE }),
    skipGate: true,
    error: () => {},
    rebaseFn: mockRebase,
    missionServicesFn: recordedMissionServices({
      criteria: ['first', 'second'],
      goalCheck: [{ criterion: 'only one row', evidence: '`npm run typecheck`' }],
    }),
  });
  assert.strictEqual(result.ok, false);
  assert.ok(result.error !== undefined);
  assert.match(result.error, /2 completed criteria require 2 Goal Check row/);
  cleanup();
});
