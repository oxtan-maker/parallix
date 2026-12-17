/**
 * Pre-review prerequisites: the rebase onto the primary branch and the declared
 * verification gate, with their repair decisions.
 *
 * A failure is repaired through one rebound-kernel occurrence (the kernel owns
 * classification, the fix prompt and the per-occurrence budget). This module
 * decides whether a repair is attempted at all (the per-round cap), which
 * lifecycle transitions bracket it, and whether the round continues.
 */
import { DEFAULT_REBOUND_ATTEMPTS, rebound, reboundDiagnostic, type GateFailureReason, type HookFailureReason, type ReboundOutcome, type VerifyResult } from '../rebound-kernel.js';
import { transitionReviewRepair } from '../review-repair-lifecycle.js';
import { DECLARED_GATES_RETURN_STAGE } from '../../domain/board-event.js';
import { configuredReviewerEligibility, reboundCollaborators, type LoopContext, type ReviewRound, type RoundStep } from './round.js';
import { preReviewRepairHandoff } from './completed-repair-handoff.js';
import { selectReviewer } from './reviewer-selection.js';
import { agentFamily } from '../../domain/agents.js';
import { ConfiguredReviewerEligibility } from '../../domain/review.js';

export interface PreReviewRepair {
  /** True when the kernel verified the fix: the failing check re-ran and passed. */
  readonly bounced: boolean;
  readonly outcome: ReboundOutcome['outcome'];
  readonly attempts: number;
  readonly diagnostic: string;
  readonly implementer: string;
  readonly reviewBrief: string;
}

/**
 * Re-run the failing pre-review check: the rebase followed by the gate. A gate
 * or hook repair is reported fixed only when this passes.
 */
export async function verifyPreReviewSetup(context: LoopContext): Promise<VerifyResult & { revision?: string }> {
  const rebase = await context.ports.preReview.rebase();
  // Narrow on a literal comparison so the ok:false members resolve even when
  // this file is type-checked without strict mode (the test typecheck).
  if (rebase.ok === false) {
    return { ok: false, diagnostic: rebase.diagnostic || 'pre-review rebase still fails after the repair attempt', reason: rebase.verifyReason };
  }
  const checkedRevision = context.ports.preReview.head();
  const gate = await context.ports.preReview.runGate();
  if (gate.ok === false) { return { ok: false, diagnostic: gate.diagnostic, reason: gate.reason }; }
  const revision = checkedRevision && context.ports.preReview.head() === checkedRevision ? checkedRevision : undefined;
  return { ok: true, command: gate.command, diagnostic: '', revision };
}

/**
 * Bounce one pre-review failure to the implementer and verify the repair. The
 * Mission returns to the active lane before each launch and to review once the
 * kernel verified the fix.
 */
export async function repairPreReviewFailure(
  context: LoopContext,
  reason: GateFailureReason | HookFailureReason,
  maxAttempts: number,
): Promise<PreReviewRepair> {
  const { slug, ports } = context;
  const before = ports.preReview.head();
  const handoff = await preReviewRepairHandoff(context, before);
  let successfulCheck: string | undefined;
  let verifiedRevision: string | undefined;
  const outcome = await rebound(reason, {
    ...reboundCollaborators(context, 'implementer'),
    implementer: context.identities.implementer,
    returnStage: DECLARED_GATES_RETURN_STAGE,
    maxAttempts,
    verify: async () => {
      const verified = await verifyPreReviewSetup(context);
      if (verified.ok) {
        if (handoff && !verified.revision) {
          const nextAction = `Run px review ${slug} to review the current candidate.`;
          const diagnostic = `The checkout revision could not be pinned during pre-review repair verification. ${nextAction}`;
          return { ok: false, diagnostic, workflowBlock: { cause: 'candidate-drift', diagnostic, nextAction } };
        }
        successfulCheck = verified.command;
        verifiedRevision = verified.revision;
      }
      return verified;
    },
    transitionToImplementer: async (_missionSlug, returnStage) => {
      if (ports.missionStore) { await transitionReviewRepair(slug,
        { destination: 'active', sourceStage: returnStage }, context.identities.implementer, ports.missionStore, ports.lifecycle); }
      await ports.task.mirror('active');
    },
  });
  if (outcome.outcome === 'fixed') {
    const verifiedCandidate = handoff && verifiedRevision && verifiedRevision !== before && outcome.attempts > 0
      ? { ...handoff, revision: verifiedRevision } : undefined;
    if (ports.missionStore) {
      const eligibility = configuredReviewerEligibility(context);
      const reviewer = await transitionReviewRepair(slug, {
        destination: 'review', reviewerEligibility: eligibility, verifiedCandidate,
        rerouteReviewer: round => {
          const selection = selectReviewer({
            slug, implementer: round.implementer, isContinue: true,
            persisted: { round: round.number, reviewer: round.reviewer, phase: 'reviewing' },
            providerEnabled: Boolean(ports.provider), dryRun: false,
          }, ports.routing, context);
          if (!selection || !eligibility.includes(agentFamily(selection.reviewer))) {
            throw new Error(`No eligible reviewer for ${slug} after ${round.implementer} repaired pre-review verification.`);
          }
          const reviewer = agentFamily(selection.reviewer);
          return { reviewer, eligibility: reviewer === round.implementer
            ? ConfiguredReviewerEligibility.fromReviewStep({ eligible: [reviewer], strategy: 'random' })
            : eligibility };
        },
      }, outcome.implementer, ports.missionStore, ports.lifecycle);
      if (reviewer) {
        context.identities.reviewer = reviewer;
        context.state.reviewer = reviewer;
      }
    }
    await ports.task.mirror('review');
  }
  context.identities.implementer = outcome.implementer || context.identities.implementer;
  const reviewBrief = outcome.outcome === 'fixed' ? [
    'Verified implementer repair for independent review:',
    `Original failure: ${reboundDiagnostic(reason)}`,
    `Committed fix: ${before ?? 'unavailable'} -> ${ports.preReview.head() ?? 'unavailable'}`,
    `Successful prerequisite: ${successfulCheck ?? 'pre-review rebase and declared gate (no command reported)'}; result=passed.`,
    'Review the committed fix and remaining mission obligations independently. You have authority to approve a correct fix through px review --submit-review approve; request changes for any remaining blocking findings.',
  ].join('\n') : '';
  return { reviewBrief, bounced: outcome.outcome === 'fixed', outcome: outcome.outcome, attempts: outcome.attempts, diagnostic: outcome.diagnostic, implementer: outcome.implementer };
}

