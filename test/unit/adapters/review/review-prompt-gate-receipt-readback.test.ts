// Boundary: this suite owns one contract — how the review prompt's
// completed-controls block reads a recorded gate-result receipt back into
// declared-gate claims (PX-0109): affirmative receipt provenance, recorded-run
// historical framing, and candidate-bound reuse reporting. Split out of
// review-prompt-evidence-contract.test.ts, which owns the broader task-2483
// controls rendering and sits at its size cap.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { mock, beforeEach, afterEach } from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { buildCompletedControlsBlock, buildCompactReviewPrompt, COMPLETED_CONTROLS_MAX_LINES, COMPLETED_CONTROLS_MAX_CHARS } from '../../../../src/adapters/review/review-prompts.js';
import { declaredGateEvidenceFile, declaredGateEvidenceKey, GATE_RESULT_FILE_NAME, GATE_PREPARATION_REUSE_FILE_NAME } from '../../../../src/adapters/verification/gate-result-record.js';
import { missionBranchName } from '../../../../src/adapters/filesystem/mission-utils.js';
import { DEFAULT_CONFIGURATION, type ParallixConfiguration } from '../../../../src/application/ports/configuration.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';
import { createReviewLoopPorts } from '../../../../src/adapters/review/review-loop.js';
import { missionExecutionContext } from '../../../fixtures/mission-execution-context.js';
import { fixtureMission, inMemoryTransitionStore } from '../../../fixtures/mission-builders.js';

type Fixture = { repoRoot: string; missionPath: string; configuration: ParallixConfiguration };
// The mocked candidate HEAD the reuse fixtures pin (PX-0109 F96): the current
// claim exercises a pinned candidate; a moved checkout turns it historical.
const CANDIDATE_HEAD = 'c0ffee0109f96099990109c0ffee0109f9609999';
const MOVED_HEAD = 'f9609999c0ffee01090109c0ffee0109f9609999';
let observedHead: string | null = CANDIDATE_HEAD;
let headMock: { mock: { restore(): void } };

beforeEach(() => {
  observedHead = CANDIDATE_HEAD;
  headMock = mock.method(childProcess, 'spawnSync', (_command: string, args: string[]) =>
    args.includes('rev-parse') && observedHead !== null ? { status: 0, stdout: `${observedHead}\n`, stderr: '' } : { status: 1, stdout: '', stderr: '' });
  syncBuiltinESMExports();
});
afterEach(() => { headMock.mock.restore(); syncBuiltinESMExports(); });

function makeFixture(options: { gateResult?: unknown; preparationReuse?: Readonly<Record<string, unknown>> | ((candidateHead: string) => unknown); missionBody?: string; gates?: unknown } = {}): Fixture {
  const repoRoot = registeredMkdtemp('px-gate-readback-');
  const home = registeredMkdtemp('px-gate-readback-home-');
  const configuration = { ...DEFAULT_CONFIGURATION, storage: { ...DEFAULT_CONFIGURATION.storage, parallixHome: home } };
  const missionDir = path.join(repoRoot, 'missions', 'px-0109.13');
  fs.mkdirSync(missionDir, { recursive: true });
  const missionPath = path.join(missionDir, 'MISSION.md');
  fs.writeFileSync(missionPath, options.missionBody ?? '# Mission\n');
  if (options.gates !== undefined) {
    fs.writeFileSync(path.join(repoRoot, 'workflow.config.json'), JSON.stringify({ adapters: { gates: options.gates } }));
  }
  if (options.gateResult !== undefined) {
    const evidenceKey = declaredGateEvidenceKey(repoRoot);
    const evidenceFile = declaredGateEvidenceFile(evidenceKey, 'px-0109.13', GATE_RESULT_FILE_NAME, { configuration });
    fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
    fs.writeFileSync(evidenceFile, JSON.stringify(options.gateResult));
  }
  if (options.preparationReuse !== undefined) {
    const reuse = typeof options.preparationReuse === 'function' ? options.preparationReuse(CANDIDATE_HEAD) : options.preparationReuse;
    const evidenceKey = declaredGateEvidenceKey(repoRoot);
    const evidenceFile = declaredGateEvidenceFile(evidenceKey, 'px-0109.13', GATE_PREPARATION_REUSE_FILE_NAME, { configuration });
    fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
    fs.writeFileSync(evidenceFile, JSON.stringify(reuse));
  }
  return { repoRoot, missionPath, configuration };
}

function nonBlankLines(block: string): string[] {
  return block.split('\n').filter(l => l.trim().length > 0);
}

function assertWithinBudget(block: string): void {
  assert.ok(nonBlankLines(block).length <= COMPLETED_CONTROLS_MAX_LINES,
    `block exceeded ${COMPLETED_CONTROLS_MAX_LINES} non-blank lines: ${nonBlankLines(block).length}`);
  assert.ok(block.length <= COMPLETED_CONTROLS_MAX_CHARS,
    `block exceeded ${COMPLETED_CONTROLS_MAX_CHARS} characters: ${block.length}`);
}

const PASSING_RECORD = {
  area: 'all',
  command: './scripts/verify-local.sh all',
  exitCode: 0,
  status: 'passed',
  recordedAt: '2026-09-11T08:15:00.000Z',
};

const MISSION_WITH_GATES = [
  '# Mission: example',
  '',
  '## Gates',
  '- [ ] ./scripts/verify-local.sh all',
  '- [x] `npm run typecheck`',
  '',
  '## Stop Rules',
  '- none',
  '',
].join('\n');

