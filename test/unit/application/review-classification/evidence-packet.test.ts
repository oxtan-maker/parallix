import test from 'node:test';
import assert from 'node:assert/strict';
import { buildEvidencePacket as buildPacket, resolveEvidencePath, sourceWindows } from '../../../../src/application/review-classification/evidence-packet.js';
import type { MeasureBudget } from '../../../../src/application/review-classification/repair-evidence-packet.js';
import type { DecisionRequest } from '../../../../src/application/ports/decision.js';
import { EvidenceOverBudgetError, EvidenceReadError, type ReviewFindingEvidence, type ReviewEvidencePort } from '../../../../src/application/ports/review-evidence.js';

// New boundary: language-neutral packet assembly; review-loop tests own routing effects.
const input: ReviewFindingEvidence = {
  priorRevision: 'a'.repeat(40), candidateRevision: 'b'.repeat(40),
  findings: [{ id: 'F1', summary: 'x.java:1 drops output', location: 'x.java:1' }],
  priorReviewComment: 'Fix `lib/x.java` preserving required output.', implementerResponse: 'Fixed F1 in x.java',
};
// Stand-in for the adapter's token accounting: one token per encoded byte against a fixed ceiling.
const LIMIT = 90_000;
type MeasureBytes = (_request: DecisionRequest) => number;
const encodedBytes: MeasureBytes = request => Buffer.byteLength(JSON.stringify(request));
const budgetOf = (measure: MeasureBytes, limit = LIMIT): MeasureBudget => request => {
  const bytes = measure(request);
  return { requestBytes: bytes, inputTokens: bytes, contextTokens: bytes, maxRequestBytes: limit, maxInputTokens: limit, maxContextTokens: limit, tokenizerModel: 'stub' };
};
const buildEvidencePacket = (evidence: ReviewFindingEvidence, port: ReviewEvidencePort, worktree?: string, measure: MeasureBytes = encodedBytes, limit = LIMIT) =>
  buildPacket(evidence, port, worktree, budgetOf(measure, limit));
const omissionsOf = (request: DecisionRequest) => (request.state as { contextOmissions: string[] }).contextOmissions.join('\n');
const repository: ReviewEvidencePort = {
  tree: async () => ['lib/x.java'], source: async () => 'return output;\n',
  diff: async () => '+++ b/lib/x.java\n@@ -1 +1 @@\n-return null;\n+return output;\n',
  mainCommits: async () => [],
  missionInterdiff: async () => ({ diff: '', paths: [] }),
  changedPaths: async () => [], mergeBase: async () => 'base', subjects: async () => [],
};

test('mechanical evidence resolves unique basenames across languages without substitution (TASK-2658)', () => {
  for (const extension of ['java', 'cpp', 'py', 'rs', 'sh']) {
    assert.equal(resolveEvidencePath(`x.${extension}`, [`lib/x.${extension}`]), `lib/x.${extension}`);
  }
  assert.equal(resolveEvidencePath('x.java', ['a/x.java', 'b/x.java']), null);
  assert.equal(resolveEvidencePath('x.js', ['x.ts']), null);
});

test('packet retains actual review and response with complete cited files at pinned revisions', async () => {
  const reads: string[] = [];
  const packet = await buildEvidencePacket(input, { ...repository, source: async (revision, path) => {
    reads.push(`${revision}:${path}`); return 'return output;\n';
  } });
  assert.deepEqual(reads, [`${input.candidateRevision}:lib/x.java`]);
  const state = packet.request.state as Record<string, unknown>;
  assert.equal(state.priorReviewComment, input.priorReviewComment);
  assert.equal(state.implementerResponse, input.implementerResponse);
  assert.match(JSON.stringify(state.candidateSourceExcerpts), /return output/);
});

test('thin evidence is sent with declared omissions instead of falling back (TASK-2675)', async () => {
  const empty = await buildEvidencePacket({ ...input, priorReviewComment: '', implementerResponse: '', humanFeedback: 'Also fix the null path.' }, repository);
  assert.match(omissionsOf(empty.request), /Prior review comment: none retained/);
  assert.match(omissionsOf(empty.request), /Implementer response: none retained/);
  assert.equal((empty.request.state as Record<string, unknown>).humanFeedback, 'Also fix the null path.');
  const ambiguous = await buildEvidencePacket(input, { ...repository, tree: async () => ['a/x.java', 'b/x.java'] });
  assert.match(omissionsOf(ambiguous.request), /F1: cited path x\.java is missing or ambiguous/);
  assert.match(omissionsOf(ambiguous.request), /No cited file resolved/);
  assert.deepEqual(ambiguous.paths, []);
  const unreadable = await buildEvidencePacket(input, { ...repository, source: async () => { throw new Error('missing'); } });
  assert.match(omissionsOf(unreadable.request), /lib\/x\.java: source unavailable/);
  const noRepository = await buildEvidencePacket(input, { ...repository, tree: async () => { throw new Error('offline'); } });
  assert.match(omissionsOf(noRepository.request), /Repository tree unavailable/);
});

