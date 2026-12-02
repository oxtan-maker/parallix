import type { ChangeIdentityPort } from '../approval-coverage.js';
import { reject } from './history-replay-errors.js';

export function hasSameRevisionIdentity(left: string | null, right: string | null, targetBranch: string | undefined,
  identity: ChangeIdentityPort | undefined, sourceBranch?: string): boolean {
  if (left === right) { return true; }
  if (!left || !right || !targetBranch || !identity) { return false; }
  if (identity.sameReviewedChange?.(left, right, targetBranch, sourceBranch)) { return true; }
  const leftIdentity = identity.changeIdentity(left, targetBranch);
  const rightIdentity = identity.changeIdentity(right, targetBranch);
  if (leftIdentity === null || rightIdentity === null) {
    reject('unavailable', `change identity for ${targetBranch} is unavailable`);
  }
  return leftIdentity === rightIdentity;
}
