/**
 * Local (Variant B) landing: stash the integration checkout, probe-merge the
 * mission branch, recover backlog-only drift or a previously landed squash,
 * and hand a clean probe to the squash step.
 */
import * as fmt from '../presentation/cli-format.js';
import { abortWith, resolveIntegrationTaskPath } from './support.js';
import { createSquashLanding, type LandingRun } from './squash.js';
import { missionId } from '../../domain/mission.js';
import type { IntegrateWorkflowPorts } from '../ports/integrate-workflow.js';

/**
 * Emit the actionable diagnostic for a non-recoverable probe-merge conflict.
 *
 * Kept outside the landing factory so the user-facing recovery guidance is
 * directly unit-testable without constructing the complete integration CLI
 * workflow.
 */
export function reportMergeConflicts(
  conflict: { slug: string; area: string; baseBranch: string },
  conflictFiles: string[],
  helpers: {
    describeReviewMatrix: () => string[];
    buildConflictResolutionPrompt: (_slug: string, _area: string, _options: { baseBranch: string }) => string[];
    createAbort: () => Error;
  },
): never {
  fmt.log.fail('Merge conflicts detected. Rebase the mission branch before integrating.');
  if (conflictFiles.length > 0) {
    fmt.log.info(`Conflicting files (${conflictFiles.length}):`);
    conflictFiles.forEach(file => fmt.log.info(`  - ${file}`));
  }
  fmt.log.info('Conflict helper path:');
  helpers.describeReviewMatrix().forEach(line => fmt.log.info(line));
  helpers.buildConflictResolutionPrompt(conflict.slug, conflict.area, { baseBranch: conflict.baseBranch }).forEach(line => fmt.log.info(line));
  throw helpers.createAbort();
}

function composeMissionLandingDependencies(ports: IntegrateWorkflowPorts, collaborators: Parameters<typeof createSquashLanding>[1]) {

  const { checkout, landing, missionPaths } = ports;

  const git = ports.git.git;

  const { squashAndLand, finishLanding } = createSquashLanding(ports, collaborators);
  return { ports, collaborators, checkout, landing, missionPaths, git, squashAndLand, finishLanding };
}

export function createMissionLanding(ports: IntegrateWorkflowPorts, collaborators: Parameters<typeof createSquashLanding>[1]) {
  return new MissionLanding(ports, collaborators).surface();
}

class MissionLanding {
  private readonly dependencies: ReturnType<typeof composeMissionLandingDependencies>;
  constructor(ports: IntegrateWorkflowPorts, collaborators: Parameters<typeof createSquashLanding>[1]) { this.dependencies = composeMissionLandingDependencies(ports, collaborators); }

  /**
   * Fetch and advance the local base branch, then retry the probe merge.
   * Either refresh failure aborts: retrying against an unrefreshed base would
   * violate the requirement to retry against the updated base.
   */
  retryProbeAfterBaseRefresh(run: LandingRun, branch: string, abortFailed: boolean) {
    const { baseWorktree, baseBranch } = run;
    // Safe cleanup: if abort failed, use reset --hard to clear stale merge state.
    // After a successful reset the fallback after retry uses the normal
    // conflict-resolution flow, not the generic abort-failure path.
    if (abortFailed) {
      if (this.dependencies.git(['-C', baseWorktree, 'reset', '--hard', 'HEAD']).status !== 0) {
        throw abortWith(this.dependencies.landing, '[RETRY] Could not clean up after backlog-only conflict merge.');
      }
    }
    if (this.dependencies.git(['-C', baseWorktree, 'fetch', '--all', '--prune']).status !== 0) {
      throw abortWith(this.dependencies.landing, '[RETRY] Could not fetch remote refs — aborting integration.');
    }
    if (this.dependencies.git(['-C', baseWorktree, 'pull', '--ff-only']).status !== 0) {
      throw abortWith(this.dependencies.landing, `[RETRY] Could not fast-forward ${baseBranch} — aborting integration.`);
    }
    fmt.log.info(`Base branch ${baseBranch} refreshed via fast-forward.`);

    const retryMerge = this.dependencies.git(['-C', baseWorktree, 'merge', '--no-commit', '--no-ff', branch]);
    const retryAbort = this.dependencies.git(['-C', baseWorktree, 'merge', '--abort']);
    if (retryAbort.status !== 0 && !this.dependencies.landing.isNoMergeToAbortResult(retryAbort)) {
      fmt.log.fail('[RETRY] Dry-run merge retry could not be aborted cleanly.');
      return { abortFailed: true, clean: false };
    }
    if (retryMerge.status === 0) {
      fmt.log.pass('Probe merge retry succeeded — proceeding to squash-merge.');
      return { abortFailed: false, clean: true };
    }
    return { abortFailed: false, clean: false };
  }

  reportRunMergeConflicts(run: LandingRun, conflictFiles: string[]): never {
    return reportMergeConflicts(
      { slug: run.slug, area: run.context.area, baseBranch: run.context.baseBranch || '' },
      conflictFiles,
      {
        describeReviewMatrix: () => this.dependencies.ports.agents.describeReviewMatrix(),
        buildConflictResolutionPrompt: (slug, area, options) => this.dependencies.checkout.buildConflictResolutionPrompt(slug, area, options),
        createAbort: () => this.dependencies.landing.createAbort(),
      },
    );
  }

