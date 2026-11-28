import "./review-preparation-reviewer-selection.cases.js";
import { fixtureMission, inMemoryTransitionStore } from '../../fixtures/mission-builders.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';
import { missionId } from '../../../src/domain/mission.js';
import { missionVersion, type MissionStore } from '../../../src/application/domain-ports.js';
import { stubMissionServices } from '../../helpers/stub-mission-services.js';
import { phaseGateResult } from '../../helpers/phase-gate-result.js';
/**
 * Hermetic mocked-port tests for the re-homed handoff workflow (TASK-2332.09).
 *
 * Every collaborator is a plain in-memory stub supplied through
 * `HandoffWorkflowPorts`. No test here touches Forgejo, an agent CLI, a real
 * git repository, or a recursive workflow command.
 */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { agentFamily } from '../../../src/domain/agents.js';
import { ReviewPreparationCommandUseCase } from '../../../src/application/review-preparation-command-use-case.js';
import {
  SLUG, ROOT, BRANCH, MISSION_DIR, RECORDED_MISSION_LOAD, LEGACY_MISSION_LOAD,
  makeRecorder, makePorts, runOptions, reviewPreparationTransitionValue,
} from "../../helpers/review-preparation-ports.js";
import { classifyError } from '../../../src/application/failure-classification.js';
import type { ReviewPreparationWorkflowPorts } from '../../../src/application/ports/review-preparation-workflow.js';

// --- SC5a: successful handoff over mocked ports ---

test("review preparation use case completes the full workflow over mocked ports", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder);
  const recordGateCommand = ports.process.run;
  ports.process.run = async (...args) => {
    assert.ok(recorder.log.some(line => line.includes(`Running mission-declared gates for ${SLUG}.`)),
      'mission gate context is visible before its command executes');
    return recordGateCommand(...args);
  };
  const useCase = new ReviewPreparationCommandUseCase(ports);
  const result = await useCase.performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(result.gatekeeperPushedBack, false);
  assert.deepEqual(recorder.transitions, ['review'], 'backlog task transitions to review');
  assert.deepEqual(recorder.spawned, ['npm run typecheck'], 'declared MISSION.md gate ran once');
  assert.ok(recorder.log.some(line => line.includes('Repository verification passed')), 'verification outcome is reported');
});

test("review preparation use case advances after pre-review rebase accepts non-mission files", async () => {
  const recorder = makeRecorder();
  let rebaseCalls = 0;
  const ports = makePorts(recorder, {
    rebase: {
      rebaseBeforeReviewRound: async () => {
        rebaseCalls += 1;
        return { ok: true as const, sharedFileConflicts: false, hookFailure: false };
      },
    },
  });

  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(rebaseCalls, 1);
  assert.deepEqual(recorder.transitions, ['review']);
  assert.equal(recorder.errors.some(line => line.includes("Rebase failed before review preparation")), false);
});

test("recorded contract and evidence complete review preparation without a metadata directory", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder);
  ports.missionUtils.findMissionDir = () => null;
  ports.missionUtils.findCheckpoints = () => { throw new Error('must read recorded evidence'); };
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.deepEqual(recorder.transitions, ['review']);
  assert.deepEqual(recorder.spawned, ['npm run typecheck']);
});

test("file-free review preparation fails closed without a recorded Mission", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder);
  ports.missionUtils.findMissionDir = () => null;
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    missionServicesFn: async () => ({ store: { load: async () => ({ kind: 'missing' as const }) } }),
  }));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /holds no Mission/);
  assert.deepEqual(recorder.transitions, []);
  assert.deepEqual(recorder.spawned, []);
});

// A non-zero pre-handoff gate blocks the active -> review transition.
test("review preparation use case blocks the transition when a pre-review preparation gate fails", async () => {
  const recorder = makeRecorder();
  let ran = 0;
  const ports = makePorts(recorder, {
    repositoryGates: {
      loadPhaseGates: () => [{ key: 'smoke', command: 'false', order: 0 }],
      runPhaseGates: async (phase, opts) => {
        ran++;
        assert.equal(phase, 'handoff');
        assert.equal(opts.slug, SLUG);
        assert.equal(opts.checkoutPath, ROOT);
        return phaseGateResult({ ok: false as const, skipped: false, executed: 1, failedGate: { key: 'smoke', command: 'false', exitCode: 1, stdout: '', stderr: 'fail' }, error: "pre-review preparation gate failed" });
      },
    },
  });
  const useCase = new ReviewPreparationCommandUseCase(ports);
  const result = await useCase.performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, false);
  assert.equal(ran, 1, "pre-review preparation gate runs exactly once");
  assert.deepEqual(recorder.transitions, [], 'mission stays in active, never advances to review');
});

test("review preparation use case proceeds when the pre-review preparation gate passes", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    repositoryGates: {
      loadPhaseGates: () => [{ key: 'smoke', command: 'true', order: 0 }],
      runPhaseGates: async () => (phaseGateResult({ ok: true as const, skipped: false, executed: 1, failedGate: null, error: null })),
    },
  });
  const useCase = new ReviewPreparationCommandUseCase(ports);
  const result = await useCase.performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.deepEqual(recorder.transitions, ['review'], 'mission advances to review after a passing gate');
});

