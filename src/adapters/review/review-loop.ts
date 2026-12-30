import { pendingSelectedResponse, withSelectedReviewResponse } from './selected-review-response.js';
import { recoverApprovalWithdrawal } from './integration-approval-invalidation.js';
import { createHumanWithdrawalFence } from './integration-approval-invalidation.js';
import { createReviewObservationRecorder } from './review-observation-recording.js';
import { reviewVerdictBlock } from '../../application/review-verdict-readiness.js';
import { readAgentLaunchContext } from '../../application/agent-launch-context.js';
import { recordImplementerLaunch } from '../../application/rebase-identity.js';
import { promptArtifacts, rejectedVerdictContext } from '../agents/prompt-artifacts.js';
import { retainedRepairPort } from './retained-repair.js';
import { composeHumanFeedback } from './review-loop-human-feedback.js';
import { rebaseInProgress } from '../git/rebase-completion-recorder.js';
import type { ParallixConfiguration } from "../../application/ports/configuration.js";
import { DEFAULT_CONFIGURATION } from "../../application/ports/configuration.js";
import type { ReviewPreparationAdapterOptions } from '../cli/commands/review-preparation.js';
/**
 * Review loop mechanisms.
 *
 * Binds the concrete review persistence, Backlog mirror, review provider,
 * agent launcher, artifact consumers, and pre-review Git/gate checks to the
 * typed ports in `src/application/ports/review-round.ts`. Every method reports
 * what its mechanism observed; the application loop in
 * `src/application/review-loop/` decides what happens next.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as fmt from '../../application/presentation/cli-format.js';
import { renderReviewLoopEvent } from './review-loop-presentation.js';
import { git, runToExit } from '../git/git.js';
import { findMissionDir, missionBranchName } from '../filesystem/mission-utils.js';
import { resolveTaskFile, getTaskImplementer, getTaskStatus, enforceTaskAssignee, transitionTask, reportTaskResolution } from '../backlog/backlog.js';
import { transitionVirtual } from '../config/state-map.js';
import { readToken, getComments, isProviderEnabled } from './review-adapter.js';
import { reviewerRoutingPort } from './reviewer-routing.js';
import { buildReviewPrompt, buildActOnReviewPrompt, buildCompactReviewPrompt, buildCompactActOnReviewPrompt } from './review-prompts.js';
import {
  ReviewState, assertReviewStatePersisted, createReviewerPolicyStatePort, persistReviewStateOrThrow,
  readReviewState, resetReviewState, writeReviewState,
} from './review-state.js';
import type { MissionStore } from '../../application/domain-ports.js';
import type { MissionLifecycleService } from '../../application/mission-lifecycle-service.js';
import type {
  ReviewPreparationFacts, ReviewAgentLaunch, ReviewAgentPort, ReviewLoopPorts,
  ReviewLoopState, ReviewPromptFacts, StartReviewRound,
} from '../../application/ports/review-round.js';
import { startAgent } from '../agents/agents.js';
import type { StartAgentOptions } from '../agents/agent-launch-context.js';
import type { SessionLaunchPolicy } from '../../domain/session.js';
import { rebaseBeforeReviewRound } from './rebase.js';
import { resolvePollIntervalMs, resolvePollTimeoutMs } from './review-polling.js';
import { buildMetadataFooter, resolveArtifactDir, consumeReviewerArtifacts, consumeImplementerArtifacts } from './review-artifacts.js';
import { runPreReviewGate, gateFacts, preReviewRebaseFacts } from './review-gate-handling.js';
import { recordStageStatsSafe, stageLaunchSinceMs } from './review-agent-fallback.js';
import { createCappedUsageRecorder } from '../cli/commands/stats.js';
import { persistReviewingRound } from './review-round-open.js';
import { createEvent } from './review-events.js';
import { approvalRevocationPort } from './review-approval-revocation.js';
import { createGitChangeIdentity } from '../git/change-identity.js';
import { backlogMirrorOwnership, missionId } from '../../domain/mission.js';
import { missionApprovalCoverage } from '../../application/approval-coverage.js';
import { persistedReviewerOutcome } from '../../application/review-loop/reviewer-outcome.js';
import { recoverReviewPublications } from './review-publication-recovery.js';
import { reviewStartObservationBinding, type ReviewStartObservationBindings } from './review-start-observation.js';
import { reviewControllerLock, unavailableActionHistory } from './review-loop-runtime-guards.js';
import { createReviewProviderPort } from './review-provider-port.js';
import { agentRouteKey, type AgentRoute } from '../../domain/agents.js';
/** The production review authority a composition root binds for one loop. */
export interface ReviewLoopBindings extends ReviewStartObservationBindings {
  readonly startAgent?: typeof startAgent;
  readonly implementerRoute?: AgentRoute;
  readonly lastImplementerRoute?: AgentRoute;
  readonly lastImplementerFamily?: string;
  readonly actionHistory?: ReviewLoopPorts['actionHistory'];
  /** True inside an admitted `px integrate`: that run already holds the mission's integration claim for this review. */
  readonly integrationClaimHeld?: boolean;
  /** Exact route preferred when the selected reviewer is its family; blocked routes fall back. */
  readonly preferredReviewerRoute?: AgentRoute;
  readonly configuration?: ParallixConfiguration;
  readonly rebaseWorkflowOptions?: Pick<import('../rebase/rebase-workflow-adapter.js').RebaseCommandOptions, 'createPrFn' | 'readTokenFn' | 'resolveForgejoUserFn'>;
  readonly classification?: import('../../application/ports/review-classification.js').ReviewClassificationPorts;
  readonly readReviewState?: (_slug: string, _worktree?: string, _store?: MissionStore | null) => Promise<ReviewState | null> | ReviewState | null;
  readonly writeReviewState?: typeof writeReviewState;
  readonly resetReviewState?: typeof resetReviewState;
  readonly consumeReviewerArtifacts?: typeof consumeReviewerArtifacts;
  readonly consumeImplementerArtifacts?: typeof consumeImplementerArtifacts;
  readonly missionStore?: MissionStore | null;
  readonly lifecycleService?: MissionLifecycleService | null;
  readonly performReviewPreparationFn?: (_slug: string, _options: ReviewPreparationAdapterOptions) => Promise<ReviewPreparationFacts>;
  readonly onAgentLaunched?: (_agent: string, _phase: 'review' | 'review-response', _model?: string | null) => Promise<void> | void;
  readonly onAutonomousStop?: (_reason: string) => Promise<void> | void;
  readonly log?: (_msg: string) => void;
  readonly error?: (_msg: string) => void;
  readonly exit?: (_code: number) => void;
  /** Provider seams retained here so adapter contracts can exercise normalization. */
  readonly getComments?: typeof getComments;
  readonly postComment?: typeof import('./review-adapter.js').postComment;
  readonly readToken?: typeof readToken;
  readonly isProviderEnabled?: typeof isProviderEnabled;
  readonly createEvent?: typeof createEvent;
  readonly recoverReviewPublications?: typeof recoverReviewPublications;
  readonly recoverApprovalWithdrawal?: typeof recoverApprovalWithdrawal;
}

