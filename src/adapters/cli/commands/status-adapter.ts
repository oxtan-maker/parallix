import { projectStatusMissionData } from './status-mission-data.js';
import type {
  StatusBoardPort,
  StatusGitPort,
  StatusPrPort,
  StatusMissionData,
  StatusPrInfo,
  StatusRebaseInfo,
} from '../../../application/ports/cli-workflows.js';
import { detectRebaseState, getCurrentBranch } from '../../git/git.js';
import { inferSlug, missionBranchName } from '../../filesystem/mission-utils.js';
import { getPrStatus } from '../../review/review-adapter.js';
import type { BoardProjectionBuilder } from '../../../application/projections/board-readers.js';
import type { MissionId } from '../../../domain/mission.js';

/** Create a concrete StatusBoardPort implementation. */
export function createStatusBoardAdapter(options: {
  readonly buildProjectionFn: (_rootDir: string) => Promise<Pick<BoardProjectionBuilder, 'buildMissionCard'>>;
  readonly inferSlugFn?: (_explicit?: string) => string | null;
  /**
   * Loads the recorded Mission and its version. Optional so the many test and
   * legacy constructions of this adapter keep working; when absent, `px status`
   * reports the board facts and states that no execution context is recorded
   * rather than inventing one.
   */
  readonly loadMissionFn?: (_slug: string) => Promise<{
    readonly mission: import('../../../domain/mission.js').Mission;
    readonly version: number;
  } | null>;
  /** Reads active verification-policy history or its concrete fixed-policy fallback. */
  readonly verificationHistoryFn?: (_slug: string) => Promise<StatusMissionData['verificationHistory']>;
}): StatusBoardPort {
  const inferSlugFn = options.inferSlugFn || inferSlug;
  return {
    inferSlug(explicit?: string): string | null {
      return inferSlugFn(explicit);
    },

    async getMissionData(slug: string, rootDir: string, includeHistory = true): Promise<StatusMissionData | null> {
      try {
        // Mission state remains reportable when this is an ad-hoc Mission
        // without a Backlog card.
        const recorded = options.loadMissionFn ? await options.loadMissionFn(slug.toLowerCase()) : null;
        // An explicit slug is a single-mission question, so it takes the
        // builder's focused route: the board projection is never assembled and
        // unrelated missions are never materialised merely to locate this card.
        const card = await options.buildProjectionFn(rootDir)
          .then(builder => builder.buildMissionCard(slug.toLowerCase() as MissionId))
          .catch(() => null);

        if (!card && !recorded) { return null; }
        const waveChildren = recorded?.mission.wave && options.loadMissionFn
          ? (await Promise.all(recorded.mission.wave.children.map(id => options.loadMissionFn!(id)))).flatMap(entry => entry ? [entry.mission] : [])
          : [];
        const verificationHistory = includeHistory ? await options.verificationHistoryFn?.(slug.toLowerCase()) : undefined;
        const data = projectStatusMissionData(recorded, card, slug, rootDir, waveChildren);
        return verificationHistory ? { ...data, verificationHistory } : data;
      } catch { /* projection unavailable */ }
      return null;
    },
  };
}

/** Create a concrete StatusGitPort implementation. */
export function createStatusGitAdapter(options: {
  readonly getCurrentBranchFn?: () => string;
  readonly detectRebaseStateFn?: (_path: string) => { inProgress: boolean; detached: boolean; unmergedFiles: string[] };
} = {}): StatusGitPort {
  const getCurrentBranchFn = options.getCurrentBranchFn || getCurrentBranch;
  const detectRebaseStateFn = options.detectRebaseStateFn || detectRebaseState;

  return {
    getCurrentBranch(): string {
      return getCurrentBranchFn();
    },

    missionBranchName(slug: string, rootDir: string): string {
      return missionBranchName(slug, rootDir);
    },

    getRebaseInfo(rootDir: string): StatusRebaseInfo | null {
      try {
        const rs = detectRebaseStateFn(rootDir);
        if (rs.inProgress && rs.detached) {
          return { inProgress: rs.inProgress, detached: rs.detached, unmergedFiles: rs.unmergedFiles };
        }
      } catch { /* ignore transient failures */ }
      return null;
    },
  };
}

/** Create a concrete StatusPrPort implementation. */
export function createStatusPrAdapter(options: {
  readonly getPrStatusFn?: (_branch: string, _rootDir?: string) => StatusPrInfo;
  /**
   * The repository being reported on. Without it the provider lookup falls back
   * to `process.cwd()`, so `px status` would consult whichever repo the process
   * happens to sit in rather than the one it is reporting — reaching a review
   * provider that the target repository has disabled.
   */
  readonly rootDir?: string;
} = {}): StatusPrPort {
  const getPrStatusFn = options.getPrStatusFn || getPrStatus;
  const rootDir = options.rootDir;

  return {
    getPrInfo(branch: string): StatusPrInfo | null {
      try {
        return rootDir === undefined ? getPrStatusFn(branch) : getPrStatusFn(branch, rootDir);
      } catch {
        return { exists: false, error: 'lookup-failed', raw: 'PR lookup failed' };
      }
    },
  };
}
