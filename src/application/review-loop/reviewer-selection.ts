import { AgentSelectionPolicyError } from '../../domain/agents.js';
/**
 * Reviewer selection policy for the autonomous review loop.
 *
 * The routing port reports which families are eligible and launchable and what
 * the configured selector nominates. This module decides: the implementer's
 * family is excluded, another eligible family is preferred, a single runnable
 * family reviews its own work, a resumed round keeps its reviewer, and the loop
 * stops when no route can finish the review.
 */
import type { ReviewLoopOutput } from '../ports/review-round.js';
import type { LauncherStatus, ReviewerRoutingPort, ReviewLoopState } from '../ports/review-round.js';
import type { ReviewerAvailabilityProbe } from '../../domain/reviewer-policy.js';

export interface ReviewerSelectionRequest {
  readonly preferredReviewer?: string;
  readonly implementer: string;
  readonly isContinue: boolean;
  readonly persisted: Pick<ReviewLoopState, 'reviewer' | 'round' | 'phase'> | null;
  readonly dryRun: boolean;
  readonly providerEnabled: boolean;
  readonly slug: string;
}

export interface ReviewerSelection { reviewer: string; reviewerSource: string }

type Selection = { reviewer: string | undefined; source: string };
type Context = ReviewerSelectionRequest & { routing: ReviewerRoutingPort; agents: string[]; emit: ReviewLoopOutput['emit'] };

function reportNoRunnableReviewerRoute(context: Context): null {
  context.emit({ kind: 'runtime-matrix-header' });
  context.routing.runtimeMatrix().forEach(line => context.emit({ kind: 'runtime-matrix-line', line: line }));
  context.emit({ kind: 'reviewer-route-unavailable', implementer: context.implementer });
  return null;
}

function logSingleFamilyFallback(context: Context): void {
  const unavailable = context.agents.filter(agent => agent !== context.implementer)
    .map(agent => ({ agent, detail: context.routing.launcherStatus(agent).detail }));
  context.emit({ kind: 'different-family-unavailable', implementer: context.implementer, unavailable: unavailable });
  context.emit({ kind: 'single-family-review', implementer: context.implementer });
}

function hasDifferentFamilyRoute(context: Context): boolean {
  return context.agents.some(agent => agent !== context.implementer && context.routing.launcherStatus(agent).supported);
}

function implementerRunnable(context: Context): boolean {
  return context.agents.includes(context.implementer) && context.routing.launcherStatus(context.implementer).supported;
}

/** The reviewer a flag, a resumed round, or the selector names; the selector's error otherwise. */
function deriveInitialReviewer(selection: Selection, context: Context): Error | null {
  if (selection.reviewer) { return null; }
  if (context.persisted?.reviewer) {
    selection.reviewer = context.persisted.reviewer;
    selection.source = 'persisted';
    context.emit({ kind: 'reviewer-resumed', reviewer: selection.reviewer, round: context.persisted.round, isContinue: context.isContinue });
    return null;
  }
  selection.source = 'auto-derived';
  try {
    selection.reviewer = context.routing.nominate(new Set([context.implementer]));
    context.emit({ kind: 'agent-selection', outcome: 'nominated', fields: { agent: selection.reviewer, step: 'review' } });
    return null;
  } catch (err: unknown) {
    if (err instanceof AgentSelectionPolicyError) { throw err; }
    selection.reviewer = undefined;
    return err as Error;
  }
}

/**
 * Nobody was nominated. A single runnable family reviews its own work; with no
 * runnable route at all, provider=none completes the loop through workflow-owned
 * artifacts, while a live provider has no way to finish and fails closed.
 */
function fallbackForUnnamedReviewer(selection: Selection, context: Context, selectErr: Error | null): boolean {
  const differentFamilyRoute = hasDifferentFamilyRoute(context);
  if (!differentFamilyRoute && implementerRunnable(context)) {
    logSingleFamilyFallback(context);
    selection.reviewer = context.implementer;
    selection.source = 'single-family-fallback';
    context.emit({ kind: 'agent-selection', outcome: 'fallback', fields: { agent: selection.reviewer, step: 'review', reason: 'single-family' } });
    return true;
  }
  const detail = selectErr?.message ?? null;
  if (differentFamilyRoute || !context.providerEnabled) {
    selection.reviewer = 'autonomous';
    selection.source = 'fallback';
    context.emit({ kind: 'reviewer-defaulted', detail: detail });
    if (!differentFamilyRoute) {
      context.emit({ kind: 'local-review-surfaces' });
    }
    return true;
  }
  context.emit({ kind: 'reviewer-derivation-failed', detail: detail });
  reportNoRunnableReviewerRoute(context);
  return false;
}

