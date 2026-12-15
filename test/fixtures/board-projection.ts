import { repositoryId as fixtureRepositoryId } from '../../src/domain/repository.js';
import { missionId as fixtureMissionId } from '../../src/domain/mission.js';
import { agentFamily as fixtureAgentFamily } from '../../src/domain/agents.js';
import { changeRevision, currentReviewRound } from '../../src/domain/review.js';
import { PANEL_POLICY_VERSION } from '../../src/domain/classifier-review.js';
import { fixtureMission, pendingReview } from './mission-builders.js';
import { projectMissionCard } from '../../src/application/projections/mission-board.js';
/**
 * Mocked BoardProjection data for the Ink TUI component tests.
 *
 * These fixtures are plain data — no test that uses them launches an agent,
 * touches Forgejo, reads a repository, or runs a workflow command.
 */
import { attentionAction, attentionSources, IN_FLIGHT_WIP_LANES } from '../../src/application/projections/board.js';
import type {
  AttentionItem,
  AttentionReason,
  BoardMetrics,
  BoardProjection,
  BoardStage,
  MetricSeries,
} from '../../src/application/projections/board.js';
import type { BoardLane, MissionCard } from '../../src/application/projections/mission-board.js';
import type { AgentFamily } from '../../src/domain/agents.js';
import type { MissionId } from '../../src/domain/mission.js';
import type { RepositoryId } from '../../src/domain/repository.js';

const emptySeries: MetricSeries = { series: [], missingHistoryFallback: 'skip' };

export const emptyMetrics: BoardMetrics = {
  health: { state: 'no-telemetry' },
  analytics: { freshness: 'fresh', revision: 'history-fixture', refreshedAt: '2026-01-01T00:00:00.000Z', reason: null },
  provenance: {
    repositoryId: fixtureRepositoryId('test-repo'),
    evaluatedWindow: { startedAt: null, endedAt: null },
    sampleSize: 0,
    newestEventTimestamp: null,
    rejectedOrMissingIdentityRowCount: 0,
    adapterSucceeded: true,
  },
  cumulativeFlow: emptySeries,
  cumulativeFlowByState: { series: [], missingHistoryFallback: 'skip' },
  medianStateTimes: emptySeries,
  medianAgentRuntime: emptySeries,
  medianCycleTimeByState: { series: [], missingHistoryFallback: 'skip' },
  throughput: emptySeries,
  reviewBounceRate: emptySeries,
  medianAgeByLane: { series: [], missingHistoryFallback: 'skip' },
  agentAvailability: [],
  bottleneck: {
    sentence: 'Bottleneck unavailable: history is missing.',
    inputs: { lane: null, medianAgeMinutes: null, reviewBounceRate: null },
  },
};

export const ALL_LANES: readonly BoardLane[] = [
  'backlog', 'refined', 'active', 'review', 'integration', 'done',
];

/** A card with every optional projection fact absent. */
export function makeCard(overrides: Partial<MissionCard> = {}): MissionCard {
  const { verificationFacts, ...cardOverrides } = overrides;
  const card: Omit<MissionCard, 'verificationFacts'> = {
    id: fixtureMissionId('task-9999'),
    repositoryId: fixtureRepositoryId('test-repo'),
    title: 'Test task-9999',
    labels: [],
    lane: 'active',
    status: 'active',
    rawStatus: 'active',
    closed: false,
    agent: null,
    checkpoint: null,
    checkpointDescription: null,
    checkpointEvidence: [],
    nextActionText: null,
    gate: 'not-run',
    pullRequest: null,
    reviewApproved: false,
    reviewRound: null,
    reviewPhase: null,
    humanReviewDue: null, policySelection: null,
    reviewProgress: null,
    reviewDisposition: null,
    reviewHistory: [],
    currentWork: null,
    blockingReason: null,
    flags: [],
    commands: [],
    ...cardOverrides,
  };
  return { ...card, verificationFacts: verificationFacts ?? { status: card.status,
    reviewPhase: card.reviewPhase, checkpointRepairPending: false, humanIntervention: false,
    ownedAction: false, humanOnlyReason: null } };
}