/** The per-request knobs the mechanisms read. */
export type ReviewLoopTarget = Pick<StartReviewRound, 'executionContext'> & Partial<Pick<StartReviewRound, 'focus' | 'verbose' | 'pollTimeoutSeconds' | 'missionPath' | 'operatorInvocation'>>;

/** The explicit --mission override wins over the slug-derived mission location. */
function resolveEffectiveMissionPath(missionPath: string | undefined, missionDir: string | null, log: (_msg: string) => void): string | null {
  if (missionPath && fs.existsSync(missionPath)) {
    const effective = fs.statSync(missionPath).isDirectory() ? path.join(missionPath, 'MISSION.md') : missionPath;
    log(fmt.status('INFO', `Using mission contract from --mission override: ${effective}`));
    return effective;
  }
  if (missionPath) {
    log(fmt.status('WARN', `--mission path not found: ${missionPath}; falling back to slug-derived mission location${missionDir ? ` (${missionDir})` : ''}.`));
  }
  return null;
}

function headRevision(worktree: string): string | null {
  try {
    const head = git(['-C', worktree, 'rev-parse', 'HEAD']);
    return head.status === 0 ? ((head.stdout || '').trim() || null) : null;
  } catch {
    return null;
  }
}

/** Role prompts and launches through the configured agent launcher. */
export function reviewerLaunchConfiguration(configuration: ParallixConfiguration | undefined,
  role: ReviewAgentLaunch['role'], prompt?: ReviewPromptFacts): ParallixConfiguration | undefined {
  if (!prompt || (!configuration && role === 'reviewer')) { return configuration; }
  const binding = role === 'reviewer' ? { PARALLIX_REVIEW_SOURCE_ROUND: String(prompt.attempt) }
    : { PARALLIX_REVIEW_RESPONSE_ID: prompt.responseId, PARALLIX_REVIEW_RESPONSE_ROUND: String(prompt.attempt) };
  const base = configuration ?? DEFAULT_CONFIGURATION;
  return { ...base, forwardedEnvironment: { ...base.forwardedEnvironment, ...binding } };
}

