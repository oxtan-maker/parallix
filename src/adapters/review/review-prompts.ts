/**
 * Assemble review and act-on-review prompts for the autonomous review loop.
 * Owned by the Node workflow harness (ADR 0037 / architecture migration).
 *
 * Node-invoked agent prompts read from parallix/prompts/*.md templates
 * (same pattern as active.js / draft.js). Dry-run output uses the exact
 * prompt that a real agent receives, preventing policy drift.
 */

import * as fs from 'fs';
import * as path from 'path';
import { getMissionYear, getPrimaryBranch, missionPathForSlug } from '../filesystem/mission-utils.js';
import { resolveReviewBaseline } from '../../application/review-baseline.js';
import { assembleStagePrompt } from '../assets/runtime-assets.js';
import { resolvePromptConfiguration } from '../config/product-config.js';
import { loadRepositoryGates } from '../config/repository-gates.js';
import { declaredGateEvidenceFile, tryDeclaredGateEvidenceKey, resolveCandidateHeadRevision, GATE_RESULT_FILE_NAME, GATE_PREPARATION_REUSE_FILE_NAME } from '../verification/gate-result-record.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { resolveArtifactDir } from './review-artifacts.js';

type PromptEntry = { review: string; actOnReview: string };
type PromptEntrypoints = Record<'codex' | 'claude' | 'vibe' | 'custom' | 'qwen' | 'opencode' | 'pi' | 'autonomous', PromptEntry>;
const customEntrypoints = { review: '$review all', actOnReview: '/act-on-review' };

export const PROMPT_ENTRYPOINTS: PromptEntrypoints = {
  codex:  { review: '$review all',                           actOnReview: '$act-on-review' },
  claude: { review: '/review all',                           actOnReview: '/act-on-review' },
  vibe: { review: '$review all',                           actOnReview: '/act-on-review' },
  custom: customEntrypoints,
  opencode: customEntrypoints,
  pi: customEntrypoints,
  qwen: { review: '$review all',                             actOnReview: '$act-on-review' },
  autonomous: { review: '$review all',                       actOnReview: '/act-on-review' }
};

/** @param {string} agent */
export function reviewEntrypoint(agent: string): string {
  const entry = (PROMPT_ENTRYPOINTS as Record<string, PromptEntry>)[agent];
  if (!entry) { throw new Error(`Unknown agent family for review entrypoint: ${agent}`); }
  return entry.review;
}

/** @param {string} agent */
export function actOnReviewEntrypoint(agent: string): string {
  const entry = (PROMPT_ENTRYPOINTS as Record<string, PromptEntry>)[agent];
  if (!entry) { throw new Error(`Unknown agent family for act-on-review entrypoint: ${agent}`); }
  return entry.actOnReview;
}

/**
 * @param {string} slug
 * @param {string} [repoRoot]
 * @param {string} [missionPathOverride]
 * @returns {string}
 */
function resolveMissionPath(slug: string, repoRoot?: string, missionPathOverride?: string): string {
  if (missionPathOverride) { return missionPathOverride; }
  const root = repoRoot || process.cwd();
  try {
    return missionPathForSlug(root, slug);
  } catch {
    const year = getMissionYear(slug, root);
    return path.join(root, 'docs', 'missions', String(year), slug, 'MISSION.md');
  }
}

/** @param {string} [repoRoot] */
function resolvePrimaryBranch(repoRoot?: string): string {
  try {
    return getPrimaryBranch(repoRoot || process.cwd());
  } catch {
    return 'main';
  }
}


/** Longest command string rendered inside the completed-controls block. */
const CONTROL_COMMAND_MAX = 60;

/** Hard budget for the rendered completed-controls block (SC6). */
export const COMPLETED_CONTROLS_MAX_LINES = 12;
export const COMPLETED_CONTROLS_MAX_CHARS = 900;

/** The single line rendered when no control has a machine record: it claims only
 * what this projection can see, so an invisible DB-only declaration is never
 * reported absent (PX-0109). */
