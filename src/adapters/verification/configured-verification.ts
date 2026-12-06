import { resolveVerificationResource, usesAdmittedVerification } from '../config/product-config.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';
import { runPhaseGates } from '../config/repository-gates.js';
import { formatVerificationCommand, resolveVerificationAdapter, runVerificationGate, type VerificationGateResult } from './verification.js';
import { observeVerificationCommand } from '../../application/recording/verification-command.js';
import { randomUUID } from 'node:crypto';

/** The enabled path uses the same admitted child runner as lifecycle gates. */
export async function runConfiguredVerification(area: string | undefined, root: string, configuration?: ParallixConfiguration,
  observationPhase?: 'verification'): Promise<VerificationGateResult> {
  if (!resolveVerificationAdapter(root).command) { return { status: 0 }; }
  const command = formatVerificationCommand(area, root);
  if (!usesAdmittedVerification(root)) {
    return observeVerificationCommand({ root, mission: '', batchId: randomUUID(), gate: 'verification', command,
      phase: observationPhase ?? 'handoff', after: [] }, () => runVerificationGate(area, { rootDir: root, env: configuration?.forwardedEnvironment }));
  }
  const result = await runPhaseGates('handoff', { configuration, slug: '', checkoutPath: root,
    gates: [{ key: 'verification', command, order: 0, resource: resolveVerificationResource(root) }], maxParallel: 1,
    observationPhase,
  });
  const outcomes = result.outcomes ?? [];
  const outcome = result.failedGate ?? outcomes.find(gate => gate.interrupted);
  const status = outcome ? (outcome.interrupted ? null : outcome.exitCode) : (result.ok ? 0 : 1);
  return { status,
    signal: outcome?.signal ?? null, failureReason: outcome?.failureReason,
    stdout: outcomes.map(outcome => outcome.stdout).join('\n'),
    stderr: outcomes.map(outcome => outcome.stderr).join('\n') || result.error || '' };
}
