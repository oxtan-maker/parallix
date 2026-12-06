/**
 * Shared state and recovery decisions for one autonomous review round.
 *
 * The loop context carries the bound mechanism ports and the identities a
 * fallback may replace. The round budget is the per-round relaunch cap
 * (TASK-2377.04): every launch consumed by a rebound occurrence (gate, hook,
 * artifact) or a timeout recovery counts against it; it is in-memory and
 * resets each round.
 */
import type { ReviewLoopEvent } from '../ports/review-loop-output.js';
import { recordImplementerLaunch } from '../rebase-identity.js';
import { missionId } from '../../domain/mission.js';
import { ConfiguredReviewerEligibility, currentReviewIntervention, currentReviewRound, pendingApprovalSuccessor, type Review, type ReviewRound as StoredReviewRound } from '../../domain/review.js';
import { isStaleApprovalCause } from '../../domain/review-decision-source.js';
import { agentFamily } from '../../domain/agents.js';
import type { AgentLaunchResult } from '../ports/agent-launch-result.js';
import { DEFAULT_REBOUND_ATTEMPTS, type ReboundContext, type ReboundStartAgent } from '../rebound-kernel.js';
import type { ApprovedTestsRepair, PolicyTestsOutcome, ReviewStartFailure } from '../ports/verification-policy.js';
import type { PolicyRoundPlan } from '../verification-policy/policy-artifact.js';
import type { HumanReviewFeedback, ProviderApproval, ReviewLoopPorts, ReviewLoopState, ReviewPromptFacts, ReviewRole } from '../ports/review-round.js';
import { effectiveReviewActionLimit, ReviewActionLimitReached, startReviewAction } from './action-limit.js';
import type { RecordedReviewEntry } from '../review-entry-availability.js';

/** Default per-round relaunch cap. */
export const DEFAULT_REBOUNDS_PER_ROUND = 6;

/** Named escalation reason: the per-round relaunch cap is exhausted. */
export const REBOUNDS_PER_ROUND_EXHAUSTED = 'REBOUNDS_PER_ROUND_EXHAUSTED';

export type RoundStep = 'stop' | null;

/** True when a step opened a later durable Review round, so that step owns the next entry. */
export async function durableRoundMoved(context: LoopContext): Promise<boolean> {
  const loaded = await context.ports.missionStore?.load(missionId(context.slug));
  return loaded?.kind === 'found' && loaded.mission.review !== null
    && currentReviewRound(loaded.mission.review).number > context.state.round;
}

/** Read the original agent findings when a fixing round is resumed without its scratch state. */
export async function repairAgentFindings(context: LoopContext, round: ReviewRound): Promise<string> {
  let findings: readonly { id: string; summary: string }[] = round.blockingFindings;
  if (findings.length === 0) {
    const loaded = await context.ports.missionStore?.load(missionId(context.slug));
    const recorded = loaded?.kind === 'found' ? loaded.mission.review?.rounds.at(-1) : null;
    if (recorded?.number === round.attempt && recorded.decision?.kind === 'changes-requested') { findings = recorded.decision.findings; }
  }
  return findings.map(finding => `${finding.id}: ${finding.summary}`).join('; ');
}

