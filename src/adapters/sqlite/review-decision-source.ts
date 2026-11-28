/** Decode decision provenance before assembling the persisted Review aggregate. */
import { assertClassifierReviewSource, clearingLabel, type ClassifierReviewSource } from '../../domain/classifier-review.js';
import type { OperatorReviewSource, ReviewerDecision } from '../../domain/review.js';
import type { MissionReviewRoundRecord } from './mission-serialization.js';

export function operatorSourceFor(row: MissionReviewRoundRecord): { source?: OperatorReviewSource } {
  if (row.operator_author !== undefined && row.operator_author !== null
    && (row.decision_kind !== 'changes-requested' || row.classifier_source)) {
    throw new Error('Invalid persisted operator decision source');
  }
  if (row.operator_author === undefined || row.operator_author === null) { return {}; }
  if (!row.operator_author.trim()) { throw new Error('Persisted Mission operator author must not be empty'); }
  return { source: { kind: 'operator', author: row.operator_author } };
}

export function decisionSourceFor(row: MissionReviewRoundRecord, stored: ReviewerDecision | null): ReviewerDecision | null {
  const decision = stored;
  if (!decision || !row.classifier_source) { return decision; }
  const source = JSON.parse(row.classifier_source) as ClassifierReviewSource;
  assertClassifierReviewSource(source);
  if (source.candidateRevision !== (row.decided_revision ?? source.candidateRevision) || clearingLabel(source) !== (decision.kind === 'approved')) {
    throw new Error('Invalid persisted classifier provenance');
  }
  return { ...decision, classifier: source };
}

