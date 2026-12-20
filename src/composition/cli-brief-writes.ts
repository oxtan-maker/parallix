import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { inheritedMissionWrite } from '../application/ports/mission-write-authorization.js';
import type { Command } from '../interfaces/cli/runtime.js';
import { createClassificationCommand, createGoalCommand, createCheckpointCommand } from '../interfaces/cli/mission-writes.js';
import { missionWriteSlug } from '../adapters/filesystem/mission-paths.js';
import { createMissionApplicationServices } from './mission-services.js';

/** Brief writes share one Mission-only composition across every CLI entrypoint. */
export function createBriefWriteCommands(rootDir: string, configuration: ParallixConfiguration, operatorInvocation = false): Record<string, Command> {
  const invoke = async (command: 'classification' | 'goal' | 'checkpoint', args: string[]) => {
    const mission = await createMissionApplicationServices(rootDir, { configuration });
    try {
      if (command === 'checkpoint') {
        // Opening the mission services binds the parent workflow's authority.
        // An agent's fresh CLI process can record evidence but cannot override a blocker.
        const directOperator = operatorInvocation && !inheritedMissionWrite();
        return await createCheckpointCommand(mission.checkpoints, missionWriteSlug, rootDir, directOperator)(args);
      }
      const create = command === 'classification' ? createClassificationCommand : createGoalCommand;
      return await create({ ...mission, resolveSlug: missionWriteSlug })(args);
    }
    finally { await mission.store.drain?.(); }
  };
  return {
    classification: args => invoke('classification', args),
    goal: args => invoke('goal', args),
    checkpoint: args => invoke('checkpoint', args),
  };
}
