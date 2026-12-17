import { missionId, type Mission } from '../../domain/mission.js';
import type { MissionStore } from '../domain-ports.js';
import type { HumanReviewPass } from '../ports/verification-policy.js';
import type { GateEvidenceScope } from '../ports/gate-evidence.js';
import type { OperationalHistoryEntry } from '../ports/operation-history.js';
import type { ChangeIdentityPort } from '../approval-coverage.js';
import type { Review } from '../../domain/review.js';

/** Record the human leg against the same revision and round the operator approved. */
export async function recordHumanReviewPass(mission: Mission, revision: string, comment: string | null,
  record: (_pass: HumanReviewPass) => Promise<void>, actor?: string): Promise<void> {
  const round = mission.review?.rounds.at(-1);
  if (!round || !revision) { throw new Error(`Human approval for ${mission.id} requires a review round and a readable revision.`); }
  await record({ missionId: mission.id, repositoryId: mission.repositoryId, round: round.number, revision, comment, ...(actor ? { actor } : {}) });
}

/** Find the original human verdict that still covers this round and candidate. */
export function currentHumanReviewPass(review: Review | null, revision: string, rows: readonly OperationalHistoryEntry[],
  sameReviewedChange: ChangeIdentityPort['sameReviewedChange'], scope?: GateEvidenceScope): OperationalHistoryEntry | undefined {
  const round = review?.rounds.at(-1);
  if (!round || (round.decision?.kind === 'approved' && round.decision.revocation)
    || (round.decision?.kind === 'changes-requested' && round.decision.source?.kind === 'operator')) { return undefined; }
  const { targetBranch, sourceBranch } = round.subject.change;
  return rows.findLast(row => {
    const pass = JSON.parse(row.eventData) as HumanReviewPass | null;
    return pass?.round === round.number && typeof pass.revision === 'string' && Number.isFinite(Date.parse(row.createdAt))
      && (!scope || (pass.repositoryId === scope.repositoryId && pass.missionId === scope.missionId))
      && (pass.revision === revision || sameReviewedChange?.(pass.revision, revision, targetBranch, sourceBranch) === true);
  });
}

/** Pin the round before publication. A later round cannot inherit this approval. */
export async function prepareHumanReviewPass(store: Pick<MissionStore, 'load'>, slug: string,
  record: (_pass: HumanReviewPass) => Promise<void>, expectedVersion?: number, actor?: string) {
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found' || !loaded.mission.review) { throw new Error(`Human approval for ${slug} requires a recorded review.`); }
  if (expectedVersion !== undefined && expectedVersion !== loaded.version) {
    throw new Error(`Human approval for ${slug} was submitted against a stale Mission version.`);
  }
  return async (revision: string, comment: string | null) => {
    const current = await store.load(missionId(slug));
    if (current.kind !== 'found' || current.version !== loaded.version) {
      throw new Error(`Human approval for ${slug} was submitted against a stale Mission version.`);
    }
    await recordHumanReviewPass(loaded.mission, revision, comment, record, actor);
  };
}
