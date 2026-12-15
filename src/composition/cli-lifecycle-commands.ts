import { createBootstrapGitBindings } from './git-admission.js';
import { bindAutomaticReviewEntry, bindReviewOperatorResume } from './review-operator-resume.js';
import { commandInvocation } from './command-invocation.js';
import { authorizeMissionWrite, hasMissionWriteAuthorization, inheritedMissionWrite } from '../application/ports/mission-write-authorization.js';
import { prepareHumanReviewPass } from '../application/verification-policy/human-review-pass.js';
import { createReviewClassification } from './review-classification.js';

import type { ParallixConfiguration } from '../application/ports/configuration.js';

import * as fmt from '../application/presentation/cli-format.js';

import { recoverMissionCommand } from '../interfaces/cli/recover.js';

import { findTaskFile, getTaskStatus } from '../adapters/backlog/backlog.js';
import { cleanupMissionWorktree } from '../adapters/cli/commands/integrate-post.js';
import { findLandedSquashOnBaseBranch } from '../adapters/cli/commands/landed-squash.js';
import { landedMissionIntake } from '../adapters/cli/commands/recover-landed-intake.js';
import type { BoardProgressSink } from '../application/controller/board-command.js';

import { createDraftWorkflowAdapter } from '../adapters/cli/commands/draft.js';
import { performReviewPreparation } from "../adapters/cli/commands/review-preparation.js";
import integrate from '../adapters/cli/commands/integrate.js';
import { DraftCommandUseCase } from '../application/draft-command-use-case.js';
import { IntegrateCommandUseCase } from '../application/integrate-command-use-case.js';
import { ReviewCommandUseCase } from '../application/review-command-use-case.js';

import { createDraftCommand } from '../interfaces/cli/draft.js';
import type { PerformReviewPreparationOptions, ReviewPreparationMissionServicesPort } from "../application/ports/review-preparation-workflow.js";
import { createIntegrateCommand } from '../interfaces/cli/integrate.js';

import { createCancelCommand } from '../interfaces/cli/cancel.js';

import { missionId, type Mission } from '../domain/mission.js';
import { resolveConfiguredCredentialRedactor } from '../application/recovery-evidence.js';
import { stripTerminalControl } from '../application/run-history.js';
import { currentReviewIntervention } from '../domain/review.js';
import { createReviewCommand } from '../interfaces/cli/review.js';

import { postComment } from '../adapters/review/review-adapter.js';
import { readToken } from '../adapters/forgejo/forgejo.js';
import { PARALLIX_FORGEJO_USER } from '../adapters/review/setup-review-repository.js';
import { integrationRepairPrComment, latestIntegrationRepair } from '../application/integration-repair-review.js';

import rebase from '../adapters/cli/commands/rebase.js';
import { createRebaseCommand } from '../interfaces/cli/rebase.js';

import { createReviewWorkflowAdapter } from '../adapters/review/review-commands.js';

import { type Command } from '../interfaces/cli/runtime.js';
import { createProductionApplicationServices, type MissionApplicationServices } from './application-services.js';
import { createStatusCardReader, statusMissionTitle } from './status-board.js';
import { createReviewLivenessReader } from './review-liveness.js';
import { bindReviewEntryAvailability } from './review-entry-availability.js';
import { resolveWorktree } from '../adapters/git/worktree.js';
import { bindReviewPersistence, createPersistentReviewLoopPorts, restoreReviewLaunchRoutes } from './review-persistence.js';
import { SqliteSessionMarkerAdapter } from '../adapters/sqlite/session-marker-adapter.js';
import { SqliteWorkflowOperationStore } from '../adapters/sqlite/workflow-operation-store.js';
import type { ReviewLoopObservers } from '../adapters/review/review-workflow-adapter.js';
import type { StartReviewRound } from '../application/ports/review-round.js';
import { inferSlug } from '../adapters/filesystem/mission-paths.js';
import type { CliCommandContext } from './cli-service-scope.js';
import { createTestsActionPolicyFactory } from './review-start-observation.js';
import { attachWorkflowOperations } from './workflow-operations.js';

