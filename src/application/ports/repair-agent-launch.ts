import type { AgentLaunchResult } from './agent-launch-result.js';

/** The repair kernel's agent-launch boundary, supplied by composition. */
export interface ReboundLaunchOptions extends Record<string, unknown> {
  prompt: string | ((agent: string) => string);
  agent?: string;
  agentRoute?: import('../../domain/agents.js').AgentRoute;
  worktree?: string;
  slug?: string;
  role?: string;
  exclude?: string[];
  pinnedAgent?: boolean;
  sessionPolicy?: import('../../domain/session.js').SessionLaunchPolicy;
}

/** Minimal launch port: the kernel never imports the agents adapter. */
export type ReboundStartAgent = (
  _step: string,
  _options: ReboundLaunchOptions,
) => Promise<AgentLaunchResult | null | undefined>;

/** Rechecked after preparation/capacity waits, immediately before a provider launch. */
export interface AgentLaunchAdmission { assert(): Promise<void> }
