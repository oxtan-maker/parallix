import { seedGit } from '../../fixtures/git-repository.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { packArchivedState } from '../../../src/application/review-classification/archived-packing.js';
import { GitReviewEvidence } from '../../../src/adapters/review/review-evidence.js';
import { splitFileDiffs } from '../../../src/application/review-classification/fit-packet.js';
import { relateToCandidate } from '../../../src/application/review-classification/gate-fact.js';

// Real git: the mission interdiff never contains changes made only on the primary branch.
test('mission interdiff excludes main-only commits and reports rebase-shifted mission changes (TASK-2704)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-evidence-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    const commit = (file: string, text: string, message: string) => { writeFileSync(join(repo, file), text); git('add', '-A'); git('commit', '-q', '-m', message); return git('rev-parse', 'HEAD'); };
    git('init', '-q', '-b', 'main');
    const base = commit('feature.ts', 'one\ntwo\nthree\n', 'base');
    git('checkout', '-q', '-b', 'mission');
    const approved = commit('feature.ts', 'one\ntwo\nthree\nmission\n', 'mission change');
    git('checkout', '-q', 'main');
    const advanced = commit('unrelated.ts', 'main only\n'.repeat(500), 'main advances');
    git('checkout', '-q', 'mission');
    git('rebase', '-q', 'main');
    writeFileSync(join(repo, 'feature.ts'), 'one\ntwo\nthree\nmission\nrepair\n'); git('add', '-A'); git('commit', '-q', '-m', 'repair');
    const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    const twoDot = await evidence.diff(approved, candidate, []);
    assert.match(twoDot, /unrelated\.ts/, 'the plain range is polluted by main');
    const interdiff = await evidence.missionInterdiff({ baseline: base, revision: approved }, { baseline: advanced, revision: candidate });
    assert.doesNotMatch(interdiff.diff, /main only/);
    assert.match(interdiff.diff, /\+\+?\+?repair|\+repair/);
    assert.deepEqual(interdiff.paths, ['feature.ts']);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('archived cited-path diff uses nine-character blob identities and pinned source (TASK-2716)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-archived-evidence-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'cited.ts'), 'old\n'); writeFileSync(join(repo, 'unrelated.ts'), 'old\n');
    git('add', '-A'); git('commit', '-q', '-m', 'before'); const before = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'cited.ts'), 'fixed\n'); writeFileSync(join(repo, 'unrelated.ts'), 'unrelated change\n');
    git('add', '-A'); git('commit', '-q', '-m', 'after'); const after = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    const diff = await evidence.diff(before, after, ['cited.ts']);
    assert.match(diff, /^index [a-f0-9]{9}\.\.[a-f0-9]{9}/m);
    assert.doesNotMatch(diff, /unrelated/);
    writeFileSync(join(repo, 'cited.ts'), 'mutable working tree\n');
    assert.equal(await evidence.source(after, 'cited.ts'), 'fixed\n');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('mission interdiff attributes spaced paths without preceding-file leakage (TASK-2732)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-space-evidence-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    writeFileSync(join(repo, 'a.ts'), 'old\n'); writeFileSync(join(repo, 'task with spaces.md'), 'old\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'a.ts'), 'mission\n'); writeFileSync(join(repo, 'task with spaces.md'), 'mission\n');
    git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'task with spaces.md'), 'repaired\n');
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const result = await new GitReviewEvidence(repo).missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.deepEqual(result.paths, ['task with spaces.md']);
    assert.match(result.diff, /task with spaces.md\t\+repaired/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('rebased main fix is retained as failure-path provenance (TASK-2732)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-main-fix-evidence-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'failure.ts'), 'broken\n'); writeFileSync(join(repo, 'mission.ts'), 'base\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'mission');
    writeFileSync(join(repo, 'mission.ts'), 'mission\n'); git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    writeFileSync(join(repo, 'failure.ts'), 'fixed-by-main\n'); git('add', '-A'); git('commit', '-qm', 'main fix'); const main = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'mission'); git('rebase', '-q', 'main'); const candidate = git('rev-parse', 'HEAD');
    git('config', 'core.abbrev', '12');
    const evidence = new GitReviewEvidence(repo);
    const { buildArchivedEvidencePacket } = await import('../../../src/application/review-classification/archived-packing.js');
    const packet = await buildArchivedEvidencePacket({
      priorRevision: prior, candidateRevision: candidate,
      missionRange: { approved: { baseline: base, revision: prior }, candidate: { baseline: main, revision: candidate } },
      findings: [{ id: 'F1', summary: 'failure.ts remains broken', location: 'failure.ts:1' }],
      priorReviewComment: 'Fix failure.ts', implementerResponse: 'Main fixed it',
    }, evidence, () => ({ requestBytes: 1, maxRequestBytes: 1, inputTokens: 1, maxInputTokens: 1, contextTokens: 1, maxContextTokens: 1, tokenizerModel: 'stub' }));
    const state = packet.request.state as { diff: string; mainCommits: { revision: string; paths: string[]; diff: string }[] };
    assert.doesNotMatch(state.diff, /fixed-by-main/);
    assert.equal(state.mainCommits.length, 1);
    assert.equal(state.mainCommits[0].revision, main);
    assert.deepEqual(state.mainCommits[0].paths, ['failure.ts']);
    assert.match(state.mainCommits[0].diff, /^index [a-f0-9]{9}\.\.[a-f0-9]{9} /m, 'main-commit evidence uses the archived blob abbreviation (px-0078.02)');
    assert.match(state.mainCommits[0].diff, /fixed-by-main/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

import { GitMissionPatchComparison } from '../../../src/adapters/review/mission-patch-comparison.js';

test('approval patch equality survives rebases and spaced bookkeeping but retains manifest edits (TASK-2734)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-restore-patch-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    const commit = (file: string, text: string, message: string) => {
      writeFileSync(join(repo, file), text);
      return seedGit(repo, [['add', '-A'],
        ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', message], ['rev-parse', 'HEAD']]);
    };
    git('init', '-q', '-b', 'main');
    const pkg = { name: 'fixture', version: '1.2.3' };
    const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';
    const base = commit('package.json', json(pkg), 'base');
    git('checkout', '-qb', 'mission');
    const approved = commit('file with spaces.txt', 'approved\n', 'feature');
    const comparison = new GitMissionPatchComparison(repo);
    git('checkout', '-q', 'main');
    const advanced = commit('main.txt', 'main only\n', 'advance');
    git('checkout', '-q', 'mission'); git('rebase', '-q', 'main');
    const rebased = git('rev-parse', 'HEAD');
    mkdirSync(join(repo, 'backlog', 'tasks'), { recursive: true });
    commit('backlog/tasks/task with spaces.md', 'lane transition\n', 'bookkeeping');
    assert.equal(await comparison.samePatch({ baseline: base, revision: approved }, { baseline: advanced, revision: git('rev-parse', 'HEAD') }), true);
    assert.notEqual(git('rev-parse', 'HEAD'), rebased);
    assert.equal(await comparison.samePatch({ baseline: rebased, revision: rebased }, { baseline: rebased, revision: git('rev-parse', 'HEAD') }), true, 'bookkeeping heads prove an empty mission delta');
    // The next contract owns the release-hook version exception. This case
    // keeps the rebase/bookkeeping and real manifest/source-edit boundaries.
    const changed = commit('package.json', json({ ...pkg, version: '1.2.4', scripts: { test: 'false' } }), 'config edit');
    assert.equal(await comparison.samePatch({ baseline: base, revision: approved }, { baseline: advanced, revision: changed }), false);
    const spaceChanged = commit('file with spaces.txt', 'repair\n', 'repair');
    assert.equal(await comparison.samePatch({ baseline: changed, revision: changed }, { baseline: changed, revision: spaceChanged }), false, 'source edits cannot prove an empty delta');
    assert.equal(await comparison.samePatch({ baseline: advanced, revision: changed }, { baseline: advanced, revision: spaceChanged }), false);
    await assert.rejects(comparison.samePatch({ baseline: base, revision: approved }, { baseline: 'f'.repeat(40), revision: spaceChanged }));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('release exception preserves approved manifest edits and rejects ordinary version edits (TASK-2734)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-release-boundary-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
    const commit = (value: unknown, message: string) => { writeFileSync(join(repo, 'package.json'), json(value)); git('add', '-A'); git('commit', '-qm', message); return git('rev-parse', 'HEAD'); };
    git('init', '-q', '-b', 'main');
    const pkg = { name: 'fixture', version: '1.2.3', scripts: { test: 'test' } };
    const base = commit(pkg, 'base');
    const mission = { ...pkg, scripts: { test: 'npm test' } };
    const approved = commit(mission, 'approved mission config');
    const bumped = commit({ ...mission, version: '1.2.4' }, 'hook\n\nParallix-Bookkeeping: pre-commit-hook');
    const compare = new GitMissionPatchComparison(repo);
    assert.equal(await compare.samePatch({ baseline: base, revision: approved }, { baseline: base, revision: bumped }), true);
    const ordinary = commit({ ...mission, version: '1.2.5' }, 'ordinary version edit');
    assert.equal(await compare.samePatch({ baseline: base, revision: approved }, { baseline: base, revision: ordinary }), false);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});


test('weakening packets retain actual historical main baselines after rewritten main (TASK-2754)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-rewritten-main-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    const commit = (file: string, text: string) => { writeFileSync(join(repo, file), text); git('add', '-A'); git('commit', '-qm', file); return git('rev-parse', 'HEAD'); };
    git('init', '-q', '-b', 'main');
    const root = commit('check.ts', 'assert(true);\n');
    const oldMain = commit('main.ts', 'original main\n');
    git('checkout', '-qb', 'mission');
    const approved = commit('check.ts', 'assert(true);\n// approved fixture\n');
    git('checkout', '-q', 'main'); git('reset', '--hard', root);
    const newMain = commit('main.ts', 'rewritten main\n');
    git('checkout', '-q', 'mission'); git('rebase', '--onto', newMain, oldMain);
    const candidate = commit('check.ts', 'assert(true);\n// approved fixture\n// isolated cleanup\n');
    const evidence = new GitReviewEvidence(repo);
    assert.equal(await evidence.mergeBase(approved, 'main'), root);
    const { buildWeakeningPacket } = await import('../../../src/application/review-classification/weakening-packet.js');
    const request = await buildWeakeningPacket({ gate: 'unit', log: 'failed cleanup',
      approved: { baseline: oldMain, revision: approved }, candidate: { baseline: newMain, revision: candidate } },
      evidence, () => ({ inputTokens: 1, contextTokens: 1, maxInputTokens: 64000, maxContextTokens: 64000,
        requestBytes: 1, maxRequestBytes: 1000000, tokenizerModel: 'stub' }));
    const state = request.state as { rebase: { approvedBaseline: string; candidateBaseline: string }; changedPaths: string[]; repairDiff: string };
    assert.equal(state.rebase.approvedBaseline, oldMain);
    assert.equal(state.rebase.candidateBaseline, newMain);
    assert.deepEqual(state.changedPaths, ['check.ts']);
    assert.doesNotMatch(state.repairDiff, /rewritten main|original main/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// Git quotes non-ASCII names by default, and a one-file interdiff leaves budget fitting only all or nothing.
test('mission interdiff keeps non-ASCII paths resolvable and one patch section per file (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-sections-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    const named = 'task — parent.md';
    writeFileSync(join(repo, 'a.ts'), 'base\n'); writeFileSync(join(repo, 'retired.md'), 'restored record\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'a.ts'), 'mission\n'); git('rm', '-q', 'retired.md'); git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    // The repair brings the deleted record back, so the mission diff of the candidate is a pure rename.
    writeFileSync(join(repo, 'a.ts'), 'repaired\n'); writeFileSync(join(repo, named), 'restored record\n');
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    assert.ok((await evidence.tree(candidate)).includes(named));
    const interdiff = await evidence.missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.deepEqual(interdiff.paths, ['a.ts', 'retired.md', named], 'a destination without edited lines is still attributed');
    const files = splitFileDiffs(interdiff.diff);
    assert.deepEqual(files.map(file => file.path), interdiff.paths);
    assert.match(files[0].text, /a\.ts\t\+repaired/);
    assert.doesNotMatch(files[0].text, /restored record/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// A removed or added line may itself look like a Git path header; only Git's own headers name a section.
test('mission interdiff ignores path-like hunk content and bounds scratch writes (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-content-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(repo, 'src'), { recursive: true }); mkdirSync(join(repo, 'many'), { recursive: true });
    writeFileSync(join(repo, 'src/example.txt'), 'line\n'); git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/example.txt'), 'mission\n'); git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    // Git prints this added line as `+++ b/backlog/tasks/task-example.md`.
    writeFileSync(join(repo, 'src/example.txt'), '++ b/backlog/tasks/task-example.md\n');
    for (let index = 0; index < 130; index++) { writeFileSync(join(repo, 'many', `f${index}.txt`), `${index}\n`); }
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const interdiff = await new GitReviewEvidence(repo).missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.ok(interdiff.paths.includes('src/example.txt'));
    assert.ok(!interdiff.paths.includes('backlog/tasks/task-example.md'));
    assert.equal(interdiff.paths.length, 131);
    assert.ok(splitFileDiffs(interdiff.diff).find(file => file.path === 'src/example.txt')!.text.includes('src/example.txt\t+++ b/backlog/tasks/task-example.md'));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// A valid name may contain the " b/" separator; Git metadata, not a header guess, must name the section.
test('mission interdiff names sections exactly for paths containing a b/ separator (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-separator-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(repo, 'src/a b'), { recursive: true });
    writeFileSync(join(repo, 'src/a b/c.ts'), 'base\n'); writeFileSync(join(repo, 'src/a b/mode.ts'), 'same\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/a b/c.ts'), 'prior\n'); git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/a b/c.ts'), 'repaired\n'); chmodSync(join(repo, 'src/a b/mode.ts'), 0o755);
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    const interdiff = await evidence.missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.deepEqual(interdiff.paths, ['src/a b/c.ts', 'src/a b/mode.ts']);
    const files = splitFileDiffs(interdiff.diff);
    assert.deepEqual(files.map(file => file.path), interdiff.paths);
    assert.match(files[0].text, /src\/a b\/c\.ts\t\+repaired/);
    assert.match(files[1].text, /^\+new mode 100755$/m);
    // The same names stay exact in a plain revision range, including a header-only change.
    assert.deepEqual(splitFileDiffs(await evidence.diff(prior, candidate, [])).map(file => file.path), ['src/a b/c.ts', 'src/a b/mode.ts']);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// Git C-quotes tab, backslash and double-quote names even with core.quotePath=false; two such files must stay two sections.
test('mission interdiff keeps C-quoted file names as separate exact sections (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-quoted-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    const names = ['one\ttab.ts', 'two\ttab.ts', 'back\\slash.ts', 'say "hi".ts'];
    for (const name of names) { writeFileSync(join(repo, name), 'base\n'); }
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    for (const name of names) { writeFileSync(join(repo, name), 'prior\n'); }
    git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    for (const name of names) { writeFileSync(join(repo, name), `repaired ${name.length}\n`); }
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    assert.deepEqual([...(await evidence.tree(candidate))].sort(), [...names].sort(), 'tree names are exact');
    const interdiff = await evidence.missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.deepEqual([...interdiff.paths].sort(), [...names].sort());
    const files = splitFileDiffs(interdiff.diff);
    assert.deepEqual(files.map(file => file.path).sort(), [...names].sort());
    for (const file of files) { assert.match(file.text, new RegExp(`\\+${file.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\t\\+repaired`)); }
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// Git's a/ and b/ are prefixes of the matched side only: a file named b/package.json must not become the root package.json.
test('mission interdiff keeps a deleted b/package.json exact and gate facts see it as a code change (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-prefix-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(repo, 'b'), { recursive: true });
    writeFileSync(join(repo, 'package.json'), '{"name":"root","version":"1.0.0"}\n'); writeFileSync(join(repo, 'b/package.json'), '{"name":"nested"}\n'); writeFileSync(join(repo, 'a.ts'), 'base\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'a.ts'), 'prior\n'); git('add', '-A'); git('commit', '-qm', 'prior'); const validated = git('rev-parse', 'HEAD');
    rmSync(join(repo, 'b/package.json')); git('add', '-A'); git('commit', '-qm', 'delete nested manifest'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    const interdiff = await evidence.missionInterdiff({ baseline: base, revision: validated }, { baseline: base, revision: candidate });
    assert.deepEqual(interdiff.paths, ['b/package.json']);
    assert.deepEqual(splitFileDiffs(interdiff.diff).map(file => file.path), ['b/package.json']);
    assert.deepEqual(splitFileDiffs(await evidence.diff(validated, candidate, [])).map(file => file.path), ['b/package.json']);
    assert.equal(await relateToCandidate(validated, candidate, evidence, base, base), 'code-changed');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// Only LF ends a patch line: a CR in a changed line is content, and a CR or newline in a name must survive fitting.
test('mission interdiff keeps CR content and control-character names exact (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-cr-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    mkdirSync(join(repo, 'src'), { recursive: true });
    const names = ['src/one\rpart.ts', 'src/new\nline.ts'];
    writeFileSync(join(repo, 'src/example.txt'), 'line\n');
    for (const name of names) { writeFileSync(join(repo, name), 'base\n'); }
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/example.txt'), 'prior\n'); git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    // The added line holds a bare CR followed by text which reads like a section header.
    writeFileSync(join(repo, 'src/example.txt'), 'alpha\rdiff --git marker\n');
    for (const name of names) { writeFileSync(join(repo, name), 'repaired\n'); }
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const interdiff = await new GitReviewEvidence(repo).missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.deepEqual([...interdiff.paths].sort(), ['src/example.txt', ...names].sort());
    const files = splitFileDiffs(interdiff.diff);
    assert.deepEqual(files.map(file => file.path).sort(), ['src/example.txt', ...names].sort(), 'no unlabelled or invented section');
    assert.ok(files.find(file => file.path === 'src/example.txt')!.text.includes('src/example.txt\t+alpha\rdiff --git marker'));
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// U+2028 and U+2029 are ordinary name characters for Git; a name holding one plus " b/" must not read as another file.
test('mission interdiff keeps names with line-separator characters exact and gate facts see a code change (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-separator-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    const names = ['package.json b/repair .ts', 'docs/para graph.ts'];
    writeFileSync(join(repo, 'package.json'), '{"name":"root"}\n');
    for (const name of names) { mkdirSync(dirname(join(repo, name)), { recursive: true }); writeFileSync(join(repo, name), 'base\n'); }
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    for (const name of names) { writeFileSync(join(repo, name), 'prior\n'); }
    git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    for (const name of names) { writeFileSync(join(repo, name), 'repaired\n'); }
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    const interdiff = await evidence.missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.deepEqual([...interdiff.paths].sort(), [...names].sort());
    assert.deepEqual(splitFileDiffs(interdiff.diff).map(file => file.path).sort(), [...names].sort());
    assert.deepEqual(splitFileDiffs(await evidence.diff(prior, candidate, [])).map(file => file.path).sort(), [...names].sort());
    assert.equal(await relateToCandidate(prior, candidate, evidence, base, base), 'code-changed');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// Patch text must not depend on the operator's diff settings: the scratch diff runs outside the checkout, so a global noprefix reaches it.
test('mission interdiff names ordinary edits under global and checkout diff prefix settings and gate facts see them (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-config-'));
  const config = mkdtempSync(join(tmpdir(), 'px-interdiff-global-'));
  const saved = process.env.GIT_CONFIG_GLOBAL;
  try {
    writeFileSync(join(config, 'gitconfig'), '[diff]\n\tnoprefix = true\n\tmnemonicPrefix = true\n');
    process.env.GIT_CONFIG_GLOBAL = join(config, 'gitconfig');
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'diff.noprefix', 'false');
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'package.json'), '{"name":"root"}\n'); writeFileSync(join(repo, 'src/example.ts'), 'base\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/example.ts'), 'prior\n'); git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'src/example.ts'), 'repaired\n'); git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    const interdiff = await evidence.missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate });
    assert.deepEqual(interdiff.paths, ['src/example.ts']);
    assert.deepEqual(splitFileDiffs(interdiff.diff).map(file => file.path), ['src/example.ts']);
    assert.deepEqual(splitFileDiffs(await evidence.diff(prior, candidate, [])).map(file => file.path), ['src/example.ts']);
    assert.equal(await relateToCandidate(prior, candidate, evidence, base, base), 'code-changed');
  } finally {
    if (saved === undefined) { delete process.env.GIT_CONFIG_GLOBAL; } else { process.env.GIT_CONFIG_GLOBAL = saved; }
    rmSync(repo, { recursive: true, force: true }); rmSync(config, { recursive: true, force: true });
  }
});

test('mission interdiff never sends a section the header rewrite could not name (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-interdiff-unmapped-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    // A NUL beyond Git's binary-detection window leaves a text diff for the repository but a binary one for the scratch comparison.
    const lines = (word: string) => `${Array.from({ length: 900 }, (_, index) => `unchanged line ${index}`).join('\n')}\n${word}\0\n`;
    writeFileSync(join(repo, 'late-nul.txt'), lines('base'));
    git('add', '-A'); git('commit', '-qm', 'base'); const base = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'late-nul.txt'), lines('prior')); git('add', '-A'); git('commit', '-qm', 'prior'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'late-nul.txt'), lines('repaired')); git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    await assert.rejects(new GitReviewEvidence(repo).missionInterdiff({ baseline: base, revision: prior }, { baseline: base, revision: candidate }), /without an exact path/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// A plain range is used when a review baseline is missing: its changed paths must be Git's exact names.
test('plain-range packing selects the exact edited file for names with line-separator characters (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-plain-separator-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q');
    const edited = 'repair.ts\u2028.ts';
    writeFileSync(join(repo, 'repair.ts'), 'unrelated\n'); writeFileSync(join(repo, edited), 'base\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, edited), 'repaired\n'); git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const packet = await packArchivedState({ priorRevision: prior, candidateRevision: candidate, findings: [{ id: 'F1', summary: 'Needs a fix', location: null }],
      priorReviewComment: 'Request changes.', implementerResponse: 'Fixed.' }, new GitReviewEvidence(repo));
    const state = packet.request.state as { changedPaths: string[]; candidateSourceExcerpts: Record<string, unknown> };
    assert.deepEqual(state.changedPaths, [edited]);
    assert.deepEqual(Object.keys(state.candidateSourceExcerpts), [edited]);
    assert.deepEqual(packet.paths, [edited]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// A byte which is not UTF-8 decodes to U+FFFD, the same text as a genuine U+FFFD name: the lookup must not pick the sibling.
test('plain-range packing refuses a path whose bytes are not valid UTF-8 instead of sending a sibling file (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-plain-bytes-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); mkdirSync(join(repo, 'src'));
    const invalid = Buffer.concat([Buffer.from(join(repo, 'src/repair')), Buffer.from([0xff]), Buffer.from('.ts')]);
    writeFileSync(join(repo, 'src/repair\uFFFD.ts'), 'unchanged sibling\n'); writeFileSync(invalid, 'base\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(invalid, 'repaired\n'); git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    await assert.rejects(evidence.diff(prior, candidate, []), /not valid UTF-8/);
    await assert.rejects(evidence.missionInterdiff({ baseline: prior, revision: prior }, { baseline: prior, revision: candidate }), /not valid UTF-8/);
    await assert.rejects(packArchivedState({ priorRevision: prior, candidateRevision: candidate, findings: [{ id: 'F1', summary: 'Needs a fix', location: null }],
      priorReviewComment: 'Request changes.', implementerResponse: 'Fixed.' }, evidence), /not valid UTF-8/);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// The valid-name counterpart: a genuine U+FFFD name holds valid UTF-8 bytes, so nothing is lost and the edited file is packed.
test('plain-range packing reads a path holding a genuine U+FFFD character without refusing it (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-plain-fffd-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); mkdirSync(join(repo, 'src'));
    const edited = 'src/repair\uFFFD.ts';
    writeFileSync(join(repo, edited), 'base\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, edited), 'repaired\n'); git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    assert.match(await evidence.diff(prior, candidate, []), /repair\uFFFD\.ts/);
    const packet = await packArchivedState({ priorRevision: prior, candidateRevision: candidate, findings: [{ id: 'F1', summary: 'Needs a fix', location: null }],
      priorReviewComment: 'Request changes.', implementerResponse: 'Fixed.' }, evidence);
    assert.deepEqual(packet.paths, [edited]);
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test('archived packing keeps valid U+FFFD paths when the hunk contains invalid UTF-8 (px-0078.02)', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'px-mixed-encoding-'));
  try {
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
    git('init', '-q'); mkdirSync(join(repo, 'src'));
    const edited = 'src/repair\uFFFD.ts';
    writeFileSync(join(repo, edited), 'base\n');
    git('add', '-A'); git('commit', '-qm', 'base'); const prior = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, edited), Buffer.from('// repair \xff\n', 'latin1'));
    git('add', '-A'); git('commit', '-qm', 'repair'); const candidate = git('rev-parse', 'HEAD');
    const evidence = new GitReviewEvidence(repo);
    const input = { priorRevision: prior, candidateRevision: candidate, findings: [{ id: 'F1', summary: 'Needs a fix', location: null }],
      priorReviewComment: 'Request changes.', implementerResponse: 'Fixed.' };
    const missionRange = { approved: { baseline: prior, revision: prior }, candidate: { baseline: prior, revision: candidate } };
    for (const range of [undefined, missionRange]) {
      const { paths, request } = await packArchivedState({ ...input, missionRange: range }, evidence);
      const state = request.state as { diff: string; changedPaths: string[]; candidateSourceExcerpts: Record<string, { text: string }[]> };
      assert.deepEqual(paths, [edited]);
      assert.deepEqual(state.changedPaths, [edited]);
      assert.match(state.diff, /\+\/\/ repair \uFFFD/);
      assert.equal(state.candidateSourceExcerpts[edited][0].text, '// repair \uFFFD\n');
    }
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
