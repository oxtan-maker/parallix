/** Execute the configured integration tests and record their whole-run verdict. */
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import type { IntegrationContext } from './context.js';
import type { ParallixConfiguration } from '../ports/configuration.js';
import { integrationGateDisposition } from '../../domain/integration-gate-policy.js';
import * as fmt from '../presentation/cli-format.js';
import { abortWith, type BounceSeams } from './support.js';
import type { IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';
import { completeIntegrationGateRunReceipt } from './integration-gate-receipt.js';

export interface IntegrateSeams extends BounceSeams {
  /**
   * Send a repaired revision back through review — the same review
   * `px review <slug>` runs — and report whether it came back approved.
   * Absent, a changed revision stops integration for the operator to re-review.
   *
   * TASK-2620: the single live re-review route. The selected policy action
   * determines where the approved revision waits for the operator.
   */
  reReviewFn?: (_slug: string, _worktree: string) => Promise<boolean>;
}

export interface GateStepRequest {
  configuration?: ParallixConfiguration;
  slug: string;
  context: IntegrationContext;
  missionServices: IntegrationMissionServices;
  realAgent: string | null;
  realAgentModel: string | null;
  retainedFailedRunId?: string;
}

export type IntegrationTestsVerdict = 'passed' | 'failed' | 'cancelled' | 'unconfigured';

export function createIntegrationGateStep(ports: IntegrateWorkflowPorts) {
  return new IntegrationGateStep(ports).surface();
}

class IntegrationGateStep {
  constructor(private readonly dependencies: Pick<IntegrateWorkflowPorts, 'gates' | 'landing'>) {}

  /**
   * Returns the Verification evidence the readiness view reports: exactly what
   * ran, never "passed" without a gate result behind it.
   */
  private async executeGatePlan({ slug, context, realAgent, realAgentModel, configuration, retainedFailedRunId, missionServices }: GateStepRequest) {
    // The integration checkout is the mission's own worktree. Verify the
    // exact resulting tree is finalized before any gate runs, then run the
    // repository's configured pre-integration gates from that checkout.
    // An unconfigured repository runs no gate; a gate that exits non-zero
    // aborts before the merge. The live integration gate carries no
    // Node/npm/tsx/verify-local.sh/Parallix-layout assumption (TASK-2457).
    const checkout = this.dependencies.gates.resolveIntegrationVerificationWorktree(slug, { baseWorktree: context.baseWorktree });
    const finalTree = this.dependencies.gates.captureFinalIntegrationTree(checkout);
    if (!finalTree.ok) {
      throw abortWith(this.dependencies.landing, `Integration gates cannot start for ${slug}: ${finalTree.error}`);
    }
    const configured = this.dependencies.gates.loadPhaseGates(checkout, 'preIntegration');
    // The mandatory-gate invariant is repository-configured, not hardcoded
    // product policy (task-2457 F11): a repository that opts in via
    // adapters.gates.requirePreIntegration: true fails closed on an empty gate
    // list; an unconfigured repository completes the integration path with
    // no lifecycle gate. The message below therefore only describes repository
    // configuration; integrate itself has no gate-execution bypass (task-2457 F12).
    const requirePreIntegration = this.dependencies.gates.loadRequirePreIntegration(checkout);
    fmt.log.debug(`Integration gate target: slug=${slug} root=${finalTree.rootDir} commit=${finalTree.commit} tree=${finalTree.tree} requirePreIntegration=${requirePreIntegration}`, configuration?.runtime.debug);

    const result = await this.dependencies.gates.runPhaseGates('integration', {
      slug,
      checkoutPath: checkout,
      targetBranch: context.baseBranch,
      gates: configured,
      log: fmt.log.plain,
      error: fmt.log.fail,
      dryRun: false,
      realAgent,
      realAgentModel,
      retainedFailedRunId,
    }, missionServices.store);

    return { configured, requirePreIntegration, result, finalTree };
  }

  async runRequiredLocalGates(request: GateStepRequest): Promise<IntegrationTestsVerdict> {
    const { slug, missionServices } = request;
    const execution = await this.executeGatePlan(request);
    const { configured, requirePreIntegration, result } = execution;

    const disposition = integrationGateDisposition({ skipped: result.skipped, required: requirePreIntegration, ok: result.ok, cancelled: result.cancelled });

    if (disposition === 'mandatory-missing' || disposition === 'unconfigured') {
      if (disposition === 'mandatory-missing') {
        // An unconfigured or self-edited branch that removes
        // adapters.gates.preIntegration must fail closed here rather than
        // merge with "All integration gates passed." (TASK-2300 / F1).
        throw abortWith(
          this.dependencies.landing,
          `\nIntegration gates are mandatory for ${slug}: no preIntegration gates configured in workflow.config.json, but adapters.gates.requirePreIntegration is set. Configure adapters.gates.preIntegration to run gates.`,
          'Aborting before merge.',
        );
      }
      fmt.log.info(`Integration gates for ${slug}: none configured and adapters.gates.requirePreIntegration is not set — proceeding without a lifecycle gate.`);
      return 'unconfigured';
    }
    if (disposition === 'passed') {
      if (!completeIntegrationGateRunReceipt(configured, result)) {
        await this.recordUnsuccessfulGateRun(slug, missionServices, execution);
        throw abortWith(this.dependencies.landing, `Integration dry-run gates produced incomplete or malformed execution evidence for ${slug}.`);
      }
      if (result.proofReusable !== true) {
        fmt.log.warn(`Integration dry-run gates passed for ${slug}, but reusable verification proof is unavailable for this configuration or input identity.`);
      }
      fmt.log.pass('All integration gates passed.');
      return 'passed';
    }
    await this.recordUnsuccessfulGateRun(slug, missionServices, execution);
    return disposition;
  }

  private async recordUnsuccessfulGateRun(slug: string, missionServices: IntegrationMissionServices,
    { finalTree, result, configured }: Awaited<ReturnType<IntegrationGateStep['executeGatePlan']>>): Promise<void> {
    const failed = result.failures?.length ? result.failures : result.failedGate ? [result.failedGate] : [];
    const hooks = failed.length ? [...new Set(failed.map(gate => gate.key))] : configured.map(gate => gate.key);
    if (!finalTree.commit || !hooks.length) { return; }
    await missionServices.operationalHistory?.recordIntegrationValidation({ missionId: slug, sha: finalTree.commit,
      hooks, failed: true });
  }

  surface() {
    return { runRequiredLocalGates: this.runRequiredLocalGates.bind(this) };
  }
}
