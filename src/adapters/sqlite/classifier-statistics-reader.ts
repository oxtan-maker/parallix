import type { ClassifierStatisticsInput, PrDecisionFact } from '../../application/review-classification/statistics.js';
import type { ClassifierStatisticsReadPort, ReviewClassificationTelemetryPort } from '../../application/ports/review-classification-telemetry.js';
import { assertClassifierReviewSource, type ClassifierReviewSource } from '../../domain/classifier-review.js';
import type { ReviewerPolicy } from '../../domain/reviewer-policy.js';
import type { SqliteDatabaseAdapter } from './database-adapter.js';

function parseClassifierSource(value: string | null): { readonly source: ClassifierReviewSource | null; readonly partial: boolean } {
  if (!value) { return { source: null, partial: false }; }
  try {
    const source = JSON.parse(value) as ClassifierReviewSource;
    assertClassifierReviewSource(source);
    return { source, partial: false };
  } catch { return { source: null, partial: true }; }
}

function parseClassifierContribution(value: string | null, decidedRevision: string | null): { readonly source: ClassifierReviewSource | null; readonly partial: boolean } {
  if (!value) { return { source: null, partial: false }; }
  try {
    const policy = JSON.parse(value) as Partial<Pick<ReviewerPolicy, 'revision' | 'classifierApproval'>>;
    if (!policy.classifierApproval?.source || policy.classifierApproval.invalidated) { return { source: null, partial: false }; }
    assertClassifierReviewSource(policy.classifierApproval.source);
    // A joint contribution is credited only where the revision Jev judged, the revision the
    // recorded policy governs and the revision the round decided all agree (PX-0078.01 F15).
    const governed = typeof policy.revision === 'string' ? policy.revision : null;
    if (governed === null || policy.classifierApproval.source.candidateRevision !== governed
      || decidedRevision === null || decidedRevision !== governed) {
      return { source: null, partial: false };
    }
    return { source: policy.classifierApproval.source, partial: false };
  } catch { return { source: null, partial: true }; }
}

/** Local Review and measurements only; no provider queries or inferred workflow state. */
export class SqliteClassifierStatisticsReader implements ClassifierStatisticsReadPort {
  constructor(private readonly _db: SqliteDatabaseAdapter, private readonly _telemetry: ReviewClassificationTelemetryPort,
    private readonly _repository: string) {}
  async read(): Promise<ClassifierStatisticsInput> {
    const repository = this._repository;
    const rows = await this._db.query<{ mission_id: string; round_number: number; decided_at: string | null;
      decided_revision: string | null; decision_kind: string; classifier_source: string | null; reviewer_policy: string | null; change_kind: string }>(
      `SELECT r.mission_id, r.round_number, r.decided_at, r.decided_revision, r.decision_kind, r.classifier_source, r.reviewer_policy, r.change_kind
       FROM mission_review_rounds r JOIN missions m ON m.id = r.mission_id
       WHERE m.repository_id = ? AND r.operator_author IS NULL AND r.decision_kind IN ('approved', 'changes-requested')`, [repository]);
    const decisions: PrDecisionFact[] = [];
    let partial = false;
    for (const row of rows) {
      if (row.change_kind !== 'pull-request') { continue; }
      if (!row.decided_at) { partial = true; continue; }
      const parsedSource = parseClassifierSource(row.classifier_source);
      const parsedContribution = parseClassifierContribution(row.reviewer_policy, row.decided_revision);
      const source = parsedSource.source;
      const contribution = parsedContribution.source;
      partial ||= parsedSource.partial || parsedContribution.partial;
      decisions.push({ id: `${repository}:${row.mission_id}:${row.round_number}`,
        repository, mission: row.mission_id, round: row.round_number,
        decidedAt: row.decided_at, source: source ? 'classifier' : 'reviewer',
        outcome: row.decision_kind === 'approved' ? 'clear' : 'implementer',
        ...((source || contribution) ? { jevOutcome: source ? (row.decision_kind === 'approved' ? 'clear' as const : 'implementer' as const) : 'clear' as const } : {}) });
    }
    return { decisions, attempts: await this._telemetry.calls(repository), coverage: partial ? 'partial' : 'complete' };
  }
}
