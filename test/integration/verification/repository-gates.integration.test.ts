import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MAX_GATE_OUTPUT_CHARS } from '../../../src/adapters/config/gate-dashboard.js';
import { runGateCommand,runPhaseGates } from '../../../src/adapters/config/repository-gates.js';
import { registerFixtureCleanup } from '../../helpers/fixture-cleanup.js';
import { initCommittedRepository } from '../../fixtures/git-repository.js';
import { createReviewPreparationPorts } from '../../../src/adapters/cli/commands/review-preparation.js';
import { configureGateAdmission, type GateAdmissionPort } from '../../../src/application/ports/gate-admission.js';
import { DeclaredGateRunner } from '../../../src/application/review-preparation-declared-gates.js';
import { resolveConfiguration, workflowExecutionConfiguration } from '../../../src/composition/config.js';
import verify from '../../../src/adapters/verification/verification.js';

test('a declared gate consumes a matching repository verifier pass (TASK-2715)', async t => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-declared-proof-'));
  registerFixtureCleanup(t, () => fs.rmSync(checkout, { recursive: true, force: true }));
  const command = 'printf x >> .git/launches';
  initCommittedRepository(checkout, {
    'workflow.config.json': JSON.stringify({ adapters: { verification: { command } } }),
  });
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: path.join(checkout, '.git', 'proof-home') });
  const oldCwd = process.cwd();
  try {
    process.chdir(checkout);
    assert.equal((await verify([], { configuration, log: () => {} })).status, 0);
    const declared = createReviewPreparationPorts(configuration).declaredGateExecution;
    assert.equal((await declared.run([command], checkout, () => {})).ok, true);
    assert.equal(fs.readFileSync(path.join(checkout, '.git', 'launches'), 'utf8'), 'x');
  } finally { process.chdir(oldCwd); }
});

for (const admitted of [false, true]) {
  test(`configured gate uses the ${admitted ? 'admitted' : 'unadmitted'} declared proof with equivalent inputs (TASK-2883.01)`, async t => {
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gate-coverage-'));
    registerFixtureCleanup(t, () => fs.rmSync(checkout, { recursive: true, force: true }));
    const command = '/usr/bin/env -i /bin/sh ./gate.sh';
    const gate = { key: 'verification', command, order: 0, reuse: 'clean-tree' as const };
    const repo = initCommittedRepository(checkout, {
      'workflow.config.json': JSON.stringify({ adapters: { gates: {
        preIntegration: [gate], ...(admitted ? { maxConcurrent: 1 } : {}),
      } } }),
      'gate.sh': 'printf "%s\\n" "${PARALLIX_PHASE-unset}" >> .git/launches\n[ ! -f .git/fail ]\n',
    });
    const launchLog = path.join(checkout, '.git', 'launches');
    const source = { ...process.env, PARALLIX_HOME: path.join(checkout, '.git', 'proof-home') };
    const handoff = workflowExecutionConfiguration(resolveConfiguration({ ...source, PARALLIX_OPERATION_CAPTURE: 'capture-a' }), 'declared', 1);
    const integration = workflowExecutionConfiguration(resolveConfiguration({ ...source, PARALLIX_OPERATION_CAPTURE: 'capture-b' }), 'configured', 2);
    if (admitted) {
      const run: GateAdmissionPort['run'] = (_root, action) =>
        action({ environment: {}, signal: new AbortController().signal, bindProcessGroup() {} });
      configureGateAdmission({ run, runOnResource: (root, _resource, action) => run(root, action), assertIndependent() {} });
      t.after(() => configureGateAdmission(null));
    }
    const declared = new DeclaredGateRunner(createReviewPreparationPorts(handoff));
    const log = () => {};
    const options = { checkoutPath: checkout, slug: 'task-2883.01', configuration: integration, log, error: log };
    const judged = repo.git('rev-parse', 'HEAD').trim();
    assert.equal((await declared.executeGateCommands([command], checkout, { log })).ok, true);
    const reused = await runPhaseGates('integration', options);
    assert.equal(reused.outcomes?.[0].reused, true);
    assert.match(reused.outcomes?.[0].stdout ?? '', new RegExp(judged));
    assert.equal(fs.readFileSync(launchLog, 'utf8'), 'unset\n');

    const runWithoutOptIn = await runPhaseGates('integration', { ...options, gates: [{ ...gate, reuse: 'never' }] });
    assert.equal(runWithoutOptIn.outcomes?.[0].reused, undefined);
    assert.equal(fs.readFileSync(launchLog, 'utf8'), 'unset\nunset\n');

    const phaseCommand = '/bin/sh ./gate.sh';
    const configPath = path.join(checkout, 'workflow.config.json');
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    config.adapters.gates.preIntegration[0].command = phaseCommand;
    fs.writeFileSync(configPath, JSON.stringify(config));
    repo.git('commit', '-am', 'use the phase environment');
    assert.equal((await declared.executeGateCommands([phaseCommand], checkout, { log })).ok, true);
    const phaseRun = await runPhaseGates('integration', options);
    assert.equal(phaseRun.outcomes?.[0].reused, undefined);
    assert.match(fs.readFileSync(launchLog, 'utf8'), /integration\n$/);
  });
}

