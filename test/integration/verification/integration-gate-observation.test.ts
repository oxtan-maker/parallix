// Split along execution, shell-verifier and observation contracts to bound suite time.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { runPhaseGates } from '../../../src/adapters/config/repository-gates.js';
import { VerificationGateEvidenceReader } from '../../../src/adapters/verification/gate-evidence-reader.js';
import { createIntegrationVerificationEvidencePort, readIntegrationGateRun, recordEmptyIntegrationPass } from '../../../src/adapters/verification/integration-verification-proof.js';
import { writeReusableVerificationProof } from '../../../src/adapters/verification/verification.js';
import { completeCurrentTestsPass } from '../../../src/application/integrate/tests-action.js';
import type { TestsActionStartFacts } from '../../../src/application/ports/verification-policy.js';
import { processIdentity, processLivenessProbe } from '../../../src/adapters/process/process-liveness.js';
import type { ParallixConfiguration } from '../../../src/application/ports/configuration.js';
import type { GateAdmissionPort } from '../../../src/application/ports/gate-admission.js';
import { VerificationGateObserver } from '../../../src/application/projections/gate-observation.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import type { Mission } from '../../../src/domain/mission.js';
import { missionId } from '../../../src/domain/mission.js';
import { repositoryId } from '../../../src/domain/repository.js';
import type { WorkflowOperation } from '../../../src/domain/workflow-operation.js';
import { initCommittedRepository } from '../../fixtures/git-repository.js';
import { mkdtemp } from '../../helpers/temp-dir.js';

// The integration gate phase is the authority for its own execution: the board
// reads the executor's run record, never a workflow phase guess (TASK-2775).
const GATE_BOARD_MISSION: Mission = {
  id: missionId('task-2775-gate'), repositoryId: repositoryId('task-2775-repository'), title: 'Gate board', labels: [],
  assignee: null, checkpoints: [], review: null, netEngineeringLines: null, status: 'integration', closedAt: null,
  declaredGates: ['./scripts/verify-local.sh all'],
};
const GATE_BOARD_ATTEMPT: WorkflowOperation = {
  id: 'op-7', repositoryId: repositoryId('task-2775-repository'), missionId: missionId('task-2775-gate'), requestKey: 'integrate-1',
  command: 'integrate:merge', generation: 1, phase: 'executing', providerStarted: true, agent: null, reviewer: null,
  originalStatus: 'review', previousAssignee: null, owner: { pid: 1, identity: 'p' },
  createdAt: '2026-10-18T08:00:00.000Z', updatedAt: '2026-10-18T08:00:00.000Z', reason: null,
};

function gateBoardCheckout(commands: readonly string[]): string {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gates-board-'));
  initCommittedRepository(checkout, {
    'workflow.config.json': JSON.stringify({ adapters: { gates: { preIntegration:
      commands.map((command, index) => ({ key: index === 0 ? 'unit' : `gate-${index}`, command, order: index + 1 })) } } }),
  });
  return checkout;
}

function gateBoardObserver(checkout: string): { observer: VerificationGateObserver; configuration: ParallixConfiguration } {
  const base = resolveConfiguration({ ...process.env, PARALLIX_HOME: path.join(checkout, '.git', 'home') });
  const configuration = { ...base, runtime: { ...base.runtime, workflowOperation: GATE_BOARD_ATTEMPT.id, workflowGeneration: GATE_BOARD_ATTEMPT.generation } };
  return { configuration, observer: new VerificationGateObserver(new VerificationGateEvidenceReader({
    configuration, resolveWorktree: () => checkout, integrationValidation: async () => null, isProcessAlive: processLivenessProbe,
  })) };
}

