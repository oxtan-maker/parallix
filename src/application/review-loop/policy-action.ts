import { missionId } from '../../domain/mission.js';
import { currentReviewIntervention, currentReviewRound, reviewStatus, type Review } from '../../domain/review.js';
import type { PolicyActionPort, PolicyTestsOutcome, RetainedTestsFailure } from '../ports/verification-policy.js';
import { agentReviewCoversRevision } from '../approval-coverage.js';
import { recordedTestsRepairRecheckFailure } from '../integrate/test-repair-checkpoints.js';
import type { PolicyActionName } from '../verification-policy/policy-artifact.js';
import { durableRoundMoved, operatorOverridesRound, repairAgentFindings, stopIfControllerSuperseded, type LoopContext, type ReviewRound } from './round.js';
import { stopOnSubmittedHandoffDrift } from './completed-repair-handoff.js';
import { startReviewAction } from './action-limit.js';
import { startConcurrentPolicyRound, TESTS_REPAIR_VERIFICATION } from './concurrent-policy-round.js';
import { beginHumanTurn } from './reviewer-outcome.js';
import { runImplementerPhase, stopTestsRepair } from './implementer-phase.js';

/**
 * How a policy-selected integration-test action ended for the loop:
 * `none` means the policy started no work, `ran` means the check passed and the
 * policy chooses again, `repair` dispatches the existing fixing round, and
 * `stop` ends this entry.
 */
export type PolicyTestsStep = 'none' | 'agent' | 'ran' | 'repaired' | 'repair' | 'repair-tests' | 'stop';
export type PreparedPolicyRound = 'concurrent' | 'replan' | 'agent' | 'stop';

function schedulableRevision(context: LoopContext): string | null {
  return context.dryRun ? null : context.ports.preReview.head();
}

/** All policy selections after a repair handoff use the submitted candidate binding. */
async function selectForCandidate<T>(context: LoopContext, revision: string, round: number, select: () => Promise<T>): Promise<T | null> {
  return await stopOnSubmittedHandoffDrift(context, revision, round) ? null : await select();
}

/** Named escalation prefix for a tests action that needs a human; the suffix is its typed handoff reason. */
export const TESTS_ACTION_HANDOFF = 'TESTS_ACTION';

/** Run the integration tests when the active policy selects them. */
export async function runPolicyTestsAction(context: LoopContext, afterRound = false,
  round = context.state.round, reviewedRevision?: string | null): Promise<PolicyTestsStep> {
  const { ports, slug } = context;
  context.selectedRepair = undefined;
  // Start from the judged revision after a verdict. If the tests executor rebased
  // and settled a pass on the current head, continue from that exact receipt.
  const head = schedulableRevision(context);
  const revision = afterRound && (context.policyTestsRevision ?? context.testsPassedRevision) !== head ? reviewedRevision ?? head : head;
  const window = await stepBeforeSelection(context, revision, round, afterRound);
  if (typeof window === 'string') { return window; }
  const selection = await selectForCandidate(context, revision!, round, () =>
    ports.policyActions!.select({ missionId: missionId(slug), revision: revision! }));
  if (!selection) { return 'stop'; }
  if (selection.action?.startsWith('repair-') && window.review) {
    context.selectedRepair = { round: currentReviewRound(window.review), head };
  }
  return dispatchPolicySelection(context, selection, revision!);
}

async function dispatchPolicySelection(context: LoopContext, selection: Awaited<ReturnType<PolicyActionPort['select']>>,
  revision: string): Promise<PolicyTestsStep> {
  context.selectionFailure = selection.failure;
  context.selectedAction = selection.action;
  if (selection.action === 'tests') { return await runSelectedTests(context, revision); }
  if (selection.action === 'repair-tests') {
    const recheckRunId = await approvedTestsRecheck(context, revision);
    if (recheckRunId) {
      return await runApprovedTestsRecheck(context, revision, recheckRunId);
    }
    context.selectedTestsRepairRevision = revision;
    return 'repair-tests';
  }
  return await routeSelectedAction(context, selection.action);
}