const NO_CONTROLS_LINE =
  '  - No verification gate result is recorded for this mission, and no repository gate or mission `## Gates` declaration is visible here; report the missing evidence and do not execute verification yourself.';

/**
 * Display a command as a bounded lossless preview: whitespace and quoted text
 * stay verbatim, control characters keep distinct escapes, and original
 * backslash runs before n/r or CR/LF double whole — a literal run stays even
 * and an inserted escape stays odd — so the two never read alike; truncation
 * is the only loss (PX-0109).
 */
function shortCommand(command: string): string {
  const escaped = command.replace(/\\+(?=[nr\r\n])/g, run => run.replace(/\\/g, '\\\\')).replace(/\r\n/g, '\\r\\n').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
  return escaped.length > CONTROL_COMMAND_MAX ? `${escaped.slice(0, CONTROL_COMMAND_MAX - 1)}\u2026` : escaped;
}

/** Most batch command previews the receipt line displays before it counts the omitted rest (PX-0109). */
const RECEIPT_COMMAND_LIST_MAX = 5;

const CHECKPOINT_EVIDENCE_LINE = "  - ReviewPreparation checked every recorded checkpoint: every Goal Check row cites a resolvable reference (repository-relative path, quoted test name, recognized command, or ADR), and the recorded checkpoints taken together name each completed success criterion by its `criterion` text, with every criterion marked complete.";

/** The recorded receipt line: a multi-command receipt lists each launched declaration — each ran in its own shell — with distinct invocation boundaries and labels its status a batch result, never the joined "&&" display, which in a single shell would contradict the recorded batch exit. The receipt line is mandatory and can never be omitted; its batch display yields previews under the shared-budget allocation (PX-0109). */
function renderReceiptLine(record: { command: string; exitCode: number; recordedAt: string; executedCommands?: string[] }, lineBudget?: number): string {
  const status = record.exitCode === 0 ? 'passed' : 'failed';
  const executed = record.executedCommands ?? [];
  if (executed.length <= 1) {
    return `  - Verification gate \`${shortCommand(record.command)}\`: status ${status}, exitCode ${record.exitCode}, recordedAt ${record.recordedAt}.`;
  }
  const prefix = `  - Verification gates batch (${executed.length} commands, each launched in its own shell): `;
  const suffix = `. Batch status ${status}, exitCode ${record.exitCode}, recordedAt ${record.recordedAt}.`;
  const listFor = (n: number) => executed.slice(0, n).map(c => `\`${shortCommand(c)}\``).join('; ') + (executed.length - n > 0 ? `; … and ${executed.length - n} more` : '');
  const listBudget = lineBudget !== undefined ? Math.max(0, lineBudget - prefix.length - suffix.length) : Infinity;
  let shownCount = Math.min(executed.length, RECEIPT_COMMAND_LIST_MAX);
  while (shownCount > 0 && listFor(shownCount).length > listBudget) { shownCount -= 1; }
  const list = listFor(shownCount);
  return `${prefix}${list}${suffix}`;
}

/** The receipt's proof-reuse line: the dated receipt is the authoritative batch record — its whole reuse list renders dated and bounded, and the current claim binds to the recorded receipt rather than the preparation under review, so a receipt that outlives its preparation never reads as current proof; a newer preparation artifact makes it historical, yielding to the current claim (PX-0109). */
function renderReceiptReuseLine(record: { reusedCommands?: string[]; recordedAt: string }, historical: boolean, lineBudget?: number): string | null {
  const commands = [...new Set(record.reusedCommands ?? [])];
  if (commands.length === 0) { return null; }
  const header = historical ? '  - Recorded gates verified by reusable proof in an earlier preparation (historical), not re-executed: ' : '  - Recorded gates verified by reusable proof in the recorded preparation, not re-executed: ';
  const dated = ` (recordedAt ${record.recordedAt}).`;
  const listBudget = lineBudget !== undefined ? Math.max(0, lineBudget - header.length - dated.length) : REUSE_COMMAND_DISPLAY_MAX_CHARS;
  const list = renderBoundedCommandList(commands, listBudget) || `${commands.length} commands`;
  return `${header}${list}${dated}`;
}

