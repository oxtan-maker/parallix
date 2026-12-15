// TASK-2343: regression assertions routed to their owning write/read contract.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { declaredGateEvidenceFile, declaredGateEvidenceKey, GATE_RESULT_FILE_NAME, GATE_PREPARATION_REUSE_FILE_NAME, recordGateResult, recordDeclaredGatePreparationReuse, clearDeclaredGatePreparationReuse } from '../../../../src/adapters/verification/gate-result-record.js';
import { DEFAULT_CONFIGURATION } from '../../../../src/application/ports/configuration.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { createVerificationObservation } from '../../../../src/composition/verification-observation.js';
import { configureVerificationObservation, type VerificationMeasurement } from '../../../../src/application/ports/verification-observation.js';
import type { OperationalHistoryEntry, OperationalHistoryRepository } from '../../../../src/application/ports/operation-history.js';
import { verifyReview } from '../../../../src/adapters/review/review-verify-commands.js';
import { runPhaseGates } from '../../../../src/adapters/config/repository-gates.js';
import { runGateCommand } from '../../../../src/adapters/config/gate-command-runner.js';
import { gateProcessOutcome } from '../../../../src/adapters/config/phase-gate-outcomes.js';
import { configureGateAdmission, type GateAdmissionPort } from '../../../../src/application/ports/gate-admission.js';
import { createReviewPreparationPorts } from '../../../../src/adapters/cli/commands/review-preparation.js';

/** The declared-gate evidence root isolated to a fixture home (PX-0109). */
function evidenceConfiguration(home: string) {
  return { ...DEFAULT_CONFIGURATION, storage: { ...DEFAULT_CONFIGURATION.storage, parallixHome: home } };
}

/** The operator-local evidence file for a repository root (PX-0109): the
 * canonical repository identity and the mission slug key the artifact. */
function evidenceFor(root: string, configuration: ReturnType<typeof evidenceConfiguration>, slug: string, fileName: string): string {
  return declaredGateEvidenceFile(declaredGateEvidenceKey(root), slug, fileName, { configuration });
}

