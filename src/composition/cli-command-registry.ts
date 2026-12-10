import { createBootstrapGitBindings } from './git-admission.js';
import { attachWorkflowOperations } from './workflow-operations.js';
import { ownWorkflowCli } from './workflow-cli.js';
import { createCliServiceScope, type CliCommandContext } from './cli-service-scope.js';
import { createAuthoringCommands } from './cli-authoring-commands.js';
import { createLegacyCommands } from './cli-legacy-commands.js';
import { createReadCommands } from './cli-read-commands.js';
import { createLifecycleCommands } from './cli-lifecycle-commands.js';

import type { ParallixConfiguration } from '../application/ports/configuration.js';

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as fmt from '../application/presentation/cli-format.js';

import { packageRoot } from '../adapters/filesystem/package-root.js';
import packageJson from '../../package.json' with { type: 'json' };
import { loadStateMap } from '../adapters/config/state-map.js';
import activeWorkflow from '../adapters/cli/commands/active.js';
import { createActiveCommand } from '../interfaces/cli/active.js';


import configWorkflow from '../adapters/cli/commands/config.js';
import { createConfigCommand } from '../interfaces/cli/config.js';
import diffWorkflow from '../adapters/cli/commands/diff.js';
import { createDiffCommand } from '../interfaces/cli/diff.js';


import { executionActivityIntent } from '../application/recording/execution-activity-recorder.js';

import type { SupervisorPort } from '../application/recovery-supervisor.js';

import { missionId } from '../domain/mission.js';

import * as agents from '../adapters/agents/agents.js';
import type { AgentProcessResult } from '../adapters/agents/agent-process-types.js';
import { recordStageStatsSafe, stageLaunchSinceMs } from '../adapters/review/review-agent-fallback.js';
import { createCappedUsageRecorder } from '../adapters/cli/commands/stats.js';
import { resolveAgentModel } from '../adapters/config/product-config.js';
import { resolveMissionExecutionContext } from '../adapters/git/mission-execution-context.js';
import { liveMissionExecutionContext } from '../application/ports/mission-execution-context.js';

import startupPreflight from '../adapters/cli/startup-preflight.js';

import resolveConflictWorkflow from '../adapters/cli/commands/resolve-conflict.js';
import { createResolveConflictCommand } from '../interfaces/cli/resolve-conflict.js';

import { createSetupCommand } from '../interfaces/cli/setup.js';

import verifyWorkflow from '../adapters/verification/verification.js';
import { createVerifyCommand } from '../interfaces/cli/verify.js';

import { deriveAliases, type Command, type MainOptions } from '../interfaces/cli/runtime.js';



/** Keep the bounded output tail as evidence for a later operator escalation. */
function retainedRecoveryReport(launched: Awaited<ReturnType<typeof agents.startAgent>>): string {
  const report = launched?.result?.stdout?.trim();
  return report ? `\nRecovery report (agent output; verify against Mission evidence):\n${report}` : '';
}

const loadLeadComposition = () => Promise.all([
  import('./lead-supervisor.js'), import('../interfaces/cli/lead.js'), import('../application/recovery-supervisor.js'),
]);
let leadComposition: ReturnType<typeof loadLeadComposition> | undefined;

const packageDir = packageRoot(path.dirname(fileURLToPath(import.meta.url)));

function judgedRecoveryLaunch(request: import('../application/recovery-supervisor.js').RecoveryRequest, supervisor: SupervisorPort,
  publish: (_info?: { agent: string }) => Promise<void>) {
  if (!request.admission) { return { onLaunch: publish }; }
  const admission = request.admission;
  return { launchAdmission: { assert: async () => {
    if (!supervisor.admitRecovery) { throw new Error('Recovery launch admission unavailable'); }
    await supervisor.admitRecovery(admission);
  } }, onLaunch: publish };
}

function createConfiguredCommands(context: CliCommandContext, commands: {
  config: Command; diff: Command; resolveConflict: Command; setup: Command; verify: Command;
}): Record<string, Command> {
  return {
    config: commands.config,
    diff: commands.diff,
    'verify-env': startupPreflight,
    'resolve-conflict': commands.resolveConflict,
    setup: commands.setup,
    'setup-review': async (args, options) => {
      const { default: setupReview } = await import('../adapters/cli/commands/setup-review.js');
      return setupReview(args, options);
    },
    verify: commands.verify,
    ...createAuthoringCommands(context), ...createLegacyCommands(context), ...createReadCommands(context), ...createLifecycleCommands(context),
  };
}