test('a mixed batch readback separates executed gates from proof-reused declarations (PX-0109)', () => {
  // The receipt names the command that actually executed; the declared gate
  // settled from a reusable proof renders as verified by proof in the dated,
  // preparation-scoped receipt line, never as executed by this preparation
  // and never as an unqualified document restatement (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'npm run typecheck', reusedCommands: ['./scripts/verify-local.sh all'] },
    missionBody: MISSION_WITH_GATES,
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Mission `## Gates` executed per the recorded gate result: `npm run typecheck`\./);
    assert.ok(block.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed: `./scripts/verify-local.sh all` (recordedAt 2026-09-11T08:15:00.000Z).'),
      'the reuse claim renders once, dated and scoped to the recorded preparation');
    assert.doesNotMatch(block, /Mission `## Gates` verified by reusable proof/, 'the document projection never restates the reuse unqualified');
    assert.doesNotMatch(block, /executed per the recorded gate result[^\n]*`\.\/scripts\/verify-local\.sh all`/);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a later candidate never inherits the receipt reuse as a current claim (PX-0109)', () => {
  // F100: the mixed receipt (A reused, B executed) outlives its preparation
  // while the same short Gates checklist stays in the document. The later
  // candidate's controls never restate A as an unqualified verification claim;
  // the only reuse claim is the receipt's dated, preparation-scoped line.
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'B-gate', exitCode: 0, status: 'passed', executedCommands: ['B-gate'], reusedCommands: ['A-gate'] },
    missionBody: '# Mission\n\n## Gates\n- [ ] A-gate\n- [x] B-gate\n',
  });
  try {
    // The candidate advanced to R2 without another declared-gate run.
    observedHead = MOVED_HEAD;
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Verification gate `B-gate`: status passed/);
    assert.ok(block.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed: `A-gate` (recordedAt 2026-09-11T08:15:00.000Z).'),
      'the only reuse claim stays dated and scoped to the recorded preparation');
    assert.doesNotMatch(block, /Mission `## Gates` verified by reusable proof/, 'the document projection never restates the reuse unqualified');
    assert.match(block, /Mission `## Gates` executed per the recorded gate result: `B-gate`\./);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('an all-reused preparation never claims its declared gates executed (PX-0109)', () => {
  // Everything settled from reusable proof: no machine receipt exists, so the
  // declared gates are reported as declared without a recorded execution and
  // the block never claims they ran (ADR 0048).
  const { repoRoot, missionPath, configuration } = makeFixture({ missionBody: MISSION_WITH_GATES });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /No verification gate result is recorded/);
    assert.match(block, /Mission `## Gates` declared for review-preparation without a recorded execution/);
    assert.doesNotMatch(block, /Mission `## Gates` executed by/);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a stale document declaration is never attributed to an unrelated receipt (PX-0109)', () => {
  // The recorded execution attests only the command it recorded. The legacy
  // MISSION.md still lists a second gate: the declaration is reported as not
  // attested, never claimed as executed by this preparation (affirmative
  // receipt provenance, ADR 0048).
  const { repoRoot, missionPath, configuration } = makeFixture({ gateResult: PASSING_RECORD, missionBody: MISSION_WITH_GATES });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Verification gate `\.\/scripts\/verify-local\.sh all`: status passed/);
    assert.match(block, /Mission `## Gates` executed per the recorded gate result: `\.\/scripts\/verify-local\.sh all`\./);
    assert.doesNotMatch(block, /executed per the recorded gate result[^\n]*npm run typecheck/);
    assert.match(block, /Mission `## Gates` declared but not attested by the recorded execution: `npm run typecheck`\./);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a compound gate attests as a whole and a stale declaration never inherits it (PX-0109)', () => {
  // The receipt carries the exact launched declarations. A compound command
  // contains " && ", and a legacy display string is never split on it: the
  // stale `true` declaration inherits nothing from the `false && true` gate.
  const missionBody = ['# Mission: example', '', '## Gates', '- [ ] `false && true`', '- [ ] `true`', '', '## Stop Rules', '- none', ''].join('\n');
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { area: 'all', command: 'false && true', exitCode: 1, status: 'failed', recordedAt: '2026-12-12T09:00:00.000Z', executedCommands: ['false && true'] },
    missionBody,
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Mission `## Gates` executed per the recorded gate result: `false && true`\./);
    assert.match(block, /Mission `## Gates` declared but not attested by the recorded execution: `true`\./);
    // A legacy receipt without structured provenance attests only as a whole.
    fs.writeFileSync(declaredGateEvidenceFile(declaredGateEvidenceKey(repoRoot), 'px-0109.13', GATE_RESULT_FILE_NAME, { configuration }),
      JSON.stringify({ area: 'all', command: 'false && true', exitCode: 1, status: 'failed', recordedAt: '2026-12-12T09:00:00.000Z' }));
    const legacy = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(legacy, /Mission `## Gates` executed per the recorded gate result: `false && true`\./);
    assert.match(legacy, /Mission `## Gates` declared but not attested by the recorded execution: `true`\./);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a duplicate declaration that launched and proof-reused keeps its executed claim (PX-0109)', () => {
  // A legacy Gates section can list the same command twice: the receipt
  // attests the launch and the reuse as separate occurrences. The block
  // reports the executed declaration once instead of dropping both claims.
  const missionBody = ['# Mission: example', '', '## Gates', '- [ ] `npm run typecheck`', '- [ ] `npm run typecheck`', '', '## Stop Rules', '- none', ''].join('\n');
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'npm run typecheck', executedCommands: ['npm run typecheck'], reusedCommands: ['npm run typecheck'] },
    missionBody,
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Mission `## Gates` executed per the recorded gate result: `npm run typecheck`\./);
    assert.doesNotMatch(block, /without a recorded execution/);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a repeat preparation reads the old receipt as recorded history, not a current execution (PX-0109)', () => {
  // The all-reused repeat preparation leaves the old receipt in place and
  // persists its own reuse artifact. The executed claim is grounded in the
  // recorded result — whose status line carries the recordedAt — and never
  // attributes the execution to the current preparation; the current
  // preparation's proof reuse appears beside the unchanged historical
  // execution instead of rendering an identical block (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, executedCommands: ['./scripts/verify-local.sh all'] },
    preparationReuse: head => ({ reusedCommands: ['./scripts/verify-local.sh all'], recordedAt: '2026-12-12T10:00:00.000Z', candidateRevision: head }),
    missionBody: MISSION_WITH_GATES,
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Verification gate `\.\/scripts\/verify-local\.sh all`: status passed, exitCode 0, recordedAt 2026-09-11T08:15:00\.000Z\./);
    assert.match(block, /Mission `## Gates` executed per the recorded gate result: `\.\/scripts\/verify-local\.sh all`\./);
    assert.match(block, /Mission `## Gates` verified by reusable proof in the latest preparation, not re-executed: `\.\/scripts\/verify-local\.sh all`\./);
    assert.doesNotMatch(block, /Mission `## Gates` executed by review-preparation:/);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a preparation-reuse record claims only declarations it attests (PX-0109)', () => {
  // The reuse record carries affirmative provenance like the receipt: a
  // declaration changed since the preparation is never claimed as reused,
  // and without a visible declaration the record claims nothing (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, executedCommands: ['./scripts/verify-local.sh all'] },
    preparationReuse: head => ({ reusedCommands: ['./scripts/verify-local.sh all', 'npm run removed-gate'], candidateRevision: head }),
    missionBody: MISSION_WITH_GATES,
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /verified by reusable proof in the latest preparation, not re-executed: `\.\/scripts\/verify-local\.sh all`\./);
    assert.doesNotMatch(block, /npm run removed-gate/, 'a stale reuse claim is never projected onto a changed declaration');
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a full database-only declaration list stays within the controls budget (PX-0109)', () => {
  // The domain accepts sixteen distinct gates of up to 512 characters: the
  // reuse line's aggregate display is bounded, so even a full proof-reused
  // database declaration list keeps the block inside its hard budget and
  // reports the remainder by count instead of overflowing (PX-0109).
  const gates = Array.from({ length: 16 }, (_, index) =>
    `./scripts/verify-local.sh gate-${String(index).padStart(2, '0')} ${'x'.repeat(478)}`);
  const { repoRoot, missionPath, configuration } = makeFixture({
    preparationReuse: head => ({ reusedCommands: gates, recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.ok(block.length <= COMPLETED_CONTROLS_MAX_CHARS,
      `block exceeded ${COMPLETED_CONTROLS_MAX_CHARS} characters: ${block.length}`);
    assert.ok(nonBlankLines(block).length <= COMPLETED_CONTROLS_MAX_LINES,
      `block exceeded ${COMPLETED_CONTROLS_MAX_LINES} lines`);
    assert.match(block, /and \d+ more\./, 'the omitted declarations are reported by count');
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the combined readback with receipt, reuse and configured gates stays within the hard budget (PX-0109)', () => {
  // A DB-only mission with a dated execution receipt, sixteen proof-reused
  // declarations at the per-command display cap, and one configured preHandoff
  // and preReview gate: every line fits on its own, but the joined block may
  // not exceed the hard budget. The lowest-retention lines yield; the receipt,
  // the reuse claim and the checkpoint evidence line never do (PX-0109).
  const longCommand = `./scripts/verify-local.sh ${'x'.repeat(478)}`;
  const gates = Array.from({ length: 16 }, (_, index) =>
    `./scripts/verify-local.sh gate-${String(index).padStart(2, '0')} ${'x'.repeat(478)}`);
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { area: 'all', command: longCommand, exitCode: 0, status: 'passed', recordedAt: '2026-12-12T10:00:00.000Z' },
    preparationReuse: head => ({ reusedCommands: gates, recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
    gates: {
      preHandoff: [{ key: 'handoff-check', command: longCommand, order: 1 }],
      preReview: [{ key: 'review-check', command: longCommand, order: 1 }],
    },
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.ok(block.length <= COMPLETED_CONTROLS_MAX_CHARS,
      `combined block exceeded ${COMPLETED_CONTROLS_MAX_CHARS} characters: ${block.length}`);
    assert.ok(nonBlankLines(block).length <= COMPLETED_CONTROLS_MAX_LINES,
      `combined block exceeded ${COMPLETED_CONTROLS_MAX_LINES} lines`);
    assert.match(block, /reusable proof in the latest preparation/, 'the reuse claim survives the bound');
    assert.match(block, /Verification gate/, 'the execution receipt line is never omitted');
    assert.match(block, /ReviewPreparation checked every recorded checkpoint/, 'the checkpoint evidence line is never omitted');
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a mission with no visible declaration is never reported as having no mission gate (PX-0109)', () => {
  // The projection only sees the mission document, the receipt and the
  // repository config: with none of them present it must not claim that no
  // mission gate is declared — a DB-only declaration is invisible here but
  // real in status (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture();
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.equal(nonBlankLines(block).length, 1);
    assert.match(block, /No verification gate result is recorded/);
    assert.doesNotMatch(block, /no repository or mission gate is declared/);
    assert.match(block, /report the missing evidence and do not execute verification yourself/);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a database-only gate reuse is reported beside the historical receipt (PX-0109)', () => {
  // The mission records its gate in the database contract with no `## Gates`
  // section: the reuse artifact carries the authoritative provenance, so the
  // database-only reuse is reported from the machine record beside the
  // unchanged historical receipt instead of rendering an identical block
  // (PX-0109).
  const gate = './scripts/verify-local.sh static-analysis';
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, executedCommands: [gate] },
    preparationReuse: head => ({ reusedCommands: [gate], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Verification gate `\.\/scripts\/verify-local\.sh static-analysis`: status passed, exitCode 0/);
    assert.match(block, /Mission recorded gates verified by reusable proof in the latest preparation, not re-executed: `\.\/scripts\/verify-local\.sh static-analysis`\./);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a database-only reuse without a receipt is not suppressed as no-evidence (PX-0109)', () => {
  // With no prior receipt and no document declaration, the reuse artifact is
  // still read: the block reports the database-only reuse instead of
  // short-circuiting to the no-evidence line (PX-0109).
  const gate = './scripts/verify-local.sh static-analysis';
  const { repoRoot, missionPath, configuration } = makeFixture({
    preparationReuse: head => ({ reusedCommands: [gate], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.notEqual(nonBlankLines(block).length, 1, 'the reuse artifact keeps the block out of the no-evidence line');
    assert.match(block, /Mission recorded gates verified by reusable proof in the latest preparation, not re-executed: `\.\/scripts\/verify-local\.sh static-analysis`\./);
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('an explicit missionPath override never rekeys the evidence readers (PX-0109)', () => {
  // The document override is read for declarations only: the receipt and the
  // latest reuse are keyed by the mission identity and the repository, so an
  // override directory named for a different mission can neither hide the
  // observed record nor surface another mission's (PX-0109).
  const gate = './scripts/verify-local.sh all';
  const { repoRoot, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, executedCommands: [gate] },
    preparationReuse: head => ({ reusedCommands: [gate], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    // An override document in a directory named for a different mission.
    const overrideDir = path.join(repoRoot, 'contracts');
    fs.mkdirSync(overrideDir, { recursive: true });
    const overrideMissionPath = path.join(overrideDir, 'MISSION.md');
    fs.writeFileSync(overrideMissionPath, '# Contracts mission\n');
    // A receipt keyed by the override directory's name belongs to no reader.
    const otherKey = declaredGateEvidenceFile('contracts', 'px-0109.13', GATE_RESULT_FILE_NAME, { configuration });
    fs.mkdirSync(path.dirname(otherKey), { recursive: true });
    fs.writeFileSync(otherKey, JSON.stringify({ ...PASSING_RECORD, command: 'contracts-gate', exitCode: 1 }));
    const block = buildCompletedControlsBlock(overrideMissionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Verification gate `\.\/scripts\/verify-local\.sh all`: status passed/,
      'the mission identity still reads its own receipt through the override');
    assert.match(block, /Mission recorded gates verified by reusable proof in the latest preparation/,
      'the mission identity still reads its own reuse claim through the override');
    assert.doesNotMatch(block, /contracts-gate/, 'the override directory name never keys the readers');
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a same-HEAD database gate edit reconciles the live declaration against the observed reuse (PX-0109 F112)', () => {
  // A `px gate add`/`px gate remove` pair edits the stored declaration without
  // re-preparing, so the latest preparation's recorded-source reuse artifact can
  // disagree with the live contract in both directions (PX-0109 F112). The
  // readback compares them: gates still declared keep the verified-by-proof
  // claim, observed gates the declaration dropped render as historical, and
  // declared gates the preparation never observed are named without an
  // observation. The historical receipt stays and the controls block stays bounded.
  const gateA = './scripts/verify-local.sh gate-a';
  const gateB = './scripts/verify-local.sh gate-b';
  // Remove-only edit: the preparation reused [A, B], then px gate remove dropped B.
  const removedFixture = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gateA, executedCommands: [gateA] },
    preparationReuse: head => ({ reusedCommands: [gateA, gateB], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    const block = buildCompletedControlsBlock(removedFixture.missionPath, 'px-0109.13', removedFixture.repoRoot, removedFixture.configuration, [gateA]);
    assert.match(block, /Mission recorded gates verified by reusable proof in the latest preparation, not re-executed: `\.\/scripts\/verify-local\.sh gate-a`/,
      'a still-declared gate keeps the verified-by-proof claim (PX-0109 F112)');
    assert.match(block, /Mission recorded gates observed in the latest preparation are historical; no longer in the current declaration: `\.\/scripts\/verify-local\.sh gate-b`/,
      'a removed gate renders as historical, not as a missing current observation (PX-0109 F112)');
    assert.doesNotMatch(block, /the current declaration has no observation/,
      'a removed gate is never framed as the current declaration lacking an observation (PX-0109 F112)');
    assert.match(block, /Verification gate `\.\/scripts\/verify-local\.sh gate-a`: status passed/,
      'the historical receipt is preserved unchanged (PX-0109 F112)');
    assertWithinBudget(block);
    // The assembled reviewer prompt threads the live contract through.
    const removedPrompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot: removedFixture.repoRoot, missionPath: removedFixture.missionPath, configuration: removedFixture.configuration, recordedGates: [gateA],
    });
    assert.match(removedPrompt, /are historical; no longer in the current declaration: `\.\/scripts\/verify-local\.sh gate-b`/,
      'the assembled prompt reports a removed gate as historical (PX-0109 F112)');
    assert.doesNotMatch(removedPrompt, /the current declaration has no observation/,
      'the assembled prompt never frames a removed gate as the current declaration lacking an observation (PX-0109 F112)');
  } finally {
    fs.rmSync(removedFixture.repoRoot, { recursive: true, force: true }); fs.rmSync(removedFixture.configuration.storage.parallixHome!, { recursive: true, force: true });
  }
  // Append-only edit: the preparation reused [A], then px gate add declared B.
  const appendedFixture = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gateA, executedCommands: [gateA] },
    preparationReuse: head => ({ reusedCommands: [gateA], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    const block = buildCompletedControlsBlock(appendedFixture.missionPath, 'px-0109.13', appendedFixture.repoRoot, appendedFixture.configuration, [gateA, gateB]);
    assert.match(block, /Mission recorded gates verified by reusable proof in the latest preparation, not re-executed: `\.\/scripts\/verify-local\.sh gate-a`/,
      'the observed gate keeps the verified-by-proof claim (PX-0109 F112)');
    assert.match(block, /Mission recorded gates declared without an observation in the preparation: `\.\/scripts\/verify-local\.sh gate-b`/,
      'a newly declared gate is named without an observation (PX-0109 F112)');
    assert.doesNotMatch(block, /the current declaration has no observation/,
      'the append-only edit never renders the contradictory superseded sentence (PX-0109 F112)');
    assertWithinBudget(block);
    const appendedPrompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot: appendedFixture.repoRoot, missionPath: appendedFixture.missionPath, configuration: appendedFixture.configuration, recordedGates: [gateA, gateB],
    });
    assert.match(appendedPrompt, /Mission recorded gates declared without an observation in the preparation: `\.\/scripts\/verify-local\.sh gate-b`/,
      'the assembled prompt names a newly declared gate without an observation (PX-0109 F112)');
  } finally {
    fs.rmSync(appendedFixture.repoRoot, { recursive: true, force: true }); fs.rmSync(appendedFixture.configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the unobserved-declaration reconciliation survives the controls budget (PX-0109 F113)', () => {
  // F113: four long gates run and are proof-reused, then four equally long
  // gates are appended at the same HEAD. The dated receipt, the verified claim
  // and the unobserved-declaration line would overflow the hard budget
  // together, so the bounded block keeps the unobserved count instead of
  // evicting the later reconciliation line first (PX-0109 F113).
  const long = (letter: string) => `true ${letter.repeat(60)}`;
  const reused = ['a', 'b', 'c', 'd'].map(long);
  const appended = ['e', 'f', 'g', 'h'].map(long);
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: reused[0], executedCommands: reused },
    preparationReuse: head => ({ reusedCommands: reused, recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration, [...reused, ...appended]);
    assert.match(block, /Mission recorded gates verified by reusable proof in the latest preparation/,
      'the still-observed gates keep the verified-by-proof claim (PX-0109 F113)');
    assert.match(block, /Mission recorded gates declared without an observation in the preparation: `true e/,
      'the appended declarations are named without an observation instead of being evicted (PX-0109 F113)');
    assert.ok(block.includes('and 3 more'),
      'the omitted-preview count preserves how many declarations lack an observation (PX-0109 F113)');
    assertWithinBudget(block);
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration, recordedGates: [...reused, ...appended],
    });
    assert.match(prompt, /Mission recorded gates declared without an observation in the preparation/,
      'the assembled reviewer prompt keeps the unobserved-declaration line (PX-0109 F113)');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the dry-run reviewer preview reconciles a same-HEAD gate edit through the adapter (PX-0109 F114)', async () => {
  // F114: the dry-run preview must reconcile the live recorded gate contract
  // exactly as the launched reviewer does. A same-HEAD edit that drops reused
  // gate A and declares gate B must not let the preview advertise A as verified
  // while omitting the unobserved B, so the adapter threads the stored contract
  // into the preview and the reconciliation survives the dry-run path.
  const gateA = './scripts/verify-local.sh gate-a';
  const gateB = './scripts/verify-local.sh gate-b';
  const fixture = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gateA, executedCommands: [gateA] },
    preparationReuse: head => ({ reusedCommands: [gateA], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
  });
  try {
    const missionStore = inMemoryTransitionStore(fixtureMission('px-0109.13', { declaredGates: [gateB] }));
    const ports = createReviewLoopPorts('px-0109.13',
      { executionContext: missionExecutionContext({ missionId: 'px-0109.13', missionWorktree: fixture.repoRoot }) },
      { missionStore, configuration: fixture.configuration, isProviderEnabled: () => false, log: () => {}, error: () => {} });
    const prompt = await ports.agents.dryRunPrompt('reviewer',
      { reviewer: 'codex', implementer: 'claude', attempt: 1, reviewBaseline: undefined, integrationRepair: '' });
    assert.match(prompt, /Mission recorded gates declared without an observation in the preparation: `\.\/scripts\/verify-local\.sh gate-b`\./,
      'the declaration the preparation never observed is named in the dry-run preview (PX-0109 F114)');
    assert.match(prompt, /are historical; no longer in the current declaration: `\.\/scripts\/verify-local\.sh gate-a`\./,
      'the gate the declaration dropped is historical, never a current verified claim, in the dry-run preview (PX-0109 F114)');
    assert.doesNotMatch(prompt, /verified by reusable proof in the latest preparation, not re-executed: `\.\/scripts\/verify-local\.sh gate-a`/,
      'the dropped gate is never advertised as verified by the dry-run preview (PX-0109 F114)');
  } finally {
    fs.rmSync(fixture.repoRoot, { recursive: true, force: true });
    fs.rmSync(fixture.configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the assembled prompt keeps a recorded command with $ patterns literal (PX-0109)', () => {
  // A recorded gate command is shell syntax, not a replacement pattern: the
  // controls block is inserted literally, so `$&` or another `$` pattern in a
  // declaration never rewrites the prompt or leaks the placeholder (PX-0109).
  const gate = "printf '%s' '$&'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes(gate), 'the recorded shell syntax survives the prompt substitution literally');
    assert.doesNotMatch(prompt, /\{\{completedControls\}\}/, 'no placeholder leaks from a $-pattern replacement');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a configured branch prefix never hides the mission evidence from the reviewer prompt (PX-0109)', () => {
  // The repository configures a mission branch prefix other than mission/:
  // reviewLoopWorkspace builds the prefixed branch, and the prompt carries the
  // actual mission slug the evidence readers are keyed by — never the prefixed
  // branch re-derived as a slug (PX-0109).
  const gate = './scripts/verify-local.sh all';
  const { repoRoot, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, executedCommands: [gate] },
    preparationReuse: head => ({ reusedCommands: [gate], recordedAt: '2026-12-12T10:00:00.000Z', source: 'recorded', candidateRevision: head }),
    missionBody: '# Mission\n',
  });
  try {
    fs.writeFileSync(path.join(repoRoot, 'workflow.config.json'),
      JSON.stringify({ adapters: { missions: { branchPrefix: 'change/' } } }));
    const branch = missionBranchName('px-0109.13', repoRoot);
    assert.equal(branch, 'change/px-0109.13', 'the configured prefix shapes the mission branch');
    const missionPath = path.join(repoRoot, 'missions', 'px-0109.13', 'MISSION.md');
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch, implementer: 'claude', attempt: 1,
      repoRoot, missionPath, slug: 'px-0109.13', configuration,
    });
    assert.match(prompt, /Verification gate `\.\/scripts\/verify-local\.sh all`: status passed/,
      'the reviewer prompt reads the receipt under the actual mission slug, not the prefixed branch');
    assert.match(prompt, /Mission recorded gates verified by reusable proof in the latest preparation/,
      'the latest preparation reuse claim stays visible under the configured prefix');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a later template pass never rescans the inserted machine evidence (PX-0109)', () => {
  // The recorded command contains the literal year token: the machine evidence
  // is inserted after every template pass, so the year substitution never
  // rewrites valid shell text inside the receipt (PX-0109).
  const gate = "printf '%s' 'YYYY'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes(gate), 'the recorded YYYY argument survives the year pass as literal shell text');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a multi-command receipt lists each invocation and labels its batch result (PX-0109)', () => {
  // Two database gates each ran in their own shell: the receipt must carry the
  // structured list with distinct invocation boundaries and label the status a
  // batch result — a joined "&&" display would contradict the batch exit, since
  // in a single shell that expression exits 0 before `false` runs (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'exit 0 && false', exitCode: 1, status: 'failed', executedCommands: ['exit 0', 'false'] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Verification gates batch (2 commands, each launched in its own shell): `exit 0`; `false`. Batch status failed, exitCode 1'),
      'the assembled prompt lists each launched declaration with its batch result');
    assert.doesNotMatch(prompt, /`exit 0 && false`/, 'the joined single-shell display never replaces the structured list');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the batch receipt display stays bounded with an omitted-command count (PX-0109)', () => {
  // Sixteen distinct passing gates, each `true ` followed by sixty characters:
  // printing every 60-character preview would exceed the hard budget before
  // any other line — the mandatory receipt line is bounded to a fixed preview
  // count plus the omitted count (PX-0109).
  const commands = 'abcdefghijklmnop'.split('').map(letter => `true ${letter.repeat(60)}`);
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: commands.join(' && '), exitCode: 0, status: 'passed', executedCommands: commands },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Verification gates batch (16 commands, each launched in its own shell):'),
      'the batch header names the full command count');
    assert.ok(prompt.includes('`true ' + 'a'.repeat(54) + '\u2026`'),
      'the first invocation boundary renders truncated to the preview budget');
    assert.ok(prompt.includes('\u2026 and 11 more'), 'the omitted commands are counted');
    assert.ok(!prompt.includes('`true ' + 'p'.repeat(54) + '\u2026`'),
      'the display stays bounded: later previews are omitted, not printed');
    assert.ok(prompt.includes('Batch status passed, exitCode 0'), 'the batch status and exit remain reported');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a mixed database-only batch reports the receipt proof reuse with its batch date (PX-0109)', () => {
  // A reused a valid proof and B launched and passed: the dated receipt carries
  // executedCommands [B] and reusedCommands [A], and the separate all-reused
  // artifact is cleared. With no document declarations there is no reuse line
  // to hang on, so the receipt's own reuse list must surface A's satisfaction
  // with its batch date (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'B-gate', exitCode: 0, status: 'passed', executedCommands: ['B-gate'], reusedCommands: ['A-gate'] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Verification gate `B-gate`: status passed, exitCode 0'),
      'the launched declaration still reports its execution');
    assert.ok(prompt.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed: `A-gate` (recordedAt 2026-09-11T08:15:00.000Z)'),
      'the database-only receipt surfaces the proof-reused declaration with its batch date');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a stored receipt reuse never claims the preparation under review (PX-0109)', () => {
  // The mixed-to-skipped lifecycle: a legacy preparation mixed one proof-reused
  // gate with one launched gate and persisted the receipt. A later preparation
  // without a `## Gates` section cleared the all-reused artifact and wrote no
  // new receipt, so the stored receipt outlived its preparation. The dated
  // claim binds to the recorded preparation instead of claiming this one,
  // wherever the controls projection renders it (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'B-gate', exitCode: 0, status: 'passed', executedCommands: ['B-gate'], reusedCommands: ['A-gate'] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed: `A-gate` (recordedAt 2026-09-11T08:15:00.000Z)'),
      'the stored receipt binds its reuse claim to the recorded preparation and its batch date');
    assert.ok(!prompt.includes('in this preparation, not re-executed'),
      'the stored receipt never claims the preparation under review');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the mixed-batch reuse line stays visible and bounded at the controls budget (PX-0109)', () => {
  // Eight proof-reused gates of sixty characters plus one launched gate: the
  // 900-character limiter must keep the dated reuse provenance visible with an
  // omitted count instead of dropping the entire reuse line (PX-0109).
  const letters = 'abcdefghi'.split('');
  const reused = letters.slice(0, 8).map(letter => `true ${letter.repeat(60)}`);
  const launched = `true ${letters[8]!.repeat(60)}`;
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: launched, exitCode: 0, status: 'passed', executedCommands: [launched], reusedCommands: reused },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Verification gate `true ' + 'i'.repeat(54) + '\u2026`: status passed, exitCode 0'),
      'the launched gate still reports its execution');
    assert.ok(prompt.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed:'),
      'the dated reuse provenance stays visible within the hard budget');
    assert.ok(prompt.includes('`true ' + 'a'.repeat(54) + '\u2026`'), 'the first reused invocation boundary renders');
    assert.ok(prompt.includes('and 4 more'), 'the bounded display counts the omitted previews');
    assert.ok(!prompt.includes('`true ' + 'h'.repeat(54) + '\u2026`'), 'the bounded display omits later previews');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a stale document declaration never hides the receipt proof reuse (PX-0109)', () => {
  // The database declares A and B: A reuses proof, B executes. The legacy
  // MISSION.md declares only C — the mere presence of C must not disable the
  // authoritative batch's reuse provenance (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'B-gate', exitCode: 0, status: 'passed', executedCommands: ['B-gate'], reusedCommands: ['A-gate'] },
    missionBody: '# Mission\n\n## Gates\n\n- [ ] C-gate\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Verification gate `B-gate`: status passed, exitCode 0'),
      'the launched declaration still reports its execution');
    assert.ok(prompt.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed: `A-gate` (recordedAt 2026-09-11T08:15:00.000Z)'),
      'the authoritative receipt reuse renders despite the stale declaration');
    assert.ok(prompt.includes('declared but not attested by the recorded execution: `C-gate`'),
      'the stale declaration reports its unattested status');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the five-launch mixed batch keeps its dated reuse count within the shared budget (PX-0109)', () => {
  // Four proof-reused and five launched sixty-character gates: the receipt's
  // batch previews yield under the shared-budget allocation so the dated reuse
  // count stays visible instead of the limiter dropping the entire line (PX-0109).
  const letters = 'abcdefghi'.split('');
  const reused = letters.slice(0, 4).map(letter => `true ${letter.repeat(60)}`);
  const launched = letters.slice(4).map(letter => `true ${letter.repeat(60)}`);
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: launched[4]!, exitCode: 0, status: 'passed', executedCommands: launched, reusedCommands: reused },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Verification gates batch (5 commands, each launched in its own shell)'),
      'the receipt still reports its launched batch');
    assert.ok(prompt.includes('and 2 more'), 'the receipt omits count continues its display');
    assert.ok(prompt.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed:'),
      'the dated reuse count stays visible within the hard budget');
    assert.ok(prompt.includes('`true ' + 'a'.repeat(54) + '\u2026`, and 3 more'),
      'the reuse display yields previews to its omitted count');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the dated reuse line keeps its previews within the omitted-count budget (PX-0109)', () => {
  // Six reused gates beside one launched gate: four sixty-character commands,
  // a thirty-eight-character command and a sixth sixty-character command. The
  // first five previews spend the reused-list budget exactly, so the omitted
  // count joins the sizing: the fifth preview yields to the suffix instead of
  // the suffixed line overflowing the budget and the limiter dropping the
  // whole dated line (PX-0109).
  const reused = [
    ...'abcd'.split('').map(letter => `true ${letter.repeat(60)}`),
    `true ${'e'.repeat(38)}`,
    `true ${'f'.repeat(60)}`,
  ];
  const launched = `true ${'g'.repeat(60)}`;
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: launched, exitCode: 0, status: 'passed', executedCommands: [launched], reusedCommands: reused },
    missionBody: '# Mission\n',
  });
  try {
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.ok(block.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed:'),
      'the dated reuse line survives the omitted-count suffix');
    assert.ok(block.includes('`true ' + 'a'.repeat(54) + '\u2026`'),
      'the first reused preview still renders');
    assert.ok(block.includes(', and 2 more'),
      'the omitted count accounts for the preview that yielded to the suffix');
    assert.ok(!block.includes('`true ' + 'e'.repeat(38) + '`'),
      'the fifth preview yields to its omitted count instead of overflowing the budget');
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a later all-reused preparation keeps its current claim over the historical receipt reuse (PX-0109)', () => {
  // The mixed-to-all-reused lifecycle: the preserved dated mixed receipt (four
  // long reused gates plus one launched gate) competes with the new all-reused
  // preparation artifact. The current claim survives; the old receipt reuse is
  // historical and yields (PX-0109).
  const letters = 'abcd'.split('');
  const long = letters.map(letter => `true ${letter.repeat(60)}`);
  const mixedReceipt = { ...PASSING_RECORD, command: 'true', exitCode: 0, status: 'passed', executedCommands: ['true'], reusedCommands: long };
  const allReused = (head: string) => ({ reusedCommands: [...long, 'true'], source: 'recorded' as const, candidateRevision: head });
  const { repoRoot, missionPath, configuration } = makeFixture({ gateResult: mixedReceipt, preparationReuse: allReused });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Mission recorded gates verified by reusable proof in the latest preparation, not re-executed:'),
      'the current all-reused preparation keeps its claim');
    assert.ok(prompt.includes('`, `true`.'), 'the current claim keeps every reused gate, including the launched one');
    assert.ok(!prompt.includes('in the recorded preparation, not re-executed'),
      'the older receipt reuse never claims this preparation');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a reuse claim pinned before the reviewed candidate moved stays historical (PX-0109)', () => {
  // F96: the preparation pinned its proof reuse to candidate R1; the base then
  // advanced and the fresh round rebased to R2 without rerunning the gate (F96).
  const gate = 'test -f required.txt';
  const reuseFile = () => declaredGateEvidenceFile(declaredGateEvidenceKey(repoRoot), 'px-0109.13', GATE_PREPARATION_REUSE_FILE_NAME, { configuration });
  const { repoRoot, missionPath, configuration } = makeFixture({
    missionBody: `# Mission: example\n\n## Gates\n- [ ] ${gate}\n`,
    preparationReuse: pinned => ({ reusedCommands: [gate], recordedAt: '2026-12-12T10:00:00.000Z', source: 'document', candidateRevision: pinned }),
  });
  try {
    observedHead = MOVED_HEAD;
    const block = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(block, /Mission `## Gates` verified by reusable proof in an earlier preparation \(historical, covered candidate [0-9a-f]+\)/);
    assert.ok(block.includes(CANDIDATE_HEAD), 'the covered candidate identity rides the readback');
    assert.doesNotMatch(block, /in the latest preparation/, 'a moved candidate never inherits the pinned claim');
    // An unpinned claim never reads as current either (F96).
    fs.writeFileSync(reuseFile(), JSON.stringify({ reusedCommands: [gate], recordedAt: '2026-12-12T10:00:00.000Z', source: 'document' }));
    const unpinned = buildCompletedControlsBlock(missionPath, 'px-0109.13', repoRoot, configuration);
    assert.match(unpinned, /covered candidate unpinned\)/, 'an unpinned claim reports itself historical');
    assertWithinBudget(block);
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the historical receipt reuse is labeled when it still fits beside the current claim (PX-0109)', () => {
  // With short commands both reuse lines fit; the older receipt reuse must be
  // explicitly labeled historical instead of claiming this preparation (PX-0109).
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: 'new-gate', exitCode: 0, status: 'passed', executedCommands: ['new-gate'], reusedCommands: ['old-gate'] },
    preparationReuse: head => ({ reusedCommands: ['old-gate', 'new-gate'], source: 'recorded' as const, candidateRevision: head }),
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('in an earlier preparation (historical), not re-executed: `old-gate`'),
      'the older receipt reuse carries the historical label');
    assert.ok(prompt.includes('in the latest preparation, not re-executed'),
      'the current preparation claim renders beside it');
    assert.ok(!prompt.includes('in the recorded preparation, not re-executed'),
      'the historical line never claims this preparation');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('a document-backed mixed batch keeps its dated reuse count when the checklist lists the same commands (PX-0109)', () => {
  // Nine document-declared sixty-character gates: eight reuse clean proof and
  // the ninth launches and passes. The declared proof-reused line is lower
  // priority and drops under the budget; the dated receipt reuse count must
  // still render for the same commands (PX-0109).
  const letters = 'abcdefghi'.split('');
  const commands = letters.map(letter => `true ${letter.repeat(60)}`);
  const missionBody = ['# Mission', '', '## Gates', '', ...commands.map(c => `- [ ] \`${c}\``), ''].join('\n');
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: commands[8]!, exitCode: 0, status: 'passed', executedCommands: [commands[8]!], reusedCommands: commands.slice(0, 8) },
    missionBody,
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('Verification gate `true ' + 'i'.repeat(54) + '\u2026`: status passed, exitCode 0'),
      'the launched gate still reports its execution');
    assert.ok(prompt.includes('Recorded gates verified by reusable proof in the recorded preparation, not re-executed:'),
      'the dated reuse count survives the checklist overlap');
    assert.ok(prompt.includes('`, and 4 more'), 'the reuse display stays bounded with its omitted count');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});
