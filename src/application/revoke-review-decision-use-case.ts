import { completed, failure, type ApplicationOutcome } from './contracts.js';
import type { MissionStore } from './domain-ports.js';
import type { MissionLifecycleService } from './mission-lifecycle-service.js';
import { missionId } from '../domain/mission.js';
import { revokeApprovedDecision, reviewStatus, type Review, type ReviewFinding } from '../domain/review.js';
import { applyOperatorCorrection } from '../domain/operator-review-correction.js';
import { recordApprovalSuperseded } from '../domain/approval-coverage.js';
import { missionApprovalCoverage, type ChangeIdentityPort } from './approval-coverage.js';

export interface RevokeReviewDecisionRequest {
  readonly slug: string;
  readonly round: number;
  readonly reason: string;
  readonly operator: string;
  readonly occurredAt: string;
  readonly expectedVersion?: number;
  /** Operation that observed an unrecorded branch move. */
  readonly recordedBy?: string;
  /** The operator's own correction, recorded atomically with its approval stand-down. */
  readonly correction?: { readonly findings: readonly ReviewFinding[]; readonly comment: string | null };
}

export interface ReviewProviderRevocationPort {
  dismissApproval(_mission: import('../domain/mission.js').Mission, _round: number, _reason: string): Promise<void>;
}

export interface RevokeReviewDecisionResult {
  readonly providerUpdated: boolean;
  readonly providerDiagnostic: string | null;
}

/**
 * Human-only corrective path for an effective approval: one an operator judges
 * unfounded, and one that no longer covers the branch (TASK-2555).  The second
 * opens its new round on the revision that superseded the approval.
 */
export class RevokeReviewDecisionUseCase {
  constructor(
    private readonly _store: MissionStore,
    private readonly _lifecycle: Pick<MissionLifecycleService, 'transition'>,
    private readonly _provider: ReviewProviderRevocationPort | null = null,
    private readonly _changeIdentity: ChangeIdentityPort | null = null,
  ) { }

  /** A staleness observed but never recorded (the branch moved outside px rebase) is recorded now. */
  private withObservedSupersession(review: Review, occurredAt: string, recordedBy = 'px revoke-review'): Review {
    if (!this._changeIdentity) { return review; }
    const coverage = missionApprovalCoverage(review, this._changeIdentity);
    if (coverage?.kind !== 'stale' || coverage.recorded) { return review; }
    return recordApprovalSuperseded(review, {
      supersededAt: occurredAt, supersedingRevision: coverage.landedRevision, recordedBy,
    });
  }

  async execute(request: RevokeReviewDecisionRequest): Promise<ApplicationOutcome<RevokeReviewDecisionResult>> {
    const invalid = invalidRevocationRequest(request);
    if (invalid) { return invalid; }
    const loaded = await this._store.load(missionId(request.slug));
    if (loaded.kind !== 'found') { return failure('validation', `Mission ${request.slug} has no recorded review decision`); }
    if (loaded.mission.status === 'done') { return failure('validation', `Mission ${request.slug} is closed and cannot be reopened by revocation`); }
    const retainedApproval = ['active', 'review'].includes(loaded.mission.status) && loaded.mission.review
      && reviewStatus(loaded.mission.review) === 'approved';
    if (loaded.mission.status !== 'integration' && !retainedApproval) {
      return failure('validation', `Mission ${request.slug} is ${loaded.mission.status}; revocation requires its current effective approval in integration, active or review preparation`);
    }
    if (!loaded.mission.review) { return failure('validation', `Mission ${request.slug} has no recorded review decision`); }

    let review;
    try {
      review = revokeWithOperatorCorrection(
        this.withObservedSupersession(loaded.mission.review, request.occurredAt, request.recordedBy), request,
      );
    } catch (error) {
      return failure('validation', error instanceof Error ? error.message : 'Review decision cannot be revoked');
    }
    // Pin the lifecycle transition to the version this use case first loaded
    // when the caller omits the flag, so a concurrent review write between this
    // load and the lifecycle's own load/save cannot be silently erased. A
    // supplied flag keeps the earlier explicit guard.
    const transition = await this._lifecycle.transition({
      operationId: `revoke-review:${request.slug}:${request.round}`,
      missionId: missionId(request.slug),
      expectedVersion: (request.expectedVersion ?? loaded.version) as import('./domain-ports.js').MissionVersion,
      capabilities: new Set(['mission:transition']),
      command: { type: 'revoke-approval', review },
      actor: request.operator,
      occurredAt: request.occurredAt,
      idempotencyKey: `revoke-review:${request.slug}:${request.round}:${request.occurredAt}`,
    });
    if (transition.status !== 'completed') {
      return failure('validation', transition.error?.message ?? 'Revocation was not recorded');
    }
    return this.revokeProviderApproval(transition, request);
  }

  private async revokeProviderApproval(transition: Awaited<ReturnType<MissionLifecycleService['transition']>>, request: RevokeReviewDecisionRequest): Promise<ApplicationOutcome<RevokeReviewDecisionResult>> {
    if (!this._provider) {
      return completed({ providerUpdated: false, providerDiagnostic: 'review provider is disabled; local revocation was recorded' });
    }
    try {
      await this._provider.dismissApproval(transition.value!.mission, request.round, request.reason);
      return completed({ providerUpdated: true, providerDiagnostic: null });
    } catch (error) {
      return completed({ providerUpdated: false, providerDiagnostic: `provider was not updated: ${error instanceof Error ? error.message : 'unreachable'}` });
    }
  }
}

function revokeWithOperatorCorrection(review: Review, request: RevokeReviewDecisionRequest): Review {
  const revoked = revokeApprovedDecision(review, request.round, {
    revokedAt: request.occurredAt,
    revokedBy: request.operator,
    reason: request.reason,
    cause: { kind: 'operator' },
  });
  return request.correction ? applyOperatorCorrection(revoked, {
    ...request.correction,
    source: { kind: 'operator', author: request.operator },
    decidedAt: request.occurredAt,
  }) : revoked;
}

function invalidRevocationRequest(request: RevokeReviewDecisionRequest): ApplicationOutcome<RevokeReviewDecisionResult> | null {
  if (!request.reason.trim()) { return failure('validation', 'Revocation requires --reason <text> from the operator'); }
  if (!request.operator.trim()) { return failure('validation', 'Revocation requires --operator <name>; it is an operator-only command'); }
  if (!Number.isSafeInteger(request.round) || request.round < 1) { return failure('validation', 'Revocation requires --decision <round-number>'); }
  return null;
}
