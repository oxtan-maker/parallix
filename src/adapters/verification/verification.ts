import { recognizedFailureReason } from '../../domain/failure-reason.js';
import { gateFailureReasonFromProcess } from '../../domain/failure-classification.js';
import { assertIndependentGateInvocation } from '../../application/ports/gate-admission.js';
import { verificationEnvironment } from '../config/verification-environment.js';
import { verificationDigest as digest, readVerificationInputs } from './verification-proof-inputs.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { git, isOutputLimitFailure, run } from '../git/git.js';
import type { SpawnSyncOptions } from 'node:child_process';
import { loadAdapterConfig } from '../config/product-config.js';
import { log } from '../../application/presentation/cli-format.js';
import * as fsMod from 'node:fs';
import * as pathMod from 'node:path';
import { getPrimaryBranch } from '../filesystem/mission-utils.js';
import { resolveParallixHome, readJson, writeJson } from '../storage/storage.js';
import { captureFailedVerification } from './verification-failure-capture.js';
import { createActiveVerificationIdentity, readActiveVerificationProof, writeActiveVerificationProof } from './active-verification-proof.js';
export { readCleanTreeGateProof, writeCleanTreeGateProof } from './active-verification-proof.js';
interface GitOptions {
  encoding?: BufferEncoding;
  stdio?: SpawnSyncOptions['stdio'];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  maxBuffer?: number;
  [key: string]: unknown;
}

interface GitResult {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  error?: Error | null;
}

export type VerificationGateResult = Pick<GitResult, 'status'> & Partial<Omit<GitResult, 'status'>> & { failureReason?: import('../../domain/failure-reason.js').FailureReason };
type VerificationRunOptions = { progressLabel?: string } & import("../../application/ports/review-preparation-workflow.js").ReviewPreparationGitOptions
  & Pick<GitOptions, 'cwd' | 'env' | 'encoding' | 'maxBuffer'>;
export type VerificationRunner = (_command: string, _args: string[], _options?: VerificationRunOptions) => VerificationGateResult;

export type GitFn = (_args: string[], _options?: GitOptions) => GitResult;

export interface VerificationAdapterConfig {
  command: string | null;
  defaultArea: string;
}

/** Adapter-owned machine markers for unchanged-tree verifier contention. */
export function isTransientVerificationFailure(output: { stdout?: unknown; stderr?: unknown; failureReason?: unknown }): boolean {
  return recognizedFailureReason(output.failureReason)?.code === 'cpu-budget-exceeded';
}

export interface VerificationProof {
  rootDir: string;
  branch?: string;
  area: string;
  command: string | null;
  commit: string;
  tree: string;
  verifiedAt: string;
}

export interface ReusableVerificationProof {
  version: 3;
  identity: string;
  command: string;
  inputFingerprint: string;
  toolchain: string;
  commit: string;
  tree: string;
  context: string;
  verifiedAt: string;
  status: 'passed';
}

export interface PublishedTreeStateOk {
  ok: true;
  rootDir: string;
  commit: string;
  tree: string;
}

export interface PublishedTreeStateFail {
  ok: false;
  error: string;
}

export type PublishedTreeState = PublishedTreeStateOk | PublishedTreeStateFail;

// parallix targets arbitrary repositories, so there is no universal gate
// command. When adapters.verification.command is not configured, verification
// is a no-op pass ("no validation"). A repository opts into a real gate by
// declaring the command in workflow.config.json.
export const DEFAULT_AREA = 'docs';
// Shell-safe no-op so this is harmless if pasted into a command sequence: `:` is
// the bash null command and `#` comments the explanation.
export const NO_GATE_NOTICE = ': # no verification gate configured (set adapters.verification.command)';

export function resolveVerificationAdapter(rootDir: string = process.cwd()): VerificationAdapterConfig {
  const config = loadAdapterConfig(rootDir);
  const verification = (config.verification as { command?: unknown; defaultArea?: unknown }) || {};
  const command = typeof verification.command === 'string' && verification.command.trim()
    ? verification.command.trim()
    : null;
  const defaultArea = typeof verification.defaultArea === 'string' && verification.defaultArea.trim()
    ? verification.defaultArea.trim()
    : DEFAULT_AREA;

  return { command, defaultArea };
}

