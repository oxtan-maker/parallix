import type { GitRunner, GitCommandResult, RebaseWorkflowPort } from './ports/rebase-workflow.js';
import { liveMissionExecutionContext } from './ports/mission-execution-context.js';
import type { AgentLaunchResult, AgentLaunchSettlement } from './ports/agent-launch-result.js';
import type { FailureReason } from '../domain/failure-reason.js';

/** Everything the rebase phases share, resolved once at the command boundary. */
export interface RebaseContext {
  repairImplementer?: string;
  rebaseConflicts?: string[];
  rebaseObservationId?: string;
  rebaseAttempt?: number;
  rebaseObservationPredecessor?: string;
  rebaseTerminalObserved?: boolean;
  rebaseFailureReason?: FailureReason;
  /** Unique reflog action of the current fresh `git rebase`, so its branch update can be proven. */
  rebaseReflogAction?: string;
  /** Which attempt a cancellation ended; that attempt keeps no ordinary failure terminal, later attempts still settle. */
  rebaseInterruptedAttempt?: number;
  /** Base tip resolved immediately before the current fresh `git rebase`. */
  rebaseTargetRevision?: string;
  readonly args: string[];
  readonly port: RebaseWorkflowPort;
  readonly gitFn: GitRunner;
  readonly slug: string;
  readonly branch: string;
  readonly area: string;
  readonly executionRoot: string;
  readonly baseBranch: string;
  readonly isPush: boolean;
  readonly recordedImplementer: string | null;
  /** Mission HEAD before the rebase, when the port records branch moves. */
  readonly movedFrom: string | null;
}

/** Resolve once on entry; recursive conflict rounds retain the original pair. */
export function resolveRebaseLocation(slug: string, launchRoot: string, port: RebaseWorkflowPort,
  context?: RebaseContext): { ok: true; executionRoot: string; baseBranch: string } | { ok: false; reason: string } {
  if (context) { return { ok: true, executionRoot: context.executionRoot, baseBranch: context.baseBranch }; }
  const resolved = liveMissionExecutionContext(slug, port.resolveExecutionContext(slug, launchRoot));
  return resolved.ok
    ? { ok: true, executionRoot: resolved.context.missionWorktree, baseBranch: resolved.context.baseBranch }
    : resolved;
}

/** Signal-aborted waits and admissions reject with an AbortError (see the admission-wait owner). */
export const isCancellation = (error: unknown) => error instanceof Error && error.name === 'AbortError';

/** A termination signal the runner or launcher actually observed. */
export const isCancellationSignal = (signal: string | null | undefined): boolean =>
  signal === 'SIGINT' || signal === 'SIGTERM';

/** Record the attempt a cancellation ended, keeping a later attempt settleable (px-0068.03). */
export function markRebaseInterrupted(ctx: RebaseContext): void { ctx.rebaseInterruptedAttempt = ctx.rebaseAttempt ?? 1; }

/** A resumed operation replaces the previous step's termination evidence. */
export function recordRebaseSignal(ctx: RebaseContext, signal: string | null | undefined): void {
  ctx.rebaseInterruptedAttempt = isCancellationSignal(signal) ? ctx.rebaseAttempt ?? 1 : undefined;
}

export function recordRebaseLaunch(ctx: RebaseContext, settlement: AgentLaunchSettlement): void {
  if (settlement.kind === 'returned') {
    recordRebaseSignal(ctx, settlement.result?.result?.signal);
    return;
  }
  const { error } = settlement;
  if (isCancellation(error)) { markRebaseInterrupted(ctx); return; }
  const signal = error instanceof Error && 'terminationSignal' in error ? error.terminationSignal : null;
  recordRebaseSignal(ctx, typeof signal === 'string' ? signal : null);
}

/** Observe the initial resolver at its existing launch site. Rebound reports its own launches. */
export async function observeResolverLaunch<T extends AgentLaunchResult>(ctx: RebaseContext, launch: () => Promise<T>): Promise<T> {
  let result: T;
  try { result = await launch(); }
  catch (error) {
    recordRebaseLaunch(ctx, { kind: 'threw', error });
    throw error;
  }
  recordRebaseLaunch(ctx, { kind: 'returned', result });
  return result;
}

/** Only a rebase mutation supersedes the signal from the previous Git step. */
export function runRebaseGit(ctx: RebaseContext, args: string[], options?: Record<string, unknown>): GitCommandResult {
  recordRebaseSignal(ctx, null);
  try {
    const result = ctx.gitFn(args, options);
    recordRebaseSignal(ctx, result.signal);
    return result;
  } catch (error) {
    if (isCancellation(error)) { markRebaseInterrupted(ctx); }
    throw error;
  }
}

/** True only while the current attempt is the one a cancellation ended. */
export const rebaseWasInterrupted = (ctx: RebaseContext) =>
  ctx.rebaseInterruptedAttempt !== undefined && ctx.rebaseInterruptedAttempt === (ctx.rebaseAttempt ?? 1);

export const combineOutput = (result: GitCommandResult) =>
  [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
export const continueSucceeded = (result: GitCommandResult) =>
  result.status === 0;
export const hasConflictMarkers = (result: GitCommandResult) => result.failureReason?.code === 'git-conflict';
