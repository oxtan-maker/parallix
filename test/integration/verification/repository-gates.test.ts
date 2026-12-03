// Configured gate scheduling and proof reuse with injected gate runners.
// Proof cases use real Git in a disposable checkout.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  type GateCommandRunner,
  buildGateEnv,
  loadPhaseGates,
  loadPhaseGateParallelism,
  loadRequirePreIntegration,
  runPhaseGates,
  validateRepositoryGates,
} from '../../../src/adapters/config/repository-gates.js';
import { loadEffectiveConfig, resolveGateResources, resolveMaxConcurrentGates, resolveVerificationResource, validateWorkflowConfig } from '../../../src/adapters/config/product-config.js';
import { unitGroupFailure } from '../../lib/unit-group-failure.js';
import { elideBounceOutput } from '../../../src/application/output-elision.js';
import { configureVerificationObservation } from '../../../src/application/ports/verification-observation.js';
import { resolveConfiguration, workflowExecutionConfiguration } from '../../../src/composition/config.js';
import { registerFixtureCleanup } from '../../helpers/fixture-cleanup.js';
import { seedGit } from '../../fixtures/git-repository.js';

test('parallel unit gate retains failed assertions after a passing group for repair prompts (TASK-2637.03)', () => {
  const assertion = 'AssertionError: checkpointValidation is missing from the execute fixture';
  const failed = `✖ stale execute fixture\nℹ fail 1\n✖ failing tests:\n${assertion}`;
  const passing = `${'✔ unrelated passing case\n'.repeat(4000)}ℹ pass 2019\nℹ fail 0`;
  const error = unitGroupFailure('safe', 1, null, failed, 'worker diagnostic');
  const promptDiagnostic = elideBounceOutput(`${'gate setup\n'.repeat(1000)}${failed}\n${passing}\n${error.message}`);
  assert.ok(promptDiagnostic.includes(assertion), 'the failure must survive bounce output elision');
  assert.match(error.message, /worker diagnostic/);
  assert.match(error.message, /safe unit group failed: exit=1/);
});

/** Create a throwaway checkout directory that exists on disk. */
function makeCheckout(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gates-'));
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture repo\n');
  return dir;
}

function makeProofCheckout(t: TestContext) {
  const checkout = makeCheckout();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'px-proof-home-'));
  registerFixtureCleanup(t, () => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(checkout, { recursive: true, force: true });
  });
  const git = (args: string[]) => checkoutGit(checkout, args);
  seedGit(checkout, [
    ['init', '--template='], ['checkout', '-b', 'main'],
    ['config', 'user.name', 'Test User'], ['config', 'user.email', 'test@example.com'],
    ['add', 'README.md'], ['commit', '-m', 'init'],
  ]);
  return { checkout, home, git };
}

function checkoutGit(checkout: string, args: string[]): string {
  const result = spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout.trim();
}

