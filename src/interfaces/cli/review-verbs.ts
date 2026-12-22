/** Terminal input for review decisions and implementer resolutions. */
import * as fmt from '../../application/presentation/cli-format.js';
import { reviewFindingId, type ReviewFinding, type ReviewItemDisposition } from '../../domain/review.js';
import type { ImplementerAnswer } from '../../application/ports/review-round.js';
import { WorkflowOwnershipError } from '../../domain/workflow-operation.js';
import type { LiveMissionExecutionContext, LiveMissionExecutionContextResolution } from '../../application/ports/mission-execution-context.js';
import { rejectVersionFlag } from './mission-write-support.js';
import { inheritedMissionWrite, SUBMITTED_BLOCKER_HANDOFF, SUBMITTED_RESOLUTION_HANDOFF } from '../../application/ports/mission-write-authorization.js';

export interface ReviewerVerdictOutput {
  readonly findings: readonly ReviewFinding[];
  readonly comment: string | null;
  readonly verdict: string;
  /** Derived from the next-action owner, never inferred from actor text. */
  readonly turn: 'agent' | 'human';
  /** Derived from invocation authority, never from the selected turn or actor text. */
  readonly authority: 'reviewer' | 'operator';
}

export interface RejectedVerdictInput {
  readonly slug: string;
  readonly worktree: string;
  readonly round: number;
  readonly reviewer: string;
  readonly output: ReviewerVerdictOutput;
  readonly reason: string;
}

/** The existing recorders, supplied by composition. */
export interface ReviewVerbPorts {
  readonly verdictAuthority: ReviewerVerdictOutput['authority'];
  readonly retainRejectedVerdict?: (_input: RejectedVerdictInput) => Promise<string>;
  readonly resolveSlug: (_explicit?: string) => string | null;
  readonly resolveExecutionContext: (_slug: string) => LiveMissionExecutionContextResolution;
  readonly readReviewState: (_slug: string, _worktree: string) => Promise<{ round: number; phase: string; sourceRound?: number } | null>;
  readonly consumeReviewerOutput: (
    _slug: string,
    _reviewer: string,
    _output: ReviewerVerdictOutput,
    _executionContext: LiveMissionExecutionContext,
  ) => Promise<{ consumed: boolean; ok?: boolean; diagnostic?: string | null; advisory?: string | null }>;
  readonly consumeImplementerOutput: (
    _slug: string,
    _implementer: string,
    _output: {
      items: readonly ImplementerAnswer[];
      evidence: readonly string[];
      blockedReason: string | null;
      disposition: string;
      resultingRevision?: string;
    },
    _executionContext: LiveMissionExecutionContext,
  ) => Promise<{ consumed: boolean; ok?: boolean; diagnostic?: string | null; pending?: boolean }>;
}

function fail(message: string): never { throw new Error(message); }

function flag(args: readonly string[], name: string): string | null {
  const index = args.lastIndexOf(name);
  return index < 0 ? args.find(arg => arg.startsWith(`${name}=`))?.slice(name.length + 1) ?? null : args[index + 1] ?? null;
}

function required(args: readonly string[], name: string): string {
  const value = flag(args, name);
  if (value === null || value.startsWith('--')) { fail(`${name} <value> is required`); }
  return value;
}

/**
 * Scan argv left to right so each `--finding <id>` owns the flags that follow
 * it. Order is the contract: a finding can never pick up another's summary.
 */
function findings(args: readonly string[]): ReviewFinding[] {
  const collected: ReviewFinding[] = [];
  let current: { id: string; summary: string | null; location: string | null } | null = null;
  const flush = () => {
    if (!current) { return; }
    if (current.summary === null) { fail(`--finding ${current.id} needs a --summary`); }
    collected.push({ id: current.id, summary: current.summary, location: current.location } as ReviewFinding);
    current = null;
  };
  for (const [index, arg] of args.entries()) {
    const value = args[index + 1];
    const needs = (name: string) => {
      if (value === undefined || value.startsWith('--')) { fail(`${name} needs a value`); }
      return value;
    };
    if (arg === '--finding') { flush(); current = { id: needs('--finding'), summary: null, location: null }; }
    else if (arg === '--summary') { if (!current) { fail('--summary must follow a --finding'); } current.summary = needs('--summary'); }
    else if (arg === '--location') { if (!current) { fail('--location must follow a --finding'); } current.location = needs('--location'); }
  }
  flush();
  return collected;
}