test("review preparation use case skips the final verification gate under --no-gate", async () => {
  const recorder = makeRecorder();
  let gateRuns = 0;
  const ports = makePorts(recorder);
  const useCase = new ReviewPreparationCommandUseCase(ports);
  const result = await useCase.performReviewPreparation(SLUG, runOptions(recorder, {
    skipGate: true,
    runVerificationGateFn: () => { gateRuns += 1; return { status: 0 }; },
  }));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(gateRuns, 0);
});

test("review preparation use case reuses an exact verification proof without executing the gate", async () => {
  const recorder = makeRecorder();
  const basePorts = makePorts(recorder);
  const ports = makePorts(recorder, {
    verification: { ...basePorts.verification, readReusableVerificationProof: () => ({ ok: true as const, identity: 'proof-1' }) },
  });
  let gateRuns = 0;
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    runVerificationGateFn: () => { gateRuns++; return { status: 0 }; },
  }));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(gateRuns, 0, 'an exact proof skips final verification execution');
  assert.ok(recorder.log.some(line => line.includes('passed by reuse')), "review preparation reports proof reuse");
});

// --- SC5b: gate failure ---

test("review preparation use case fails closed when the final verification gate fails", async () => {
  const recorder = makeRecorder();
  const useCase = new ReviewPreparationCommandUseCase(makePorts(recorder));
  const result = await useCase.performReviewPreparation(SLUG, runOptions(recorder, {
    recoverGateFailure: false,
    runVerificationGateFn: () => ({ status: 1, stdout: 'out', stderr: 'boom' }),
  }));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Final verification gate failed/);
  assert.deepEqual(result.gateOutput, { stdout: 'out', stderr: 'boom' });
  assert.deepEqual(recorder.transitions, [], 'no backlog transition after a failed gate');
});

test("direct review preparation recovers a gate failure through the kernel with its exact process evidence", async () => {
  const recorder = makeRecorder();
  let gateRuns = 0;
  let repairPrompt = '';
  const gitCalls: string[][] = [];
  const ports = makePorts(recorder, {
    git: {
      git: (args: string[]) => {
        gitCalls.push(args);
        return { signal: null,  status: 0, stdout: args.includes('rev-parse') ? 'repair-before-and-after' : '', stderr: '' };
      },
      run: () => ({ signal: null, stdout: '', stderr: '',  status: 0 }), getCurrentBranch: () => BRANCH, getWorktreeStatus: () => [],
    },
    agents: {
      startAgent: async (_step: string, options: Record<string, unknown>) => {
        recorder.relaunches.push(1);
        repairPrompt = (options.prompt as (agent: string) => string)('claude');
        return { agent: 'claude', result: { status: 0 } };
      },
    },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    recoverGateFailure: true,
    runVerificationGateFn: () => ++gateRuns === 1
      ? { status: 1, stdout: 'assertion failed in test/example.test.ts', stderr: 'expected 0, received 1' }
      : { status: 0, stdout: '', stderr: '' },
  }));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(recorder.relaunches.length, 1);
  assert.match(repairPrompt, /PRE-REVIEW GATE FAILURE/);
  assert.match(repairPrompt, /Gate command: npm run typecheck/);
  assert.match(repairPrompt, /Working directory: \/root/);
  assert.match(repairPrompt, /assertion failed in test\/example.test.ts/);
  assert.doesNotMatch(repairPrompt, /GIT HOOK FAILURE/);
  assert.ok(gitCalls.filter(args => args.join(' ') === `-C ${ROOT} rev-parse HEAD`).length >= 2,
    'the rebound dossier reads HEAD before the repair and after verification');
});

test("direct review preparation retries a slow-test verifier result before it disturbs an agent", async () => {
  const recorder = makeRecorder();
  let gateRuns = 0;
  const ports = makePorts(recorder, {
    agents: { startAgent: async () => { throw new Error('an agent must not launch for a transient verifier retry'); } },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    recoverGateFailure: true,
    runVerificationGateFn: () => ++gateRuns === 1
      ? { status: 1, failureReason: { version: 1, code: 'cpu-budget-exceeded' }, stdout: '[unit-test-budget:exceeded] test/example.test.ts was slow', stderr: '' }
      : { status: 0, stdout: '', stderr: '' },
  }));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(gateRuns, 2);
  assert.equal(recorder.relaunches.length, 0);
});

// --- SC5c: retry/relaunch after gatekeeper pushback ---

