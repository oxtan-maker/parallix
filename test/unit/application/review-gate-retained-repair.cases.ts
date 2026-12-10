import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { MissionCheckpointService } from '../../../src/application/mission-checkpoint-service.js';
import { runCheckpointVerification } from '../../../src/application/rebound-checkpoints.js';
import { RepairCheckpointService } from '../../../src/application/repair-checkpoint-service.js';
import { runReviewLoop } from '../../../src/application/review-loop/review-loop.js';
import type { RetainedRepairPort, ReviewLoopRequest } from '../../../src/application/ports/review-round.js';
import type { VerifyResult } from '../../../src/application/rebound-context.js';
import { agentFamily } from '../../../src/domain/agents.js';
import { effectiveRepairObligations, repairOccurrence, verifiedRepairReceipt } from '../../../src/domain/repair-coverage.js';
import { fixtureMission, inMemoryTransitionStore, pendingReview } from '../../fixtures/mission-builders.js';
import { fakeReviewLoopPorts } from '../../helpers/review-loop-ports.js';
import { captureRecoveryEvidence, lookupRecoveryEvidence } from '../../../src/application/recovery-evidence.js';
import { mkdtemp } from '../../helpers/temp-dir.js';
import { rmSync } from 'node:fs';
import { recoveryEvidenceFileSystem } from '../../../src/adapters/filesystem/recovery-evidence-fs.js';
import { retainedFailureReader } from '../../../src/adapters/review/retained-repair.js';

const slug = 'retained-gate-identity';
const worktree = '/fixture/retained-gate-identity';
const commands = ['npm run check-one', 'npm run check-two'];
const criterion = 'both gates pass';
const incidentId = 'shared-incident';
const executionRevision = 'repaired-head';

function exactPass(command: string, cwd: string) {
  return { ok: true as const, command, exactExecution: { command, worktree: cwd, exitCode: 0 as const } };
}

