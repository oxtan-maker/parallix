import { createLeadOperatorJudgment } from './lead-operator-judgment.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import fs from 'node:fs';

import * as fmt from '../application/presentation/cli-format.js';

import { findTaskFile } from '../adapters/backlog/backlog.js';

import { attentionAction, attentionReason, type AttentionAction } from '../application/projections/board.js';
import { agentIsWorking } from '../application/projections/mission-board.js';
import { reviewNextAction } from '../application/projections/workflow-board.js';
import { attentionDetail, observationFromAttention, type AttentionObservation, type SupervisorPort } from '../application/recovery-supervisor.js';
import type { ApplicationOutcome } from '../application/contracts.js';
import { boardCommandRequest, type BoardCommandDispatcher, type BoardCommandRequest } from '../application/controller/board-command.js';
import { claimRecoveryLock } from '../adapters/filesystem/recovery-claim.js';
import { pollingPause } from '../adapters/process/polling-pause.js';
import { missionId } from '../domain/mission.js';
import { conventionalWorktreePath, resolveWorktree } from '../adapters/git/worktree.js';
import { git } from '../adapters/git/git.js';

import { createProductionApplicationServices } from './application-services.js';

import type { CliServiceScope } from './cli-service-scope.js';

type LeadServices = Awaited<ReturnType<typeof createProductionApplicationServices>>;
type BoardReader = NonNullable<NonNullable<LeadServices['presentationCapabilities']>['boardProjection']>;

export function createLeadSupervisorPort(
  services: LeadServices,
  forwards: Set<Promise<unknown>>,
  context: LeadCompositionContext,
): SupervisorPort {
  const { rootDir } = context;
  const builder = services.presentationCapabilities?.boardProjection;
  if (!builder) { throw new Error('board projection is unavailable for px lead'); }
  // The board's own "needs your attention" queue, rebuilt from the
  // authorities every time it is asked for: the supervisor acts on what is
  // true now, never on a snapshot it kept (ADR 0053).
  const queue = async (): Promise<AttentionObservation[]> => (await builder.build()).attentionQueue
    .map(item => observationFromAttention(item, leadHeadSha(item.missionId)));
  const port: SupervisorPort = {
    attention: queue,
    // The operator database holds every sibling worktree's missions; this
    // checkout's task files only hold what its branch has seen. Lead is
    // started from any worktree, so the store answers first.
    missionExists: async (mission) => (await services.mission?.store.load(missionId(mission)))?.kind === 'found'
      || findTaskFile(mission, rootDir) !== null,
    // Liveness comes straight from the execution activity projection for the one
    // mission being acted on. Rebuilding the whole board to answer it made a
    // pass cost one projection per question (ADR 0053: the board is a read
    // model, not the only way to read a fact).
    liveness: async (mission) => {
      if (!services.operatorState.repositories || !services.operatorState.db) {
        throw new Error(`Execution activity for ${mission} is unreadable: the operator database is unavailable`);
      }
      const card = await builder.buildMissionCard(missionId(mission));
      if (!card) { throw new Error(`Mission ${mission} is unavailable for execution observation`); }
      const work = card.currentWork;
      const recovery = card.reviewRecovery;
      const waiting = recovery?.action === 'refuse-unconfirmed' || recovery?.action === 'stop-and-confirm';
      const reason = attentionReason(card);
      const action = attentionAction(card, reason);
      const working = Boolean(card.workflowOperation) || agentIsWorking(card);
      return {
        working,
        waiting,
        action,
        detail: waiting ? recovery.guidance : work ? `${work.phase} — ${work.summary} (${work.freshness}, ${work.updatedAt})`
          : card.workflowOperation ? `workflow ${card.workflowOperation.id} is ${card.workflowOperation.phase}`
            : action ? `Current Board action: ${action.display}` : (working ? reviewNextAction(card) : null) ?? attentionDetail(reason),
      };
    },
    runAction: createLeadActionRunner(builder, context.scope, forwards),
    claimRecovery: async (mission) => claimRecoveryLock(mission),
    wait: pollingPause,
    // A fresh agent context in the existing mission worktree. It is not the
    // failed session resumed, and it is not an ADR 0048 repair bounce: the
    // supervisor supplies context, and the agent diagnoses. Recovery is
    // published as current work so the mission shows as being recovered.
    launchRecovery: context.launchRecovery,
  };
  return { ...port, ...createLeadOperatorJudgment(services, port, context.configuration) };
}
async function refusedLeadAdmission(builder: BoardReader, mission: string, refused: AttentionAction, result: ApplicationOutcome<unknown>) {
  const detail = result.error?.message ?? result.status;
  if (result.error?.kind === 'execution' || result.error?.kind === 'unavailable') { throw new Error(detail); }
  const card = await builder.buildMissionCard(missionId(mission)).catch(() => null);
  if (!card) { return { detail }; }
  const reason = attentionReason(card);
  const action = attentionAction(card, reason);
  if (action?.kind === refused.kind && !action.operatorOnly) { return { detail }; }
  return { detail: `${detail}. ${action ? `Current action: ${action.display}` : attentionDetail(reason)}` };
}

