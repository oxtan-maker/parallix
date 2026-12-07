import { missionId } from '../../domain/mission.js';
import type { PolicyTestsOutcome } from '../ports/verification-policy.js';
import type { PolicyRoundPlan } from '../verification-policy/policy-artifact.js';
import { observeHumanReviewStart } from './review-start-observation.js';
import { repairAgentFindings, type LoopContext, type ReviewRound } from './round.js';
import { effectiveReviewActionLimit, ReviewActionLimitReached, startReviewAction } from './action-limit.js';

export type ConcurrentAgentVerdict = 'passed' | 'failed' | 'stopped';
export type ConcurrentRoundSettlement = 'joined' | 'human-correction' | 'stop' | null;

function handoffReason(outcome: Extract<PolicyTestsOutcome, { kind: 'human-handoff' }>): string {
  return `CONCURRENT_TESTS_${outcome.reason.toUpperCase().replaceAll('-', '_')}`;
}

async function reconcileConcurrentHumanFeedback(context: LoopContext, round: ReviewRound, revision: string): Promise<void> {
  if (round.concurrentHumanCorrection) { return; }
  try {
    const feedback = await context.ports.humanFeedback.reconcile(context.state, revision);
    if (feedback?.state === 'current' && feedback.disposition === 'REQUEST_CHANGES') {
      round.concurrentHumanCorrection = feedback;
    }
    round.concurrentHumanFeedbackError = undefined;
  } catch (error) {
    round.concurrentHumanFeedbackError = error instanceof Error ? error.message : String(error);
  }
}

/**
 * Start TASK-2866.03 rule (a) after rebase and declared-gate setup fixed the reviewable revision.
 * The human request is durable before either automated mechanism starts. The loop joins the
 * settled tests and agent verdicts before scheduling further work.
 */
export async function startConcurrentPolicyRound(context: LoopContext, round: ReviewRound, plan: PolicyRoundPlan): Promise<boolean> {
  const actions = context.ports.policyActions;
  const revision = round.verifiedRevision;
  if (!revision || !actions?.runConcurrentTests || !actions.withdrawHuman) {
    return false;
  }

  if (!await observeHumanReviewStart(context, round)) {
    throw new ReviewActionLimitReached(effectiveReviewActionLimit(context));
  }
  if (!await startReviewAction(context, 'tests', `tests:${revision}:concurrent:${round.attempt}`, revision)) {
    throw new ReviewActionLimitReached(effectiveReviewActionLimit(context));
  }
  let withdrawal: Promise<boolean> | null = null;
  const withdraw = () => withdrawal ??= (async () => {
    if (round.concurrentHumanCorrection) { return true; }
    if (round.concurrentHumanFeedbackError) { return false; }
    try {
      await actions.withdrawHuman!({ missionId: missionId(context.slug), revision, round: round.attempt });
      context.ports.output.log(`Withdrew the pending human review request for ${context.slug} after an automated failure.`);
      return true;
    } catch (error) {
      context.ports.output.error(`Could not fence the pending human review request for ${context.slug}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  })();
  const tests = actions.runConcurrentTests(revision);
  round.concurrentVerification = { plan, revision, tests, withdraw };
  context.ports.output.log(`Started agent review, integration tests, and the human review request together for ${revision}.`);
  return true;
}

async function stopForUnsettledTests(context: LoopContext, round: ReviewRound,
  tests: PolicyTestsOutcome): Promise<'stop'> {
  await round.concurrentVerification!.withdraw();
  if (tests.kind === 'human-handoff') {
    context.ports.output.error(tests.detail);
    if (tests.reason !== 'concurrent-entry') { await context.escalateToHumanReview(handoffReason(tests)); }
  } else {
    await context.escalateToHumanReview('CONCURRENT_TESTS_UNSETTLED');
  }
  return 'stop';
}

async function settleAutomatedJoin(context: LoopContext, round: ReviewRound,
  tests: Extract<PolicyTestsOutcome, { kind: 'completed' }>, agent: ConcurrentAgentVerdict): Promise<ConcurrentRoundSettlement> {
  if ((tests.verdict === 'failed' || agent !== 'passed') && !await round.concurrentVerification!.withdraw()) {
    await context.escalateToHumanReview('CONCURRENT_HUMAN_WITHDRAWAL_FAILED');
    return 'stop';
  }
  if (agent === 'stopped') { return 'stop'; }
  if (tests.verdict === 'failed') { await describeJointRepair(context, round, tests, agent); }
  return 'joined';
}

/** Parallix owns the configured integration run; the agent may still diagnose with focused checks. */
export const TESTS_REPAIR_VERIFICATION = 'Parallix runs the configured integration verification after you submit; do not run it yourself. Focused diagnosis of the failing case is fine.';

async function describeJointRepair(context: LoopContext, round: ReviewRound,
  tests: Extract<PolicyTestsOutcome, { kind: 'completed' }>, agent: ConcurrentAgentVerdict): Promise<void> {
  round.jointAgentFindings = agent === 'failed' ? await repairAgentFindings(context, round) : '';
  round.jointRepair = (tests.repairBrief ?? `Integration tests failed on pinned revision ${round.concurrentVerification!.revision}.`)
    + `\n\n${TESTS_REPAIR_VERIFICATION}`
    + (round.jointAgentFindings ? `\n\nJoint agent findings: ${round.jointAgentFindings}` : '');
}

/** Join both automated verdicts, then either preserve the human request or enter one existing repair route. */
export async function settleConcurrentPolicyRound(context: LoopContext, round: ReviewRound,
  agent: ConcurrentAgentVerdict): Promise<ConcurrentRoundSettlement> {
  const concurrent = round.concurrentVerification;
  if (!concurrent) { return null; }
  let tests: PolicyTestsOutcome;
  try { tests = await concurrent.tests; }
  catch (error) {
    await concurrent.withdraw();
    context.ports.output.error(`Concurrent integration tests failed to settle: ${error instanceof Error ? error.message : String(error)}`);
    await context.escalateToHumanReview('CONCURRENT_TESTS_INTERRUPTED');
    return 'stop';
  }
  if (context.ports.preReview.head() !== concurrent.revision) {
    await concurrent.withdraw();
    await context.escalateToHumanReview('CONCURRENT_REVIEW_REVISION_DRIFT');
    return 'stop';
  }
  await reconcileConcurrentHumanFeedback(context, round, concurrent.revision);
  if (round.concurrentHumanFeedbackError) {
    context.ports.output.error(round.concurrentHumanFeedbackError);
    await context.escalateToHumanReview('CONCURRENT_HUMAN_REVIEW_UNAVAILABLE');
    return 'stop';
  }
  if (round.concurrentHumanCorrection) {
    if (tests.kind === 'completed' && tests.verdict === 'failed') { await describeJointRepair(context, round, tests, agent); }
    return 'human-correction';
  }
  if (tests.kind !== 'completed' || tests.verdict === 'cancelled') {
    return await stopForUnsettledTests(context, round, tests);
  }
  return await settleAutomatedJoin(context, round, tests, agent);
}

/** A reviewer infrastructure throw must release, drain and fence every concurrent child before propagating. */
export async function abortConcurrentPolicyRound(context: LoopContext, round: ReviewRound): Promise<void> {
  const concurrent = round.concurrentVerification;
  if (!concurrent) { return; }
  try { await concurrent.tests; }
  catch (error) { context.ports.output.error(`Concurrent integration tests failed while reviewer cleanup ran: ${error instanceof Error ? error.message : String(error)}`); }
  await concurrent.withdraw();
}