function retainedRepairRoute(route: AgentRoute | undefined, exclude: ReviewAgentLaunch['exclude'], previous: string) {
  if (!route) { return {}; }
  const key = agentRouteKey(route);
  if (exclude.includes(route.agent) || exclude.includes(key)) { return { allowExcludedFallback: false }; }
  return { agentRoute: route, routeChanged: previous !== key, allowExcludedFallback: false };
}

/** The exact route preferred for the selected reviewer family; otherwise none. */
function preferredReviewerRouteFor(role: ReviewAgentLaunch['role'], agent: string, bindings: ReviewLoopBindings): AgentRoute | undefined {
  return role === 'reviewer' && bindings.preferredReviewerRoute?.agent === agent ? bindings.preferredReviewerRoute : undefined;
}

/** Reviewer launches and route changes always start fresh; otherwise the native session policy holds. */
function reviewLaunchSessionPolicy(role: ReviewAgentLaunch['role'], routeChanged: boolean | undefined,
  sessionPolicy: ReviewAgentLaunch['sessionPolicy'], recovery: ReviewAgentLaunch['recovery']): SessionLaunchPolicy | undefined {
  return role === 'reviewer' || routeChanged ? 'fresh-ephemeral' : sessionPolicy ?? recovery?.sessionPolicy;
}

/** Builds the launcher options for one review-role launch; extracted so `launch` stays within the complexity cap. */
function reviewLaunchParameters(input: {
  role: ReviewAgentLaunch['role']; agent: string;
  prompt: ReviewPromptFacts | undefined; recovery: ReviewAgentLaunch['recovery'];
  waitForCapacity: ReviewAgentLaunch['waitForCapacity']; onStarted: ReviewAgentLaunch['onStarted'];
  agentRoute: AgentRoute | undefined;
  allowExcludedFallback: boolean | undefined; launchSessionPolicy: SessionLaunchPolicy | undefined;
  exclude: string[]; primaryRoute: AgentRoute | undefined;
  bindings: ReviewLoopBindings; worktree: string; slug: string;
  rolePrompt: (role: ReviewAgentLaunch['role'], facts: ReviewPromptFacts, actual: string) => Promise<string>;
  onLaunch: (event: { agent: string; model: string | null; runId?: string | null }) => Promise<void>;
}): StartAgentOptions {
  const { role, agent, prompt, recovery, bindings, agentRoute, worktree, slug } = input;
  const options: StartAgentOptions = {
    configuration: reviewerLaunchConfiguration(bindings.configuration, role, prompt),
    agent: agentRoute?.agent ?? agent,
    agentRoute, retainedMappedPrimary: role === 'implementer' ? input.primaryRoute : undefined,
    waitForCapacity: input.waitForCapacity,
    prompt: async (actual: string) => [prompt ? await input.rolePrompt(role, prompt, actual) : null, recovery ? String(recovery.prompt(actual)) : null].filter(part => part !== null).join('\n\n'),
    worktree, slug, role, allowExcludedFallback: role === 'reviewer' ? false : input.allowExcludedFallback,
    repairAssignment: Boolean(recovery),
    exclude: input.exclude,
    stdinPolicy: role === 'reviewer' ? 'ignore' : 'inherit',
    onLaunch: input.onLaunch,
    recordLimitedAttempt: createCappedUsageRecorder({
      configuration: bindings.configuration, slug, rootDir: worktree,
      stage: role === 'reviewer' ? 'review' : 'follow-up', implementer: prompt?.implementer,
    }).record,
  };
  if (role === 'reviewer' && prompt) {
    options.authoritativeCompletion = async () => {
      const current = await (bindings.readReviewState ?? readReviewState)(slug, worktree, bindings.missionStore);
      return persistedReviewerOutcome({ round: prompt.attempt }, current) !== null;
    };
  }
  if (input.launchSessionPolicy !== undefined) { options.sessionPolicy = input.launchSessionPolicy; }
  return options;
}