export function createLifecycleCommands(context: CliCommandContext): Record<string, Command> {
  const { rootDir, configuration, scope } = context;
  const { withGraph, withMissionAndGraph } = scope;
  const withActiveService = createActiveService(context);
  const runReview = (args: string[], options: Record<string, unknown> = {}, borrowed?: Awaited<ReturnType<typeof createProductionApplicationServices>>): Promise<unknown> => withMissionAndGraph(async (missionServicesFn, services) => {
      if (!services.mission) { throw new Error('mission services are unavailable'); }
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
      const adapter = createReviewWorkflowAdapter({
        ...options,
        operatorInvocation,
        prepareHumanApproval: operatorInvocation && !inheritedMissionWrite()
          ? slug => prepareOperatorApproval(mission, slug, () => runReview([slug], { operatorInvocation: false }, services))
          : undefined,
        configuration,
        rootDir,
        operatorResume: bindReviewOperatorResume(mission.store, context.operatorReview ?? false, { ...options, countReviewActions },
          reviewLiveness, ownedOperation?.reviewOperatorResume, readEntryBlock),
        checkAutomaticEntry: ownedOperation?.command === 'review:submit' && !operatorInvocation
          ? bindAutomaticReviewEntry(mission.store, reviewLiveness, readEntryBlock, countReviewActions) : undefined,
        // SC4: refuse to review a mission whose payload already landed.
        payloadLandedFn: (s: string) => findLandedSquashOnBaseBranch(rootDir, s) !== null,
        missionServicesFn,
        requireReviewAggregate: true,
        readReviewStateFn: persistence.readReviewState,
        readReviewCard: async slug => await (await createStatusCardReader(services, rootDir, configuration))
          ?.buildMissionCard(missionId(slug)) ?? null,
        writeReviewStateFn: persistence.writeReviewState,
        resetReviewStateFn: persistence.resetReviewState,
        createEventFn: persistence.createEvent,
        readAllEventsFn: persistence.readAllEvents,
        // `px review --submit-review request-changes` records a reviewer
        // decision, so it needs the same authority the loop paths use.
        missionStore: mission.store,
        lifecycleService: mission.lifecycle,
        // The composition root binds the review-loop mechanisms; the
        // application review loop decides how they are sequenced.
        reviewLoopMechanisms: async (request: StartReviewRound, observers: ReviewLoopObservers) => createPersistentReviewLoopPorts(request.slug, {
          ...request,
        }, {
          ...observers,
          ...await restoreReviewLaunchRoutes(request, mission),
          configuration,
          integrationClaimHeld: options.integrationOwnsReview === true,
          classification: createReviewClassification(request.slug, request.executionContext.missionWorktree, configuration.decision, configuration),
          performReviewPreparationFn: performReviewPreparationWithMissionServices(missionServicesFn, configuration),
        }, { mission, operatorState: services.operatorState, sessionMarker: reviewerSessionPort }),
      });
      return createReviewCommand(new ReviewCommandUseCase(adapter, services.currentWork))(args, options);
    }, { includePresentationCapabilities: false }, borrowed);
  const runIntegrated = createIntegrationRunner(context, runReview);
  return {
    active: withActiveService,
    recover: (args) => withGraph(services => {
      if (!services.mission) { throw new Error('mission services are unavailable'); }
      return recoverMissionCommand(args, {
        taskStatus: (slug) => {
          const task = findTaskFile(slug, rootDir);
          return task ? getTaskStatus(task) : null;
        },
        // Authoritative payload containment: `px integrate` lands with
        // `git merge --squash`, so a landed mission branch tip is *not*
        // reachable from `main`. Detect the squash commit by subject in the
        // primary branch log instead of branch ancestry (TASK-2492). A branch
        // with no committed payload produces no squash commit, so it is never
        // misreported as landed and never deleted (F2). See landed-squash.findLandedSquashOnBaseBranch.
        alreadyMerged: async (slug) => findLandedSquashOnBaseBranch(rootDir, slug) !== null,
        // Absent-aggregate recovery only: local Git evidence that the payload
        // was squash-landed on the mission's recorded base branch (TASK-2516).
        landedIntake: async (slug) => landedMissionIntake(slug, rootDir),
        cleanup: (slug) => cleanupMissionWorktree(slug, { rootDir, configuration }),
        store: services.mission.store,
      });
    }),
    draft: (args, options) => withMissionAndGraph((missionServicesFn, services) => {
      // Create adapter with missionServicesFn injected via withMissionFactories.
      // The invocation's error and exit callbacks must reach the adapter too:
      // the executor retains a published refusal through its RunOptions.error
      // capture, and the bounded exit keeps settlement alive instead of
      // process.exit killing the worker before it can settle (PX-0109).
      const invocation = options as { errorFn?: (_msg: string) => void; exitFn?: (_code?: number) => void };
      const adapter = createDraftWorkflowAdapter({ missionServicesFn, configuration,
        ensureStandaloneMissionBaselineFn: createBootstrapGitBindings(configuration).ensureStandaloneMissionBaseline,
        errorFn: invocation.errorFn, exitFn: invocation.exitFn });
      const useCase = new DraftCommandUseCase(adapter, services.currentWork);
      const cmd = createDraftCommand(useCase);
      return cmd(args, { ...options, missionServicesFn });
    }),
    integrate: (args, options) => withGraph(services =>
      createIntegrateCommand(new IntegrateCommandUseCase({
        execute: (innerArgs, innerOptions) => runIntegrated(innerArgs, innerOptions ?? {}, services),
      }, services.currentWork, () => inferSlug(undefined)))(args, options), { includePresentationCapabilities: false }),
    cancel: (args) => withGraph(services => {
      const controller = services.presentationCapabilities?.commandController;
      if (!controller) { throw new Error('cancel requires BoardCommandController from presentation capabilities'); }
      return createCancelCommand(controller)(args, context.operatorInvocation ? 'operator' : 'automation');
    }),
    rebase: createRebaseCommand((args, options) => withMissionAndGraph((missionServicesFn, services) => rebase(args, {
      ...options, rootDir, configuration, missionServicesFn, currentWork: services.currentWork,
    }), { includePresentationCapabilities: false })),
    review: runReview
  };
}

