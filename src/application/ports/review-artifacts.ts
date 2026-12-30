import { recognizedFailureReason } from '../../domain/failure-reason.js';
import type { AgentLaunchResult } from './agent-launch-result.js';
import type { ReviewLoopState } from './review-round.js';

export interface ReviewerArtifactFacts {
  readonly failureReason?: import('../../domain/failure-reason.js').FailureReason;
  readonly consumed: boolean;
  readonly ok?: boolean;
  readonly diagnostic?: string | null;
  readonly reviewState?: string | null;
  readonly reviewFindings?: { id: string; summary: string }[];
}

export interface ImplementerArtifactFacts {
  readonly failureReason?: import('../../domain/failure-reason.js').FailureReason;
  readonly consumed: boolean;
  readonly ok?: boolean;
  readonly diagnostic?: string | null;
  readonly disposition?: string | null;
  readonly changedRevision?: boolean;
  readonly testsOnly?: boolean;
  readonly repairRefused?: boolean;
  readonly resultingRevision?: string;
}

export interface SelectedRepairResponse {
  readonly id: string;
  readonly originalRevision: string | null;
  readonly tests: boolean;
  readonly approved: boolean;
  readonly requiredFindings: readonly string[];
  readonly validateTestsRecheck?: () => Promise<ImplementerArtifactFacts | null>;
  readonly validateCommittedTestsEvidence?: (_revision: string) => Promise<ImplementerArtifactFacts | null>;
}

/** Workflow output written by the reviewer and implementer for this round. */
export interface ReviewArtifactPort {
  consumeReviewer(_reviewer: string, _state?: ReviewLoopState, _launch?: AgentLaunchResult | null): Promise<ReviewerArtifactFacts>;
  consumeImplementer(_implementer: string, _state?: ReviewLoopState, _response?: SelectedRepairResponse): Promise<ImplementerArtifactFacts>;
  /** The newest answer this implementer submitted under a response ID prefix and that is not settled yet. */
  pendingImplementerResponse?(_implementer: string, _idPrefix: string): string | null;
}

/** A downstream publication/storage rejection is an explicit producer fact. */
export function isArtifactInfraFailure(reason: unknown): boolean {
  return recognizedFailureReason(reason)?.code === 'infrastructure';
}