test('bounded windows disclose omissions and do not claim resolved dependencies', () => {
  const source = Array.from({ length: 1000 }, (_, i) => `line ${i + 1}\n`).join('');
  const result = sourceWindows(source, [400], [], []);
  assert.deepEqual(result.excerpts.map(e => [e.startLine, e.endLine]), [[370, 430]]);
  assert.deepEqual(result.omissions, ['Omitted lines 1-369', 'Omitted lines 431-1000']);
  assert.match(result.excerpts[0].boundary!, /no complete-function claim/);
});

test('absolute citations resolve only inside the supplied worktree and retain line hints', async () => {
  const source = Array.from({ length: 1000 }, (_, i) => `line ${i + 1} ${'x'.repeat(200)}\n`).join('');
  const absolute = { ...input, findings: [{ id: 'F1', summary: 'drops output', location: '/repo/mission/lib/x.java:400' }],
    priorReviewComment: 'at runSmoke (/repo/mission/lib/x.java:400:14)', implementerResponse: 'Fixed F1' };
  const port = { ...repository, source: async () => source, diff: async () => '' } satisfies NonNullable<Parameters<typeof buildEvidencePacket>[1]>;
  const packet = await buildEvidencePacket(absolute, port, '/repo/mission/');
  assert.deepEqual(packet.paths, ['lib/x.java']);
  assert.match(JSON.stringify(packet.request.state), /"startLine":370,"endLine":430/);
  assert.equal((packet.request.state as Record<string, unknown>).priorReviewComment, absolute.priorReviewComment);
  const fileUrl = { ...absolute, findings: [{ ...absolute.findings[0], location: `file://${absolute.findings[0].location}` }],
    priorReviewComment: 'at file:///repo/mission/lib/x.java:400:14' };
  const urlPacket = await buildEvidencePacket(fileUrl, port, '/repo/mission');
  assert.deepEqual(urlPacket.paths, ['lib/x.java']);
  assert.match(JSON.stringify(urlPacket.request.state), /"startLine":370,"endLine":430/);
  for (const root of [undefined, '/foreign/mission', '/repo/miss']) {
    const foreign = await buildEvidencePacket(absolute, port, root);
    assert.deepEqual(foreign.paths, []);
    assert.match(omissionsOf(foreign.request), /missing or ambiguous/);
  }
});

test('source windows retain every line boundary without regex backtracking', () => {
  const result = sourceWindows('first\nsecond\nthird', [2], [], []);
  assert.deepEqual(result.excerpts.map(e => [e.startLine, e.endLine, e.text]), [[1, 3, 'first\nsecond\nthird']]);
  assert.deepEqual(result.omissions, []);
});

test('oversized evidence degrades to bounded packets that declare omissions (TASK-2675)', async () => {
  const huge = await buildEvidencePacket({ ...input, priorReviewComment: 'lib/x.java '.repeat(20000) }, repository);
  assert.match(omissionsOf(huge.request), /Free text truncated to fit the packet budget/);
  const uncited = { ...input, findings: [{ id: 'F1', summary: 'x.java fails', location: null }], priorReviewComment: 'Fix lib/x.java', implementerResponse: 'Fixed F1' };
  const result = await buildEvidencePacket(uncited, { ...repository, diff: async () => '', source: async () => 'x'.repeat(100000) });
  assert.match(omissionsOf(result.request), /lib\/x\.java:/);
  const state = result.request.state as { candidateSourceExcerpts: Record<string, unknown> };
  assert.ok(Object.keys(state.candidateSourceExcerpts).length === 0 || encodedBytes(result.request) <= LIMIT);
});

test('the last-resort packet still respects the measured budget (TASK-2675)', async () => {
  const many = Array.from({ length: 40 }, (_, i) => ({ id: `F${i}`, summary: `x.java finding ${i} ${'word '.repeat(6000)}`, location: null }));
  const packet = await buildEvidencePacket({ ...input, findings: many, priorReviewComment: 'lib/x.java', humanFeedback: 'note '.repeat(10000) },
    { ...repository, source: async () => 'x'.repeat(100000), diff: async () => '' });
  assert.ok(encodedBytes(packet.request) <= LIMIT, `${encodedBytes(packet.request)} bytes`);
  assert.match(omissionsOf(packet.request), /truncated to fit the packet budget/);
});

