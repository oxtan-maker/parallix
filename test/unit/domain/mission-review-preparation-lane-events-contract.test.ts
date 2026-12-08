import { reviewPreparationEvidencePolicy, reviewPreparationBudgetExceeded } from '../../../src/domain/mission-review-preparation-policy.js';
import { isReviewerPoolExhausted } from '../../../src/domain/reviewer-assignment-policy.js';
// Mission handoff contract: bounce/relaunch ordering, evidence policy and active-lane projection.
// SQLite retry idempotency belongs to the integration/sqlite companion.
//
// Behavior-owned suite (TASK-2622.07). Legacy case names are unchanged; each section keeps its
// historical task provenance and the legacy file it replaced.
//   Handoff bounce: TASK-2377.05
//   Active lane projection: TASK-2392

import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { ExecuteReviewPreparationService } from '../../../src/application/execute-review-preparation-service.js';
import { classifyError, FailureClass, DispatchAction } from '../../../src/application/failure-classification.js';
import { isRelaunchableError } from '../../../src/adapters/cli/commands/repair-review-preparation.js';
import { AgentPoolExhaustedError } from '../../../src/domain/agents.js';
import { missionId, missionLabels } from '../../../src/domain/mission.js';
import fs from 'node:fs';
import path from 'node:path';
import { buildBoardMetrics, buildBoardProjection } from '../../../src/application/projections/board.js';
import { projectMissionCard } from '../../../src/application/projections/mission-board.js';
import { createRepositoryMissionCatalog } from '../../../src/composition/board-projection.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { repositoryId } from '../../../src/domain/repository.js';
import { openMigratedMissionStore } from '../../fixtures/mission-sqlite-store.js';
import { fixtureMission } from '../../fixtures/mission-builders.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';

interface ReviewPreparationTestOptions {
  readonly taskFile?: string | null;
  readonly onAgentLaunched?: (_agent: string, _phase: 'review' | 'review-response') => Promise<void>;
  readonly onAutonomousStop?: (_reason: string) => Promise<void>;
  readonly validateCheckpointsBeforeReviewPreparationFn?: (_slug: string, _worktree: string, _output: { log?: (_message: string) => void; error?: (_message: string) => void }) => Promise<{ ok: boolean; error?: string; nextCheckpoint?: string }> | { ok: boolean; error?: string; nextCheckpoint?: string };
  readonly performReviewPreparation?: (_slug: string, _request: { forgejoUser: string; worktree: string; force?: boolean }) => Promise<{ ok: boolean; error?: string; gateFailure?: import('../../../src/application/rebound-kernel.js').GateFailureReason; gateOutput?: { stdout?: string; stderr?: string }; gatekeeperPushedBack?: boolean }>;
  readonly repairReviewPreparationFn?: (_slug: string, _worktree: string, _error: string, _options: { taskFile: string | null; log: (_message: string) => void; error: (_message: string) => void }) => Promise<{ repaired: boolean; blocker?: string }>;
  readonly startReviewLoop?: (_slug: string, _options: { implementer: string; worktree: string; skipReviewPreparation: boolean; onAgentLaunched?: (_agent: string, _phase: 'review' | 'review-response') => Promise<void>; onAutonomousStop?: (_reason: string) => Promise<void> }) => Promise<void>;
  readonly startAgentFn?: (_step: string, _options: { prompt: string; worktree: string; agent: string; slug: string; role: string; sessionPolicy?: unknown }) => Promise<{ agent?: string | null; result?: { status?: number | null } } | undefined>;
  readonly workflowLauncherStatusFn?: (_agent: string) => { supported: boolean; detail?: string; reason?: string };
  readonly log?: (_message: string) => void;
  readonly error?: (_message: string) => void;
}