/** The receipt block's lines under the shared-budget allocation: the receipt line yields batch previews to the dated reuse claim's reserve — the receipt reuse's count-only floor and the latest-preparation line's bounded maximum; a newer preparation artifact makes the receipt reuse historical, yielding to the current claim (PX-0109). */
function renderReceiptBlock(record: { command: string; exitCode: number; recordedAt: string; executedCommands?: string[]; reusedCommands?: string[] }, preparationReuse: unknown): { line: string; retention: number }[] {
  const hasReceiptReuse = Boolean(record.reusedCommands?.length);
  const reserve = (hasReceiptReuse ? 170 : 0) + (preparationReuse ? 415 : 0);
  const receiptBudget = reserve > 0 ? COMPLETED_CONTROLS_MAX_CHARS - CHECKPOINT_EVIDENCE_LINE.length - 2 - reserve : undefined;
  const receiptLine = renderReceiptLine(record, receiptBudget);
  const receiptReuse = renderReceiptReuseLine(record, Boolean(preparationReuse), COMPLETED_CONTROLS_MAX_CHARS - CHECKPOINT_EVIDENCE_LINE.length - 2 - receiptLine.length);
  return receiptReuse === null ? [{ line: receiptLine, retention: 0 }] : [{ line: receiptLine, retention: 0 }, { line: receiptReuse, retention: preparationReuse ? 2 : 1 }];
}

/**
 * Read by repository and slug, returning null for missing or unreadable evidence (PX-0109).
 */
function readGateResultRecord(repoKey: string | null, slug: string, configuration?: ParallixConfiguration): { command: string; exitCode: number; recordedAt: string; executedCommands?: string[]; reusedCommands?: string[] } | null {
  if (!repoKey) { return null; }
  try {
    const raw = JSON.parse(fs.readFileSync(declaredGateEvidenceFile(repoKey, slug, GATE_RESULT_FILE_NAME, { configuration }), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object') { return null; }
    if (typeof raw.command !== 'string' || typeof raw.exitCode !== 'number') { return null; }
    const nonEmptyCommands = (value: unknown): string[] | undefined => Array.isArray(value)
      ? value.filter((command): command is string => typeof command === 'string' && command.length > 0)
      : undefined;
    const executedCommands = nonEmptyCommands(raw.executedCommands);
    const reusedCommands = nonEmptyCommands(raw.reusedCommands);
    return { command: raw.command, exitCode: raw.exitCode, recordedAt: typeof raw.recordedAt === 'string' ? raw.recordedAt : 'unknown time',
      ...(executedCommands && executedCommands.length > 0 ? { executedCommands } : {}),
      ...(reusedCommands && reusedCommands.length > 0 ? { reusedCommands } : {}) };
  } catch {
    return null;
  }
}

/**
 * Read the latest preparation's declared-gate reuse artifact (PX-0109): a
 * fully proof-reused preparation writes no receipt, so the reuse rides this
 * own artifact beside the recorded history, keyed like the receipt. Returns
 * null when absent or unreadable; reading must never throw.
 */
function readDeclaredGatePreparationReuse(repoKey: string | null, slug: string, configuration?: ParallixConfiguration): { reusedCommands: string[]; source?: 'recorded' | 'document'; candidateRevision?: string } | null {
  if (!repoKey) { return null; }
  try {
    const raw = JSON.parse(fs.readFileSync(declaredGateEvidenceFile(repoKey, slug, GATE_PREPARATION_REUSE_FILE_NAME, { configuration }), 'utf8')) as Record<string, unknown>;
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.reusedCommands)) { return null; }
    const reusedCommands = raw.reusedCommands.filter((command): command is string => typeof command === 'string' && command.length > 0);
    if (reusedCommands.length === 0) { return null; }
    const source = raw.source === 'recorded' || raw.source === 'document' ? raw.source : undefined;
    const candidateRevision = typeof raw.candidateRevision === 'string' && raw.candidateRevision.length > 0 ? raw.candidateRevision : undefined;
    return { reusedCommands, ...(source ? { source } : {}), ...(candidateRevision ? { candidateRevision } : {}) };
  } catch {
    return null;
  }
}