async function prepareOperatorApproval(mission: MissionApplicationServices, slug: string, continueReview: () => Promise<unknown>) {
  await authorizeMissionWrite(slug);
  const history = mission.operationalHistory;
  if (!history) { throw new Error(`Human approval for ${slug} requires available verification history.`); }
  const record = await prepareHumanReviewPass(mission.store, slug, pass => history.recordHumanReviewPass(pass));
  return async (revision: string, comment: string) => {
    await record(revision, comment);
    const loaded = await mission.store.load(missionId(slug));
    const intervention = loaded.kind === 'found' ? currentReviewIntervention(loaded.mission.review) : null;
    if (intervention) {
      fmt.log.info(`Human approval recorded for ${slug}. Review is stopped: ${intervention.reason}. Run px review ${slug} if verification still needs work.`);
      return;
    }
    await continueReview();
  };
}

function createActiveService(context: CliCommandContext): Command {
  const { rootDir, scope, active, configuration } = context;
  const withActiveService = async (args: string[], options: Record<string, unknown> = {}) => {
    const activeServices: { value: Awaited<ReturnType<typeof createProductionApplicationServices>> | null } = { value: null };
    let titleServices: Awaited<ReturnType<typeof createProductionApplicationServices>> | undefined;
    let renderProgress: BoardProgressSink | undefined;
    try {
      return await active(args, {
        ...options,
        operatorInvocation: true,
        // SC4: refuse to activate a mission whose payload already landed.
        payloadLandedFn: (s: string) => findLandedSquashOnBaseBranch(rootDir, s) !== null,
        // The headline names the Mission exactly as `px status` does.
        missionTitleFn: async (s: string) => {
          titleServices ??= await scope.openServices(rootDir, event => renderProgress?.(event));
          return statusMissionTitle(titleServices, s, rootDir);
        },
        controllerFactory: async (requestedRoot: string, progress: BoardProgressSink) => {
          renderProgress = progress;
          if (titleServices && requestedRoot === rootDir) {
            activeServices.value = await attachWorkflowOperations(rootDir, configuration, titleServices, false, progress);
            titleServices = undefined;
          } else {
            activeServices.value = await scope.openWorkflowServices(requestedRoot, progress);
          }
          const controller = activeServices.value.presentationCapabilities?.commandController;
          if (!controller) { throw new Error('active command requires BoardCommandController from presentation capabilities'); }
          return controller;
        },
      });
    } finally {
      try { await activeServices.value?.operatorState.close(); }
      finally { await titleServices?.operatorState.close(); }
    }
  };
  return withActiveService;
}

/** Review continues on the existing integration claim and carries no operator authority. */
export async function continueIntegrationVerification(slug: string, review: Command, nestedWork?: unknown): Promise<void> {
  const status = await commandInvocation(exit => review([slug], {
    operatorInvocation: false, integrationOwnsReview: true, nestedWork, exit,
  }));
  if (status !== 0) { throw new Error(`Review verification for ${slug} exited with status ${status}.`); }
}

