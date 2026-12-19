import { AsyncLocalStorage } from 'node:async_hooks';
import type { ReviewEntryBlockReader } from '../application/review-entry-availability.js';
import type { MissionStore } from '../application/domain-ports.js';
import type { ReviewOperatorResumePort } from '../application/ports/review-round.js';
import { MissionCheckpointService } from '../application/mission-checkpoint-service.js';
import { missionId } from '../domain/mission.js';
import { currentReviewRound } from '../domain/review.js';
import { activeFixingReview, assessReviewOperatorResume, reviewBudgetGuidance, reviewEntryOwnershipRefusal } from '../application/review-recovery.js';
import { reviewActionLimitReached } from '../application/review-loop/action-limit.js';
import type { ReviewLivenessReader } from '../application/projections/review-liveness.js';
import type { ReviewOperatorResumePermit } from '../application/review-recovery.js';

const cliInvocation = new AsyncLocalStorage<boolean>();

type CountReviewActions = (_slug: string) => Promise<number>;

async function reviewBudgetRefusal(slug: string, limit: number | undefined, count?: CountReviewActions, allowHeadroom = false) {
  const used = await count?.(slug).catch(() => undefined);
  if (used === undefined || limit === undefined) {
    return { outcome: 'unavailable' as const, reason: 'Current Review action budget is unavailable' };
  }
  return !allowHeadroom && reviewActionLimitReached(used, limit)
    ? { outcome: 'refused' as const, recovery: null, reason: reviewBudgetGuidance(slug, used, limit) }
    : null;
}

/** Reentrant public CLI calls are nested work, even without a publisher. */
export function withinCliInvocation<T>(requested: boolean, invoke: (_direct: boolean) => T): T {
  const direct = requested && !cliInvocation.getStore();
  return cliInvocation.run(true, () => invoke(direct));
}

/** Borrowed registries and automatic/nested work receive no acknowledgment port. */
export function bindReviewOperatorResume(
  store: MissionStore,
  direct: boolean,
  options: {
    readonly nestedWork?: unknown;
    readonly integrationOwnsReview?: unknown;
    readonly countReviewActions?: CountReviewActions;
  },
  readReviewLiveness?: ReviewLivenessReader,
  permit?: ReviewOperatorResumePermit | null,
  readEntryBlock?: ReviewEntryBlockReader,
): ReviewOperatorResumePort | undefined {
  if (!direct || options.nestedWork || options.integrationOwnsReview) { return undefined; }
  return {
    assess: async (slug, actionLimit) => {
      const loaded = await store.load(missionId(slug));
      const assessment = await assessReviewOperatorResume(slug, async () => loaded, readReviewLiveness, permit);
      if (assessment.outcome === 'permitted' && permit && loaded.kind === 'found') {
        const block = await readEntryBlock?.(loaded.mission, { operatorInvocation: permit.actor === 'operator' });
        if (block) { return { outcome: 'refused', recovery: null, reason: block.detail }; }
        if (permit.actor !== 'operator' && !assessment.recovery.humanStop) {
          const { mission } = loaded;
          const allowHeadroom = permit.actor === 'board'
            && activeFixingReview(mission.status, mission.review && currentReviewRound(mission.review).phase);
          return await reviewBudgetRefusal(slug, actionLimit, options.countReviewActions, allowHeadroom) ?? assessment;
        }
      }
      return assessment;
    },
    acknowledge: async slug => {
      await new MissionCheckpointService(store).acknowledgeOperatorResume({
        operationId: `review-entry:${slug}`, missionId: missionId(slug),
        capabilities: new Set(['checkpoint:record']), actor: 'px review operator', occurredAt: new Date().toISOString(),
      });
    },
  };
}

export function bindAutomaticReviewEntry(store: MissionStore, read: ReviewLivenessReader,
  readEntryBlock: ReviewEntryBlockReader, countReviewActions?: CountReviewActions) {
  return async (slug: string, actionLimit: number): Promise<string | null> => {
    const loaded = await store.load(missionId(slug));
    if (loaded.kind !== 'found') { return loaded.kind === 'unavailable' ? loaded.reason : `Review authority for ${slug} is unavailable.`; }
    return await reviewEntryOwnershipRefusal(loaded.mission, read)
      ?? (await readEntryBlock(loaded.mission))?.detail
      ?? (await reviewBudgetRefusal(slug, actionLimit, countReviewActions))?.reason ?? null;
  };
}
