import type { InvalidContractBlocker } from '../../domain/rebound-policy.js';

/** What a launched agent run reported; the one launch fact shape the review loop and the repair kernel both read. */
export interface AgentLaunchResult {
  /** The family the launcher actually ran (differs after a capacity fallback). */
  readonly agent?: string | null;
  readonly agentRoute?: import('../../domain/agents.js').AgentRoute;
  /** Primary route retained for reassessment after an authorized substitution. */
  readonly mappedPrimary?: import('../../domain/agents.js').AgentRoute;
  readonly result?: {
    status?: number | null;
    signal?: string | null;
    invalidContract?: InvalidContractBlocker;
    telemetry?: { provider?: string | null; cost_usd?: number } | null;
    stopReason?: string;
    startedAt?: string;
    endedAt?: string;
    [key: string]: unknown;
  } | null;
}

export type AgentLaunchSettlement =
  | { kind: 'returned'; result: AgentLaunchResult | null | undefined }
  | { kind: 'threw'; error: unknown };