test("review preparation use case relaunches the agent and succeeds after gatekeeper pushback clears", async () => {
  const recorder = makeRecorder();
  let gatekeeperCall = 0;
  const ports = makePorts(recorder, {
    gatekeeper: {
      runGatekeeper: () => {
        gatekeeperCall += 1;
        recorder.gatekeeperCalls.push(gatekeeperCall);
        return gatekeeperCall === 1
          ? { ok: false, posted: true, missing: ['missions/task-2332.09/CP-1.md'] }
          : { ok: true, missing: [] };
      },
    },
    agents: {
      startAgent: async () => { recorder.relaunches.push(1); return { agent: 'custom', result: { status: 0 } }; },
    },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(result.gatekeeperPushedBack, false, 'repaired pushback must not block independent review');
  assert.equal(recorder.relaunches.length, 1, 'exactly one relaunch was needed');
  assert.equal(recorder.gatekeeperCalls.length, 2, 'gatekeeper re-ran on the retry');
});

test("review preparation use case forwards the authoritative occurredAt through a recovery review preparation", async () => {
  // F1 (round 3): a recovered handoff that represents a review entered earlier
  // must record the caller-provided authoritative occurredAt, not a fresh wall
  // clock. TASK-2379 introduced occurredAt for lifecycle recovery; dropping it
  // in the gatekeeper-bounce migration would have rewritten review-round timing
  // and board lane dwell data on every resumed handoff.
  const recorder = makeRecorder();
  let capturedOccurredAt: string | undefined;
  const ports = makePorts(recorder, {
    missionServices: stubMissionServices({
      checkpoints: { record: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
      lifecycle: {
        transition: async (request: { occurredAt?: string }) => {
          capturedOccurredAt = request.occurredAt;
          return { durableEvidence: [],  status: 'completed' as const, value: reviewPreparationTransitionValue(missionVersion(3)) };
        },
      },
      store: { load: async () => RECORDED_MISSION_LOAD },
      nel: { recordNel: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
    }),
  });
  const authoritative = '2026-07-24T08:00:00.000Z';
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(
    SLUG,
    runOptions(recorder, { occurredAt: authoritative }),
  );

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(capturedOccurredAt, authoritative, "the recovered review preparation forwards the authoritative occurredAt");
});

test("review preparation use case keeps the wall clock when no occurredAt is supplied", async () => {
  // A genuine handoff passes nothing; the use case keeps the wall clock so a
  // fresh handoff still advances review timing as before.
  const recorder = makeRecorder();
  let capturedOccurredAt: string | undefined;
  const ports = makePorts(recorder, {
    missionServices: stubMissionServices({
      checkpoints: { record: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
      lifecycle: {
        transition: async (request: { occurredAt?: string }) => {
          capturedOccurredAt = request.occurredAt;
          return { durableEvidence: [],  status: 'completed' as const, value: reviewPreparationTransitionValue(missionVersion(3)) };
        },
      },
      store: { load: async () => RECORDED_MISSION_LOAD },
      nel: { recordNel: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
    }),
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.ok(capturedOccurredAt, 'the wall clock is used when no occurredAt is supplied');
});

test("review preparation use case stops after the bounded relaunch budget when pushback persists", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    gatekeeper: {
      runGatekeeper: () => {
        recorder.gatekeeperCalls.push(1);
        return { ok: false as const, posted: true, missing: ['MISSION.md'] };
      },
    },
    agents: {
      startAgent: async () => { recorder.relaunches.push(1); return { agent: 'custom', result: { status: 0 } }; },
    },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, false);
  assert.equal(result.gatekeeperPushedBack, true);
  assert.match(result.error ?? '', /Gatekeeper pushback persisted after 2 relaunch attempts/);
  assert.ok(recorder.relaunches.length <= 3, 'the recursion guard bounds total relaunches');
  assert.deepEqual(recorder.transitions, [], 'the task never reaches review while artifacts are missing');
});

test("review preparation use case blocks review preparation when the gatekeeper cannot post its pushback", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    gatekeeper: {
      runGatekeeper: () => ({ ok: false as const, posted: false, skipped: true, missing: ['MISSION.md'] }),
    },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /could not post pushback/);
  assert.equal(recorder.relaunches.length, 0, 'no relaunch when the pushback was never posted');
});

// --- SC5d: NEL persistence failure ---

test('NEL capture reads the predicted bucket from a legacy mission document', async () => {
  const recorder = makeRecorder();
  let predictedBucket: string | undefined;
  const base = makePorts(recorder);
  const ports = makePorts(recorder, {
    fileSystem: {
      ...base.fileSystem,
      readText: () => 'Predicted NEL bucket: Large',
    },
    missionServices: stubMissionServices({
      store: { load: async () => LEGACY_MISSION_LOAD },
      nel: { recordNel: async (request) => {
        predictedBucket = request.predictedBucket ?? undefined;
        return { durableEvidence: [],  status: 'completed' as const };
      } },
    }),
  });

  const result = await new ReviewPreparationCommandUseCase(ports).captureNelAtReviewPreparation(SLUG, {
    rootDir: ROOT, missionDir: MISSION_DIR, error: (message: string) => recorder.errors.push(message),
  });

  assert.equal(result.ok, true);
  assert.equal(predictedBucket, 'Large');
});

test("review preparation use case stops before review state advances when NEL persistence fails", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    missionServices: stubMissionServices({
      checkpoints: { record: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
      lifecycle: { transition: async () => ({ durableEvidence: [],  status: 'completed' as const, value: reviewPreparationTransitionValue(missionVersion(1)) }) },
      store: { load: async () => RECORDED_MISSION_LOAD },
      nel: { recordNel: async () => ({ durableEvidence: [],  status: 'failed' as const, error: { kind: 'unavailable',  message: 'database is locked' } }) },
    }),
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /NEL persistence failed; review preparation stopped before review state advanced/);
  assert.match(result.error ?? '', /database is locked/);
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation use case continues when NEL is merely uncomputable", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    nel: { computeNELRecord: () => { throw new Error('no merge base'); } },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.ok(recorder.log.some(line => line.includes('NEL capture skipped')));
});

// --- SC5e: checkpoint recording failure ---

test("review preparation use case does not record checkpoint evidence again", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    missionServices: stubMissionServices({
      checkpoints: { record: async () => ({ durableEvidence: [],  status: 'rejected' as const, error: { kind: 'unavailable',  message: 'evidence missing' } }) },
      lifecycle: { transition: async () => ({ durableEvidence: [],  status: 'completed' as const, value: reviewPreparationTransitionValue(missionVersion(1)) }) },
      store: { load: async () => RECORDED_MISSION_LOAD },
      nel: { recordNel: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
    }),
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.deepEqual(recorder.transitions, ['review']);
});

test("review preparation use case fails when the mission lifecycle transition is rejected", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    missionServices: stubMissionServices({
      checkpoints: { record: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
      lifecycle: { transition: async () => ({ durableEvidence: [],  status: 'rejected' as const, error: { kind: 'unavailable',  message: 'not in active' } }) },
      store: { load: async () => RECORDED_MISSION_LOAD },
      nel: { recordNel: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
    }),
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Mission state transition failed: not in active/);
  assert.deepEqual(recorder.transitions, []);
});

// --- Pre-flight guards over mocked ports ---

test("review preparation use case refuses to hand off from the wrong branch", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    git: { ...makePorts(recorder).git, getCurrentBranch: () => 'main' },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Not on mission branch\. Current: main, Expected: mission\/task-2332\.09/);
});

test("review preparation use case rejects a checkpoint whose Goal Check rows cite nothing verifiable", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    missionServices: stubMissionServices({
      store: { load: async () => ({ ...RECORDED_MISSION_LOAD, mission: fixtureMission(SLUG, { ...RECORDED_MISSION_LOAD.mission, checkpoints: [{ nextActionText: 'review',  missionId: missionId(SLUG),  name: 'CP-1', goalCheck: [{ criterion: 'Workflow re-homed', evidence: 'trust me' }] }] }) }) },
    }),
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /recorded evidence.*no verifiable reference/);
});

