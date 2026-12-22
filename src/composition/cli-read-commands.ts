import { attachWorkflowOperations } from './workflow-operations.js';

import { type Command } from '../interfaces/cli/runtime.js';

import type { CliCommandContext } from './cli-service-scope.js';

export function createReadCommands(context: CliCommandContext): Record<string, Command> {
  const { rootDir, configuration, packageDir, scope } = context;
  const { openServices, withGraph } = scope;
  const history = async (name: 'createHistoryCommand' | 'createAttachCommand', args: string[]) => {
    const [{ createRunHistoryPort }, commands] = await Promise.all([
      import('../adapters/cli/commands/run-history.js'), import('../interfaces/cli/run-history.js'),
    ]);
    return commands[name](createRunHistoryPort({ configuration }))(args);
  };
  return {
    history: args => history('createHistoryCommand', args),
    attach: args => history('createAttachCommand', args),
    stats: (args, options) => withGraph(async services => {
      if (args[0] === 'backfill') {
        const { statsBackfill } = await import('../adapters/cli/commands/stats-backfill.js');
        return statsBackfill(args.slice(1), { ...options, rootDir, service: services.statsBackfill });
      }
      const { createStatisticsCommand } = await import('./stats.js');
      if (!services.mission) { throw new Error('mission services are unavailable'); }
      return createStatisticsCommand({
        ...options, rootDir, missionStore: services.mission.store,
        laneEventRepo: services.operatorState.repositories?.boardLaneEvents,
        usageRepo: services.operatorState.repositories?.usage,
        historyRepo: services.operatorState.repositories?.operationalHistory,
        repositoryId: services.mission.repositoryId,
      })(args, options);
    }),
    status: (args, options) => withGraph(async services => {
      const [{ createStatusReadBoard }, { StatusCommandUseCase }, { createStatusCommand }, {
        createStatusGitAdapter, createStatusPrAdapter,
      }] = await Promise.all([
        import('./status-board.js'), import('../application/status-command-use-case.js'),
        import('../interfaces/cli/status.js'), import('../adapters/cli/commands/status-adapter.js'),
      ]);
      const board = await createStatusReadBoard(services, rootDir, configuration);
      const gitPort = createStatusGitAdapter();
      const prPort = createStatusPrAdapter({ rootDir });
      const useCase = new StatusCommandUseCase(board, gitPort, prPort);
      const cmd = createStatusCommand(useCase);
      return cmd(args, options);
    }, { includePresentationCapabilities: false, activityRevision: null }),
    web: async args => {
      const { createWebCommand } = await import('./cli-web-command.js');
      return createWebCommand(rootDir, configuration, packageDir)(args);
    },
    ui: async (args: string[]) => {
      const { runUiCommand } = await import('../interfaces/tui/ui-command.js');
      const services = await attachWorkflowOperations(rootDir, configuration, await openServices(rootDir), true);
      const capabilities = services.presentationCapabilities?.tui;
      if (!capabilities) { throw new Error('operator-state capabilities are unavailable'); }
      return runUiCommand(capabilities, args);
    }
  };
}