/**
 * Renders the latest preparation's reuse line from the machine record. A
 * database-recorded gate is the authoritative declaration: its reuse is
 * reported from the record itself and never suppressed by the mission
 * document's `## Gates` parse (PX-0109). A document-sourced record claims
 * only declarations still visible in the mission document — a changed
 * declaration never inherits a stale reuse claim (affirmative provenance,
 * PX-0109). The claim binds to the covered candidate identity (PX-0109 F96):
 * only a reuse pinned to the reviewed candidate's current HEAD reads as the
 * latest preparation; a nonmatching or unpinned claim is historical.
 */
/**
 * Reuse lists render in order until the budget is spent and the remainder is reported by count; the reconciliation budget is compact so the multi-line recorded-source comparison fits the reserve and is never evicted (PX-0109 F113).
 */
const REUSE_COMMAND_DISPLAY_MAX_CHARS = 300;
const REUSE_RECONCILIATION_MAX_CHARS = 100;

function renderBoundedCommandList(commands: string[], maxChars = REUSE_COMMAND_DISPLAY_MAX_CHARS): string {
  const items: string[] = [];
  let used = 0;
  for (const command of commands) {
    const addition = (items.length > 0 ? ', ' : '') + `\`${shortCommand(command)}\``;
    if (used + addition.length > maxChars) { break; }
    items.push(addition);
    used += addition.length;
  }
  let omitted = commands.length - items.length;
  const tail = () => (omitted > 0 ? `, and ${omitted} more` : '');
  // The omitted count is part of the display: drop previews until it fits the
  // budget instead of pushing the suffixed list over it (PX-0109).
  while (items.length > 0 && used + tail().length > maxChars) {
    used -= items.pop()!.length;
    omitted += 1;
  }
  return items.length === 0 ? '' : `${items.join('')}${tail()}`;
}

function renderPreparationReuseLines(declared: string[], preparationReuse: { reusedCommands: string[]; source?: 'recorded' | 'document'; candidateRevision?: string } | null, candidateRevision: string | null, recordedGates?: readonly string[]): string[] {
  if (!preparationReuse) { return []; }
  const scope = preparationReuse.candidateRevision !== undefined && preparationReuse.candidateRevision === candidateRevision
    ? 'in the latest preparation'
    : `in an earlier preparation (historical, covered candidate ${preparationReuse.candidateRevision ?? 'unpinned'})`;
  if (preparationReuse.source === 'recorded') {
    // A recorded-source claim is current only while its commands are still in the recorded gate contract, and the live contract must be compared against the observed commands in both directions (PX-0109 F112): gates still declared keep the verified-by-proof claim, observed gates the declaration dropped render as historical, and declared gates the preparation never observed are named without an observation. A same-HEAD `px gate remove`/`add` edits the stored list without re-preparing (PX-0109 F111).
    const reused = [...new Set(preparationReuse.reusedCommands)];
    if (recordedGates === undefined) { return [`  - Mission recorded gates verified by reusable proof ${scope}, not re-executed: ${renderBoundedCommandList(reused)}.`]; }
    const claimed = reused.filter(c => recordedGates.includes(c)), removed = reused.filter(c => !recordedGates.includes(c));
    const unobserved = recordedGates.filter(c => !reused.includes(c));
    return [
      ...(claimed.length > 0 ? [`  - Mission recorded gates verified by reusable proof ${scope}, not re-executed: ${renderBoundedCommandList(claimed, REUSE_RECONCILIATION_MAX_CHARS)}.`] : []),
      ...(removed.length > 0 ? [`  - Mission recorded gates observed ${scope} are historical; no longer in the current declaration: ${renderBoundedCommandList(removed, REUSE_RECONCILIATION_MAX_CHARS)}.`] : []),
      ...(unobserved.length > 0 ? [`  - Mission recorded gates declared without an observation in the preparation: ${renderBoundedCommandList(unobserved, REUSE_RECONCILIATION_MAX_CHARS)}.`] : []),
    ];
  }
  const declaredSet = new Set(declared);
  const reusedDeclared = [...new Set(preparationReuse.reusedCommands)].filter(c => declaredSet.has(c));
  return reusedDeclared.length > 0
    ? [`  - Mission \`## Gates\` verified by reusable proof ${scope}, not re-executed: ${renderBoundedCommandList(reusedDeclared)}.`]
    : [];
}