/** Everything a round needs that outlives it. */
export interface LoopContext {
  readonly ports: ReviewLoopPorts;
  readonly slug: string;
  readonly focus: string;
  readonly actionLimit: number;
  /** Fixed ceiling for this invocation; absent until durable history establishes it. */
  effectiveActionLimit?: number;
  /** In-memory mirror of the durable lifetime count; history remains authoritative on restart. */
  actionCount: number;
  readonly reboundsPerRound: number;
  readonly dryRun: boolean;
  readonly isContinue: boolean;
  readonly operatorInvocation: boolean;
  selectedRepair?: { readonly round: Pick<StoredReviewRound, 'number' | 'startedAt' | 'subject'>; readonly head: string | null };
  readonly recoverApprovalAfterPreparation?: () => Promise<import('./entry-route.js').ReviewEntryRoute>;
  /** The one round whose requested action overrides policy scheduling. */
  readonly operatorOverrideRound?: number;
  /** Independently scoped allowance: recovery in this round preserves the fresh-round reserve. */
  readonly operatorAllowanceRecoveryRound?: number;
  /** The first fresh round already fixed its ceiling; later re-entry must not renew it. */
  operatorAllowanceReserved: boolean;
  readonly verbose: boolean;
  readonly initialRound: number;
  readonly recordedEntry?: RecordedReviewEntry | null;
  /** Feedback the policy step already reconciled; the next round consumes it instead of reading it again. */
  reconciledFeedback?: HumanReviewFeedback | null;
  /** Set when the durable allowance cannot be read: policy-controlled work cannot start. */
  policyDisabled?: boolean;
  /** What the policy chose before this round's setup; a declined tests choice is not re-asked after the rebase. */
  selectedAction?: import('../verification-policy/policy-artifact.js').PolicyActionName | null;
  /** The policy selection failure used by the stop diagnostic or observed action start. */
  selectionFailure?: ReviewStartFailure | null;
  /** Revision whose policy-selected tests already passed in this entry; a re-selection is not re-dispatched. */
  testsPassedRevision?: string | null;
  /** A tested revision or the revision at which the tests executor observed a different selection. */
  policyTestsRevision?: string;
  selectedTestsRepairRevision?: string;
  /** This private context owns one selected slot in a parallel reviewer batch. */
  readonly parallelReviewer?: boolean;
  readonly state: ReviewLoopState;
  /** Current identities; a launcher fallback replaces them for every later round. */
  readonly identities: { implementer: string; reviewer: string };
  emit(_event: ReviewLoopEvent): void;
  exit(_code: number): void;
  escalateToHumanReview(_reason: string, _diagnostic?: string): Promise<void>;
}

/** True only for the action or round the explicit operator command requested. */
export function operatorOverridesRound(context: LoopContext, round = context.state.round): boolean {
  return context.operatorOverrideRound === round;
}

/** A fresh successor should enter verification through policy, even on operator retry. */
export function isFreshOperatorRevocationRound(review: Review | null | undefined): boolean {
  if (!review || currentReviewIntervention(review)) { return false; }
  const successor = pendingApprovalSuccessor(review);
  if (!successor) { return false; }
  const { round, revocation } = successor;
  return (revocation.cause?.kind === 'operator' || isStaleApprovalCause(revocation.cause))
    && round.phase === 'reviewing' && !round.reviewerPolicy && !round.reviewerResults?.length
    && round.startedAt === revocation.revokedAt;
}

/** Round-local scratch; nothing here is persisted. */
export class ReviewRound {
  used = 0;
  reviewerLaunch: AgentLaunchResult | null | undefined;
  providerApproval: ProviderApproval | undefined;
  reviewBaseline: string | undefined;
  /** True when a repair's verification already re-ran the rebase and gate this round. */
  preReviewSetupVerified = false;
  /** Revision captured only after the rebase, declared gate, and task mirror. */
  verifiedRevision: string | undefined;
  blockingFindings: { id: string; summary: string }[] = [];
  /** The integration repair the reviewer is told about (TASK-2620); empty otherwise. */
  integrationRepair = '';
  preReviewRepair = '';
  humanFeedback = '';
  concurrentHumanCorrection?: HumanReviewFeedback;
  concurrentHumanFeedbackError?: string;
  /** Gate evidence appended to the one implementer prompt after both automated verdicts join. */
  jointRepair = '';
  jointAgentFindings = '';
  testsRepairRevision?: string;
  testsRepairRunId?: string;
  validateTestsRecheck?: () => Promise<void>;
  testsRecheckAccepted = false;
  approvedTestsRepair?: ApprovedTestsRepair;
  /** In-flight rule-(a) mechanisms for this round. */
  concurrentVerification?: {
    readonly plan: PolicyRoundPlan;
    readonly revision: string;
    readonly tests: Promise<PolicyTestsOutcome>;
    readonly withdraw: () => Promise<boolean>;
  };

