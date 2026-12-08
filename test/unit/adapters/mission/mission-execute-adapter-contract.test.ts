import { DEFAULT_CONFIGURATION } from '../../../../src/application/ports/configuration.js';
import { missionId } from '../../../../src/domain/mission.js';
import { repositoryId } from '../../../../src/domain/repository.js';
import { fixtureMission } from '../../../fixtures/mission-builders.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { missionVersion, type MissionTransitionStore } from '../../../../src/application/domain-ports.js';
import type { ExecuteMissionRuntime } from '../../../../src/adapters/mission/execute-mission-adapters.js';
import type { ExecuteMissionRequest } from '../../../../src/application/execute-mission-service.js';
// Mission execute adapter contract: agent execution adapters and characterization of the execute
// launch path through the real adapters.
//
// Behavior-owned suite (TASK-2622.07). Legacy case names are unchanged; each section keeps its
// historical task provenance and the legacy file it replaced.
//   Execute Mission adapters: no task ID in the legacy file
//   Execute Mission characterization: no task ID in the legacy file

import fs from 'node:fs';
import { mkdtemp } from '../../../helpers/temp-dir.js';
import path from 'node:path';
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { setCommandPathProbe, setLauncherHealthProbe } from '../../../../src/adapters/agents/agents.js';
import { createDefaultExecuteMissionRuntime, createExecuteMissionPorts, MissionWorkspaceAdapter, AgentExecutionAdapter, ExecuteTelemetryAdapter } from '../../../../src/adapters/mission/execute-mission-adapters.js';
import { ExecuteMissionService } from '../../../../src/application/execute-mission-service.js';
import { fakeReviewLoopPorts } from '../../../helpers/review-loop-ports.js';
import { agentRouteKey } from '../../../../src/domain/agents.js';

