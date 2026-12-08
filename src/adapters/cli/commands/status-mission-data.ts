import type { StatusMissionData } from '../../../application/ports/cli-workflows.js';
import type { Mission } from '../../../domain/mission.js';
import type { MissionCard } from '../../../application/projections/mission-board.js';
import { attentionAction, attentionReason } from '../../../application/projections/board.js';
import { projectMissionActivity, type MissionActivitySource } from '../../../application/projections/mission-activity.js';
import { recordedClassification } from '../../../domain/mission-authoring.js';
import { latestEvidencedCheckpoint, type GoalCheckRow } from '../../../domain/checkpoint.js';
import { latestIntegrationRepair } from '../../../application/integration-repair-review.js';
import { readLegacyTaskContent } from '../../backlog/legacy-task-content.js';
import { readLegacyMissionContent, readLegacyReviewSnapshot } from '../../backlog/legacy-mission-content.js';
import { parseReviewPublication } from '../../review/review-publication.js';

/** Carried rows name their source checkpoint; freshly recorded rows have no provenance key. */
function statusGoalCheckRow(row: GoalCheckRow) {
  return { criterion: row.criterion, criterionId: row.criterionId ?? null, evidence: row.evidence, ...(row.carriedFrom ? { carriedFrom: row.carriedFrom } : {}) };
}

type RecordedMission = { readonly mission: Mission; readonly version: number } | null;
type StatusSources = { recorded: RecordedMission; card: MissionCard | null; latest: ReturnType<typeof latestEvidencedCheckpoint>; brief: Mission['brief']; legacyTask: ReturnType<typeof readLegacyTaskContent> | null; legacyMission: ReturnType<typeof readLegacyMissionContent>; legacyReview: ReturnType<typeof readLegacyReviewSnapshot> };

export function projectStatusMissionData(recorded: RecordedMission, card: MissionCard | null, slug: string, rootDir: string,
  waveChildren: readonly Mission[] = []): StatusMissionData {

  // The brief, the declared gates and the write version come from the
  // Mission store, not the board card: the card is a board view, while
  // these are Mission state.
  const latest = latestEvidencedCheckpoint(recorded?.mission.checkpoints ?? []);
  const brief = recorded?.mission.brief ?? null;
  const taskRef = recorded?.mission.externalTaskRef ?? null;
  const legacyTask = taskRef ? readLegacyTaskContent(taskRef, rootDir) : null;
  const legacyMission = readLegacyMissionContent(slug, rootDir);
  const legacyReview = readLegacyReviewSnapshot(slug, rootDir);
  const sources = { recorded, card, latest, brief, legacyTask, legacyMission, legacyReview };
  return {
    activity: card ? projectMissionActivity(card as MissionActivitySource) : null,
    providerObservation: card?.execution ? { observedAt: card.execution.observedAt, limitations: card.execution.limitations } : null,
    ...authoringFields(sources),
    ...criteriaFields(sources),
    ...checkpointFields(sources),
    ...identityFields(sources),
    ...lifecycleFields(sources),
    ...waveFields(recorded, waveChildren),
    ...legacyFields(sources),
    ...reviewFields(sources),
  };
}

function waveFields(recorded: RecordedMission, children: readonly Mission[]) {
  const mission = recorded?.mission;
  return {
    wave: mission?.wave ? { role: 'parent' as const, children: mission.wave.children.map(id => {
      const child = children.find(entry => entry.id === id);
      return { id, dependencies: [...(child?.dependencies ?? [])] };
    }) } : mission?.waveParentId ? { role: 'child' as const, parentId: mission.waveParentId } : null,
    largeMissionRiskException: mission?.largeMissionRiskException ?? null,
  };
}

function authoringFields({ recorded, brief }: StatusSources) {
  return {
    classification: recordedClassification(recorded?.mission.labels ?? []),
    brief: brief
      ? { goal: brief.goal, why: brief.why, scope: brief.scope, outOfScope: [...brief.outOfScope] }
      : null,
    description: recorded?.mission.description ?? null,
    declaredGates: [...(recorded?.mission.declaredGates ?? [])],
    predictedNelBucket: recorded?.mission.predictedNelBucket ?? null,
    reproductionTest: recorded?.mission.reproductionTest ?? null,
    defectProvenance: recorded?.mission.defectProvenance ?? null
  };
}

function criteriaFields({ recorded }: StatusSources) {
  return {
    successCriteria: [...(recorded?.mission.successCriteria ?? [])],
    successCriterionIds: recorded?.mission.successCriterionIds,
    completedSuccessCriteria: [...(recorded?.mission.completedSuccessCriteria ?? [])],
    dependencies: [...(recorded?.mission.dependencies ?? [])]
  };
}