function agentPort(slug: string, branch: string, worktree: string, missionPath: string | undefined, target: ReviewLoopTarget, bindings: ReviewLoopBindings, writeState: typeof writeReviewState, log: (_msg: string) => void, error: (_msg: string) => void): ReviewAgentPort {
  const focus = target.focus ?? 'all';
  let primaryRoute = bindings.implementerRoute;
  let lastImplementer = bindings.lastImplementerRoute ? agentRouteKey(bindings.lastImplementerRoute) : bindings.lastImplementerFamily;
  const rolePrompt = async (role: ReviewAgentLaunch['role'], facts: ReviewPromptFacts, actual: string): Promise<string> => {
    const snapshot = bindings.missionStore
      ? await readAgentLaunchContext(bindings.missionStore, slug, promptArtifacts(worktree)) : '';
    // The mission's current recorded gate contract scopes the recorded-source
    // reuse claim in the reviewer controls (PX-0109 F111): a same-HEAD gate edit
    // must not let a stale preparation claim a removed gate as verified.
    const missionLoad = bindings.missionStore ? await bindings.missionStore.load(missionId(slug)) : null;
    const recordedGates = missionLoad?.kind === 'found' ? missionLoad.mission.declaredGates : undefined;
    const stage = role === 'reviewer'
    ? `${buildCompactReviewPrompt({ reviewer: facts.reviewer, branch, implementer: facts.implementer, focus, attempt: facts.attempt, repoRoot: worktree, missionPath, actualReviewer: actual, reviewBaseline: facts.reviewBaseline, integrationRepair: typeof facts.integrationRepair === 'string' ? facts.integrationRepair : undefined, configuration: bindings.configuration, slug, recordedGates })}${facts.humanFeedback ? `\n\nHuman review correction (authoritative): ${facts.humanFeedback}` : ''}`
    : `${buildCompactActOnReviewPrompt({ implementer: facts.implementer, branch, attempt: facts.attempt, reviewOutcome: facts.reviewOutcome === undefined ? undefined : `${facts.reviewOutcome}`, repoRoot: worktree, missionPath, actualImplementer: actual, reviewBaseline: facts.reviewBaseline })}${facts.humanFeedback ? `\n\nHuman review correction (authoritative): ${facts.humanFeedback}` : ''}${facts.jointRepair ? `\n\nJoint automated repair evidence (address in this same implementer attempt): ${facts.jointRepair}` : ''}`;
    return [snapshot, stage, role === 'reviewer' ? facts.preReviewRepair : null,
      role === 'reviewer' ? rejectedVerdictContext(worktree, slug) : null,
    ].filter(Boolean).join('\n\n');
  };
  return {
    async launch({ role, agent, exclude, prompt, recovery, sessionPolicy, waitForCapacity, onStarted }) {
      const phase = role === 'reviewer' ? 'review' : 'review-response';
      const { agentRoute: repairRoute, routeChanged, allowExcludedFallback } = retainedRepairRoute(role === 'implementer' ? primaryRoute : undefined, exclude, lastImplementer ?? agent);
      const reviewerRoute = preferredReviewerRouteFor(role, agent, bindings);
      const agentRoute = repairRoute ?? reviewerRoute;
      const launchSessionPolicy = reviewLaunchSessionPolicy(role, routeChanged, sessionPolicy, recovery);
      const launch = () => (bindings.startAgent ?? startAgent)(role === 'reviewer' ? 'review' : 'act-on-review', reviewLaunchParameters({
        role, agent, prompt, recovery, waitForCapacity, onStarted,
        agentRoute, allowExcludedFallback, launchSessionPolicy,
        exclude: exclude.filter((family): family is string => family !== undefined),
        primaryRoute, bindings, worktree, slug, rolePrompt,
        // A bare repair launch is not review work the board reports.
        onLaunch: async ({ agent: launched, model, runId }) => {
          if (role === 'implementer' && bindings.missionStore) {
            await recordImplementerLaunch(slug, launched, bindings.missionStore, bindings.lifecycleService);
          }
          if (prompt) { await bindings.onAgentLaunched?.(launched, phase, model); }
          try { await onStarted?.({ agent: launched, runId: runId ?? null }); }
          catch { log(fmt.status('WARN', 'Reviewer progress observation unavailable; reviewer execution continues.')); }
        },
      }));
      const result = await withSelectedReviewResponse(slug, worktree, prompt?.responseId, launch);
      if (role === 'implementer') {
        primaryRoute = result.mappedPrimary ?? primaryRoute;
        lastImplementer = result.agentRoute ? agentRouteKey(result.agentRoute) : result.agent;
      }
      return repairRoute && !result.mappedPrimary ? { ...result, mappedPrimary: repairRoute } : result;
    },
    async dryRunPrompt(role, facts) {
      if (role !== 'reviewer') {
        return buildActOnReviewPrompt({ implementer: facts.implementer, branch, attempt: facts.attempt, repoRoot: worktree, missionPath, reviewBaseline: facts.reviewBaseline });
      }
      // A dry-run preview reconciles the live recorded gate contract exactly as the launched
      // reviewer does, so a same-HEAD gate edit never misstates the preview (PX-0109 F114).
      const missionLoad = bindings.missionStore ? await bindings.missionStore.load(missionId(slug)) : null;
      const recordedGates = missionLoad?.kind === 'found' ? missionLoad.mission.declaredGates : undefined;
      return buildReviewPrompt({ reviewer: facts.reviewer, branch, implementer: facts.implementer, focus, attempt: facts.attempt, repoRoot: worktree, missionPath, actualReviewer: facts.reviewer, reviewBaseline: facts.reviewBaseline, integrationRepair: facts.integrationRepair, configuration: bindings.configuration, slug, recordedGates });
    },
    async recordStage(role, state, identity, launch) {
      const reviewer = role === 'reviewer';
      await recordStageStatsSafe(reviewer ? 'review' : 'active', {
        configuration: bindings.configuration, executionContext: target.executionContext,
        stage: reviewer ? 'review' : 'follow-up', slug, rootDir: worktree, reviewer: identity.reviewer, implementer: identity.implementer,
        result: launch?.result ?? undefined, sinceMs: stageLaunchSinceMs(launch?.result) || 0, log, error,
        state: state, writeReviewStateFn: writeState,
        missionStore: bindings.missionStore ?? null,
      });
    },
  };
}

