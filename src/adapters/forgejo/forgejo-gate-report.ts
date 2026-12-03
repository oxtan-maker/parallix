import type { GateReportOutcome, GateRunReport, GateRunReportGate, GateRunReportState } from '../../application/ports/gate-run-report.js';
import { scrubCredentials } from '../../application/recovery-evidence.js';
import { claimLocalProcessLock } from '../filesystem/recovery-claim.js';
import { forgejoApiAsync } from './forgejo-api.js';
import type { ForgejoApiOptions, ForgejoAsyncApiCall, ForgejoIssueComment, ForgejoPullRequest } from './forgejo-types.js';
import type { MissionLoadResult } from '../../application/domain-ports.js';
import type { Mission } from '../../domain/mission.js';
import { currentReviewRound } from '../../domain/review.js';
import { repairSummary } from './forgejo-repair-summary.js';

/** The commit-status context the aggregate pre-integration result is published under. */
export const GATE_REPORT_CONTEXT = 'parallix/pre-integration';
const DIAGNOSTIC_LIMIT = 800;
const DESCRIPTION_LIMIT = 140;
export const COMMENT_LIMIT = 24_000;
const STATUS_STATE: Record<GateRunReportState, 'pending' | 'success' | 'failure' | 'error'> = {
  running: 'pending', passed: 'success', failed: 'failure', interrupted: 'error', cancelled: 'error',
};
const OUTCOME_MARK: Record<GateReportOutcome, string> = {
  pending: '… pending', passed: '✓ passed', failed: '✗ failed', blocked: '⊘ blocked', cancelled: '× cancelled', 'not-run': '· not run',
  validated: '✓ validated earlier, not rerun',
};

export interface ForgejoGateReportOptions {
  readonly branch: string;
  readonly token: string;
  readonly rootDir?: string;
  readonly configuration?: ForgejoApiOptions['configuration'];
  readonly apiCall?: ForgejoAsyncApiCall;
}

const runMarker = (id: string, part = 0) => `<!-- parallix-gate-run:${id}${part ? `:${part + 1}` : ''} -->`;

function listed(report: GateRunReport, outcome: GateReportOutcome): string {
  return report.gates.filter(gate => gate.outcome === outcome).map(gate => gate.key).join(', ');
}

/** The status description: terminal word, the names that explain it, and the run identity that orders it. */
export function statusDescription(report: GateRunReport): string {
  const suffix = ` · run ${report.gateRunId} @ ${report.startedAt}`;
  const cause = report.state === 'failed' ? scrubCredentials(listed(report, 'failed')).replace(/[\r\n]/g, ' ') : '';
  const head = `${report.state[0].toUpperCase()}${report.state.slice(1)}${cause ? `: ${cause}` : ''}`;
  return `${head.slice(0, DESCRIPTION_LIMIT - suffix.length)}${suffix}`;
}

