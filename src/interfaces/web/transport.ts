/**
 * transport.ts — the versioned, JSON-safe wire contract between the local
 * web host (ADR 0054) and a future browser client (ADR 0055).
 *
 * This module is the board-to-browser boundary. It projects existing
 * application read models — `BoardProjection`, mission activity, action
 * availability, and typed command outcomes — into plain-data DTOs and
 * validates parsed payloads. It is pure: no node builtins, no network, no
 * React, no filesystem. Every special value that raw `JSON.stringify` would
 * collapse (`Infinity`, `undefined`, `Error`, `Set`, `Map`, `BigInt`,
 * non-finite numbers) is either encoded explicitly or rejected fail-closed.
 *
 * The wire vocabulary distinguishes what the domain distinguishes:
 *   - an indefinite agent block is a tagged `indefinite` duration, never `null`
 *   - `runningSessions` is a confirmed count (`0` observed none, `n` observed n),
 *     omitted only before an execution reader ran
 *   - mission work keeps live / unknown / stale / blocked / idle
 *   - an action is `enabled`, `ineligible` (lane/lifecycle), or
 *     `unavailable` (capability not integrated) — the server decides, the
 *     client never evaluates the capability registry or lane rules
 *   - optional means omitted, nullable means `null`; the two never collapse
 *
 * The exact HTTP response shape is owned by the transport mission; this
 * contract only defines the payload and its validated states.
 */


export { WEB_TRANSPORT_VERSION, SUPPORTED_WEB_TRANSPORT_VERSIONS, isInvalidWebCommandRequest, WebTransportError } from './transport-types.js';
export type { WebTransportVersion, WebBoardLane, WebBoardCommandKind, WebCommandActionState, WebGateState, WebWorkCertainty, WebAttentionReasonKind, WebTerminalStatus, WebErrorKind, WebEvidenceSource, WebDurationMs, WebMissionWork, WebCoordinatorEvidence, WebMissionActivity, WebCommandAction, WebPullRequestReference, WebReviewRoundSummary, WebReviewRoundDetail, WebGoalCheckRow, WebCheckpointSummary, WebCheckpointEvidence, WebMissionCard, WebStage, WebAttentionItem, WebOperationLogEntry, WebAgentAvailability, WebSourceFact, WebBoardMetrics, WebBoardAnalytics, WebBoardSnapshot, WebProjectionFreshness, WebMissionDetail, WebFlowStatistics, WebFlowWindow, WebFlowLane, WebFlowNodeId, WebFlowEdge, WebFlowNode, WebFlowTimeRow, WebCommandError, WebCommandResult, WebProgressEvent, WebCommandRequestKind, WebCommandRequest, WebCommandRequestValidation, WebTransportErrorCode } from './transport-types.js';
export { BOARD_COMMAND_KINDS, toWebBoardSnapshot, toWebBoardAnalytics, toWebMissionDetail, toWebCommandResult, toWebProgressEvent } from './transport-projection.js';
export type { WebTransportValidation } from './transport-validation-primitives.js';
export { validateWebBoardSnapshot, validateWebBoardAnalytics, validateWebMissionDetail, validateWebCommandResult, validateWebCommandRequest, validateWebProgressEvent, validateWebStreamError } from './transport-validators.js';
/**
 * transport.ts — the versioned, JSON-safe wire contract between the local
 * web host (ADR 0054) and a future browser client (ADR 0055).
 *
 * This module is the board-to-browser boundary. It projects existing
 * application read models — `BoardProjection`, mission activity, action
 * availability, and typed command outcomes — into plain-data DTOs and
 * validates parsed payloads. It is pure: no node builtins, no network, no
 * React, no filesystem. Every special value that raw `JSON.stringify` would
 * collapse (`Infinity`, `undefined`, `Error`, `Set`, `Map`, `BigInt`,
 * non-finite numbers) is either encoded explicitly or rejected fail-closed.
 *
 * The wire vocabulary distinguishes what the domain distinguishes:
 *   - an indefinite agent block is a tagged `indefinite` duration, never `null`
 *   - `runningSessions` is a confirmed count (`0` observed none, `n` observed n),
 *     omitted only before an execution reader ran
 *   - mission work keeps live / unknown / stale / blocked / idle
 *   - an action is `enabled`, `ineligible` (lane/lifecycle), or
 *     `unavailable` (capability not integrated) — the server decides, the
 *     client never evaluates the capability registry or lane rules
 *   - optional means omitted, nullable means `null`; the two never collapse
 *
 * The exact HTTP response shape is owned by the transport mission; this
 * contract only defines the payload and its validated states.
 */

// ---------------------------------------------------------------------------
// Version
// ---------------------------------------------------------------------------

export { isCreateMissionBody, validateWebCreateMissionRequest } from './transport-create-mission.js';
export type { WebCreateMissionRequest, WebCreateMissionValidation } from './transport-create-mission.js';

export const WEB_CODEX_RUNTIME_BLOCK_PATH = '/api/agents/codex/runtime-block/clear';
export const WEB_AGENT_RUNTIME_BLOCK_PATH = '/api/agents/runtime-block/clear';

export interface WebAgentBlockTarget {
  readonly family: string;
  readonly route?: import('../../domain/agents.js').AgentBlockRoute;
}

export interface WebAgentBlockClearRequest extends WebAgentBlockTarget {
  readonly confirm: true;
}
