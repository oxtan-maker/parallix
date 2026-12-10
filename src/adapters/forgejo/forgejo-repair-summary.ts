import { scrubCredentials } from '../../application/recovery-evidence.js';
import type { CheckpointData } from '../../domain/checkpoint.js';
import type { Mission } from '../../domain/mission.js';
import { effectiveRepairObligations, isExplicitlyCovered, repairOccurrence,
  verifiedPolicyTestsReceipt, verifiedRepairReceipt } from '../../domain/repair-coverage.js';
import { currentReviewIntervention, currentReviewRound, type ReviewRound } from '../../domain/review.js';

function text(value: string): string {
  return scrubCredentials(value).replace(/[\r\n]/g, ' ').replace(/[\\`<>]/g, character => `\\${character}`);
}

function gateAction(checkpoint: CheckpointData): { state: string; next: string } {
  const { repair } = checkpoint;
  if (repair?.blocker) {
    return { state: 'operator decision required', next: 'Resolve the recorded checkpoint blocker.' };
  }
  if (repair?.testsAction?.repairedRevision) {
    return { state: 'submitted for verification', next: 'Run the configured verification for the submitted repair.' };
  }
  return { state: repair?.evidenceRecorded ? 'fix evidence recorded' : 'repair pending', next: checkpoint.nextActionText };
}

function pendingGate(checkpoint: CheckpointData): string {
  const { repair } = checkpoint;
  const occurred = repairOccurrence(checkpoint);
  const submitted = repair?.testsAction?.repairedRevision;
  const { state, next } = gateAction(checkpoint);
  const evidence = occurred ? ` · failed revision \`${occurred.failureRevision ?? 'unrecorded'}\` · evidence \`${occurred.failureEvidenceId}\`` : '';
  return `- ${checkpoint.name} · ${text(repair?.gateKey ?? repair?.command ?? '')}${evidence} · **${state}**`
    + `${submitted ? ` · repaired revision \`${submitted}\`` : ''}. ${text(next)}`;
}

function settledGate(checkpoint: CheckpointData, mission: Mission): string[] {
  const occurrence = repairOccurrence(checkpoint);
  if (!occurrence) { return []; }
  const receipt = verifiedPolicyTestsReceipt(checkpoint) ?? verifiedRepairReceipt(checkpoint)
    ?? verifiedCoveredReceipt(checkpoint, mission);
  if (!receipt) { return []; }
  return [`- ${checkpoint.name} · ${text(checkpoint.repair!.gateKey ?? checkpoint.repair!.command)} · failed revision \`${occurrence.failureRevision ?? 'unrecorded'}\` · evidence \`${occurrence.failureEvidenceId}\` · passed on \`${receipt.executionRevision}\` in verification \`${receipt.execution.id}\``];
}

function verifiedCoveredReceipt(checkpoint: CheckpointData, mission: Mission) {
  const source = mission.checkpoints.find(candidate =>
    isExplicitlyCovered(checkpoint, [candidate], mission.declaredGates, mission.successCriteria));
  return source ? verifiedRepairReceipt(source) : undefined;
}

function findingActions({ number, decision, response }: ReviewRound): string[] {
  if (decision?.kind !== 'changes-requested') { return []; }
  const revision = decision.revision ? `\`${decision.revision}\`` : 'unrecorded';
  return decision.findings.map(finding => {
    const resolution = response?.resolutions.find(item => item.findingId === finding.id);
    const next = response && resolution ? `**${resolution.kind} · awaiting review** of \`${response.resultingRevision}\``
      : '**repair pending**. Submit a fix or disposition for review.';
    return `- Round ${number} · finding \`${text(finding.id)}\` · failed revision ${revision} · ${next}`;
  });
}

function reviewActions(mission: Mission): string[] {
  if (!mission.review || mission.status === 'done') { return []; }
  const round = currentReviewRound(mission.review);
  const rows: string[] = [];
  const intervention = currentReviewIntervention(mission.review);
  const { decision } = round;
  const reference = `Round ${round.number} · revision \`${round.subject.revision}\``;
  if (intervention || round.disposition === 'BLOCKED') {
    rows.push(`- ${reference} · **operator decision required**. Read the recorded intervention and continue from \`px status ${mission.id}\`.`);
  }
  rows.push(...findingActions(round));
  if (round.phase === 'reviewing' || round.phase === 'pending-approval' || decision?.kind === 'approved' && decision.revocation) {
    rows.push(`- ${reference} · **review pending**. Complete the current review.`);
  } else if (round.phase === 'approved' && !intervention && round.disposition !== 'BLOCKED') {
    rows.push(`- ${reference} · **operator action pending**. Check landing readiness with \`px integrate ${mission.id} --dry-run\`.`);
  }
  return rows;
}

export function repairSummary(mission: Mission, head: string | null, budget: number): string | null {
  const pending = effectiveRepairObligations(mission.checkpoints, mission.declaredGates, mission.successCriteria);
  const actions = [...pending.map(pendingGate), ...reviewActions(mission)];
  const settled = mission.checkpoints.filter(checkpoint => !pending.includes(checkpoint))
    .flatMap(checkpoint => settledGate(checkpoint, mission));
  if (!actions.length && !settled.length) { return null; }
  const header = ['### Review and repairs', ...(head ? [`PR head at update \`${head}\``] : []), ''];
  const footer = `\n\nSee checkpoints and verification receipts, and find recorded findings by round and ID in \`px status ${mission.id} --json\`.`;
  const rows = [...header, ...(actions.length ? actions : ['No pending repair or review action recorded.']),
    ...(settled.length ? ['', '#### Verified repairs', ...settled] : [])];
  const complete = rows.join('\n') + footer;
  if (Buffer.byteLength(complete) <= budget) { return complete; }
  const continuation = `\n\n${actions.length} current actions and ${settled.length} verified repair records. Some details are available in the full record.`;
  const visible = [...header];
  for (const row of rows.slice(header.length)) {
    if (Buffer.byteLength([...visible, row].join('\n') + continuation + footer) > budget) { break; }
    visible.push(row);
  }
  return visible.join('\n') + continuation + footer;
}
