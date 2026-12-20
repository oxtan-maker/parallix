/** Persistence authority is adapter-owned; this module composes its observers. */
import type { MissionStore, SessionMarkerPort } from '../application/domain-ports.js';
import type { MissionLifecycleService } from '../application/mission-lifecycle-service.js';
import type { ParallixConfiguration } from '../application/ports/configuration.js';
import type { IntegrationMissionServices } from '../application/ports/integration-records.js';
import type { OperationalHistoryService } from '../application/services/operational-history-service.js';
import type { ReviewActionHistoryPort } from '../application/ports/review-action-history.js';
import type { RepositoryId } from '../domain/repository.js';
import type { SqliteDatabaseAdapter } from '../adapters/sqlite/database-adapter.js';
import { createReviewLoopPorts, type ReviewLoopBindings, type ReviewLoopTarget } from '../adapters/review/review-loop.js';
import { bindReviewPersistence, reviewLoopBindings } from '../adapters/review/review-persistence.js';
import { createReviewStartPolicyPorts, createTestsActionPolicyFactory, type ReviewStartObservationServices } from './review-start-observation.js';
import { createPolicyActionPort } from './review-policy-actions.js';
import { missionId } from '../domain/mission.js';
import { parseAgentRoute } from '../domain/agents.js';
import { resolveAgentRouteFallbacks } from '../adapters/config/product-config.js';
import { FLOW_LAUNCH_CANCELLED_EVENT, FLOW_LAUNCH_EVENT, FLOW_LAUNCH_PREPARED_EVENT, recordedLaunches, type RunLaunch } from '../application/run-launch-history.js';
import type { StartReviewRound } from '../application/ports/review-round.js';

export { bindReviewPersistence, reviewLoopBindings };

export interface ReviewPersistenceAuthorities {
  readonly mission: {
    readonly store: MissionStore;
    readonly lifecycle: MissionLifecycleService;
    readonly operationalHistory: OperationalHistoryService | null;
    readonly repositoryId: RepositoryId;
    /** Needed only to run a policy-selected integration test through the integrate workflow. */
    readonly integration: IntegrationMissionServices['integration'];
  };
  readonly operatorState: {
    readonly db: SqliteDatabaseAdapter | null;
    readonly repositories: { readonly boardLaneEvents: ReviewStartObservationServices['lifecycle'] } | null;
  };
  readonly sessionMarker?: SessionMarkerPort | null;
}

/** One composition owner for Mission persistence and active review-start policy. */
export async function createPersistentReviewLoopPorts(
  slug: string,
  target: ReviewLoopTarget,
  bindings: ReviewLoopBindings & { readonly configuration: ParallixConfiguration },
  authorities: ReviewPersistenceAuthorities,
) {
  // Read commands and workflow observers never need the decision tokenizer.
  const { createReviewClassification } = await import('./review-classification.js');
  const { mission, operatorState } = authorities;
  const persistence = reviewLoopBindings(mission.store, mission.lifecycle, authorities.sessionMarker);
  const services = operatorState.db && operatorState.repositories && mission.operationalHistory
    ? { db: operatorState.db, store: mission.store, history: mission.operationalHistory,
      lifecycle: operatorState.repositories.boardLaneEvents, repositoryId: mission.repositoryId }
    : null;
  const policy = services
    ? createReviewStartPolicyPorts(target.executionContext, slug, bindings.configuration, services)
    : undefined;
  const policyActions = services && policy ? createPolicyActionPort({ slug, executionContext: target.executionContext,
    configuration: bindings.configuration, policy, integrationClaimHeld: bindings.integrationClaimHeld === true, missionServices: { store: mission.store, lifecycle: mission.lifecycle,
      integration: mission.integration, operationalHistory: mission.operationalHistory },
    policyFactory: createTestsActionPolicyFactory(bindings.configuration, services) }) : undefined;
  const actionHistory: ReviewActionHistoryPort = mission.operationalHistory ? {
    count: () => mission.operationalHistory!.countReviewActions(slug, mission.repositoryId),
    record: input => mission.operationalHistory!.recordReviewAction({
      repositoryId: mission.repositoryId, missionId: missionId(slug), ...input,
    }),
  } : {
    count: async () => { throw new Error('operational review action history unavailable'); },
    record: async () => { throw new Error('operational review action history unavailable'); },
  };
  const ports = createReviewLoopPorts(slug, target, {
    ...bindings,
    classification: createReviewClassification(slug, target.executionContext.missionWorktree, bindings.configuration.decision, bindings.configuration),
    ...persistence,
    ...(policy ? { reviewStartPolicy: policy } : {}),
    ...(policyActions ? { policyActions } : {}),
    actionHistory,
  });
  return ports;
}