async function recoverBeforeStateRead(slug: string, target: ReviewLoopTarget, bindings: ReviewLoopBindings,
  providerEnabled: boolean, missionStore: MissionStore | null,
  log: (_message: string) => void, error: (_message: string) => void): Promise<void> {
  if (!providerEnabled || !missionStore) { return; }
  const withdrawal = await (bindings.recoverApprovalWithdrawal ?? recoverApprovalWithdrawal)({
    slug, branch: missionBranchName(slug, target.executionContext.missionWorktree),
    executionContext: target.executionContext, missionStore,
    configuration: bindings.configuration,
    getCommentsFn: bindings.getComments, postCommentFn: bindings.postComment,
  });
  if (!withdrawal.ok) { throw new Error(`Approval withdrawal recovery failed: ${withdrawal.errors.join('; ')}`); }
  const publications = await (bindings.recoverReviewPublications ?? recoverReviewPublications)(slug, {
    executionContext: target.executionContext, missionStore,
    configuration: bindings.configuration,
    log,
    error,
  });
  if (!publications.ok) { throw new Error(`Review publication recovery failed with ${publications.pending} pending publication(s).`); }
}

async function hasNoBacklogMirror(slug: string, missionStore: MissionStore | null): Promise<boolean> {
  const loaded = await missionStore?.load(missionId(slug));
  const mission = loaded?.kind === 'found' ? loaded.mission : { id: missionId(slug), waveParentId: null };
  return backlogMirrorOwnership(mission).kind === 'none';
}

/**
 * Bind every review-loop mechanism for one Mission. The composition root
 * supplies the review authority; the request supplies the worktree, prompt
 * focus, and provider polling knobs.
 */