const KNOWN_CHANGE_AREAS = ['lib', 'server', 'auth-server', 'web-client', 'docs', 'workflow', 'android', 'kubernetes'];
const WORKFLOW_OWNED_DIRS = new Set(['test', 'scripts', 'config', 'prompts', 'data']);

/** @param {string} filesOutput */
export function detectAreasFromChangedFiles(filesOutput: string): string[] {
  const areas = new Set<string>();
  filesOutput.split('\n').forEach((rawFile) => {
    const file = rawFile.trim();
    if (!file || !file.includes('/')) { return; }
    const topDir = file.split('/')[0];
    if (KNOWN_CHANGE_AREAS.includes(topDir)) {
      areas.add(topDir);
      return;
    }
    if (WORKFLOW_OWNED_DIRS.has(topDir)) {
      areas.add('workflow');
    }
  });
  return Array.from(areas);
}

/**
 * Detect the verification area from files changed in the mission's worktree
 * relative to the primary branch. Returns null when no mission context or
 * relevant changed files are available.
 */
export function detectMissionChangedArea(
  missionDir: string | null,
  rootDir: string = process.cwd(),
  options: { gitRunner?: GitFn; baseBranch?: string } = {}
): string | null {
  if (!missionDir) { return null; }

  const gitRunner = options.gitRunner || git;
  let baseBranch = options.baseBranch;
  if (!baseBranch) {
    try {
      baseBranch = getPrimaryBranch(rootDir, gitRunner);
    } catch {
      return null;
    }
  }

  const diffResult = gitRunner(['-C', rootDir, 'diff', '--name-only', `${baseBranch}...HEAD`]);
  if (diffResult.status !== 0 || !diffResult.stdout || !diffResult.stdout.trim()) {
    return null;
  }

  const areas = detectAreasFromChangedFiles(diffResult.stdout);
  // A verification command accepts one area. Mixed-area changes must use the
  // strict superset rather than silently choosing the first path in git's
  // alphabetical output (for example, docs before lib).
  if (areas.length > 1) { return 'all'; }
  return areas[0] || null;
}

/** Resolve an explicit, diff-scoped, or configured verification area. */
export function resolveEffectiveArea(area: string | undefined, rootDir: string = process.cwd(), missionDir: string | null = null): string {
  if (area) { return area; }
  const { defaultArea } = resolveVerificationAdapter(rootDir);
  return detectMissionChangedArea(missionDir, rootDir) || defaultArea;
}

/** @param {string} [area] @param {string} [rootDir] @param {string|null} [missionDir] */
export function formatVerificationCommand(area: string | undefined, rootDir: string = process.cwd(), missionDir: string | null = null): string {
  const { command } = resolveVerificationAdapter(rootDir);
  // An already-resolved area is authoritative. Only resolve from mission
  // context when the caller has not supplied one.
  const effectiveArea = area || resolveEffectiveArea(undefined, rootDir, missionDir);
  if (!command) {
    return NO_GATE_NOTICE;
  }
  return command.replaceAll('{{area}}', effectiveArea || DEFAULT_AREA);
}

/** @param {string} [area] @param {{rootDir?: string, log?: (_message: string) => void, stdio?: SpawnSyncOptions['stdio'], runFn?: VerificationRunner}} [options] */
export function runVerificationGate(area: string | undefined, options: { rootDir?: string; log?: (_message: string) => void; stdio?: VerificationRunOptions['stdio']; runFn?: VerificationRunner; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): VerificationGateResult {
  assertIndependentGateInvocation();
  const rootDir = options.rootDir || process.cwd();
  const { command, defaultArea } = resolveVerificationAdapter(rootDir);
  const effectiveArea = area || defaultArea;

  if (!command) {
    const info = options.log || log.info;
    info(`No verification gate configured for area: ${effectiveArea}; default is no validation. `
      + 'Set adapters.verification.command in workflow.config.json to enforce one.');
    return { status: 0 };
  }

  const { stdio = 'inherit' } = options;
  const runFn: VerificationRunner = options.runFn ?? run;
  let result: VerificationGateResult;
  try {
    result = runFn('bash', ['-c', command.replaceAll('{{area}}', effectiveArea)], {
      progressLabel: `Repository verification (${effectiveArea})`,
      env: verificationEnvironment(options.env ?? { ...process.env }),
      cwd: rootDir,
      stdio,
      ...(stdio === 'pipe' ? { encoding: 'utf8', maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024 } : {}),
    });
  } catch (error) {
    // A gate whose output cannot be captured cannot be certified as passed; report the
    // failed check instead of letting a truncated stream look like a clean run.
    if (!isOutputLimitFailure(error)) { throw error; }
    result = { status: null, signal: null, stdout: '', stderr: error.message };
  }
  return { ...result, failureReason: result.failureReason ?? gateFailureReasonFromProcess(result) };
}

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
}