/**
 * Parse the command lines of a mission's `## Gates` checklist. Mirrors the
 * checkbox-stripping shape of the review preparation runner that actually executes them;
 * this is a read-only restatement, it never decides whether a gate runs.
 * @param {string} missionContent
 */
function parseDeclaredGateCommands(missionContent: string): string[] {
  const section = missionContent.match(/^## Gates\s*\n([\s\S]*?)(?=\n## |\n$)/m);
  if (!section) { return []; }
  return section[1].split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('- '))
    .map(line => line.replace(/^- \[[ x]\]\s*/, '').replace(/^- \s*/, '').replace(/^`(.+)`$/, '$1').trim())
    .filter(cmd => cmd.length > 0);
}

/** @param {{key: string, command: string}[]} gates */
function renderGates(gates: { key: string; command: string }[]): string {
  return gates.map(g => `${g.key} \`${shortCommand(g.command)}\``).join(', ');
}

/**
 * Render the "already-executed controls" block: every line derives from a machine
 * record — the gate-result exit code, the configured `adapters.gates` and the
 * mission's `## Gates` — never agent prose (ADR 0048). A pass is claimed only for
 * `exitCode === 0`; configured-only controls are never reported as executed.
 *
 * @param {string} missionPath absolute path to the mission's MISSION.md (declarations only)
 * @param {string} slug the mission identity the evidence readers are keyed by
 * @param {string} [repoRoot]
 * @param {ParallixConfiguration} [configuration] operator data root carrying the evidence location
 * @returns {string} block lines, no trailing newline
 */
/**
 * Renders the mission's declared `## Gates` with per-command provenance (PX-0109):
 * executed only when the receipt attests it. Proof reuse rides the receipt's own
 * dated, preparation-scoped line — never an unqualified document restatement (ADR 0048).
 */
function renderDeclaredGateLines(record: { command: string; executedCommands?: string[]; reusedCommands?: string[] } | null, declared: string[]): string[] {
  const renderDeclared = (commands: string[]) => [...new Set(commands)].map(c => `\`${shortCommand(c)}\``).join(', ');
  if (!record) {
    return [`  - Mission \`## Gates\` declared for review-preparation without a recorded execution: ${renderDeclared(declared)}.`];
  }
  // Affirmative provenance (PX-0109): the receipt carries the exact launched
  // declarations; a legacy receipt without them attests only as a whole — its
  // display string is never split on " && ", which a compound command contains.
  const attested = new Set(record.executedCommands ?? [record.command]);
  const reusedSet = new Set(record.reusedCommands ?? []);
  const lines: string[] = [];
  // Execution attestation stands on its own: a duplicate declaration that both
  // launched and proof-reused keeps its executed claim, because the receipt
  // attests each occurrence separately (PX-0109). Proof reuse renders exactly
  // once, in the receipt's dated preparation-scoped line: a document restatement
  // would drop that scope and read as an unqualified verification claim on a
  // later candidate (PX-0109 F100).
  const executedDeclared = declared.filter(c => attested.has(c));
  const unattested = declared.filter(c => !attested.has(c) && !reusedSet.has(c));
  if (executedDeclared.length > 0) {
    lines.push(`  - Mission \`## Gates\` executed per the recorded gate result: ${renderDeclared(executedDeclared)}.`);
  }
  if (unattested.length > 0) {
    lines.push(`  - Mission \`## Gates\` declared but not attested by the recorded execution: ${renderDeclared(unattested)}.`);
  }
  return lines;
}

