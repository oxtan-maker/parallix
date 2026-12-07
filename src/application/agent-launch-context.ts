import type { MissionStore } from './domain-ports.js';
import { missionId, type Mission } from '../domain/mission.js';
import { currentReviewIntervention } from '../domain/review.js';
import { reviewObligations } from '../domain/review-obligations.js';
import type { PromptArtifactPort } from './ports/prompt-artifacts.js';

async function loadLaunchMission(store: Pick<MissionStore, 'load'>, slug: string) {
  const loaded = await store.load(missionId(slug));
  if (loaded.kind !== 'found') { throw new Error(`Cannot load launch Mission ${slug}: ${loaded.kind}`); }
  return loaded;
}

function launchIntent(mission: Mission) {
  return { brief: mission.brief ?? null, successCriteria: mission.successCriteria ?? [] };
}

/** Intent-only projection for fresh Git reconciliation, without conversation or review history. */
export async function readAgentLaunchIntent(store: Pick<MissionStore, 'load'> | null, slug: string): Promise<string> {
  if (!store) { return 'Authoritative Mission intent unavailable: Mission persistence is not supplied. Do not invent missing intent; stop with paths and evidence if resolution depends on it.'; }
  const { mission, version } = await loadLaunchMission(store, slug);
  const intent = launchIntent(mission);
  const missing = [
    ...(['goal', 'why', 'scope'] as const).filter(field => !mission.brief?.[field]?.trim()),
    ...(!mission.successCriteria?.length ? ['success criteria'] : []),
    ...(!Array.isArray(intent.brief?.outOfScope) ? ['out-of-scope constraints'] : []),
  ];
  return [
    'Authoritative Mission intent — current as of launch:',
    JSON.stringify({ slug, version, ...intent }, null, 2),
    ...(missing.length ? [`Missing Mission intent: ${missing.join(', ')}. Do not invent it; stop with paths and evidence if resolution depends on it.`] : []),
  ].join('\n');
}

/** Live checkpoints stay inline; inactive history is summarized and retained for px status and the artifact. */
async function compactCheckpoints(mission: Mission, artifacts: PromptArtifactPort) {
  const all = mission.checkpoints;
  const round = mission.review?.rounds.at(-1)?.number;
  const live = all.filter((checkpoint, index) => index === all.length - 1 || checkpoint.repair !== undefined
    || (round !== undefined && checkpoint.recording?.recordedRound === round));
  const earlier = all.filter(checkpoint => !live.includes(checkpoint));
  const covered = new Set(all.flatMap(checkpoint => checkpoint.goalCheck.map(row => row.criterion)));
  return {
    live,
    earlier: earlier.map(checkpoint => ({ name: checkpoint.name, firstLine: checkpoint.firstLine ?? '',
      recordedRound: checkpoint.recording?.recordedRound ?? null, missionRevision: checkpoint.recording?.missionRevision ?? null,
      criteria: checkpoint.goalCheck.map(row => row.criterion) })),
    criteriaWithoutRecordedEvidence: (mission.successCriteria ?? []).filter(criterion => !covered.has(criterion)),
    ...(all.length === 0 ? { note: 'No checkpoint evidence is recorded.' } : {}),
    ...(earlier.length ? { fullCheckpointsArtifact: await artifacts.retain(JSON.stringify(all, null, 2)),
      instruction: 'Earlier checkpoints are summarized by name and criteria; read fullCheckpointsArtifact or px status for their complete evidence rows.' } : {}),
  };
}

/** A launch-time read through the same aggregate authority used by status. */
export async function readAgentLaunchContext(store: Pick<MissionStore, 'load'>, slug: string, artifacts?: PromptArtifactPort): Promise<string> {
  const { mission, version } = await loadLaunchMission(store, slug);
  let review: unknown = mission.review;
  if (mission.review && artifacts) {
    const current = mission.review.rounds.at(-1)!;
    const inherited = reviewObligations(mission.review);
    review = {
      currentRound: current,
      intervention: currentReviewIntervention(mission.review),
      inheritedObligations: inherited ? { sourceRound: inherited.general.number,
        sourceRevision: inherited.general.subject, findings: inherited.findings } : null,
      currentEvents: mission.review.reviewEvents.filter(event => event.roundNumber === current.number),
      fullReviewArtifact: await artifacts.retain(JSON.stringify(mission.review, null, 2)),
      instruction: 'Read fullReviewArtifact before assessing prior findings, resolutions, human notes or outstanding obligations. It contains the complete unabridged review and audit trail; this view contains only the current round and inherited obligations.',
    };
  }
  const header = 'Authoritative Mission status snapshot — current as of launch. Use this snapshot to start; no initial px status read is needed.\n';
  const snapshot = { slug, version, title: mission.title, missionStatus: mission.status,
      ...launchIntent(mission),
      completedSuccessCriteria: mission.completedSuccessCriteria ?? [],
      checkpoints: artifacts ? await compactCheckpoints(mission, artifacts) : mission.checkpoints,
      declaredGates: mission.declaredGates ?? [], predictedNelBucket: mission.predictedNelBucket ?? null,
      reproductionTest: mission.reproductionTest ?? null, review };
  return header + JSON.stringify(snapshot, null, 2);
}