test('packet budget uses the measured encoded request size and degrades stepwise (TASK-2675)', async () => {
  const source = Array.from({ length: 1000 }, (_, i) => `line ${i + 1} ${'x'.repeat(40)}\n`).join('');
  const port = { ...repository, source: async () => source } satisfies NonNullable<Parameters<typeof buildEvidencePacket>[1]>;
  const sizes: number[] = [];
  const everything = await buildEvidencePacket(input, port, undefined, request => { sizes.push(1); return encodedBytes(request); });
  assert.ok(sizes.length >= 1);
  const wholeFile = await buildEvidencePacket(input, port, undefined, () => 1);
  assert.match(JSON.stringify(wholeFile.request.state), /line 1000/);
  const windowed = await buildEvidencePacket(input, port, undefined, request => JSON.stringify(request).includes('line 1000 ') ? LIMIT + 1 : 1);
  assert.doesNotMatch(JSON.stringify(windowed.request.state), /line 1000 /);
  assert.match(omissionsOf(windowed.request), /Omitted lines/);
  const nothing = await buildEvidencePacket(input, port, undefined, () => LIMIT + 1);
  assert.deepEqual(nothing.paths, []);
  assert.match(omissionsOf(nothing.request), /no selectable window within the packet budget/);
  assert.match(JSON.stringify((nothing.request.state as { coverage: string }).coverage), /No source excerpts supplied/);
  assert.ok(everything.paths.length >= 1);
});

test('selected-choice routing retains fixed resolved and unresolved boundaries', async () => {
  const { classifyFindings } = await import('../../../../src/application/review-classification/routing-policy.js');
  const route = (selected: string, score: number) => classifyFindings({
    provider: 'test', model: 'test', answers: { resolution: {
      type: 'choice', selected, probabilities: { [selected]: score }, confidence: 1,
    } },
  });
  assert.equal(route('addresses', 0.52).route, 'clear');
  assert.equal(route('addresses', 0.519).route, 'reviewer');
  assert.equal(route('does_not_address', 0.89).route, 'implementer');
  assert.equal(route('does_not_address', 0.889).route, 'reviewer');
  assert.equal(route('does_not_address', 0.88).route, 'reviewer', 'TASK-2641 F2 recorded incorrect return remains screened');
  assert.equal(route('does_not_address', 0.8).route, 'reviewer', 'TASK-2580 F4 recorded incorrect return remains screened');
  assert.equal(route('addresses', 0.51).route, 'reviewer', 'TASK-2544 borderline incorrect clear is screened');
  assert.equal(route('does_not_address', 0.89).route, 'implementer', 'TASK-2580 unresolved signal is retained');
  assert.equal(route('insufficient_evidence', 1).route, 'reviewer');
  assert.equal(route('addresses', Number.NaN).route, 'reviewer');
});

test('both known TASK-2599 safety failures retain reviewer escalation at frozen thresholds', async () => {
  const { classifyFindings } = await import('../../../../src/application/review-classification/routing-policy.js');
  // Frozen complete-files responses: archive request hashes 7c2d5273… and 88321026….
  // These lock interpretation of the real safety signals, not model determinism.
  for (const probabilities of [
    { addresses: 0.24, insufficient_evidence: 0.73, does_not_address: 0.03 },
    { addresses: 0.37, insufficient_evidence: 0.62, does_not_address: 0.01 },
  ]) {
    assert.equal(classifyFindings({ provider: 'openrouter', model: 'typesafe/jev-1.13-20260917', answers: {
      resolution: { type: 'choice', selected: 'insufficient_evidence', probabilities, confidence: 0.59 },
    } }).route, 'reviewer');
  }
});

// Adapter tests own token-accounting correctness; this suite owns packing against its typed budget.
const repairBudget: MeasureBudget = (request: DecisionRequest) => {
  const bytes = Buffer.byteLength(JSON.stringify(request));
  return { requestBytes: bytes, inputTokens: bytes, contextTokens: bytes,
    maxRequestBytes: 1_000_000, maxInputTokens: 8000, maxContextTokens: 8000, tokenizerModel: 'packing-contract-double' };
};

