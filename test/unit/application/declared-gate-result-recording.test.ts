// Boundary: this suite owns one contract — the machine-recorded outcome of an
// executed declared-gate run (ADR 0048: review controls report a gate from its
// recorded exit code, never from agent prose). It is separate from
// review-gate-repair-contract.test.ts, which owns gate validation and rebound
// behavior, and that file sits at its size cap.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { makePorts, makeRecorder, runOptions } from '../../helpers/review-preparation-ports.js';
import { mkdtemp as registeredMkdtemp } from '../../helpers/temp-dir.js';
import { ReviewPreparationCommandUseCase } from '../../../src/application/review-preparation-command-use-case.js';
import { buildCompletedControlsBlock } from '../../../src/adapters/review/review-prompts.js';
import { createReviewPreparationPorts, uniformReuseCandidateRevision } from '../../../src/adapters/cli/commands/review-preparation.js';
import { declaredGateEvidenceFile, declaredGateEvidenceKey, GATE_PREPARATION_REUSE_FILE_NAME, GATE_RESULT_FILE_NAME } from '../../../src/adapters/verification/gate-result-record.js';
import { DEFAULT_CONFIGURATION } from '../../../src/application/ports/configuration.js';
import { resolveConfiguration } from '../../../src/composition/config.js';
import { initCommittedRepository } from '../../fixtures/git-repository.js';

type RecordedCall = { slug: string; rootDir: string; outcome: { command: string; exitCode: number; executedCommands?: string[]; reusedCommands?: string[] } };
type RecordedReuseCall = { slug: string; rootDir: string; reuse: { reusedCommands: string[]; source?: 'recorded' | 'document'; candidateRevision?: string } };
type ClearedCall = { slug: string; rootDir: string };

function useCaseWith(execution: { ok: boolean; exitCode?: number | null; reused?: boolean; reusedCommands?: string[]; reusedCandidateRevision?: string; gate?: string; launchedCommands?: string[]; interrupted?: boolean }, calls: RecordedCall[], reuseCalls: RecordedReuseCall[] = [], clearedCalls: ClearedCall[] = []) {
  const base = makePorts(makeRecorder());
  return new ReviewPreparationCommandUseCase({
    ...base,
    declaredGateExecution: { run: async () => ({ ok: execution.ok, exitCode: execution.exitCode ?? null, reused: execution.reused, reusedCommands: execution.reusedCommands, reusedCandidateRevision: execution.reusedCandidateRevision, gate: execution.gate, launchedCommands: execution.launchedCommands, interrupted: execution.interrupted }) },
    recordDeclaredGateResult: (slug, rootDir, outcome) => { calls.push({ slug, rootDir, outcome }); },
    recordDeclaredGateReuse: (slug, rootDir, reuse) => { reuseCalls.push({ slug, rootDir, reuse }); },
    clearDeclaredGateReuse: (slug, rootDir) => { clearedCalls.push({ slug, rootDir }); },
  });
}

const SLUG = 'px-0109.13';
const GATE = './scripts/verify-local.sh static-analysis';

test('a passing recorded-gate run records its machine outcome for the review controls (PX-0109.13)', async () => {
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: true, launchedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{ slug: SLUG, rootDir: '/worktree', outcome: { command: GATE, exitCode: 0, executedCommands: [GATE] } }]);
});

test('a failed gate run records the failing exit code (PX-0109.13)', async () => {
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: 2, launchedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.outcome.exitCode, 2);
  assert.equal(calls[0]!.outcome.command, GATE);
});

test('a run with no declared gates records nothing (PX-0109.13)', async () => {
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: true }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [], slug: SLUG });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0, 'a skipped run executed no gate and must not record an outcome');
});

test('a proof-reused gate run writes no receipt: the receipt reflects an actual execution (PX-0109.13)', async () => {
  const calls: RecordedCall[] = [];
  const reuseCalls: RecordedReuseCall[] = [];
  const useCase = useCaseWith({ ok: true, reused: true }, calls, reuseCalls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0, 'a second preparation settled from a reusable proof launched nothing and must not write a fresh receipt');
  assert.deepEqual(reuseCalls, [{ slug: SLUG, rootDir: '/worktree', reuse: { reusedCommands: [GATE], source: 'recorded' } }],
    'the current preparation persists its proof reuse so the controls can report it beside the recorded history (PX-0109)');
});

