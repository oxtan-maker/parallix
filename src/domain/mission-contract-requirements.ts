import { failureReason } from './failure-reason.js';
import { MissionRuleViolation, type MissionLabel, type OpenMission } from './mission.js';
import type { MissionCommand } from './mission-workflow.js';

/**
 * A mission cannot start work on a contract nobody finished writing.
 *
 * Draft settles the goal, the reason it exists, what it covers and what
 * verifies it, and every later stage is judged against those: execution records
 * evidence for them, review reads them, review preparation runs exactly the declared
 * gates. Leaving completeness to the drafting agent's own reading of its prompt
 * is how a mission reaches execution with a placeholder goal and nothing to
 * verify it — the instruction is followed exactly as often as it is not.
 *
 * Checked at the transition rather than inside `missionBrief()` so the parts can
 * be recorded in any order, and only the move out of draft demands all of them.
 * `refine` is where every draft ends, so a new mission cannot become refined
 * without its contract.
 *
 * `activate` checks it only for a mission with a recorded brief. A refined or
 * active mission with no brief was drafted before the contract was Mission
 * state: its mission document, checkpoint plan and `CP-N.md` evidence remain
 * its contract, and relaunching it (usage block, restart) must keep working.
 *
 * `outOfScope` is deliberately not required: it is new, so no existing mission
 * has one, and demanding it would fail missions whose contract is otherwise
 * complete.
 */
function requiresDefectProvenance(mission: OpenMission, command: MissionCommand): boolean {
  return command.type === 'refine'
    && mission.labels.includes('bug' as MissionLabel)
    && !mission.defectProvenance;
}

export function requireDraftedContract(mission: OpenMission, command: MissionCommand): void {
  const missing = missingCoreContractParts(mission);
  if (command.type === 'refine' && mission.predictedNelBucket === 'Large' && !mission.largeMissionRiskException) {
    missing.push('a valid Mission wave or an operator-approved Large-mission risk exception (`px split` or `px risk-exception`)');
  }
  missing.push(...missingBugContractParts(mission, command));
  if (missing.length > 0) {
    throw new MissionRuleViolation(
      `Cannot ${command.type} ${mission.id}: its mission contract is incomplete. `
      + `Missing ${missing.join('; ')}. Record what is missing, then read it back with \`px status ${mission.id}\`.`, failureReason('mission-contract-incomplete', 'lifecycle'),
    );
  }
}

function missingCoreContractParts(mission: OpenMission): string[] {
  const brief = mission.brief ?? null;
  const missing: string[] = [];
  if (!brief) {
    missing.push('a goal and why (`px goal set`)', 'a scope (`px scope set`)');
  } else if (!brief.scope) {
    missing.push('a scope (`px scope set`)');
  }
  if ((mission.successCriteria ?? []).length === 0) {
    missing.push('at least one success criterion (`px criterion add`)');
  }
  if (mission.checkpoints.length === 0) {
    missing.push('a checkpoint plan (`px checkpoint plan`)');
  }
  if ((mission.declaredGates ?? []).length === 0) {
    missing.push('at least one verification gate (`px gate add`)');
  }
  if (!mission.predictedNelBucket) {
    missing.push('a predicted NEL bucket (`px nel set`)');
  }
  return missing;
}

function missingBugContractParts(mission: OpenMission, command: MissionCommand): string[] {
  const missing: string[] = [];
  if (mission.labels.includes('bug' as MissionLabel) && !mission.reproductionTest) {
    missing.push('a reproduction test for this bug mission (`px repro set`)');
  }
  if (requiresDefectProvenance(mission, command)) {
    missing.push('defect provenance for this bug mission (`px provenance set`)');
  }
  return missing;
}