/** Pending joint review with Jev replacing a selected reviewer on the current revision. */
export function makeJevReviewCard(): MissionCard {
  const slug = 'task-joint-review';
  const review = pendingReview(slug);
  const round = currentReviewRound(review);
  const revision = changeRevision('a'.repeat(40));
  const replacedReviewer = fixtureAgentFamily('vibe');
  const mission = fixtureMission(slug, { status: 'review', review: { ...review, rounds: [{
    ...round,
    subject: { ...round.subject, revision },
    reviewerPolicy: {
      revision, mode: 'two-independent', selected: [round.reviewer, replacedReviewer], independentAvailable: 2,
      requiredApprovals: 2, unavailable: [], fallbackReason: null,
      classifierApproval: {
        replacedReviewer, decidedAt: '2026-11-24T10:00:00.000Z',
        source: {
          kind: 'classifier', identity: 'jev', decisionId: 'joint-clear', provider: 'local', model: 'jev',
          packetHash: 'b'.repeat(64), priorRevision: 'c'.repeat(40), candidateRevision: revision, findingIds: ['F1'],
          policyVersion: PANEL_POLICY_VERSION, label: 'addresses', score: 0.9,
        },
      },
    },
  }] } });
  return projectMissionCard(mission, {
    latestGate: 'passed', reviewApproval: null, currentWork: null, blockingReason: null, flags: [],
  });
}

/** A card with every projection fact present. */
export function makeFullCard(overrides: Partial<MissionCard> = {}): MissionCard {
  return makeCard({
    id: fixtureMissionId('task-1234') as MissionId,
    title: 'Full card title',
    lane: 'review',
    status: 'review',
    rawStatus: 'review',
    agent: fixtureAgentFamily('custom') as AgentFamily,
    checkpoint: 'CP-2.md',
    checkpointDescription: 'CP-2: components extracted',
    nextActionText: 'run the verification gate',
    gate: 'passed',
    pullRequest: {
      kind: 'pull-request',
      provider: 'forgejo',
      id: '42',
      url: 'https://example.invalid/pr/42',
      sourceBranch: 'mission/task-1234',
      targetBranch: 'main',
    },
    reviewApproved: true,
    blockingReason: 'waiting on upstream fix',
    ...overrides,
  });
}

export function makeStage(lane: BoardLane, cards: readonly MissionCard[] = []): BoardStage {
  return { lane, cards, count: cards.length };
}

/** Build a full BoardProjection from a lane→cards map. */
export function makeProjection(
  cardsByLane: Partial<Record<BoardLane, readonly MissionCard[]>> = {},
  repositoryId = 'test-repo',
): BoardProjection {
  const stages = ALL_LANES.map((lane) => makeStage(lane, cardsByLane[lane] ?? []));
  return {
    version: 1,
    repositoryId: fixtureRepositoryId(repositoryId),
    stages,
    attentionQueue: [],
    wipCounts: stages.map((stage) => ({ lane: stage.lane, count: stage.count })),
    inFlightWip: stages.filter((stage) => IN_FLIGHT_WIP_LANES.has(stage.lane)).reduce((count, stage) => count + stage.count, 0),
    availableActions: [],
    operationLog: [],
    metrics: emptyMetrics,
    sourceFacts: [],
  };
}

/** Build `count` distinct cards in one lane, slugged task-0001…task-NNNN. */
export function makeCards(count: number, lane: BoardLane): MissionCard[] {
  return Array.from({ length: count }, (_unused, index) =>
    makeCard({
      id: `task-${String(index + 1).padStart(4, '0')}` as MissionId,
      lane,
      title: `Mission ${index + 1}`,
    }),
  );
}

/** Build an AttentionItem from a card, reason, and rank. */
export function makeAttentionItem(
  card: MissionCard,
  reason: AttentionReason,
  rank: number,
): AttentionItem {
  return {
    missionId: card.id,
    rank,
    reason,
    card,
    action: attentionAction(card, reason),
    dependsOnSources: attentionSources(reason),
  };
}