// no task ID in the legacy file (was test/execute-mission-adapters.test.ts)
describe('Execute Mission adapters', () => {

  test('malformed agent configuration rejects admission without exiting its host (TASK-2750)', t => {
    const root = mkdtemp('workflow-config-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, 'agents.json');
    fs.writeFileSync(file, '{invalid');
    const exit = t.mock.method(process, 'exit', () => { throw new Error('host exited'); });
    const runtime = createDefaultExecuteMissionRuntime();
    assert.throws(() => runtime.readAgentConfig(file, { mergeLocal: false }), {
      code: 'WORKFLOW_AGENT_CONFIG_INVALID',
    });
    assert.equal(exit.mock.callCount(), 0);
  });


  // Adapter-level contract for the execute mechanism set. The workflow ordering
  // itself is covered by the Execute Mission characterization section of this suite, which
  // drives these same adapters end to end.
  function runtimeStub(overrides: Partial<ExecuteMissionRuntime> = {}): ExecuteMissionRuntime {
    return {
      preflight() { return { pass: true }; },
      resolveWorktree() { return '/worktree'; },
      resolveTaskFile() { return { ok: true as const, taskFile: '/worktree/task.md', matches: ['/worktree/task.md'] }; },
      buildCheckpointContext() { return 'CP-5'; },
      async resolveExecutionContext() { return null; },
      resolveMutationContext(slug, root) { return { ok: true, context: missionExecutionContext({ missionId: slug, missionWorktree: root }) }; },
      readAgentConfig() { return { steps: { active: { eligible: ['codex'], selection: 'random' } } }; },
      buildExecutePrompt() { return 'execute prompt'; },
      async selectLaunchAndRecord() { return { agent: 'codex', result: { status: 0 }, rebaseDeferred: false }; },
      enforceExecuteCommitSafety() {},
      getTaskStatus() { return 'active'; },
      recordActiveStats() {},
      resolveStageTelemetry() { return null; },
      resolveReviewActionLimit() { return 40; },
      async validateCheckpointsBeforeReviewPreparation() { return { ok: true as const }; },
      async performReviewPreparation() { return { ok: true as const }; },
      async repairReviewPreparation() { return { repaired: false }; },
      // The review loop itself is not exercised here: a held controller fence
      // makes the application loop decline immediately.
      reviewLoopMechanisms: () => fakeReviewLoopPorts({ lock: { tryAcquire: () => false, release: () => {} } }).ports,
      ...overrides,
    };
  }

  const transitionStore: MissionTransitionStore = {
    async load() { return { kind: 'missing' as const }; },
    async save() { return missionVersion(1); },
    async saveWithTransition() { return missionVersion(1); },
  };

  test('execute mission ports use the injected mission transition store identity', () => {
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub());
    assert.strictEqual(ports.missionTransitions, transitionStore);
  });

  test('execute mission ports refuse construction without a mission transition store', () => {
    assert.throws(
      // @ts-expect-error Intentional invalid composition: execution requires a transition store.
      () => createExecuteMissionPorts('/repo', {}, runtimeStub()),
      { message: 'composition must supply a mission transition store' },
    );
  });

  test('each execute mechanism port is a distinct narrow adapter', () => {
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub());
    assert.ok(ports.workspace instanceof MissionWorkspaceAdapter);
    assert.ok(ports.agentExecution instanceof AgentExecutionAdapter);
    assert.ok(ports.telemetry instanceof ExecuteTelemetryAdapter);
    assert.ok(ports.checkpointValidation);
    assert.ok(ports.reviewPreparationExecution);
    assert.ok(ports.autonomousReview);
  });

  test('workspace adapter runs the execute preflight quiet (routine PASS diagnostics suppressed)', async () => {
    let capturedOpts: { value: Parameters<ExecuteMissionRuntime['preflight']>[1] | undefined } = { value: undefined };
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      // missionStart([slug], { returnResult, quiet }) — options are the 2nd arg.
      preflight(_args, options) { capturedOpts.value = options; return { pass: true }; },
    }));
    assert.equal(await ports.workspace.preflight('task-1'), true);
    assert.ok(capturedOpts.value != null);
    assert.equal(capturedOpts.value.returnResult, true);
    assert.ok(capturedOpts.value != null);
    assert.equal(capturedOpts.value.quiet, true, 'active preflight must be quiet so the operator story leads with mission/implementer');
  });

  test('workspace preflight delegates worktree resolution to the preflight mechanism', async () => {
    let capturedOpts: { value: Parameters<ExecuteMissionRuntime['preflight']>[1] | undefined } = { value: undefined };
    const ports = createExecuteMissionPorts('/lead-worktree', { missionTransitionStore: transitionStore }, runtimeStub({
      preflight(_args, options) { capturedOpts.value = options; return { pass: true }; },
    }));
    await ports.workspace.preflight('task-1');
    assert.ok(capturedOpts.value != null);
    assert.equal(capturedOpts.value.returnResult, true);
    assert.ok(capturedOpts.value != null);
    assert.equal(capturedOpts.value.quiet, true, 'active preflight must be quiet so the operator story leads with mission/implementer');
    // The mission worktree the preflight validates against is resolved inside
    // the preflight mechanism (startupPreflight) from the slug, so the adapter
    // stays a single quiet port call with no worktree-scoped callbacks.
    assert.ok(capturedOpts.value != null);
    assert.equal(typeof capturedOpts.value.cwdFn, 'undefined', 'worktree resolution lives in the preflight mechanism');
    assert.ok(capturedOpts.value != null);
    assert.equal(typeof capturedOpts.value.getCurrentBranchFn, 'undefined');
    assert.ok(capturedOpts.value != null);
    assert.equal(typeof capturedOpts.value.findMissionDirFn, 'undefined');
  });

  test('workspace adapter maps a failed preflight and an unresolved worktree to falsy verdicts', async () => {
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      preflight() { return { pass: false }; },
      resolveWorktree() { return null; },
    }));
    assert.equal(await ports.workspace.preflight('task-1'), false);
    assert.equal(await ports.workspace.resolveWorktree('task-1'), null);
  });

  test('agent execution adapter keeps the file agent config and applies operator blocklist rows at selection', async () => {
    const blocklist = { codex: { agent: 'codex', blocked: true, until: '9999-12-31 23' } };
    const ports = createExecuteMissionPorts(
      '/repo',
      { missionTransitionStore: transitionStore, operatorBlocklist: blocklist },
      runtimeStub({
        async selectLaunchAndRecord(opts) {
          launched.push(opts.runtimeBlocklist);
          return { agent: 'codex', result: { status: 0, agentConfig: opts.agentConfig }, rebaseDeferred: false };
        },
      }),
    );
    const launched: unknown[] = [];
    const plan = await ports.agentExecution.prepare({ slug: 'task-1', worktree: '/worktree' });
    assert.deepEqual(plan.agentConfig, { steps: { active: { eligible: ['codex'], selection: 'random' } } });
    await ports.agentExecution.launch({ slug: 'task-1', worktree: '/worktree', plan, taskResolution: { ok: true, taskFile: '/worktree/task.md', matches: [] }, preselectedAgent: null } as never);
    assert.deepEqual(launched, [blocklist], 'launch preselection consults the same persisted rows');
    assert.equal(plan.prompt, 'execute prompt');
    assert.equal(await ports.agentExecution.eligible('codex'), false, 'operator blocks prevent retention');
  });

  test('agent execution adapter consumes the recorded brief and gates for launch', async () => {
    const brief = {
      goal: 'Persist the mission brief', why: 'Restart-safe launch needs it.',
      scope: 'Mission aggregate only.', outOfScope: ['A document blob'],
    };
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      async resolveExecutionContext() {
        return { brief, declaredGates: ['./scripts/verify-local.sh all'], latestCheckpoint: null };
      },
      buildExecutePrompt(_slug: string, launchContext: string) { return `prompt:${launchContext}`; },
    }));
    const plan = await ports.agentExecution.prepare({ slug: 'task-1', worktree: '/worktree' });
    assert.match(plan.prompt, /Recorded mission state/);
    assert.match(plan.prompt, /Mission goal: Persist the mission brief/);
    assert.match(plan.prompt, /Out of scope: A document blob/);
    assert.match(plan.prompt, /Declared gates: \.\/scripts\/verify-local\.sh all/);
  });

  test('agent execution adapter identifies a persisted wave child as having no Backlog mirror (PX-0030-F6)', async () => {
    const child = fixtureMission('task-3000.01', { waveParentId: missionId('task-3000') });
    const childStore: MissionTransitionStore = {
      ...transitionStore,
      async load() { return { kind: 'found' as const, mission: child, version: missionVersion(1) }; },
    };
    let promptOptions: { rootDir?: string; dbOwnedNoMirror?: boolean } | undefined;
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: childStore }, runtimeStub({
      buildExecutePrompt(_slug, _context, options) { promptOptions = options; return 'execute prompt'; },
    }));

    await ports.agentExecution.prepare({ slug: 'task-3000.01', worktree: '/worktree' });
    assert.deepEqual(promptOptions, { rootDir: '/worktree', dbOwnedNoMirror: true });
  });

  test('agent execution adapter falls back to the checkpoint context when no brief is recorded', async () => {
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      async resolveExecutionContext() { return null; },
      buildExecutePrompt(_slug: string, launchContext: string) { return `prompt:${launchContext}`; },
    }));
    const plan = await ports.agentExecution.prepare({ slug: 'task-1', worktree: '/worktree' });
    assert.match(plan.prompt, /prompt:CP-5/);
  });

  test('agent execution adapter launches without MISSION.md or checkpoint files when a brief is recorded', async () => {
    // buildCheckpointContext would normally read checkpoint files; the recorded
    // path must make launch succeed with no file round trip. resolveExecutionContext
    // resolves from the store, so no mission dir is required.
    const brief = {
      goal: 'Resume without files', why: 'Recorded facts are authoritative.',
      scope: 'Aggregate only.', outOfScope: [],
    };
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      async resolveExecutionContext() { return { brief, declaredGates: [], latestCheckpoint: null }; },
      buildCheckpointContext() { throw new Error('must not read checkpoint files when context is persisted'); },
      buildExecutePrompt(_slug: string, launchContext: string) { return `prompt:${launchContext}`; },
    }));
    const plan = await ports.agentExecution.prepare({ slug: 'task-1', worktree: '/worktree' });
    assert.match(plan.prompt, /Mission goal: Resume without files/);
  });

  test('agent execution adapter leaves the file agent config untouched without a blocklist overlay', async () => {
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub());
    const plan = await ports.agentExecution.prepare({ slug: 'task-1', worktree: '/worktree' });
    assert.deepEqual(plan.agentConfig, { steps: { active: { eligible: ['codex'], selection: 'random' } } });
  });

  test('agent execution adapter selects before launch without probing a launcher', async () => {
    setCommandPathProbe(() => '/bin/true');
    setLauncherHealthProbe(() => { throw new Error('prepare must not probe a launcher'); });
    try {
      const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
        readAgentConfig() { return { steps: { active: { eligible: ['codex'], selection: 'random' } } }; },
      }));
      assert.equal(await ports.agentExecution.select?.('task-1'), 'codex');
      assert.equal(await ports.agentExecution.eligible('codex'), true);
      assert.equal(await ports.agentExecution.eligible('custom'), false);
      assert.equal((await ports.agentExecution.prepare({ slug: 'task-1', worktree: '/worktree' })).agent, undefined);
    } finally {
      setCommandPathProbe(null);
      setLauncherHealthProbe(null);
    }
  });

  test('family-only active preselection uses mission worktree mappings and blocks (px-0097.07 F28, F29)', async t => {
    const root = mkdtemp('execute-mapped-preselection-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const worktree = path.join(root, 'mission');
    fs.mkdirSync(worktree);
    const primary = { agent: 'opencode', provider: 'one', model: 'main' };
    const target = { agent: 'pi', provider: 'two', model: 'alternate' };
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
      routes: [primary, target], models: { opencode: 'one/main' },
      routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
    } } }));
    setCommandPathProbe(() => '/bin/true');
    setLauncherHealthProbe(() => ({ ok: true }));
    t.after(() => { setCommandPathProbe(null); setLauncherHealthProbe(null); });
    const ports = createExecuteMissionPorts(root, {
      missionTransitionStore: transitionStore, operatorBlocklist: { opencode: { agent: 'opencode', blocked: true } },
    }, runtimeStub({
      resolveWorktree() { return worktree; },
      readAgentConfig(_file, options) {
        return { steps: { active: { eligible: ['opencode'] } }, blocklist: { pi: options?.worktree !== worktree } };
      },
    }));
    assert.equal(await ports.agentExecution.select?.('task-1'), primary.agent);
  });

  test('active retention honors configured operator override (TASK-2793)', async () => {
    const ports = createExecuteMissionPorts('/repo', {
      missionTransitionStore: transitionStore,
      configuration: { ...DEFAULT_CONFIGURATION, agents: { ...DEFAULT_CONFIGURATION.agents, override: 'custom' } },
    }, runtimeStub({ readAgentConfig() { return { steps: { active: { eligible: ['codex', 'custom'] } } }; } }));
    assert.equal(await ports.agentExecution.eligible('codex'), false);
    assert.equal(await ports.agentExecution.eligible('custom'), true);
    assert.equal(await ports.agentExecution.select?.('task-1'), 'custom');
  });

  test('agent execution adapter reports launcher errors and exit status as raw facts', async () => {
    const errored = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      async selectLaunchAndRecord() { return { agent: 'codex', result: { status: null, error: new Error('launcher exploded') }, rebaseDeferred: false }; },
    }));
    const failedLaunch = await errored.agentExecution.launch({
      slug: 'task-1', worktree: '/worktree', plan: { prompt: 'p', agentConfig: {} },
      taskResolution: { ok: true, taskFile: '/worktree/task.md' }, preselectedAgent: 'codex',
    });
    assert.equal(failedLaunch.errored, true);
    assert.equal(failedLaunch.errorMessage, 'launcher exploded');
    assert.equal(failedLaunch.exitStatus, null);

    const nonZero = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      async selectLaunchAndRecord() { return { agent: 'codex', result: { status: 7 }, rebaseDeferred: true }; },
    }));
    const statusLaunch = await nonZero.agentExecution.launch({
      slug: 'task-1', worktree: '/worktree', plan: { prompt: 'p', agentConfig: {} },
      taskResolution: { ok: true, taskFile: '/worktree/task.md' }, preselectedAgent: 'codex',
    });
    assert.equal(statusLaunch.errored, false);
    assert.equal(statusLaunch.errorMessage, null);
    assert.equal(statusLaunch.exitStatus, 7);
    assert.equal(statusLaunch.rebaseDeferred, true);
  });

  test('telemetry adapter derives the stage window and duration without a configured-model fallback', async () => {
    const recorded: Parameters<ExecuteMissionRuntime['recordActiveStats']>[0][] = [];
    const windows: Parameters<ExecuteMissionRuntime['resolveStageTelemetry']>[0][] = [];
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      recordActiveStats(record) { recorded.push(record); },
      resolveStageTelemetry(options) { windows.push(options); return null; },
    }));
    await ports.telemetry.recordLaunchTelemetry({
      slug: 'task-1',
      worktree: '/worktree',
      agent: 'codex',
      launch: {
        agent: 'codex', rebaseDeferred: false, errored: false, errorMessage: null, exitStatus: 0,
        detail: { runId: 'execute-codex-a1-missionrun', startedAt: '2026-07-20T10:00:00Z', endedAt: '2026-07-20T10:03:00Z' },
      },
    });
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].implementer, 'codex');
    assert.equal(recorded[0].runId, 'execute-codex-a1-missionrun');
    assert.equal('model' in recorded[0], false);
    assert.equal(recorded[0].durationMinutes, 3);
    assert.equal(windows[0].sinceMs, Date.parse('2026-07-20T10:00:00Z'));
  });

  test('review preparation adapter forwards the resolved context and optional route and returns the pipeline verdict', async () => {
    const seen: Parameters<ExecuteMissionRuntime['performReviewPreparation']>[] = [];
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      async performReviewPreparation(...args) { seen.push(args); return { ok: false as const }; },
    }));
    const executionContext = missionExecutionContext({ missionId: 'task-1', missionWorktree: '/worktree' });
    for (const agentRoute of [undefined, { agent: 'codex', provider: 'openai', model: 'pinned-model' }]) {
      const verdict = await ports.reviewPreparationExecution.run({ slug: 'task-1', worktree: '/worktree', agent: 'codex', agentRoute });
      assert.equal(verdict.ok, false);
      assert.deepEqual(seen.pop(), ['task-1', { forgejoUser: 'codex', agentRoute, executionContext, force: undefined, operatorInvocation: undefined }]);
    }
    // A direct operator entry forwards its invocation so review preparation can
    // reconcile a moved checkout under an open round (TASK-2888).
    await ports.reviewPreparationExecution.run({ slug: 'task-1', worktree: '/worktree', agent: 'codex', operatorInvocation: true });
    assert.equal((seen.pop()![1] as { operatorInvocation?: boolean }).operatorInvocation, true);
  });

  test('review preparation forwards explicit pin intent independently of the actual family (px-0097.07 F16)', async () => {
    const primary = { agent: 'opencode', provider: 'local', model: 'primary' };
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      async performReviewPreparation(_slug, options) {
        assert.equal(options.forgejoUser, 'pi');
        assert.equal(options.pinnedAgent, true);
        assert.deepEqual(options.mappedPrimary, primary);
        return { ok: true };
      },
    }));
    assert.equal((await ports.reviewPreparationExecution.run({
      slug: 'task-1', worktree: '/worktree', agent: 'pi', pinnedAgent: true, mappedPrimary: primary,
    })).ok, true);
  });

  test('execute preselection uses the normalized policy family for mappings (px-0097.07 F18)', async t => {
    const worktree = mkdtemp('mapped-execute-policy-');
    const primary = { agent: 'opencode', provider: 'local', model: 'primary' };
    const target = { agent: 'pi', provider: 'local', model: 'fallback' };
    fs.writeFileSync(path.join(worktree, 'workflow.config.json'), JSON.stringify({ adapters: { agents: {
      models: { opencode: 'local/primary' }, routes: [primary, target],
      routeFallbacks: { [agentRouteKey(primary)]: agentRouteKey(target) },
    } } }));
    setCommandPathProbe(name => name);
    setLauncherHealthProbe(() => ({ ok: true }));
    t.after(() => { setCommandPathProbe(null); setLauncherHealthProbe(null); });
    const adapter = new AgentExecutionAdapter(runtimeStub({
      resolveWorktree: () => worktree,
      readAgentConfig: () => ({ steps: { active: { eligible: [' opencode '] } } }),
    }), transitionStore, { opencode: { agent: 'opencode', blocked: true } }, null, DEFAULT_CONFIGURATION, worktree);
    assert.equal(await adapter.select('task-1'), primary.agent);
  });

  test('review preparation rejects an inconsistent mutation context before the pipeline', async () => {
    let called = false;
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      resolveMutationContext: () => ({ ok: true, context: missionExecutionContext({ missionId: 'task-other', missionWorktree: '/worktree' }) }),
      async performReviewPreparation() { called = true; return { ok: true as const }; },
    }));
    const verdict = await ports.reviewPreparationExecution.run({ slug: 'task-1', worktree: '/worktree', agent: 'codex' });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'mutation-context-unavailable');
    assert.equal(called, false);
  });

  test('nested review returns its blocker to execute and releases the review controller (PX-0095.11)', async () => {
    const slug = 'task-1';
    const reason = `Review entry for ${slug} is waiting for a completed rebase. Run px rebase ${slug} before retrying.`;
    const stops: string[] = [];
    let releases = 0;
    const ports = createExecuteMissionPorts('/repo', { missionTransitionStore: transitionStore }, runtimeStub({
      reviewLoopMechanisms: (_slug, _target, bindings) => fakeReviewLoopPorts({
        slug,
        lock: { tryAcquire: () => true, release: () => { releases++; } },
        preReview: { isRebasePaused: () => true },
        output: {
          onAutonomousStop: bindings?.onAutonomousStop,
          exit: bindings?.exit ?? (() => { throw new Error('Review attempted to exit the execute process'); }),
        },
      }).ports,
    }));

    await assert.rejects(ports.autonomousReview.start({ slug, worktree: '/worktree', implementer: 'codex',
      onAutonomousStop: async diagnostic => { stops.push(diagnostic); },
    }), { message: reason });
    assert.deepEqual(stops, [reason]);
    assert.equal(releases, 1);
  });
});