test('a newer applicable declared failure defeats an older configured proof (TASK-2883.01)', async t => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gate-failure-proof-'));
  registerFixtureCleanup(t, () => fs.rmSync(checkout, { recursive: true, force: true }));
  const command = '/usr/bin/env -i /bin/sh ./gate.sh';
  initCommittedRepository(checkout, {
    'workflow.config.json': JSON.stringify({ adapters: { gates: {
      preIntegration: [{ key: 'verification', command, order: 0, reuse: 'clean-tree' }],
    } } }),
    'gate.sh': '[ ! -f .git/fail ]\n',
  });
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: path.join(checkout, '.git', 'proof-home') });
  const declared = new DeclaredGateRunner(createReviewPreparationPorts(configuration));
  const log = () => {};
  const run = () => runPhaseGates('integration', { checkoutPath: checkout, slug: 'task-2883.01', configuration, log, error: log });
  assert.equal((await run()).ok, true);
  fs.writeFileSync(path.join(checkout, '.git', 'fail'), '');
  assert.equal((await declared.executeGateCommands([command], checkout, { log })).ok, false);
  const failed = await run();
  assert.equal(failed.ok, false);
  assert.equal(failed.failedGate?.exitCode, 1);
  assert.equal(failed.failedGate?.reused, undefined);
});