test('a fully-reused preparation persists exactly the reused commands the transport reports (PX-0109.13)', async () => {
  // The production transports carry per-command reuse provenance: the reuse
  // record names those declarations, not an inferred list (PX-0109).
  const calls: RecordedCall[] = [];
  const reuseCalls: RecordedReuseCall[] = [];
  const useCase = useCaseWith({ ok: true, reused: true, reusedCommands: [GATE, './scripts/verify-local.sh typecheck'] }, calls, reuseCalls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, './scripts/verify-local.sh typecheck'], slug: SLUG });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0, 'the reused preparation never writes a fresh receipt');
  assert.deepEqual(reuseCalls, [{ slug: SLUG, rootDir: '/worktree',
    reuse: { reusedCommands: [GATE, './scripts/verify-local.sh typecheck'], source: 'recorded' } }]);
});

test('a fully-reused preparation carries the candidate its proof lookup accepted into the reuse record (PX-0109)', async () => {
  // F97: the proof lookup accepted the reuse on a specific candidate; the
  // transport carries that candidate so the reuse record pins it instead of a
  // HEAD the checkout may have moved to since the proof was accepted (PX-0109).
  const calls: RecordedCall[] = [];
  const reuseCalls: RecordedReuseCall[] = [];
  const useCase = useCaseWith({ ok: true, reused: true, reusedCommands: [GATE], reusedCandidateRevision: 'r1' }, calls, reuseCalls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0, 'the reused preparation never writes a fresh receipt');
  assert.deepEqual(reuseCalls, [{ slug: SLUG, rootDir: '/worktree',
    reuse: { reusedCommands: [GATE], source: 'recorded', candidateRevision: 'r1' } }],
    'the accepted candidate rides the reuse record into persistence');
});

test('the reuse candidate provenance carries a single candidate and withholds spanning or unknown ones (PX-0109)', () => {
  // F97: the transport pins a current claim only when every reused gate settled
  // on the same candidate. Unknown or spanning provenance withholds it so no
  // current claim is made for a candidate the proof lookup never accepted (PX-0109).
  assert.equal(uniformReuseCandidateRevision(['r1']), 'r1', 'a single accepted candidate carries');
  assert.equal(uniformReuseCandidateRevision(['r1', 'r1']), 'r1', 'matching candidates carry');
  assert.equal(uniformReuseCandidateRevision(['r1', 'r2']), undefined, 'spanning candidates withhold a current claim');
  assert.equal(uniformReuseCandidateRevision(['r1', undefined]), undefined, 'unknown provenance withholds a current claim');
  assert.equal(uniformReuseCandidateRevision([]), undefined, 'an empty batch withholds a current claim');
});

test('a mixed batch records only the commands that executed, with reuse provenance (PX-0109.13)', async () => {
  // Gate A settled from a reusable proof; gate B launched and passed. The
  // receipt must not claim A executed, and it carries the per-command reuse
  // provenance for the controls readback.
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: true, reusedCommands: [GATE], launchedCommands: ['./scripts/verify-local.sh typecheck'] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, './scripts/verify-local.sh typecheck'], slug: SLUG });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.outcome.command, './scripts/verify-local.sh typecheck',
    'the proof-reused gate is not claimed as executed in this batch');
  assert.equal(calls[0]!.outcome.exitCode, 0);
  assert.deepEqual(calls[0]!.outcome.executedCommands, ['./scripts/verify-local.sh typecheck'],
    'the receipt carries the exact launched declarations as structured data');
  assert.deepEqual(calls[0]!.outcome.reusedCommands, [GATE],
    'the reused command is preserved as provenance, not as an execution');
});

test('a batch whose commands never launched records no receipt (PX-0109.13)', async () => {
  // An admission refusal before launch carries no launch provenance: the
  // recorder must not write a synthetic receipt over the last real run.
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: null, gate: GATE, launchedCommands: [] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'a command refused before launch must not reach the receipt');
});

test('a stopped preparation invalidates the prior preparation-reuse claim (PX-0109)', async () => {
  // The third preparation moved to a candidate outside the reusable proof and
  // the named gate resource was denied before launch: nothing launched and no
  // receipt was recorded, so the prior preparation's reuse artifact is
  // invalidated — the controls must never report it as the latest preparation's
  // verification (PX-0109). The dated execution receipt is untouched.
  const calls: RecordedCall[] = [];
  const reuseCalls: RecordedReuseCall[] = [];
  const clearedCalls: ClearedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: null, gate: GATE, launchedCommands: [] }, calls, reuseCalls, clearedCalls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'a stopped preparation writes no synthetic receipt over the dated execution');
  assert.equal(reuseCalls.length, 0, 'a stopped preparation reused nothing');
  assert.deepEqual(clearedCalls, [{ slug: SLUG, rootDir: '/worktree' }],
    'the stopped preparation supersedes the prior preparation-reuse claim');
});