// no task ID in the legacy file (was test/execute-mission-characterization.test.ts)
describe('Execute Mission characterization', () => {

  // Characterization suite for the execute (`px active`) workflow.
  //
  // Every assertion below describes observable behavior of the workflow, not of
  // a particular class. `buildExecuteWorkflow` is the ONLY construction-aware
  // part of this file: TASK-2332.04 moves the sequencing from
  // `LegacyActiveAdapter` into an application-owned `ExecuteMission` use case,
  // and the contract of that move is that only this factory changes while every
  // expectation below stays byte-identical.
  function buildExecuteWorkflow(
    runtime: ExecuteMissionRuntime,
    missionTransitionStore: MissionTransitionStore,
    progress?: ConstructorParameters<typeof ExecuteMissionService>[1],
  ) {
    return new ExecuteMissionService(
      createExecuteMissionPorts('/repo', { missionTransitionStore }, runtime),
      progress,
    );
  }

  // ---------------------------------------------------------------------------
  // Fixtures
  // ---------------------------------------------------------------------------

  function executeFixture(overrides: Partial<ExecuteMissionRuntime> = {}) {
    const calls: string[] = [];
    let recordedMission = fixtureMission('task-1', {
            id: missionId('task-1'), repositoryId: repositoryId('repo'), title: 'Fixture', labels: [],
            assignee: null, checkpoints: [{ missionId: missionId('task-1'), name: 'CP-1', firstLine: 'Do the work', goalCheck: [], nextActionText: '' }], review: null, netEngineeringLines: null,
            // Activation refuses an incomplete contract, so a refined fixture
            // carries the goal, scope and gate draft settles.
            brief: { goal: 'Fixture goal', why: 'Fixture why', scope: 'Fixture scope', outOfScope: [] },
            declaredGates: ['npm test'],
            successCriteria: ['The mission is done'],
            predictedNelBucket: 'Small',
            status: 'refined', closedAt: null,
          });
    let recordedVersion = missionVersion(3);
    const transitionStore: MissionTransitionStore = {
      async load() {
        calls.push('load');
        return {
          kind: 'found' as const,
          version: recordedVersion,
          mission: recordedMission,
        };
      },
      async save(_mission, expectedVersion) { recordedMission = _mission; calls.push('synchronize'); recordedVersion = missionVersion((expectedVersion ?? 0) + 1); return recordedVersion; },
      async saveWithTransition(_mission, expectedVersion) { recordedMission = _mission; calls.push('synchronize'); recordedVersion = missionVersion((expectedVersion ?? 0) + 1); return recordedVersion; },
    };
    const runtime: ExecuteMissionRuntime = {
      preflight() { calls.push('preflight'); return { pass: true }; },
      resolveWorktree() { calls.push('worktree'); return '/worktree'; },
      resolveTaskFile() { calls.push('task'); return { ok: true as const, taskFile: '/worktree/backlog/tasks/task-1.md', matches: ['/worktree/backlog/tasks/task-1.md'] }; },
      async resolveExecutionContext() { return null; },
      resolveMutationContext(slug, root) { return { ok: true, context: missionExecutionContext({ missionId: slug, missionWorktree: root }) }; },
      buildCheckpointContext() { calls.push('checkpoint'); return 'CP-5'; },
      readAgentConfig() { calls.push('config'); return {}; },
      buildExecutePrompt() { calls.push('prompt'); return 'execute prompt'; },
      async selectLaunchAndRecord(opts: { preselectedAgent?: string | null }) {
        calls.push(`launch-record:${opts.preselectedAgent ?? 'default'}`);
        return {
          agent: 'codex',
          result: { status: 0, startedAt: '2026-07-20T10:00:00Z', endedAt: '2026-07-20T10:01:00Z' },
          rebaseDeferred: true,
        };
      },
      enforceExecuteCommitSafety() { calls.push('safety'); },
      getTaskStatus() { calls.push('status'); return 'active'; },
      recordActiveStats(record: { implementer: string }) { calls.push(`stats:${record.implementer}`); },
      resolveStageTelemetry() { calls.push('telemetry'); return null; },
      resolveReviewActionLimit() { return 40; },
      async validateCheckpointsBeforeReviewPreparation() { return { ok: true as const }; },
      async performReviewPreparation(slug, options) {
        calls.push(`review-preparation:${slug}:${options.executionContext.missionWorktree}:${options.forgejoUser}`);
        return { ok: true as const };
      },
      async repairReviewPreparation() { return { repaired: false }; },
      // The review loop itself is not exercised here: a held controller fence
      // makes the application loop decline immediately.
      reviewLoopMechanisms: () => fakeReviewLoopPorts({ lock: { tryAcquire: () => false, release: () => {} } }).ports,
      ...overrides,
    };
    return { runtime, calls, transitionStore };
  }

  function executeRequest(overrides: Partial<ExecuteMissionRequest> = {}): ExecuteMissionRequest {
    return {
      operationId: 'active:task-1',
      slug: 'task-1',
      agent: 'codex',
      capabilities: new Set(['active:execute']),
      ...overrides,
    };
  }

  // ---------------------------------------------------------------------------
  // Scenario 1 — `active` success
  // ---------------------------------------------------------------------------

  test("execute workflow: activation precedes launch, record, telemetry, and review preparation", async () => {
    const { runtime, calls, transitionStore } = executeFixture();
    const events: Array<{ sequence: number; phase: string; agent?: string }> = [];
    const outcome = await buildExecuteWorkflow(runtime, transitionStore, (event) =>
      events.push(event)).execute(executeRequest());

    assert.equal(outcome.status, 'completed');
    assert.deepEqual(outcome.value, { agent: 'codex' });
    assert.deepEqual(calls, [
      'load', 'load', 'load', 'synchronize', 'preflight', 'worktree', 'task', 'checkpoint', 'config', 'load', 'prompt',
      'launch-record:codex', 'load', 'safety',
      'telemetry', 'stats:codex',
      'load', 'load', 'synchronize',
      "review-preparation:task-1:/worktree:codex",
    ]);
    assert.equal(outcome.durableEvidence.length, 2);
    assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3]);
    assert.deepEqual(events.map((event) => event.phase), ['launch', 'record', 'review-preparation']);
    assert.equal(events[2].agent, 'codex');
  });

  // TASK-2723: the explicit reviewer reaches the real review-loop selection.
  async function reviewWithReviewer(reviewer: string | undefined, routing: Record<string, unknown> = {}, actionLimit = 40) {
    const fake = fakeReviewLoopPorts({ slug: 'task-1', routing: routing });
    let nested: Parameters<ExecuteMissionRuntime['reviewLoopMechanisms']> | null = null;
    const resolvedRoots: string[] = [];
    const { runtime, transitionStore } = executeFixture({
      resolveReviewActionLimit: root => { resolvedRoots.push(root ?? ''); return actionLimit; },
      reviewLoopMechanisms: (...args) => { nested = args; return fake.ports; },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest({ agent: 'claude', reviewer }));
    return { fake, outcome, nested, resolvedRoots };
  }

  test('execute autonomous review uses the mission worktree action limit (TASK-2859.20 review)', async () => {
    const { fake, resolvedRoots } = await reviewWithReviewer('qwen', {
      eligibleFamilies: () => ['claude', 'codex', 'qwen'],
    }, 7);
    assert.deepEqual(resolvedRoots, ['/worktree']);
    assert.match(fake.logs.join('\n'), /review action limit 7/i);
  });

  test('execute workflow: an explicit reviewer is the preferred first automatic reviewer (TASK-2837)', async () => {
    const { fake, nested } = await reviewWithReviewer('qwen', { eligibleFamilies: () => ['claude', 'codex', 'qwen'] });
    assert.equal(fake.launches.find(launch => launch.role === 'reviewer')?.agent, 'qwen', 'automatic selection would have nominated claude');
    assert.ok(nested, 'execute invokes the nested review factory');
    const captured = nested as unknown as Parameters<ExecuteMissionRuntime['reviewLoopMechanisms']>;
    assert.equal(captured[1].executionContext.missionWorktree, '/worktree', 'execute threads the resolved checkout through the nested review target');
    assert.equal('executionContext' in captured[2]!, false, 'the nested bindings do not retain a second context owner');
    assert.deepEqual(fake.exits, []);
  });

  test('execute workflow: omitting the reviewer keeps automatic reviewer nomination (TASK-2723)', async () => {
    const { fake } = await reviewWithReviewer(undefined, { eligibleFamilies: () => ['qwen', 'codex', 'claude'] });
    assert.equal(fake.launches.find(launch => launch.role === 'reviewer')?.agent, 'qwen');
  });

  test('execute workflow: a blocked or unknown preferred reviewer falls back independently (TASK-2837)', async () => {
    for (const reviewer of ['qwen', 'not-a-family']) {
      const { fake } = await reviewWithReviewer(reviewer, { eligibleFamilies: () => ['claude', 'codex'] });
      assert.equal(fake.launches.find(launch => launch.role === 'reviewer')?.agent, 'claude');
      assert.deepEqual(fake.exits, []);
    }
  });

  test('execute workflow: an eligible preferred reviewer whose launcher is unavailable falls back (TASK-2837)', async () => {
    const { fake } = await reviewWithReviewer('qwen', { eligibleFamilies: () => ['claude', 'codex', 'qwen'], launcherStatus: (agent: string) => ({ supported: agent !== 'qwen', detail: 'qwen launcher missing' }) });
    assert.equal(fake.launches.find(launch => launch.role === 'reviewer')?.agent, 'claude');
    assert.deepEqual(fake.exits, []);
  });

  test('execute workflow: real launch adapter retains the active mirror after a started-agent failure', async () => {
    const { runtime, transitionStore } = executeFixture({
      async selectLaunchAndRecord() {
        return { agent: 'codex', result: { status: 19 }, rebaseDeferred: true };
      },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error?.message ?? '', /exited with status 19/);
  });

  test('execute workflow: telemetry failure cannot fail a launch', async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      recordActiveStats() { calls.push('stats'); throw new Error('stats writer unavailable'); },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'completed');
    assert.ok(calls.includes('stats'));
    assert.ok(calls.includes("review-preparation:task-1:/worktree:codex"));
  });

  test('execute workflow: an already-active task still synchronizes the Mission authority', async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      async selectLaunchAndRecord() {
        calls.push('launch-record:codex');
        return { agent: 'codex', result: { status: 0 }, rebaseDeferred: false };
      },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'completed');
    assert.equal(calls.includes('load'), true);
    assert.equal(calls.includes('synchronize'), true);
  });

  test('execute workflow: lifecycle synchronization fails closed when the Mission authority refuses activation', async () => {
    const { runtime, calls } = executeFixture();
    const missingStore = {
      async load() { calls.push('load'); return { kind: 'missing' as const }; },
      async save() { calls.push('synchronize'); return missionVersion(1); },
      async saveWithTransition() { calls.push('synchronize'); return missionVersion(1); },
    };
    const outcome = await buildExecuteWorkflow(runtime, missingStore).execute(executeRequest());
    assert.equal(outcome.status, 'failed');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.kind, 'execution');
    assert.match(outcome.error.message ?? '', /^Mission task-1 is unavailable$/);
    assert.equal(calls.includes('synchronize'), false);
    assert.equal(calls.some((call) => call.startsWith("review-preparation:")), false);
  });

  // ---------------------------------------------------------------------------
  // Scenario 2 — agent fallback / relaunch retry
  // ---------------------------------------------------------------------------

  test('execute workflow: an agent fallback is reported, recorded, and handed off as the agent that actually ran', async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      async selectLaunchAndRecord(opts: { preselectedAgent?: string | null }) {
        calls.push(`launch-record:${opts.preselectedAgent ?? 'default'}`);
        return { agent: 'claude', result: { status: 0 }, rebaseDeferred: true };
      },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'completed');
    assert.deepEqual(outcome.value, { agent: 'claude' });
    assert.ok(calls.includes('stats:claude'));
    assert.ok(calls.includes("review-preparation:task-1:/worktree:claude"));
  });

  test("execute workflow: a review preparation relaunch retry that recovers still completes the launch", async () => {
    let reviewPreparationAttempts = 0;
    const { runtime, calls, transitionStore } = executeFixture({
      async performReviewPreparation(slug, options) {
        reviewPreparationAttempts++;
        calls.push(`review-preparation:${slug}:${options.executionContext.missionWorktree}:${options.forgejoUser}`);
        // The relaunch/retry loop lives inside the handoff mechanism; the
        // workflow observes only its final boolean verdict.
        assert.ok(reviewPreparationAttempts >= 1);
        return { ok: true as const };
      },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'completed');
    assert.equal(reviewPreparationAttempts, 1);
  });

  // ---------------------------------------------------------------------------
  // Scenario 3 — handoff-and-review failure
  // ---------------------------------------------------------------------------

  test("execute workflow: review-preparation-and-review failure surfaces as an execution failure after durable evidence", async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      async performReviewPreparation() { calls.push('handoff'); return { ok: false as const, error: "review preparation rejected" }; },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'failed');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.kind, 'execution');
    assert.equal(outcome.error.message, "review preparation rejected");
    assert.ok(calls.includes('safety'));
    assert.ok(calls.includes('stats:codex'));
  });

  // ---------------------------------------------------------------------------
  // Scenario 4 — non-zero agent exit status / launcher error
  // ---------------------------------------------------------------------------

  test("execute workflow: a non-zero agent exit status stops after pre-launch activation, records launcher telemetry, and skips safety and review preparation (TASK-2893.01)", async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      async selectLaunchAndRecord() {
        calls.push('launch-record:codex');
        return { agent: 'codex', result: { status: 23 }, rebaseDeferred: false };
      },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'failed');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.kind, 'execution');
    assert.equal(outcome.error.message, 'Execute agent (codex) exited with status 23.');
    assert.deepEqual(calls, [
      'load', 'load', 'load', 'synchronize', 'preflight', 'worktree', 'task', 'checkpoint', 'config', 'load', 'prompt', 'launch-record:codex', 'load', 'telemetry', 'stats:codex',
    ]);
  });

  test('execute workflow: a launcher error reports the agent family and the launcher message', async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      async selectLaunchAndRecord() {
        calls.push('launch-record:codex');
        return { agent: 'codex', result: { status: null, error: new Error('launcher exploded') }, rebaseDeferred: false };
      },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'failed');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.message, 'Could not start execute agent (codex): launcher exploded');
    assert.equal(calls.includes('safety'), false);
  });

  // ---------------------------------------------------------------------------
  // Scenario 5 — cancellation before launch
  // ---------------------------------------------------------------------------

  test('execute workflow: cancellation before launch touches no mechanism port', async () => {
    const { runtime, calls, transitionStore } = executeFixture();
    const outcome = await buildExecuteWorkflow(runtime, transitionStore)
      .execute(executeRequest({ cancellation: { requested: true } }));
    assert.equal(outcome.status, 'cancelled');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.message, 'cancelled before launch');
    assert.deepEqual(calls, []);
  });

  // ---------------------------------------------------------------------------
  // Scenario 6 — cancellation after durable launch
  // ---------------------------------------------------------------------------

  test("execute workflow: cancellation after durable launch keeps both evidence records and skips review preparation", async () => {
    const cancellation = { requested: false };
    const { runtime, calls, transitionStore } = executeFixture({
      recordActiveStats(record: { implementer: string }) {
        calls.push(`stats:${record.implementer}`);
        cancellation.requested = true;
      },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore)
      .execute(executeRequest({ cancellation }));
    assert.equal(outcome.status, 'cancelled');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.message, 'cancelled after durable launch; re-query task state');
    assert.equal(outcome.durableEvidence.length, 2);
    assert.equal(calls.some((call) => call.startsWith("review-preparation:")), false);
  });

  // ---------------------------------------------------------------------------
  // Scenario 7 — preflight failure
  // ---------------------------------------------------------------------------

  test('execute workflow: preflight failure rejects with "execute preflight failed" before worktree resolution', async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      preflight() { calls.push('preflight'); return { pass: false }; },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'rejected');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.kind, 'validation');
    assert.equal(outcome.error.message, 'execute preflight failed');
    assert.deepEqual(calls, ['load', 'load', 'load', 'synchronize', 'preflight', 'load', 'load', 'synchronize']);
  });

  // ---------------------------------------------------------------------------
  // Scenario 8 — missing dedicated worktree
  // ---------------------------------------------------------------------------

  test('execute workflow: a missing dedicated worktree rejects with "dedicated execute worktree is required"', async () => {
    const { runtime, calls, transitionStore } = executeFixture({
      resolveWorktree() { calls.push('worktree'); return null; },
    });
    const outcome = await buildExecuteWorkflow(runtime, transitionStore).execute(executeRequest());
    assert.equal(outcome.status, 'rejected');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.kind, 'validation');
    assert.equal(outcome.error.message, 'dedicated execute worktree is required');
    assert.deepEqual(calls, ['load', 'load', 'load', 'synchronize', 'preflight', 'worktree', 'load', 'load', 'synchronize']);
  });

  // ---------------------------------------------------------------------------
  // Request guards
  // ---------------------------------------------------------------------------

  test('execute workflow: an unrecognized slug is rejected before preflight', async () => {
    const { runtime, calls, transitionStore } = executeFixture();
    const outcome = await buildExecuteWorkflow(runtime, transitionStore)
      .execute(executeRequest({ slug: 'mission one' }));
    assert.equal(outcome.status, 'rejected');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.message, 'slug is not a recognized mission identity');
    assert.deepEqual(calls, []);
  });

  test('execute workflow: a DB-owned adhoc identity is accepted, not refused by a task- prefix assumption', async () => {
    const { runtime, calls, transitionStore } = executeFixture();
    const outcome = await buildExecuteWorkflow(runtime, transitionStore)
      .execute(executeRequest({ slug: 'px-0001' }));
    assert.equal(outcome.status, 'completed');
    assert.ok(calls.includes('preflight'), 'adhoc identity must reach preflight via the shared validator');
  });

  test('execute workflow: a request without active:execute is rejected before any mechanism port', async () => {
    const { runtime, calls, transitionStore } = executeFixture();
    const outcome = await buildExecuteWorkflow(runtime, transitionStore)
      .execute(executeRequest({ capabilities: new Set() }));
    assert.equal(outcome.status, 'rejected');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.kind, 'capability');
    assert.deepEqual(calls, []);
  });

  test('execute workflow: a request without an operationId or slug is rejected as invalid', async () => {
    const { runtime, calls, transitionStore } = executeFixture();
    const outcome = await buildExecuteWorkflow(runtime, transitionStore)
      .execute(executeRequest({ operationId: '' }));
    assert.equal(outcome.status, 'rejected');
    assert.ok(outcome.error != null);
    assert.equal(outcome.error.kind, 'validation');
    assert.deepEqual(calls, []);
  });

  // ---------------------------------------------------------------------------
  // Workflow state is carried explicitly, not held per slug inside a port
  // ---------------------------------------------------------------------------

  test("execute workflow: two concurrent slugs each resolve their own worktree and review preparation", async () => {
    const first = executeFixture();
    const second = executeFixture({
      resolveWorktree() { second.calls.push('worktree'); return '/other-worktree'; },
    });
    const [outcomeA, outcomeB] = await Promise.all([
      buildExecuteWorkflow(first.runtime, first.transitionStore).execute(executeRequest()),
      buildExecuteWorkflow(second.runtime, second.transitionStore).execute(executeRequest({ slug: 'task-2' })),
    ]);
    assert.equal(outcomeA.status, 'completed');
    assert.equal(outcomeB.status, 'completed');
    assert.ok(first.calls.includes("review-preparation:task-1:/worktree:codex"));
    assert.ok(second.calls.includes("review-preparation:task-2:/other-worktree:codex"));
  });
});
