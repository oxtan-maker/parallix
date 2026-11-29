/**
 * Application-owned ports for the integrate workflow (TASK-2512).
 *
 * The modules under `src/application/integrate/` sequence `px integrate`
 * against the interfaces below and nothing else (ADR 0037, ADR 0051). Each
 * port names only the operations the workflow actually performs; the CLI
 * adapter (`src/adapters/cli/commands/integrate.ts`) binds them to the
 * concrete mechanisms at call time.
 *
 * | Port               | Mechanism it stands in for                                                  |
 * |--------------------|-----------------------------------------------------------------------------|
 * | `process`          | process termination for the terminal exit code                              |
 * | `fileSystem`       | `node:fs` existence and symlink checks                                      |
 * | `git`              | `adapters/git/git` — command runner, current branch, rebase state           |
 * | `backlog`          | `adapters/backlog/backlog` — task files, status, classification             |
 * | `stateMap`         | `adapters/config/state-map` — virtual/actual lifecycle names                |
 * | `forgejo`          | `adapters/forgejo/forgejo` — PR status, review decision, tokens, sync-merged |
 * | `github`           | `adapters/github/github-pr` — GitHub PR submission/observation              |
 * | `missionPaths`     | `adapters/filesystem/mission-utils` — mission dirs, worktrees, branches     |
 * | `verification`     | `adapters/verification/verification` — command naming      |
 * | `agents`           | `adapters/agents/*`, `review-loop` — launch, selection, fallback, matrix     |
 * | `productConfig`    | `adapters/config/product-config` — review provider, integration mode        |
 * | `review`           | `adapters/review/*` — review state, submit-for-review, reviewer login, review-round start |
 * | `rebase`           | `adapters/rebase/rebase-workflow-adapter` — the shared `px rebase` port     |
 * | `gates`            | `adapters/config/repository-gates`, `integrate-gates`, `integrate-gate-rebound` |
 * | `checkout`         | `integrate-conflict` — stash, noise patch, conflict and squash helpers      |
 * | `missionContext`   | `adapters/git/mission-execution-context` — mission/base checkout identity  |
 * | `landing`          | `integrate-post` — abort signal, hooks, stats, closeout, worktree cleanup   |
 */
import type { IntegrationPullRequest, IntegrationApproval, IntegrationReviewSnapshot, GithubIntegrationObservation, IntegrationMissionServices, IntegrationMissionServicesFactory, IntegrationGateDefinition, IntegrationFailedGate, IntegrationStash } from './integration-records.js';
import type { IntegrationMode } from '../../domain/integration.js';
import type { MissionStore } from '../domain-ports.js';
import type { ReboundContext } from '../rebound-kernel.js';
import type { RebaseWorkflowPort } from './rebase-workflow.js';
import type { LiveMissionExecutionContext, MissionExecutionContextResolution } from './mission-execution-context.js';

