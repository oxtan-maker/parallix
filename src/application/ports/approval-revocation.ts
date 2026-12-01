/** The approved revision and live candidate that authorize an automatic stand-down. */
export interface StaleApprovalTarget {
  readonly approvedRevision: string;
  readonly candidateRevision: string;
}

/**
 * Request to stand down a round's effective approval.  `repairCompletion` names the repair
 * checkpoint incident an automatic entry read as its authority. The decision owner
 * checks the same incident and revision under its write guard.
 */
export interface ApprovalRevocationRequest {
  readonly round: number;
  readonly operator: string;
  readonly reason: string;
  readonly staleApproval?: StaleApprovalTarget;
  readonly repairCompletion?: { readonly incidentId: string; readonly worktree: string };
}

/** Stand down the effective approval of the given round through the review decision authority. */
export interface ApprovalRevocationPort {
  revoke(_request: ApprovalRevocationRequest): Promise<{ readonly ok: true } | { readonly ok: false; readonly diagnostic: string }>;
}
