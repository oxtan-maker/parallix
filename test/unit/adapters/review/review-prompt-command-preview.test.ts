// Boundary: this suite owns one contract — the completed-controls block's
// command preview renders a recorded command losslessly (PX-0109): quoting,
// escapes, whitespace and control characters keep the recorded bytes
// distinguishable, so a reviewer never reads a collapsed command beside its
// recorded exit. Split out of review-prompt-gate-receipt-readback.test.ts,
// which owns the declared-gate claim readback and sits at its size cap.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { buildCompactReviewPrompt } from '../../../../src/adapters/review/review-prompts.js';
import { declaredGateEvidenceFile, declaredGateEvidenceKey, GATE_RESULT_FILE_NAME } from '../../../../src/adapters/verification/gate-result-record.js';
import { DEFAULT_CONFIGURATION, type ParallixConfiguration } from '../../../../src/application/ports/configuration.js';
import { mkdtemp as registeredMkdtemp } from '../../../helpers/temp-dir.js';

type Fixture = { repoRoot: string; missionPath: string; configuration: ParallixConfiguration };

function makeFixture(options: { gateResult?: unknown; missionBody?: string } = {}): Fixture {
  const repoRoot = registeredMkdtemp('px-gate-preview-');
  const home = registeredMkdtemp('px-gate-preview-home-');
  const configuration = { ...DEFAULT_CONFIGURATION, storage: { ...DEFAULT_CONFIGURATION.storage, parallixHome: home } };
  const missionDir = path.join(repoRoot, 'missions', 'px-0109.13');
  fs.mkdirSync(missionDir, { recursive: true });
  const missionPath = path.join(missionDir, 'MISSION.md');
  fs.writeFileSync(missionPath, options.missionBody ?? '# Mission\n');
  if (options.gateResult !== undefined) {
    const evidenceKey = declaredGateEvidenceKey(repoRoot);
    const evidenceFile = declaredGateEvidenceFile(evidenceKey, 'px-0109.13', GATE_RESULT_FILE_NAME, { configuration });
    fs.mkdirSync(path.dirname(evidenceFile), { recursive: true });
    fs.writeFileSync(evidenceFile, JSON.stringify(options.gateResult));
  }
  return { repoRoot, missionPath, configuration };
}

const PASSING_RECORD = {
  area: 'all',
  command: './scripts/verify-local.sh all',
  exitCode: 0,
  status: 'passed',
  recordedAt: '2026-09-11T08:15:00.000Z',
};

