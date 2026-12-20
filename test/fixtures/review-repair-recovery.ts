// Composed retained-repair contracts. Cases own independent Git/SQLite roots,
// launch seams and cleanup; acknowledgment and verification have separate owners.
import { randomUUID } from 'node:crypto';
import { WorkflowOperationService } from '../../src/application/workflow-operation-service.js';
import { SqliteWorkflowOperationStore } from '../../src/adapters/sqlite/workflow-operation-store.js';
import { runWorkflowWorker } from '../../src/composition/workflow-operations.js';
import { createReviewLivenessReader } from '../../src/composition/review-liveness.js';
import { it, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { missionVersion } from '../../src/application/domain-ports.js';
import { SqliteMissionStore } from '../../src/adapters/sqlite/mission-store.js';
import { isDbOwnedPxIdentity, missionId, type Mission } from '../../src/domain/mission.js';
import { revokeApprovedDecision, requestReviewIntervention, resumeReview, reviewStatus } from '../../src/domain/review.js';
import { setLogger } from '../../src/application/presentation/cli-format.js';
import { run as runCli } from '../../src/composition/create-cli.js';
import { openRepairFixture, fixturePolicyBinding, seedGit, type RepairFixture } from '../lib/integration-repair-fixture.js';
import { setCommandPathProbe, setLauncherHealthProbe, setWorkflowLaunchPort } from '../../src/adapters/agents/agents.js';
import { RepairCheckpointService } from '../../src/application/repair-checkpoint-service.js';
import { composeProductionCapabilities } from '../../src/composition/production-capabilities.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import { NO_EXECUTION_ACTIVITY } from '../../src/application/recording/execution-activity-recorder.js';
import { agentFamily } from '../../src/domain/agents.js';
import { makeExecutePorts } from './execute-mission-ports.js';
import { emptyBoardRepositories } from '../helpers/empty-board-repositories.js';
import { captureRecoveryEvidence } from '../../src/application/recovery-evidence.js';
import { shellQuote } from '../../src/adapters/process/tmux-launch-scripts.js';
import { registerFixtureCleanup } from '../helpers/fixture-cleanup.js';
import { mkdtemp } from '../helpers/temp-dir.js';
import { reuseFixtureGitReads } from './git-repository.js';

// Keep acknowledgment and verified recovery as separate contracts. Each owns a
// fresh Git/SQLite fixture; neither depends on a preceding test's mutations.
export function registerRetainedRepairCases(phases: readonly ('acknowledgment' | 'recovery' | 'failed-check' | 'new-blocker')[]): void {
  for (const phase of phases) {
    for (const inferred of [false, true]) {
      it(`running CLI ${phase} with ${inferred ? 'inferred' : 'explicit'} slug (TASK-2759)`, { timeout: 10000 }, async t => {
        await retainedRepairCase(phase, inferred, t);
      });
    }
  }
}

type RetainedRepairPhase = 'acknowledgment' | 'recovery' | 'failed-check' | 'new-blocker' | 'settled-descendant';

/** Each gate exits while a quiet child holds its output open until fixture teardown. */
function settledDescendantCommand(t: TestContext): { command: string; releasePipes: () => string[] } {
  const root = mkdtemp('repair-descendant-');
  const script = path.join(root, 'hold-output.sh');
  const releasePipes = () => fs.readdirSync(root).filter(name => name.endsWith('.fifo')).map(name => path.join(root, name));
  registerFixtureCleanup(t, () => {
    if (!fs.existsSync(root)) { return; }
    try {
      for (const pipe of releasePipes()) {
        try {
          const fd = fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
          try { fs.writeSync(fd, '\n'); } finally { fs.closeSync(fd); }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENXIO') { throw error; }
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  // Open the FIFO before forking so a writer can detect the reader as soon as
  // the gate exits. The read timeout is a fallback if the test worker is killed.
  // Give the file-capture poll time to run before the gate exits on either host.
  fs.writeFileSync(script, `pipe="\${0%/*}/$$.fifo"
mkfifo "$pipe" && exec 7<>"$pipe" || exit 1
read -r -t 30 -u 7 &
sleep .15
`);
  return { command: `bash ${shellQuote(script)}`, releasePipes };
}


type ReviewEntry = 'cli' | 'board';

/**
 * Enter review the way a supported caller does: the CLI runs `px review`, the
 * board dispatches a typed `review:submit` through production composition.
 * A refusal or stop is exit 1 for the CLI and a failed dispatch for the board.
 */
export async function enterReviewVia(entry: ReviewEntry, fixture: RepairFixture, store: SqliteMissionStore, messages: string[], invoke: (_args: string[]) => Promise<number>, reviewArgs: readonly string[] = []): Promise<number> {
  if (entry === 'cli') { return await invoke(['review', fixture.slug, ...reviewArgs]); }
  const repos = emptyBoardRepositories();
  const mission = await fixture.load();
  const configuration = resolveConfiguration(process.env);
  const capabilities = composeProductionCapabilities(fixture.worktree, mission.repositoryId,
    { agentBlocklist: repos.blocklistRepo, operationalHistory: repos.historyRepo, boardLaneEvents: repos.laneEventRepo, usage: repos.usageRepo },
    makeExecutePorts().ports, store, NO_EXECUTION_ACTIVITY, undefined, fixture.database,
    { configuration });
  const request = { operationId: randomUUID(), actor: 'board' as const, kind: 'review:submit' as const, missionId: fixture.slug,
    missionStatusAtRequest: mission.status, agent: agentFamily('custom'), capabilities: new Set(['review:submit'] as const) };
  // Only process launch is held in the fixture. The real worker consumes the
  // admitted intent in-process so the provider doubles remain installed.
  if (mission.review?.intervention) {
    const reader = createReviewLivenessReader({ operatorState: { db: fixture.database }, mission }, fixture.worktree, configuration);
    const operations = new SqliteWorkflowOperationStore(fixture.database, mission.repositoryId);
    const admission = new WorkflowOperationService(operations, store, capabilities.commandController,
      { identity: () => { throw new Error('Fixture executes through the workflow worker'); },
        launch: async () => {}, alive: async () => null, stop: async () => false },
      mission.repositoryId, async () => 'custom', async () => {}, undefined, undefined, undefined, undefined, undefined, reader);
    const admitted = await admission.admit(request);
    if (admitted.status === 'accepted') {
      assert.equal(admitted.operation.invocation, undefined);
      assert.equal(admitted.operation.command, 'review:submit');
      assert.equal(admitted.operation.missionId, fixture.slug);
      assert.equal(admitted.operation.reviewOperatorResume?.actor, 'board');
      assert.equal(admitted.operation.actor, 'operator');
      const code = await runWorkflowWorker(admitted.operation.id, fixture.worktree, configuration, true);
      const settled = await operations.get(admitted.operation.id);
      if (code !== 0) { messages.push(settled?.reason ?? 'Workflow did not complete'); }
      return code;
    }
    messages.push(admitted.error?.message ?? admitted.status);
    return 1;
  }
  const result = await capabilities.commandController.dispatch(request);
  if (result.status !== 'completed') { messages.push(result.error?.message ?? result.status); }
  return result.status === 'completed' ? 0 : 1;
}

/** The repair's durable proof: a committed change the policy-selected integration gate can check. */
function commitRepairProof(worktree: string): void {
  fs.writeFileSync(path.join(worktree, 'repaired.txt'), 'ok\n');
  seedGit(worktree, [['add', 'repaired.txt'], ['commit', '-m', 'retained repair']]);
}

/** Seed an interrupted retained repair on an active Mission whose round awaits review (the TASK-2789 shape). */
export async function seedRetainedRepair(phase: RetainedRepairPhase, t: TestContext, withoutReview = false,
  command = phase === 'failed-check' ? 'false' : ':', slug = 'task-repair-recovery') {
  // POMDP owns verification scheduling, so this fixture pins a usable policy; the repair's proof is a
  // committed change the policy-selected integration gate checks.
  const fixture = await openRepairFixture({ slug,
    configuredVerification: phase !== 'recovery', verificationPolicy: fixturePolicyBinding() });
  const priorConfinement = process.env.PARALLIX_NO_BUBBLEWRAP;
  process.env.PARALLIX_NO_BUBBLEWRAP = '1';
  t.after(async () => {
    setWorkflowLaunchPort(null);
    setCommandPathProbe(null);
    setLauncherHealthProbe(null);
    if (priorConfinement === undefined) { delete process.env.PARALLIX_NO_BUBBLEWRAP; }
    else { process.env.PARALLIX_NO_BUBBLEWRAP = priorConfinement; }
    await fixture.close();
  });
  const store = new SqliteMissionStore(fixture.database);
  const original = await fixture.load();
  const bounced = revokeApprovedDecision(original.review!, 1, {
    revokedAt: '2026-10-01T12:00:00Z', revokedBy: 'workflow', reason: 'gate failed',
    cause: { kind: 'review-repair' },
  });
  const stopped = requestReviewIntervention(bounced, {
    requestedAt: '2026-10-01T13:00:00Z', requestedBy: 'workflow', reason: 'REPAIR_EXHAUSTED',
  });
  await store.save({ ...original, status: 'active', rawStatus: 'active', closedAt: null, review: withoutReview ? null : stopped, declaredGates: ['stale-check'] }, missionVersion(await fixture.version()));
  const repair = new RepairCheckpointService(store);
  const opened = await repair.open({ slug: fixture.slug, incidentId: 'interrupted-incident', command, attempt: 3 });
  assert.ok(opened);
  if (!isDbOwnedPxIdentity(slug)) {
    const task = path.join(fixture.worktree, 'backlog', 'tasks', `${slug} - Fixture.md`);
    fs.writeFileSync(task, fs.readFileSync(task, 'utf8').replace('status: ready-for-integration', 'status: active'));
    seedGit(fixture.worktree, [['add', task], ['commit', '-qm', 'persist interrupted repair fixture']]);
  }
  const blocker = { command, diagnostic: 'historical invalid contract', authorityReason: 'operator owns locked checks', proposedCorrection: 'repair stale check reference' };
  await repair.report({ operationId: 'report', missionId: missionId(fixture.slug), capabilities: new Set(['checkpoint:record']), name: opened.name, blocker });
  const stoppedContract = await fixture.load();
  await store.save({ ...stoppedContract, declaredGates: [command] } as Mission, await fixture.version() as never);
  if (phase !== 'acknowledgment') {
    await repair.acknowledgeOperatorResume({ operationId: 'seed-acknowledgment', missionId: missionId(fixture.slug),
      capabilities: new Set(['checkpoint:record']), actor: 'px review operator', occurredAt: '2026-10-01T14:00:00Z' });
    const acknowledged = await fixture.load();
    await store.save({ ...acknowledged, review: acknowledged.review ? resumeReview(acknowledged.review) : null }, missionVersion(await fixture.version()));
  }
  return { fixture, store, repair, opened, blocker, command };
}

export async function retainedRepairCase(phase: RetainedRepairPhase, inferred: boolean, t: TestContext,
  withoutReview = false, entry: 'cli' | 'board' = 'cli', slug?: string): Promise<void> {
  const descendant = phase === 'settled-descendant' ? settledDescendantCommand(t) : null;
  const { fixture, store, repair, opened, blocker, command } = await seedRetainedRepair(phase, t, withoutReview, descendant?.command, slug);
  reuseFixtureGitReads(t, fixture.worktree, fixture.repo);
  const before = await fixture.load();
  const prompts: string[] = [];
  const launches: string[] = [];
  setCommandPathProbe(() => '/fixture-agent');
  setLauncherHealthProbe(() => ({ ok: true as const }));
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => {
    launches.push('act-on-review');
    prompts.push(prompt);
    return { invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
      resultPromise: (async () => {
        if (phase === 'new-blocker') {
          const result = await repair.report({ operationId: 'new-report', missionId: missionId(fixture.slug),
            capabilities: new Set(['checkpoint:record']), name: opened.name,
            blocker: { ...blocker, diagnostic: 'new blocker during repair' } });
          assert.equal(result.status, 'completed');
        }
        return { status: 0, stdout: '', stderr: '' };
      })() };
  });
  const messages: string[] = [];
  const previousLogger = setLogger({ log: text => { messages.push(String(text)); }, error: text => { messages.push(String(text)); } });
  t.after(() => { setLogger(previousLogger); });
  const invoke = (args: string[]) => runCli(inferred && args[0] === 'review' ? args.filter(arg => arg !== fixture.slug) : args, { baseCwd: fixture.worktree, log: text => { messages.push(text); return text; }, error: text => { messages.push(text); return text; } });
  // A launched agent is an automatic invocation and holds no operator authority,
  // so its verdict is a reviewer decision, never the human turn that owes the
  // fixed sequence's integration tests (TASK-2859.17).
  const agentInvoke = (args: string[]) => runCli(args, { operatorInvocation: false, baseCwd: fixture.worktree,
    log: text => { messages.push(text); return text; }, error: text => { messages.push(text); return text; } });
  // The board dispatches the same review entry through production composition;
  // only the launcher and provider boundaries are doubled. A refusal or stop is
  // a failed dispatch, the board's analogue of the CLI's exit 1.
  const enterReview = (): Promise<number> => enterReviewVia(entry, fixture, store, messages, invoke);
  if (phase === 'acknowledgment') {
    assert.equal(await runCli(['review', fixture.slug], {
      operatorInvocation: false, baseCwd: fixture.worktree,
      log: text => { messages.push(text); return text; }, error: text => { messages.push(text); return text; },
    }), 1);
    assert.deepEqual((await fixture.load()).checkpoints.at(-1)?.repair?.blocker, blocker);
    assert.equal(launches.length, 0, 'automatic continuation cannot acknowledge the stop');
    messages.length = 0;
    // An interrupted checkpoint without retained diagnostics must fail before launch.
    assert.equal(await invoke(['review', fixture.slug]), 1, messages.join('\n'));
    assert.equal(launches.length, 0);
    assert.match(messages.join('\n'), /Retained evidence unavailable/);
    const after = await fixture.load();
    const acknowledged = after.checkpoints.at(-1)!.repair!;
    assert.deepEqual(before.checkpoints.at(-1)!.repair?.authorizedGates, ['stale-check']);
    assert.deepEqual(acknowledged.authorizedGates, [':']);
    assert.deepEqual(acknowledged.authorizedCriteria, after.successCriteria);
    assert.equal(acknowledged.blocker, undefined);
    assert.deepEqual(acknowledged.acknowledgedBlocker, blocker);
    assert.equal(acknowledged.acknowledgedBy, 'px review operator');
    assert.ok(Number.isFinite(Date.parse(acknowledged.acknowledgedAt!)));
    assert.deepEqual(after.checkpoints.at(-1)!.goalCheck, before.checkpoints.at(-1)!.goalCheck);
    assert.equal(after.review?.intervention ?? null, null, 'direct entry clears the operator stop');
    assert.equal(after.checkpoints.at(-1)?.repair?.evidenceRecorded, false);
    assert.equal(after.checkpoints.at(-1)?.repair?.verified, false);
    if (withoutReview) {
      assert.equal(after.review, null, 'acknowledgment never fabricates a Review or approval');
      assert.doesNotMatch(messages.join('\n'), /no valid Review|--push|push.*PR/i);
    } else {
      const priorDecision = after.review?.rounds[0].decision;
      assert.equal(priorDecision?.kind, 'approved');
      assert.equal(priorDecision?.kind === 'approved' && priorDecision.revocation?.reason, 'gate failed');
      assert.equal(reviewStatus(after.review!), 'awaiting-review', 'acknowledgment supplies no approval');
    }

    t.diagnostic(`CLI recovery refused missing diagnostics before launch; ${opened.name}/interrupted-incident retained, evidenceRecorded=false, verified=false; operator stop cleared.`);

    messages.length = 0;
    assert.equal(await invoke(['review', fixture.slug, '--submit']), 1);
    assert.ok(messages.join('\n').includes('checkpoint evidence is missing'), messages.join('\n'));
    assert.ok(messages.join('\n').includes(opened.name), messages.join('\n'));
    assert.equal(launches.length, 0, 'first entry cannot bypass retained repair through --submit (TASK-2822 F1)');
    const refused = await fixture.load();
    assert.deepEqual(refused.checkpoints, after.checkpoints, 'refusal adds no checkpoint or retry budget');
    assert.deepEqual(refused.review, after.review, 'refusal fabricates no Review or approval');
    t.diagnostic(`Missing ${opened.name} evidence prevents any launch; original incident, checkpoints and budget are unchanged.`);
    await assert.rejects(repair.verify(fixture.slug, opened.name), /fresh authorized evidence/);
    return;
  }
  // Start independently at the acknowledged, unverified repair boundary.
  await assert.rejects(repair.verify(fixture.slug, opened.name), /fresh authorized evidence/);
  assert.equal(await invoke(['checkpoint', 'record', '--slug', fixture.slug, '--name', opened.name,
    '--criterion', 'feature ships', '--evidence', 'feature.txt', '--next', 'Run authorized checks, then independent review']), 0);
  const recorded = await fixture.load();
  assert.equal(recorded.checkpoints.at(-1)?.repair?.evidenceRecorded, true);
  assert.equal(recorded.checkpoints.at(-1)?.repair?.verified, false, 'recorded evidence is not harness verification');
  assert.equal(recorded.checkpoints.at(-1)?.repair?.incidentId, 'interrupted-incident');
  t.diagnostic('Real checkpoint record accepted fresh evidence and retained incident authority; it did not synthesize verification or approval.');
  const captured = captureRecoveryEvidence({ missionId: fixture.slug, cwd: fixture.worktree,
    command, capturedRevision: fixture.approvedRevision, signal: null, exitCode: 1, stdout: 'original interrupted check', stderr: 'original gate failure' });
  assert.equal(captured.ok, true);
  if (descendant) {
    await settledDescendantContinuation({ fixture, opened, before, launches, invoke, agentInvoke,
      releasePipes: descendant.releasePipes, messages, t });
    return;
  }
  // A no-op agent cannot turn even a passing check into checkpoint proof.
  messages.length = 0;
  assert.equal(await enterReview(), 1, messages.join('\n'));
  if (phase === 'new-blocker') {
    const after = await fixture.load();
    assert.equal(launches.length, 1, 'new blocker stops the finite repair before another agent');
    assert.equal(after.checkpoints.at(-1)?.repair?.blocker?.diagnostic, 'new blocker during repair');
    assert.equal(after.checkpoints.at(-1)?.repair?.verified, false);
    assert.notEqual(reviewStatus(after.review!), 'approved');
    assert.match(messages.join('\n'), /new blocker during repair/);
    t.diagnostic('New blocker retained with diagnostics; exit 1, no reviewer or approval.');
    return;
  }
  if (phase === 'failed-check') {
    const after = await fixture.load();
    assert.equal(launches.length, 2, 'failed exact check spends only the finite repair budget');
    assert.equal(after.status, 'active');
    assert.equal(reviewStatus(after.review!), 'awaiting-review');
    assert.equal(after.checkpoints.at(-1)?.repair?.verified, false);
    assert.ok(prompts.every(prompt => prompt.includes('REPAIR AUTHORITY')));
    t.diagnostic('Exact false check failed despite agent exit 0: two repair launches, active/awaiting-review, no reviewer or approval.');
    return;
  }
  assert.deepEqual(launches, ['act-on-review', 'act-on-review'], messages.join('\n'));
  assert.match(prompts[0], /original gate failure/);
  assert.ok(prompts.every(prompt => prompt.includes('REPAIR AUTHORITY')));
  assert.ok(messages.join('\n').includes(`Record fix evidence for ${opened.name} before rerunning its authorized gate.`));
  const noOp = await fixture.load();
  assert.equal(noOp.checkpoints.at(-1)?.name, opened.name);
  assert.equal(noOp.checkpoints.at(-1)?.repair?.verified, false);
  assert.notEqual(reviewStatus(noOp.review!), 'approved');
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => ({
    invocation: { command: 'fixture-reviewer', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      if (prompt.includes('REPAIR AUTHORITY')) {
        launches.push('repair');
        commitRepairProof(worktree ?? fixture.worktree);
        assert.equal(await agentInvoke(['checkpoint', 'record', '--slug', fixture.slug, '--name', opened.name,
          '--criterion', 'feature ships', '--evidence', 'feature.txt', '--next', 'Independent review']), 0);
        return { status: 0, stdout: '', stderr: '' };
      }
      assert.match(prompt, /^Mode: review\./m, "only independent reviewer work is allowed after repaired review preparation");
      launches.push('review');
      const mission = await fixture.load();
      assert.equal(await agentInvoke(['review', '--submit-review', 'approve', '--slug', fixture.slug,
        '--actor', mission.review!.rounds.at(-1)!.reviewer, '--message', 'Fixture repair reviewed']), 0);
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  assert.equal(await enterReview(), 0, messages.join('\n'));
  assert.equal((await fixture.load()).checkpoints.at(-1)?.repair?.verified, true);
  assert.deepEqual(launches, ['act-on-review', 'act-on-review', 'repair', 'review']);
  assert.equal(reviewStatus((await fixture.load()).review!), 'approved');
  t.diagnostic("After valid evidence, inferred review passed review preparation and launched the independent reviewer; approval came only from its explicit verdict.");
}

/**
 * TASK-2806: the repair agent and every verification child exit, but a quiet
 * background process inherited the check's output. The inferred review coordinator
 * must still reach its next durable lifecycle action without px stop, and must
 * neither signal that process nor launch extra workers or synthesize approval.
 */
async function settledDescendantContinuation({ fixture, opened, before, launches, invoke, agentInvoke, releasePipes, messages, t }: {
  fixture: Awaited<ReturnType<typeof openRepairFixture>>; opened: { name: string }; before: Mission; launches: string[];
  invoke: (_args: string[]) => Promise<number>; agentInvoke: (_args: string[]) => Promise<number>;
  releasePipes: () => string[]; messages: string[]; t: TestContext;
}): Promise<void> {
  setWorkflowLaunchPort(({ prompt, worktree }: { prompt: string; worktree?: string }) => ({
    invocation: { command: 'fixture-agent', args: [], options: { cwd: worktree } },
    resultPromise: (async () => {
      if (prompt.includes('REPAIR AUTHORITY')) {
        launches.push('repair');
        commitRepairProof(worktree ?? fixture.worktree);
        assert.equal(await agentInvoke(['checkpoint', 'record', '--slug', fixture.slug, '--name', opened.name,
          '--criterion', 'feature ships', '--evidence', 'feature.txt', '--next', 'Independent review']), 0);
        return { status: 0, stdout: '', stderr: '' };
      }
      assert.match(prompt, /^Mode: review\./m, 'only independent reviewer work is allowed after repaired handoff');
      launches.push('review');
      const mission = await fixture.load();
      assert.equal(await agentInvoke(['review', '--submit-review', 'approve', '--slug', fixture.slug,
        '--actor', mission.review!.rounds.at(-1)!.reviewer, '--message', 'Fixture repair reviewed']), 0);
      return { status: 0, stdout: '', stderr: '' };
    })(),
  }));
  messages.length = 0;
  assert.equal(await invoke(['review', fixture.slug]), 0, messages.join('\n'));
  const after = await fixture.load();
  assert.deepEqual(launches, ['repair', 'review'], 'one repair and one independent reviewer; no duplicate worker');
  assert.equal(after.checkpoints.at(-1)?.repair?.verified, true);
  assert.equal(reviewStatus(after.review!), 'approved', 'approval came only from the explicit reviewer verdict');
  assert.equal(after.status, 'review', 'the approved revision with passing checks still needs the human decision');
  assert.equal(after.review?.intervention, null, 'no operator stop was requested');
  assert.deepEqual(after.checkpoints.slice(0, before.checkpoints.length).map(cp => cp.name), before.checkpoints.map(cp => cp.name));
  assert.deepEqual(after.review!.rounds.slice(0, before.review!.rounds.length - 1), before.review!.rounds.slice(0, -1), 'decided rounds are unchanged');
  const pipes = releasePipes();
  assert.ok(pipes.length >= 2, 'retained verification and handoff both ran the exact check');
  for (const pipe of pipes) {
    assert.doesNotThrow(() => fs.closeSync(fs.openSync(pipe, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK)),
      `check descendant for ${path.basename(pipe)} must still hold its release pipe open`);
  }
  t.diagnostic(`Coordinator returned with ${pipes.length} quiet check descendants still alive; one repair, one reviewer, approval by verdict.`);
}