/** Relative location of the gate-result artifact inside a mission directory. */
export const GATE_RESULT_RELATIVE_PATH = pathMod.join('.workflow', 'gate-result.json');

/**
 * Record the outcome of a verification gate run beside the mission.
 *
 * The status is the process exit code and nothing else — ADR 0048 classifies an
 * agent's own prose about a gate as an unverifiable claim (failure class 1), so
 * the board must never derive gate state from checkpoint narrative. `.workflow/`
 * is ignored by Git, which keeps this an operator-local observation of a local
 * run rather than a committed assertion about the tree.
 *
 * Returns the written record, or `null` when the artifact could not be written;
 * recording never blocks the command that produced the result.
 */
export function recordGateResult(
  missionDir: string,
  result: { area: string; command: string; exitCode: number | null },
  options: { now?: () => Date } = {},
): GateResultRecord | null {
  const exitCode = typeof result.exitCode === 'number' ? result.exitCode : 1;
  const record: GateResultRecord = {
    area: result.area,
    command: result.command,
    exitCode,
    status: exitCode === 0 ? 'passed' : 'failed',
    recordedAt: (options.now ? options.now() : new Date()).toISOString(),
  };
  const target = pathMod.join(missionDir, GATE_RESULT_RELATIVE_PATH);
  try {
    writeJson(target, record);
    return record;
  } catch {
    return null;
  }
}

/**
 * Fingerprint every tracked input for an expensive verifier. This deliberately
 * uses the complete tracked index rather than a guessed changed-file subset:
 * an incomplete manifest must execute, never reuse. Any dirty worktree fails
 * closed before the index fingerprint can be trusted.
 */
export function createVerificationProofIdentity(command: string, rootDir: string = process.cwd(), options: { configuration?: ParallixConfiguration; gitRunner?: GitFn; context?: string } = {}): { ok: boolean; identity?: string; inputFingerprint?: string; toolchain?: string; commit?: string; tree?: string; context?: string; error?: string } {
  if (typeof command !== 'string' || !command.trim()) {
    return { ok: false, error: 'verification proof requires a non-empty command' };
  }
  const gitRunner = options.gitRunner || git;
  const inputs = readVerificationInputs(rootDir, gitRunner, options.configuration?.agents.searchPath ?? '');
  if (!inputs.ok) { return inputs; }
  const { root: resolvedRoot, trackedOutput, branch, toolchain } = inputs;
  const state = readPublishedTreeState(resolvedRoot, { gitRunner });
  if (!state.ok) { return state; }
  const inputFingerprint = digest(trackedOutput);
  const context = options.context || '';
  return {
    ok: true,
    inputFingerprint,
    toolchain,
    commit: state.commit,
    tree: state.tree,
    context,
    identity: digest(JSON.stringify({ version: 3, root: resolvedRoot, branch, command: command.trim(), inputFingerprint, toolchain, commit: state.commit, tree: state.tree, context })),
  };
}

export function verificationProofPath(identity: string, homeDir: string = resolveParallixHome({ ensureDir: false })): string {
  return pathMod.join(homeDir, 'verification-proofs', `${identity}.json`);
}

export function readReusableVerificationProof(command: string, rootDir: string = process.cwd(), options: { configuration?: ParallixConfiguration; gitRunner?: GitFn; proofPath?: string; context?: string } = {}): { ok: boolean; proof?: ReusableVerificationProof; identity?: string; error?: string } {
  const identityResult = createVerificationProofIdentity(command, rootDir, options);
  if (!identityResult.ok) { return identityResult; }
  const filePath = options.proofPath || verificationProofPath(identityResult.identity!, resolveParallixHome({ configuration: options.configuration, ensureDir: false }));
  const result = readJson<ReusableVerificationProof>(filePath);
  const proof = result.data;
  if (!result.ok || !validVerificationProof(proof, identityResult, command)) {
    return { ok: false, identity: identityResult.identity, error: 'verification proof is missing, malformed, or does not match current inputs' };
  }
  return { ok: true, proof, identity: identityResult.identity };
}