test('repair packing preserves every hunk and includes changed files absent from the log (TASK-2692)', async () => {
  const diff = '--- a/lib/x.java\n+++ b/lib/x.java\n@@ -1 +1 @@\n-old\n+fixed\n'
    + '--- a/lib/uncited.rs\n+++ b/lib/uncited.rs\n@@ -1800 +1800 @@\n-broken\n+repaired\n';
  const reads: string[] = [];
  const packet = await buildPacket(input, { ...repository,
    tree: async () => ['lib/x.java', 'lib/uncited.rs'],
    diff: async (_before, _after, paths) => { assert.deepEqual(paths, [], 'full repair range, not just cited paths'); return diff; },
    source: async (revision, path) => { reads.push(`${revision}:${path}`); return `${path} at ${revision}\n`; },
  }, undefined, repairBudget, true);
  const state = packet.request.state as Record<string, unknown>;
  assert.equal(state.repairDiff, diff);
  assert.deepEqual(state.changedPaths, ['lib/uncited.rs', 'lib/x.java']);
  assert.equal(reads.length, 4, 'both pinned revisions of each changed file');
  assert.match(JSON.stringify(state.sourcePairs), /uncited\.rs/);
  assert.deepEqual(state.contextOmissions, []);
});

test('token pressure drops optional source pairs without truncating the repair diff (TASK-2692)', async () => {
  const diff = '--- a/lib/x.java\n+++ b/lib/x.java\n@@ -1900 +1900 @@\n-old\n+fixed-last-hunk\n';
  const packet = await buildPacket(input, { ...repository, diff: async () => diff,
    source: async () => 'huge optional context\n'.repeat(1000) }, undefined, repairBudget, true);
  const state = packet.request.state as Record<string, unknown>;
  assert.equal(state.repairDiff, diff);
  assert.deepEqual(state.sourcePairs, []);
  assert.match(omissionsOf(packet.request), /complete source pair omitted; repair diff coverage is declared separately/);
  assert.ok(repairBudget(packet.request).contextTokens <= 8000);
});

test('mandatory repair evidence that cannot fit refuses a partial decision packet (TASK-2692)', async () => {
  await assert.rejects(buildPacket({ ...input, findings: input.findings.map(f => ({ ...f, summary: 'mandatory finding'.repeat(2000) })) }, { ...repository,
    diff: async () => '--- a/lib/x.java\n+++ b/lib/x.java\n+change',
  }, undefined, repairBudget, true), /Mandatory obligations.*exceed/);
});

test('repair packing retains deletions, additions and explicitly cited unchanged context (TASK-2692)', async () => {
  const diff = '--- a/deleted.py\n+++ /dev/null\n@@ -1 +0,0 @@\n-deleted\n'
    + '--- /dev/null\n+++ b/added.rb\n@@ -0,0 +1 @@\n+added\n';
  const packet = await buildPacket({ ...input, findings: [{ ...input.findings[0], summary: 'x.java fails through lib/helper.c' }] }, { ...repository,
    tree: async revision => revision === input.priorRevision ? ['deleted.py', 'lib/helper.c'] : ['added.rb', 'lib/helper.c'],
    source: async (_revision, path) => path, diff: async () => diff,
  }, undefined, repairBudget, true);
  const pairs = (packet.request.state as { sourcePairs: { path: string; before: string | null; after: string | null }[] }).sourcePairs;
  assert.equal(pairs.find(p => p.path === 'deleted.py')?.after, null);
  assert.equal(pairs.find(p => p.path === 'added.rb')?.before, null);
  assert.ok(pairs.some(p => p.path === 'lib/helper.c'));
  assert.equal(pairs.length, 3);
});


test('repair packing keeps a complete candidate file under pressure from the prior revision (TASK-2692)', async () => {
  const packet = await buildPacket(input, { ...repository,
    source: async revision => revision === input.priorRevision ? 'large old file'.repeat(1000) : 'complete repaired file',
  }, undefined, repairBudget, true);
  const pairs = (packet.request.state as { sourcePairs: { before: string | null; after: string; coverage: string }[] }).sourcePairs;
  assert.equal(pairs.length, 1);
  assert.equal(pairs[0].before, null);
  assert.equal(pairs[0].after, 'complete repaired file');
  assert.match(pairs[0].coverage, /prior whole file omitted, not absent/);
  assert.deepEqual((packet.request.state as { contextOmissions: string[] }).contextOmissions, []);
});

