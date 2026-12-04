/**
 * Held-out re-review evaluation through the current production path: archived packing, panel
 * admission and the three-question panel. Historical dispositions never enter a request.
 * No Mission state, publication, database or telemetry is touched.
 *
 * Run from a checkout which holds the pinned commits:
 *   node --import tsx tools/review-classification/validate-cases.ts \
 *     --input tools/review-classification/cohort-20.json --output <external JSON> [--offline]
 * --offline builds and admits every packet without a provider; no route is reported.
 * --summarize <report JSON> --output <external JSON> recounts one retained pass against its frozen total without any call.
 */
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { buildArchivedEvidencePacket, ARCHIVED_PACKING_VERSION } from '../../src/application/review-classification/archived-packing.js';
import { panelRequestBudget, runPanel } from '../../src/application/review-classification/panel.js';
import { PANEL_PROMPT_VERSION } from '../../src/application/review-classification/panel-questions.js';
import { assertExternalOutput, manifestRevisions, recountPaired, recountRetained, summarizeCohort, writeExternalReport } from './cohort-summary.js';
import { failureReason } from '../../src/application/review-classification/classify-review.js';
import { PANEL_POLICY_VERSION } from '../../src/domain/classifier-review.js';
import { GitReviewEvidence } from '../../src/adapters/review/review-evidence.js';
import { createDecisionPort } from '../../src/composition/decision.js';
import { resolveConfiguration } from '../../src/composition/config.js';
import type { ReviewFindingEvidence } from '../../src/application/ports/review-evidence.js';

const args = process.argv.slice(2);
const argument = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
const inputPath = argument('--input'), outputPath = argument('--output'), offline = args.includes('--offline');
const summarizePath = argument('--summarize');
if (summarizePath && outputPath) {
  await assertExternalOutput(outputPath, process.cwd(), [summarizePath, inputPath]);
  const retained = JSON.parse(await fs.readFile(summarizePath, 'utf8')) as { summary?: unknown; passes?: unknown };
  // The committed report keeps both passes; a raw runner report is one pass.
  const paired = retained.passes !== undefined;
  const recount = paired ? recountPaired(retained) : recountRetained(retained);
  if (!paired) { retained.summary = recount; }
  await writeExternalReport(outputPath, process.cwd(), [summarizePath, inputPath], JSON.stringify(paired ? recount : retained, null, 2) + '\n');
  process.stdout.write(JSON.stringify(paired ? recount : retained.summary) + '\n');
  if (paired && !Object.values(recount as ReturnType<typeof recountPaired>).every(pass => pass.matchesRetained)) { process.exit(1); }
  process.exit(0);
}
if (!inputPath || !outputPath) { throw new Error('Usage: validate-cases.ts --input <manifest JSON> --output <external JSON> [--offline]'); }
await assertExternalOutput(outputPath, process.cwd(), [inputPath]);

interface Case { id: string; mission: string; expected: string | null; worktree?: string; input: ReviewFindingEvidence }
const inputText = await fs.readFile(inputPath, 'utf8');
const manifest = JSON.parse(inputText) as { selection: string; cases: Case[] };
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const execute = promisify(execFile);
const git = async (...command: string[]) => (await execute('git', command, { encoding: 'utf8', timeout: 10_000, maxBuffer: 1_000_000 })).stdout.trim();
const evidence = new GitReviewEvidence(process.cwd());
// Offline admission uses the pinned tokenizer behind a transport which cannot reach a provider.
const decision = offline
  ? createDecisionPort(resolveConfiguration({ JEV_CODE_PROVIDER: 'typesafe', TYPESAFE_API_KEY: 'offline' }).decision,
    async () => { throw new Error('offline evaluation must never contact a provider'); })
  : createDecisionPort(resolveConfiguration(process.env).decision);
const availability = await decision.available();

// Every frozen case is in the report from the start, so a refusal below never leaves a missing or stale pass.
const rows: Record<string, unknown>[] = manifest.cases.map(item => ({ id: item.id, mission: item.mission, expected: item.expected,
  priorRevision: item.input?.priorRevision, candidateRevision: item.input?.candidateRevision, skipped: 'not reached' }));
const report = {
  selection: manifest.selection, inputHash: hash(inputText), offline, total: manifest.cases.length,
  implementationRevision: await git('rev-parse', 'HEAD'),
  uncommittedImplementation: (await git('status', '--porcelain', '--', 'src')) !== '',
  policyVersion: PANEL_POLICY_VERSION, promptVersion: PANEL_PROMPT_VERSION, packetVersion: ARCHIVED_PACKING_VERSION,
  provider: !offline && availability.status === 'available' ? availability.provider : null,
  model: availability.status === 'available' ? availability.model : null,
  startedAt: new Date().toISOString(), summary: {} as Record<string, unknown>, cases: rows,
};

const summarize = () => summarizeCohort(rows, manifest.cases.length, offline);
const persist = () => { report.summary = summarize(); return writeExternalReport(outputPath, process.cwd(), [inputPath], JSON.stringify(report, null, 2) + '\n'); };
const refuse = async (reason: string, error: Error) => { rows.forEach(row => { row.skipped = reason; }); await persist(); return error; };
await persist();
if (availability.status !== 'available') { throw await refuse('decision-provider-unavailable', new Error(`Decision provider unavailable: ${availability.reason}`)); }
// Structural revision validation stays fail-closed: symbolic, short or inconsistent revisions are never read.
try { manifestRevisions(manifest.cases); } catch (error) { throw await refuse('invalid-manifest', error as Error); }

for (const [index, item] of manifest.cases.entries()) {
  const started = performance.now();
  const row = rows[index];
  delete row.skipped;
  try {
    // A frozen commit absent from this checkout is this case's read failure, not the whole pass's.
    for (const revision of manifestRevisions([item])) { await git('cat-file', '-e', `${revision}^{commit}`).catch(() => { throw new Error(`Pinned revision ${revision} is not in this checkout`); }); }
    const packet = await buildArchivedEvidencePacket(item.input, evidence, request => panelRequestBudget(request, decision), undefined, item.worktree);
    row.preparationMs = performance.now() - started;
    row.packetHash = hash(JSON.stringify(packet.request.state));
    row.paths = packet.paths;
    row.budget = panelRequestBudget(packet.request, decision);
    const state = packet.request.state as { contextOmissions?: string[]; omittedDiffs?: unknown[]; diff?: string };
    row.omissions = { context: state.contextOmissions ?? [], diffFiles: state.omittedDiffs?.length ?? 0 };
    row.diffCharacters = state.diff?.length ?? 0;
    if (!offline) {
      const classifyStarted = performance.now();
      const result = await runPanel(packet.request.state, decision, availability, hash);
      row.classificationMs = performance.now() - classifyStarted;
      row.route = result.selected.route; row.reason = result.selected.reason; row.calls = result.measurement.calls;
      row.members = result.measurement.members;
    }
  } catch (error) {
    row.fallback = failureReason(error); row.failure = error instanceof Error ? error.message : String(error);
    if (!offline) { row.route = 'reviewer'; row.reason = row.fallback; row.calls = 0; }
  }
  await persist();
  process.stdout.write(JSON.stringify({ id: item.id, route: row.route ?? null, reason: row.reason ?? null, fallback: row.fallback ?? null,
    inputTokens: (row.budget as { inputTokens?: number } | undefined)?.inputTokens ?? null, ms: Math.round(performance.now() - started) }) + '\n');
}
await persist();
process.stdout.write(JSON.stringify(report.summary) + '\n');
