import { createBootstrapGitBindings } from './git-admission.js';
import { recoverMissionCommand } from '../interfaces/cli/recover.js';
import { findTaskFile, getTaskStatus } from '../adapters/backlog/backlog.js';
import { cleanupMissionWorktree } from '../adapters/cli/commands/integrate-post.js';
import { findLandedSquashOnBaseBranch } from '../adapters/cli/commands/landed-squash.js';
import { landedMissionIntake } from '../adapters/cli/commands/recover-landed-intake.js';
import type { BoardProgressSink } from '../application/controller/board-command.js';
import { createDraftWorkflowAdapter } from '../adapters/cli/commands/draft.js';
import { DraftCommandUseCase } from '../application/draft-command-use-case.js';
import { createDraftCommand } from '../interfaces/cli/draft.js';
import { createIntegrateCommand } from '../interfaces/cli/integrate.js';
import { createCancelCommand } from '../interfaces/cli/cancel.js';
import { missionId } from '../domain/mission.js';
import { createReviewCommand } from '../interfaces/cli/review.js';
import rebase from '../adapters/cli/commands/rebase.js';
import { createRebaseCommand } from '../interfaces/cli/rebase.js';
import { type Command } from '../interfaces/cli/runtime.js';
import { createMissionTestsActionPolicy, type ProductionApplicationServices } from './application-services.js';
import { createStatusCardReader, statusMissionTitle } from './status-board.js';
import { missionWriteSlug } from '../adapters/filesystem/mission-paths.js';
import type { CliCommandContext } from './cli-service-scope.js';
import { attachWorkflowOperations } from './workflow-operations.js';
import { createReviewService } from './review-service.js';
import { createIntegrationService } from './integration-service.js';


export function createLifecycleCommands(context: CliCommandContext): Record<string, Command> {
  const { rootDir, configuration, scope } = context;
  const { withGraph, withMissionAndGraph } = scope;
  const withActiveService = createActiveService(context);
  const runReview = (args: string[], options: Record<string, unknown> = {}, borrowed?: ProductionApplicationServices) =>
    withMissionAndGraph(async (missionServicesFn, services) => {
      if (!services.mission) { throw new Error('mission services are unavailable'); }
      const service = await createReviewService({ ...context,
        readReviewCard: async slug => await (await createStatusCardReader(services, rootDir, configuration))
          ?.buildMissionCard(missionId(slug)) ?? null,
      }, { ...services, mission: services.mission }, missionServicesFn, options);
      return createReviewCommand(service)(args, options);
    }, { includePresentationCapabilities: false }, borrowed);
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
    integrate: (args, options) => withGraph(services => {
      const { mission } = services;
      if (!mission) { throw new Error('mission services are unavailable'); }
      return scope.withMissionFactories(missionServicesFn => {
        const service = createIntegrationService(mission, services.currentWork, configuration, rootDir,
          undefined, createMissionTestsActionPolicy(configuration, mission, services.operatorState), {
            missionServicesFn, inferSlug: missionWriteSlug,
            review: (args, options) => runReview(args, options, services),
            admitReview: (args, options) => context.commands().review(args, options),
          });
        return createIntegrateCommand(service)(args, { ...options, operatorInvocation: context.operatorInvocation === true });
      }, services);
    }, { includePresentationCapabilities: false }),
    cancel: (args, options) => withGraph(services => {
      const controller = services.presentationCapabilities?.commandController;
      if (!controller) { throw new Error('cancel requires BoardCommandController from presentation capabilities'); }
      const exit = options?.exitFn;
      const cancel = createCancelCommand(controller, undefined, typeof exit === 'function' ? code => exit(code) : undefined);
      return cancel(args, context.operatorInvocation ? 'operator' : 'automation');
    }),
    rebase: createRebaseCommand((args, options) => withMissionAndGraph((missionServicesFn, services) => rebase(args, {
      ...options, rootDir, configuration, missionServicesFn, currentWork: services.currentWork,
    }), { includePresentationCapabilities: false })),
    review: runReview
  };
}

function createActiveService(context: CliCommandContext): Command {
  const { rootDir, scope, active, configuration } = context;
  const withActiveService = async (args: string[], options: Record<string, unknown> = {}) => {
    const activeServices: { value: ProductionApplicationServices | null } = { value: null };
    let titleServices: ProductionApplicationServices | undefined;
    let renderProgress: BoardProgressSink | undefined;
    try {
      return await active(args, {
        ...options,
        operatorInvocation: context.operatorInvocation === true && options.operatorInvocation !== false,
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