test('a pre-launch refusal after an earlier gate passed writes no synthetic failure receipt (PX-0109.13)', async () => {
  // Gate A launched and passed; gate B's named-resource admission closed
  // before launch, leaving the batch failure without an observed exit code.
  // The receipt withholds rather than reporting A's execution as failed.
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: null, gate: './scripts/verify-local.sh typecheck', launchedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, './scripts/verify-local.sh typecheck'], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'a failure without an observed exit code must not overwrite the launched work with a synthetic one');
});

test('a batch that failed at a never-launched declaration never turns an earlier child exit into a pass receipt (PX-0109)', async () => {
  // F102: gate A launched and exited 0; gate B's runner was unavailable before
  // launch. The transport retained A's observed exit 0 on the batch failure,
  // but the failed declaration has no observed child exit: the receipt must
  // withhold instead of attesting the incomplete batch as a pass over the
  // prior real receipt.
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: 0, gate: './scripts/verify-local.sh typecheck', launchedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, './scripts/verify-local.sh typecheck'], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'a failure at a declaration that never launched must not attest an earlier child pass');
});

test('a repeated declaration that fails at its later occurrence never turns the first child exit into a pass receipt (PX-0109)', async () => {
  // F103: the legacy Gates list repeats command A. Its first occurrence launches
  // and exits 0; the second occurrence fails before launch. The transport retains
  // the only observed child exit (0) on the batch failure, and the failed gate text
  // matches the launched command, so the F102 never-launched check passes — but the
  // failed occurrence has no observed exit, so the receipt withholds instead of
  // attesting the failed preparation as a pass over the prior real receipt.
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: 0, gate: GATE, launchedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, GATE], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'a repeated declaration failing at its later occurrence must not attest an earlier child pass');
});

test('a transport that omits launch provenance records no attestation (PX-0109.13)', async () => {
  // The application boundary requires affirmative launch evidence: a
  // transport that stops after A exits 2 without reporting what launched
  // attests nothing, so B is never labeled executed.
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: 2, gate: GATE }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, './scripts/verify-local.sh typecheck'], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'omitted launch provenance attests nothing');
});

test('a failed batch records only the launched commands, never the unvisited declarations (PX-0109.13)', async () => {
  // The unadmitted transport fails fast: gate A exits 2 and gate B never
  // launches. The receipt reflects the launched batch only — an unvisited
  // declaration is never presented as machine evidence.
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: 2, gate: GATE, launchedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, './scripts/verify-local.sh typecheck'], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.outcome.command, GATE,
    'the unvisited later declaration never launched and must not appear in the receipt');
  assert.equal(calls[0]!.outcome.exitCode, 2);
});

test('an interrupted batch never overwrites the receipt with a pass (PX-0109.13)', async () => {
  // A cancellation raced a normal child exit: the batch failed carrying the
  // interrupted outcome's observed exit 0. The receipt decision withholds —
  // an incomplete run has no completed execution to attest (PX-0109).
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: false, exitCode: 0, interrupted: true, launchedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 0, 'an interrupted batch must not be recorded as a pass');
});

test('a duplicate declaration that launches once and proof-reuses once still attests the launch (PX-0109.13)', async () => {
  // A legacy Gates section can list the same command twice: the first
  // occurrence launches, the second settles from its proof. The receipt keeps
  // the launch attestation instead of subtracting the reuse by command text
  // and dropping the execution (PX-0109).
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: true, launchedCommands: [GATE], reusedCommands: [GATE] }, calls);
  const result = await useCase.runDeclaredGates('/worktree', '/worktree', { recordedGates: [GATE, GATE], slug: SLUG });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.outcome, { command: GATE, exitCode: 0, executedCommands: [GATE], reusedCommands: [GATE] });
});