async function currentApprovedMission(context: LoopContext, revision: string) {
  const { ports, state, slug } = context;
  const loaded = await ports.missionStore?.load(missionId(slug));
  if (loaded?.kind !== 'found') { return null; }
  const { mission } = loaded;
  if (!mission.review || currentReviewRound(mission.review).number !== state.round || ports.preReview.head() !== revision) { return null; }
  const coverage = ports.preReview.approvalCoverage?.(mission.review) ?? null;
  return agentReviewCoversRevision(mission.review, revision, coverage) ? mission : null;
}

async function approvedTestsRecheck(context: LoopContext, revision: string): Promise<string | null> {
  if (context.state.phase !== 'approved') { return null; }
  const mission = await currentApprovedMission(context, revision);
  if (!mission || currentReviewIntervention(mission.review)) { return null; }
  const failure = context.ports.policyActions?.retainedTestsFailure?.(revision);
  return failure?.kind === 'ready' && !recordedTestsRepairRecheckFailure(mission, context.ports.worktree, revision, failure)
    ? failure.runId : null;
}

function runApprovedTestsRecheck(context: LoopContext, revision: string, runId: string): Promise<PolicyTestsStep> {
  context.selectedAction = 'tests';
  return runSelectedTests(context, revision, runId);
}

/** What is decided before the policy is asked: an explicit command, no policy services, or a closed window. */
async function stepBeforeSelection(context: LoopContext, revision: string | null, round: number,
  afterRound: boolean): Promise<PolicyTestsStep | PolicySchedulingWindow> {
  const actions = context.ports.policyActions;
  // An explicit recovery command owns only the stopped round it admitted, and only while that round still
  // has a review action to authorize: an approved round asks what comes next, which is the policy's decision,
  // unless a correction reopens it. The prepared successor is selected through runPreparedPolicyRound below.
  if (!afterRound && operatorOverridesRound(context, round)
    && (context.state.phase !== 'approved' || await humanCorrectionPending(context, round))) { return 'agent'; }
  if (!actions && !context.dryRun) { return policyUnavailable(context); }
  // A closed scheduling window decides nothing. A dry run still shows the round it would run, because it
  // starts no work; any other entry stops rather than scheduling a round the policy could not select.
  const window = await policySchedulingWindow(context, revision);
  if (!window) { return context.dryRun ? 'agent' : 'none'; }
  return await humanCorrectionPending(context, round) ? 'agent' : window;
}

/** Start the selected tests once and settle their outcome. */
async function runSelectedTests(context: LoopContext, revision: string,
  recheckRunId?: string): Promise<PolicyTestsStep> {
  const { ports, slug } = context;
  const actions = ports.policyActions!;
  // A completed check is evidence, not a repeating action: re-selecting tests for the revision that
  // already passed in this entry dispatches nothing new, so the policy cannot spin on its own result.
  if (context.testsPassedRevision === revision) {
    ports.output.log(`Integration tests already passed for ${slug} on ${revision}; the policy selects again.`);
    return 'none';
  }
  if (!await startReviewAction(context, 'tests', `tests:${revision}:${context.actionCount + 1}`, revision)) { return 'stop'; }
  let replannedRevision: string | undefined;
  let handoffDrifted = false;
  const outcome = await actions.runTests(async head => {
    const selected = await selectForCandidate(context, head, context.state.round, async () => {
      const again = await actions.select({ missionId: missionId(slug), revision: head });
      context.selectionFailure ??= again.failure;
      if (recheckRunId && head === revision) {
        return again.action === 'repair-tests'
          && !await stopIfControllerSuperseded(context, 'test repair recheck')
          && await approvedTestsRecheck(context, head) === recheckRunId;
      }
      if (!recheckRunId && again.action === 'tests') { return true; }
      // A retained recheck belongs to the old revision. Replan on the new
      // head so a fresh tests action never inherits that recheck's receipts.
      replannedRevision = head;
      return false;
    });
    handoffDrifted = selected === null;
    return selected ?? false;
  }, { retainedFailedRunId: recheckRunId });
  if (handoffDrifted) { return 'stop'; }
  // The tests took time: an empty reading is stale, while unconsumed feedback must still reach the round.
  if (context.reconciledFeedback === null) { context.reconciledFeedback = undefined; }
  if (outcome.kind === 'not-selected') {
    if (replannedRevision && !context.selectionFailure) {
      context.policyTestsRevision = replannedRevision;
      return 'ran';
    }
    if (context.selectionFailure) { return await routeSelectedAction(context, null); }
  }
  return await settleTestsAction(context, outcome, revision, recheckRunId);
}

