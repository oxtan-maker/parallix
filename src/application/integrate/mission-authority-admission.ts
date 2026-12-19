import type { MissionLoadResult } from '../domain-ports.js';
import type { IntegrationMissionServices } from '../ports/integration-records.js';
import type { IntegrationContext } from './context.js';
import { abortWith } from './support.js';
import { backlogMirrorOwnership, missionId } from '../../domain/mission.js';
import type { IntegrateGitRunner, IntegrateLandingPort } from '../ports/integrate-workflow.js';

/**
 * Reading the authoritative Mission (SQLite) and folding its lifecycle facts
 * into the integration context (extracted from the integration workflow so the
 * composition owner stays within its size cap). Database unavailability fails
 * the operation (fail-closed), and an approval whose revision cannot be
 * inspected never grants integration coverage.
 */
export function createMissionAuthorityAdmission(landing: IntegrateLandingPort, git: IntegrateGitRunner) {
  const abort = (...messages: string[]) => abortWith(landing, ...messages);
  return {
    async loadMissionAuthority(slug: string, context: IntegrationContext, missionServices: IntegrationMissionServices) {
      const missionLoad = await missionServices.store.load(missionId(slug));
      if (missionLoad.kind === 'unavailable') {
        throw abort(`Mission store unavailable: ${missionLoad.reason}. Integration cannot proceed on legacy files.`);
      }
      if (missionLoad.kind === 'missing') {
        throw abort(`Mission ${missionId(slug)} not found in SQLite. Materialize through the intake boundary before integration.`);
      }
      const { mission } = missionLoad;
      context.mirrorOwnership = backlogMirrorOwnership(mission);
      context.missionStatus = mission.status;
      context.missionBrief = mission.brief ?? null;
      context.missionLabels = mission.labels;
      context.recordedContract = Boolean(mission.brief);
      context.missionReview = mission.review;
      context.missionVersion = missionLoad.version;
      if (context.approval.ok !== true && mission.review?.rounds.at(-1)?.decision?.kind === 'approved') {
        // Recovery accepts a stored approval on its own when the provider is disabled.
        const providerDisabled = context.approval.error === 'forgejo-off';
        context.approval = { ok: true, reviewState: 'APPROVED', source: 'mission-store', providerDisabled };
      }
      return missionLoad;
    },
    /** Fail closed when the revision an approval names cannot be inspected. */
    requireReadableApprovedRevision(context: IntegrationContext, missionLoad: MissionLoadResult): void {
      const round = missionLoad?.kind === 'found' ? missionLoad.mission.review?.rounds.at(-1) : null;
      const revision = round?.decision?.kind === 'approved' ? round.decision.revision : null;
      if (!revision) { return; }
      const readable = git(['-C', context.baseWorktree, 'cat-file', '-e', `${revision}^{commit}`]);
      if (readable.status === 0) { return; }
      throw abort(`Approved revision ${revision} cannot be read; integration cannot prove approval coverage for the landing payload.`,
        `Fetch or restore revision ${revision}, then run px review ${context.slug} to establish review for the current branch before retrying integrate.`);
    },
  };
}