test('a validation refusal invalidates the prior preparation-reuse claim (PX-0109)', async () => {
  // A document declaration carrying prohibited explanatory dash prose stops
  // the preparation at the rejected-entry branch, and a command validation
  // failure stops it before the receipt decision: neither path may leave an
  // earlier preparation's reuse reported as the latest (PX-0109).
  const calls: RecordedCall[] = [];
  const clearedCalls: ClearedCall[] = [];
  const base = makePorts(makeRecorder());
  const missionDoc = ['# Mission', '', '## Gates', `- [ ] ${GATE}`, '- [ ] npm run typecheck — explain the outcome here', ''].join('\n');
  const documentUseCase = new ReviewPreparationCommandUseCase({
    ...base,
    fileSystem: { ...base.fileSystem, readText: () => missionDoc },
    declaredGateExecution: { run: async () => ({ ok: true, launchedCommands: [GATE] }) },
    recordDeclaredGateResult: (slug, rootDir, outcome) => { calls.push({ slug, rootDir, outcome }); },
    clearDeclaredGateReuse: (slug, rootDir) => { clearedCalls.push({ slug, rootDir }); },
  });
  const rejected = await documentUseCase.runDeclaredGates('/worktree', '/worktree', { slug: SLUG });
  assert.equal(rejected.ok, false);
  assert.equal(calls.length, 0, 'a validation refusal writes no receipt');
  assert.deepEqual(clearedCalls, [{ slug: SLUG, rootDir: '/worktree' }],
    'the rejected-entry refusal supersedes the prior preparation-reuse claim');

  const validationCalls: RecordedCall[] = [];
  const validationCleared: ClearedCall[] = [];
  const validationUseCase = new ReviewPreparationCommandUseCase({
    ...base,
    fileSystem: { ...base.fileSystem, existsSync: (target: string) => !target.includes('missing-file') },
    declaredGateExecution: { run: async () => ({ ok: true, launchedCommands: [GATE] }) },
    recordDeclaredGateResult: (slug, rootDir, outcome) => { validationCalls.push({ slug, rootDir, outcome }); },
    clearDeclaredGateReuse: (slug, rootDir) => { validationCleared.push({ slug, rootDir }); },
  });
  const failed = await validationUseCase.runDeclaredGates('/worktree', '/worktree',
    { recordedGates: ['./scripts/missing-file.sh check'], slug: SLUG });
  assert.equal(failed.ok, false);
  assert.equal(validationCalls.length, 0, 'a command validation failure writes no receipt');
  assert.deepEqual(validationCleared, [{ slug: SLUG, rootDir: '/worktree' }],
    'the validation refusal supersedes the prior preparation-reuse claim');
});

test('an upstream preparation refusal invalidates the prior preparation-reuse claim (PX-0109)', async () => {
  // A preparation that stops at repository verification returns before the
  // declared-gate runner ever runs: without the start-of-preparation
  // invalidation, the earlier preparation's reuse would still be reported as
  // the latest one's (PX-0109).
  const clearedCalls: ClearedCall[] = [];
  const base = makePorts(makeRecorder(), {
    verification: { runVerificationGate: () => ({ status: 1, stdout: '', stderr: 'verification failed', signal: null }) },
  });
  const useCase = new ReviewPreparationCommandUseCase({
    ...base,
    clearDeclaredGateReuse: (slug, rootDir) => { clearedCalls.push({ slug, rootDir }); },
  });
  const result = await useCase.performReviewPreparation(SLUG, runOptions(makeRecorder()));
  assert.equal(result.ok, false, 'the refused preparation fails closed at verification');
  assert.deepEqual(clearedCalls, [{ slug: SLUG, rootDir: '/root' }],
    'the refused preparation supersedes the prior preparation-reuse claim at its start');
});

test('a paused-rebase refusal at the attempt boundary invalidates the prior preparation-reuse claim (PX-0109)', async () => {
  // The attempt boundary supersedes the prior claim before any refusal return:
  // a preparation refused at a paused rebase never reaches gate checking, so
  // without the boundary invalidation the earlier preparation's reuse would
  // still be labeled the latest one's (PX-0109).
  const clearedCalls: ClearedCall[] = [];
  const base = makePorts(makeRecorder(), { rebase: { isPaused: () => true } });
  const useCase = new ReviewPreparationCommandUseCase({
    ...base,
    clearDeclaredGateReuse: (slug, rootDir) => { clearedCalls.push({ slug, rootDir }); },
  });
  const result = await useCase.performReviewPreparation(SLUG, runOptions(makeRecorder()));
  assert.equal(result.ok, false, 'the paused rebase refuses the preparation before gate checking');
  assert.deepEqual(clearedCalls, [{ slug: SLUG, rootDir: '/root' }],
    'the attempt boundary supersedes the prior preparation-reuse claim even when preparation refuses before verification');
});