export interface IntegrateCommandResult {
  failureReason?: import('../../domain/failure-reason.js').FailureReason;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type IntegrateGitRunner = (_args: string[], _options?: Record<string, unknown>) => IntegrateCommandResult;

export type IntegrateTaskResolution = {
  readonly ok: boolean;
  readonly taskFile?: string;
  readonly reason?: string;
  readonly matches?: string[];
};

export interface IntegrateProcessPort {
  /** Terminal exit; the application never calls the runtime directly. */
  terminate(_code: number): void;
  cwd(): string;
  chdir(_directory: string): void;
  /** Cross-process exclusive claim held through gates, landing, and closeout. */
  claimIntegration(_slug: string): Promise<(() => Promise<void>) | null>;
  /** Names the live process holding the integration claim, for the refusal a second actor receives. */
  integrationClaimHolder?(_slug: string): string | null;
  /** Narrow base-checkout claim; never held during preparation or integration gates. */
  claimBaseMutation?(_base: string, _branch: string): Promise<(() => Promise<void>) | null>;
}

export interface IntegrateFileSystemPort {
  existsSync(_target: string): boolean;
  isSymbolicLink(_target: string): boolean;
}

export interface IntegrateGitPort {
  git: IntegrateGitRunner;
  sameReviewedChange?(_checkout: string, _from: string, _to: string, _targetBranch: string, _sourceBranch?: string): boolean;
  getCurrentBranch(_rootDir?: string): string;
  /** `inProgress` also covers unmerged index entries; only a non-null `rebaseDir` is rebase metadata. */
  detectRebaseState(_rootDir: string): { inProgress: boolean; rebaseHead?: string | null; unmergedFiles: string[]; rebaseDir?: string | null };
}

export interface IntegrateBacklogPort {
  resolveTaskFile(_slug: string, _rootDir: string): IntegrateTaskResolution;
  setTaskStatus(_taskFile: string, _status: string): boolean;
  completeTask(_slug: string, _rootDir: string): unknown;
  checkBacklogIntegrity(_rootDir: string): readonly { file: string, type: string, taskId?: string, canonicalFile?: string }[];
  getTaskAssignee(_taskFile: string): string | null;
  getTaskClassification(_taskFile: string): string | null;
  classificationFromLabels(_labels: readonly string[]): string | null;
  classificationLabels(): Iterable<string>;
  transitionTask(_slug: string, _status: string): unknown;
}

export interface IntegrateStateMapPort {
  toVirtual(_actualState: string | undefined, _map?: Record<string, unknown>): string | undefined;
  toActual(_virtualState: string, _map?: Record<string, unknown>): string | null;
}

export interface IntegrateForgejoPort {
  getPrStatus(_branch: string, _rootDir: string, _options: Record<string, unknown>): IntegrationPullRequest;
  getLatestReviewDecision(_branch: string, _options: Record<string, unknown>): IntegrationApproval;
  syncMerged(_branch: string, _commit: string, _options: Record<string, unknown>): { ok: boolean; statusCode?: number | null; error?: string; raw?: string };
  readToken(_user: string): string | null;
  resolveTokenFile(_user: string): string | null;
  listOpenPrsForSlug(_baseSlug: string, _token: string): Array<{ head: string; number?: number; html_url?: string }>;
}

export interface IntegrateGithubPort {
  submitOrObserveGithubPr(_expected: { head: string; base: string; candidateSha: string }, _rootDir: string): GithubIntegrationObservation;
}

export interface IntegrateMissionPathsPort {
  inferSlug(_explicitSlug?: string): string | null;
  findMissionDir(_slug: string): string | null;
  findMissionArea(_missionDir: string): string;
  missionTitle(_slug: string): string | null;
  missionBranchName(_slug: string, _rootDir?: string | null): string;
  missionDirForSlug(_rootDir: string, _slug: string): string;
  getPrimaryWorktree(): string;
  getPrimaryBranch(): string;
  conventionalWorktreePath(_slug: string): string;
  resolveMissionBaseBranch(_slug: string, _rootDir: string): string;
  resolveBaseWorktree(_slug: string, _options: { rootDir: string }): string;
  resolveWorktree(_slug: string, _options: { cwd: string }): string | null;
  findMissionDocInBranches(_slug: string, _rootDir: string): Array<{ branch: string; path: string }> | null;
  softResetTrailingBacklogNoise(_rootDir: string, _git: IntegrateGitRunner): boolean;
}

export interface IntegrateVerificationPort {
  formatVerificationCommand(_area: string, _rootDir: string): string;
}

export interface IntegrateAgentsPort {
  startAgent: ReboundContext['startAgent'];
  selectAgent(_step: string): string | null;
  workflowLauncherStatus(_agent: string, _rootDir: string): { supported: boolean; agent?: string | null } | null;
  /**
   * Persist an integration rebound's changed implementer. Unlike the kernel's
   * launch-only callback, this boundary requires the mission context the
   * review-state writer needs to address its authoritative aggregate.
   */
  applyAgentFallback(_options: IntegrationAgentFallbackOptions): Promise<string> | string;
  /** The autonomous review matrix, already formatted as operator lines. */
  describeReviewMatrix(): string[];
}

export interface IntegrationAgentFallbackOptions {
  launchResult: Awaited<ReturnType<ReboundContext['startAgent']>>;
  original: string;
  role: 'implementer';
  slug: string;
  executionContext: LiveMissionExecutionContext;
  state: IntegrationReviewSnapshot;
  taskResolution?: Record<string, unknown>;
  missionStore: MissionStore;
}

export interface IntegrateProductConfigPort {
  isForgejoReviewEnabled(_rootDir: string): boolean;
  resolveIntegrationMode(_rootDir: string): IntegrationMode;
  resolveReviewActionLimit(_rootDir: string): number;
}

export interface IntegrateReviewPort {
  readReviewState(_slug: string, _rootDir: string, _missionStore?: MissionStore | null): Promise<IntegrationReviewSnapshot | null> | IntegrationReviewSnapshot | null;
  submitForReview(_slug: string, _skipGate: boolean, _options: IntegrationReviewSubmissionOptions): Promise<unknown>;
  submitApproval(_slug: string, _message: string, _options: IntegrationApprovalSubmissionOptions): Promise<{ ok: boolean; diagnostic?: string }>;
  requestHumanIntervention(_slug: string, _reason: string,
    _options: IntegrationApprovalSubmissionOptions): Promise<{ ok: boolean; diagnostic?: string }>;
  resolveForgejoUser(_reviewer: string): string | null;
}

/**
 * Options for the submit-for-review operation that integration recovery replays.
 * The resolved execution context is named and required: submit-for-review mutates
 * the Mission checkout, so recovery hands over the context it already resolved
 * instead of leaving the command to discover a location (ADR 0051). The remaining
 * seams stay the command's own optional bindings.
 */
export type IntegrationReviewSubmissionOptions = {
  executionContext: LiveMissionExecutionContext;
  occurredAt?: string;
} & Record<string, unknown>;

/** Existing review-submission boundary reused by integrate-as-human-approval. */
export interface IntegrationApprovalSubmissionOptions {
  readonly executionContext: LiveMissionExecutionContext;
  readonly missionServices: Pick<IntegrationMissionServices, 'store' | 'lifecycle'>;
  /** Revision already covered by the persisted agent decision. */
  readonly reviewedRevision: string;
  /** Current tested head that a configured external provider must approve. */
  readonly revision: string;
}

export interface IntegrateRebasePort {
  createRebaseWorkflowPort(_options: { gitFn: IntegrateGitRunner; missionServicesFn?: IntegrationMissionServicesFactory;
    cwd: string; executionContext: LiveMissionExecutionContext; rebaseObservationStage?: 'integration-rebase'; exitFn: (_code: number) => void }): RebaseWorkflowPort;
}

export interface IntegrationGateRunResult {
  readonly ok: boolean;
  readonly phase?: 'handoff' | 'review' | 'integration';
  readonly gates?: readonly IntegrationGateDefinition[];
  readonly executed?: number;
  readonly skipped?: boolean;
  readonly dryRun?: boolean;
  readonly cancelled?: boolean;
  readonly error?: string | null;
  readonly failedGate?: IntegrationFailedGate | null;
  /** Every actual failure; `failedGate` remains the first one for unmigrated consumers. */
  readonly failures?: readonly IntegrationFailedGate[];
  readonly blocked?: readonly { readonly key: string; readonly command: string; readonly blockedBy: readonly string[] }[];
  readonly cancelledGates?: readonly string[];
  readonly outcomes?: readonly IntegrationFailedGate[];
  readonly proofReusable?: boolean;
}

export interface IntegrationGateRoute {
  readonly route: string;
  readonly rebounds?: number;
  /** The revision the approval covered, named on the `revision-changed` route (TASK-2528). */
  readonly approvedRevision?: string;
  /** The post-repair revision, named on the `revision-changed` route (TASK-2550). */
  readonly repairedRevision?: string;
  /** The retraction outcome, named on the `revision-changed` route (TASK-2528). */
  readonly invalidation?: { readonly ok: boolean; readonly dismissed: readonly string[]; readonly errors: readonly string[] };
  /** Failed gate recorded when a changed repair withdraws the local approval. */
  readonly cause?: { readonly kind: 'integration-gate-failure'; readonly gate: string | null;
    readonly command?: string | null; readonly log?: string | null };
  /** Actionable retained diagnostic when existing policy reserves the failure for a human. */
  readonly diagnostic?: string;
}

export interface IntegrationGateFailureRequest {
  slug: string; missionWorktree: string; verificationCommand?: string | null;
  executionContext: LiveMissionExecutionContext;
  missionStore: MissionStore;
  failedGate: IntegrationFailedGate | null | undefined; gateError?: string | null;
  /** Every gate that actually ran and failed in the same integration execution. */
  failedGates?: readonly IntegrationFailedGate[];
  /** Finalized revision all failures were observed against. */
  testedRevision?: string | null;
  /** Non-failures retained for truthful aggregate status, never repair obligations. */
  blockedGates?: readonly { readonly key: string; readonly command: string; readonly blockedBy: readonly string[] }[];
  cancelledGates?: readonly string[];
  gates: IntegrationGateDefinition[]; implementer: string; repositoryId: string;
  approvedRevision?: string | null; branch?: string | null; approval?: IntegrationApproval;
  reportedStaleness?: string | null; realAgent?: string | null; realAgentModel?: string | null;
  startAgentFn: ReboundContext['startAgent'];
  transitionTaskFn: (slug: string) => unknown | Promise<unknown>;
  reactivateMissionFn?: (slug: string) => unknown | Promise<unknown>;
  applyAgentFallbackFn?: ReboundContext['applyAgentFallback'];
  recordIntegrationValidationFailureFn?: (input: { missionId: string; sha: string; hooks: readonly string[] }) => Promise<void> | void;
  recordIntegrationValidationFn?: (input: { missionId: string; sha: string; hooks: readonly string[] }) => Promise<void> | void;
}

/** The gate-run writer's record of one integration gate phase: its identity, revision and per-hook results. */
export interface IntegrationGateRunRecord {
  readonly gateRunId: string | null;
  readonly revision: string;
  readonly status: 'running' | 'passed' | 'failed' | 'cancelled';
  /** The run covers the checkout now by exact input identity or adapter-proven revision equivalence. */
  readonly current: boolean;
  /** Completed rebases that carried the run to the checked-out HEAD; null when none. */
  readonly carried: import('../../domain/integration-validation-policy.js').CompletedRebaseLineage | null;
  readonly gates: readonly { readonly key: string; readonly command: string }[];
  readonly configured?: readonly { readonly key: string; readonly command: string }[];
  readonly outcomes: readonly { readonly key: string; readonly command: string; readonly exitCode: number | null;
    readonly result?: 'passed' | 'failed' | 'blocked' | 'cancelled' }[];
}

export interface IntegrateGatesPort {
  /** Read the latest recorded gate run of a checkout; an observation, never landing authority. */
  readGateRun?(_checkout: string): IntegrationGateRunRecord | null;
  /** Read the executor's settled result without judging coverage of the current checkout. */
  readGateResult?(_checkout: string): Pick<IntegrationGateRunRecord, 'gateRunId' | 'revision' | 'status' | 'outcomes'> | null;
  /** Existing approval-coverage authority for the checkout's current landed change. */
  approvalCoverage?(_checkout: string, _review: import('../../domain/review.js').Review | null, _revision?: string): import('../../domain/approval-coverage.js').ApprovalCoverage | null;
  invalidateApproval?: (_options: { slug: string; branch: string; approval: IntegrationApproval; summary: string; approvedRevision?: string; executionContext?: LiveMissionExecutionContext; missionStore?: MissionStore }) => Promise<{ ok: boolean; dismissed: string[]; errors: string[] }>;