export function createReviewLoopPorts(slug: string, target: ReviewLoopTarget, bindings: ReviewLoopBindings = {}): ReviewLoopPorts {
  const { log, error, exit, missionStore, lifecycleService, readState, writeState, fetchComments, tokenFor, recordHumanNote } = reviewLoopBindingsForRequest(bindings);
  const { worktree, branch, missionPath, artifactDir, task, key, verbose } = reviewLoopWorkspace(slug, target, log);
  const providerEnabled = (bindings.isProviderEnabled ?? isProviderEnabled)(worktree);
  const changeIdentity = createGitChangeIdentity(worktree);
  const withdrawalFence = createHumanWithdrawalFence(slug, bindings.reviewStartPolicy);
  const artifactOptions = (state?: ReviewLoopState) => ({ executionContext: target.executionContext, tmpDir: artifactDir, buildMetadataFooterFn: buildMetadataFooter, forgejoEnabled: providerEnabled, configuration: bindings.configuration, log, error, ...(state ? { currentState: state } : {}) });
  return {
    branch,
    worktree,
    classification: bindings.classification,
    polling: { intervalMs: resolvePollIntervalMs(bindings.configuration), timeoutMs: resolvePollTimeoutMs(target.pollTimeoutSeconds || 0, bindings.configuration) },
    missionStore,
    retainedRepair: missionStore ? retainedRepairPort(slug, worktree, missionStore, bindings.configuration) : undefined,
    lifecycle: lifecycleService,
    state: {
      read: async () => {
        await recoverBeforeStateRead(slug, target, bindings, providerEnabled, missionStore, log, error);
        return await Promise.resolve(readState(slug, worktree, missionStore));
      },
      persist: async (state, expectedVersion) => {
        const result = await persistReviewStateOrThrow(writeState, slug, state, worktree, missionStore, expectedVersion);
        return result.outcome === 'committed' ? result.version : undefined;
      },
      ...createReviewObservationRecorder(slug, () => headRevision(worktree), providerEnabled, {
        missionStore, lifecycleService, sameVerificationInputs: changeIdentity.sameVerificationInputs,
      }),
      async reset() {
        const result = await (bindings.resetReviewState ?? resetReviewState)(slug, target.executionContext);
        assertReviewStatePersisted(result, { slug, round: null });
        return result.outcome === 'committed';
      },
      create: identity => new ReviewState(slug, identity),
      resume: persisted => ReviewState.from(slug, persisted),
      verdictBlock: () => reviewVerdictBlock(slug, missionStore),
      ...createReviewerPolicyStatePort(slug, missionStore),
      openRound: async state => {
        const result = await persistReviewingRound(slug, state, { worktree, log, error, writeReviewStateFn: writeState, missionStore });
        if (!result.ok) { await bindings.onAutonomousStop?.(result.diagnostic); }
        return result;
      },
    },
    task: {
      task,
      implementer: () => (task.ok ? getTaskImplementer(task.taskFile!) || null : null),
      status: () => (task.ok ? getTaskStatus(task.taskFile!) : null),
      reportUnresolved: () => reportTaskResolution(task, slug, error),
      mirror: async (lane, implementer) => {
        if (!await hasNoBacklogMirror(slug, missionStore)) { await transitionTask(slug, lane, { ...(implementer ? { implementer } : {}), rootDir: worktree, log }); }
      },
      mirrorApproved: async () => {
        if (!await hasNoBacklogMirror(slug, missionStore)) { await transitionVirtual(transitionTask, slug, 'approved', { log }); }
      },
      assign: implementer => Boolean(task.ok && enforceTaskAssignee(task.taskFile!, implementer)),
    },
    reviewPreparation: bindings.performReviewPreparationFn
      ? { reviewPreparation: async implementer => await bindings.performReviewPreparationFn!(slug, { forgejoUser: implementer, executionContext: target.executionContext, recoverGateFailure: true, operatorInvocation: target.operatorInvocation }) }
      : null,
    provider: providerEnabled ? createReviewProviderPort(slug, branch, worktree, target, log, error,
      bindings.configuration ?? DEFAULT_CONFIGURATION, missionStore, bindings) : null,
    approvalRevocation: approvalRevocationPort({ slug, branch, worktree, missionStore, lifecycleService,
      configuration: bindings.configuration ?? DEFAULT_CONFIGURATION, providerEnabled, changeIdentity }),
    humanFeedback: composeHumanFeedback({ slug, branch, worktree, executionContext: target.executionContext, providerEnabled, missionStore, configuration: bindings.configuration, log, error, fetchComments, tokenFor, recordHumanNote, ...(withdrawalFence ? { isHumanReviewWithdrawn: (round, revision) => withdrawalFence(slug, round, revision) } : {}) }),
    routing: reviewerRoutingPort(worktree, bindings.configuration),
    agents: agentPort(slug, branch, worktree, missionPath, target, bindings, writeState, log, error),
    artifacts: {
      consumeReviewer: async (reviewer, state, launch) => await (bindings.consumeReviewerArtifacts ?? consumeReviewerArtifacts)(slug, reviewer, {
        ...artifactOptions(state), verbose, missionStore,
        ...(launch ? { processResult: launch.result ?? null } : {}),
      }),
      consumeImplementer: async (implementer, state, selectedResponse) => await (bindings.consumeImplementerArtifacts ?? consumeImplementerArtifacts)(slug, implementer,
        { ...artifactOptions(state), ...(selectedResponse ? { selectedResponse, missionStore } : {}) }),
      pendingImplementerResponse: (implementer, prefix) => pendingSelectedResponse(slug, worktree, implementer, prefix),
    },
    preReview: {
      isRebasePaused: () => rebaseInProgress(worktree, args => git(args)),
      approvalCoverage: review => missionApprovalCoverage(review, changeIdentity),
      sameReviewedChange: changeIdentity.sameReviewedChange,
      rebase: async () => preReviewRebaseFacts(await rebaseBeforeReviewRound(slug, {
        executionContext: target.executionContext,
        log, error, verbose, taskFile: task.taskFile, gitFn: git, isReviewProviderEnabledFn: isProviderEnabled,
        rebaseWorkflowOptions: {
          ...bindings.rebaseWorkflowOptions,
          configuration: bindings.configuration,
          ...(missionStore ? { missionServicesFn: async () => ({ store: missionStore, lifecycle: lifecycleService }) } : {}),
        },
      })),
      runGate: async () => gateFacts(await runPreReviewGate(slug, worktree, { configuration: bindings.configuration, runFn: runToExit, log, error })),
      reviewBaseline: () => localReviewBaseline(worktree, target.executionContext.baseBranch),
      head: () => headRevision(worktree),
    },
    ...reviewStartObservationBinding(bindings, log),
    actionHistory: bindings.actionHistory ?? unavailableActionHistory(),
    output: { emit: event => renderReviewLoopEvent(event, { log, error }), log, error, exit, onAgentLaunched: bindings.onAgentLaunched, onAutonomousStop: bindings.onAutonomousStop },
    lock: reviewControllerLock(key),
  };
}