function reviewPreparationService(slug: string, worktree: string, agent: string, options: ReviewPreparationTestOptions = {}) {
  const validate = options.validateCheckpointsBeforeReviewPreparationFn ?? (async () => ({ ok: true as const }));
  const perform = options.performReviewPreparation ?? (async () => ({ ok: true as const }));
  const repair = options.repairReviewPreparationFn ?? (async () => ({ repaired: false }));
  const review = options.startReviewLoop ?? (async () => {});
  const launch = options.startAgentFn ?? (async () => ({}));
  return new ExecuteReviewPreparationService({
    checkpoints: { async validateBeforeReviewPreparation() { return validate(slug, worktree, { log: options.log, error: options.error }); } },
    reviewPreparation: {
      async run(request) { return perform(slug, { forgejoUser: agent, worktree, force: request.force }); },
      async repairHygiene(request) { return repair(slug, worktree, request.error, { taskFile: request.taskFile, log: request.log, error: request.outputError }); },
    },
    review: { async start(request) { await review(slug, { implementer: agent, worktree, skipReviewPreparation: true, onAgentLaunched: request.onAgentLaunched, onAutonomousStop: request.onAutonomousStop }); } },
    repairLaunch: { available: options.workflowLauncherStatusFn ?? (() => ({ supported: true })), readHead() { return null; }, async launch(request) { return launch('active', { prompt: request.prompt, worktree, agent, slug, role: 'implementer', sessionPolicy: request.sessionPolicy }); } },
    output: { log: options.log ?? (() => {}), error: options.error ?? (() => {}), command: (value) => value, formatSlug: (value) => value, formatAgent: (value) => value },
  });
}

async function runReviewPreparationScenario(slug: string, worktree: string, agent: string, options: ReviewPreparationTestOptions = {}) {
  return reviewPreparationService(slug, worktree, agent, options)
    .run({ slug, worktree, agent, taskFile: options.taskFile ?? null, onAgentLaunched: options.onAgentLaunched, onAutonomousStop: options.onAutonomousStop });
}

