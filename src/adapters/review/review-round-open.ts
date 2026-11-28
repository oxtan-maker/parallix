import type { ReviewLoopState } from '../../application/ports/review-round.js';
/**
 * Persist reviewer setup for a round that already exists. Review preparation
 * submits any round owed by an implementer resolution before this runs.
 */

import * as fmt from '../../application/presentation/cli-format.js';
import type { MissionStore } from '../../application/domain-ports.js';
import { missionId } from '../../domain/mission.js';
import { reviewStatus } from '../../domain/review.js';
import {
  persistReviewStateOrThrow,
  writeReviewState,
} from './review-state.js';

interface ReviewRoundSetupOptions {
  readonly worktree: string;
  readonly log: (_msg: string) => void;
  readonly error: (_msg: string) => void;
  readonly writeReviewStateFn?: typeof writeReviewState;
  readonly missionStore?: MissionStore | null;
}

type ReviewRoundSetupResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly diagnostic: string };

/**
 * Persist the current round's loop bookkeeping before reviewer setup.
 */
export async function persistReviewingRound(
  slug: string,
  state: ReviewLoopState,
  options: ReviewRoundSetupOptions,
): Promise<ReviewRoundSetupResult> {
  const {
    worktree,
    log,
    error,
    writeReviewStateFn = writeReviewState,
    missionStore = null,
  } = options;

  if (missionStore) {
    const laneResult = await verifyPreparedRound(slug, missionStore);
    if (laneResult.ok === false) {
      error(fmt.status('FAIL', laneResult.diagnostic));
      return laneResult;
    }
  }

  state.phase = 'reviewing';
  try {
    await persistReviewStateOrThrow(writeReviewStateFn, slug, state, worktree, missionStore);
  } catch (err) {
    const diagnostic = `Could not persist the review round for ${slug}: ${err instanceof Error ? err.message : String(err)}`;
    error(fmt.status('FAIL', diagnostic));
    return { ok: false, diagnostic };
  }
  log(fmt.status('INFO', `Review round ${state.round} open for ${slug}.`));
  return { ok: true };
}

async function verifyPreparedRound(slug: string, store: MissionStore): Promise<ReviewRoundSetupResult> {
  let loaded;
  try {
    loaded = await store.load(missionId(slug));
  } catch (err) {
    return { ok: false, diagnostic: `Cannot open the review round for ${slug}: the operator database is unavailable (${err instanceof Error ? err.message : String(err)})` };
  }
  if (loaded.kind !== 'found') { return { ok: true }; } // no Mission recorded: the Backlog mirror still runs
  const mission = loaded.mission;
  if (mission.reviewPreparationPending || mission.review && (mission.status !== 'review'
    || reviewStatus(mission.review) === 'ready-for-next-round')) {
    return { ok: false, diagnostic: `Review preparation must submit the current round for ${slug} before reviewer setup.` };
  }
  return { ok: true };
}
