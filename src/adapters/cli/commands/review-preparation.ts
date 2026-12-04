import { gateFailureReasonFromProcess } from '../../../domain/failure-classification.js';
import { StructuredFailure, failureReasonFromCause } from '../../../domain/failure-reason.js';
import { resolveVerificationResource, usesAdmittedVerification } from '../../config/product-config.js';
import { assertIndependentGateInvocation } from '../../../application/ports/gate-admission.js';
import { runConfiguredVerification } from '../../verification/configured-verification.js';
import { createGitChangeIdentity } from '../../git/change-identity.js';
import { rebaseInProgress } from '../../git/rebase-completion-recorder.js';
import { commitDirtyFiles } from '../../git/commit-dirty-files.js';
import { verificationEnvironment } from '../../config/verification-environment.js';
import type { ParallixConfiguration } from '../../../application/ports/configuration.js';
/**
 * ReviewPreparation command adapter (TASK-2332.09).
 *
 * The review preparation workflow itself now lives in
 * `src/application/review-preparation-command-use-case.ts`. This module is the adapter
 * boundary: it binds the concrete infrastructure modules to the
 * application-owned ports in `src/application/ports/review-preparation-workflow.ts` and
 * delegates every operation to a single `ReviewPreparationCommandUseCase`. It sequences
 * nothing itself.
 *
 * The named function exports below are retained so existing callers
 * (`src/adapters/review/review-loop.ts`, `src/composition/application-services.ts`)
 * and the characterization suites keep the signatures they were written against.
 */
import * as fs from 'node:fs';
import * as git from '../../git/git.js';
import * as missionUtils from '../../filesystem/mission-utils.js';
import * as backlog from '../../backlog/backlog.js';
import * as forgejo from '../../forgejo/forgejo.js';
import { resolveReviewIdentity } from '../../review/review-state.js';
import * as setupReview from '../../review/setup-review.js';
import * as gatekeeper from '../../verification/gatekeeper.js';
import { formatVerificationCommand, isTransientVerificationFailure, resolveEffectiveArea, resolveVerificationAdapter, runVerificationGate, readCleanTreeGateProof, writeCleanTreeGateProof } from '../../verification/verification.js';
import { createActiveVerificationIdentity as createVerificationProofIdentity, readActiveVerificationProof as readReusableVerificationProof, writeActiveVerificationProof as writeReusableVerificationProof } from '../../verification/active-verification-proof.js';
import { isForgejoReviewEnabled } from '../../config/product-config.js';
import { loadPhaseGates, runPhaseGates, runGateCommand, type GateCommandRunner } from '../../config/repository-gates.js';
import type { GateCommandResult } from '../../config/gate-command-runner.js';
import { declaredGateContext } from '../../config/phase-gate-plan.js';
import { rebaseBeforeReviewRound } from '../../review/rebase.js';
import { computeNELRecord } from '../../git/net-engineering-lines.js';
import { writeJson } from '../../storage/storage.js';
import { eligibleAgentsForStep, selectAgent, startAgent } from '../../agents/agents.js';
import {
  ReviewPreparationCommandUseCase,
} from "../../../application/review-preparation-command-use-case.js";
import {
  collectGoalCheckEvidenceRows,
  findUnverifiableGoalCheckRow as findUnverifiableGoalCheckRowWithPort,
} from '../../review/review-static-evidence.js';
import type { CaptureNelOptions, ReviewPreparationLog, ReviewPreparationWorkflowPorts, PerformReviewPreparationOptions, ReviewPreparationMissionServicesPort } from "../../../application/ports/review-preparation-workflow.js";
import type { LiveMissionExecutionContext } from '../../../application/ports/mission-execution-context.js';
import { recordImplementerLaunch } from '../../../application/rebase-identity.js';
import { observeVerificationCommand } from '../../../application/recording/verification-command.js';
import { randomUUID } from 'node:crypto';

