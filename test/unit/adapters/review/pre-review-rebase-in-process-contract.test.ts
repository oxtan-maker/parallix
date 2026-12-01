import { ReviewPreparationCommandUseCase } from '../../../../src/application/review-preparation-command-use-case.js';
import { makeRecorder, makePorts, runOptions } from "../../../helpers/review-preparation-ports.js";
import { rebound } from '../../../../src/application/rebound-kernel.js';
import { mkdtemp } from '../../../helpers/temp-dir.js';
import { captureRecoveryEvidence } from '../../../../src/application/recovery-evidence.js';
import { rebaseWorkflowFixture } from '../../../helpers/rebase-workflow-fixture.js';
import { sharedConflictHarness } from '../../../helpers/rebase-conflict-fixture.js';
import { fixtureMission, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';
import { agentFamily } from '../../../../src/domain/agents.js';
// Historical regression provenance: TASK-2377.
// Behavior-owned suite (TASK-2622.09): the pre-review rebase runs in-process through the rebase workflow
// port (task-2377-02) and hook/gate failures during it classify correctly. Legacy case names unchanged.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setLogger } from '../../../../src/application/presentation/cli-format.js';
import { runRebaseWorkflow } from '../../../../src/application/rebase-workflow.js';
import { rebaseBeforeReviewRound } from '../../../../src/adapters/review/rebase.js';
import { preReviewRebaseFacts } from '../../../../src/adapters/review/review-loop.js';
import { runReviewLoop } from '../../../../src/application/review-loop/review-loop.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import type { RebaseObservationInput, RebaseWorkflowPort } from '../../../../src/application/ports/rebase-workflow.js';
import { configureRebaseObservation } from '../../../../src/application/ports/rebase-workflow.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';

test('pre-review shared conflicts launch a fresh resolver with database intent (px-0021)', async () => {
  const store = inMemoryTransitionStore(fixtureMission('task-2503', { assignee: agentFamily('codex'),
    brief: { goal: 'Pre-review intent', why: 'Review current code', scope: 'shared source', outOfScope: ['publication rules'] },
    successCriteria: ['Preserve the feature'] }));
  const h = sharedConflictHarness({ missionServices: async () => ({ store }), findMissionDir: () => null });
  const previous = setLogger({ log: (...parts: unknown[]) => h.lines.push(parts.join(' ')) });
  try {
    const result = await rebaseBeforeReviewRound('task-2503', {
      executionContext: missionExecutionContext({ missionId: 'task-2503', missionWorktree: '/worktree' }),
      gitFn: () => ({ status: 0, stdout: '', stderr: '', signal: null }),
      createRebaseWorkflowPortFn: () => h.port, missionIdentityServices: async () => ({ store }),
      isForgejoReviewEnabledFn: () => true, log: () => {}, error: () => {} });
    assert.equal(result.ok, true, h.lines.join('\n'));
    assert.equal(h.agentLaunches.length, 1);
    assert.equal(h.agentLaunches[0].options.sessionPolicy, 'fresh-ephemeral');
    assert.match(String(h.agentLaunches[0].options.prompt), /Pre-review intent/);
  } finally { setLogger(previous); }
});

// ---- task-2377-02 pre-review rebase in-process (consolidated from test/task-2377-02-pre-review-rebase-inprocess.test.ts, TASK-2622.09) ----
describe("02 pre-review rebase in-process", () => {
  /**
   * TASK-2377.02: the pre-review rebase runs in-process through
   * `RebaseWorkflowPort` and reports typed gate / hook evidence.
   *
   * These tests pin the two defects behind the task-2369.13 incident:
   *   1. a push-time verification-gate failure whose output contains `pre-push`
   *      was classified as a Git hook failure by a parent-side regex, and
   *   2. the nested CLI spent the hook-retry budget the parent also read.
   */

  const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
  const REBASE_MODULE = path.join(REPO_ROOT, 'src', 'adapters', 'review', 'rebase.ts');
  const SLUG = 'task-2377.02';
  const BRANCH = `mission/${SLUG}`;
  const WORKTREE = '/tmp/task-2377-02-worktree';
  // `signal` keeps this assignable to both the port's GitCommandResult and the
  // git adapter's GitResult, so one double serves the port and the `gitFn` seam.
  const OK = { status: 0, stdout: '', stderr: '', signal: null };

  /** A push-time gate run whose captured output is full of hook-like words. */
  const GATE_OUTPUT_WITH_PRE_PUSH = [
    'pre-push: running ./scripts/verify-local.sh all',
    '✖ pre-push hook budget check (unit suite)',
    'ℹ fail 1',
    'FAIL: verification gate failed with exit code 1',
  ].join('\n');

  /**
   * Fully mocked `RebaseWorkflowPort`; the real `runRebaseWorkflow` drives it, so
   * these tests exercise the in-process path with no git, Forgejo, or agent access.
   */
  function stubPort(overrides: Partial<RebaseWorkflowPort> = {}): RebaseWorkflowPort {
    return rebaseWorkflowFixture({
      git: () => OK,
      detectRebaseState: () => ({ inProgress: false, unmergedFiles: [] }),
      getCurrentBranch: () => BRANCH,

      cwd: () => WORKTREE,
      resolveExecutionContext: slug => ({ ok: true, context: { missionId: slug, missionWorktree: WORKTREE,
        missionBranch: BRANCH, baseWorktree: '/tmp', baseBranch: 'main' } }),
      inferSlug: (explicitSlug?: string) => explicitSlug ?? SLUG,
      findMissionDir: () => `${WORKTREE}/missions/${SLUG}`,
      findMissionArea: () => 'lib',
      conventionalWorktreePath: () => WORKTREE,
      missionBranchName: () => BRANCH,
      missionConflictPathPrefix: () => `missions/${SLUG}/`,

      startAgent: async () => ({ agent: 'test-agent', result: { status: 0 } }),
      selectAgent: () => 'test-agent',
      workflowLauncherStatus: (_agent: string) => ({ supported: true, agent: 'test-agent' }),
      applyAgentFallback: async () => 'test-agent',

      createPr: () => ({ ok: true as const }),
      readToken: () => 'token',
      resolveForgejoUser: (user: string | null) => user ?? 'tester',
      fetchReviewBranch: () => OK,

      resolveTaskFile: () => ({ ok: true as const, taskFile: `${WORKTREE}/backlog/tasks/${SLUG}.md`, task: {} }),
      getTaskImplementer: () => 'tester',
      transitionTask: async () => undefined,

      resolveReviewIdentity: () => ({ forgejoUser: 'tester' }),
      readReviewState: async () => ({ metadata: {} }),
      writeReviewState: async () => ({ outcome: 'committed' as const }),
      persistReviewState: async () => ({ outcome: 'committed' as const }),

      isForgejoReviewEnabled: () => true,

      formatVerificationCommand: (area: string) => `./scripts/verify-local.sh ${area}`,

      resolveConflictsForMission: () => ({ ok: true as const, conflictFiles: [], missionSpecificFiles: [], sharedFiles: [] }),

      missionServices: null,
      exit: () => {},
      ...overrides,
    });
  }

  /** Options that keep `rebaseBeforeReviewRound` off the real filesystem. */
  function preReviewOptions(port: RebaseWorkflowPort, extra: Record<string, unknown> = {}) {
    return {
      executionContext: missionExecutionContext({ missionId: SLUG, missionWorktree: WORKTREE }),
      isForgejoReviewEnabledFn: () => true,
      gitFn: () => OK,
      createRebaseWorkflowPortFn: () => port,
      log: () => {},
      error: () => {},
      ...extra,
    };
  }

  test('pre-review rebase refuses to push a drifted repair candidate (TASK-2878)', async () => {
    let candidate = 'repaired';
    let pushes = 0;
    const port = stubPort({
      readToken: () => { candidate = 'unrelated'; return 'token'; },
      createPr: () => { pushes += 1; return { ok: true }; },
    });
    const result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(port, {
      checkHandoffCandidate: () => candidate === 'repaired' ? null : 'checkout moved during rebase',
    }));
    assert.equal(result.ok, false);
    assert.equal(pushes, 0);
    assert.match(result.failure?.kind === 'other' ? result.failure.output : '', /checkout moved during rebase/);
  });

  test('pre-review rebase module spawns no CLI subprocess', () => {
    const source = fs.readFileSync(REBASE_MODULE, 'utf8');
    assert.equal(/spawnSync/.test(source), false, 'rebase.ts must not use spawnSync');
    assert.equal(/child_process/.test(source), false, 'rebase.ts must not import child_process');
    assert.equal(/'rebase',\s*slug/.test(source), false, 'rebase.ts must not construct px rebase argv');
  });

  test('pre-review rebase drives the rebase workflow port in-process exactly once', async () => {
    let portsCreated = 0;
    let workflowRuns = 0;
    let workflowArgs: string[] = [];

    const result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(stubPort(), {
      createRebaseWorkflowPortFn: () => { portsCreated += 1; return stubPort(); },
      runRebaseWorkflowFn: async (args: string[], port: RebaseWorkflowPort) => {
        workflowRuns += 1;
        workflowArgs = args;
        port.exit(0);
      },
    }));

    assert.deepEqual(result, { ok: true, sharedFileConflicts: false, hookFailure: false });
    assert.equal(portsCreated, 1, 'exactly one rebase workflow port per pre-review rebase');
    assert.equal(workflowRuns, 1, 'exactly one in-process workflow run per pre-review rebase');
    assert.deepEqual(workflowArgs, [SLUG, '--push'], 'the workflow runs the mission with --push');
  });

  test('detached paused rebase continues from authoritative metadata (px-0042.02 F1)', async () => {
    let inProgress = true;
    const calls: string[][] = [];
    const port = stubPort({
      resolveExecutionContext: () => ({ ok: true, context: {
        missionId: SLUG, missionWorktree: WORKTREE, missionBranch: BRANCH,
        baseWorktree: '/tmp/base', baseBranch: 'main',
      } }),
      detectRebaseState: () => ({ inProgress, branch: BRANCH, unmergedFiles: [] }),
      getCurrentBranch: () => inProgress ? '' : BRANCH,
      git: args => {
        calls.push(args);
        if (args.includes('rebase') && args.includes('--continue')) { inProgress = false; }
        return args.includes('rev-parse') ? { ...OK, stdout: 'abc123' } : OK;
      },
    });

    await runRebaseWorkflow([SLUG], port);

    assert.ok(calls.some(args => args.includes('rebase') && args.includes('--continue')),
      'the recorded rebase resumes instead of failing the ordinary branch checkout gate');
  });

  test('provider-disabled pre-review retains typed inapplicability (PX-0055.03)', async () => {
    const observations: RebaseObservationInput[] = [];
    const port = stubPort({ newRebaseObservationId: () => 'pre-review-skip',
      observeRebase: async observation => { observations.push(observation); } });
    configureRebaseObservation({ observeRebase: port.observeRebase!,
      newRebaseObservationId: port.newRebaseObservationId!, rebaseObservationStage: 'direct-rebase' });
    const result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(port, {
      isForgejoReviewEnabledFn: () => false,
    })).finally(() => configureRebaseObservation(null));
    assert.equal(result.ok, true);
    assert.deepEqual(observations.map(({ stage, outcome, inapplicability }) => ({ stage, outcome, inapplicability })), [
      { stage: 'pre-review-rebase', outcome: 'inapplicable', inapplicability: 'review-provider-disabled' },
    ]);
  });

  test('provider-disabled diagnostic failure does not abort review submission (PX-0055.03)', async () => {
    let contextResolutions = 0;
    const errors: string[] = [];
    const port = stubPort({
      resolveExecutionContext: slug => {
        contextResolutions++;
        return { ok: true, context: missionExecutionContext({ missionId: slug, missionWorktree: WORKTREE }) };
      },
      newRebaseObservationId: () => 'pre-review-skip',
      observeRebase: async () => { throw new Error('history unavailable'); },
    });
    configureRebaseObservation({ observeRebase: port.observeRebase!,
      newRebaseObservationId: port.newRebaseObservationId!, rebaseObservationStage: 'direct-rebase' });
    const result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(port, {
      error: (message: string) => { errors.push(message); },
      isForgejoReviewEnabledFn: () => false,
    })).finally(() => configureRebaseObservation(null));
    assert.equal(result.ok, true);
    assert.equal(contextResolutions, 0, 'disabled review does not resolve a rebase target it will not use');
    assert.match(errors.join('\n'), /Could not retain pre-review rebase inapplicability.*Continuing review submission/);
  });

  test('completed rebase ancestry refusal reaches fresh repair without old gate attribution (TASK-2796)', async (t) => {
    const root = mkdtemp('rebase-diagnostic-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const old = captureRecoveryEvidence({ command: 'npm test -- old-unit', cwd: root, capturedRevision: 'old-head', signal: null, missionId: SLUG, exitCode: 1, stdout: 'historical authorship failure', stderr: '', diagnostic: 'old unit failure' });
    assert.equal(old.ok, true);
    const previousLogger = setLogger({ log: () => {} });
    let result;
    try {
      result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(stubPort({
        git: args => args.includes('--is-ancestor')
          ? { ...OK, status: 1 }
          : args.includes('rev-parse') ? { ...OK, stdout: 'current-head' } : OK,
      })));
    } finally { setLogger(previousLogger); }
    assert.equal(result.ok, false);
    const facts = preReviewRebaseFacts(result);
    assert.equal(facts.ok, false);
    if (facts.ok) { return; }
    assert.match(facts.diagnostic ?? '', /local base branch is not an ancestor/);
    assert.match(facts.diagnostic ?? '', /Mission HEAD: current-head/);
    const recorder = makeRecorder();
    const ports = makePorts(recorder, { rebase: { rebaseBeforeReviewRound: async () => result! } });
    const reviewPreparation = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
    assert.ok(reviewPreparation.recoveryFailure);
    const prompts: string[] = [];
    await rebound(reviewPreparation.recoveryFailure, {
      slug: SLUG, worktree: root, implementer: 'codex', maxAttempts: 1,
      startAgent: async (_step, options) => {
        prompts.push(typeof options.prompt === 'function' ? options.prompt('codex') : String(options.prompt));
        return { agent: 'codex', result: { status: 0 } };
      },
      verify: () => ({ ok: true }), log: () => {}, error: () => {},
    });
    assert.equal(prompts.length, 1);
    const prompt = prompts[0];
    assert.match(prompt, /local base branch is not an ancestor/);
    assert.match(prompt, /Retained evidence for this failure/);
    assert.match(prompt, /Historical related context/);
    assert.doesNotMatch(prompt, /act on these/);
  });

  test('non-conflict rebase failure preserves current Git output (TASK-2796)', async () => {
    const previousLogger = setLogger({ log: () => {} });
    try {
      const result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(stubPort({
        git: args => args.includes('rebase')
          ? { ...OK, status: 1, stderr: 'fatal: invalid upstream latest-local-base' } : OK,
      })));
      assert.equal(result.ok, false);
      assert.equal(result.failure?.kind, 'other');
      assert.equal(result.failure?.kind === 'other' && result.failure.output, 'fatal: invalid upstream latest-local-base');
    } finally { setLogger(previousLogger); }
  });

  test('push-time gate failure whose output contains pre-push classifies as a gate failure', async () => {
    const port = stubPort({ createPr: () => ({ ok: false as const, error: GATE_OUTPUT_WITH_PRE_PUSH, gateFailure: { area: 'lib', command: './scripts/verify-local.sh lib', exitCode: 1, stdout: '', stderr: GATE_OUTPUT_WITH_PRE_PUSH } }) });
    const previousLogger = setLogger({ log: () => {} });
    let result;
    try {
      result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(port, {
        runRebaseWorkflowFn: runRebaseWorkflow,
      }));
    } finally {
      setLogger(previousLogger);
    }

    assert.equal(result.ok, false);
    assert.equal(result.hookFailure, false, 'gate output containing "pre-push" is never a hook failure');
    assert.equal(result.failure?.kind, 'gate');
    assert.equal(result.failure?.operation, 'push');
    const gate = result.failure?.kind === 'gate' ? result.failure.gate : null;
    assert.ok(gate, 'gate evidence is present');
    assert.equal(gate!.area, 'lib');
    assert.equal(gate!.command, './scripts/verify-local.sh lib');
    assert.equal(typeof gate!.exitCode, 'number');
    assert.notEqual(gate!.exitCode, 0);
    assert.match(gate!.stderr, /pre-push/, 'the raw gate output is preserved for the fix prompt');
  });

  test('genuine hook failure during the pre-review rebase reports hook identity and output', async () => {
    const hookOutput = 'error: failed to push some refs\npre-commit hook rejected the commit: lint error';
    const port = stubPort({
      git: (args: string[]) => (args.includes('rebase') && !args.includes('--show-current')
        ? { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, status: 1, stdout: '', stderr: hookOutput }
        : OK),
    });
    const previousLogger = setLogger({ log: () => {} });
    let result;
    try {
      result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(port, {
        runRebaseWorkflowFn: runRebaseWorkflow,
      }));
    } finally {
      setLogger(previousLogger);
    }

    assert.equal(result.ok, false);
    assert.equal(result.hookFailure, true);
    assert.equal(result.failure?.kind, 'hook');
    const hook = result.failure?.kind === 'hook' ? result.failure.hook : null;
    assert.equal(hook!.hook, 'pre-commit', 'hook identity comes from the failing git operation');
    assert.match(hook!.output, /pre-commit hook rejected the commit/);
    assert.equal(result.hookOutput, hook!.output, 'raw hook output stays available to prompt builders');
  });

  test('a pre-review rebase hook failure requests the hook bounce at most once (TASK-2728)', async () => {
    const hookOutput = 'pre-commit hook rejected the commit: lint error';
    const continueCalls: string[][] = [];
    let launches = 0;
    const port = stubPort({
      startAgent: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      git: (args: string[]) => {
        if (args.includes('--continue')) { continueCalls.push(args); }
        return args.includes('rebase') && !args.includes('--show-current')
          ? { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, status: 1, stdout: '', stderr: hookOutput }
          : OK;
      },
    });
    const previousLogger = setLogger({ log: () => {} });
    let result;
    try {
      result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(port, {
        runRebaseWorkflowFn: runRebaseWorkflow,
      }));
    } finally {
      setLogger(previousLogger);
    }

    const bounceRequests = result.failure?.kind === 'hook' ? result.failure.bounceRequests : -1;
    assert.equal(bounceRequests, 1, 'the in-process workflow requests the bounce exactly once');
    assert.deepEqual(continueCalls, [], 'no in-child retry: the caller owns the hook-retry budget');
    assert.equal(launches, 0, 'hook interception starts neither hook nor completion repair agents');
  });

  test('genuine pre-commit failure on the pre-review safety commit reports hook evidence', async () => {
    const result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(stubPort(), {
      gitFn: (args: string[]) => {
        if (args.includes('status')) { return { signal: null,  status: 0, stdout: ` M missions/${SLUG}/MISSION.md\0`, stderr: '' }; }
        if (args.includes('commit')) { return { failureReason: { version: 1, code: 'git-hook-failed', source: 'git', context: { hook: 'pre-commit' } }, signal: null,  status: 1, stdout: '', stderr: 'pre-commit hook failed: lint error' }; }
        return OK;
      },
    }));

    assert.equal(result.ok, false);
    assert.equal(result.hookFailure, true);
    assert.equal(result.failure?.kind, 'hook');
    assert.equal(result.failure?.operation, 'commit');
    const hook = result.failure?.kind === 'hook' ? result.failure.hook : null;
    assert.equal(hook!.hook, 'pre-commit');
    assert.match(hook!.output, /pre-commit hook failed/);
  });

  test('review loop rebounces a pre-review rebase gate failure as a gate failure, not a hook bounce', async () => {
    const gateOutput = GATE_OUTPUT_WITH_PRE_PUSH;
    // The mechanism maps the typed rebase result onto gate facts, never hook facts.
    const facts = preReviewRebaseFacts({
      ok: false,
      sharedFileConflicts: false,
      hookFailure: false,
      failure: {
        kind: 'gate' as const,
        operation: 'push' as const,
        gate: { area: 'lib', command: './scripts/verify-local.sh lib', exitCode: 1, stdout: gateOutput, stderr: gateOutput },
      },
    });
    assert.ok(facts.ok === false && facts.gate && !facts.hook, 'a push-time gate failure is reported as gate facts only');

    const fake = fakeReviewLoopPorts({
      slug: SLUG,
      worktree: WORKTREE,
      routing: { eligibleFamilies: () => ['codex', 'claude'] },
      provider: {},
      preReview: { rebase: async () => facts },
    });
    await runReviewLoop({ slug: SLUG, implementer: 'codex', reviewer: 'claude', actionLimit: 40, skipReviewPreparation: true }, fake.ports);
    const logs = [...fake.logs, ...fake.errors];
    const repairs = fake.launches.filter(launch => launch.role === 'implementer');

    assert.ok(repairs.length >= 1, 'a pre-review rebase gate failure must use the rebound path');
    assert.match(String(repairs[0].recovery?.prompt('codex')), /PRE-REVIEW GATE FAILURE/);
    assert.equal(fake.launches.filter(launch => launch.role === 'reviewer').length, 0, 'no reviewer launches after a failed pre-review rebase');
    assert.deepEqual(fake.exits, [1], 'the loop exits on the gate failure');
    assert.ok(
      logs.some(line => line.includes('Pre-review rebase gate failed for area "lib"')),
      `expected a gate-classified diagnostic, got: ${logs.join(' | ')}`,
    );
    assert.ok(
      logs.every(line => !line.includes('Git hook failure')),
      `a gate failure must never be reported as a hook failure, got: ${logs.join(' | ')}`,
    );
  });

  // F8 (task-2476 round 1): the shared-file rebase repair instruction must reach
  // the operator. It is emitted at WARN so the `px active` operator-critical
  // filter keeps it; emitting it at INFO (as before) would drop it and no test
  // would fail. This test drives the real conflict branch and pins the WARN tag.
  test('shared-file rebase conflict emits the repair instruction at WARN level', async () => {
    const logs: string[] = [];
    // Initial rebase onto `<branch>` lands on a shared-file conflict; the rest of
    // the git surface resolves cleanly so the workflow launches the conflict
    // agent and returns, letting the wrapper flag the shared-file conflict.
    // The workflow drives `port.git`; auto-commit uses the gitFn option, so keep
    // that clean and only make the workflow's rebase land on a shared conflict.
    const git = (args: string[]) => {
      if (args.includes('--show-current')) { return { signal: null,  status: 0, stdout: '', stderr: '' }; }
      if (args.includes('rebase') && args.includes('--continue')) { return OK; }
      if (args.includes('rebase')) {
        return { failureReason: { version: 1, code: 'git-conflict', source: 'git' as const }, signal: null, status: 1, stdout: 'Merge conflict in src/shared/common.ts', stderr: '' };
      }
      if (args.includes('merge-base')) { return { signal: null,  status: 0, stdout: '', stderr: '' }; }
      return OK;
    };
    // A conflict-agent that fails makes the workflow exit non-zero, which is the
    // path the wrapper flags as a shared-file conflict and emits the repair line.
    const startAgent = async (step: string) => (step === 'conflict-resolution'
      ? { agent: 'tester', result: { status: 1 } }
      : { agent: 'tester', result: { status: 0 } });

    const result = await rebaseBeforeReviewRound(SLUG, preReviewOptions(stubPort({
      git: git,
      startAgent: startAgent,
      resolveConflictsForMission: () => ({ ok: true as const, conflictFiles: [], missionSpecificFiles: [], sharedFiles: ['src/shared/common.ts'] }),
    }), {
      log: (line: string) => logs.push(line),
      error: (line: string) => logs.push(line),
    }));

    assert.equal(result.ok, false);
    assert.equal(result.sharedFileConflicts, true);
    const repair = logs.find(line => /Resolve the conflicts in the worktree/.test(line));
    assert.ok(repair, `expected a repair instruction in operator logs: ${logs.join(' | ')}`);
    // The operator-critical filter only keeps WARN/FAIL lines; an INFO-tagged
    // repair instruction would silently vanish. Pin the level so a revert fails.
    assert.match(repair!, /^\[WARN\]/, `repair instruction must be WARN-tagged, got: ${repair}`);
  });
});
