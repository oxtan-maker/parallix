import { submitReviewDecision } from '../interfaces/cli/review-verbs.js';
import { reviewVerbPorts } from './cli-review-verbs.js';
import { bindAutomaticReviewEntry, bindReviewOperatorResume } from './review-operator-resume.js';
import { prepareHumanReviewPass } from '../application/verification-policy/human-review-pass.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { findLandedSquashOnBaseBranch } from '../adapters/cli/commands/landed-squash.js';
import { performReviewPreparation } from "../adapters/cli/commands/review-preparation.js";
import { ReviewCommandUseCase } from '../application/review-command-use-case.js';
import type { PerformReviewPreparationOptions, ReviewPreparationMissionServicesPort } from "../application/ports/review-preparation-workflow.js";
import { missionId } from '../domain/mission.js';
import { createReviewWorkflowAdapter } from '../adapters/review/review-commands.js';
import { createReviewLivenessReader } from './review-liveness.js';
import { bindReviewEntryAvailability } from './review-entry-availability.js';
import { resolveWorktree } from '../adapters/git/worktree.js';
import { bindReviewPersistence, createPersistentReviewLoopPorts, restoreReviewLaunchRoutes } from './review-persistence.js';
import { SqliteSessionMarkerAdapter } from '../adapters/sqlite/session-marker-adapter.js';
import { SqliteWorkflowOperationStore } from '../adapters/sqlite/workflow-operation-store.js';
import type { ReviewLoopObservers } from '../adapters/review/review-workflow-adapter.js';
import type { StartReviewRound } from '../application/ports/review-round.js';
import type { ReviewPersistenceAuthorities } from './review-persistence.js';
import type { ReviewPreparationMissionServices } from '../application/ports/review-preparation-workflow.js';
import type { ExecutionActivityPort } from '../application/recording/execution-activity-recorder.js';
import type { AgentFamily, AgentRoute } from '../domain/agents.js';
import type { ProductionCompositionOverrides } from './production-capabilities.js';
import type { ReviewInput } from '../application/ports/workflow-operation.js';
import { workflowStopRefusal } from '../domain/workflow-command-policy.js';

type ReviewServices = ReviewPersistenceAuthorities & {
  readonly mission: ReviewPersistenceAuthorities['mission'] & ReviewPreparationMissionServices;
  readonly currentWork: ExecutionActivityPort;
};
type ReviewHost = Pick<ProductionCompositionOverrides, 'resolveMissionContext' | 'reviewPreparationReviewLoop'> & {
  readonly rootDir: string;
  readonly configuration: ParallixConfiguration;
  readonly operatorInvocation?: boolean;
  readonly operatorReview?: boolean;
  readonly readReviewCard?: NonNullable<Parameters<typeof createReviewWorkflowAdapter>[0]>['readReviewCard'];
  readonly reportBlocker?: (_reason: string) => void;
  readonly exit?: (_status: number) => never;
  readonly errorFn?: (_message: string) => void;
  readonly preferredReviewerRoute?: AgentRoute;
};