function localReviewBaseline(worktree: string, base: string): string {
  try {
    const resolved = git(['-C', worktree, 'rev-parse', '--verify', base]);
    return resolved.status === 0 ? resolved.stdout.trim() || base : base;
  } catch {
    return base;
  }
}

function reviewLoopBindingsForRequest(bindings: ReviewLoopBindings) {
  const log = bindings.log ?? fmt.log.plain;
  const error = bindings.error ?? fmt.log.plainError;
  const exit = bindings.exit ?? process.exit;
  const missionStore = bindings.missionStore ?? null;
  const lifecycleService = bindings.lifecycleService ?? null;
  const readState = bindings.readReviewState ?? readReviewState;
  const writeState = bindings.writeReviewState ?? writeReviewState;
  const fetchComments = bindings.getComments ?? getComments;
  const tokenFor = bindings.readToken ?? readToken;
  const recordHumanNote = bindings.createEvent ?? createEvent;
  return { log, error, exit, missionStore, lifecycleService, readState, writeState, fetchComments, tokenFor, recordHumanNote };
}
function reviewLoopWorkspace(slug: string, target: ReviewLoopTarget, log: (_msg: string) => void) {
  const worktree = target.executionContext.missionWorktree;
  const branch = missionBranchName(slug, worktree);
  const missionPath = resolveEffectiveMissionPath(target.missionPath, findMissionDir(slug, worktree, { missionPath: target.missionPath }), log) || undefined;
  const artifactDir = resolveArtifactDir(worktree);
  const task = resolveTaskFile(slug, worktree);
  const key = `${path.resolve(worktree)}\u0000${slug}`;
  const verbose = Boolean(target.verbose);
  return { worktree, branch, missionPath, artifactDir, task, key, verbose };
}

export { preReviewRebaseFacts } from './review-gate-handling.js';