function validVerificationProof(proof: ReusableVerificationProof | null | undefined, identityResult: ReturnType<typeof createVerificationProofIdentity>, command: string): proof is ReusableVerificationProof {
  return !(!proof || proof.version !== 3 || proof.status !== 'passed'
    || proof.identity !== identityResult.identity || proof.command !== command.trim()
    || proof.inputFingerprint !== identityResult.inputFingerprint || proof.toolchain !== identityResult.toolchain
    || proof.commit !== identityResult.commit || proof.tree !== identityResult.tree || proof.context !== identityResult.context);
}

export function writeReusableVerificationProof(command: string, rootDir: string = process.cwd(), options: { configuration?: ParallixConfiguration; gitRunner?: GitFn; proofPath?: string; expectedIdentity?: string; context?: string } = {}): { ok: boolean; proof?: ReusableVerificationProof; identity?: string; error?: string } {
  const identityResult = createVerificationProofIdentity(command, rootDir, options);
  if (!identityResult.ok) { return identityResult; }
  if (options.expectedIdentity && identityResult.identity !== options.expectedIdentity) {
    return { ok: false, identity: identityResult.identity, error: 'verification inputs changed while the gate was running' };
  }
  const proof: ReusableVerificationProof = {
    version: 3,
    identity: identityResult.identity!,
    command: command.trim(),
    inputFingerprint: identityResult.inputFingerprint!,
    toolchain: identityResult.toolchain!,
    commit: identityResult.commit!,
    tree: identityResult.tree!,
    context: identityResult.context!,
    verifiedAt: new Date().toISOString(),
    status: 'passed',
  };
  try {
    writeJson(options.proofPath || verificationProofPath(proof.identity, resolveParallixHome({ ensureDir: true, configuration: options.configuration })), proof, { mode: 0o600 });
  } catch {
    return { ok: false, identity: proof.identity, error: 'verification proof could not be written' };
  }
  return { ok: true, proof, identity: proof.identity };
}

/** @param {string} rootDir @param {{gitRunner?: GitFn}} [options] */
export function readPublishedTreeState(rootDir: string, options: { gitRunner?: GitFn } = {}): PublishedTreeState {
  const gitRunner = options.gitRunner || git;
  const resolvedRoot = fsMod.realpathSync(rootDir);
  const commitResult = gitRunner(['-C', resolvedRoot, 'rev-parse', 'HEAD']);
  const treeResult = gitRunner(['-C', resolvedRoot, 'rev-parse', 'HEAD^{tree}']);

  const commit = commitResult.stdout ? commitResult.stdout.trim() : '';
  const tree = treeResult.stdout ? treeResult.stdout.trim() : '';
  if (commitResult.status !== 0 || treeResult.status !== 0 || !commit || !tree) {
    return {
      ok: false,
      error: `could not resolve current published tree for ${resolvedRoot}`
    };
  }

  return { ok: true, rootDir: resolvedRoot, commit, tree };
}

/** Cap of captured verifier characters carried on a structured gate failure. */

/** Resolve the exact command that executes for this area, never its template. */
function resolveVerificationCommand(rootDir: string, area?: string): string | null {
  const { command, defaultArea } = resolveVerificationAdapter(rootDir);
  return command?.replaceAll('{{area}}', area || defaultArea) || null;
}

/** @param {string} [area] @param {string} [rootDir] @param {{gitRunner?: GitFn, runFn?: VerificationRunner, stdio?: SpawnSyncOptions['stdio'], maxBuffer?: number}} [options] */
function readPublishedVerificationProof(command: string | null, rootDir: string, gitRunner: GitFn, proofPath: string | undefined) {
  return command ? readReusableVerificationProof(command, rootDir, { gitRunner, proofPath }) : { ok: false };
}

