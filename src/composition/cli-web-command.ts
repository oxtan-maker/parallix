import { AgentBlockService } from '../application/services/agent-block-service.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { ResolvedMissionRepository } from './mission-terminal-capability.js';
import { workflowObservationCapabilities } from './workflow-observation.js';

export function createWebCommand(rootDir: string, configuration: ParallixConfiguration, packageDir: string) {
  return async (args: string[]) => {
    const observation = workflowObservationCapabilities(rootDir, configuration, undefined, () => repository);
    let repository: ResolvedMissionRepository;
    try {
      // Bootstrap the observer while web and command services load. The first
      // projection still waits for the host to finish migrations.
      observation.warmBoard();
      const [{ runWebCommand }, { loadWebAssets, resolveWebAssetRoot }, { databaseChangeSignal },
        { resolveDatabasePath }, { resolveMissionRepository }] = await Promise.all([
        import('../interfaces/cli/web.js'), import('../adapters/web/asset-store.js'),
        import('../adapters/sqlite/database-change-signal.js'), import('../adapters/sqlite/database-path-resolver.js'),
        import('./mission-terminal-capability.js'),
      ]);
      repository = resolveMissionRepository(rootDir);
      return await runWebCommand(args, {
        // Packaged browser assets are loaded per invocation so a missing or
        // stale build/web fails the `web` command, not unrelated commands.
        assets: loadWebAssets(resolveWebAssetRoot(packageDir)),
        boardRead: {
          buildProjection: observation.board,
          changeSignal: databaseChangeSignal(resolveDatabasePath({ configuration })),
        },
        createBoardSource: async (progress, prepareProjection) => {
          const [{ createProductionApplicationServices }, { attachWorkflowOperations }] = await Promise.all([
            import('./application-services.js'), import('./workflow-operations.js'),
          ]);
          const graph = await createProductionApplicationServices(rootDir, progress, {
            configuration,
            missionRepository: repository,
            onOperatorStateReady: prepareProjection,
          });
          const services = await attachWorkflowOperations(rootDir, configuration, graph, true, progress, observation.reviewAdmission)
            .catch(async error => { await graph.operatorState.close(); throw error; });
          const capabilities = services.presentationCapabilities;
          if (!capabilities?.boardProjection) {
            await services.operatorState.close();
            throw new Error('board projection is unavailable for px web');
          }
          const blocklist = services.operatorState.repositories?.agentBlocklist;
          const blocks = blocklist === undefined ? undefined : new AgentBlockService(blocklist);
          return {
            // The same guarded BoardCommandController instance the TUI dispatches
            // through (built by composition from the production execute ports,
            // Mission services, current-work port, and Mission store). The web
            // endpoint adds a route, never a second dispatch path; the controller's
            // progress sink is this host's SSE sink.
            commandDispatcher: capabilities.commandController,
            clearAgentRuntimeBlock: blocks && (async (family, route) => { await blocks.unblock(family, route); }),
            missionTerminal: observation.terminal,
            providerExecution: observation.providerExecution,
            close: () => services.operatorState.close(),
          };
        },
      });
    } finally { await observation.close(); }
  };
}
