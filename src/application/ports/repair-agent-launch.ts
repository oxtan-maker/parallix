import type { AgentLaunchResult } from './agent-launch-result.js';

/** The repair kernel's agent-launch boundary, supplied by composition. */
export interface ReboundLaunchOptions<PromptResult = string> extends Record<string, unknown> {
  prompt: string | ((_agent: string) => PromptResult);
  agent?: string;
  agentRoute?: import('../../domain/agents.js').AgentRoute;
  worktree?: string;
  slug?: string;
  role?: string;
  repairAssignment?: boolean;
  exclude?: string[];
  sessionPolicy?: import('../../domain/session.js').SessionLaunchPolicy;
}

/** Minimal launch port: the kernel never imports the agents adapter. */
export type ReboundStartAgent = (
  _step: string,
  _options: ReboundLaunchOptions,
) => Promise<AgentLaunchResult | null | undefined>;

/** Rechecked after preparation/capacity waits, immediately before a provider launch. */
export interface AgentLaunchAdmission { assert(): Promise<void> }