test('a completed same-tree rebase reuses the gate pass at its judged revision (TASK-2883.01)', async t => {
  const { checkout, home, git } = makeProofCheckout(t);
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: home });
  git(['checkout', '-b', 'mission/task-2883.01']);
  fs.writeFileSync(path.join(checkout, 'README.md'), '# mission change\n');
  git(['commit', '-am', 'mission change']);
  const judged = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  let launches = 0;
  const run = (operation: string, generation: number) => runPhaseGates('integration', {
    slug: 'task-2883.01', checkoutPath: checkout,
    configuration: workflowExecutionConfiguration(configuration, operation, generation), log: () => {}, error: () => {},
    gates: [{ key: 'verify', command: 'true', order: 0, reuse: 'clean-tree' }],
    commandRunner: (_command, _args, launch) => {
      launches++;
      assert.equal(launch.env.PARALLIX_VERIFICATION_WORKFLOW, `${generation}:${operation}`);
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal((await run('before-rebase', 1)).ok, true);
  seedGit(checkout, [
    ['checkout', 'main'], ['commit', '--allow-empty', '-m', 'advance base'],
    ['checkout', 'mission/task-2883.01'], ['rebase', 'main'],
  ]);
  assert.notEqual(git(['rev-parse', 'HEAD']), judged);
  assert.equal(git(['rev-parse', 'HEAD^{tree}']), tree);
  const reused = await run('after-rebase', 2);
  assert.equal(reused.ok, true);
  assert.equal(launches, 1, 'a completed same-tree rebase must skip the second child');
  assert.equal(reused.outcomes?.[0].reused, true);
  assert.match(reused.outcomes?.[0].stdout ?? '', new RegExp(judged));
  const proofDir = path.join(home, 'active-verification-proofs');
  const proofs = fs.readdirSync(proofDir).map(file => JSON.parse(fs.readFileSync(path.join(proofDir, file), 'utf8')));
  assert.deepEqual(proofs.map(proof => proof.verifiedCommit), [judged]);
});

test('clean-tree gates reuse bookkeeping with a readable proof and a finished Git operation (TASK-2883.01)', async t => {
  const { checkout, home, git } = makeProofCheckout(t);
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: home });
  const gate = { key: 'verify', command: 'true', order: 0, reuse: 'clean-tree' as const };
  const run = async () => {
    const result = await runPhaseGates('integration', {
      slug: 'task-2883.01', checkoutPath: checkout, configuration, gates: [gate], log: () => {}, error: () => {},
      commandRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    assert.equal(result.ok, true);
    return result.outcomes?.[0].reused ?? false;
  };
  assert.equal(await run(), false, 'missing proof runs');
  const notes = path.join(checkout, 'backlog', 'tasks');
  fs.mkdirSync(notes, { recursive: true });
  fs.writeFileSync(path.join(notes, 'task.md'), 'bookkeeping\n');
  git(['add', '.']);
  git(['commit', '-m', 'bookkeeping']);
  assert.equal(await run(), true, 'verification-neutral commit keeps the pass');
  const proofDir = path.join(home, 'active-verification-proofs');
  const proof = path.join(proofDir, fs.readdirSync(proofDir)[0]);
  fs.writeFileSync(proof, '{');
  assert.equal(await run(), false, 'unreadable proof runs');
  fs.mkdirSync(path.join(checkout, '.git', 'rebase-merge'));
  assert.equal(await run(), false, 'a clean checkout inside an unfinished rebase runs');
  fs.rmdirSync(path.join(checkout, '.git', 'rebase-merge'));
  assert.equal(await run(), true);
});

test('clean-tree gates run after a plan, slug or toolchain change and for dependencies (TASK-2883.01)', async t => {
  const { checkout, home } = makeProofCheckout(t);
  const bin = path.join(checkout, '.git', 'bin');
  fs.mkdirSync(bin);
  const npm = path.join(bin, 'npm');
  fs.writeFileSync(npm, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: home, PATH: `${bin}:${process.env.PATH}` });
  const gate = { key: 'verify', command: 'true', order: 0, reuse: 'clean-tree' as const };
  const run = async (gates = [gate], slug = 'task-2883.01') => {
    const result = await runPhaseGates('integration', {
      slug, checkoutPath: checkout, configuration, gates, log: () => {}, error: () => {},
      commandRunner: () => ({ status: 0, stdout: '', stderr: '' }),
    });
    assert.equal(result.ok, true);
    return result.outcomes?.[0].reused ?? false;
  };
  assert.equal(await run(), false);
  assert.equal(await run(), true);
  assert.equal(await run([{ ...gate, order: 1 }]), false, 'different plan runs');
  const dependent = { ...gate, key: 'dependent', order: 1, after: [gate.key] };
  assert.equal(await run([gate, dependent]), false);
  assert.equal(await run([gate, dependent]), false, 'a dependency producer must still run');
  assert.equal(await run([gate], 'another-mission'), false, 'different forwarded slug runs');
  fs.appendFileSync(npm, '# toolchain changed\n');
  assert.equal(await run(), false, 'changed toolchain runs');
});

test('clean-tree gates reuse a successful proof and run after change, failure and cancellation', async t => {
  const { checkout, home } = makeProofCheckout(t);
  const configuration = resolveConfiguration({ ...process.env, PARALLIX_HOME: home });
  let runs = 0;
  const gate = [{ key: 'verify', command: 'true', order: 0, reuse: 'clean-tree' as const }];
  const runner: GateCommandRunner = () => ({ status: ++runs === 2 ? 1 : 0, interrupted: runs === 3, stdout: '', stderr: '' });
  const run = () => runPhaseGates('integration', { slug: 'task-1', checkoutPath: checkout,
    configuration, gates: gate, commandRunner: runner, log: () => {}, error: () => {} });
  assert.equal((await run()).ok, true);
  assert.equal((await run()).executed, 1, 'an exact proof skips the runner but remains a completed gate');
  assert.equal(runs, 1, 'the second exact invocation reuses the pass');
  fs.writeFileSync(path.join(checkout, 'next.txt'), 'next\n');
  assert.equal(spawnSync('git', ['-C', checkout, 'add', 'next.txt']).status, 0);
  assert.equal(spawnSync('git', ['-C', checkout, 'commit', '-m', 'next']).status, 0);
  assert.equal((await run()).ok, false, 'a failed clean-tree gate must not create a reusable proof');
  const cancelled = await run();
  assert.deepEqual([cancelled.ok, cancelled.cancelled], [false, true], 'a cancelled child reporting zero cannot create a reusable proof (px-0095.05)');
  assert.equal((await run()).ok, true);
  assert.equal(runs, 4, 'the failed and cancelled runs were not cached and the next invocation executes');
  fs.writeFileSync(path.join(checkout, 'README.md'), 'dirty\n');
  assert.equal((await run()).ok, true);
  assert.equal(runs, 5, 'dirty input executes and cannot reuse');
});

