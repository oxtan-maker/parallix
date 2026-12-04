// The cohort tools have no suite of their own: these cases cover recounting and output guards (px-0078.02).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { assertExternalOutput, manifestRevisions, recountPaired, recountRetained, writeExternalReport } from '../../../tools/review-classification/cohort-summary.js';

const pass = (rows: Record<string, unknown>[], total: unknown) => ({ offline: false, total, cases: rows });

test('recounting an interrupted pass keeps the frozen denominator (px-0078.02)', () => {
  const summary = recountRetained(pass([{ id: 'a', route: 'clear', packetHash: 'h', members: [] }], 20));
  assert.equal(summary.total, 20);
  assert.equal((summary as { oneGeneralApproval: { decided: number; decidedPercent: number } }).oneGeneralApproval.decided, 1);
  assert.equal((summary as { oneGeneralApproval: { decidedPercent: number } }).oneGeneralApproval.decidedPercent, 5);
});

test('recounting separates observed reviewer routes from cases a pass never reached (px-0078.02)', () => {
  const summary = recountRetained(pass([{ id: 'a', route: 'clear' }, { id: 'b', route: 'reviewer' }, { id: 'c', route: 'implementer' }], 20)) as {
    oneGeneralApproval: { generalReview: number; unreached: number; decided: number };
    twoIndependentApprovals: { generalReview: number; unreached: number; decided: number; approvalContributions: number } };
  assert.deepEqual(summary.oneGeneralApproval, { ...summary.oneGeneralApproval, decided: 2, generalReview: 1, unreached: 17 });
  assert.deepEqual(summary.twoIndependentApprovals, { ...summary.twoIndependentApprovals, decided: 1, approvalContributions: 1, generalReview: 2, unreached: 17 });
});

test('a pass which never ran names each skipped case and its reason (px-0078.02)', () => {
  const summary = recountRetained(pass([{ id: 'a', skipped: 'decision-provider-unavailable' }, { id: 'b', skipped: 'decision-provider-unavailable' }, { id: 'c', route: 'clear' }], 3)) as {
    skipped?: Record<string, number>; oneGeneralApproval: { unreached: number } };
  assert.deepEqual(summary.skipped, { 'decision-provider-unavailable': 2 });
  assert.equal(summary.oneGeneralApproval.unreached, 2);
  assert.equal('skipped' in (recountRetained(pass([{ id: 'a', route: 'clear' }], 1))), false, 'a complete pass has no skipped key');
});

test('recounting refuses paired, unfrozen and foreign reports (px-0078.02)', () => {
  assert.throws(() => recountRetained(pass([{ id: 'a', before: {}, after: {} }], 20)), /paired report/);
  assert.throws(() => recountRetained(pass([{ id: 'a' }], undefined)), /frozen total/);
  assert.throws(() => recountRetained(pass([{ id: 'a' }, { id: 'b' }], 1)), /frozen total/);
  assert.throws(() => recountRetained({ cases: [{ route: 'clear' }] }), /Not a single retained pass/);
});

