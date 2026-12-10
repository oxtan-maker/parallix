import { ReviewPreparationGateRecovery } from '../../../src/application/review-preparation-gate-recovery.js';
import { DeclaredGateRunner } from '../../../src/application/review-preparation-declared-gates.js';
import { makePorts, makeRecorder, EXECUTION_CONTEXT } from "../../helpers/review-preparation-ports.js";
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { fixtureMission, inMemoryTransitionStore } from '../../fixtures/mission-builders.js';
import { RepairCheckpointService } from '../../../src/application/repair-checkpoint-service.js';
import { MissionCheckpointService } from '../../../src/application/mission-checkpoint-service.js';
import type { Mission } from '../../../src/domain/mission.js';
import { buildTypedMissionRecoveryAdvice } from '../../../src/application/typed-mission-recovery-advice.js';
import { rebound, type ReboundContext, type ReboundReason } from '../../../src/application/rebound-kernel.js';
import type { RepairCheckpointPort } from '../../../src/application/ports/repair-checkpoint.js';
import { projectRepairBudget } from '../../../src/application/projections/repair-budget.js';
import { effectiveRepairObligations } from '../../../src/domain/repair-coverage.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { configureRepairCheckpoints } from '../../../src/application/ports/repair-checkpoint.js';
import { preparationGateFailure } from '../../../src/application/review-preparation-failure.js';
import { lookupRetainedRecoveryEvidence } from '../../../src/application/recovery-evidence.js';
import { MissionLifecycleService } from '../../../src/application/mission-lifecycle-service.js';

