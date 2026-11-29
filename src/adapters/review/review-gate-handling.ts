import { failureReasonFromCause } from '../../domain/failure-reason.js';
import { gateFailureReasonFromProcess } from '../../domain/failure-classification.js';
import { usesAdmittedVerification } from '../config/product-config.js';
import { verificationEnvironment } from '../config/verification-environment.js';
import { runConfiguredVerification } from '../verification/configured-verification.js';
/**
 * Pre-review Gate Handling (ADR 0048 Control C1)
 *
 * Runs the pre-review verification gate and maps gate and Git-hook failures
 * onto the structured rebound-kernel reasons. Whether and how a failure is
 * repaired is decided by `src/application/review-loop/pre-review.ts`.
 */

import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import * as fmt from '../../application/presentation/cli-format.js';
import type { GateFailureReason, HookFailureReason } from '../../application/rebound-kernel.js';
import { isOutputLimitFailure, runToExit, type CommandRunner } from '../git/git.js';
import { findMissionDir, findMissionArea } from '../filesystem/mission-utils.js';
import { formatVerificationCommand, isTransientVerificationFailure, resolveEffectiveArea } from '../verification/verification.js';
import { createActiveVerificationIdentity as createVerificationProofIdentity, readActiveVerificationProof as readReusableVerificationProof, writeActiveVerificationProof as writeReusableVerificationProof } from '../verification/active-verification-proof.js';

/** How long a continuation skip-check waits for an existing disposition. */
export const CONTINUE_SKIP_CHECK_TIMEOUT_MS = 10_000;