/** Deliver the retained failure to the same implementer that answers review findings. */
export async function runSelectedTestsRepair(context: LoopContext, round: ReviewRound, reviewState: unknown) {
  const { ports, slug, selectedTestsRepairRevision: revision } = context;
  const actions = ports.policyActions!;
  if (!revision || schedulableRevision(context) !== revision) {
    return await stopTestsRepair(context, 'STALE', `The candidate changed before test repair for ${slug}.`);
  }
  const failure = actions.retainedTestsFailure?.(revision);
  if (!failure) { return await stopTestsRepair(context, 'MISSING', `Retained integration failure evidence is unavailable for ${slug}.`); }
  if (failure.kind !== 'ready') {
    return await stopTestsRepair(context, failure.kind === 'stale' ? 'STALE' : 'MISSING', failure.detail);
  }
  if (await bindApprovedTestsRepair(context, round, revision, failure.failedGate)) { return 'stop' as const; }
  round.testsRepairRevision = revision;
  const findings = round.jointAgentFindings || await repairAgentFindings(context, round);
  if (await stopIfControllerSuperseded(context, 'test repair preparation')) { return 'stop' as const; }
  const checkpoints = await openSelectedTestRepair(context, round, failure, revision);
  if (checkpoints === null) { return 'stop' as const; }
  round.jointRepair = failure.brief + checkpoints + `\n\n${TESTS_REPAIR_VERIFICATION}` + (findings ? `\n\nJoint agent findings: ${findings}\nInclude --finding TESTS --fixed "<evidence>" with your answers to every outstanding finding in one px resolve command.` :
    `\n\nFor a tests-only repair, submit the response with px resolve --slug ${slug} --actor ${context.identities.implementer} --finding TESTS --fixed "<evidence>".`);
  allowApprovedTestsRecheck(context, round, revision, failure.runId, findings);
  return await runPreparedTestsRepair(context, round, reviewState, revision, failure.runId);
}

async function runPreparedTestsRepair(context: LoopContext, round: ReviewRound, reviewState: unknown, revision: string, runId: string) {
  const result = await runImplementerPhase(context, round, reviewState);
  if (result !== 'repaired' || !round.testsRecheckAccepted) { return result; }
  const rechecked = await runApprovedTestsRecheck(context, revision, runId);
  if (rechecked === 'ran') { return 'approved' as const; }
  return rechecked === 'repaired' ? rechecked : 'stop' as const;
}

async function bindApprovedTestsRepair(context: LoopContext, round: ReviewRound, revision: string,
  failedGate: Extract<RetainedTestsFailure, { kind: 'ready' }>['failedGate']): Promise<'stop' | undefined> {
  if (context.state.phase !== 'approved') { return; }
  if (!context.ports.policyActions?.completeApprovedTestsRepair) {
    return await stopTestsRepair(context, 'REFUSED', `Approved test repair authority is unavailable for ${context.slug}.`);
  }
  round.approvedTestsRepair = { round: round.attempt, testedRevision: revision, failedGate };
}

