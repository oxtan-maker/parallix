import { DraftCommandUseCase, DraftWorkflowAbortedError } from '../../../application/draft-command-use-case.js';
import type { DraftWorkflowPort } from '../../../application/ports/cli-workflows.js';
import { ensureMissionBranch, ensureWorktree, ensureGraphifyWorkspace, ensureGraphifyIgnore, ensureMissionFile, ensureDraftRepoConfigCommitted, ensureRepoExists, bootstrapBacklogTask } from './draft-setup.js';
import { buildDraftPrompt, buildRestartPrompt, fallbackDraftCommitMessage, validateDraftClassification, normalizeDraftClassification } from './draft-prompts.js';
import { classifyDraftEntries, isUnmergedStatus, isDeletedStatus, isMissionTaskPath, isExpectedDraftPath, enforceDraftCommitSafety } from './draft-conflicts.js';
import { recordDraftStats, recordDraftImplementer, restartDraftAgent, createDraftWorkflowAdapter } from './draft-stats.js';

type DraftDependencies = NonNullable<Parameters<typeof createDraftWorkflowAdapter>[0]>;

async function runDraftCommand(args: string[], deps: DraftDependencies = {}): Promise<void> {
  const adapter: DraftWorkflowPort = createDraftWorkflowAdapter(deps);
  try {
    await new DraftCommandUseCase(adapter).execute(args, deps);
  } catch (error) {
    if (!(error instanceof DraftWorkflowAbortedError)) { throw error; }
    (deps.exitFn ?? process.exit)(1);
  }
}

async function draft(args: string[], deps: DraftDependencies = {}): Promise<void> {
  return runDraftCommand(args, deps);
}

const _draftExport = Object.assign(draft, { draft, runDraftCommand, recordDraftStats, buildDraftPrompt, recordDraftImplementer, enforceDraftCommitSafety, fallbackDraftCommitMessage, bootstrapBacklogTask, ensureGraphifyWorkspace, ensureGraphifyIgnore, ensureMissionBranch, ensureWorktree, ensureMissionFile, ensureDraftRepoConfigCommitted, ensureRepoExists, classifyDraftEntries, isUnmergedStatus, isDeletedStatus, isMissionTaskPath, isExpectedDraftPath, validateDraftClassification, normalizeDraftClassification, buildRestartPrompt, restartDraftAgent, createDraftWorkflowAdapter });
export default _draftExport;
export { _draftExport as draft, runDraftCommand, recordDraftStats, buildDraftPrompt, recordDraftImplementer, enforceDraftCommitSafety, fallbackDraftCommitMessage, bootstrapBacklogTask, ensureGraphifyWorkspace, ensureGraphifyIgnore, ensureMissionBranch, ensureWorktree, ensureMissionFile, ensureDraftRepoConfigCommitted, ensureRepoExists, classifyDraftEntries, isUnmergedStatus, isDeletedStatus, isMissionTaskPath, isExpectedDraftPath, validateDraftClassification, normalizeDraftClassification, buildRestartPrompt, restartDraftAgent, createDraftWorkflowAdapter };
