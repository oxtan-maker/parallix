import * as fmt from '../application/presentation/cli-format.js';
import type { IntegrationMissionServices } from '../application/ports/integration-records.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { LiveMissionExecutionContext } from '../application/ports/mission-execution-context.js';
import type { PolicyActionPort, VerificationActionPolicyFactory } from '../application/ports/verification-policy.js';
import { selectPolicyAction, selectPolicyRound } from '../application/verification-policy/review-start-decision.js';
import { createIntegratePorts, runPolicyTestsAction } from '../adapters/cli/commands/integrate.js';
import { readRetainedTestsFailure, retainedFailureBrief } from '../application/integrate/tests-action.js';
import { closeApprovedTestsRepair } from '../application/integrate/gate-repair-closeout.js';
import { reconcileTestRepairCheckpoints, resumeTestsRepairHandoffs } from '../application/integrate/test-repair-checkpoints.js';
import { RepairCheckpointService } from '../application/repair-checkpoint-service.js';
import { isProviderEnabled } from '../adapters/review/review-adapter.js';
import { createReviewStartFailureDiagnostics } from '../adapters/review/review-start-observation.js';
import { policyCandidateFacts, type ReviewPolicyReaders } from './review-start-observation.js';
import { VerificationReadSnapshot } from '../adapters/verification/verification-read-snapshot.js';
import { hasUnfinishedRebase } from '../adapters/git/git.js';

/**
 * Bind policy evaluation and execution to one review loop.
 * Tests run through the integrate workflow's claim, rebase and gate owners.
 */
export function createPolicyActionPort(input: {
  readonly slug: string;
  readonly executionContext: LiveMissionExecutionContext;
  readonly configuration: ParallixConfiguration;
  readonly policy: ReviewPolicyReaders;
  readonly policyFactory: VerificationActionPolicyFactory;
  readonly missionServices: IntegrationMissionServices;
  /** The enclosing `px integrate` holds the integration claim, so the tests action runs under it. */
  readonly integrationClaimHeld?: boolean;
}): PolicyActionPort {
  const diagnostic = createReviewStartFailureDiagnostics(fmt.log.plain);
  const { slug, missionServices, executionContext, configuration } = input;
  const { missionWorktree: checkout } = executionContext;
  const integration = createIntegratePorts(configuration);
  const repairs = new RepairCheckpointService(missionServices.store);
  return {
    select: facts => {
      const snapshot = new VerificationReadSnapshot();
      return selectPolicyAction(policyCandidateFacts(configuration, snapshot, facts.missionId, checkout, facts.revision), {
        ...input.policy, diagnostic, readHistory: signal => input.policy.readHistory(signal, snapshot),
      });
    },
    selectRound: facts => selectPolicyRound(facts, { ...input.policy, diagnostic }),
    runTests: (stillSelected, { retainedFailedRunId } = {}) => runPolicyTestsAction(input.slug, {
      stillSelected,
      retainedFailedRunId,
      executionContext: input.executionContext, configuration: input.configuration,
      missionServicesFn: async () => input.missionServices, verificationActionPolicy: input.policyFactory,
      operatorInvocation: false, integrationClaimHeld: input.integrationClaimHeld,
    }),
    runConcurrentTests: async preparedRevision => {
      const result = await runPolicyTestsAction(input.slug, {
        preparedRevision,
        executionContext: input.executionContext, configuration: input.configuration,
        missionServicesFn: async () => input.missionServices, verificationActionPolicy: input.policyFactory,
        operatorInvocation: false, integrationClaimHeld: input.integrationClaimHeld,
      });
      if (result.kind !== 'completed') { return result; }
      const retained = result.verdict === 'failed' && result.evidence ? retainedFailureBrief(result.evidence) : null;
      return { ...result, ...(retained ? { repairBrief: retained.brief } : {}) };
    },
    retainedTestsFailure: revision => {
      const candidate = integration.gates.captureFinalIntegrationTree(checkout);
      return candidate.ok && candidate.commit === revision ? readRetainedTestsFailure(integration.gates, checkout, revision)
        : { kind: 'stale', detail: candidate.error ?? `The candidate changed before test repair for ${slug}.` };
    },
    openTestsRepair: (failure, revision) => repairs.openTestsRepair(slug, checkout, revision, failure),
    completeTestsRepair: (runId, revision) => repairs.completeTestsRepair(slug, runId, revision),
    validateTestsRepair: (runId, revision) => repairs.validateTestsRepair(slug, runId, revision),
    reconcileTestsCheckpoints: async () => {
      const candidate = integration.gates.captureFinalIntegrationTree(checkout);
      if (candidate.ok && candidate.commit) {
        const scope = { checkout, revision: candidate.commit, target: executionContext.baseBranch };
        await resumeTestsRepairHandoffs(missionServices.store, slug, integration.git, scope);
        const result = integration.gates.readGateResult?.(checkout);
        const recorded = result?.revision === candidate.commit ? result : integration.gates.readGateRun?.(checkout);
        await reconcileTestRepairCheckpoints(missionServices.store, slug, integration, scope, recorded);
      }
    },
    completeApprovedTestsRepair: (repair, revision) => closeApprovedTestsRepair(integration, missionServices,
      executionContext, isProviderEnabled(checkout), repair, revision),
    withdrawHuman: async facts => {
      const changeIdentity = input.policy.identity.changeIdentity(facts.revision, input.policy.targetBranch);
      if (changeIdentity === null || !input.policy.writer.recordHumanReviewWithdrawal) {
        throw new Error('the concurrent human request cannot be fenced without its durable change identity');
      }
      return await input.policy.writer.recordHumanReviewWithdrawal({ missionId: facts.missionId,
        repositoryId: input.policy.repositoryId, changeIdentity,
        round: facts.round, reason: 'automated-failure' });
    },
    rebaseInProgress: () => hasUnfinishedRebase(input.executionContext.missionWorktree),
  };
}
