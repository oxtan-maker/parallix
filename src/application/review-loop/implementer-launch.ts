import { agentFamily } from '../../domain/agents.js';
import { WorkflowOwnershipError } from '../../domain/workflow-operation.js';
import { isBoundedCommandExit } from '../command-exit.js';
import { isReviewActionLimitReached } from './action-limit.js';
import { consumeImplementerOutput, selectedResponseAuthority, stopForInvalidImplementerContract, type Disposition } from './implementer-response.js';
import { stopOnResponseStorageFailure } from './pending-response.js';
import { adoptLaunchedAgent, type LoopContext, type ReviewRound } from './round.js';

type Launch = Awaited<ReturnType<LoopContext['ports']['agents']['launch']>>;

/** Launch act-on-review. Any failure up to its recorded result reports a launch failure and reconciles a submitted answer. */
export async function runImplementerLaunch(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition): Promise<'stop' | null> {
  const { ports, identities } = context;
  context.emit({ kind: 'implementer-launching', attempt: round.attempt, implementer: identities.implementer });
  try {
    if (disposition.response) { disposition.responseAuthority = await selectedResponseAuthority(context); }
    const launch = await ports.agents.launch({ role: 'implementer', agent: identities.implementer,
      exclude: [identities.reviewer], prompt: { ...round.promptFacts(reviewState), responseId: disposition.response?.id } });
    const result = launch?.result;
    if (!result?.error || disposition.response) { await recordImplementerLaunchResult(context, disposition, launch); }
    if (disposition.response && result?.invalidContract) {
      return await stopForInvalidImplementerContract(context, round, reviewState, disposition, result.invalidContract);
    }
    if (result?.error) { return await stopAfterLaunchFailure(context, round, reviewState, disposition, result.error); }
  } catch (error) {
    if (isControlSignal(error)) { throw error; }
    return await stopAfterLaunchFailure(context, round, reviewState, disposition, error);
  }
  context.emit({ kind: 'implementer-completed', attempt: round.attempt, implementer: identities.implementer });
  return null;
}

/** Read the answer of a completed launch. A storage failure stops with the answer kept for the next resume. */
export async function consumeLaunchedResponse(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition): Promise<'stop' | null> {
  try {
    return await consumeImplementerOutput(context, round, reviewState, disposition);
  } catch (error) {
    if (!disposition.response || isControlSignal(error)) { throw error; }
    return stopOnResponseStorageFailure(context, disposition.response.id, error);
  }
}

/** Lost ownership and an exhausted action budget are decisions of their own owners, not launch failures. */
function isControlSignal(error: unknown): boolean {
  return isBoundedCommandExit(error) || error instanceof WorkflowOwnershipError || isReviewActionLimitReached(error);
}

async function stopAfterLaunchFailure(context: LoopContext, round: ReviewRound, reviewState: unknown,
  disposition: Disposition, error: unknown): Promise<'stop'> {
  const message = error instanceof Error ? error.message : String(error);
  context.emit({ kind: 'implementer-launch-failed', implementer: context.identities.implementer, message });
  if (disposition.response) {
    try {
      await consumeImplementerOutput(context, round, reviewState, disposition, true);
    } catch (failure) {
      if (isControlSignal(failure)) { throw failure; }
      return stopOnResponseStorageFailure(context, disposition.response.id, failure);
    }
  }
  context.exit(1);
  return 'stop';
}

async function recordImplementerLaunchResult(context: LoopContext, disposition: Disposition, launch: Launch): Promise<void> {
  const { ports, state, identities } = context;
  const initialAgent = identities.implementer;
  const actualAgent = await adoptLaunchedAgent(context, 'implementer', initialAgent, launch);
  if (actualAgent !== initialAgent && disposition.responseAuthority) {
    disposition.responseAuthority.assignee = agentFamily(actualAgent);
    disposition.responseAuthority.implementer = agentFamily(actualAgent);
  }
  const result = launch?.result;
  disposition.implementerExited = result?.status === 0
    || Boolean(disposition.response && typeof result?.status === 'number' && !result.invalidContract);
  await ports.agents.recordStage('implementer', state, identities, launch);
}
