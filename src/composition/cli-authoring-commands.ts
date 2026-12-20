import { createReviewDecisionRevocationUseCase, createResolveCli } from './cli-review-verbs.js';
import { createBriefWriteCommands } from './cli-brief-writes.js';
import { inheritedMissionWrite } from '../application/ports/mission-write-authorization.js';

import { validateDeclaredGates } from "../adapters/cli/commands/review-preparation.js";

import { createRevokeReviewCommand } from '../interfaces/cli/revoke-review.js';
import { createRiskExceptionCommand, createSplitCommand } from '../interfaces/cli/mission-wave-command.js';

import {
  createAssignCommand,
  createGateCommand,
  createCriterionCommand,
  createMissionCommand,
  createDependsCommand,
  createNelCommand,
  createReproCommand,
  createScopeCommand,
  type MissionWriteServices,
} from '../interfaces/cli/mission-writes.js';

import { type Command } from '../interfaces/cli/runtime.js';

import { missionWriteSlug } from '../adapters/filesystem/mission-paths.js';
import type { CliCommandContext } from './cli-service-scope.js';
import { createDefectProvenanceCommand } from '../interfaces/cli/defect-provenance-write.js';
import { readDefectProvenanceBackfillEntries } from '../adapters/cli/commands/defect-provenance-input.js';

export function createAuthoringCommands(context: CliCommandContext): Record<string, Command> {
  const { rootDir, scope } = context;
  const { withGraph } = scope;
  const revokeReview: Command = (args) => withGraph(services => {
    if (!services.mission) { throw new Error('mission services are unavailable'); }
    return createRevokeReviewCommand(
      createReviewDecisionRevocationUseCase(rootDir, services.mission.store, services.mission.lifecycle, context.configuration),
      missionWriteSlug,
    )(args);
  });
  return {
    ...createBriefWriteCommands(rootDir, context.configuration),
    resolve: createResolveCli(rootDir, context.configuration),
    repro: (args) => withGraph(services => createReproCommand(missionWrites(services))(args)),
    provenance: (args) => withGraph(services => {
      const mission = missionWrites(services);
      return createDefectProvenanceCommand({ ...mission,
        defectProvenanceBackfill: services.mission!.defectProvenanceBackfill,
        readBackfillEntries: readDefectProvenanceBackfillEntries })(args);
    }),
    scope: (args) => withGraph(services => createScopeCommand(missionWrites(services))(args)),
    gate: (args) => withGraph(services => createGateCommand(missionWrites(services), (command) => {
      const result = validateDeclaredGates([command], rootDir, { checkFiles: false });
      return result.ok ? null : result.error;
    })(args)),
    criterion: (args) => withGraph(services => createCriterionCommand(missionWrites(services))(args)),
    mission: (args) => withGraph(services => createMissionCommand(missionWrites(services), (command) => {
      const result = validateDeclaredGates([command], rootDir, { checkFiles: false });
      return result.ok ? null : result.error;
    })(args)),
    split: (args) => withGraph(services => createSplitCommand(missionWrites(services), (command) => {
      const result = validateDeclaredGates([command], rootDir, { checkFiles: false });
      return result.ok ? null : result.error;
    })(args)),
    'risk-exception': (args) => withGraph(services => {
      // A child px is a fresh CLI invocation but still inherits the drafting agent's authority.
      const directOperator = context.operatorInvocation === true && !inheritedMissionWrite();
      return createRiskExceptionCommand(missionWrites(services), directOperator)(args);
    }),
    depends: (args) => withGraph(services => createDependsCommand(missionWrites(services))(args)),
    nel: (args) => withGraph(services => createNelCommand(missionWrites(services))(args)),
    assign: (args) => withGraph(services => createAssignCommand(missionWrites(services), false)(args)),
    'revoke-review': revokeReview,
    revoke: revokeReview,
    unassign: (args) => withGraph(services => createAssignCommand(missionWrites(services), true)(args))
  };
}
function missionWrites(services: { mission?: Omit<MissionWriteServices, 'resolveSlug'> | null }): MissionWriteServices {
  if (!services.mission) { throw new Error('mission services are unavailable'); }
  // Composition owns the adapter dependency; the interface module stays clean.
  return { ...services.mission, resolveSlug: missionWriteSlug };
}