function filesystemOperation<T>(operation: () => T): T {
  try { return operation(); } catch (cause) {
    throw new StructuredFailure(cause instanceof Error ? cause.message : String(cause), failureReasonFromCause(cause, 'filesystem'), cause);
  }
}

function createReviewPreparationFileSystemPorts(): ReviewPreparationWorkflowPorts['fileSystem'] {
  return {
    existsSync: (target) => fs.existsSync(target),
    readText: (target) => filesystemOperation(() => fs.readFileSync(target, 'utf8')),
    writeText: (target, content) => fs.writeFileSync(target, content, 'utf8'),
    listNames: (target) => filesystemOperation(() => fs.readdirSync(target)),
    listEntries: (target) => filesystemOperation(() => fs.readdirSync(target, { withFileTypes: true })),
  };
}

/** Both transports capture inputs before launching and record the same declared proof. */
async function runDeclaredCommand(command: string, cwd: string, environment: NodeJS.ProcessEnv,
  configuration: ParallixConfiguration | undefined, log: ReviewPreparationLog,
  launch: () => GateCommandResult | Promise<GateCommandResult>): Promise<GateCommandResult> {
  const context = declaredGateContext(command, { cwd, environment, configuration });
  const cleanTree = context ? { context, configuration, declared: true } : undefined;
  const before = cleanTree ? readCleanTreeGateProof(command, cwd, cleanTree)
    : readReusableVerificationProof(command, cwd, { configuration });
  if (before.ok) {
    log(`  Gate already verified: ${command}`);
    return { status: 0, stdout: '', stderr: '', reused: true };
  }

  log(`  Gate: ${command}`);
  const result = await launch();
  if (result.interrupted || result.signal) { return result; }
  const expectedIdentity = 'identity' in before ? before.identity : undefined;
  const proof = expectedIdentity && (cleanTree
    ? writeCleanTreeGateProof(command, cwd, { ...cleanTree, expectedIdentity, failed: result.status !== 0 })
    : result.status === 0 && writeReusableVerificationProof(command, cwd, { configuration, expectedIdentity }));
  if (result.status === 0) {
    log(proof && proof.ok ? `  Gate passed: ${command}`
      : `  Gate executed; proof unavailable (${proof ? proof.error : 'verification inputs unavailable at launch'}): ${command}`);
  }
  return result;
}

async function runUnadmittedDeclaredGates(commands: string[], cwd: string, log: ReviewPreparationLog, configuration?: ParallixConfiguration) {
  const env = verificationEnvironment(configuration?.forwardedEnvironment ?? { ...process.env });
  const batchId = randomUUID();
  for (const command of commands) {
    const result = await observeVerificationCommand({ root: cwd, mission: '', batchId, gate: command, command, phase: 'handoff', after: null },
      () => runDeclaredCommand(command, cwd, env, configuration, log, () => git.runToExit('bash', ['-c', command], { cwd, env })));
    if (result.status === 0) { continue; }
    const stdout = result.stdout.trim();
    const stderr = result.stderr.trim();
    return { ok: false, gate: command, stdout, stderr, exitCode: result.status,
      error: stderr || `Gate exited with status ${result.status}`, signal: result.signal ?? null,
      failureReason: gateFailureReasonFromProcess(result) };
  }
  return { ok: true };
}

function createDeclaredGateExecution(configuration?: ParallixConfiguration): ReviewPreparationWorkflowPorts['declaredGateExecution'] {
  return {
    async run(commands, root, log) {
      assertIndependentGateInvocation();
      if (!usesAdmittedVerification(root)) { return runUnadmittedDeclaredGates(commands, root, log, configuration); }

      const resource = resolveVerificationResource(root);
      const runner: GateCommandRunner = (command, args, options) =>
        runDeclaredCommand(command, options.cwd, options.env, configuration, log, () => runGateCommand(command, args, options));
      const result = await runPhaseGates('handoff', { configuration, slug: '', checkoutPath: root, log,
        maxParallel: 1, commandRunner: runner,
        gates: commands.map((command, order) => ({ key: `declared-${order}`, command, order, resource })),
      });
      const outcome = result.failedGate ?? result.outcomes?.find(gate => gate.interrupted);
      return { ok: result.ok, error: result.error ?? undefined, gate: outcome?.command ?? commands[0],
        stdout: outcome?.stdout, stderr: outcome?.stderr, exitCode: outcome?.exitCode ?? null,
        signal: outcome?.signal, failureReason: outcome?.failureReason };
    },
  };
}