  /** Resume from the sync-merged step when an earlier run already landed the squash commit. */
  async resumeLandedSquash(run: LandingRun, existingSquash: string) {
    const { baseWorktree, baseBranch, slug } = run;
    this.leaveMissionCheckout(slug, baseWorktree);
    const branch = this.dependencies.missionPaths.missionBranchName(slug, baseWorktree);
    fmt.log.warn(`Squash commit already exists on local ${baseBranch} from a previous partial integration (${existingSquash.slice(0, 12)}). Resuming from sync-merged step.`);
    await this.dependencies.finishLanding(run, { branch, mergedCommit: existingSquash, stepLabel: 'Step 6 (resume)', variant: 'variant-b-resumed' });
    fmt.log.plain('');
    fmt.log.pass(`✓ integrated into ${baseBranch} (resumed from partial state)`);
  }

  /** Probe-merge the mission branch and abort on unresolved conflicts. */
  async probeMerge(run: LandingRun, branch: string): Promise<void> {
    const { baseWorktree } = run;
    fmt.log.debug(`Step 2: Checking merge conflicts against local ${run.baseBranch} in the base worktree...`, run.configuration?.runtime.debug);
    const dryMerge = this.dependencies.git(['-C', baseWorktree, 'merge', '--no-commit', '--no-ff', branch]);
    const unmerged = dryMerge.status === 0 ? null : this.dependencies.git(['-C', baseWorktree, 'diff', '--name-only', '--diff-filter=U', '-z']);
    const conflictFiles = unmerged?.status === 0 ? [...new Set(unmerged.stdout.split('\0').filter(Boolean))] : [];
    const abortResult = this.dependencies.git(['-C', baseWorktree, 'merge', '--abort']);
    // When the probe was clean, a failed abort may leave the base in a dirty merge state.
    let abortFailed = abortResult.status !== 0 && !this.dependencies.landing.isNoMergeToAbortResult(abortResult);
    if (dryMerge.status === 0) {
      if (abortFailed) {
        throw abortWith(this.dependencies.landing, 'Dry-run merge could not be aborted cleanly. Inspect the local integration checkout before retrying integrate.');
      }
      return;
    }

    // Classify conflicts BEFORE deciding on abort failure, so backlog-only
    // classification can rescue an unabortable merge.
    if (this.dependencies.checkout.areAllBacklogOnlyConflicts(conflictFiles) && conflictFiles.length > 0) {
      fmt.log.info('Backlog-only conflicts detected — refreshing base branch and retrying probe merge...');
      const retry = this.retryProbeAfterBaseRefresh(run, branch, abortFailed);
      if (retry.clean) { return; }
      abortFailed = retry.abortFailed;
    }
    if (abortFailed) {
      throw abortWith(this.dependencies.landing, 'Dry-run merge could not be aborted cleanly. Inspect the local integration checkout before retrying integrate.');
    }
    this.reportRunMergeConflicts(run, conflictFiles);
  }

  private leaveMissionCheckout(slug: string, baseWorktree: string): void {
    const missionWorktree = this.dependencies.missionPaths.conventionalWorktreePath(slug);
    const process = this.dependencies.ports.process;
    const cwd = process.cwd();
    if (cwd === missionWorktree || cwd.startsWith(missionWorktree + '/')) {
      fmt.log.info(`Moving process directory to ${baseWorktree} before mission worktree deletion.`);
      process.chdir(baseWorktree);
    }
  }

  async publishMission(run: LandingRun) {
    const { slug, context, baseWorktree, baseBranch, state } = run;
    // The operator's current approval and tests were admitted before entering
    // the base mutation claim. Recheck the Git payload there before sync-merged.
    const landedSquash = this.dependencies.checkout.findLandedSquashOnBaseBranch(baseWorktree, slug,
      { baseBranch, missionBranch: this.dependencies.missionPaths.missionBranchName(slug, baseWorktree) });
    if (landedSquash) { return this.resumeLandedSquash(run, landedSquash); }
    state.temporaryStash = this.dependencies.checkout.stashMainCheckoutIfNeeded({ slug, dirtyEntries: context.mainDirtyEntries, rootDir: baseWorktree });
    this.leaveMissionCheckout(slug, baseWorktree);

    const branch = this.dependencies.missionPaths.missionBranchName(slug, baseWorktree);
    // TASK-2479: capture the pre-integration base-branch tip so the landing
    // result can show the `<before> → <after>` SHA transition.
    const landedFromSha = this.dependencies.git(['-C', baseWorktree, 'rev-parse', baseBranch]).stdout.trim();
    // TASK-2595: the landed commit's subject is the recorded mission title. The
    // Mission store is the record of that title (typed drafts do not generate
    // a MISSION.md); the file title and the slug are fallbacks only.
    const lane = await run.missionServices.store.load(missionId(slug));
    const recordedTitle = lane.kind === 'found' ? String(lane.mission.title ?? '').trim() : '';
    const summary = (recordedTitle || this.dependencies.missionPaths.missionTitle(slug) || slug).replace(/\s+/g, ' ').trim();
    // A DB-owned identity has no Backlog task file; the closeout is
    // best-effort and guards every task-file access, so mainTaskFile stays empty.
    const mainTaskFile = resolveIntegrationTaskPath(context.task?.taskFile, context.missionWorktree, baseWorktree);
    if (mainTaskFile === null) {
      throw abortWith(this.dependencies.landing, baseWorktree
        ? 'Mission task file is outside the integration checkout; refusing to stage an unsafe closeout path.'
        : 'Integration base worktree is unavailable; refusing to stage backlog closeout.');
    }
    fmt.log.debug(`Selecting integration variant: Variant B (local squash-merge)`, run.configuration?.runtime.debug);
    fmt.log.debug(`\nStep 1: Using base worktree ${baseWorktree} on ${baseBranch} as the squash-merge target...`, run.configuration?.runtime.debug);

    await this.probeMerge(run, branch);
    await this.dependencies.squashAndLand(run, { branch, summary, landedFromSha, mainTaskFile });
  }

  surface() {
    return { publishMission: this.publishMission.bind(this) };
  }
}