async function retainedGateFixture({ legacy = false, outsideDeclared = false, recordSecond = true, skipFirstRecording = false, olderArtifactRepair = false } = {}) {
  const mission = fixtureMission(slug, { brief: { goal: criterion, why: 'repair', scope: 'review', outOfScope: [] },
    assignee: agentFamily('codex'), declaredGates: outsideDeclared ? ['npm run declared-check'] : commands,
    successCriteria: [criterion], completedSuccessCriteria: [0],
    review: pendingReview(slug) });
  const store = inMemoryTransitionStore(mission);
  const checkpoints = new RepairCheckpointService(store);
  const read = async () => {
    const loaded = await store.load();
    assert.equal(loaded.kind, 'found');
    return loaded.mission;
  };
  const record = async (name: string) => {
    const recorded = await new MissionCheckpointService(store).record({ missionId: mission.id, operationId: `record-${name}`,
      capabilities: new Set(['checkpoint:record']), checkpoint: { missionId: mission.id, name,
        goalCheck: [{ criterion, evidence: 'test/unit/application/review-gate-repair-contract.test.ts' }], nextActionText: 'rerun gate' } });
    assert.equal(recorded.status, 'completed');
  };
  const open = async (command: string, failureId: string, gateKey?: string, recordEvidence = true) => {
    const opened = await checkpoints.open({ slug, incidentId, gateKey, command, attempt: 1, worktree,
      failureRevision: 'failed-head', failureEvidenceId: `${failureId}:1` });
    assert.ok(opened);
    if (recordEvidence) { await record(opened.name); }
    return opened;
  };
  if (olderArtifactRepair) {
    const artifact = await checkpoints.open({ slug, incidentId: 'old-artifact', command: 'artifact-incomplete', attempt: 1 });
    assert.ok(artifact);
    await record(artifact.name);
  }
  const first = await open(commands[0], 'failure-one', 'gate-one');
  const second = legacy ? (await checkpoints.open({ slug, incidentId, command: commands[1], attempt: 1 }))!
    : await open(commands[1], 'failure-two', 'gate-two', recordSecond);
  const reads: Array<[string, string | undefined]> = [];
  const checks: string[] = [];
  let implementerAttempts = 0;
  let preparations = 0;
  const fake = fakeReviewLoopPorts({ slug, worktree, missionStore: store,
    ...(outsideDeclared ? { policyActions: {
      select: async () => assert.fail('review preparation owns the next step in this fixture'),
      runTests: async () => assert.fail('review entry must not run tests'),
      rebaseInProgress: () => false,
      reconcileTestsCheckpoints: async () => assert.fail('captured exact repairs have no policy handoff to reconcile'),
    } } : {}),
    preReview: { head: () => executionRevision },
    reviewPreparation: { reviewPreparation: async () => { preparations++; return { gatekeeperPushedBack: true }; } },
    agents: { launch: async request => {
      // Simulate the implementer recording evidence for whichever checkpoint the harness opened.
      const name = /Harness-created repair checkpoint: (CP-\d+)/.exec(String(request.recovery?.prompt('codex')))?.[1];
      assert.ok(name);
      implementerAttempts++;
      if (!skipFirstRecording || implementerAttempts > 1) { await record(name); }
      return { result: { status: 0 } };
    } },
  });
  const retainedRepair: RetainedRepairPort = {
    checkpoints,
    read: async (command, failureEvidenceId) => {
      reads.push([command, failureEvidenceId]);
      return { stdout: 'failed gate', stderr: '', evidence: { version: 1, attempt: 1,
        incidentId: command === commands[0] ? 'failure-one' : 'failure-two', command, cwd: worktree,
        capturedRevision: 'failed-head', exitCode: 1, signal: null, captureComplete: true, capturedAt: '2026-10-21T13:00:00Z',
        stdoutPath: '/retained/stdout', stderrPath: '/retained/stderr', stdoutBytes: 11, stderrBytes: 0,
        truncatedFrom: null, redacted: false } };
    },
    verify: async (command, cwd) => { checks.push(command); return exactPass(command, cwd); },
  };
  const ports = { ...fake.ports, retainedRepair };
  const seedCoverage = async () => {
    const legacy = await open(commands[0], 'covered-failure');
    const verification = await runCheckpointVerification({ slug, worktree, implementer: 'codex', readHead: () => executionRevision,
      startAgent: async () => assert.fail('seed coverage does not launch an agent'), verify: () => exactPass(commands[0], worktree) },
    { fixPrompt: '', repairPort: checkpoints, repairCheckpoint: legacy }, 1);
    await verification.certify();
    return legacy;
  };
  return { fake, store, checkpoints, retainedRepair, read, first, second, seedCoverage, record, reads, checks,
    preparations: () => preparations,
    run: (options: Partial<ReviewLoopRequest> = {}) => runReviewLoop({ slug, isContinue: true, implementer: 'codex', ...options }, ports) };
}

async function sameCommandRepairs() {
  const f = await retainedGateFixture();
  const covered = await f.seedCoverage();
  const later = await f.checkpoints.open({ slug, command: commands[1], incidentId: 'later-incident', gateKey: 'gate-two',
    attempt: 1, worktree, failureRevision: 'later-head', failureEvidenceId: 'failure-three:1' });
  assert.ok(later);
  await f.record(later.name);
  const read = f.retainedRepair.read;
  f.retainedRepair.read = async (command, id) => {
    const capture = await read(command, id);
    return id === 'failure-three:1' ? { ...capture,
      evidence: { ...capture.evidence, incidentId: 'failure-three', capturedRevision: 'later-head' } } : capture;
  };
  return { ...f, covered, later };
}