  readonly attempt: number;

  constructor(attempt: number, private readonly _context: LoopContext) {
    this.attempt = attempt;
    this.reviewBaseline = _context.ports.preReview.reviewBaseline();
  }

  remaining(): number {
    const cap = this._context.reboundsPerRound;
    return cap < 0 ? Number.POSITIVE_INFINITY : Math.max(0, cap - this.used);
  }

  capReached(): boolean {
    const cap = this._context.reboundsPerRound;
    return cap >= 0 && this.used >= cap;
  }

  /** The per-occurrence budget, clamped to what the round cap still allows. */
  occurrenceBudget(perOccurrence = DEFAULT_REBOUND_ATTEMPTS): number {
    return Math.min(perOccurrence, this.remaining());
  }

  /** Stop with the cap diagnostic and the named escalation reason. */
  async stopForCap(occurrence: string): Promise<'stop'> {
    const { slug, reboundsPerRound } = this._context;
    this._context.emit({ kind: 'round-recovery-exhausted', slug: slug, used: this.used, reboundsPerRound: reboundsPerRound, attempt: this.attempt, occurrence: occurrence });
    await this._context.escalateToHumanReview(REBOUNDS_PER_ROUND_EXHAUSTED);
    return 'stop';
  }

  promptFacts(reviewOutcome?: unknown): ReviewPromptFacts {
    const { implementer, reviewer } = this._context.identities;
    return { reviewer, implementer, attempt: this.attempt, reviewBaseline: this.reviewBaseline, integrationRepair: this.integrationRepair,
      preReviewRepair: this.preReviewRepair, ...(this.jointRepair ? { jointRepair: this.jointRepair } : {}),
      ...(this.humanFeedback ? { humanFeedback: this.humanFeedback } : {}), ...(reviewOutcome === undefined ? {} : { reviewOutcome }) };
  }
}

/**
 * Adopt the family the launcher actually ran. A capacity fallback replaces the
 * role's identity for the rest of the loop. Mission lifecycle owns the durable
 * implementer identity, which can already have a saved response when launch returns.
 */
export async function adoptLaunchedAgent(context: LoopContext, role: ReviewRole, original: string, launch: AgentLaunchResult | null | undefined): Promise<string> {
  const fallback = launch?.agent;
  if (role === 'implementer' && fallback && fallback !== original && context.ports.missionStore) {
    await recordImplementerLaunch(context.slug, fallback, context.ports.missionStore, context.ports.lifecycle);
  }
  if (!fallback || fallback === original) { return original; }
  context.emit({ kind: 'agent-fallback', role: role, original: original, fallback: fallback });
  if (role === 'reviewer') {
    context.state.reviewer = fallback;
    context.identities.reviewer = fallback;
  } else {
    context.state.implementer = fallback;
    context.identities.implementer = fallback;
  }
  if (role === 'reviewer' || !context.ports.missionStore) {
    await context.ports.state.persist(context.state);
  }
  if (role === 'implementer' && context.ports.task.task.ok && !context.ports.task.assign(fallback)) {
    context.emit({ kind: 'assignee-failed', fallback: fallback });
  }
  return fallback;
}

/** The other role's identity, which a launcher fallback must not pick. */
function excludedFor(context: LoopContext, role: ReviewRole): string {
  return role === 'reviewer' ? context.identities.implementer : context.identities.reviewer;
}

/**
 * The launch and fallback collaborators a rebound occurrence uses for a role.
 * With `prompt` the relaunch carries the role prompt plus the kernel's recovery
 * instructions; without it the kernel's repair prompt is launched on its own.
 */
