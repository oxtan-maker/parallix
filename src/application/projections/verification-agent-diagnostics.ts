import { agentRunModel, waitedTreeCpuCoverage, type RunRecord, type WaitedTreeCpuCoverage } from '../run-history-types.js';
import type { ObservationDiagnostic } from './verification-diagnostic.js';

/** Records mission-scoped identity, coverage and model gaps for retained agent runs. */
export function diagnoseAgentRuns(runs: readonly RunRecord[], diagnostics: ObservationDiagnostic[],
  repositoryId: string): void {
  const add = (run: RunRecord, kind: ObservationDiagnostic['kind'], message: string,
    recovery = 'inspect the retained run history', identity = true) =>
    diagnostics.push({ kind, state: run.state === 'interrupted' ? 'interrupted' : 'absent', repositoryId, missionId: run.missionId,
      operationId: identity ? run.operationId ?? null : null, sourceId: identity ? run.sourceId ?? run.runId : run.runId,
      stage: 'agent-run', message, recovery });
  const addMission = (missionId: string, message: string, recovery: string) =>
    diagnostics.push({ kind: 'coverage', state: 'absent', repositoryId, missionId,
      operationId: null, sourceId: missionId, stage: 'agent-run', message, recovery });
  for (const run of runs) {
    if (incompleteAgentRunIdentity(run)) {
      add(run, 'identity', `Agent run identity incomplete for ${run.missionId} source ${run.sourceId ?? run.runId}`);
    }
    if (run.state !== 'running' && waitedTreeCpuCoverage(run) === 'gap') {
      add(run, 'coverage', `Agent waited-tree CPU missing for ${run.missionId} run ${run.runId}${reasonSuffix(run)}`);
    }
    if (missingAgentRunModel(run)) {
      add(run, 'model', `Concrete model identity missing for ${repositoryId}/${run.missionId} run ${run.runId}`,
        'inspect the retained run history', false);
    }
  }
  for (const [missionId, gap] of unmeasuredMissions(runs, 'uninstrumented')) {
    addMission(missionId, `Agent waited-tree CPU uninstrumented for ${missionId}: ${gap.count} retained run(s) lack legacy CPU instrumentation`, 'compare against records that name a CPU boundary');
  }
  for (const [missionId, gap] of unmeasuredMissions(runs, 'unknown')) {
    addMission(missionId, `Agent waited-tree CPU coverage unknown for ${missionId}: ${gap.count} retained run(s) have inconclusive boundary evidence`, 'inspect the retained run history');
  }
  for (const [missionId, gap] of unmeasuredMissions(runs, 'unsupported')) {
    const reasons = [...gap.reasons].slice(0, 2).join('; ');
    addMission(missionId, `Agent waited-tree CPU unsupported for ${missionId}: ${gap.count} retained run(s) ran where no waited tree is measurable${reasons ? ` (${reasons})` : ''}`, 'compare against a platform that measures a waited tree');
  }
}

const incompleteAgentRunIdentity = (run: RunRecord) => !run.operationId || run.operationGeneration === null
  || run.operationGeneration === undefined || !run.sourceId || !run.revision;
const missingAgentRunModel = (run: RunRecord) => run.resources !== undefined && run.state === 'exited'
  && run.exitCode === 0 && agentRunModel(run) === null;
function reasonSuffix(run: RunRecord): string {
  if (run.cpuMeasurement?.reason) { return `: ${run.cpuMeasurement.reason}`; }
  if (run.state === 'interrupted') { return ': the run supervisor exited before capture was finalized'; }
  return run.signal ? `: the retained process closed on ${run.signal}` : '';
}

/** Per-mission counts of settled agent runs without a comparable CPU observation. */
function unmeasuredMissions(runs: readonly RunRecord[], coverage: Exclude<WaitedTreeCpuCoverage, 'measured' | 'gap'>): Map<string, { count: number; reasons: Set<string> }> {
  const byMission = new Map<string, { count: number; reasons: Set<string> }>();
  for (const run of runs) {
    if (run.state === 'running' || waitedTreeCpuCoverage(run) !== coverage) { continue; }
    const gap = byMission.get(run.missionId) ?? { count: 0, reasons: new Set<string>() };
    gap.count += 1;
    if (run.cpuMeasurement?.reason) { gap.reasons.add(run.cpuMeasurement.reason); }
    byMission.set(run.missionId, gap);
  }
  return byMission;
}