function createIntegrationRunner(context: CliCommandContext, runReview: (args: string[], options: Record<string, unknown>, borrowed?: Awaited<ReturnType<typeof createProductionApplicationServices>>) => Promise<unknown>) {
  const { rootDir, configuration, scope } = context;
  const { withMissionFactories } = scope;
  const runIntegrated = (innerArgs: string[], innerOptions: Record<string, unknown>, services: Awaited<ReturnType<typeof createProductionApplicationServices>>) =>
    withMissionFactories((missionServicesFn) => integrate(innerArgs, {
      ...innerOptions,
      // The composition root owns the runtime configuration identity, and the
      // integrate adapter resolves its mission execution context from it
      // (PRIMARY_WORKTREE, worktree pattern, storage). The CLI runtime only
      // carries command/exit fields, so this is where that identity is handed
      // over — the same way resolveConflict and draft receive it (TASK-2777).
      configuration,
      operatorInvocation: context.operatorInvocation === true,
      verificationActionPolicy: services.mission && services.operatorState.db && services.operatorState.repositories
        ? createTestsActionPolicyFactory(configuration, {
          db: services.operatorState.db, store: services.mission.store,
          history: services.mission.operationalHistory,
          lifecycle: services.operatorState.repositories.boardLaneEvents,
          repositoryId: services.mission.repositoryId,
        }) : undefined,
      // In-process CLI and board workflows must return through their owners:
      // process.exit skips current-work cleanup and caller verification.
      exitFn: typeof innerOptions.exitFn === 'function' ? innerOptions.exitFn as (_code: number, _reason?: string | null) => void : ((code: number, reason?: string | null) => {
        if (code !== 0) { throw new Error(reason ?? `Integration exited with status ${code}`); }
      }),
      missionServicesFn,
      // The delegated Review publishes its provider refusal on the invocation
      // error channel; carrying the owned capture keeps that refusal attributable
      // through the parent integration failure instead of the default formatter
      // (PX-0109, F104).
      continueVerification: slug => continueIntegrationVerification(slug,
        (args, options = {}) => runReview(args, { ...options, errorFn: innerOptions.errorFn }, services), innerOptions.nestedWork),
      reReviewFn: (slug: string) => reReviewRepairedRevision(slug, services, innerOptions.nestedWork,
        innerOptions.errorFn as ((message: string) => void) | undefined),
    }), services);
  const reReviewRepairedRevision = async (slug: string, services: Awaited<ReturnType<typeof createProductionApplicationServices>>,
    nestedWork?: unknown, forwardError?: (message: string) => void) => {
    if (!services.mission) { throw new Error('mission services are unavailable'); }
    const before = await services.mission.store.load(missionId(slug));
    const roundBefore = before.kind === 'found' ? before.mission.review?.rounds.at(-1) : null;
    const owned = hasMissionWriteAuthorization();
    // The nested Review publishes provider and bootstrap refusals on the
    // invocation error channel, so carry the owned capture; the outcome keeps
    // the refusal too, so the parent blocked frame cannot win with a
    // causeless "not approved" (PX-0109 F115).
    const refusals: string[] = [];
    const status = await commandInvocation(exit => {
      const options = { integrationOwnsReview: owned, nestedWork, exit,
        errorFn: (message: string) => { refusals.push(message); forwardError?.(message); } };
      // Reuse the owner's graph only inside an admitted integration. Internal
      // callers without authority must enter through the public review wrapper.
      return owned ? runReview([slug], options, services)
        : context.commands().review([slug], options);
    });
    if (status !== 0) {
      // The refusal reaches durable activity through the abort reason, so
      // normalise and redact it before throwing, matching the nested executor
      // outcome scrub (PX-0109 F117).
      const redactor = resolveConfiguredCredentialRedactor(configuration.runtime.credentialRedactor);
      const retained = refusals.map(stripTerminalControl).map(text => (redactor ? redactor(text) : text))
        .map(text => text.trim()).filter(text => text.length > 0);
      throw new Error(retained.join('; ') || `Review verification for ${slug} exited with status ${status}.`);
    }
    const after = await services.mission.store.load(missionId(slug));
    if (after.kind !== 'found' || !['review', 'integration'].includes(after.mission.status) || !after.mission.review) { return false; }
    const rounds = after.mission.review.rounds;
    const current = rounds[rounds.length - 1];
    const approved = current.decision?.kind === 'approved' && !current.decision.revocation
      && (!roundBefore?.decision || current.number > roundBefore.number);
    if (approved) { announceIntegrationRepair(slug, after.mission); }
    return approved;
  };
  const announceIntegrationRepair = (slug: string, mission: Mission) => {
    const facts = latestIntegrationRepair(mission);
    const token = facts ? readToken(PARALLIX_FORGEJO_USER, rootDir) : null;
    if (!facts || !token) { return; }
    const posted = postComment(`mission/${slug}`, token, integrationRepairPrComment(facts), { rootDir, forgejoUser: PARALLIX_FORGEJO_USER });
    if (posted && !posted.ok) { fmt.log.warn(`Could not post the integration repair summary on ${slug}'s pull request: ${posted.error ?? 'unknown error'}`); }
  };
  return runIntegrated;
}
function performReviewPreparationWithMissionServices(missionServicesFn: ReviewPreparationMissionServicesPort, configuration: ParallixConfiguration) {
  // Reuse the adapter's one port-graph construction instead of rebuilding it here:
  // it binds configuration, Mission services and the invocation's resolved checkout
  // together, so agent-launch recording cannot lose the checkout (ADR 0051).
  return (slug: string, options: PerformReviewPreparationOptions) => performReviewPreparation(slug, {
    ...options, configuration, missionServicesFn,
  });
}
