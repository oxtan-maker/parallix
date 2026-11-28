import { missionId } from '../../domain/mission.js';
import { currentReviewRound } from '../../domain/review.js';
import type { PolicyTestsOutcome } from '../ports/verification-policy.js';
import type { PolicyRoundPlan } from '../verification-policy/policy-artifact.js';
import { observeHumanReviewStart } from './review-start-observation.js';
import { durableRoundMoved, type LoopContext, type ReviewRound } from './round.js';
import { effectiveReviewActionLimit, ReviewActionLimitReached, startReviewAction } from './action-limit.js';

export type ConcurrentAgentVerdict = 'passed' | 'failed' | 'stopped';
/**
 * `joined` hands the settled round to the policy scheduler, `red-join` returns a failed join to it,
 * `repaired` resumes the successor round opened by a verified changed-patch repair.
 */
export type ConcurrentRoundSettlement = 'joined' | 'red-join' | 'repaired' | 'retained' | 'human-correction' | 'stop' | null;

function handoffReason(outcome: Extract<PolicyTestsOutcome, { kind: 'human-handoff' }>): string {
  return `CONCURRENT_TESTS_${outcome.reason.toUpperCase().replaceAll('-', '_')}`;
}

async function joinedAgentFindings(context: LoopContext, round: ReviewRound): Promise<string> {
  let findings: readonly { id: string; summary: string }[] = round.blockingFindings;
  if (findings.length === 0 && context.ports.missionStore) {
    const loaded = await context.ports.missionStore.load(missionId(context.slug));
    if (loaded.kind === 'found' && loaded.mission.review) {
      const decision = currentReviewRound(loaded.mission.review).decision;
      findings = decision?.kind === 'changes-requested' ? decision.findings : [];
    }
  }
  return findings.map(finding => `${finding.id}: ${finding.summary}`).join('; ');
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
 * The human request is durable before either automated mechanism starts. Tests may record a red
 * verdict immediately, but their repair owner waits until the agent verdict joins it.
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
  let settleAgent = (_verdict: ConcurrentAgentVerdict) => {};
  const agentVerdict = new Promise<ConcurrentAgentVerdict>(resolve => { settleAgent = resolve; });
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
  const tests = actions.runConcurrentTests(async () => {
    if (!await withdraw()) { throw new Error('Concurrent human review withdrawal could not be fenced.'); }
  },
    async testedRevision => testedRevision === revision,
    async testedRevision => {
      if (testedRevision !== revision) { return false; }
      const agent = await agentVerdict;
      if (agent === 'stopped') { return true; }
      const selected = await actions.select({ missionId: missionId(context.slug), revision });
      context.selectionFailure ??= selected.failure;
      await reconcileConcurrentHumanFeedback(context, round, revision);
      // Preserve a submitted request for the shared repair. An unreadable provider
      // also keeps the gate owner from withdrawing the request or starting work.
      if (round.concurrentHumanCorrection || round.concurrentHumanFeedbackError) { return true; }
      // A passing agent leg leaves the gate owner to repair only when policy selected that action.
      // When both legs fail, leave their findings together for the review loop.
      return agent !== 'passed' || selected.action !== 'repair-tests';
    }, revision);
  round.concurrentVerification = { plan, revision, tests, settleAgent, withdraw };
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
  if (tests.verdict === 'failed' && !tests.retryWithoutRepair) { return 'red-join'; }
  if (tests.verdict === 'failed') { await describeJointRepair(context, round, tests, agent); }
  return 'joined';
}

async function describeJointRepair(context: LoopContext, round: ReviewRound,
  tests: Extract<PolicyTestsOutcome, { kind: 'completed' }>, agent: ConcurrentAgentVerdict): Promise<void> {
  const findings = agent === 'failed' ? await joinedAgentFindings(context, round) : '';
  round.jointRepair = (tests.repairBrief ?? `Integration tests failed on pinned revision ${round.concurrentVerification!.revision}.`)
    + (findings ? ` Joint agent findings: ${findings}` : '');
}

async function settleGateOwnedRepair(context: LoopContext, round: ReviewRound,
  tests: PolicyTestsOutcome): Promise<ConcurrentRoundSettlement> {
  if (tests.kind !== 'completed' || tests.verdict !== 'failed' || tests.retryWithoutRepair) { return null; }
  if (tests.repairRoute?.route === 'retained') { return 'retained'; }
  if (tests.repairRoute?.route === 'exhausted') {
    return await stopForUnsettledTests(context, round, {
      kind: 'human-handoff', reason: 'repair-exhausted',
      detail: tests.repairRoute.diagnostic ?? 'The integration gate repair budget is exhausted.',
    });
  }
  if (!await durableRoundMoved(context)) { return null; }
  return tests.repairRoute?.route === 'revision-changed' ? 'repaired' : 'stop';
}

/** Join both automated verdicts, then either preserve the human request or enter one existing repair route. */
export async function settleConcurrentPolicyRound(context: LoopContext, round: ReviewRound,
  agent: ConcurrentAgentVerdict): Promise<ConcurrentRoundSettlement> {
  const concurrent = round.concurrentVerification;
  if (!concurrent) { return null; }
  concurrent.settleAgent(agent);
  let tests: PolicyTestsOutcome;
  try { tests = await concurrent.tests; }
  catch (error) {
    await concurrent.withdraw();
    context.ports.output.error(`Concurrent integration tests failed to settle: ${error instanceof Error ? error.message : String(error)}`);
    await context.escalateToHumanReview('CONCURRENT_TESTS_INTERRUPTED');
    return 'stop';
  }
  const repair = await settleGateOwnedRepair(context, round, tests);
  if (repair) { return repair; }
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
  concurrent.settleAgent('stopped');
  try { await concurrent.tests; }
  catch (error) { context.ports.output.error(`Concurrent integration tests failed while reviewer cleanup ran: ${error instanceof Error ? error.message : String(error)}`); }
  await concurrent.withdraw();
}
