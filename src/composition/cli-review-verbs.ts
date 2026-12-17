import { missionVersion, type MissionStore } from '../application/domain-ports.js';
import type { MissionLifecycleService } from '../application/mission-lifecycle-service.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { Command } from '../interfaces/cli/runtime.js';
import { createResolveCommand, type ReviewerVerdictOutput, type ReviewVerbPorts } from '../interfaces/cli/review-verbs.js';
import { inferSlug } from '../adapters/filesystem/mission-paths.js';
import { resolveMissionExecutionContext } from '../adapters/git/mission-execution-context.js';
import { resolveWorktree } from '../adapters/git/worktree.js';
import { readReviewState } from '../adapters/review/review-state.js';
import { bindReviewPersistence } from './review-persistence.js';
import { createMissionAuthority } from './mission-authority.js';
import { authorizeMissionWrite, authorizedOperationId, inheritedMissionWrite } from '../application/ports/mission-write-authorization.js';
import { promptArtifacts } from '../adapters/agents/prompt-artifacts.js';
import { liveMissionExecutionContext } from '../application/ports/mission-execution-context.js';
import { missionId } from '../domain/mission.js';
import { currentReviewRound, reviewStatus, type Review } from '../domain/review.js';
import { RevokeReviewDecisionUseCase } from '../application/revoke-review-decision-use-case.js';
import { createGitChangeIdentity } from '../adapters/git/change-identity.js';
import { dismissProviderApproval, isProviderEnabled } from '../adapters/review/review-adapter.js';
import type { prepareHumanReviewPass } from '../application/verification-policy/human-review-pass.js';
import { submitReviewRound } from '../adapters/review/review-submit-round.js';

type ReviewRevocation = Pick<RevokeReviewDecisionUseCase, 'execute'>;

interface StandingApprovalResult {
  readonly approvedReviewerVerdict: boolean;
  readonly decisionVersion: ReturnType<typeof missionVersion> | undefined;
  readonly providerDiagnostic: string | null;
  readonly withdrawn?: true;
  readonly failure?: string;
}

function reportStandingApproval(
  approval: StandingApprovalResult,
  consumed: Awaited<ReturnType<ReviewVerbPorts['consumeReviewerOutput']>>,
): Awaited<ReturnType<ReviewVerbPorts['consumeReviewerOutput']>> {
  if (approval.approvedReviewerVerdict && consumed.ok) {
    return { ...consumed, ok: false, diagnostic: 'the standing approval remains authoritative; only a direct operator invocation may withdraw it (late reviewer evidence was retained)' };
  }
  if (approval.withdrawn && !consumed.ok) {
    return { consumed: true, ok: true, advisory: `provider was not updated completely; local revocation was recorded. ${[approval.providerDiagnostic, consumed.diagnostic].filter(Boolean).join(' ')}` };
  }
  return approval.providerDiagnostic ? { ...consumed, advisory: approval.providerDiagnostic } : consumed;
}

function hasStandingApproval(loaded: Awaited<ReturnType<MissionStore['load']>>): loaded is
  Extract<typeof loaded, { kind: 'found' }> & { mission: { review: Review } } {
  return loaded.kind === 'found' && Boolean(loaded.mission.review)
    && reviewStatus(loaded.mission.review!) === 'approved';
}

function correctionReason(output: ReviewerVerdictOutput): string {
  return output.comment?.trim()
    || `Human requested changes: ${output.findings.map(finding => finding.summary).join('; ')}`;
}

async function reconcileStandingApproval(input: {
  slug: string;
  reviewer: string;
  output: ReviewerVerdictOutput;
  expectedVersion?: number;
  missionStore: MissionStore;
  operatorVerdict: boolean;
  revokeDecision: ReviewRevocation | null;
}): Promise<StandingApprovalResult> {
  const initial = {
    approvedReviewerVerdict: false,
    decisionVersion: input.expectedVersion === undefined ? undefined : missionVersion(input.expectedVersion),
    providerDiagnostic: null,
  };
  if (input.output.verdict !== 'request-changes') { return initial; }
  const loaded = await input.missionStore.load(missionId(input.slug));
  if (!hasStandingApproval(loaded)) { return initial; }
  if (!input.operatorVerdict) { return { ...initial, approvedReviewerVerdict: true }; }
  if (!input.revokeDecision) { return initial; }
  const round = currentReviewRound(loaded.mission.review);
  const outcome = await input.revokeDecision.execute({
    slug: input.slug, round: round.number, operator: input.reviewer, occurredAt: new Date().toISOString(),
    reason: correctionReason(input.output),
    expectedVersion: input.expectedVersion ?? loaded.version,
    correction: { findings: input.output.findings, comment: input.output.comment },
  });
  if (outcome.status !== 'completed') {
    return { ...initial, failure: outcome.error?.message ?? 'Approval revocation was not recorded' };
  }
  const corrected = await input.missionStore.load(missionId(input.slug));
  if (corrected.kind !== 'found') {
    return { ...initial, failure: `Mission ${input.slug} disappeared after approval revocation` };
  }
  return { ...initial, withdrawn: true, decisionVersion: corrected.version, providerDiagnostic: outcome.value?.providerDiagnostic ?? null };
}