test('the receipt display preserves semantically significant quoted whitespace (PX-0109)', () => {
  // The recorded declaration compares 'a  b' with 'a b' — false, exit 1. The
  // displayed command must be the command that ran: collapsing the quoted
  // whitespace run would show a succeeding lookalike beside the failing exit
  // (PX-0109).
  const gate = "test 'a  b' = 'a b'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes(`Verification gate \`${gate}\`: status failed, exitCode 1`),
      'the assembled prompt shows the recorded command with its quoted whitespace preserved');
    assert.doesNotMatch(prompt, /test 'a b' = 'a b'/, 'the collapsed lookalike never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt display preserves newline-separated shell commands unambiguously (PX-0109)', () => {
  // One recorded gate runs `true` and `false` on separate lines: Bash executes
  // both and exits 1. The displayed command must keep the newline separator —
  // collapsing it to a space would show `true false`, which succeeds (PX-0109).
  const gate = 'true\nfalse';
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('`true\\nfalse`: status failed, exitCode 1'),
      'the assembled prompt shows the newline separator as an unambiguous escape beside the recorded exit');
    assert.doesNotMatch(prompt, /`true false`/, 'the space-collapsed lookalike never replaces the multiline command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt display preserves whitespace following an unquoted escape (PX-0109)', () => {
  // `test a\  b = 'a b'` passes a trailing-space argument and a separate b
  // argument, so it fails; collapsing the run after the escape would display
  // `test a\ b = 'a b'`, which succeeds, beside the original failure status
  // (PX-0109).
  const gate = "test a\\  b = 'a b'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('`' + gate + '`: status failed, exitCode 1'),
      'the assembled prompt displays the escape-protected run verbatim beside the recorded exit');
    assert.ok(!prompt.includes("test a\\ b = 'a b'"), 'the collapsed lookalike never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt display keeps the separator ahead of an argument-initial escape (PX-0109)', () => {
  // `test \ a = ' a'` compares two identical ' a' arguments and passes; the
  // display must keep the separator before the escape — emitting the escaped
  // space first would read the command name as 'test ' with a trailing space
  // (PX-0109).
  const gate = "test \\ a = ' a'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 0, status: 'passed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('`' + gate + '`: status passed, exitCode 0'),
      'the assembled prompt displays the recorded command with separator and escape in order');
    assert.ok(!prompt.includes('`test\\  a'), 'the inverted separator-escape order never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt display preserves non-breaking shell arguments (PX-0109)', () => {
  // U+00A0 is not shell whitespace: Bash keeps each operand as one word, so
  // the recorded pass stands; collapsing the character to an ordinary space
  // would change the argument boundaries beside the pass (PX-0109).
  const gate = "test x\u00a0y = 'x\u00a0y'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 0, status: 'passed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes('`' + gate + '`: status passed, exitCode 0'),
      'the assembled prompt preserves the nonbreaking characters verbatim');
    assert.ok(!prompt.includes('test x y ='), 'the ordinary-space lookalike never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt preview keeps distinct control characters distinguishable (PX-0109)', () => {
  // A CR and an LF inside single-quoted operands compare unequal in Bash (exit
  // 1); the preview must keep distinct escapes so the two operands never read
  // as identical beside the failure (PX-0109).
  const gate = "test 'a\rb' = 'a\nb'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes("`test 'a\\rb' = 'a\\nb'`: status failed, exitCode 1"),
      'the preview keeps the CR and LF escapes distinct');
    assert.ok(!prompt.includes("`test 'a\\nb' = 'a\\nb'`"),
      'the identical-operand display never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt preview distinguishes an inserted newline escape from an original backslash-n (PX-0109)', () => {
  // The left operand holds one literal U+000A, the right holds backslash plus
  // n; Bash compares unequal strings and exits 1. The preview must keep the
  // inserted escape distinguishable from the original backslash sequence so
  // the operands never read as identical beside the failure (PX-0109).
  const gate = "test 'a\nb' = 'a\\nb'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes("`test 'a\\nb' = 'a\\\\nb'`: status failed, exitCode 1"),
      'the inserted newline escape and the doubled original stay distinguishable');
    assert.ok(!prompt.includes("`test 'a\\nb' = 'a\\nb'`"),
      'the identical-operand display never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt preview distinguishes an original backslash before a newline from an inserted newline escape (PX-0109)', () => {
  // The left operand carries one original backslash before a literal U+000A
  // and the right operand carries backslash plus n; Bash compares unequal
  // strings and exits 1. Encoding the left newline beside its existing
  // backslash would spell the same two-backslash-plus-n sequence as the
  // doubled original, so the original backslash doubles before the control
  // character encodes and the operands stay distinguishable (PX-0109).
  const gate = "test 'a\\\nb' = 'a\\nb'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes("`test 'a\\\\\\nb' = 'a\\\\nb'`: status failed, exitCode 1"),
      'the doubled original backslash keeps the inserted newline escape distinguishable');
    assert.ok(!prompt.includes("`test 'a\\\\nb' = 'a\\\\nb'`"),
      'the identical-operand display never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt preview distinguishes a backslash-newline operand from a doubled-backslash-n operand (PX-0109)', () => {
  // Left operand: one original backslash followed by a literal U+000A; right
  // operand: two original backslashes followed by n. Bash compares the unequal
  // strings and exits 1. Doubling only the last backslash before the control
  // character, or only the backslash before n, would spell both operands as
  // three backslashes plus n; doubling the whole original run keeps a literal
  // run even and an inserted escape odd, so they stay distinguishable
  // (PX-0109).
  const gate = "test 'a\\\nb' = 'a\\\\nb'";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes("`test 'a\\\\\\nb' = 'a\\\\\\\\nb'`: status failed, exitCode 1"),
      'the doubled original run keeps the inserted newline escape distinguishable');
    assert.ok(!prompt.includes("`test 'a\\\\\\nb' = 'a\\\\\\nb'`"),
      'the identical three-backslash display never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

test('the receipt preview preserves a here-doc body verbatim (PX-0109)', () => {
  // The gate greps a two-space body line inside a here-doc: collapsing the
  // unquoted body whitespace would display a succeeding lookalike beside the
  // recorded exit, so the preview stays verbatim up to truncation and only
  // control characters encode (PX-0109).
  const gate = "grep -qx 'a  b' <<EOF\na  b\nEOF";
  const { repoRoot, missionPath, configuration } = makeFixture({
    gateResult: { ...PASSING_RECORD, command: gate, exitCode: 1, status: 'failed', executedCommands: [gate] },
    missionBody: '# Mission\n',
  });
  try {
    const prompt = buildCompactReviewPrompt({
      reviewer: 'codex', branch: 'mission/px-0109.13', implementer: 'claude', attempt: 1,
      repoRoot, missionPath, configuration,
    });
    assert.ok(prompt.includes("`grep -qx 'a  b' <<EOF\\na  b\\nEOF`: status failed, exitCode 1"),
      'the assembled prompt keeps the here-doc body whitespace verbatim beside the recorded exit');
    assert.ok(!prompt.includes("grep -qx 'a  b' <<EOF\\na b\\nEOF"),
      'the whitespace-collapsed here-doc body never replaces the recorded command');
  } finally {
    fs.rmSync(repoRoot, { recursive: true, force: true }); fs.rmSync(configuration.storage.parallixHome!, { recursive: true, force: true });
  }
});