/** All entry points, including a continuation under Integration, share these authorities. */
export async function createReviewService(context: ReviewHost, services: ReviewServices,
  missionServicesFn: ReviewPreparationMissionServicesPort, options: Record<string, unknown>) {
  const { rootDir, configuration } = context;
  const mission = services.mission;
  const reviewerSessionPort = services.operatorState.db
    ? new SqliteSessionMarkerAdapter(services.operatorState.db, mission.repositoryId)
    : null;
  const persistence = bindReviewPersistence(
    mission.store,
    mission.lifecycle,
    reviewerSessionPort,
  );
  const reviewLiveness = createReviewLivenessReader(services, rootDir, configuration);
  const ownedOperation = configuration.runtime.workflowOperation && services.operatorState.db
    ? await new SqliteWorkflowOperationStore(services.operatorState.db, mission.repositoryId).get(configuration.runtime.workflowOperation) : null;
  const operatorInvocation = context.operatorInvocation === true && options.operatorInvocation !== false;
  const readEntryBlock = bindReviewEntryAvailability(slug => resolveWorktree(slug, { cwd: rootDir }), { configuration });
  const history = mission.operationalHistory;
  const countReviewActions = history ? (slug: string) => history.countReviewActions(slug, mission.repositoryId) : undefined;
  const decision = reviewVerbPorts({ rootDir, configuration, mission, operatorInvocation,
    prepareHumanApproval: (slug, actor) => prepareOperatorApproval(mission, slug, actor),
  });
  const adapter = createReviewWorkflowAdapter({
    ...options,
    operatorInvocation,
    reviewDecision: input => submitReviewDecision(decision, input),
    configuration,
    rootDir,
    operatorResume: bindReviewOperatorResume(mission.store, context.operatorReview ?? false, options,
      reviewLiveness, ownedOperation?.reviewOperatorResume, readEntryBlock),
    checkAutomaticEntry: ownedOperation?.command === 'review:submit' && !operatorInvocation
      ? bindAutomaticReviewEntry(mission.store, reviewLiveness, readEntryBlock, countReviewActions) : undefined,
    // SC4: refuse to review a mission whose payload already landed.
    payloadLandedFn: (s: string) => findLandedSquashOnBaseBranch(rootDir, s) !== null,
    missionServicesFn,
    requireReviewAggregate: true,
    readReviewStateFn: persistence.readReviewState,
    readReviewCard: context.readReviewCard,
    resolveExecutionContextFn: context.resolveMissionContext
      ? (slug, root) => context.resolveMissionContext!(slug, root, configuration) : undefined,
    reviewLoop: context.reviewPreparationReviewLoop,
    writeReviewStateFn: persistence.writeReviewState,
    resetReviewStateFn: persistence.resetReviewState,
    createEventFn: persistence.createEvent,
    readAllEventsFn: persistence.readAllEvents,
    missionStore: mission.store,
    lifecycleService: mission.lifecycle,
    // The composition root binds the review-loop mechanisms; the
    // application review loop decides how they are sequenced.
    reviewLoopMechanisms: async (request: StartReviewRound, observers: ReviewLoopObservers) => createPersistentReviewLoopPorts(request.slug, {
      ...request,
    }, {
      ...observers, preferredReviewerRoute: context.preferredReviewerRoute,
      onAutonomousStop: async reason => {
        context.reportBlocker?.(reason);
        await observers.onAutonomousStop?.(reason);
      },
      ...await restoreReviewLaunchRoutes(request, mission),
      configuration,
      integrationClaimHeld: options.integrationOwnsReview === true,
      performReviewPreparationFn: performReviewPreparationWithMissionServices(missionServicesFn, configuration),
    }, { mission, operatorState: services.operatorState, sessionMarker: reviewerSessionPort }),
  });
  return new ReviewCommandUseCase(adapter, services.currentWork);
}

export function reviewWorkflow(host: ReviewHost, services: ReviewServices, input?: ReviewInput) {
  return {
    async executeForSlug(slug: string, selected?: AgentFamily | AgentRoute) {
      // Only explicit operator entry can acknowledge a stop.
      if (!host.operatorReview) {
        const loaded = await services.mission.store.load(missionId(slug));
        const refusal = loaded.kind === 'found' && workflowStopRefusal('review:submit', loaded.mission, false);
        if (refusal) { throw new Error(refusal.message); }
      }
      const preferredReviewerRoute = typeof selected === 'object' ? selected : undefined;
      const reviewer = typeof selected === 'object' ? selected.agent : selected;
      const reviewInput: ReviewInput = {
        mode: 'enter', reset: false, verbose: false, noGate: false, ...input, ...(reviewer ? { reviewer } : {}),
      };
      const args = [slug];
      if (reviewInput.mode === 'submit') { args.push('--submit'); }
      if (reviewInput.actorName) { args.push('--actor', reviewInput.actorName); }
      let blocker: string | undefined;
      const options = { reviewInput, errorFn: host.errorFn,
        exit: host.exit ?? ((code: number): never => { throw new Error(blocker ?? `review workflow stopped (exit ${code})`); }) };
      const service = await createReviewService({ ...host, preferredReviewerRoute,
        reportBlocker: reason => { blocker = reason; },
      }, services, async () => services.mission, options);
      await service.execute(args, options);
    },
  };
}

async function prepareOperatorApproval(mission: ReviewServices['mission'], slug: string, actor: string) {
  const history = mission.operationalHistory;
  if (!history) { throw new Error(`Human approval for ${slug} requires available verification history.`); }
  return prepareHumanReviewPass(mission.store, slug, pass => history.recordHumanReviewPass(pass), actor);
}

function performReviewPreparationWithMissionServices(missionServicesFn: ReviewPreparationMissionServicesPort, configuration: ParallixConfiguration) {
  // Reuse the adapter's one port-graph construction instead of rebuilding it here:
  // it binds configuration, Mission services and the invocation's resolved checkout
  // together, so agent-launch recording cannot lose the checkout (ADR 0051).
  return (slug: string, options: PerformReviewPreparationOptions) => performReviewPreparation(slug, {
    ...options, configuration, missionServicesFn,
  });
}