  loadPhaseGates(_rootDir: string, _phase: 'preIntegration'): IntegrationGateDefinition[];
  loadRequirePreIntegration(_rootDir: string): boolean;
  runPhaseGates(_phase: 'integration', _options: { slug: string; checkoutPath: string; targetBranch?: string; gates?: IntegrationGateDefinition[]; log?: (message: string) => void; error?: (message: string) => void; dryRun?: boolean; realAgent?: string | null; realAgentModel?: string | null }): Promise<IntegrationGateRunResult>;
  captureFinalIntegrationTree(_rootDir: string): { ok: boolean; error?: string; rootDir?: string; commit?: string; tree?: string };
  resolveIntegrationVerificationWorktree(_slug: string, _options: { baseWorktree: string }): string;
  isIntendedPayloadAtHead(_rootDir: string, _paths: Iterable<string>, _options: { gitRunner: IntegrateGitRunner }): boolean;
  runStagedTierGuards?(_rootDir: string, _paths: ReadonlySet<string>): { ok: boolean; error?: string; tree?: string };
  routeIntegrationGateFailure(_options: IntegrationGateFailureRequest): Promise<IntegrationGateRoute>;
}

export interface IntegrateCheckoutPort {
  stashMainCheckoutIfNeeded(_options: { slug: string; dirtyEntries: string[]; rootDir: string }): IntegrationStash | null;
  restoreMainCheckoutStash(_stash: IntegrationStash): IntegrateCommandResult;
  maybeDropStashAfterCollision(_restoreResult: IntegrateCommandResult, _rootDir: string, _options?: { expectedObjectId?: string; marker?: string }): unknown;
  reportStashPopFailure(_slug: string, _restoreResult: IntegrateCommandResult, _options: { rootDir: string; stash?: IntegrationStash }): void;
  prepareNoisePatchForSquash(_rootDir: string, _options: { gitRunner: IntegrateGitRunner }): { ok: boolean; error?: string; patchPath?: string | null; cleanup?: () => void };
  restoreNoisePatchAfterSquash(_rootDir: string, _patchPath: string, _options: { gitRunner: IntegrateGitRunner }): { ok: boolean; error?: string };
  getUnresolvedIndexConflicts(_rootDir: string): { ok: boolean; error?: string; files: string[] };
  areAllBacklogOnlyConflicts(_files: string[]): boolean;
  findExistingSquashCommit(_rootDir: string, _slug: string): string | null;
  findLandedSquashOnBaseBranch(_rootDir: string, _slug: string): string | null;
  buildConflictResolutionPrompt(_slug: string, _area: string, _options: { baseBranch: string }): string[];
  rewriteWorktreePaths(_taskFile: string, _slug: string, _options: { rootDir: string }): void;
}

export interface IntegrateLandingPort {
  /** The error that ends a run with exit code 1 after its diagnostics were printed. */
  createAbort(_reason?: string): Error;
  isAbort(_error: unknown): boolean;
  classifyHookFailure(_result: { failureReason?: unknown }): { isHookFailure: boolean; hookType: string | null };
  reportSyncMergedFailure(_syncResult: { statusCode?: number | null; error?: string; raw?: string }): void;
  resolveForgejoUserForIntegration(_taskAssignee: string | null): { forgejoUser: string | null; warning: string | null };
  isNoMergeToAbortResult(_result: IntegrateCommandResult): boolean;
  persistLandedIntegrationOrAbort(_slug: string, _commit: string, _missionServices: IntegrationMissionServices, _options: { rootDir: string; landedRecovery?: boolean }): Promise<unknown>;
  closeLandedIntegrationOrAbort(_slug: string, _commit: string, _missionServices: IntegrationMissionServices): Promise<unknown>;
  recordPostIntegrationStatsOrAbort(_slug: string, _options: { rootDir: string; missionStore: MissionStore; readMissionFlow?: () => Promise<readonly import('./cli-workflows.js').StatsMissionFlow[] | null> }): Promise<unknown>;
  hasIntegrationMeasurement?(_slug: string, _rootDir: string): boolean;
  runPreCommitHookOrAbort(_slug: string, _options: { missionWorktree: string; baseWorktree: string; baseBranch: string; variant: string }): unknown;
  runPostIntegrateHookOrAbort(_slug: string, _options: { baseWorktree: string; baseBranch: string; variant: string }): unknown;
  /** Advisory update of an existing graph in the receiving worktree. */
  updateGraphifyRepository(_rootDir: string): unknown;
  cleanupMissionWorktree(_slug: string): boolean;
}

/**
 * The Mission-identity owner of the checkouts a mutation runs against. The
 * entry resolves once, after it wins the integration claim and before any
 * nested step, because resolution may add the receiving-base worktree. Every
 * nested step receives that result as a required fact and never re-derives a
 * checkout from the working directory of the process that admitted the run.
 */
export interface IntegrateMissionContextPort {
  resolve(_slug: string, _rootDir: string): MissionExecutionContextResolution;
}

export interface IntegrateWorkflowPorts {
  readonly missionContext: IntegrateMissionContextPort;
  readonly process: IntegrateProcessPort;
  readonly fileSystem: IntegrateFileSystemPort;
  readonly git: IntegrateGitPort;
  readonly backlog: IntegrateBacklogPort;
  readonly stateMap: IntegrateStateMapPort;
  readonly forgejo: IntegrateForgejoPort;
  readonly github: IntegrateGithubPort;
  readonly missionPaths: IntegrateMissionPathsPort;
  readonly verification: IntegrateVerificationPort;
  readonly agents: IntegrateAgentsPort;
  readonly productConfig: IntegrateProductConfigPort;
  readonly review: IntegrateReviewPort;
  readonly rebase: IntegrateRebasePort;
  readonly gates: IntegrateGatesPort;
  readonly checkout: IntegrateCheckoutPort;
  readonly landing: IntegrateLandingPort;
}