function checkpointFields({ recorded, card, latest }: StatusSources) {
  return {
    checkpoints: (recorded?.mission.checkpoints ?? []).map((checkpoint) => ({
      name: checkpoint.name,
      repair: checkpoint.repair,
      description: checkpoint.firstLine ?? '',
      recorded: checkpoint.goalCheck.length > 0,
      goalCheck: checkpoint.goalCheck.map(statusGoalCheckRow),
    })),
    goalCheck: latest ? latest.goalCheck.map(statusGoalCheckRow) : [],
    nextAction: latest?.nextActionText ?? null,
    // A recorded checkpoint names itself. Only fall back to the board
    // card when nothing is recorded, so the reported name can never
    // belong to a different checkpoint than the Goal Check rows below it.
    checkpoint: latest?.name ?? card?.checkpoint,
    checkpointDescription: card?.checkpointDescription
  };
}

function identityFields({ recorded, card }: StatusSources) {
  return {
    assignee: recorded?.mission.assignee ?? null,
    // The task card owns `title`, so it comes from the card. ADR 0053 keeps
    // recorded Mission state in the operator database, but the stored title is
    // written at `px draft` intake while MISSION.md is still the scaffold, so
    // reading it from the aggregate reports the literal `<Title> (slug)`
    // placeholder.
    title: card?.title ?? recorded?.mission.title ?? null,
    version: recorded?.version ?? null
  };
}

function lifecycleFields({ recorded, card }: StatusSources) {
  return {
    externalTaskRef: recorded?.mission.externalTaskRef
      ? {
        source: recorded.mission.externalTaskRef.source,
        id: recorded.mission.externalTaskRef.id,
        url: recorded.mission.externalTaskRef.url,
      }
      : null,
    missionStatus: recorded?.mission.status ?? card?.status,
    // Retained for the JSON compatibility surface; lifecycle presentation
    // reads missionStatus above, never this frozen intake field.
    backlogStatus: card?.rawStatus ?? card?.status ?? recorded?.mission.status ?? 'unknown',
    closedAt: recorded?.mission.closedAt ?? null
  };
}

function legacyFields({ legacyTask, legacyMission, legacyReview }: StatusSources) {
  return {
    legacyTaskContent: legacyTask?.content ?? null,
    legacyTaskError: legacyTask?.error ?? null,
    legacyMissionContent: legacyMission.content,
    legacyMissionError: legacyMission.error,
    legacyReviewStateContent: legacyReview.content,
    legacyReviewStateError: legacyReview.error
  };
}

function reviewFields({ recorded, card }: StatusSources) {
  const action = card && !card.reviewRecovery ? attentionAction(card, attentionReason(card)) : null;
  return {
    workflowNextAction: action?.display,
    ...reviewCardFields(card),
    reviewPublicationGaps: statusReviewPublicationGaps(recorded),
    integrationRepair: recorded ? latestIntegrationRepair(recorded.mission) : null,
  };
}

function reviewCardFields(card: MissionCard | null) {
  return {
    gateNote: statusGateNote(card),
    humanReviewDue: statusHumanReviewDue(card),
    reviewPhase: card?.reviewPhase,
    reviewRound: card?.reviewRound,
    reviewLiveness: card?.reviewLiveness,
    reviewRecovery: card?.reviewRecovery,
    reviewDisposition: card?.reviewDisposition,
    approvalOwed: card?.approvalOwed,
    sameAgentReview: card?.sameAgentReview,
    awaitingApprovals: card?.awaitingApprovals,
    reviewProgress: card?.reviewProgress ?? null,
    approvalCoverage: card?.approvalCoverage ?? null,
    // The board card's rounds are the review-round read model; status carries
    // them through unchanged rather than widening each field into a mirror type
    // that could contradict the board (TASK-2846).
    reviewHistory: card?.reviewHistory ?? []
  };
}

function statusGateNote(card: MissionCard | null) { return card?.gateNote ?? null; }
function statusHumanReviewDue(card: MissionCard | null) { return card?.humanReviewDue ?? null; }

function statusReviewPublicationGaps(recorded: RecordedMission) {
  return (recorded?.mission.review?.reviewEvents ?? []).flatMap(event => {
    const publication = parseReviewPublication(event.followUpReference);
    return publication && publication.state !== 'completed' ? [{
      eventType: event.eventType,
      round: publication.round,
      actor: publication.actor,
      revision: publication.revision,
      status: publication.state,
      error: publication.error,
    }] : [];
  });
}