test("review preparation use case ignores a modified legacy MISSION.md for a typed mission", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    git: { ...makePorts(recorder).git, getWorktreeStatus: () => [' M missions/task-2332.09/MISSION.md'] },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
});

// --- SC2: the use case reaches the outside world only through ports ---

test("review preparation use case never creates a Forgejo PR when the review provider is off", async () => {
  const recorder = makeRecorder();
  let prCalls = 0;
  const ports = makePorts(recorder, {
    productConfig: { isForgejoReviewEnabled: () => false },
    forgejo: { ...makePorts(recorder).forgejo, createPr: () => { prCalls += 1; return { ok: true as const, missing: [] }; } },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(prCalls, 0);
  assert.ok(!recorder.log.some(line => line.includes('Skipping Forgejo PR')));
});

test("review preparation use case creates the Forgejo PR through the port when the provider is on", async () => {
  const recorder = makeRecorder();
  const created: string[] = [];
  const ports = makePorts(recorder, {
    productConfig: { isForgejoReviewEnabled: () => true },
    forgejo: { ...makePorts(recorder).forgejo, createPr: (branch: string) => { created.push(branch); return { ok: true as const }; } },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, { force: false }));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.deepEqual(created, [BRANCH]);
});
test("review preparation preserves a publication verifier failure as structured gate evidence", async () => {
  const recorder = makeRecorder();
  const gateFailure = {
    area: 'all', command: './scripts/verify-local.sh all', cwd: ROOT,
    exitCode: 1, stdout: 'specific failing test', stderr: '',
  };
  const ports = makePorts(recorder, {
    productConfig: { isForgejoReviewEnabled: () => true },
    forgejo: {
      ...makePorts(recorder).forgejo,
      createPr: () => ({ ok: false as const, error: 'verification gate failed', gateFailure }),
    },
  });

  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.deepEqual(result.gateFailure, gateFailure);
  assert.deepEqual([result.failureReason?.code, result.recoveryFailure?.kind], ['gate-failed', 'gate-failure'], 'publication retains gate identity');
});

// --- TASK-2476: operator-facing handoff story ---
//
// `px active`'s handoff must read as an execution record — repository
// verification, its result, and the start of independent review — not as the
// numbered internal sequence used to obtain them. These are characterization
// tests for that contract; they run over the same mocked ports as the happy
// path above, so they assert presentation only and never a lifecycle change.

const stripStatusColor = (text: string) => text.replace(/\x1B\[[0-9;]*m/g, '');

test("review preparation reports repository verification and its result instead of numbered steps", async () => {
  const recorder = makeRecorder();
  const useCase = new ReviewPreparationCommandUseCase(makePorts(recorder));
  const result = await useCase.performReviewPreparation(SLUG, runOptions(recorder));

  assert.equal(result.ok, true, recorder.errors.join('\n'));
  const output = stripStatusColor(recorder.log.join('\n'));
  assert.match(output, /Verifying the repository: npm run typecheck/);
  assert.match(output, /Repository verification passed/);
  assert.doesNotMatch(output, /Step \d/, "no numbered review preparation steps on the happy path");
});

test("review preparation never nests one status prefix inside another", async () => {
  const recorder = makeRecorder();
  const useCase = new ReviewPreparationCommandUseCase(makePorts(recorder));
  await useCase.performReviewPreparation(SLUG, runOptions(recorder));

  const output = stripStatusColor(recorder.log.join('\n'));
  assert.doesNotMatch(output, /\[(INFO|PASS|WARN|FAIL|DEBUG)\]\s+\[(INFO|PASS|WARN|FAIL|DEBUG)\]/);
});

test("review preparation keeps proof hashes and lifecycle bookkeeping out of the operator story", async () => {
  const recorder = makeRecorder();
  const useCase = new ReviewPreparationCommandUseCase(makePorts(recorder));
  await useCase.performReviewPreparation(SLUG, runOptions(recorder));

  const output = stripStatusColor(recorder.log.join('\n'));
  assert.doesNotMatch(output, /stored proof|reused proof/);
  assert.doesNotMatch(output, /Capturing Net Engineering Lines|NEL captured/);
  assert.doesNotMatch(output, /Mission state transitioned to review/);
  assert.doesNotMatch(output, /Skipping Forgejo PR|gatekeeper pre-review validation/);
});

test("review preparation states that independent review is next", async () => {
  const recorder = makeRecorder();
  const useCase = new ReviewPreparationCommandUseCase(makePorts(recorder));
  await useCase.performReviewPreparation(SLUG, runOptions(recorder));

  const output = stripStatusColor(recorder.log.join('\n'));
  assert.match(output, /ready for independent review/);
});

/** TASK-2521.03 review F1/F2: handoff reads the recorded contract fail-closed. */
function contractServices(load: MissionStore['load']) {
  return {
    missionServices: stubMissionServices({
      checkpoints: { record: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
      lifecycle: { transition: async () => ({ durableEvidence: [],  status: 'completed' as const, value: reviewPreparationTransitionValue(missionVersion(3)) }) },
      store: { load },
      nel: { recordNel: async () => ({ durableEvidence: [],  status: 'completed' as const }) },
    }),
  };
}

const DRAFTED_BRIEF = { goal: 'g', why: 'w', scope: 's', outOfScope: [] };

test("review preparation fails closed when the operator database cannot be read", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, contractServices(async () => { throw new Error('database is locked'); }));
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /database is locked.*fails closed/);
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation fails when the operator database holds no such Mission", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, contractServices(async () => ({ kind: 'missing' as const })));
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /holds no Mission/);
  assert.deepEqual(recorder.transitions, []);
});