test('a packet within the token budget but over the former 90000-byte limit is not degraded (TASK-2704)', async () => {
  const source = Array.from({ length: 1500 }, (_, i) => `line ${i + 1} ${'x'.repeat(80)}\n`).join('');
  const bigDiff = '+++ b/lib/x.java\n@@ -1 +1 @@\n' + '-old\n+new\n'.repeat(3000);
  const longComment = `Fix lib/x.java ${'preserve required output. '.repeat(1000)}`;
  const budget: MeasureBytes = encodedBytes;
  const packet = await buildEvidencePacket({ ...input, priorReviewComment: longComment }, { ...repository, source: async () => source, diff: async () => bigDiff },
    undefined, budget, 1_000_000);
  const state = packet.request.state as { candidateSourceExcerpts: Record<string, { text: string }[]>; priorReviewComment: string; diff: string; coverage: string };
  assert.ok(encodedBytes(packet.request) > LIMIT, `${encodedBytes(packet.request)} bytes`);
  assert.equal(state.candidateSourceExcerpts['lib/x.java'][0].text, source, 'complete file, no 6000-byte window');
  assert.equal(state.priorReviewComment, longComment, 'no 12000-character cut');
  assert.equal(state.diff, bigDiff, 'no 15000-byte diff cap');
  assert.doesNotMatch(omissionsOf(packet.request), /truncated|Omitted|exceeds/);
  assert.match(state.coverage, /Complete referenced files/);
});

test('real token-budget pressure still degrades with declared omissions (TASK-2704)', async () => {
  const source = Array.from({ length: 1500 }, (_, i) => `line ${i + 1} ${'x'.repeat(80)}\n`).join('');
  const packet = await buildEvidencePacket(input, { ...repository, source: async () => source }, undefined, encodedBytes, 20_000);
  assert.match(omissionsOf(packet.request), /Omitted lines/);
  assert.ok(encodedBytes(packet.request) <= 20_000);
});

test('a failed repository read is declared as lost evidence instead of escaping (TASK-2704)', async () => {
  const oversize = new EvidenceReadError('git diff output exceeds the read limit', true);
  const packet = await buildEvidencePacket(input, { ...repository, diff: async () => { throw oversize; }, source: async () => { throw oversize; } });
  assert.match(omissionsOf(packet.request), /Diff unavailable/);
  assert.match(omissionsOf(packet.request), /source unavailable/);
  await assert.rejects(buildPacket(input, { ...repository, diff: async () => { throw oversize; } }, undefined, repairBudget, true), EvidenceReadError);
  await assert.rejects(buildPacket(input, { ...repository, tree: async () => { throw new Error('boom'); } }, undefined, repairBudget, true), EvidenceReadError);
  await assert.rejects(buildPacket({ ...input, findings: input.findings.map(f => ({ ...f, summary: 'mandatory finding'.repeat(2000) })) }, { ...repository,
    diff: async () => '--- a/lib/x.java\n+++ b/lib/x.java\n+change' }, undefined, repairBudget, true), EvidenceOverBudgetError);
});

test('a rebased repair is compared as a baseline-relative mission interdiff (TASK-2704)', async () => {
  const polluted = Array.from({ length: 400 }, (_, i) => `--- a/main-only-${i}.ts\n+++ b/main-only-${i}.ts\n@@ -1 +1 @@\n-a\n+b\n`).join('');
  const range = { approved: { baseline: 'c'.repeat(40), revision: input.priorRevision }, candidate: { baseline: 'd'.repeat(40), revision: input.candidateRevision } } satisfies { readonly approved: import("../../../../src/application/ports/review-evidence.js").MissionRevision; readonly candidate: import("../../../../src/application/ports/review-evidence.js").MissionRevision; };
  const calls: unknown[] = [];
  const repo: ReviewEvidencePort = { ...repository, diff: async () => polluted,
    missionInterdiff: async (before, after) => {
      calls.push([before, after]);
      return { diff: '-return null;\n+return output;\n', paths: ['lib/x.java'] };
    } };
  await assert.rejects(buildPacket(input, repo, undefined, repairBudget, true), EvidenceOverBudgetError, 'the two-dot range alone exceeds the budget');
  const packet = await buildPacket({ ...input, missionRange: range }, repo, undefined, repairBudget, true);
  const state = packet.request.state as { repairDiff: string; changedPaths: string[]; repairComparison: string };
  assert.deepEqual(calls, [[range.approved, range.candidate]]);
  assert.equal(state.repairDiff, '-return null;\n+return output;\n');
  assert.deepEqual(state.changedPaths, ['lib/x.java']);
  assert.match(state.repairComparison, /changes made only on main are excluded/);
  assert.match(state.repairComparison, /rebase-induced and conflict-resolution changes appear in this diff/);
  const sameBase = await buildPacket({ ...input, missionRange: { ...range, candidate: { ...range.candidate, baseline: range.approved.baseline } } }, repo, undefined, repairBudget, true);
  assert.doesNotMatch((sameBase.request.state as { repairComparison: string }).repairComparison, /rebase-induced/);
});

