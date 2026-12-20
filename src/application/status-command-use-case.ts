import type { StatusBoardPort, StatusGitPort, StatusPrPort, StatusResult } from './ports/cli-workflows.js';

/** Resolve one mission. A PR belongs to its configured branch even when
 * the caller is working on a different mission (TASK-2419). */
export class StatusCommandUseCase {
  constructor(
    private readonly board: StatusBoardPort,
    private readonly git: StatusGitPort,
    private readonly pr: StatusPrPort,
  ) {}

  async execute(rootDir: string, slug: string | null = null, includeDiagnostics = true): Promise<StatusResult> {
    const resolved = slug || this.board.inferSlug();
    return {
      branch: this.git.getCurrentBranch(),
      worktree: rootDir,
      rebaseInfo: includeDiagnostics ? this.git.getRebaseInfo(rootDir) : null,
      slug: resolved,
      missionData: resolved ? await this.board.getMissionData(resolved, rootDir, includeDiagnostics) : null,
      prInfo: resolved ? this.pr.getPrInfo(this.git.missionBranchName(resolved, rootDir)) : null,
    };
  }
}

export type { StatusResult, StatusMissionData, StatusPrInfo, StatusRebaseInfo } from './ports/cli-workflows.js';