// TASK-2377.05 (was test/task-2377.05-handoff-bounce.test.ts)
describe("ReviewPreparation bounce", () => {
  // ---------------------------------------------------------------------------
  // TASK-2377.05 — the two `px active` handoff bounces run through the rebound
  // kernel (SC3 checkpoint validation, SC4 handoff failure, SC8 git-only repair).
  //
  // The typed handoff service is exercised with every boundary injected:
  // checkpoint validation, `performReviewPreparation`, `repairReviewPreparation`, the review loop,
  // and the agent launch seam are all mocks. No agent, git, LLM, or Forgejo is
  // involved.
  // ---------------------------------------------------------------------------

  const SLUG = 'task-2377.05';
  const WORKTREE = '/tmp/worktree-task-2377.05';

  /** Checkpoint gap text the validator emits and the guard treats as relaunchable. */
  const CHECKPOINT_GAP =
    'No checkpoint documents found in /tmp/worktree-task-2377.05/missions/task-2377.05. '
    + "The execute agent must create checkpoint documents (CP-N.md) with a Goal Check table before review preparation.";

  /** A relaunchable gate failure: AutoSendBack, not GitBlockers, not HumanOnly. */
  const GATE_FAILURE =
    'Verification gate failed for area all: `./scripts/verify-local.sh all` exited 1.';

  // ── SC3: checkpoint-validation bounce ───────────────────────────────────────

  test("SC3: checkpoint re-validation passing falls through to performReviewPreparation", async () => {
    let validations = 0;
    let launches = 0;
    let reviewPreparationCalls = 0;
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => {
        validations++;
        return validations === 1 ? { failureReason: { version: 1, code: 'incomplete-evidence', source: 'review-preparation' }, ok: false, error: CHECKPOINT_GAP } : { ok: true };
      },
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      performReviewPreparation: async () => { reviewPreparationCalls++; return { ok: true as const }; },
      startReviewLoop: async () => {},
      log: () => {},
      error: () => {},
    });

    assert.equal(result, true, 'the mission proceeds once checkpoints validate');
    assert.equal(launches, 1, 'one bounce was enough');
    assert.equal(validations, 2, 'the kernel verify re-ran the exact check that failed');
    assert.equal(reviewPreparationCalls, 1, "the fixed outcome falls through to performReviewPreparation");
  });

  test('SC3: two failed re-validations return false after exactly two launches', async () => {
    let launches = 0;
    let validations = 0;
    let reviewPreparationCalls = 0;
    const errors: string[] = [];
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => { validations++; return { failureReason: { version: 1, code: 'incomplete-evidence', source: 'review-preparation' }, ok: false as const, error: CHECKPOINT_GAP }; },
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      performReviewPreparation: async () => { reviewPreparationCalls++; return { ok: true as const }; },
      startReviewLoop: async () => {},
      log: () => {},
      error: (msg: string) => errors.push(msg),
    });

    assert.equal(result, false, 'an exhausted checkpoint bounce strands the mission');
    assert.equal(launches, 2, 'exactly the kernel per-occurrence budget of two launches');
    assert.equal(validations, 4, 'the exhausted bounce performs its final re-validation before operator guidance');
    assert.equal(reviewPreparationCalls, 0, "performReviewPreparation is never reached");
    assert.ok(
      errors.some(msg => msg.includes('Create a checkpoint document')),
      'checkpointValidationNextAction is still emitted on exhaustion',
    );
  });

  test('SC3: a non-relaunchable checkpoint error launches no agent at all', async () => {
    let launches = 0;
    let reviewPreparationCalls = 0;
    const errors: string[] = [];
    // A dirty-worktree checkpoint is GitBlockers — not IncompleteEvidence, and no
    // nextCheckpoint — so the guard declines to call the kernel.
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' },
        ok: false as const,
        error: "Checkpoint documents are uncommitted in the worktree; commit them before review preparation.",
      }),
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      performReviewPreparation: async () => { reviewPreparationCalls++; return { ok: true as const }; },
      startReviewLoop: async () => {},
      log: () => {},
      error: (msg: string) => errors.push(msg),
    });

    assert.equal(result, false, 'a non-relaunchable checkpoint error strands the mission');
    assert.equal(launches, 0, 'no agent is launched');
    assert.equal(reviewPreparationCalls, 0, "performReviewPreparation is never reached");
    assert.ok(errors.length > 0, 'the operator instruction is emitted');
  });

  // ── SC4: handoff-failure bounce ─────────────────────────────────────────────

  test("SC4: a passing performReviewPreparation re-run flows into the gatekeeper-pushback branch", async () => {
    let launches = 0;
    let reviewPreparationCalls = 0;
    let reviewLoopStarted = false;
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
      performReviewPreparation: async () => {
        reviewPreparationCalls++;
        return reviewPreparationCalls === 1
          ? { failureReason: { version: 1, code: 'gate-failed', source: 'review-preparation' }, ok: false, error: GATE_FAILURE, gateOutput: { stdout: 'gate stdout', stderr: 'gate stderr' } }
          : { ok: true, gatekeeperPushedBack: true };
      },
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      startReviewLoop: async () => { reviewLoopStarted = true; },
      log: () => {},
      error: () => {},
    });

    assert.equal(result, true, "the refreshed successful reviewPreparationResult is carried forward");
    assert.equal(launches, 1, 'one bounce was enough');
    assert.equal(reviewPreparationCalls, 2, "the kernel verify re-ran performReviewPreparation");
    assert.equal(reviewLoopStarted, false, 'the refreshed result reaches the gatekeeper-pushback branch');
  });

  test('incomplete criteria bounce with an actionable completion prompt and reverify (TASK-2631)', async () => {
    let reviewPreparations = 0;
    let launches = 0;
    let reviewed = false;
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
      performReviewPreparation: async () => ++reviewPreparations === 1
        ? { failureReason: { version: 1, code: 'incomplete-success-criteria', source: 'review-preparation' }, ok: false, error: "Success criteria 1 are incomplete before review preparation." }
        : { ok: true },
      startAgentFn: async (_step: string, opts: { prompt?: unknown }) => {
        launches++;
        const prompt = typeof opts.prompt === 'function' ? opts.prompt('codex') : String(opts.prompt);
        assert.ok(prompt.includes(`px mission mark-complete --slug ${SLUG} --criterion <index>`));
        assert.ok(prompt.includes('actually verified'));
        return { agent: 'codex', result: { status: 0 } };
      },
      startReviewLoop: async () => { reviewed = true; },
      log: () => {}, error: () => {},
    });
    assert.equal(result, true);
    assert.equal(reviewPreparations, 2);
    assert.equal(launches, 1);
    assert.equal(reviewed, true);
  });

  test('SC4: the kernel carries the captured gate output into the bounce', async () => {
    let promptSeen = '';
    await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
      performReviewPreparation: async () => ({ failureReason: { version: 1, code: 'gate-failed', source: 'review-preparation' },
        ok: false as const, error: GATE_FAILURE, gateOutput: { stdout: 'gate stdout', stderr: 'gate stderr' },
      }),
      startAgentFn: async (_step: string, opts: { prompt?: unknown }) => {
        // Only the first attempt's prompt carries the original gate output; the
        // kernel replaces the diagnostic with the verify re-run's fresher one.
        if (!promptSeen) {
          const slot = opts.prompt;
          promptSeen = typeof slot === 'function' ? slot('codex') : String(slot ?? '');
        }
        return { agent: 'codex', result: { status: 0 } };
      },
      startReviewLoop: async () => {},
      log: () => {},
      error: () => {},
    });

    assert.match(promptSeen, /Verification gate failed/, 'the kernel builds the fix prompt');
    assert.match(promptSeen, /gate stderr/, 'the captured gate output reaches the prompt');
  });

  test("SC4: two failed performReviewPreparation re-runs give exactly two launches and the failure path", async () => {
    let launches = 0;
    let reviewPreparationCalls = 0;
    let reviewLoopStarted = false;
    const errors: string[] = [];
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
      performReviewPreparation: async () => { reviewPreparationCalls++; return { failureReason: { version: 1, code: 'gate-failed', source: 'review-preparation' }, ok: false as const, error: GATE_FAILURE }; },
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      startReviewLoop: async () => { reviewLoopStarted = true; },
      log: () => {},
      error: (msg: string) => errors.push(msg),
    });

    assert.equal(result, false, "an exhausted review preparation bounce strands the mission");
    assert.equal(launches, 2, 'exactly the kernel per-occurrence budget of two launches');
    assert.equal(reviewPreparationCalls, 3, "the initial review preparation plus one verify re-run per attempt");
    assert.equal(reviewLoopStarted, false, 'the review loop is never started');
    assert.ok(
      errors.some(msg => msg.includes("Automated review preparation failed")),
      "the automated-review-preparation-failed error path is taken",
    );
  });

  test("SC4: a HumanOnly classification launches no agent and takes the repairReviewPreparationFn branch", async () => {
    let launches = 0;
    let repairCalls = 0;
    await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
      performReviewPreparation: async () => ({ failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' },
        ok: false as const,
        error: 'ENOSPC: no space left on device while writing the review artifact.',
      }),
      repairReviewPreparationFn: async () => { repairCalls++; return { repaired: false, blocker: 'disk full' }; },
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      startReviewLoop: async () => {},
      log: () => {},
      error: () => {},
    });

    assert.equal(launches, 0, 'a HumanOnly failure never bounces');
    assert.equal(repairCalls, 1, "the git-only repairReviewPreparationFn branch runs instead");
  });

  test('SC4/SC8: a GitBlockers classification takes the git-only repair branch, agent-less', async () => {
    let launches = 0;
    let repairCalls = 0;
    let reviewPreparationCalls = 0;
    const logs: string[] = [];
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
      performReviewPreparation: async () => {
        reviewPreparationCalls++;
        return reviewPreparationCalls === 1
          ? { failureReason: { version: 1, code: 'infrastructure', source: 'review-preparation' }, ok: false, error: "The worktree has uncommitted changes; commit them before review preparation." }
          : { ok: true };
      },
      repairReviewPreparationFn: async () => { repairCalls++; return { repaired: true }; },
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      startReviewLoop: async () => {},
      log: (message: string) => logs.push(message),
      error: () => {},
    });

    assert.equal(launches, 0, 'GitBlockers never bounce to an agent');
    assert.equal(repairCalls, 1, "repairReviewPreparation performs the git-only repair");
    assert.equal(result, true, "the repaired review preparation proceeds");
    assert.ok(logs.some((message) => message.includes("Automated review preparation failed")), "the failed-review preparation operator banner is retained");
    assert.ok(logs.some((message) => message.includes('Attempting post-execute repair')), 'the repair attempt remains visible');
    assert.ok(logs.some((message) => message.includes("Repair successful. Retrying automated review preparation")), 'the retry remains visible');
  });

  test('SC4: structured gate failure reaches the kernel without losing its reason kind', async () => {
    let prompt = '';
    await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
      performReviewPreparation: async () => ({ failureReason: { version: 1, code: 'gate-failed', source: 'review-preparation' },
        ok: false as const,
        error: GATE_FAILURE,
        gateFailure: { kind: 'gate-failure', area: 'unit', command: 'npm test', exitCode: 1, stdout: 'stdout', stderr: 'stderr' },
      }),
      startAgentFn: async (_step, options) => {
        prompt = options.prompt;
        return { agent: 'codex', result: { status: 0 } };
      },
      startReviewLoop: async () => {}, log: () => {}, error: () => {},
    });
    assert.match(prompt, /PRE-REVIEW GATE FAILURE/, 'the typed gate-failure reason selects the gate recovery contract');
  });

  // ── SC5: the budget is per occurrence and nothing is persisted ──────────────

  test("SC5: a second review preparation occurrence in one process starts from a full budget of two", async () => {
    const launchCounts: number[] = [];
    for (const _run of [1, 2]) {
      let launches = 0;
      await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
        validateCheckpointsBeforeReviewPreparationFn: () => ({ ok: true as const }),
        performReviewPreparation: async () => ({ failureReason: { version: 1, code: 'gate-failed', source: 'review-preparation' }, ok: false as const, error: GATE_FAILURE }),
        startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
        startReviewLoop: async () => {},
        log: () => {},
        error: () => {},
      });
      launchCounts.push(launches);
    }
    assert.deepEqual(launchCounts, [2, 2], 'the second occurrence is not starved by the first');
  });

  // ── A declared checkpoint gap is agent hallucination, not infrastructure ────
  //
  // Regression: `validateCheckpointsBeforeHandoff` emits "Declared checkpoint
  // documents are missing before review preparation: CP-2, …" when an agent ends its turn
  // without writing the checkpoints its own mission declared. That text matched no
  // classifier pattern and fell to the catch-all InfraBlocker/HumanOnly default,
  // so the kernel refused to bounce and the mission stranded on manual
  // instructions — even though one relaunch with the named gap fixes it. ADR 0048
  // class 4 ("Incomplete checkpoint evidence") already prescribes auto-send-back;
  // the classifier was simply missing the pattern.

  const DECLARED_GAP =
    "Declared checkpoint documents are missing before review preparation: CP-2, CP-3. "
    + "Create and commit CP-2.md, CP-3.md in /tmp/worktree-task-2377.05/missions/task-2377.05 before review preparation.";

  test('a declared checkpoint gap classifies as IncompleteEvidence, not InfraBlocker', () => {
    const classified = classifyError(DECLARED_GAP, { version: 1, code: 'incomplete-evidence', source: 'review-preparation' });
    assert.equal(classified.failureClass, FailureClass.IncompleteEvidence);
    assert.equal(classified.dispatchAction, DispatchAction.AutoSendBack);
  });

  test('a single-checkpoint gap classifies as IncompleteEvidence too', () => {
    const classified = classifyError(
      "Declared checkpoint documents are missing before review preparation: CP-2. Create and commit CP-2.md before review preparation.", { version: 1, code: 'incomplete-evidence', source: 'review-preparation' }
    );
    assert.equal(classified.dispatchAction, DispatchAction.AutoSendBack);
  });

  test('the new rule does not reclassify real infrastructure blockers', () => {
    for (const infra of [
      'Forgejo authentication failed for the review remote.',
      'connection refused while pushing the review ref',
      'token expired',
    ]) {
      assert.equal(classifyError(infra).dispatchAction, DispatchAction.HumanOnly, infra);
    }
  });

  test('a declared checkpoint gap bounces and continues once the agent writes the checkpoints', async () => {
    let validations = 0;
    let launches = 0;
    let reviewPreparationCalls = 0;
    let reviewLoopStarted = false;
    const result = await runReviewPreparationScenario(SLUG, WORKTREE, 'codex', {
      validateCheckpointsBeforeReviewPreparationFn: () => {
        validations++;
        return validations === 1 ? { failureReason: { version: 1, code: 'incomplete-evidence', source: 'review-preparation' }, ok: false, source: 'recorded', error: DECLARED_GAP, nextCheckpoint: 'CP-2' } : { ok: true };
      },
      startAgentFn: async () => { launches++; return { agent: 'codex', result: { status: 0 } }; },
      performReviewPreparation: async () => { reviewPreparationCalls++; return { ok: true as const }; },
      startReviewLoop: async () => { reviewLoopStarted = true; },
      log: () => {},
      error: () => {},
    });

    assert.equal(launches, 1, 'the gap bounces to the implementer instead of stranding');
    assert.equal(reviewPreparationCalls, 1, "the mission continues to review preparation after the fix verifies");
    assert.ok(reviewLoopStarted, 'and on into the review loop');
    assert.equal(result, true);
  });
});