function createVerificationPorts(configuration?: ParallixConfiguration): ReviewPreparationWorkflowPorts['verification'] {
  return {
    resolveEffectiveArea: (area, rootDir, missionDir) => resolveEffectiveArea(area, rootDir, missionDir),
    hasConfiguredCommand: rootDir => resolveVerificationAdapter(rootDir).command !== null,
    formatVerificationCommand: (area, rootDir) => formatVerificationCommand(area, rootDir),
    createVerificationProofIdentity: (command, rootDir) => createVerificationProofIdentity(command, rootDir, { configuration }),
    readReusableVerificationProof: (command, rootDir) => readReusableVerificationProof(command, rootDir, { configuration }),
    writeReusableVerificationProof: (command, rootDir, options) => writeReusableVerificationProof(command, rootDir, { ...options, configuration }),
    runVerificationGate: (area, options) => usesAdmittedVerification(options.rootDir)
      ? runConfiguredVerification(area, options.rootDir, configuration)
      : observeVerificationCommand({ root: options.rootDir, mission: '', batchId: randomUUID(), gate: 'verification',
        command: formatVerificationCommand(area, options.rootDir), phase: 'handoff', after: [] },
        () => runVerificationGate(area, { ...options, env: configuration?.forwardedEnvironment })),
    isTransientVerificationFailure: (output) => isTransientVerificationFailure(output),
  };
}

type ImplementerLaunch = NonNullable<import('../../../application/ports/execute-mission.js').ReviewPreparationRunResult['implementerLaunch']>;