/**
 * The configured repository gate lines: preHandoff gates run inside review
 * preparation and hard-fail it, so reaching review proves they passed; preReview
 * gates run only on `approve`, after this prompt, and are never claimed executed (PX-0109).
 */
function renderConfiguredGateLines(configured: { preHandoff: { key: string; command: string }[]; preReview: { key: string; command: string }[] }): string[] {
  const lines: string[] = [];
  if (configured.preHandoff.length > 0) {
    lines.push(`  - Configured preHandoff gates executed by review-preparation: ${renderGates(configured.preHandoff)}.`);
  }
  if (configured.preReview.length > 0) {
    lines.push(`  - Configured preReview gates NOT yet run (they run on approve, after this review): ${renderGates(configured.preReview)}.`);
  }
  return lines;
}

/**
 * The completed-controls block is a hard-budgeted prompt insert: no input
 * shape may push the joined block past COMPLETED_CONTROLS_MAX_CHARS. When the
 * assembled lines overflow, the lowest-retention lines are omitted until the
 * block fits. The receipt and the checkpoint evidence lines (retention 0) are
 * never omitted, and those two lines together always fit the budget, so the
 * bound terminates with a truthful subset of the machine records (PX-0109).
 */
function boundCompletedControlsBlock(lines: string[], retention: number[]): string {
  let block = lines.join('\n');
  if (block.length <= COMPLETED_CONTROLS_MAX_CHARS) { return block; }
  const omitted = new Set<number>();
  const dropOrder = lines.map((_, index) => index)
    .sort((a, b) => (retention[b] - retention[a]) || (b - a));
  for (const index of dropOrder) {
    if (block.length <= COMPLETED_CONTROLS_MAX_CHARS || retention[index] === 0) { continue; }
    omitted.add(index);
    block = lines.filter((_, lineIndex) => !omitted.has(lineIndex)).join('\n');
  }
  return block;
}

export function buildCompletedControlsBlock(missionPath: string, slug: string, repoRoot?: string, configuration?: ParallixConfiguration, recordedGates?: readonly string[]): string {
  const root = repoRoot || process.cwd();
  let missionContent = '';
  try { missionContent = fs.readFileSync(missionPath, 'utf8'); } catch { missionContent = ''; }

  const repoKey = tryDeclaredGateEvidenceKey(root);
  const record = readGateResultRecord(repoKey, slug, configuration);
  const declared = parseDeclaredGateCommands(missionContent);
  const preparationReuse = readDeclaredGatePreparationReuse(repoKey, slug, configuration);
  const candidateRevision = resolveCandidateHeadRevision(root);
  let configured = { preHandoff: [], preReview: [] } as { preHandoff: { key: string; command: string }[]; preReview: { key: string; command: string }[] };
  try {
    const gates = loadRepositoryGates(root);
    configured = { preHandoff: gates.preHandoff, preReview: gates.preReview };
  } catch { /* an unreadable config degrades to "nothing configured" */ }

  const hasAnyControl = Boolean(record) || declared.length > 0 || Boolean(preparationReuse) || configured.preHandoff.length > 0 || configured.preReview.length > 0;
  if (!hasAnyControl) { return NO_CONTROLS_LINE; }

  // Retention: configured (3), declarations and historical receipt reuse (2), current reuse (1); receipt/checkpoint never yield (PX-0109).
  const lines: string[] = [];
  const retention: number[] = [];
  const keep = (line: string, priority: number) => { lines.push(line); retention.push(priority); };
  if (record) {
    for (const { line, retention } of renderReceiptBlock(record, preparationReuse)) { keep(line, retention); }
  } else {
    keep('  - No verification gate result is recorded for this mission; report the missing evidence and do not execute verification yourself.', 0);
  }
  if (declared.length > 0) {
    for (const line of renderDeclaredGateLines(record, declared)) { keep(line, 2); }
  }
  for (const line of renderPreparationReuseLines(declared, preparationReuse, candidateRevision, recordedGates)) { keep(line, 1); }
  for (const line of renderConfiguredGateLines(configured)) { keep(line, 3); }
  keep(CHECKPOINT_EVIDENCE_LINE, 0);
  // TASK-2521.03: this block reports controls the workflow actually executed.
  // It used to claim the red-to-green reproduction gate "already ran" whenever a
  // `Reproduction-Test:` line existed in the mission document — a claim derived
  // from a string an agent wrote, for a gate with no production caller. A
  // declared reproduction test is something the reviewer checks, not a control
  // this block may report as executed.
  return boundCompletedControlsBlock(lines, retention);
}

