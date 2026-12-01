import assert from 'node:assert/strict';
import type { IntegrationGateEvidence } from '../../../../src/application/ports/gate-evidence.js';
import { adaptVerificationHistory, type VerificationHistoryFacts } from '../../../../src/application/verification-policy/history-adapter.js';
import type { CheckpointData } from '../../../../src/domain/checkpoint.js';
import { missionId } from '../../../../src/domain/mission.js';
import { applyReviewerCommand, changeRevision, reviewFindingId, revokeApprovedDecision, type Review } from '../../../../src/domain/review.js';
import { pendingReview } from '../../../fixtures/mission-builders.js';

export const at = (hour: number) => `2026-08-04T${String(hour).padStart(2, '0')}:00:00Z`;
export const rev = (value: string) => changeRevision(value.padEnd(40, '0'));
export const entries = (value: ReturnType<typeof adaptVerificationHistory>) => {
  assert.equal(value.ok, true, JSON.stringify(value));
  return value.ok ? value.entries : [];
};

export function start(): Review {
  const review = pendingReview('task-x', at(9));
  return { ...review, rounds: [{ ...review.rounds[0], subject: {
    ...review.rounds[0].subject, revision: rev('a'), baseline: rev('0'),
  } }] } as Review;
}

export function decide(review: Review, kind: 'approve' | 'request-changes',
  source?: { kind: 'operator'; author: string }, revision = rev('a')): Review {
  return applyReviewerCommand(review, kind === 'approve'
    ? { type: kind, decidedAt: at(10), revision, comment: null, source: { kind: 'local' } }
    : { type: kind, decidedAt: at(10), revision, comment: null,
      findings: [{ id: reviewFindingId('f'), summary: 'fix', location: null }], ...source && { source } });
}

export const row = (id: string, outcome: string, hour = 12) => ({ eventType: 'rebound.repair', createdAt: at(hour),
  eventData: JSON.stringify({ occurrenceId: id, reasonKind: 'gate-failure', area: 'integration gates', outcome }) });
export const cp = (id: string, gateKey: string): CheckpointData => ({ missionId: missionId('task-x'), name: 'CP-9', goalCheck: [],
  nextActionText: 'repair', repair: { incidentId: id, gateKey, command: 'npm test', authorizedGates: [],
    authorizedCriteria: [], attempt: 1, evidenceRecorded: true, verified: true } });

export function failedReview(): Review {
  const cause = { kind: 'integration-gate-failure' as const, gate: 'e2e' };
  return revokeApprovedDecision(decide(start(), 'approve'), 1,
    { revokedAt: at(11), revokedBy: 'workflow', reason: 'gate', cause });
}

export function gate(state: 'pass' | 'fail' | 'stale' | 'absent', revision = 'r', checkoutRevision = 'r',
  observedAt = at(13), id = `snapshot-${observedAt}`): IntegrationGateEvidence {
  const passed = state === 'pass';
  const receipt = passed || state === 'fail' ? { id, revision, observedAt, passed } : null;
  return { checkout: { kind: 'present', revision: checkoutRevision, clean: true }, configured: ['e2e'], running: null, receipt,
    gates: [{ key: 'e2e', proof: passed || state === 'stale' ? { state: passed ? 'current' : 'stale', revision, observedAt } : { state: 'absent' },
      failure: state === 'fail' ? { state: 'current', revision, observedAt, exitCode: 1 } : null }] };
}

export const mapped = (review: Review | null, gates: IntegrationGateEvidence | null = null,
  rows = [] as ReturnType<typeof row>[], checkpoints = [] as CheckpointData[], facts: VerificationHistoryFacts = {}) =>
  adaptVerificationHistory(review, gates, rows, checkpoints, facts);

export const testVerdict = (passed: boolean) => ({ kind: 'verdict', check: 'tests', passed } as const);