function allowApprovedTestsRecheck(context: LoopContext, round: ReviewRound, revision: string, runId: string,
  findings: string): void {
  if (!round.approvedTestsRepair || !round.testsRepairRunId) { return; }
  if (!findings) {
    round.jointRepair += '\nIf the approved revision needs only a recheck, keep HEAD unchanged and submit TESTS after recording the evidence. The policy runs the recheck.';
  }
  round.validateTestsRecheck = async () => {
    const mission = await currentApprovedMission(context, revision);
    if (!mission || currentReviewIntervention(mission.review)) { throw new Error(`The approval no longer covers ${revision}.`); }
    const retained = context.ports.policyActions!.retainedTestsFailure?.(revision);
    if (retained?.kind !== 'ready' || retained.runId !== runId) {
      throw new Error(`Retained test run ${runId} no longer covers ${revision}.`);
    }
    const rejection = recordedTestsRepairRecheckFailure(mission, context.ports.worktree, revision, retained);
    if (rejection) { throw rejection; }
  };
}

async function openSelectedTestRepair(context: LoopContext, round: ReviewRound,
  failure: Extract<RetainedTestsFailure, { kind: 'ready' }>, revision: string): Promise<string | null> {
  const { ports, slug } = context;
  try {
    const refs = await ports.policyActions!.openTestsRepair?.(failure, revision);
    if (refs === undefined) { return ''; }
    if (!refs.length) {
      ports.output.log(`Integration repair ${failure.runId} already handed off for verification. Reload px status ${slug}.`);
      return null;
    }
    round.testsRepairRunId = failure.runId;
    return `\n\nRecord fix evidence for each failed gate before submitting the repair.\n${refs.map(ref =>
      `${ref.name} — ${ref.gateKey}\npx checkpoint record --name ${ref.name} --criterion "<exact success criterion>" --evidence "<reference>" --next "<next action>"`).join('\n')}`;
  } catch (error) {
    await stopTestsRepair(context, 'REFUSED', String(error));
    return null;
  }
}

/**
 * Own the policy decision after rebase and gate setup pinned a reviewable revision.
 * A concurrent plan takes precedence; absent one, the serial tests choice may
 * replan. An unavailable selection stops the round.
 */
export async function runPreparedPolicyRound(context: LoopContext, round: ReviewRound): Promise<PreparedPolicyRound> {
  const actions = context.ports.policyActions;
  const revision = round.verifiedRevision;
  if (!await policySchedulingWindow(context, revision)) {
    // A dry run schedules nothing yet still shows the round it would run; any other closed scheduling
    // window decides nothing, and an entry that cannot ask the policy starts no automatic round at all.
    return context.dryRun ? 'agent' : 'stop';
  }
  if (!actions || !revision) { return 'stop'; }
  return await selectForCandidate(context, revision, round.attempt, () => selectPreparedAction(context, round, actions, revision)) ?? 'stop';
}

async function selectPreparedAction(context: LoopContext, round: ReviewRound, actions: PolicyActionPort,
  revision: string): Promise<PreparedPolicyRound> {
  const planned = await startPlannedRound(context, round, actions, revision);
  const plannedOutcome = await preparedPlanOutcome(context, planned);
  if (plannedOutcome) { return plannedOutcome; }
  // The explicit command still owns its requested agent action when this policy has no concurrent plan.
  // A selected plan takes precedence because it contains that agent leg plus the required tests and human legs.
  if (operatorOverridesRound(context, round.attempt)) { return 'agent'; }

  // A tests choice the executor already declined is not asked again.
  if (context.selectedAction === 'tests') { return 'stop'; }
  const selection = await actions.select({ missionId: missionId(context.slug), revision });
  context.selectionFailure ??= selection.failure;
  if (selection.action === 'tests' || selection.action === 'repair-tests') { return 'replan'; }
  if (selection.action === 'agent' || (selection.action?.startsWith('repair-') ?? false)) { return 'agent'; }
  await routeSelectedAction(context, selection.action);
  return 'stop';
}

async function preparedPlanOutcome(context: LoopContext,
  planned: Awaited<ReturnType<typeof startPlannedRound>>): Promise<PreparedPolicyRound | null> {
  if (planned === 'started') { return 'concurrent'; }
  if (planned === 'stopped') { return 'stop'; }
  if (planned === 'failed') { await routeSelectedAction(context, null); return 'stop'; }
  return null;
}

