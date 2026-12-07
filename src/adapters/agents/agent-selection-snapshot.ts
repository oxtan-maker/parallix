import { agentPolicyStep, parseAgentRoute, type AgentFamily, type AgentSelectionSnapshot } from '../../domain/agents.js';
import type { AgentSelectionSnapshotPort } from '../../application/domain-ports.js';
import type { AgentBlocklistRepository } from '../../application/ports/agent-blocklist.js';
import { configuredAgentPolicy, readAgentConfig, type AgentConfig } from './agent-config.js';
import { materializeNormalAgentAvailability, probeAgentAvailability, workflowLauncherStatus } from './launcher-selection.js';
import { materializeBlocklistSnapshot } from '../sqlite/blocklist-snapshot.js';
import type { ParallixConfiguration } from '../../application/ports/configuration.js';

type LauncherStatus = { supported: boolean; detail?: string; health?: string; reason?: string };

export interface AgentSelectionSnapshotAdapterOptions {
  readonly blocklistRepo: AgentBlocklistRepository;
  readonly knownAgentFamilies: readonly AgentFamily[];
  readonly worktree?: string;
  readonly configuration?: ParallixConfiguration;
  readonly readConfig?: () => AgentConfig | null;
  readonly launcherStatus?: (_family: AgentFamily) => LauncherStatus;
  readonly now?: () => number;
}

/**
 * Materializes the effectful selection inputs once. Local overrides take
 * precedence over SQLite blocks at the same scope.
 */
export class SqliteAgentSelectionSnapshotAdapter implements AgentSelectionSnapshotPort {
  private readonly blocklistRepo: AgentBlocklistRepository;
  private readonly readConfig: () => AgentConfig | null;
  private readonly launcherStatus: (_family: AgentFamily) => LauncherStatus;
  private readonly now: () => number;

  constructor(private readonly options: AgentSelectionSnapshotAdapterOptions) {
    this.blocklistRepo = options.blocklistRepo;
    this.readConfig = options.readConfig ?? (() => readAgentConfig(undefined, options));
    this.launcherStatus = options.launcherStatus ?? (family => workflowLauncherStatus(family, options.worktree, options.configuration));
    this.now = options.now ?? Date.now;
  }

  async loadAvailability(): Promise<AgentSelectionSnapshot['agents']> {
    return this.availability(this.readConfig(), this.now(), true);
  }

  async load(): Promise<AgentSelectionSnapshot> {
    const capturedAtMs = this.now();
    const config = this.readConfig();
    const { knownAgentFamilies } = this.options;
    const defaultPolicy = configuredAgentPolicy(null, 'active', knownAgentFamilies);
    const steps = Object.fromEntries(Object.keys(config?.steps ?? {}).map(step => [step, configuredAgentPolicy(config, step, knownAgentFamilies)]));
    steps['act-on-review'] = steps[agentPolicyStep('act-on-review')] ?? defaultPolicy;
    return { capturedAtMs, defaultPolicy, steps, agents: await this.availability(config, capturedAtMs) };
  }

  private async availability(config: AgentConfig | null, nowMs: number, includeDefaultRouteBlocks = false) {
    const { configuration, knownAgentFamilies, worktree } = this.options;
    const runtimeBlocklist = materializeBlocklistSnapshot(await this.blocklistRepo.findAll());
    const steps = new Set(['active', ...Object.keys(config?.steps ?? {})]);
    const routes = [...steps].flatMap(step => configuredAgentPolicy(config, step, knownAgentFamilies).eligible).flatMap(key => {
      const route = parseAgentRoute(key);
      return route ? [route.agent, key] : [];
    });
    const agents = materializeNormalAgentAvailability([...new Set([...knownAgentFamilies, ...routes])], config,
      { configuration, worktree, runtimeBlocklist }, nowMs, includeDefaultRouteBlocks);
    return probeAgentAvailability(agents, family => {
      const { supported, reason, detail, health } = this.launcherStatus(family);
      return { available: supported, detail: supported ? null : reason ?? detail ?? health ?? null };
    });
  }
}
