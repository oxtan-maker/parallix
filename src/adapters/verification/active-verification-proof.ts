import type { VerificationReadSnapshot } from './verification-read-snapshot.js';
import path from 'node:path';
import { readIntegrationVerificationProof } from './integration-verification-proof.js';
import fs from 'node:fs';
import { activeVerificationScope, createActiveVerificationIdentity, type ActiveVerificationIdentity, type ActiveVerificationOptions as Options } from './active-verification-identity.js';
export { createActiveVerificationIdentity } from './active-verification-identity.js';
import { git, type GitReader } from '../git/git.js';
import { completedRebaseLineage, ensureRebaseCompletionRecorder } from '../git/rebase-completion-recorder.js';
import { verificationEquivalentRevision } from '../git/revision-equivalence.js';
import { readJson, resolveParallixHome, writeJson } from '../storage/storage.js';
import { readCheckoutCurrency, verificationToolchainIdentity, type VerificationInputs } from './verification-proof-inputs.js';
import type { ReusableGateProofOptions } from '../../application/ports/integration-verification-evidence.js';

interface ActiveProof {
  policy: 'active-review-v1';
  scope: string;
  inputFingerprint: string;
  toolchain: string;
  coveredCommit: string;
  verifiedCommit: string;
  status: 'passed' | 'failed';
  verifiedAt: string;
  integrationContext?: string;
}

const revision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40,64}$/.test(value);

function proofPath(scope: string, options: Options): string {
  return options.proofPath ?? path.join(resolveParallixHome({ configuration: options.configuration, ensureDir: false }),
    'active-verification-proofs', `${scope}.json`);
}

function matchesProof(proof: ActiveProof | null, scope: string, toolchain: string): proof is ActiveProof {
  return Boolean(proof && proof.policy === 'active-review-v1' && (proof.status === 'passed' || proof.status === 'failed')
    && proof.scope === scope && proof.toolchain === toolchain && revision(proof.coveredCommit)
    && revision(proof.verifiedCommit) && typeof proof.inputFingerprint === 'string');
}

function completedRebaseCovers(root: string, branch: string, from: string, to: string, gitRunner: GitReader = git): boolean {
  return completedRebaseLineage(root, branch, from, to, gitRunner) !== null;
}

/** Active/review scheduling evidence, with completed-rebase coverage. Each accepted
 * result carries the checkout revision it accepted reuse for (`candidateRevision`)
 * beside the proof's original provenance, so a reuse accepted across a commit pins
 * the candidate it was accepted for (PX-0109 F98). */
export function readActiveVerificationProof(command: string, root: string, options: Options = {}) {
  const current = createActiveVerificationIdentity(command, root, options);
  if (current.ok === false) { return current; }
  const integration = readIntegrationVerificationProof(command, root, current);
  if (integration.ok) { return { ...integration, identity: current.identity, candidateRevision: current.commit, rebased: 'lineage' in integration }; }
  const file = proofPath(current.scope, options);
  const cached = readJson<ActiveProof>(file);
  const proof = cached.data;
  if (!cached.ok || !matchesProof(proof, current.scope, current.toolchain) || proof.status !== 'passed') {
    return { ok: false as const, identity: current.identity, error: 'No matching active verification proof' };
  }
  const rebased = proof.inputFingerprint !== current.inputFingerprint;
  if (rebased && !completedRebaseCovers(root, current.branch, proof.coveredCommit, current.commit)) {
    return { ok: false as const, identity: current.identity, error: 'Active verification inputs changed outside a completed rebase' };
  }
  const updated = { ...proof, coveredCommit: current.commit, inputFingerprint: current.inputFingerprint };
  if (proof.coveredCommit !== current.commit || rebased) {
    try { writeJson(file, updated, { mode: 0o600 }); }
    catch { return { ok: false as const, error: 'Could not advance active verification proof' }; }
  }
  return { ok: true as const, identity: current.identity, proof: updated, candidateRevision: current.commit, rebased, diagnostic: 'Active/review verification: reused successful proof.' };
}

