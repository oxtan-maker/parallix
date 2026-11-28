import { missionId, type Mission } from '../../domain/mission.js';
import type { MissionStore } from '../domain-ports.js';
import type { HumanReviewPass } from '../ports/verification-policy.js';

/** Record the human leg against the same revision and round the operator approved. */
export async function recordHumanReviewPass(mission: Mission, revision: string, comment: string | null,
  record: (_pass: HumanReviewPass) => Promise<void>): Promise<void> {
  const round = mission.review?.rounds.at(-1);
  if (!round || !revision) { throw new Error(`Human approval for ${mission.id} requires a review round and a readable revision.`); }
  await record({ missionId: mission.id, repositoryId: mission.repositoryId, round: round.number, revision, comment });
}

/** Pin the round before publication. A later round cannot inherit this approval. */
export async function prepareHumanReviewPass(store: Pick<MissionStore, 'load'>, slug: string,
  record: (_pass: HumanReviewPass) => Promise<void>, expectedVersion?: number) {
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) { throw new Error(`Human approval for ${slug} requires a recorded review.`); }
  if (expectedVersion !== undefined && expectedVersion !== loaded.version) {
    throw new Error(`Human approval for ${slug} was submitted against a stale Mission version.`);
  }
  return (revision: string, comment: string | null) => recordHumanReviewPass(loaded.mission, revision, comment, record);
}