test('the integration gate executor is observable on the board from start to result (TASK-2775)', async () => {
  const checkout = gateBoardCheckout(['touch .git/started; for i in $(seq 1 75); do [ -f .git/go ] && break; sleep 0.02; done; printf ok']);
  let running: ReturnType<typeof runPhaseGates> | undefined;
  try {
    const { configuration, observer } = gateBoardObserver(checkout);
    const evidence = () => createIntegrationVerificationEvidencePort(configuration);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'not-run', 'before the gate phase runs');
    running = runPhaseGates('integration', { slug: 'task-2775', checkoutPath: checkout, log: () => {}, error: () => {},
      configuration, verificationEvidence: evidence() });
    for (let waited = 0; waited < 2000 && !fs.existsSync(path.join(checkout, '.git/started')); waited += 20) { await delay(20); }
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'running', 'the executor records the run it started');
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, { ...GATE_BOARD_ATTEMPT, generation: 2 }), 'not-run', 'a later attempt does not inherit the run');
    fs.writeFileSync(path.join(checkout, '.git/go'), '');
    assert.equal((await running).ok, true);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'passed', 'the settled run is the board result');
  } finally { fs.writeFileSync(path.join(checkout, '.git/go'), ''); await running; fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('a repository with no integration gates records a pass the board observes without a gate note (PX-0110)', async () => {
  const checkout = gateBoardCheckout([]);
  try {
    const { configuration, observer } = gateBoardObserver(checkout);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, null), 'unconfigured', 'before any run nothing is claimed');
    // The executor skips an empty plan without recording it; the gate step
    // records the always-passing run directly through the proof recorder.
    const result = await runPhaseGates('integration', { slug: 'task-2889', checkoutPath: checkout, log: () => {}, error: () => {},
      configuration, verificationEvidence: createIntegrationVerificationEvidencePort(configuration) });
    assert.equal(result.ok, true);
    assert.equal(result.skipped, true, 'the executor does not settle an empty plan itself');
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, null), 'unconfigured', 'a skipped phase records nothing');
    assert.equal(recordEmptyIntegrationPass(checkout, configuration), true);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, null), 'passed', 'the recorded empty-plan run passes the board gate');
    // The fresh receipt itself must carry no note key (PX-0110).
    const file = path.join(checkout, '.git', 'integration-verification-proof.json');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal('note' in stored, false, 'a new no-gates receipt writes no note');
    // Historical receipts that carry a legacy note stay readable and never
    // surface a gate note again (PX-0110).
    stored.note = 'no gates configured';
    fs.writeFileSync(file, JSON.stringify(stored));
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, null), 'passed', 'a legacy note on a stored receipt changes nothing');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('an unlimited integration dry-run is observable while its real executor runs (PX-0052)', async t => {
  const checkout = gateBoardCheckout(['touch .git/started; while [ ! -f .git/go ]; do sleep 0.02; done']);
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: path.join(checkout, '.git', 'home') });
  const owner = processIdentity(process.pid);
  assert.ok(owner, 'the executor has a stable process identity');
  let running: ReturnType<typeof runPhaseGates> | undefined;
  t.after(async () => { fs.writeFileSync(path.join(checkout, '.git/go'), ''); await running; fs.rmSync(checkout, { recursive: true, force: true }); });
  const observer = new VerificationGateObserver(new VerificationGateEvidenceReader({
    configuration, resolveWorktree: () => checkout, integrationValidation: async () => null,
    isProcessAlive: processLivenessProbe,
  }));
  assert.equal((JSON.parse(fs.readFileSync(path.join(checkout, 'workflow.config.json'), 'utf8')) as { adapters: { gates: { maxConcurrent?: number } } }).adapters.gates.maxConcurrent,
    undefined, 'the repository intentionally leaves integration concurrency unlimited');
  running = runPhaseGates('integration', { slug: 'px-0052', checkoutPath: checkout, log: () => {}, error: () => {},
    configuration, verificationEvidence: createIntegrationVerificationEvidencePort(configuration, owner) });
  for (let waited = 0; waited < 2000 && !fs.existsSync(path.join(checkout, '.git/started')); waited += 20) { await delay(20); }
  assert.equal(await observer.observeGate({ ...GATE_BOARD_MISSION, id: missionId('px-0052') }, null), 'running',
    'omitting maxConcurrent must not hide the live dry-run');
  fs.writeFileSync(path.join(checkout, '.git/go'), '');
  assert.equal((await running).ok, true);
});

