import type { AgentBlockRoute } from '../../domain/agents.js';

export interface AgentBlockEntry {
  readonly agent: string;
  readonly blocked: boolean;
  readonly until?: string;
  readonly reason?: string;
  readonly route?: AgentBlockRoute;
}

export interface AgentBlocklistRepository {
  findAll(): Promise<readonly AgentBlockEntry[]>;
  findByAgent(_agent: string, _route?: AgentBlockRoute): Promise<AgentBlockEntry | undefined>;
  save(_entry: AgentBlockEntry): Promise<void>;
  deleteByAgent(_agent: string, _route?: AgentBlockRoute): Promise<void>;
  clear(): Promise<void>;
}