test('a Mission drafted through the typed verbs never falls back to checkpoint documents', async () => {
  // The default ports report a CP-1.md on disk; a DB-drafted Mission must not
  // be allowed to hand off on it, nor have one generated for it.
  const recorder = makeRecorder();
  const ports = makePorts(recorder, contractServices(async () => ({
    kind: 'found' as const, mission: fixtureMission(SLUG, { assignee: agentFamily('claude'), checkpoints: [], brief: DRAFTED_BRIEF, declaredGates: ['npm test'] }), version: missionVersion(4),
  })));
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no recorded checkpoint evidence.*px checkpoint record/);
  assert.equal(classifyError(result.error ?? '', result.failureReason).dispatchAction, 'AutoSendBack', 'missing evidence is the implementer\'s to record');
  assert.deepEqual(recorder.transitions, []);
});

test("a Mission drafted through the typed verbs with no recorded gate fails review preparation instead of skipping gates", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, contractServices(async () => ({
    kind: 'found' as const,
    mission: fixtureMission(SLUG, { assignee: agentFamily('claude'),
      checkpoints: [{ missionId: missionId(SLUG),  name: 'CP-1', goalCheck: [{ criterion: 'works', evidence: '`test/unit/application/mission-review-preparation-use-case-contract.test.ts`' }], nextActionText: 'review' }],
      brief: DRAFTED_BRIEF,
      declaredGates: [],
    }),
    version: missionVersion(4),
  })));
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no recorded verification gate.*px gate add/);
  // Not sent back: execution may not change the contract, so a lost gate is a
  // human's call rather than the implementer's.
  assert.equal(classifyError(result.error ?? '', result.failureReason).dispatchAction, 'HumanOnly');
  assert.deepEqual(recorder.transitions, []);
});

test('a typed-verb Mission requires completion and one verifiable row per distinct success criterion (TASK-2631)', async () => {
  const load = (criteria: readonly string[], goalCheck = [{ criterion: 'The greeting is fixed', evidence: '`test/unit/application/mission-review-preparation-use-case-contract.test.ts`' }]) => async () => ({
    kind: 'found' as const,
    mission: fixtureMission(SLUG, { assignee: agentFamily('claude'),
      checkpoints: [{ missionId: missionId(SLUG), name: 'CP-1', goalCheck, nextActionText: 'review' }],
      brief: DRAFTED_BRIEF,
      successCriteria: criteria,
      completedSuccessCriteria: criteria.map((_, index) => index),
      // No gate recorded: a run that gets past the criteria check stops there,
      // which proves the criteria check passed without running the full handoff.
      declaredGates: [],
    }),
    version: missionVersion(4),
  });

  const recorder = makeRecorder();
  const missing = await new ReviewPreparationCommandUseCase(makePorts(recorder, contractServices(load(['The greeting is fixed', 'Nothing else changes']))))
    .performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? '', /2 completed criteria require 2 Goal Check row/);
  assert.equal(classifyError(missing.error ?? '', missing.failureReason).dispatchAction, 'AutoSendBack', 'the gap is sent back to the implementer');

  // A row covers the completed criterion whose identity its `criterion` field
  // equals; distinct coverage across recorded checkpoints is what handoff checks.
  const coveredRecorder = makeRecorder();
  const covered = await new ReviewPreparationCommandUseCase(makePorts(coveredRecorder, contractServices(load(
    ['the greeting is fixed'],
    [{ criterion: 'the greeting is fixed', evidence: '`test/unit/application/mission-review-preparation-use-case-contract.test.ts`' }],
  ))))
    .performReviewPreparation(SLUG, runOptions(coveredRecorder));
  assert.match(covered.error ?? '', /no recorded verification gate/, "every criterion was evidenced, so review preparation moved on to the gates");
});