test('configured parallel integration gates run real commands through the phase boundary', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gates-integration-'));
  try {
    fs.writeFileSync(path.join(checkout, 'workflow.config.json'), JSON.stringify({ adapters: { gates: {
      parallel: { preIntegration: 2 },
      preIntegration: [
        { key: 'producer', command: 'sleep 0.05; printf artifact > artifact.txt', order: 1 },
        { key: 'independent', command: 'sleep 0.05; printf independent', order: 2 },
        { key: 'consumer', command: 'test "$(cat artifact.txt)" = artifact && printf consumed', order: 3, after: ['producer'] },
      ],
    } } }));
    const output: string[] = [];
    const result = await runPhaseGates('integration', { slug: 'task-2558', checkoutPath: checkout, log: line => output.push(line) });
    assert.equal(result.ok, true);
    assert.equal(result.executed, 3);
    assert.doesNotMatch(output.join('\n'), /consumed/, 'successful child output stays off the parent console');
    assert.equal(result.outcomes?.find(outcome => outcome.key === 'consumer')?.stdout, 'consumed');
    assert.equal(fs.readFileSync(path.join(checkout, 'artifact.txt'), 'utf8'), 'artifact');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('handoff failure terminates an active process group and preserves rebound evidence', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gates-fail-fast-'));
  try {
    const started = Date.now();
    const result = await runPhaseGates('handoff', {
      slug: 'task-2586', checkoutPath: checkout, maxParallel: 2, log: () => {}, error: () => {},
      gates: [
        { key: 'red', command: 'while [ ! -f ready ]; do sleep 0.01; done; printf defect >&2; exit 7', order: 1 },
        { key: 'peer', command: 'touch ready; sleep 30; touch leaked', order: 2 },
        { key: 'queued', command: 'touch queued', order: 3 },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, false);
    assert.equal(result.failedGate?.key, 'red');
    assert.equal(result.failedGate?.exitCode, 7);
    assert.equal(result.failedGate?.stderr, 'defect');
    assert.equal(result.executed, 2);
    assert.ok(Date.now() - started < 5000, 'peer termination avoids its 30-second wait');
    assert.equal(fs.existsSync(path.join(checkout, 'leaked')), false);
    assert.equal(fs.existsSync(path.join(checkout, 'queued')), false);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('integration failure leaves real peer processes and queued gates running to completion (px-0050.01)', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gates-aggregate-'));
  try {
    const result = await runPhaseGates('integration', {
      slug: 'task-2586', checkoutPath: checkout, maxParallel: 2, log: () => {}, error: () => {},
      gates: [
        { key: 'red', command: 'while [ ! -f ready ]; do sleep 0.01; done; printf defect >&2; exit 7', order: 1 },
        { key: 'peer', command: 'touch ready; sleep 0.3; touch finished', order: 2 },
        { key: 'queued', command: 'touch queued', order: 3 },
        { key: 'dependent', command: 'touch dependent', order: 4, after: ['red'] },
      ],
    });
    assert.equal(result.ok, false);
    assert.equal(result.cancelled, false);
    assert.equal(result.failedGate?.key, 'red');
    assert.equal(result.failedGate?.stderr, 'defect');
    assert.equal(result.executed, 3);
    assert.deepEqual(result.blocked?.map(gate => gate.key), ['dependent']);
    assert.equal(fs.existsSync(path.join(checkout, 'finished')), true, 'the independent peer was not terminated');
    assert.equal(fs.existsSync(path.join(checkout, 'queued')), true);
    assert.equal(fs.existsSync(path.join(checkout, 'dependent')), false);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('operator cancellation terminates real owned process groups while earlier failures stay failures (px-0050.01)', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gates-cancel-'));
  try {
    const controller = new AbortController();
    let markRedSettled!: () => void;
    const redSettled = new Promise<void>(resolve => { markRedSettled = resolve; });
    const started = Date.now();
    const running = runPhaseGates('integration', {
      slug: 'task-2586', checkoutPath: checkout, maxParallel: 2, log: () => {},
      error: line => { if (line.includes('Repository gate "red" exited with code 7')) { markRedSettled(); } },
      signal: controller.signal,
      gates: [
        { key: 'red', command: 'printf defect >&2; exit 7', order: 1 },
        { key: 'peer', command: 'touch ready; sleep 30; touch leaked', order: 2 },
        { key: 'after-peer', command: 'touch started-after-peer', order: 3, after: ['peer'] },
      ],
    });
    while (!fs.existsSync(path.join(checkout, 'ready'))) { await new Promise(resolve => setTimeout(resolve, 10)); }
    await redSettled;
    controller.abort();
    const result = await running;
    assert.equal(result.cancelled, true);
    assert.deepEqual(result.failures?.map(outcome => outcome.key), ['red']);
    assert.deepEqual([...result.cancelledGates!].sort(), ['after-peer', 'peer']);
    assert.ok(Date.now() - started < 5000, 'the owned child was stopped rather than awaited');
    assert.equal(fs.existsSync(path.join(checkout, 'leaked')), false);
    assert.equal(fs.existsSync(path.join(checkout, 'started-after-peer')), false);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('a stale coverage report cannot release the dependent Sonar gate', async () => {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'px-coverage-gate-'));
  try {
    fs.mkdirSync(path.join(checkout, 'coverage'));
    fs.writeFileSync(path.join(checkout, 'coverage/lcov.info'), 'stale');
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 2,
      gates: [
        { key: 'coverage-merge', command: 'rm -f coverage/lcov.info && false && test -s coverage/lcov.info', order: 1 },
        { key: 'quality-gate', command: 'printf scanned > scan.txt', order: 2, after: ['coverage-merge'] },
      ],
    });
    assert.equal(result.failedGate?.key, 'coverage-merge');
    assert.equal(fs.existsSync(path.join(checkout, 'coverage/lcov.info')), false);
    assert.equal(fs.existsSync(path.join(checkout, 'scan.txt')), false);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('cancel escalates from TERM to KILL when a gate ignores TERM', async () => {
  const controller = new globalThis.AbortController();
  const started = Date.now();
  const result = await runGateCommand("trap '' TERM; printf ready; remaining=3; while [ \"$remaining\" -gt 0 ]; do sleep 1; remaining=$((remaining - 1)); done", [], {
    cwd: process.cwd(), env: process.env, stdio: 'pipe', signal: controller.signal, terminationGraceMs: 30,
    onOutput: chunk => { if (chunk.includes('ready')) controller.abort(); },
  });
  assert.equal(result.status, null);
  assert.match(result.stdout, /ready/);
  assert.ok(Date.now() - started < 1000, 'the watchdog resolves a TERM-resistant gate');
});

test('gate output retention keeps a bounded tail', async () => {
  const result = await runGateCommand(`${process.execPath} -e 'process.stdout.write("x".repeat(1100000))'`, [], {
    cwd: process.cwd(), env: process.env, stdio: 'pipe',
  });
  assert.equal(result.status, 0);
  assert.equal(result.cpu?.provenance, 'bash-time-waited-tree');
  assert.ok((result.cpu?.userUs ?? -1) >= 0);
  assert.ok((result.cpu?.systemUs ?? -1) >= 0);
  assert.ok(result.stdout.length <= MAX_GATE_OUTPUT_CHARS);
  assert.match(result.stdout, /^\[Earlier gate output truncated\]/);
  assert.match(result.stdout, /x+$/);
});

test('serial non-TTY gate output arrives before the gate finishes', async () => {
  const script = `import { createGateAdmission } from './src/composition/gate-admission.ts';
    import { resolveConfiguration } from './src/composition/config.ts';
    import { runPhaseGates } from './src/adapters/config/repository-gates.ts';
    await runPhaseGates('integration', { slug: 'task-2558', checkoutPath: process.cwd(), admission: createGateAdmission(resolveConfiguration(process.env)),
      gates: [{ key: 'slow', command: 'printf ready; sleep 0.2; printf done', order: 1 }], maxParallel: 1 });`;
  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
  });
  let sawReadyWhileRunning = false;
  let output = '';
  child.stdout.on('data', chunk => {
    output += String(chunk);
    if (output.includes('ready') && !output.includes('done') && child.exitCode === null) { sawReadyWhileRunning = true; }
  });
  const exitCode = await new Promise<number | null>(resolve => child.once('close', resolve));
  assert.equal(exitCode, 0);
  assert.equal(sawReadyWhileRunning, true);
  assert.match(output, /done/);
});

/** Read pids a gate's descendants wrote, and SIGKILL any survivors when the case ends. */
function descendantPids(t: import('node:test').TestContext): { file: string; pids: () => number[] } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gate-descendant-'));
  const file = path.join(root, 'pids');
  const pids = () => fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(Number) : [];
  registerFixtureCleanup(t, () => {
    for (const pid of pids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ } }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { file, pids };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a gate settles on its own exit while a quiet descendant keeps its pipes, without signalling it (TASK-2806)', async t => {
  const descendant = descendantPids(t);
  const started = Date.now();
  const result = await runGateCommand(`sleep 3 & echo $! > ${descendant.file}; printf done`, [], { cwd: process.cwd(), env: process.env, stdio: 'pipe' });
  assert.deepEqual({ status: result.status, signal: result.signal, stdout: result.stdout }, { status: 0, signal: null, stdout: 'done' });
  assert.ok(Date.now() - started < 2000, 'the gate result does not wait for the descendant');
  assert.equal(alive(descendant.pids()[0]), true, 'the descendant is left running');
  assert.ok(result.wallMs !== null && result.wallMs !== undefined && result.wallMs < Date.now() - started,
    'child wall time ends at exit and excludes the inherited-output drain (px-0095.05)');
});

test('a missing gate shell is an infrastructure refusal with no child measurement (px-0095.05)', async t => {
  const { file } = descendantPids(t);
  const result = await runGateCommand('true', [], { cwd: process.cwd(), env: { ...process.env, PATH: path.dirname(file) }, stdio: 'pipe' });
  assert.deepEqual([result.status, result.signal, result.wallMs, result.cpu], [null, null, null, null]);
  assert.equal(result.failureReason?.code, 'infrastructure');
  assert.equal(result.failureReason?.context?.errno, 'ENOENT');
  assert.match(result.stderr, /Ensure Bash is executable on PATH/);
});

test('a continuously writing descendant cannot hold a settled gate open (TASK-2806 F1)', { timeout: 5000 }, async t => {
  // The writer ignores SIGPIPE, so its survival shows the runner sent it nothing.
  const descendant = descendantPids(t);
  const started = Date.now();
  const result = await runGateCommand(`(trap '' PIPE; remaining=40; while [ "$remaining" -gt 0 ]; do printf . 2>/dev/null; sleep 0.05; remaining=$((remaining - 1)); done) & echo $! > ${descendant.file}; printf done`, [], { cwd: process.cwd(), env: process.env, stdio: 'pipe' });
  const elapsedMs = Date.now() - started;
  assert.deepEqual({ status: result.status, signal: result.signal }, { status: 0, signal: null });
  assert.match(result.stdout, /done/);
  assert.ok(elapsedMs < 1500, `settled ${elapsedMs} ms after the gate exited`);
  assert.equal(alive(descendant.pids()[0]), true, 'the writer is left running, not signalled');
});

test('a quiet live gate is awaited past the exit drain window (TASK-2806)', async () => {
  const started = Date.now();
  const result = await runGateCommand('sleep 0.8; printf finished', [], { cwd: process.cwd(), env: process.env, stdio: 'pipe' });
  assert.deepEqual({ status: result.status, stdout: result.stdout }, { status: 0, stdout: 'finished' });
  assert.ok(Date.now() - started >= 800, 'a running gate is never settled as idle');
});

// The grace outlasts the exit drain window, so an early exit settlement would be observable.
test('cancellation still escalates to the gate group after the gate shell exits on TERM (TASK-2806)', async t => {
  const descendant = descendantPids(t);
  const controller = new globalThis.AbortController();
  const result = await runGateCommand(`(trap '' TERM; echo $BASHPID > ${descendant.file}; remaining=40; while [ "$remaining" -gt 0 ]; do sleep 0.05; remaining=$((remaining - 1)); done) & sleep 0.05; printf ready; wait`, [], {
    cwd: process.cwd(), env: process.env, stdio: 'pipe', signal: controller.signal, terminationGraceMs: 1000,
    onOutput: chunk => { if (chunk.includes('ready')) controller.abort(); },
  });
  assert.deepEqual({ status: result.status, signal: result.signal }, { status: null, signal: 'SIGKILL' });
  assert.match(result.stderr, /cancelled after termination grace/);
  const [pid] = descendant.pids();
  for (let waited = 0; alive(pid) && waited < 1000; waited += 20) { await new Promise(resolve => setTimeout(resolve, 20)); }
  assert.equal(alive(pid), false, 'cancellation, unlike a settled gate, terminates the group');
});
