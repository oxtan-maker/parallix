import { REVIEW_ROUND_COLUMNS } from './review-round-columns.js';
import type { MissionId } from '../../domain/mission.js';
import type { ReviewProjectionFact } from '../../application/projections/board-readers.js';
import { hydrateReviewProjection, type MissionReviewEventRecord, type MissionReviewFindingRecord, type MissionReviewRecord, type MissionReviewResolutionRecord, type MissionReviewRoundRecord } from './mission-serialization.js';
import type { SqliteDatabaseAdapter } from './database-adapter.js';

type ReviewDatabase = Pick<SqliteDatabaseAdapter, 'query'>;
const MAX_MISSIONS_PER_BATCH = 999;

function byMission<T extends { readonly mission_id: string }>(rows: readonly T[]): ReadonlyMap<string, readonly T[]> {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const values = grouped.get(row.mission_id) ?? [];
    values.push(row);
    grouped.set(row.mission_id, values);
  }
  return grouped;
}

export class SqliteReviewProjectionReader {
  private readonly db: ReviewDatabase;

  constructor(database: ReviewDatabase) {
    this.db = database;
  }

  async loadReviews(ids: readonly MissionId[]): Promise<ReadonlyMap<MissionId, ReviewProjectionFact>> {
    if (ids.length === 0) { return new Map(); }
    if (ids.length > MAX_MISSIONS_PER_BATCH) {
      const chunks: ReadonlyMap<MissionId, ReviewProjectionFact>[] = [];
      for (let offset = 0; offset < ids.length; offset += MAX_MISSIONS_PER_BATCH) {
        chunks.push(await this.loadReviews(ids.slice(offset, offset + MAX_MISSIONS_PER_BATCH)));
      }
      return new Map(chunks.flatMap((chunk) => [...chunk]));
    }
    const placeholders = ids.map(() => '?').join(', ');
    const [reviewRounds, findings, resolutions, reviewEvents] = await Promise.all([
      this.db.query<MissionReviewRoundRecord & MissionReviewRecord>(
        `SELECT rounds.*, reviews.intervention_requested_at, reviews.intervention_requested_by, reviews.intervention_reason
         FROM (SELECT ${REVIEW_ROUND_COLUMNS} FROM mission_review_rounds WHERE mission_id IN (${placeholders})) AS rounds
         LEFT JOIN mission_reviews AS reviews ON reviews.mission_id = rounds.mission_id
         ORDER BY rounds.mission_id, rounds.position`, ids),
      this.db.query<MissionReviewFindingRecord>(
        `SELECT mission_id, round_position, position, finding_id, summary, location
         FROM mission_review_findings WHERE mission_id IN (${placeholders})
         ORDER BY mission_id, round_position, position`, ids),
      this.db.query<MissionReviewResolutionRecord>(
        `SELECT mission_id, round_position, position, finding_id, kind, explanation
         FROM mission_review_resolutions WHERE mission_id IN (${placeholders})
         ORDER BY mission_id, round_position, position`, ids),
      this.db.query<MissionReviewEventRecord>(
        `SELECT mission_id, position, event_type, round_number, phase, actor,
                content, disposition, verdict, item_dispositions, blocked_reason,
                followup_reference, created_at
         FROM mission_review_events WHERE mission_id IN (${placeholders})
         ORDER BY mission_id, position`, ids),
    ]);

    const roundsByMission = byMission(reviewRounds);
    const findingsByMission = byMission(findings);
    const resolutionsByMission = byMission(resolutions);
    const eventsByMission = byMission(reviewEvents);
    return new Map(ids.map((id): [MissionId, ReviewProjectionFact] => {
      let review: ReturnType<typeof hydrateReviewProjection>;
      try {
        const rounds = roundsByMission.get(id) ?? [];
        review = hydrateReviewProjection({
          // The mission_reviews primary key makes its intervention columns identical on every joined round.
          review: rounds[0] ?? null,
          reviewRounds: rounds,
          findings: findingsByMission.get(id) ?? [],
          resolutions: resolutionsByMission.get(id) ?? [],
          reviewEvents: eventsByMission.get(id) ?? [],
        });
      } catch (error) {
        // One unreadable review history stays on its own mission; it must not fail the board.
        return [id, { review: null, approval: null, unreadable: `Review history unreadable: ${error instanceof Error ? error.message : String(error)}` }];
      }
      const current = review?.rounds.at(-1);
      const approval = current?.phase === 'approved'
        ? { subject: current.subject, approvedAt: current.decision?.kind === 'approved' ? current.decision.decidedAt : null }
        : null;
      return [id, { review, approval }];
    }));
  }
}