test('a typed-verb Mission whose recorded evidence cites nothing verifiable is sent back to the implementer', async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, contractServices(async () => ({
    kind: 'found' as const,
    mission: fixtureMission(SLUG, { assignee: agentFamily('claude'),
      checkpoints: [{ missionId: missionId(SLUG),  name: 'CP-1', goalCheck: [{ criterion: 'works', evidence: 'it works, trust me' }], nextActionText: 'review' }],
      brief: DRAFTED_BRIEF,
      successCriteria: ['works'],
      completedSuccessCriteria: [0],
      declaredGates: ['npm test'],
    }),
    version: missionVersion(4),
  })));
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /cites no verifiable reference/);
  assert.equal(classifyError(result.error ?? '', result.failureReason).dispatchAction, 'AutoSendBack', 'weak evidence is repaired by the implementer, as for a CP-N.md table');
  assert.deepEqual(recorder.transitions, []);
});

// --- TASK-2668.01: the compiler checks the use case against its ports ---
test("review preparation fails closed when no mission services are configured (TASK-2668.01)", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, { missionServices: undefined });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /mission services are not configured\. Review preparation fails closed\./);
  assert.deepEqual(recorder.transitions, []);
});

test('a failing declared gate returns its process evidence and blocks review (TASK-2668.01)', async t => {
  const recorder = makeRecorder();
  const store = inMemoryTransitionStore(RECORDED_MISSION_LOAD.mission);
  const ports = makePorts(recorder, {
    missionServices: stubMissionServices({ store, lifecycle: new MissionLifecycleService(store) }),
    process: { run: async () => ({ status: 2, stdout: ' gate stdout ', stderr: ' gate stderr ' }) },
  });
  const run = t.mock.method(ports.process, 'run');
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'gate-failed');
  assert.deepEqual(result.gateOutput, { stdout: 'gate stdout', stderr: 'gate stderr' });
  assert.deepEqual(result.gateFailure, {
    failureReason: { version: 1, code: 'gate-failed' }, signal: null,
    area: 'declared gate', command: 'npm run typecheck', cwd: ROOT, exitCode: 2,
    stdout: 'gate stdout', stderr: 'gate stderr',
  });
  assert.deepEqual(run.mock.calls.map(call => call.arguments[1][1]), ['npm run typecheck']);
  assert.deepEqual(store.mission(), { ...RECORDED_MISSION_LOAD.mission, reviewPreparationPending: true }, 'the Mission stays active with preparation pending and no Review');
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation use case source carries no TypeScript suppression directive (TASK-2668.01)", () => {
  const applicationDir = new URL('../../../src/application/', import.meta.url);
  const sources = fs.readdirSync(applicationDir).filter((name) => /^review-preparation-.+\.ts$/.test(name));
  assert.ok(sources.includes("review-preparation-command-use-case.ts"));
  for (const name of sources) {
    assert.doesNotMatch(fs.readFileSync(new URL(name, applicationDir), 'utf8'), /@ts-(?:nocheck|ignore|expect-error)/, name);
  }
});

test('a port implementation with a mismatched signature fails compilation (TASK-2668.01)', () => {
  // The static-analysis test typecheck owns this assertion: if the port were
  // loosened back to an untyped shape, the directive below would be unused and
  // `tsc --project tsconfig.test.json` would fail.
  const mismatched: ReviewPreparationWorkflowPorts['forgejo'] = {
    readToken: () => null,
    resolveForgejoSettings: () => ({}),
    // @ts-expect-error a PR result whose `ok` is not a boolean breaks the port contract
    createPr: () => ({ ok: 'created' as const }),
    authenticatedReviewUrl: () => '',
    resolveTrackingBranchSha: () => ({ ok: true as const }),
  };
  assert.equal(typeof mismatched.createPr, 'function');
});