test('the controls readback after a proof-reused preparation still reports the last actual execution (PX-0109.13)', async () => {
  const repoRoot = registeredMkdtemp('declared-gate-readback-');
  const home = registeredMkdtemp('declared-gate-readback-home-');
  const configuration = { ...DEFAULT_CONFIGURATION, storage: { ...DEFAULT_CONFIGURATION.storage, parallixHome: home } };
  const missionDir = path.join(repoRoot, 'missions', SLUG);
  fs.mkdirSync(missionDir, { recursive: true });
  const missionPath = path.join(missionDir, 'MISSION.md');
  fs.writeFileSync(missionPath, '# Mission\n');
  const actualExecution = { area: 'declared-gate', command: GATE, exitCode: 0, status: 'passed', recordedAt: '2026-12-12T09:00:00.000Z' };
  fs.mkdirSync(path.dirname(declaredGateEvidenceFile(declaredGateEvidenceKey(repoRoot), SLUG, GATE_RESULT_FILE_NAME, { configuration })), { recursive: true });
  fs.writeFileSync(declaredGateEvidenceFile(declaredGateEvidenceKey(repoRoot), SLUG, GATE_RESULT_FILE_NAME, { configuration }), JSON.stringify(actualExecution));
  const calls: RecordedCall[] = [];
  const useCase = useCaseWith({ ok: true, reused: true }, calls);
  const result = await useCase.runDeclaredGates(repoRoot, repoRoot, { recordedGates: [GATE], slug: SLUG });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 0, 'the reused preparation launches nothing and writes no fresh receipt');
  const block = buildCompletedControlsBlock(missionPath, SLUG, repoRoot, configuration);
  assert.match(block, /Verification gate .*status passed, exitCode 0, recordedAt 2026-12-12T09:00:00\.000Z/,
    'the prompt readback still reports the actual execution the receipt reflects, not a fresh pass');
});

test('a clean-tree proof accepted across a bookkeeping commit carries the accepted candidate into the reuse receipt and readback (PX-0109)', async () => {
  // F98: the clean-tree lookup accepts a proof verified on R1 for a checkout
  // moved to R2 by a bookkeeping-only commit (verification equivalence). The
  // reuse receipt and prompt readback must pin the candidate the lookup accepted
  // (R2), not the proof's original revision (R1), so the latest preparation's
  // reuse reads as current instead of historical (PX-0109).
  const root = registeredMkdtemp('declared-gate-accepted-candidate-');
  const command = '/usr/bin/env -i /usr/bin/true';
  const repo = initCommittedRepository(root, {
    'workflow.config.json': JSON.stringify({ adapters: { gates: {
      preIntegration: [{ key: 'verification', command, order: 0, reuse: 'clean-tree' }],
    } } }),
  });
  const source: NodeJS.ProcessEnv = { ...process.env, PARALLIX_HOME: path.join(root, '.git', 'proof-home') };
  for (const key of ['BASH_ENV', 'ENV', 'SHELLOPTS', 'BASHOPTS']) { delete source[key]; }
  for (const key of Object.keys(source)) { if (key.startsWith('BASH_FUNC_')) { delete source[key]; } }
  const configuration = resolveConfiguration(source);
  const useCase = new ReviewPreparationCommandUseCase(createReviewPreparationPorts(configuration));
  const log = () => {};
  assert.equal((await useCase.runDeclaredGates(root, root, { recordedGates: [command], slug: SLUG, log })).ok, true,
    'the first preparation launches the clean-tree gate on R1 and records its execution');
  fs.mkdirSync(path.join(root, 'backlog', 'tasks'), { recursive: true });
  fs.writeFileSync(path.join(root, 'backlog', 'tasks', 'record.md'), '# Bookkeeping record');
  repo.git('add', 'backlog/tasks/record.md');
  repo.git('commit', '-m', 'bookkeeping record');
  const accepted = repo.git('rev-parse', 'HEAD').trim();
  const reused = await useCase.runDeclaredGates(root, root, { recordedGates: [command], slug: SLUG, log });
  assert.equal(reused.ok, true);
  assert.ok(reused.ok && !reused.skipped && reused.reused === true,
    'a bookkeeping-only commit keeps the clean-tree proof reusable');
  const artifact = JSON.parse(fs.readFileSync(declaredGateEvidenceFile(declaredGateEvidenceKey(root), SLUG, GATE_PREPARATION_REUSE_FILE_NAME, { configuration }), 'utf8')) as { candidateRevision?: string };
  assert.equal(artifact.candidateRevision, accepted,
    'the reuse receipt pins the candidate the lookup accepted, not the proof original');
  const block = buildCompletedControlsBlock(path.join(root, 'MISSION.md'), SLUG, root, configuration);
  assert.match(block, /in the latest preparation/,
    'the readback reports the reuse as the latest preparation');
});