export function createReviewDecisionRevocationUseCase(rootDir: string, store: MissionStore, lifecycle: MissionLifecycleService, configuration: ParallixConfiguration, worktree?: string): RevokeReviewDecisionUseCase {
  const providerRoot = worktree ?? rootDir;
  return new RevokeReviewDecisionUseCase(store, lifecycle, isProviderEnabled(providerRoot) ? {
    async dismissApproval(mission, round, reason) {
      const approved = mission.review?.rounds.find(entry => entry.number === round);
      const decision = approved?.decision;
      if (!approved || decision?.kind !== 'approved') { throw new Error('matching approval is not recorded'); }
      await dismissProviderApproval(approved.subject.change.sourceBranch,
        decision.decidedAt, reason,
        { rootDir: providerRoot, configuration, expectedRevision: decision.revision ?? undefined });
    },
  } : null, slug => createGitChangeIdentity(worktree ?? resolveWorktree(slug, { cwd: rootDir }) ?? rootDir));
}

export function reviewVerbPorts(services: { rootDir: string; configuration: ParallixConfiguration; mission?: { store: MissionStore; lifecycle: MissionLifecycleService } | null; sourceRound?: number; operatorInvocation?: boolean; revokeDecision?: ReviewRevocation;
  prepareHumanApproval?: (_slug: string, _version: number | undefined, _actor: string) => ReturnType<typeof prepareHumanReviewPass> }): ReviewVerbPorts {
  const missionStore = services.mission?.store ?? null;
  const lifecycleService = services.mission?.lifecycle ?? null;
  const persistence = bindReviewPersistence(missionStore, lifecycleService);
  const sourceRound = services.sourceRound ?? Number(services.configuration.forwardedEnvironment.PARALLIX_REVIEW_SOURCE_ROUND);
  const inheritedRound = Number.isSafeInteger(sourceRound) && sourceRound > 0 ? sourceRound : undefined;
  const operatorVerdict = services.operatorInvocation === true
    && inheritedRound === undefined
    && !services.configuration.runtime.workflowOperation && !inheritedMissionWrite();
  return {
    verdictAuthority: operatorVerdict ? 'operator' : 'reviewer',
    retainRejectedVerdict: input => promptArtifacts(input.worktree).retain(JSON.stringify({
      kind: 'rejected-review-verdict', accepted: false, ...input,
      workflowId: authorizedOperationId(), retainedAt: new Date().toISOString(),
    }, null, 2)),
    resolveSlug: (explicit) => inferSlug(explicit),
    resolveExecutionContext: slug => liveMissionExecutionContext(slug, resolveMissionExecutionContext(slug, services.rootDir, services.configuration)),
    readReviewState: async (slug, worktree) => {
      const state = await Promise.resolve(readReviewState(slug, worktree, missionStore));
      return state ? { round: state.round, phase: state.phase, sourceRound: inheritedRound } : null;
    },
    consumeReviewerOutput: async (slug, reviewer, output, executionContext, expectedVersion) => {
      await authorizeMissionWrite(slug);
      if (operatorVerdict && output.verdict === 'approve' && missionStore && services.prepareHumanApproval) {
        const recordHumanPass = await services.prepareHumanApproval(slug, expectedVersion, reviewer);
        let diagnostic: string | undefined;
        let failed = false;
        await submitReviewRound(slug, 'approve', output.comment ?? '', {
          executionContext, missionStore, lifecycleService, configuration: services.configuration, recordHumanPass,
          error: message => { diagnostic = message; }, exit: code => { failed = code !== 0; },
        });
        return { consumed: true, ok: !failed, diagnostic };
      }
      const boundOutput = { ...output, authority: operatorVerdict ? 'operator' as const : 'reviewer' as const };
      const approval: StandingApprovalResult = missionStore && lifecycleService
        ? await reconcileStandingApproval({ slug, reviewer, output, expectedVersion, missionStore, operatorVerdict, revokeDecision: services.revokeDecision
          ?? (operatorVerdict ? createReviewDecisionRevocationUseCase(services.rootDir, missionStore, lifecycleService,
            services.configuration, executionContext.missionWorktree) : null) })
        : { approvedReviewerVerdict: false,
          decisionVersion: expectedVersion === undefined ? undefined : missionVersion(expectedVersion), providerDiagnostic: null };
      if (approval.failure) { return { consumed: true, ok: false, diagnostic: approval.failure }; }
      const consumed = await persistence.consumeReviewerArtifacts(slug, reviewer, { configuration: services.configuration,
        executionContext, output: boundOutput, expectedVersion: approval.decisionVersion });
      return reportStandingApproval(approval, consumed);
    },
    consumeImplementerOutput: (slug, implementer, output, executionContext, expectedVersion) =>
      persistence.consumeImplementerArtifacts(slug, implementer, { configuration: services.configuration, executionContext, output, expectedVersion: expectedVersion === undefined ? undefined : missionVersion(expectedVersion) }),
  };
}

/** Implementer responses only need Mission authority. */
export function createResolveCli(rootDir: string, configuration: ParallixConfiguration): Command {
  return async args => {
    const mission = await createMissionAuthority(rootDir, { configuration });
    try { return await createResolveCommand(reviewVerbPorts({ rootDir, configuration, mission }))(args); }
    finally { await mission.store.drain?.(); }
  };
}