export function captureVerifiedTreeProof(area: string | undefined, rootDir: string = process.cwd(), options: { gitRunner?: GitFn; runFn?: VerificationRunner; stdio?: VerificationRunOptions['stdio']; maxBuffer?: number; proofPath?: string; missionId?: string } = {}): { ok: boolean; proof?: VerificationProof; error?: string; exitCode?: number | null; command?: string | null; cwd?: string; stdout?: string; stderr?: string; recoveryEvidence?: import('../../application/recovery-evidence.js').RecoveryEvidenceRef; recoveryEvidenceError?: string; failureReason?: import('../../domain/failure-reason.js').FailureReason; signal?: string | null } {
  const {
    gitRunner = git,
    runFn = run,
    // Pipe the gate so a failing verification can capture its stdout/stderr into
    // the structured gate failure below. Inherit would discard the diagnostic
    // (the task-2373.01 loss), so publication captures rather than streams.
    stdio = 'pipe',
    maxBuffer,
    proofPath,
  } = options;

  const before = readPublishedTreeState(rootDir, { gitRunner });
  if (!before.ok) { return before; }

  const command = resolveVerificationCommand(before.rootDir, area);
  const reusable = readPublishedVerificationProof(command, before.rootDir, gitRunner, proofPath);
  if (reusable.ok) {
    return {
      ok: true,
      proof: {
        rootDir: before.rootDir,
        branch: gitRunner(['-C', before.rootDir, 'branch', '--show-current']).stdout.trim(),
        area: area || resolveVerificationAdapter(before.rootDir).defaultArea,
        command,
        commit: before.commit,
        tree: before.tree,
        verifiedAt: reusable.proof!.verifiedAt,
      },
    };
  }

  const verification = runVerificationGate(area, {
    rootDir: before.rootDir,
    runFn,
    stdio,
    maxBuffer,
  });
  if (verification.status !== 0) {
    return captureFailedVerification(before, verification, command);
  }

  const after = readPublishedTreeState(before.rootDir!, { gitRunner });
  if (!after.ok) { return after; }
  if (after.commit !== before.commit || after.tree !== before.tree) {
    return {
      ok: false,
      error: `verification proof became stale while publishing ${before.rootDir}`
    };
  }

  const { defaultArea } = resolveVerificationAdapter(before.rootDir!);
  const effectiveArea = area || defaultArea;

  return {
    ok: true,
    proof: {
      rootDir: before.rootDir!,
      branch: gitRunner(['-C', before.rootDir!, 'branch', '--show-current']).stdout.trim(),
      area: effectiveArea,
      command: command || null,
      commit: after.commit,
      tree: after.tree,
      verifiedAt: new Date().toISOString()
    }
  };
}

/** @param {{rootDir?: string, commit?: string, tree?: string}} proof @param {string} [rootDir] @param {{gitRunner?: GitFn}} [opts] */
export function assertVerifiedTreeProof(proof: { rootDir?: string; branch?: string; commit?: string; tree?: string }, rootDir: string = process.cwd(), opts: { gitRunner?: GitFn } = {}): { ok: boolean; proof?: PublishedTreeState; error?: string } {
  if (!proof || typeof proof !== 'object') {
    return { ok: false, error: 'missing verification proof' };
  }

  const o = opts;
  const gitRunner = o.gitRunner || git;
  const current = readPublishedTreeState(rootDir, { gitRunner });
  if (!current.ok) { return current; }

  if (proof.rootDir !== current.rootDir) {
    return { ok: false, error: `verification proof was captured from a different checkout: ${proof.rootDir}` };
  }
  if (proof.commit !== current.commit || proof.tree !== current.tree) {
    return { ok: false, error: 'verification proof does not match the tree being published' };
  }

  return { ok: true, proof: current };
}

export default async function runWorkflow(args: string[], options: { log?: (_message: string) => void; configuration?: ParallixConfiguration } = {}): Promise<VerificationGateResult> {
  assertIndependentGateInvocation();
  const logFn = options.log || log.plain;
  const root = process.cwd();
  const area = resolveEffectiveArea(args[0] || options.configuration?.runtime.verifyArea, root);
  logFn(`Running verification gate for area: ${area}...`);
  const command = formatVerificationCommand(area, root);
  const before = createActiveVerificationIdentity(command, root, options);
  if (before.ok === false && 'blocked' in before) { logFn(before.error); return { status: 1 }; }
  const reusable = readActiveVerificationProof(command, root, options);
  if (reusable.ok) {
    logFn(reusable.diagnostic);
    return { status: 0 };
  }
  const { runConfiguredVerification } = await import('./configured-verification.js');
  const result = await runConfiguredVerification(area, root, options.configuration, 'verification');
  if (result.status === 0 && before.ok) {
    const written = writeActiveVerificationProof(command, root, { ...options, expectedIdentity: before.identity });
    if (written.ok === false) { logFn(`Active verification proof unavailable (${written.error}).`); }
  }
  return result;
}