test('a failing integration gate settles the board run instead of leaving it running (TASK-2775)', async () => {
  const checkout = gateBoardCheckout(['printf ok', 'printf defect >&2; exit 7']);
  try {
    const { configuration, observer } = gateBoardObserver(checkout);
    const result = await runPhaseGates('integration', { slug: 'task-2775', checkoutPath: checkout, log: () => {}, error: () => {},
      configuration, verificationEvidence: createIntegrationVerificationEvidencePort(configuration) });
    assert.equal(result.ok, false);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'failed');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('a retained equivalent recheck launches only the uncovered gate (TASK-2883.03)', async t => {
  const checkout = mkdtemp('px-retained-recheck-');
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const gates = [
    { key: 'unit', order: 1, command: 'echo unit >> .git/gate-trace' },
    { key: 'gate-1', order: 2, after: ['unit'], resource: 'capacity', reuse: 'clean-tree',
      command: 'test "$GATE_SLOT" = admitted && echo gate-1 >> .git/gate-trace; test -f .git/fixed || { echo defect >&2; exit 7; }' },
  ];
  const repo = initCommittedRepository(checkout, {
    'workflow.config.json': JSON.stringify({ adapters: { gates: { resources: { capacity: 1 }, preIntegration: gates },
      verification: { command: ':', integrationCoverage: { command: ':', checks: { all: ['unit', 'gate-1'] } } } } }),
  });
  const admitted: string[] = [];
  const admission: GateAdmissionPort = {
    assertIndependent: () => {},
    run: async () => assert.fail('the fixture declares only a named resource'),
    runOnResource: async (_root, resource, action, signal) => {
      admitted.push(resource.name);
      assert.equal(resource.capacity, 1);
      return action({ signal: signal!, environment: { GATE_SLOT: 'admitted' }, bindProcessGroup: () => {} });
    },
  };
  const { configuration } = gateBoardObserver(checkout);
  const run = (retainedFailedRunId?: string) => runPhaseGates('integration', {
    slug: GATE_BOARD_MISSION.id, checkoutPath: checkout, admission, configuration, retainedFailedRunId,
    log: () => {}, error: () => {}, verificationEvidence: createIntegrationVerificationEvidencePort(configuration),
  });
  assert.equal((await run()).ok, false);
  const prior = readIntegrationGateRun(checkout, configuration);
  assert.ok(prior?.gateRunId);
  assert.deepEqual(prior.outcomes.map(outcome => outcome.result), ['passed', 'failed']);

  fs.mkdirSync(path.join(checkout, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(checkout, 'backlog', 'tasks', 'state.md'), 'bookkeeping only');
  repo.git('add', 'backlog');
  repo.git('commit', '-m', 'record bookkeeping');
  const context = JSON.stringify({ phase: 'integration', slug: GATE_BOARD_MISSION.id, checkoutPath: checkout, gate: 'gate-1' });
  assert.equal(writeReusableVerificationProof(gates[1].command, checkout, { configuration, context }).ok, true,
    'an unrelated clean-tree proof is available for the failed gate');
  fs.writeFileSync(path.join(checkout, '.git/fixed'), '');
  assert.equal((await run(prior.gateRunId)).ok, true);
  assert.deepEqual(fs.readFileSync(path.join(checkout, '.git/gate-trace'), 'utf8').trim().split('\n'),
    ['unit', 'gate-1', 'gate-1']);
  assert.deepEqual(admitted, ['capacity', 'capacity']);
  const receipt = readIntegrationGateRun(checkout, configuration);
  assert.ok(completeCurrentTestsPass(receipt, repo.git('rev-parse', 'HEAD').trim(), gates));
  assert.notEqual(receipt.gateRunId, prior.gateRunId);
  assert.notEqual(receipt.revision, prior.revision);
  assert.deepEqual(receipt.outcomes.map(outcome => outcome.reusedFrom), [
    { gateRunId: prior.gateRunId, revision: prior.revision, result: 'passed' }, undefined,
  ]);
});

async function retainedRetryFixture(t: TestContext) {
  const checkout = gateBoardCheckout(['true', 'false']);
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  const { configuration } = gateBoardObserver(checkout);
  const gates = [{ key: 'unit', command: 'true', order: 1 }, { key: 'gate-1', command: 'false', order: 2 }];
  const file = path.join(checkout, '.git', 'integration-verification-proof.json');
  const context = { missionId: GATE_BOARD_MISSION.id, operatorInvocation: false };
  const port = createIntegrationVerificationEvidencePort(configuration);
  const initial = await port.start(checkout, gates, context);
  await initial!.complete([{ ...gates[0], exitCode: 0, result: 'passed' }, { ...gates[1], exitCode: 1, result: 'failed' }], 'failed');
  const prior = JSON.parse(fs.readFileSync(file, 'utf8'));
  const retry = { ...context, retainedFailedRunId: prior.run.gateRunId as string };
  return { checkout, configuration, gates, file, context, port, prior, retry };
}

test('a retained recheck only takes attributable passes from the matching failure (TASK-2883.03)', async t => {
  const { checkout, gates, file, port, prior, retry } = await retainedRetryFixture(t);
  for (const [label, invalid] of [
    ['superseded', { ...prior, run: { ...prior.run, gateRunId: 'newer' } }],
    ['unverified inputs', { ...prior, run: { ...prior.run, inputIdentity: null } }],
    ['changed toolchain', { ...prior, run: { ...prior.run, toolchain: 'other' } }],
    ['changed dependencies', { ...prior, gates: [gates[0], { ...gates[1], after: ['unit'] }] }],
    ['cancelled run', { ...prior, status: 'cancelled' }],
    ['absent pass', { ...prior, outcomes: [prior.outcomes[1]] }],
    ...(['blocked', 'cancelled', 'failed'] as const).map(result =>
      [result, { ...prior, outcomes: [{ ...prior.outcomes[0], result }, prior.outcomes[1]] }]),
  ] as const) {
    fs.writeFileSync(file, JSON.stringify(invalid));
    const handle = await port.start(checkout, gates, retry);
    assert.deepEqual(handle?.retainedPasses, [], label);
    await handle?.complete([], 'cancelled');
  }
});

test('incomplete or changed inputs cannot settle a retained recheck as passed (TASK-2883.03)', async t => {
  const { checkout, configuration, gates, file, context, port, prior, retry } = await retainedRetryFixture(t);
  const incomplete = await port.start(checkout, gates, retry);
  assert.equal(incomplete?.retainedPasses?.length, 1);
  await assert.rejects(async () => incomplete!.complete(incomplete!.retainedPasses!, 'passed'), /complete current receipt/);
  assert.equal(readIntegrationGateRun(checkout, configuration)?.status, 'cancelled');

  fs.writeFileSync(file, JSON.stringify(prior));
  fs.writeFileSync(path.join(checkout, 'untracked-input'), 'new verification input');
  const handle = await port.start(checkout, gates, retry);
  assert.deepEqual(handle?.retainedPasses, []);
  const unidentified = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual([unidentified.run.inputIdentity, unidentified.run.toolchain, unidentified.run.scope], [null, null, null]);
  assert.equal(readIntegrationGateRun(checkout, configuration)?.status, 'running', 'explicit null identity is observable');
  await handle?.complete([], 'cancelled');

  fs.unlinkSync(path.join(checkout, 'untracked-input'));
  const drifted = await port.start(checkout, gates, context);
  fs.writeFileSync(path.join(checkout, 'untracked-input'), 'changed during the failed attempt');
  await drifted!.complete(prior.outcomes, 'failed');
  fs.unlinkSync(path.join(checkout, 'untracked-input'));
  const restored = readIntegrationGateRun(checkout, configuration);
  assert.ok(restored?.gateRunId);
  const rerun = await port.start(checkout, gates, { ...context, retainedFailedRunId: restored.gateRunId });
  assert.deepEqual(rerun?.retainedPasses, []);
  await rerun?.complete([], 'cancelled');
});

test('a stopped retained recheck requires fresh execution on restart (TASK-2883.03)', async t => {
  const checkout = gateBoardCheckout(['true', 'false']);
  const controller = new AbortController();
  let rechecking: ReturnType<typeof runPhaseGates> | undefined;
  t.after(async () => {
    controller.abort();
    try { await rechecking; }
    finally { fs.rmSync(checkout, { recursive: true, force: true }); }
  });
  const { configuration } = gateBoardObserver(checkout);
  const trace: string[] = [];
  const run = (status: number, retainedFailedRunId?: string, stop = false) => runPhaseGates('integration', {
    slug: GATE_BOARD_MISSION.id, checkoutPath: checkout, configuration, retainedFailedRunId,
    signal: stop ? controller.signal : undefined, log: () => {}, error: () => {},
    verificationEvidence: createIntegrationVerificationEvidencePort(configuration),
    commandRunner: command => {
      trace.push(command);
      if (stop && command === 'false') {
        assert.equal(readIntegrationGateRun(checkout, configuration)?.status, 'running');
        controller.abort();
        return { status: null, interrupted: true, stdout: '', stderr: '' };
      }
      return { status: command === 'true' ? 0 : status, stdout: '', stderr: 'defect' };
    },
  });
  assert.equal((await run(7)).ok, false);
  const prior = readIntegrationGateRun(checkout, configuration);
  assert.ok(prior?.gateRunId);
  rechecking = run(0, prior.gateRunId, true);
  assert.equal((await rechecking).cancelled, true);
  const stopped = readIntegrationGateRun(checkout, configuration);
  assert.equal(stopped?.status, 'cancelled');
  assert.deepEqual(stopped?.outcomes.map(outcome => [outcome.result, outcome.reusedFrom?.gateRunId]),
    [['passed', prior.gateRunId], ['cancelled', undefined]]);
  assert.equal((await run(0, prior.gateRunId)).ok, true);
  assert.deepEqual(trace, ['true', 'false', 'false', 'true', 'false']);
  assert.equal(readIntegrationGateRun(checkout, configuration)?.status, 'passed');
});

test('a record missing a field the writer always stores is absent evidence (TASK-2884)', async t => {
  const { checkout, configuration, gates, file, port, prior, retry } = await retainedRetryFixture(t);
  assert.equal(readIntegrationGateRun(checkout, configuration)?.status, 'failed');
  for (const field of ['startedAt', 'finishedAt', 'gateRunId', 'inputIdentity', 'toolchain', 'scope', 'attempt', 'owner']) {
    const run = { ...prior.run };
    delete run[field];
    fs.writeFileSync(file, JSON.stringify({ ...prior, run }));
    assert.equal(readIntegrationGateRun(checkout, configuration), null, field);
    const handle = await port.start(checkout, gates, retry);
    assert.deepEqual(handle?.retainedPasses, [], `no pass is retained without run.${field}`);
    await handle?.complete([], 'cancelled');
  }
});

test('integration start and authoritative settlement share one gate run correlation (TASK-2859.10)', async () => {
  const checkout = gateBoardCheckout(['true']);
  try {
    const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: path.join(checkout, '.git', 'home') });
    const starts: TestsActionStartFacts[] = [];
    const settlements: { gateRunId: string; passed: boolean }[] = [];
    const evidence = createIntegrationVerificationEvidencePort(configuration, null,
      { observe: async facts => { starts.push(facts); }, settle: async facts => { settlements.push(facts); } });
    const result = await runPhaseGates('integration', { slug: 'task-2859.10', checkoutPath: checkout,
      gates: [{ key: 'unit', command: 'true', order: 1 }], commandRunner: () => ({ status: 0, stdout: '', stderr: '' }),
      operatorInvocation: true, verificationEvidence: evidence, log: () => {}, error: () => {} });
    const settled = readIntegrationGateRun(checkout, configuration);
    assert.equal(result.ok, true);
    assert.equal(starts.length, 1);
    assert.ok(starts[0]!.gateRunId);
    assert.equal(starts[0]!.verdictCorrelation, starts[0]!.gateRunId);
    assert.equal(starts[0]!.operatorInvocation, true);
    assert.equal(settled?.gateRunId, starts[0]!.gateRunId);
    assert.equal(settled?.status, 'passed');
    assert.deepEqual(settled?.outcomes.map(outcome => outcome.result), ['passed']);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(settlements.map(item => [item.gateRunId, item.passed]), [[starts[0]!.gateRunId, true]],
      'the gate run verdict settles the tests start it began, by the same gate run id (TASK-2867.07)');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('cancelled and interrupted integration attempts cannot inherit a prior pass (TASK-2775)', async () => {
  const checkout = gateBoardCheckout(['true']);
  try {
    const { configuration, observer } = gateBoardObserver(checkout);
    const port = createIntegrationVerificationEvidencePort(configuration);
    const gates = [{ key: 'unit', command: 'true' }];
    const passed = (await port.start(checkout, gates,
      { missionId: GATE_BOARD_MISSION.id, operatorInvocation: false }))!;
    passed.complete([{ ...gates[0], exitCode: 0 }], 'passed');
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'passed');
    const retry = (await port.start(checkout, gates,
      { missionId: GATE_BOARD_MISSION.id, operatorInvocation: false }))!;
    const running = readIntegrationGateRun(checkout, configuration);
    assert.deepEqual([running?.status, running?.finishedAt, running?.attempt, running?.owner], ['running', null, 'op-7:1', null]);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'running');
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, { ...GATE_BOARD_ATTEMPT, phase: 'interrupted' }), 'not-run');
    retry.complete([{ ...gates[0], exitCode: null }], 'cancelled');
    const cancelled = readIntegrationGateRun(checkout, configuration);
    assert.ok(cancelled?.finishedAt);
    assert.equal(cancelled.gateRunId, running?.gateRunId);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'failed');
    const repair = (await port.start(checkout, gates,
      { missionId: GATE_BOARD_MISSION.id, operatorInvocation: false }))!;
    repair.complete([{ ...gates[0], exitCode: 0 }], 'passed');
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'passed');
    const { spawnSync } = await import('node:child_process');
    assert.equal(spawnSync('git', ['-C', checkout, 'checkout', '-b', 'mission/other'], { encoding: 'utf8' }).status, 0);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'stale', 'another mission branch cannot inherit the result');
    assert.equal(spawnSync('git', ['-C', checkout, 'checkout', 'main'], { encoding: 'utf8' }).status, 0);
    fs.writeFileSync(path.join(checkout, 'changed'), 'new input');
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'stale');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('a stopped final quality gate leaves no reusable receipt and a fresh retry records one (PX-0082.05)', async t => {
  // workflow-0df3fd9a-5d78-40b0-839f-9572feeb5f37 was terminated after
  // coverage-merge passed with quality-gate still running.
  const checkout = mkdtemp('px-quality-stop-');
  const hold = path.join(checkout, '.git', 'hold-quality');
  const entered = path.join(checkout, '.git', 'quality-entered');
  const controller = new AbortController();
  let pending: ReturnType<typeof runPhaseGates> | undefined;
  t.after(async () => {
    controller.abort();
    try { await pending; }
    finally { fs.rmSync(checkout, { recursive: true, force: true }); }
  });
  const gates = [
    { key: 'coverage-merge', command: 'printf "merged\\n" >> .git/gate-trace', order: 1 },
    { key: 'quality-gate', command: 'printf "quality\\n" >> .git/gate-trace; if test -f .git/hold-quality; then touch .git/quality-entered; sleep 30; fi',
      order: 2, after: ['coverage-merge'] },
  ];
  const repo = initCommittedRepository(checkout, {
    'workflow.config.json': JSON.stringify({ adapters: { gates: { preIntegration: gates } } }),
  });
  const revision = repo.git('rev-parse', 'HEAD').trim();
  const { configuration } = gateBoardObserver(checkout);
  const run = (signal?: AbortSignal) => runPhaseGates('integration', {
    slug: GATE_BOARD_MISSION.id, checkoutPath: checkout, configuration, signal,
    log: () => {}, error: () => {}, verificationEvidence: createIntegrationVerificationEvidencePort(configuration),
  });
  const read = () => readIntegrationGateRun(checkout, configuration);
  assert.equal((await run()).ok, true);
  const previous = read();
  assert.ok(completeCurrentTestsPass(previous, revision, gates) && previous.gateRunId);

  fs.writeFileSync(hold, '');
  pending = run(controller.signal);
  const deadline = AbortSignal.timeout(1500);
  while (!fs.existsSync(entered)) { await delay(10, undefined, { signal: deadline }); }
  const running = read();
  assert.ok(running?.gateRunId);
  assert.notEqual(running.gateRunId, previous.gateRunId);
  assert.deepEqual([running.status, running.revision], ['running', revision]);
  assert.equal(completeCurrentTestsPass(running, revision, gates), false);
  controller.abort();
  assert.equal((await pending).cancelled, true);
  const stopped = read();
  assert.deepEqual([stopped?.gateRunId, stopped?.status, stopped?.revision], [running.gateRunId, 'cancelled', revision]);
  assert.deepEqual(stopped?.outcomes.map(({ key, result }) => [key, result]),
    [['coverage-merge', 'passed'], ['quality-gate', 'cancelled']]);
  assert.equal(completeCurrentTestsPass(stopped, revision, gates), false);

  fs.unlinkSync(hold);
  assert.equal((await run()).ok, true);
  const retried = read();
  assert.ok(completeCurrentTestsPass(retried, revision, gates) && retried.gateRunId);
  assert.notEqual(retried.gateRunId, running.gateRunId);
  assert.notEqual(retried.gateRunId, previous.gateRunId);
  assert.deepEqual(fs.readFileSync(path.join(checkout, '.git', 'gate-trace'), 'utf8').trim().split('\n'),
    ['merged', 'quality', 'merged', 'quality', 'merged', 'quality']);
});