test('experiment output stays outside the repository and off its inputs, including aliases (px-0078.02)', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'px-cohort-guard-')));
  try {
    const repo = path.join(root, 'repo'), outside = path.join(root, 'outside');
    await fs.mkdir(path.join(repo, 'tools'), { recursive: true }); await fs.mkdir(outside);
    const manifest = path.join(repo, 'tools', 'cohort.json');
    await fs.writeFile(manifest, 'frozen');
    await assert.doesNotReject(assertExternalOutput(path.join(outside, 'out.json'), repo, [manifest]));
    await assert.rejects(assertExternalOutput(manifest, repo, []), /outside the repository/);
    await fs.writeFile(path.join(outside, 'in.json'), 'input');
    await assert.rejects(assertExternalOutput(path.join(outside, 'in.json'), repo, [path.join(outside, 'in.json')]), /overwrite its input/);
    // A symlinked file, a symlinked parent directory and a hard link all reach the frozen input.
    await fs.symlink(manifest, path.join(outside, 'link.json'));
    await fs.symlink(path.join(repo, 'tools'), path.join(outside, 'dir'));
    await fs.link(path.join(outside, 'in.json'), path.join(outside, 'hard.json'));
    for (const alias of [path.join(outside, 'link.json'), path.join(outside, 'dir', 'new.json')]) {
      await assert.rejects(writeExternalReport(alias, repo, [manifest], 'overwritten'), /outside the repository/);
    }
    // A dangling link would make the write create its target inside the repository.
    await fs.symlink(path.join(repo, 'tools', 'created.json'), path.join(outside, 'dangling.json'));
    await fs.symlink(path.join(outside, 'dangling.json'), path.join(outside, 'chain.json'));
    for (const alias of [path.join(outside, 'dangling.json'), path.join(outside, 'chain.json')]) {
      await assert.rejects(writeExternalReport(alias, repo, [manifest], 'overwritten'), /outside the repository/);
    }
    assert.equal(await fs.stat(path.join(repo, 'tools', 'created.json')).catch(() => null), null);
    await assert.rejects(writeExternalReport(path.join(outside, 'hard.json'), repo, [path.join(outside, 'in.json')], 'overwritten'), /overwrite its input/);
    // A hard link to a checkout file which is not among the explicit inputs is refused as well, and the file is untouched.
    const unlisted = path.join(repo, 'tools', 'cohort-20.json');
    await fs.writeFile(unlisted, 'frozen manifest'); await fs.link(unlisted, path.join(outside, 'manifest-link.json'));
    await assert.rejects(writeExternalReport(path.join(outside, 'manifest-link.json'), repo, [], 'overwritten'), /share its file with another name/);
    assert.equal(await fs.readFile(unlisted, 'utf8'), 'frozen manifest');
    // Run from a subdirectory, the tool's checkout root stays protected.
    const toolSrc = path.resolve(import.meta.dirname, '..', '..', '..', 'src');
    await assert.rejects(assertExternalOutput(path.resolve(toolSrc, '..', 'tools', 'review-classification', 'cohort-20.json'), toolSrc, []), /outside the repository/);
    assert.equal(await fs.readFile(unlisted, 'utf8'), 'frozen manifest');
    assert.equal(await fs.readFile(manifest, 'utf8'), 'frozen');
    assert.equal(await fs.readFile(path.join(outside, 'in.json'), 'utf8'), 'input');
    assert.equal(await fs.stat(path.join(repo, 'tools', 'new.json')).catch(() => null), null);
    await writeExternalReport(path.join(outside, 'out.json'), repo, [manifest], 'report');
    assert.equal(await fs.readFile(path.join(outside, 'out.json'), 'utf8'), 'report');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('cohort manifests pin full commit IDs and one subject per case (px-0078.02)', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40), d = 'd'.repeat(40);
  const range = { approved: { baseline: a, revision: b }, candidate: { baseline: c, revision: d } };
  assert.deepEqual(manifestRevisions([{ id: 'x', input: { priorRevision: b, candidateRevision: d, missionRange: range } }]).sort(), [a, b, c, d]);
  assert.throws(() => manifestRevisions([{ id: 'x', input: { priorRevision: b, candidateRevision: 'HEAD' } }]), /not a full commit ID/);
  assert.throws(() => manifestRevisions([{ id: 'x', input: { priorRevision: b, candidateRevision: d, missionRange: { ...range, candidate: { baseline: c, revision: 'main' } } } }]), /not a full commit ID/);
  assert.throws(() => manifestRevisions([{ id: 'x', input: { priorRevision: b, candidateRevision: a, missionRange: range } }]), /disagrees/);
  assert.throws(() => manifestRevisions([{ id: 'x', input: { priorRevision: b, candidateRevision: d } }, { id: 'x', input: { priorRevision: b, candidateRevision: d } }]), /Duplicate/);
});

test('the committed paired report recounts to its retained summaries and a tampered one does not (px-0078.02)', async () => {
  const report = JSON.parse(await fs.readFile(new URL('../../../tools/review-classification/cohort-20-report.json', import.meta.url), 'utf8')) as { passes: { after: { summary: { clear: number } } } };
  const recount = recountPaired(report);
  assert.deepEqual([recount.before.matchesRetained, recount.after.matchesRetained], [true, true]);
  report.passes.after.summary.clear += 1;
  assert.equal(recountPaired(report).after.matchesRetained, false);
  assert.throws(() => recountPaired({ offline: false, total: 20, cases: [{ id: 'a' }], passes: {} }), /Not a paired retained report/);
});