/**
 * @param {{reviewer: string, branch: string, implementer: string, focus?: string, attempt: number, repoRoot?: string, missionPath?: string}} opts
 * @returns {string}
 */
export function buildReviewPrompt({ reviewer, branch, implementer, focus = 'all', attempt, actualReviewer, repoRoot = '', missionPath: missionPathOverride, reviewBaseline, integrationRepair, configuration, slug, recordedGates }: {
  reviewer: string; branch: string; implementer: string; focus?: string; attempt: number; actualReviewer?: string; repoRoot?: string; missionPath?: string; reviewBaseline?: string; integrationRepair?: string;
  /** Operator data root carrying the declared-gate evidence location (PX-0109). */
  configuration?: ParallixConfiguration;
  /** The actual mission identity the review loop owns (PX-0109). */
  slug?: string;
  /** The current recorded gate contract scoping the recorded-source reuse claim (PX-0109 F111). */
  recordedGates?: readonly string[];
}): string {
  return buildCompactReviewPrompt({ reviewer, branch, implementer, focus, attempt, actualReviewer, repoRoot, missionPath: missionPathOverride, reviewBaseline, integrationRepair, configuration, slug, recordedGates });
}

/**
 * @param {{implementer: string, branch: string, attempt: number, repoRoot?: string, missionPath?: string}} opts
 * @returns {string}
 */
export function buildActOnReviewPrompt({ implementer, branch, attempt, reviewOutcome = '?', actualImplementer, repoRoot = '', missionPath: missionPathOverride, reviewBaseline }: {
  implementer: string; branch: string; attempt: number; reviewOutcome?: string; actualImplementer?: string; repoRoot?: string; missionPath?: string; reviewBaseline?: string;
}): string {
  return buildCompactActOnReviewPrompt({ implementer, branch, attempt, reviewOutcome, actualImplementer, repoRoot, missionPath: missionPathOverride, reviewBaseline });
}

/**
 * @param {{reviewer: string, branch: string, implementer: string, focus?: string, attempt: number, actualReviewer?: string, repoRoot?: string, missionPath?: string}} opts
 * @returns {string}
 */