test('recordGateResult writes the exit code and derives the status from it', () => {
  const home = registeredMkdtemp('px-gate-home-');
  const root = registeredMkdtemp('px-gate-root-');
  const configuration = evidenceConfiguration(home);
  try {
    const record = recordGateResult('px-0109.13', {
      area: 'all', command: './scripts/verify-local.sh all', exitCode: 0,
    }, { configuration, rootDir: root });
    assert.ok(record);
    assert.equal(record!.status, 'passed');
    assert.equal(record!.exitCode, 0);

    const written = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, 'px-0109.13', GATE_RESULT_FILE_NAME), 'utf8'));
    assert.equal(written.exitCode, 0);
    assert.equal(written.command, './scripts/verify-local.sh all');

    const failing = recordGateResult('px-0109.13', {
      area: 'all', command: './scripts/verify-local.sh all', exitCode: 1,
    }, { configuration, rootDir: root });
    assert.equal(failing!.status, 'failed');
    // The observation never lands inside a candidate checkout: the evidence
    // root is the operator data directory, so a checkout whose Git rules do
    // not ignore the mission directory stays clean and its verification
    // proof survives (PX-0109).
    assert.ok(evidenceFor(root, configuration, 'px-0109.13', GATE_RESULT_FILE_NAME)
      .startsWith(path.join(home, 'declared-gate-evidence')));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a null gate exit code is recorded as failed, never as passed', () => {
  const home = registeredMkdtemp('px-gate-home-');
  const root = registeredMkdtemp('px-gate-root-');
  const configuration = evidenceConfiguration(home);
  try {
    const record = recordGateResult('px-0109.13', { area: 'all', command: 'gate', exitCode: null }, { configuration, rootDir: root });
    assert.equal(record!.status, 'failed');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the preparation-reuse record carries the latest reused declarations and nothing else (PX-0109)', () => {
  const home = registeredMkdtemp('px-gate-home-');
  const root = registeredMkdtemp('px-gate-root-');
  const configuration = evidenceConfiguration(home);
  try {
    const record = recordDeclaredGatePreparationReuse('px-0109.13', { reusedCommands: ['gate a', 'gate b'], source: 'recorded' },
      { now: () => new Date('2026-12-12T10:00:00.000Z'), configuration, rootDir: root });
    assert.deepEqual(record, { reusedCommands: ['gate a', 'gate b'], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded' });
    const written = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, 'px-0109.13', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.deepEqual(written.reusedCommands, ['gate a', 'gate b']);
    assert.equal(written.source, 'recorded', 'the record carries the declaration authority the controls read back (PX-0109)');
    // No receipt is written by the reuse record: it never attests an execution (PX-0109).
    assert.equal(fs.existsSync(evidenceFor(root, configuration, 'px-0109.13', GATE_RESULT_FILE_NAME)), false);
    // An empty reuse claim records nothing.
    assert.equal(recordDeclaredGatePreparationReuse('px-0109.13', { reusedCommands: [] }, { configuration, rootDir: root }), null);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the preparation-reuse record pins only the carried covered candidate identity (PX-0109)', t => {
  // F96/F97: the reuse artifact names the candidate its proof lookup accepted and
  // carried — never a HEAD sampled at recording time — so a checkout that moved
  // between proof acceptance and recording cannot have its later HEAD mistaken
  // for the covered candidate. An uncarried candidate stays unpinned and the
  // readback labels the claim historical (PX-0109).
  const home = registeredMkdtemp('px-gate-home-');
  const root = registeredMkdtemp('px-gate-root-');
  const configuration = evidenceConfiguration(home);
  const head = 'c0ffee0109f96099990109c0ffee0109f9609999';
  const gitMock = t.mock.method(childProcess, 'spawnSync', (_command: string, args: string[]) =>
    args.includes('rev-parse') ? { status: 0, stdout: `${head}\n`, stderr: '' } : { status: 1, stdout: '', stderr: '' });
  syncBuiltinESMExports();
  t.after(() => { gitMock.mock.restore(); syncBuiltinESMExports(); });
  try {
    const explicit = recordDeclaredGatePreparationReuse('px-0109.13',
      { reusedCommands: ['gate a'], source: 'recorded', candidateRevision: 'r1' }, { configuration, rootDir: root });
    assert.equal(explicit?.candidateRevision, 'r1', 'the carried covered candidate pins the claim');
    const written = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, 'px-0109.13', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.equal(written.candidateRevision, 'r1', 'the carried identity rides the artifact the readback reads');
    // F97: the proof lookup's acceptance never reached the writer, so the record
    // withholds a pin instead of sampling the checkout HEAD (which may have moved
    // since the proof was accepted) and fabricating coverage for it.
    const withheld = recordDeclaredGatePreparationReuse('px-0109.13', { reusedCommands: ['gate b'], source: 'recorded' },
      { configuration, rootDir: root });
    assert.equal(withheld?.candidateRevision, undefined, 'an uncarried candidate withholds the pin instead of sampling HEAD');
    const unpinned = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, 'px-0109.13', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.equal(unpinned.candidateRevision, undefined, 'the withheld claim carries no covered candidate into the readback');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a fresh declared-gate receipt supersedes the preparation-reuse claim (PX-0109)', () => {
  // The latest preparation launched, so any earlier preparation-reuse claim is
  // stale: the production receipt wiring removes it from the same operator-local
  // evidence root so the controls never report both the execution and a
  // superseded reuse (PX-0109).
  const home = registeredMkdtemp('px-gate-home-');
  const root = registeredMkdtemp('px-gate-root-');
  const configuration = evidenceConfiguration(home);
  try {
    recordDeclaredGatePreparationReuse('px-0109.13', { reusedCommands: ['gate a'], source: 'recorded' }, { configuration, rootDir: root });
    const ports = createReviewPreparationPorts(configuration);
    ports.recordDeclaredGateResult?.('px-0109.13', root, { command: 'gate a', exitCode: 0, executedCommands: ['gate a'] });
    const receipt = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, 'px-0109.13', GATE_RESULT_FILE_NAME), 'utf8'));
    assert.equal(receipt.exitCode, 0);
    assert.deepEqual(receipt.executedCommands, ['gate a']);
    assert.equal(fs.existsSync(evidenceFor(root, configuration, 'px-0109.13', GATE_PREPARATION_REUSE_FILE_NAME)), false,
      'the fresh receipt removed the superseded preparation-reuse claim');
    // The reuse wiring writes the same operator-local evidence root.
    ports.recordDeclaredGateReuse?.('px-0109.13', root, { reusedCommands: ['gate b'], source: 'recorded' });
    const reuse = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, 'px-0109.13', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.deepEqual(reuse.reusedCommands, ['gate b']);
    // Clearing an absent artifact never throws.
    clearDeclaredGatePreparationReuse('px-0109.13', { rootDir: root, configuration });
    clearDeclaredGatePreparationReuse('px-0109.13', { rootDir: root, configuration });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('declared-gate evidence never crosses repository boundaries (PX-0109)', () => {
  // Two unrelated repositories sharing the operator data root, each carrying
  // the same mission slug: one repository's preparation never writes, reads or
  // invalidates the other's observation (PX-0109).
  const home = registeredMkdtemp('px-gate-home-');
  const alpha = registeredMkdtemp('px-alpha-repo-');
  const beta = registeredMkdtemp('px-beta-repo-');
  const configuration = evidenceConfiguration(home);
  try {
    // Preparing beta records its receipt and reuse claim for task-100.
    recordGateResult('task-100', { area: 'all', command: 'beta-gate', exitCode: 0 }, { configuration, rootDir: beta });
    recordDeclaredGatePreparationReuse('task-100', { reusedCommands: ['beta-gate'], source: 'recorded' }, { configuration, rootDir: beta });
    // Alpha keeps its own receipt and claim for the same slug.
    recordGateResult('task-100', { area: 'all', command: 'alpha-gate', exitCode: 1 }, { configuration, rootDir: alpha });
    recordDeclaredGatePreparationReuse('task-100', { reusedCommands: ['alpha-claim'], source: 'recorded' }, { configuration, rootDir: alpha });
    // Beta clearing its own reuse never erases alpha's claim.
    clearDeclaredGatePreparationReuse('task-100', { configuration, rootDir: beta });
    const alphaReceipt = JSON.parse(fs.readFileSync(evidenceFor(alpha, configuration, 'task-100', GATE_RESULT_FILE_NAME), 'utf8'));
    assert.equal(alphaReceipt.command, 'alpha-gate', 'beta never overwrites alpha\'s receipt for the same mission slug');
    const alphaReuse = JSON.parse(fs.readFileSync(evidenceFor(alpha, configuration, 'task-100', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.deepEqual(alphaReuse.reusedCommands, ['alpha-claim'], 'beta never erases alpha\'s reuse claim');
    assert.equal(fs.existsSync(evidenceFor(beta, configuration, 'task-100', GATE_PREPARATION_REUSE_FILE_NAME)), false,
      'beta\'s own claim is the one its clear removed');
    // Equal-basename checkouts collide on the bare basename alone: the evidence
    // key separates them, so beta's preparation never overwrites alpha's
    // receipt nor clears alpha's claim for the same slug (PX-0109).
    const alphaProject = path.join(alpha, 'project');
    const betaProject = path.join(beta, 'project');
    fs.mkdirSync(alphaProject, { recursive: true });
    fs.mkdirSync(betaProject, { recursive: true });
    recordGateResult('task-100', { area: 'all', command: 'beta-project-gate', exitCode: 0 }, { configuration, rootDir: betaProject });
    recordDeclaredGatePreparationReuse('task-100', { reusedCommands: ['beta-project-claim'], source: 'recorded' }, { configuration, rootDir: betaProject });
    recordGateResult('task-100', { area: 'all', command: 'alpha-project-gate', exitCode: 1 }, { configuration, rootDir: alphaProject });
    recordDeclaredGatePreparationReuse('task-100', { reusedCommands: ['alpha-project-claim'], source: 'recorded' }, { configuration, rootDir: alphaProject });
    clearDeclaredGatePreparationReuse('task-100', { configuration, rootDir: betaProject });
    const alphaProjectReceipt = JSON.parse(fs.readFileSync(evidenceFor(alphaProject, configuration, 'task-100', GATE_RESULT_FILE_NAME), 'utf8'));
    assert.equal(alphaProjectReceipt.command, 'alpha-project-gate', 'beta never overwrites an equal-basename checkout\'s receipt');
    const alphaProjectReuse = JSON.parse(fs.readFileSync(evidenceFor(alphaProject, configuration, 'task-100', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.deepEqual(alphaProjectReuse.reusedCommands, ['alpha-project-claim'], 'beta never clears an equal-basename checkout\'s reuse claim');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(alpha, { recursive: true, force: true });
    fs.rmSync(beta, { recursive: true, force: true });
  }
});

test('a long accepted slug round-trips its receipt and reuse without silent loss (PX-0109)', () => {
  // F105: missionId accepts a 250-byte slug (task- plus 245 lowercase a
  // characters), and the slug already names the mission's own directory. The
  // evidence path keeps it a directory component beside fixed artifact names,
  // so neither the names nor writeJson's atomic temporary suffix exceeds the
  // 255-byte component limit and the receipt is never silently dropped (PX-0109).
  const home = registeredMkdtemp('px-gate-home-');
  const root = registeredMkdtemp('px-gate-root-');
  const configuration = evidenceConfiguration(home);
  const longSlug = `task-${'a'.repeat(245)}`;
  try {
    const receipt = recordGateResult(longSlug, { area: 'all', command: 'gate', exitCode: 0 }, { configuration, rootDir: root });
    assert.ok(receipt, 'the receipt is not silently dropped for a long accepted slug');
    const written = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, longSlug, GATE_RESULT_FILE_NAME), 'utf8'));
    assert.equal(written.status, 'passed');
    const reuse = recordDeclaredGatePreparationReuse(longSlug, { reusedCommands: ['gate'], source: 'recorded' }, { configuration, rootDir: root });
    assert.ok(reuse, 'the reuse record is not silently dropped for a long accepted slug');
    const reuseWritten = JSON.parse(fs.readFileSync(evidenceFor(root, configuration, longSlug, GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.deepEqual(reuseWritten.reusedCommands, ['gate']);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a checkout basename at the component limit round-trips its receipt and reuse (PX-0109)', () => {
  // F106: a supported checkout may carry a basename at the 255-byte component
  // limit, and repositoryId accepts it. A key built by appending a hyphen and
  // a hash to that basename once crossed the component limit, and both
  // artifact writes failed at recursive mkdir and returned null: the review
  // prompt reported missing evidence after a real gate run or proof reuse.
  // The canonical mission repository key is bounded by construction, keeps
  // every component inside the limit, and still separates checkouts that
  // share a basename (PX-0109).
  const home = registeredMkdtemp('px-gate-home-');
  const root = registeredMkdtemp('px-gate-root-');
  const configuration = evidenceConfiguration(home);
  const longBasename = 'a'.repeat(245);
  const checkout = path.join(root, longBasename);
  fs.mkdirSync(checkout);
  try {
    const key = declaredGateEvidenceKey(checkout);
    assert.ok(Buffer.byteLength(key) <= 255, 'the repository key stays inside a filesystem path component');
    const receipt = recordGateResult('task-one', { area: 'all', command: 'gate', exitCode: 0 }, { configuration, rootDir: checkout });
    assert.ok(receipt, 'the receipt is not silently dropped for a component-limit basename');
    const written = JSON.parse(fs.readFileSync(evidenceFor(checkout, configuration, 'task-one', GATE_RESULT_FILE_NAME), 'utf8'));
    assert.equal(written.status, 'passed');
    const reuse = recordDeclaredGatePreparationReuse('task-one', { reusedCommands: ['gate'], source: 'recorded' }, { configuration, rootDir: checkout });
    assert.ok(reuse, 'the reuse record is not silently dropped for a component-limit basename');
    const reuseWritten = JSON.parse(fs.readFileSync(evidenceFor(checkout, configuration, 'task-one', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.deepEqual(reuseWritten.reusedCommands, ['gate']);
    // Equal-basename isolation survives: a sibling checkout whose basename
    // matches still resolves to a distinct key, so its preparation never
    // overwrites the first checkout's receipt nor clears its reuse claim
    // (PX-0109).
    const siblingRoot = registeredMkdtemp('px-gate-sibling-');
    const sibling = path.join(siblingRoot, `a${'a'.repeat(31)}x${'b'.repeat(213)}`);
    fs.mkdirSync(sibling);
    try {
      recordGateResult('task-one', { area: 'all', command: 'sibling-gate', exitCode: 0 }, { configuration, rootDir: sibling });
      recordDeclaredGatePreparationReuse('task-one', { reusedCommands: ['sibling-gate'], source: 'recorded' }, { configuration, rootDir: sibling });
      clearDeclaredGatePreparationReuse('task-one', { configuration, rootDir: sibling });
      const firstReceipt = JSON.parse(fs.readFileSync(evidenceFor(checkout, configuration, 'task-one', GATE_RESULT_FILE_NAME), 'utf8'));
      assert.equal(firstReceipt.command, 'gate', 'the sibling never overwrites the first checkout\'s receipt');
      const firstReuse = JSON.parse(fs.readFileSync(evidenceFor(checkout, configuration, 'task-one', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
      assert.deepEqual(firstReuse.reusedCommands, ['gate'], 'the sibling never clears the first checkout\'s reuse claim');
    } finally {
      fs.rmSync(siblingRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('removing the first linked worktree keeps declared-gate evidence readable (PX-0109 F116)', t => {
  // F116: the evidence key is the canonical mission repository key over the
  // stable history root — Git's first worktree-list entry, the bare repository
  // root in a supported checkout — like the retained mission history. A bare
  // repository with two linked worktrees writes its receipt and reuse claim
  // from beta/project while alpha/project is the first non-bare worktree;
  // after alpha/project is removed, the unchanged beta/project still reads
  // both artifacts and its clear removes the original record — a path hash of
  // the primary checkout rotated the key and lost both writes.
  const home = registeredMkdtemp('px-gate-home-');
  const base = registeredMkdtemp('px-gate-repo-');
  const configuration = evidenceConfiguration(home);
  const bare = path.join(base, 'repo.git');
  const alpha = path.join(base, 'alpha', 'project');
  const beta = path.join(base, 'beta', 'project');
  // The simulated topology: Git lists the bare root first, then the linked
  // worktrees in registration order; removing alpha/project drops its entry.
  let alphaRegistered = true;
  const porcelain = () => [
    `worktree ${bare}`, 'bare', '',
    ...(alphaRegistered ? [`worktree ${alpha}`, 'HEAD a1a1a1a', 'branch refs/heads/alpha', ''] : []),
    `worktree ${beta}`, 'HEAD b1b1b1b', 'branch refs/heads/beta', '',
  ].join('\n');
  const gitMock = t.mock.method(childProcess, 'spawnSync', (_command: string, args: string[]) =>
    args.includes('worktree') ? { status: 0, stdout: porcelain(), stderr: '' } : { status: 1, stdout: '', stderr: '' });
  syncBuiltinESMExports();
  t.after(() => { gitMock.mock.restore(); syncBuiltinESMExports(); });
  try {
    const receipt = recordGateResult('task-one', { area: 'all', command: 'beta-gate', exitCode: 0 },
      { configuration, rootDir: beta });
    assert.ok(receipt, 'the receipt is written from the linked worktree');
    const reuse = recordDeclaredGatePreparationReuse('task-one', { reusedCommands: ['beta-gate'], source: 'recorded' },
      { configuration, rootDir: beta });
    assert.ok(reuse, 'the reuse claim is written from the linked worktree');
    // alpha/project is the first non-bare worktree; its removal must not
    // rotate the key the receipts were written under.
    alphaRegistered = false;
    const written = JSON.parse(fs.readFileSync(evidenceFor(beta, configuration, 'task-one', GATE_RESULT_FILE_NAME), 'utf8'));
    assert.equal(written.command, 'beta-gate', 'the receipt survives removal of the first non-bare worktree');
    const reuseWritten = JSON.parse(fs.readFileSync(evidenceFor(beta, configuration, 'task-one', GATE_PREPARATION_REUSE_FILE_NAME), 'utf8'));
    assert.deepEqual(reuseWritten.reusedCommands, ['beta-gate'], 'the reuse claim survives the same removal');
    clearDeclaredGatePreparationReuse('task-one', { configuration, rootDir: beta });
    assert.equal(fs.existsSync(evidenceFor(beta, configuration, 'task-one', GATE_PREPARATION_REUSE_FILE_NAME)), false,
      'the clear from beta removes the original record');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
  }
});

function observations() {
  const entries: OperationalHistoryEntry[] = [];
  const history = { append: async (entry: OperationalHistoryEntry) => { entries.push(entry); } } as OperationalHistoryRepository;
  const port = createVerificationObservation(history, () => ({ repositoryId: 'repo', missionId: 'px-1', revision: 'revision' }));
  return { port, values: () => entries.map(entry => JSON.parse(entry.eventData) as VerificationMeasurement) };
}

test('attempt starts precede execution and repeated terminals retain identity and missing CPU (px-0025)', async () => {
  const { port, values } = observations();
  configureVerificationObservation(port);
  try {
    let executions = 0;
    // EX_TEMPFAIL supplies infrastructure identity; diagnostic text alone does not.
    for (const status of [75, 1, 0]) {
      await runPhaseGates('handoff', { slug: 'px-1', checkoutPath: registeredMkdtemp('px-gate-checkout-'),
        gates: [{ key: 'check', command: 'check', order: 0 }], log: () => {}, error: () => {},
        commandRunner: () => {
          assert.equal(values().at(-1)?.result, 'running');
          assert.ok(values().at(-1)?.startedAt);
          executions++;
          return { status, stdout: '', stderr: status ? 'connection refused' : '' };
        } });
    }
    assert.equal(executions, 3);
    const terminals = values().filter(value => value.finishedAt);
    assert.equal(terminals.length, 3);
    assert.equal(new Set(terminals.map(value => value.id)).size, 3);
    assert.deepEqual(terminals.map(value => value.result), ['failed', 'failed', 'passed']);
    assert.equal(terminals[0].failureReason?.code, 'infrastructure');
    assert.equal(terminals[1].failureReason?.code, 'gate-failed');
    assert.deepEqual(terminals.map(value => value.cpu), [null, null, null]);
    assert.equal(terminals[0].repositoryId, 'repo');
    assert.equal(terminals[0].missionId, 'px-1');
    assert.equal(terminals[0].phase, 'handoff');
    assert.equal(terminals[0].revision, 'revision');
    assert.equal(terminals[0].operationId, null);
    assert.equal(terminals[2].failureReason, null);
    assert.equal(terminals[2].profile, null);
  } finally { configureVerificationObservation(null); }
});

test('zero CPU, proof reuse and incomplete starts remain distinct (px-0025)', async () => {
  const { port, values } = observations();
  const input = { root: '.', mission: 'px-1', batchId: 'batch', gate: 'gate', command: 'check', phase: 'review', after: [] };
  const incomplete = await port.begin(input);
  await incomplete!.started();
  const measured = await port.begin(input);
  await measured!.started();
  await measured!.complete({ result: 'passed', failureReason: null, exitCode: 0, wallMs: 0,
    cpu: { userUs: 0, systemUs: 0, provenance: 'bash-time-waited-tree', boundary: 'tree', parent: null } });
  const reused = await port.begin(input);
  await reused!.complete({ result: 'reused', failureReason: null, exitCode: 0, wallMs: null, cpu: null });
  assert.equal(values()[1].finishedAt, null);
  assert.equal(values()[1].cpu, null);
  assert.equal(values().find(value => value.cpu !== null)?.cpu?.userUs, 0);
  assert.equal(values().at(-1)?.startedAt, null);
  assert.equal(values().at(-1)?.result, 'reused');
});

test('fresh gate observations retain workflow generation and source joins (TASK-2835)', async () => {
  const entries: OperationalHistoryEntry[] = [];
  const history = { append: async (entry: OperationalHistoryEntry) => { entries.push(entry); } } as OperationalHistoryRepository;
  const operation = { id: 'operation-1', generation: 4, sourceId: 'run-7' };
  const port = createVerificationObservation(history,
    () => ({ repositoryId: 'repo', missionId: 'px-1', revision: 'revision' }), undefined,
    () => operation as never);
  const observation = await port.begin({ root: '.', mission: 'px-1', batchId: 'batch-2', gate: 'check', command: 'check',
    phase: 'pre-review', after: [], plan: ['check'] });
  await observation!.started();
  await observation!.complete({ result: 'passed', failureReason: null, exitCode: 0, wallMs: 1, cpu: null });
  const value = JSON.parse(entries.at(-1)!.eventData) as VerificationMeasurement & {
    operationGeneration?: number; sourceId?: string;
  };
  assert.equal(value.operationId, 'operation-1');
  assert.equal(value.operationGeneration, 4);
  assert.equal(value.sourceId, 'run-7');
});

test('direct verification and workflow reruns keep distinct causal predecessors (PX-0068.02)', async () => {
  const entries: OperationalHistoryEntry[] = [];
  const history: OperationalHistoryRepository = {
    append: async entry => { entries.push(entry); },
    findByType: async type => entries.filter(entry => entry.eventType === type),
    findAll: async () => entries,
    clear: async () => { entries.length = 0; },
  };
  const run = async (direct: boolean, result: 'failed' | 'passed') => {
    const port = createVerificationObservation(history, () => ({ repositoryId: 'repo', missionId: 'px-1', revision: 'revision' }),
      undefined, () => direct ? null : { id: 'operation-1', generation: 1, sourceId: 'operation-1:1' });
    const observation = await port.begin({ root: '.', mission: 'px-1', batchId: direct ? 'direct' : 'workflow',
      gate: 'verification', command: 'check', phase: 'verification', after: [] });
    await observation!.started();
    await observation!.complete({ result, failureReason: null, exitCode: result === 'passed' ? 0 : 1, wallMs: 1, cpu: null });
    return (JSON.parse(entries.at(-1)!.eventData) as VerificationMeasurement).dependencies;
  };
  await run(true, 'failed');
  assert.deepEqual(await run(false, 'passed'), [], 'the workflow gate has no direct verification predecessor');
  await run(false, 'failed');
  const directFailure = (JSON.parse(entries[0].eventData) as VerificationMeasurement).id;
  assert.deepEqual(await run(true, 'passed'), [directFailure], 'a direct verification rerun links to the direct failure');
});

test('admitted direct verification records its phase and reviewer readiness retains its mission (PX-0068.02)', async () => {
  const entries: OperationalHistoryEntry[] = [];
  const history = { append: async (entry: OperationalHistoryEntry) => { entries.push(entry); } } as OperationalHistoryRepository;
  // The identity echoes the mission the caller names, so an unscoped caller is visible as a null mission.
  configureVerificationObservation(createVerificationObservation(history,
    (_root, mission) => ({ repositoryId: 'repo', missionId: mission || null, revision: 'revision' }), undefined, () => null));
  const values = () => entries.map(entry => JSON.parse(entry.eventData) as VerificationMeasurement);
  try {
    await runPhaseGates('handoff', { slug: '', observationPhase: 'verification', checkoutPath: registeredMkdtemp('px-gate-checkout-'),
      gates: [{ key: 'verification', command: 'check', order: 0 }], log: () => {}, error: () => {},
      commandRunner: () => ({ status: 0, stdout: '', stderr: '' }) });
    assert.deepEqual(values().map(value => value.phase), ['verification', 'verification', 'verification']);
    assert.deepEqual(values().map(value => value.result), ['running', 'running', 'passed']);
    await verifyReview('px-1', false, { log: () => {}, error: () => {}, exit: () => {}, resolveWorktreeFn: () => null,
      findMissionDirFn: () => '/tmp/mission', getCurrentBranchFn: () => 'mission/px-1', findMissionAreaFn: () => 'docs',
      getPrStatusFn: () => ({ raw: '', title: undefined, merged: false, url: undefined, createdAt: null, exists: true as const, state: 'open', number: 1 }),
      resolveTaskFileFn: () => ({ matches: [], ok: false as const, reason: 'missing' as const }),
      runVerificationGate: () => ({ status: 0 }), runFn: () => ({ signal: null, stdout: '', stderr: '', status: 0 }),
      getAcceptanceCriteriaFn: () => [], formatMatrixSummaryFn: () => [], readReviewStateFn: () => null, cwdFn: () => '/tmp/visualBoard',
      buildAutonomousReviewMatrixFn: () => ({ step: 'review', agents: [], configPath: '', configPresent: false, launchers: {} }) });
    const reviewer = values().findLast(value => value.gate === 'reviewer-verification');
    assert.ok(reviewer, 'the reviewer readiness gate is observed');
    assert.equal(reviewer.phase, 'review');
    assert.equal(reviewer.missionId, 'px-1', 'the reviewer gate carries the reviewed mission');
  } finally { configureVerificationObservation(null); }
});

test('durable gate history links configured predecessors and failed cross-batch reruns after restart (TASK-2835)', async () => {
  const entries: OperationalHistoryEntry[] = [];
  const history = {
    append: async (entry: OperationalHistoryEntry) => { entries.push(entry); },
    findByType: async () => entries,
    findAll: async () => entries,
    clear: async () => { entries.length = 0; },
  } as OperationalHistoryRepository;
  const identity = () => ({ repositoryId: 'repo', missionId: 'px-1', revision: 'revision' });
  const operation = () => ({ id: 'operation-1', generation: 2, sourceId: 'run-2' });
  const first = createVerificationObservation(history, identity, undefined, operation);
  const failed = await first.begin({ root: '.', mission: 'px-1', batchId: 'batch-1', gate: 'compile', command: 'compile', phase: 'pre-review', after: [] });
  await failed!.started();
  await failed!.complete({ result: 'failed', failureReason: { version: 1, code: 'gate-failed' }, exitCode: 1, wallMs: 1, cpu: null });
  const failedId = (JSON.parse(entries.at(-1)!.eventData) as VerificationMeasurement).id;

  // A new port instance models process restart; only retained history carries the dependency.
  const resumed = createVerificationObservation(history, identity, undefined, operation);
  const rerun = await resumed.begin({ root: '.', mission: 'px-1', batchId: 'batch-2', gate: 'compile', command: 'compile', phase: 'pre-review', after: [] });
  await rerun!.started();
  await rerun!.complete({ result: 'passed', failureReason: null, exitCode: 0, wallMs: 1, cpu: null });
  const rerunValue = JSON.parse(entries.at(-1)!.eventData) as VerificationMeasurement;
  assert.deepEqual(rerunValue.dependencies, [failedId]);

  const packageGate = await resumed.begin({ root: '.', mission: 'px-1', batchId: 'batch-2', gate: 'package', command: 'package', phase: 'pre-review', after: ['compile'] });
  const packageValue = JSON.parse(entries.at(-1)!.eventData) as VerificationMeasurement;
  assert.deepEqual(packageValue.dependencies, [rerunValue.id]);
  await packageGate!.complete({ result: 'reused', failureReason: null, exitCode: 0, wallMs: null, cpu: null });
});

function admissionRefusingAfterAttempts(): GateAdmissionPort {
  return {
    assertIndependent: () => {},
    run: async (_root, action) => action({ signal: new AbortController().signal, environment: {}, bindProcessGroup: () => {} }),
    runOnResource: async () => { throw new Error('Verification admission closed for verification:px-r13 after 3 attempts'); },
  };
}

test('affirmative launch provenance distinguishes a process result from a pre-launch admission refusal (PX-0109)', async () => {
  // A process result carries affirmative launch provenance. A named-resource
  // admission that closes before invoke carries none, and the gate never
  // reaches the runner (PX-0109).
  const checkout = registeredMkdtemp('px-gate-checkout-');
  const ran: string[] = [];
  const passed = await runPhaseGates('handoff', { slug: '', checkoutPath: checkout,
    gates: [{ key: 'declared-0', command: 'true', order: 0 }], log: () => {}, error: () => {},
    commandRunner: async () => { ran.push('true'); return { status: 0, stdout: '', stderr: '' }; } });
  assert.equal(passed.outcomes?.[0]?.launched, true, 'a process result is an affirmative launch');

  const refused = await runPhaseGates('handoff', { slug: '', checkoutPath: checkout,
    gates: [{ key: 'declared-0', command: 'true', order: 0, resource: 'px-r13' }],
    resourceLimits: { 'px-r13': 1 }, admission: admissionRefusingAfterAttempts(),
    log: () => {}, error: () => {},
    commandRunner: async () => { ran.push('refused'); return { status: 0, stdout: '', stderr: '' }; } });
  assert.deepEqual(ran, ['true'], 'the refused gate never reached the runner');
  assert.notEqual(refused.outcomes?.[0]?.launched, true, 'a pre-launch admission refusal carries no launch provenance');
});

test('a failed spawn carries the runner no-launch evidence and is never attested as launched (PX-0109)', async () => {
  // Bash missing from the gate process PATH: runGateCommand resolves from the
  // child error handler with null status and null wallMs — the runner's own
  // no-launch evidence. Cancellation before launch returns the same shape.
  // Neither is an affirmative launch (PX-0109).
  const checkout = registeredMkdtemp('px-gate-checkout-');
  const failed = await runPhaseGates('handoff', { slug: '', checkoutPath: checkout,
    gates: [{ key: 'declared-0', command: 'true', order: 0 }], log: () => {}, error: () => {},
    commandRunner: (command, args, options) => runGateCommand(command, args, { ...options, env: { PATH: '' } }) });
  const outcome = failed.outcomes?.[0];
  assert.equal(outcome?.exitCode, null);
  assert.notEqual(outcome?.launched, true, 'a spawn that never created a child is not an affirmative launch');

  const controller = new AbortController();
  controller.abort();
  const cancelled = await runGateCommand('true', [], { cwd: checkout, env: process.env, stdio: 'pipe', signal: controller.signal });
  assert.equal(cancelled.wallMs, null, 'cancellation before launch carries the runner no-launch evidence');
  const classified = gateProcessOutcome({ key: 'declared-0', command: 'true' }, cancelled, controller.signal, Date.now());
  assert.notEqual(classified.launched, true, 'a cancellation before launch is not an affirmative launch');
});

test('an interrupted launched outcome cancels the phase without a failure gate (PX-0109)', async () => {
  // A production cancellation may race a normal child exit: the runner
  // settles a launched result with status 0 and interrupted true. The phase
  // records the cancellation (ok false, no failed gate) and the outcome keeps
  // its observed exit code for the receipt decision to withhold — never to
  // attest a pass (PX-0109).
  const checkout = registeredMkdtemp('px-gate-checkout-');
  const cancelled = await runPhaseGates('handoff', { slug: '', checkoutPath: checkout,
    gates: [{ key: 'declared-0', command: 'true', order: 0 }], log: () => {}, error: () => {},
    commandRunner: async () => ({ status: 0, stdout: '', stderr: '', interrupted: true, wallMs: 5 }) });
  assert.equal(cancelled.ok, false, 'an interrupted outcome self-cancels the phase');
  assert.equal(cancelled.failedGate, null, 'an interrupted outcome is a cancellation, not a failure');
  const outcome = cancelled.outcomes?.[0];
  assert.equal(outcome?.interrupted, true);
  assert.equal(outcome?.exitCode, 0);
  assert.equal(outcome?.launched, true, 'the child ran: wallMs carries the launch');
});

test('the admitted declared-gate transport excludes pre-launch admission refusals from launched commands (PX-0109)', async () => {
  // A named verification resource whose admission closes before invoke must
  // not contribute a synthetic launch: the receipt keeps the last real run's
  // record instead of a fabricated exit (PX-0109).
  const root = registeredMkdtemp('px-gate-transit-');
  fs.writeFileSync(path.join(root, 'workflow.config.json'),
    JSON.stringify({ adapters: { gates: { resources: { 'px-r13': 1 }, verificationResource: 'px-r13' } } }));
  configureGateAdmission(admissionRefusingAfterAttempts());
  try {
    const ports = createReviewPreparationPorts();
    const result = await ports.declaredGateExecution.run(['true'], root, () => {});
    assert.equal(result.ok, false);
    assert.deepEqual(result.launchedCommands ?? [], [], 'a command refused before launch never reaches the receipt');
  } finally {
    configureGateAdmission(null);
  }
});