export interface PreReviewGateResult {
  failureReason?: import('../../domain/failure-reason.js').FailureReason;
  signal?: string | null;
  ok: boolean;
  area: string;
  command: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export const NO_GATE_NOTICE_ALIAS = ': # no verification gate configured (set adapters.verification.command)';

/**
 * Run the verification gate with the mission area before a review round.
 * Captures stdout/stderr for use in auto-bounce fix prompts.
 */
export async function runPreReviewGate(
  slug: string,
  worktree: string,
  opts: {
    configuration?: ParallixConfiguration;
    resolveEffectiveAreaFn?: typeof resolveEffectiveArea;
    findMissionAreaFn?: typeof findMissionArea;
    runFn?: CommandRunner;
    log?: (_msg: string) => void;
    error?: (_msg: string) => void;
  } = {}
): Promise<PreReviewGateResult> {
  const { resolveEffectiveAreaFn, findMissionAreaFn, runFnOverride, log, error } = preReviewGateBindings(opts);

  const missionDir = findMissionDir(slug, worktree);
  // findMissionAreaFn remains injectable for existing callers/tests. Normal
  // runtime selection is diff-scoped through resolveEffectiveArea.
  const area = findMissionAreaFn && missionDir
    ? findMissionAreaFn(missionDir)
    : resolveEffectiveAreaFn(undefined, worktree, missionDir);
  const command = formatVerificationCommand(area, worktree, missionDir);

  if (command === NO_GATE_NOTICE_ALIAS) {
    log(fmt.status('INFO', `No verification gate configured for area ${area}; skipping pre-review gate check.`));
    return { ok: true, area, command, exitCode: 0, stdout: '', stderr: '' };
  }

  log(fmt.status('INFO', `Pre-review gate for area "${area}": ${fmt.command(command)}`));

  const reusable = readReusableVerificationProof(command, worktree, { configuration: opts.configuration });
  if (reusable.ok) {
    if ('diagnostic' in reusable) { log(String(reusable.diagnostic)); }
    log(fmt.status('PASS', `Pre-review gate reused successful active/review proof for area "${area}"${reusable.rebased ? ' after completed rebase' : ''}.`));
    return { ok: true, area, command, exitCode: 0, stdout: '', stderr: '' };
  }
  const before = createVerificationProofIdentity(command, worktree, { configuration: opts.configuration });

  // Run with pipe mode to capture output for auto-bounce fix prompts.
  const result = await executePreReviewGate(area, worktree, command, opts.configuration, runFnOverride);

  const stdout = typeof result.stdout === 'string' ? result.stdout : '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : '';

  if (result.status !== 0) {
    error(fmt.status('FAIL', `Pre-review gate failed for area "${area}" (exit ${result.status}).`));
    if (stderr) {
      error(`  stderr: ${stderr.split('\n').slice(0, 10).join('\n  ')}`);
    }
    return {
      ok: false,
      failureReason: gateFailureReasonFromProcess(result),
      signal: result.signal ?? null,
      area,
      command,
      exitCode: result.status,
      stdout,
      stderr,
      error: `verification gate failed with exit code ${result.status}`,
    };
  }

  log(fmt.status('PASS', `Pre-review gate passed for area "${area}".`));
  if (before.ok) {
    const written = writeReusableVerificationProof(command, worktree, { expectedIdentity: before.identity, configuration: opts.configuration });
    if (written.ok === false) { log(fmt.status('WARN', `Pre-review gate proof unavailable (${written.error}).`)); }
  }
  return { ok: true, area, command, exitCode: 0, stdout, stderr };
}


async function executePreReviewGate(
  area: string,
  worktree: string,
  command: string,
  configuration: ParallixConfiguration | undefined,
  runFn: CommandRunner,
) {
  return usesAdmittedVerification(worktree) ? await runConfiguredVerification(area, worktree, configuration)
    : runGateCaptured(area, worktree, command, runFn, configuration);
}

/**
 * A captured gate whose output exceeds the child-process limit cannot be certified: the
 * retained stream is incomplete. Report it as a failed gate carrying the reason rather than
 * letting a truncated stream reach the `status === 0` pass branch.
 */
async function runGateCaptured(area: string, worktree: string, command: string, runFn: CommandRunner, configuration?: ParallixConfiguration) {
  try {
    return await runFn('bash', ['-lc', command], {
      progressLabel: `Pre-review verification (${area})`,
      cwd: worktree,
      env: verificationEnvironment(configuration?.forwardedEnvironment ?? { ...process.env }, { overridesProcessEnv: true }),
      maxBuffer: 10 * 1024 * 1024, // 10MB buffer
    });
  } catch (error) {
    if (!isOutputLimitFailure(error)) { throw error; }
    return { status: null, signal: null, stdout: '', stderr: error.message, failureReason: failureReasonFromCause(error, 'process') };
  }
}


/** Structured gate-failure reason for the rebound kernel. */
export function gateFailureReason(gateResult: PreReviewGateResult): GateFailureReason {
  return {
    kind: 'gate-failure',
    failureReason: gateResult.failureReason ?? gateFailureReasonFromProcess({ status: gateResult.exitCode, signal: gateResult.signal, stdout: gateResult.stdout, stderr: gateResult.stderr }),
    signal: gateResult.signal ?? null,
    area: gateResult.area,
    command: gateResult.command,
    exitCode: gateResult.exitCode,
    stdout: gateResult.stdout,
    stderr: gateResult.stderr,
    error: gateResult.error,
    ...(isTransientVerificationFailure(gateResult) ? { transient: true } : {}),
  };
}

/**
 * Structured hook-failure reason for the rebound kernel.
 *
 * The hook identity is resolved from the rejected Git operation's output.
 * TASK-2377.02 (in-process pre-review rebase with typed hook evidence) is not
 * on this branch's base, so the pre-review rebase still returns text output;
 * the kernel's own classification never re-derives the failure kind from it.
 */
export function hookFailureReason(hookOutput: string, operation: string, hook: string | null = null): HookFailureReason {
  return {
    kind: 'hook-failure',
    hook,
    operation,
    output: hookOutput,
  };
}

function preReviewGateBindings(opts: NonNullable<Parameters<typeof runPreReviewGate>[2]>) {
  const {
    resolveEffectiveAreaFn = resolveEffectiveArea,
    findMissionAreaFn,
    runFn: runFnOverride = runToExit,
    log = fmt.log.plain,
    error = fmt.log.plainError,
  } = opts;
  return { resolveEffectiveAreaFn, findMissionAreaFn, runFnOverride, log, error };
}
