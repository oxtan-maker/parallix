import * as fmt from './presentation/cli-format.js';
import type { ReboundContext, ReboundReason } from './rebound-kernel.js';
import type { FixPromptSlots } from './rebound-prompts.js';
import { reboundDiagnostic } from '../domain/rebound-policy.js';
import { captureRecoveryEvidence, captureRecoveryEvidenceRetry, listRecoveryEvidence, lookupRetainedRecoveryEvidence,
  resolveConfiguredCredentialRedactor, type RecoveryEvidenceRef } from './recovery-evidence.js';
/**
 * Attach a retrieval route to a repair prompt from evidence already on disk.
 *
 * The current failure's own record is captured by the caller before the kernel
 * runs; here we read what is durable at prompt-build time (the original and any
 * prior retries) so a fresh-context or restarted agent still sees the series. */
export function recoveryEvidenceForPrompt(worktree: string, missionId: string): Pick<FixPromptSlots, 'recoveryEvidence' | 'recoveryEvidenceRecent' | 'recoveryEvidenceError'> {
  // Use the same mission identity as capture, including custom worktree names.
  const recent = listRecoveryEvidence({ cwd: worktree, missionId });
  return {
    // Recency proves only history. The kernel supplies the current capture
    // explicitly; a non-gate failure has no command capture to match here.
    recoveryEvidence: null,
    recoveryEvidenceRecent: recent,
    recoveryEvidenceError: recent.length === 0 ? 'no retained evidence for this mission' : 'current retained capture unavailable; prior records are historical context',
  };
}

/**
 * Persist attributable, retrievable evidence of the original failed gate before
 * any repair launches. Some repair paths (notably the review preparation gate path, which
 * runs the gate through `runVerificationGateFn` and never calls
 * `captureVerifiedTreeProof`) reach the kernel without having written evidence;
 * capturing here makes evidence delivery uniform across every launch path. Only
 * a verification gate is captured: a `gate-failure` reason names the exact
 * command, working directory, exit/signal, and captured stdout/stderr that the
 * process produced. The record is written to the worktree store, so a
 * fresh-context or restarted agent can read it even though it never saw the
 * failed command. A write failure reports `undefined` rather than hiding the
 * failure or inventing a complete-evidence claim.
 */
export async function captureGateFailureEvidence(
  reason: ReboundReason,
  worktree: string,
  context: ReboundContext,
): Promise<RecoveryEvidenceRef | undefined> {
  if (reason.kind !== 'gate-failure' && reason.kind !== 'review-preparation-verification') { return undefined; }
  const capturedRevision = context.readHead ? (await context.readHead()) : context.head ?? null;
  // Obtain and pass the operator-configured credential redactor so the retained
  // streams are scrubbed before write when one is configured, and `redacted`
  // honestly reflects whether it ran (mission success criterion).
  const redactor = resolveConfiguredCredentialRedactor();
  const result = captureRecoveryEvidence({
    failureReason: reason.failureReason,
    ...failureCaptureFields(reason),
    cwd: worktree,
    capturedRevision,
    diagnostic: reason.error ?? reboundDiagnostic(reason),
    missionId: context.slug,
    ...(redactor ? { redactor } : {}),
  });
  return result.ok ? result.ref : undefined;
}

/** Attach a retry to the original capture of this gate. A different gate starts its own series. */
export async function captureRetryEvidence(
  state: { reason: ReboundReason; capturedEvidence?: RecoveryEvidenceRef | null },
  worktree: string,
  context: ReboundContext,
): Promise<RecoveryEvidenceRef | undefined> {
  const { reason } = state;
  if (!worktree || reason.kind !== 'gate-failure') { return undefined; }
  const capturedEvidence = state.capturedEvidence ?? retainedOriginal(context, worktree);
  if (!capturedEvidence && context.retainedCheckpoint?.occurrence) { return undefined; }
  const capturedRevision = context.readHead ? await context.readHead() : context.head ?? null;
  const redactor = resolveConfiguredCredentialRedactor();
  const input = {
    ...failureCaptureFields(reason),
    failureReason: reason.failureReason,
    cwd: worktree,
    capturedRevision,
    diagnostic: reason.error ?? reboundDiagnostic(reason),
    missionId: context.slug,
    ...(redactor ? { redactor } : {}),
  };
  const result = capturedEvidence?.command === reason.command && capturedEvidence.cwd === worktree
    ? captureRecoveryEvidenceRetry({ ...input, incidentId: capturedEvidence.incidentId })
    : captureRecoveryEvidence(input);
  return result.ok ? result.ref : undefined;
}

/** The durable checkpoint can identify the original after a process restart. */
function retainedOriginal(context: ReboundContext, worktree: string): RecoveryEvidenceRef | undefined {
  const selected = context.retainedCheckpoint;
  const occurrence = selected?.occurrence;
  if (!selected || occurrence?.worktree !== worktree) { return undefined; }
  const { evidence } = lookupRetainedRecoveryEvidence({ cwd: worktree, missionId: context.slug,
    command: selected.command, failureEvidenceId: occurrence.failureEvidenceId });
  return evidence?.captureComplete && evidence.exitCode !== 0 && evidence.capturedRevision === occurrence.failureRevision
    ? evidence : undefined;
}

export async function captureOriginalFailureEvidence(state: { reason: ReboundReason; capturedEvidence?: RecoveryEvidenceRef | null }, worktree: string, context: ReboundContext, log: NonNullable<ReboundContext['log']>): Promise<void> {
  if (!state.capturedEvidence && worktree) {
    // Best-effort: a missing or unwritable worktree must not abort the launch.
    // captureGateFailureEvidence reports a write failure as `undefined`, not an
    // error, so an absent worktree store simply skips retention here.
    try {
      state.capturedEvidence = context.retainedCheckpoint?.occurrence
        ? retainedOriginal(context, worktree) : await captureGateFailureEvidence(state.reason, worktree, context);
    } catch (cause) {
      log(fmt.status('WARN', `Could not persist original gate failure evidence (${worktree}): ${String(cause)}`));
      state.capturedEvidence = undefined;
    }
  }
}

function failureCaptureFields(reason: Extract<ReboundReason, { kind: 'gate-failure' | 'review-preparation-verification' }>) {
  if (reason.kind === 'gate-failure') {
    return { command: reason.command, exitCode: reason.exitCode, signal: reason.signal ?? null, stdout: reason.stdout ?? '', stderr: reason.stderr ?? '' };
  }
  return { command: 'px review --submit', exitCode: null, signal: null, stdout: reason.gateOutput ?? '', stderr: reason.error };
}