type ActiveProofWriteOptions = Options & {
  gate?: { status: ActiveProof['status']; integrationContext?: string };
};

export function writeActiveVerificationProof(command: string, root: string, options: ActiveProofWriteOptions = {}) {
  const current = createActiveVerificationIdentity(command, root, options);
  if (current.ok === false) { return current; }
  if (options.expectedIdentity && options.expectedIdentity !== current.identity) {
    return { ok: false as const, error: 'Active verification inputs changed while the command ran' };
  }
  try {
    if (!options.context && options.gate?.status !== 'failed') { ensureRebaseCompletionRecorder(root, { writeJson }); }
    const proof: ActiveProof = { policy: 'active-review-v1', scope: current.scope,
      inputFingerprint: current.inputFingerprint, toolchain: current.toolchain,
      coveredCommit: current.commit, verifiedCommit: current.commit,
      status: options.gate?.status ?? 'passed', verifiedAt: new Date().toISOString(),
      integrationContext: options.gate?.integrationContext };
    writeJson(proofPath(current.scope, options), proof, { mode: 0o600 });
    return { ok: true as const, identity: current.identity, proof };
  } catch { return { ok: false as const, error: 'Active verification proof or rebase recorder could not be written' }; }
}

function equivalentGateOutcome(root: string, scope: string, current: ActiveVerificationIdentity, options: Options,
  integrationContext?: string): ActiveProof | null {
  const { data } = readJson<ActiveProof>(proofPath(scope, options));
  if (!matchesProof(data, scope, current.toolchain) || !Number.isFinite(Date.parse(data.verifiedAt))
    || !/^[a-f0-9]{64}$/.test(data.inputFingerprint)
    || data.integrationContext !== integrationContext
    || !verificationEquivalentRevision(root, data.verifiedCommit, current.commit)) { return null; }
  if (data.coveredCommit === current.commit && data.inputFingerprint !== current.inputFingerprint) { return null; }
  return data;
}

/** Per-gate evidence accepts the Git equivalence rule, without the wider
 * completed-rebase coverage used by active review and integration receipts.
 * `candidateRevision` is the checkout the lookup accepted reuse for; `judgedRevision`
 * is the revision the proof originally verified. A proof accepted across a commit
 * carries the candidate it was accepted for, not the original (PX-0109 F98). */
export function readCleanTreeGateProof(command: string, root: string, options: ReusableGateProofOptions & {
  declared?: boolean;
}) {
  try {
    // Declared outcomes remain in the declared proof slot used by status.
    const current = createActiveVerificationIdentity(command, root, {
      ...options, context: options.declared ? undefined : options.context,
    });
    if (!current.ok) { return current; }
    const declaredScope = activeVerificationScope(fs.realpathSync(root), current.branch, command, current.toolchain);
    const declared = equivalentGateOutcome(root, declaredScope, current, options, options.context);
    const outcome = options.declared ? declared
      : latestGateOutcome(equivalentGateOutcome(root, current.scope, current, options), declared);
    return outcome?.status === 'passed'
      ? { ok: true as const, identity: current.identity, judgedRevision: outcome.verifiedCommit, candidateRevision: current.commit }
      : { ok: false as const, identity: current.identity, error: 'No matching successful clean-tree gate proof' };
  } catch {
    return { ok: false as const, error: 'Clean-tree gate proof is unverifiable' };
  }
}

function latestGateOutcome(configured: ActiveProof | null, declared: ActiveProof | null): ActiveProof | null {
  if (!configured || !declared) { return configured ?? declared; }
  const comparison = Date.parse(configured.verifiedAt) - Date.parse(declared.verifiedAt);
  return comparison > 0 || (comparison === 0 && configured.status === 'failed') ? configured : declared;
}