function leadController(controller: BoardCommandDispatcher | undefined, mission: string) {
  if (!controller?.admit || !controller.waitForWorkflow) { throw new Error(`Workflow admission unavailable for ${mission}`); }
  return { admit: controller.admit.bind(controller), wait: controller.waitForWorkflow.bind(controller) };
}

async function settleLeadForward(
  wait: NonNullable<BoardCommandDispatcher['waitForWorkflow']>, id: string, request: BoardCommandRequest, close: () => Promise<void>,
): Promise<void> {
  try {
    const settled = await wait(id, request);
    if (settled.status !== 'completed') { throw new Error(settled.error?.message ?? settled.status); }
  } finally { await close(); }
}

function leadMayForward(action: AttentionAction): action is AttentionAction & { kind: 'active:execute' | 'review:submit' } {
  return !action.operatorOnly && (action.kind === 'active:execute' || action.kind === 'review:submit');
}

function createLeadActionRunner(
  builder: BoardReader, scope: CliServiceScope, forwards: Set<Promise<unknown>>,
): SupervisorPort['runAction'] {
  // The admitted command owns current-work publication. Lead only keeps its
  // forwarding promise so it cannot invent a second operation identity.
  const startForward = (action: AttentionAction, work: () => Promise<unknown>) => {
    fmt.log.info(`[lead] Started ${action.display}; continuing to supervise the fleet.`);
    const forward: Promise<unknown> = work()
      .catch((error) => fmt.log.fail(`[lead] ${action.display} stopped: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => { forwards.delete(forward); });
    forwards.add(forward);
  };
  return async (mission, action, observation, signal) => {
    if (!leadMayForward(action)) {
      return { detail: `${action.display} requires the operator` };
    }
    const { kind } = action;
    const missionWorktree = resolveWorktree(mission, {});
    if (!missionWorktree) { return { detail: `Restore the Mission worktree for ${mission} before restarting work` }; }
    const target = await scope.openWorkflowServices(missionWorktree, undefined,
      id => builder.buildMissionCard(id, { freshReviewEntry: true }));
    let forwarding = false;
    try {
      const controller = leadController(target.presentationCapabilities?.commandController, mission);
      if (observation?.missionVersion === undefined) { return { detail: `Mission version unavailable for ${mission}` }; }
      if (signal?.aborted) { return; }
      const request = boardCommandRequest({ missionId: mission, kind,
        missionStatusAtRequest: observation.lane, missionVersionAtRequest: observation.missionVersion,
        actor: 'automation', activityActor: 'lead',
        ...(kind === 'review:submit' ? { invocation: { command: 'review', args: [mission] } } : {}),
        cancellation: { get requested() { return signal?.aborted === true; }, stopOwnedWorkflow: kind === 'active:execute' },
      });
      const result = await controller.admit(request);
      if (result.status !== 'accepted') { return await refusedLeadAdmission(builder, mission, action, result); }
      forwarding = true;
      startForward(action, () => settleLeadForward(controller.wait, result.operation.id, request, () => target.operatorState.close()));
    } finally {
      if (!forwarding) { await target.operatorState.close(); }
    }
  };
}

interface LeadCompositionContext {
  configuration: ParallixConfiguration;
  rootDir: string;
  scope: CliServiceScope;
  launchRecovery: SupervisorPort['launchRecovery'];
}

function leadHeadSha(mission: string): string | null {
  const worktree = resolveWorktree(mission, {});
  if (!worktree) { return null; }
  try { return git(['-C', worktree, 'rev-parse', 'HEAD'], { stdio: 'pipe' }).stdout.trim() || null; }
  catch { return null; }
}

export function leadRecoveryWorkspace(request: Parameters<SupervisorPort['launchRecovery']>[0]) {
  const missionWorktree = resolveWorktree(request.missionId, {});
  const expectedWorktree = conventionalWorktreePath(request.missionId);
  const worktree = missionWorktree ?? expectedWorktree;
  if (!fs.existsSync(worktree)) { throw new Error(`No workspace exists for ${request.missionId}`); }
  const prompt = missionWorktree ? request.instruction : `${request.instruction}\n\n`
    + `The expected mission workspace ${expectedWorktree} does not currently resolve to the mission branch. `
    + 'Diagnose and repair its git worktree state while preserving unrelated changes.';
  if (!missionWorktree) {
    fmt.log.warn(`[lead] Expected workspace ${fmt.path(worktree)} is not attached to mission/${request.missionId}; the recovery agent will diagnose it inside the existing sandbox`);
  }
  return { worktree, prompt };
}