/** Restore selection context from confirmed launches when a new CLI resumes review. */
export async function restoreReviewLaunchRoutes(request: Pick<StartReviewRound, 'slug' | 'isContinue' | 'reset' | 'implementer' | 'executionContext'>,
  { operationalHistory, repositoryId }: { operationalHistory: Pick<OperationalHistoryService, 'loadAllByTypeForMission'> | null; repositoryId: RepositoryId }):
  Promise<Pick<ReviewLoopBindings, 'implementerRoute' | 'lastImplementerRoute' | 'lastImplementerFamily'>> {
  if (!request.isContinue || request.reset || request.implementer || !operationalHistory) { return {}; }
  const mappings = resolveAgentRouteFallbacks(request.executionContext.missionWorktree);
  if (!Object.keys(mappings).length) { return {}; }
  const read = (type: string) => operationalHistory.loadAllByTypeForMission(type, request.slug);
  const [confirmed, cancelled] = await Promise.all([read(FLOW_LAUNCH_EVENT), read(FLOW_LAUNCH_CANCELLED_EVENT)]);
  const last = recordedLaunches([...confirmed, ...cancelled], repositoryId).get(request.slug)?.launches
    .findLast(launch => ['execute', 'implementer'].includes(launch.role));
  if (!last) { return {}; }
  const routes = last.mappedRoutes ?? await legacyMappedReviewRoutes(last, mappings, read);
  return reviewLaunchRouteBindings(last.family, routes, mappings);
}

function reviewLaunchRouteBindings(family: string, routes: { primary: string; actual: string } | undefined, mappings: Readonly<Record<string, string>>) {
  if (typeof routes?.primary !== 'string' || typeof routes.actual !== 'string' || !Object.hasOwn(mappings, routes.primary)) { return {}; }
  const implementerRoute = parseAgentRoute(routes.primary);
  if (!implementerRoute) { return {}; }
  const lastImplementerRoute = parseAgentRoute(routes.actual);
  if (lastImplementerRoute?.agent === family) { return { implementerRoute, lastImplementerRoute }; }
  return routes.actual === family ? { implementerRoute, lastImplementerFamily: family } : {};
}

async function legacyMappedReviewRoutes(last: RunLaunch, mappings: Readonly<Record<string, string>>,
  read: (_type: string) => ReturnType<OperationalHistoryService['loadAllByTypeForMission']>) {
  // Before exact routes were recorded, a matching preparation proves this
  // launch went through mapping admission. Require an unambiguous route pair.
  const possible = Object.entries(mappings).flatMap(([primary, target]) => [primary, target].filter(actual => {
    const route = parseAgentRoute(actual);
    return route?.agent === last.family && (route.model === last.model || `${route.provider}/${route.model}` === last.model);
  }).map(actual => ({ primary, actual })));
  if (possible.length !== 1) { return undefined; }
  const prepared = (await read(FLOW_LAUNCH_PREPARED_EVENT)).some(row => {
    try {
      const entry = JSON.parse(row.eventData) as Pick<RunLaunch, 'repositoryId' | 'missionId' | 'runId'> | null;
      return entry?.repositoryId === last.repositoryId && entry.missionId === last.missionId && entry.runId === last.runId;
    } catch { return false; }
  });
  return prepared ? possible[0] : undefined;
}