test("review preparation rejects basename-only recorded evidence with the recording diagnostic (TASK-2657)", async () => {
  const recorder = makeRecorder();
  const caseModule = `${ROOT}/test/unit/interfaces/web/web-board-interaction.cases.ts`;
  const ports = makePorts(recorder, {
    ...contractServices(async () => ({
      kind: 'found' as const,
      mission: fixtureMission(SLUG, { assignee: agentFamily('claude'),
        checkpoints: [{ missionId: missionId(SLUG),  name: 'CP-5', goalCheck: [{ criterion: 'board interaction', evidence: 'web-board-interaction.cases.ts' }], nextActionText: 'review' }],
        brief: DRAFTED_BRIEF,
        successCriteria: ['board interaction'],
        completedSuccessCriteria: [0],
        declaredGates: ['npm test'],
      }),
      version: missionVersion(4),
    })),
    fileSystem: { existsSync: (target: string) => target === caseModule, readText: () => '', writeText: () => {}, listNames: () => [], listEntries: () => [] },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /CP-5 is not verifiable; re-record it with `px checkpoint record`/);
  assert.match(result.error ?? '', /`web-board-interaction\.cases\.ts` does not exist relative to the repository root/);
  assert.equal(classifyError(result.error ?? '', result.failureReason).dispatchAction, 'AutoSendBack');
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation rejects an invalid retained row in an earlier checkpoint even when a later checkpoint covers the gap (TASK-2665)", async () => {
  // Coverage is satisfied across the two checkpoints (A by CP-1, B by CP-2), so
  // a check that only validated the final checkpoint would let the invalid
  // earlier proof through. Handoff must validate every recorded checkpoint's
  // rows and block on CP-1's non-verifiable reference with its corrective command.
  const validRef = 'test/unit/application/mission-review-preparation-use-case-contract.test.ts';
  const validTarget = path.join(ROOT, validRef);
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    ...contractServices(async () => ({
      kind: 'found' as const,
      mission: fixtureMission(SLUG, { assignee: agentFamily('claude'),
        checkpoints: [
          { missionId: missionId(SLUG),  name: 'CP-1', goalCheck: [{ criterion: 'board interaction', evidence: "review-preparation-use-case.test.ts" }], nextActionText: 'review' },
          { nextActionText: 'review',  missionId: missionId(SLUG),  name: 'CP-2', goalCheck: [{ criterion: "mission review preparation", evidence: validRef }] },
        ],
        brief: DRAFTED_BRIEF,
        successCriteria: ['board interaction', "mission review preparation"],
        completedSuccessCriteria: [0, 1],
        declaredGates: ['npm test'],
      }),
      version: missionVersion(4),
    })),
    fileSystem: { existsSync: (target: string) => target === validTarget, readText: () => '', writeText: () => {}, listNames: () => [], listEntries: () => [] },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /CP-1 is not verifiable; re-record it with `px checkpoint record`/);
  assert.match(result.error ?? '', /`review-preparation-use-case\.test\.ts` does not exist relative to the repository root/);
  assert.equal(classifyError(result.error ?? '', result.failureReason).dispatchAction, 'AutoSendBack');
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation rejects a repair that leaves a completed criterion without a row (TASK-2665)", async () => {
  // A repair (CP-2) that targets the wrong criterion leaves the affected
  // criterion without any row. Handoff measures coverage across every recorded
  // checkpoint by criterion identity and refuses, naming the uncovered criterion.
  const ref = 'test/unit/application/mission-review-preparation-use-case-contract.test.ts';
  const targetRef = path.join(ROOT, ref);
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    ...contractServices(async () => ({
      kind: 'found' as const,
      mission: fixtureMission(SLUG, { assignee: agentFamily('claude'),
        checkpoints: [
          { nextActionText: 'review',  missionId: missionId(SLUG),  name: 'CP-1', goalCheck: [{ criterion: 'board interaction', evidence: ref }] },
          { nextActionText: 'review',  missionId: missionId(SLUG),  name: 'CP-2', goalCheck: [{ criterion: 'board interaction', evidence: ref }] },
        ],
        brief: DRAFTED_BRIEF,
        successCriteria: ['board interaction', "mission review preparation"],
        completedSuccessCriteria: [0, 1],
        declaredGates: ['npm test'],
      }),
      version: missionVersion(4),
    })),
    fileSystem: { existsSync: (target: string) => target === targetRef, readText: () => '', writeText: () => {}, listNames: () => [], listEntries: () => [] },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /criterion have no row: mission review preparation/);
  assert.equal(classifyError(result.error ?? '', result.failureReason).dispatchAction, 'AutoSendBack');
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation final and declared gates consume one successful matching proof (TASK-2715)", async () => {
  const recorder = makeRecorder();
  const base = makePorts(recorder);
  let passed = false;
  let executions = 0;
  const ports = makePorts(recorder, {
    verification: {
      ...base.verification,
      readReusableVerificationProof: () => ({ ok: passed, identity: 'candidate-proof' }),
      writeReusableVerificationProof: () => { passed = true; return { ok: true as const, identity: 'candidate-proof' }; },
    },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
      runVerificationGateFn: () => { executions++; return { status: 0 }; },
    }));
    assert.equal(result.ok, true, recorder.errors.join('\n'));
  }
  assert.equal(executions, 1, 'final verification runs successfully once');
  assert.deepEqual(recorder.spawned, [], 'matching declared gate consumes the successful proof');
});

test("review preparation consumes integration evidence through its proof port with zero verifier calls (TASK-2740)", async () => {
  const recorder = makeRecorder();
  const base = makePorts(recorder);
  const diagnostic = 'Repository verification passed by reuse of integration evidence .git/integration-verification-proof.json; validated abc, covered abc.';
  const ports = makePorts(recorder, { verification: { ...base.verification,
    readReusableVerificationProof: () => ({ ok: true as const, identity: 'integration-proof', diagnostic }),
  } });
  let executions = 0;
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    runVerificationGateFn: () => { executions++; return { status: 7 }; },
  }));
  assert.equal(result.ok, true, recorder.errors.join('\n'));
  assert.equal(executions, 0);
  assert.ok(recorder.log.some(line => line.includes(diagnostic)));
});