export function createReviewPreparationPorts(configuration?: ParallixConfiguration, missionServices?: ReviewPreparationMissionServicesPort,
  executionContext?: LiveMissionExecutionContext, agentRoute?: import('../../../domain/agents.js').AgentRoute, pinnedAgent?: boolean,
  mappedPrimary?: import('../../../domain/agents.js').AgentRoute, observeImplementer?: (_launch: ImplementerLaunch) => void,
  lastImplementerRoute: import('../../../domain/agents.js').AgentRoute | null | undefined = agentRoute): ReviewPreparationWorkflowPorts {
  const routeFor = (agent?: string) => pinnedAgent === false && agent !== agentRoute?.agent ? undefined : agentRoute;
  return {
    declaredGateExecution: createDeclaredGateExecution(configuration),
    fileSystem: createReviewPreparationFileSystemPorts(),
    git: {
      commitMissionChanges: (rootDir, slug, log, error) => commitDirtyFiles(rootDir, slug, args => git.git(args), log, error),
      git: (args, options) => (options === undefined ? git.git(args) : git.git(args, options)),
      get run() { return git.run; },
      getCurrentBranch: (rootDir) => git.getCurrentBranch(rootDir),
      getWorktreeStatus: (rootDir) => git.getWorktreeStatus(rootDir),
      changeIdentity: createGitChangeIdentity,
    },
    missionUtils: {
      inferSlug: (explicitSlug) => missionUtils.inferSlug(explicitSlug),
      findMissionDir: (slug, rootDir) => missionUtils.findMissionDir(slug, rootDir),
      findMissionArea: (missionDir) => missionUtils.findMissionArea(missionDir),
      missionBranchName: (slug, rootDir) => missionUtils.missionBranchName(slug, rootDir),
      findCheckpoints: (missionDir) => missionUtils.findCheckpoints(missionDir),
      getPrimaryBranch: (rootDir) => missionUtils.getPrimaryBranch(rootDir),
    },
    backlog: {
      resolveTaskFile: (slug, rootDir) => backlog.resolveTaskFile(slug, rootDir),
      getTaskImplementer: (taskFile) => backlog.getTaskImplementer(taskFile),
      transitionTask: (slug, status, options) => backlog.transitionTask(slug, status, options),
    },
    forgejo: {
      readToken: (user) => forgejo.readToken(user, undefined, configuration),
      resolveForgejoSettings: (rootDir) => forgejo.resolveForgejoSettings(rootDir, configuration),
      createPr: (branch, user, token, options) => forgejo.createPr(branch, user, token, { ...options, configuration }),
      authenticatedReviewUrl: (user, token, rootDir) => forgejo.authenticatedReviewUrl(user, token, rootDir, configuration),
      resolveTrackingBranchSha: (branch, rootDir) => forgejo.resolveTrackingBranchSha(branch, rootDir),
    },
    reviewIdentity: {
      resolveReviewIdentity: (slug, rootDir) => resolveReviewIdentity(slug, rootDir),
    },
    setupReview: {
      bootstrapReviewSurface: (rootDir, setup, options) => setupReview.bootstrapReviewSurface(rootDir, setup, { ...options, forgejoHome: forgejo.resolveForgejoHome(rootDir, configuration) }),
      get apiRequest() { return setupReview.apiRequest; },
    },
    rebase: {
      isPaused: rootDir => rebaseInProgress(rootDir, args => git.git(args)),
      rebaseBeforeReviewRound: (slug, options) => {
        const rebaseOptions = options as Parameters<typeof rebaseBeforeReviewRound>[1];
        const resolverRoute = rebaseOptions.rebaseWorkflowOptions?.resolverRoute ?? lastImplementerRoute;
        return rebaseBeforeReviewRound(slug, {
          ...rebaseOptions,
          rebaseWorkflowOptions: {
            ...rebaseOptions.rebaseWorkflowOptions, configuration,
            ...(resolverRoute ? { resolverRoute } : {}),
          },
        });
      },
    },
    gatekeeper: {
      runGatekeeper: (slug, options) => gatekeeper.runGatekeeper(slug, { ...options, configuration }),
    },
    repositoryGates: {
      loadPhaseGates: (rootDir, phase) => loadPhaseGates(rootDir, phase),
      runPhaseGates: (phase, options) => runPhaseGates(phase, { ...options, configuration }),
    },
    verification: createVerificationPorts(configuration),
    nel: {
      computeNELRecord: (range, options) => computeNELRecord(range, options),
    },
    documentWriter: {
      get write() { return writeJson; },
    },
    productConfig: {
      isForgejoReviewEnabled: (rootDir) => isForgejoReviewEnabled(rootDir),
    },
    agents: {
      startAgent: async (step, options) => {
        const repairRoute = options.agentRoute ?? mappedPrimary ?? routeFor(options.agent);
        const launch = await startAgent(step, { ...options, configuration, agent: repairRoute?.agent ?? options.agent,
          agentRoute: repairRoute, pinnedAgent: pinnedAgent ?? (repairRoute ? agentRoute !== undefined : undefined),
          onLaunch: async event => {
            if (missionServices && executionContext) {
              const root = executionContext.missionWorktree;
              const services = await missionServices(root, { missionDir: root });
              await recordImplementerLaunch(String(options.slug), event.agent, services.store, services.lifecycle);
            }
            if (typeof options.onLaunch === 'function') { await options.onLaunch(event); }
          },
        });
        mappedPrimary = launch.mappedPrimary ?? mappedPrimary;
        lastImplementerRoute = launch.agentRoute;
        observeImplementer?.(launch);
        return launch;
      },
    },
    agentSelection: {
      eligibleAgentsForStep: (step, options) => eligibleAgentsForStep(step, { ...options, configuration }),
      selectAgent: (step, options) => selectAgent(step, { ...options, configuration }),
    },
  };
}