export function buildCompactReviewPrompt({ reviewer, branch, implementer, focus = 'all', attempt, actualReviewer, repoRoot = '', missionPath: missionPathOverride, reviewBaseline, integrationRepair = '', configuration, slug: explicitSlug, recordedGates }: {
  reviewer: string; branch: string; implementer: string; focus?: string; attempt: number; actualReviewer?: string; repoRoot?: string; missionPath?: string; reviewBaseline?: string;
  /** Integration repair context (TASK-2620); empty when the round follows no integration repair. */
  integrationRepair?: string;
  /** Operator data root carrying the declared-gate evidence location (PX-0109). */
  configuration?: ParallixConfiguration;
  /** The actual mission identity the review loop owns; the declared-gate evidence readers are keyed by it (PX-0109). */
  slug?: string;
  /** The current recorded gate contract scoping the recorded-source reuse claim (PX-0109 F111). */
  recordedGates?: readonly string[];
}): string {
  // The review loop owns the mission identity: a configured branch prefix (for
  // example `change/`) makes the branch-derived slug wrong, and the evidence
  // readers must never look up the prefixed branch as a mission (PX-0109).
  const slug = explicitSlug ?? branch.replace(/^mission\//, '');
  const finalReviewer = actualReviewer || reviewer;
  const year = getMissionYear(slug, repoRoot || process.cwd());
  const missionPath = resolveMissionPath(slug, repoRoot, missionPathOverride);
  const primaryBranch = resolvePrimaryBranch(repoRoot);
  const artifactDir = resolveArtifactDir(repoRoot || process.cwd());
  const promptConfiguration = resolvePromptConfiguration(repoRoot || process.cwd());
  const template = assembleStagePrompt('review', promptConfiguration);
  // Dry-run output preserves the runtime-selected agent as a placeholder.
  // Resolve its entrypoint from the configured reviewer instead, because the
  // placeholder is deliberately not a registered agent family.
  const entrypointAgent = finalReviewer === '{{AGENT_NAME}}' ? reviewer : finalReviewer;
  return template
    .replaceAll('{{branch}}',           branch)
    .replaceAll('{{reviewer}}',         finalReviewer)
    .replaceAll('{{implementer}}',      implementer)
    .replaceAll('{{focus}}',            focus)
    .replaceAll('{{attempt}}',          String(attempt))
    .replaceAll('{{slug}}',             slug)
    .replaceAll('{{missionPath}}',      missionPath)
    .replaceAll('{{artifactDir}}',      artifactDir)
    .replaceAll('{{primaryBranch}}',    primaryBranch)
    .replaceAll('{{reviewBaseline}}',   resolveReviewBaseline(reviewBaseline, primaryBranch))
    .replaceAll('{{integrationRepair}}', integrationRepair)
    .replaceAll('YYYY',                year)
    .replaceAll('{{review_entrypoint}}', reviewEntrypoint(entrypointAgent))
    // The machine evidence is inserted after every template pass, through a
    // replacement callback: a recorded gate command containing `YYYY`, `$&` or
    // another template token is literal prompt text, never rescanned or
    // reinterpreted by a later substitution (PX-0109).
    .replaceAll('{{completedControls}}', () => buildCompletedControlsBlock(missionPath, slug, repoRoot, configuration, recordedGates));
}

/**
 * @param {{implementer: string, branch: string, attempt: number, reviewOutcome?: string, actualImplementer?: string, repoRoot?: string, missionPath?: string}} opts
 * @returns {string}
 */
export function buildCompactActOnReviewPrompt({ implementer, branch, attempt, reviewOutcome = '?', actualImplementer, repoRoot = '', missionPath: missionPathOverride, reviewBaseline }: {
  implementer: string; branch: string; attempt: number; reviewOutcome?: string; actualImplementer?: string; repoRoot?: string; missionPath?: string; reviewBaseline?: string;
}): string {
  const slug = branch.replace(/^mission\//, '');
  const finalImplementer = actualImplementer || implementer;
  const year = getMissionYear(slug, repoRoot || process.cwd());
  const missionPath = resolveMissionPath(slug, repoRoot, missionPathOverride);
  const primaryBranch = resolvePrimaryBranch(repoRoot);
  const artifactDir = resolveArtifactDir(repoRoot || process.cwd());
  const promptConfiguration = resolvePromptConfiguration(repoRoot || process.cwd());
  const template = assembleStagePrompt('act-on-review', promptConfiguration);
  return template
    .replaceAll('{{branch}}',                  branch)
    .replaceAll('{{implementer}}',             finalImplementer)
    .replaceAll('{{attempt}}',                 String(attempt))
    .replaceAll('{{slug}}',                    slug)
    .replaceAll('{{missionPath}}',             missionPath)
    .replaceAll('{{artifactDir}}',             artifactDir)
    .replaceAll('{{primaryBranch}}',           primaryBranch)
    .replaceAll('{{reviewBaseline}}',          resolveReviewBaseline(reviewBaseline, primaryBranch))
    .replaceAll('{{review_outcome}}',          reviewOutcome)
    .replaceAll('YYYY',                       year)
    .replaceAll('{{act_on_review_entrypoint}}', actOnReviewEntrypoint(finalImplementer));
}