test('an aggregate integration run persists every failure, blocked and cancelled part distinctly (px-0050.01)', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gates-aggregate-record-'));
  try {
    initCommittedRepository(checkout, { 'workflow.config.json': JSON.stringify({ adapters: { gates: { preIntegration: [
      { key: 'unit', command: 'printf unit-defect >&2; exit 3', order: 1 },
      { key: 'lint', command: 'printf lint-defect >&2; exit 4', order: 2 },
      { key: 'good', command: 'true', order: 3 },
      { key: 'sonar', command: 'touch .git/must-not-run', order: 4, after: ['unit', 'good'] },
    ] } } }) });
    const { configuration, observer } = gateBoardObserver(checkout);
    const result = await runPhaseGates('integration', { slug: 'px-0050', checkoutPath: checkout, log: () => {}, error: () => {},
      maxParallel: 3, configuration, verificationEvidence: createIntegrationVerificationEvidencePort(configuration) });
    assert.equal(result.ok, false);
    assert.equal(fs.existsSync(path.join(checkout, '.git/must-not-run')), false);
    const revision = spawnSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
    const record = JSON.parse(fs.readFileSync(path.join(checkout, '.git/integration-verification-proof.json'), 'utf8'));
    assert.equal(record.status, 'failed');
    assert.equal(record.revision, revision, 'the tested revision is retained');
    const byKey = Object.fromEntries(record.outcomes.map((outcome: { key: string }) => [outcome.key, outcome]));
    assert.deepEqual([byKey.unit.result, byKey.unit.exitCode, byKey.unit.diagnostics, byKey.unit.command], ['failed', 3, 'unit-defect', 'printf unit-defect >&2; exit 3']);
    assert.equal(byKey.unit.failureReason.code, 'gate-failed', 'the failed receipt keeps the machine reason (px-0095.05)');
    assert.deepEqual([byKey.lint.result, byKey.lint.exitCode, byKey.lint.diagnostics], ['failed', 4, 'lint-defect']);
    assert.equal(byKey.good.result, 'passed');
    assert.deepEqual([byKey.sonar.result, byKey.sonar.exitCode, byKey.sonar.blockedBy], ['blocked', null, ['unit']]);
    assert.equal(await observer.observeGate(GATE_BOARD_MISSION, GATE_BOARD_ATTEMPT), 'failed');

    const reader = new VerificationGateEvidenceReader({ configuration, resolveWorktree: () => checkout, integrationValidation: async () => null });
    const plan = ['unit', 'lint', 'good', 'sonar'].map(key => ({ key, command: byKey[key].command }));
    const evidence = await reader.readIntegrationGates({ repositoryId: GATE_BOARD_MISSION.repositoryId, missionId: GATE_BOARD_MISSION.id }, GATE_BOARD_ATTEMPT);
    const sonar = evidence.gates.find(gate => gate.key === 'sonar')!;
    assert.deepEqual([sonar.proof.state, sonar.failure], ['absent', null], 'a blocked part is neither a pass nor a test failure');
    assert.equal(evidence.gates.find(gate => gate.key === 'unit')!.failure?.exitCode, 3);
    assert.equal(evidence.gates.find(gate => gate.key === 'good')!.proof.state, 'current');

    const port = createIntegrationVerificationEvidencePort(configuration);
    (await port.start(checkout, plan,
      { missionId: GATE_BOARD_MISSION.id, operatorInvocation: false }))!.complete([
      { key: 'unit', command: plan[0].command, exitCode: null, result: 'cancelled', signal: 'SIGTERM' },
      { key: 'good', command: 'true', exitCode: null, result: 'cancelled' },
    ], 'cancelled');
    const cancelled = await reader.readIntegrationGates({ repositoryId: GATE_BOARD_MISSION.repositoryId, missionId: GATE_BOARD_MISSION.id }, GATE_BOARD_ATTEMPT);
    assert.deepEqual(cancelled.gates.map(gate => [gate.key, gate.proof.state, gate.failure]).filter(([key]) => key === 'unit' || key === 'good'),
      [['unit', 'absent', null], ['good', 'absent', null]], 'cancelled parts are neither passes nor failures');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});
