import type { ApplicationError } from './contracts.js';
import type { ExecutionActivitySnapshot } from '../domain/execution-activity.js';

/**
 * Settlement's retained-blocker classification: which retained blocker, if any,
 * a workflow operation's settlement persists, and whether an outcome is the
 * executor's generic process exit. Cause-free exit frames never displace a
 * retained refusal (PX-0109).
 */

/**
 * The producer's status token. The public exit observer admits any truthy
 * number, so a bounded exit may carry a signed, decimal, exponential or
 * Infinity value, and those status-only frames name no cause either
 * (PX-0109).
 */
const PRODUCER_EXIT_STATUS = String.raw`-?(?:\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|Infinity)`;

export function genericWorkflowExit(error: ApplicationError | undefined): boolean {
  const reason = error?.failureReason;
  return reason?.version === 1 && reason.code === 'process-failed' && reason.source === 'process'
    && reason.context?.workflowOperationExit === true;
}

export function actionableBlocker(snapshots: readonly ExecutionActivitySnapshot[], operationId: string,
  outcome: ApplicationError | undefined): string | null {
  const snapshot = snapshots.find(item => item.operationId === operationId);
  // A whitespace-only reason names nothing: excluding it before selection
  // keeps the baseline's null for a blank reason instead of writing an empty
  // blocker over the outcome (PX-0109).
  const blocked = [...(snapshot?.frames ?? [])].reverse()
    .filter(frame => frame.event.state === 'blocked' && !!frame.event.blockedReason?.trim());
  // Cause-free exit frames name no reason: the executor's own generic marker,
  // the use-case observers' "<summary> exited with status N" form, and nested
  // status translations re-publishing an inner exit status behind the producer
  // prefix. A concrete retained blocker always wins; a cause-free frame only
  // settles the outcome when the outcome itself carries no cause. A command's
  // published refusal keeps its attribution even in an "exited with status N"
  // form, including a reason-bearing "exited with status N: cause" refusal
  // whose cause is not itself a nested status translation (PX-0109).
  const concrete = blocked.find(frame => !statusOnlyExitFrame(frame.event.blockedReason!, frame.event.summary));
  if (concrete) { return concrete.event.blockedReason!.trim(); }
  // The accepted producer representation covers the observer's truthy-number
  // statuses (signed, decimal, exponential, Infinity): a bounded exit may
  // carry -1, 1.5 or 1e-7, and those status-only frames name no cause either.
  const genericOutcome = new RegExp(`^Workflow exited with status ${PRODUCER_EXIT_STATUS}$`).test(outcome?.message?.trim() ?? '');
  if (!genericOutcome) { return null; }
  return blocked.find(frame => statusOnlyExitFrame(frame.event.blockedReason!, frame.event.summary))?.event.blockedReason?.trim() || null;
}

/**
 * A cause-free "... exited with status N" frame. The producer form is the
 * event's own summary followed by the exit status (plus the executor's
 * standalone generic form); a reason-bearing refusal appends ": cause" after
 * the status and never matches the complete producer form. The observer appends
 * the suffix whenever a reason is truthy, so an empty or whitespace-only reason
 * suffix names no cause and matches here too, while a real suffix keeps the
 * frame's concrete attribution (PX-0109). Phrase position, whitespace and line
 * structure must not decide: a claimed summary can contain
 * the exit phrase, carry trailing whitespace, be multi-line, or be empty
 * (PX-0109). The match runs on the raw reason — trimming first would consume
 * the separator space an empty summary needs — and both sides are then
 * normalized consistently. The empty-suffix rule holds for the standalone
 * generic form too: a frame whose summary is not "Workflow" still names no
 * cause when its reason is the complete standalone form with an empty suffix
 * (PX-0109). The status accepts the producer's truthy-number
 * forms: the public exit observer admits any truthy number, so a bounded exit
 * may carry -1, 1.5 or 1e-7, and those frames name no cause either (PX-0109).
 * A nested status translation names no cause either, but only when it is
 * positively recognised: "Integration failed: " is a catch-all error wrapper,
 * so the connector alone proves nothing. Only the complete delegated Review
 * status form that continueIntegrationVerification re-publishes after it -
 * "Review verification for <slug> exited with status N." - names no cause
 * (PX-0109 F107, F109, F110). Every other nested status composition keeps its
 * concrete attribution, including a wrapped concrete error that happens to end
 * in a status: a separator cannot prove a diagnostic, because the executor's
 * "; " join builds the outcome message, not the frame reason (PX-0109 F108, F109).
 */
function statusOnlyExitFrame(blockedReason: string, summary: string | null | undefined): boolean {
  // String.raw keeps the period and whitespace escapes intact: a cooked
  // template would drop their backslashes, and the status-only suffix —
  // including trailing whitespace the activity port preserves — would no
  // longer match the complete producer form (PX-0109). The optional colon
  // admits the observer's empty or whitespace-only reason suffix, which names
  // no cause; a real reason suffix still fails the match and stays concrete.
  const match = new RegExp(String.raw`^(.*) exited with status ${PRODUCER_EXIT_STATUS}\.?:?\s*$`, 's').exec(blockedReason);
  if (!match) { return false; }
  if (match[1].trim() === (summary ?? '').trim()) { return true; }
  if (new RegExp(String.raw`^Workflow exited with status ${PRODUCER_EXIT_STATUS}\.?:?$`).test(blockedReason.trim())) { return true; }
  // Positive recognition of the integration-failure status translation
  // (PX-0109 F107, F109, F110): "Integration failed: " is a catch-all error
  // wrapper, so the connector alone cannot prove a status translation. Only
  // the complete delegated Review status form continueIntegrationVerification
  // re-publishes after it - "Review verification for <slug> exited with status
  // N." - names no cause. Every other nested composition keeps its concrete
  // attribution, including a wrapped concrete error that happens to end in a
  // status: the executor's "; " join builds the outcome message, not the frame
  // reason, so neither a separator nor the wrapper can prove a diagnostic.
  const claimed = (summary ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(String.raw`^${claimed} exited with status ${PRODUCER_EXIT_STATUS}: Integration failed: Review verification for \S+ exited with status ${PRODUCER_EXIT_STATUS}\.?\s*$`, 's').test(blockedReason);
}