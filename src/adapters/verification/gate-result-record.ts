import * as fs from 'node:fs';
import * as pathMod from 'node:path';
import { writeJson, resolveParallixHome } from '../storage/storage.js';
import { observeRepositoryIdentity } from '../git/repository-identity.js';
import { canonicalMissionRepositoryKey } from '../filesystem/mission-repository-key.js';
import { git } from '../git/git.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';

/** The gate-result artifact a lifecycle command leaves for the board to read. */
export interface GateResultRecord {
  /** Verification area the gate ran for. */
  readonly area: string;
  /** Gate command line, recorded so the status can be traced to what ran. */
  readonly command: string;
  /** Process exit code. `0` is the only passing value. */
  readonly exitCode: number;
  readonly status: 'passed' | 'failed';
  readonly recordedAt: string;
  /** Exact declared commands the command string represents (PX-0109). */
  readonly executedCommands?: string[];
  /** Declared commands settled from a reusable proof instead of launching in this run (PX-0109). */
  readonly reusedCommands?: string[];
}

/**
 * The operator-local evidence root for declared-gate observations (PX-0109).
 * Both artifacts live under the parallix-owned data root, never inside a
 * candidate checkout: a supported checkout's Git rules may not ignore the
 * mission directory's `.workflow/`, and an untracked entry there would dirty
 * the worktree and invalidate its clean verification proof. Recording stays an
 * operator-local observation (ADR 0048) in every supported checkout.
 */
const DECLARED_GATE_EVIDENCE_DIR = 'declared-gate-evidence';

/** The two operator-local declared-gate observation file names (PX-0109). */
export const GATE_RESULT_FILE_NAME = 'gate-result.json';
export const GATE_PREPARATION_REUSE_FILE_NAME = 'gate-preparation-reuse.json';

/**
 * Resolve a mission's operator-local declared-gate evidence file. The data
 * root honors the same configuration precedence as the rest of the
 * parallix-owned state (`PARALLIX_HOME` when composed, else the platform
 * state directory), and the evidence is scoped to the canonical repository
 * identity: two unrelated repositories that both carry the same mission slug
 * never share, overwrite or invalidate each other's observations (PX-0109).
 * The writer and the review-controls readback always agree on the location.
 * The slug is a per-mission directory component beside the fixed artifact
 * names, never a prefix concatenated onto a file name: a valid 250-byte slug
 * plus the suffix exceeded the 255-byte component limit and the writer's catch
 * dropped the receipt silently, while the slug already names the mission's own
 * directory and so fits a component (PX-0109 F105).
 */
export function declaredGateEvidenceFile(repoKey: string, slug: string, fileName: string,
  options: { configuration?: ParallixConfiguration; ensureDir?: boolean } = {}): string {
  return pathMod.join(resolveParallixHome({ configuration: options.configuration, ensureDir: Boolean(options.ensureDir) }),
    DECLARED_GATE_EVIDENCE_DIR, repoKey, slug, fileName);
}

/**
 * The operator-local evidence key for a checkout: the canonical mission
 * repository key — the same bounded key retained mission history uses — over
 * the repository's stable history root, the first entry of `git worktree
 * list`, which is the bare repository root in a supported checkout. Linked
 * worktrees of one repository therefore agree on the key, and removing any
 * linked worktree — including the first non-bare one — never rotates it, so a
 * receipt or reuse claim written from one checkout stays readable from every
 * other unchanged checkout (PX-0109 F116). Unrelated repositories keep
 * distinct keys, so one repository's preparation can never overwrite or clear
 * another's observations, and the fixed-length key always fits a filesystem
 * path component (PX-0109 F106).
 */
export function declaredGateEvidenceKey(rootDir: string): string {
  return canonicalMissionRepositoryKey(observeRepositoryIdentity(rootDir).historyRoot);
}

/**
 * Record the outcome of a verification gate run as an operator-local
 * observation.
 *
 * The status is the process exit code and nothing else — ADR 0048 classifies an
 * agent's own prose about a gate as an unverifiable claim (failure class 1), so
 * the board must never derive gate state from checkpoint narrative. The record
 * lives outside every candidate checkout, so it can never dirty the tree it
 * observes.
 *
 * Returns the written record, or `null` when the artifact could not be written;
 * recording never blocks the command that produced the result.
 */