test("review preparation blocks a failed verifier after integration proof rejection (TASK-2740)", async () => {
  const recorder = makeRecorder();
  const base = makePorts(recorder);
  const ports = makePorts(recorder, { verification: { ...base.verification,
    readReusableVerificationProof: () => ({ ok: false as const, error: 'integration evidence does not cover current inputs' }),
  } });
  let executions = 0;
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    recoverGateFailure: false, runVerificationGateFn: () => { executions++; return { status: 7, stdout: '', stderr: 'red' }; },
  }));
  assert.equal(result.ok, false);
  assert.equal(executions, 1);
  assert.equal(result.gateFailure?.exitCode, 7);
  assert.deepEqual(recorder.transitions, []);
});

// TASK-2332.09 (was test/task-2332.09-handoff-composition.test.ts)
describe("ReviewPreparation composition", () => {
  const root = path.join(import.meta.dirname, '..', '..', '..');

  test("task-2332.09: every composed review loop injects mission services into automatic review preparation", () => {
    const cli = fs.readFileSync(path.join(root, 'src/composition/cli-command-registry.ts'), 'utf8');
    assert.match(cli, /\.\.\.createLifecycleCommands\(context\)/, 'CLI must register the Mission-backed lifecycle commands');
    const compositionFiles = [
      'src/composition/application-services.ts',
      'src/composition/cli-lifecycle-commands.ts',
    ];

    for (const relative of compositionFiles) {
      const source = fs.readFileSync(path.join(root, relative), 'utf8');
      assert.match(source, /performReviewPreparationFn:\s*(?:reviewPreparationWithMissionServices!?|performReviewPreparationWithMissionServices\()/, `${relative} must inject the review-loop review preparation function`);
      assert.match(source, /missionServicesFn(?:\s*:|\s*[,}])|missionServices:\s*missionServicesFn/,
        `${relative} must bind Mission services for automatic review preparation`);
    }
  });
});

// TASK-2214 (was test/task-2214-repro.test.ts)
describe('Recorded gate prose rejection', () => {
  test('recorded gate rejects prose-appended commands before execution', () => {
    const command = '`./scripts/verify-local.sh all` passes on the final tree.';
    const useCase = new ReviewPreparationCommandUseCase(makePorts(makeRecorder()));
    const result = useCase.validateDeclaredGates([command], '/repo');

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'validation-failed');
    assert.equal(result.gate, command);
    assert.match(result.error ?? '', /exact runnable command/i);
  });
});

test("review preparation stops before proof lookup rebase and review when mission commit is blocked (px-0014)", async () => {
  const recorder = makeRecorder();
  const ports = makePorts(recorder, {
    git: { commitMissionChanges: (root, slug) => {
      assert.equal(root, ROOT);
      assert.equal(slug, SLUG);
      return { repaired: false, blocker: "Commit failed; retry review preparation." };
    } },
    rebase: { rebaseBeforeReviewRound: async () => { throw new Error('must not rebase'); } },
    verification: { readReusableVerificationProof: () => { throw new Error('must not verify'); } },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder));
  assert.equal(result.ok, false);
  assert.equal(result.error, "Commit failed; retry review preparation.");
  assert.deepEqual(recorder.transitions, []);
});

test("review preparation commits mission changes through its port before fresh proof lookup (px-0014)", async () => {
  const recorder = makeRecorder();
  let committed = false;
  let verified = false;
  const ports = makePorts(recorder, {
    git: { commitMissionChanges: (root, slug) => {
      assert.equal(root, ROOT);
      assert.equal(slug, SLUG);
      committed = true;
      return { repaired: true, blocker: null };
    } },
    verification: {
      readReusableVerificationProof: () => { assert.equal(committed, true); return { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, error: 'HEAD changed; dirty-tree proof is stale' }; },
      createVerificationProofIdentity: () => { assert.equal(committed, true); return { ok: true, identity: 'committed-head' }; },
      writeReusableVerificationProof: (_command, _root, options) => { assert.equal(verified, true); if (options) assert.equal(options.expectedIdentity, 'committed-head'); return { ok: true }; },
    },
    rebase: { rebaseBeforeReviewRound: async () => { assert.equal(verified, true); return { ok: true, sharedFileConflicts: false, hookFailure: false }; } },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    runVerificationGateFn: () => { verified = true; return { status: 0, stdout: '', stderr: '' }; },
  }));
  assert.equal(result.ok, true, result.error ?? "review preparation failed");
});

test("review preparation gate repair retains a new shared conflict for semantic recovery (TASK-2778)", async () => {
  const recorder = makeRecorder();
  let rebases = 0;
  let gates = 0;
  const prompts: string[] = [];
  const ports = makePorts(recorder, {
    rebase: { rebaseBeforeReviewRound: async () => ++rebases === 1
      ? { ok: false, sharedFileConflicts: true, hookFailure: false,
        failure: { kind: 'conflict', operation: 'rebase', sharedFiles: ['src/shared.ts'] } }
      : { ok: true } },
    agents: { startAgent: async (_step, options) => {
      const prompt = options.prompt;
      prompts.push(typeof prompt === 'function' ? prompt('codex') : String(prompt));
      return { agent: 'codex', result: { status: 0 } };
    } },
  });
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(SLUG, runOptions(recorder, {
    recoverGateFailure: true,
    runVerificationGateFn: () => ++gates === 1 ? { status: 1, stdout: 'first gate failed', stderr: '' } : { status: 0 },
  }));
  assert.equal(result.ok, true, result.error ?? "review preparation failed");
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /REBASE CONFLICT/);
  assert.match(prompts[1], /src\/shared.ts|shared-file conflicts/);
  assert.equal(rebases, 2);
});
