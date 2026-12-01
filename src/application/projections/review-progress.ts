import type { AgentFamily } from '../../domain/agents.js';
import type { Mission } from '../../domain/mission.js';
import { currentReviewRound } from '../../domain/review.js';
import { currentClassifierApproval, generalReviewers } from '../../domain/reviewer-policy.js';
import type { ReviewerMode, ReviewerPolicy, UnavailableReviewer } from '../../domain/reviewer-policy.js';
import type { ReviewerResult, ReviewerResultDecision } from '../../domain/reviewer-result.js';

export type ReviewerProgressState = 'queued' | 'running' | 'waiting' | 'completed' | 'failed';

export interface ReviewerRunProgress {
  readonly reviewer: string;
  readonly reviewerLabel: string;
  readonly runId: string | null;
  readonly runLabel: string;
  readonly state: ReviewerProgressState;
  readonly outcome: ReviewerResultDecision | null;
  readonly status: number | null;
  readonly blocker: string | null;
}

export interface ReviewProgress {
  readonly round: number;
  readonly revision: string;
  readonly mode: ReviewerMode;
  readonly selected: readonly string[];
  readonly independentAvailable: number;
  readonly requiredApprovals: number;
  readonly unavailable: readonly UnavailableReviewer[];
  readonly degradedReason: string | null;
  readonly classifierContribution?: NonNullable<ReviewerPolicy['classifierApproval']>;
  readonly reviewers: readonly ReviewerRunProgress[];
  readonly blockers: readonly string[];
  readonly nextAction: string;
}

function reviewerIndex(policy: ReviewerPolicy, reviewer: string): number {
  return Math.max(0, policy.selected.indexOf(reviewer as AgentFamily));
}

function reviewerResultBlocker(result: ReviewerResult): string | null {
  if (result.status !== null && result.status !== 0) { return `Reviewer process exited with status ${result.status}.`; }
  if (result.outcome === 'missing-output') { return 'Reviewer run ended without a usable verdict.'; }
  return result.decision === 'unknown' ? 'Reviewer run completed without a usable decision.' : null;
}

function completedReviewer(policy: ReviewerPolicy, result: ReviewerResult): ReviewerRunProgress {
  const blocker = reviewerResultBlocker(result);
  const runId = result.runId ?? null;
  return { reviewer: result.agentFamily, reviewerLabel: `${reviewerIndex(policy, result.agentFamily) + 1}/${policy.selected.length} ${result.agentFamily}`,
    runId, runLabel: runId ?? `publication:${result.publicationId}`,
    state: blocker ? 'failed' : 'completed', outcome: result.decision, status: result.status, blocker };
}

function pendingReviewer(round: number, policy: ReviewerPolicy, reviewer: AgentFamily, active: boolean): ReviewerRunProgress {
  const position = reviewerIndex(policy, reviewer) + 1;
  return { reviewer, reviewerLabel: `${position}/${policy.selected.length} ${reviewer}`, runId: null,
    runLabel: `review-r${round}-${position}-${reviewer}`, state: active ? 'queued' : 'waiting', outcome: null, status: null, blocker: null };
}

function reviewProgressAction(mission: Mission, reviewers: readonly ReviewerRunProgress[], decision: ReturnType<typeof currentReviewRound>['decision']): string {
  if (decision?.kind === 'changes-requested') { return `Run px active ${mission.id} to address reviewer blockers.`; }
  if (decision?.kind === 'approved') { return `Run px integrate ${mission.id} when ready.`; }
  const outstanding = reviewers.filter(reviewer => reviewer.state !== 'completed').length;
  return reviewers.some(reviewer => reviewer.state === 'queued' || reviewer.state === 'running')
    ? `Wait for ${outstanding} reviewer outcome${outstanding === 1 ? '' : 's'}.`
    : `Run px review ${mission.id} to resume ${outstanding} outstanding reviewer${outstanding === 1 ? '' : 's'}.`;
}

/** Project current reviewer work without exposing a replaced family as outstanding. */
export function projectReviewProgress(mission: Mission, reviewActive: boolean, blockingReason: string | null): ReviewProgress | null {
  if (!mission.review) { return null; }
  const round = currentReviewRound(mission.review);
  const policy = round.reviewerPolicy;
  if (!policy) { return null; }
  const classifierContribution = currentClassifierApproval(policy);
  const selected = generalReviewers(policy);
  const results = (round.reviewerResults ?? []).filter(result => result.revision === policy.revision && selected.includes(result.agentFamily));
  const reviewers = selected.flatMap(reviewer => {
    const matches = results.filter(result => result.agentFamily === reviewer);
    return matches.length ? matches.map(result => completedReviewer(policy, result)) : [pendingReviewer(round.number, policy, reviewer, reviewActive)];
  });
  const blockers = [...new Set([...reviewers.map(reviewer => reviewer.blocker), blockingReason]
    .filter((value): value is string => Boolean(value)))];
  return { round: round.number, revision: policy.revision, mode: policy.mode, selected: [...policy.selected],
    independentAvailable: policy.independentAvailable, requiredApprovals: policy.requiredApprovals,
    unavailable: policy.unavailable.map(entry => ({ ...entry })), degradedReason: policy.fallbackReason,
    ...(classifierContribution ? { classifierContribution } : {}),
    reviewers, blockers, nextAction: reviewProgressAction(mission, reviewers, round.decision) };
}