export function recordGateResult(
  slug: string,
  result: { area: string; command: string; exitCode: number | null; executedCommands?: string[]; reusedCommands?: string[] },
  options: { now?: () => Date; configuration?: ParallixConfiguration; rootDir?: string } = {},
): GateResultRecord | null {
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : 1;
  // Proof-reuse provenance stays out of the artifact when empty: the receipt
  // names what actually executed, and only adds which commands were reused
  // (PX-0109). The exact launched declarations ride as structured data, since
  // the joined display string is ambiguous for compound commands (PX-0109).
  const executedCommands = (result.executedCommands ?? []).filter(command => typeof command === 'string' && command.length > 0);
  const reusedCommands = (result.reusedCommands ?? []).filter(command => typeof command === 'string' && command.length > 0);
  const record: GateResultRecord = {
    area: result.area,
    command: result.command,
    exitCode,
    status: exitCode === 0 ? 'passed' : 'failed',
    recordedAt: (options.now ? options.now() : new Date()).toISOString(),
    ...(executedCommands.length > 0 ? { executedCommands } : {}),
    ...(reusedCommands.length > 0 ? { reusedCommands } : {}),
  };
  try {
    const repoKey = declaredGateEvidenceKey(options.rootDir ?? process.cwd());
    // An execution receipt supersedes preparation reuse for this same repository.
    clearPreparationReuseAt(repoKey, slug, options.configuration);
    writeJson(declaredGateEvidenceFile(repoKey, slug, GATE_RESULT_FILE_NAME,
      { configuration: options.configuration, ensureDir: true }), record);
    return record;
  } catch {
    return null;
  }
}

/**
 * The candidate checkout's current HEAD, best-effort (PX-0109 F96): null when
 * the root is not a readable git checkout, so an unpinned claim stays possible
 * but never fabricates a candidate identity.
 */
export function resolveCandidateHeadRevision(rootDir: string): string | null {
  try {
    const head = git(['-C', rootDir, 'rev-parse', 'HEAD']);
    const revision = head.status === 0 ? head.stdout.trim() : '';
    return revision.length > 0 ? revision : null;
  } catch {
    return null;
  }
}

/**
 * Record that the latest review preparation settled its declared gates from
 * reusable proof without launching them (PX-0109). A fully proof-reused
 * preparation launches nothing, so the receipt stays at the last real
 * execution's record; this artifact carries the latest preparation's reuse
 * beside that history. The record pins only the covered candidate identity the
 * proof lookup accepted and carried (PX-0109 F96/F97) — never a HEAD sampled
 * at recording time — so a checkout that moved between proof acceptance and
 * recording cannot have its later HEAD mistaken for the covered candidate. An
 * unknown or spanning candidate stays unpinned and the readback labels the
 * claim historical. Returns the written record, or `null` when there is no
 * reuse to report or the artifact could not be written; recording never blocks
 * the preparation that produced the result.
 */
export function recordDeclaredGatePreparationReuse(
  slug: string,
  reuse: { reusedCommands: string[]; source?: 'recorded' | 'document'; candidateRevision?: string },
  options: { now?: () => Date; configuration?: ParallixConfiguration; rootDir?: string } = {},
): { reusedCommands: string[]; recordedAt: string; source?: 'recorded' | 'document'; candidateRevision?: string } | null {
  const reusedCommands = reuse.reusedCommands.filter(command => typeof command === 'string' && command.length > 0);
  if (reusedCommands.length === 0) { return null; }
  const candidateRevision = reuse.candidateRevision;
  const record = { reusedCommands, recordedAt: (options.now ? options.now() : new Date()).toISOString(),
    ...(reuse.source ? { source: reuse.source } : {}),
    ...(candidateRevision ? { candidateRevision } : {}) };
  try {
    writeJson(declaredGateEvidenceFile(declaredGateEvidenceKey(options.rootDir ?? process.cwd()), slug, GATE_PREPARATION_REUSE_FILE_NAME,
      { configuration: options.configuration, ensureDir: true }), record);
    return record;
  } catch {
    return null;
  }
}

/**
 * Remove the preparation-reuse artifact: a fresh execution receipt supersedes
 * the current preparation's reuse claim, so the two never contradict (PX-0109).
 * Removal never blocks the run that produced it.
 */
export function clearDeclaredGatePreparationReuse(slug: string,
  options: { configuration?: ParallixConfiguration; rootDir?: string } = {}): void {
  const repoKey = tryDeclaredGateEvidenceKey(options.rootDir);
  if (repoKey) { clearPreparationReuseAt(repoKey, slug, options.configuration); }
}

export function tryDeclaredGateEvidenceKey(rootDir?: string): string | null {
  try { return declaredGateEvidenceKey(rootDir ?? process.cwd()); }
  catch { return null; }
}

function clearPreparationReuseAt(repoKey: string, slug: string, configuration?: ParallixConfiguration) {
  try {
    fs.rmSync(declaredGateEvidenceFile(repoKey, slug, GATE_PREPARATION_REUSE_FILE_NAME, { configuration }), { force: true });
  } catch { /* an unreadable directory leaves the artifact for the next supersede */ }
}