/** Start the artifact's concurrent round plan when the policy selects one for this revision. */
async function startPlannedRound(context: LoopContext, round: ReviewRound, actions: PolicyActionPort,
  revision: string): Promise<'started' | 'stopped' | 'failed' | 'none'> {
  if (!actions.selectRound || !actions.runConcurrentTests || !actions.withdrawHuman) { return 'none'; }
  const selected = await actions.selectRound({ missionId: missionId(context.slug), revision });
  context.selectionFailure ??= selected.failure;
  if (selected.failure) { return 'failed'; }
  if (!selected.plan) { return 'none'; }
  return await startConcurrentPolicyRound(context, round, selected.plan) ? 'started' : 'stopped';
}

/** Human feedback is read once and handed to the next round, so a policy action never consumes it. */
export async function reconciledHumanFeedback(context: LoopContext) {
  const held = context.reconciledFeedback;
  context.reconciledFeedback = undefined;
  return held !== undefined ? held : await context.ports.humanFeedback.reconcile(context.state);
}

/** A current human change request is newer authority than any policy action: the round routes it to repair first. */
async function humanCorrectionPending(context: LoopContext, round: number): Promise<boolean> {
  // Feedback is reconciled against the persisted round; the next round reads its own once it opens.
  if (round !== context.state.round) { context.reconciledFeedback = undefined; return false; }
  if (context.reconciledFeedback === undefined) { context.reconciledFeedback = await context.ports.humanFeedback.reconcile(context.state); }
  const feedback = context.reconciledFeedback;
  return feedback?.disposition === 'REQUEST_CHANGES' && feedback.state === 'current';
}

/** No policy services means no automatic work: say so instead of ending the entry silently. */
function policyUnavailable(context: LoopContext): Promise<'stop'> {
  return stopPolicyAction(context, `POMDP scheduling is unavailable for ${context.slug}: verification policy services could not be composed.`);
}

/** One eligibility boundary for every policy-controlled scheduling decision. */
interface PolicySchedulingWindow {
  readonly review: Review | null;
}

async function policySchedulingWindow(context: LoopContext, revision: string | null | undefined): Promise<PolicySchedulingWindow | null> {
  const actions = context.ports.policyActions;
  if (!(actions && !context.policyDisabled && !context.dryRun && revision && !actions.rebaseInProgress())) { return null; }
  const loaded = await context.ports.missionStore?.load(missionId(context.slug));
  const review = loaded?.kind === 'found' ? loaded.mission.review : null;
  return currentReviewIntervention(review) ? null : { review };
}

async function routeSelectedAction(context: LoopContext, action: PolicyActionName | null): Promise<PolicyTestsStep> {
  if (action === null) {
    const failure = context.selectionFailure;
    const detail = failure ? ` (${failure.kind}). ${failure.message}` : '.';
    return stopPolicyAction(context, `POMDP could not select verification for ${context.slug}${detail}`);
  }
  if (action === 'agent') { return 'agent'; }
  if (action === 'tests') { return 'none'; }
  if (action.startsWith('repair-')) {
    // A repair selection answers a verdict. The loop dispatches it against the verdict it already
    // holds, or runs the reviewing half that produces one; the selection alone never launches an agent.
    return 'repair';
  }
  if (action === 'human' || action === 'merge') {
    if (action === 'human') {
      await beginHumanTurn(context);
      // task-2894: the loop stops here with no more automatic work. Announce why,
      // instead of ending silently after the review header.
      context.ports.output.emit({ kind: 'human-turn-selected', slug: context.slug,
        reason: `POMDP selected human for ${context.slug}: the automated verification is complete and the landing awaits the operator's human approval.` });
    }
    else if (await promoteApprovedReview(context) && !context.dryRun) { await context.ports.task.mirrorApproved(); }
    return 'stop';
  }
  return 'none';
}

