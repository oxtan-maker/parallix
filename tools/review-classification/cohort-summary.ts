import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

/** Counts for one cohort pass; the denominator is every frozen case, including skipped and failed ones. */
export interface CohortRow { skipped?: unknown; route?: unknown; fallback?: unknown; packetHash?: unknown; members?: { failure: string | null }[] }

/**
 * A panel clear decides the round only when one general approval is owed. Under a policy that owes
 * two, applyClassifierReview (src/domain/classifier-review.ts) records a pending contribution, so
 * that case still needs a general reviewer and counts as general review. Only rows that recorded a
 * reviewer route are general review; frozen cases a pass never classified stay unreached, so an
 * interrupted pass is not read as 19 escalations.
 */
function underPolicy(total: number, clear: number, implementer: number, reviewerRoutes: number, requiredApprovals: 1 | 2) {
  const contributions = requiredApprovals > 1 ? clear : 0;
  const decided = implementer + clear - contributions;
  return { requiredApprovals, decided, decidedPercent: 100 * decided / total, differenceFrom30Points: 100 * decided / total - 30,
    approvalContributions: contributions, generalReview: reviewerRoutes + contributions,
    unreached: total - implementer - clear - reviewerRoutes };
}

export function summarizeCohort(rows: readonly CohortRow[], total: number, offline: boolean) {
  const count = (test: (_row: CohortRow) => boolean) => rows.filter(test).length;
  const fallbacks: Record<string, number> = {};
  for (const row of rows) { if (row.fallback) { fallbacks[row.fallback as string] = (fallbacks[row.fallback as string] ?? 0) + 1; } }
  const skipped: Record<string, number> = {};
  for (const row of rows) { if (row.skipped) { skipped[row.skipped as string] = (skipped[row.skipped as string] ?? 0) + 1; } }
  const base = { total, admittedPackets: count(row => Boolean(row.packetHash)), contextFallbacks: count(row => Boolean(row.fallback)), fallbackReasons: fallbacks,
    // Cases a pass never ran, with the reason; absent from a complete pass.
    ...(Object.keys(skipped).length ? { skipped: skipped } : {}) };
  if (offline) { return base; }
  const clear = count(row => row.route === 'clear'), implementer = count(row => row.route === 'implementer'), reviewer = count(row => row.route === 'reviewer');
  return { ...base, clear, implementer,
    failedCalls: rows.flatMap(row => row.members ?? []).filter(member => member.failure).length,
    // Historical rounds retained no reviewer policy: report both, never choose one silently.
    reviewerPolicy: 'not retained for historical rounds; both interpretations reported',
    oneGeneralApproval: underPolicy(total, clear, implementer, reviewer, 1), twoIndependentApprovals: underPolicy(total, clear, implementer, reviewer, 2) };
}

const inside = (target: string, root: string) => target === root || target.startsWith(`${root}${path.sep}`);

/** The checkout holding this tool is protected wherever the process runs from: a subdirectory working directory does not shrink it. */
const TOOL_CHECKOUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Reports and recounts are experiment output: never inside the repository and never an input being read.
 * Filesystem aliases count: symlinks (also in parent directories) and hard links resolve to what a write would change.
 */
export async function assertExternalOutput(output: string, cwd: string, inputs: readonly (string | undefined)[]): Promise<string> {
  // Follow the link chain by hand: a dangling link has no realpath, yet a write would create its target.
  let target = path.resolve(output);
  for (let hops = 0; ; hops++) {
    target = path.join(await fs.realpath(path.dirname(target)), path.basename(target));
    const link = await fs.lstat(target).then(stat => (stat.isSymbolicLink() ? stat : undefined), () => undefined);
    if (!link) { break; }
    if (hops >= 32) { throw new Error('Experiment output is a symbolic link loop'); }
    target = path.resolve(path.dirname(target), await fs.readlink(target));
  }
  const existing = await fs.stat(target).then(stat => stat, () => undefined);
  if ([await fs.realpath(cwd), await fs.realpath(TOOL_CHECKOUT)].some(root => inside(target, root))) { throw new Error('Experiment output must stay outside the repository'); }
  for (const input of inputs) {
    if (!input) { continue; }
    const stat = await fs.stat(input).then(value => value, () => undefined);
    if (stat && (await fs.realpath(input) === target || (existing && existing.ino === stat.ino && existing.dev === stat.dev))) {
      throw new Error('Experiment output must not overwrite its input');
    }
  }
  // Any other name of the same file may be a checkout file or evidence outside the explicit inputs; a write would truncate it too.
  if (existing && existing.nlink > 1) { throw new Error('Experiment output must not share its file with another name'); }
  return target;
}