/**
 * Single use case instance for this adapter. Port methods resolve their module
 * bindings lazily, so one instance stays correct across mocked dependencies.
 */
const ports = createReviewPreparationPorts();
const useCase = new ReviewPreparationCommandUseCase(ports);

type UseCaseArgs<K extends keyof ReviewPreparationCommandUseCase> = ReviewPreparationCommandUseCase[K] extends (..._args: infer A) => unknown ? A : never;

/** @see ReviewPreparationCommandUseCase.verifyReviewPreparation */
function verifyReviewPreparation(...args: UseCaseArgs<"verifyReviewPreparation">) {
  return useCase.verifyReviewPreparation(...args);
}

/** Checked adapter options; lifecycle authority remains in the application use case. */
export type ReviewPreparationAdapterOptions = PerformReviewPreparationOptions & {
  configuration?: ParallixConfiguration;
  agentRoute?: import('../../../domain/agents.js').AgentRoute;
  lastImplementerRoute?: import('../../../domain/agents.js').AgentRoute | null;
  mappedPrimary?: import('../../../domain/agents.js').AgentRoute;
  pinnedAgent?: boolean;
  /** Caller metadata retained for bound review preparation mechanisms; the use case resolves its own authority. */
  forgejoUser?: string | null;
  reviewIdentity?: string | null;
};
async function performReviewPreparation(slug: string, options: ReviewPreparationAdapterOptions) {
  let implementerLaunch: ImplementerLaunch | undefined;
  const ports = createReviewPreparationPorts(options.configuration, options.missionServicesFn, options.executionContext,
    options.agentRoute, options.pinnedAgent, options.mappedPrimary, launch => {
      implementerLaunch = { agent: launch.agent, agentRoute: launch.agentRoute, mappedPrimary: launch.mappedPrimary };
    }, options.lastImplementerRoute);
  const result = await new ReviewPreparationCommandUseCase(ports).performReviewPreparation(slug, options);
  return implementerLaunch ? { ...result, implementerLaunch } : result;
}

/** @see ReviewPreparationCommandUseCase.resolveReviewPreparationReviewAssignment */
function resolveReviewPreparationReviewAssignment(...args: UseCaseArgs<"resolveReviewPreparationReviewAssignment">) {
  return useCase.resolveReviewPreparationReviewAssignment(...args);
}

/** @see ReviewPreparationCommandUseCase.runDeclaredGates */
function runDeclaredGates(...args: UseCaseArgs<'runDeclaredGates'>) {
  return useCase.runDeclaredGates(...args);
}

/** @see ReviewPreparationCommandUseCase.validateDeclaredGates */
function validateDeclaredGates(...args: UseCaseArgs<'validateDeclaredGates'>) {
  return useCase.validateDeclaredGates(...args);
}

/** @see ReviewPreparationCommandUseCase.captureNelAtReviewPreparation */
function captureNelAtReviewPreparation(slug: string, options: CaptureNelOptions) {
  return useCase.captureNelAtReviewPreparation(slug, options);
}

function findUnverifiableGoalCheckRow(evidenceRows: string[], rootDir: string) {
  return findUnverifiableGoalCheckRowWithPort(ports.fileSystem, evidenceRows, rootDir);
}

// CLI request parsing and process exit handling belong to the interfaces layer.
// The composition root binds this adapter's ports to `createReviewPreparationCommand`.
// Keep this module limited to its concrete adapter bindings and workflow seams.
export {
  collectGoalCheckEvidenceRows as _collectGoalCheckEvidenceRows,
  findUnverifiableGoalCheckRow,
  findUnverifiableGoalCheckRow as _findUnverifiableGoalCheckRow,
  verifyReviewPreparation,
  performReviewPreparation,
  resolveReviewPreparationReviewAssignment,
  gatekeeper,
  runDeclaredGates,
  captureNelAtReviewPreparation,
  validateDeclaredGates,
};