function diagnosticBlock(gate: GateRunReportGate): string {
  const clean = scrubCredentials((gate.diagnostics ?? '').replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, ''));
  const meaningful = clean.split(/\r?\n/).map(line => line.trim()).filter(line =>
    line && !/^(?:at\s|Traceback \(|File ["']|\.\.\. \d+ more)/i.test(line));
  const actionable = meaningful.filter(line => /(?:assert|expected|error|fail|exception|denied|timed? out|not found|mismatch)/i.test(line));
  const excerpt = (actionable.length ? actionable : meaningful).slice(0, 5)
    .map(line => line.slice(0, 240)).join('\n').slice(0, DIAGNOSTIC_LIMIT).replaceAll('```', "'''");
  const logs = gate.evidence
    ? `Retained ${gate.evidence.complete ? 'output' : 'partial output'} in the verification checkout at \`${gate.evidence.directory}/\` (\`attempt-1.json\`, \`attempt-1.stdout.txt\`, \`attempt-1.stderr.txt\`).`
    : 'Retained output unavailable.';
  return excerpt ? `${logs}\n\n\`\`\`text\n${excerpt}\n\`\`\`` : `${logs} No diagnostic text available.`;
}

function inline(value: string): string {
  return scrubCredentials(value).replace(/[\r\n]/g, ' ').replace(/[\\|`<>]/g, char => `\\${char}`);
}

/** Leave room for complete identifiers and formatting when splitting large gate tables. */
function gateReportComments(report: GateRunReport): string[] {
  const settled = report.finishedAt ? ` · finished ${report.finishedAt}` : '';
  const revision = `Tested revision \`${report.revision}\` · run \`${report.gateRunId}\` · started ${report.startedAt}${settled}`;
  const table = '| Gate | Outcome |\n| --- | --- |';
  const parts: { rows: string[]; diagnostics: string[] }[] = [{ rows: [], diagnostics: [] }];
  for (const [index, gate] of report.gates.entries()) {
    const detail = gate.outcome === 'blocked' && gate.blockedBy.length ? ` by ${gate.blockedBy.map(inline).join(', ')}`
      : gate.outcome === 'failed' && gate.exitCode !== null ? ` (exit ${gate.exitCode})` : '';
    let row = `| ${inline(gate.key)} | ${OUTCOME_MARK[gate.outcome]}${detail} |`;
    if (Buffer.byteLength(row) > 4000) {
      row = `| Configured gate ${index + 1} | ${OUTCOME_MARK[gate.outcome]} · see the gate plan on the tested revision |`;
    }
    const diagnostic = gate.outcome === 'failed'
      ? `#### Gate ${index + 1} · ${inline(gate.key).slice(0, 250)}\n\n${diagnosticBlock(gate)}` : '';
    let part = parts.at(-1)!;
    if (Buffer.byteLength([...part.rows, ...part.diagnostics, row, diagnostic].join('\n\n')) > COMMENT_LIMIT - 1024) {
      part = { rows: [], diagnostics: [] };
      parts.push(part);
    }
    part.rows.push(row);
    if (diagnostic) { part.diagnostics.push(diagnostic); }
  }
  return parts.map((part, index) => [
    runMarker(report.gateRunId, index), `### Pre-integration gates: ${report.state}`,
    revision, ...(parts.length > 1 ? [`Part ${index + 1} of ${parts.length}`] : []),
    '', table, ...part.rows, '', ...part.diagnostics,
  ].join('\n').trimEnd());
}

type StatusEntry = { id?: number; context?: string; description?: string; status?: string; state?: string };
type Reads = { api: ForgejoAsyncApiCall; token: string; call: ForgejoApiOptions };
const PAGE_SIZE = 50;
const MAX_PAGES = 20;

/** Forgejo can repeat entries on subsequent pages. An entry without an ID can still carry publication evidence. */
async function listAll<T extends { id?: number; number?: number }>({ api, token, call }: Reads, endpoint: string,
  key: (item: T) => string | number = item => item.id ?? item.number ?? JSON.stringify(item)): Promise<T[] | null> {
  const all: T[] = [];
  const seen = new Set<string | number>();
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const joiner = endpoint.includes('?') ? '&' : '?';
    const result = await api<T[]>('GET', `${endpoint}${joiner}limit=${PAGE_SIZE}&page=${page}`, token, undefined, call);
    if (!result.ok || !Array.isArray(result.data)) { return null; }
    let added = 0;
    for (const item of result.data) {
      const identity = key(item);
      if (seen.has(identity)) { continue; }
      seen.add(identity);
      all.push(item);
      added += 1;
    }
    if (added === 0) { return all; }
  }
  return null;
}

/** A published run's place in the order: when it started, then its run id, so two runs started in the
 * same millisecond still order the same way in every process. */
interface RunKey { started: number; id: string }
const RUN_MARK = /· run ([0-9a-f]{8}(?:-[0-9a-z-]+)?) @ (\S+)$/;
const afterRun = (a: RunKey, b: RunKey): boolean => a.started > b.started || (a.started === b.started && a.id > b.id);
const sameRun = (a: RunKey, b: RunKey): boolean => a.started === b.started
  && (a.id === b.id || (Math.min(a.id.length, b.id.length) === 8 && a.id.slice(0, 8) === b.id.slice(0, 8)));
const reportKey = (report: GateRunReport): RunKey => ({ started: Date.parse(report.startedAt), id: report.gateRunId });
const stateOf = (status: StatusEntry) => status.status ?? status.state;

function listStatuses(reads: Reads, path: string): Promise<StatusEntry[] | null> {
  // The description carries the run identity. Keep its distinct status transitions.
  return listAll<StatusEntry>(reads, path, entry => entry.id
    ?? JSON.stringify([entry.context, entry.description, stateOf(entry)]));
}

function runKeyOf(status: StatusEntry): RunKey | null {
  const mark = status.context === GATE_REPORT_CONTEXT ? RUN_MARK.exec(status.description ?? '') : null;
  const started = mark ? Date.parse(mark[2]!) : Number.NaN;
  return mark && Number.isFinite(started) ? { started, id: mark[1]! } : null;
}

/**
 * The run that started last on a revision. A terminal status wins over pending
 * for that identity regardless of the order Forgejo returns the entries.
 */
function newestStatus(statuses: readonly StatusEntry[]): { key: RunKey; status: StatusEntry } | null {
  let newest: { key: RunKey; status: StatusEntry } | null = null;
  for (const status of statuses) {
    const key = runKeyOf(status);
    if (key && (newest === null || (sameRun(key, newest.key)
      ? stateOf(newest.status) === 'pending' || stateOf(status) !== 'pending'
      : afterRun(key, newest.key)))) { newest = { key, status }; }
  }
  return newest;
}

async function findPull(reads: Reads, branch: string): Promise<ForgejoPullRequest | null | undefined> {
  const pulls = await listAll<ForgejoPullRequest>(reads, '/pulls?state=open');
  return pulls === null ? undefined : pulls.find(candidate => candidate.head?.ref === branch) ?? null;
}

/**
 * Forgejo shows the last status written for a context and the status API offers no compare-and-swap,
 * so the read that rejects a superseded run and the write it orders must not interleave with another
 * publication of the same revision. Publications take the existing process-owned local claim for
 * that revision; a publication that cannot hold it writes nothing rather than risk an older verdict
 * over a newer one. A publication from a different machine holds no such claim, so cross-host
 * overlap stays outside the guarantee.
 */
const LOCK_WAIT_MS = 2_000;
const LOCK_POLL_MS = 20;

/** Claim the revision lock, waiting briefly for a publication that overlaps this one. */
async function takePublicationLock(slot: string): Promise<(() => Promise<void>) | null> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const release = claimLocalProcessLock(`gate-report-${slot}`);
    if (release) { return release; }
    if (Date.now() >= deadline) { return null; }
    await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
  }
}

/** Run `work` with this revision's status slot to ourselves; null when the lock is held elsewhere. */
async function withPublicationLock<T>(slot: string, work: () => Promise<T>): Promise<T | null> {
  const release = await takePublicationLock(slot);
  if (!release) { return null; }
  try { return await work(); } finally { await release(); }
}

function readOptions(options: ForgejoGateReportOptions): Reads {
  return { api: options.apiCall ?? forgejoApiAsync, token: options.token,
    call: { rootDir: options.rootDir, configuration: options.configuration } };
}

const commentPath = (pr: number) => `/issues/${pr}/comments`;
const matchingComment = (comments: readonly ForgejoIssueComment[], marker: string) =>
  comments.find(comment => comment.body?.startsWith(marker));

async function writeComment(reads: Reads, pr: number, marker: string, body: string,
  existing?: ForgejoIssueComment): Promise<{ ok: boolean; id?: number }> {
  if (existing?.body === body) { return { ok: true, id: existing.id }; }
  if (existing && existing.id === undefined) { return { ok: false }; }
  const { api, token, call } = reads;
  const written = existing ? await api<ForgejoIssueComment>('PATCH', `/issues/comments/${existing.id}`, token, { body }, call)
    : await api<ForgejoIssueComment>('POST', commentPath(pr), token, { body }, call);
  if (written.ok) { return { ok: true, id: written.data?.id ?? existing?.id }; }
  const refreshed = await listAll<ForgejoIssueComment>(reads, commentPath(pr));
  const accepted = refreshed && matchingComment(refreshed, marker);
  return accepted?.body === body ? { ok: true, id: accepted.id } : { ok: false };
}

function skippedStatus(newest: ReturnType<typeof newestStatus>, report: GateRunReport): boolean {
  if (!newest) { return false; }
  const key = reportKey(report);
  if (sameRun(newest.key, key)) { return stateOf(newest.status) !== 'pending' || report.state === 'running'; }
  return afterRun(newest.key, key);
}

async function publishStatus(reads: Reads, report: GateRunReport, statusPath: string, targetUrl?: string): Promise<boolean> {
  const { api, token, call } = reads;
  const state = STATUS_STATE[report.state];
  const description = statusDescription(report);
  const posted = await api('POST', `/statuses/${report.revision}`, token,
    { state, context: GATE_REPORT_CONTEXT, description, ...(targetUrl ? { target_url: targetUrl } : {}) }, call);
  if (posted.ok) { return true; }
  const statuses = await listStatuses(reads, statusPath);
  return statuses?.some(entry => entry.context === GATE_REPORT_CONTEXT
    && entry.description === description && stateOf(entry) === state) === true;
}

async function publishRunComments(reads: Reads, pr: number, report: GateRunReport,
  comments: readonly ForgejoIssueComment[]): Promise<{ ok: boolean; id?: number }> {
  let first: number | undefined;
  for (const [index, body] of gateReportComments(report).entries()) {
    const marker = runMarker(report.gateRunId, index);
    const existing = matchingComment(comments, marker);
    // A terminal report describes immutable run facts. Legacy pending reports can still settle.
    const result = existing && !existing.body?.includes('\n### Pre-integration gates: running\n')
      ? { ok: true, id: existing.id } : await writeComment(reads, pr, marker, body, existing);
    if (!result.ok) { return result; }
    if (index === 0) { first = result.id; }
  }
  return { ok: true, id: first };
}

function needsRunComment(report: GateRunReport, comments: readonly ForgejoIssueComment[]): boolean {
  return report.state !== 'running' && (report.state !== 'passed'
    || report.gates.some(gate => gate.outcome !== 'passed')
    || matchingComment(comments, runMarker(report.gateRunId)) !== undefined);
}

async function publishGateDiscussion(reads: Reads, pr: ForgejoPullRequest | null, report: GateRunReport):
  Promise<{ ok: boolean; targetUrl?: string } | null> {
  if (!pr?.number) { return { ok: true }; }
  const comments = await listAll<ForgejoIssueComment>(reads, commentPath(pr.number));
  if (!comments) { return null; }
  const written = needsRunComment(report, comments) ? await publishRunComments(reads, pr.number, report, comments) : { ok: true };
  const target = written.id ?? matchingComment(comments, REPAIR_MARKER)?.id;
  return { ok: written.ok, targetUrl: target && pr.html_url ? `${pr.html_url}#issuecomment-${target}` : undefined };
}

/**
 * Publish one gate run on Forgejo: the aggregate verdict as a commit status on
 * the tested revision, ordered by run identity against what the provider already
 * shows for it, plus immutable per-gate discussion when there is detail the
 * status cannot carry. Each failed run keeps its evidence even if it reports late.
 */
export async function publishGateRunReport(report: GateRunReport, options: ForgejoGateReportOptions): Promise<{ ok: boolean; error?: string }> {
  const reads = readOptions(options);
  const statusPath = `/commits/${report.revision}/statuses`;
  const published = await withPublicationLock(report.revision, async () => {
    const statuses = await listStatuses(reads, statusPath);
    const pr = await findPull(reads, options.branch);
    if (statuses === null || pr === undefined) { return { ok: false, error: 'gate-report-lookup-failed' }; }
    const skip = skippedStatus(newestStatus(statuses), report);
    const discussion = await publishGateDiscussion(reads, pr, report);
    if (!discussion) { return { ok: false, error: 'gate-report-lookup-failed' }; }
    const posted = skip || await publishStatus(reads, report, statusPath, discussion.targetUrl);
    return posted && discussion.ok ? { ok: true } : { ok: false, error: 'gate-report-write-failed' };
  });
  return published ?? { ok: false, error: 'gate-report-locked' };
}

const REPAIR_MARKER = '<!-- parallix-pr-repairs:v1 -->';

async function findRepairPull(reads: Reads, branch: string, mission: Mission): Promise<ForgejoPullRequest | null | undefined> {
  const change = mission.review ? currentReviewRound(mission.review).subject.change : null;
  // Local landing can close the pull request before persisting the Mission's done state.
  if (mission.status === 'done' && change?.kind === 'pull-request' && change.provider === 'forgejo' && /^[1-9]\d*$/.test(change.id)) {
    const recorded = await reads.api<ForgejoPullRequest>('GET', `/pulls/${change.id}`, reads.token, undefined, reads.call);
    return recorded.ok ? recorded.data : undefined;
  }
  return findPull(reads, branch);
}

async function updateRepairComment(reads: Reads, pr: number, head: string | null,
  { mission, version }: Extract<MissionLoadResult, { kind: 'found' }>, previous: ForgejoIssueComment | undefined): Promise<boolean> {
  if (mission.status === 'done' && !previous) { return true; }
  const prefix = `${REPAIR_MARKER}\n<!-- mission-version:`;
  const delivered = Number(previous?.body?.slice(prefix.length).split(' ')[0]);
  if (delivered > version) { return true; }
  const mark = `${prefix}${version} -->\n`;
  const summary = repairSummary(mission, head, COMMENT_LIMIT - Buffer.byteLength(mark));
  if (!summary && !previous) { return true; }
  const body = summary ?? '### Review and repairs\n\nNo pending repair or review action recorded.';
  if (previous?.body?.split('\n').slice(2).join('\n') === body) { return true; }
  return (await writeComment(reads, pr, REPAIR_MARKER, mark + body, previous)).ok;
}

/** Re-read the aggregate under the PR publication claim so delayed callers cannot replay a stale repair snapshot. */
export async function publishRepairSummary(options: ForgejoGateReportOptions,
  load: () => Promise<MissionLoadResult>): Promise<boolean> {
  const reads = readOptions(options);
  return await withPublicationLock(`repairs-${options.branch}`, async () => {
    const current = await load();
    if (current.kind !== 'found') { return false; }
    const pr = await findRepairPull(reads, options.branch, current.mission);
    if (!pr?.number) { return pr === null; }
    const comments = await listAll<ForgejoIssueComment>(reads, commentPath(pr.number));
    if (!comments) { return false; }
    return updateRepairComment(reads, pr.number, pr.head?.sha ?? null, current, matchingComment(comments, REPAIR_MARKER));
  }) ?? false;
}