function decisionFindings(
  action: 'approve' | 'request-changes',
  args: readonly string[],
  messageFindings: readonly ReviewFinding[],
): readonly ReviewFinding[] {
  const collected = findings(args);
  if (action === 'approve' && collected.length > 0) {
    fail('approve takes no --finding: request changes instead of approving with findings');
  }
  return collected.length ? collected : messageFindings;
}

/** Same left-to-right pairing for `--finding` with its resolution answer. */
function dispositions(args: readonly string[]): { items: ImplementerAnswer[]; evidence: string[] } {
  const items: ImplementerAnswer[] = [];
  const evidence: string[] = [];
  let currentId: string | null = null;
  for (const [index, arg] of args.entries()) {
    const value = args[index + 1];
    if (arg === '--finding') {
      if (currentId !== null) { fail(`--finding ${currentId} needs a --fixed or --disputed answer`); }
      if (value === undefined || value.startsWith('--')) { fail('--finding needs an id'); }
      currentId = value;
    } else if (arg === '--fixed' || arg === '--disputed') {
      if (currentId === null) { fail(`${arg} must follow a --finding`); }
      if (value === undefined || value.startsWith('--')) { fail(`${arg} needs a value`); }
      const kind = arg === '--fixed' ? 'fixed' : 'pushed_back';
      items.push({ kind, findingId: reviewFindingId(currentId), answer: value });
      evidence.push(`${currentId}: ${kind === 'pushed_back' ? 'disputed' : 'fixed'} — ${value}`);
      currentId = null;
    }
  }
  if (currentId !== null) { fail(`--finding ${currentId} needs a --fixed or --disputed answer`); }
  return { items, evidence };
}

export const RESOLVE_HELP = `
Usage: px resolve [--slug <slug>] --actor <family>
         --finding <id> (--fixed <evidence> | --disputed <rationale>)
         [--finding <id> ...]
       px resolve [--slug <slug>] --actor <family> --blocked <reason>
Options: [--revision <sha>]

Record the implementer's answer to every outstanding finding. Each --finding is
answered by the --fixed or --disputed that follows it. There is no third answer:
a finding is either delivered or argued with. --revision reports the candidate
revision for diagnostics; the recorded resolution and provider identity are
reconciled to the current worktree HEAD. Omit it to report HEAD directly. Read
the result back with \`px status\`.
`.trimStart();

/** Same slug convention as the Mission write verbs: `--slug`, else the worktree. */
function slugOf(args: readonly string[], ports: ReviewVerbPorts): { slug: string; executionContext: LiveMissionExecutionContext } {
  const slug = ports.resolveSlug(flag(args, '--slug') ?? undefined);
  if (!slug) { fail('no mission slug: run inside the mission worktree or pass --slug <slug>'); }
  const resolution = ports.resolveExecutionContext(slug);
  if (!resolution.ok) { fail(resolution.reason); }
  return { slug, executionContext: resolution.context };
}

async function consumeVerdict(ports: ReviewVerbPorts, input: {
  slug: string;
  worktree: string;
  round: number;
  actor: string;
  output: ReviewerVerdictOutput;
  executionContext: LiveMissionExecutionContext;
}) {
  let result: Awaited<ReturnType<ReviewVerbPorts['consumeReviewerOutput']>>;
  try {
    result = await ports.consumeReviewerOutput(input.slug, input.actor, input.output, input.executionContext);
  } catch (error) {
    if (!(error instanceof WorkflowOwnershipError) || !ports.retainRejectedVerdict) { throw error; }
    const location = await ports.retainRejectedVerdict({
      slug: input.slug, worktree: input.worktree, round: input.round,
      reviewer: input.actor, output: input.output, reason: error.message,
    });
    fail(`Verdict rejected: ${error.message}. Unaccepted evidence retained at ${location}`);
  }
  if (!result.consumed || !result.ok) { fail(`could not record the reviewer verdict: ${result.diagnostic ?? 'unknown error'}`); }
  return result;
}