/** Cases owned and executed by rebound-kernel-contract.test.ts. In-process ports only. */
export function repairCheckpointCases(): void {
  const reason = { kind: 'gate-failure', command: 'npm test -- test/unit/application/rebound-kernel-contract.test.ts', area: 'unit', exitCode: 1, stdout: 'failure', stderr: '' } satisfies ReboundReason;
  const context = (overrides: Partial<ReboundContext>): ReboundContext => ({
    slug: 'repair-fixture', worktree: '', implementer: 'codex', log() {}, error() {},
    startAgent: async () => ({ result: { status: 0 } }), verify: () => ({ ok: true as const, command: reason.command }), ...overrides,
  } as ReboundContext);
  const port = (overrides: Partial<RepairCheckpointPort> = {}): RepairCheckpointPort => ({
    open: async () => ({ name: 'CP-2', version: 2 }), readBlocker: async () => undefined, verify: async () => {}, ...overrides,
  });

  test('repair checkpoint persists before first and later fresh launches with identical authority (TASK-2695)', async () => {
    const order: string[] = [];
    const incidents: string[] = [];
    const prompts: string[] = [];
    const sessions: unknown[] = [];
    const result = await rebound(reason, context({
      repairCheckpoints: port({ open: async input => { order.push(`persist-${input.attempt}`); incidents.push(input.incidentId); return { name: 'CP-2', version: input.attempt + 1 }; }, verify: async () => { order.push('checkpoint-verified'); } }),
      startAgent: async (_step, options) => {
        order.push('launch'); sessions.push(options.sessionPolicy);
        prompts.push((options.prompt as (_agent: string) => string)('codex'));
        return { result: { status: 0 } };
      },
      verify: attempt => { order.push('harness'); return { ok: attempt === 2, command: reason.command, diagnostic: 'still failing' }; },
    }));
    assert.equal(result.outcome, 'fixed');
    assert.deepEqual(order, ['persist-1', 'launch', 'harness', 'persist-2', 'launch', 'harness', 'checkpoint-verified']);
    assert.equal(incidents[0], incidents[1]);
    assert.deepEqual(sessions, ['fresh-ephemeral', 'fresh-ephemeral']);
    for (const prompt of prompts) {
      assert.match(prompt, /FRESH-CONTEXT DIAGNOSTIC REPAIR REQUIRED/);
      assert.doesNotMatch(prompt, /compact the aborted working context/);
      assert.match(prompt, /REPAIR AUTHORITY:.*resumed execute or act-on-review context/);
      assert.match(prompt, /px checkpoint record --name CP-2/);
      assert.match(prompt, /px checkpoint report-invalid-contract --name CP-2/);
      assert.match(prompt, /Complete every remaining planned checkpoint before review preparation/);
    }
  });

  test('repair launch authorizes evidence for unfinished original CP-3 and harness CP-5 within the locked contract (TASK-2726)', async () => {
    const prompts: string[] = [];
    await rebound(reason, context({
      repairCheckpoints: port({ open: async () => ({ name: 'CP-5', version: 9 }) }),
      startAgent: async (_step, options) => { prompts.push((options.prompt as (_agent: string) => string)('codex')); return { result: { status: 0 } }; },
    }));
    const [prompt] = prompts;
    assert.match(prompt, /px checkpoint record --name CP-5/);
    assert.match(prompt, /--name <CP-N>[^.]*planned checkpoint[^.]*CP-3[^.]*without recorded evidence/);
    assert.match(prompt, /locked (scope|contract)[^.]*success criteri/i);
    assert.doesNotMatch(prompt, /Write only authorized repair evidence to CP-5/);
    assert.match(prompt, /earlier evidence is no longer accurate, re-record that checkpoint with corrected fresh evidence/);
    assert.match(prompt, /report-invalid-contract --name CP-5/);
    assert.match(prompt, /independent review|self-approv/i);
  });

  test('repair agents investigate test intent and decide code versus test repairs before escalating (TASK-2821)', async () => {
    for (const failure of [reason, { kind: 'hook-failure', hook: 'pre-commit', operation: 'commit', output: 'assertion failed' } satisfies ReboundReason]) {
      for (const repairCheckpoints of [undefined, port()]) {
        const prompts: string[] = [];
        const result = await rebound(failure, context({
          repairCheckpoints,
          startAgent: async (_step, options) => {
            prompts.push((options.prompt as (_agent: string) => string)('codex'));
            return { result: { status: 0 } };
          },
        }));
        assert.equal(result.outcome, 'fixed');
        const [prompt] = prompts;
        assert.match(prompt, /owning suite, nearby assertions and Git history/);
        assert.match(prompt, /why the test exists/);
        assert.match(prompt, /mission changes.*production callers/);
        assert.match(prompt, /product regression, fix the production code/);
        assert.match(prompt, /supersedes the old expectation, update the test/);
        assert.match(prompt, /Make this decision yourself within the authorized mission/);
        assert.match(prompt, /not a reason to request human attention/);
        assert.match(prompt, /unresolved product decision.*cannot resolve from.*evidence/);
        assert.match(prompt, /Preserve locked gates and success criteria/);
        assert.match(prompt, /Only the harness rerunning this exact failing check can establish success; an unrelated passing test or an agent claim does not/);
        assert.doesNotMatch(prompt, /test invariants|never rewrite your own checks|Preserve all gate and test invariants/);
      }
    }
  });

  test('typed recovery advice authorizes unfinished CP-3 beside CP-5 and keeps safeguards (TASK-2726)', () => {
    const advice = buildTypedMissionRecoveryAdvice('task-2726', 'CP-5');
    assert.match(advice, /still lack evidence \(for example an original CP-3 alongside CP-5\)/);
    assert.match(advice, /Retain valid earlier evidence for unaffected criteria without restatement/);
    assert.match(advice, /fresh verifiable current-round evidence/);
    assert.match(advice, /earlier evidence is no longer accurate, re-record that checkpoint with corrected fresh evidence/);
    assert.match(advice, /Never edit locked scope or criteria, weaken or bypass gates, or self-approve/);
    assert.match(advice, /report-invalid-contract.*stop for the operator/);
  });

  test('repair checkpoint persistence failure prevents any launch or rerun (TASK-2695)', async () => {
    const result = await rebound(reason, context({
      repairCheckpoints: port({ open: async () => { throw new Error('CAS conflict'); } }),
      startAgent: async () => { return assert.fail('must not launch'); }, verify: () => { return assert.fail('must not verify'); },
    }));
    assert.equal(result.outcome, 'human-only');
    assert.match(result.diagnostic, /CAS conflict/);
  });

  test('repair checkpoint and certification follow the newly failed gate within the same budget (TASK-2750)', async () => {
    const next: ReboundReason = { ...reason, command: 'npm run test:integration:ci:prebuilt', area: 'integration-ci', stdout: 'integration failed' };
    const commands: string[] = [];
    const incidents: string[] = [];
    const prompts: string[] = [];
    let certified = 0;
    const result = await rebound(reason, context({
      repairCheckpoints: port({
        open: async input => { commands.push(input.command); incidents.push(input.incidentId); return { name: 'CP-2', version: input.attempt }; },
        verify: async () => { certified++; },
      }),
      startAgent: async (_step, options) => { prompts.push((options.prompt as (_agent: string) => string)('codex')); return { result: { status: 0 } }; },
      verify: attempt => attempt === 1
        ? { ok: false as const, reason: next }
        : { ok: true as const, command: next.command },
    }));
    assert.equal(result.outcome, 'fixed');
    assert.equal(result.attempts, 2);
    assert.deepEqual(commands, [reason.command, next.command]);
    assert.equal(incidents[0], incidents[1], 'changing the failed gate must not reset the repair budget');
    assert.match(prompts[1], /integration failed/);
    assert.equal(certified, 1, 'only the full green rerun certifies the current repair');
  });

  test('the original green command cannot certify a later integration repair (TASK-2750)', async () => {
    const result = await rebound(reason, context({
      repairCheckpoints: port({ verify: async () => { assert.fail('must not certify the superseded command'); } }),
      verify: attempt => attempt === 1
        ? { ok: false as const, reason: { ...reason, command: 'npm run test:integration:ci:prebuilt' } }
        : { ok: true as const, command: reason.command },
    }));
    assert.equal(result.outcome, 'human-only');
    assert.match(result.diagnostic, /Unrelated check.*cannot certify npm run test:integration:ci:prebuilt/);
  });

  test('first durable agent contract blocker stops retries before verification (TASK-2695)', async () => {
    let launched = 0;
    const blocker = { command: reason.command, diagnostic: 'support module rejected', authorityReason: 'locked command', proposedCorrection: 'operator selects owner' };
    const result = await rebound(reason, context({
      repairCheckpoints: port({ readBlocker: async () => blocker }),
      startAgent: async () => { launched++; return { result: { status: 0 } }; },
      verify: () => { return assert.fail('blocker must not be certified by unrelated success'); },
    }));
    assert.equal(result.outcome, 'human-only');
    assert.equal(launched, 1);
    assert.match(result.dossier ?? '', /operator selects owner/);
  });

  test('a repair blocker read that throws a structured stop names its cause and stops (PX-0074.03)', async () => {
    // A checkpoint store can reject with a stop sentinel rather than an Error; the
    // kernel must still report a readable cause and never certify an unreadable blocker.
    let launched = 0;
    const stopped = Object.freeze({ kind: 'checkpoint-store-unavailable' });
    const result = await rebound(reason, context({
      repairCheckpoints: port({ readBlocker: async () => { throw stopped; } }),
      startAgent: async () => { launched++; return { result: { status: 0 } }; },
      verify: () => { return assert.fail('an unreadable blocker must not be certified'); },
    }));
    assert.equal(result.outcome, 'human-only');
    assert.equal(launched, 1, 'the stop follows the consumed launch and precedes any rerun');
    assert.match(result.diagnostic, /Cannot read repair blocker: \{"kind":"checkpoint-store-unavailable"\}/);
    assert.ok(!(result.diagnostic ?? '').includes('[object Object]'), 'the structured stop cause stays readable');
  });

  test('agent structured launch blocker stops even on nonzero exit (TASK-2695)', async () => {
    let launched = 0;
    const result = await rebound(reason, context({
      startAgent: async () => { launched++; return { result: { status: 1, invalidContract: {
        command: reason.command, diagnostic: 'invalid locked contract', authorityReason: 'operator owns checks', proposedCorrection: 'operator corrects command',
      } } }; },
      verify: () => { return assert.fail('must not rerun after blocker'); },
    }));
    assert.equal(result.outcome, 'human-only'); assert.equal(launched, 1);
  });

  test('mechanically rejected declaration fails closed without a repair launch (TASK-2695)', async () => {
    const result = await rebound({ kind: 'declared-gate-validation', command: 'prose', diagnostic: 'not executable' }, context({
      startAgent: async () => { return assert.fail('operator owns declaration'); }, verify: () => { return assert.fail('must not verify'); },
    }));
    assert.equal(result.outcome, 'human-only');
  });

  test('fresh infrastructure failure retains exhaustion evidence while contract reports escalate immediately (TASK-2695)', async () => {
    for (const invalidContract of [undefined, {
      command: reason.command, diagnostic: 'support module rejected',
      authorityReason: 'operator owns locked checks', proposedCorrection: 'operator selects owner',
    }]) {
      let launches = 0;
      const result = await rebound(reason, context({
        startAgent: async () => { launches++; return { result: { status: 0 } }; },
        verify: () => ({ ok: false as const, reason: { ...reason, failureReason: { version: 1, code: 'infrastructure' }, stdout: '', stderr: 'forgejo connection refused', invalidContract } }),
      }));
      assert.equal(launches, 1);
      assert.equal(result.outcome, invalidContract ? 'human-only' : 'exhausted');
      assert.equal(result.attempts, 1);
      if (!invalidContract) {
        assert.equal(result.classification.failureClass, 'InfraBlocker');
        assert.equal(result.attemptsDetail?.length, 1);
        assert.match(result.dossier ?? '', /fresh structured failure requires human action/);
      }
    }
  });

  test('unrelated successful check cannot certify the authorized required gate (TASK-2695)', async () => {
    const result = await rebound(reason, context({ repairCheckpoints: port({ verify: async () => { return assert.fail('must not stamp success'); } }),
      verify: () => ({ ok: true as const, command: 'npm test -- unrelated.test.ts' }),
    }));
    assert.equal(result.outcome, 'human-only');
    assert.match(result.diagnostic, /Unrelated check/);
  });

  test('a green rerun with no required-check identity fails closed for recorded repairs (TASK-2695)', async () => {
    const result = await rebound(reason, context({ repairCheckpoints: port(), verify: () => ({ ok: true as const }) }));
    assert.equal(result.outcome, 'human-only');
    assert.match(result.diagnostic, /cannot certify/);
  });

  function realRepair(t: TestContext) {
    const worktree = mkdtemp('checkpoint-preparation-');
    t.after(() => fs.rmSync(worktree, { recursive: true, force: true }));
    const mission = fixtureMission('repair-fixture', { brief: { goal: 'g', why: 'w', scope: 's', outOfScope: [] },
      declaredGates: [reason.command], successCriteria: ['criterion'], completedSuccessCriteria: [0] });
    const store = inMemoryTransitionStore(mission);
    const checkpoints = new RepairCheckpointService(store);
    const options = context({ worktree, maxAttempts: 2, repairCheckpoints: checkpoints, readHead: () => 'execution-head',
      retainedFailure: { version: 1, incidentId: 'retained-failure', attempt: 1, command: reason.command, cwd: worktree,
        capturedRevision: 'failed-head', exitCode: 1, signal: null, stdoutPath: path.join(worktree, 'stdout'),
        stderrPath: path.join(worktree, 'stderr'), stdoutBytes: 7, stderrBytes: 0, captureComplete: true,
        truncatedFrom: null, redacted: false, capturedAt: '2026-10-21T13:00:00Z' },
    });
    return { store, checkpoints, options };
  }

  test('review preparation persists the captured failure revision and evidence ID (TASK-2900)', async t => {
    const cwd = mkdtemp('px-preparation-capture-');
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const slug = 'prep-gate-capture';
    const store = inMemoryTransitionStore(fixtureMission(slug, { assignee: agentFamily('codex'), declaredGates: [reason.command],
      brief: { goal: 'repair the failed gate', why: 'verify', scope: 'review preparation', outOfScope: [] } }));
    configureRepairCheckpoints(new RepairCheckpointService(store));
    t.after(() => configureRepairCheckpoints(undefined));
    const revision = 'a'.repeat(40);
    const ports = makePorts(makeRecorder(), { git: { git: args => {
      assert.deepEqual(args, ['-C', cwd, 'rev-parse', 'HEAD']);
      return { status: 0, signal: null, stdout: revision + '\n', stderr: '' };
    } } });
    const recovery = new ReviewPreparationGateRecovery(ports, new DeclaredGateRunner(ports));
    const failure = preparationGateFailure('push gate failed', { ...reason, cwd, signal: null });
    await recovery.repairPreparationFailure(slug, failure, {
      root: cwd, attempts: 1, log() {}, error() {},
      services: { ...await ports.missionServices!(cwd, { missionDir: cwd }), store, lifecycle: new MissionLifecycleService(store) },
      startAgent: async () => ({ result: { status: 1 } }), verify: async () => failure,
    });
    const lookup = lookupRetainedRecoveryEvidence({ cwd, missionId: slug, command: reason.command });
    assert.ok(lookup.evidence);
    const repair = store.mission().checkpoints.find(cp => cp.repair?.command === reason.command)?.repair;
    assert.ok(repair);
    const occurrence = repair.occurrence;
    assert.equal(lookup.evidence.capturedRevision, revision);
    assert.equal(occurrence?.failureRevision, revision);
    assert.equal(occurrence?.failureEvidenceId, `${lookup.evidence.incidentId}:1`);
  });

  test('real checkpoint service without recorded evidence preserves reruns, relaunch and structured stop (TASK-2802 F1)', async t => {
    const f = realRepair(t);
    let launches = 0;
    let verifies = 0;
    const outcome = await rebound(reason, { ...f.options,
      startAgent: async () => { launches++; return { result: { status: 0 } }; },
      verify: () => { verifies++; return { ok: verifies === 2, command: reason.command }; },
    });
    assert.equal(launches, 2);
    assert.equal(verifies, 2, 'the authorized failing check still executes before evidence certification');
    assert.equal(outcome.outcome, 'human-only');
    assert.equal(outcome.attempts, 2);
    assert.match(outcome.diagnostic, /fresh authorized evidence/);
    assert.match(outcome.dossier ?? '', /Recovery dossier/);
    const repair = f.store.mission().checkpoints.at(-1)!.repair!;
    assert.equal(repair.evidenceRecorded, false);
    assert.equal(repair.verified, false);
    assert.equal(repair.exactSuccessCoverage, undefined);
  });

  /** The same incident, gate attempt and failure the retained resume derives, with fresh evidence already recorded. */
  async function recordedRepair(t: TestContext) {
    const f = realRepair(t);
    const options = { ...f.options, repairIncidentId: 'incident' };
    const open = { slug: 'repair-fixture', incidentId: 'incident', command: reason.command, attempt: 1, worktree: f.options.worktree,
      failureRevision: 'failed-head', failureEvidenceId: 'retained-failure:1' };
    const { name } = (await f.checkpoints.open(open))!;
    const missionRecord = new MissionCheckpointService(f.store);
    const recorded = await missionRecord.record({ operationId: 'record', missionId: f.store.mission().id,
      expectedVersion: (await f.store.load()).version, capabilities: new Set(['checkpoint:record']),
      checkpoint: { missionId: f.store.mission().id, name, goalCheck: [{ criterion: 'criterion', evidence: 'npm test' }], nextActionText: 'handoff' } });
    assert.equal(recorded.status, 'completed');
    const checkpoint = () => f.store.mission().checkpoints.find(cp => cp.name === name)!;
    return { ...f, options, open, name, checkpoint, before: structuredClone(checkpoint()) };
  }

  test('same-occurrence recorded evidence is certified by the exact check with no implementer launch (px-0070)', async t => {
    const f = await recordedRepair(t);
    const history = [{ blocker: { command: reason.command }, operator: 'operator', decision: 'd', evidence: 'npm test', occurredAt: '2026-10-21T13:00:00Z', missionRevision: 2, authorizedCriteria: ['criterion'], authorizedGates: [reason.command] }];
    await f.store.save({ ...f.store.mission(), checkpoints: f.store.mission().checkpoints.map(cp => cp.name === f.name ? { ...cp, repair: { ...cp.repair!, corrections: history } } : cp) } as Mission);
    let launches = 0;
    let verifies = 0;
    const outcome = await rebound(reason, { ...f.options,
      startAgent: async () => { launches++; return { result: { status: 0 } }; },
      verify: () => { verifies++; return { ok: true, command: reason.command, exactExecution: { command: reason.command, worktree: f.options.worktree, exitCode: 0 as const } }; } });
    assert.equal(outcome.outcome, 'fixed');
    assert.equal(outcome.attempts, 0);
    assert.equal(launches, 0);
    assert.equal(verifies, 1);
    const after = f.checkpoint().repair!;
    assert.equal(after.verified, true);
    assert.equal(after.exactSuccessCoverage?.execution.producer, 'rebound-exact-verifier');
    assert.deepEqual(after.occurrence, f.before.repair!.occurrence);
    assert.deepEqual(f.checkpoint().recording, f.before.recording);
    assert.deepEqual(after.corrections, history);
  });

  test('evidence recorded on a later repair attempt is certified without reopening or launching (px-0070 F1)', async t => {
    const f = await recordedRepair(t);
    const reopened = await f.checkpoints.open({ ...f.open, attempt: 2 });
    assert.ok(reopened);
    await f.store.save({ ...f.store.mission(), checkpoints: f.store.mission().checkpoints.map(cp => cp.name === f.name
      ? { ...cp, repair: { ...cp.repair!, evidenceRecorded: true }, recording: f.before.recording } : cp) } as Mission);
    const before = structuredClone(f.checkpoint());
    assert.equal(before.repair!.attempt, 2);
    let launches = 0;
    const outcome = await rebound(reason, { ...f.options,
      startAgent: async () => { launches++; return { result: { status: 0 } }; },
      verify: () => ({ ok: true, command: reason.command, exactExecution: { command: reason.command, worktree: f.options.worktree, exitCode: 0 as const } }) });
    assert.equal(outcome.outcome, 'fixed');
    assert.equal(launches, 0);
    const after = f.checkpoint();
    assert.equal(after.repair!.attempt, 2, 'certification must not rewrite the retained attempt');
    assert.equal(after.repair!.verified, true);
    assert.deepEqual(after.recording, before.recording);
    assert.deepEqual(after.repair!.occurrence, before.repair!.occurrence);
  });

  test('a failed exact check withdraws the recorded evidence and runs the ordinary repair (px-0070)', async t => {
    const f = await recordedRepair(t);
    const order: string[] = [];
    const outcome = await rebound(reason, { ...f.options, maxAttempts: 1,
      startAgent: async () => { order.push('launch'); return { result: { status: 0 } }; },
      verify: () => { order.push('verify'); return { ok: false, command: reason.command, diagnostic: 'still failing' }; } });
    assert.deepEqual(order, ['verify', 'launch', 'verify']);
    assert.equal(outcome.outcome, 'exhausted');
    const repair = f.checkpoint().repair!;
    assert.equal(repair.evidenceRecorded, false);
    assert.equal(repair.verified, false);
    assert.equal(repair.exactSuccessCoverage, undefined);
    assert.equal(f.checkpoint().recording, undefined);
  });

  test('changed occurrence evidence is not reused and the implementer runs before any check (px-0070)', async t => {
    const f = await recordedRepair(t);
    const order: string[] = [];
    await rebound(reason, { ...f.options, maxAttempts: 1,
      retainedFailure: { ...f.options.retainedFailure!, attempt: 2 },
      startAgent: async () => { order.push('launch'); return { result: { status: 0 } }; },
      verify: () => { order.push('verify'); return { ok: true, command: reason.command }; } });
    assert.deepEqual(order, ['launch', 'verify']);
    assert.equal(f.checkpoint().repair!.verified, false);
    assert.equal(f.checkpoint().repair!.occurrence!.failureEvidenceId, 'retained-failure:2');
    assert.equal(f.checkpoint().recording, undefined);
  });

  test('a gate that passes after exhaustion certifies a receipt the next round keeps (PX-0078.01)', async t => {
    const f = realRepair(t);
    const records = new MissionCheckpointService(f.store);
    const record = async (name: string, operationId: string) => assert.equal((await records.record({ operationId,
      missionId: f.store.mission().id, expectedVersion: (await f.store.load()).version, capabilities: new Set(['checkpoint:record']),
      checkpoint: { missionId: f.store.mission().id, name, goalCheck: [{ criterion: 'criterion', evidence: 'npm test' }], nextActionText: 'handoff' } })).status, 'completed');
    const repairs = () => f.store.mission().checkpoints.filter(cp => cp.repair);
    let head = 'revision-1';
    let green = false;
    const run = (incidentId: string, failure: typeof f.options.retainedFailure) => {
      let launches = 0;
      return rebound(reason, { ...f.options, repairIncidentId: incidentId, retainedFailure: failure, readHead: () => head,
        startAgent: async () => { launches++; await record(repairs().at(-1)!.name, `${incidentId}-${launches}`); return { result: { status: 0 } }; },
        verify: () => ({ ok: green, command: reason.command, diagnostic: 'still failing',
          exactExecution: green ? { command: reason.command, worktree: f.options.worktree, exitCode: 0 as const } : undefined }),
      }).then(outcome => ({ outcome, launches }));
    };

    const exhausted = await run('round-1', f.options.retainedFailure);
    assert.deepEqual([exhausted.outcome.outcome, exhausted.launches, repairs()[0].repair!.verified], ['exhausted', 2, false]);
    green = true;
    const replayed = await run('round-1', f.options.retainedFailure);
    assert.deepEqual([replayed.outcome.outcome, replayed.launches], ['fixed', 0], 'the exact check alone settles the recorded evidence');
    const first = structuredClone(repairs()[0]);
    const receipt = first.repair!.exactSuccessCoverage!;
    assert.deepEqual([first.repair!.verified, receipt.command, receipt.executionRevision, receipt.verifiedOccurrence!.incidentId],
      [true, reason.command, 'revision-1', 'round-1']);
    assert.equal(effectiveRepairObligations(f.store.mission().checkpoints, [reason.command], ['criterion']).length, 0, 'review may proceed');

    head = 'revision-2';
    const next = await run('round-2', { ...f.options.retainedFailure!, incidentId: 'round-2-failure', capturedRevision: 'failed-revision-2' });
    assert.deepEqual([next.outcome.outcome, next.launches], ['fixed', 1], 'the earlier evidence cannot satisfy the new occurrence');
    const second = repairs()[1].repair!.exactSuccessCoverage!;
    assert.deepEqual([second.executionRevision, second.verifiedOccurrence!.incidentId], ['revision-2', 'round-2']);
    assert.notEqual(second.verifiedOccurrence!.failureEvidenceId, receipt.verifiedOccurrence!.failureEvidenceId);
    assert.deepEqual(repairs()[0], first, 'the earlier receipt keeps its command, revision and occurrence');
  });

  test('changed authority refuses recorded evidence before launch or check (px-0070)', async t => {
    const f = await recordedRepair(t);
    await f.store.save({ ...f.store.mission(), declaredGates: ['weakened gate'] } as Mission);
    let touched = 0;
    const outcome = await rebound(reason, { ...f.options,
      startAgent: async () => { touched++; return { result: { status: 0 } }; },
      verify: () => { touched++; return { ok: true, command: reason.command }; } });
    assert.equal(outcome.outcome, 'human-only');
    assert.match(outcome.diagnostic, /operator decision/);
    assert.equal(touched, 0);
    assert.equal(f.checkpoint().repair!.verified, false);
  });

  test('a deterministic launch failure consumes no retained repair attempt (TASK-2845 review F11)', async t => {
    const f = realRepair(t);
    const e2big = Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG', errno: -7, syscall: 'spawn' });
    const outcome = await rebound(reason, { ...f.options, maxAttempts: 1,
      startAgent: async () => ({ result: { status: null, signal: null, error: e2big } }),
      verify: () => assert.fail('a process that never started cannot be verified'),
    });

    assert.equal(outcome.attempts, 0);
    const repair = f.store.mission().checkpoints.at(-1)!.repair!;
    assert.equal(repair.attempt, 1, 'the prepared prompt is still auditable');
    assert.equal(repair.attemptsUsed, 0, 'preparing attempt one does not spend it');
    assert.deepEqual(projectRepairBudget(f.store.mission().checkpoints), {
      attemptsUsed: 0, maxAttempts: 1, exhausted: false,
    });
  });

  test('a launch failure after one agent run retains one consumed attempt, not the prepared second attempt (TASK-2845 review F11)', async t => {
    const f = realRepair(t);
    const e2big = Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG', errno: -7, syscall: 'spawn' });
    let launches = 0;
    const outcome = await rebound(reason, { ...f.options,
      startAgent: async () => ({ result: ++launches === 1
        ? { status: 1 }
        : { status: null, signal: null, error: e2big } }),
      verify: () => assert.fail('neither failed launch reaches verification'),
    });

    assert.equal(outcome.attempts, 1);
    const repair = f.store.mission().checkpoints.at(-1)!.repair!;
    assert.equal(repair.attempt, 2, 'the second prompt was prepared');
    assert.equal(repair.attemptsUsed, 1, 'only the agent process that ran spends repair currency');
    assert.deepEqual(projectRepairBudget(f.store.mission().checkpoints), {
      attemptsUsed: 1, maxAttempts: 2, exhausted: false,
    });
  });

  test('snapshot preparation port failure returns the structured kernel stop (TASK-2802 F1)', async () => {
    const outcome = await rebound(reason, context({
      repairCheckpoints: port({ prepareVerification: async () => { throw new Error('Mission store unavailable during snapshot'); },
        verify: async () => { assert.fail('failed preparation cannot certify success'); } }),
      verify: () => { return assert.fail('cannot run with unavailable authority'); },
    }));
    assert.equal(outcome.outcome, 'human-only');
    assert.match(outcome.diagnostic, /Mission store unavailable during snapshot/);
    assert.match(outcome.dossier ?? '', /Recovery dossier/);
  });

  test('snapshot contract refusal preserves its actual cause in the structured stop (TASK-2802 F1)', async t => {
    const f = realRepair(t);
    const outcome = await rebound(reason, { ...f.options,
      startAgent: async () => {
        await f.store.save({ ...f.store.mission(), declaredGates: ['changed required check'] });
        return { result: { status: 0 } };
      },
      verify: () => { return assert.fail('changed authority must stop before running a gate'); },
    });
    assert.equal(outcome.outcome, 'human-only');
    assert.match(outcome.diagnostic, /Authorized required checks changed/);
    assert.doesNotMatch(outcome.diagnostic, /requires fresh accepted evidence/);
    assert.match(outcome.dossier ?? '', /Recovery dossier/);
    assert.equal(f.store.mission().checkpoints.at(-1)!.repair!.verified, false);
  });

  test('harness success with missing fresh repair evidence still fails closed (TASK-2695)', async () => {
    const result = await rebound(reason, context({ repairCheckpoints: port({ verify: async () => { throw new Error('stale evidence'); } }) }));
    assert.equal(result.outcome, 'human-only'); assert.match(result.diagnostic, /stale evidence/);
  });
  test("review preparation repository repair refuses a changed verifier command before rerunning review preparation (TASK-2695)", async () => {
    const recorder = makeRecorder();
    const ports = makePorts(recorder);
    let command = 'npm test';
    let launches = 0;
    const verification = { ...ports.verification, formatVerificationCommand: () => command } satisfies import("../../../src/application/ports/review-preparation-workflow.js").ReviewPreparationVerificationPort;
    const recovery = new ReviewPreparationGateRecovery({ ...ports, verification }, new DeclaredGateRunner(ports));
    const result = await recovery.verifyRepository('fixture', {
      rootDir: '', transitionToImplementer: async () => {}, forgejoUser: 'codex', log() {}, error() {}, recoverGateFailure: true, options: { executionContext: EXECUTION_CONTEXT },
      skipGate: false, area: 'docs', runVerificationGateFn: () => ({ status: 1, stderr: 'failure' }),
      startAgentFn: async () => { launches++; command = 'npm run typecheck'; return { result: { status: 0 } }; },
      retryReviewPreparation: async () => { return assert.fail('must not certify a replacement command'); },
    });
    assert.equal(result?.ok, false);
    assert.equal(launches, 1);
    assert.match(result?.error ?? '', /Locked repository verification command changed/);
  });

}