test('archived packing retains small files, staged basename expansion and mandatory budgets (TASK-2716)', async () => {
  const { packArchivedState, buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const source = 'small file without any lexical anchor\n';
  const packet = await packArchivedState(input, { ...repository, source: async () => source });
  assert.equal((packet.request.state as { candidateSourceExcerpts: Record<string, { text: string }[]> }).candidateSourceExcerpts['lib/x.java'][0].text, source);
  assert.deepEqual((await packArchivedState({ ...input, priorReviewComment: 'Fix x.java' }, repository)).paths, ['lib/x.java']);
  await assert.rejects(buildArchivedEvidencePacket(input, repository, budgetOf(() => 100, 1)), EvidenceOverBudgetError);
  await assert.rejects(buildArchivedEvidencePacket(input, { ...repository, tree: async revision => {
    if (revision === input.priorRevision) { throw new Error('missing'); }
    return ['lib/x.java'];
  } }, budgetOf(() => 1)), /Pinned prior revision unavailable/);
  await assert.rejects(packArchivedState(input, { ...repository, source: async () => { throw new EvidenceReadError('missing source'); } }), EvidenceReadError);
});

test('production retains complete diff and tokenizer refuses oversized obligations (TASK-2716, TASK-2732)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const packet = await buildArchivedEvidencePacket(input, { ...repository, diff: async () => 'x'.repeat(15001) }, budgetOf(() => 1));
  assert.equal((packet.request.state as { diff: string }).diff, 'x'.repeat(15001));
  assert.match((packet.request.state as { coverage: string }).coverage, /^Complete selected candidate files supplied/);
  assert.match((packet.request.state as { coverage: string }).coverage, /Do not assume missing evidence/);
  assert.equal((packet.request.state as Record<string, unknown>).omissionNotice, undefined);
  await assert.rejects(buildArchivedEvidencePacket({ ...input, implementerResponse: 'mandatory '.repeat(10000) }, repository, budgetOf(encodedBytes)), EvidenceOverBudgetError);
});

test('production uses mission interdiff and main-fix provenance (TASK-2732)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  let called = false;
  const range = { approved: { baseline: 'old-base', revision: input.priorRevision }, candidate: { baseline: 'new-base', revision: input.candidateRevision } } satisfies { readonly approved: import("../../../../src/application/ports/review-evidence.js").MissionRevision; readonly candidate: import("../../../../src/application/ports/review-evidence.js").MissionRevision; };
  const packet = await buildArchivedEvidencePacket({ ...input, missionRange: range }, { ...repository,
    missionInterdiff: async () => { called = true; return { diff: '+repair', paths: ['lib/x.java'] }; },
    mainCommits: async () => [{ revision: 'main-fix', paths: ['lib/x.java'], diff: '+fixed-by-main' }],
    diff: async () => '+main-only',
  } as ReviewEvidencePort, budgetOf(() => 1));
  assert.equal(called, true);
  const state = JSON.stringify(packet.request.state);
  assert.match(state, /old-base/); assert.match(state, /new-base/);
  assert.match(state, /fixed-by-main/); assert.equal((packet.request.state as { diff: string }).diff, '+repair');
});

test('production retains uncited repair paths and hunks (TASK-2732)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const path = 'test/lib/test-cpu-budgets.json';
  const packet = await buildArchivedEvidencePacket(input, { ...repository,
    tree: async () => ['lib/x.java', path],
    diff: async (_a, _b, paths) => paths.length ? '' : '+++ b/' + path + '\n@@ -1 +1 @@\n+uncited-repair',
  }, budgetOf(() => 1));
  assert.ok(packet.paths.includes(path)); assert.match(JSON.stringify(packet.request.state), /uncited-repair/);
  const rebased = await buildArchivedEvidencePacket({ ...input, missionRange: {
    approved: { baseline: 'old-base', revision: input.priorRevision }, candidate: { baseline: 'new-base', revision: input.candidateRevision },
  } }, { ...repository, tree: async () => ['lib/x.java', path],
    missionInterdiff: async () => ({ diff: '+uncited-interdiff-repair', paths: [path] }),
    diff: async () => { return assert.fail('plain range must not replace mission interdiff'); },
  }, budgetOf(() => 1));
  assert.ok(rebased.paths.includes(path));
  assert.match(JSON.stringify(rebased.request.state), /uncited-interdiff-repair/);
});