/** Ask the existing lifecycle owner to admit a policy-selected candidate. */
async function promoteApprovedReview(context: LoopContext): Promise<boolean> {
  const store = context.ports.missionStore, lifecycle = context.ports.lifecycle;
  // A loop without Mission authority has no lane to move; the human turn still begins.
  if (!store) { return true; }
  if (!lifecycle) { return false; }
  const loaded = await store.load(missionId(context.slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) { return false; }
  if (loaded.mission.status === 'integration') { return true; }
  if (reviewStatus(loaded.mission.review) !== 'approved') { return false; }
  const round = currentReviewRound(loaded.mission.review), occurredAt = new Date().toISOString();
  const result = await lifecycle.transition({
    operationId: `policy-integration:${context.slug}:round-${round.number}`,
    missionId: loaded.mission.id, expectedVersion: loaded.version,
    capabilities: new Set(['mission:transition']), command: { type: 'approve', review: loaded.mission.review },
    actor: round.reviewer, occurredAt,
    idempotencyKey: `policy-integration:${context.slug}:round-${round.number}`,
  });
  if (result.status === 'completed') { return true; }
  context.ports.output.error(result.error?.message ?? `Policy integration transition failed for ${context.slug}.`);
  context.exit(1);
  return false;
}

async function settleTestsAction(context: LoopContext, outcome: PolicyTestsOutcome, revision: string,
  recheckRunId?: string): Promise<PolicyTestsStep> {
  const { ports, slug } = context;
  switch (outcome.kind) {
    case 'not-selected': return recheckRunId ? stopTestsRecheck(context, recheckRunId) : 'none';
    case 'completed':
      // The receipt keeps its original revision. Suppress repeat dispatch for
      // the candidate the executor actually verified, including by equivalence.
      context.policyTestsRevision = outcome.coveredRevision ?? outcome.evidence?.revision ?? revision;
      ports.output.log(`Policy-selected integration tests ${outcome.verdict} for ${slug}.`);
      if (outcome.verdict === 'passed') { context.testsPassedRevision = context.policyTestsRevision; return 'ran'; }
      // A failed check is evidence for the next selection. A concurrent round move needs a fresh entry.
      if (outcome.verdict === 'failed') {
        if (recheckRunId) { return stopTestsRecheck(context, recheckRunId); }
        return await durableRoundMoved(context) ? 'repaired' : 'ran';
      }
      await context.escalateToHumanReview(`${TESTS_ACTION_HANDOFF}_CANCELLED`);
      return 'stop';
    case 'human-handoff': return await settleTestsHandoff(context, outcome);
  }
}

function stopTestsRecheck(context: LoopContext, runId: string): Promise<'stop'> {
  return stopPolicyAction(context, `The integration recheck for repair ${runId} did not pass for ${context.slug}. Inspect px status ${context.slug}.`);
}

async function stopPolicyAction(context: LoopContext, reason: string): Promise<'stop'> {
  context.ports.output.error(reason);
  await context.ports.output.onAutonomousStop?.(reason);
  context.exit(1);
  return 'stop';
}

async function settleTestsHandoff(context: LoopContext,
  { reason, detail }: Extract<PolicyTestsOutcome, { kind: 'human-handoff' }>): Promise<'repaired' | 'stop'> {
  if (reason === 'stale-approval') {
    const recovered = await context.recoverApprovalAfterPreparation?.();
    if (recovered === 'recovered') { return 'repaired'; }
    if (recovered === 'stop') { return 'stop'; }
  }
  context.ports.output.error(detail);
  if (reason === 'stale-approval' || reason === 'unknown-approval-coverage' || reason === 'unsettled-test-repair') { context.exit(1); return 'stop'; }
  // Another actor owns the action: refuse without escalating a mission nobody abandoned.
  if (reason !== 'concurrent-entry') {
    await context.escalateToHumanReview(`${TESTS_ACTION_HANDOFF}_${reason.toUpperCase().replaceAll('-', '_')}`);
  }
  return 'stop';
}