/** Repair under the round cap; 'stop' when the round must end. */
async function repairUnderCap(context: LoopContext, round: ReviewRound, reason: GateFailureReason | HookFailureReason, occurrence: string, onStranded: (_repair: PreReviewRepair) => void): Promise<RoundStep> {
  if (round.capReached()) { return await round.stopForCap(occurrence); }
  const repair = await repairPreReviewFailure(context, reason, round.occurrenceBudget(DEFAULT_REBOUND_ATTEMPTS));
  round.used += repair.attempts ?? 0;
  if (repair.bounced) { round.preReviewRepair = [round.preReviewRepair, repair.reviewBrief].filter(Boolean).join('\n\n'); return null; }
  if (round.capReached()) { return await round.stopForCap(occurrence); }
  onStranded(repair);
  context.exit(1);
  return 'stop';
}

/**
 * Rebase before the reviewer runs and repair its gate or hook rejection. The
 * Backlog mirror follows a successful rebase only; the database lane was
 * settled by the round-open boundary (TASK-2582).
 */
export async function runPreReviewRebase(context: LoopContext, round: ReviewRound): Promise<RoundStep> {
  const { slug, emit } = context;
  const rebase = await context.ports.preReview.rebase();
  if (rebase.ok === false) {
    if (rebase.gate) {
      // TASK-2377.02: the push-time verification gate is a gate failure even
      // when its output mentions the enclosing pre-push hook; it never consumes
      // the hook budget or the hook fix prompt.
      emit({ kind: 'rebase-gate-failed', area: rebase.gate.area, exitCode: rebase.gate.exitCode, operation: rebase.gate.operation });
      emit({ kind: 'gate-command', command: rebase.gate.command });
      const step = await repairUnderCap(context, round, rebase.gate.reason, 'pre-review gate', repair =>
        emit({ kind: 'rebase-repair-stranded', slug: slug, outcome: repair.outcome }));
      if (step) { return step; }
      emit({ kind: 'rebase-repair-verified', slug: slug });
      round.preReviewSetupVerified = true;
    }
    if (rebase.hook) {
      const step = await repairUnderCap(context, round, rebase.hook, 'pre-review hook', repair =>
        emit({ kind: 'hook-repair-stranded', outcome: repair.outcome, slug: slug }));
      if (step) { return step; }
      // The repair's verification re-ran the rebase and the gate and both
      // passed, so this round continues on the proven fix.
      emit({ kind: 'hook-repair-verified', slug: slug });
      round.preReviewSetupVerified = true;
    } else if (!round.preReviewSetupVerified) {
      // TASK-2415: only an unclassified or unrepaired failure ends the round.
      if (rebase.diagnostic) { await context.ports.output.onAutonomousStop?.(rebase.diagnostic); }
      context.exit(1);
      return 'stop';
    }
  }
  round.reviewBaseline = context.ports.preReview.reviewBaseline();
  if (!context.dryRun) { await context.ports.task.mirror('review'); }
  return null;
}

/** Run the declared pre-review gate unless a repair already verified it this round. */
export async function runDeclaredPreReviewGate(context: LoopContext, round: ReviewRound): Promise<RoundStep> {
  const { slug, emit } = context;
  if (context.dryRun || round.preReviewSetupVerified) { return null; }
  const gate = await context.ports.preReview.runGate();
  if (gate.ok !== false) { return null; }
  emit({ kind: 'gate-repair-started', area: gate.area, exitCode: gate.exitCode });
  const step = await repairUnderCap(context, round, gate.reason, 'pre-review gate', repair =>
    emit({ kind: 'gate-repair-stranded', slug: slug, outcome: repair.outcome }));
  if (step) { return step; }
  // The repair re-ran the rebase and the gate, so this round resumes with the
  // verified tree rather than restarting the review setup.
  emit({ kind: 'gate-repair-verified', slug: slug });
  round.reviewBaseline = context.ports.preReview.reviewBaseline();
  await context.ports.task.mirror('review');
  return null;
}