/** Record a decision through the existing typed reviewer consumer. */
export async function submitReviewDecision(ports: ReviewVerbPorts, input: {
  action: 'approve' | 'request-changes';
  args: string[];
  slug: string;
  executionContext: LiveMissionExecutionContext;
  defaultActor: string;
  message: string | null;
  messageFindings: readonly ReviewFinding[];
  log?: (_message: string) => void;
}): Promise<void> {
  const { action, args, slug, executionContext } = input;
  const actor = args.includes('--actor') ? required(args, '--actor')
    : flag(args, '--actor') ?? (ports.verdictAuthority === 'operator' ? input.defaultActor : '');
  if (!actor) { fail('--actor <value> is required'); }
  rejectVersionFlag(args);
  const submittedFindings = decisionFindings(action, args, input.messageFindings);
  const worktree = executionContext.missionWorktree;
  const state = await ports.readReviewState(slug, worktree);
  if (!state) { fail(`no review state for ${slug}: start a review with px review ${slug} before recording a decision`); }
  const output: ReviewerVerdictOutput = {
    findings: submittedFindings,
    comment: input.message,
    verdict: action,
    turn: ports.verdictAuthority === 'operator' ? 'human' : 'agent',
    authority: ports.verdictAuthority,
  };
  const result = await consumeVerdict(ports, { slug, worktree, round: state.sourceRound ?? state.round, actor, output, executionContext });
  const log = input.log ?? fmt.log.plain;
  if (result.advisory) { log(fmt.status(result.advisory.startsWith('provider was not updated') ? 'WARN' : 'INFO', result.advisory)); }
  const recordedState = await ports.readReviewState(slug, worktree);
  log(fmt.status('PASS', `Recorded ${action} for ${slug} (round ${recordedState?.round ?? state.round}).`));
  if (ports.verdictAuthority === 'operator') { log(fmt.status('INFO', `Run px review ${slug} to resume verification.`)); }
}

/** `px resolve` */
export function createResolveCommand(ports: ReviewVerbPorts) {
  return async (args: string[] = []): Promise<void> => {
    if (args.length === 0 || args.includes('--help') || args.includes('-h')) { fmt.log.plain(RESOLVE_HELP); return; }
    // The review loop matches the resolution to the named implementer family.
    const actor = required(args, '--actor');
    const blocked = flag(args, '--blocked');
    const revision = flag(args, '--revision');
    rejectVersionFlag(args);
    const { slug, executionContext } = slugOf(args, ports);
    const worktree = executionContext.missionWorktree;
    const { items, evidence } = dispositions(args);
    if (!blocked && items.length === 0) { fail('resolve requires at least one --finding with a --fixed or --disputed answer'); }
    if (blocked && items.length > 0) { fail('--blocked cannot be combined with finding resolutions'); }
    const state = await ports.readReviewState(slug, worktree);
    if (!state) { fail(`no review state for ${slug}: there is no round to resolve`); }
    const { round } = state;
    const result = await ports.consumeImplementerOutput(slug, actor, {
      items,
      evidence,
      blockedReason: blocked,
      disposition: resolutionDisposition(blocked, items),
      ...(revision ? { resultingRevision: revision } : {}),
    }, executionContext);
    if (!result.consumed || !result.ok) { fail(`could not record the implementer resolution: ${result.diagnostic ?? 'unknown error'}`); }
    reportResolution(slug, round, items.length, Boolean(blocked), result.pending);
  };
}

function reportResolution(slug: string, round: number, count: number, blocked: boolean, pending = false): void {
  const verb = pending ? 'Submitted' : 'Recorded';
  if (blocked) {
    fmt.log.plain(fmt.status('PASS', `${verb} blocker for ${slug} (round ${round}).`));
    if (pending || inheritedMissionWrite()) { fmt.log.plain(fmt.status('INFO', SUBMITTED_BLOCKER_HANDOFF)); }
    return;
  }
  fmt.log.plain(fmt.status('PASS', `${verb} ${count} resolution(s) for ${slug} (round ${round}).`));
  if (pending) { fmt.log.plain(fmt.status('INFO', SUBMITTED_RESOLUTION_HANDOFF)); }
}

function resolutionDisposition(blocked: string | null, items: readonly ReviewItemDisposition[]): string {
  return blocked ? 'BLOCKED' : items.every(item => item.kind === 'pushed_back') ? 'PUSHBACK_ALL' : 'CHANGES_MADE';
}