export function reboundCollaborators(context: LoopContext, role: ReviewRole, prompt?: () => ReviewPromptFacts, pinnedAgent = role === 'reviewer'): Pick<ReboundContext, 'startAgent' | 'applyAgentFallback' | 'readHead' | 'slug' | 'worktree' | 'log' | 'error'> {
  const startAgent: ReboundStartAgent = async (_step, launchOptions) => {
    const agent = (prompt ? context.identities[role] : launchOptions.agent) as string;
    const admitted = await startReviewAction(context, 'repair',
      `review:${context.state.round}:rebound:${role}:${agent}:${context.actionCount + 1}`);
    if (!admitted) { throw new ReviewActionLimitReached(effectiveReviewActionLimit(context)); }
    const facts = prompt?.();
    const launch = await context.ports.agents.launch({
      role,
      agent,
      exclude: prompt ? [excludedFor(context, role)] : (launchOptions.exclude as string[] | undefined) ?? [],
      ...(facts ? { prompt: facts } : {}),
      ...(role === 'reviewer' ? { sessionPolicy: 'fresh-ephemeral' as const } : {}),
      ...(pinnedAgent ? { pinnedAgent: true } : {}),
      recovery: { prompt: launchOptions.prompt as (_actual: string) => unknown, sessionPolicy: launchOptions.sessionPolicy },
    });
    if (role === 'implementer' && facts?.responseId) { await recordImplementerRebound(context, launch); }
    return launch ?? null;
  };
  return {
    slug: context.slug,
    worktree: context.ports.worktree,
    startAgent,
    applyAgentFallback: async ({ launchResult, original }) => pinnedAgent && role === 'implementer' && !launchResult?.mappedPrimary
      ? original : await adoptLaunchedAgent(context, role, original, launchResult),
    readHead: () => context.ports.preReview.head(),
    log: diagnostic => context.emit({ kind: 'recovery-progress', channel: 'log', diagnostic }),
    error: diagnostic => context.emit({ kind: 'recovery-progress', channel: 'error', diagnostic }),
  };
}

async function recordImplementerRebound(context: LoopContext, launch: AgentLaunchResult | null | undefined): Promise<void> {
  const actual = launch?.mappedPrimary ? launch.agent : undefined;
  const identities = actual ? { ...context.identities, implementer: actual } : context.identities;
  await context.ports.agents.recordStage('implementer', context.state, identities, launch);
}

/** Configured review-step eligibility for a review-repair transition (AC12). */
export function configuredReviewerEligibility(context: LoopContext): ConfiguredReviewerEligibility {
  return ConfiguredReviewerEligibility.fromReviewStep({
    eligible: context.ports.routing.eligibleFamilies().map(agentFamily),
    strategy: 'random',
  });
}

/**
 * Stop an obsolete controller when the round advances or a selected repair's
 * round is rebound. Same-round approvals are reconciled by the reviewer outcome.
 */
export async function stopIfControllerSuperseded(context: LoopContext, boundary: string): Promise<boolean> {
  const authoritative = await context.ports.state.read();
  if (authoritative && authoritative.round > context.state.round) {
    context.emit({ kind: 'controller-superseded', slug: context.slug, boundary: boundary, round: authoritative.round, phase: authoritative.phase });
    return true;
  }
  const selected = context.selectedRepair?.round;
  if (!selected || selected.number !== context.state.round) { return false; }
  const loaded = await context.ports.missionStore?.load(missionId(context.slug));
  const current = loaded?.kind === 'found' ? loaded.mission.review?.rounds.at(-1) : undefined;
  if (current && current.number === selected.number && current.startedAt === selected.startedAt
    && current.subject.revision === selected.subject.revision) { return false; }
  const reason = current ? `current round ${current.number}, revision ${current.subject.revision}, phase ${current.phase}` : 'current review is unavailable';
  context.ports.output.error(`Review repair for ${context.slug} was superseded before ${boundary}: ${reason}. Run px review ${context.slug}.`);
  return true;
}

/** Seconds since an ISO instant, for recovery diagnostics. */
export function elapsedSince(iso: string): string {
  return `${Math.round((Date.now() - Date.parse(iso)) / 1000)}s`;
}