test('production admits large packets solely by tokenizer budget (TASK-2732)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const diff = '+++ b/lib/x.java\n@@ -1 +1 @@\n+' + 'repair '.repeat(16000);
  const packet = await buildArchivedEvidencePacket(input, { ...repository, source: async () => 'source '.repeat(16000), diff: async () => diff }, budgetOf(() => 1));
  assert.equal((packet.request.state as { diff: string }).diff, diff);
  assert.match(JSON.stringify(packet.request.state), /source source/);
});

test('production drops whole files largest-token-first and retains mandatory hunks (TASK-2732)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const port = { ...repository, tree: async () => ['lib/x.java', 'short.rs', 'long.ts'],
    diff: async () => 'diff --git a/short.rs b/short.rs\n--- a/short.rs\n+++ b/short.rs\n@@ -1 +1 @@\n+short-repair\ndiff --git a/long.ts b/long.ts\n--- a/long.ts\n+++ b/long.ts\n@@ -1 +1 @@\n+long-repair',
    source: async (_revision: string, path: string) => path === 'short.rs' ? 'costly' : path === 'long.ts' ? 'cheap'.repeat(300) : 'cited',
  } satisfies NonNullable<Parameters<typeof buildArchivedEvidencePacket>[1]>;
  const measure: MeasureBudget = request => {
    const excerpts = (request.state as { candidateSourceExcerpts: Record<string, unknown> }).candidateSourceExcerpts;
    const tokens = 10 + (excerpts?.['short.rs'] ? 100 : 0) + (excerpts?.['long.ts'] ? 20 : 0);
    return { requestBytes: 1, maxRequestBytes: 1, inputTokens: tokens, contextTokens: tokens, maxInputTokens: 40, maxContextTokens: 40, tokenizerModel: 'non-byte-token-double' };
  };
  const packet = await buildArchivedEvidencePacket(input, port, measure);
  assert.deepEqual(packet.paths, ['lib/x.java', 'long.ts']);
  assert.match(omissionsOf(packet.request), /short.rs: complete candidate file omitted by token budget/);
  assert.match((packet.request.state as { coverage: string }).coverage, /omissions are listed in state/);
  assert.doesNotMatch((packet.request.state as { coverage: string }).coverage, /Complete selected candidate files supplied/);
  assert.match((packet.request.state as { diff: string }).diff, /short-repair/);
  assert.match((packet.request.state as { diff: string }).diff, /long-repair/);
  await assert.rejects(buildArchivedEvidencePacket(input, port, budgetOf(() => 2, 1)), EvidenceOverBudgetError);
});

test('production labels missing baselines and propagates typed diff read errors (TASK-2732)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const packet = await buildArchivedEvidencePacket(input, repository, budgetOf(() => 1));
  assert.match((packet.request.state as { repairComparison: string }).repairComparison, /Missing review baselines: plain revision comparison/);
  const failure = new EvidenceReadError('typed diff read failed');
  await assert.rejects(buildArchivedEvidencePacket(input, { ...repository, diff: async () => { throw failure; } }, budgetOf(() => 1)), error => error === failure);
});

test('production repair and archived packets omit large diffs with path and line counts (TASK-2751)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const { buildRepairEvidencePacket } = await import('../../../../src/application/review-classification/repair-evidence-packet.js');
  const diff = 'diff --git a/lib/x.java b/lib/x.java\n--- a/lib/x.java\n+++ b/lib/x.java\n@@ -1 +1 @@\n-old\n+' + 'large '.repeat(10000) + '\n';
  const measure: MeasureBudget = request => { const tokens = JSON.stringify(request).length; return { requestBytes: tokens, inputTokens: tokens, contextTokens: tokens,
    maxRequestBytes: 1000000, maxInputTokens: 6000, maxContextTokens: 6000, tokenizerModel: 'stub' }; };
  for (const build of [buildArchivedEvidencePacket, buildRepairEvidencePacket]) {
    const packet = await build(input, { ...repository, diff: async () => diff, source: async () => 'context '.repeat(10000) }, measure);
    const state = packet.request.state as Record<string, unknown>;
    assert.deepEqual(state.omittedDiffs, [{ path: 'lib/x.java', added: 1, removed: 1 }]);
    assert.match(String(state.omissionNotice), /not shown/);
    assert.ok(measure(packet.request).inputTokens <= 6000);
  }
});