test("unconfigured repository runs no gate for the review preparation phase", async () => {
  const checkout = makeCheckout();
  try {
    let launched = 0;
    const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = () => {
      launched++;
      return { status: 0, stdout: '', stderr: '' };
    };

    const result = await runPhaseGates('handoff', {
      slug: 'task-2457',
      checkoutPath: checkout,
      gates: [], // explicitly unconfigured
      commandRunner: runner,
    });

    assert.equal(result.ok, true);
    assert.equal(result.skipped, true);
    assert.equal(result.executed, 0);
    assert.equal(result.failedGate, null);
    assert.equal(launched, 0, 'command runner must never fire for an unconfigured phase');
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test("configured failing pre-review preparation gate blocks review preparation and receives the phase contract", async () => {
  const checkout = makeCheckout();
  try {
    let capturedEnv: { value: NodeJS.ProcessEnv | null } = { value: null };
    let capturedCwd: { value: string | null } = { value: null };
    const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = (_command, _args, options) => {
      capturedEnv.value = options.env;
      capturedCwd.value = options.cwd;
      return { status: 1, stdout: 'nope', stderr: 'gate did not pass' };
    };

    const gates = [{ key: 'smoke', command: 'false', order: 0 }];
    const result = await runPhaseGates('handoff', {
      slug: 'task-2457',
      checkoutPath: checkout,
      gates,
      commandRunner: runner,
    });

    assert.equal(result.ok, false, 'a non-zero gate must block the phase');
    assert.equal(result.executed, 1);
    assert.equal(result.failedGate?.key, 'smoke');
    assert.equal(result.failedGate?.exitCode, 1);

    // Environment contract: mission slug, checkout path, and exact phase.
    assert.ok(capturedEnv.value, 'gate must run with an environment');
    assert.equal(capturedEnv.value?.PARALLIX_MISSION_SLUG, 'task-2457');
    assert.equal(capturedEnv.value?.PARALLIX_PHASE, 'handoff');
    assert.equal(capturedEnv.value?.PARALLIX_CHECKOUT_PATH, path.resolve(checkout));
    // The gate runs from the supplied checkout.
    assert.equal(capturedCwd.value, path.resolve(checkout));
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

// Every phase runs its configured gates from the checkout with the same
// environment contract, and a passing gate permits the phase. This exercises
// the execution path for all three phases hermetically (runner injected).
for (const phase of ['handoff', 'review', 'integration'] as const) {
  test(`configured passing gate for ${phase} executes once and receives the phase contract`, async () => {
    const checkout = makeCheckout();
    try {
      let launched = 0;
      let capturedEnv: { value: NodeJS.ProcessEnv | null } = { value: null };
      const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = (_command, _args, options) => {
        launched++;
        capturedEnv.value = options.env;
        return { status: 0, stdout: 'ok', stderr: '' };
      };

      const gates = [{ key: `${phase}-gate`, command: 'true', order: 0 }];
      const result = await runPhaseGates(phase, {
        slug: 'task-2457',
        checkoutPath: checkout,
        gates,
        commandRunner: runner,
      });

      assert.equal(result.ok, true, `${phase} gate must pass`);
      assert.equal(result.executed, 1, `${phase} must execute exactly one gate`);
      assert.equal(result.skipped, false);
      assert.equal(result.failedGate, null);
      assert.equal(launched, 1);
      assert.equal(capturedEnv.value?.PARALLIX_PHASE, phase);
      assert.equal(capturedEnv.value?.PARALLIX_MISSION_SLUG, 'task-2457');
      assert.equal(capturedEnv.value?.PARALLIX_CHECKOUT_PATH, path.resolve(checkout));
    } finally {
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });
}

// A configured gate that exits non-zero blocks the review and integration
// phases too, not just handoff — each phase's guard owns its boundary.
for (const phase of ['review', 'integration'] as const) {
  test(`configured failing ${phase} gate blocks the phase`, async () => {
    const checkout = makeCheckout();
    try {
      const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = () => ({ status: 1, stdout: '', stderr: 'boom' });
      const gates = [{ key: `${phase}-smoke`, command: 'false', order: 0 }];
      const result = await runPhaseGates(phase, {
        slug: 'task-2457',
        checkoutPath: checkout,
        gates,
        commandRunner: runner,
      });

      assert.equal(result.ok, false, `a non-zero ${phase} gate must block`);
      assert.equal(result.executed, 1);
      assert.equal(result.failedGate?.key, `${phase}-smoke`);
      assert.equal(result.failedGate?.exitCode, 1);
    } finally {
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });
}

// TASK-2457 CP4: the runner executes and blocks for every phase, not just
// handoff. This parametrised test exercises the execution and failure paths
// for pre-handoff, pre-review, and pre-integration at the runner level.
for (const phase of ['handoff', 'review', 'integration'] as const) {
  test(`configured failing ${phase} gate blocks and receives the phase contract`, async () => {
    const checkout = makeCheckout();
    try {
      let launched = 0;
      let capturedEnv: { value: NodeJS.ProcessEnv | null } = { value: null };
      const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = (_command, _args, options) => {
        launched++;
        capturedEnv.value = options.env;
        return { status: 1, stdout: '', stderr: 'boom' };
      };

      const gates = [{ key: `${phase}-smoke`, command: 'false', order: 0 }];
      const result = await runPhaseGates(phase, {
        slug: 'task-2457',
        checkoutPath: checkout,
        gates,
        commandRunner: runner,
      });

      assert.equal(result.ok, false, `a non-zero ${phase} gate must block`);
      assert.equal(result.executed, 1);
      assert.equal(result.failedGate?.key, `${phase}-smoke`);
      assert.equal(launched, 1);
      assert.equal(capturedEnv.value?.PARALLIX_PHASE, phase);
      assert.equal(capturedEnv.value?.PARALLIX_MISSION_SLUG, 'task-2457');
      assert.equal(capturedEnv.value?.PARALLIX_CHECKOUT_PATH, path.resolve(checkout));
    } finally {
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });

  test(`configured passing ${phase} gate executes once and permits the phase`, async () => {
    const checkout = makeCheckout();
    try {
      let launched = 0;
      const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = () => { launched++; return { status: 0, stdout: 'ok', stderr: '' };
      };

      const gates = [{ key: `${phase}-ok`, command: 'true', order: 0 }];
      const result = await runPhaseGates(phase, {
        slug: 'task-2457',
        checkoutPath: checkout,
        gates,
        commandRunner: runner,
      });

      assert.equal(result.ok, true, `a passing ${phase} gate must permit the phase`);
      assert.equal(result.executed, 1);
      assert.equal(result.skipped, false);
      assert.equal(result.failedGate, null);
      assert.equal(launched, 1);
    } finally {
      fs.rmSync(checkout, { recursive: true, force: true });
    }
  });
}

test('buildGateEnv inherits the invoking environment and sets the three contract keys', () => {
  const env = buildGateEnv('integration', 'task-9', '/tmp/checkout', { PATH: '/usr/bin', CUSTOM: 'x' });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.CUSTOM, 'x');
  assert.equal(env.PARALLIX_MISSION_SLUG, 'task-9');
  assert.equal(env.PARALLIX_PHASE, 'integration');
  assert.equal(env.PARALLIX_CHECKOUT_PATH, '/tmp/checkout');
});

test('loadPhaseGates returns [] when the workflow config declares no gates', () => {
  const checkout = makeCheckout();
  try {
    assert.deepEqual(loadPhaseGates(checkout, "preHandoff"), []);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

// task-2457 F11: the mandatory-gate invariant is repository-configured, not
// hardcoded product policy. Default off so an unconfigured repository completes
// the integration path with no lifecycle gate; opt-in via requirePreIntegration.
test('loadRequirePreIntegration defaults to false and honours the opt-in flag', () => {
  const unconfigured = makeCheckout();
  try {
    assert.equal(loadRequirePreIntegration(unconfigured), false);
  } finally {
    fs.rmSync(unconfigured, { recursive: true, force: true });
  }

  const optedIn = makeCheckout();
  try {
    fs.writeFileSync(
      path.join(optedIn, 'workflow.config.json'),
      JSON.stringify({ adapters: { gates: { requirePreIntegration: true, preIntegration: [{ key: 'b', command: 'true' }] } } }),
    );
    assert.equal(loadRequirePreIntegration(optedIn), true);
  } finally {
    fs.rmSync(optedIn, { recursive: true, force: true });
  }
});

test('an unreadable workflow configuration cannot disable integration gates (PX-0052)', () => {
  const checkout = makeCheckout();
  try {
    fs.writeFileSync(path.join(checkout, 'workflow.config.json'), '<<<<<<< HEAD\n{ "adapters": {} }');
    assert.throws(() => loadPhaseGates(checkout, 'preIntegration'), /Workflow configuration .* is unreadable/);
    assert.throws(() => loadRequirePreIntegration(checkout), /Workflow configuration .* is unreadable/);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('validateRepositoryGates rejects an unknown gates key and a non-boolean requirePreIntegration', () => {
  const issues = validateRepositoryGates({ gates: { preIntegration: [], notAGateKey: {} } });
  assert.ok(issues.some((i) => /notAGateKey is not a recognised key/.test(i)), `expected unknown-key issue, got: ${issues.join('; ')}`);

  const badFlag = validateRepositoryGates({ gates: { requirePreIntegration: 'yes' } });
  assert.ok(badFlag.some((i) => /requirePreIntegration must be a boolean/.test(i)), `expected boolean issue, got: ${badFlag.join('; ')}`);

  const goodFlag = validateRepositoryGates({ gates: { requirePreIntegration: true } });
  assert.deepEqual(goodFlag, []);
});

test('workflow config surfaces configured gates through the effective config', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'px-gcfg-'));
  try {
    fs.writeFileSync(
      path.join(tmp, 'workflow.config.json'),
      JSON.stringify({ adapters: { gates: { preHandoff: [{ key: 'v', command: 'true' }], preIntegration: [{ key: 'b', command: 'npm run build', order: 5 }] } } }),
    );
    const eff = loadEffectiveConfig(tmp);
    assert.ok('gates' in eff.adapters);
    const gates = eff.adapters.gates;
    assert.ok(gates && typeof gates === 'object' && "preHandoff" in gates && 'preIntegration' in gates);
    assert.deepEqual(gates.preHandoff, [{ key: 'v', command: 'true' }]);
    assert.deepEqual(gates.preIntegration, [{ key: 'b', command: 'npm run build', order: 5 }]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('validateWorkflowConfig rejects a malformed gates block', () => {
  const issues = validateWorkflowConfig({ adapters: { gates: { preReview: { not: 'an array' } } } });
  assert.equal(issues.length > 0, true);
  assert.match(issues[0], /preReview.*array/);
});

test('validateRepositoryGates rejects a malformed gates block', () => {
  const issues = validateRepositoryGates({ gates: { preReview: { not: 'an array' } } });
  assert.equal(issues.length > 0, true);
  assert.match(issues[0], /preReview.*array/);

  const clean = validateRepositoryGates({ gates: { preHandoff: [{ key: 'a', command: 'true' }] } });
  assert.deepEqual(clean, []);
});

test('validateRepositoryGates rejects an unknown gate reuse policy', () => {
  const issues = validateRepositoryGates({ gates: { preIntegration: [{ key: 'verify', command: 'true', reuse: 'sometimes' }] } });
  assert.match(issues.join('; '), /reuse must be "never" or "clean-tree"/);
});

test('gate dependencies reject missing keys and cycles', () => {
  for (const gates of [
    [{ key: 'consumer', command: 'true', order: 1, after: ['missing'] }],
    [{ key: 'a', command: 'true', order: 1, after: ['b'] }, { key: 'b', command: 'true', order: 2, after: ['a'] }],
  ]) {
    assert.match(validateRepositoryGates({ gates: { preIntegration: gates } }).join('; '), /must depend on an earlier gate/);
  }
});

test('gate loading rejects an invalid dependency instead of selecting no gates', () => {
  const checkout = makeCheckout();
  try {
    fs.writeFileSync(path.join(checkout, 'workflow.config.json'), JSON.stringify({ adapters: { gates: {
      preIntegration: [{ key: 'consumer', command: 'true', after: ['missing'] }],
    } } }));
    assert.throws(() => loadPhaseGates(checkout, 'preIntegration'), /must depend on an earlier gate/);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('this repository starts every independent check while Sonar waits for coverage', async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const gates = loadPhaseGates(repoRoot, 'preIntegration').map(gate => ({ ...gate, reuse: 'never' as const }));
  const independent = gates.filter(gate => gate.key !== 'build' && (gate.after ?? []).every(key => key === 'build'));
  const active = new Set<string>();
  const completed = new Set<string>();
  const launched: string[] = [];
  let peak = 0;
  const result = await runPhaseGates('integration', {
    slug: 'task-2558', checkoutPath: repoRoot, gates,
    // Admission has its own real-boundary suite. This scheduling probe owns
    // only the declared dependency graph and uses an injected command runner.
    admission: {
      assertIndependent: () => {},
      run: (_root, action, signal) => action({ signal: signal ?? new AbortController().signal, environment: {}, bindProcessGroup: () => {} }),
      runOnResource: (_root, _resource, action, signal) => action({ signal: signal ?? new AbortController().signal, environment: {}, bindProcessGroup: () => {} }),
    },
    maxParallel: loadPhaseGateParallelism(repoRoot, 'preIntegration'),
    log: () => {}, error: () => {},
    commandRunner: command => new Promise(resolve => {
      const key = gates.find(gate => gate.command === command)!.key;
      launched.push(key);
      active.add(key);
      peak = Math.max(peak, active.size);
      if (key === 'agent-smoke') {
        assert.ok(independent.every(gate => !completed.has(gate.key)), 'smoke starts with all independent checks, without waiting for a completed check (TASK-2807)');
      }
      if (key === 'workflow') {
        assert.ok(completed.has('build'), 'workflow starts only after build completes');
        assert.ok([...active].some(activeKey => activeKey !== 'workflow'), 'workflow overlaps an independent post-build gate');
      }
      assert.ok(key !== 'quality-gate' || !active.has('coverage-merge'), 'Sonar starts after coverage merge completes');
      setTimeout(() => { active.delete(key); completed.add(key); resolve({ status: 0, stdout: '', stderr: '' }); }, key === 'build' ? 2 : key === 'coverage-merge' ? 5 : 30);
    }),
  });
  assert.equal(result.ok, true, String(result.error));
  assert.equal(peak, independent.length);
  assert.equal(launched.length, gates.length);
});

test('this repository shares one test slot across test gates and leaves other stages independent (px-0019)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
  const gates = loadPhaseGates(repoRoot, 'preIntegration');
  const shared = gates.filter(gate => gate.resource === 'test').map(gate => gate.key).sort();
  assert.deepEqual(shared, ['browser-e2e', 'integration-ci', 'integration-local', 'unit', 'workflow']);
  assert.equal(gates.some(gate => gate.resource && gate.resource !== 'test'), false);
  assert.equal(resolveGateResources(repoRoot).test, 1);
  assert.equal(resolveVerificationResource(repoRoot), 'test', "review preparation verification and declared gates share the slot");
  assert.equal(resolveMaxConcurrentGates(repoRoot), Infinity, 'no whole-run lock holds the slot through quality-gate or agent-smoke');
});

test('buildGateEnv scrubs BASH_ENV and threads real-agent selection', () => {
  const env = buildGateEnv('integration', 'task-1', '/tmp/co', { BASH_ENV: '/x', PATH: '/usr/bin' } as NodeJS.ProcessEnv, { realAgent: 'codex', realAgentModel: 'gpt-6-luna' });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal('BASH_ENV' in env ? env.BASH_ENV : undefined, undefined);
  assert.equal(env.PARALLIX_REAL_AGENT, 'codex');
  assert.equal(env.PARALLIX_REAL_AGENT_MODEL, 'gpt-6-luna');
});

test('dry run resolves the integration plan without executing any gate', async () => {
  const checkout = makeCheckout();
  try {
    let launched = 0;
    const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = () => { launched++; return { status: 0, stdout: '', stderr: '' };
    };
    const gates = [{ key: 'build', command: 'npm run build', order: 1 }];
    const result = await runPhaseGates('integration', {
      slug: 'task-2457',
      checkoutPath: checkout,
      gates,
      commandRunner: runner,
      dryRun: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.dryRun, true);
    assert.equal(result.executed, 0, 'dry run must not execute any gate');
    assert.equal(launched, 0);
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
});

test('integration evidence observes one linked action before execution and declared gates stay outside it (TASK-2859.10)', async () => {
  const checkout = makeCheckout();
  try {
    const events: string[] = [];
    const starts: Array<{ missionId: string; operatorInvocation: boolean }> = [];
    const settlements: Array<{ disposition: string; results: Array<string | undefined> }> = [];
    const verificationEvidence = {
      start: async (_root: string, _gates: readonly { key: string; command: string }[], context: { missionId: string; operatorInvocation: boolean }) => {
        events.push('start');
        starts.push(context);
        return { complete: (outcomes: readonly { result?: string }[], disposition: string) => {
          events.push('complete'); settlements.push({ disposition, results: outcomes.map(outcome => outcome.result) }); return false;
        } };
      },
    } as NonNullable<Parameters<typeof runPhaseGates>[1]['verificationEvidence']>;
    const runner: GateCommandRunner = () => { events.push('execute'); return { status: 0, stdout: '', stderr: '' }; };
    const options = { slug: 'task-2859.10', checkoutPath: checkout,
      gates: [{ key: 'unit', command: 'true', order: 1 }], verificationEvidence,
      operatorInvocation: true, commandRunner: runner, log: () => {}, error: () => {} };

    assert.equal((await runPhaseGates('integration', options)).ok, true);
    assert.deepEqual(events, ['start', 'execute', 'complete']);
    assert.deepEqual(starts, [{ missionId: 'task-2859.10', operatorInvocation: true }]);
    assert.deepEqual(settlements, [{ disposition: 'passed', results: ['passed'] }]);

    for (const phase of ['handoff', 'review'] as const) {
      await runPhaseGates(phase, options);
    }
    assert.equal(starts.length, 1, 'declared preparation gates never start a modelled tests action');

    const isolated = await runPhaseGates('integration', { ...options,
      verificationEvidence: { start: async () => { throw new Error('shadow writer unavailable'); } } });
    assert.equal(isolated.ok, true, 'observation failure cannot change the gate result');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('parallel gates overlap within the configured bound', async () => {
  const checkout = makeCheckout();
  try {
    const events: string[] = [];
    let active = 0;
    let peak = 0;
    const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = async (command) => {
      events.push(`start:${command}`);
      peak = Math.max(peak, ++active);
      await Promise.resolve();
      events.push(`end:${command}`);
      active--;
      return { status: 0, stdout: command, stderr: '' };
    };
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 2, commandRunner: runner,
      gates: [{ key: 'a', command: 'a', order: 1 }, { key: 'b', command: 'b', order: 2 }, { key: 'c', command: 'c', order: 3 }],
    });
    assert.equal(result.ok, true);
    assert.equal(peak, 2, 'the scheduler fills, but never exceeds, the parallel bound');
    assert.ok(events.indexOf('start:b') < events.indexOf('end:a'), 'the first two gates overlap');
    assert.ok(events.indexOf('start:c') > events.indexOf('end:a'), 'the third gate waits for capacity');
    assert.equal(active, 0, 'all launched gates finish');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

type Runner = GateCommandRunner;

/** `red` fails fast; `slow` is an independent peer that settles on its own or when aborted. */
function failingPeerRunner(launched: string[], aborted: string[]): Runner {
  return (command, _args, options) => new Promise(resolve => {
    launched.push(command);
    if (command === 'red') { setTimeout(() => resolve({ status: 7, stdout: '', stderr: 'original failure' }), 5); return; }
    const settle = setTimeout(() => resolve({ status: 0, stdout: '', stderr: '' }), 60);
    options.signal?.addEventListener('abort', () => { clearTimeout(settle); aborted.push(command); resolve({ status: null, stdout: '', stderr: 'stopped' }); }, { once: true });
  });
}

const PEER_GATES = [{ key: 'red', command: 'red', order: 1 }, { key: 'slow', command: 'slow', order: 2 }, { key: 'queued', command: 'queued', order: 3 }];

test('an integration failure lets independent peers and queued gates finish (px-0050.01)', async () => {
  const checkout = makeCheckout();
  try {
    const launched: string[] = [];
    const aborted: string[] = [];
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 2, commandRunner: failingPeerRunner(launched, aborted), gates: PEER_GATES,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failedGate?.key, 'red');
    assert.deepEqual(result.failures?.map(outcome => outcome.key), ['red']);
    assert.deepEqual(aborted, [], 'a failure never stops owned children');
    assert.equal(result.cancelled, false, 'failure remains eligible for rebound');
    assert.match(result.error!, /red.*code 7/);
    assert.deepEqual(launched.sort(), ['queued', 'red', 'slow'], 'queued independent work still starts');
    assert.equal(result.executed, 3);
    assert.equal(result.outcomes?.find(outcome => outcome.key === 'queued')?.exitCode, 0);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('handoff and review keep fail-fast: the first failure stops peers and queued gates (px-0050.01)', async () => {
  for (const phase of ['handoff', 'review'] as const) {
    const checkout = makeCheckout();
    try {
      const launched: string[] = [];
      const aborted: string[] = [];
      const result = await runPhaseGates(phase, {
        slug: 'task-2558', checkoutPath: checkout, maxParallel: 2, commandRunner: failingPeerRunner(launched, aborted), gates: PEER_GATES,
      });
      assert.equal(result.ok, false);
      assert.equal(result.failedGate?.key, 'red');
      assert.deepEqual(aborted, ['slow'], `${phase}: active peers stop on the first failure`);
      assert.deepEqual(launched.sort(), ['red', 'slow'], `${phase}: a failed gate prevents queued work from starting`);
      assert.equal(result.blocked?.length, 0);
    } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
  }
});

test('two independent integration failures are both retained with a compatible singular projection (px-0050.01)', async () => {
  const checkout = makeCheckout();
  try {
    const output: string[] = [];
    const errors: string[] = [];
    const runner: Runner = command => Promise.resolve(command === 'ok'
      ? { status: 0, stdout: 'fine', stderr: '' } : { status: command === 'a' ? 3 : 4, stdout: `${command} out`, stderr: `${command} err` });
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 3, commandRunner: runner, log: line => output.push(line),
      gates: [{ key: 'a', command: 'a', order: 1 }, { key: 'b', command: 'b', order: 2 }, { key: 'ok', command: 'ok', order: 3 }],
      error: line => { output.push(line); errors.push(line); },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(errors.filter(line => /exited with code/.test(line)).sort(),
      ['Repository gate "a" exited with code 3 for integration.', 'Repository gate "b" exited with code 4 for integration.'], 'one error line names each failing gate');
    assert.deepEqual(result.failures?.map(outcome => [outcome.key, outcome.exitCode, outcome.stderr]).sort(), [['a', 3, 'a err'], ['b', 4, 'b err']]);
    assert.equal(result.failedGate, result.failures?.[0], 'singular projection is the first settled failure');
    assert.equal(result.executed, 3);
    assert.deepEqual(result.blocked, []);
    assert.match(result.error!, /failed: a, b|failed: b, a/);
    const rendered = output.join('\n');
    assert.match(rendered, /2 failed, 0 blocked, 0 cancelled/);
    assert.match(rendered, /a err/);
    assert.match(rendered, /b err/);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('dependents of a failed prerequisite are blocked transitively without launching (px-0050.01)', async () => {
  const checkout = makeCheckout();
  try {
    const launched: string[] = [];
    const output: string[] = [];
    const runner: Runner = command => { launched.push(command); return { status: command === 'build' ? 2 : 0, stdout: '', stderr: command === 'build' ? 'compile error' : '' }; };
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 2, commandRunner: runner, log: line => output.push(line), error: line => output.push(line),
      gates: [{ key: 'build', command: 'build', order: 1 }, { key: 'tests', command: 'tests', order: 2, after: ['build'] },
        { key: 'sonar', command: 'sonar', order: 3, after: ['tests'] }, { key: 'audit', command: 'audit', order: 4 }, { key: 'both', command: 'both', order: 5, after: ['audit', 'build'] }],
    });
    assert.deepEqual(launched.sort(), ['audit', 'build'], 'only runnable gates launch');
    assert.deepEqual(result.blocked?.map(gate => [gate.key, gate.blockedBy]).sort(), [['both', ['build']], ['sonar', ['tests']], ['tests', ['build']]]);
    assert.deepEqual(result.failures?.map(outcome => outcome.key), ['build'], 'blocked gates are not test failures');
    assert.equal(result.outcomes?.some(outcome => outcome.key === 'tests'), false, 'blocked gates have no outcome');
    assert.equal(result.executed, 2);
    assert.match(output.join('\n'), /tests blocked by build/);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('operator cancellation stops owned children and reports cancelled parts distinctly (px-0050.01)', async () => {
  const checkout = makeCheckout();
  try {
    const controller = new AbortController();
    configureVerificationObservation({ async begin({ gate }) {
      return { async started() {}, async complete() {
        if (gate === 'red') { controller.abort(); }
      } };
    } });
    const started: string[] = [];
    const runner: Runner = (command, _args, options) => new Promise(resolve => {
      started.push(command);
      if (command === 'red') { resolve({ status: 7, stdout: '', stderr: 'red' }); return; }
      options.signal?.addEventListener('abort', () => resolve({ status: null, stdout: '', stderr: 'stopped', signal: 'SIGTERM' }), { once: true });
    });
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 2, commandRunner: runner, signal: controller.signal, log: () => {}, error: () => {},
      gates: [{ key: 'red', command: 'red', order: 1 }, { key: 'slow', command: 'slow', order: 2 }, { key: 'later', command: 'later', order: 3, after: ['slow'] }],
    });
    assert.equal(result.cancelled, true);
    assert.equal(result.ok, false);
    assert.deepEqual(result.failures?.map(outcome => [outcome.key, outcome.exitCode]), [['red', 7]],
      'an observed red exit remains a failure when cancellation wins the race to coordinator settlement (px-0095.05)');
    assert.deepEqual([...result.cancelledGates!].sort(), ['later', 'slow']);
    assert.deepEqual(result.blocked, []);
    assert.deepEqual(started.sort(), ['red', 'slow']);
    assert.match(result.error!, /cancelled/);
  } finally { configureVerificationObservation(null); fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('a parallel gate waits for its declared artifact producer', async () => {
  const checkout = makeCheckout();
  try {
    const events: string[] = [];
    const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = (command) => new Promise(resolve => {
      events.push(`start:${command}`);
      setTimeout(() => { events.push(`end:${command}`); resolve({ status: 0, stdout: '', stderr: '' }); }, command === 'build' ? 15 : 1);
    });
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 2, commandRunner: runner,
      gates: [{ key: 'build', command: 'build', order: 1 }, { key: 'tests', command: 'tests', order: 2, after: ['build'] }, { key: 'audit', command: 'audit', order: 3 }],
    });
    assert.equal(result.ok, true);
    assert.ok(events.indexOf('end:build') < events.indexOf('start:tests'), 'consumer starts only after its producer completes');
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('unresolved dependencies fail closed even for injected gates', async () => {
  const checkout = makeCheckout();
  try {
    const gates = [{ key: 'consumer', command: 'true', order: 1, after: ['missing'] }];
    const result = await runPhaseGates('integration', { slug: 'task-2558', checkoutPath: checkout, gates, maxParallel: 2, commandRunner: () => { throw new Error('must not run'); } });
    assert.equal(result.ok, false);
    assert.equal(result.failedGate?.key, 'consumer');
    assert.equal(result.executed, 0);
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});

test('parallel success output stays isolated while results retain each complete log', async () => {
  const checkout = makeCheckout();
  try {
    const output: string[] = [];
    const runner: NonNullable<NonNullable<Parameters<typeof runPhaseGates>[1]>["commandRunner"]> = (command) => Promise.resolve({ status: 0, stdout: `${command} stdout`, stderr: `${command} stderr` });
    const result = await runPhaseGates('integration', {
      slug: 'task-2558', checkoutPath: checkout, maxParallel: 2, commandRunner: runner, log: (line: string) => output.push(line),
      gates: [{ key: 'alpha', command: 'alpha', order: 1 }, { key: 'beta', command: 'beta', order: 2 }],
    });
    const rendered = output.join('\n');
    for (const key of ['alpha', 'beta']) {
      assert.match(rendered, new RegExp(`Repository gate \\(integration\\): ${key} started \\([12]\\/2 active\\)`));
      assert.doesNotMatch(rendered, new RegExp(`${key} stdout`));
      assert.equal(result.outcomes?.find(outcome => outcome.key === key)?.stdout, `${key} stdout`);
      assert.equal(result.outcomes?.find(outcome => outcome.key === key)?.stderr, `${key} stderr`);
    }
  } finally { fs.rmSync(checkout, { recursive: true, force: true }); }
});