async function recordRecoveryTelemetry(params: {
  slug: string;
  worktree: string;
  agent: string | undefined;
  result: AgentProcessResult | undefined;
  live: ReturnType<typeof liveMissionExecutionContext>;
}): Promise<void> {
  const { slug, worktree, agent, result, live } = params;
  if (!agent) { return; }
  if (!live.ok) {
    fmt.log.warn(`[lead] Skipping recovery telemetry for ${fmt.slug(slug)}: ${live.reason}`);
    return;
  }
  await recordStageStatsSafe('active', {
    executionContext: live.context,
    stage: 'recovery',
    slug,
    rootDir: worktree,
    implementer: agent,
    result,
    sinceMs: stageLaunchSinceMs(result),
  });
}

function createCommandRegistry(rootDir: string, configuration: ParallixConfiguration, operatorReview = false, operatorInvocation = false): Record<string, Command> {
  const scope = createCliServiceScope(rootDir, configuration);
  const { withGraph, openServices } = scope;
  const active = createActiveCommand((request, options) => activeWorkflow([...request.args], options));
  const config = createConfigCommand((request, options) => configWorkflow([...request.args], options));
  const diff = createDiffCommand((request, options) => diffWorkflow([...request.args], options));
  const resolveConflict = createResolveConflictCommand(async (request, options) => { await scope.withMissionFactories(missionServicesFn => resolveConflictWorkflow([...request.args], { ...options, configuration, missionServicesFn })); });
  const setup = createSetupCommand(async (request, options) => {
    const { setupWizard } = await import('../adapters/review/setup-review.js');
    return setupWizard([...request.args], options);
  });
  const verify = createVerifyCommand((request, options) => verifyWorkflow([...request.args], options));
  const context: CliCommandContext = { rootDir, configuration, packageDir, scope, active, operatorReview, operatorInvocation, commands: () => registry };
  const configuredCommands = createConfiguredCommands(context, { config, diff, resolveConflict, setup, verify });
  const registry: Record<string, Command> = Object.fromEntries(["active", "recover", "config", "goal", "repro", "provenance", "classification", "scope", "gate", "criterion", "mission", "split", "risk-exception", "depends", "nel", "checkpoint", "assign", "verdict", "resolve", "revoke-review", "revoke", "unassign", "diff", "history", "attach", "draft", "integrate", "cancel", "import-legacy", "migrate-legacy-adhoc-ids", "audit-legacy", "verify-env", "rebase", "resolve-conflict", "review", "setup", "setup-review", "stats", "status", "verify", "web", "ui"].map(name => [name, configuredCommands[name]]));
  registry.lead = (args: string[], options: Record<string, unknown> = {}) => withGraph(async services => {
    // Fleet supervision is unused by short CLI commands and autonomous review.
    const [{ createLeadSupervisorPort, leadRecoveryWorkspace }, { createLeadCommand }, { FRESH_SESSION_MARKER_PORT }] = await (leadComposition ??= loadLeadComposition());
    const forwards = new Set<Promise<unknown>>();
    const currentWork = services.currentWork;
    let supervisor: SupervisorPort;
    const launchRecovery: SupervisorPort['launchRecovery'] = async (request) => {
      fmt.log.info(`[lead] Starting fresh recovery agent for ${fmt.slug(request.missionId)} with a general diagnostic prompt`);
      let publication: ReturnType<typeof executionActivityIntent> = null;
      let published = false;
      let recoveryWorktree: string | null = null;
      const publish = async (info?: { agent: string }) => {
        if (info) {
          publication = executionActivityIntent({ slug: request.missionId, operationId: publication?.operationId ?? `recovery-${Date.now()}`,
            phase: 'recovery', summary: `recovery agent ${info.agent} working ${request.missionId} after ${request.attemptedOperation}`,
            actor: 'lead', agent: info.agent, model: recoveryWorktree ? resolveAgentModel(info.agent, recoveryWorktree) : null, timeState: 'working' });
        }
        if (publication) { published = true; await currentWork.running(publication); }
      };
      try {
        const { worktree, prompt } = leadRecoveryWorkspace(request);
        const live = liveMissionExecutionContext(request.missionId,
          resolveMissionExecutionContext(request.missionId, worktree, configuration));
        recoveryWorktree = worktree;
        fmt.log.info(`[lead] Recovery prompt for ${fmt.slug(request.missionId)}:\n---\n${prompt}\n---`);
        const assigned = await services.mission?.store.load(missionId(request.missionId));
        const assignedAgent = assigned?.kind === 'found' ? assigned.mission.assignee ?? undefined : undefined;
        publication = executionActivityIntent({
          slug: request.missionId,
          operationId: `recovery-${Date.now()}`,
          phase: 'recovery',
          summary: `recovery agent working ${request.missionId} after ${request.attemptedOperation}`,
          actor: 'lead',
          timeState: 'working',
        });
        // A judged recovery is published only after spawn: otherwise its own
        // publication would appear as competing work at final admission.
        if (!request.admission) { await publish(); }
        const launched = await agents.startAgent('execute', {
          configuration,
          prompt,
          worktree,
          agent: assignedAgent,
          slug: request.missionId,
          role: 'implementer',
          recordLimitedAttempt: live.ok ? createCappedUsageRecorder({
            configuration, slug: request.missionId, rootDir: worktree, stage: 'recovery',
          }).record : undefined,
          ...judgedRecoveryLaunch(request, supervisor, publish),
          // Without this the launcher would resume the implementer session
          // that got stuck. Recovery is a new context by definition.
          sessionMarkerPort: FRESH_SESSION_MARKER_PORT,
        });
        const agent = launched?.agent;
        // A recovery agent spends tokens like any other launch. Recording it
        // on the mission's execute stage is what keeps the mission's usage
        // from under-reporting the work the supervisor caused.
        await recordRecoveryTelemetry({ slug: request.missionId, worktree, agent, result: launched?.result, live });
        fmt.log.info(`[lead] Recovery agent ${agent ?? 'with no reported family'} finished for ${fmt.slug(request.missionId)}; rechecking the board`);
        const report = retainedRecoveryReport(launched);
        return `${agent ?? 'agent with no reported family'} ran in ${worktree}`
          + report;
      } catch (error) {
        fmt.log.fail(`[lead] Recovery agent for ${fmt.slug(request.missionId)} failed: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      } finally {
        if (published) { await currentWork.ended(publication!); }
      }
    };
    supervisor = createLeadSupervisorPort(services, forwards, { rootDir, scope, launchRecovery, configuration });
    let result: number;
    try { result = await createLeadCommand(supervisor)(args); }
    finally { await Promise.allSettled(forwards); }
    if (result !== 0) {
      if (typeof options.exitFn === 'function') { options.exitFn(result); }
      else { throw new Error(`Lead exited with status ${result}`); }
    }
    return result;
  });
  ownWorkflowCli(registry, async () => attachWorkflowOperations(rootDir, configuration, await openServices(rootDir)), operatorInvocation);
  return registry;
}

/**
 * Bind the review verbs to the existing recorders. Composition owns the adapter
 * imports so the interface module stays free of them.
 */

/** Mission write services, or a clear error when the operator DB is unavailable. */

export function createRuntimeOptions(rootDir: string, configuration: ParallixConfiguration, operatorReview = false, operatorInvocation = false): Pick<MainOptions, 'commandFns' | 'ensureStandaloneGitRepoFn' | 'loadAliasesFn' | 'product' | 'runtime'> {
  return {
    commandFns: Object.fromEntries(Object.entries(createCommandRegistry(rootDir, configuration, operatorReview, operatorInvocation)).map(([name, command]) => [name, (args: string[], options: Record<string, unknown> = {}) => command(args, { ...options, configuration })])),
    runtime: configuration.runtime,
    ensureStandaloneGitRepoFn: createBootstrapGitBindings(configuration).ensureStandaloneGitRepo,
    loadAliasesFn: options => deriveAliases(loadStateMap(options)),
    product: { name: packageJson.name, version: packageJson.version },
  };
}

