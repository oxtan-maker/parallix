/**
 * `px rebase` command adapter (TASK-2332.12).
 *
 * A delegating shell: it hands the argv tail and the injected seams to
 * `RebaseCommandUseCase`, which owns every rebase policy decision. The concrete
 * adapters are bound in `src/adapters/rebase/rebase-workflow-adapter.ts`, so
 * this file imports no git, agents, forgejo, backlog, review, config,
 * filesystem or verification package of its own.
 *
 * Usage: px rebase [<slug>] [--push]
 */
import { randomUUID } from 'node:crypto';
import { RebaseCommandUseCase } from '../../../application/rebase-command-use-case.js';
import { authorizedOperationId } from '../../../application/ports/mission-write-authorization.js';
import { executionActivityIntent, type ExecutionActivityPort } from '../../../application/recording/execution-activity-recorder.js';
import { resolveConfiguredCredentialRedactor } from '../../../application/recovery-evidence.js';
import * as fmt from '../../../application/presentation/cli-format.js';
import { liveMissionExecutionContext, type MissionExecutionContextResolution } from '../../../application/ports/mission-execution-context.js';
import { inferSlug } from '../../filesystem/mission-utils.js';
import { resolveMissionExecutionContext } from '../../git/mission-execution-context.js';
import {
  classifyHookFailure,
  parseConflictFilesFromGitStatus,
} from '../../../application/rebase-workflow.js';
import {
  buildRebasePrompt,
  createRebaseWorkflowPort,
  type RebaseCommandOptions,
} from '../../rebase/rebase-workflow-adapter.js';

export type RebaseEntryOptions = Omit<RebaseCommandOptions, 'cwd' | 'executionContext'> & {
  rootDir?: string;
  currentWork?: ExecutionActivityPort;
  resolveExecutionContextFn?: (_slug: string, _root: string) => MissionExecutionContextResolution;
};

/** Entry refusals reach the invocation's error capture so settlement retains them (PX-0109). */
function refuseEntry(options: RebaseEntryOptions, message: string): void {
  (options.errorFn ?? fmt.log.fail)(message);
  (options.exitFn ?? process.exit)(1);
}

async function rebase(args: string[], options: RebaseEntryOptions = {}): Promise<void> {
  const explicitSlug = args.find(arg => !arg.startsWith('--'));
  const slug = (options.inferSlugFn ?? inferSlug)(explicitSlug);
  if (!slug) {
    refuseEntry(options, 'Usage: px rebase [<slug>] [--push]');
    return;
  }
  const launchRoot = options.rootDir ?? process.cwd();
  const resolution = options.resolveExecutionContextFn
    ? options.resolveExecutionContextFn(slug, launchRoot)
    : options.configuration
      ? resolveMissionExecutionContext(slug, launchRoot, options.configuration, options.gitFn)
      : { ok: false as const, reason: `Mission ${slug}: mutation configuration is unavailable; composition must resolve the execution context.` };
  const live = liveMissionExecutionContext(slug, resolution);
  if (!live.ok) {
    refuseEntry(options, live.reason);
    return;
  }
  const { rootDir: _rootDir, resolveExecutionContextFn: _resolveExecutionContextFn, currentWork, ...mutationOptions } = options;
  const publication = currentWork ? executionActivityIntent({
    slug, operationId: authorizedOperationId() ?? `rebase:${slug}:${randomUUID()}`, phase: 'rebase', summary: `px rebase ${slug}`,
  }) : null;
  const redact = resolveConfiguredCredentialRedactor(options.configuration?.runtime.credentialRedactor);
  return new RebaseCommandUseCase(createRebaseWorkflowPort({
    ...mutationOptions,
    cwd: launchRoot,
    executionContext: live.context,
  }), currentWork && publication ? diagnostic => {
    const reason = (redact?.(diagnostic) ?? diagnostic).trim().slice(0, 1000);
    return currentWork.blocked(publication, reason);
  } : undefined).execute(args);
}

const rebaseWithHelpers = Object.assign(rebase, { buildRebasePrompt, parseConflictFilesFromGitStatus, classifyHookFailure });
export default rebaseWithHelpers;
export {
  rebase,
  buildRebasePrompt,
  parseConflictFilesFromGitStatus,
  classifyHookFailure,
};