/** The only report writer: every write re-checks the destination, so no alias can reach an input or the repository. */
export async function writeExternalReport(output: string, cwd: string, inputs: readonly (string | undefined)[], text: string): Promise<void> {
  await fs.writeFile(await assertExternalOutput(output, cwd, inputs), text);
}

/**
 * Recount one retained live or offline pass against the denominator frozen when it was written.
 * Rows an interrupted pass never reached stay in the denominator; a paired or foreign report is refused.
 */
export function recountRetained(report: unknown) {
  const retained = report as { offline?: unknown; total?: unknown; cases?: unknown };
  const rows = retained.cases;
  if (typeof retained.offline !== 'boolean' || !Array.isArray(rows) || !rows.every(row => row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string')) {
    throw new Error('Not a single retained pass: expected offline, total and cases rows with ids');
  }
  if (rows.some(row => 'before' in row || 'after' in row)) { throw new Error('A paired report holds two passes; recount each raw pass separately'); }
  if (!Number.isInteger(retained.total) || (retained.total as number) < rows.length) { throw new Error('Retained pass lacks its frozen total or holds more rows than it'); }
  return summarizeCohort(rows as CohortRow[], retained.total as number, retained.offline);
}

const FULL_ID = /^[0-9a-f]{40}$/;
interface ManifestInput { priorRevision?: string; candidateRevision?: string; missionRange?: { approved: { baseline: string; revision: string }; candidate: { baseline: string; revision: string } } }

/**
 * Every revision a case reads is a full commit ID, and the nested mission range names the same subjects the row reports,
 * as production builds both from one head. A symbolic name would read different commits under an unchanged input hash.
 */
export function manifestRevisions(cases: readonly { id: string; input: ManifestInput }[]): string[] {
  const revisions = new Set<string>();
  const ids = new Set<string>();
  for (const { id, input } of cases) {
    if (ids.has(id)) { throw new Error(`Duplicate cohort case ${id}`); }
    ids.add(id);
    const named = [input.priorRevision, input.candidateRevision, input.missionRange?.approved.baseline, input.missionRange?.approved.revision,
      input.missionRange?.candidate.baseline, input.missionRange?.candidate.revision];
    if (!FULL_ID.test(input.priorRevision ?? '') || !FULL_ID.test(input.candidateRevision ?? '') || named.some(value => value !== undefined && !FULL_ID.test(value))) {
      throw new Error(`Cohort case ${id} names a revision that is not a full commit ID`);
    }
    const range = input.missionRange;
    if (range && (range.approved.revision !== input.priorRevision || range.candidate.revision !== input.candidateRevision)) {
      throw new Error(`Cohort case ${id} mission range disagrees with its prior and candidate revisions`);
    }
    named.forEach(value => value && revisions.add(value));
  }
  return [...revisions];
}

/**
 * Recount the retained paired report: each pass over the frozen total, compared with the summary the report retains.
 * Raw single passes go through recountRetained instead.
 */
export function recountPaired(report: unknown) {
  const retained = report as { offline?: unknown; total?: unknown; cases?: unknown; passes?: Record<string, { summary?: unknown }> };
  const rows = retained.cases;
  const pairs = (['before', 'after'] as const);
  if (retained.offline !== false || !Number.isInteger(retained.total) || !Array.isArray(rows) || !retained.passes
    || !rows.every(row => row && typeof row.id === 'string' && pairs.every(side => row[side] && typeof row[side] === 'object'))) {
    throw new Error('Not a paired retained report: expected offline false, total, passes and cases with before and after');
  }
  if ((retained.total as number) < rows.length) { throw new Error('Retained report holds more rows than its frozen total'); }
  const result = {} as Record<'before' | 'after', { summary: ReturnType<typeof summarizeCohort>; matchesRetained: boolean }>;
  for (const side of pairs) {
    const summary = summarizeCohort(rows.map(row => ({ id: row.id, ...row[side] })) as CohortRow[], retained.total as number, false);
    result[side] = { summary, matchesRetained: isDeepStrictEqual(summary, retained.passes[side]?.summary) };
  }
  return result;
}