// TASK-2392 (was test/task-2392-active-lane-repro.test.ts)
describe('Active lane projection', () => {
  const id = missionId('task-2392');
  const repo = repositoryId('task-2392-repro');

  function task(status: string, title: string, labels: string, assignee: string): string {
    return `---\nid: TASK-2392\ntitle: ${title}\nstatus: ${status}\nassignee: [${assignee}]\nlabels: [${labels}]\n---\n`;
  }

  test('task-2392: active task appears in active stage, not backlog', async () => {
    const root = registeredMkdtemp('px-2392-');
    const worktree = path.join(root, 'worktree');
    const writeTask = (dir: string, content: string) => {
      const file = path.join(dir, 'backlog', 'tasks', 'task-2392 - test.md');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, 'utf8');
      return file;
    };
    // The worktree Backlog copy still says backlog; the recorded Mission store
    // is the authority for a started mission's lane.
    writeTask(worktree, task('backlog', 'worktree description wins', 'ai_sdlc, bug', 'custom'));

    const store = await openMigratedMissionStore([fixtureMission('task-2392', {
      repositoryId: repo,
      status: 'active',
      assignee: agentFamily('codex'),
      labels: missionLabels(['bug']),
    })]);
    try {
      const catalog = createRepositoryMissionCatalog({ rootDir: worktree, missionStore: store.store, repositoryId: repo });
      const materializedList = await catalog.loadAllMissions();
      assert.equal(materializedList.length, 1, 'the recorded mission wins over the un-ingested backlog copy');
      const materialized = materializedList[0];
      assert.equal(materialized.status, 'active');

      const card = projectMissionCard(materialized, {
        latestGate: 'not-run', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
      });
      // The mission's planned checkpoint and its recorded evidence survive the projection.
      assert.deepEqual(card.checkpointEvidence.map(entry => entry.name), ['CP-1']);
      assert.deepEqual(card.checkpointEvidence[0].goalCheck.map(row => ({ criterion: row.criterion, evidence: row.evidence })),
        [{ criterion: 'criterion', evidence: 'evidence' }]);
      const projection = buildBoardProjection(
        repo, [card], [], [],
        buildBoardMetrics({
          cumulativeFlow: { series: [], missingHistoryFallback: 'skip' },
          medianStateTimes: { series: [], missingHistoryFallback: 'skip' },
          throughput: { series: [], missingHistoryFallback: 'skip' },
          reviewBounceRate: { series: [], missingHistoryFallback: 'skip' },
        }), [],
      );

      const idsIn = (lane: 'active' | 'backlog') => projection.stages
        .find((stage) => stage.lane === lane)!.cards
        .filter((candidate) => candidate.id === id);
      assert.equal(idsIn('active').length, 1);
      assert.equal(idsIn('backlog').length, 0);
    } finally {
      await store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

test("review preparation evidence and self-review eligibility are pure decisions (TASK-2668.07)", () => {
  const contract = { checkpoints: [], successCriteria: ['one', 'two'], completedSuccessCriteria: [0], draftedInDb: true } satisfies Partial<NonNullable<Parameters<typeof reviewPreparationEvidencePolicy>[0]>>;
  // Coverage is distinct success-criterion identities, not a sum of row counts:
  // a row covers the criterion whose identity its `criterion` field equals.
  assert.deepEqual(reviewPreparationEvidencePolicy(contract), { source: 'missing', incomplete: [2], insufficientRows: false });
  assert.equal(reviewPreparationEvidencePolicy({ ...contract, draftedInDb: false }).source, 'historical');
  assert.deepEqual(reviewPreparationEvidencePolicy({ ...contract, checkpoints: [{ goalCheck: [{ criterion: 'two' }] }] }), { source: 'recorded', incomplete: [2], insufficientRows: true });
  assert.equal(reviewPreparationEvidencePolicy({ ...contract, checkpoints: [{ goalCheck: [{ criterion: 'one' }, { criterion: 'two' }] }], completedSuccessCriteria: [0, 1] }).insufficientRows, false);
  // Two rows across checkpoints that both name the first criterion do not count
  // as coverage for the second: coverage is distinct criterion identities, not a
  // sum of row counts. The old count-based check wrongly returned false here.
  assert.equal(
    reviewPreparationEvidencePolicy({
      ...contract,
      checkpoints: [{ goalCheck: [{ criterion: 'one' }] }, { goalCheck: [{ criterion: 'one' }] }],
      completedSuccessCriteria: [0, 1],
    }).insufficientRows,
    true,
    'repeated rows for one criterion leave another criterion uncovered',
  );
  assert.equal(reviewPreparationBudgetExceeded(3), false);
  assert.equal(reviewPreparationBudgetExceeded(4), true);
  assert.equal(isReviewerPoolExhausted(new AgentPoolExhaustedError('review', 'pool unavailable')), true);
  assert.equal(isReviewerPoolExhausted(new AgentPoolExhaustedError('active', 'exhausted')), false);
  for (const message of ['exhausted', 'No agents available', 'No eligible agents', 'unreadable configuration', 'no working launcher']) {
    assert.equal(isReviewerPoolExhausted(new Error(message)), false);
    assert.equal(isReviewerPoolExhausted(message), false);
  }
});