/** While resuming, an unsupported explicit reviewer yields to the in-flight round's reviewer. */
function fallbackToPersistedContinueReviewer(selection: Selection, persistedContinueReviewer: string | null, context: Context): boolean {
  if (!persistedContinueReviewer || selection.reviewer === persistedContinueReviewer) { return false; }
  context.emit({ kind: 'reviewer-override-unavailable', reviewer: selection.reviewer, slug: context.slug, persistedContinueReviewer: persistedContinueReviewer });
  selection.reviewer = persistedContinueReviewer;
  selection.source = 'persisted-continue-fallback';
  return true;
}

function reportUnsupportedReviewer(selection: Selection, context: Context, detail: string | null, exhausted = false): null {
  context.emit({ kind: 'reviewer-unsupported', reviewer: selection.reviewer, eligible: context.agents.includes(selection.reviewer!), exhausted: exhausted });
  if (detail) { context.emit({ kind: 'launcher-detail', detail: detail }); }
  return reportNoRunnableReviewerRoute(context);
}

/** A non-launching validation only needs an eligible family (or the resumed reviewer). */
function validateWithoutLaunch(selection: Selection, context: Context, persistedContinueReviewer: string | null): boolean {
  if (context.agents.includes(selection.reviewer!)) { return true; }
  if (fallbackToPersistedContinueReviewer(selection, persistedContinueReviewer, context)) {
    context.emit({ kind: 'reviewer-continue-resumed', reviewer: selection.reviewer });
    return true;
  }
  reportUnsupportedReviewer(selection, context, null);
  return false;
}

function nextReviewerCandidate(excluded: Set<string>, context: Context): { fallback?: string; status: LauncherStatus | null } {
  try {
    const fallback = context.routing.nominate(excluded);
    if (fallback) { context.emit({ kind: 'agent-selection', outcome: 'nominated', fields: { agent: fallback, step: 'review', retry: true } }); }
    if (excluded.has(fallback)) { return { status: null }; }
    return { fallback, status: context.routing.launcherStatus(fallback) };
  } catch (err) {
    if (err instanceof AgentSelectionPolicyError) { throw err; }
    return { status: null };
  }
}

/** The last resort once no further family can be nominated. */
function exhaustedReviewerRoute(selection: Selection, context: Context, reviewerStatus: LauncherStatus): boolean {
  if (!hasDifferentFamilyRoute(context) && implementerRunnable(context)) {
    logSingleFamilyFallback(context);
    selection.reviewer = context.implementer;
    selection.source = 'single-family-fallback';
    return true;
  }
  if (context.dryRun && context.implementer === 'autonomous') {
    selection.reviewer = 'autonomous';
    selection.source = 'fallback';
    context.emit({ kind: 'reviewer-dry-run-defaulted' });
    return true;
  }
  reportUnsupportedReviewer(selection, context, reviewerStatus.detail, true);
  return false;
}

/** Walk the reviewer families until one is both eligible and launchable. */
function routeRunnableReviewer(selection: Selection, context: Context, persistedContinueReviewer: string | null): boolean {
  let reviewerStatus = context.routing.launcherStatus(selection.reviewer!);
  const triedReviewers = new Set<string>();
  while (!context.agents.includes(selection.reviewer!) || !reviewerStatus.supported
    || selection.reviewer === context.implementer && hasDifferentFamilyRoute(context)) {
    if (!context.agents.includes(selection.reviewer!)) {
      context.emit({ kind: 'agent-selection', outcome: 'skipped-blocked', fields: { agent: selection.reviewer, step: 'review' } });
    }
    triedReviewers.add(selection.reviewer!);
    if (selection.source === 'explicit' && persistedContinueReviewer) {
      if (fallbackToPersistedContinueReviewer(selection, persistedContinueReviewer, context)) {
        reviewerStatus = context.routing.launcherStatus(selection.reviewer!);
        continue;
      }
    }
    const candidate = nextReviewerCandidate(new Set([...triedReviewers, context.implementer]), context);
    if (!candidate.fallback) { return exhaustedReviewerRoute(selection, context, reviewerStatus); }
    context.emit({ kind: 'reviewer-fallback-routing', reviewer: selection.reviewer, eligible: context.agents.includes(selection.reviewer!), fallback: candidate.fallback });
    selection.reviewer = candidate.fallback;
    reviewerStatus = candidate.status!;
    selection.source = selection.source === 'persisted'
      ? 'persisted-fallback'
      : selection.source === 'explicit'
        ? 'explicit-fallback'
        : 'auto-derived-fallback';
  }
  return true;
}