test('omission instructions are conditional across panel, repair and weakening questions (TASK-2751 F1)', async () => {
  const { PANEL_QUESTIONS } = await import('../../../../src/application/review-classification/panel-questions.js');
  const { REPAIR_RESOLUTION_QUESTION } = await import('../../../../src/application/review-classification/repair-evidence-packet.js');
  const { WEAKENING_QUESTION, WEAKENING_V5 } = await import('../../../../src/application/review-classification/weakening-policy.js');
  for (const question of [...Object.values(PANEL_QUESTIONS), REPAIR_RESOLUTION_QUESTION, WEAKENING_QUESTION, WEAKENING_V5]) {
    assert.match(question.instructions, /When the state lists omissions, that evidence was not shown/);
    assert.doesNotMatch(question.instructions, /Omitted changes were not shown/);
  }
});

test('source windows keep mixed line endings and long unterminated lines (TASK-2746)', () => {
  for (const ending of ['\r\n', '\r', '\n', '\v', '\f', '\x1c', '\x1d', '\x1e', '\x85', '\u2028', '\u2029']) {
    const source = `first${ending}${ending}last`;
    assert.deepEqual(sourceWindows(source, [2], [], []).excerpts.map(e => [e.startLine, e.endLine, e.text]), [[1, 3, source]]);
  }
  const source = 'x'.repeat(100000);
  assert.equal(sourceWindows(source, [1], [], []).excerpts[0].text, source);
});

test('oversized archived evidence batch reduction bounds full-state counts (px-0022)', async () => {
  const { oversizedClassifierEvidence, countingEvidenceBudget } = await import('../../../helpers/oversized-classifier-evidence.js');
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const fixture = oversizedClassifierEvidence();
  const counter = countingEvidenceBudget();
  const packet = await buildArchivedEvidencePacket({ ...input, priorReviewComment: fixture.paths.join(' '), implementerResponse: 'Fixed F1' }, fixture.repository, counter.measure);
  assert.equal(fixture.paths.length, 348);
  assert.equal(fixture.diff.length, 1_275_250);
  assert.ok(counter.counts.fullState <= 35, `full-state calls ${counter.counts.fullState}; parent 350, bound 35`);
  assert.ok(counter.counts.largestFullState < 200_000, 'reduce before the first full-state exact count');
  assert.ok(counter.measure(packet.request).contextTokens <= 30000);
});

test('small exact-fitting evidence survives estimate overshoot without source sizing (px-0022)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  let calls = 0;
  const measure: MeasureBudget = request => { calls++; return { ...budgetOf(() => 1, 10)(request), maxRequestBytes: 1_000_000 }; };
  const packet = await buildArchivedEvidencePacket(input, { ...repository, source: async () => 'compressible '.repeat(1000) }, measure);
  assert.deepEqual(packet.paths, ['lib/x.java']);
  assert.equal(calls, 1, 'exact admission precedes all optional sizing');
  assert.deepEqual((packet.request.state as { contextOmissions: string[] }).contextOmissions, []);
});

test('large estimate undershoot exact-checks successive batches and retains mandatory provenance (px-0022)', async () => {
  const { buildArchivedEvidencePacket } = await import('../../../../src/application/review-classification/archived-packing.js');
  const paths = Array.from({ length: 20 }, (_, i) => `src/evidence-${i}.ts`);
  const measure: MeasureBudget = request => ({ ...budgetOf(encodedBytes, 200_000)(request), maxRequestBytes: 1_000_000 });
  const packet = await buildArchivedEvidencePacket({ ...input, priorReviewComment: paths.join(' '), missionRange: {
    approved: { baseline: 'base-a', revision: input.priorRevision }, candidate: { baseline: 'base-b', revision: input.candidateRevision },
  } }, { ...repository, tree: async () => paths, source: async () => 'x'.repeat(20_000),
    missionInterdiff: async () => ({ diff: '+repair', paths }),
    mainCommits: async () => [{ revision: 'main-fix', paths: [paths[0]], diff: '+main repair' }],
  }, measure);
  const state = packet.request.state as Record<string, unknown>;
  assert.ok(measure(packet.request).inputTokens <= 200_000);
  assert.ok(packet.paths.length > 0 && packet.paths.length < 20);
  assert.equal((state.contextOmissions as string[]).length, 20 - packet.paths.length);
  for (const path of paths) { assert.equal(packet.paths.includes(path), !omissionsOf(packet.request).includes(`${path}:`)); }
  assert.deepEqual(state.findings, input.findings);
  assert.match(JSON.stringify(state.mainCommits), /main-fix/);
  assert.match(JSON.stringify(state.missionRange), /base-a/);
  assert.equal(state.diff, '+repair');
});