describe('retained review gate checkpoint identity', () => {
  for (const ambiguous of [false, true]) {
    test(ambiguous ? 'ambiguous legacy repair names each candidate and the recovery action (TASK-2900)'
      : 'legacy repair resumes the unclaimed same-command capture (TASK-2900)', async t => {
      const cwd = mkdtemp('px-legacy-retained-');
      t.after(() => rmSync(cwd, { recursive: true, force: true }));
      const command = commands[0];
      const store = inMemoryTransitionStore(fixtureMission(slug, { assignee: agentFamily('codex'),
        brief: { goal: criterion, why: 'repair', scope: 'review', outOfScope: [] },
        declaredGates: [command], successCriteria: [criterion], completedSuccessCriteria: [0], review: pendingReview(slug) }));
      const checkpoints = new RepairCheckpointService(store);
      const capture = (stdout: string, capturedRevision: string | null) => {
        const result = captureRecoveryEvidence({ cwd, missionId: slug, command, exitCode: 1, signal: null,
          stdout, stderr: '', capturedRevision }, { fs: recoveryEvidenceFileSystem });
        assert.ok(result.ok && result.ref);
        return result.ref;
      };
      const record = async (name: string) => {
        const result = await new MissionCheckpointService(store).record({ missionId: store.mission().id, operationId: `record-${name}`,
          capabilities: new Set(['checkpoint:record']), checkpoint: { missionId: store.mission().id, name,
            goalCheck: [{ criterion, evidence: 'test/unit/application/review-gate-retained-repair.cases.ts' }], nextActionText: 'rerun gate' } });
        assert.equal(result.status, 'completed');
      };
      const older = capture('older failure', 'older-head');
      const verified = await checkpoints.open({ slug, incidentId: 'older-repair', command, attempt: 1, worktree: cwd,
        failureRevision: older.capturedRevision, failureEvidenceId: `${older.incidentId}:1` });
      assert.ok(verified);
      await record(verified.name);
      await checkpoints.verify(slug, verified.name);
      const historical = structuredClone(store.mission().checkpoints.find(cp => cp.name === verified.name));
      const pendingCapture = capture('pending failure', null);
      const other = ambiguous ? capture('another unmatched failure', 'other-head') : undefined;
      const pending = await checkpoints.open({ slug, incidentId: 'pending-repair', command, attempt: 1 });
      assert.ok(pending);
      assert.equal(store.mission().checkpoints.find(cp => cp.name === pending.name)?.repair?.occurrence, undefined);
      await record(pending.name);

      let preparations = 0;
      const fake = fakeReviewLoopPorts({ slug, worktree: cwd, missionStore: store, preReview: { head: () => executionRevision },
        agents: { launch: async () => { await record(pending.name); return { result: { status: 0 } }; } },
        reviewPreparation: { reviewPreparation: async () => { preparations++; return { gatekeeperPushedBack: true }; } } });
      const read = retainedFailureReader(slug, cwd);
      const captures: string[] = [];
      const checks: string[] = [];
      await runReviewLoop({ slug, isContinue: true, implementer: 'codex' }, { ...fake.ports, retainedRepair: {
        checkpoints,
        async read(...args) {
          const failure = await read(...args);
          captures.push(failure.evidence.incidentId);
          return failure;
        },
        async verify(actual, root) { checks.push(actual); return exactPass(actual, root); },
      } });

      const after = store.mission().checkpoints;
      assert.deepEqual(after.find(cp => cp.name === verified.name), historical);
      if (other) {
        assert.equal(after.find(cp => cp.name === pending.name)?.repair?.verified, false);
        assert.deepEqual(checks, []);
        assert.equal(preparations, 0);
        assert.deepEqual(fake.exits, [1]);
        const message = fake.errors.join('\n');
        assert.match(message, /ambiguous/);
        assert.ok(message.includes(`${pendingCapture.incidentId}:1`) && message.includes(pendingCapture.capturedAt), message);
        assert.ok(message.includes(`${other.incidentId}:1`) && message.includes('other-head'), message);
        assert.match(message, /Restore the checkpoint and its original capture from a backup/);
        assert.deepEqual(fake.launches, []);
      } else {
        assert.equal(preparations, 1, fake.errors.join('\n'));
        assert.deepEqual(captures, [pendingCapture.incidentId]);
        assert.deepEqual(checks, [command]);
        const resumed = after.find(cp => cp.name === pending.name)!;
        const receipt = verifiedRepairReceipt(resumed);
        assert.equal(receipt?.verifiedOccurrence.failureEvidenceId, `${pendingCapture.incidentId}:1`);
        assert.equal(receipt?.verifiedOccurrence.failureRevision, null);
        assert.deepEqual(fake.launches.map(launch => launch.role), ['implementer']);
      }
    });
  }

  test('an older artifact-recovery checkpoint leaves both retained gate captures actionable (TASK-2859.02)', async () => {
    const f = await retainedGateFixture({ olderArtifactRepair: true });
    const artifact = (await f.read()).checkpoints.find(cp => cp.repair?.command === 'artifact-incomplete');
    assert.ok(artifact);
    assert.equal(artifact.repair?.evidenceRecorded, true);

    await f.run({ operatorInvocation: true });

    assert.deepEqual(f.reads, [[commands[1], 'failure-two:1'], [commands[0], 'failure-one:1']]);
    assert.deepEqual(f.checks, [commands[1], commands[0]]);
    assert.deepEqual(f.fake.launches, []);
    assert.equal(f.preparations(), 1);
    const after = (await f.read()).checkpoints;
    assert.deepEqual(after.find(cp => cp.name === artifact.name), artifact);
    assert.deepEqual(after.filter(cp => cp.repair?.verified).map(cp => verifiedRepairReceipt(cp)?.verifiedOccurrence.failureEvidenceId),
      ['failure-one:1', 'failure-two:1']);
  });

  test('missing retained checkpoint evidence retries before executing the original gate (PX-0095.11)', async () => {
    const f = await retainedGateFixture({ recordSecond: false, skipFirstRecording: true });
    const before = await f.read();
    const verify = f.retainedRepair.verify;
    f.retainedRepair.verify = async (command, cwd) => {
      assert.equal(f.fake.launches.length, 2, 'the gate waits for a successful evidence handoff');
      return verify(command, cwd);
    };
    await f.run();
    assert.deepEqual(f.fake.launches.map(launch => launch.role), ['implementer', 'implementer']);
    assert.match(String(f.fake.launches[1].recovery?.prompt('codex')), /Record fix evidence for CP-3 before rerunning its authorized gate/);
    assert.deepEqual(f.checks, [commands[1], commands[0]]);
    assert.equal(f.preparations(), 1);
    const after = await f.read();
    assert.deepEqual(after.checkpoints.map(cp => cp.name), before.checkpoints.map(cp => cp.name));
    const original = before.checkpoints.find(cp => cp.name === f.second.name)!;
    const repaired = after.checkpoints.find(cp => cp.name === f.second.name)!;
    assert.deepEqual(verifiedRepairReceipt(repaired)?.verifiedOccurrence, { ...repairOccurrence(original), attempt: 2 });
  });

  test('retained verification stays blocked when the repair budget ends without evidence (PX-0095.11)', async () => {
    const f = await retainedGateFixture({ recordSecond: false, skipFirstRecording: true });
    await f.run({ reboundsPerRound: 1 });
    assert.deepEqual(f.fake.launches.map(launch => launch.role), ['implementer']);
    assert.deepEqual(f.checks, []);
    assert.equal(f.preparations(), 0);
    assert.match(f.fake.errors.join('\n'), /Record fix evidence for CP-3/);
  });

  test('a legacy retained checkpoint also waits for evidence before rerunning its gate (PX-0095.11)', async () => {
    const f = await retainedGateFixture({ legacy: true, skipFirstRecording: true });
    const verify = f.retainedRepair.verify;
    f.retainedRepair.verify = async (command, cwd) => {
      assert.equal(f.fake.launches.length, 2);
      return verify(command, cwd);
    };
    await f.run();
    assert.deepEqual(f.checks, [commands[1], commands[0]]);
    const checkpoint = (await f.read()).checkpoints.find(cp => cp.name === f.second.name)!;
    const proof = verifiedRepairReceipt(checkpoint);
    assert.equal(proof?.verifiedOccurrence.failureEvidenceId, 'failure-two:1');
    assert.equal(proof?.verifiedOccurrence.attempt, 2);
  });

  test('CP-6 keeps its original capture when the same command fails again (PX-0078.01)', t => {
    const cwd = mkdtemp('px-cp6-capture-');
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const fs = recoveryEvidenceFileSystem;
    const input = { cwd, missionId: slug, command: commands[0], exitCode: 1, signal: null, stderr: '' };
    const original = captureRecoveryEvidence({ ...input, capturedRevision: 'cp6-original', stdout: 'original failure' }, { fs }).ref!;
    const later = captureRecoveryEvidence({ ...input, capturedRevision: 'later-head', stdout: 'later failure' }, { fs }).ref!;
    const retained = lookupRecoveryEvidence({ cwd, missionId: slug, incidentId: original.incidentId, attempt: original.attempt, fs });
    assert.equal(retained.evidence?.capturedRevision, 'cp6-original');
    assert.notEqual(`${original.incidentId}:${original.attempt}`, `${later.incidentId}:${later.attempt}`);
  });

  test('two matching retained captures share one exact recheck (human-review-5058)', async () => {
    const f = await sameCommandRepairs();
    const before = await f.read();
    const verify = f.retainedRepair.verify;
    f.retainedRepair.verify = async (command, cwd) => {
      assert.deepEqual(f.reads, [[commands[1], 'failure-three:1'], [commands[1], 'failure-two:1']]);
      return verify(command, cwd);
    };
    await f.run();
    const after = await f.read();
    assert.deepEqual(f.checks, [commands[1]]);
    assert.deepEqual(f.fake.launches, []);
    const selected = after.checkpoints.find(cp => cp.name === f.later.name)!;
    const sibling = after.checkpoints.find(cp => cp.name === f.second.name)!;
    const receipt = verifiedRepairReceipt(selected);
    assert.deepEqual(receipt?.verifiedOccurrence, repairOccurrence(selected));
    assert.deepEqual(receipt?.coveredOccurrences, [repairOccurrence(sibling)]);
    assert.deepEqual(sibling, before.checkpoints.find(cp => cp.name === sibling.name));
    assert.deepEqual(effectiveRepairObligations(after.checkpoints, after.declaredGates, after.successCriteria, worktree), []);

    await f.run();
    assert.equal(f.checks.length, 1, 'receipts make another exact execution unnecessary');
    assert.equal(f.reads.length, 2);
    assert.deepEqual((await f.read()).checkpoints, after.checkpoints);
    assert.ok(verifiedRepairReceipt(after.checkpoints.find(cp => cp.name === f.covered.name)!));
  });

  for (const [field, value] of [['command', commands[0]], ['cwd', '/other/worktree'],
    ['capturedRevision', 'other-failure-head'], ['attempt', 2]] as const) {
    test(`a sibling with mismatched retained ${field} stays outstanding (human-review-5058)`, async () => {
      const f = await sameCommandRepairs();
      const before = await f.read();
      const read = f.retainedRepair.read;
      f.retainedRepair.read = async (command, id) => {
        const capture = await read(command, id);
        return id === 'failure-two:1' ? { ...capture, evidence: { ...capture.evidence, [field]: value } } : capture;
      };

      await f.run();

      const after = await f.read();
      assert.deepEqual(f.reads, [[commands[1], 'failure-three:1'], [commands[1], 'failure-two:1'], [commands[1], 'failure-two:1']]);
      assert.deepEqual(f.checks, [commands[1]]);
      assert.deepEqual(f.fake.launches, []);
      assert.deepEqual(f.fake.exits, [1]);
      assert.match(f.fake.errors.join('\n'), new RegExp(f.second.name));
      assert.deepEqual(verifiedRepairReceipt(after.checkpoints.find(cp => cp.name === f.later.name)!)?.coveredOccurrences, []);
      const [owed] = effectiveRepairObligations(after.checkpoints, after.declaredGates, after.successCriteria, worktree);
      assert.deepEqual(owed, before.checkpoints.find(cp => cp.name === f.second.name));
    });
  }

  test('a sibling replaced during the shared recheck cannot inherit coverage (human-review-5058)', async () => {
    const f = await sameCommandRepairs();
    const verify = f.retainedRepair.verify;
    f.retainedRepair.verify = async (command, cwd) => {
      await f.checkpoints.open({ slug, command, worktree: cwd, incidentId, gateKey: 'gate-two', attempt: 1,
        failureRevision: 'failed-head', failureEvidenceId: 'failure-two:2' });
      return verify(command, cwd);
    };

    await f.run();

    const after = await f.read();
    const owed = effectiveRepairObligations(after.checkpoints, after.declaredGates, after.successCriteria, worktree);
    assert.deepEqual(owed.map(cp => cp.name), [f.second.name, f.later.name]);
    assert.deepEqual(f.checks, [commands[1]]);
    assert.deepEqual(f.fake.exits, [1]);
    assert.match(f.fake.errors.join('\n'), /coverage authority, occurrence, revision or provenance changed/);
  });

  test('an unrecorded configured integration repair resumes the selected retained checkpoint (TASK-2880)', async () => {
    const f = await retainedGateFixture({ outsideDeclared: true, recordSecond: false });
    const legacy = await f.seedCoverage();
    const before = await f.read();
    const selected = before.checkpoints.find(cp => cp.name === f.second.name)!;
    assert.equal(selected.recording, undefined);

    await f.run();

    const after = await f.read();
    assert.deepEqual(f.reads, [[commands[1], 'failure-two:1']]);
    assert.deepEqual(f.fake.launches.map(launch => launch.role), ['implementer']);
    assert.deepEqual(f.checks, [commands[1]]);
    assert.deepEqual(verifiedRepairReceipt(after.checkpoints.find(cp => cp.name === selected.name)!)?.verifiedOccurrence,
      repairOccurrence(selected));
    assert.deepEqual(after.checkpoints.find(cp => cp.name === legacy.name), before.checkpoints.find(cp => cp.name === legacy.name));
    assert.equal(f.preparations(), 1);
  });

  test('review reruns a retained gate outside the declared gates and preserves the covered sibling (TASK-2880)', async () => {
    const f = await retainedGateFixture({ outsideDeclared: true });
    const legacy = await f.seedCoverage();
    const before = await f.read();
    const sibling = structuredClone(before.checkpoints.find(cp => cp.name === legacy.name));
    await f.run();
    const after = await f.read();
    const settled = after.checkpoints.find(cp => cp.name === f.second.name)!;
    assert.equal(verifiedRepairReceipt(settled)?.execution.producer, 'rebound-exact-verifier');
    assert.equal(settled.repair?.testsAction, undefined);
    assert.deepEqual(after.checkpoints.find(cp => cp.name === legacy.name), sibling);
    assert.deepEqual(effectiveRepairObligations(after.checkpoints, after.declaredGates, after.successCriteria, worktree), []);
    assert.deepEqual(f.checks, [commands[1]]);
    assert.deepEqual(f.reads, [[commands[1], 'failure-two:1']]);
    assert.deepEqual(f.fake.launches, []);
    assert.equal(f.preparations(), 1);
  });

  test('exact pass settles the selected keyed repair and preserves the keyless sibling receipt (TASK-2880)', async () => {
    const f = await retainedGateFixture();
    const legacy = await f.seedCoverage();
    const before = await f.read();
    const sibling = structuredClone(before.checkpoints.find(cp => cp.name === legacy.name)!);
    const selected = before.checkpoints.find(cp => cp.name === f.second.name)!;
    assert.deepEqual(verifiedRepairReceipt(sibling)?.coveredOccurrences.map(item => item.checkpoint), [f.first.name]);

    await f.run();

    const after = await f.read();
    const settled = after.checkpoints.find(cp => cp.name === selected.name)!;
    assert.equal(settled.repair?.verified, true, `exact pass must settle selected ${selected.name}: ${f.fake.errors.join(' | ')}`);
    assert.equal(settled.repair.gateKey, 'gate-two');
    assert.equal(verifiedRepairReceipt(settled)?.command, commands[1]);
    assert.deepEqual(verifiedRepairReceipt(settled)?.verifiedOccurrence, repairOccurrence(selected));
    assert.deepEqual(after.checkpoints.find(cp => cp.name === legacy.name), sibling);
    assert.deepEqual(effectiveRepairObligations(after.checkpoints, after.declaredGates, after.successCriteria, worktree), []);
    assert.deepEqual(f.reads, [[commands[1], 'failure-two:1']]);
    assert.deepEqual(f.checks, [commands[1]]);
    assert.deepEqual(f.fake.launches, []);
    assert.equal(f.preparations(), 1);
  });

  test('two outstanding gates in one incident settle independently in review entry order (TASK-2880)', async () => {
    const f = await retainedGateFixture();
    const before = await f.read();
    const verify = f.retainedRepair.verify;
    let settledSecond: ReturnType<typeof verifiedRepairReceipt>;
    f.retainedRepair.verify = async (command, cwd) => {
      if (command === commands[0]) {
        const current = await f.read();
        settledSecond = verifiedRepairReceipt(current.checkpoints.find(cp => cp.name === f.second.name)!);
        assert.ok(settledSecond);
        assert.equal(current.checkpoints.find(cp => cp.name === f.first.name)?.repair?.verified, false);
      }
      return verify(command, cwd);
    };

    await f.run();

    const after = await f.read();
    for (const [index, opened] of [f.first, f.second].entries()) {
      const original = before.checkpoints.find(cp => cp.name === opened.name)!;
      const settled = after.checkpoints.find(cp => cp.name === opened.name)!;
      const receipt = verifiedRepairReceipt(settled);
      assert.equal(receipt?.command, commands[index]);
      assert.deepEqual(receipt?.verifiedOccurrence, repairOccurrence(original));
      assert.deepEqual(receipt?.coveredOccurrences, []);
      assert.equal(settled.repair?.attemptsUsed, 0);
      if (opened === f.second) { assert.deepEqual(receipt, settledSecond); }
    }
    assert.deepEqual(f.checks, [commands[1], commands[0]]);
    assert.deepEqual(f.fake.launches, []);
    assert.equal(f.preparations(), 1);
  });

  test('repair without recorded evidence reopens only the selected gate (TASK-2880)', async () => {
    const f = await retainedGateFixture();
    const legacy = await f.seedCoverage();
    await f.checkpoints.discardEvidence(slug, f.second.name);
    const before = await f.read();
    await f.run();
    const after = await f.read();
    const selected = after.checkpoints.find(cp => cp.name === f.second.name)!;
    assert.deepEqual(verifiedRepairReceipt(selected)?.verifiedOccurrence, repairOccurrence(before.checkpoints.find(cp => cp.name === f.second.name)!));
    assert.equal(selected.repair?.attemptsUsed, 1);
    assert.deepEqual(after.checkpoints.find(cp => cp.name === legacy.name), before.checkpoints.find(cp => cp.name === legacy.name));
    assert.deepEqual(f.fake.launches.map(launch => launch.role), ['implementer']);
    assert.deepEqual(f.checks, [commands[1]]);
    assert.equal(f.preparations(), 1);
  });

  const reruns: Array<[string, VerifyResult]> = [
    ['failed rerun', { ok: false, command: commands[1] }],
    ['unrelated command', exactPass(commands[0], worktree)],
    ['different receipt command', { ...exactPass(commands[0], worktree), command: commands[1] }],
    ['different receipt worktree', exactPass(commands[1], '/other/worktree')],
    ['missing exact receipt', { ok: true, command: commands[1] }],
  ];
  for (const [label, verification] of reruns) {
    test(`${label} leaves the selected repair outstanding and preserves sibling proof (TASK-2880)`, async () => {
      const f = await retainedGateFixture();
      await assertOutstandingAfter(f, () => { f.retainedRepair.verify = async () => verification; });
    });
  }

  for (const [field, value] of [['command', commands[0]], ['cwd', '/other/worktree'],
    ['capturedRevision', 'other-failure-head'], ['attempt', 2]] as const) {
    test(`mismatched retained ${field} cannot reopen or verify the selected repair (TASK-2880)`, async () => {
      const f = await retainedGateFixture();
      await assertOutstandingAfter(f, () => {
        const read = f.retainedRepair.read;
        f.retainedRepair.read = async (...args) => {
          const capture = await read(...args);
          return { ...capture, evidence: { ...capture.evidence, [field]: value } };
        };
        f.retainedRepair.verify = async () => assert.fail('mismatched evidence must stop before the gate runs');
      });
    });
  }

  test('moving HEAD during the exact rerun cannot certify the selected repair (TASK-2880)', async () => {
    const f = await retainedGateFixture();
    await assertOutstandingAfter(f, () => {
      let head = executionRevision;
      f.fake.ports.preReview.head = () => head;
      f.retainedRepair.verify = async (command, cwd) => { head = 'different-head'; return exactPass(command, cwd); };
    });
  });

  test('a replaced occurrence during the exact rerun cannot inherit its proof (TASK-2880)', async () => {
    const f = await retainedGateFixture();
    await assertOutstandingAfter(f, () => {
      f.retainedRepair.verify = async (command, cwd) => {
        await f.checkpoints.open({ slug, command, worktree: cwd, incidentId, gateKey: 'gate-two', attempt: 1,
          failureRevision: 'failed-head', failureEvidenceId: 'failure-two:2' });
        return exactPass(command, cwd);
      };
    });
  });

  for (const field of ['declaredGates', 'successCriteria'] as const) {
    test(`changed ${field} during the exact rerun still requires operator authority (TASK-2880)`, async () => {
      const f = await retainedGateFixture();
      await assertOutstandingAfter(f, () => {
        f.retainedRepair.verify = async (command, cwd) => {
          const current = await f.read();
          await f.store.save({ ...current, [field]: [...current[field]!, 'changed'] });
          return exactPass(command, cwd);
        };
      }, false);
    });
  }

  test('a legacy keyless repair without a stored occurrence still resumes and settles (TASK-2880)', async () => {
    const f = await retainedGateFixture({ legacy: true });
    await f.run();
    const after = await f.read();
    const selected = after.checkpoints.find(cp => cp.name === f.second.name)!;
    assert.equal(selected.repair?.gateKey, undefined);
    assert.equal(verifiedRepairReceipt(selected)?.verifiedOccurrence.failureEvidenceId, 'failure-two:1');
    assert.deepEqual(f.reads, [[commands[1], undefined], [commands[0], 'failure-one:1']]);
    assert.deepEqual(f.checks, [commands[1], commands[0]]);
    assert.deepEqual(f.fake.launches.map(launch => launch.role), ['implementer']);
    assert.equal(f.preparations(), 1);
  });

  test('a reopened legacy repair with an occurrence needs an execution revision (TASK-2880)', async () => {
    const f = await retainedGateFixture({ legacy: true });
    f.fake.ports.preReview.head = () => null;
    await f.run();
    const after = await f.read();
    const selected = after.checkpoints.find(cp => cp.name === f.second.name)!;
    assert.ok(repairOccurrence(selected));
    assert.equal(selected.repair?.verified, false);
    assert.deepEqual(f.checks, []);
    assert.deepEqual(f.fake.exits, [1]);
    assert.match(f.fake.errors.join('\n'), /without its worktree and an execution revision/);
  });
});

async function assertOutstandingAfter(f: Awaited<ReturnType<typeof retainedGateFixture>>, arrange: () => void, authorityUnchanged = true) {
  const legacy = await f.seedCoverage();
  const before = await f.read();
  arrange();
  await f.run({ reboundsPerRound: 0 });

  const after = await f.read();
  const selected = after.checkpoints.find(cp => cp.name === f.second.name)!;
  assert.equal(selected.repair?.verified, false);
  assert.equal(selected.repair?.exactSuccessCoverage, undefined);
  assert.deepEqual(after.checkpoints.find(cp => cp.name === legacy.name), before.checkpoints.find(cp => cp.name === legacy.name));
  if (authorityUnchanged) {
    assert.deepEqual(effectiveRepairObligations(after.checkpoints, after.declaredGates, after.successCriteria, worktree), [selected]);
  }
  assert.deepEqual(f.reads, [[commands[1], 'failure-two:1']]);
  assert.deepEqual(f.fake.launches, []);
  assert.deepEqual(f.fake.exits, [1]);
  assert.equal(f.preparations(), 0);
}