/**
 * Resolve the reviewer for this loop: explicit, persisted, or nominated, then
 * walk the blocked/unsupported fallback chain. Null when no runnable route
 * exists; the caller stops non-zero.
 */
export function selectReviewer(
  request: ReviewerSelectionRequest,
  routing: ReviewerRoutingPort,
  output: { emit: ReviewLoopOutput['emit'] },
): ReviewerSelection | null {
  return resolveReviewerSelection(request, routing, output).selected;
}

/** The selection and the reviewer it resolved, which stays named when no route is runnable. */
export function resolveReviewerSelection(
  request: ReviewerSelectionRequest,
  routing: ReviewerRoutingPort,
  output: { emit: ReviewLoopOutput['emit'] },
): { selected: ReviewerSelection | null; reviewer: string | undefined; requested: string | undefined } {
  const context: Context = { ...request, routing, agents: routing.eligibleFamilies(), emit: event => output.emit(event) };
  const selection = initialSelection(request);
  const persistedContinueReviewer = continuedReviewer(request);

  const selectErr = deriveInitialReviewer(selection, context);
  if (!selection.reviewer && !fallbackForUnnamedReviewer(selection, context, selectErr)) { return { selected: null, reviewer: selection.reviewer, requested: undefined }; }
  const requested = selection.reviewer;

  const round = request.persisted?.round || 1;
  const resumesInFixingPhase = request.persisted?.phase === 'fixing' && !request.dryRun;
  const resumesDecidedPhase = request.persisted?.phase === 'approved' && !request.dryRun;

  const routed = routeSelectedReviewer(selection, context, persistedContinueReviewer, resumesInFixingPhase, resumesDecidedPhase);
  if (!routed) { return { selected: null, reviewer: selection.reviewer, requested }; }

  context.emit({ kind: 'reviewer-selected', reviewer: selection.reviewer, source: selection.source, round, isContinue: request.isContinue });
  return { selected: { reviewer: selection.reviewer!, reviewerSource: selection.source }, reviewer: selection.reviewer, requested };
}

function initialSelection(request: ReviewerSelectionRequest): Selection {
  const decidedActualReviewer = request.isContinue && request.persisted?.phase === 'approved';
  return { reviewer: decidedActualReviewer ? undefined : request.preferredReviewer, source: 'explicit' };
}

function continuedReviewer(request: ReviewerSelectionRequest): string | null {
  if (!request.isContinue) { return null; }
  return request.persisted?.reviewer ?? null;
}

function routeSelectedReviewer(selection: Selection, context: Context, persistedContinueReviewer: string | null, resumesInFixingPhase: boolean, resumesDecidedPhase: boolean): boolean {
  if (selection.source === 'fallback') {
    context.emit({ kind: 'autonomous-reviewer-selected' });
    return true;
  } else if (resumesDecidedPhase) {
    // This is historical attribution, not a new judgment route. Preserve the
    // reviewer that made the decision even when the implementer later changes.
    return true;
  } else if (resumesInFixingPhase) {
    context.emit({ kind: 'fixing-reviewer-resumed', reviewer: selection.reviewer });
    return true;
  } else if (context.dryRun && selection.source === 'explicit') {
    // No round will launch, so the reviewer only has to be an eligible family.
    return validateWithoutLaunch(selection, context, persistedContinueReviewer);
  } else {
    return routeRunnableReviewer(selection, context, persistedContinueReviewer);
  }

}

export type ReviewerRoutePreview =
  | { readonly kind: 'runnable'; readonly reviewer: string }
  | { readonly kind: 'unavailable'; readonly reviewer: string; readonly detail: string };

/**
 * Non-emitting preview of the selection a resumed launch would make, over an
 * availability probe. The reviewer named on failure is the one selection first resolved.
 */
export function previewReviewerRoute(request: Pick<ReviewerSelectionRequest, 'slug' | 'implementer' | 'persisted' | 'providerEnabled'>,
  probe: ReviewerAvailabilityProbe): ReviewerRoutePreview {
  const { selected, requested } = resolveReviewerSelection({ ...request, isContinue: true, dryRun: false }, {
    eligibleFamilies: () => [...probe.eligible()],
    launcherStatus: probe.runnable,
    nominate: excluded => {
      const nominee = probe.nominate(excluded);
      if (!nominee) { throw new Error('No eligible reviewer can run'); }
      return nominee;
    },
    runtimeMatrix: () => [],
  }, { emit: () => {} });
  if (selected) { return { kind: 'runnable', reviewer: selected.reviewer }; }
  const named = requested ?? request.implementer;
  const status = probe.runnable(named);
  return { kind: 'unavailable', reviewer: named, detail: status.supported ? `${named} is not eligible for review` : status.detail };
}
