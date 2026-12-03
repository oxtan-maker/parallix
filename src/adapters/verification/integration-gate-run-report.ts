import type { GateRunReport, GateRunReportGate, GateRunReportPublisher, GateRunReportState } from '../../application/ports/gate-run-report.js';
import type { IntegrationGateEvidenceOutcome, IntegrationGateOutput } from '../../application/ports/integration-verification-evidence.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import type { MissionId } from '../../domain/mission.js';
import { captureRecoveryEvidence, incidentDirName, resolveConfiguredCredentialRedactor } from '../../application/recovery-evidence.js';
import { recoveryEvidenceFileSystem } from '../filesystem/recovery-evidence-fs.js';
import { createHash } from 'node:crypto';

type GateCommand = { key: string; command: string };

/** The run facts a report is built from: a pending or settled record, or a prior run found unsettled. */
interface ReportableRun {
  readonly gateRunId: string | null; readonly revision: string; readonly startedAt?: string; readonly finishedAt: string | null;
  readonly gates: readonly GateCommand[]; readonly outcomes: readonly IntegrationGateEvidenceOutcome[];
}

function reportedGate(gate: GateCommand, outcomes: readonly IntegrationGateEvidenceOutcome[], state: GateRunReportState): GateRunReportGate {
  const observed = outcomes.find(outcome => outcome.key === gate.key);
  if (!observed) { return { key: gate.key, outcome: state === 'running' ? 'pending' : 'not-run', exitCode: null, blockedBy: [], diagnostics: null }; }
  if (observed.reusedFrom) { return { key: gate.key, outcome: 'validated', exitCode: 0, blockedBy: [], diagnostics: null }; }
  const outcome = observed.result ?? (observed.exitCode === 0 ? 'passed' : 'failed');
  return { key: gate.key, outcome, exitCode: observed.exitCode, blockedBy: observed.blockedBy ?? [], diagnostics: observed.diagnostics ?? null };
}

/**
 * The one provider-neutral report of a gate run: every configured gate with its
 * own outcome, identified by run id and bound to the tested revision. Configured
 * gates this run did not execute were validated by earlier evidence and stay
 * listed as such. A run without an identity cannot be ordered, so it has no report.
 */
export function gateRunReport(missionId: MissionId, run: ReportableRun, state: GateRunReportState,
  plan: readonly GateCommand[] = run.gates): GateRunReport | null {
  if (!run.gateRunId || !run.startedAt) { return null; }
  const executed = new Set(run.gates.map(gate => gate.key));
  const listed = [...plan, ...run.gates.filter(gate => !plan.some(planned => planned.key === gate.key))];
  const gates = listed.map((gate): GateRunReportGate => executed.has(gate.key) ? reportedGate(gate, run.outcomes, state)
    : { key: gate.key, outcome: 'validated', exitCode: null, blockedBy: [], diagnostics: null });
  return { missionId, gateRunId: run.gateRunId, revision: run.revision, startedAt: run.startedAt, finishedAt: run.finishedAt, state, gates };
}

/** Publication is best effort: a lost report is a missing display, never a wrong verdict. */
export function publishReport(publisher: GateRunReportPublisher | undefined, root: string, report: GateRunReport | null): Promise<void> {
  return publisher && report ? publisher.publish(root, report).catch(() => undefined) : Promise.resolve();
}

/** Retain the executor's captured streams under the existing recovery evidence policy. */
export function retainGateReportEvidence(root: string, report: GateRunReport | null,
  outcomes: readonly IntegrationGateEvidenceOutcome[], output?: readonly IntegrationGateOutput[],
  configuration?: ParallixConfiguration): GateRunReport | null {
  if (!report || !output?.length) { return report; }
  const redactor = resolveConfiguredCredentialRedactor(configuration?.runtime.credentialRedactor);
  const evidenceScope = `${report.missionId}-pre-integration`;
  const gates = report.gates.map(gate => {
    if (gate.outcome !== 'failed') { return gate; }
    const outcome = outcomes.find(item => item.key === gate.key);
    const captured = output.find(item => item.key === gate.key);
    if (!outcome || !captured) { return gate; }
    const raw = [captured.stdout, captured.stderr].filter(Boolean).join('\n');
    const diagnostics = redactor ? redactor(raw) : raw;
    const incidentId = createHash('sha256').update(JSON.stringify([report.revision, report.gateRunId, gate.key])).digest('hex');
    try {
      const saved = captureRecoveryEvidence({
        ...captured, incidentId, command: outcome.command, cwd: root, missionId: evidenceScope,
        capturedRevision: report.revision, exitCode: gate.exitCode, signal: outcome.signal ?? null,
        failureReason: outcome.failureReason, ...(redactor ? { redactor } : {}),
      }, { fs: recoveryEvidenceFileSystem });
      if (saved.ok && saved.ref) {
        const directory = `.workflow/recovery-evidence/${incidentDirName(evidenceScope, root)}/${saved.ref.incidentId}`;
        return { ...gate, diagnostics, evidence: { directory, complete: saved.ref.captureComplete } };
      }
    } catch { /* Publication cannot change the gate verdict. */ }
    return { ...gate, diagnostics };
  });
  return { ...report, gates };
}
