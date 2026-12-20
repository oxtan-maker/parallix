import { IntegrateCommandUseCase } from '../application/integrate-command-use-case.js';
import type { ExecutionActivityPort } from '../application/recording/execution-activity-recorder.js';
import type { IntegrationMissionServices, IntegrationMissionServicesFactory } from '../application/ports/integration-records.js';
import type { VerificationActionPolicyFactory } from '../application/ports/verification-policy.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import { hasMissionWriteAuthorization } from '../application/ports/mission-write-authorization.js';
import { observeMissionCheckout } from '../adapters/git/mission-execution-context.js';
import { findLandedSquashOnBaseBranch } from '../adapters/cli/commands/landed-squash.js';
import { git } from '../adapters/git/git.js';
import integrate from '../adapters/cli/commands/integrate.js';
import { resolveProcessConfiguration } from './config.js';
import { commandInvocation } from './command-invocation.js';
import { missionId, type Mission } from '../domain/mission.js';
import { resolveConfiguredCredentialRedactor } from '../application/recovery-evidence.js';
import { stripTerminalControl } from '../application/run-history.js';
import type { Command } from '../interfaces/cli/runtime.js';
import { postComment } from '../adapters/review/review-adapter.js';
import { readToken } from '../adapters/forgejo/forgejo.js';
import { PARALLIX_FORGEJO_USER } from '../adapters/review/setup-review-repository.js';
import { integrationRepairPrComment, latestIntegrationRepair } from '../application/integration-repair-review.js';
import * as fmt from '../application/presentation/cli-format.js';

interface IntegrationHost {
  readonly review: Command;
  readonly admitReview?: Command;
  readonly missionServicesFn?: IntegrationMissionServicesFactory;
  readonly inferSlug?: () => string | null;
  readonly errorFn?: (_message: string) => void;
  readonly exitFn?: (_code: number, _reason?: string | null) => void;
  readonly noGate?: boolean;
}

/** All owned integrations observe the checkout before the claim. Only the claim holder may resolve it. */
export function createIntegrationService(mission: IntegrationMissionServices, currentWork: ExecutionActivityPort,
  configuration: ParallixConfiguration = resolveProcessConfiguration(), rootDir = process.cwd(),
  observeCheckout: typeof observeMissionCheckout = (slug, root, config) => observeMissionCheckout(slug, root, config,
    args => git(args), (baseWorktree, landedSlug) => findLandedSquashOnBaseBranch(baseWorktree, landedSlug)),
  verificationActionPolicy?: VerificationActionPolicyFactory, host?: IntegrationHost): IntegrateCommandUseCase {
  return new IntegrateCommandUseCase({
    async execute(args, options = {}) {
      // Preview, recovery and direct CLI helpers already have a caller checkout.
      if (!host?.missionServicesFn) {
        const observed = observeCheckout(args[0], rootDir, configuration);
        if (!observed.ok) { throw new Error(observed.reason); }
      }
      const errorFn = host?.errorFn ?? options.errorFn as ((_message: string) => void) | undefined;
      const resume = (slug: string, requireApproval = false) =>
        continueIntegrationVerification(slug, configuration, host, options.nestedWork, errorFn, requireApproval);
      return integrate(host?.noGate ? [...args, '--no-gate'] : args, {
        ...options,
        configuration, executionRoot: rootDir, operatorInvocation: options.operatorInvocation === true,
        verificationActionPolicy, missionServicesFn: host?.missionServicesFn ?? (async () => mission),
        exitFn: (typeof options.exitFn === 'function' ? options.exitFn as (_code: number, _reason?: string | null) => void
          : (code, reason) => { if (code !== 0) { throw new Error(reason ?? `integration workflow exited with code ${code}`); } }),
        continueVerification: resume,
        reReviewFn: async slug => {
          const before = await mission.store.load(missionId(slug));
          const previous = before.kind === 'found' ? before.mission.review?.rounds.at(-1) : null;
          await resume(slug, true);
          const after = await mission.store.load(missionId(slug));
          if (after.kind !== 'found' || !['review', 'integration'].includes(after.mission.status)) { return false; }
          const current = after.mission.review?.rounds.at(-1);
          const approved = current?.decision?.kind === 'approved' && !current.decision.revocation
            && (!previous?.decision || current.number > previous.number);
          if (approved) { announceIntegrationRepair(rootDir, slug, after.mission); }
          return approved;
        },
      });
    },
  }, currentWork, host?.inferSlug, host?.exitFn);
}

/** Both policy continuation and interrupted repair return to the same loop. Neither inherits human approval. */
async function continueIntegrationVerification(slug: string, configuration: ParallixConfiguration,
  host: IntegrationHost | undefined, nestedWork: unknown, forwardError?: (_message: string) => void, requireApproval = false): Promise<void> {
  const owned = hasMissionWriteAuthorization();
  const review = owned ? host?.review : host?.admitReview;
  if (!review) { throw new Error('Review continuation is unavailable'); }
  const refusals: string[] = [];
  const status = await commandInvocation(exit => review([slug], {
    operatorInvocation: false, integrationOwnsReview: owned, nestedWork, exit,
    errorFn: (message: string) => { refusals.push(message); forwardError?.(message); },
  }));
  if (status !== 0) {
    // Normalize before redaction so terminal controls cannot hide credentials (PX-0109).
    const redactor = resolveConfiguredCredentialRedactor(configuration.runtime.credentialRedactor);
    const retained = refusals.map(stripTerminalControl).map(text => (redactor ? redactor(text) : text))
      .map(text => text.trim()).filter(text => text.length > 0);
    throw new Error((requireApproval && retained.join('; ')) || `Review verification for ${slug} exited with status ${status}.`);
  }
}

function announceIntegrationRepair(rootDir: string, slug: string, mission: Mission) {
  const facts = latestIntegrationRepair(mission);
  const token = facts ? readToken(PARALLIX_FORGEJO_USER, rootDir) : null;
  if (!facts || !token) { return; }
  const posted = postComment(`mission/${slug}`, token, integrationRepairPrComment(facts), { rootDir, forgejoUser: PARALLIX_FORGEJO_USER });
  if (posted && !posted.ok) { fmt.log.warn(`Could not post the integration repair summary on ${slug}'s pull request: ${posted.error ?? 'unknown error'}`); }
}