export function writeCleanTreeGateProof(command: string, root: string, options: ReusableGateProofOptions & {
  expectedIdentity: string; failed: boolean; declared?: boolean;
}) {
  try {
    return writeActiveVerificationProof(command, root, {
      ...options, context: options.declared ? undefined : options.context,
      gate: { status: options.failed ? 'failed' : 'passed',
        integrationContext: options.declared ? options.context : undefined },
    });
  }
  catch { return { ok: false as const, error: 'Clean-tree gate proof could not be written' }; }
}

export type ActiveProofInspection =
  | { readonly state: 'absent' }
  | { readonly state: 'current' | 'stale'; readonly revision: string; readonly observedAt: string };

function inspectionSlot(command: string, root: string, options: Options, readSnapshot?: VerificationReadSnapshot, inputs?: VerificationInputs) {
  const searchPath = options.configuration?.agents.searchPath ?? '';
  const toolchain = inputs?.toolchain ?? readSnapshot?.toolchain(searchPath) ?? verificationToolchainIdentity(searchPath);
  // A failed identity still names its checkout facts, and the consolidated
  // currency read is memoized for the build, so the branch needs no subprocess
  // of its own unless Git cannot report the checkout at all. A non-zero status
  // subprocess names no checkout, so it must not become a scope built from an
  // empty branch: the fallback observes the failure and reports the checkout as
  // unreadable rather than handing back an absent proof.
  const currency = inputs ? null : readCheckoutCurrency(root, readSnapshot?.git ?? git);
  if (currency && currency.status === 0) {
    return { scope: activeVerificationScope(currency.root, currency.branch, command, toolchain, options.context), toolchain };
  }
  const branch = (readSnapshot?.git ?? git)(['-C', root, 'branch', '--show-current']);
  if (branch.status !== 0) { throw new Error('Mission checkout branch is unreadable'); }
  return { scope: activeVerificationScope(fs.realpathSync(root), branch.stdout.trim(), command, toolchain, options.context), toolchain };
}

/**
 * Read-only classification of the proof a review preparation would consult for this
 * command: `current` when it would be reused for the checkout as it stands,
 * `stale` when it covers earlier inputs (including uncommitted changes), and
 * `absent` when no proof was ever written. Unreadable state throws.
 */
export function inspectActiveVerificationProof(command: string, root: string, options: Options = {}, readSnapshot?: VerificationReadSnapshot): ActiveProofInspection {
  return readSnapshot
    ? readSnapshot.memo(JSON.stringify(['inspection', root, command, options.context, options.proofPath, options.configuration?.agents.searchPath]),
      () => inspectProof(command, root, options, readSnapshot))
    : inspectProof(command, root, options);
}

function inspectProof(command: string, root: string, options: Options, readSnapshot?: VerificationReadSnapshot): ActiveProofInspection {
  const current = createActiveVerificationIdentity(command, root, options, readSnapshot);
  if (current.ok) {
    const integration = readIntegrationVerificationProof(command, root, current, readSnapshot);
    if (integration.ok) { return { state: 'current', revision: integration.proof.verifiedCommit, observedAt: integration.proof.verifiedAt }; }
  }
  const { scope, toolchain } = current.ok ? current : inspectionSlot(command, root, options, readSnapshot, current.inputs);
  const cached = readJson<ActiveProof>(proofPath(scope, options));
  if (!cached.ok && cached.error === null) { return { state: 'absent' }; }
  const proof = cached.data;
  if (!matchesProof(proof, scope, toolchain)) { throw new Error('Active verification proof is malformed'); }
  if (proof.status === 'failed') { return { state: 'absent' }; }
  const reusable = current.ok && (proof.inputFingerprint === current.inputFingerprint
    || completedRebaseCovers(root, current.branch, proof.coveredCommit, current.commit, readSnapshot?.git));
  return { state: reusable ? 'current' : 'stale', revision: proof.verifiedCommit, observedAt: proof.verifiedAt };
}
